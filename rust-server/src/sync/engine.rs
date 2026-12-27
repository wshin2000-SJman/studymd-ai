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
    /// Which local notes folder `entries` describe (canonical path). When the folder changes the
    /// old entries say nothing about the new folder, so they are dropped instead of being read as
    /// "every file was deleted here".
    #[serde(default)]
    pub notes_root: Option<String>,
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
    /// Paths left alone because another file has the same name apart from upper/lower case or the
    /// way Hangul is composed (NFC/NFD). On macOS and Windows both names point at one file, so
    /// syncing either would silently overwrite the other.
    #[serde(default)]
    pub name_clashes: Vec<String>,
    /// True when the pass ignored the previous sync record (folder changed, or one side was
    /// entirely empty) and so only added files, never deleted any.
    #[serde(default)]
    pub fresh_start: bool,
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

/// Files the local scan saw but could not take part in this pass. Their previous sync record is
/// kept as it is, so a file that is too big or unreadable is never mistaken for a deletion.
#[derive(Default)]
struct Held {
    paths: BTreeSet<String>,
    /// Folders whose contents could not be listed: every path under them is held.
    prefixes: Vec<String>,
}

impl Held {
    fn contains(&self, rel: &str) -> bool {
        self.paths.contains(rel)
            || self
                .prefixes
                .iter()
                .any(|p| rel == p || rel.strip_prefix(p.as_str()).is_some_and(|r| r.starts_with('/')))
    }
    fn is_empty(&self) -> bool {
        self.paths.is_empty() && self.prefixes.is_empty()
    }
}

fn scan_local(root: &Path) -> Result<(BTreeMap<String, LocalFile>, Held), String> {
    let mut files = BTreeMap::new();
    let mut held = Held::default();
    if !root.exists() {
        return Ok((files, held));
    }
    walk_local(root, root, &mut files, &mut held)?;
    Ok((files, held))
}

