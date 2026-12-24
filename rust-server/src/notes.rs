use axum::extract::{Multipart, Path as AxumPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Local};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

use crate::config::{atomic_write_bytes, file_error_text, file_problem, retry_win_io, settings_busy_msg, FileProblem};
use crate::server::err_resp;
use crate::server::AppState;

pub(crate) const MAX_NOTE_BYTES: usize = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 20;
const MAX_NOTES_COUNT: usize = 20_000;
pub(crate) const TRASH_DIR: &str = ".trash";
/// Shown when a note is not valid UTF-8 (e.g. an old CP949 file). Never lossy-decode:
/// a later save would corrupt the file.
pub(crate) fn non_utf8_msg() -> &'static str {
    crate::i18n::tr(
        "UTF-8이 아닌 파일이라 열 수 없습니다. 메모장 등에서 UTF-8로 다시 저장해 주세요.",
        "This file isn't UTF-8, so it can't be opened. Re-save it as UTF-8 in Notepad or another editor.",
    )
}
/// Top-level names the app keeps for itself (images live in `assets`; the others are hidden
/// tool folders). Notes reach the server as `?path=` (S-M2), so no folder name can shadow a route.
const RESERVED_TOP: &[&str] = &["node_modules", "__pycache__", "assets"];
const WIN_RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Serialize)]
pub struct NoteSummary {
    pub path: String,
    pub name: String,
    pub updated_at: String,
    pub size: u64,
    /// `"md"`, `"html"` or `"pdf"`.
    pub kind: &'static str,
    /// Internal only (stats cache key); not part of the API.
    #[serde(skip)]
    pub mtime_ns: u128,
}

#[derive(Debug, Serialize)]
pub struct NoteContent {
    pub path: String,
    pub name: String,
    /// The text with `\n` line breaks and no BOM (saving puts the file's own back).
    pub content: String,
    pub updated_at: String,
    /// Last modified time in ms since epoch (send back as `base_mtime` when saving).
    pub mtime: i64,
    /// SHA-256 of the file's bytes (send back as `base_hash` when saving).
    pub hash: String,
    /// Which notes folder this note came from (send back as `root_id` when saving).
    pub root_id: String,
    /// The file is read-only: the app shows it but never saves over it.
    pub read_only: bool,
    /// The change was made, but the text it replaced couldn't be kept as an earlier version
    /// (`.history` can't be used). Only present when true.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub history_warning: bool,
}

/// Whether the notes folder can be used: `ok`, `missing` (not there: drive unplugged,
/// renamed, moved), `unreadable` (no permission) or `fallback` (the configured folder can't
/// be used, so the default folder is used instead).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NotesFolderStatus {
    pub status: &'static str,
    /// The folder in use.
    pub path: String,
    /// With `fallback`: the configured folder ("" when the setting was not valid text).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configured: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateNoteRequest {
    pub name: String,
    #[serde(default)]
    pub content: String,
    /// The notes folder the client means ("Keep both" copies): refused (412) if it changed.
    #[serde(default)]
    pub root_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateNoteRequest {
    pub content: String,
    /// `mtime` the client loaded; a different current mtime means someone else changed the file.
    #[serde(default)]
    pub base_mtime: Option<i64>,
    #[serde(default)]
    pub force: bool,
    /// `hash` the client loaded; a different file content means someone else changed it.
    /// Compared instead of the time when given (FAT32 keeps times in 2-second steps).
    #[serde(default)]
    pub base_hash: Option<String>,
    /// `root_id` the client loaded the note from; a save into another notes folder is refused.
    #[serde(default)]
    pub root_id: Option<String>,
    /// Why the whole note is replaced (`plugin`, `ai`, ...). Any value only makes the save keep
    /// the replaced text as an earlier version (not throttled); it unlocks nothing.
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ReadNoteQuery {
    /// The note's path inside the notes folder (`/api/note?path=…`).
    pub path: String,
    /// `meta=1`: only the time, hash and read-only flag (re-checking an open note).
    #[serde(default)]
    pub meta: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SnapshotRequest {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub root_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct HistoryQuery {
    pub path: String,
    #[serde(default)]
    pub id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RestoreRequest {
    pub path: String,
    /// The earlier version (its copy name from the list).
    pub id: String,
    /// `hash` of the note as the window last saw it: refused (409) if it changed since.
    #[serde(default)]
    pub base_hash: Option<String>,
    #[serde(default)]
    pub root_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RenameNoteRequest {
    pub new_name: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateFolderRequest {
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct DeleteFolderQuery {
    pub path: String,
    #[serde(default)]
    pub recursive: bool,
}

/// `?path=…` of `/api/note`: a note path in the query, never in the route, so no note or folder
/// name (`Stats/`, `folders/`, `x/rename`, `?`, `#`, `%`) can be mistaken for another route (S-M2).
#[derive(Debug, Deserialize)]
pub struct NotePathQuery {
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct SearchQueryParams {
    pub q: String,
    /// `all`: html (and pdf on the phone) files are included too.
    #[serde(default)]
    pub kinds: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ListQueryParams {
    #[serde(default)]
    pub kinds: Option<String>,
}

fn wants_all_kinds(kinds: &Option<String>) -> bool {
    kinds.as_deref() == Some("all")
}

/// What a file in the library is, by its extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Md,
    Html,
    /// Only the phone build lists pdf files.
    #[cfg_attr(not(feature = "mobile"), allow(dead_code))]
    Pdf,
}

impl FileKind {
    /// `.md`/`.markdown` are notes, `.html`/`.htm` pages, `.pdf` (phone build only) PDFs.
    pub fn from_name(name: &str) -> Option<FileKind> {
        let lower = name.to_lowercase();
        let ext = lower.rsplit_once('.')?.1;
        match ext {
            "md" | "markdown" => Some(FileKind::Md),
            "html" | "htm" => Some(FileKind::Html),
            #[cfg(feature = "mobile")]
            "pdf" => Some(FileKind::Pdf),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            FileKind::Md => "md",
            FileKind::Html => "html",
            FileKind::Pdf => "pdf",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct SearchMatch {
    pub path: String,
    pub name: String,
    pub kind: &'static str,
    /// 1-based line in a note; 0 for an html page (its text has no lines).
    pub line: usize,
    pub snippet: String,
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct LibraryStats {
    pub total_notes: usize,
    pub total_folders: usize,
    pub total_chars: usize,
    pub total_chars_no_spaces: usize,
    pub total_words: usize,
    pub total_footnotes: usize,
}

#[derive(Clone, Copy)]
pub struct CachedFileStat {
    pub mtime_ns: u128,
    pub size: u64,
    pub chars: usize,
    pub chars_no_spaces: usize,
    pub words: usize,
    pub footnotes: usize,
}

pub type StatsCache = RwLock<HashMap<String, CachedFileStat>>;

fn format_mtime(meta: &fs::Metadata) -> String {
    let dt: DateTime<Local> = meta
        .modified()
        .map(DateTime::<Local>::from)
        .unwrap_or_else(|_| Local::now());
    dt.to_rfc3339()
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Folders never shown in the library: dot folders (`.git`, `.trash`, ...), tool folders,
/// and the top-level `assets` image folder.
fn is_hidden_dir(name: &str, depth: usize) -> bool {
    name.starts_with('.')
        || matches!(name, "node_modules" | "__pycache__")
        || (depth == 0 && name.eq_ignore_ascii_case("assets"))
}

fn mtime_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub(crate) fn get_notes_root(state: &AppState) -> PathBuf {
    notes_root_from(&state.config.load().notes_dir)
}

/// `get_notes_root` off the async threads: reading settings.json and resolving the folder can
/// hang on a dropped network drive or a sleeping USB disk (S-L9).
pub(crate) async fn notes_root(state: &Arc<AppState>) -> PathBuf {
    let st = Arc::clone(state);
    match tokio::task::spawn_blocking(move || get_notes_root(&st)).await {
        Ok(root) => root,
        Err(_) => get_notes_root(state),
    }
}

/// `notes_root_for_write` off the async threads (S-L9).
pub(crate) async fn notes_root_writable(state: &Arc<AppState>) -> Result<PathBuf, Response> {
    let st = Arc::clone(state);
    match tokio::task::spawn_blocking(move || notes_root_for_write(&st)).await {
        Ok(r) => r,
        Err(_) => Err(err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("서버 오류가 발생했습니다.", "A server error occurred."))),
    }
}

/// `folder_status` off the async threads (S-L9).
pub(crate) async fn folder_status_async(state: &Arc<AppState>) -> NotesFolderStatus {
    let st = Arc::clone(state);
    match tokio::task::spawn_blocking(move || folder_status(&st)).await {
        Ok(v) => v,
        Err(_) => folder_status(state),
    }
}

/// Notes folder for endpoints that create, change, move or delete files. While settings.json
/// cannot be read the real folder is not known for sure, so refuse (503) instead of writing
/// into the default folder. A notes folder that is not there is refused too: creating a note
/// would otherwise re-create it as a new, empty folder.
pub(crate) fn notes_root_for_write(state: &AppState) -> Result<PathBuf, Response> {
    let root = match state.config.try_load() {
        Ok(cfg) => notes_root_from(&cfg.notes_dir),
        Err(_) => return Err(err_resp(StatusCode::SERVICE_UNAVAILABLE, settings_busy_msg())),
    };
    match probe_root(&root) {
        "ok" => Ok(root),
        status => Err(folder_problem_resp(&root, status)),
    }
}

/// Never creates the folder (a missing folder must show up as missing, see `probe_root`).
fn notes_root_from(notes_dir: &str) -> PathBuf {
    let root = PathBuf::from(notes_dir);
    fs::canonicalize(&root).unwrap_or(root)
}

/// `ok`, `missing` or `unreadable` (exists but can't be listed: no permission, not a folder).
pub(crate) fn probe_root(root: &Path) -> &'static str {
    match fs::read_dir(root) {
        Ok(_) => "ok",
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing",
        Err(_) => "unreadable",
    }
}

/// The notes folder in use and whether it can be used.
pub(crate) fn folder_status(state: &AppState) -> NotesFolderStatus {
    let settings = state.config.load();
    let root = notes_root_from(&settings.notes_dir);
    let probed = probe_root(&root);
    let path = settings.notes_dir.clone();
    match state.config.notes_dir_fallback() {
        Some(configured) => NotesFolderStatus { status: "fallback", path, configured: Some(configured) },
        None => NotesFolderStatus { status: probed, path, configured: None },
    }
}

/// "Create an empty folder here" on the missing-folder banner (the user confirmed it): creates
/// exactly the configured notes folder. Never its parents (a drive that isn't plugged in must
/// not get a look-alike path), and never during a fallback (the folder in use isn't the
/// configured one). Answers the new folder status.
pub async fn recreate_notes_folder(State(state): State<Arc<AppState>>) -> Response {
    let settings = match state.config.try_load() {
        Ok(s) => s,
        Err(_) => return err_resp(StatusCode::SERVICE_UNAVAILABLE, settings_busy_msg()),
    };
    if state.config.notes_dir_fallback().is_some() {
        return err_resp(
            StatusCode::CONFLICT,
            crate::tr!(
                "설정한 노트 폴더를 쓸 수 없는 상태라 만들지 않았습니다. 설정에서 노트 폴더를 골라 주세요.",
                "The notes folder you chose can't be used right now, so nothing was created. Please pick a notes folder in Settings."
            ),
        );
    }
    let dir = PathBuf::from(&settings.notes_dir);
    let made = tokio::task::spawn_blocking(move || recreate_dir_at(&dir)).await;
    match made {
        Ok(Ok(())) => Json(serde_json::json!({ "notes_folder": folder_status_async(&state).await })).into_response(),
        Ok(Err(r)) => r,
        Err(_) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("서버 오류가 발생했습니다.", "A server error occurred.")),
    }
}

fn recreate_dir_at(dir: &Path) -> Result<(), Response> {
    if dir.is_dir() {
        return Ok(());
    }
    if !dir.parent().map(|p| p.is_dir()).unwrap_or(false) {
        return Err(err_resp(
            StatusCode::CONFLICT,
            crate::tr!(
                "노트 폴더가 들어 있던 상위 폴더나 드라이브도 없어 만들지 않았습니다: {}",
                "The folder or drive that held the notes folder is missing too, so nothing was created: {}",
                dir.to_string_lossy()
            ),
        ));
    }
    match fs::create_dir(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && dir.is_dir() => Ok(()),
        Err(e) => Err(err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            crate::tr!("노트 폴더를 만들지 못했습니다: {}", "Couldn't create the notes folder: {}", file_error_text(&e)),
        )),
    }
}

/// 503 for a notes folder that is missing or can't be read. The text says the notes were not
/// deleted; `notes_folder` lets the UI show its banner.
fn folder_problem_resp(root: &Path, status: &'static str) -> Response {
    let path = root.to_string_lossy().to_string();
    let detail = if status == "missing" {
        crate::tr!(
            "노트 폴더를 찾을 수 없습니다: {path}. 노트는 지워지지 않았습니다. 외장 드라이브가 꽂혀 있는지, 폴더 이름이나 위치가 바뀌지 않았는지 확인해 주세요.",
            "The notes folder can't be found: {path}. Your notes have not been deleted. Check that the drive is plugged in and that the folder wasn't renamed or moved."
        )
    } else {
        crate::tr!(
            "노트 폴더를 읽을 수 없습니다: {path}. 노트는 지워지지 않았습니다. 이 앱에 폴더 접근 권한이 있는지 확인해 주세요.",
            "The notes folder can't be read: {path}. Your notes have not been deleted. Check that this app is allowed to access the folder."
        )
    };
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({
            "detail": detail,
            "notes_folder": NotesFolderStatus { status, path, configured: None },
        })),
    )
        .into_response()
}

/// Short id of a notes folder (the client sends it back with a save, see `root_id`).
pub(crate) fn root_id(root: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(root.to_string_lossy().as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

const BOM: &[u8] = b"\xEF\xBB\xBF";

/// The text the editor works with: no BOM, every line break `\n` (`\r\n` and a lone `\r`
/// too, the way the editor itself reads them).
pub(crate) fn editor_text(raw: &str) -> String {
    let text = raw.trim_start_matches('\u{feff}');
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text.to_string()
    }
}

/// The line break most used in `old` (`\r\n`, a lone `\r` or `\n`; `\n` on a tie or none).
fn majority_line_break(old: &[u8]) -> &'static str {
    let (mut crlf, mut lf, mut cr) = (0usize, 0usize, 0usize);
    let mut i = 0;
    while i < old.len() {
        match old[i] {
            b'\r' if old.get(i + 1) == Some(&b'\n') => {
                crlf += 1;
                i += 1;
            }
            b'\r' => cr += 1,
            b'\n' => lf += 1,
            _ => {}
        }
        i += 1;
    }
    if crlf > lf && crlf >= cr {
        "\r\n"
    } else if cr > lf && cr > crlf {
        "\r"
    } else {
        "\n"
    }
}

/// The bytes to write for `content` over a file that holds `old`: keeps its BOM and its
/// line break (the one it uses most; a mixed file becomes all one kind on its first edit).
/// Incoming text is normalised first, so a client sending `\r\n` never mixes an LF file.
pub(crate) fn bytes_for_file(old: &[u8], content: &str) -> Vec<u8> {
    let text = editor_text(content);
    let mut out = Vec::with_capacity(text.len() + 8);
    if old.starts_with(BOM) {
        out.extend_from_slice(BOM);
    }
    match majority_line_break(old) {
        "\n" => out.extend_from_slice(text.as_bytes()),
        eol => out.extend_from_slice(text.replace('\n', eol).as_bytes()),
    }
    out
}

/// Read-only: no write permission, or (macOS) the Finder "Locked" flag.
fn is_read_only(meta: &fs::Metadata) -> bool {
    if meta.permissions().readonly() {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const UF_IMMUTABLE: u32 = 0x0000_0002;
        const SF_IMMUTABLE: u32 = 0x0002_0000;
        if meta.st_flags() & (UF_IMMUTABLE | SF_IMMUTABLE) != 0 {
            return true;
        }
    }
    false
}

/// Which rules a path must meet.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Names {
    /// A name the app creates (new note or folder, rename target): the strict rules that work on
    /// every system, so notes still open after syncing to Windows.
    New,
    /// A note or folder that is already on the disk (open, save, rename source, delete, restore).
    /// On macOS and Linux any name the disk allows is fine (`?`, `:`, `CON`, a trailing dot or
    /// space, S-M2); it must still stay inside the notes folder and out of hidden folders.
    /// Windows keeps the strict rules: such names can't exist there, and `a:b` would name an
    /// alternate data stream.
    Existing,
}

fn validate_segments(raw_path: &str) -> Result<Vec<String>, Response> {
    validate_segments_as(raw_path, Names::New)
}

fn validate_segments_as(raw_path: &str, names: Names) -> Result<Vec<String>, Response> {
    let loose = names == Names::Existing && !cfg!(windows);
    // An existing name is taken as it is (a name may start or end with a space on the disk).
    let normalized = if loose { raw_path.to_string() } else { raw_path.trim().replace('\\', "/") };
    let parts: Vec<String> = normalized
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    if parts.is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::tr!("노트 이름이 비어 있습니다.", "The note name is empty.")));
    }
    if parts.len() > MAX_SCAN_DEPTH + 1 {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::tr!("폴더 깊이가 너무 깊습니다.", "The folder is nested too deeply.")));
    }
    if RESERVED_TOP.contains(&parts[0].to_lowercase().as_str()) {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("'{}'은(는) 시스템 예약 폴더 이름이라 사용할 수 없습니다.", "'{}' is a reserved system folder name and can't be used.", parts[0]),
        ));
    }
    for seg in &parts {
        if seg == "." || seg == ".." {
            return Err(err_resp(StatusCode::BAD_REQUEST, crate::tr!("잘못된 파일 경로입니다.", "Invalid file path.")));
        }
        if seg.starts_with('.') {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                crate::tr!("파일 또는 폴더 이름은 마침표(.)로 시작할 수 없습니다.", "File and folder names can't start with a period (.)."),
            ));
        }
        if loose {
            if seg.chars().any(|c| c == '\0') {
                return Err(err_resp(StatusCode::BAD_REQUEST, crate::tr!("잘못된 파일 경로입니다.", "Invalid file path.")));
            }
            continue;
        }
        if seg
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 32)
        {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                crate::tr!("파일 이름에 사용할 수 없는 문자가 포함되어 있습니다.", "The file name contains characters that aren't allowed."),
            ));
        }
        if seg.ends_with(' ') || seg.ends_with('.') {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                crate::tr!("파일 또는 폴더 이름은 공백이나 마침표(.)로 끝날 수 없습니다.", "File and folder names can't end with a space or a period (.)."),
            ));
        }
        let stem = seg.split('.').next().unwrap_or("").to_uppercase();
        if WIN_RESERVED.contains(&stem.as_str()) {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                crate::tr!("Windows 예약어('{}')는 사용할 수 없습니다.", "'{}' is a reserved Windows name and can't be used.", stem),
            ));
        }
    }
    Ok(parts)
}

