//! Pure 3-way Google Drive sync engine (shared by desktop and mobile).
//!
//! No HTTP client lives here: callers supply a `DriveApi` implementation (reqwest on desktop,
//! JNI/HttpURLConnection on Android later, or an in-memory fake in tests).

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::atomic_write_bytes;
use crate::notes;
use crate::sync::hash::md5_hex;

pub const DRIVE_ROOT_FOLDER: &str = "MyTinyLibrary";
pub const SYNC_STATE_FILE: &str = "sync_state.json";
/// Files larger than 50 MB are skipped so a stray archive never clogs sync.
pub const MAX_SYNC_FILE_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemoteFile {
    pub id: String,
    /// Relative path inside `MyTinyLibrary/` with `/` separators.
    pub rel_path: String,
    pub md5: String,
    pub modified_time: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncEntry {
    pub file_id: String,
    pub md5: String,
    pub modified_time: String,
    pub size: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncState {
    pub root_folder_id: Option<String>,
    pub change_token: Option<String>,
    pub last_sync_at: Option<String>,
    #[serde(default)]
    pub entries: BTreeMap<String, SyncEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncSummary {
    pub uploaded: usize,
    pub downloaded: usize,
    pub conflicts: usize,
    pub trashed_local: usize,
    pub trashed_remote: usize,
    pub skipped: usize,
    pub unchanged: bool,
    pub last_sync_at: String,
}

/// Minimal Drive operations needed by the 3-way sync engine.
pub trait DriveApi {
    fn find_or_create_root_folder(&self, name: &str) -> Result<String, String>;
    fn list_tree(&self, root_id: &str) -> Result<Vec<RemoteFile>, String>;
    fn download_file(&self, file_id: &str) -> Result<Vec<u8>, String>;
    fn upload_file(
        &self,
        root_id: &str,
        existing_id: Option<&str>,
        rel_path: &str,
        bytes: &[u8],
    ) -> Result<RemoteFile, String>;
    fn trash_file(&self, file_id: &str) -> Result<(), String>;
    /// Cheap incremental check (`changes.list`). Returns `(has_remote_changes, next_change_token)`.
    fn check_changes(&self, _change_token: Option<&str>) -> Result<(bool, Option<String>), String> {
        Ok((true, None))
    }
}

const SYNC_EXTENSIONS: &[&str] = &[
    "md", "markdown", "html", "htm", "pdf", "png", "jpg", "jpeg", "gif", "webp", "svg", "avif",
];

const WINDOWS_RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn is_valid_segment(seg: &str) -> bool {
    if seg.is_empty() || seg.starts_with('.') || seg == ".." {
        return false;
    }
    if seg.ends_with([' ', '.']) {
        return false;
    }
    if seg.chars().any(|c| matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*') || c.is_control()) {
        return false;
    }
    let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
    !WINDOWS_RESERVED.contains(&stem.as_str())
}

/// Whether a relative path (`/`-separated) is eligible for sync: no hidden segments (`.history`,
/// `.trash`, dotfiles), no traversal, cross-platform safe (including Windows), and an allowed
/// study-material/asset extension.
pub fn is_syncable_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return false;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.is_empty() || parts.len() > 24 {
        return false;
    }
    for seg in &parts {
        if !is_valid_segment(seg) {
            return false;
        }
    }
    let file_name = *parts.last().unwrap();
    let Some((_, ext)) = file_name.rsplit_once('.') else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    SYNC_EXTENSIONS.contains(&lower.as_str())
}

struct LocalFile {
    path: PathBuf,
    md5: String,
}

fn scan_local(root: &Path) -> Result<(BTreeMap<String, LocalFile>, usize), String> {
    let mut files = BTreeMap::new();
    let mut skipped = 0usize;
    if !root.exists() {
        return Ok((files, skipped));
    }
    walk_local(root, root, &mut files, &mut skipped)?;
    Ok((files, skipped))
}

fn walk_local(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, LocalFile>,
    skipped: &mut usize,
) -> Result<(), String> {
    let rd = fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_local(root, &path, out, skipped)?;
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let Ok(rel_os) = path.strip_prefix(root) else {
            continue;
        };
        let rel = rel_os.to_string_lossy().replace('\\', "/");
        if !is_syncable_rel(&rel) {
            continue;
        }
        if meta.len() > MAX_SYNC_FILE_BYTES {
            *skipped += 1;
            continue;
        }
        let bytes = fs::read(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
        out.insert(
            rel,
            LocalFile {
                path,
                md5: md5_hex(&bytes),
            },
        );
    }
    Ok(())
}

/// Builds a non-overwriting conflict copy path next to `rel`:
/// `folder/note.md` -> `folder/note (충돌 2026-12-24 1505).md` (with ` (2)` if taken).
pub fn conflict_rel_path(root: &Path, rel: &str, stamp: &str) -> String {
    let (dir, file) = match rel.rsplit_once('/') {
        Some((d, f)) => (Some(d), f),
        None => (None, rel),
    };
    let (stem, ext) = match file.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (file, String::new()),
    };
    let make = |suffix: &str| {
        let name = format!("{stem} (충돌 {stamp}{suffix}){ext}");
        match dir {
            Some(d) => format!("{d}/{name}"),
            None => name,
        }
    };
    let first = make("");
    if !rel_to_path(root, &first).exists() {
        return first;
    }
    for n in 2u32..1000 {
        let cand = make(&format!(" {n}"));
        if !rel_to_path(root, &cand).exists() {
            return cand;
        }
    }
    make(" copy")
}

fn rel_to_path(root: &Path, rel: &str) -> PathBuf {
    let mut p = root.to_path_buf();
    for seg in rel.split('/') {
        p.push(seg);
    }
    p
}

fn write_local_file(root: &Path, rel: &str, bytes: &[u8]) -> Result<(), String> {
    let dest = rel_to_path(root, rel);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create_dir_all {}: {e}", parent.display()))?;
    }
    atomic_write_bytes(&dest, bytes, false).map_err(|e| format!("write {}: {e}", dest.display()))
}

