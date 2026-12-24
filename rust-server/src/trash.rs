//! The Trash view: notes and folders deleted in the app wait in `<notes>/.trash/` as
//! `<YYYYMMDD-HHMMSS>-<name>` (or `<stamp>-<n>-<name>`). Next to each, a hidden
//! `.<item>.mtl-trash.json` records where it came from. Items deleted before that note existed
//! restore to the top folder by name.
//!
//! Restore never replaces anything: a taken path gets ` (복원됨|restored)`, ` (… 2)`, ...
//! Deleting for good (one item, or "Empty trash" of the listed items) is only done after the
//! user confirmed it, and takes the items' earlier versions (`.history`) with them.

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
use crate::server::err_resp;
use crate::notes::{
    blocking, notes_root, notes_root_writable, rename_no_replace, resolve_existing_folder_path,
    resolve_existing_file_path, FileKind, TRASH_DIR,
};
use crate::server::AppState;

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
    /// Bytes for a note or file; number of notes inside for a folder.
    pub size: u64,
}

#[derive(Debug, Deserialize)]
pub struct TrashIdRequest {
    pub id: String,
}

#[derive(Debug, Deserialize)]
pub struct EmptyRequest {
    /// The items the user saw in the list (only these are deleted).
    pub ids: Vec<String>,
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

/// A trash item name the user may act on: exactly one plain file name, on every platform (no
/// separators, no drive or stream `:`, no control characters, not a hidden record).
pub(crate) fn valid_id(id: &str) -> bool {
    if id.is_empty()
        || id.starts_with('.')
        || id.contains(['/', '\\'])
        // On Windows `C:` would point outside `.trash`; elsewhere `:` is an ordinary letter (S-M2).
        || (cfg!(windows) && id.contains(':'))
        || id.chars().any(|c| c.is_control())
    {
        return false;
    }
    let mut parts = Path::new(id).components();
    matches!(
        (parts.next(), parts.next()),
        (Some(std::path::Component::Normal(n)), None) if n == std::ffi::OsStr::new(id)
    )
}

/// The item `id` directly inside `.trash`, never a record or a link.
fn checked_item(trash: &Path, id: &str) -> Option<(PathBuf, fs::Metadata)> {
    if !valid_id(id) {
        return None;
    }
    let p = trash.join(id);
    let m = fs::symlink_metadata(&p).ok()?;
    if m.file_type().is_symlink() {
        return None;
    }
    Some((p, m))
}

/// `folder`, `note`, or `file` (something the app didn't put there: never restored as a note).
fn kind_of(id: &str, m: &fs::Metadata, meta: Option<&Meta>) -> &'static str {
    if m.is_dir() {
        "folder"
    } else if meta.is_some() || id.to_lowercase().ends_with(".md") {
        "note"
    } else {
        "file"
    }
}

/// The note paths the trash still refers to (`history::prune_all` keeps their history).
pub(crate) struct References(Vec<(String, bool)>);

impl References {
    pub(crate) fn refers_to(&self, rel: &str) -> bool {
        let rel = rel.to_lowercase();
        self.0.iter().any(|(p, folder)| {
            rel == *p || (*folder && rel.len() > p.len() && rel.starts_with(p.as_str()) && rel.as_bytes()[p.len()] == b'/')
        })
    }
}

