import asyncio
import errno
import os
import re
import secrets
import shutil
import threading
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Tuple
from fastapi import APIRouter, File, HTTPException, Query, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from .config import atomic_write_bytes, atomic_write_text, load_settings, retry_win_io

router = APIRouter(prefix="/api/notes", tags=["notes"])

MAX_NOTE_BYTES = 5 * 1024 * 1024  # 5 MB
MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_SCAN_DEPTH = 20
MAX_NOTES_COUNT = 20000
_IGNORED_DIRS = frozenset({".git", "node_modules", ".venv", "__pycache__", ".obsidian", ".trash", "assets"})
_RESERVED_TOP_SEGMENTS = _IGNORED_DIRS | frozenset({"folders", "stats", "search"})
_SAFE_ASSET_NAME_RE = re.compile(r"^[a-zA-Z0-9._-]+$")
_ALLOWED_IMAGE_EXTS = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
}

_INVALID_WIN_CHARS_RE = re.compile(r'[<>:"|?*\x00-\x1f]')
_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)


class NoteSummary(BaseModel):
    path: str
    name: str
    updated_at: str
    size: int


class NoteContent(BaseModel):
    path: str
    name: str
    content: str
    updated_at: str
    # File modification time in milliseconds since epoch (used for save-conflict checks).
    mtime: int


class CreateNoteRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    content: str = Field(default="", max_length=MAX_NOTE_BYTES)


class UpdateNoteRequest(BaseModel):
    content: str = Field(..., max_length=MAX_NOTE_BYTES)
    # mtime the client loaded; if the file changed since then, saving returns 409 unless force=true.
    base_mtime: Optional[int] = None
    force: bool = False


class RenameNoteRequest(BaseModel):
    new_name: str = Field(..., min_length=1, max_length=200)


class CreateFolderRequest(BaseModel):
    path: str = Field(..., min_length=1, max_length=200)


class SearchMatch(BaseModel):
    path: str
    name: str
    line: int
    snippet: str


class LibraryStats(BaseModel):
    total_notes: int
    total_folders: int
    total_chars: int
    total_chars_no_spaces: int
    total_words: int
    total_footnotes: int


_CONFLICT_DETAIL = "다른 프로그램에서 이 노트가 바뀌었습니다."
_TRASH_DIR_NAME = ".trash"
# Serializes "check mtime, then write" so two saves inside this app cannot interleave.
_note_write_lock = threading.Lock()


def _mtime_ms(stat: os.stat_result) -> int:
    return stat.st_mtime_ns // 1_000_000


def _move_to_trash(root: Path, target: Path) -> Path:
    """Move a note or folder into <notes>/.trash/<timestamp>-<name> instead of deleting it."""
    raw_trash = root / _TRASH_DIR_NAME
    if raw_trash.is_symlink():
        raise HTTPException(status_code=400, detail="휴지통(.trash) 폴더가 올바르지 않습니다.")
    raw_trash.mkdir(parents=True, exist_ok=True)
    trash_dir = raw_trash.resolve()
    try:
        trash_dir.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=400, detail="휴지통(.trash) 폴더가 올바르지 않습니다.")
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = trash_dir / f"{stamp}-{target.name}"
    if dest.exists():
        dest = trash_dir / f"{stamp}-{secrets.token_hex(3)}-{target.name}"
    try:
        retry_win_io(lambda: os.replace(str(target), str(dest)))
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
        # Different drive/mount inside the notes folder: copy then remove.
        retry_win_io(lambda: shutil.move(str(target), str(dest)))
    return dest