fn walk_local(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, LocalFile>,
    held: &mut Held,
) -> Result<(), String> {
    let rd = fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
    for entry in rd {
        let entry = entry.map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(rel_os) = path.strip_prefix(root) else {
            continue;
        };
        let rel = rel_os.to_string_lossy().replace('\\', "/");
        let Ok(meta) = fs::symlink_metadata(&path) else {
            // Unknown whether this is a file or a folder: hold it and anything below it.
            held.prefixes.push(rel);
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_local(root, &path, out, held)?;
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        if !is_syncable_rel(&rel) {
            continue;
        }
        if meta.len() > MAX_SYNC_FILE_BYTES {
            held.paths.insert(rel);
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

/// Composes conjoining Hangul jamo (NFD, as some macOS apps write file names) into syllables
/// (NFC), so `한글.md` matches whichever way it was written. Other scripts are left as they are.
fn compose_hangul(s: &str) -> String {
    const S_BASE: u32 = 0xAC00;
    const L_BASE: u32 = 0x1100;
    const V_BASE: u32 = 0x1161;
    const T_BASE: u32 = 0x11A7;
    const L_COUNT: u32 = 19;
    const V_COUNT: u32 = 21;
    const T_COUNT: u32 = 28;
    const N_COUNT: u32 = V_COUNT * T_COUNT;
    const S_COUNT: u32 = L_COUNT * N_COUNT;
    let mut out: Vec<char> = Vec::with_capacity(s.len());
    for ch in s.chars() {
        let c = ch as u32;
        if let Some(&last) = out.last() {
            let l = last as u32;
            if (L_BASE..L_BASE + L_COUNT).contains(&l) && (V_BASE..V_BASE + V_COUNT).contains(&c) {
                let syl = S_BASE + ((l - L_BASE) * V_COUNT + (c - V_BASE)) * T_COUNT;
                if let Some(x) = char::from_u32(syl) {
                    *out.last_mut().unwrap() = x;
                    continue;
                }
            }
            if (S_BASE..S_BASE + S_COUNT).contains(&l)
                && (l - S_BASE) % T_COUNT == 0
                && (T_BASE + 1..T_BASE + T_COUNT).contains(&c)
            {
                if let Some(x) = char::from_u32(l + (c - T_BASE)) {
                    *out.last_mut().unwrap() = x;
                    continue;
                }
            }
        }
        out.push(ch);
    }
    out.into_iter().collect()
}

/// Key under which two names are "the same file" on a case-insensitive, normalization-insensitive
/// file system (macOS, Windows).
fn name_fold_key(rel: &str) -> String {
    compose_hangul(rel).to_lowercase()
}

fn root_marker(root: &Path) -> String {
    fs::canonicalize(root)
        .unwrap_or_else(|_| root.to_path_buf())
        .to_string_lossy()
        .into_owned()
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
    let (local_map, mut held) = scan_local(notes_root)?;

    // A record made for another notes folder (folder setting changed, phone storage permission
    // switched) would read every file as deleted here. Start that folder afresh instead.
    let marker = root_marker(notes_root);
    let mut fresh_start = false;
    if state.notes_root.as_deref().is_some_and(|m| m != marker) {
        state.entries.clear();
        state.change_token = None;
        fresh_start = true;
    }
    state.notes_root = Some(marker);
    let local_side_empty = local_map.is_empty() && held.is_empty();

    let mut next_change_token = state.change_token.clone();
    if poll_only && state.root_folder_id.is_some() && state.change_token.is_some() {
        let tracked = state.entries.keys().filter(|k| !held.contains(k)).count();
        let local_unchanged = local_map.len() == tracked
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
                    skipped: held.paths.len() + held.prefixes.len(),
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
    let remote_side_empty = !remote_list.iter().any(|rf| is_syncable_rel(&rf.rel_path));
    let mut remote_map: BTreeMap<String, RemoteFile> = BTreeMap::new();
    for rf in remote_list {
        if !is_syncable_rel(&rf.rel_path) {
            continue;
        }
        if rf.size > MAX_SYNC_FILE_BYTES {
            held.paths.insert(rf.rel_path.clone());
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

    // Names that differ only in case or Hangul composition are one file on macOS/Windows:
    // syncing them would overwrite one with the other, so leave all of them alone.
    let mut by_fold: BTreeMap<String, BTreeSet<&String>> = BTreeMap::new();
    for rel in local_map.keys().chain(remote_map.keys()) {
        by_fold.entry(name_fold_key(rel)).or_default().insert(rel);
    }
    let mut name_clashes: Vec<String> = Vec::new();
    for group in by_fold.values().filter(|g| g.len() > 1) {
        for rel in group {
            name_clashes.push((*rel).clone());
        }
    }
    for rel in &name_clashes {
        held.paths.insert(rel.clone());
    }

    // One side entirely empty while the record lists files almost always means the folder is not
    // the one that was synced (new empty folder, unmounted drive, Drive folder replaced), not that
    // the user deleted everything. Refill from the other side instead of deleting it.
    if !state.entries.is_empty() && (local_side_empty || remote_side_empty) {
        fresh_start = true;
    }
    let prev_entries: BTreeMap<String, SyncEntry> =
        if fresh_start { BTreeMap::new() } else { std::mem::take(&mut state.entries) };

    let mut all_paths: BTreeSet<String> = BTreeSet::new();
    all_paths.extend(local_map.keys().cloned());
    all_paths.extend(remote_map.keys().cloned());
    all_paths.extend(prev_entries.keys().cloned());

    let stamp = chrono::Local::now().format("%Y-%m-%d %H%M").to_string();
    let mut summary = SyncSummary {
        skipped: held.paths.len() + held.prefixes.len(),
        fresh_start,
        name_clashes,
        ..SyncSummary::default()
    };
    let mut next_entries: BTreeMap<String, SyncEntry> = BTreeMap::new();

    for rel in all_paths {
        let prev = prev_entries.get(&rel);
        if held.contains(&rel) {
            // Not looked at this pass: keep what was known, decide nothing.
            if let Some(p) = prev {
                next_entries.insert(rel, p.clone());
            }
            continue;
        }
        let loc = local_map.get(&rel);
        let rem = remote_map.get(&rel);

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
        fn set_reported_size(&self, id: &str, size: u64) {
            self.files.lock().unwrap().get_mut(id).unwrap().0.size = size;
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

    fn names_in(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| !n.starts_with('.'))
            .collect();
        v.sort();
        v
    }

    #[test]
    fn switching_to_a_new_empty_notes_folder_never_trashes_drive() {
        let (notes_a, data) = tmp_dirs("switch-empty");
        fs::write(notes_a.join("a.md"), b"A").unwrap();
        fs::write(notes_a.join("b.md"), b"B").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes_a, &data, &drive).unwrap();

        // Same data folder (same sync record), different notes folder.
        let notes_b = notes_a.parent().unwrap().join("notes-b");
        fs::create_dir_all(&notes_b).unwrap();
        let s = sync_once(&notes_b, &data, &drive).unwrap();
        assert_eq!(s.trashed_remote, 0);
        assert!(s.fresh_start);
        assert!(drive.trashed.lock().unwrap().is_empty());
        assert_eq!(names_in(&notes_b), vec!["a.md", "b.md"]);

        // Going back to the first folder must not trash anything on the phone side either.
        let s2 = sync_once(&notes_a, &data, &drive).unwrap();
        assert_eq!((s2.trashed_local, s2.trashed_remote), (0, 0));
        assert_eq!(names_in(&notes_a), vec!["a.md", "b.md"]);
        let _ = fs::remove_dir_all(notes_a.parent().unwrap());
    }

    #[test]
    fn switching_to_another_full_folder_merges_without_deleting() {
        let (notes_a, data) = tmp_dirs("switch-full");
        fs::write(notes_a.join("a.md"), b"A").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes_a, &data, &drive).unwrap();

        let notes_b = notes_a.parent().unwrap().join("notes-b");
        fs::create_dir_all(&notes_b).unwrap();
        fs::write(notes_b.join("other.md"), b"O").unwrap();
        let s = sync_once(&notes_b, &data, &drive).unwrap();
        assert_eq!((s.trashed_local, s.trashed_remote), (0, 0));
        assert_eq!(drive.content_by_rel("a.md").unwrap(), b"A");
        assert_eq!(drive.content_by_rel("other.md").unwrap(), b"O");
        assert_eq!(names_in(&notes_b), vec!["a.md", "other.md"]);
        let _ = fs::remove_dir_all(notes_a.parent().unwrap());
    }

    #[test]
    fn an_emptied_side_is_refilled_not_mirrored_as_deletions() {
        let (notes, data) = tmp_dirs("emptied");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("b.md"), b"B").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();

        // Local folder suddenly empty (e.g. drive not mounted yet).
        fs::remove_file(notes.join("a.md")).unwrap();
        fs::remove_file(notes.join("b.md")).unwrap();
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.trashed_remote, 0);
        assert_eq!(names_in(&notes), vec!["a.md", "b.md"]);

        // Drive folder suddenly empty (e.g. replaced by another one).
        let ids: Vec<String> = load_state(&data).entries.values().map(|e| e.file_id.clone()).collect();
        for id in ids {
            drive.remove(&id);
        }
        let s2 = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s2.trashed_local, 0);
        assert_eq!(drive.content_by_rel("a.md").unwrap(), b"A");
        assert_eq!(drive.content_by_rel("b.md").unwrap(), b"B");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn a_too_big_file_is_held_not_treated_as_deleted() {
        let (notes, data) = tmp_dirs("toobig");
        fs::write(notes.join("keep.md"), b"k").unwrap();
        fs::write(notes.join("book.pdf"), b"small").unwrap();
        fs::write(notes.join("remote-grows.pdf"), b"small too").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let st = load_state(&data);

        // Local copy grows past the limit (sparse file, no 50 MB write).
        let f = fs::OpenOptions::new().write(true).open(notes.join("book.pdf")).unwrap();
        f.set_len(MAX_SYNC_FILE_BYTES + 1).unwrap();
        drop(f);
        // Drive copy grows past the limit.
        drive.set_reported_size(&st.entries["remote-grows.pdf"].file_id, MAX_SYNC_FILE_BYTES + 1);

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!((s.trashed_local, s.trashed_remote), (0, 0));
        assert_eq!(s.skipped, 2);
        assert!(drive.content_by_rel("book.pdf").is_some());
        assert!(notes.join("remote-grows.pdf").exists());
        // The record is kept, so a later pass still knows both files.
        let st2 = load_state(&data);
        assert!(st2.entries.contains_key("book.pdf"));
        assert!(st2.entries.contains_key("remote-grows.pdf"));
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn names_differing_only_in_case_are_left_alone() {
        let (notes, data) = tmp_dirs("case");
        fs::write(notes.join("math.md"), b"pc").unwrap();
        let drive = FakeDrive::new();
        drive.put("Math.md", b"phone");

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(fs::read(notes.join("math.md")).unwrap(), b"pc");
        assert_eq!(drive.content_by_rel("Math.md").unwrap(), b"phone");
        assert!(drive.content_by_rel("math.md").is_none());
        assert_eq!(s.name_clashes, vec!["Math.md".to_string(), "math.md".to_string()]);
        assert_eq!((s.uploaded, s.downloaded), (0, 0));
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn hangul_written_nfd_and_nfc_is_one_name() {
        let nfc = "한글.md";
        let nfd = "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}.md";
        assert_ne!(nfc, nfd);
        assert_eq!(compose_hangul(nfd), nfc);
        assert_eq!(name_fold_key(nfd), name_fold_key(nfc));
        assert_eq!(compose_hangul("plain abc 가"), "plain abc 가");

        let (notes, data) = tmp_dirs("nfd");
        fs::write(notes.join(nfd), b"mac").unwrap();
        let drive = FakeDrive::new();
        drive.put(nfc, b"phone");
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.name_clashes.len(), 2);
        assert_eq!(drive.content_by_rel(nfc).unwrap(), b"phone");
        assert_eq!(fs::read(notes.join(nfd)).unwrap(), b"mac");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn a_record_without_folder_marker_is_adopted_not_reset() {
        let (notes, data) = tmp_dirs("legacy");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("b.md"), b"B").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        // Records written by v1.1.0 have no notes_root.
        let mut st = load_state(&data);
        st.notes_root = None;
        save_state(&data, &st).unwrap();

        fs::remove_file(notes.join("a.md")).unwrap();
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert!(!s.fresh_start);
        assert_eq!(s.trashed_remote, 1);
        assert!(load_state(&data).notes_root.is_some());
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }
}