/// A note the app creates (strict names, see `Names::New`).
pub(crate) fn resolve_safe_note_path(note_path: &str, root: &Path) -> Result<PathBuf, Response> {
    resolve_note_path_as(note_path, root, Names::New)
}

/// A note that is already on the disk (see `Names::Existing`).
pub(crate) fn resolve_existing_note_path(note_path: &str, root: &Path) -> Result<PathBuf, Response> {
    resolve_note_path_as(note_path, root, Names::Existing)
}

fn resolve_note_path_as(note_path: &str, root: &Path, names: Names) -> Result<PathBuf, Response> {
    let mut parts = validate_segments_as(note_path, names)?;
    if let Some(last) = parts.last_mut() {
        if !last.to_lowercase().ends_with(".md") {
            last.push_str(".md");
        }
    }
    probe_no_symlinks(&parts, root)
}

/// A file that is already on the disk and may be a note, an html page or a pdf: html and pdf
/// names keep their extension, anything else is a note (`.md` is appended as for notes).
pub(crate) fn resolve_existing_file_path(path: &str, root: &Path) -> Result<(PathBuf, FileKind), Response> {
    resolve_file_path_as(path, root, Names::Existing)
}

fn resolve_file_path_as(path: &str, root: &Path, names: Names) -> Result<(PathBuf, FileKind), Response> {
    let mut parts = validate_segments_as(path, names)?;
    let last = parts.last_mut().expect("validate_segments never returns an empty path");
    let kind = match FileKind::from_name(last) {
        Some(k @ (FileKind::Html | FileKind::Pdf)) => k,
        _ => {
            // `.markdown` files are listed with `kinds=all`: they open under their own name.
            let l = last.to_lowercase();
            if !l.ends_with(".md") && !l.ends_with(".markdown") {
                last.push_str(".md");
            }
            FileKind::Md
        }
    };
    Ok((probe_no_symlinks(&parts, root)?, kind))
}

/// A file the app creates inside the library (the phone inbox): strict new-name rules. The
/// extension decides the kind: `.html`/`.htm` and `.pdf` names keep their extension, any other
/// name is a note and gets `.md` appended unless it already ends in `.md` or `.markdown`.
#[cfg(feature = "mobile")]
pub(crate) fn resolve_new_file_path(path: &str, root: &Path) -> Result<(PathBuf, FileKind), Response> {
    resolve_file_path_as(path, root, Names::New)
}

/// The rename target for a file of `kind`: html and pdf keep their kind (`.htm` and `.html`
/// count as one), so the new name must end like one of its own; a note is as before.
pub(crate) fn resolve_rename_file_target(new_name: &str, root: &Path, kind: FileKind) -> Result<PathBuf, Response> {
    if kind == FileKind::Md {
        return resolve_rename_target(new_name, root);
    }
    let last = new_name.rsplit(['/', '\\']).next().unwrap_or("");
    if FileKind::from_name(last) != Some(kind) {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!(
                "이 파일은 같은 종류의 이름으로만 바꿀 수 있습니다.",
                "This file can only be renamed to a name of the same kind."
            ),
        ));
    }
    let strict = resolve_file_path_as(new_name, root, Names::New).map(|(p, _)| p);
    if strict.is_ok() {
        return strict;
    }
    if let Some((parent, file)) = new_name.rsplit_once('/') {
        if resolve_existing_folder_path(parent, root).is_ok_and(|d| d.is_dir()) {
            validate_segments(file)?;
            return resolve_file_path_as(new_name, root, Names::Existing).map(|(p, _)| p);
        }
    }
    strict
}

fn probe_no_symlinks(parts: &[String], root: &Path) -> Result<PathBuf, Response> {
    let mut probe = root.to_path_buf();
    for seg in parts {
        probe.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&probe) {
            if meta.file_type().is_symlink() {
                return Err(err_resp(
                    StatusCode::BAD_REQUEST,
                    crate::tr!("심볼릭 링크 파일은 지원하지 않습니다.", "Symbolic link files aren't supported."),
                ));
            }
        }
    }
    Ok(probe)
}

/// A rename target: the new file name follows the strict rules (`Names::New`), but it may sit in
/// a folder that already exists under an awkward name (`dir /`, `Q&A:`).
pub(crate) fn resolve_rename_target(new_name: &str, root: &Path) -> Result<PathBuf, Response> {
    let strict = resolve_safe_note_path(new_name, root);
    if strict.is_ok() {
        return strict;
    }
    if let Some((parent, file)) = new_name.rsplit_once('/') {
        if resolve_existing_folder_path(parent, root).is_ok_and(|d| d.is_dir()) {
            validate_segments(file)?;
            return resolve_existing_note_path(new_name, root);
        }
    }
    strict
}

pub(crate) fn resolve_safe_folder_path(folder_path: &str, root: &Path) -> Result<PathBuf, Response> {
    resolve_folder_path_as(folder_path, root, Names::New)
}

pub(crate) fn resolve_existing_folder_path(folder_path: &str, root: &Path) -> Result<PathBuf, Response> {
    resolve_folder_path_as(folder_path, root, Names::Existing)
}

fn resolve_folder_path_as(folder_path: &str, root: &Path, names: Names) -> Result<PathBuf, Response> {
    let parts = validate_segments_as(folder_path, names)?;
    if parts.len() > MAX_SCAN_DEPTH {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::tr!("폴더 깊이가 최대 허용치를 초과했습니다.", "The folder nesting exceeds the maximum allowed depth.")));
    }
    let mut probe = root.to_path_buf();
    for seg in &parts {
        probe.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&probe) {
            if meta.file_type().is_symlink() {
                return Err(err_resp(
                    StatusCode::BAD_REQUEST,
                    crate::tr!("심볼릭 링크 폴더는 지원하지 않습니다.", "Symbolic link folders aren't supported."),
                ));
            }
        }
    }
    if probe == root {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::tr!("루트 폴더는 변경할 수 없습니다.", "The root folder can't be changed.")));
    }
    Ok(probe)
}

/// Returns the notes and whether the scan stopped early (too many notes or folders too deep).
/// Only `.md` notes: stats, links and history pruning walk this one.
pub(crate) fn scan_markdown_files(root: &Path) -> (Vec<NoteSummary>, bool) {
    scan_library_files(root, false)
}

/// One walk over the library. `all` false: the `.md` notes only (what the app always listed).
/// `all` true: every file `FileKind::from_name` knows (`.markdown`, html, and pdf on the phone).
pub(crate) fn scan_library_files(root: &Path, all: bool) -> (Vec<NoteSummary>, bool) {
    let mut notes = Vec::new();
    let mut truncated = false;
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    'outer: while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let kind = if meta.is_file() && !entry.file_name().to_string_lossy().starts_with('.') {
                let n = entry.file_name().to_string_lossy().to_string();
                if all {
                    FileKind::from_name(&n)
                } else if n.to_lowercase().ends_with(".md") {
                    Some(FileKind::Md)
                } else {
                    None
                }
            } else {
                None
            };
            let name_os = entry.file_name();
            let name_str = name_os.to_string_lossy();
            if meta.is_dir() {
                if is_hidden_dir(&name_str, depth) {
                    continue;
                }
                if depth < MAX_SCAN_DEPTH {
                    stack.push((path, depth + 1));
                } else {
                    truncated = true;
                }
            } else if kind.is_some() {
                if notes.len() >= MAX_NOTES_COUNT {
                    truncated = true;
                    break 'outer;
                }
                if let Ok(rel) = path.strip_prefix(root) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    let stem = path
                        .file_stem()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default();
                    notes.push(NoteSummary {
                        path: rel_str,
                        name: stem,
                        updated_at: format_mtime(&meta),
                        size: meta.len(),
                        kind: kind.map_or("md", FileKind::as_str),
                        mtime_ns: mtime_ns(&meta),
                    });
                }
            }
        }
    }
    notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    (notes, truncated)
}

fn scan_folders(root: &Path) -> Vec<String> {
    let mut folders = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if depth >= MAX_SCAN_DEPTH || folders.len() >= MAX_NOTES_COUNT {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            let name_os = entry.file_name();
            let name_str = name_os.to_string_lossy();
            if is_hidden_dir(&name_str, depth) {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(root) {
                folders.push(rel.to_string_lossy().replace('\\', "/"));
                stack.push((path, depth + 1));
            }
        }
    }
    folders.sort_by_key(|p| p.to_lowercase());
    folders
}

fn count_footnotes(text: &str) -> usize {
    if !text.contains("[^") {
        return 0;
    }
    text.lines()
        .filter(|line| {
            line.starts_with("[^")
                && line.find("]:").map(|i| i > 2).unwrap_or(false)
        })
        .count()
}

pub async fn list_notes(State(state): State<Arc<AppState>>, Query(q): Query<ListQueryParams>) -> Response {
    let all = wants_all_kinds(&q.kinds);
    blocking(move || {
        let root = get_notes_root(&state);
        // Never answer an empty list for a folder that isn't there or can't be read: that looks
        // like "all my notes are gone".
        match probe_root(&root) {
            "ok" => {}
            status => return folder_problem_resp(&root, status),
        }
        let (notes, truncated) = scan_library_files(&root, all);
        let mut resp = Json(notes).into_response();
        if truncated {
            resp.headers_mut().insert("x-notes-truncated", header::HeaderValue::from_static("true"));
        }
        resp
    })
    .await
}

pub async fn get_library_stats(State(state): State<Arc<AppState>>) -> Response {
    let cache = Arc::clone(&state.stats_cache);
    blocking(move || Json(library_stats(&get_notes_root(&state), &cache)).into_response()).await
}

/// Counts for the library badge. Each note is read only when its time or size changed since the
/// last count; a note that could not be read (offline cloud file, no permission) counts as 0 and
/// is not remembered, so it is read again next time (S-L3).
pub(crate) fn library_stats(root: &Path, cache: &StatsCache) -> LibraryStats {
    let (notes, _) = scan_markdown_files(root);
    let folders = scan_folders(root);
    let mut out = LibraryStats { total_notes: notes.len(), total_folders: folders.len(), ..Default::default() };
    let mut seen = HashSet::new();

    for note in &notes {
        if note.size as usize > MAX_NOTE_BYTES {
            continue;
        }
        let target = root.join(&note.path);
        let key = target.to_string_lossy().to_string();
        seen.insert(key.clone());
        // Size and mtime come from the scan; no extra metadata call per note.
        let (mt, sz) = (note.mtime_ns, note.size);
        let cached = cache.read().ok().and_then(|g| g.get(&key).copied()).filter(|c| c.mtime_ns == mt && c.size == sz);
        let stat = match cached {
            Some(c) => c,
            None => match compute_file_stat(&target, mt, sz) {
                Some(c) => {
                    if let Ok(mut g) = cache.write() {
                        g.insert(key, c);
                    }
                    c
                }
                None => continue,
            },
        };
        out.total_chars += stat.chars;
        out.total_chars_no_spaces += stat.chars_no_spaces;
        out.total_words += stat.words;
        out.total_footnotes += stat.footnotes;
    }

    if let Ok(mut g) = cache.write() {
        if g.len() > seen.len() + 64 {
            g.retain(|k, _| seen.contains(k));
        }
    }
    out
}

/// True for an iCloud "Optimise Mac Storage" file whose text is not on this Mac: reading it would
/// download it (or fail offline). Always false elsewhere.
pub(crate) fn is_dataless(target: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        fs::symlink_metadata(target).is_ok_and(|m| m.st_flags() & SF_DATALESS != 0)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = target;
        false
    }
}

/// `None` when the note can't be read now (or is an iCloud placeholder): never cache a 0 for it.
fn compute_file_stat(target: &Path, mtime_ns: u128, size: u64) -> Option<CachedFileStat> {
    if is_dataless(target) {
        return None;
    }
    let raw = fs::read_to_string(target).ok()?;
    let text = raw.trim_start_matches('\u{feff}');
    let chars = text.chars().count();
    let chars_no_spaces = text.chars().filter(|c| !c.is_whitespace()).count();
    let words = text.split_whitespace().count();
    let footnotes = count_footnotes(text);
    Some(CachedFileStat {
        mtime_ns,
        size,
        chars,
        chars_no_spaces,
        words,
        footnotes,
    })
}

pub async fn search_notes(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SearchQueryParams>,
) -> Response {
    let q = params.q.trim().to_string();
    if q.is_empty() {
        return Json(Vec::<SearchMatch>::new()).into_response();
    }
    let all = wants_all_kinds(&params.kinds);
    let root = notes_root(&state).await;
    let matches = tokio::task::spawn_blocking(move || search_at(&root, &q, all)).await.unwrap_or_default();
    Json(matches).into_response()
}