def _get_notes_root() -> Path:
    settings = load_settings()
    root = Path(settings.notes_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root


def _validate_note_segments(raw_path: str) -> List[str]:
    normalized = raw_path.strip().replace("\\", "/")
    parts = [part for part in normalized.split("/") if part != ""]
    if not parts:
        raise HTTPException(status_code=400, detail="노트 이름이 비어 있습니다.")
    if len(parts) > MAX_SCAN_DEPTH + 1:
        raise HTTPException(status_code=400, detail="폴더 깊이가 너무 깊습니다.")
    if parts[0].lower() in _RESERVED_TOP_SEGMENTS:
        raise HTTPException(
            status_code=400,
            detail=f"'{parts[0]}'은(는) 시스템 예약 폴더 이름이라 사용할 수 없습니다.",
        )

    for segment in parts:
        if segment in (".", ".."):
            raise HTTPException(status_code=400, detail="잘못된 파일 경로입니다.")
        if _INVALID_WIN_CHARS_RE.search(segment):
            raise HTTPException(
                status_code=400,
                detail='파일 이름에 사용할 수 없는 문자가 포함되어 있습니다: <>:"|?*',
            )
        if segment.endswith(" ") or segment.endswith("."):
            raise HTTPException(
                status_code=400,
                detail="파일 또는 폴더 이름은 공백이나 마침표(.)로 끝날 수 없습니다.",
            )
        stem = segment.split(".", 1)[0].upper()
        if stem in _WINDOWS_RESERVED_NAMES:
            raise HTTPException(
                status_code=400,
                detail=f"Windows 예약어('{stem}')는 파일 이름으로 사용할 수 없습니다.",
            )
    return parts


def _resolve_safe_path(note_path: str, root: Path) -> Path:
    parts = _validate_note_segments(note_path)
    if not parts[-1].lower().endswith(".md"):
        parts[-1] = f"{parts[-1]}.md"

    # Reject symlinks at any segment inside root
    probe = root
    for seg in parts:
        probe = probe / seg
        if probe.is_symlink():
            raise HTTPException(status_code=400, detail="심볼릭 링크 파일은 지원하지 않습니다.")

    target = probe.resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=400, detail="잘못된 파일 경로입니다.")
    return target


def _scan_markdown_files(root: Path) -> List[NoteSummary]:
    notes: List[NoteSummary] = []
    stack: List[Tuple[str, int]] = [(str(root), 0)]
    root_str = str(root)

    while stack and len(notes) < MAX_NOTES_COUNT:
        current_dir, depth = stack.pop()
        try:
            with os.scandir(current_dir) as entries:
                for entry in entries:
                    if len(notes) >= MAX_NOTES_COUNT:
                        break
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if depth < MAX_SCAN_DEPTH and entry.name not in _IGNORED_DIRS:
                                stack.append((entry.path, depth + 1))
                        elif entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(".md"):
                            stat = entry.stat(follow_symlinks=False)
                            rel = os.path.relpath(entry.path, root_str).replace("\\", "/")
                            notes.append(
                                NoteSummary(
                                    path=rel,
                                    name=Path(entry.name).stem,
                                    updated_at=datetime.fromtimestamp(stat.st_mtime).isoformat(),
                                    size=stat.st_size,
                                )
                            )
                    except OSError:
                        continue
        except OSError:
            continue

    notes.sort(key=lambda item: item.updated_at, reverse=True)
    return notes


def _resolve_safe_folder_path(folder_path: str, root: Path) -> Path:
    parts = _validate_note_segments(folder_path)
    if len(parts) > MAX_SCAN_DEPTH:
        raise HTTPException(status_code=400, detail="폴더 깊이가 최대 허용치를 초과했습니다.")

    probe = root
    for seg in parts:
        probe = probe / seg
        if probe.is_symlink():
            raise HTTPException(status_code=400, detail="심볼릭 링크 폴더는 지원하지 않습니다.")

    target = probe.resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=400, detail="잘못된 폴더 경로입니다.")
    if target == root:
        raise HTTPException(status_code=400, detail="루트 폴더는 변경할 수 없습니다.")
    return target


def _scan_folders(root: Path) -> List[str]:
    folders: List[str] = []
    stack: List[Tuple[str, int]] = [(str(root), 0)]
    root_str = str(root)

    while stack and len(folders) < MAX_NOTES_COUNT:
        current_dir, depth = stack.pop()
        if depth >= MAX_SCAN_DEPTH:
            continue
        try:
            with os.scandir(current_dir) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False) and entry.name not in _IGNORED_DIRS:
                            rel = os.path.relpath(entry.path, root_str).replace("\\", "/")
                            folders.append(rel)
                            stack.append((entry.path, depth + 1))
                    except OSError:
                        continue
        except OSError:
            continue

    folders.sort(key=lambda p: p.lower())
    return folders


def _list_folders_sync() -> List[str]:
    root = _get_notes_root()
    return _scan_folders(root)


def _create_folder_sync(req: CreateFolderRequest) -> dict:
    root = _get_notes_root()
    target = _resolve_safe_folder_path(req.path, root)
    if target.exists() and not target.is_dir():
        raise HTTPException(status_code=409, detail="같은 이름의 파일이 이미 존재합니다.")
    target.mkdir(parents=True, exist_ok=True)
    rel = target.relative_to(root).as_posix()
    return {"path": rel, "created": True}


