//! The Trash view: notes and folders deleted in the app wait in `<notes>/.trash/` as
//! `<YYYYMMDD-HHMMSS>-<name>` (or `<stamp>-<n>-<name>`). Next to each, a hidden
//! `.<item>.mtl-trash.json` records where it came from. Items deleted before that note existed
//! restore to the top folder by name.
//!
//! Restore never replaces anything: a taken path gets ` (복원됨|restored)`, ` (… 2)`, ...
//! Deleting for good (one item, or "Empty trash") is only done after the user confirmed it.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::config::{atomic_write_bytes, file_error_text};
use crate::llm::err_resp;
use crate::notes::{
    blocking, get_notes_root, notes_root_for_write, rename_no_replace, resolve_safe_folder_path,
    resolve_safe_note_path, TRASH_DIR,
};
use crate::AppState;

const META_SUFFIX: &str = ".mtl-trash.json";

#[derive(Debug, Serialize, Deserialize)]
struct Meta {
    /// The item's path inside the notes folder when it was deleted.
    path: String,
    /// RFC 3339, local time.
    deleted_at: String,
    #[serde(default)]
    folder: bool,
}

#[derive(Debug, Serialize)]
pub struct TrashItem {
    /// The name inside `.trash` (pass it back to restore or delete it).
    pub id: String,
    /// Where it came from (for old items without a record: its name at the top folder).
    pub original_path: String,
    /// False for items deleted before the app kept a record of their path.
    pub known_path: bool,
    pub deleted_at: String,
    pub kind: &'static str,
    /// Bytes for a note; number of notes inside for a folder.
    pub size: u64,
}

#[derive(Debug, Deserialize)]
pub struct TrashIdRequest {
    pub id: String,
}

fn meta_path(trash: &Path, id: &str) -> PathBuf {
    trash.join(format!(".{id}{META_SUFFIX}"))
}

/// Records where a just-trashed item came from (called by `notes::move_to_trash`).
pub(crate) fn record(trash: &Path, id: &str, original: &str, folder: bool) -> std::io::Result<()> {
    let meta = Meta { path: original.to_string(), deleted_at: Local::now().to_rfc3339(), folder };
    let json = serde_json::to_vec(&meta).map_err(std::io::Error::other)?;
    atomic_write_bytes(&meta_path(trash, id), &json, false)
}

fn trash_dir(root: &Path) -> Option<PathBuf> {
    let t = root.join(TRASH_DIR);
    match fs::symlink_metadata(&t) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => Some(t),
        _ => None,
    }
}

/// `<YYYYMMDD-HHMMSS>-` at the start of a trash name.
fn stamp_of(id: &str) -> Option<NaiveDateTime> {
    let s = id.get(..16)?;
    if !s.ends_with('-') {
        return None;
    }
    NaiveDateTime::parse_from_str(&s[..15], "%Y%m%d-%H%M%S").ok()
}

/// The name an item had before it was deleted, for items without a record.
fn legacy_name(id: &str) -> String {
    match stamp_of(id) {
        Some(_) if id.len() > 16 => id[16..].to_string(),
        _ => id.to_string(),
    }
}

fn read_meta(trash: &Path, id: &str) -> Option<Meta> {
    let bytes = fs::read(meta_path(trash, id)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// A trash item name the user may act on: directly inside `.trash`, never a record or a link.
fn checked_item(trash: &Path, id: &str) -> Option<(PathBuf, fs::Metadata)> {
    if id.is_empty() || id.starts_with('.') || id.contains(['/', '\\']) || id == ".." {
        return None;
    }
    let p = trash.join(id);
    let m = fs::symlink_metadata(&p).ok()?;
    if m.file_type().is_symlink() {
        return None;
    }
    Some((p, m))
}

fn count_notes(dir: &Path) -> u64 {
    let mut n = 0;
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((d, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() && depth < 20 {
                stack.push((e.path(), depth + 1));
            } else if t.is_file() && e.file_name().to_string_lossy().to_lowercase().ends_with(".md") {
                n += 1;
            }
        }
    }
    n
}

pub(crate) fn list_items(root: &Path) -> Vec<TrashItem> {
    let Some(trash) = trash_dir(root) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&trash) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for e in entries.flatten() {
        let id = e.file_name().to_string_lossy().to_string();
        let Some((path, m)) = checked_item(&trash, &id) else { continue };
        let meta = read_meta(&trash, &id);
        let folder = m.is_dir();
        let deleted_at = match &meta {
            Some(meta) => meta.deleted_at.clone(),
            None => stamp_of(&id)
                .and_then(|t| Local.from_local_datetime(&t).earliest())
                .map(|t| t.to_rfc3339())
                .or_else(|| m.modified().ok().map(|t| DateTime::<Local>::from(t).to_rfc3339()))
                .unwrap_or_default(),
        };
        items.push(TrashItem {
            original_path: meta.as_ref().map(|m| m.path.clone()).unwrap_or_else(|| legacy_name(&id)),
            known_path: meta.is_some(),
            deleted_at,
            kind: if folder { "folder" } else { "note" },
            size: if folder { count_notes(&path) } else { m.len() },
            id,
        });
    }
    items.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at).then_with(|| a.id.cmp(&b.id)));
    items
}

