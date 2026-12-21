import json
import logging
import os
import secrets
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple, TypeVar
from pydantic import BaseModel, Field

from .path_guard import check_notes_dir

logger = logging.getLogger("studymd.config")

_T = TypeVar("_T")

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = BACKEND_DIR.parent
DATA_DIR = BACKEND_DIR / "data"
SETTINGS_FILE = DATA_DIR / "settings.json"
DEFAULT_NOTES_DIR = PROJECT_ROOT / "notes"

# Providers whose Base URL can be changed in settings (CONTRACT: provider_bases).
BASE_URL_PROVIDERS = ("ollama", "custom")  # same as the Rust server
KNOWN_PROVIDERS = ("gemini", "openai", "anthropic", "openrouter", "ollama", "custom")

MODEL_PRESETS: Dict[str, List[str]] = {
    "gemini": [
        "gemini/gemini-3.8-flash",
        "gemini/gemini-4-hydrogen",
        "gemini/gemini-4-argon",
        "gemini/gemini-3.1-flash-lite",
        "gemini/gemini-2.5-flash",
        "gemini/gemini-3.1-pro-preview",
        "gemini/gemini-4-neon",
        "gemini/gemini-4-carbon",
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
        "ollama/gemma4:12b",
        "ollama/gemma4:e4b",
        "ollama/qwen3.5:9b",
        "ollama/qwen3.8:27b",
        "ollama/gpt-oss:20b",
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
    # Legacy single Base URL (old settings files). Migrated into provider_bases on load.
    api_base: str = ""
    provider_bases: Dict[str, str] = Field(default_factory=dict)
    notes_dir: str = str(DEFAULT_NOTES_DIR.resolve())
    system_prompt: str = DEFAULT_SYSTEM_PROMPT


class SettingsUpdate(BaseModel):
    provider: Optional[str] = Field(default=None, max_length=64)
    model: Optional[str] = Field(default=None, max_length=200)
    api_keys: Optional[Dict[str, str]] = None
    api_base: Optional[str] = Field(default=None, max_length=500)
    provider_bases: Optional[Dict[str, str]] = None
    notes_dir: Optional[str] = Field(default=None, max_length=500)
    system_prompt: Optional[str] = Field(default=None, max_length=10000)


_settings_lock = threading.RLock()
_cached_settings: Optional[AppSettings] = None
_cached_mtime_ns: Optional[int] = None
_cached_path: Optional[Path] = None


def validate_notes_dir(path_str: str) -> Path:
    """Validate that notes_dir is a safe local folder (see path_guard.check_notes_dir)."""
    raw = path_str.strip()
    if not raw or "\x00" in raw:
        raise ValueError("유효하지 않은 노트 폴더 경로입니다.")
    if raw.startswith("\\\\") or raw.startswith("//"):
        raise ValueError("네트워크(UNC) 경로는 노트 폴더로 지정할 수 없습니다.")

    resolved = Path(raw).expanduser().resolve()
    # The built-in default (<project>/notes) is always allowed, even when the
    # project itself lives under /opt, /tmp, /private/tmp and the like; otherwise
    # the very first start (which saves default settings) would fail.
    if resolved == DEFAULT_NOTES_DIR.resolve():
        return resolved
    try:
        home_dir: Optional[Path] = Path.home().resolve()
    except (RuntimeError, KeyError, OSError):
        home_dir = None

    check_notes_dir(
        resolved,
        data_dir=DATA_DIR.resolve(),
        home_dir=home_dir,
        extra_forbidden=(
            PROJECT_ROOT.resolve(),
            (PROJECT_ROOT / "frontend").resolve(),
            (PROJECT_ROOT / "rust-server").resolve(),
        ),
    )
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
    """Restrict a file to the current user. Failures are logged (never silently ignored)."""
    if os.name == "nt":
        username = os.environ.get("USERNAME", "").strip()
        if not username:
            logger.warning("USERNAME is not set; could not restrict permissions of %s", path)
            return
        try:
            result = subprocess.run(
                [
                    "icacls",
                    str(path),
                    "/inheritance:r",
                    "/grant:r",
                    f"{username}:F",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=5,
                check=False,
            )
            if result.returncode != 0:
                err = (result.stderr or b"").decode("utf-8", errors="replace").strip()
                logger.warning(
                    "icacls failed (exit %s) for %s: %s", result.returncode, path, err[:300]
                )
        except Exception as exc:  # noqa: BLE001 - log and continue; file is still written
            logger.warning("icacls could not run for %s: %s", path, exc)
    else:
        try:
            os.chmod(path, 0o600)
        except OSError as exc:
            logger.warning("chmod 600 failed for %s: %s", path, exc)


def _atomic_write(path: Path, data: bytes, restrict_permissions: bool = False) -> None:
    """Write bytes atomically: temp file in the same folder (created 0600 on POSIX), fsync, os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    keep_mode: Optional[int] = None
    if not restrict_permissions and os.name != "nt":
        try:
            keep_mode = path.stat().st_mode & 0o777
        except OSError:
            keep_mode = 0o644
    tmp_path: Optional[Path] = path.parent / f".{path.name}.{secrets.token_hex(6)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(str(tmp_path), flags, 0o600)
        with os.fdopen(fd, "wb") as tmp_file:
            tmp_file.write(data)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        if restrict_permissions:
            # Restrict before the file becomes visible under its real name.
            _apply_owner_only_acl(tmp_path)  # type: ignore[arg-type]
        elif keep_mode is not None:
            try:
                os.chmod(str(tmp_path), keep_mode)
            except OSError:
                pass
        final_tmp = tmp_path
        retry_win_io(lambda: os.replace(str(final_tmp), str(path)))
        tmp_path = None
        if restrict_permissions and os.name != "nt":
            _apply_owner_only_acl(path)
    finally:
        if tmp_path is not None:
            try:
                os.unlink(str(tmp_path))
            except OSError:
                pass


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Write binary data atomically using a temporary file in the same directory and os.replace."""
    _atomic_write(path, data)


def atomic_write_text(
    path: Path, content: str, encoding: str = "utf-8", restrict_permissions: bool = False
) -> None:
    """Write text atomically using a temporary file in the same directory and os.replace."""
    _atomic_write(path, content.encode(encoding), restrict_permissions=restrict_permissions)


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


def _migrate_legacy_api_base(settings: AppSettings) -> bool:
    """Old files had one api_base for the current provider; move it into provider_bases."""
    legacy = settings.api_base.strip()
    if not legacy:
        return False
    provider = settings.provider
    if provider in BASE_URL_PROVIDERS and not settings.provider_bases.get(provider):
        settings.provider_bases[provider] = legacy.rstrip("/")
    settings.api_base = ""
    return True


def get_provider_base(settings: AppSettings, provider: str) -> str:
    if provider not in BASE_URL_PROVIDERS:
        return ""
    return (settings.provider_bases.get(provider) or "").strip().rstrip("/")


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

        if _migrate_legacy_api_base(settings):
            try:
                return save_settings(settings)
            except Exception as exc:  # noqa: BLE001 - keep running with migrated values in memory
                logger.warning("could not save migrated settings: %s", exc)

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


MASK_PREFIX = "••••"


def mask_key(key: str) -> str:
    """Masked key shown to the UI: "••••" + last 4 characters only (short keys show no characters)."""
    if not key:
        return ""
    if len(key) <= 8:
        return MASK_PREFIX
    return f"{MASK_PREFIX}{key[-4:]}"


def is_masked_echo(value: str, existing: str) -> bool:
    """True when the client sent back the masked placeholder instead of a newly typed key."""
    if not value:
        return False
    return value == mask_key(existing) or value.startswith(MASK_PREFIX)


def get_public_settings(settings: AppSettings) -> dict:
    masked_keys = {k: mask_key(v) for k, v in settings.api_keys.items()}
    has_keys = {k: bool(v.strip()) for k, v in settings.api_keys.items()}
    provider_bases = {
        k: v for k, v in settings.provider_bases.items() if k in BASE_URL_PROVIDERS and v.strip()
    }
    return {
        "provider": settings.provider,
        "model": settings.model,
        "api_keys_masked": masked_keys,
        "has_api_keys": has_keys,
        # Legacy field kept for older clients: the Base URL of the current provider.
        "api_base": get_provider_base(settings, settings.provider),
        "provider_bases": provider_bases,
        "settings_file": str(SETTINGS_FILE.resolve()),
        "notes_dir": settings.notes_dir,
        "system_prompt": settings.system_prompt,
        "presets": MODEL_PRESETS,
    }


# Explicit model prefixes. Bare model names never re-route to another provider.
_MODEL_PREFIXES: Tuple[Tuple[str, str], ...] = (
    ("openrouter/", "openrouter"),
    ("anthropic/", "anthropic"),
    ("gemini/", "gemini"),
    ("openai/", "openai"),
    ("ollama_chat/", "ollama"),
    ("ollama/", "ollama"),
    ("custom/", "custom"),
)


def resolve_model_route(model: str, selected_provider: str) -> Tuple[str, str]:
    """Return (provider, model_id_without_provider_prefix).

    - The selected provider is used unless the model string starts with an explicit provider prefix
      (e.g. "anthropic/claude-...").
    - For "openrouter" and "custom" the model id itself often contains slashes
      (e.g. "anthropic/claude-sonnet" on OpenRouter), so only their own prefix is stripped and
      they are never re-routed.
    """
    raw = model.strip()
    lower = raw.lower()
    selected = selected_provider.strip().lower() or "gemini"
    if selected in ("openrouter", "custom"):
        own = f"{selected}/"
        return selected, raw[len(own):] if lower.startswith(own) else raw
    for prefix, provider in _MODEL_PREFIXES:
        if lower.startswith(prefix):
            return provider, raw[len(prefix):]
    return selected, raw