/// Up to 50 matches: lines of notes, and (`all`) the visible text of html pages, one match per
/// page. Pdfs are never searched.
fn search_at(root: &Path, q: &str, all: bool) -> Vec<SearchMatch> {
    let q_lower = q.to_lowercase();
    let (notes, _) = scan_library_files(root, all);
    let mut results = Vec::new();
    for note in notes {
        if results.len() >= 50 {
            break;
        }
        if note.size as usize > MAX_NOTE_BYTES || note.kind == "pdf" {
            continue;
        }
        let target = root.join(&note.path);
        let Ok(raw) = fs::read_to_string(&target) else {
            continue;
        };
        if note.kind == "html" {
            let text = html_visible_text(&raw);
            if let Some(snippet) = html_snippet(&text, &q_lower) {
                results.push(SearchMatch { path: note.path.clone(), name: note.name.clone(), kind: "html", line: 0, snippet });
            }
            continue;
        }
        for (idx, line) in raw.trim_start_matches('\u{feff}').lines().enumerate() {
            if line.to_lowercase().contains(&q_lower) {
                let snippet: String = line.trim().chars().take(140).collect();
                results.push(SearchMatch {
                    path: note.path.clone(),
                    name: note.name.clone(),
                    kind: "md",
                    line: idx + 1,
                    snippet,
                });
                if results.len() >= 50 {
                    break;
                }
            }
        }
    }
    results
}

/// Up to 140 characters of `text` around the first match of `q_lower`.
fn html_snippet(text: &str, q_lower: &str) -> Option<String> {
    let lowered = text.to_lowercase();
    if !lowered.contains(q_lower) {
        return None;
    }
    let chars: Vec<char> = text.chars().collect();
    let lower: Vec<char> = lowered.chars().collect();
    let needle: Vec<char> = q_lower.chars().collect();
    // `to_lowercase` can change a text's length (rare scripts): then show the start.
    let pos = if lower.len() == chars.len() {
        lower.windows(needle.len()).position(|w| w == needle.as_slice())?
    } else {
        0
    };
    let start = pos.saturating_sub(40);
    Some(chars[start..].iter().take(140).collect())
}

/// The text a reader sees in an html page: no `<script>`/`<style>`, comments or tags,
/// entities decoded, white space collapsed.
pub(crate) fn html_visible_text(html: &str) -> String {
    const INLINE: &[&str] = &[
        "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em", "font", "i", "ins", "kbd", "mark",
        "q", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var",
    ];
    let lower = html.to_ascii_lowercase(); // same byte offsets as `html`
    let mut out = String::with_capacity(html.len() / 2);
    let mut i = 0;
    while i < html.len() {
        let Some(off) = html[i..].find('<') else {
            out.push_str(&html[i..]);
            break;
        };
        out.push_str(&html[i..i + off]);
        i += off;
        let rest = &html[i..];
        if rest.starts_with("<!--") {
            i = rest[4..].find("-->").map_or(html.len(), |e| i + 4 + e + 3);
            continue;
        }
        if !rest[1..].chars().next().is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?')) {
            out.push('<'); // a lone "<" in the text
            i += 1;
            continue;
        }
        // The end of the tag: the first ">" outside quotes.
        let mut quote = None;
        let mut end = None;
        for (k, c) in rest.char_indices().skip(1) {
            match (quote, c) {
                (Some(q), c) if c == q => quote = None,
                (Some(_), _) => {}
                (None, '"' | '\'') => quote = Some(c),
                (None, '>') => {
                    end = Some(k);
                    break;
                }
                _ => {}
            }
        }
        let Some(end) = end else { break }; // an unfinished tag: drop the rest
        let closing = rest[1..].starts_with('/');
        let name: String = rest[1..end].trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
        i += end + 1;
        if !closing && (name == "script" || name == "style") {
            let close = format!("</{name}");
            i = match lower[i..].find(&close) {
                Some(e) => {
                    let after = i + e;
                    html[after..].find('>').map_or(html.len(), |g| after + g + 1)
                }
                None => html.len(),
            };
            out.push(' ');
            continue;
        }
        if !INLINE.contains(&name.as_str()) {
            out.push(' ');
        }
    }
    decode_entities(&out).split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        // The ";" must come within a few bytes (never scan the whole rest: that is quadratic).
        let decoded = rest.as_bytes()[1..].iter().take(11).position(|&b| b == b';').and_then(|e| {
            let name = &rest[1..1 + e];
            let ch = match name {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                _ => name
                    .strip_prefix('#')
                    .and_then(|n| match n.strip_prefix(['x', 'X']) {
                        Some(h) if !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit()) => u32::from_str_radix(h, 16).ok(),
                        None if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => n.parse::<u32>().ok(),
                        _ => None,
                    })
                    .and_then(char::from_u32)
                    .map(|c| if c.is_control() && !matches!(c, '\t' | '\n') { '\u{fffd}' } else { c }),
            }?;
            Some((ch, e + 2))
        });
        match decoded {
            Some((ch, used)) => {
                out.push(ch);
                rest = &rest[used..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

pub async fn list_folders(State(state): State<Arc<AppState>>) -> Response {
    let root = notes_root(&state).await;
    let folders = tokio::task::spawn_blocking(move || scan_folders(&root))
        .await
        .unwrap_or_default();
    Json(folders).into_response()
}

pub async fn create_folder(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateFolderRequest>,
) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let target = match resolve_safe_folder_path(&req.path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if target.exists() && !target.is_dir() {
        return err_resp(StatusCode::CONFLICT, crate::tr!("같은 이름의 파일이 이미 존재합니다.", "A file with the same name already exists."));
    }
    if let Err(e) = fs::create_dir_all(&target) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("폴더 생성 실패: {}", "Couldn't create the folder: {}", file_error_text(&e)));
    }
    let rel = target
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(req.path);
    Json(serde_json::json!({ "path": rel, "created": true })).into_response()
}

/// Moves a note or folder into `<notes>/.trash/<timestamp>-<name>` instead of deleting it,
/// with a small hidden note of its original path (`trash::record`).
pub(crate) fn move_to_trash(root: &Path, target: &Path) -> std::io::Result<PathBuf> {
    let trash = root.join(TRASH_DIR);
    if let Ok(m) = fs::symlink_metadata(&trash) {
        if m.file_type().is_symlink() || !m.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                crate::tr!("휴지통(.trash) 폴더를 사용할 수 없습니다.", "The trash (.trash) folder can't be used."),
            ));
        }
    }
    fs::create_dir_all(&trash)?;
    let name = target
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "item".into());
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    let mut dest = trash.join(format!("{stamp}-{name}"));
    let mut n = 1;
    while fs::symlink_metadata(&dest).is_ok() {
        if n > 1000 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                crate::tr!("휴지통에 같은 이름이 너무 많습니다.", "The trash already has too many items with the same name."),
            ));
        }
        dest = trash.join(format!("{stamp}-{n}-{name}"));
        n += 1;
    }
    let original = rel_path(target, root, name.clone());
    let is_dir = fs::symlink_metadata(target).map(|m| m.is_dir()).unwrap_or(false);
    retry_win_io(|| fs::rename(target, &dest))?;
    // Where it came from, for the Trash view's "Restore". The item is safe in the trash even if
    // this small note can't be written (it then restores to the top folder by name).
    let id = dest.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    if let Err(e) = crate::trash::record(&trash, &id, &original, is_dir) {
        crate::applog::warn("trash", &format!("couldn't record where a deleted item came from ({id}): {e}"));
    }
    Ok(dest)
}

pub async fn delete_folder(State(state): State<Arc<AppState>>, Query(q): Query<DeleteFolderQuery>) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || delete_folder_at(&root, q.path, q.recursive)).await
}

fn delete_folder_at(root: &Path, folder_path: String, recursive: bool) -> Response {
    let target = match resolve_existing_folder_path(&folder_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !target.exists() || !target.is_dir() {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("폴더를 찾을 수 없습니다.", "Folder not found."));
    }
    let has_children = fs::read_dir(&target)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false);
    if has_children && !recursive {
        return err_resp(
            StatusCode::CONFLICT,
            crate::tr!("폴더 안에 노트나 하위 폴더가 있습니다. 함께 삭제하려면 확인이 필요합니다.", "This folder contains notes or subfolders. Please confirm to delete them together."),
        );
    }
    let res = if has_children {
        move_to_trash(root, &target).map(|_| ())
    } else {
        retry_win_io(|| fs::remove_dir(&target))
    };
    if let Err(e) = res {
        return err_resp(StatusCode::CONFLICT, crate::tr!("폴더 삭제 실패: {}", "Couldn't delete the folder: {}", file_error_text(&e)));
    }
    Json(serde_json::json!({ "deleted": true, "path": folder_path, "moved_to_trash": has_children }))
        .into_response()
}

fn detect_image_ext(data: &[u8]) -> Option<(&'static str, &'static str)> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some((".png", "image/png"));
    }
    if data.starts_with(b"\xff\xd8\xff") {
        return Some((".jpg", "image/jpeg"));
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return Some((".gif", "image/gif"));
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some((".webp", "image/webp"));
    }
    None
}

pub async fn upload_asset(
    State(state): State<Arc<AppState>>,
    mut multipart: Multipart,
) -> Response {
    let mut data: Option<Vec<u8>> = None;
    while let Ok(Some(field)) = multipart.next_field().await {
        if field.name() == Some("file") {
            match field.bytes().await {
                Ok(b) => {
                    if b.len() > MAX_IMAGE_BYTES {
                        return err_resp(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            crate::tr!("이미지 크기는 최대 10MB까지 지원합니다.", "Images can be up to 10 MB."),
                        );
                    }
                    data = Some(b.to_vec());
                    break;
                }
                Err(_) => return err_resp(StatusCode::BAD_REQUEST, crate::tr!("이미지 읽기에 실패했습니다.", "Couldn't read the image.")),
            }
        }
    }
    let Some(bytes) = data else {
        return err_resp(StatusCode::BAD_REQUEST, crate::tr!("업로드할 이미지 파일이 없습니다.", "No image file to upload."));
    };
    if bytes.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, crate::tr!("빈 이미지 파일입니다.", "The image file is empty."));
    }
    let Some((ext, _)) = detect_image_ext(&bytes) else {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("유효한 이미지 파일(PNG, JPG, GIF, WEBP)만 업로드할 수 있습니다.", "Only valid image files (PNG, JPG, GIF, WEBP) can be uploaded."),
        );
    };

    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    // Creating the folder and writing (with fsync) wait for the disk (S-L9).
    blocking(move || {
        let raw_assets = root.join("assets");
        if let Ok(m) = fs::symlink_metadata(&raw_assets) {
            if m.file_type().is_symlink() {
                return err_resp(StatusCode::BAD_REQUEST, crate::tr!("심볼릭 링크 assets 폴더는 지원하지 않습니다.", "A symbolic link assets folder isn't supported."));
            }
        }
        let _ = fs::create_dir_all(&raw_assets);

        let mut rand_bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut rand_bytes);
        let hex: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
        let stamp = Local::now().format("%Y%m%d_%H%M%S");
        let filename = format!("img_{stamp}_{hex}{ext}");
        let target = raw_assets.join(&filename);

        if let Err(e) = atomic_write_bytes(&target, &bytes, false) {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("이미지 저장 실패: {}", "Couldn't save the image: {}", file_error_text(&e)));
        }
        let url = format!("/api/notes/assets/{filename}");
        Json(serde_json::json!({
            "filename": filename,
            "url": url,
            "markdown": format!("![image]({url})")
        }))
        .into_response()
    })
    .await
}

pub async fn get_asset(
    State(state): State<Arc<AppState>>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    if filename.is_empty()
        || filename.contains("..")
        || !filename
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return err_resp(StatusCode::BAD_REQUEST, crate::tr!("잘못된 이미지 파일명입니다.", "Invalid image file name."));
    }
    let ext = Path::new(&filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let media_type = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return err_resp(StatusCode::BAD_REQUEST, crate::tr!("허용되지 않은 파일 형식입니다.", "This file type isn't allowed.")),
    };

    // Up to 10 MB read from a disk that may be slow or gone (S-L9).
    blocking(move || {
        let root = get_notes_root(&state);
        let raw_assets = root.join("assets");
        if let Ok(m) = fs::symlink_metadata(&raw_assets) {
            if m.file_type().is_symlink() {
                return err_resp(StatusCode::BAD_REQUEST, crate::tr!("심볼릭 링크 assets 폴더는 지원하지 않습니다.", "A symbolic link assets folder isn't supported."));
            }
        }
        let target = raw_assets.join(&filename);
        if let Ok(m) = fs::symlink_metadata(&target) {
            if m.file_type().is_symlink() || !m.is_file() {
                return err_resp(StatusCode::NOT_FOUND, crate::tr!("이미지를 찾을 수 없습니다.", "Image not found."));
            }
        } else {
            return err_resp(StatusCode::NOT_FOUND, crate::tr!("이미지를 찾을 수 없습니다.", "Image not found."));
        }
        match fs::read(&target) {
            Ok(bytes) => ([(header::CONTENT_TYPE, media_type)], bytes).into_response(),
            Err(_) => err_resp(StatusCode::NOT_FOUND, crate::tr!("이미지를 찾을 수 없습니다.", "Image not found.")),
        }
    })
    .await
}

fn rel_path(target: &Path, root: &Path, fallback: String) -> String {
    target
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(fallback)
}

fn stem_of(target: &Path) -> String {
    target
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// `raw` is the file's bytes as they are on disk now (for the hash); `content` the editor text.
fn note_response(
    target: &Path,
    root: &Path,
    fallback: String,
    content: String,
    raw: &[u8],
    meta: Option<&fs::Metadata>,
) -> Response {
    note_response_warn(target, root, fallback, content, raw, meta, false)
}

/// `note_response` with `history_warning` (see `NoteContent`).
fn note_response_warn(
    target: &Path,
    root: &Path,
    fallback: String,
    content: String,
    raw: &[u8],
    meta: Option<&fs::Metadata>,
    history_warning: bool,
) -> Response {
    let fresh;
    let meta = match meta {
        Some(m) => Some(m),
        None => {
            fresh = fs::metadata(target).ok();
            fresh.as_ref()
        }
    };
    let (updated_at, mtime, read_only) = match meta {
        Some(m) => (format_mtime(m), mtime_ms(m), is_read_only(m)),
        None => (Local::now().to_rfc3339(), 0, false),
    };
    Json(NoteContent {
        path: rel_path(target, root, fallback),
        name: stem_of(target),
        content,
        updated_at,
        mtime,
        hash: sha256_hex(raw),
        root_id: root_id(root),
        read_only,
        history_warning,
    })
    .into_response()
}

/// Reads a note file: its bytes and the editor text. Refuses non-UTF-8 files (never
/// lossy-decoded: a later save would corrupt them).
fn read_note_bytes(target: &Path) -> Result<(Vec<u8>, String), Response> {
    let raw = match fs::read(target) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found.")));
        }
        Err(e) => {
            return Err(err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                crate::tr!("노트 읽기에 실패했습니다: {}", "Couldn't read the note: {}", file_error_text(&e)),
            ));
        }
    };
    match std::str::from_utf8(&raw) {
        Ok(text) => {
            let content = editor_text(text);
            Ok((raw, content))
        }
        Err(_) => Err(err_resp(StatusCode::UNPROCESSABLE_ENTITY, non_utf8_msg())),
    }
}

/// Same file on disk (e.g. `a.md` vs `A.md` on a case-insensitive file system).
#[cfg(unix)]
pub(crate) fn is_same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
pub(crate) fn is_same_file(a: &Path, b: &Path) -> bool {
    fs::metadata(b).is_ok()
        && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// Runs blocking file work off the async worker threads.
pub(crate) async fn blocking(f: impl FnOnce() -> Response + Send + 'static) -> Response {
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|_| {
        err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("서버 오류가 발생했습니다.", "A server error occurred."))
    })
}