/// `sub/n.md` → `sub/n (restored).md`, `sub/n (restored 2).md`, ... (`n` = 1, 2, ...).
fn restored_name(path: &str, folder: bool, n: u32) -> String {
    let label = crate::tr!("복원됨", "restored");
    let suffix = if n <= 1 { format!(" ({label})") } else { format!(" ({label} {n})") };
    if !folder {
        if let Some(stem) = path.strip_suffix(".md").or_else(|| path.strip_suffix(".MD")) {
            return format!("{stem}{suffix}.md");
        }
    }
    format!("{path}{suffix}")
}

fn resolve(root: &Path, path: &str, folder: bool) -> Option<PathBuf> {
    if folder {
        resolve_safe_folder_path(path, root).ok()
    } else {
        resolve_safe_note_path(path, root).ok()
    }
}

static TRASH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn not_found() -> Response {
    err_resp(StatusCode::NOT_FOUND, crate::tr!("휴지통에서 찾을 수 없습니다.", "That item isn't in the trash."))
}

pub(crate) fn restore_at(root: &Path, id: &str) -> Response {
    let _guard = TRASH_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(trash) = trash_dir(root) else { return not_found() };
    let Some((src, m)) = checked_item(&trash, id) else { return not_found() };
    let folder = m.is_dir();
    let meta = read_meta(&trash, id);
    // The recorded path, if it is still a valid place for a note; else the top folder by name.
    let wanted = meta
        .as_ref()
        .map(|m| m.path.clone())
        .filter(|p| resolve(root, p, folder).is_some())
        .unwrap_or_else(|| legacy_name(id));
    if resolve(root, &wanted, folder).is_none() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("이 항목은 원래 이름으로 되돌릴 수 없습니다.", "This item can't be restored under its name."),
        );
    }
    for n in 0..1000u32 {
        let candidate = if n == 0 { wanted.clone() } else { restored_name(&wanted, folder, n) };
        let Some(dst) = resolve(root, &candidate, folder) else { break };
        if fs::symlink_metadata(&dst).is_ok() {
            continue;
        }
        if let Some(parent) = dst.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                return err_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    crate::tr!("되돌리기 실패: {}", "Couldn't restore it: {}", file_error_text(&e)),
                );
            }
        }
        match rename_no_replace(&src, &dst) {
            Ok(()) => {
                let _ = fs::remove_file(meta_path(&trash, id));
                let path = dst
                    .strip_prefix(root)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or(candidate);
                return Json(serde_json::json!({
                    "restored": true,
                    "path": path,
                    "kind": if folder { "folder" } else { "note" },
                    "renamed": n > 0,
                }))
                .into_response();
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return err_resp(
                    StatusCode::CONFLICT,
                    crate::tr!("되돌리기 실패: {}", "Couldn't restore it: {}", file_error_text(&e)),
                )
            }
        }
    }
    err_resp(
        StatusCode::CONFLICT,
        crate::tr!("되돌릴 이름을 정하지 못했습니다.", "Couldn't find a free name to restore it under."),
    )
}

