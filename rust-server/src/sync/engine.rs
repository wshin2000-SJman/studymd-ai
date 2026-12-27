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
    /// Size and modification time of the local file when `md5` was taken from it. When both
    /// still match, the file is not read again (a library of PDFs is not re-hashed every pass).
    /// Left empty when the time was too recent to trust (a change within the same clock tick
    /// would keep it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_mtime_ns: Option<i64>,
}

/// Error text of a Drive folder that no longer exists (deleted or in the Drive trash).
pub const ROOT_FOLDER_GONE: &str = "drive root folder is gone";
/// Start of every error where the request never got an answer (no connection, time-out).
pub const NETWORK_ERROR_PREFIX: &str = "network: ";
/// The previous record, kept by "disconnect" for a later reconnect to the same Drive folder.
pub const SYNC_STATE_PARKED_FILE: &str = "sync_state.json.bak";
/// At most this many failed paths are listed in the summary (the count is always exact).
const MAX_FAILED_LISTED: usize = 50;
/// This many connection failures in a row end the pass (every further try would time out).
const MAX_CONNECTION_FAILURES: usize = 3;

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
    /// Files that could not be synced this pass (they keep their previous record and are tried
    /// again next time). `failed_paths` lists at most 50 of them.
    #[serde(default)]
    pub failed: usize,
    #[serde(default)]
    pub failed_paths: Vec<String>,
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
    /// Size and time taken before the file was read, when old enough to trust.
    stat: Option<LocalStat>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LocalStat {
    size: u64,
    mtime_ns: i64,
}

/// A modification time this close to "now" is not trusted: another write within the same clock
/// tick (2 s on FAT32) would keep both the size and the time.
const RECENT_MTIME_NS: i64 = 3_000_000_000;

fn raw_stat(meta: &fs::Metadata) -> Option<LocalStat> {
    let ns = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    Some(LocalStat {
        size: meta.len(),
        mtime_ns: i64::try_from(ns).ok()?,
    })
}

/// `raw_stat`, but only when the time is old enough to recognise a later change by.
fn trusted_stat(meta: &fs::Metadata) -> Option<LocalStat> {
    let st = raw_stat(meta)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let now = i64::try_from(now).ok()?;
    (now - st.mtime_ns >= RECENT_MTIME_NS).then_some(st)
}

fn entry_stat(e: &SyncEntry) -> Option<LocalStat> {
    Some(LocalStat {
        size: e.local_size?,
        mtime_ns: e.local_mtime_ns?,
    })
}

