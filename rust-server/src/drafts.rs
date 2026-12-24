//! Unsaved text journal (S-M6): the app window sends the text of a note that has not reached
//! the disk yet every few seconds and whenever a save fails. It lives in `<data_dir>/drafts/`,
//! outside the notes folder, so it survives a closed window, a renderer crash or a lost
//! browser profile as long as the text reached the server once. The window also keeps a copy
//! in IndexedDB for the moments the server is gone.
//!
//! One file per note: `<data_dir>/drafts/<sha256(root_id + NUL + path), 32 hex>.json`
//! holding `{root_id, path, text, base_hash, saved_at}`. A draft is deleted after a successful
//! save of the same text and when the user deals with it on the recovery prompt. Every delete
//! names the text it is about (`text_hash`, SHA-256 of the UTF-8 text): another window may have
//! kept newer text for the same note meanwhile, and that is never deleted.
//!
//! Limits: 5 MB per draft (like a note) and 200 drafts (the oldest are dropped, logged). Drafts
//! never expire by age: after a crash the user may not open the app for weeks.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use crate::config::{atomic_write_bytes, file_error_text};
use crate::server::err_resp;
use crate::notes::{blocking, notes_root, root_id, MAX_NOTE_BYTES};
use crate::server::AppState;

pub const DRAFTS_DIR: &str = "drafts";
pub const MAX_DRAFTS: usize = 200;
const MAX_PATH_CHARS: usize = 1024;

/// Serialises draft writes, deletes and the count cap.
static DRAFTS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Draft {
    pub root_id: String,
    pub path: String,
    pub text: String,
    #[serde(default)]
    pub base_hash: Option<String>,
    /// Milliseconds since the epoch (the window's clock, so both copies agree).
    pub saved_at: i64,
}

#[derive(Debug, Serialize)]
pub struct DraftMeta {
    pub root_id: String,
    pub path: String,
    pub base_hash: Option<String>,
    pub saved_at: i64,
    /// Size of the draft file in bytes (about the text's size).
    pub size: usize,
}

#[derive(Debug, Deserialize)]
pub struct PutDraftRequest {
    pub root_id: String,
    pub path: String,
    pub text: String,
    #[serde(default)]
    pub base_hash: Option<String>,
    #[serde(default)]
    pub saved_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct DraftQuery {
    pub root_id: String,
    pub path: String,
    /// For a delete (required there): SHA-256 hex of the text that may be deleted (a comma
    /// separated list: any of them).
    #[serde(default)]
    pub text_hash: Option<String>,
}

/// Only the fields the list needs: the text is skipped while parsing, not kept in memory.
#[derive(Debug, Deserialize)]
struct DraftHead {
    root_id: String,
    path: String,
    #[serde(default)]
    base_hash: Option<String>,
    saved_at: i64,
}

pub fn text_hash(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn drafts_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(DRAFTS_DIR)
}

fn file_for(data_dir: &Path, root: &str, path: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(root.as_bytes());
    h.update([0u8]);
    h.update(path.as_bytes());
    let hex: String = h.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect();
    drafts_dir(data_dir).join(format!("{hex}.json"))
}

fn valid_root_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The path is only stored and matched as data (restoring goes through the notes API, which
/// checks it again), but keep it to something that can be a note path.
fn valid_path(p: &str) -> bool {
    !p.trim().is_empty() && p.chars().count() <= MAX_PATH_CHARS && !p.chars().any(|c| c.is_control())
}

fn bad_request() -> Response {
    err_resp(StatusCode::BAD_REQUEST, crate::tr!("잘못된 요청입니다.", "Invalid request."))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn read_draft(file: &Path) -> Option<Draft> {
    let bytes = fs::read(file).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Draft files (`*.json`) with their modified time.
fn draft_files(dir: &Path) -> Vec<(PathBuf, SystemTime)> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_str()?;
            if name.starts_with('.') || !name.ends_with(".json") {
                return None;
            }
            let meta = fs::symlink_metadata(&p).ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((p, meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)))
        })
        .collect()
}