pub(crate) fn references(root: &Path) -> References {
    References(
        list_items(root)
            .into_iter()
            .filter(|i| i.kind == "note" || i.kind == "folder")
            .map(|i| (i.original_path.to_lowercase(), i.kind == "folder"))
            .collect(),
    )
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
        if id.starts_with('.') {
            continue; // records and hidden files
        }
        let Some((path, m)) = checked_item(&trash, &id) else {
            // A name the app wouldn't make, or a link: shown, but nothing can be done to it here.
            let m = fs::symlink_metadata(e.path()).ok();
            items.push(TrashItem {
                original_path: id.clone(),
                known_path: false,
                deleted_at: m
                    .and_then(|m| m.modified().ok())
                    .map(|t| DateTime::<Local>::from(t).to_rfc3339())
                    .unwrap_or_default(),
                kind: "outside",
                size: 0,
                id,
            });
            continue;
        };
        let meta = read_meta(&trash, &id);
        let kind = kind_of(&id, &m, meta.as_ref());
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
            kind,
            size: if kind == "folder" { count_notes(&path) } else { m.len() },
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
        // `n.md` → `n (restored).md`; html and pdf files keep their own extension too.
        let name_start = path.rfind('/').map_or(0, |i| i + 1);
        if let Some(dot) = path[name_start..].rfind('.') {
            let (stem, ext) = path.split_at(name_start + dot);
            let known = [".md", ".markdown", ".html", ".htm", ".pdf"].iter().any(|k| ext.eq_ignore_ascii_case(k));
            if known && !stem[name_start..].is_empty() {
                return format!("{stem}{suffix}{ext}");
            }
        }
    }
    format!("{path}{suffix}")
}

fn resolve(root: &Path, path: &str, folder: bool) -> Option<PathBuf> {
    if folder {
        resolve_existing_folder_path(path, root).ok()
    } else {
        // Html and pdf keep their extension; anything else is a note (`.md` appended).
        resolve_existing_file_path(path, root).ok().map(|(p, _)| p)
    }
}

static TRASH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn not_found() -> Response {
    err_resp(StatusCode::NOT_FOUND, crate::tr!("휴지통에서 찾을 수 없습니다.", "That item isn't in the trash."))
}

fn restore_failed(e: &std::io::Error) -> Response {
    err_resp(
        StatusCode::CONFLICT,
        crate::tr!("되돌리기 실패: {}", "Couldn't restore it: {}", file_error_text(e)),
    )
}

