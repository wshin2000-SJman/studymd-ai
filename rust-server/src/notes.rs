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

use crate::config::{atomic_write_bytes, retry_win_io};
use crate::AppState;

const MAX_NOTE_BYTES: usize = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 6;
const MAX_NOTES_COUNT: usize = 2000;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "__pycache__",
    ".obsidian",
    ".trash",
    "assets",
];
const RESERVED_TOP: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "__pycache__",
    ".obsidian",
    ".trash",
    "assets",
    "folders",
    "stats",
    "search",
];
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
}

#[derive(Debug, Serialize)]
pub struct NoteContent {
    pub path: String,
    pub name: String,
    pub content: String,
    pub updated_at: String,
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

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "detail": msg.into() }))).into_response()
}

fn format_mtime(meta: &fs::Metadata) -> String {
    let dt: DateTime<Local> = meta
        .modified()
        .map(DateTime::<Local>::from)
        .unwrap_or_else(|_| Local::now());
    dt.to_rfc3339()
}

fn mtime_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn get_notes_root(state: &AppState) -> PathBuf {
    let cfg = state.config.load();
    let root = PathBuf::from(&cfg.notes_dir);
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
        return Err(err_resp(StatusCode::BAD_REQUEST, "노트 이름이 비어 있습니다."));
    }
    if parts.len() > MAX_SCAN_DEPTH + 1 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "폴더 깊이가 너무 깊습니다."));
    }
    if RESERVED_TOP.contains(&parts[0].to_lowercase().as_str()) {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            format!("'{}'은(는) 시스템 예약 폴더 이름이라 사용할 수 없습니다.", parts[0]),
        ));
    }
    for seg in &parts {
        if seg == "." || seg == ".." {
            return Err(err_resp(StatusCode::BAD_REQUEST, "잘못된 파일 경로입니다."));
        }
        if seg
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 32)
        {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                "파일 이름에 사용할 수 없는 문자가 포함되어 있습니다.",
            ));
        }
        if seg.ends_with(' ') || seg.ends_with('.') {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                "파일 또는 폴더 이름은 공백이나 마침표(.)로 끝날 수 없습니다.",
            ));
        }
        let stem = seg.split('.').next().unwrap_or("").to_uppercase();
        if WIN_RESERVED.contains(&stem.as_str()) {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                format!("Windows 예약어('{}')는 사용할 수 없습니다.", stem),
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
                    "심볼릭 링크 파일은 지원하지 않습니다.",
                ));
            }
        }
    }
    Ok(probe)
}

fn resolve_safe_folder_path(folder_path: &str, root: &Path) -> Result<PathBuf, Response> {
    let parts = validate_segments(folder_path)?;
    if parts.len() > MAX_SCAN_DEPTH {
        return Err(err_resp(StatusCode::BAD_REQUEST, "폴더 깊이가 최대 허용치를 초과했습니다."));
    }
    let mut probe = root.to_path_buf();
    for seg in &parts {
        probe.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&probe) {
            if meta.file_type().is_symlink() {
                return Err(err_resp(
                    StatusCode::BAD_REQUEST,
                    "심볼릭 링크 폴더는 지원하지 않습니다.",
                ));
            }
        }
    }
    if probe == root {
        return Err(err_resp(StatusCode::BAD_REQUEST, "루트 폴더는 변경할 수 없습니다."));
    }
    Ok(probe)
}

fn scan_markdown_files(root: &Path) -> Vec<NoteSummary> {
    let mut notes = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if notes.len() >= MAX_NOTES_COUNT {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if notes.len() >= MAX_NOTES_COUNT {
                break;
            }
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
                if depth < MAX_SCAN_DEPTH && !IGNORED_DIRS.contains(&name_str.as_ref()) {
                    stack.push((path, depth + 1));
                }
            } else if meta.is_file() && name_str.to_lowercase().ends_with(".md") {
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
                    });
                }
            }
        }
    }
    notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    notes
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
            if IGNORED_DIRS.contains(&name_str.as_ref()) {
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
    let notes = tokio::task::spawn_blocking(move || scan_markdown_files(&root))
        .await
        .unwrap_or_default();
    Json(notes).into_response()
}