pub fn put_at(data_dir: &Path, req: PutDraftRequest) -> Response {
    if !valid_root_id(&req.root_id) || !valid_path(&req.path) {
        return bad_request();
    }
    if req.text.len() > MAX_NOTE_BYTES {
        return err_resp(
            StatusCode::PAYLOAD_TOO_LARGE,
            crate::tr!("노트 크기가 5MB를 초과할 수 없습니다.", "A note can't be larger than 5 MB."),
        );
    }
    let file = file_for(data_dir, &req.root_id, &req.path);
    let draft = Draft {
        root_id: req.root_id,
        path: req.path,
        text: req.text,
        base_hash: req.base_hash,
        saved_at: req.saved_at.unwrap_or_else(now_ms),
    };
    let bytes = match serde_json::to_vec(&draft) {
        Ok(b) => b,
        Err(_) => return bad_request(),
    };
    let _guard = DRAFTS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    if let Err(e) = atomic_write_bytes(&file, &bytes, true) {
        return err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            crate::tr!("저장하지 못한 글을 보관하지 못했습니다: {}", "Couldn't keep the unsaved text: {}", file_error_text(&e)),
        );
    }
    enforce_cap(&drafts_dir(data_dir), &file, MAX_DRAFTS);
    Json(serde_json::json!({ "saved": true, "saved_at": draft.saved_at })).into_response()
}

/// Keeps at most `max` drafts: the oldest go first, never `keep` (the one just written).
fn enforce_cap(dir: &Path, keep: &Path, max: usize) {
    let mut files = draft_files(dir);
    if files.len() <= max {
        return;
    }
    files.sort_by_key(|(_, t)| *t);
    let mut extra = files.len() - max;
    for (p, _) in files {
        if extra == 0 {
            break;
        }
        if p == keep {
            continue;
        }
        if fs::remove_file(&p).is_ok() {
            extra -= 1;
            crate::applog::warn(
                "drafts",
                &format!(
                    "more than {max} unsaved-text copies: dropped the oldest ({})",
                    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
                ),
            );
        }
    }
}

pub fn get_at(data_dir: &Path, q: &DraftQuery) -> Response {
    if !valid_root_id(&q.root_id) || !valid_path(&q.path) {
        return bad_request();
    }
    match read_draft(&file_for(data_dir, &q.root_id, &q.path)) {
        Some(d) if d.root_id == q.root_id && d.path == q.path => Json(d).into_response(),
        _ => err_resp(StatusCode::NOT_FOUND, crate::tr!("보관된 글이 없습니다.", "There is no kept text.")),
    }
}

/// Deletes the draft only when its text is the one named by `text_hash` (answers
/// `deleted: false` otherwise: newer text from another window stays).
pub fn delete_at(data_dir: &Path, q: &DraftQuery) -> Response {
    let Some(want) = q.text_hash.as_deref() else { return bad_request() };
    if !valid_root_id(&q.root_id) || !valid_path(&q.path) {
        return bad_request();
    }
    let file = file_for(data_dir, &q.root_id, &q.path);
    let _guard = DRAFTS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    match read_draft(&file) {
        Some(d) if !{
            let have = text_hash(&d.text);
            want.split(',').take(64).any(|h| h.trim().eq_ignore_ascii_case(&have))
        } => {
            return Json(serde_json::json!({ "deleted": false })).into_response();
        }
        None if file.exists() => {
            // Unreadable (damaged): keep it rather than guess.
            return Json(serde_json::json!({ "deleted": false })).into_response();
        }
        _ => {}
    }
    match fs::remove_file(&file) {
        Ok(()) => Json(serde_json::json!({ "deleted": true })).into_response(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Json(serde_json::json!({ "deleted": false })).into_response(),
        Err(e) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            crate::tr!("보관된 글을 지우지 못했습니다: {}", "Couldn't delete the kept text: {}", file_error_text(&e)),
        ),
    }
}

/// Drafts of the notes folder `root` (drafts of other notes folders show only when that
/// folder is the notes folder again), newest first, without their text.
pub fn list_for(data_dir: &Path, root: &str) -> Vec<DraftMeta> {
    let mut out: Vec<DraftMeta> = draft_files(&drafts_dir(data_dir))
        .into_iter()
        .filter_map(|(p, _)| {
            let bytes = fs::read(&p).ok()?;
            let h: DraftHead = serde_json::from_slice(&bytes).ok()?;
            Some((h, bytes.len()))
        })
        .filter(|(h, _)| h.root_id == root)
        .map(|(h, size)| DraftMeta { size, root_id: h.root_id, path: h.path, base_hash: h.base_hash, saved_at: h.saved_at })
        .collect();
    out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    out
}