#[cfg(test)]
thread_local! {
    /// How many local files were read to be hashed (tests check that unchanged files are not).
    static HASHED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn hash_file(path: &Path) -> std::io::Result<String> {
    #[cfg(test)]
    HASHED.with(|c| c.set(c.get() + 1));
    Ok(md5_hex(&fs::read(path)?))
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

/// `known`: the previous record, whose md5 is reused for a file with the same size and time.
fn scan_local(
    root: &Path,
    known: &BTreeMap<String, SyncEntry>,
) -> Result<(BTreeMap<String, LocalFile>, Held), String> {
    let mut files = BTreeMap::new();
    let mut held = Held::default();
    if !root.exists() {
        return Ok((files, held));
    }
    walk_local(root, root, known, &mut files, &mut held)?;
    Ok((files, held))
}

/// Lists `dir`. A sub-folder that can't be listed (fully) is held as a whole rather than
/// stopping the pass; only the top folder itself failing is an error.
fn walk_local(
    root: &Path,
    dir: &Path,
    known: &BTreeMap<String, SyncEntry>,
    out: &mut BTreeMap<String, LocalFile>,
    held: &mut Held,
) -> Result<(), String> {
    let dir_rel = dir
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let give_up = |held: &mut Held, e: std::io::Error| -> Result<(), String> {
        if dir_rel.is_empty() {
            Err(format!("read_dir {}: {e}", dir.display()))
        } else {
            held.prefixes.push(dir_rel.clone());
            Ok(())
        }
    };
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) => return give_up(held, e),
    };
    for entry in rd {
        let entry = match entry {
            Ok(e) => e,
            // A name we can't see might be a file that would then look deleted.
            Err(e) => return give_up(held, e),
        };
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
            walk_local(root, &path, known, out, held)?;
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
        // Same size and time as when it was last hashed: the content is what the record says.
        let now_stat = raw_stat(&meta);
        if let Some(e) = known.get(&rel) {
            if now_stat.is_some() && entry_stat(e) == now_stat {
                out.insert(rel, LocalFile { path, md5: e.md5.clone(), stat: now_stat });
                continue;
            }
        }
        // The time is taken before reading, so a change during the read shows up next time.
        let stat = trusted_stat(&meta);
        match hash_file(&path) {
            Ok(md5) => {
                out.insert(rel, LocalFile { path, md5, stat });
            }
            Err(e) => {
                // Unreadable now (locked by another program, no permission): keep its record.
                crate::applog::warn("sync", &format!("couldn't read {rel}, skipped this time: {e}"));
                held.paths.insert(rel);
            }
        }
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

/// Notes keep earlier versions (`.history`); PDFs and pictures do not.
fn keeps_history(rel: &str) -> bool {
    rel.rsplit_once('.')
        .map(|(_, ext)| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown"))
        .unwrap_or(false)
}

fn local_stat_now(root: &Path, rel: &str) -> Option<LocalStat> {
    fs::metadata(rel_to_path(root, rel)).ok().and_then(|m| trusted_stat(&m))
}

enum Placed {
    /// Written; the size and time of the new file (when old enough to trust).
    Written(Option<LocalStat>),
    /// The local file changed after the scan (a save, a new file): nothing was written.
    LocalChanged,
}

/// Writes a downloaded file at `rel`, but only over the local file the scan saw (`expected` =
/// its md5, `None` = there was none). Runs under the notes save lock, so a save can't land
/// between the check and the write; the text it replaces is kept as an earlier version first.
fn place_download(root: &Path, rel: &str, expected: Option<&str>, bytes: &[u8]) -> Result<Placed, String> {
    let dest = rel_to_path(root, rel);
    let _guard = notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    match fs::read(&dest) {
        Ok(current) => {
            let Some(expected) = expected else { return Ok(Placed::LocalChanged) };
            if md5_hex(&current) != expected {
                return Ok(Placed::LocalChanged);
            }
            if keeps_history(rel) && current != bytes {
                // Like a forced overwrite: if the old text can't be kept, don't overwrite it.
                crate::history::snapshot(root, rel, &current)
                    .map_err(|e| format!("couldn't keep an earlier version of {rel}: {e}"))?;
            }
        }
        // Gone since the scan (deleted during sync): writing the Drive copy loses nothing.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("read {rel}: {e}")),
    }
    write_local_file(root, rel, bytes)?;
    Ok(Placed::Written(local_stat_now(root, rel)))
}

/// Moves `rel` to the trash if it still holds what the scan saw. `Ok(false)` = it changed
/// since (edited during sync), so it is kept.
fn trash_if_unchanged(root: &Path, rel: &str, path: &Path, expected: &str) -> Result<bool, String> {
    let _guard = notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let current = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(format!("read {rel}: {e}")),
    };
    if md5_hex(&current) != expected {
        return Ok(false);
    }
    if keeps_history(rel) {
        // As a delete in the app: its earlier versions stay at its path for a restore.
        if let Err(e) = crate::history::snapshot(root, rel, &current) {
            crate::applog::warn("history", &format!("couldn't keep an earlier version of {rel} before a delete: {e}"));
        }
    }
    notes::move_to_trash(root, path).map_err(|e| format!("trash {rel}: {e}"))?;
    Ok(true)
}

/// Reads a local file to upload it, with its size and time taken before the read.
fn read_for_upload(path: &Path, rel: &str) -> Result<(Vec<u8>, Option<LocalStat>), String> {
    let stat = fs::metadata(path).ok().and_then(|m| trusted_stat(&m));
    let bytes = fs::read(path).map_err(|e| format!("read {rel}: {e}"))?;
    Ok((bytes, stat))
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

/// "Disconnect": puts the sync record aside instead of deleting it. If the same Drive folder is
/// found again on a later connect, the record is taken back, so files deleted on one side in
/// the meantime stay deleted (a fresh start would bring them back).
pub fn park_state(data_dir: &Path) {
    let live = data_dir.join(SYNC_STATE_FILE);
    if !live.exists() {
        return;
    }
    let parked = data_dir.join(SYNC_STATE_PARKED_FILE);
    if let Err(e) = crate::config::retry_win_io(|| fs::rename(&live, &parked)) {
        crate::applog::warn("sync", &format!("couldn't keep the sync record aside: {e}"));
        let _ = fs::remove_file(&live);
    }
}

pub fn load_parked(data_dir: &Path) -> Option<SyncState> {
    let text = fs::read_to_string(data_dir.join(SYNC_STATE_PARKED_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// After a (re)connect found Drive folder `root_id`: takes the parked record back when it was
/// made for that same folder and this notes folder.
fn adopt_parked(data_dir: &Path, state: &mut SyncState, root_id: &str, marker: &str) {
    let Some(parked) = load_parked(data_dir) else { return };
    if parked.root_folder_id.as_deref() == Some(root_id) && parked.notes_root.as_deref() == Some(marker) {
        crate::applog::info("sync", "reconnected to the same Drive folder: using the previous sync record");
        state.entries = parked.entries;
        let _ = fs::remove_file(data_dir.join(SYNC_STATE_PARKED_FILE));
    }
}

/// The request never got an answer, or the sign-in stopped working: every further file would
/// fail the same way.
fn is_connection_error(e: &str) -> bool {
    e.starts_with(NETWORK_ERROR_PREFIX) || e.contains("HTTP 401")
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

    // A record made for another notes folder (folder setting changed, phone storage permission
    // switched) would read every file as deleted here. Start that folder afresh instead.
    let marker = root_marker(notes_root);
    let mut fresh_start = false;
    if state.notes_root.as_deref().is_some_and(|m| m != marker) {
        state.entries.clear();
        state.change_token = None;
        fresh_start = true;
    }
    state.notes_root = Some(marker.clone());
    let (local_map, mut held) = scan_local(notes_root, &state.entries)?;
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

    let mut root_id = match state.root_folder_id.clone() {
        Some(id) => id,
        None => {
            let id = api.find_or_create_root_folder(DRIVE_ROOT_FOLDER)?;
            state.root_folder_id = Some(id.clone());
            if state.entries.is_empty() {
                adopt_parked(data_dir, &mut state, &id, &marker);
            }
            id
        }
    };

    if let Ok((_, Some(tok))) = api.check_changes(None) {
        next_change_token = Some(tok);
    }

    let remote_list = match api.list_tree(&root_id) {
        Err(e) if e == ROOT_FOLDER_GONE => {
            // Deleted (or put in the Drive trash) on Drive: find the folder again, or make a
            // new one. The old record describes the gone folder, so nothing is deleted from it.
            crate::applog::warn("sync", "the MyTinyLibrary folder on Google Drive is gone; looking for it again");
            state.root_folder_id = None;
            let id = api.find_or_create_root_folder(DRIVE_ROOT_FOLDER)?;
            state.root_folder_id = Some(id.clone());
            if id != root_id {
                fresh_start = true;
            }
            root_id = id;
            api.list_tree(&root_id)?
        }
        r => r?,
    };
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

    let ctx = PassCtx {
        notes_root,
        root_id: &root_id,
        api,
        stamp: chrono::Local::now().format("%Y-%m-%d %H%M").to_string(),
        local_map: &local_map,
    };
    let mut summary = SyncSummary {
        skipped: held.paths.len() + held.prefixes.len(),
        fresh_start,
        name_clashes,
        ..SyncSummary::default()
    };
    let mut next_entries: BTreeMap<String, SyncEntry> = BTreeMap::new();
    let mut connection_failures = 0usize;
    let mut stopped: Option<String> = None;

    for rel in all_paths {
        let prev = prev_entries.get(&rel);
        if held.contains(&rel) || stopped.is_some() {
            // Not looked at this pass: keep what was known, decide nothing.
            if let Some(p) = prev {
                next_entries.insert(rel, p.clone());
            }
            continue;
        }
        let loc = local_map.get(&rel);
        let rem = remote_map.get(&rel);
        match sync_path(&ctx, &rel, loc, rem, prev, &mut next_entries, &mut summary) {
            Ok(()) => connection_failures = 0,
            Err(e) => {
                // This file only: keep its previous record (like a held file) and go on.
                crate::applog::warn("sync", &format!("couldn't sync {rel}: {e}"));
                if let Some(p) = prev {
                    next_entries.entry(rel.clone()).or_insert_with(|| p.clone());
                }
                summary.failed += 1;
                if summary.failed_paths.len() < MAX_FAILED_LISTED {
                    summary.failed_paths.push(rel);
                }
                if is_connection_error(&e) {
                    connection_failures += 1;
                    if connection_failures >= MAX_CONNECTION_FAILURES {
                        stopped = Some(e);
                    }
                } else {
                    connection_failures = 0;
                }
            }
        }
    }

    let now_iso = chrono::Utc::now().to_rfc3339();
    state.entries = next_entries;
    if let Some(e) = stopped {
        // What was done is kept; the change token is not moved on, so nothing is missed.
        save_state(data_dir, &state)?;
        return Err(e);
    }
    // With failed files the change marker stays where it was, so the next quick background
    // check still sees "changes" and tries them again.
    if summary.failed == 0 {
        state.change_token = next_change_token;
    }
    state.last_sync_at = Some(now_iso.clone());
    save_state(data_dir, &state)?;
    summary.last_sync_at = now_iso;
    Ok(summary)
}

struct PassCtx<'a> {
    notes_root: &'a Path,
    root_id: &'a str,
    api: &'a dyn DriveApi,
    stamp: String,
    local_map: &'a BTreeMap<String, LocalFile>,
}

impl PassCtx<'_> {
    /// A conflict copy of `rel` already in the folder with this content (a conflict that failed
    /// half-way last time): reused instead of making a second identical copy.
    fn existing_conflict_copy(&self, rel: &str, md5: &str) -> Option<&String> {
        let (dir, file) = match rel.rsplit_once('/') {
            Some((d, f)) => (Some(d), f),
            None => (None, rel),
        };
        let (stem, ext) = match file.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
            _ => (file, String::new()),
        };
        let start = match dir {
            Some(d) => format!("{d}/{stem} (충돌 "),
            None => format!("{stem} (충돌 "),
        };
        let end = format!("){ext}");
        self.local_map.iter().find_map(|(k, l)| {
            let is_copy = k
                .strip_prefix(start.as_str())
                .is_some_and(|rest| !rest.contains('/') && rest.ends_with(end.as_str()));
            (is_copy && l.md5 == md5).then_some(k)
        })
    }

    /// Both sides changed: the local file stays at `rel` (and is uploaded there), the Drive
    /// version is kept beside it as a conflict copy on both sides.
    fn resolve_conflict(
        &self,
        rel: &str,
        l: &LocalFile,
        r: &RemoteFile,
        next: &mut BTreeMap<String, SyncEntry>,
        summary: &mut SyncSummary,
    ) -> Result<(), String> {
        if self.existing_conflict_copy(rel, &r.md5).is_none() {
            let remote_bytes = self.api.download_file(&r.id)?;
            self.keep_conflict_copy(rel, &remote_bytes, next)?;
        }
        let (local_bytes, stat) = read_for_upload(&l.path, rel)?;
        let uploaded = self.api.upload_file(self.root_id, Some(&r.id), rel, &local_bytes)?;
        summary.conflicts += 1;
        next.insert(rel.to_string(), entry_with(&uploaded, stat));
        Ok(())
    }

    /// Writes `bytes` (a Drive version of `rel`) as a new conflict copy beside it and uploads it.
    fn keep_conflict_copy(
        &self,
        rel: &str,
        bytes: &[u8],
        next: &mut BTreeMap<String, SyncEntry>,
    ) -> Result<(), String> {
        let conflict_rel = conflict_rel_path(self.notes_root, rel, &self.stamp);
        write_local_file(self.notes_root, &conflict_rel, bytes)?;
        let stat = local_stat_now(self.notes_root, &conflict_rel);
        let uploaded = self.api.upload_file(self.root_id, None, &conflict_rel, bytes)?;
        next.insert(conflict_rel, entry_with(&uploaded, stat));
        Ok(())
    }

    /// Downloads `r` over the local file the scan saw (`expected`); when that file changed in
    /// the meantime, the Drive version becomes a conflict copy and the local file is uploaded
    /// on the next pass.
    fn download(
        &self,
        rel: &str,
        r: &RemoteFile,
        expected: Option<&str>,
        next: &mut BTreeMap<String, SyncEntry>,
        summary: &mut SyncSummary,
    ) -> Result<(), String> {
        let bytes = self.api.download_file(&r.id)?;
        match place_download(self.notes_root, rel, expected, &bytes)? {
            Placed::Written(stat) => {
                summary.downloaded += 1;
                next.insert(rel.to_string(), entry_with(r, stat));
            }
            Placed::LocalChanged => {
                if self.existing_conflict_copy(rel, &r.md5).is_none() {
                    self.keep_conflict_copy(rel, &bytes, next)?;
                }
                summary.conflicts += 1;
                // Recorded as the Drive version with no local time: the next pass sees the
                // local file as changed and uploads it.
                next.insert(rel.to_string(), entry_with(r, None));
            }
        }
        Ok(())
    }

    fn upload(
        &self,
        rel: &str,
        l: &LocalFile,
        existing_id: Option<&str>,
        next: &mut BTreeMap<String, SyncEntry>,
        summary: &mut SyncSummary,
    ) -> Result<(), String> {
        let (bytes, stat) = read_for_upload(&l.path, rel)?;
        let uploaded = self.api.upload_file(self.root_id, existing_id, rel, &bytes)?;
        summary.uploaded += 1;
        next.insert(rel.to_string(), entry_with(&uploaded, stat));
        Ok(())
    }
}

/// Decides and carries out what one path needs. Entries are added to `next` as each step
/// succeeds; on an error the caller keeps the previous record for `rel`.
fn sync_path(
    ctx: &PassCtx,
    rel: &str,
    loc: Option<&LocalFile>,
    rem: Option<&RemoteFile>,
    prev: Option<&SyncEntry>,
    next: &mut BTreeMap<String, SyncEntry>,
    summary: &mut SyncSummary,
) -> Result<(), String> {
    match (loc, rem, prev) {
        // Both exist
        (Some(l), Some(r), Some(p)) => {
            if l.md5 == r.md5 {
                next.insert(rel.to_string(), entry_with(r, l.stat));
                return Ok(());
            }
            let local_changed = l.md5 != p.md5;
            let remote_changed = r.md5 != p.md5;
            match (local_changed, remote_changed) {
                (false, false) => {
                    next.insert(rel.to_string(), entry_with(r, None));
                }
                (true, false) => ctx.upload(rel, l, Some(&r.id), next, summary)?,
                (false, true) => ctx.download(rel, r, Some(&l.md5), next, summary)?,
                (true, true) => ctx.resolve_conflict(rel, l, r, next, summary)?,
            }
        }
        // Both exist, never synced before
        (Some(l), Some(r), None) => {
            if l.md5 == r.md5 {
                next.insert(rel.to_string(), entry_with(r, l.stat));
            } else {
                ctx.resolve_conflict(rel, l, r, next, summary)?;
            }
        }
        // Local only, never synced -> new local file -> upload
        (Some(l), None, None) => ctx.upload(rel, l, None, next, summary)?,
        // Local only, previously synced -> remote was deleted
        (Some(l), None, Some(p)) => {
            // Remote deleted, local untouched -> move local to .trash (if still untouched).
            if l.md5 == p.md5 && trash_if_unchanged(ctx.notes_root, rel, &l.path, &l.md5)? {
                summary.trashed_local += 1;
            } else {
                // Local edited after remote delete -> preserve local edit by re-uploading
                ctx.upload(rel, l, None, next, summary)?;
            }
        }
        // Remote only, never synced -> new remote file -> download
        (None, Some(r), None) => ctx.download(rel, r, None, next, summary)?,
        // Remote only, previously synced -> local was deleted
        (None, Some(r), Some(p)) => {
            if r.md5 == p.md5 {
                // Local deleted, remote untouched -> trash on Drive
                ctx.api.trash_file(&r.id)?;
                summary.trashed_remote += 1;
            } else {
                // Remote edited after local delete -> restore remote edit locally
                ctx.download(rel, r, None, next, summary)?;
            }
        }
        // Both gone -> drop from sync_state
        (None, None, _) => {}
    }
    Ok(())
}

fn entry_with(r: &RemoteFile, stat: Option<LocalStat>) -> SyncEntry {
    SyncEntry {
        file_id: r.id.clone(),
        md5: r.md5.clone(),
        modified_time: r.modified_time.clone(),
        size: r.size,
        local_size: stat.map(|s| s.size),
        local_mtime_ns: stat.map(|s| s.mtime_ns),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    type Hook = Box<dyn FnMut() + Send>;

    struct FakeDrive {
        files: Mutex<BTreeMap<String, (RemoteFile, Vec<u8>)>>,
        trashed: Mutex<Vec<String>>,
        next_id: Mutex<u32>,
        /// What `find_or_create_root_folder` answers.
        root_id: Mutex<String>,
        /// Root folder ids that are gone (deleted on Drive).
        gone_roots: Mutex<BTreeSet<String>>,
        /// rel path -> error for downloads and uploads of that path.
        fail_rel: Mutex<BTreeMap<String, String>>,
        /// Runs once inside `list_tree`, i.e. after the local scan (a save during sync).
        on_list: Mutex<Option<Hook>>,
    }

    impl FakeDrive {
        fn new() -> Self {
            Self {
                files: Mutex::new(BTreeMap::new()),
                trashed: Mutex::new(Vec::new()),
                next_id: Mutex::new(1),
                root_id: Mutex::new("root-1".to_string()),
                gone_roots: Mutex::new(BTreeSet::new()),
                fail_rel: Mutex::new(BTreeMap::new()),
                on_list: Mutex::new(None),
            }
        }
        fn fail(&self, rel: &str, err: &str) {
            self.fail_rel.lock().unwrap().insert(rel.to_string(), err.to_string());
        }
        fn unfail(&self, rel: &str) {
            self.fail_rel.lock().unwrap().remove(rel);
        }
        fn fail_for(&self, rel: &str) -> Option<String> {
            self.fail_rel.lock().unwrap().get(rel).cloned()
        }
        fn rel_of(&self, id: &str) -> Option<String> {
            self.files.lock().unwrap().get(id).map(|(rf, _)| rf.rel_path.clone())
        }
        fn on_list(&self, f: impl FnMut() + Send + 'static) {
            *self.on_list.lock().unwrap() = Some(Box::new(f));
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
            Ok(self.root_id.lock().unwrap().clone())
        }
        fn list_tree(&self, root_id: &str) -> Result<Vec<RemoteFile>, String> {
            if self.gone_roots.lock().unwrap().contains(root_id) {
                return Err(ROOT_FOLDER_GONE.to_string());
            }
            let hook = self.on_list.lock().unwrap().take();
            if let Some(mut hook) = hook {
                hook();
            }
            Ok(self.files.lock().unwrap().values().map(|(rf, _)| rf.clone()).collect())
        }
        fn download_file(&self, file_id: &str) -> Result<Vec<u8>, String> {
            if let Some(err) = self.rel_of(file_id).and_then(|r| self.fail_for(&r)) {
                return Err(err);
            }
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
            if let Some(err) = self.fail_for(rel_path).or_else(|| self.fail_for(&format!("up:{rel_path}"))) {
                return Err(err);
            }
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
        /// The "change token" is a fingerprint of the whole Drive folder.
        fn check_changes(&self, change_token: Option<&str>) -> Result<(bool, Option<String>), String> {
            let now: String = self
                .files
                .lock()
                .unwrap()
                .values()
                .map(|(rf, _)| format!("{}:{}:{};", rf.id, rf.rel_path, rf.md5))
                .collect();
            let now = md5_hex(now.as_bytes());
            Ok((change_token != Some(now.as_str()), Some(now)))
        }
    }

    // M2: files that failed are tried again by the next background check even when nothing
    // else changed (the Drive change marker is not moved past them).
    #[test]
    fn a_failed_file_is_retried_by_the_next_quick_check() {
        let (notes, data) = tmp_dirs("retrypoll");
        let drive = FakeDrive::new();
        drive.put("a.md", b"A");
        drive.put("b.md", b"B");
        drive.fail("b.md", "drive download HTTP 500");
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.failed, 1);

        drive.unfail("b.md");
        let s2 = sync_with_options(&notes, &data, &drive, true).unwrap();
        assert!(!s2.unchanged);
        assert_eq!(s2.downloaded, 1);
        assert_eq!(fs::read(notes.join("b.md")).unwrap(), b"B");

        // With everything in step, the quick check really is quick.
        let s3 = sync_with_options(&notes, &data, &drive, true).unwrap();
        assert!(s3.unchanged);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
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

    fn set_old_mtime(path: &Path) {
        let f = fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600)).unwrap();
    }

    fn conflict_copies(dir: &Path) -> Vec<String> {
        names_in(dir).into_iter().filter(|n| n.contains("(충돌 ")).collect()
    }

    // M2: one bad file must not stop every other file, and what was done is remembered.
    #[test]
    fn a_failing_file_is_skipped_and_the_rest_still_sync() {
        let (notes, data) = tmp_dirs("failone");
        let drive = FakeDrive::new();
        drive.put("bad.md", b"blocked");
        drive.put("good.md", b"fine");
        fs::write(notes.join("up-bad.md"), b"x").unwrap();
        fs::write(notes.join("up-good.md"), b"y").unwrap();
        drive.fail("bad.md", "drive download HTTP 403");
        drive.fail("up-bad.md", "drive upload HTTP 403");

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.failed, 2);
        assert_eq!(s.failed_paths, vec!["bad.md".to_string(), "up-bad.md".to_string()]);
        assert_eq!((s.downloaded, s.uploaded), (1, 1));
        assert_eq!(fs::read(notes.join("good.md")).unwrap(), b"fine");
        assert!(!notes.join("bad.md").exists());
        let st = load_state(&data);
        assert!(st.entries.contains_key("good.md"));
        assert!(st.entries.contains_key("up-good.md"));
        assert!(!st.entries.contains_key("bad.md"));

        // Once the problem is gone, the next pass finishes the job and deletes nothing.
        drive.unfail("bad.md");
        drive.unfail("up-bad.md");
        let s2 = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s2.failed, 0);
        assert_eq!((s2.downloaded, s2.uploaded), (1, 1));
        assert_eq!((s2.trashed_local, s2.trashed_remote), (0, 0));
        assert_eq!(fs::read(notes.join("bad.md")).unwrap(), b"blocked");
        assert_eq!(drive.content_by_rel("up-bad.md").unwrap(), b"x");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M2: a failed file keeps its old record, so it is never read as deleted afterwards.
    #[test]
    fn a_failed_file_keeps_its_previous_record() {
        let (notes, data) = tmp_dirs("failkeep");
        fs::write(notes.join("doc.md"), b"v1").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let before = load_state(&data).entries["doc.md"].clone();

        fs::write(notes.join("doc.md"), b"v2 local").unwrap();
        drive.fail("doc.md", "drive upload HTTP 500");
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.failed_paths, vec!["doc.md".to_string()]);
        assert_eq!(load_state(&data).entries["doc.md"].md5, before.md5);

        drive.unfail("doc.md");
        let s2 = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!((s2.uploaded, s2.conflicts, s2.failed), (1, 0, 0));
        assert_eq!(drive.content_by_rel("doc.md").unwrap(), b"v2 local");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M2: a conflict that failed half-way does not leave a second identical conflict copy.
    #[test]
    fn a_conflict_retried_after_a_failure_makes_one_copy() {
        let (notes, data) = tmp_dirs("conflictretry");
        fs::write(notes.join("doc.md"), b"v1").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let fid = load_state(&data).entries["doc.md"].file_id.clone();
        fs::write(notes.join("doc.md"), b"local v2").unwrap();
        drive.edit(&fid, b"remote v2");

        drive.fail("up:doc.md", "drive upload HTTP 500");
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.failed, 1);
        drive.unfail("up:doc.md");
        sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(fs::read(notes.join("doc.md")).unwrap(), b"local v2");
        assert_eq!(drive.content_by_rel("doc.md").unwrap(), b"local v2");
        assert_eq!(conflict_copies(&notes).len(), 1);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M2: when the connection itself is gone, stop early (each try would wait for a time-out),
    // but keep what was already done.
    #[test]
    fn a_lost_connection_stops_the_pass_and_keeps_progress() {
        let (notes, data) = tmp_dirs("netdown");
        let drive = FakeDrive::new();
        for n in ["a", "b", "c", "d", "e"] {
            drive.put(&format!("{n}.md"), n.as_bytes());
        }
        for n in ["b", "c", "d", "e"] {
            drive.fail(&format!("{n}.md"), &format!("{NETWORK_ERROR_PREFIX}timed out"));
        }
        let err = sync_once(&notes, &data, &drive).unwrap_err();
        assert!(err.starts_with(NETWORK_ERROR_PREFIX), "{err}");
        assert_eq!(fs::read(notes.join("a.md")).unwrap(), b"a");
        assert!(load_state(&data).entries.contains_key("a.md"));
        assert!(!notes.join("e.md").exists());
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M2: a MyTinyLibrary folder deleted on Drive is found (or made) again, and nothing local
    // is deleted because of it.
    #[test]
    fn a_deleted_drive_folder_is_found_again() {
        let (notes, data) = tmp_dirs("rootgone");
        fs::write(notes.join("a.md"), b"A").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(load_state(&data).root_folder_id.as_deref(), Some("root-1"));

        // The folder is deleted on Drive; a search now makes a new empty one.
        drive.gone_roots.lock().unwrap().insert("root-1".to_string());
        *drive.root_id.lock().unwrap() = "root-2".to_string();
        drive.files.lock().unwrap().clear();
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(load_state(&data).root_folder_id.as_deref(), Some("root-2"));
        assert_eq!(s.trashed_local, 0);
        assert!(notes.join("a.md").exists());
        assert_eq!(drive.content_by_rel("a.md").unwrap(), b"A");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M2: a folder swapped for another existing one must not make local files look deleted.
    #[test]
    fn a_different_drive_folder_starts_fresh_instead_of_deleting() {
        let (notes, data) = tmp_dirs("rootswap");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("b.md"), b"B").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();

        drive.gone_roots.lock().unwrap().insert("root-1".to_string());
        *drive.root_id.lock().unwrap() = "root-2".to_string();
        drive.files.lock().unwrap().clear();
        drive.put("other.md", b"O");
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert!(s.fresh_start);
        assert_eq!(s.trashed_local, 0);
        assert_eq!(names_in(&notes), vec!["a.md", "b.md", "other.md"]);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M3: a note saved while sync was busy is not overwritten by the Drive copy.
    #[test]
    fn a_note_saved_during_sync_is_not_overwritten() {
        let (notes, data) = tmp_dirs("saverace");
        fs::write(notes.join("doc.md"), b"v1").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let fid = load_state(&data).entries["doc.md"].file_id.clone();
        drive.edit(&fid, b"remote v2");

        let p = notes.join("doc.md");
        drive.on_list(move || fs::write(&p, b"just saved").unwrap());
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(fs::read(notes.join("doc.md")).unwrap(), b"just saved");
        assert_eq!(s.conflicts, 1);
        let copies = conflict_copies(&notes);
        assert_eq!(copies.len(), 1);
        assert_eq!(fs::read(notes.join(&copies[0])).unwrap(), b"remote v2");

        // Next pass sends the saved text up, with no second conflict copy.
        let s2 = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!((s2.uploaded, s2.conflicts), (1, 0));
        assert_eq!(drive.content_by_rel("doc.md").unwrap(), b"just saved");
        assert_eq!(conflict_copies(&notes).len(), 1);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M3: a file that appears locally during sync is not overwritten by a new Drive file.
    #[test]
    fn a_file_created_during_sync_is_not_overwritten() {
        let (notes, data) = tmp_dirs("createrace");
        let drive = FakeDrive::new();
        drive.put("new.md", b"from phone");
        let p = notes.join("new.md");
        drive.on_list(move || fs::write(&p, b"typed here").unwrap());
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(fs::read(notes.join("new.md")).unwrap(), b"typed here");
        assert_eq!(s.conflicts, 1);
        let copies = conflict_copies(&notes);
        assert_eq!(copies.len(), 1);
        assert_eq!(fs::read(notes.join(&copies[0])).unwrap(), b"from phone");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M3: the text a download replaces is kept as an earlier version first.
    #[test]
    fn a_download_keeps_the_replaced_text_as_an_earlier_version() {
        let (notes, data) = tmp_dirs("dlhistory");
        fs::write(notes.join("doc.md"), b"old words").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let fid = load_state(&data).entries["doc.md"].file_id.clone();
        drive.edit(&fid, b"new words");
        sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(fs::read(notes.join("doc.md")).unwrap(), b"new words");
        let hist = notes.join(".history").join("doc.md");
        let kept: Vec<Vec<u8>> = fs::read_dir(&hist)
            .map(|it| it.flatten().map(|e| fs::read(e.path()).unwrap()).collect())
            .unwrap_or_default();
        assert_eq!(kept, vec![b"old words".to_vec()]);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M3: a note edited during sync is not moved to the trash because Drive deleted it.
    #[test]
    fn a_note_edited_during_sync_is_not_trashed() {
        let (notes, data) = tmp_dirs("trashrace");
        fs::write(notes.join("doc.md"), b"v1").unwrap();
        fs::write(notes.join("keep.md"), b"k").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        drive.remove(&load_state(&data).entries["doc.md"].file_id.clone());

        let p = notes.join("doc.md");
        drive.on_list(move || fs::write(&p, b"edited just now").unwrap());
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(s.trashed_local, 0);
        assert_eq!(fs::read(notes.join("doc.md")).unwrap(), b"edited just now");
        assert_eq!(drive.content_by_rel("doc.md").unwrap(), b"edited just now");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M5: files that did not change (same size and time) are not read again.
    #[test]
    fn unchanged_files_are_not_read_again() {
        let (notes, data) = tmp_dirs("nohash");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("b.pdf"), b"%PDF small").unwrap();
        set_old_mtime(&notes.join("a.md"));
        set_old_mtime(&notes.join("b.pdf"));
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();

        HASHED.with(|c| c.set(0));
        let s = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(HASHED.with(|c| c.get()), 0);
        assert_eq!((s.uploaded, s.downloaded), (0, 0));

        // A changed file is read (and sent) again.
        fs::write(notes.join("a.md"), b"A changed").unwrap();
        HASHED.with(|c| c.set(0));
        let s2 = sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(HASHED.with(|c| c.get()), 1);
        assert_eq!(s2.uploaded, 1);
        assert_eq!(drive.content_by_rel("a.md").unwrap(), b"A changed");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M5: a just-written file is hashed again next time (a later change could keep its time).
    #[test]
    fn a_just_written_file_is_not_trusted_by_its_time() {
        let (notes, data) = tmp_dirs("racy");
        fs::write(notes.join("a.md"), b"A").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        assert_eq!(load_state(&data).entries["a.md"].local_mtime_ns, None);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M5: records written before size/time were kept still load.
    #[test]
    fn an_old_record_without_size_and_time_still_loads() {
        let (notes, data) = tmp_dirs("oldrecord");
        fs::write(
            data.join(SYNC_STATE_FILE),
            br#"{"root_folder_id":"r","change_token":null,"last_sync_at":null,
                "entries":{"a.md":{"file_id":"f1","md5":"x","modified_time":"t","size":1}}}"#,
        )
        .unwrap();
        let st = load_state(&data);
        assert_eq!(st.entries["a.md"].file_id, "f1");
        assert_eq!(st.entries["a.md"].local_size, None);
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // L3: disconnecting and connecting again to the same Drive folder keeps deletions deleted.
    #[test]
    fn reconnecting_to_the_same_drive_folder_reuses_the_record() {
        let (notes, data) = tmp_dirs("reconnect");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("b.md"), b"B").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        let b_id = load_state(&data).entries["b.md"].file_id.clone();

        park_state(&data);
        assert!(!data.join(SYNC_STATE_FILE).exists());
        // Deleted on the phone while this computer was disconnected.
        drive.remove(&b_id);

        let s = sync_once(&notes, &data, &drive).unwrap();
        assert!(!s.fresh_start);
        assert_eq!(s.trashed_local, 1);
        assert!(!notes.join("b.md").exists());
        assert!(drive.content_by_rel("b.md").is_none());
        assert!(!data.join(SYNC_STATE_PARKED_FILE).exists());
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    #[test]
    fn a_parked_record_for_another_drive_folder_is_not_used() {
        let (notes, data) = tmp_dirs("reconnect-other");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("b.md"), b"B").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        park_state(&data);

        // Another account: another folder, which only has a.md.
        let other = FakeDrive::new();
        *other.root_id.lock().unwrap() = "root-other".to_string();
        other.put("a.md", b"A");
        let s = sync_once(&notes, &data, &other).unwrap();
        assert_eq!(s.trashed_local, 0);
        assert_eq!(names_in(&notes), vec!["a.md", "b.md"]);
        assert_eq!(other.content_by_rel("b.md").unwrap(), b"B");
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }

    // M2: an unreadable file is held, not a reason to stop the whole pass.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_file_is_held() {
        use std::os::unix::fs::PermissionsExt;
        let (notes, data) = tmp_dirs("unreadable");
        fs::write(notes.join("a.md"), b"A").unwrap();
        fs::write(notes.join("locked.md"), b"L").unwrap();
        let drive = FakeDrive::new();
        sync_once(&notes, &data, &drive).unwrap();
        fs::write(notes.join("locked.md"), b"L2").unwrap();
        fs::set_permissions(notes.join("locked.md"), fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(notes.join("locked.md")).is_ok() {
            return; // running as root: permissions are not enforced
        }
        fs::write(notes.join("new.md"), b"N").unwrap();
        let s = sync_once(&notes, &data, &drive);
        fs::set_permissions(notes.join("locked.md"), fs::Permissions::from_mode(0o644)).unwrap();
        let s = s.unwrap();
        assert_eq!(s.trashed_remote, 0);
        assert_eq!(s.uploaded, 1);
        assert!(load_state(&data).entries.contains_key("locked.md"));
        let _ = fs::remove_dir_all(notes.parent().unwrap());
    }
}
