//! Earlier versions of notes, kept inside the notes folder so they move and sync with it:
//! `<notes>/.history/<relative note path>/<YYYYMMDD-HHMMSS>.md` (`-2`, `-3`, ... when two
//! copies are taken in the same second; the name is the local time the copy was taken).
//!
//! Like `.trash`, the folder starts with a dot, so the list, search, stats, links, graph and
//! folder APIs skip it, and no note or folder can be created or renamed into it.
//!
//! - Ordinary saves keep the text they replace at most once per note per 10 minutes
//!   (`snapshot_throttled`). Forced cases (a force overwrite, conflict "Overwrite"/"Reload",
//!   a restore, a rename, a delete, a plugin or AI write) always keep it (`snapshot`).
//!   A copy equal to the newest one is never written again.
//! - Pruning: per note after each new copy (50 per note, 90 days), and the whole folder
//!   (1 GB, oldest first) from the server's hourly check. The newest copy of a note is never
//!   removed, not even of a history folder with no note at its path (notes may still be
//!   syncing in). A note's whole history goes only with the user's delete for good (`forget`).
//! - Copies are ordered by the local time in their names. Where clocks go back an hour (DST
//!   fall-back), copies from that repeated hour may sort out of order; Korea has no DST.
//! - A rename or move takes the note's history with it (`move_history`). A delete leaves it
//!   where it is, so a note restored from the trash finds it again.

use chrono::{Local, NaiveDateTime, TimeZone};
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const HISTORY_DIR: &str = ".history";
/// Ordinary saves keep at most one copy per note in this time.
pub const THROTTLE_SECS: i64 = 10 * 60;
pub const KEEP_PER_NOTE: usize = 50;
pub const MAX_AGE_DAYS: i64 = 90;
pub const MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
/// Folder depth walked by the whole-history check (notes are at most 21 levels deep).
const MAX_WALK_DEPTH: usize = 25;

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

/// `YYYYMMDD-HHMMSS.md` or `YYYYMMDD-HHMMSS-<n>.md`: only these are copies (anything else in a
/// history folder is left alone).
pub(crate) fn is_copy_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".md") else {
        return false;
    };
    let b = stem.as_bytes();
    if b.len() < 15 || b[8] != b'-' || !b[..8].iter().chain(&b[9..15]).all(u8::is_ascii_digit) {
        return false;
    }
    match stem.get(15..) {
        Some("") => true,
        Some(rest) => rest
            .strip_prefix('-')
            .map(|n| !n.is_empty() && n.len() <= 6 && n.bytes().all(|c| c.is_ascii_digit()))
            .unwrap_or(false),
        None => false,
    }
}

fn copy_time(name: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(name.get(..15)?, "%Y%m%d-%H%M%S").ok()
}

/// The copies in `dir` (plain files with a copy name), oldest first.
fn copies_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = match fs::read_dir(dir) {
        Ok(it) => it
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| is_copy_name(n))
            .collect(),
        Err(_) => Vec::new(),
    };
    names.sort_by_key(|n| copy_sort_key(n));
    names
}

/// The newest copy in `dir` (names sort by time).
fn newest_copy(dir: &Path) -> Option<PathBuf> {
    copies_in(dir).pop().map(|n| dir.join(n))
}

/// `20261224-101500.md` < `20261224-101500-2.md` < `20261224-101500-10.md`.
pub(crate) fn copy_sort_key(name: &str) -> (String, u32) {
    let stem = name.trim_end_matches(".md");
    match stem.get(15..).and_then(|rest| rest.strip_prefix('-')) {
        Some(n) => (stem[..15].to_string(), n.parse().unwrap_or(0)),
        None => (stem.to_string(), 1),
    }
}

/// Keeps `bytes` (a version of the note at `rel_path`) as a history copy and returns its path.
/// Always (the forced cases); when the newest copy already holds the same bytes, nothing new
/// is written and that copy is returned. Never overwrites an existing copy.
pub fn snapshot(root: &Path, rel_path: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    snapshot_at(root, rel_path, bytes, Local::now().naive_local(), false)
        .map(|p| p.expect("a forced snapshot always gives a copy"))
}