fn remove_item(path: &Path, m: &fs::Metadata) -> std::io::Result<()> {
    // remove_dir_all never follows links inside the folder.
    if m.is_dir() && !m.file_type().is_symlink() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

pub(crate) fn delete_at(root: &Path, id: &str) -> Response {
    let _guard = TRASH_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(trash) = trash_dir(root) else { return not_found() };
    let Some((path, m)) = checked_item(&trash, id) else { return not_found() };
    if let Err(e) = remove_item(&path, &m) {
        return err_resp(
            StatusCode::CONFLICT,
            crate::tr!("영구 삭제 실패: {}", "Couldn't delete it for good: {}", file_error_text(&e)),
        );
    }
    let _ = fs::remove_file(meta_path(&trash, id));
    Json(serde_json::json!({ "deleted": true })).into_response()
}

/// Everything inside `.trash` (items and their records), not `.trash` itself.
pub(crate) fn empty_at(root: &Path) -> Response {
    let _guard = TRASH_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(trash) = trash_dir(root) else {
        return Json(serde_json::json!({ "removed": 0, "failed": 0 })).into_response();
    };
    let (mut removed, mut failed) = (0u32, 0u32);
    if let Ok(entries) = fs::read_dir(&trash) {
        for e in entries.flatten() {
            let Ok(m) = fs::symlink_metadata(e.path()) else { continue };
            let is_record = e.file_name().to_string_lossy().ends_with(META_SUFFIX);
            match remove_item(&e.path(), &m) {
                Ok(()) if !is_record => removed += 1,
                Ok(()) => {}
                Err(_) => failed += 1,
            }
        }
    }
    if failed > 0 {
        return err_resp(
            StatusCode::CONFLICT,
            crate::tr!(
                "휴지통의 {}개 항목을 지우지 못했습니다. 다른 프로그램이 쓰고 있을 수 있습니다.",
                "{} items in the trash couldn't be deleted. Another program may be using them.",
                failed
            ),
        );
    }
    Json(serde_json::json!({ "removed": removed, "failed": 0 })).into_response()
}

pub async fn list_trash(State(state): State<Arc<AppState>>) -> Response {
    let root = get_notes_root(&state);
    blocking(move || Json(serde_json::json!({ "items": list_items(&root) })).into_response()).await
}

pub async fn restore_item(State(state): State<Arc<AppState>>, Json(req): Json<TrashIdRequest>) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || restore_at(&root, &req.id)).await
}

pub async fn delete_item(State(state): State<Arc<AppState>>, Json(req): Json<TrashIdRequest>) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || delete_at(&root, &req.id)).await
}