pub fn load_state(data_dir: &Path) -> SyncState {
    let p = data_dir.join(SYNC_STATE_FILE);
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_state(data_dir: &Path, state: &SyncState) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("create_dir_all: {e}"))?;
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    atomic_write_bytes(&data_dir.join(SYNC_STATE_FILE), &bytes, false).map_err(|e| e.to_string())
}

/// Runs one 3-way sync pass between `notes_root` and Google Drive.
/// When `poll_only` is true (periodic background check), uses `api.check_changes` first and skips
/// the full remote tree listing when neither remote nor local files changed.
pub fn sync_once(notes_root: &Path, data_dir: &Path, api: &dyn DriveApi) -> Result<SyncSummary, String> {
    sync_with_options(notes_root, data_dir, api, false)
}

pub fn sync_with_options(
    notes_root: &Path,
    data_dir: &Path,
    api: &dyn DriveApi,
    poll_only: bool,
) -> Result<SyncSummary, String> {
    let mut state = load_state(data_dir);
    let (local_map, mut skipped) = scan_local(notes_root)?;

    let mut next_change_token = state.change_token.clone();
    if poll_only && state.root_folder_id.is_some() && state.change_token.is_some() {
        let local_unchanged = local_map.len() == state.entries.len()
            && local_map
                .iter()
                .all(|(k, l)| state.entries.get(k).is_some_and(|e| e.md5 == l.md5));
        if local_unchanged {
            let (has_remote, new_tok) = api.check_changes(state.change_token.as_deref())?;
            if let Some(t) = new_tok {
                next_change_token = Some(t);
            }
            if !has_remote {
                let now_iso = chrono::Utc::now().to_rfc3339();
                state.change_token = next_change_token;
                state.last_sync_at = Some(now_iso.clone());
                save_state(data_dir, &state)?;
                return Ok(SyncSummary {
                    skipped,
                    unchanged: true,
                    last_sync_at: now_iso,
                    ..SyncSummary::default()
                });
            }
        }
    }

    let root_id = match state.root_folder_id.clone() {
        Some(id) => id,
        None => {
            let id = api.find_or_create_root_folder(DRIVE_ROOT_FOLDER)?;
            state.root_folder_id = Some(id.clone());
            id
        }
    };

    if let Ok((_, Some(tok))) = api.check_changes(None) {
        next_change_token = Some(tok);
    }

    let remote_list = api.list_tree(&root_id)?;
    let mut remote_map: BTreeMap<String, RemoteFile> = BTreeMap::new();
    for rf in remote_list {
        if !is_syncable_rel(&rf.rel_path) {
            continue;
        }
        if rf.size > MAX_SYNC_FILE_BYTES {
            skipped += 1;
            continue;
        }
        // Keep the newest when duplicates with the same path exist on Drive.
        match remote_map.get(&rf.rel_path) {
            Some(prev) if prev.modified_time >= rf.modified_time => {}
            _ => {
                remote_map.insert(rf.rel_path.clone(), rf);
            }
        }
    }

    let mut all_paths: BTreeSet<String> = BTreeSet::new();
    all_paths.extend(local_map.keys().cloned());
    all_paths.extend(remote_map.keys().cloned());
    all_paths.extend(state.entries.keys().cloned());

    let stamp = chrono::Local::now().format("%Y-%m-%d %H%M").to_string();
    let mut summary = SyncSummary {
        skipped,
        ..SyncSummary::default()
    };
    let mut next_entries: BTreeMap<String, SyncEntry> = BTreeMap::new();

    for rel in all_paths {
        let loc = local_map.get(&rel);
        let rem = remote_map.get(&rel);
        let prev = state.entries.get(&rel);

        match (loc, rem, prev) {
            // Both exist
            (Some(l), Some(r), Some(p)) => {
                if l.md5 == r.md5 {
                    next_entries.insert(rel, entry_from_remote(r));
                } else {
                    let local_changed = l.md5 != p.md5;
                    let remote_changed = r.md5 != p.md5;
                    match (local_changed, remote_changed) {
                        (false, false) => {
                            next_entries.insert(rel, entry_from_remote(r));
                        }
                        (true, false) => {
                            let bytes = fs::read(&l.path).map_err(|e| format!("read {rel}: {e}"))?;
                            let uploaded = api.upload_file(&root_id, Some(&r.id), &rel, &bytes)?;
                            summary.uploaded += 1;
                            next_entries.insert(rel, entry_from_remote(&uploaded));
                        }
                        (false, true) => {
                            let bytes = api.download_file(&r.id)?;
                            write_local_file(notes_root, &rel, &bytes)?;
                            summary.downloaded += 1;
                            next_entries.insert(rel, entry_from_remote(r));
                        }
                        (true, true) => {
                            // Conflict: preserve remote copy beside local, keep local untouched.
                            let remote_bytes = api.download_file(&r.id)?;
                            let conflict_rel = conflict_rel_path(notes_root, &rel, &stamp);
                            write_local_file(notes_root, &conflict_rel, &remote_bytes)?;
                            // Upload local to the original path and upload the conflict copy so both devices see both.
                            let local_bytes = fs::read(&l.path).map_err(|e| format!("read {rel}: {e}"))?;
                            let uploaded = api.upload_file(&root_id, Some(&r.id), &rel, &local_bytes)?;
                            let uploaded_conflict =
                                api.upload_file(&root_id, None, &conflict_rel, &remote_bytes)?;
                            summary.conflicts += 1;
                            next_entries.insert(rel, entry_from_remote(&uploaded));
                            next_entries.insert(conflict_rel, entry_from_remote(&uploaded_conflict));
                        }
                    }
                }
            }
            // Both exist, never synced before
            (Some(l), Some(r), None) => {
                if l.md5 == r.md5 {
                    next_entries.insert(rel, entry_from_remote(r));
                } else {
                    let remote_bytes = api.download_file(&r.id)?;
                    let conflict_rel = conflict_rel_path(notes_root, &rel, &stamp);
                    write_local_file(notes_root, &conflict_rel, &remote_bytes)?;
                    let local_bytes = fs::read(&l.path).map_err(|e| format!("read {rel}: {e}"))?;
                    let uploaded = api.upload_file(&root_id, Some(&r.id), &rel, &local_bytes)?;
                    let uploaded_conflict =
                        api.upload_file(&root_id, None, &conflict_rel, &remote_bytes)?;
                    summary.conflicts += 1;
                    next_entries.insert(rel, entry_from_remote(&uploaded));
                    next_entries.insert(conflict_rel, entry_from_remote(&uploaded_conflict));
                }
            }
            // Local only, never synced -> new local file -> upload
            (Some(l), None, None) => {
                let bytes = fs::read(&l.path).map_err(|e| format!("read {rel}: {e}"))?;
                let uploaded = api.upload_file(&root_id, None, &rel, &bytes)?;
                summary.uploaded += 1;
                next_entries.insert(rel, entry_from_remote(&uploaded));
            }
            // Local only, previously synced -> remote was deleted
            (Some(l), None, Some(p)) => {
                if l.md5 == p.md5 {
                    // Remote deleted, local untouched -> move local to .trash
                    notes::move_to_trash(notes_root, &l.path)
                        .map_err(|e| format!("trash {rel}: {e}"))?;
                    summary.trashed_local += 1;
                } else {
                    // Local edited after remote delete -> preserve local edit by re-uploading
                    let bytes = fs::read(&l.path).map_err(|e| format!("read {rel}: {e}"))?;
                    let uploaded = api.upload_file(&root_id, None, &rel, &bytes)?;
                    summary.uploaded += 1;
                    next_entries.insert(rel, entry_from_remote(&uploaded));
                }
            }
            // Remote only, never synced -> new remote file -> download
            (None, Some(r), None) => {
                let bytes = api.download_file(&r.id)?;
                write_local_file(notes_root, &rel, &bytes)?;
                summary.downloaded += 1;
                next_entries.insert(rel, entry_from_remote(r));
            }
            // Remote only, previously synced -> local was deleted
            (None, Some(r), Some(p)) => {
                if r.md5 == p.md5 {
                    // Local deleted, remote untouched -> trash on Drive
                    api.trash_file(&r.id)?;
                    summary.trashed_remote += 1;
                } else {
                    // Remote edited after local delete -> restore remote edit locally
                    let bytes = api.download_file(&r.id)?;
                    write_local_file(notes_root, &rel, &bytes)?;
                    summary.downloaded += 1;
                    next_entries.insert(rel, entry_from_remote(r));
                }
            }
            // Both gone -> drop from sync_state
            (None, None, _) => {}
        }
    }

    let now_iso = chrono::Utc::now().to_rfc3339();
    state.entries = next_entries;
    state.change_token = next_change_token;
    state.last_sync_at = Some(now_iso.clone());
    save_state(data_dir, &state)?;
    summary.last_sync_at = now_iso;
    Ok(summary)
}