/// Before an ordinary save: keeps `bytes` unless this note got a copy in the last 10 minutes.
/// `None` when no copy was needed.
pub fn snapshot_throttled(root: &Path, rel_path: &str, bytes: &[u8]) -> std::io::Result<Option<PathBuf>> {
    snapshot_at(root, rel_path, bytes, Local::now().naive_local(), true)
}

fn snapshot_at(
    root: &Path,
    rel_path: &str,
    bytes: &[u8],
    now: NaiveDateTime,
    throttle: bool,
) -> std::io::Result<Option<PathBuf>> {
    let dir = note_history_dir(root, rel_path)?;
    if let Some(newest) = newest_copy(&dir) {
        // The time first: an autosave every few seconds then never reads the copy.
        if throttle {
            let name = newest.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if let Some(t) = copy_time(&name) {
                if (now - t).num_seconds().abs() < THROTTLE_SECS {
                    return Ok(None);
                }
            }
        }
        if fs::read(&newest).ok().as_deref() == Some(bytes) {
            return Ok(Some(newest));
        }
    }
    fs::create_dir_all(&dir)?;
    let stamp = now.format("%Y%m%d-%H%M%S").to_string();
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
        prune_note_dir(&dir, now);
        return Ok(Some(path));
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        crate::tr!("이전 버전 이름을 정하지 못했습니다.", "Couldn't pick a name for the earlier version."),
    ))
}

