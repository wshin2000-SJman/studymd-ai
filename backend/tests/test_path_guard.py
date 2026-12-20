"""Stdlib-only tests for the notes-folder guard.

Run from the backend folder:  python -m unittest discover -s tests -t .
"""

import unittest
from pathlib import PurePosixPath, PureWindowsPath

from app.path_guard import check_notes_dir

DATA = PurePosixPath("/home/alice/studymd-ai/backend/data")
HOME = PurePosixPath("/home/alice")


def posix_ok(path: str) -> None:
    check_notes_dir(PurePosixPath(path), data_dir=DATA, home_dir=HOME, is_windows=False)


class PosixGuardTests(unittest.TestCase):
    def assertRejected(self, path: str) -> None:
        with self.assertRaises(ValueError, msg=path):
            posix_ok(path)

    def test_allows_normal_folders(self) -> None:
        posix_ok("/home/alice/Documents/MyTinyLibrary")
        posix_ok("/home/alice/studymd-ai/notes")
        posix_ok("/Volumes/USB/notes")
        posix_ok("/Users/alice/Library/Mobile Documents/notes")

    def test_rejects_roots_and_system_dirs(self) -> None:
        for p in ("/", "/etc", "/usr/local/notes", "/System/x", "/private/var/tmp", "/tmp/x", "/var/lib"):
            self.assertRejected(p)

    def test_rejects_profile_roots_and_home(self) -> None:
        for p in ("/Users", "/home", "/home/alice", "/Volumes"):
            self.assertRejected(p)

    def test_rejects_data_dir_inside_and_ancestors(self) -> None:
        for p in (
            "/home/alice/studymd-ai/backend/data",
            "/home/alice/studymd-ai/backend/data/sub",
            "/home/alice/studymd-ai/backend",
            "/home/alice/studymd-ai",
        ):
            self.assertRejected(p)

    def test_rejects_extra_forbidden(self) -> None:
        with self.assertRaises(ValueError):
            check_notes_dir(
                PurePosixPath("/opt2/app"),
                data_dir=DATA,
                home_dir=HOME,
                extra_forbidden=[PurePosixPath("/opt2/app")],
                is_windows=False,
            )


class WindowsGuardTests(unittest.TestCase):
    data = PureWindowsPath(r"C:\Users\Alice\AppData\Roaming\MyTinyLibrary\data")
    home = PureWindowsPath(r"C:\Users\Alice")

    def check(self, path: str) -> None:
        check_notes_dir(PureWindowsPath(path), data_dir=self.data, home_dir=self.home, is_windows=True)

    def test_allows_documents(self) -> None:
        self.check(r"C:\Users\Alice\Documents\MyTinyLibrary")
        self.check(r"D:\Notes")

    def test_rejects(self) -> None:
        for p in (
            "C:\\",
            r"C:\Windows\System32",
            r"C:\Program Files\x",
            r"C:\Users",
            r"C:\Users\Alice",
            r"C:\Users\Alice\AppData\Roaming",
            r"C:\Users\Alice\AppData\Roaming\MyTinyLibrary\data\x",
        ):
            with self.assertRaises(ValueError, msg=p):
                self.check(p)


if __name__ == "__main__":
    unittest.main()