pub async fn get_library_stats(State(state): State<Arc<AppState>>) -> Response {
    let root = get_notes_root(&state);
    let cache = Arc::clone(&state.stats_cache);
    let stats = tokio::task::spawn_blocking(move || {
        let notes = scan_markdown_files(&root);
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
            let Ok(meta) = fs::metadata(&target) else {
                continue;
            };
            let mt = mtime_ns(&meta);
            let sz = meta.len();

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
        let notes = scan_markdown_files(&root);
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
    let root = get_notes_root(&state);
    let target = match resolve_safe_folder_path(&req.path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if target.exists() && !target.is_dir() {
        return err_resp(StatusCode::CONFLICT, "같은 이름의 파일이 이미 존재합니다.");
    }
    if let Err(e) = fs::create_dir_all(&target) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("폴더 생성 실패: {e}"));
    }
    let rel = target
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(req.path);
    Json(serde_json::json!({ "path": rel, "created": true })).into_response()
}

pub async fn delete_folder(
    State(state): State<Arc<AppState>>,
    AxumPath(folder_path): AxumPath<String>,
    Query(q): Query<DeleteFolderQuery>,
) -> Response {
    let root = get_notes_root(&state);
    let target = match resolve_safe_folder_path(&folder_path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !target.exists() || !target.is_dir() {
        return err_resp(StatusCode::NOT_FOUND, "폴더를 찾을 수 없습니다.");
    }
    let has_children = fs::read_dir(&target)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false);
    if has_children && !q.recursive {
        return err_resp(
            StatusCode::CONFLICT,
            "폴더 안에 노트나 하위 폴더가 있습니다. 함께 삭제하려면 확인이 필요합니다.",
        );
    }
    let res = if q.recursive {
        retry_win_io(|| fs::remove_dir_all(&target))
    } else {
        retry_win_io(|| fs::remove_dir(&target))
    };
    if let Err(e) = res {
        return err_resp(StatusCode::CONFLICT, format!("폴더 삭제 실패: {e}"));
    }
    Json(serde_json::json!({ "deleted": true, "path": folder_path })).into_response()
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
                            "이미지 크기는 최대 10MB까지 지원합니다.",
                        );
                    }
                    data = Some(b.to_vec());
                    break;
                }
                Err(_) => return err_resp(StatusCode::BAD_REQUEST, "이미지 읽기에 실패했습니다."),
            }
        }
    }
    let Some(bytes) = data else {
        return err_resp(StatusCode::BAD_REQUEST, "업로드할 이미지 파일이 없습니다.");
    };
    if bytes.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, "빈 이미지 파일입니다.");
    }
    let Some((ext, _)) = detect_image_ext(&bytes) else {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "유효한 이미지 파일(PNG, JPG, GIF, WEBP)만 업로드할 수 있습니다.",
        );
    };

    let root = get_notes_root(&state);
    let raw_assets = root.join("assets");
    if let Ok(m) = fs::symlink_metadata(&raw_assets) {
        if m.file_type().is_symlink() {
            return err_resp(StatusCode::BAD_REQUEST, "심볼릭 링크 assets 폴더는 지원하지 않습니다.");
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
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("이미지 저장 실패: {e}"));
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
        return err_resp(StatusCode::BAD_REQUEST, "잘못된 이미지 파일명입니다.");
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
        _ => return err_resp(StatusCode::BAD_REQUEST, "허용되지 않은 파일 형식입니다."),
    };

    let root = get_notes_root(&state);
    let raw_assets = root.join("assets");
    if let Ok(m) = fs::symlink_metadata(&raw_assets) {
        if m.file_type().is_symlink() {
            return err_resp(StatusCode::BAD_REQUEST, "심볼릭 링크 assets 폴더는 지원하지 않습니다.");
        }
    }
    let target = raw_assets.join(&filename);
    if let Ok(m) = fs::symlink_metadata(&target) {
        if m.file_type().is_symlink() || !m.is_file() {
            return err_resp(StatusCode::NOT_FOUND, "이미지를 찾을 수 없습니다.");
        }
    } else {
        return err_resp(StatusCode::NOT_FOUND, "이미지를 찾을 수 없습니다.");
    }
    match fs::read(&target) {
        Ok(bytes) => ([(header::CONTENT_TYPE, media_type)], bytes).into_response(),
        Err(_) => err_resp(StatusCode::NOT_FOUND, "이미지를 찾을 수 없습니다."),
    }
}

pub async fn read_note(
    State(state): State<Arc<AppState>>,
    AxumPath(note_path): AxumPath<String>,
) -> Response {
    let root = get_notes_root(&state);
    let target = match resolve_safe_note_path(&note_path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Ok(meta) = fs::metadata(&target) else {
        return err_resp(StatusCode::NOT_FOUND, "노트를 찾을 수 없습니다.");
    };
    if !meta.is_file() {
        return err_resp(StatusCode::NOT_FOUND, "노트를 찾을 수 없습니다.");
    }
    if meta.len() as usize > MAX_NOTE_BYTES {
        return err_resp(
            StatusCode::PAYLOAD_TOO_LARGE,
            "노트 파일 크기가 5MB를 초과하여 열 수 없습니다.",
        );
    }
    let Ok(raw) = fs::read_to_string(&target) else {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "노트 읽기에 실패했습니다.");
    };
    let content = raw.trim_start_matches('\u{feff}').to_string();
    let rel = target
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(note_path);
    let name = target
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    Json(NoteContent {
        path: rel,
        name,
        content,
        updated_at: format_mtime(&meta),
    })
    .into_response()
}

