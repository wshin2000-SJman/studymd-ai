//! Review schedule and reading positions for the phone reader. Both live in one file,
//! `<data_dir>/review.json` (atomic writes, every read-modify-write under `REVIEW_LOCK`).
//! The dates come from the phone (`today`, its local date): the server never reads the clock
//! for scheduling. A file that goes missing keeps its entry for 30 days (it may come back from
//! the trash or a sync), then the entry is dropped.

use crate::applog;
use crate::notes::{blocking, notes_root, resolve_existing_file_path, FileKind};
use crate::server::{err_resp, AppState};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const INTERVALS: [u32; 6] = [1, 3, 7, 14, 30, 60];
const MAX_STEP: u8 = 5;
/// A missing entry is listed through `missing_since + MISSING_DAYS`, dropped after.
const MISSING_DAYS: i64 = 30;
const FILE_NAME: &str = "review.json";

/// Read-modify-write of review.json. Lock order: `notes::SAVE_LOCK` first, then this.
static REVIEW_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

mod day {
    use chrono::NaiveDate;
    use serde::{Deserialize, Deserializer, Serializer};
    const FMT: &str = "%Y-%m-%d";

    pub fn serialize<S: Serializer>(d: &NaiveDate, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&d.format(FMT).to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<NaiveDate, D::Error> {
        let t = String::deserialize(d)?;
        NaiveDate::parse_from_str(&t, FMT).map_err(serde::de::Error::custom)
    }
    pub mod opt {
        use super::*;
        pub fn serialize<S: Serializer>(d: &Option<NaiveDate>, s: S) -> Result<S::Ok, S::Error> {
            match d {
                Some(d) => super::serialize(d, s),
                None => s.serialize_none(),
            }
        }
        pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<NaiveDate>, D::Error> {
            match Option::<String>::deserialize(d)? {
                Some(t) => NaiveDate::parse_from_str(&t, FMT).map(Some).map_err(serde::de::Error::custom),
                None => Ok(None),
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Item {
    #[serde(with = "day")]
    pub added: NaiveDate,
    #[serde(with = "day")]
    pub last: NaiveDate,
    pub step: u8,
    #[serde(default, with = "day::opt")]
    pub missing_since: Option<NaiveDate>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Position {
    #[serde(with = "day")]
    pub opened: NaiveDate,
    pub pos: f64,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default, with = "day::opt")]
    pub missing_since: Option<NaiveDate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rating {
    Remember,
    Fuzzy,
    Know,
}

impl Rating {
    fn parse(s: &str) -> Option<Rating> {
        match s {
            "remember" => Some(Rating::Remember),
            "fuzzy" => Some(Rating::Fuzzy),
            "know" => Some(Rating::Know),
            _ => None,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Db {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    items: BTreeMap<String, Item>,
    #[serde(default)]
    positions: BTreeMap<String, Position>,
}

pub fn due_date(item: &Item) -> NaiveDate {
    item.last + Duration::days(i64::from(INTERVALS[usize::from(item.step.min(MAX_STEP))]))
}

/// Applies a rating; returns false when the item is removed ("know").
pub fn rate(item: &mut Item, rating: Rating, today: NaiveDate) -> bool {
    match rating {
        Rating::Remember => {
            item.step = item.step.saturating_add(1).min(MAX_STEP);
            item.last = today;
            true
        }
        Rating::Fuzzy => {
            item.step = item.step.saturating_sub(2);
            item.last = today;
            true
        }
        Rating::Know => false,
    }
}

// ---- file ----

fn file_of(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE_NAME)
}

/// Reads review.json. A missing file is empty; an unreadable (not JSON) one is kept aside as
/// `review.json.broken-<time>` and replaced by an empty one.
fn load(data_dir: &Path) -> Result<Db, String> {
    let file = file_of(data_dir);
    let bytes = match fs::read(&file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Db { version: 1, ..Db::default() }),
        Err(e) => return Err(format!("can't read {FILE_NAME}: {e}")),
    };
    match serde_json::from_slice::<Db>(&bytes) {
        Ok(mut db) => {
            db.version = 1;
            // A hand-edited or damaged step must not index past the interval table.
            for item in db.items.values_mut() {
                item.step = item.step.min(MAX_STEP);
            }
            Ok(db)
        }
        Err(e) => {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let aside = data_dir.join(format!("{FILE_NAME}.broken-{stamp}"));
            match fs::rename(&file, &aside) {
                Ok(()) => applog::warn("review", &format!("{FILE_NAME} was unreadable ({e}); kept as {}", aside.display())),
                Err(e2) => return Err(format!("{FILE_NAME} is unreadable ({e}) and can't be set aside: {e2}")),
            }
            Ok(Db { version: 1, ..Db::default() })
        }
    }
}

fn save(data_dir: &Path, db: &Db) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(db).map_err(|e| e.to_string())?;
    crate::config::atomic_write_bytes(&file_of(data_dir), &bytes, false).map_err(|e| format!("can't write {FILE_NAME}: {e}"))
}

fn lock() -> std::sync::MutexGuard<'static, ()> {
    REVIEW_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

fn server_error(msg: String) -> Response {
    applog::warn("review", &msg);
    err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::tr!("복습 기록을 처리하지 못했습니다.", "Couldn't process the review data."))
}

// ---- moving ----

/// A note or file was renamed or moved (`from`/`to` are library-relative): the review item and
/// the reading position follow it. Called inside the rename's `SAVE_LOCK` section (and the
/// trash restore's); never fails the caller.
///
/// For a restore under another name the schedule follows the restored file, even if a
/// different file now sits at the old path (intended: the entry belongs to the file that was
/// trashed, not to the name).
pub fn on_move(data_dir: &Path, from: &str, to: &str) {
    if from == to {
        return;
    }
    let _guard = lock();
    let result = (|| {
        let mut db = load(data_dir)?;
        let mut changed = false;
        if let Some(item) = db.items.remove(from) {
            db.items.insert(to.to_string(), item);
            changed = true;
        }
        if let Some(pos) = db.positions.remove(from) {
            db.positions.insert(to.to_string(), pos);
            changed = true;
        }
        if changed {
            save(data_dir, &db)?;
        }
        Ok::<(), String>(())
    })();
    if let Err(e) = result {
        applog::warn("review", &format!("couldn't move the review entry of {from} to {to}: {e}"));
    }
}

/// A folder was renamed, moved or restored under another name (`from_dir`/`to_dir` are
/// library-relative): every entry below it follows. Same rules as [`on_move`].
pub fn on_move_prefix(data_dir: &Path, from_dir: &str, to_dir: &str) {
    if from_dir == to_dir {
        return;
    }
    let _guard = lock();
    let result = (|| {
        let mut db = load(data_dir)?;
        let prefix = format!("{from_dir}/");
        let moved = |key: &str| key.strip_prefix(&prefix).map(|rest| format!("{to_dir}/{rest}"));
        let item_keys: Vec<String> = db.items.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
        let pos_keys: Vec<String> = db.positions.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
        for k in &item_keys {
            if let (Some(item), Some(new)) = (db.items.remove(k), moved(k)) {
                db.items.insert(new, item);
            }
        }
        for k in &pos_keys {
            if let (Some(pos), Some(new)) = (db.positions.remove(k), moved(k)) {
                db.positions.insert(new, pos);
            }
        }
        if !item_keys.is_empty() || !pos_keys.is_empty() {
            save(data_dir, &db)?;
        }
        Ok::<(), String>(())
    })();
    if let Err(e) = result {
        applog::warn("review", &format!("couldn't move the review entries of {from_dir} to {to_dir}: {e}"));
    }
}

// ---- missing files ----

fn exists_in(root: &Path, key: &str) -> bool {
    if key.is_empty() || key.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return false;
    }
    let mut p = root.to_path_buf();
    p.extend(key.split('/'));
    fs::symlink_metadata(p).is_ok()
}

/// Marks entries whose file is gone, clears the mark of files that are back, drops entries
/// missing for more than 30 days. Returns whether anything changed.
fn sweep<T>(map: &mut BTreeMap<String, T>, root: &Path, today: NaiveDate, mark: fn(&mut T) -> &mut Option<NaiveDate>) -> bool {
    let mut changed = false;
    let mut drop_keys = Vec::new();
    for (key, entry) in map.iter_mut() {
        let present = exists_in(root, key);
        let slot = mark(entry);
        match (present, *slot) {
            (true, Some(_)) => {
                *slot = None;
                changed = true;
            }
            (false, None) => {
                *slot = Some(today);
                changed = true;
            }
            (false, Some(since)) if today > since + Duration::days(MISSING_DAYS) => drop_keys.push(key.clone()),
            _ => {}
        }
    }
    for k in drop_keys {
        map.remove(&k);
        changed = true;
    }
    changed
}

fn item_mark(i: &mut Item) -> &mut Option<NaiveDate> {
    &mut i.missing_since
}
fn pos_mark(p: &mut Position) -> &mut Option<NaiveDate> {
    &mut p.missing_since
}

// ---- http ----

fn parse_today(s: &str) -> Result<NaiveDate, Response> {
    let bad = || {
        err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("날짜는 YYYY-MM-DD 형식이어야 합니다.", "The date must look like YYYY-MM-DD."),
        )
    };
    if s.len() != 10 {
        return Err(bad());
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| bad())
}

fn day_text(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn kind_of(key: &str) -> &'static str {
    FileKind::from_name(key).map_or("md", FileKind::as_str)
}

#[derive(Deserialize)]
pub struct TodayQuery {
    #[serde(default)]
    today: String,
}

#[derive(Deserialize)]
pub struct PathQuery {
    path: String,
}

#[derive(Deserialize)]
pub struct AddRequest {
    path: String,
    #[serde(default)]
    today: String,
}

#[derive(Deserialize)]
pub struct RateRequest {
    path: String,
    rating: String,
    #[serde(default)]
    today: String,
}

#[derive(Deserialize)]
pub struct PositionRequest {
    path: String,
    pos: f64,
    #[serde(default)]
    page: Option<u32>,
    #[serde(default)]
    today: String,
}

/// The library-relative key of an existing file (the existing-name rules), or the error response.
fn existing_key(root: &Path, path: &str) -> Result<String, Response> {
    let (full, _) = resolve_existing_file_path(path, root)?;
    if !fs::symlink_metadata(&full).map(|m| m.is_file()).unwrap_or(false) {
        return Err(err_resp(StatusCode::NOT_FOUND, crate::tr!("파일을 찾을 수 없습니다.", "File not found.")));
    }
    Ok(full
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string()))
}

pub async fn get_review(State(state): State<Arc<AppState>>, Query(q): Query<TodayQuery>) -> Response {
    let today = match parse_today(&q.today) {
        Ok(d) => d,
        Err(r) => return r,
    };
    let root = notes_root(&state).await;
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let _guard = lock();
        let mut db = match load(&data_dir) {
            Ok(d) => d,
            Err(e) => return server_error(e),
        };
        // An unreachable library (unplugged drive) says nothing about single files.
        if root.is_dir() {
            let a = sweep(&mut db.items, &root, today, item_mark);
            let b = sweep(&mut db.positions, &root, today, pos_mark);
            if a || b {
                if let Err(e) = save(&data_dir, &db) {
                    return server_error(e);
                }
            }
        }
        let mut live: Vec<(&String, &Item)> = db.items.iter().filter(|(_, i)| i.missing_since.is_none()).collect();
        live.sort_by(|a, b| (due_date(a.1), a.0).cmp(&(due_date(b.1), b.0)));
        let row = |(path, item): &(&String, &Item), with_step: bool| {
            let mut v = serde_json::json!({
                "path": path,
                "kind": kind_of(path),
                "days_since_last": (today - item.last).num_days(),
                "due": day_text(due_date(item)),
            });
            if with_step {
                v["step"] = item.step.into();
            }
            v
        };
        let due: Vec<_> = live.iter().filter(|e| due_date(e.1) <= today).map(|e| row(e, false)).collect();
        let all: Vec<_> = live.iter().map(|e| row(e, true)).collect();
        let missing: Vec<_> = db
            .items
            .iter()
            .filter_map(|(p, i)| i.missing_since.map(|m| serde_json::json!({"path": p, "kind": kind_of(p), "missing_since": day_text(m)})))
            .collect();
        Json(serde_json::json!({ "due": due, "all": all, "missing": missing })).into_response()
    })
    .await
}