/// Per-note pruning: copies older than 90 days, then the oldest beyond 50. The newest copy
/// stays whatever its age. Returns how many were removed.
fn prune_note_dir(dir: &Path, now: NaiveDateTime) -> usize {
    let mut names = copies_in(dir);
    let Some(_newest) = names.pop() else {
        return 0;
    };
    let mut removed = 0;
    let mut keep = Vec::new();
    for n in names {
        let too_old = copy_time(&n).map(|t| (now - t).num_days() > MAX_AGE_DAYS).unwrap_or(false);
        if too_old && fs::remove_file(dir.join(&n)).is_ok() {
            removed += 1;
        } else {
            keep.push(n);
        }
    }
    // `keep` (oldest first) plus the newest must fit in KEEP_PER_NOTE.
    let extra = (keep.len() + 1).saturating_sub(KEEP_PER_NOTE);
    for n in keep.iter().take(extra) {
        if fs::remove_file(dir.join(n)).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// The whole-history check (server start, then hourly): per-note pruning everywhere, then the
/// oldest copies go until `.history` fits in 1 GB. Returns how many copies were removed.
///
/// It never removes the newest copy of any history folder, even one with no note at its path:
/// on a machine whose sync hasn't finished, notes may arrive after their history, and a removal
/// here would sync away. A note's whole history goes only when the user deletes it for good
/// (`forget`).
pub fn prune_all(root: &Path) -> usize {
    prune_all_at(root, MAX_TOTAL_BYTES, Local::now().naive_local())
}

/// `path` of a folder below `.history`, as a note path (`a/b.md`).
fn rel_of(top: &Path, dir: &Path) -> Option<String> {
    let rel = dir.strip_prefix(top).ok()?.to_string_lossy().replace('\\', "/");
    (!rel.is_empty()).then_some(rel)
}

/// A note lives at `rel` (a plain file, never a link).
pub(crate) fn note_lives(root: &Path, rel: &str) -> bool {
    fs::symlink_metadata(root.join(rel)).map(|m| m.is_file()).unwrap_or(false)
}

fn remove_copies(dir: &Path) -> usize {
    copies_in(dir).iter().filter(|n| fs::remove_file(dir.join(n)).is_ok()).count()
}

fn prune_all_at(root: &Path, cap: u64, now: NaiveDateTime) -> usize {
    let top = root.join(HISTORY_DIR);
    match fs::symlink_metadata(&top) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
        _ => return 0,
    }
    let mut removed = 0;
    let mut total: u64 = 0;
    // (time key, size, path) of every copy that is not its note's newest.
    let mut candidates: Vec<((String, u32), u64, PathBuf)> = Vec::new();
    let mut stack = vec![(top, 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() && depth < MAX_WALK_DEPTH {
                stack.push((e.path(), depth + 1));
            }
        }
        {
            // Never while a save, rename or trash action moves or removes history.
            let _lock = crate::notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            removed += prune_note_dir(&dir, now);
        }
        let mut names = copies_in(&dir);
        let newest = names.pop();
        for n in names.iter().chain(newest.iter()) {
            let size = fs::metadata(dir.join(n)).map(|m| m.len()).unwrap_or(0);
            total += size;
            if Some(n) != newest.as_ref() {
                candidates.push((copy_sort_key(n), size, dir.join(n)));
            }
        }
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    for (_, size, path) in candidates {
        if total <= cap {
            break;
        }
        let _lock = crate::notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        if fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
            removed += 1;
        }
    }
    removed
}

/// After a note (or a folder of notes) was deleted for good: removes the earlier versions at
/// `rel` (for a folder: of every note below it), except where a note lives now or `keep` says
/// something still refers to the path. Returns how many notes' histories were removed.
pub fn forget(root: &Path, rel: &str, folder: bool, keep: &dyn Fn(&str) -> bool) -> usize {
    let Ok(base) = note_history_dir(root, rel) else {
        return 0;
    };
    if !fs::symlink_metadata(&base).map(|m| m.is_dir()).unwrap_or(false) {
        return 0;
    }
    let top = root.join(HISTORY_DIR);
    let mut dirs = Vec::new();
    let mut stack = vec![(base.clone(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if folder && depth < MAX_WALK_DEPTH {
            if let Ok(entries) = fs::read_dir(&dir) {
                for e in entries.flatten() {
                    if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        stack.push((e.path(), depth + 1));
                    }
                }
            }
        }
        dirs.push((dir, depth));
    }
    let mut forgotten = 0;
    for (dir, depth) in &dirs {
        // A folder's own history folder holds copies of a note with the folder's name (a
        // folder `x.md` next to a note `x.md`), which is not inside the folder.
        if folder && *depth == 0 {
            continue;
        }
        let Some(drel) = rel_of(&top, dir) else { continue };
        if copies_in(dir).is_empty() || note_lives(root, &drel) || keep(&drel) {
            continue;
        }
        if remove_copies(dir) > 0 {
            forgotten += 1;
        }
    }
    // Empty folders left behind go too, deepest first.
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    for (dir, _) in dirs {
        let _ = fs::remove_dir(dir);
    }
    forgotten
}

#[derive(Debug, Serialize)]
pub struct Version {
    /// The copy's file name (pass it back to read or restore it).
    pub id: String,
    /// When the copy was taken (local time, RFC 3339).
    pub time: String,
    pub size: u64,
}

/// The note's copies, newest first.
pub fn list(root: &Path, rel_path: &str) -> std::io::Result<Vec<Version>> {
    let dir = note_history_dir(root, rel_path)?;
    let mut out: Vec<Version> = copies_in(&dir)
        .into_iter()
        .rev()
        .map(|id| {
            let size = fs::metadata(dir.join(&id)).map(|m| m.len()).unwrap_or(0);
            let time = copy_time(&id)
                .and_then(|t| Local.from_local_datetime(&t).earliest())
                .map(|t| t.to_rfc3339())
                .unwrap_or_default();
            Version { id, time, size }
        })
        .collect();
    out.truncate(1000);
    Ok(out)
}

/// The bytes of one copy. `id` must be a copy name in this note's history folder.
pub fn read_copy(root: &Path, rel_path: &str, id: &str) -> std::io::Result<Vec<u8>> {
    if !is_copy_name(id) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            crate::tr!("이전 버전을 찾을 수 없습니다.", "That earlier version wasn't found."),
        ));
    }
    let path = note_history_dir(root, rel_path)?.join(id);
    match fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() => fs::read(&path),
        _ => Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            crate::tr!("이전 버전을 찾을 수 없습니다.", "That earlier version wasn't found."),
        )),
    }
}