fn entry_from_remote(r: &RemoteFile) -> SyncEntry {
    SyncEntry {
        file_id: r.id.clone(),
        md5: r.md5.clone(),
        modified_time: r.modified_time.clone(),
        size: r.size,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeDrive {
        files: Mutex<BTreeMap<String, (RemoteFile, Vec<u8>)>>,
        trashed: Mutex<Vec<String>>,
        next_id: Mutex<u32>,
    }

    impl FakeDrive {
        fn new() -> Self {
            Self {
                files: Mutex::new(BTreeMap::new()),
                trashed: Mutex::new(Vec::new()),
                next_id: Mutex::new(1),
            }
        }
        fn put(&self, rel: &str, bytes: &[u8]) -> String {
            let mut id_g = self.next_id.lock().unwrap();
            let id = format!("f{}", *id_g);
            *id_g += 1;
            let rf = RemoteFile {
                id: id.clone(),
                rel_path: rel.to_string(),
                md5: md5_hex(bytes),
                modified_time: "2026-12-24T00:00:00Z".to_string(),
                size: bytes.len() as u64,
            };
            self.files.lock().unwrap().insert(id.clone(), (rf, bytes.to_vec()));
            id
        }
        fn edit(&self, id: &str, bytes: &[u8]) {
            let mut g = self.files.lock().unwrap();
            let (rf, data) = g.get_mut(id).unwrap();
            rf.md5 = md5_hex(bytes);
            rf.size = bytes.len() as u64;
            rf.modified_time = "2026-12-24T01:00:00Z".to_string();
            *data = bytes.to_vec();
        }
        fn remove(&self, id: &str) {
            self.files.lock().unwrap().remove(id);
        }
        fn content_by_rel(&self, rel: &str) -> Option<Vec<u8>> {
            self.files
                .lock()
                .unwrap()
                .values()
                .find(|(rf, _)| rf.rel_path == rel)
                .map(|(_, b)| b.clone())
        }
    }

    impl DriveApi for FakeDrive {
        fn find_or_create_root_folder(&self, _name: &str) -> Result<String, String> {
            Ok("root-1".to_string())
        }
        fn list_tree(&self, _root_id: &str) -> Result<Vec<RemoteFile>, String> {
            Ok(self.files.lock().unwrap().values().map(|(rf, _)| rf.clone()).collect())
        }
        fn download_file(&self, file_id: &str) -> Result<Vec<u8>, String> {
            self.files
                .lock()
                .unwrap()
                .get(file_id)
                .map(|(_, b)| b.clone())
                .ok_or_else(|| format!("missing {file_id}"))
        }
        fn upload_file(
            &self,
            _root_id: &str,
            existing_id: Option<&str>,
            rel_path: &str,
            bytes: &[u8],
        ) -> Result<RemoteFile, String> {
            let id = match existing_id {
                Some(id) => id.to_string(),
                None => {
                    let mut id_g = self.next_id.lock().unwrap();
                    let id = format!("f{}", *id_g);
                    *id_g += 1;
                    id
                }
            };
            let rf = RemoteFile {
                id: id.clone(),
                rel_path: rel_path.to_string(),
                md5: md5_hex(bytes),
                modified_time: "2026-12-24T02:00:00Z".to_string(),
                size: bytes.len() as u64,
            };
            self.files.lock().unwrap().insert(id, (rf.clone(), bytes.to_vec()));
            Ok(rf)
        }
        fn trash_file(&self, file_id: &str) -> Result<(), String> {
            self.files.lock().unwrap().remove(file_id);
            self.trashed.lock().unwrap().push(file_id.to_string());
            Ok(())
        }
    }

    fn tmp_dirs(tag: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "mtl-sync-test-{tag}-{}-{}",
            std::process::id(),
            crate::launch::random_hex(4)
        ));
        let notes = base.join("notes");
        let data = base.join("data");
        fs::create_dir_all(&notes).unwrap();
        fs::create_dir_all(&data).unwrap();
        (notes, data)
    }

    #[test]
    fn syncable_filter_excludes_hidden_and_unknown_extensions() {
        assert!(is_syncable_rel("a.md"));
        assert!(is_syncable_rel("sub/dir/lecture.HTML"));
        assert!(is_syncable_rel("assets/pic.png"));
        assert!(!is_syncable_rel(".history/a.md"));
        assert!(!is_syncable_rel(".trash/a.md"));
        assert!(!is_syncable_rel("../escape.md"));
        assert!(!is_syncable_rel("notes.exe"));
        // Windows-illegal characters, trailing dot/space, and reserved device names
        assert!(!is_syncable_rel("bad:name.md"));
        assert!(!is_syncable_rel("dir/a?b.md"));
        assert!(!is_syncable_rel("dir/trail.md "));
        assert!(!is_syncable_rel("dir/trail.md."));
        assert!(!is_syncable_rel("dir /a.md"));
        assert!(!is_syncable_rel("CON.md"));
        assert!(!is_syncable_rel("sub/nul.html"));
    }

    #[test]
    fn upload_new_local_and_download_new_remote() {
        let (notes, data) = tmp_dirs("updown");
        fs::write(notes.join("local.md"), b"# Local").unwrap();
        let drive = FakeDrive::new();
        drive.put("sub/remote.md", b"# Remote");

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!((s.uploaded, s.downloaded, s.conflicts), (1, 1, 0));
        assert_eq!(drive.content_by_rel("local.md").unwrap(), b"# Local");
        assert_eq!(fs::read(notes.join("sub/remote.md")).unwrap(), b"# Remote");

        // Second pass with no changes is a no-op.
        let s2 = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!((s2.uploaded, s2.downloaded, s2.conflicts), (0, 0, 0));
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn conflict_preserves_both_versions_without_overwriting() {
        let (notes, data) = tmp_dirs("conflict");
        fs::write(notes.join("doc.md"), b"v1").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let fid = load_state(&data).entries["doc.md"].file_id.clone();

        fs::write(notes.join("doc.md"), b"local v2").unwrap();
        drive.edit(&fid, b"remote v2");

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.conflicts, 1);
        assert_eq!(fs::read(notes.join("doc.md")).unwrap(), b"local v2");
        let conflict_files: Vec<_> = fs::read_dir(&notes)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains("(충돌 "))
            .collect();
        assert_eq!(conflict_files.len(), 1);
        assert_eq!(fs::read(notes.join(&conflict_files[0])).unwrap(), b"remote v2");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn deletions_move_to_trash_on_both_sides_unless_other_side_edited() {
        let (notes, data) = tmp_dirs("delete");
        fs::write(notes.join("del_local.md"), b"a").unwrap();
        fs::write(notes.join("del_remote.md"), b"b").unwrap();
        fs::write(notes.join("del_remote_edited_local.md"), b"c").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let st = load_state(&data);

        // Delete one locally, delete two remotely (one of which was edited locally).
        fs::remove_file(notes.join("del_local.md")).unwrap();
        drive.remove(&st.entries["del_remote.md"].file_id);
        drive.remove(&st.entries["del_remote_edited_local.md"].file_id);
        fs::write(notes.join("del_remote_edited_local.md"), b"c edited").unwrap();

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.trashed_remote, 1);
        assert_eq!(s.trashed_local, 1);
        assert_eq!(s.uploaded, 1);
        assert!(!notes.join("del_remote.md").exists());
        assert!(notes.join(".trash").is_dir());
        assert_eq!(drive.content_by_rel("del_remote_edited_local.md").unwrap(), b"c edited");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }
}
