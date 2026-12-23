//! Earlier versions of notes, kept inside the notes folder so they move and sync with it:
//! `<notes>/.history/<relative note path>/<YYYYMMDD-HHMMSS>.md` (`-2`, `-3`, ... when two
//! copies are taken in the same second).
//!
//! Like `.trash`, the folder starts with a dot, so the list, search, stats, links, graph and
//! folder APIs skip it, and no note or folder can be created or renamed into it.
//!
//! PR 1 only takes copies before text is thrown away (a forced overwrite, or a conflict
//! "Reload" that drops unsaved typing). Throttling, pruning and the UI build on `snapshot`.

use chrono::Local;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const HISTORY_DIR: &str = ".history";

fn refuse(msg: String) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::Other, msg)
}

/// The history folder of one note (`rel_path` is the note's path inside the notes folder,
/// already validated by the caller). Every part must be a real folder, never a symlink.
fn note_history_dir(root: &Path, rel_path: &str) -> std::io::Result<PathBuf> {
    let mut dir = root.join(HISTORY_DIR);
    let parts: Vec<&str> = rel_path
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() || parts.iter().any(|p| *p == "." || *p == "..") {
        return Err(refuse(crate::tr!("잘못된 노트 경로입니다.", "Invalid note path.")));
    }
    let check = |p: &Path| -> std::io::Result<()> {
        if let Ok(m) = fs::symlink_metadata(p) {
            if m.file_type().is_symlink() || !m.is_dir() {
                return Err(refuse(crate::tr!(
                    "이전 버전(.history) 폴더를 사용할 수 없습니다.",
                    "The earlier versions (.history) folder can't be used."
                )));
            }
        }
        Ok(())
    };
    check(&dir)?;
    for part in parts {
        dir.push(part);
        check(&dir)?;
    }
    Ok(dir)
}

/// The newest copy in `dir` (names sort by time).
fn newest_copy(dir: &Path) -> Option<PathBuf> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".md") && !n.starts_with('.'))
        .collect();
    names.sort_by_key(|n| copy_sort_key(n));
    names.last().map(|n| dir.join(n))
}

/// `20261224-101500.md` < `20261224-101500-2.md` < `20261224-101500-10.md`.
fn copy_sort_key(name: &str) -> (String, u32) {
    let stem = name.trim_end_matches(".md");
    match stem.get(15..).and_then(|rest| rest.strip_prefix('-')) {
        Some(n) => (stem[..15].to_string(), n.parse().unwrap_or(0)),
        None => (stem.to_string(), 1),
    }
}

/// Keeps `bytes` (a version of the note at `rel_path`) as a history copy and returns its path.
/// When the newest copy already holds the same bytes, nothing new is written and that copy is
/// returned. Never overwrites an existing copy.
pub fn snapshot(root: &Path, rel_path: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let dir = note_history_dir(root, rel_path)?;
    if let Some(newest) = newest_copy(&dir) {
        if fs::read(&newest).ok().as_deref() == Some(bytes) {
            return Ok(newest);
        }
    }
    fs::create_dir_all(&dir)?;
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    for n in 1..=1000u32 {
        let name = if n == 1 { format!("{stamp}.md") } else { format!("{stamp}-{n}.md") };
        let path = dir.join(name);
        let mut f = match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        let written = f.write_all(bytes).and_then(|_| f.sync_all());
        if let Err(e) = written {
            drop(f);
            let _ = fs::remove_file(&path);
            return Err(e);
        }
        return Ok(path);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        crate::tr!("이전 버전 이름을 정하지 못했습니다.", "Couldn't pick a name for the earlier version."),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Root(PathBuf);
    impl Root {
        fn new() -> Self {
            let p = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("test-tmp")
                .join(format!("history-{}", rand::random::<u64>()));
            fs::create_dir_all(&p).unwrap();
            Root(p)
        }
    }
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn copies_go_under_the_note_path_and_never_overwrite() {
        let r = Root::new();
        let a = snapshot(&r.0, "sub/n.md", b"one").unwrap();
        assert!(a.starts_with(r.0.join(".history/sub/n.md")), "{a:?}");
        assert!(a.file_name().unwrap().to_string_lossy().ends_with(".md"));
        assert_eq!(fs::read(&a).unwrap(), b"one");
        let b = snapshot(&r.0, "sub/n.md", b"two").unwrap();
        assert_ne!(a, b);
        assert_eq!(fs::read(&a).unwrap(), b"one");
        assert_eq!(fs::read(&b).unwrap(), b"two");
        let c = snapshot(&r.0, "sub/n.md", b"three").unwrap();
        assert_eq!(newest_copy(&r.0.join(".history/sub/n.md")), Some(c));
    }

    #[test]
    fn the_same_text_twice_is_one_copy() {
        let r = Root::new();
        let a = snapshot(&r.0, "n.md", b"same").unwrap();
        let b = snapshot(&r.0, "n.md", b"same").unwrap();
        assert_eq!(a, b);
        assert_eq!(fs::read_dir(r.0.join(".history/n.md")).unwrap().count(), 1);
    }

    #[test]
    fn copy_names_sort_by_time_then_number() {
        let mut v = vec!["20261224-101500-10.md", "20261224-101500.md", "20261224-101500-2.md", "20261223-235959.md"];
        v.sort_by_key(|n| copy_sort_key(n));
        assert_eq!(v, vec!["20261223-235959.md", "20261224-101500.md", "20261224-101500-2.md", "20261224-101500-10.md"]);
    }

    #[test]
    fn bad_paths_and_symlinked_history_are_refused() {
        let r = Root::new();
        assert!(snapshot(&r.0, "../x.md", b"x").is_err());
        assert!(snapshot(&r.0, "", b"x").is_err());
        fs::write(r.0.join(HISTORY_DIR), "not a folder").unwrap();
        assert!(snapshot(&r.0, "n.md", b"x").is_err());
        #[cfg(unix)]
        {
            let r2 = Root::new();
            let elsewhere = Root::new();
            std::os::unix::fs::symlink(&elsewhere.0, r2.0.join(HISTORY_DIR)).unwrap();
            assert!(snapshot(&r2.0, "n.md", b"x").is_err());
            assert_eq!(fs::read_dir(&elsewhere.0).unwrap().count(), 0);
        }
    }
}