/// `data_dir`: where the phone build keeps the review schedule (see `notes::rename_note_at`).
pub(crate) fn restore_at(root: &Path, data_dir: Option<&Path>, id: &str) -> Response {
    let _guard = TRASH_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    // Saves and renames move history too: never at the same time as this (lock order:
    // trash, then save).
    let _save = crate::notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(trash) = trash_dir(root) else { return not_found() };
    let Some((src, m)) = checked_item(&trash, id) else { return not_found() };
    let meta = read_meta(&trash, id);
    let kind = kind_of(id, &m, meta.as_ref());
    if kind == "file" {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!(
                "앱이 지운 노트가 아니라 되살리지 않습니다. 노트 폴더 안 .trash 폴더에서 직접 꺼내 주세요.",
                "This isn't a note the app deleted, so it isn't restored here. Take it out of the .trash folder inside your notes folder yourself."
            ),
        );
    }
    let folder = kind == "folder";
    // A pdf trashed on the phone can't come back as a note on a build that has no pdf files
    // (it would become `d.pdf.md`): leave it in the trash.
    if !folder {
        let recorded_name = meta.as_ref().map(|m| m.path.as_str()).unwrap_or(id);
        if recorded_name.to_lowercase().ends_with(".pdf") && FileKind::from_name(recorded_name).is_none() {
            return err_resp(
                StatusCode::BAD_REQUEST,
                crate::tr!(
                    "이 버전에서는 PDF 파일을 되살릴 수 없습니다. 휴대폰 앱에서 되살리거나 노트 폴더 안 .trash 폴더에서 직접 꺼내 주세요.",
                    "This version can't restore PDF files. Restore it in the phone app or take it out of the .trash folder inside your notes folder yourself."
                ),
            );
        }
    }
    // The recorded path first; the top folder by name if that path can't be used (invalid,
    // or a parent folder is now a file).
    let recorded = meta.as_ref().map(|m| m.path.clone());
    let mut places: Vec<String> = recorded.iter().filter(|p| resolve(root, p, folder).is_some()).cloned().collect();
    let by_name = legacy_name(id);
    if !places.contains(&by_name) && resolve(root, &by_name, folder).is_some() {
        places.push(by_name);
    }
    if places.is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("이 항목은 원래 이름으로 되돌릴 수 없습니다.", "This item can't be restored under its name."),
        );
    }
    let mut last_error = None;
    for wanted in &places {
        for n in 0..1000u32 {
            let candidate = if n == 0 { wanted.clone() } else { restored_name(wanted, folder, n) };
            let Some(dst) = resolve(root, &candidate, folder) else { break };
            if fs::symlink_metadata(&dst).is_ok() {
                continue;
            }
            if let Some(parent) = dst.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    last_error = Some(e);
                    break; // try the next place
                }
            }
            match rename_no_replace(&src, &dst) {
                Ok(()) => {
                    let _ = fs::remove_file(meta_path(&trash, id));
                    let path = dst
                        .strip_prefix(root)
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                        .unwrap_or(candidate);
                    // Under another name: the note's earlier versions come along, unless a
                    // note lives at the old path now (then they may be that note's). Copied
                    // instead of moved while another trash item still refers to the old path.
                    if let Some(old) = recorded.as_deref() {
                        let is_note = matches!(FileKind::from_name(old), None | Some(FileKind::Md));
                        if !folder && is_note && old != path && !crate::history::note_lives(root, old) {
                            let moved = if references(root).refers_to(old) {
                                crate::history::copy_history(root, old, &path)
                            } else {
                                crate::history::move_history(root, old, &path)
                            };
                            if let Err(e) = moved {
                                crate::applog::warn("trash", &format!("couldn't take the earlier versions of {old} along to {path}: {e}"));
                            }
                        }
                    }
                    // A file (or folder) restored under another name takes its review entries along. The
                    // schedule follows the restored file even if a different file now sits at the old
                    // path (intended).
                    #[cfg(feature = "mobile")]
                    if let (Some(data_dir), Some(old)) = (data_dir, recorded.as_deref()) {
                        if old != path {
                            if folder {
                                crate::review::on_move_prefix(data_dir, old, &path);
                            } else {
                                crate::review::on_move(data_dir, old, &path);
                            }
                        }
                    }
                    #[cfg(not(feature = "mobile"))]
                    let _ = data_dir;
                    return Json(serde_json::json!({
                        "restored": true,
                        "path": path,
                        "kind": kind,
                        "file_kind": if folder { "folder" } else { FileKind::from_name(&path).filter(|k| *k != FileKind::Md).map_or("md", FileKind::as_str) },
                        "renamed": n > 0 || (recorded.is_some() && Some(wanted) != recorded.as_ref()),
                    }))
                    .into_response();
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    last_error = Some(e);
                    break;
                }
            }
        }
    }
    match last_error {
        Some(e) => restore_failed(&e),
        None => err_resp(
            StatusCode::CONFLICT,
            crate::tr!("되돌릴 이름을 정하지 못했습니다.", "Couldn't find a free name to restore it under."),
        ),
    }
}