pub async fn put_item(State(state): State<Arc<AppState>>, Json(req): Json<AddRequest>) -> Response {
    let today = match parse_today(&req.today) {
        Ok(d) => d,
        Err(r) => return r,
    };
    let root = notes_root(&state).await;
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let key = match existing_key(&root, &req.path) {
            Ok(k) => k,
            Err(r) => return r,
        };
        let _guard = lock();
        let mut db = match load(&data_dir) {
            Ok(d) => d,
            Err(e) => return server_error(e),
        };
        let kind = kind_of(&key);
        // Idempotent: an existing item keeps its schedule and nothing is written.
        let fresh = !db.items.contains_key(&key);
        let item = db
            .items
            .entry(key.clone())
            .or_insert(Item { added: today, last: today, step: 0, missing_since: None })
            .clone();
        if fresh {
            if let Err(e) = save(&data_dir, &db) {
                return server_error(e);
            }
        }
        Json(serde_json::json!({ "path": key, "kind": kind, "added": day_text(item.added), "due": day_text(due_date(&item)) })).into_response()
    })
    .await
}

pub async fn delete_item(State(state): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> Response {
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let _guard = lock();
        let mut db = match load(&data_dir) {
            Ok(d) => d,
            Err(e) => return server_error(e),
        };
        let removed = db.items.remove(&q.path).is_some();
        if removed {
            if let Err(e) = save(&data_dir, &db) {
                return server_error(e);
            }
        }
        Json(serde_json::json!({ "removed": removed })).into_response()
    })
    .await
}

