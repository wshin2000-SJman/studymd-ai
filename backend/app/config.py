import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable, Dict, List, Optional, TypeVar
from pydantic import BaseModel, Field

_T = TypeVar("_T")

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = BACKEND_DIR.parent
DATA_DIR = BACKEND_DIR / "data"
SETTINGS_FILE = DATA_DIR / "settings.json"
DEFAULT_NOTES_DIR = PROJECT_ROOT / "notes"

_FORBIDDEN_WIN_ROOT_DIRS = frozenset(
    {
        "windows",
        "program files",
        "program files (x86)",
        "programdata",
        "system volume information",
        "$recycle.bin",
    }
)

MODEL_PRESETS: Dict[str, List[str]] = {
    "gemini": [
        "gemini/gemini-3.8-flash",
        "gemini/gemini-3.1-pro-preview",
        "gemini/gemini-4-neon",
        "gemini/gemini-4-carbon",
        "gemini/gemini-4-hydrogen",
        "gemini/gemini-4-argon",
        "gemini/gemini-3.1-flash-lite",
        "gemini/gemini-2.5-flash",
    ],
    "openai": [
        "openai/gpt-6.2-sol",
        "openai/gpt-6.2-astra",
        "openai/gpt-6.1-terra",
        "openai/gpt-6-luna",
        "openai/gpt-5.6-sol",
        "openai/gpt-5.6-terra",
        "openai/gpt-5.6-luna",
    ],
    "anthropic": [
        "anthropic/claude-sonnet-5-5",
        "anthropic/claude-opus-5-5",
        "anthropic/claude-haiku-5-5",
        "anthropic/claude-sonnet-4-6",
        "anthropic/claude-opus-4-6",
        "anthropic/claude-haiku-4-5",
    ],
    "openrouter": [
        "openrouter/google/gemini-3.8-flash",
        "openrouter/openai/gpt-6.2-sol",
        "openrouter/anthropic/claude-sonnet-5-5",
    ],
    "ollama": [
        "ollama/gemma3",
        "ollama/qwen2.5:7b",
        "ollama/llama3.2",
    ],
    "custom": [],
}

DEFAULT_SYSTEM_PROMPT = (
    "당신은 친절하고 명쾌한 학습 도우미입니다. "
    "답변은 깔끔한 마크다운 형식으로 작성하며, 핵심 개념을 이해하기 쉽게 설명해 주세요. "
    "필요할 때는 예시, 표, 코드 블록을 적절히 활용해 주세요."
)


class AppSettings(BaseModel):
    provider: str = "gemini"
    model: str = "gemini/gemini-3.8-flash"
    api_keys: Dict[str, str] = Field(
        default_factory=lambda: {
            "gemini": "",
            "openai": "",
            "anthropic": "",
            "openrouter": "",
            "custom": "",
        }
    )
    api_base: str = ""
    notes_dir: str = str(DEFAULT_NOTES_DIR.resolve())
    system_prompt: str = DEFAULT_SYSTEM_PROMPT


class SettingsUpdate(BaseModel):
    provider: Optional[str] = Field(default=None, max_length=64)
    model: Optional[str] = Field(default=None, max_length=200)
    api_keys: Optional[Dict[str, str]] = None
    api_base: Optional[str] = Field(default=None, max_length=500)
    notes_dir: Optional[str] = Field(default=None, max_length=500)
    system_prompt: Optional[str] = Field(default=None, max_length=10000)


_settings_lock = threading.RLock()
_cached_settings: Optional[AppSettings] = None
_cached_mtime_ns: Optional[int] = None
_cached_path: Optional[Path] = None


def validate_notes_dir(path_str: str) -> Path:
    """Validate that notes_dir is a safe local folder (not UNC, drive root, OS dir, or DATA_DIR)."""
    raw = path_str.strip()
    if not raw or "\x00" in raw:
        raise ValueError("유효하지 않은 노트 폴더 경로입니다.")
    if raw.startswith("\\\\") or raw.startswith("//"):
        raise ValueError("네트워크(UNC) 경로는 노트 폴더로 지정할 수 없습니다.")

    resolved = Path(raw).expanduser().resolve()

    # Block filesystem / drive roots (e.g., C:\ or /)
    if resolved == resolved.parent:
        raise ValueError("드라이브 루트 폴더는 노트 폴더로 지정할 수 없습니다.")

    # Block OS system directories on Windows
    parts = [p.lower() for p in resolved.parts]
    if len(parts) >= 2 and parts[1] in _FORBIDDEN_WIN_ROOT_DIRS:
        raise ValueError("시스템 디렉터리는 노트 폴더로 지정할 수 없습니다.")

    # Block backend DATA_DIR (where settings.json lives)
    data_root = DATA_DIR.resolve()
    try:
        resolved.relative_to(data_root)
        raise ValueError("앱 내부 설정 디렉터리는 노트 폴더로 지정할 수 없습니다.")
    except ValueError as exc:
        if "앱 내부 설정 디렉터리" in str(exc):
            raise

    return resolved


def retry_win_io(fn: Callable[[], _T], retries: int = 3, delay: float = 0.06) -> _T:
    """Retry brief Windows file-lock PermissionErrors (e.g. antivirus/OneDrive indexing)."""
    last_exc: Optional[Exception] = None
    for attempt in range(retries):
        try:
            return fn()
        except PermissionError as exc:
            last_exc = exc
            if attempt < retries - 1:
                time.sleep(delay * (attempt + 1))
    assert last_exc is not None
    raise last_exc