fn remove_item(path: &Path, m: &fs::Metadata) -> std::io::Result<()> {
    // remove_dir_all never follows links inside the folder.
    if m.is_dir() && !m.file_type().is_symlink() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

/// After items were deleted for good: their earlier versions go too, except where a note lives
/// now or another trash item still refers to the path. Items without a record keep theirs.
fn forget_histories(root: &Path, gone: &[Meta]) {
    if gone.is_empty() {
        return;
    }
    let refs = references(root);
    for meta in gone {
        crate::history::forget(root, &meta.path, meta.folder, &|p: &str| refs.refers_to(p));
    }
}

/// Deletes one item for good. Returns its record, if it had one.
fn delete_one(trash: &Path, id: &str) -> Option<std::io::Result<Option<Meta>>> {
    let (path, m) = checked_item(trash, id)?;
    let meta = read_meta(trash, id).map(|mut meta| {
        meta.folder = meta.folder || m.is_dir();
        meta
    });
    Some(remove_item(&path, &m).map(|_| {
        let _ = fs::remove_file(meta_path(trash, id));
        meta
    }))
}

pub(crate) fn delete_at(root: &Path, id: &str) -> Response {
    let _guard = TRASH_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    // Saves and renames move history too: never at the same time as this (lock order:
    // trash, then save).
    let _save = crate::notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(trash) = trash_dir(root) else { return not_found() };
    match delete_one(&trash, id) {
        None => not_found(),
        Some(Err(e)) => err_resp(
            StatusCode::CONFLICT,
            crate::tr!("영구 삭제 실패: {}", "Couldn't delete it for good: {}", file_error_text(&e)),
        ),
        Some(Ok(meta)) => {
            forget_histories(root, &meta.into_iter().collect::<Vec<_>>());
            Json(serde_json::json!({ "deleted": true })).into_response()
        }
    }
}

/// "Empty trash": deletes for good exactly the items the user saw (`ids`); anything trashed
/// since stays. Ids that aren't in the trash any more are skipped.
pub(crate) fn empty_at(root: &Path, ids: &[String]) -> Response {
    let _guard = TRASH_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    // Saves and renames move history too: never at the same time as this (lock order:
    // trash, then save).
    let _save = crate::notes::SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(trash) = trash_dir(root) else {
        return Json(serde_json::json!({ "removed": 0, "failed": 0 })).into_response();
    };
    let (mut removed, mut failed) = (0u32, 0u32);
    let mut gone = Vec::new();
    for id in ids {
        match delete_one(&trash, id) {
            None => {}
            Some(Ok(meta)) => {
                removed += 1;
                gone.extend(meta);
            }
            Some(Err(_)) => failed += 1,
        }
    }
    forget_histories(root, &gone);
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
    let root = notes_root(&state).await;
    blocking(move || Json(serde_json::json!({ "items": list_items(&root) })).into_response()).await
}

pub async fn restore_item(State(state): State<Arc<AppState>>, Json(req): Json<TrashIdRequest>) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let data_dir = state.config.data_dir.clone();
    blocking(move || restore_at(&root, Some(&data_dir), &req.id)).await
}

pub async fn delete_item(State(state): State<Arc<AppState>>, Json(req): Json<TrashIdRequest>) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || delete_at(&root, &req.id)).await
}