pub async fn post_rate(State(state): State<Arc<AppState>>, Json(req): Json<RateRequest>) -> Response {
    let today = match parse_today(&req.today) {
        Ok(d) => d,
        Err(r) => return r,
    };
    let Some(rating) = Rating::parse(&req.rating) else {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("평가는 remember, fuzzy, know 중 하나여야 합니다.", "The rating must be remember, fuzzy or know."),
        );
    };
    let root = notes_root(&state).await;
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let _guard = lock();
        let mut db = match load(&data_dir) {
            Ok(d) => d,
            Err(e) => return server_error(e),
        };
        let Some(item) = db.items.get_mut(&req.path) else {
            return err_resp(StatusCode::NOT_FOUND, crate::tr!("복습 목록에 없는 파일입니다.", "That file isn't in the review list."));
        };
        // An unreachable library says nothing about single files (as in `get_review`).
        if root.is_dir() && !exists_in(&root, &req.path) {
            return err_resp(
                StatusCode::CONFLICT,
                crate::tr!(
                    "파일을 찾을 수 없어 평가할 수 없습니다.",
                    "The file can't be found, so it can't be rated."
                ),
            );
        }
        let kept = rate(item, rating, today);
        let body = if kept {
            serde_json::json!({ "path": req.path, "removed": false, "step": item.step, "due": day_text(due_date(item)) })
        } else {
            db.items.remove(&req.path);
            serde_json::json!({ "path": req.path, "removed": true })
        };
        if let Err(e) = save(&data_dir, &db) {
            return server_error(e);
        }
        Json(body).into_response()
    })
    .await
}

