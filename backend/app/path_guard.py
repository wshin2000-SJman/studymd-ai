"""Notes-folder safety checks (stdlib only, so it can be unit-tested without third-party packages).

Rejects folders that would be dangerous to use as the notes root:
filesystem/drive roots, OS system folders, user-profile roots (/Users, /home, C:\\Users),
the user's home folder itself, the app data folder, anything inside it, and any ancestor of it.
"""

import os
import sys
from pathlib import PurePath
from typing import Iterable, Optional, Tuple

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

# First path component (under "/") that is an OS/system area on macOS / Linux.
_FORBIDDEN_UNIX_ROOT_DIRS = frozenset(
    {
        "system",
        "library",
        "etc",
        "usr",
        "bin",
        "sbin",
        "var",
        "private",
        "dev",
        "proc",
        "sys",
        "boot",
        "root",
        "lib",
        "lib64",
        "run",
        "tmp",
        "opt",
        "applications",
    }
)

# Folders that are only containers of other users / mounts: forbidden exactly, children allowed.
_PROFILE_OR_MOUNT_ROOTS_UNIX = frozenset({"users", "home", "volumes", "mnt", "media"})
_PROFILE_ROOTS_WIN = frozenset({"users"})


def _key(path: PurePath, case_insensitive: bool) -> Tuple[str, ...]:
    parts = path.parts
    if case_insensitive:
        return tuple(p.lower() for p in parts)
    return tuple(parts)


def _is_same_or_inside(child: PurePath, parent: PurePath, case_insensitive: bool) -> bool:
    c = _key(child, case_insensitive)
    p = _key(parent, case_insensitive)
    return len(c) >= len(p) and c[: len(p)] == p


def check_notes_dir(
    resolved: PurePath,
    data_dir: PurePath,
    home_dir: Optional[PurePath] = None,
    extra_forbidden: Iterable[PurePath] = (),
    is_windows: Optional[bool] = None,
) -> None:
    """Raise ValueError (Korean message) if `resolved` is not a safe notes folder.

    `resolved` must already be absolute/resolved. `data_dir` is where settings.json lives.
    """
    if is_windows is None:
        is_windows = os.name == "nt"
    ci = is_windows or sys.platform == "darwin"  # case-insensitive file systems

    if resolved == resolved.parent or len(resolved.parts) <= 1:
        raise ValueError("드라이브 루트 폴더는 노트 폴더로 지정할 수 없습니다.")

    lower_parts = [p.lower() for p in resolved.parts]
    if is_windows:
        # parts[0] is the drive anchor, e.g. "C:\\"
        if len(lower_parts) >= 2 and lower_parts[1] in _FORBIDDEN_WIN_ROOT_DIRS:
            raise ValueError("시스템 폴더는 노트 폴더로 지정할 수 없습니다.")
        if len(lower_parts) == 2 and lower_parts[1] in _PROFILE_ROOTS_WIN:
            raise ValueError("사용자 폴더 전체(C:\\Users)는 노트 폴더로 지정할 수 없습니다. 그 안의 폴더를 골라 주세요.")
    else:
        if len(lower_parts) >= 2 and lower_parts[1] in _FORBIDDEN_UNIX_ROOT_DIRS:
            raise ValueError("시스템 폴더는 노트 폴더로 지정할 수 없습니다.")
        if len(lower_parts) == 2 and lower_parts[1] in _PROFILE_OR_MOUNT_ROOTS_UNIX:
            raise ValueError("사용자·드라이브 목록 폴더 자체는 노트 폴더로 지정할 수 없습니다. 그 안의 폴더를 골라 주세요.")

    if home_dir is not None and _key(resolved, ci) == _key(home_dir, ci):
        raise ValueError("홈 폴더 전체는 노트 폴더로 지정할 수 없습니다. 그 안에 노트용 폴더를 만들어 골라 주세요.")

    # App data folder: itself, anything inside it, or any folder that contains it.
    if _is_same_or_inside(resolved, data_dir, ci) or _is_same_or_inside(data_dir, resolved, ci):
        raise ValueError("앱 설정이 들어 있는 폴더(또는 그 상위 폴더)는 노트 폴더로 지정할 수 없습니다.")

    for forbidden in extra_forbidden:
        if _key(resolved, ci) == _key(forbidden, ci):
            raise ValueError("앱 프로그램 폴더는 노트 폴더로 지정할 수 없습니다.")