pub async fn read_note(State(state): State<Arc<AppState>>, Query(q): Query<ReadNoteQuery>) -> Response {
    let root = notes_root(&state).await;
    let note_path = q.path;
    let meta_only = matches!(q.meta.as_deref(), Some("1") | Some("true"));
    blocking(move || {
        if meta_only {
            read_note_meta_at(&root, note_path)
        } else {
            read_note_at(&root, note_path)
        }
    })
    .await
}

/// Time, hash and read-only flag of a note, without its text (re-checking an open note).
fn read_note_meta_at(root: &Path, note_path: String) -> Response {
    let target = match resolve_existing_file_path(&note_path, root) {
        Ok((p, FileKind::Md)) => p,
        Ok(_) => return not_a_note(),
        Err(r) => return r,
    };
    let meta = match fs::metadata(&target) {
        Ok(m) if m.is_file() => m,
        _ => return err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found.")),
    };
    if meta.len() as usize > MAX_NOTE_BYTES {
        return err_resp(
            StatusCode::PAYLOAD_TOO_LARGE,
            crate::tr!("노트 파일 크기가 5MB를 초과하여 열 수 없습니다.", "This note is over 5 MB, so it can't be opened."),
        );
    }
    let raw = match fs::read(&target) {
        Ok(b) => b,
        Err(_) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 읽기에 실패했습니다.", "Couldn't read the note.")),
    };
    Json(serde_json::json!({
        "path": rel_path(&target, root, note_path),
        "mtime": mtime_ms(&meta),
        "hash": sha256_hex(&raw),
        "root_id": root_id(root),
        "read_only": is_read_only(&meta),
    }))
    .into_response()
}

/// An html page or pdf asked for as a note (the viewer routes serve those).
fn not_a_note() -> Response {
    err_resp(
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        crate::tr!("노트가 아닌 파일이라 글로 열 수 없습니다.", "This file isn't a note, so it can't be opened as text."),
    )
}

/// An existing note for writing, history and restore: `.md` and `.markdown` open under their own
/// name; html and pdf files are refused.
fn resolve_existing_note_file(note_path: &str, root: &Path) -> Result<PathBuf, Response> {
    match resolve_existing_file_path(note_path, root)? {
        (p, FileKind::Md) => Ok(p),
        _ => Err(not_a_note()),
    }
}

fn read_note_at(root: &Path, note_path: String) -> Response {
    let target = match resolve_existing_file_path(&note_path, root) {
        Ok((p, FileKind::Md)) => p,
        Ok(_) => return not_a_note(),
        Err(r) => return r,
    };
    let Ok(meta) = fs::metadata(&target) else {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found."));
    };
    if !meta.is_file() {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found."));
    }
    if meta.len() as usize > MAX_NOTE_BYTES {
        return err_resp(
            StatusCode::PAYLOAD_TOO_LARGE,
            crate::tr!("노트 파일 크기가 5MB를 초과하여 열 수 없습니다.", "This note is over 5 MB, so it can't be opened."),
        );
    }
    let (raw, content) = match read_note_bytes(&target) {
        Ok(v) => v,
        Err(r) => return r,
    };
    note_response(&target, root, note_path, content, &raw, Some(&meta))
}

pub async fn create_note(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateNoteRequest>,
) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || create_note_at(&root, req)).await
}

fn create_note_at(root: &Path, req: CreateNoteRequest) -> Response {
    if let Some(id) = &req.root_id {
        if *id != root_id(root) {
            return (
                StatusCode::PRECONDITION_FAILED,
                Json(serde_json::json!({ "detail": root_changed_msg(), "reason": "root_changed" })),
            )
                .into_response();
        }
    }
    // Strict name; an existing folder with an awkward name may hold it (like rename).
    let target = match resolve_rename_target(&req.name, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let stem = target
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| crate::tr!("새 노트", "New note"));
    let initial = if req.content.trim().is_empty() {
        format!("# {stem}\n\n")
    } else {
        req.content
    };
    if initial.len() > MAX_NOTE_BYTES {
        return err_resp(StatusCode::PAYLOAD_TOO_LARGE, crate::tr!("노트 크기가 5MB를 초과할 수 없습니다.", "A note can't be larger than 5 MB."));
    }
    if let Some(parent) = target.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 생성 실패: {}", "Couldn't create the note: {}", file_error_text(&e)));
        }
    }
    // Claim the name exclusively so two creations can never overwrite each other.
    match fs::OpenOptions::new().write(true).create_new(true).open(&target) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return err_resp(StatusCode::CONFLICT, crate::tr!("같은 이름의 노트가 이미 존재합니다.", "A note with the same name already exists."));
        }
        Err(e) => {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 생성 실패: {}", "Couldn't create the note: {}", file_error_text(&e)));
        }
    }
    if let Err(e) = atomic_write_bytes(&target, initial.as_bytes(), false) {
        let _ = fs::remove_file(&target);
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 생성 실패: {}", "Couldn't create the note: {}", file_error_text(&e)));
    }
    note_response(&target, root, req.name, initial.clone(), initial.as_bytes(), None)
}

pub async fn update_note(
    State(state): State<Arc<AppState>>,
    Query(NotePathQuery { path: note_path }): Query<NotePathQuery>,
    Json(req): Json<UpdateNoteRequest>,
) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || update_note_at(&root, note_path, req)).await
}

fn update_note_at(root: &Path, note_path: String, req: UpdateNoteRequest) -> Response {
    let target = match resolve_existing_note_file(&note_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.content.len() > MAX_NOTE_BYTES {
        return err_resp(StatusCode::PAYLOAD_TOO_LARGE, crate::tr!("노트 크기가 5MB를 초과할 수 없습니다.", "A note can't be larger than 5 MB."));
    }
    // A window that loaded the note from another notes folder (the folder was switched or
    // the settings were reset meanwhile) must not write into this one, not even with force.
    if let Some(id) = &req.root_id {
        if *id != root_id(root) {
            return (
                StatusCode::PRECONDITION_FAILED,
                Json(serde_json::json!({
                    "detail": root_changed_msg(),
                    "reason": "root_changed",
                })),
            )
                .into_response();
        }
    }
    // One save at a time: the conflict check and the write must not interleave,
    // or two saves with the same base_mtime could both pass and one would be lost.
    // Held on a blocking thread (see `update_note`), so waiting here never stalls the runtime.
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    // Saving never creates files (creation is POST /api/notes only).
    let meta = match fs::metadata(&target) {
        Ok(m) if m.is_file() => m,
        _ => {
            return err_resp(
                StatusCode::NOT_FOUND,
                crate::tr!("노트를 찾을 수 없습니다. 다른 곳에서 지워졌거나 이름이 바뀌었을 수 있습니다.", "Note not found. It may have been deleted or renamed elsewhere."),
            )
        }
    };
    if is_read_only(&meta) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "detail": read_only_msg(), "reason": "read_only" })),
        )
            .into_response();
    }
    let old = match fs::read(&target) {
        Ok(b) => b,
        Err(e) => {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 저장 실패: {}", "Couldn't save the note: {}", file_error_text(&e)));
        }
    };
    let current_hash = sha256_hex(&old);
    if !req.force {
        // The content decides when the client sent it; the time is the fallback for older
        // clients (FAT32 keeps times in 2-second steps, so a change can keep the same time).
        let changed = match (&req.base_hash, req.base_mtime) {
            (Some(base), _) => *base != current_hash,
            (None, Some(base)) => mtime_ms(&meta) != base,
            (None, None) => false,
        };
        if changed {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "detail": crate::tr!("다른 프로그램에서 이 노트가 바뀌었습니다.", "Another program changed this note."),
                    "current_mtime": mtime_ms(&meta),
                    "current_hash": current_hash,
                })),
            )
                .into_response();
        }
    }
    let bytes = bytes_for_file(&old, &req.content);
    let mut history_warning = false;
    if bytes != old {
        let rel = rel_path(&target, root, note_path.clone());
        if req.force || req.reason.is_some() {
            // Text is thrown away on purpose (conflict "Overwrite") or the whole note is
            // replaced (a plugin or AI write): keep it first, or don't overwrite.
            if let Err(e) = crate::history::snapshot(root, &rel, &old) {
                return keep_first_failed(&e);
            }
        } else if let Err(e) = crate::history::snapshot_throttled(root, &rel, &old) {
            // An ordinary save still goes ahead (refusing it would put the newest text at
            // risk), but the window is told so it can say so.
            crate::applog::warn("history", &format!("couldn't keep an earlier version of {rel}: {e}"));
            history_warning = true;
        }
    }
    if let Err(e) = atomic_write_bytes(&target, &bytes, false) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 저장 실패: {}", "Couldn't save the note: {}", file_error_text(&e)));
    }
    let content = editor_text(&req.content);
    let resp = note_response_warn(&target, root, note_path, content, &bytes, None, history_warning);
    drop(_guard);
    resp
}

fn keep_first_failed(e: &std::io::Error) -> Response {
    err_resp(
        StatusCode::INTERNAL_SERVER_ERROR,
        crate::tr!(
            "덮어쓰기 전에 원래 내용을 보관하지 못해 저장하지 않았습니다: {}",
            "The current text couldn't be kept as an earlier version first, so nothing was overwritten: {}",
            file_error_text(e)
        ),
    )
}

fn root_changed_resp() -> Response {
    (
        StatusCode::PRECONDITION_FAILED,
        Json(serde_json::json!({ "detail": root_changed_msg(), "reason": "root_changed" })),
    )
        .into_response()
}

fn version_missing() -> Response {
    err_resp(StatusCode::NOT_FOUND, crate::tr!("이전 버전을 찾을 수 없습니다.", "That earlier version wasn't found."))
}

/// `GET /api/history?path=<note>`: the note's earlier versions, newest first.
pub async fn list_history(State(state): State<Arc<AppState>>, Query(q): Query<HistoryQuery>) -> Response {
    let root = notes_root(&state).await;
    blocking(move || list_history_at(&root, q.path)).await
}

fn list_history_at(root: &Path, note_path: String) -> Response {
    let target = match resolve_existing_note_file(&note_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rel = rel_path(&target, root, note_path);
    match crate::history::list(root, &rel) {
        Ok(versions) => Json(serde_json::json!({ "path": rel, "versions": versions })).into_response(),
        Err(e) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            crate::tr!("이전 버전 목록을 읽지 못했습니다: {}", "Couldn't read the earlier versions: {}", file_error_text(&e)),
        ),
    }
}

/// `GET /api/history/version?path=<note>&id=<copy>`: one earlier version's text.
pub async fn read_version(State(state): State<Arc<AppState>>, Query(q): Query<HistoryQuery>) -> Response {
    let root = notes_root(&state).await;
    blocking(move || read_version_at(&root, q.path, q.id.unwrap_or_default())).await
}

fn read_version_at(root: &Path, note_path: String, id: String) -> Response {
    let target = match resolve_existing_note_file(&note_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rel = rel_path(&target, root, note_path);
    let raw = match crate::history::read_copy(root, &rel, &id) {
        Ok(b) => b,
        Err(_) => return version_missing(),
    };
    match std::str::from_utf8(&raw) {
        Ok(text) => Json(serde_json::json!({ "id": id, "content": editor_text(text), "size": raw.len() })).into_response(),
        Err(_) => err_resp(StatusCode::UNPROCESSABLE_ENTITY, non_utf8_msg()),
    }
}

/// `POST /api/history/restore`: puts an earlier version back as the note's text, like a save
/// (same line breaks and BOM as the file has now). The current text is kept as an earlier
/// version first; a note that changed since the window last saw it is refused (409).
pub async fn restore_version(State(state): State<Arc<AppState>>, Json(req): Json<RestoreRequest>) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || restore_version_at(&root, req)).await
}

fn restore_version_at(root: &Path, req: RestoreRequest) -> Response {
    if let Some(id) = &req.root_id {
        if *id != root_id(root) {
            return root_changed_resp();
        }
    }
    let target = match resolve_existing_note_file(&req.path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rel = rel_path(&target, root, req.path.clone());
    let copy = match crate::history::read_copy(root, &rel, &req.id) {
        Ok(b) => b,
        Err(_) => return version_missing(),
    };
    let Ok(text) = std::str::from_utf8(&copy) else {
        return err_resp(StatusCode::UNPROCESSABLE_ENTITY, non_utf8_msg());
    };
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let meta = match fs::metadata(&target) {
        Ok(m) if m.is_file() => m,
        _ => return err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found.")),
    };
    if is_read_only(&meta) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "detail": read_only_msg(), "reason": "read_only" })),
        )
            .into_response();
    }
    let old = match fs::read(&target) {
        Ok(b) => b,
        Err(e) => {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 저장 실패: {}", "Couldn't save the note: {}", file_error_text(&e)));
        }
    };
    let current_hash = sha256_hex(&old);
    if let Some(base) = &req.base_hash {
        if *base != current_hash {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "detail": crate::tr!(
                        "다른 곳에서 이 노트가 바뀌어 되돌리지 않았습니다. 노트를 다시 연 뒤 해 주세요.",
                        "This note was changed elsewhere, so nothing was restored. Open the note again, then try again."
                    ),
                    "current_hash": current_hash,
                })),
            )
                .into_response();
        }
    }
    let content = editor_text(text);
    let bytes = bytes_for_file(&old, &content);
    if bytes != old {
        if let Err(e) = crate::history::snapshot(root, &rel, &old) {
            return keep_first_failed(&e);
        }
        if let Err(e) = atomic_write_bytes(&target, &bytes, false) {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 저장 실패: {}", "Couldn't save the note: {}", file_error_text(&e)));
        }
    }
    let resp = note_response(&target, root, req.path, content, &bytes, None);
    drop(_guard);
    resp
}

fn root_changed_msg() -> String {
    crate::tr!(
        "노트 폴더가 바뀌어 이 창의 노트를 저장하지 않았습니다. 지금 내용은 화면에 남아 있으니 복사해 두고, 노트를 다시 열어 주세요.",
        "The notes folder has changed, so this window's note was not saved. Your text is still on screen: copy it, then open the note again."
    )
}

fn read_only_msg() -> String {
    crate::tr!(
        "읽기 전용 파일이라 저장하지 않았습니다. 바꾸려면 파일 속성에서 읽기 전용을 풀어 주세요.",
        "This file is read-only, so it was not saved. To change it, turn off read-only in the file's properties."
    )
}

/// Keeps text the user is about to throw away (a conflict "Reload" drops unsaved typing) as
/// an earlier version of the note.
pub async fn snapshot_note(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SnapshotRequest>,
) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || snapshot_note_at(&root, req)).await
}

fn snapshot_note_at(root: &Path, req: SnapshotRequest) -> Response {
    if let Some(id) = &req.root_id {
        if *id != root_id(root) {
            return (
                StatusCode::PRECONDITION_FAILED,
                Json(serde_json::json!({ "detail": root_changed_msg(), "reason": "root_changed" })),
            )
                .into_response();
        }
    }
    let target = match resolve_existing_note_file(&req.path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.content.len() > MAX_NOTE_BYTES {
        return err_resp(StatusCode::PAYLOAD_TOO_LARGE, crate::tr!("노트 크기가 5MB를 초과할 수 없습니다.", "A note can't be larger than 5 MB."));
    }
    let rel = rel_path(&target, root, req.path.clone());
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match crate::history::snapshot(root, &rel, req.content.as_bytes()) {
        Ok(copy) => Json(serde_json::json!({ "saved": true, "copy": rel_path(&copy, root, String::new()) })).into_response(),
        Err(e) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            crate::tr!("이전 버전으로 보관하지 못했습니다: {}", "Couldn't keep it as an earlier version: {}", file_error_text(&e)),
        ),
    }
}