pub async fn create_note(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateNoteRequest>,
) -> Response {
    let root = get_notes_root(&state);
    let target = match resolve_safe_note_path(&req.name, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if target.exists() {
        return err_resp(StatusCode::CONFLICT, "같은 이름의 노트가 이미 존재합니다.");
    }
    let stem = target
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "새 노트".into());
    let initial = if req.content.trim().is_empty() {
        format!("# {stem}\n\n")
    } else {
        req.content
    };
    if initial.len() > MAX_NOTE_BYTES {
        return err_resp(StatusCode::PAYLOAD_TOO_LARGE, "노트 크기가 5MB를 초과할 수 없습니다.");
    }
    if let Err(e) = atomic_write_bytes(&target, initial.as_bytes(), false) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("노트 생성 실패: {e}"));
    }
    let rel = target
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(req.name);
    let updated_at = fs::metadata(&target)
        .map(|m| format_mtime(&m))
        .unwrap_or_else(|_| Local::now().to_rfc3339());
    Json(NoteContent {
        path: rel,
        name: stem,
        content: initial,
        updated_at,
    })
    .into_response()
}

pub async fn update_note(
    State(state): State<Arc<AppState>>,
    AxumPath(note_path): AxumPath<String>,
    Json(req): Json<UpdateNoteRequest>,
) -> Response {
    let root = get_notes_root(&state);
    let target = match resolve_safe_note_path(&note_path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.content.len() > MAX_NOTE_BYTES {
        return err_resp(StatusCode::PAYLOAD_TOO_LARGE, "노트 크기가 5MB를 초과할 수 없습니다.");
    }
    if let Err(e) = atomic_write_bytes(&target, req.content.as_bytes(), false) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("노트 저장 실패: {e}"));
    }
    let rel = target
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(note_path);
    let stem = target
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let updated_at = fs::metadata(&target)
        .map(|m| format_mtime(&m))
        .unwrap_or_else(|_| Local::now().to_rfc3339());
    Json(NoteContent {
        path: rel,
        name: stem,
        content: req.content,
        updated_at,
    })
    .into_response()
}

pub async fn rename_note(
    State(state): State<Arc<AppState>>,
    AxumPath(raw_path): AxumPath<String>,
    Json(req): Json<RenameNoteRequest>,
) -> Response {
    let note_path = raw_path.strip_suffix("/rename").unwrap_or(&raw_path);
    let root = get_notes_root(&state);
    let src = match resolve_safe_note_path(note_path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !src.exists() {
        return err_resp(StatusCode::NOT_FOUND, "원본 노트를 찾을 수 없습니다.");
    }
    let dst = match resolve_safe_note_path(&req.new_name, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if dst.exists() && dst != src {
        return err_resp(StatusCode::CONFLICT, "대상 이름의 노트가 이미 존재합니다.");
    }
    if let Some(parent) = dst.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Err(e) = retry_win_io(|| fs::rename(&src, &dst)) {
        return err_resp(StatusCode::CONFLICT, format!("이름 변경 실패: {e}"));
    }
    let content = fs::read_to_string(&dst)
        .unwrap_or_default()
        .trim_start_matches('\u{feff}')
        .to_string();
    let rel = dst
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(req.new_name);
    let stem = dst
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let updated_at = fs::metadata(&dst)
        .map(|m| format_mtime(&m))
        .unwrap_or_else(|_| Local::now().to_rfc3339());
    Json(NoteContent {
        path: rel,
        name: stem,
        content,
        updated_at,
    })
    .into_response()
}

pub async fn delete_note(
    State(state): State<Arc<AppState>>,
    AxumPath(note_path): AxumPath<String>,
) -> Response {
    let root = get_notes_root(&state);
    let target = match resolve_safe_note_path(&note_path, &root) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !target.exists() {
        return err_resp(StatusCode::NOT_FOUND, "노트를 찾을 수 없습니다.");
    }
    if let Err(e) = retry_win_io(|| fs::remove_file(&target)) {
        return err_resp(StatusCode::CONFLICT, format!("노트 삭제 실패: {e}"));
    }
    Json(serde_json::json!({ "deleted": true, "path": note_path })).into_response()
}