pub async fn empty_trash(State(state): State<Arc<AppState>>) -> Response {
    let root = match notes_root_for_write(&state) {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || empty_at(&root)).await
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
                .join(format!("trash-{}", rand::random::<u64>()));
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

    fn trash_note(root: &Path, rel: &str, text: &str) -> String {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, text).unwrap();
        let dest = crate::notes::move_to_trash(root, &p).unwrap();
        dest.file_name().unwrap().to_string_lossy().to_string()
    }

    // S-L10: the Trash view lists deleted notes with their original paths.
    #[test]
    fn deleted_items_are_listed_with_where_they_came_from() {
        let r = Root::new();
        let id = trash_note(r.p(), "sub/deep/n.md", "hello");
        fs::create_dir_all(r.p().join("folder/inner")).unwrap();
        fs::write(r.p().join("folder/inner/a.md"), "a").unwrap();
        fs::write(r.p().join("folder/b.md"), "b").unwrap();
        crate::notes::move_to_trash(r.p(), &r.p().join("folder")).unwrap();
        // An item from before the records existed.
        fs::write(r.p().join(".trash/20250101-090000-old note.md"), "old").unwrap();

        let items = list_items(r.p());
        assert_eq!(items.len(), 3, "{items:?}");
        let note = items.iter().find(|i| i.id == id).unwrap();
        assert_eq!(note.original_path, "sub/deep/n.md");
        assert!(note.known_path);
        assert_eq!(note.kind, "note");
        assert_eq!(note.size, 5);
        let folder = items.iter().find(|i| i.kind == "folder").unwrap();
        assert_eq!(folder.original_path, "folder");
        assert_eq!(folder.size, 2);
        let old = items.iter().find(|i| i.id.starts_with("20250101")).unwrap();
        assert_eq!(old.original_path, "old note.md");
        assert!(!old.known_path);
        assert!(old.deleted_at.starts_with("2025-01-01T09:00:00"), "{}", old.deleted_at);
        assert_eq!(items.last().unwrap().id, old.id, "newest first");
    }

    // S-L10: restore goes back to the original path, or gets " (restored) n" if it's taken.
    #[tokio::test]
    async fn restore_to_the_original_path_or_a_free_name() {
        let r = Root::new();
        let id = trash_note(r.p(), "sub/n.md", "first");
        assert!(!r.p().join("sub/n.md").exists());
        let (st, body) = parts(restore_at(r.p(), &id)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "sub/n.md");
        assert_eq!(fs::read_to_string(r.p().join("sub/n.md")).unwrap(), "first");
        assert!(list_items(r.p()).is_empty(), "the record goes too");

        // The original path is taken now: never replaced.
        let id2 = trash_note(r.p(), "sub/n.md", "second");
        fs::write(r.p().join("sub/n.md"), "new note here").unwrap();
        let (st, body) = parts(restore_at(r.p(), &id2)).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["renamed"], true);
        let restored = body["path"].as_str().unwrap().to_string();
        assert!(restored == "sub/n (restored).md" || restored == "sub/n (복원됨).md", "{restored}");
        assert_eq!(fs::read_to_string(r.p().join(&restored)).unwrap(), "second");
        assert_eq!(fs::read_to_string(r.p().join("sub/n.md")).unwrap(), "new note here");

        let id3 = trash_note(r.p(), "sub/n.md", "third");
        fs::write(r.p().join("sub/n.md"), "again").unwrap();
        let (_, body) = parts(restore_at(r.p(), &id3)).await;
        assert!(body["path"].as_str().unwrap().ends_with(" 2).md"), "{body}");

        // A deleted folder whose parent is gone comes back with its parents.
        fs::create_dir_all(r.p().join("x/y")).unwrap();
        fs::write(r.p().join("x/y/z.md"), "z").unwrap();
        crate::notes::move_to_trash(r.p(), &r.p().join("x/y")).unwrap();
        fs::remove_dir(r.p().join("x")).unwrap();
        let fid = list_items(r.p()).into_iter().find(|i| i.kind == "folder").unwrap().id;
        let (st, body) = parts(restore_at(r.p(), &fid)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(fs::read_to_string(r.p().join("x/y/z.md")).unwrap(), "z");
    }

    #[tokio::test]
    async fn old_items_without_a_record_restore_to_the_top_folder() {
        let r = Root::new();
        fs::create_dir_all(r.p().join(".trash")).unwrap();
        fs::write(r.p().join(".trash/20250101-090000-old.md"), "old").unwrap();
        let (st, body) = parts(restore_at(r.p(), "20250101-090000-old.md")).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "old.md");
        assert_eq!(fs::read_to_string(r.p().join("old.md")).unwrap(), "old");
        // A record pointing somewhere invalid falls back the same way.
        fs::write(r.p().join(".trash/20250101-090000-bad.md"), "bad").unwrap();
        fs::write(meta_path(&r.p().join(".trash"), "20250101-090000-bad.md"), r#"{"path":"../../etc/bad.md","deleted_at":"x"}"#).unwrap();
        let (st, body) = parts(restore_at(r.p(), "20250101-090000-bad.md")).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "bad.md");
    }

    #[tokio::test]
    async fn only_real_trash_items_can_be_acted_on() {
        let r = Root::new();
        let id = trash_note(r.p(), "n.md", "x");
        fs::write(r.p().join("keep.md"), "keep").unwrap();
        for bad in ["", "..", "../keep.md", ".x", &format!(".{id}{META_SUFFIX}"), "missing.md"] {
            assert_eq!(parts(restore_at(r.p(), bad)).await.0, StatusCode::NOT_FOUND, "{bad}");
            assert_eq!(parts(delete_at(r.p(), bad)).await.0, StatusCode::NOT_FOUND, "{bad}");
        }
        assert!(r.p().join("keep.md").exists());
    }

    // S-L10: delete one item for good, and "Empty trash".
    #[tokio::test]
    async fn delete_for_good_and_empty_trash() {
        let r = Root::new();
        let a = trash_note(r.p(), "a.md", "a");
        let _b = trash_note(r.p(), "b.md", "b");
        fs::create_dir_all(r.p().join("f")).unwrap();
        fs::write(r.p().join("f/c.md"), "c").unwrap();
        crate::notes::move_to_trash(r.p(), &r.p().join("f")).unwrap();
        assert_eq!(parts(delete_at(r.p(), &a)).await.0, StatusCode::OK);
        assert!(!r.p().join(".trash").join(&a).exists());
        assert!(!meta_path(&r.p().join(".trash"), &a).exists());
        assert_eq!(list_items(r.p()).len(), 2);
        let (st, body) = parts(empty_at(r.p())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["removed"], 2);
        assert!(list_items(r.p()).is_empty());
        assert_eq!(fs::read_dir(r.p().join(".trash")).unwrap().count(), 0);
        // An empty or missing trash is fine.
        assert_eq!(parts(empty_at(r.p())).await.0, StatusCode::OK);
    }

    #[test]
    fn restored_names() {
        let n = restored_name("a/b.md", false, 1);
        assert!(n == "a/b (restored).md" || n == "a/b (복원됨).md", "{n}");
        let n = restored_name("a/b.md", false, 3);
        assert!(n.ends_with(" 3).md"), "{n}");
        let n = restored_name("dir", true, 2);
        assert!(n.starts_with("dir (") && n.ends_with(" 2)"), "{n}");
    }
}