/// Serialises note saves, restores, renames and the trash's history moves and removals (see
/// `update_note`). Held only for quick file work. Lock order: `trash::TRASH_LOCK` first.
pub(crate) static SAVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub async fn rename_note(
    State(state): State<Arc<AppState>>,
    Query(NotePathQuery { path: note_path }): Query<NotePathQuery>,
    Json(req): Json<RenameNoteRequest>,
) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let data_dir = state.config.data_dir.clone();
    blocking(move || rename_note_at(&root, Some(&data_dir), &note_path, req.new_name)).await
}

/// Where the note ended up when a two-step rename could not finish or be undone.
struct RenameFailure {
    error: std::io::Error,
    stranded: Option<PathBuf>,
}

/// Case-only rename in two steps through a temporary name, so the file system records
/// the new letter case. `ren` does the actual renames (injected in tests).
fn rename_via_temp(
    src: &Path,
    dst: &Path,
    ren: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), RenameFailure> {
    // A visible `.md` name: if both the rename and the rollback fail, the note is still
    // listed in the library instead of vanishing as a hidden file.
    // Never reuse an existing name (a unix rename would replace that file).
    let stem = stem_of(src);
    let mut tmp = None;
    for _ in 0..16 {
        let candidate = src.with_file_name(format!("{stem}~rename-{}.md", rand::random::<u32>()));
        if fs::symlink_metadata(&candidate).is_err() {
            tmp = Some(candidate);
            break;
        }
    }
    let Some(tmp) = tmp else {
        return Err(RenameFailure {
            error: std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                crate::tr!("임시 이름을 정하지 못했습니다.", "Couldn't pick a temporary name."),
            ),
            stranded: None,
        });
    };
    if let Err(error) = retry_win_io(|| ren(src, &tmp)) {
        return Err(RenameFailure { error, stranded: None });
    }
    if let Err(error) = retry_win_io(|| ren(&tmp, dst)) {
        let stranded = retry_win_io(|| ren(&tmp, src)).err().map(|_| tmp);
        return Err(RenameFailure { error, stranded });
    }
    Ok(())
}

/// Friendly (language-aware) text for the usual rename errors; anything else keeps the OS text.
fn rename_error_text(e: &std::io::Error) -> String {
    // Windows: 32 / 33 mean another program has the file open; access denied gets the
    // permission text (read-only, Controlled folder access).
    if cfg!(windows) && file_problem(e, true) != FileProblem::Other {
        return file_error_text(e);
    }
    match e.kind() {
        std::io::ErrorKind::PermissionDenied => crate::tr!("파일 권한이 없어 바꿀 수 없습니다.", "You don't have permission to change this file."),
        std::io::ErrorKind::AlreadyExists => crate::tr!("같은 이름의 노트가 이미 있습니다.", "A note with the same name already exists."),
        std::io::ErrorKind::NotFound => crate::tr!("파일을 찾을 수 없습니다.", "File not found."),
        _ => e.to_string(),
    }
}

/// The 409 text for a failed case-only rename; names the temp file if the note was left there.
fn rename_failure_message(f: &RenameFailure, root: &Path) -> String {
    let reason = rename_error_text(&f.error);
    match &f.stranded {
        Some(tmp) => {
            let rel = rel_path(tmp, root, tmp.to_string_lossy().to_string());
            let sep = if reason.ends_with('.') { " " } else { ". " };
            crate::tr!(
                "이름 변경 실패: {reason}{sep}노트는 '{rel}'에 그대로 있습니다.",
                "Couldn't rename the note: {reason}{sep}The note is still at '{rel}'."
            )
        }
        None => crate::tr!("이름 변경 실패: {reason}", "Couldn't rename the note: {reason}"),
    }
}

/// `data_dir`: where the phone build keeps the review schedule, which follows a renamed file.
fn rename_note_at(root: &Path, data_dir: Option<&Path>, note_path: &str, new_name: String) -> Response {
    // A rename moves the note's history: never at the same time as a save or the trash's
    // history removal.
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (src, kind) = match resolve_existing_file_path(note_path, root) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !src.is_file() {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("원본 노트를 찾을 수 없습니다.", "The original note wasn't found."));
    }
    let dst = match resolve_rename_file_target(&new_name, root, kind) {
        Ok(p) => p,
        Err(r) => return r,
    };

    let mut history_warning = false;
    if dst != src {
        // On case-insensitive file systems `dst` "exists" when only the letter case changes.
        let case_only = dst.exists() && is_same_file(&src, &dst);
        if dst.exists() && !case_only {
            return err_resp(StatusCode::CONFLICT, crate::tr!("대상 이름의 노트가 이미 존재합니다.", "A note with the target name already exists."));
        }
        // Keep the text under its old name first (a rename never loses text, so a failure
        // here doesn't stop it; the window is told).
        let old_rel = rel_path(&src, root, note_path.to_string());
        // Html and pdf files have no earlier versions.
        let bytes = if kind == FileKind::Md { fs::read(&src) } else { Err(std::io::Error::from(std::io::ErrorKind::Unsupported)) };
        if let Ok(bytes) = bytes {
            if let Err(e) = crate::history::snapshot(root, &old_rel, &bytes) {
                crate::applog::warn("history", &format!("couldn't keep an earlier version of {old_rel} before a rename: {e}"));
                history_warning = true;
            }
        }
        if let Some(parent) = dst.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if case_only {
            if let Err(f) = rename_via_temp(&src, &dst, &mut |a, b| fs::rename(a, b)) {
                return err_resp(StatusCode::CONFLICT, rename_failure_message(&f, root));
            }
        } else {
            // Never replaces a note that appeared at the target name meanwhile.
            match rename_no_replace(&src, &dst) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    return err_resp(StatusCode::CONFLICT, crate::tr!("대상 이름의 노트가 이미 존재합니다.", "A note with the target name already exists."));
                }
                Err(e) => {
                    return err_resp(StatusCode::CONFLICT, crate::tr!("이름 변경 실패: {}", "Couldn't rename the note: {}", rename_error_text(&e)));
                }
            }
        }
        let new_rel = rel_path(&dst, root, new_name.clone());
        #[cfg(feature = "mobile")]
        if let Some(data_dir) = data_dir {
            crate::review::on_move(data_dir, &old_rel, &new_rel);
        }
        #[cfg(not(feature = "mobile"))]
        let _ = data_dir;
        if kind == FileKind::Md {
            if let Err(e) = crate::history::move_history(root, &old_rel, &new_rel) {
                crate::applog::warn("history", &format!("couldn't move the earlier versions of {old_rel} to {new_rel}: {e}"));
                history_warning = true;
            }
        }
    }

    if kind != FileKind::Md {
        let meta = fs::metadata(&dst).ok();
        return Json(serde_json::json!({
            "path": rel_path(&dst, root, new_name),
            "name": stem_of(&dst),
            "kind": kind.as_str(),
            "updated_at": meta.as_ref().map(format_mtime).unwrap_or_default(),
            "size": meta.as_ref().map_or(0, |m| m.len()),
        }))
        .into_response();
    }

    let raw = fs::read(&dst).unwrap_or_default();
    // Never a lossy text for a non-UTF-8 note (same as opening it: refused, so empty here).
    let content = std::str::from_utf8(&raw).map(editor_text).unwrap_or_default();
    note_response_warn(&dst, root, new_name, content, &raw, None, history_warning)
}

/// Renames `src` to `dst`, failing with `AlreadyExists` instead of replacing a file at `dst`
/// (std's `fs::rename` replaces it). macOS: `renamex_np(RENAME_EXCL)`. Elsewhere: a hard
/// link (which never replaces) then removing the old name. File systems without either
/// (FAT32/exFAT sticks) fall back to a check right before a plain rename.
pub(crate) fn rename_no_replace(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        extern "C" {
            fn renamex_np(from: *const std::ffi::c_char, to: *const std::ffi::c_char, flags: u32) -> i32;
        }
        const RENAME_EXCL: u32 = 0x0000_0004;
        let from = CString::new(src.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        let to = CString::new(dst.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        // SAFETY: both are valid NUL-terminated paths that outlive the call.
        if unsafe { renamex_np(from.as_ptr(), to.as_ptr(), RENAME_EXCL) } == 0 {
            return Ok(());
        }
        let e = std::io::Error::last_os_error();
        // ENOTSUP / EINVAL: the file system has no exclusive rename; use the fallback.
        if !matches!(e.raw_os_error(), Some(45) | Some(22)) {
            return Err(e);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        match retry_win_io(|| fs::hard_link(src, dst)) {
            Ok(()) => return finish_link_rename(src, dst, &mut |p| retry_win_io(|| fs::remove_file(p))),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(e),
            Err(_) => {} // no hard links here: fallback below
        }
    }
    if fs::symlink_metadata(dst).is_ok() {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
    }
    retry_win_io(|| fs::rename(src, dst))
}

/// Second half of a link-then-unlink rename: drop the old name. If that fails, undo the new
/// name. If the undo fails too, the note has two names (same file); say so plainly instead
/// of "already exists". `remove` is injected in tests.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn finish_link_rename(
    src: &Path,
    dst: &Path,
    remove: &mut dyn FnMut(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let Err(e) = remove(src) else {
        return Ok(());
    };
    if remove(dst).is_ok() {
        return Err(e);
    }
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    Err(std::io::Error::new(
        std::io::ErrorKind::Other,
        crate::tr!(
            "노트에 이름이 두 개 생겼습니다('{}', '{}'). 같은 노트이니 하나를 지워 주세요.",
            "The note now has two names ('{}' and '{}'). They are the same note: delete one of them.",
            name(src),
            name(dst)
        ),
    ))
}

pub async fn delete_note(
    State(state): State<Arc<AppState>>,
    Query(NotePathQuery { path: note_path }): Query<NotePathQuery>,
) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || delete_note_at(&root, note_path)).await
}