pub async fn empty_trash(State(state): State<Arc<AppState>>, Json(req): Json<EmptyRequest>) -> Response {
    let root = match notes_root_writable(&state).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    blocking(move || empty_at(&root, &req.ids)).await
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
        let (st, body) = parts(restore_at(r.p(), None, &id)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "sub/n.md");
        assert_eq!(fs::read_to_string(r.p().join("sub/n.md")).unwrap(), "first");
        assert!(list_items(r.p()).is_empty(), "the record goes too");

        // The original path is taken now: never replaced.
        let id2 = trash_note(r.p(), "sub/n.md", "second");
        fs::write(r.p().join("sub/n.md"), "new note here").unwrap();
        let (st, body) = parts(restore_at(r.p(), None, &id2)).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["renamed"], true);
        let restored = body["path"].as_str().unwrap().to_string();
        assert!(restored == "sub/n (restored).md" || restored == "sub/n (복원됨).md", "{restored}");
        assert_eq!(fs::read_to_string(r.p().join(&restored)).unwrap(), "second");
        assert_eq!(fs::read_to_string(r.p().join("sub/n.md")).unwrap(), "new note here");

        let id3 = trash_note(r.p(), "sub/n.md", "third");
        fs::write(r.p().join("sub/n.md"), "again").unwrap();
        let (_, body) = parts(restore_at(r.p(), None, &id3)).await;
        assert!(body["path"].as_str().unwrap().ends_with(" 2).md"), "{body}");

        // A deleted folder whose parent is gone comes back with its parents.
        fs::create_dir_all(r.p().join("x/y")).unwrap();
        fs::write(r.p().join("x/y/z.md"), "z").unwrap();
        crate::notes::move_to_trash(r.p(), &r.p().join("x/y")).unwrap();
        fs::remove_dir(r.p().join("x")).unwrap();
        let fid = list_items(r.p()).into_iter().find(|i| i.kind == "folder").unwrap().id;
        let (st, body) = parts(restore_at(r.p(), None, &fid)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(fs::read_to_string(r.p().join("x/y/z.md")).unwrap(), "z");
    }

    #[tokio::test]
    async fn old_items_without_a_record_restore_to_the_top_folder() {
        let r = Root::new();
        fs::create_dir_all(r.p().join(".trash")).unwrap();
        fs::write(r.p().join(".trash/20250101-090000-old.md"), "old").unwrap();
        let (st, body) = parts(restore_at(r.p(), None, "20250101-090000-old.md")).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "old.md");
        assert_eq!(fs::read_to_string(r.p().join("old.md")).unwrap(), "old");
        // A record pointing somewhere invalid falls back the same way.
        fs::write(r.p().join(".trash/20250101-090000-bad.md"), "bad").unwrap();
        fs::write(meta_path(&r.p().join(".trash"), "20250101-090000-bad.md"), r#"{"path":"../../etc/bad.md","deleted_at":"x"}"#).unwrap();
        let (st, body) = parts(restore_at(r.p(), None, "20250101-090000-bad.md")).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "bad.md");
    }

    #[tokio::test]
    async fn only_real_trash_items_can_be_acted_on() {
        let r = Root::new();
        let id = trash_note(r.p(), "n.md", "x");
        fs::write(r.p().join("keep.md"), "keep").unwrap();
        for bad in ["", "..", "../keep.md", ".x", &format!(".{id}{META_SUFFIX}"), "missing.md"] {
            assert_eq!(parts(restore_at(r.p(), None, bad)).await.0, StatusCode::NOT_FOUND, "{bad}");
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
        let ids: Vec<String> = list_items(r.p()).into_iter().map(|i| i.id).collect();
        let (st, body) = parts(empty_at(r.p(), &ids)).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["removed"], 2);
        assert!(list_items(r.p()).is_empty());
        assert_eq!(fs::read_dir(r.p().join(".trash")).unwrap().count(), 0);
        // An empty or missing trash is fine.
        assert_eq!(parts(empty_at(r.p(), &[])).await.0, StatusCode::OK);
    }

    #[test]
    fn restored_names() {
        let n = restored_name("a/b.md", false, 1);
        assert!(n == "a/b (restored).md" || n == "a/b (복원됨).md", "{n}");
        let n = restored_name("a/b.md", false, 3);
        assert!(n.ends_with(" 3).md"), "{n}");
        let n = restored_name("a/b.markdown", false, 1);
        assert!(n == "a/b (restored).markdown" || n == "a/b (복원됨).markdown", "{n}");
        let n = restored_name("dir", true, 2);
        assert!(n.starts_with("dir (") && n.ends_with(" 2)"), "{n}");
    }

    // Fix round 1 (I1): an id is exactly one plain name, on every platform. `:` is refused on
    // Windows only (`C:` leaves `.trash` there); on macOS a deleted `Q&A: x.md` must come back (S-M2).
    #[test]
    fn ids_must_be_one_plain_name() {
        for bad in ["", ".", "..", "a/b", "a\\b", "\\\\server\\x", "/etc/passwd", "/", "a\0b", "a\nb", ".hidden"] {
            assert!(!valid_id(bad), "{bad:?}");
        }
        for colon in ["C:", "C:foo", "a:b", "x.md:stream"] {
            assert_eq!(valid_id(colon), !cfg!(windows), "{colon:?}");
        }
        assert!(valid_id("20261224-101500-note.md"));
        assert!(valid_id("20261224-101500-2-한글 노트.md"));
    }

    fn history_of(root: &Path, rel: &str) -> bool {
        root.join(".history").join(rel).exists()
    }

    // Fix round 1 (I2): deleting for good removes the note's earlier versions too, unless a
    // note lives at that path now or another trash item still refers to it.
    #[tokio::test]
    async fn deleting_for_good_removes_earlier_versions() {
        let r = Root::new();
        crate::history::snapshot(r.p(), "a.md", b"old a").unwrap();
        let a = trash_note(r.p(), "a.md", "a");
        assert!(history_of(r.p(), "a.md"));
        assert_eq!(parts(delete_at(r.p(), &a)).await.0, StatusCode::OK);
        assert!(!history_of(r.p(), "a.md"));

        // A live note at the path keeps its history.
        crate::history::snapshot(r.p(), "b.md", b"old b").unwrap();
        let b = trash_note(r.p(), "b.md", "b");
        fs::write(r.p().join("b.md"), "a new b").unwrap();
        assert_eq!(parts(delete_at(r.p(), &b)).await.0, StatusCode::OK);
        assert!(history_of(r.p(), "b.md"));

        // Deleted twice: removing one item keeps the history for the other.
        crate::history::snapshot(r.p(), "c.md", b"old c").unwrap();
        let c1 = trash_note(r.p(), "c.md", "c1");
        let c2 = trash_note(r.p(), "c.md", "c2");
        assert_eq!(parts(delete_at(r.p(), &c1)).await.0, StatusCode::OK);
        assert!(history_of(r.p(), "c.md"));
        assert_eq!(parts(delete_at(r.p(), &c2)).await.0, StatusCode::OK);
        assert!(!history_of(r.p(), "c.md"));

        // Old items without a record: history left alone.
        crate::history::snapshot(r.p(), "old.md", b"x").unwrap();
        fs::write(r.p().join(".trash/20250101-090000-old.md"), "old").unwrap();
        assert_eq!(parts(delete_at(r.p(), "20250101-090000-old.md")).await.0, StatusCode::OK);
        assert!(history_of(r.p(), "old.md"));
    }

    #[tokio::test]
    async fn empty_trash_removes_earlier_versions_of_what_it_deletes() {
        let r = Root::new();
        crate::history::snapshot(r.p(), "f/n.md", b"x").unwrap();
        crate::history::snapshot(r.p(), "f/live.md", b"x").unwrap();
        crate::history::snapshot(r.p(), "m.md", b"x").unwrap();
        fs::create_dir_all(r.p().join("f")).unwrap();
        fs::write(r.p().join("f/n.md"), "n").unwrap();
        let f = crate::notes::move_to_trash(r.p(), &r.p().join("f")).unwrap();
        let f = f.file_name().unwrap().to_string_lossy().to_string();
        fs::create_dir_all(r.p().join("f")).unwrap();
        fs::write(r.p().join("f/live.md"), "live").unwrap();
        let m = trash_note(r.p(), "m.md", "m");
        let (st, _) = parts(empty_at(r.p(), &[f, m])).await;
        assert_eq!(st, StatusCode::OK);
        assert!(!history_of(r.p(), "f/n.md"));
        assert!(history_of(r.p(), "f/live.md"));
        assert!(!history_of(r.p(), "m.md"));
    }

    // Fix round 1 (M1): "Empty trash" deletes only the items the user saw.
    #[tokio::test]
    async fn empty_trash_deletes_only_the_listed_items() {
        let r = Root::new();
        let a = trash_note(r.p(), "a.md", "a");
        let b = trash_note(r.p(), "b.md", "b");
        let (st, body) = parts(empty_at(r.p(), &[a.clone(), "../evil".into(), "missing".into()])).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["removed"], 1);
        let left: Vec<String> = list_items(r.p()).into_iter().map(|i| i.id).collect();
        assert_eq!(left, vec![b]);
    }

    // Fix round 1 (M4): restored under a free name, the note takes its history along when no
    // note lives at the old path.
    #[tokio::test]
    async fn a_note_restored_under_a_new_name_takes_its_history() {
        let r = Root::new();
        crate::history::snapshot(r.p(), "n.md", b"older").unwrap();
        let id = trash_note(r.p(), "n.md", "text");
        fs::create_dir_all(r.p().join("n.md")).unwrap(); // a folder took the name
        let (st, body) = parts(restore_at(r.p(), None, &id)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        let new = body["path"].as_str().unwrap().to_string();
        assert!(history_of(r.p(), &new), "{new}");
        assert_eq!(crate::history::list(r.p(), "n.md").unwrap().len(), 0);
        // A live note at the old path keeps the history there.
        crate::history::snapshot(r.p(), "k.md", b"older").unwrap();
        let id = trash_note(r.p(), "k.md", "text");
        fs::write(r.p().join("k.md"), "live").unwrap();
        let (_, body) = parts(restore_at(r.p(), None, &id)).await;
        assert!(history_of(r.p(), "k.md"));
        assert!(!history_of(r.p(), body["path"].as_str().unwrap()));
    }

    // Fix round 1 (M6): a recorded folder that is now a file falls back to the top folder.
    #[tokio::test]
    async fn a_blocked_recorded_path_falls_back_to_the_top_folder() {
        let r = Root::new();
        let id = trash_note(r.p(), "sub/n.md", "text");
        fs::remove_dir(r.p().join("sub")).unwrap();
        fs::write(r.p().join("sub"), "now a file").unwrap();
        let (st, body) = parts(restore_at(r.p(), None, &id)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["path"], "n.md");
        assert_eq!(fs::read_to_string(r.p().join("n.md")).unwrap(), "text");
    }

    // Fix round 1 (M7): a file the app didn't put there is listed but never restored as a note.
    #[tokio::test]
    async fn foreign_files_are_listed_but_not_restored() {
        let r = Root::new();
        fs::create_dir_all(r.p().join(".trash")).unwrap();
        fs::write(r.p().join(".trash/photo.jpg"), "jpg").unwrap();
        let items = list_items(r.p());
        assert_eq!(items[0].kind, "file");
        assert_eq!(parts(restore_at(r.p(), None, "photo.jpg")).await.0, StatusCode::BAD_REQUEST);
        assert!(r.p().join(".trash/photo.jpg").exists());
        assert!(!r.p().join("photo.jpg.md").exists());
    }

    // Fix round 2: items with names the app wouldn't make stay visible (no actions).
    #[cfg(unix)]
    #[tokio::test]
    async fn items_made_outside_the_app_stay_listed_without_actions() {
        let r = Root::new();
        fs::create_dir_all(r.p().join(".trash")).unwrap();
        fs::write(r.p().join(".trash/a\nb.md"), "x").unwrap();
        let elsewhere = r.p().join("elsewhere.md");
        fs::write(&elsewhere, "keep").unwrap();
        std::os::unix::fs::symlink(&elsewhere, r.p().join(".trash/link.md")).unwrap();
        let items = list_items(r.p());
        assert_eq!(items.len(), 2, "{items:?}");
        assert!(items.iter().all(|i| i.kind == "outside"), "{items:?}");
        assert_eq!(parts(restore_at(r.p(), None, "a\nb.md")).await.0, StatusCode::NOT_FOUND);
        assert_eq!(parts(delete_at(r.p(), "link.md")).await.0, StatusCode::NOT_FOUND);
        let ids: Vec<String> = items.into_iter().map(|i| i.id).collect();
        assert_eq!(parts(empty_at(r.p(), &ids)).await.1["removed"], 0);
        assert!(r.p().join(".trash/a\nb.md").exists());
        assert_eq!(fs::read_to_string(&elsewhere).unwrap(), "keep");
    }

    // Fix round 2: restored under a new name while another trash item still refers to the old
    // path: the history is copied, so that item keeps it too.
    #[tokio::test]
    async fn restore_under_a_new_name_copies_history_another_item_needs() {
        let r = Root::new();
        crate::history::snapshot(r.p(), "n.md", b"older").unwrap();
        let first = trash_note(r.p(), "n.md", "first");
        let _second = trash_note(r.p(), "n.md", "second");
        fs::create_dir_all(r.p().join("n.md")).unwrap(); // a folder took the name
        let (st, body) = parts(restore_at(r.p(), None, &first)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        let new = body["path"].as_str().unwrap().to_string();
        assert!(!crate::history::list(r.p(), &new).unwrap().is_empty());
        assert!(!crate::history::list(r.p(), "n.md").unwrap().is_empty(), "the other item keeps it");
    }
}