def _delete_folder_sync(folder_path: str, recursive: bool = False) -> dict:
    root = _get_notes_root()
    target = _resolve_safe_folder_path(folder_path, root)
    if not target.exists() or not target.is_dir():
        raise HTTPException(status_code=404, detail="폴더를 찾을 수 없습니다.")
    has_children = any(target.iterdir())
    if has_children and not recursive:
        raise HTTPException(
            status_code=409,
            detail="폴더 안에 노트나 하위 폴더가 있습니다. 함께 삭제하려면 확인이 필요합니다.",
        )
    try:
        if has_children:
            # Never delete notes for good: move the whole folder into <notes>/.trash/
            _move_to_trash(root, target)
        else:
            retry_win_io(lambda: target.rmdir())
    except PermissionError:
        raise HTTPException(
            status_code=409,
            detail="다른 프로그램에서 폴더나 파일을 사용 중이어서 삭제할 수 없습니다.",
        )
    return {"deleted": True, "path": folder_path, "moved_to_trash": has_children}


_FOOTNOTE_DEF_RE = re.compile(r"^\[\^[^\]]+\]:", re.MULTILINE)
# Per-file stats cache: abs_path -> (mtime_ns, size, chars, chars_no_spaces, words, footnotes)
_file_stats_cache: Dict[str, Tuple[int, int, int, int, int, int]] = {}


def _compute_library_stats_sync() -> LibraryStats:
    root = _get_notes_root()
    notes = _scan_markdown_files(root)
    folders = _scan_folders(root)
    total_chars = 0
    total_chars_no_spaces = 0
    total_words = 0
    total_footnotes = 0
    seen_keys = set()

    for note in notes:
        if note.size > MAX_NOTE_BYTES:
            continue
        target = root / note.path
        key = str(target)
        seen_keys.add(key)
        try:
            st = target.stat()
        except OSError:
            continue

        cached = _file_stats_cache.get(key)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            _, _, chars, chars_no_sp, words, fns = cached
        else:
            try:
                text = target.read_text(encoding="utf-8-sig")
            except OSError:
                continue
            chars = len(text)
            chars_no_sp = len(re.sub(r"\s+", "", text))
            stripped = text.strip()
            words = len(stripped.split()) if stripped else 0
            fns = len(_FOOTNOTE_DEF_RE.findall(text)) if "[^" in text else 0
            _file_stats_cache[key] = (st.st_mtime_ns, st.st_size, chars, chars_no_sp, words, fns)

        total_chars += chars
        total_chars_no_spaces += chars_no_sp
        total_words += words
        total_footnotes += fns

    # Prune deleted files from cache
    if len(_file_stats_cache) > len(seen_keys) + 64:
        for stale in list(_file_stats_cache.keys()):
            if stale not in seen_keys:
                _file_stats_cache.pop(stale, None)

    return LibraryStats(
        total_notes=len(notes),
        total_folders=len(folders),
        total_chars=total_chars,
        total_chars_no_spaces=total_chars_no_spaces,
        total_words=total_words,
        total_footnotes=total_footnotes,
    )


def _list_notes_sync() -> List[NoteSummary]:
    root = _get_notes_root()
    return _scan_markdown_files(root)


def _search_notes_sync(query: str, limit: int = 50) -> List[SearchMatch]:
    q = query.strip()
    if not q:
        return []
    q_lower = q.lower()
    root = _get_notes_root()
    files = _scan_markdown_files(root)
    matches: List[SearchMatch] = []

    for note in files:
        if len(matches) >= limit:
            break
        if note.size > MAX_NOTE_BYTES:
            continue
        target = root / note.path
        try:
            text = target.read_text(encoding="utf-8-sig")
        except OSError:
            continue
        for idx, line in enumerate(text.splitlines(), start=1):
            if q_lower in line.lower():
                snippet = line.strip()
                if len(snippet) > 140:
                    pos = snippet.lower().find(q_lower)
                    start = max(0, pos - 40)
                    snippet = ("..." if start > 0 else "") + snippet[start : start + 140] + ("..." if start + 140 < len(snippet) else "")
                matches.append(
                    SearchMatch(
                        path=note.path,
                        name=note.name,
                        line=idx,
                        snippet=snippet,
                    )
                )
                if len(matches) >= limit:
                    break
    return matches