pub async fn get_positions(State(state): State<Arc<AppState>>, Query(q): Query<TodayQuery>) -> Response {
    let today = match parse_today(&q.today) {
        Ok(d) => d,
        Err(r) => return r,
    };
    let root = notes_root(&state).await;
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let _guard = lock();
        let mut db = match load(&data_dir) {
            Ok(d) => d,
            Err(e) => return server_error(e),
        };
        if root.is_dir() {
            let a = sweep(&mut db.items, &root, today, item_mark);
            let b = sweep(&mut db.positions, &root, today, pos_mark);
            if a || b {
                if let Err(e) = save(&data_dir, &db) {
                    return server_error(e);
                }
            }
        }
        let map: serde_json::Map<String, serde_json::Value> = db
            .positions
            .iter()
            .map(|(k, p)| {
                let missing = p.missing_since.map(day_text);
                (k.clone(), serde_json::json!({ "opened": day_text(p.opened), "pos": p.pos, "page": p.page, "missing_since": missing }))
            })
            .collect();
        Json(serde_json::Value::Object(map)).into_response()
    })
    .await
}

pub async fn put_position(State(state): State<Arc<AppState>>, Json(req): Json<PositionRequest>) -> Response {
    let today = match parse_today(&req.today) {
        Ok(d) => d,
        Err(r) => return r,
    };
    if req.pos.is_nan() {
        return err_resp(StatusCode::BAD_REQUEST, crate::tr!("위치 값이 올바르지 않습니다.", "The position isn't a valid number."));
    }
    let pos = req.pos.clamp(0.0, 1.0);
    let root = notes_root(&state).await;
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let key = match existing_key(&root, &req.path) {
            Ok(k) => k,
            Err(r) => return r,
        };
        let _guard = lock();
        let mut db = match load(&data_dir) {
            Ok(d) => d,
            Err(e) => return server_error(e),
        };
        db.positions.insert(key.clone(), Position { opened: today, pos, page: req.page, missing_since: None });
        if let Err(e) = save(&data_dir, &db) {
            return server_error(e);
        }
        Json(serde_json::json!({ "path": key, "pos": pos })).into_response()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::tests::{body_text, test_app_with_state};
    use axum::body::Body;
    use axum::http::Method;
    use axum::Router;
    use tower::ServiceExt;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    fn item(step: u8) -> Item {
        Item { added: d("2026-01-01"), last: d("2026-01-01"), step, missing_since: None }
    }

    #[test]
    fn remember_walks_the_intervals() {
        let mut it = item(0);
        assert_eq!(due_date(&it), d("2026-01-02"));
        let mut today = d("2026-01-02");
        for (step, days) in [(1u8, 3i64), (2, 7), (3, 14), (4, 30), (5, 60), (5, 60)] {
            assert!(rate(&mut it, Rating::Remember, today));
            assert_eq!(it.step, step);
            assert_eq!(it.last, today);
            assert_eq!(due_date(&it), today + Duration::days(days));
            today = due_date(&it);
        }
    }

    #[test]
    fn fuzzy_goes_back_two_steps_floor_one_day() {
        let mut it = item(3);
        assert!(rate(&mut it, Rating::Fuzzy, d("2026-02-01")));
        assert_eq!(it.step, 1);
        assert_eq!(due_date(&it), d("2026-02-04"));
        assert!(rate(&mut it, Rating::Fuzzy, d("2026-02-04")));
        assert_eq!(it.step, 0);
        assert_eq!(due_date(&it), d("2026-02-05"));
        assert!(rate(&mut it, Rating::Fuzzy, d("2026-02-05")));
        assert_eq!(it.step, 0);
    }

    #[test]
    fn know_removes() {
        assert!(!rate(&mut item(2), Rating::Know, d("2026-01-05")));
    }

    async fn send(app: &Router, token: &str, method: Method, uri: &str, body: Option<serde_json::Value>) -> (u16, serde_json::Value) {
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header(axum::http::header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", token);
        let body = match body {
            Some(v) => {
                req = req.header(axum::http::header::CONTENT_TYPE, "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        let status = resp.status().as_u16();
        let text = body_text(resp).await;
        (status, serde_json::from_str(&text).unwrap_or(serde_json::Value::Null))
    }

    async fn app_with(files: &[&str]) -> (Router, String, Arc<AppState>, PathBuf) {
        let (app, token, state) = test_app_with_state().await;
        let dir = notes_root(&state).await;
        for f in files {
            let full = dir.join(f);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, "x").unwrap();
        }
        (app, token, state, dir)
    }

    async fn add(app: &Router, token: &str, path: &str, today: &str) -> u16 {
        send(app, token, Method::PUT, "/api/review/item", Some(serde_json::json!({"path": path, "today": today}))).await.0
    }

    async fn review(app: &Router, token: &str, today: &str) -> serde_json::Value {
        let (st, v) = send(app, token, Method::GET, &format!("/api/review?today={today}"), None).await;
        assert_eq!(st, 200);
        v
    }

    fn paths(v: &serde_json::Value) -> Vec<String> {
        v.as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap().to_string()).collect()
    }

    #[tokio::test]
    async fn due_list_sorted_oldest_first() {
        let (app, token, _s, _d) = app_with(&["b.md", "a.md", "c.html"]).await;
        assert_eq!(add(&app, &token, "b.md", "2026-01-01").await, 200);
        assert_eq!(add(&app, &token, "a.md", "2026-01-03").await, 200);
        assert_eq!(add(&app, &token, "c.html", "2026-01-01").await, 200);
        // Adding again changes nothing.
        assert_eq!(add(&app, &token, "b.md", "2026-01-09").await, 200);
        let v = review(&app, &token, "2026-01-04").await;
        assert_eq!(paths(&v["due"]), ["b.md", "c.html", "a.md"]);
        assert_eq!(v["due"][0]["due"], "2026-01-02");
        assert_eq!(v["due"][0]["days_since_last"], 3);
        assert_eq!(v["due"][1]["kind"], "html");
        assert_eq!(v["all"][0]["step"], 0);
        assert!(v["missing"].as_array().unwrap().is_empty());
        let v = review(&app, &token, "2026-01-01").await;
        assert!(v["due"].as_array().unwrap().is_empty());
        assert_eq!(v["all"].as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn rating_and_validation() {
        let (app, token, _s, _d) = app_with(&["a.md"]).await;
        add(&app, &token, "a.md", "2026-01-01").await;
        let rate = |r: &str, t: &str| send(&app, &token, Method::POST, "/api/review/rate", Some(serde_json::json!({"path":"a.md","rating":r,"today":t})));
        assert_eq!(rate("easy", "2026-01-02").await.0, 400);
        assert_eq!(rate("remember", "2026-1-2").await.0, 400);
        assert_eq!(rate("remember", "tomorrow").await.0, 400);
        let (st, v) = rate("remember", "2026-01-02").await;
        assert_eq!((st, v["step"].as_i64(), v["due"].as_str()), (200, Some(1), Some("2026-01-05")));
        assert_eq!(send(&app, &token, Method::GET, "/api/review?today=bad", None).await.0, 400);
        assert_eq!(send(&app, &token, Method::GET, "/api/review", None).await.0, 400);
        assert_eq!(add(&app, &token, "nope.md", "2026-01-01").await, 404);
        assert_eq!(add(&app, &token, "../x.md", "2026-01-01").await, 400);
        let (st, _) = rate("know", "2026-01-05").await;
        assert_eq!(st, 200);
        assert_eq!(rate("know", "2026-01-05").await.0, 404);
        assert!(review(&app, &token, "2026-03-01").await["all"].as_array().unwrap().is_empty());
        add(&app, &token, "a.md", "2026-01-01").await;
        let (st, v) = send(&app, &token, Method::DELETE, "/api/review/item?path=a.md", None).await;
        assert_eq!((st, v["removed"].as_bool()), (200, Some(true)));
        assert!(review(&app, &token, "2026-03-01").await["all"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn missing_entry_kept_30_days_then_dropped() {
        let (app, token, _s, dir) = app_with(&["a.md"]).await;
        add(&app, &token, "a.md", "2026-01-01").await;
        fs::remove_file(dir.join("a.md")).unwrap();
        let v = review(&app, &token, "2026-02-01").await;
        assert!(v["due"].as_array().unwrap().is_empty());
        assert!(v["all"].as_array().unwrap().is_empty());
        assert_eq!(v["missing"][0]["path"], "a.md");
        assert_eq!(v["missing"][0]["missing_since"], "2026-02-01");
        assert_eq!(v["missing"][0]["kind"], "md");
        // Day 0 stays the first day seen missing, later checks don't move it.
        let v = review(&app, &token, "2026-03-03").await;
        assert_eq!(v["missing"][0]["missing_since"], "2026-02-01");
        let v = review(&app, &token, "2026-03-04").await;
        assert!(v["missing"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn reappearing_file_resumes_schedule() {
        let (app, token, _s, dir) = app_with(&["a.md"]).await;
        add(&app, &token, "a.md", "2026-01-01").await;
        send(&app, &token, Method::POST, "/api/review/rate", Some(serde_json::json!({"path":"a.md","rating":"remember","today":"2026-01-02"}))).await;
        fs::rename(dir.join("a.md"), dir.join("hidden")).unwrap();
        assert_eq!(review(&app, &token, "2026-01-05").await["missing"].as_array().unwrap().len(), 1);
        fs::rename(dir.join("hidden"), dir.join("a.md")).unwrap();
        let v = review(&app, &token, "2026-01-10").await;
        assert!(v["missing"].as_array().unwrap().is_empty());
        assert_eq!(v["all"][0]["step"], 1);
        assert_eq!(v["all"][0]["due"], "2026-01-05");
        assert_eq!(v["due"][0]["days_since_last"], 8);
    }

    #[tokio::test]
    async fn positions_roundtrip_clamp_and_missing() {
        let (app, token, _s, dir) = app_with(&["a.md", "sub/p.pdf"]).await;
        let put = |p: &str, pos: serde_json::Value, page: serde_json::Value, t: &str| {
            send(&app, &token, Method::PUT, "/api/positions", Some(serde_json::json!({"path":p,"pos":pos,"page":page,"today":t})))
        };
        assert_eq!(put("a.md", 0.4.into(), serde_json::Value::Null, "2026-01-01").await.0, 200);
        assert_eq!(put("a.md", 7.5.into(), serde_json::Value::Null, "2026-01-02").await.0, 200);
        assert_eq!(put("sub/p.pdf", (-3.0).into(), 12.into(), "2026-01-02").await.0, if cfg!(feature = "mobile") { 200 } else { 400 });
        assert_eq!(put("a.md", 0.4.into(), serde_json::Value::Null, "bad").await.0, 400);
        assert_eq!(put("gone.md", 0.4.into(), serde_json::Value::Null, "2026-01-02").await.0, 404);
        let (st, v) = send(&app, &token, Method::GET, "/api/positions?today=2026-01-03", None).await;
        assert_eq!(st, 200);
        assert_eq!(v["a.md"]["pos"], 1.0);
        assert_eq!(v["a.md"]["opened"], "2026-01-02");
        assert_eq!(v["sub/p.pdf"]["pos"], 0.0);
        assert_eq!(v["sub/p.pdf"]["page"], 12);
        assert!(v["a.md"]["missing_since"].is_null());
        fs::remove_file(dir.join("a.md")).unwrap();
        // A missing file is listed with the day it was first seen missing; the others are not.
        let (_, v) = send(&app, &token, Method::GET, "/api/positions?today=2026-01-04", None).await;
        assert_eq!(v["a.md"]["missing_since"], "2026-01-04");
        assert!(v["sub/p.pdf"]["missing_since"].is_null());
        let (_, v) = send(&app, &token, Method::GET, "/api/positions?today=2026-01-20", None).await;
        assert_eq!(v["a.md"]["missing_since"], "2026-01-04");
        let (_, v) = send(&app, &token, Method::GET, "/api/positions?today=2026-02-04", None).await;
        assert!(v.get("a.md").is_none());
        let on_disk = fs::read_to_string(file_of(&_s.config.data_dir)).unwrap();
        assert!(!on_disk.contains("\"a.md\""), "{on_disk}");
    }

    #[tokio::test]
    async fn rename_moves_review_and_position() {
        let (app, token, state, dir) = app_with(&["a.md", "p.html"]).await;
        add(&app, &token, "a.md", "2026-01-01").await;
        send(&app, &token, Method::PUT, "/api/positions", Some(serde_json::json!({"path":"a.md","pos":0.5,"page":null,"today":"2026-01-01"}))).await;
        let (st, _) = send(&app, &token, Method::PATCH, "/api/note?path=a.md", Some(serde_json::json!({"new_name":"sub/b"}))).await;
        assert_eq!(st, 200);
        let v = review(&app, &token, "2026-01-05").await;
        assert_eq!(paths(&v["all"]), ["sub/b.md"]);
        let (_, p) = send(&app, &token, Method::GET, "/api/positions?today=2026-01-05", None).await;
        assert_eq!(p["sub/b.md"]["pos"], 0.5);
        assert!(p.get("a.md").is_none());
        // Html files too.
        add(&app, &token, "p.html", "2026-01-01").await;
        let (st, _) = send(&app, &token, Method::PATCH, "/api/note?path=p.html", Some(serde_json::json!({"new_name":"q.html"}))).await;
        assert_eq!(st, 200);
        assert!(paths(&review(&app, &token, "2026-01-05").await["all"]).contains(&"q.html".to_string()));
        // Trash then restore under a new name (another file sits at the old path meanwhile).
        let (st, _) = send(&app, &token, Method::DELETE, "/api/note?path=sub/b.md", None).await;
        assert_eq!(st, 200);
        let v = review(&app, &token, "2026-01-06").await;
        assert_eq!(v["missing"][0]["path"], "sub/b.md");
        fs::write(dir.join("sub/b.md"), "other").unwrap();
        let (_, t) = send(&app, &token, Method::GET, "/api/trash", None).await;
        let id = t["items"][0]["id"].as_str().unwrap().to_string();
        let (st, r) = send(&app, &token, Method::POST, "/api/trash/restore", Some(serde_json::json!({"id": id}))).await;
        assert_eq!(st, 200, "{r}");
        let newp = r["path"].as_str().unwrap().to_string();
        assert_ne!(newp, "sub/b.md");
        let v = review(&app, &token, "2026-01-07").await;
        assert!(paths(&v["all"]).contains(&newp), "{v}");
        let _ = state;
    }

    #[test]
    fn step_above_the_table_is_clamped_on_load() {
        let t = crate::server::tests::TmpDir::new();
        fs::write(
            file_of(&t.0),
            r#"{"version":1,"items":{"a.md":{"added":"2026-01-01","last":"2026-01-01","step":255}}}"#,
        )
        .unwrap();
        let db = load(&t.0).unwrap();
        assert_eq!(db.items["a.md"].step, 5);
        assert_eq!(due_date(&db.items["a.md"]), d("2026-03-02"));
        let mut it = Item { step: 255, ..item(0) };
        assert!(rate(&mut it, Rating::Remember, d("2026-01-02")));
        assert_eq!(it.step, 5);
    }

    #[tokio::test]
    async fn rating_a_missing_file_is_409() {
        let (app, token, _s, dir) = app_with(&["a.md"]).await;
        add(&app, &token, "a.md", "2026-01-01").await;
        fs::remove_file(dir.join("a.md")).unwrap();
        let body = serde_json::json!({"path":"a.md","rating":"remember","today":"2026-01-02"});
        let (st, _) = send(&app, &token, Method::POST, "/api/review/rate", Some(body.clone())).await;
        assert_eq!(st, 409);
        fs::write(dir.join("a.md"), "x").unwrap();
        assert_eq!(send(&app, &token, Method::POST, "/api/review/rate", Some(body)).await.0, 200);
    }

    #[test]
    fn on_move_prefix_moves_everything_below_a_folder() {
        let t = crate::server::tests::TmpDir::new();
        let mut db = Db { version: 1, ..Db::default() };
        for k in ["dir/a.md", "dir/sub/b.md", "dir2/c.md", "dirx.md"] {
            db.items.insert(k.to_string(), item(1));
            db.positions.insert(k.to_string(), Position { opened: d("2026-01-01"), pos: 0.5, page: None, missing_since: None });
        }
        save(&t.0, &db).unwrap();
        on_move_prefix(&t.0, "dir", "dir (복원됨)");
        let db = load(&t.0).unwrap();
        let keys: Vec<_> = db.items.keys().cloned().collect();
        assert_eq!(keys, ["dir (복원됨)/a.md", "dir (복원됨)/sub/b.md", "dir2/c.md", "dirx.md"]);
        assert_eq!(db.positions.keys().cloned().collect::<Vec<_>>(), keys);
    }

    #[tokio::test]
    async fn restoring_a_folder_under_a_new_name_moves_entries() {
        let (app, token, _s, dir) = app_with(&["d/a.md", "d/sub/b.md"]).await;
        add(&app, &token, "d/a.md", "2026-01-01").await;
        add(&app, &token, "d/sub/b.md", "2026-01-01").await;
        send(&app, &token, Method::PUT, "/api/positions", Some(serde_json::json!({"path":"d/sub/b.md","pos":0.5,"page":null,"today":"2026-01-01"}))).await;
        let (st, _) = send(&app, &token, Method::DELETE, "/api/notes/folders?path=d&recursive=true", None).await;
        assert_eq!(st, 200);
        fs::create_dir_all(dir.join("d")).unwrap();
        let (_, t) = send(&app, &token, Method::GET, "/api/trash", None).await;
        let id = t["items"][0]["id"].as_str().unwrap().to_string();
        let (st, r) = send(&app, &token, Method::POST, "/api/trash/restore", Some(serde_json::json!({"id": id}))).await;
        assert_eq!(st, 200, "{r}");
        let newp = r["path"].as_str().unwrap().to_string();
        assert_ne!(newp, "d");
        let v = review(&app, &token, "2026-01-05").await;
        assert_eq!(paths(&v["all"]), [format!("{newp}/a.md"), format!("{newp}/sub/b.md")]);
        assert!(v["missing"].as_array().unwrap().is_empty());
        let (_, p) = send(&app, &token, Method::GET, "/api/positions?today=2026-01-05", None).await;
        assert_eq!(p[format!("{newp}/sub/b.md")]["pos"], 0.5);
    }

    #[tokio::test]
    async fn broken_review_file_is_kept_aside() {
        let (app, token, state, _dir) = app_with(&["a.md"]).await;
        let data = state.config.data_dir.clone();
        fs::write(file_of(&data), "{ not json").unwrap();
        let v = review(&app, &token, "2026-01-01").await;
        assert!(v["all"].as_array().unwrap().is_empty());
        let aside: Vec<_> = fs::read_dir(&data)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("review.json.broken-"))
            .collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(fs::read_to_string(aside[0].path()).unwrap(), "{ not json");
        assert_eq!(add(&app, &token, "a.md", "2026-01-01").await, 200);
        assert_eq!(paths(&review(&app, &token, "2026-01-01").await["all"]), ["a.md"]);
    }
}