fn delete_note_at(root: &Path, note_path: String) -> Response {
    let (target, kind) = match resolve_existing_file_path(&note_path, root) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !target.is_file() {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found."));
    }
    // The note goes to the trash whole; its history stays at its path for a restore.
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut history_warning = false;
    let bytes = if kind == FileKind::Md { fs::read(&target).ok() } else { None };
    if let Some(bytes) = bytes {
        let rel = rel_path(&target, root, note_path.clone());
        if let Err(e) = crate::history::snapshot(root, &rel, &bytes) {
            crate::applog::warn("history", &format!("couldn't keep an earlier version of {rel} before a delete: {e}"));
            history_warning = true;
        }
    }
    if let Err(e) = move_to_trash(root, &target) {
        return err_resp(StatusCode::CONFLICT, crate::tr!("노트 삭제 실패: {}", "Couldn't delete the note: {}", file_error_text(&e)));
    }
    let mut body = serde_json::json!({ "deleted": true, "path": note_path, "moved_to_trash": true });
    if history_warning {
        body["history_warning"] = serde_json::Value::Bool(true);
    }
    Json(body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mtl-test-{tag}-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn hidden_dirs() {
        assert!(is_hidden_dir(".trash", 3));
        assert!(is_hidden_dir(".git", 0));
        assert!(is_hidden_dir("assets", 0));
        assert!(!is_hidden_dir("assets", 1));
        assert!(!is_hidden_dir("수학", 0));
    }

    #[test]
    fn segments_reject_bad_names() {
        assert!(validate_segments("a/b/c").is_ok());
        assert!(validate_segments("../x").is_err());
        assert!(validate_segments(".hidden/x").is_err());
        assert!(validate_segments(".trash").is_err());
        assert!(validate_segments("assets/x").is_err());
        assert!(validate_segments("a:b").is_err());
        assert!(validate_segments("CON").is_err());
        let deep = vec!["d"; MAX_SCAN_DEPTH + 2].join("/");
        assert!(validate_segments(&deep).is_err());
    }

    // S-M2: existing names follow the disk's rules (except on Windows); new names stay strict.
    // A leading space is a legal Windows name, so " lead" is accepted there too.
    #[test]
    fn existing_names_are_looser_than_new_ones() {
        for awkward in ["a:b", "why?", "CON", "dir /x", "end.", " lead", "Stats/x", "search", "folders/y"] {
            assert_eq!(validate_segments_as(awkward, Names::Existing).is_ok(), !cfg!(windows) || awkward == " lead" || awkward.starts_with("Stats") || awkward == "search" || awkward.starts_with("folders"), "{awkward:?}");
        }
        for awkward in ["a:b", "why?", "CON", "dir /x", "end."] {
            assert!(validate_segments_as(awkward, Names::New).is_err(), "{awkward:?}");
        }
        for route_like in ["Stats/x", "stats", "search", "folders/y"] {
            assert!(validate_segments_as(route_like, Names::New).is_ok(), "{route_like:?}");
        }
        for never in ["../x", "a/../b", ".trash/x", ".history/x", "assets/x", "node_modules/x", "a\0b", ""] {
            assert!(validate_segments_as(never, Names::Existing).is_err(), "{never:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn rename_target_may_sit_in_an_awkward_folder() {
        let r = Root::new();
        fs::create_dir_all(r.p().join("Q&A: x")).unwrap();
        assert!(resolve_rename_target("Q&A: x/new.md", r.p()).is_ok());
        assert!(resolve_rename_target("Q&A: x/new?.md", r.p()).is_err());
        assert!(resolve_rename_target("missing: y/new.md", r.p()).is_err());
        assert!(resolve_rename_target("plain/new.md", r.p()).is_ok());
    }

    // Review M-5: a new note may go into a folder that is already there with an awkward name.
    #[cfg(not(windows))]
    #[tokio::test]
    async fn new_note_in_an_awkward_folder() {
        let r = Root::new();
        fs::create_dir_all(r.p().join("Q&A: x")).unwrap();
        let req = |name: &str| CreateNoteRequest { name: name.into(), content: String::new(), root_id: None };
        let (st, _) = parts(create_note_at(r.p(), req("Q&A: x/new"))).await;
        assert_eq!(st, StatusCode::OK);
        assert!(r.p().join("Q&A: x/new.md").is_file());
        // The new name itself stays strict, and a missing awkward folder isn't made.
        assert_ne!(parts(create_note_at(r.p(), req("Q&A: x/new?"))).await.0, StatusCode::OK);
        assert_ne!(parts(create_note_at(r.p(), req("missing: y/new"))).await.0, StatusCode::OK);
        assert!(!r.p().join("missing: y").exists());
    }

    // S-L3: a note that can't be read is counted as 0 but not remembered, so it counts once readable.
    #[cfg(unix)]
    #[test]
    fn unreadable_notes_are_not_cached_as_empty() {
        use std::os::unix::fs::PermissionsExt;
        let r = Root::new();
        fs::write(r.p().join("a.md"), "one two three").unwrap();
        fs::write(r.p().join("b.md"), "four").unwrap();
        fs::set_permissions(r.p().join("b.md"), fs::Permissions::from_mode(0o000)).unwrap();
        let cache = StatsCache::default();
        let first = library_stats(r.p(), &cache);
        if fs::read(r.p().join("b.md")).is_ok() {
            return; // running as root: permissions don't apply
        }
        assert_eq!((first.total_notes, first.total_words), (2, 3));
        assert_eq!(cache.read().unwrap().len(), 1, "only the readable note is cached");
        fs::set_permissions(r.p().join("b.md"), fs::Permissions::from_mode(0o644)).unwrap();
        // Same time and size: the old code kept the cached 0 here.
        assert_eq!(library_stats(r.p(), &cache).total_words, 4);
        assert_eq!(cache.read().unwrap().len(), 2);
    }

    #[test]
    fn stats_count_notes_and_reuse_the_cache() {
        let r = Root::new();
        fs::create_dir_all(r.p().join("f")).unwrap();
        fs::write(r.p().join("f/a.md"), "\u{feff}one two[^1]\n\n[^1]: x").unwrap();
        let cache = StatsCache::default();
        let s = library_stats(r.p(), &cache);
        assert_eq!((s.total_notes, s.total_folders, s.total_footnotes), (1, 1, 1));
        assert_eq!(library_stats(r.p(), &cache), s);
        assert!(!is_dataless(&r.p().join("f/a.md")));
    }

    #[test]
    fn scan_skips_hidden_and_reports_files() {
        let root = temp_root("scan");
        fs::create_dir_all(root.join("sub/assets")).unwrap();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::create_dir_all(root.join(".trash")).unwrap();
        fs::write(root.join("a.md"), "x").unwrap();
        fs::write(root.join("sub/b.md"), "x").unwrap();
        fs::write(root.join("sub/assets/c.md"), "x").unwrap();
        fs::write(root.join("assets/hidden.md"), "x").unwrap();
        fs::write(root.join(".trash/old.md"), "x").unwrap();
        let (notes, truncated) = scan_markdown_files(&root);
        let mut paths: Vec<_> = notes.iter().map(|n| n.path.clone()).collect();
        paths.sort();
        assert_eq!(paths, vec!["a.md", "sub/assets/c.md", "sub/b.md"]);
        assert!(!truncated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_moves_instead_of_deleting() {
        let root = temp_root("trash");
        fs::write(root.join("n.md"), "keep me").unwrap();
        let dest = move_to_trash(&root, &root.join("n.md")).unwrap();
        assert!(!root.join("n.md").exists());
        assert_eq!(fs::read_to_string(&dest).unwrap(), "keep me");
        assert!(dest.starts_with(root.join(TRASH_DIR)));
        fs::write(root.join("n.md"), "again").unwrap();
        let dest2 = move_to_trash(&root, &root.join("n.md")).unwrap();
        assert_ne!(dest, dest2);
        let _ = fs::remove_dir_all(&root);
    }

    /// Test notes root under target/ (the notes-dir policy rejects macOS /var temp dirs).
    struct Root(PathBuf);
    impl Root {
        fn new() -> Self {
            let p = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("test-tmp")
                .join(format!("notes-{}", rand::random::<u64>()));
            fs::create_dir_all(&p).unwrap();
            Root(fs::canonicalize(&p).unwrap())
        }
        fn p(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn parts(resp: Response) -> (StatusCode, serde_json::Value) {
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    fn upd(content: &str, base_mtime: Option<i64>, force: bool) -> UpdateNoteRequest {
        UpdateNoteRequest { content: content.into(), base_mtime, force, base_hash: None, root_id: None, reason: None }
    }

    fn case_insensitive(dir: &Path) -> bool {
        let probe = dir.join("CaseProbe.md");
        fs::write(&probe, "x").unwrap();
        let yes = dir.join("caseprobe.md").exists();
        let _ = fs::remove_file(&probe);
        yes
    }

    fn listed(root: &Path) -> Vec<String> {
        let mut v: Vec<String> = scan_markdown_files(root).0.into_iter().map(|n| n.path).collect();
        v.sort();
        v
    }

    /// Windows: a note held open by another program (no sharing) cannot be saved or
    /// deleted; after the ~1 s retry the user gets plain words, and the file is kept.
    #[cfg(windows)]
    #[tokio::test]
    async fn locked_note_save_and_delete_say_another_program_has_it() {
        use std::os::windows::fs::OpenOptionsExt;
        let r = Root::new();
        let file = r.p().join("n.md");
        fs::write(&file, "v1").unwrap();
        let lock = fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap();
        let (st, body) = parts(update_note_at(r.p(), "n".into(), upd("v2", None, true))).await;
        // Replacing a file another program holds open is reported by Windows as either a
        // sharing violation or "access denied"; both texts name the other program (S-L4).
        let either = |d: &serde_json::Value, head: &str| {
            [crate::config::file_locked_msg(), crate::config::no_permission_msg()]
                .iter()
                .any(|m| d == &serde_json::Value::String(format!("{head}{m}")))
        };
        assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(either(&body["detail"], "노트 저장 실패: "), "{}", body["detail"]);
        let (st, body) = parts(delete_note_at(r.p(), "n".into())).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert!(either(&body["detail"], "노트 삭제 실패: "), "{}", body["detail"]);
        drop(lock);
        assert_eq!(fs::read_to_string(&file).unwrap(), "v1");
    }

    #[test]
    fn file_error_text_keeps_other_errors() {
        let e = std::io::Error::new(std::io::ErrorKind::Other, "disk full");
        assert_eq!(file_error_text(&e), "disk full");
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        if cfg!(windows) {
            assert_eq!(file_error_text(&denied), crate::config::no_permission_msg());
            assert_eq!(file_error_text(&std::io::Error::from_raw_os_error(32)), crate::config::file_locked_msg());
        } else {
            assert_eq!(file_error_text(&denied), denied.to_string());
        }
    }

    #[tokio::test]
    async fn update_conflict_force_missing_and_size() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "v1").unwrap();
        let (st, body) = parts(read_note_at(r.p(), "n".into())).await;
        assert_eq!(st, StatusCode::OK);
        let mtime = body["mtime"].as_i64().unwrap();

        // Stale base_mtime -> 409 with the current mtime, file untouched.
        let (st, body) = parts(update_note_at(r.p(), "n".into(), upd("v2", Some(mtime - 5000), false))).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(body["current_mtime"].as_i64(), Some(mtime));
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "v1");

        // force overrides the check.
        let (st, body) = parts(update_note_at(r.p(), "n".into(), upd("v3", Some(mtime - 5000), true))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "v3");
        let new_mtime = body["mtime"].as_i64().unwrap();
        assert_eq!(new_mtime, mtime_ms(&fs::metadata(r.p().join("n.md")).unwrap()));

        // Matching base_mtime saves.
        let (st, _) = parts(update_note_at(r.p(), "n".into(), upd("v4", Some(new_mtime), false))).await;
        assert_eq!(st, StatusCode::OK);

        // Missing file -> 404 and nothing is created.
        let (st, _) = parts(update_note_at(r.p(), "gone".into(), upd("x", None, false))).await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert!(!r.p().join("gone.md").exists());

        // Size limit.
        let big = "a".repeat(MAX_NOTE_BYTES + 1);
        let (st, _) = parts(update_note_at(r.p(), "n".into(), upd(&big, None, true))).await;
        assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "v4");
    }

    #[tokio::test]
    async fn create_writes_and_refuses_existing_names() {
        let r = Root::new();
        let req = |name: &str, content: &str| CreateNoteRequest { name: name.into(), content: content.into(), root_id: None };
        let (st, body) = parts(create_note_at(r.p(), req("sub/A", "hello"))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["path"], "sub/A.md");
        assert_eq!(fs::read_to_string(r.p().join("sub/A.md")).unwrap(), "hello");

        let (st, _) = parts(create_note_at(r.p(), req("sub/A", "other"))).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(r.p().join("sub/A.md")).unwrap(), "hello");

        if case_insensitive(r.p()) {
            let (st, _) = parts(create_note_at(r.p(), req("sub/a", "other"))).await;
            assert_eq!(st, StatusCode::CONFLICT);
            assert_eq!(fs::read_to_string(r.p().join("sub/A.md")).unwrap(), "hello");
        }
    }

    #[tokio::test]
    async fn rename_conflict_subfolder_and_case_only() {
        let r = Root::new();
        fs::write(r.p().join("a.md"), "A").unwrap();
        fs::write(r.p().join("b.md"), "B").unwrap();

        let (st, _) = parts(rename_note_at(r.p(), None, "a", "b".into())).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(r.p().join("a.md")).unwrap(), "A");
        assert_eq!(fs::read_to_string(r.p().join("b.md")).unwrap(), "B");

        let (st, body) = parts(rename_note_at(r.p(), None, "a", "new/deep/a".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["path"], "new/deep/a.md");
        assert_eq!(fs::read_to_string(r.p().join("new/deep/a.md")).unwrap(), "A");

        let (st, body) = parts(rename_note_at(r.p(), None, "b", "B".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["path"], "B.md");
        assert_eq!(listed(r.p()), vec!["B.md", "new/deep/a.md"]);
        assert_eq!(fs::read_to_string(r.p().join("B.md")).unwrap(), "B");
    }

    #[test]
    fn failed_case_rename_never_hides_the_note() {
        let r = Root::new();
        let src = r.p().join("python.md");
        let dst = r.p().join("Python.md");

        // Step 2 fails, rollback works: the note is back under its old name.
        fs::write(&src, "keep").unwrap();
        let mut calls = 0;
        let res = rename_via_temp(&src, &dst, &mut |a, b| {
            calls += 1;
            if calls == 2 {
                Err(std::io::Error::new(std::io::ErrorKind::Other, "locked"))
            } else {
                fs::rename(a, b)
            }
        });
        let f = res.err().expect("must fail");
        assert!(f.stranded.is_none());
        assert_eq!(listed(r.p()), vec!["python.md"]);

        // Step 2 and the rollback both fail: the note stays visible under the temp name.
        let mut calls = 0;
        let res = rename_via_temp(&src, &dst, &mut |a, b| {
            calls += 1;
            if calls == 1 {
                fs::rename(a, b)
            } else {
                Err(std::io::Error::new(std::io::ErrorKind::Other, "locked"))
            }
        });
        let f = res.err().expect("must fail");
        let stranded = f.stranded.expect("temp path reported");
        assert_eq!(fs::read_to_string(&stranded).unwrap(), "keep");
        let notes = listed(r.p());
        assert_eq!(notes.len(), 1);
        assert!(notes[0].starts_with("python~rename-") && notes[0].ends_with(".md"), "{notes:?}");
        assert_eq!(stranded, r.p().join(&notes[0]));
        let msg = rename_failure_message(
            &RenameFailure { error: std::io::Error::new(std::io::ErrorKind::Other, "locked"), stranded: Some(stranded) },
            r.p(),
        );
        assert!(msg.contains(&format!("'{}'", notes[0])), "{msg}");
        let plain = rename_failure_message(
            &RenameFailure { error: std::io::Error::new(std::io::ErrorKind::Other, "locked"), stranded: None },
            r.p(),
        );
        assert_eq!(plain, "이름 변경 실패: locked");
        let msg = |kind: std::io::ErrorKind, stranded: Option<PathBuf>| {
            rename_failure_message(&RenameFailure { error: std::io::Error::from(kind), stranded }, r.p())
        };
        let denied = if cfg!(windows) {
            crate::config::no_permission_msg()
        } else {
            "파일 권한이 없어 바꿀 수 없습니다."
        };
        assert_eq!(msg(std::io::ErrorKind::PermissionDenied, None), format!("이름 변경 실패: {denied}"));
        assert_eq!(
            msg(std::io::ErrorKind::AlreadyExists, None),
            "이름 변경 실패: 같은 이름의 노트가 이미 있습니다."
        );
        assert_eq!(msg(std::io::ErrorKind::NotFound, None), "이름 변경 실패: 파일을 찾을 수 없습니다.");
        assert_eq!(
            msg(std::io::ErrorKind::PermissionDenied, Some(r.p().join("x~rename-1.md"))),
            format!("이름 변경 실패: {denied} 노트는 'x~rename-1.md'에 그대로 있습니다.")
        );
        let locked = rename_failure_message(
            &RenameFailure {
                error: std::io::Error::new(std::io::ErrorKind::Other, "locked"),
                stranded: Some(r.p().join("x~rename-1.md")),
            },
            r.p(),
        );
        assert_eq!(locked, "이름 변경 실패: locked. 노트는 'x~rename-1.md'에 그대로 있습니다.");
    }

    #[tokio::test]
    async fn non_utf8_note_is_422_with_clear_message() {
        let r = Root::new();
        // "한글" in CP949
        fs::write(r.p().join("old.md"), [0xC7u8, 0xD1, 0xB1, 0xDB]).unwrap();
        let (st, body) = parts(read_note_at(r.p(), "old".into())).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["detail"], non_utf8_msg());
        assert_eq!(
            non_utf8_msg(),
            "UTF-8이 아닌 파일이라 열 수 없습니다. 메모장 등에서 UTF-8로 다시 저장해 주세요."
        );
    }

    #[test]
    fn path_validation_rejects_windows_names_and_symlinks() {
        let r = Root::new();
        for bad in ["COM1.md", "nul.md", "con.txt", "sub/LPT9", "a.", "dir./x", "dir /x"] {
            assert!(resolve_safe_note_path(bad, r.p()).is_err(), "{bad}");
            assert!(resolve_safe_folder_path(bad, r.p()).is_err(), "{bad}");
        }
        // The whole path is trimmed first, so "a " means "a"; a space inside a path is rejected.
        assert!(resolve_safe_note_path("a ", r.p()).is_ok());
        assert!(resolve_safe_note_path("COM10", r.p()).is_ok());
        #[cfg(unix)]
        {
            fs::create_dir_all(r.p().join("real")).unwrap();
            std::os::unix::fs::symlink(r.p().join("real"), r.p().join("link")).unwrap();
            assert!(resolve_safe_note_path("link/n", r.p()).is_err());
            assert!(resolve_safe_folder_path("link/sub", r.p()).is_err());
            assert!(resolve_safe_note_path("real/n", r.p()).is_ok());
        }
    }

    fn upd_hash(content: &str, base_hash: Option<&str>, force: bool, root: Option<&str>) -> UpdateNoteRequest {
        UpdateNoteRequest {
            content: content.into(),
            base_mtime: None,
            force,
            base_hash: base_hash.map(str::to_string),
            root_id: root.map(str::to_string),
            reason: None,
        }
    }

    fn history_copies(root: &Path, rel: &str) -> Vec<Vec<u8>> {
        let dir = root.join(crate::history::HISTORY_DIR).join(rel);
        let mut names: Vec<_> = fs::read_dir(&dir)
            .map(|it| it.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        names.sort_by_key(|p| crate::history::copy_sort_key(&p.file_name().unwrap().to_string_lossy()));
        names.iter().map(|p| fs::read(p).unwrap()).collect()
    }

    // S-H1: opening a note never changes it, and saving keeps its line breaks and BOM.
    #[tokio::test]
    async fn crlf_and_bom_are_kept_and_the_editor_gets_plain_lines() {
        let r = Root::new();
        let file = r.p().join("win.md");
        fs::write(&file, b"\xEF\xBB\xBFa\r\nb\r\nc").unwrap();
        let (st, body) = parts(read_note_at(r.p(), "win.md".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["content"], "a\nb\nc");
        let hash = body["hash"].as_str().unwrap().to_string();
        assert_eq!(hash, sha256_hex(&fs::read(&file).unwrap()));
        assert_eq!(fs::read(&file).unwrap(), b"\xEF\xBB\xBFa\r\nb\r\nc", "reading never writes");

        let (st, body) = parts(update_note_at(r.p(), "win.md".into(), upd_hash("a\nb\nc\nd", Some(&hash), false, None))).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(fs::read(&file).unwrap(), b"\xEF\xBB\xBFa\r\nb\r\nc\r\nd");
        assert_eq!(body["content"], "a\nb\nc\nd");
        assert_eq!(body["hash"].as_str().unwrap(), sha256_hex(&fs::read(&file).unwrap()));

        // A file with plain \n stays that way; one with no BOM gets none.
        fs::write(r.p().join("unix.md"), "x\ny").unwrap();
        let (st, _) = parts(update_note_at(r.p(), "unix.md".into(), upd("x\ny\nz", None, false))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(fs::read(r.p().join("unix.md")).unwrap(), b"x\ny\nz");

        // A lone \r (old Mac files) reaches the editor as a line break, like the editor reads it.
        assert_eq!(editor_text("a\rb\r\nc"), "a\nb\nc");
        assert_eq!(bytes_for_file(b"a\r\nb", "\u{feff}x\ny"), b"x\r\ny");
        assert_eq!(bytes_for_file(b"\xEF\xBB\xBFa", "x\r\ny"), b"\xEF\xBB\xBFx\ny");
    }

    // S-L1: a change that keeps the same file time (FAT32) is still a conflict.
    #[tokio::test]
    async fn content_hash_catches_a_change_with_the_same_time() {
        let r = Root::new();
        let file = r.p().join("n.md");
        fs::write(&file, "v1").unwrap();
        let (_, body) = parts(read_note_at(r.p(), "n".into())).await;
        let hash = body["hash"].as_str().unwrap().to_string();
        let mtime = body["mtime"].as_i64().unwrap();
        let t = fs::metadata(&file).unwrap().modified().unwrap();
        fs::write(&file, "v2 from another editor").unwrap();
        fs::OpenOptions::new().write(true).open(&file).unwrap().set_modified(t).unwrap();
        let req = UpdateNoteRequest { base_mtime: Some(mtime), ..upd_hash("mine", Some(&hash), false, None) };
        let (st, body) = parts(update_note_at(r.p(), "n".into(), req)).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(body["current_hash"].as_str().unwrap(), sha256_hex(b"v2 from another editor"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "v2 from another editor");

        // Only the time changed (a sync tool touched it): same text, so no conflict.
        let same = sha256_hex(b"v2 from another editor");
        let req = UpdateNoteRequest { base_mtime: Some(mtime - 9000), ..upd_hash("mine", Some(&same), false, None) };
        let (st, _) = parts(update_note_at(r.p(), "n".into(), req)).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(fs::read_to_string(&file).unwrap(), "mine");
    }

    // S-M1: "Overwrite" keeps the version it replaces.
    #[tokio::test]
    async fn force_overwrite_keeps_the_old_text_as_an_earlier_version() {
        let r = Root::new();
        fs::create_dir_all(r.p().join("sub")).unwrap();
        fs::write(r.p().join("sub/n.md"), "their text").unwrap();
        let (st, _) = parts(update_note_at(r.p(), "sub/n".into(), upd_hash("my text", Some("stale"), true, None))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(fs::read_to_string(r.p().join("sub/n.md")).unwrap(), "my text");
        assert_eq!(history_copies(r.p(), "sub/n.md"), vec![b"their text".to_vec()]);
        // Forcing the same text again keeps nothing new.
        let (st, _) = parts(update_note_at(r.p(), "sub/n".into(), upd_hash("my text", None, true, None))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(history_copies(r.p(), "sub/n.md").len(), 1);
        // The history is hidden from the library.
        assert_eq!(listed(r.p()), vec!["sub/n.md"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn no_overwrite_when_the_old_text_cannot_be_kept() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "their text").unwrap();
        fs::write(r.p().join(crate::history::HISTORY_DIR), "not a folder").unwrap();
        let (st, _) = parts(update_note_at(r.p(), "n".into(), upd("my text", None, true))).await;
        assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "their text");
    }

    // S-M1: "Reload" keeps the unsaved text it throws away.
    #[tokio::test]
    async fn snapshot_keeps_discarded_text() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "disk").unwrap();
        let id = root_id(r.p());
        let req = SnapshotRequest { path: "n.md".into(), content: "unsaved typing".into(), root_id: Some(id) };
        let (st, body) = parts(snapshot_note_at(r.p(), req)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert!(body["copy"].as_str().unwrap().starts_with(".history/n.md/"));
        assert_eq!(history_copies(r.p(), "n.md"), vec![b"unsaved typing".to_vec()]);
        let req = SnapshotRequest { path: "n.md".into(), content: "x".into(), root_id: Some("other".into()) };
        assert_eq!(parts(snapshot_note_at(r.p(), req)).await.0, StatusCode::PRECONDITION_FAILED);
        let req = SnapshotRequest { path: "../n.md".into(), content: "x".into(), root_id: None };
        assert_eq!(parts(snapshot_note_at(r.p(), req)).await.0, StatusCode::BAD_REQUEST);
    }

    // S-L7: a save from a window that loaded the note from another notes folder is refused.
    #[tokio::test]
    async fn save_from_another_notes_folder_is_refused_even_with_force() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "this folder's note").unwrap();
        let (_, body) = parts(read_note_at(r.p(), "n".into())).await;
        assert_eq!(body["root_id"].as_str().unwrap(), root_id(r.p()));
        let other = Root::new();
        let (st, body) = parts(update_note_at(r.p(), "n".into(), upd_hash("x", None, true, Some(&root_id(other.p()))))).await;
        assert_eq!(st, StatusCode::PRECONDITION_FAILED);
        assert_eq!(body["reason"], "root_changed");
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "this folder's note");
        let (st, _) = parts(update_note_at(r.p(), "n".into(), upd_hash("x", None, false, Some(&root_id(r.p()))))).await;
        assert_eq!(st, StatusCode::OK);
    }

    // S-L8: a read-only note says so and is never saved over, not even with force.
    #[tokio::test]
    async fn read_only_note_is_shown_but_never_saved_over() {
        let r = Root::new();
        let file = r.p().join("ro.md");
        fs::write(&file, "keep").unwrap();
        let mut perms = fs::metadata(&file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&file, perms).unwrap();
        let (st, body) = parts(read_note_at(r.p(), "ro".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["read_only"], true);
        let (_, meta) = parts(read_note_meta_at(r.p(), "ro".into())).await;
        assert_eq!(meta["read_only"], true);
        assert_eq!(meta["hash"], body["hash"]);
        assert!(meta.get("content").is_none());
        let (st, body) = parts(update_note_at(r.p(), "ro".into(), upd("changed", None, true))).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        assert_eq!(body["reason"], "read_only");
        assert_eq!(fs::read_to_string(&file).unwrap(), "keep");
        let mut perms = fs::metadata(&file).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&file, perms).unwrap();
        let (_, body) = parts(read_note_at(r.p(), "ro".into())).await;
        assert_eq!(body["read_only"], false);
    }

    // S-L2: a rename never replaces a note that exists at the target name.
    #[test]
    fn rename_no_replace_never_overwrites() {
        let r = Root::new();
        fs::write(r.p().join("a.md"), "a").unwrap();
        fs::write(r.p().join("b.md"), "b").unwrap();
        let e = rename_no_replace(&r.p().join("a.md"), &r.p().join("b.md")).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(r.p().join("a.md")).unwrap(), "a");
        assert_eq!(fs::read_to_string(r.p().join("b.md")).unwrap(), "b");
        fs::create_dir_all(r.p().join("sub")).unwrap();
        rename_no_replace(&r.p().join("a.md"), &r.p().join("sub/c.md")).unwrap();
        assert!(!r.p().join("a.md").exists());
        assert_eq!(fs::read_to_string(r.p().join("sub/c.md")).unwrap(), "a");
    }

    // `.history` is skipped everywhere `.trash` is, and nothing can be put into it.
    #[tokio::test]
    async fn history_is_hidden_and_closed_like_trash() {
        let r = Root::new();
        fs::create_dir_all(r.p().join(".history/n.md")).unwrap();
        fs::write(r.p().join(".history/n.md/20261224-101500.md"), "old findme").unwrap();
        fs::write(r.p().join("n.md"), "new").unwrap();
        assert_eq!(listed(r.p()), vec!["n.md"]);
        assert!(scan_folders(r.p()).is_empty());
        for bad in [".history/x", ".history/n.md/y"] {
            assert!(resolve_safe_note_path(bad, r.p()).is_err(), "{bad}");
            assert!(resolve_safe_folder_path(bad, r.p()).is_err(), "{bad}");
        }
        let (st, _) = parts(rename_note_at(r.p(), None, "n.md", ".history/n".into())).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        let (st, _) = parts(create_note_at(r.p(), CreateNoteRequest { name: ".history/z".into(), content: String::new(), root_id: None })).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
    }

    // S-M3: a folder that isn't there or can't be read is reported, never re-created.
    #[test]
    fn missing_and_unreadable_roots_are_told_apart() {
        let r = Root::new();
        assert_eq!(probe_root(r.p()), "ok");
        let gone = r.p().join("gone");
        assert_eq!(probe_root(&gone), "missing");
        assert_eq!(notes_root_from(&gone.to_string_lossy()), gone);
        assert!(!gone.exists(), "never re-created");
        fs::write(r.p().join("file"), "x").unwrap();
        // Windows may report a file used as a folder as "path not found".
        if cfg!(windows) {
            assert!(matches!(probe_root(&r.p().join("file")), "unreadable" | "missing"));
        } else {
            assert_eq!(probe_root(&r.p().join("file")), "unreadable");
        }
        #[cfg(unix)]
        {
            // No permission (like macOS "Don't Allow" for Documents).
            use std::os::unix::fs::PermissionsExt;
            let locked = r.p().join("locked");
            fs::create_dir_all(&locked).unwrap();
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            if fs::read_dir(&locked).is_err() {
                assert_eq!(probe_root(&locked), "unreadable");
            }
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
        }
    }

    #[tokio::test]
    async fn rename_of_a_non_utf8_note_never_returns_lossy_text() {
        let r = Root::new();
        fs::write(r.p().join("old.md"), [0xC7u8, 0xD1, 0xB1, 0xDB]).unwrap();
        let (st, body) = parts(rename_note_at(r.p(), None, "old.md", "new".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["content"], "");
        assert_eq!(fs::read(r.p().join("new.md")).unwrap(), vec![0xC7u8, 0xD1, 0xB1, 0xDB]);
    }

    // Fix round 1 (m-1): the file's own majority line ending is kept; incoming text is
    // normalised first, so a plugin's CRLF never makes an LF file mixed.
    #[test]
    fn line_endings_follow_the_files_majority() {
        assert_eq!(bytes_for_file(b"a\nb\nc\r\nd", "x\ny"), b"x\ny", "mostly LF stays LF");
        assert_eq!(bytes_for_file(b"a\r\nb\r\nc\nd", "x\ny"), b"x\r\ny", "mostly CRLF stays CRLF");
        assert_eq!(bytes_for_file(b"a\rb\rc", "x\ny"), b"x\ry", "old Mac CR stays CR");
        assert_eq!(bytes_for_file(b"a\nb", "x\r\ny\rz"), b"x\ny\nz", "incoming CRLF into an LF file");
        assert_eq!(bytes_for_file(b"single line", "x\r\ny"), b"x\ny", "no line break yet: LF");
    }

    // Fix round 1 (m-8): "Keep both" creates its copy only in the notes folder it came from.
    #[tokio::test]
    async fn create_with_another_root_id_is_refused() {
        let r = Root::new();
        let other = Root::new();
        let req = CreateNoteRequest { name: "copy".into(), content: "mine".into(), root_id: Some(root_id(other.p())) };
        let (st, body) = parts(create_note_at(r.p(), req)).await;
        assert_eq!(st, StatusCode::PRECONDITION_FAILED);
        assert_eq!(body["reason"], "root_changed");
        assert!(!r.p().join("copy.md").exists());
        let req = CreateNoteRequest { name: "copy".into(), content: "mine".into(), root_id: Some(root_id(r.p())) };
        assert_eq!(parts(create_note_at(r.p(), req)).await.0, StatusCode::OK);
    }

    // Fix round 1 (m-10): a macOS "Locked" file (uchg flag) counts as read-only.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_locked_flag_is_read_only() {
        let r = Root::new();
        let file = r.p().join("locked.md");
        fs::write(&file, "keep").unwrap();
        let ok = std::process::Command::new("chflags").arg("uchg").arg(&file).status().unwrap().success();
        assert!(ok);
        let (_, body) = parts(read_note_at(r.p(), "locked".into())).await;
        let (st, _) = parts(update_note_at(r.p(), "locked".into(), upd("changed", None, true))).await;
        std::process::Command::new("chflags").arg("nouchg").arg(&file).status().unwrap();
        assert_eq!(body["read_only"], true);
        assert_eq!(st, StatusCode::FORBIDDEN);
        assert_eq!(fs::read_to_string(&file).unwrap(), "keep");
    }

    // Fix round 1 (m-2): a failed link-then-unlink rename never ends with a misleading message.
    #[test]
    fn link_rename_undo_and_two_names_message() {
        let r = Root::new();
        let (a, b) = (r.p().join("a.md"), r.p().join("b.md"));
        fs::write(&a, "x").unwrap();
        fs::hard_link(&a, &b).unwrap();
        // The old name can't be removed but the undo works: the original error, one name left.
        let mut calls = 0;
        let e = finish_link_rename(&a, &b, &mut |p| {
            calls += 1;
            if p == a.as_path() { Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)) } else { fs::remove_file(p) }
        })
        .unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(calls, 2);
        assert!(a.exists() && !b.exists());
        // Neither can be removed: the user is told the note has two names.
        fs::hard_link(&a, &b).unwrap();
        let e = finish_link_rename(&a, &b, &mut |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))).unwrap_err();
        assert!(e.to_string().contains("a.md") && e.to_string().contains("b.md"), "{e}");
        assert_ne!(e.kind(), std::io::ErrorKind::AlreadyExists);
    }

    // S-H2: ordinary saves keep the replaced text at most once per 10 minutes; a plugin or AI
    // write (reason) always keeps it.
    #[tokio::test]
    async fn saves_keep_earlier_versions() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "v0").unwrap();
        assert_eq!(parts(update_note_at(r.p(), "n".into(), upd("v1", None, false))).await.0, StatusCode::OK);
        assert_eq!(history_copies(r.p(), "n.md"), vec![b"v0".to_vec()]);
        assert_eq!(parts(update_note_at(r.p(), "n".into(), upd("v2", None, false))).await.0, StatusCode::OK);
        assert_eq!(history_copies(r.p(), "n.md").len(), 1, "within 10 minutes: no new copy");
        let req = UpdateNoteRequest { reason: Some("plugin".into()), ..upd("v3", None, false) };
        assert_eq!(parts(update_note_at(r.p(), "n".into(), req)).await.0, StatusCode::OK);
        assert_eq!(history_copies(r.p(), "n.md"), vec![b"v0".to_vec(), b"v2".to_vec()]);
        // Saving the same text keeps nothing.
        let req = UpdateNoteRequest { reason: Some("ai".into()), ..upd("v3", None, false) };
        assert_eq!(parts(update_note_at(r.p(), "n".into(), req)).await.0, StatusCode::OK);
        assert_eq!(history_copies(r.p(), "n.md").len(), 2);
    }

    // An ordinary save still saves when the history folder can't be used (the newest text
    // matters most); a forced kind refuses (covered by no_overwrite_when_the_old_text_cannot_be_kept).
    #[tokio::test]
    async fn an_ordinary_save_is_not_blocked_by_a_broken_history_folder() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "v0").unwrap();
        fs::write(r.p().join(crate::history::HISTORY_DIR), "not a folder").unwrap();
        assert_eq!(parts(update_note_at(r.p(), "n".into(), upd("v1", None, false))).await.0, StatusCode::OK);
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "v1");
        let req = UpdateNoteRequest { reason: Some("plugin".into()), ..upd("v2", None, false) };
        assert_eq!(parts(update_note_at(r.p(), "n".into(), req)).await.0, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "v1");
    }

    // S-H2: a rename keeps a copy and takes the history along; a delete keeps a copy and
    // leaves the history where it is.
    #[tokio::test]
    async fn rename_moves_history_and_delete_keeps_it() {
        let r = Root::new();
        fs::write(r.p().join("a.md"), "text a").unwrap();
        crate::history::snapshot(r.p(), "a.md", b"older").unwrap();
        let (st, body) = parts(rename_note_at(r.p(), None, "a.md", "sub/b".into())).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert!(history_copies(r.p(), "a.md").is_empty());
        assert_eq!(history_copies(r.p(), "sub/b.md"), vec![b"older".to_vec(), b"text a".to_vec()]);

        let (st, _) = parts(delete_note_at(r.p(), "sub/b.md".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(history_copies(r.p(), "sub/b.md").len(), 2, "same text: no new copy, history stays");
    }

    // S-H2: list, read and restore earlier versions.
    #[tokio::test]
    async fn list_read_and_restore_versions() {
        let r = Root::new();
        let file = r.p().join("n.md");
        fs::write(&file, b"\xEF\xBB\xBFnow\r\ntext").unwrap();
        let old = crate::history::snapshot(r.p(), "n.md", b"old\ntext").unwrap();
        let id = old.file_name().unwrap().to_string_lossy().to_string();

        let (st, body) = parts(list_history_at(r.p(), "n".into())).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["versions"][0]["id"], id.as_str());
        assert_eq!(body["versions"][0]["size"], 8);

        let (st, body) = parts(read_version_at(r.p(), "n".into(), id.clone())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["content"], "old\ntext");
        assert_eq!(parts(read_version_at(r.p(), "n".into(), "../n.md".into())).await.0, StatusCode::NOT_FOUND);

        let hash = sha256_hex(&fs::read(&file).unwrap());
        // A stale base: someone changed the note since it was shown. Nothing is written.
        let req = RestoreRequest { path: "n.md".into(), id: id.clone(), base_hash: Some("stale".into()), root_id: None };
        assert_eq!(parts(restore_version_at(r.p(), req)).await.0, StatusCode::CONFLICT);
        assert_eq!(fs::read(&file).unwrap(), b"\xEF\xBB\xBFnow\r\ntext");
        let req = RestoreRequest { path: "n.md".into(), id: id.clone(), base_hash: Some(hash.clone()), root_id: Some("other".into()) };
        assert_eq!(parts(restore_version_at(r.p(), req)).await.0, StatusCode::PRECONDITION_FAILED);

        let req = RestoreRequest { path: "n.md".into(), id: id.clone(), base_hash: Some(hash), root_id: Some(root_id(r.p())) };
        let (st, body) = parts(restore_version_at(r.p(), req)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        // Written like a save: the file keeps its BOM and CRLF; the editor gets plain lines.
        assert_eq!(fs::read(&file).unwrap(), b"\xEF\xBB\xBFold\r\ntext");
        assert_eq!(body["content"], "old\ntext");
        // The text it replaced is kept first.
        let copies = history_copies(r.p(), "n.md");
        assert!(copies.contains(&b"\xEF\xBB\xBFnow\r\ntext".to_vec()), "{copies:?}");

        let req = RestoreRequest { path: "n.md".into(), id: "20000101-000000.md".into(), base_hash: None, root_id: None };
        assert_eq!(parts(restore_version_at(r.p(), req)).await.0, StatusCode::NOT_FOUND);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_refuses_a_read_only_note() {
        use std::os::unix::fs::PermissionsExt;
        let r = Root::new();
        let file = r.p().join("n.md");
        fs::write(&file, "now").unwrap();
        let id = crate::history::snapshot(r.p(), "n.md", b"old").unwrap().file_name().unwrap().to_string_lossy().to_string();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
        let req = RestoreRequest { path: "n.md".into(), id, base_hash: None, root_id: None };
        assert_eq!(parts(restore_version_at(r.p(), req)).await.0, StatusCode::FORBIDDEN);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "now");
    }

    // Fix round 1 (I3, M10): when `.history` can't be used, ordinary saves, renames and
    // deletes still happen and say so (`history_warning`); nothing is said when it works.
    #[tokio::test]
    async fn a_broken_history_folder_is_reported_but_does_not_block() {
        let r = Root::new();
        fs::write(r.p().join("n.md"), "v0").unwrap();
        let (st, body) = parts(update_note_at(r.p(), "n".into(), upd("v1", None, false))).await;
        assert_eq!(st, StatusCode::OK);
        assert!(body.get("history_warning").is_none(), "{body}");

        let r = Root::new();
        fs::write(r.p().join("n.md"), "v0").unwrap();
        fs::write(r.p().join("m.md"), "m").unwrap();
        fs::write(r.p().join(crate::history::HISTORY_DIR), "not a folder").unwrap();
        let (st, body) = parts(update_note_at(r.p(), "n".into(), upd("v1", None, false))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["history_warning"], true, "{body}");
        let (st, body) = parts(rename_note_at(r.p(), None, "n.md", "renamed".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["history_warning"], true, "{body}");
        assert_eq!(fs::read_to_string(r.p().join("renamed.md")).unwrap(), "v1");
        let (st, body) = parts(delete_note_at(r.p(), "m.md".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["history_warning"], true, "{body}");
        assert!(!r.p().join("m.md").exists());
    }

    // Fix round 1 (M3): a refused rename keeps no copy.
    #[tokio::test]
    async fn a_refused_rename_keeps_no_copy() {
        let r = Root::new();
        fs::write(r.p().join("a.md"), "a").unwrap();
        fs::write(r.p().join("b.md"), "b").unwrap();
        assert_eq!(parts(rename_note_at(r.p(), None, "a.md", "b".into())).await.0, StatusCode::CONFLICT);
        assert!(history_copies(r.p(), "a.md").is_empty());
    }

    // ---- html and pdf files in the library ----

    fn kinds_of(root: &Path, all: bool) -> Vec<(String, &'static str)> {
        let mut v: Vec<_> = scan_library_files(root, all).0.into_iter().map(|n| (n.path, n.kind)).collect();
        v.sort();
        v
    }

    #[test]
    fn scan_lists_html_and_kinds() {
        let r = Root::new();
        for n in ["a.md", "b.html", "c.htm", "d.pdf", "e.txt", "f.markdown"] {
            fs::write(r.p().join(n), "x").unwrap();
        }
        let mut want = vec![("a.md".to_string(), "md"), ("b.html".into(), "html"), ("c.htm".into(), "html"), ("f.markdown".into(), "md")];
        if cfg!(feature = "mobile") {
            want.push(("d.pdf".into(), "pdf"));
        }
        want.sort();
        assert_eq!(kinds_of(r.p(), true), want);
        // Without `kinds=all` the list is what it always was: `.md` notes only.
        assert_eq!(kinds_of(r.p(), false), vec![("a.md".to_string(), "md")]);
        assert_eq!(listed(r.p()), vec!["a.md"]);
        // Stats never count html or pdf.
        assert_eq!(library_stats(r.p(), &StatsCache::default()).total_notes, 1);
    }

    #[test]
    fn file_kind_from_name() {
        assert_eq!(FileKind::from_name("A.MD"), Some(FileKind::Md));
        assert_eq!(FileKind::from_name("a.markdown"), Some(FileKind::Md));
        assert_eq!(FileKind::from_name("a.HTM"), Some(FileKind::Html));
        assert_eq!(FileKind::from_name("a.txt"), None);
        assert_eq!(FileKind::from_name("a.pdf"), if cfg!(feature = "mobile") { Some(FileKind::Pdf) } else { None });
    }

    #[test]
    fn html_visible_text_strips_scripts_and_tags() {
        assert_eq!(html_visible_text("<p>A&amp;B</p><script>x()</script><style>p{}</style>"), "A&B");
        assert_eq!(html_visible_text("<!-- hi --><div>one</div>\n<div> two&nbsp;&#65;&#x42; &lt;b&gt;</div>"), "one two AB <b>");
        assert_eq!(html_visible_text("he<b>llo</b> a < b <SCRIPT type=x>if (a<b) 1</SCRIPT>end"), "hello a < b end");
        assert_eq!(html_visible_text("<a href=\"x>y\">link</a>"), "link");
    }

    #[tokio::test]
    async fn search_finds_html_text_not_markup() {
        let r = Root::new();
        fs::write(r.p().join("p.html"), "<div>hello <b>there</b></div><script>hidden()</script>").unwrap();
        fs::write(r.p().join("n.md"), "hello md").unwrap();
        let q = |q: &str, all: bool| search_at(r.p(), q, all);
        assert!(q("div", true).is_empty());
        assert!(q("hidden", true).is_empty());
        let hits = q("hello", true);
        assert_eq!(hits.len(), 2);
        let h = hits.iter().find(|m| m.kind == "html").unwrap();
        assert_eq!((h.path.as_str(), h.line), ("p.html", 0));
        assert_eq!(h.snippet, "hello there");
        // Without kinds=all only notes are searched.
        let md_only = q("hello", false);
        assert_eq!(md_only.len(), 1);
        assert_eq!(md_only[0].kind, "md");
    }

    #[tokio::test]
    async fn rename_html_keeps_kind_and_makes_no_history() {
        let r = Root::new();
        fs::write(r.p().join("b.html"), "<p>x</p>").unwrap();
        let (st, body) = parts(rename_note_at(r.p(), None, "b.html", "sub/b2.html".into())).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "sub/b2.html");
        assert_eq!(body["kind"], "html");
        assert!(r.p().join("sub/b2.html").is_file() && !r.p().join("b.html").exists());
        assert!(!r.p().join(".history").exists(), "no history for html");
        // htm and html are the same kind; another kind is refused and nothing moves.
        assert_eq!(parts(rename_note_at(r.p(), None, "sub/b2.html", "sub/b3.htm".into())).await.0, StatusCode::OK);
        assert_eq!(parts(rename_note_at(r.p(), None, "sub/b3.htm", "b.md".into())).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(parts(rename_note_at(r.p(), None, "sub/b3.htm", "b".into())).await.0, StatusCode::BAD_REQUEST);
        assert!(r.p().join("sub/b3.htm").is_file());
        assert!(!r.p().join(".history").exists());
        // A note keeps working as before.
        fs::write(r.p().join("n.md"), "n").unwrap();
        assert_eq!(parts(rename_note_at(r.p(), None, "n", "m".into())).await.0, StatusCode::OK);
        assert!(r.p().join("m.md").is_file());
    }

    #[tokio::test]
    async fn delete_html_goes_to_trash_and_restores_with_its_extension() {
        let r = Root::new();
        fs::create_dir_all(r.p().join("sub")).unwrap();
        fs::write(r.p().join("sub/p.html"), "<p>x</p>").unwrap();
        let (st, body) = parts(delete_note_at(r.p(), "sub/p.html".into())).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert!(!r.p().join("sub/p.html").exists());
        assert!(!r.p().join(".history").exists(), "no history for html");
        let items = crate::trash::list_items(r.p());
        assert_eq!(items.len(), 1);
        assert_eq!((items[0].kind, items[0].original_path.as_str()), ("note", "sub/p.html"));
        let (st, body) = parts(crate::trash::restore_at(r.p(), None, &items[0].id)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "sub/p.html");
        assert_eq!(body["file_kind"], "html");
        assert!(r.p().join("sub/p.html").is_file());
        // A taken name gets "(restored)" before the extension.
        let _ = delete_note_at(r.p(), "sub/p.html".into());
        fs::write(r.p().join("sub/p.html"), "new").unwrap();
        let items = crate::trash::list_items(r.p());
        let (st, body) = parts(crate::trash::restore_at(r.p(), None, &items[0].id)).await;
        assert_eq!(st, StatusCode::OK);
        let p = body["path"].as_str().unwrap();
        assert!(p.ends_with(").html") && p.starts_with("sub/p ("), "{p}");
    }

    #[cfg(feature = "mobile")]
    #[tokio::test]
    async fn delete_pdf_goes_to_trash_without_history() {
        let r = Root::new();
        fs::write(r.p().join("d.pdf"), b"%PDF-1.4").unwrap();
        let (st, body) = parts(delete_note_at(r.p(), "d.pdf".into())).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert!(!r.p().join("d.pdf").exists());
        assert!(!r.p().join(".history").exists());
        let items = crate::trash::list_items(r.p());
        assert_eq!(items[0].original_path, "d.pdf");
        let (st, body) = parts(crate::trash::restore_at(r.p(), None, &items[0].id)).await;
        assert_eq!((st, body["path"].as_str()), (StatusCode::OK, Some("d.pdf")));
        assert!(r.p().join("d.pdf").is_file());
    }

    #[tokio::test]
    async fn read_html_as_note_is_415() {
        let r = Root::new();
        fs::write(r.p().join("p.html"), "<p>x</p>").unwrap();
        assert_eq!(parts(read_note_at(r.p(), "p.html".into())).await.0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(parts(read_note_meta_at(r.p(), "p.html".into())).await.0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }

    #[test]
    fn entities_are_linear_and_strict() {
        let t = std::time::Instant::now();
        let big = "&".repeat(1 << 20);
        assert_eq!(html_visible_text(&big).len(), 1 << 20);
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "{:?}", t.elapsed());
        assert_eq!(html_visible_text("a&#+65;b&#x+41;c&#0;d&#1;e&#65;"), "a&#+65;b&#x+41;c\u{fffd}d\u{fffd}eA");
        assert_eq!(html_visible_text("a&#9;b&amp;"), "a b&");
    }

    #[tokio::test]
    async fn markdown_extension_files_open_rename_and_delete() {
        let r = Root::new();
        fs::write(r.p().join("f.markdown"), "# hi").unwrap();
        let (st, body) = parts(read_note_at(r.p(), "f.markdown".into())).await;
        assert_eq!((st, body["content"].as_str()), (StatusCode::OK, Some("# hi")));
        assert_eq!(parts(rename_note_at(r.p(), None, "f.markdown", "g".into())).await.0, StatusCode::OK);
        assert!(r.p().join("g.md").is_file() && !r.p().join("f.markdown").exists());
        fs::write(r.p().join("h.markdown"), "x").unwrap();
        assert_eq!(parts(delete_note_at(r.p(), "h.markdown".into())).await.0, StatusCode::OK);
        assert!(!r.p().join("h.markdown").exists());
        // A plain name still gets `.md`.
        assert_eq!(resolve_existing_file_path("n", r.p()).unwrap().0, r.p().join("n.md"));
    }

    #[tokio::test]
    async fn markdown_extension_files_save_and_have_history() {
        let r = Root::new();
        fs::write(r.p().join("f.markdown"), "one").unwrap();
        let old = crate::history::snapshot(r.p(), "f.markdown", b"zero").unwrap();
        let id = old.file_name().unwrap().to_string_lossy().to_string();
        let req = serde_json::from_value(serde_json::json!({"content": "two", "force": true})).unwrap();
        let (st, body) = parts(update_note_at(r.p(), "f.markdown".into(), req)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(fs::read_to_string(r.p().join("f.markdown")).unwrap(), "two");
        assert!(!r.p().join("f.markdown.md").exists());
        let (st, body) = parts(list_history_at(r.p(), "f.markdown".into())).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert!(!body["versions"].as_array().unwrap().is_empty());
        let (st, body) = parts(read_version_at(r.p(), "f.markdown".into(), id.clone())).await;
        assert_eq!((st, body["content"].as_str()), (StatusCode::OK, Some("zero")));
        let req = serde_json::from_value(serde_json::json!({"path": "f.markdown", "id": id})).unwrap();
        let (st, body) = parts(restore_version_at(r.p(), req)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(fs::read_to_string(r.p().join("f.markdown")).unwrap(), "zero");
        // An html page is not a note.
        fs::write(r.p().join("p.html"), "<p>x</p>").unwrap();
        let req = serde_json::from_value(serde_json::json!({"content": "x"})).unwrap();
        assert_eq!(parts(update_note_at(r.p(), "p.html".into(), req)).await.0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }

    #[cfg(not(feature = "mobile"))]
    #[tokio::test]
    async fn a_pdf_from_the_phone_is_not_restored_as_a_note_here() {
        let r = Root::new();
        fs::create_dir_all(r.p().join(".trash")).unwrap();
        fs::write(r.p().join(".trash/20261224-101500-d.pdf"), b"%PDF").unwrap();
        crate::trash::record(&r.p().join(".trash"), "20261224-101500-d.pdf", "d.pdf", false).unwrap();
        let (st, _) = parts(crate::trash::restore_at(r.p(), None, "20261224-101500-d.pdf")).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert!(r.p().join(".trash/20261224-101500-d.pdf").is_file());
        assert!(!r.p().join("d.pdf.md").exists() && !r.p().join("d.pdf").exists());
    }
}