def _detect_image_ext(data: bytes) -> str:
    """Strictly verify image format via magic bytes (never trust filename extension alone)."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    raise HTTPException(
        status_code=400,
        detail="유효한 이미지 파일(PNG, JPG, GIF, WEBP)만 업로드할 수 있습니다.",
    )


def _save_asset_sync(data: bytes) -> dict:
    if not data:
        raise HTTPException(status_code=400, detail="빈 이미지 파일입니다.")
    if len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="이미지 크기는 최대 10MB까지 지원합니다.")
    ext = _detect_image_ext(data)
    root = _get_notes_root()
    raw_assets_dir = root / "assets"
    if raw_assets_dir.is_symlink():
        raise HTTPException(status_code=400, detail="심볼릭 링크 assets 폴더는 지원하지 않습니다.")
    assets_dir = raw_assets_dir.resolve()
    try:
        assets_dir.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=400, detail="잘못된 assets 경로입니다.")
    assets_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"img_{stamp}_{secrets.token_hex(12)}{ext}"
    target = assets_dir / filename
    atomic_write_bytes(target, data)
    url = f"/api/notes/assets/{filename}"
    return {"filename": filename, "url": url, "markdown": f"![image]({url})"}


def _resolve_asset_path_sync(filename: str) -> Tuple[Path, str]:
    if not filename or not _SAFE_ASSET_NAME_RE.match(filename) or ".." in filename:
        raise HTTPException(status_code=400, detail="잘못된 이미지 파일명입니다.")
    ext = Path(filename).suffix.lower()
    media_type = _ALLOWED_IMAGE_EXTS.get(ext)
    if not media_type:
        raise HTTPException(status_code=400, detail="허용되지 않은 파일 형식입니다.")
    root = _get_notes_root()
    raw_assets_dir = root / "assets"
    if raw_assets_dir.is_symlink():
        raise HTTPException(status_code=400, detail="잘못된 assets 경로입니다.")
    assets_dir = raw_assets_dir.resolve()
    candidate = (assets_dir / filename).resolve()
    try:
        candidate.relative_to(assets_dir)
        candidate.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=400, detail="잘못된 경로입니다.")
    if not candidate.exists() or not candidate.is_file() or candidate.is_symlink():
        raise HTTPException(status_code=404, detail="이미지를 찾을 수 없습니다.")
    return candidate, media_type


def _read_note_sync(note_path: str) -> NoteContent:
    root = _get_notes_root()
    target = _resolve_safe_path(note_path, root)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="노트를 찾을 수 없습니다.")
    stat = target.stat()
    if stat.st_size > MAX_NOTE_BYTES:
        raise HTTPException(status_code=413, detail="노트 파일 크기가 5MB를 초과하여 열 수 없습니다.")
    rel = target.relative_to(root).as_posix()
    content = target.read_text(encoding="utf-8-sig")
    return NoteContent(
        path=rel,
        name=target.stem,
        content=content,
        updated_at=datetime.fromtimestamp(stat.st_mtime).isoformat(),
        mtime=_mtime_ms(stat),
    )


def _create_note_sync(req: CreateNoteRequest) -> NoteContent:
    root = _get_notes_root()
    target = _resolve_safe_path(req.name, root)
    if target.exists():
        raise HTTPException(status_code=409, detail="같은 이름의 노트가 이미 존재합니다.")
    initial_content = req.content if req.content.strip() else f"# {target.stem}\n\n"
    if len(initial_content.encode("utf-8")) > MAX_NOTE_BYTES:
        raise HTTPException(status_code=413, detail="노트 크기가 5MB를 초과할 수 없습니다.")
    atomic_write_text(target, initial_content, encoding="utf-8")
    rel = target.relative_to(root).as_posix()
    stat = target.stat()
    return NoteContent(
        path=rel,
        name=target.stem,
        content=initial_content,
        updated_at=datetime.fromtimestamp(stat.st_mtime).isoformat(),
        mtime=_mtime_ms(stat),
    )


def _update_note_sync(note_path: str, req: UpdateNoteRequest) -> NoteContent:
    root = _get_notes_root()
    target = _resolve_safe_path(note_path, root)
    if len(req.content.encode("utf-8")) > MAX_NOTE_BYTES:
        raise HTTPException(status_code=413, detail="노트 크기가 5MB를 초과할 수 없습니다.")
    with _note_write_lock:
        # Saving never creates a file (creation is POST only), e.g. after the note was moved/deleted.
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail="노트를 찾을 수 없습니다.")
        if req.base_mtime is not None and not req.force:
            current_mtime = _mtime_ms(target.stat())
            if current_mtime != req.base_mtime:
                return JSONResponse(
                    status_code=409,
                    content={"detail": _CONFLICT_DETAIL, "current_mtime": current_mtime},
                )
        atomic_write_text(target, req.content, encoding="utf-8")
        stat = target.stat()
    rel = target.relative_to(root).as_posix()
    return NoteContent(
        path=rel,
        name=target.stem,
        content=req.content,
        updated_at=datetime.fromtimestamp(stat.st_mtime).isoformat(),
        mtime=_mtime_ms(stat),
    )


def _rename_note_sync(note_path: str, req: RenameNoteRequest) -> NoteContent:
    root = _get_notes_root()
    src = _resolve_safe_path(note_path, root)
    if not src.exists():
        raise HTTPException(status_code=404, detail="원본 노트를 찾을 수 없습니다.")
    dst = _resolve_safe_path(req.new_name, root)
    if dst.exists() and dst != src:
        raise HTTPException(status_code=409, detail="대상 이름의 노트가 이미 존재합니다.")
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        retry_win_io(lambda: src.rename(dst))
    except PermissionError:
        raise HTTPException(status_code=409, detail="파일이 다른 프로그램에서 사용 중입니다.")
    rel = dst.relative_to(root).as_posix()
    stat = dst.stat()
    return NoteContent(
        path=rel,
        name=dst.stem,
        content=dst.read_text(encoding="utf-8-sig"),
        updated_at=datetime.fromtimestamp(stat.st_mtime).isoformat(),
        mtime=_mtime_ms(stat),
    )


def _delete_note_sync(note_path: str) -> dict:
    root = _get_notes_root()
    target = _resolve_safe_path(note_path, root)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="노트를 찾을 수 없습니다.")
    try:
        # Move into <notes>/.trash/ instead of deleting for good.
        with _note_write_lock:
            _move_to_trash(root, target)
    except PermissionError:
        raise HTTPException(status_code=409, detail="파일이 다른 프로그램에서 사용 중이어서 삭제할 수 없습니다.")
    return {"deleted": True, "path": note_path, "moved_to_trash": True}


@router.get("", response_model=List[NoteSummary])
async def list_notes(response: Response):
    notes = await asyncio.to_thread(_list_notes_sync)
    if len(notes) >= MAX_NOTES_COUNT:
        response.headers["X-Notes-Truncated"] = "true"  # same signal as the Rust server
    return notes


@router.get("/stats", response_model=LibraryStats)
async def get_library_stats():
    return await asyncio.to_thread(_compute_library_stats_sync)


@router.get("/search", response_model=List[SearchMatch])
async def search_notes(q: str = Query(..., min_length=1, max_length=200)):
    return await asyncio.to_thread(_search_notes_sync, q)


@router.post("/assets")
async def upload_asset(file: UploadFile = File(...)):
    data = await file.read(MAX_IMAGE_BYTES + 1)
    if len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="이미지 크기는 최대 10MB까지 지원합니다.")
    return await asyncio.to_thread(_save_asset_sync, data)


@router.get("/assets/{filename}")
async def get_asset(filename: str):
    path, media_type = await asyncio.to_thread(_resolve_asset_path_sync, filename)
    return FileResponse(str(path), media_type=media_type)


@router.get("/folders", response_model=List[str])
async def list_folders():
    return await asyncio.to_thread(_list_folders_sync)


@router.post("/folders")
async def create_folder(req: CreateFolderRequest):
    return await asyncio.to_thread(_create_folder_sync, req)


@router.delete("/folders/{folder_path:path}")
async def delete_folder(folder_path: str, recursive: bool = Query(default=False)):
    return await asyncio.to_thread(_delete_folder_sync, folder_path, recursive)


@router.get("/{note_path:path}", response_model=NoteContent)
async def read_note(note_path: str):
    return await asyncio.to_thread(_read_note_sync, note_path)


@router.post("", response_model=NoteContent)
async def create_note(req: CreateNoteRequest):
    return await asyncio.to_thread(_create_note_sync, req)


@router.put("/{note_path:path}", response_model=NoteContent)
async def update_note(note_path: str, req: UpdateNoteRequest):
    return await asyncio.to_thread(_update_note_sync, note_path, req)


@router.patch("/{note_path:path}/rename", response_model=NoteContent)
async def rename_note(note_path: str, req: RenameNoteRequest):
    return await asyncio.to_thread(_rename_note_sync, note_path, req)


@router.delete("/{note_path:path}")
async def delete_note(note_path: str):
    return await asyncio.to_thread(_delete_note_sync, note_path)