/// Removes leftover temp files of the drafts folder. Drafts themselves never expire.
pub fn cleanup(data_dir: &Path) {
    let dir = drafts_dir(data_dir);
    let _guard = DRAFTS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    crate::config::cleanup_stale_temp_files(&dir, Duration::from_secs(60 * 60));
}

pub async fn list_drafts(State(state): State<Arc<AppState>>) -> Response {
    let root = root_id(&notes_root(&state).await);
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let drafts = list_for(&data_dir, &root);
        Json(serde_json::json!({ "root_id": root, "drafts": drafts })).into_response()
    })
    .await
}

pub async fn get_draft(State(state): State<Arc<AppState>>, Query(q): Query<DraftQuery>) -> Response {
    let data_dir = state.config.data_dir.clone();
    blocking(move || get_at(&data_dir, &q)).await
}

/// Never depends on the notes folder: a missing folder is exactly when the text must be kept.
pub async fn put_draft(State(state): State<Arc<AppState>>, Json(req): Json<PutDraftRequest>) -> Response {
    let data_dir = state.config.data_dir.clone();
    blocking(move || put_at(&data_dir, req)).await
}

pub async fn delete_draft(State(state): State<Arc<AppState>>, Query(q): Query<DraftQuery>) -> Response {
    let data_dir = state.config.data_dir.clone();
    blocking(move || delete_at(&data_dir, &q)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Self {
            let p = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("test-tmp")
                .join(format!("drafts-{}", rand::random::<u64>()));
            fs::create_dir_all(&p).unwrap();
            Dir(p)
        }
        fn p(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn parts(resp: Response) -> (StatusCode, serde_json::Value) {
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    fn put(root: &str, path: &str, text: &str, at: i64) -> PutDraftRequest {
        PutDraftRequest { root_id: root.into(), path: path.into(), text: text.into(), base_hash: Some("h0".into()), saved_at: Some(at) }
    }

    fn q(root: &str, path: &str) -> DraftQuery {
        DraftQuery { root_id: root.into(), path: path.into(), text_hash: None }
    }

    fn qh(root: &str, path: &str, text: &str) -> DraftQuery {
        DraftQuery { root_id: root.into(), path: path.into(), text_hash: Some(text_hash(text)) }
    }

    #[tokio::test]
    async fn a_draft_is_kept_read_back_and_deleted() {
        let d = Dir::new();
        let (st, _) = parts(put_at(d.p(), put("abcd", "a/n.md", "unsaved 글", 1000))).await;
        assert_eq!(st, StatusCode::OK);
        let (st, body) = parts(get_at(d.p(), &q("abcd", "a/n.md"))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["text"], "unsaved 글");
        assert_eq!(body["base_hash"], "h0");
        assert_eq!(body["saved_at"], 1000);
        // A newer write replaces it (one file per note).
        parts(put_at(d.p(), put("abcd", "a/n.md", "more", 2000))).await;
        assert_eq!(draft_files(&drafts_dir(d.p())).len(), 1);
        let (_, body) = parts(get_at(d.p(), &q("abcd", "a/n.md"))).await;
        assert_eq!(body["text"], "more");
        let (st, body) = parts(delete_at(d.p(), &qh("abcd", "a/n.md", "more"))).await;
        assert_eq!((st, body["deleted"].as_bool()), (StatusCode::OK, Some(true)));
        let (st, _) = parts(get_at(d.p(), &q("abcd", "a/n.md"))).await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        // Deleting again is fine.
        let (st, _) = parts(delete_at(d.p(), &qh("abcd", "a/n.md", "more"))).await;
        assert_eq!(st, StatusCode::OK);
    }

    // Fix round 1 (I-1): a delete names the text it is about (another window may have kept
    // newer text for the same note since): only that exact text is deleted.
    #[tokio::test]
    async fn a_delete_only_removes_the_text_it_names() {
        let d = Dir::new();
        parts(put_at(d.p(), put("abcd", "n.md", "tab A typing", 1))).await;
        let (st, body) = parts(delete_at(d.p(), &qh("abcd", "n.md", "tab B saved this"))).await;
        assert_eq!((st, body["deleted"].as_bool()), (StatusCode::OK, Some(false)));
        let (_, body) = parts(get_at(d.p(), &q("abcd", "n.md"))).await;
        assert_eq!(body["text"], "tab A typing");
        // Any of several named texts will do.
        parts(put_at(d.p(), put("abcd", "m.md", "two", 1))).await;
        let q2 = DraftQuery { root_id: "abcd".into(), path: "m.md".into(), text_hash: Some(format!("{},{}", text_hash("one"), text_hash("two"))) };
        let (_, body) = parts(delete_at(d.p(), &q2)).await;
        assert_eq!(body["deleted"].as_bool(), Some(true));
        // Without a hash nothing is deleted at all.
        let (st, _) = parts(delete_at(d.p(), &q("abcd", "n.md"))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        let (_, body) = parts(delete_at(d.p(), &qh("abcd", "n.md", "tab A typing"))).await;
        assert_eq!(body["deleted"].as_bool(), Some(true));
    }

    #[tokio::test]
    async fn list_shows_only_the_active_notes_folder_newest_first() {
        let d = Dir::new();
        parts(put_at(d.p(), put("aaaa", "old.md", "x", 1000))).await;
        parts(put_at(d.p(), put("aaaa", "new.md", "yy", 3000))).await;
        parts(put_at(d.p(), put("bbbb", "other.md", "z", 2000))).await;
        let list = list_for(d.p(), "aaaa");
        let paths: Vec<&str> = list.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, ["new.md", "old.md"]);
        assert!(list[0].size > 2, "about the file size");
        assert_eq!(list_for(d.p(), "bbbb").len(), 1);
    }

    #[tokio::test]
    async fn too_big_or_bad_input_is_refused() {
        let d = Dir::new();
        let big = "a".repeat(MAX_NOTE_BYTES + 1);
        let (st, _) = parts(put_at(d.p(), put("abcd", "n.md", &big, 1))).await;
        assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);
        for (root, path) in [("", "n.md"), ("../x", "n.md"), ("abcd", ""), ("abcd", "a\nb.md")] {
            let (st, _) = parts(put_at(d.p(), put(root, path, "x", 1))).await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "{root:?} {path:?}");
        }
        assert!(draft_files(&drafts_dir(d.p())).is_empty());
    }

    #[test]
    fn the_oldest_drafts_go_past_the_cap_never_the_new_one() {
        let d = Dir::new();
        let dir = drafts_dir(d.p());
        fs::create_dir_all(&dir).unwrap();
        let mut files = Vec::new();
        for i in 0..5 {
            let f = dir.join(format!("{i}.json"));
            fs::write(&f, "{}").unwrap();
            let t = SystemTime::now() - Duration::from_secs(1000 - i * 10);
            fs::File::options().write(true).open(&f).unwrap().set_modified(t).unwrap();
            files.push(f);
        }
        // The newly written one has the oldest time here (a clock change): it still stays.
        let keep = files[0].clone();
        enforce_cap(&dir, &keep, 3);
        let mut left: Vec<String> = draft_files(&dir).iter().map(|(p, _)| p.file_name().unwrap().to_string_lossy().to_string()).collect();
        left.sort();
        assert_eq!(left, ["0.json", "3.json", "4.json"]);
    }

    // Fix round 1 (I-2): drafts never expire by age (the user may not open the app for a
    // month after a crash); the cleanup only removes leftover temp files.
    #[tokio::test]
    async fn old_drafts_are_never_expired() {
        let d = Dir::new();
        parts(put_at(d.p(), put("abcd", "old.md", "x", 1))).await;
        let old = file_for(d.p(), "abcd", "old.md");
        let t = SystemTime::now() - Duration::from_secs(400 * 24 * 60 * 60);
        fs::File::options().write(true).open(&old).unwrap().set_modified(t).unwrap();
        let tmp = drafts_dir(d.p()).join(".abc.json.123.tmp");
        fs::write(&tmp, "x").unwrap();
        fs::File::options().write(true).open(&tmp).unwrap().set_modified(t).unwrap();
        cleanup(d.p());
        let left: Vec<String> = list_for(d.p(), "abcd").into_iter().map(|m| m.path).collect();
        assert_eq!(left, ["old.md"]);
        assert!(!tmp.exists(), "leftover temp files still go");
    }
}