def _apply_owner_only_acl(path: Path) -> None:
    if os.name == "nt":
        username = os.environ.get("USERNAME", "").strip()
        if username:
            try:
                subprocess.run(
                    [
                        "icacls",
                        str(path),
                        "/inheritance:r",
                        "/grant:r",
                        f"{username}:F",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                    check=False,
                )
            except Exception:
                pass
    else:
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write binary data atomically using a temporary file in the same directory and os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=str(path.parent),
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            tmp_file.write(data)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        retry_win_io(lambda: os.replace(tmp_path, path))  # type: ignore[arg-type]
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def atomic_write_text(
    path: Path, content: str, encoding: str = "utf-8", restrict_permissions: bool = False
) -> None:
    """Write text atomically using a temporary file in the same directory and os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding=encoding,
            dir=str(path.parent),
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            tmp_file.write(content)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        retry_win_io(lambda: os.replace(tmp_path, path))  # type: ignore[arg-type]
        tmp_path = None
        if restrict_permissions:
            _apply_owner_only_acl(path)
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def invalidate_settings_cache() -> None:
    global _cached_settings, _cached_mtime_ns, _cached_path
    with _settings_lock:
        _cached_settings = None
        _cached_mtime_ns = None
        _cached_path = None


def ensure_directories(notes_dir: Optional[str] = None) -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    target_notes = Path(notes_dir) if notes_dir else DEFAULT_NOTES_DIR
    target_notes.mkdir(parents=True, exist_ok=True)
    return target_notes


def load_settings() -> AppSettings:
    global _cached_settings, _cached_mtime_ns, _cached_path
    with _settings_lock:
        try:
            stat = SETTINGS_FILE.stat()
            mtime_ns = stat.st_mtime_ns
        except FileNotFoundError:
            ensure_directories()
            settings = AppSettings()
            return save_settings(settings)

        if (
            _cached_settings is not None
            and _cached_path == SETTINGS_FILE
            and _cached_mtime_ns == mtime_ns
        ):
            return _cached_settings.model_copy(deep=True)

        DATA_DIR.mkdir(parents=True, exist_ok=True)
        try:
            raw = json.loads(SETTINGS_FILE.read_text(encoding="utf-8-sig"))
            settings = AppSettings(**raw)
        except Exception:
            # Backup corrupted settings file before resetting so user data is never silently lost
            try:
                backup_path = SETTINGS_FILE.with_suffix(".json.bak")
                shutil.copy2(SETTINGS_FILE, backup_path)
            except OSError:
                pass
            settings = AppSettings()
            return save_settings(settings)

        # Keep loaded settings/API keys intact even if notes_dir is temporarily unavailable
        try:
            validated_dir = validate_notes_dir(settings.notes_dir)
            validated_dir.mkdir(parents=True, exist_ok=True)
        except Exception:
            DEFAULT_NOTES_DIR.mkdir(parents=True, exist_ok=True)
            settings.notes_dir = str(DEFAULT_NOTES_DIR.resolve())

        _cached_settings = settings.model_copy(deep=True)
        _cached_mtime_ns = mtime_ns
        _cached_path = SETTINGS_FILE
        return settings


def save_settings(settings: AppSettings) -> AppSettings:
    global _cached_settings, _cached_mtime_ns, _cached_path
    with _settings_lock:
        validated_dir = validate_notes_dir(settings.notes_dir)
        settings.notes_dir = str(validated_dir)
        ensure_directories(settings.notes_dir)
        atomic_write_text(
            SETTINGS_FILE,
            json.dumps(settings.model_dump(), ensure_ascii=False, indent=2),
            encoding="utf-8",
            restrict_permissions=True,
        )
        _cached_settings = settings.model_copy(deep=True)
        _cached_mtime_ns = SETTINGS_FILE.stat().st_mtime_ns
        _cached_path = SETTINGS_FILE
        return settings.model_copy(deep=True)


def mask_key(key: str) -> str:
    if not key:
        return ""
    if len(key) <= 8:
        return "*" * len(key)
    return f"{key[:4]}{'*' * (len(key) - 8)}{key[-4:]}"


def get_public_settings(settings: AppSettings) -> dict:
    masked_keys = {k: mask_key(v) for k, v in settings.api_keys.items()}
    has_keys = {k: bool(v.strip()) for k, v in settings.api_keys.items()}
    return {
        "provider": settings.provider,
        "model": settings.model,
        "api_keys_masked": masked_keys,
        "has_api_keys": has_keys,
        "api_base": settings.api_base,
        "notes_dir": settings.notes_dir,
        "system_prompt": settings.system_prompt,
        "presets": MODEL_PRESETS,
    }


def resolve_provider_from_model(model: str, fallback_provider: str) -> str:
    lower = model.lower()
    if lower.startswith("gemini/") or lower.startswith("vertex_ai/"):
        return "gemini"
    if lower.startswith("openai/") or lower.startswith("gpt-") or lower.startswith("o1") or lower.startswith("o3"):
        return "openai"
    if lower.startswith("anthropic/") or lower.startswith("claude"):
        return "anthropic"
    if lower.startswith("openrouter/"):
        return "openrouter"
    if lower.startswith("ollama/") or lower.startswith("ollama_chat/"):
        return "ollama"
    return fallback_provider
