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

use crate::config::{atomic_write_bytes, file_error_text, is_transient_lock, retry_win_io, file_locked_msg, settings_busy_msg};
use crate::llm::err_resp;
use crate::AppState;

pub(crate) const MAX_NOTE_BYTES: usize = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 20;
const MAX_NOTES_COUNT: usize = 20_000;
const TRASH_DIR: &str = ".trash";
/// Shown when a note is not valid UTF-8 (e.g. an old CP949 file). Never lossy-decode:
/// a later save would corrupt the file.
pub(crate) fn non_utf8_msg() -> &'static str {
    crate::i18n::tr(
        "UTF-8이 아닌 파일이라 열 수 없습니다. 메모장 등에서 UTF-8로 다시 저장해 주세요.",
        "This file isn't UTF-8, so it can't be opened. Re-save it as UTF-8 in Notepad or another editor.",
    )
}
const RESERVED_TOP: &[&str] = &[
    "node_modules",
    "__pycache__",
    "assets",
    "folders",
    "stats",
    "search",
];
const WIN_RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Serialize, Deserialize)]
pub struct NoteSummary {
    pub path: String,
    pub name: String,
    pub updated_at: String,
    pub size: u64,
    /// Internal only (stats cache key); not part of the API.
    #[serde(skip)]
    pub mtime_ns: u128,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct NoteContent {
    pub path: String,
    pub name: String,
    pub content: String,
    pub updated_at: String,
    /// Last modified time in ms since epoch (send back as `base_mtime` when saving).
    pub mtime: i64,
}

#[derive(Debug, Deserialize)]
pub struct CreateNoteRequest {
    pub name: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateNoteRequest {
    pub content: String,
    /// `mtime` the client loaded; a different current mtime means someone else changed the file.
    #[serde(default)]
    pub base_mtime: Option<i64>,
    #[serde(default)]
    pub force: bool,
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
    #[serde(default)]
    pub recursive: bool,
}

#[derive(Debug, Deserialize)]
pub struct SearchQueryParams {
    pub q: String,
}

#[derive(Debug, Serialize)]
pub struct SearchMatch {
    pub path: String,
    pub name: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Debug, Serialize)]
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

/// Notes folder for endpoints that create, change, move or delete files. While settings.json
/// cannot be read the real folder is not known for sure, so refuse (503) instead of writing
/// into the default folder.
fn notes_root_for_write(state: &AppState) -> Result<PathBuf, Response> {
    match state.config.try_load() {
        Ok(cfg) => Ok(notes_root_from(&cfg.notes_dir)),
        Err(_) => Err(err_resp(StatusCode::SERVICE_UNAVAILABLE, settings_busy_msg())),
    }
}

fn notes_root_from(notes_dir: &str) -> PathBuf {
    let root = PathBuf::from(notes_dir);
    let _ = fs::create_dir_all(&root);
    fs::canonicalize(&root).unwrap_or(root)
}

fn validate_segments(raw_path: &str) -> Result<Vec<String>, Response> {
    let normalized = raw_path.trim().replace('\\', "/");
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

fn resolve_safe_note_path(note_path: &str, root: &Path) -> Result<PathBuf, Response> {
    let mut parts = validate_segments(note_path)?;
    if let Some(last) = parts.last_mut() {
        if !last.to_lowercase().ends_with(".md") {
            last.push_str(".md");
        }
    }
    let mut probe = root.to_path_buf();
    for seg in &parts {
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

fn resolve_safe_folder_path(folder_path: &str, root: &Path) -> Result<PathBuf, Response> {
    let parts = validate_segments(folder_path)?;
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
pub(crate) fn scan_markdown_files(root: &Path) -> (Vec<NoteSummary>, bool) {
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
            } else if meta.is_file()
                && !name_str.starts_with('.')
                && name_str.to_lowercase().ends_with(".md")
            {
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

pub async fn list_notes(State(state): State<Arc<AppState>>) -> Response {
    let root = get_notes_root(&state);
    let (notes, truncated) = tokio::task::spawn_blocking(move || scan_markdown_files(&root))
        .await
        .unwrap_or_default();
    let mut resp = Json(notes).into_response();
    if truncated {
        resp.headers_mut()
            .insert("x-notes-truncated", header::HeaderValue::from_static("true"));
    }
    resp
}

pub async fn get_library_stats(State(state): State<Arc<AppState>>) -> Response {
    let root = get_notes_root(&state);
    let cache = Arc::clone(&state.stats_cache);
    let stats = tokio::task::spawn_blocking(move || {
        let (notes, _) = scan_markdown_files(&root);
        let folders = scan_folders(&root);
        let mut total_chars = 0usize;
        let mut total_chars_no_spaces = 0usize;
        let mut total_words = 0usize;
        let mut total_footnotes = 0usize;
        let mut seen = HashSet::new();

        for note in &notes {
            if note.size as usize > MAX_NOTE_BYTES {
                continue;
            }
            let target = root.join(&note.path);
            let key = target.to_string_lossy().to_string();
            seen.insert(key.clone());
            // Size and mtime come from the scan; no extra metadata call per note.
            let mt = note.mtime_ns;
            let sz = note.size;

            let cached = cache.read().ok().and_then(|g| g.get(&key).copied());
            let stat = if let Some(c) = cached {
                if c.mtime_ns == mt && c.size == sz {
                    c
                } else {
                    compute_file_stat(&target, mt, sz)
                }
            } else {
                compute_file_stat(&target, mt, sz)
            };

            if let Ok(mut g) = cache.write() {
                g.insert(key, stat);
            }
            total_chars += stat.chars;
            total_chars_no_spaces += stat.chars_no_spaces;
            total_words += stat.words;
            total_footnotes += stat.footnotes;
        }

        if let Ok(mut g) = cache.write() {
            if g.len() > seen.len() + 64 {
                g.retain(|k, _| seen.contains(k));
            }
        }

        LibraryStats {
            total_notes: notes.len(),
            total_folders: folders.len(),
            total_chars,
            total_chars_no_spaces,
            total_words,
            total_footnotes,
        }
    })
    .await
    .unwrap_or(LibraryStats {
        total_notes: 0,
        total_folders: 0,
        total_chars: 0,
        total_chars_no_spaces: 0,
        total_words: 0,
        total_footnotes: 0,
    });
    Json(stats).into_response()
}

fn compute_file_stat(target: &Path, mtime_ns: u128, size: u64) -> CachedFileStat {
    let raw = fs::read_to_string(target).unwrap_or_default();
    let text = raw.trim_start_matches('\u{feff}');
    let chars = text.chars().count();
    let chars_no_spaces = text.chars().filter(|c| !c.is_whitespace()).count();
    let words = text.split_whitespace().count();
    let footnotes = count_footnotes(text);
    CachedFileStat {
        mtime_ns,
        size,
        chars,
        chars_no_spaces,
        words,
        footnotes,
    }
}

pub async fn search_notes(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SearchQueryParams>,
) -> Response {
    let q = params.q.trim().to_string();
    if q.is_empty() {
        return Json(Vec::<SearchMatch>::new()).into_response();
    }
    let root = get_notes_root(&state);
    let matches = tokio::task::spawn_blocking(move || {
        let q_lower = q.to_lowercase();
        let (notes, _) = scan_markdown_files(&root);
        let mut results = Vec::new();
        for note in notes {
            if results.len() >= 50 {
                break;
            }
            if note.size as usize > MAX_NOTE_BYTES {
                continue;
            }
            let target = root.join(&note.path);
            let Ok(raw) = fs::read_to_string(&target) else {
                continue;
            };
            for (idx, line) in raw.trim_start_matches('\u{feff}').lines().enumerate() {
                if line.to_lowercase().contains(&q_lower) {
                    let snippet: String = line.trim().chars().take(140).collect();
                    results.push(SearchMatch {
                        path: note.path.clone(),
                        name: note.name.clone(),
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
    })
    .await
    .unwrap_or_default();
    Json(matches).into_response()
}

pub async fn list_folders(State(state): State<Arc<AppState>>) -> Response {
    let root = get_notes_root(&state);
    let folders = tokio::task::spawn_blocking(move || scan_folders(&root))
        .await
        .unwrap_or_default();
    Json(folders).into_response()
}

pub async fn create_folder(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateFolderRequest>,
) -> Response {
    let root = match notes_root_for_write(&state) {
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

/// Moves a note or folder into `<notes>/.trash/<timestamp>-<name>` instead of deleting it.
fn move_to_trash(root: &Path, target: &Path) -> std::io::Result<PathBuf> {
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
    retry_win_io(|| fs::rename(target, &dest))?;
    Ok(dest)
}

pub async fn delete_folder(
    State(state): State<Arc<AppState>>,
    AxumPath(folder_path): AxumPath<String>,
    Query(q): Query<DeleteFolderQuery>,
) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || delete_folder_at(&root, folder_path, q.recursive)).await
}

fn delete_folder_at(root: &Path, folder_path: String, recursive: bool) -> Response {
    let target = match resolve_safe_folder_path(&folder_path, root) {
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

    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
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

fn note_response(
    target: &Path,
    root: &Path,
    fallback: String,
    content: String,
    meta: Option<&fs::Metadata>,
) -> Response {
    let fresh;
    let meta = match meta {
        Some(m) => Some(m),
        None => {
            fresh = fs::metadata(target).ok();
            fresh.as_ref()
        }
    };
    let (updated_at, mtime) = match meta {
        Some(m) => (format_mtime(m), mtime_ms(m)),
        None => (Local::now().to_rfc3339(), 0),
    };
    Json(NoteContent {
        path: rel_path(target, root, fallback),
        name: stem_of(target),
        content,
        updated_at,
        mtime,
    })
    .into_response()
}

/// Same file on disk (e.g. `a.md` vs `A.md` on a case-insensitive file system).
#[cfg(unix)]
fn is_same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn is_same_file(a: &Path, b: &Path) -> bool {
    fs::metadata(b).is_ok()
        && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// Runs blocking file work off the async worker threads.
async fn blocking(f: impl FnOnce() -> Response + Send + 'static) -> Response {
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|_| {
        err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("서버 오류가 발생했습니다.", "A server error occurred."))
    })
}

pub async fn read_note(
    State(state): State<Arc<AppState>>,
    AxumPath(note_path): AxumPath<String>,
) -> Response {
    let root = get_notes_root(&state);
    blocking(move || read_note_at(&root, note_path)).await
}

fn read_note_at(root: &Path, note_path: String) -> Response {
    let target = match resolve_safe_note_path(&note_path, root) {
        Ok(p) => p,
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
    let raw = match fs::read_to_string(&target) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            return err_resp(StatusCode::UNPROCESSABLE_ENTITY, non_utf8_msg());
        }
        Err(_) => {
            return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 읽기에 실패했습니다.", "Couldn't read the note."));
        }
    };
    let content = raw.trim_start_matches('\u{feff}').to_string();
    note_response(&target, root, note_path, content, Some(&meta))
}

pub async fn create_note(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateNoteRequest>,
) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || create_note_at(&root, req)).await
}

fn create_note_at(root: &Path, req: CreateNoteRequest) -> Response {
    let target = match resolve_safe_note_path(&req.name, root) {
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
    note_response(&target, root, req.name, initial, None)
}

pub async fn update_note(
    State(state): State<Arc<AppState>>,
    AxumPath(note_path): AxumPath<String>,
    Json(req): Json<UpdateNoteRequest>,
) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || update_note_at(&root, note_path, req)).await
}

fn update_note_at(root: &Path, note_path: String, req: UpdateNoteRequest) -> Response {
    let target = match resolve_safe_note_path(&note_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.content.len() > MAX_NOTE_BYTES {
        return err_resp(StatusCode::PAYLOAD_TOO_LARGE, crate::tr!("노트 크기가 5MB를 초과할 수 없습니다.", "A note can't be larger than 5 MB."));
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
    if !req.force {
        if let Some(base) = req.base_mtime {
            let current = mtime_ms(&meta);
            if current != base {
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "detail": crate::tr!("다른 프로그램에서 이 노트가 바뀌었습니다.", "Another program changed this note."),
                        "current_mtime": current,
                    })),
                )
                    .into_response();
            }
        }
    }
    if let Err(e) = atomic_write_bytes(&target, req.content.as_bytes(), false) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("노트 저장 실패: {}", "Couldn't save the note: {}", file_error_text(&e)));
    }
    let resp = note_response(&target, root, note_path, req.content, None);
    drop(_guard);
    resp
}

/// Serialises note saves (see `update_note`). Held only for a quick file write.
static SAVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub async fn rename_note(
    State(state): State<Arc<AppState>>,
    AxumPath(raw_path): AxumPath<String>,
    Json(req): Json<RenameNoteRequest>,
) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || {
        let note_path = raw_path.strip_suffix("/rename").unwrap_or(&raw_path);
        rename_note_at(&root, note_path, req.new_name)
    })
    .await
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
    // Windows: PermissionDenied / 32 / 33 mean another program has the file open.
    if is_transient_lock(e) {
        return file_locked_msg().into();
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

fn rename_note_at(root: &Path, note_path: &str, new_name: String) -> Response {
    let src = match resolve_safe_note_path(note_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !src.is_file() {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("원본 노트를 찾을 수 없습니다.", "The original note wasn't found."));
    }
    let dst = match resolve_safe_note_path(&new_name, root) {
        Ok(p) => p,
        Err(r) => return r,
    };

    if dst != src {
        // On case-insensitive file systems `dst` "exists" when only the letter case changes.
        let case_only = dst.exists() && is_same_file(&src, &dst);
        if dst.exists() && !case_only {
            return err_resp(StatusCode::CONFLICT, crate::tr!("대상 이름의 노트가 이미 존재합니다.", "A note with the target name already exists."));
        }
        if let Some(parent) = dst.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if case_only {
            if let Err(f) = rename_via_temp(&src, &dst, &mut |a, b| fs::rename(a, b)) {
                return err_resp(StatusCode::CONFLICT, rename_failure_message(&f, root));
            }
        } else {
            // std has no portable "rename without overwrite"; check again right before
            // renaming to keep the window as small as possible.
            if dst.exists() {
                return err_resp(StatusCode::CONFLICT, crate::tr!("대상 이름의 노트가 이미 존재합니다.", "A note with the target name already exists."));
            }
            if let Err(e) = retry_win_io(|| fs::rename(&src, &dst)) {
                return err_resp(StatusCode::CONFLICT, crate::tr!("이름 변경 실패: {}", "Couldn't rename the note: {}", rename_error_text(&e)));
            }
        }
    }

    let content = fs::read_to_string(&dst)
        .unwrap_or_default()
        .trim_start_matches('\u{feff}')
        .to_string();
    note_response(&dst, root, new_name, content, None)
}

pub async fn delete_note(
    State(state): State<Arc<AppState>>,
    AxumPath(note_path): AxumPath<String>,
) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || delete_note_at(&root, note_path)).await
}

fn delete_note_at(root: &Path, note_path: String) -> Response {
    let target = match resolve_safe_note_path(&note_path, root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !target.is_file() {
        return err_resp(StatusCode::NOT_FOUND, crate::tr!("노트를 찾을 수 없습니다.", "Note not found."));
    }
    if let Err(e) = move_to_trash(root, &target) {
        return err_resp(StatusCode::CONFLICT, crate::tr!("노트 삭제 실패: {}", "Couldn't delete the note: {}", file_error_text(&e)));
    }
    Json(serde_json::json!({ "deleted": true, "path": note_path, "moved_to_trash": true })).into_response()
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
        UpdateNoteRequest { content: content.into(), base_mtime, force }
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
        assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["detail"], format!("노트 저장 실패: {}", file_locked_msg()));
        let (st, body) = parts(delete_note_at(r.p(), "n".into())).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(body["detail"], format!("노트 삭제 실패: {}", file_locked_msg()));
        drop(lock);
        assert_eq!(fs::read_to_string(&file).unwrap(), "v1");
    }

    #[test]
    fn file_error_text_keeps_other_errors() {
        let e = std::io::Error::new(std::io::ErrorKind::Other, "disk full");
        assert_eq!(file_error_text(&e), "disk full");
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        if cfg!(windows) {
            assert_eq!(file_error_text(&denied), file_locked_msg());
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
        let req = |name: &str, content: &str| CreateNoteRequest { name: name.into(), content: content.into() };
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

        let (st, _) = parts(rename_note_at(r.p(), "a", "b".into())).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(r.p().join("a.md")).unwrap(), "A");
        assert_eq!(fs::read_to_string(r.p().join("b.md")).unwrap(), "B");

        let (st, body) = parts(rename_note_at(r.p(), "a", "new/deep/a".into())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["path"], "new/deep/a.md");
        assert_eq!(fs::read_to_string(r.p().join("new/deep/a.md")).unwrap(), "A");

        let (st, body) = parts(rename_note_at(r.p(), "b", "B".into())).await;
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
            "다른 프로그램이 파일을 쓰고 있습니다."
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
}