/// After a note moved from `from` to `to`: its copies move along. Copies already at `to` stay;
/// a name taken there gets the next free `-<n>`. Only copy files move (a folder with the same
/// name as the note keeps its own history inside).
pub fn move_history(root: &Path, from: &str, to: &str) -> std::io::Result<()> {
    let src = note_history_dir(root, from)?;
    let dst = note_history_dir(root, to)?;
    if fs::symlink_metadata(&src).is_err() {
        return Ok(());
    }
    if fs::symlink_metadata(&dst).is_ok() && crate::notes::is_same_file(&src, &dst) {
        // Only the letter case changed on a case-insensitive disk: rename through a temp name.
        if src == dst {
            return Ok(());
        }
        let tmp = src.with_file_name(format!(".mtl-move-{}", rand::random::<u32>()));
        fs::rename(&src, &tmp)?;
        if let Err(e) = fs::rename(&tmp, &dst) {
            let _ = fs::rename(&tmp, &src);
            return Err(e);
        }
        return Ok(());
    }
    fs::create_dir_all(&dst)?;
    for name in copies_in(&src) {
        let from_path = src.join(&name);
        let stamp = name[..15].to_string();
        let mut moved = false;
        for n in 1..=1000u32 {
            let candidate = if n == 1 { name.clone() } else { format!("{stamp}-{n}.md") };
            match crate::notes::rename_no_replace(&from_path, &dst.join(&candidate)) {
                Ok(()) => {
                    moved = true;
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        if !moved {
            return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
        }
    }
    let _ = fs::remove_dir(&src);
    Ok(())
}

/// Like `move_history`, but the copies also stay at `from` (another trash item still refers to
/// that path). Never overwrites a copy at `to`.
pub fn copy_history(root: &Path, from: &str, to: &str) -> std::io::Result<()> {
    let src = note_history_dir(root, from)?;
    let dst = note_history_dir(root, to)?;
    if fs::symlink_metadata(&src).is_err() || src == dst {
        return Ok(());
    }
    if fs::symlink_metadata(&dst).is_ok() && crate::notes::is_same_file(&src, &dst) {
        return Ok(()); // the same folder on a case-insensitive disk
    }
    fs::create_dir_all(&dst)?;
    for name in copies_in(&src) {
        let bytes = fs::read(src.join(&name))?;
        let stamp = name[..15].to_string();
        let mut done = false;
        for n in 1..=1000u32 {
            let candidate = if n == 1 { name.clone() } else { format!("{stamp}-{n}.md") };
            let path = dst.join(&candidate);
            let mut f = match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            };
            if let Err(e) = f.write_all(&bytes).and_then(|_| f.sync_all()) {
                drop(f);
                let _ = fs::remove_file(&path);
                return Err(e);
            }
            done = true;
            break;
        }
        if !done {
            return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
        }
    }
    Ok(())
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

    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y%m%d-%H%M%S").unwrap()
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .map(|it| it.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect())
            .unwrap_or_default();
        v.sort_by_key(|n| copy_sort_key(n));
        v
    }

    // S-H2: ordinary saves keep a copy at most once per note per 10 minutes.
    #[test]
    fn ordinary_saves_keep_one_copy_per_ten_minutes() {
        let r = Root::new();
        let t0 = at("20261224-100000");
        assert!(snapshot_at(&r.0, "n.md", b"v1", t0, true).unwrap().is_some());
        assert!(snapshot_at(&r.0, "n.md", b"v2", at("20261224-100500"), true).unwrap().is_none());
        assert!(snapshot_at(&r.0, "n.md", b"v3", at("20261224-100959"), true).unwrap().is_none());
        assert!(snapshot_at(&r.0, "n.md", b"v4", at("20261224-101000"), true).unwrap().is_some());
        // Forced copies ignore the 10 minutes.
        assert!(snapshot_at(&r.0, "n.md", b"v5", at("20261224-101001"), false).unwrap().is_some());
        // Another note has its own 10 minutes.
        assert!(snapshot_at(&r.0, "m.md", b"m", at("20261224-101002"), true).unwrap().is_some());
        assert_eq!(names(&r.0.join(".history/n.md")), vec!["20261224-100000.md", "20261224-101000.md", "20261224-101001.md"]);
    }

    #[test]
    fn the_same_text_as_the_newest_copy_is_not_kept_again() {
        let r = Root::new();
        snapshot_at(&r.0, "n.md", b"same", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "n.md", b"same", at("20261224-120000"), true).unwrap();
        snapshot_at(&r.0, "n.md", b"same", at("20261224-120001"), false).unwrap();
        assert_eq!(names(&r.0.join(".history/n.md")).len(), 1);
    }

    // S-H2: keep 50 per note, drop copies older than 90 days, never the newest one.
    #[test]
    fn pruning_keeps_fifty_and_ninety_days_but_always_the_newest() {
        let r = Root::new();
        let dir = r.0.join(".history/n.md");
        fs::create_dir_all(&dir).unwrap();
        for i in 0..60 {
            fs::write(dir.join(format!("20261201-10{:02}00.md", i)), format!("{i}")).unwrap();
        }
        fs::write(dir.join("20260101-000000.md"), "very old").unwrap();
        fs::write(dir.join("notes.txt"), "not ours").unwrap();
        prune_note_dir(&dir, at("20261224-100000"));
        let left = names(&dir);
        assert_eq!(left.len(), 51, "{left:?}"); // 50 copies + the foreign file
        assert!(left.contains(&"notes.txt".to_string()));
        assert!(!left.contains(&"20260101-000000.md".to_string()));
        assert!(!left.contains(&"20261201-100000.md".to_string()));
        assert!(left.contains(&"20261201-105900.md".to_string()));

        // A note whose only copy is old keeps it.
        let lone = r.0.join(".history/old.md");
        fs::create_dir_all(&lone).unwrap();
        fs::write(lone.join("20200101-000000.md"), "x").unwrap();
        fs::write(lone.join("20200101-000001.md"), "y").unwrap();
        prune_note_dir(&lone, at("20261224-100000"));
        assert_eq!(names(&lone), vec!["20200101-000001.md"]);
    }

    // S-H2: `.history` as a whole stays under its size cap, oldest first, newest copies kept.
    #[test]
    fn the_whole_history_is_capped_oldest_first() {
        let r = Root::new();
        let a = r.0.join(".history/a.md");
        let b = r.0.join(".history/sub/b.md");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::write(a.join("20261220-000000.md"), vec![b'a'; 100]).unwrap();
        fs::write(a.join("20261223-000000.md"), vec![b'a'; 100]).unwrap();
        fs::write(b.join("20261221-000000.md"), vec![b'b'; 100]).unwrap();
        fs::write(b.join("20261222-000000.md"), vec![b'b'; 100]).unwrap();
        // 400 bytes, cap 250: the two oldest non-newest go (a/1220 then b/1221).
        prune_all_at(&r.0, 250, at("20261224-000000"));
        assert_eq!(names(&a), vec!["20261223-000000.md"]);
        assert_eq!(names(&b), vec!["20261222-000000.md"]);
        // A cap below the newest copies never removes them.
        prune_all_at(&r.0, 1, at("20261224-000000"));
        assert_eq!(names(&a).len() + names(&b).len(), 2);
    }

    #[test]
    fn listing_and_reading_copies() {
        let r = Root::new();
        snapshot_at(&r.0, "sub/n.md", b"first", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "sub/n.md", b"second!", at("20261224-110000"), false).unwrap();
        let v = list(&r.0, "sub/n.md").unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].id, "20261224-110000.md", "newest first");
        assert_eq!(v[0].size, 7);
        assert!(v[0].time.starts_with("2026-12-24T11:00:00"), "{}", v[0].time);
        assert_eq!(read_copy(&r.0, "sub/n.md", "20261224-100000.md").unwrap(), b"first");
        for bad in ["../x.md", "20261224-100000", ".x.md", "a/20261224-100000.md", "20261224-1000001.md"] {
            assert!(read_copy(&r.0, "sub/n.md", bad).is_err(), "{bad}");
        }
        assert!(list(&r.0, "none.md").unwrap().is_empty());
    }

    // S-H2: a rename moves the note's history with it (merging into an existing one).
    #[test]
    fn moving_history_follows_the_note_and_merges() {
        let r = Root::new();
        snapshot_at(&r.0, "a.md", b"a1", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "a.md", b"a2", at("20261224-110000"), false).unwrap();
        move_history(&r.0, "a.md", "dir/b.md").unwrap();
        assert!(!r.0.join(".history/a.md").exists());
        assert_eq!(names(&r.0.join(".history/dir/b.md")), vec!["20261224-100000.md", "20261224-110000.md"]);

        // Target already has copies, one with the same name: nothing is overwritten.
        snapshot_at(&r.0, "c.md", b"c1", at("20261224-100000"), false).unwrap();
        move_history(&r.0, "c.md", "dir/b.md").unwrap();
        let merged = names(&r.0.join(".history/dir/b.md"));
        assert_eq!(merged.len(), 3, "{merged:?}");
        let texts: Vec<Vec<u8>> = merged.iter().map(|n| fs::read(r.0.join(".history/dir/b.md").join(n)).unwrap()).collect();
        assert!(texts.contains(&b"c1".to_vec()) && texts.contains(&b"a1".to_vec()));
        // No history: nothing to do.
        move_history(&r.0, "none.md", "x.md").unwrap();
        assert!(!r.0.join(".history/x.md").exists());
    }

    #[test]
    fn moving_history_for_a_letter_case_change() {
        let r = Root::new();
        snapshot_at(&r.0, "Note.md", b"x", at("20261224-100000"), false).unwrap();
        move_history(&r.0, "Note.md", "note.md").unwrap();
        let names_here: Vec<String> = fs::read_dir(r.0.join(HISTORY_DIR))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names_here, vec!["note.md"]);
        assert_eq!(list(&r.0, "note.md").unwrap().len(), 1);
    }

    // Fix round 1 (I2): history of notes deleted for good goes with them, unless a note lives
    // at that path (or something still refers to it).
    #[test]
    fn forget_removes_history_only_where_no_note_lives() {
        let r = Root::new();
        snapshot_at(&r.0, "gone.md", b"secret", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "dir/a.md", b"a", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "dir/live.md", b"l", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "dir/sub/b.md", b"b", at("20261224-100000"), false).unwrap();
        fs::create_dir_all(r.0.join("dir")).unwrap();
        fs::write(r.0.join("dir/live.md"), "a live note").unwrap();
        let none = |_: &str| false;
        assert_eq!(forget(&r.0, "gone.md", false, &none), 1);
        assert!(!r.0.join(".history/gone.md").exists());
        // A folder: every note under it, except the one that lives there now.
        assert_eq!(forget(&r.0, "dir", true, &none), 2);
        assert!(r.0.join(".history/dir/live.md").exists());
        assert!(!r.0.join(".history/dir/a.md").exists());
        assert!(!r.0.join(".history/dir/sub").exists());
        // Something else still refers to the path: kept.
        snapshot_at(&r.0, "kept.md", b"k", at("20261224-100000"), false).unwrap();
        assert_eq!(forget(&r.0, "kept.md", false, &|p: &str| p == "kept.md"), 0);
        assert!(r.0.join(".history/kept.md").exists());
        // Bad paths do nothing.
        assert_eq!(forget(&r.0, "../x", false, &none), 0);
    }

    // Fix round 2: pruning never removes a note's whole history, even when no note is at its
    // path (on a fresh machine the notes may still be syncing in). Only the user's permanent
    // delete / empty trash removes it (`forget`).
    #[test]
    fn pruning_keeps_the_newest_copy_of_history_without_a_note() {
        let r = Root::new();
        snapshot_at(&r.0, "orphan.md", b"one", at("20260101-000000"), false).unwrap();
        snapshot_at(&r.0, "orphan.md", b"two", at("20260301-000000"), false).unwrap();
        prune_all_at(&r.0, MAX_TOTAL_BYTES, at("20261224-100000"));
        assert_eq!(names(&r.0.join(".history/orphan.md")), vec!["20260301-000000.md"]);
        prune_all_at(&r.0, 1, at("20261224-100000"));
        assert_eq!(names(&r.0.join(".history/orphan.md")).len(), 1);
    }

    // Fix round 2: copying (not moving) history, for a restore while another trash item still
    // refers to the old path.
    #[test]
    fn copying_history_leaves_the_source() {
        let r = Root::new();
        snapshot_at(&r.0, "a.md", b"a1", at("20261224-100000"), false).unwrap();
        snapshot_at(&r.0, "b.md", b"b1", at("20261224-100000"), false).unwrap();
        copy_history(&r.0, "a.md", "b.md").unwrap();
        assert_eq!(names(&r.0.join(".history/a.md")), vec!["20261224-100000.md"]);
        let to = names(&r.0.join(".history/b.md"));
        assert_eq!(to.len(), 2, "{to:?}");
        let texts: Vec<Vec<u8>> = to.iter().map(|n| fs::read(r.0.join(".history/b.md").join(n)).unwrap()).collect();
        assert!(texts.contains(&b"a1".to_vec()) && texts.contains(&b"b1".to_vec()));
        copy_history(&r.0, "none.md", "c.md").unwrap();
        assert!(!r.0.join(".history/c.md").exists());
    }
}
