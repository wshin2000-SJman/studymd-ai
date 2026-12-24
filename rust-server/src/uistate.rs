//! Browser-side state kept on the server (S-M4): chat history and UI preferences.
//!
//! The page keeps them in localStorage, which belongs to one address (`127.0.0.1:<port>`), so a
//! start on another port (8000 taken by another program, an upgrade while the old version still
//! runs) used to show an empty chat and the default theme. The page now mirrors every
//! `studymd_*` key here (`frontend/src/utils/uiState.ts`) and pulls them before it starts.
//!
//! `<data_dir>/ui-state.json` = `{"entries": {key: {"value": text or null, "at": ms}}}`.
//! Last write wins per key (`at`, the page's clock); `null` marks a deleted key so the delete
//! reaches other ports too. Limits: key 1 KB, value 1 MB, everything 16 MB, 20 000 keys. A write
//! over a limit is refused as a whole and nothing changes.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::config::{atomic_write_bytes, file_error_text};
use crate::server::err_resp;
use crate::notes::blocking;
use crate::server::AppState;

pub(crate) const KEY_PREFIX: &str = "studymd_";
const MAX_KEY_BYTES: usize = 1024;
const MAX_VALUE_BYTES: usize = 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_KEYS: usize = 20_000;
const CHAT_PREFIX: &str = "studymd_chat_history:";
/// Deleted keys are remembered this long (so the delete reaches the other ports), then dropped.
const TOMBSTONE_MS: i64 = 90 * 24 * 60 * 60 * 1000;

static UI_STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct Entry {
    pub value: Option<String>,
    pub at: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct UiState {
    #[serde(default)]
    pub entries: BTreeMap<String, Entry>,
}

#[derive(Debug, Deserialize)]
pub struct PutBody {
    entries: BTreeMap<String, Entry>,
}

fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("ui-state.json")
}

pub(crate) fn key_ok(key: &str) -> bool {
    key.starts_with(KEY_PREFIX) && key.len() <= MAX_KEY_BYTES && !key.chars().any(|c| c.is_control())
}

fn size_of(state: &UiState) -> usize {
    state.entries.iter().map(|(k, e)| k.len() + e.value.as_ref().map_or(0, String::len)).sum()
}

/// The saved state; an unreadable file counts as empty (it is only a copy of browser data) and is
/// kept aside as `ui-state.json.broken` so the next write doesn't silently replace it.
pub(crate) fn read(data_dir: &Path) -> UiState {
    let path = file(data_dir);
    let Ok(raw) = fs::read(&path) else { return UiState::default() };
    match serde_json::from_slice::<UiState>(&raw) {
        Ok(mut s) => {
            s.entries.retain(|k, _| key_ok(k));
            s
        }
        Err(e) => {
            crate::applog::warn("ui-state", &format!("ui-state.json could not be read ({e}); starting empty, the old file is kept as ui-state.json.broken"));
            let _ = fs::rename(&path, data_dir.join("ui-state.json.broken"));
            UiState::default()
        }
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum PutError {
    BadKey(String),
    TooBig,
}

/// Merges `incoming` (last write wins per key; an equal time takes the incoming value) and
/// answers the entries where the saved one was newer, so the page can take them.
pub(crate) fn merge(state: &mut UiState, incoming: BTreeMap<String, Entry>, now_ms: i64) -> Result<BTreeMap<String, Entry>, PutError> {
    for (k, e) in &incoming {
        if !key_ok(k) {
            return Err(PutError::BadKey(k.chars().take(80).collect()));
        }
        if e.value.as_ref().is_some_and(|v| v.len() > MAX_VALUE_BYTES) {
            return Err(PutError::TooBig);
        }
    }
    let incoming_keys: Vec<String> = incoming.keys().cloned().collect();
    let mut next = UiState { entries: state.entries.clone() };
    let mut newer = BTreeMap::new();
    for (k, e) in incoming {
        match next.entries.get(&k) {
            Some(saved) if saved.at > e.at => {
                newer.insert(k, saved.clone());
            }
            _ => {
                next.entries.insert(k, e);
            }
        }
    }
    next.entries.retain(|_, e| e.value.is_some() || now_ms - e.at < TOMBSTONE_MS);
    make_room(&mut next, &incoming_keys);
    if next.entries.len() > MAX_KEYS || size_of(&next) > MAX_TOTAL_BYTES {
        return Err(PutError::TooBig);
    }
    *state = next;
    Ok(newer)
}

/// Over the total: the oldest chat histories not being sent now leave the server copy (each port
/// keeps its own copy in its storage), so the store doesn't stay full and refuse everything.
fn make_room(state: &mut UiState, keep: &[String]) {
    let mut size = size_of(state);
    if size <= MAX_TOTAL_BYTES {
        return;
    }
    let mut chats: Vec<(i64, String)> = state
        .entries
        .iter()
        .filter(|(k, _)| k.starts_with(CHAT_PREFIX) && !keep.contains(k))
        .map(|(k, e)| (e.at, k.clone()))
        .collect();
    chats.sort();
    for (_, k) in chats {
        if size <= MAX_TOTAL_BYTES {
            break;
        }
        if let Some(e) = state.entries.remove(&k) {
            size = size.saturating_sub(k.len() + e.value.as_ref().map_or(0, String::len));
        }
    }
}

fn write(data_dir: &Path, state: &UiState) -> std::io::Result<()> {
    fs::create_dir_all(data_dir)?;
    let body = serde_json::to_vec(state).map_err(std::io::Error::other)?;
    atomic_write_bytes(&file(data_dir), &body, false)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `GET /api/ui-state`.
pub async fn get_ui_state(State(state): State<Arc<AppState>>) -> Response {
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let _guard = UI_STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        Json(read(&data_dir)).into_response()
    })
    .await
}

/// `PUT /api/ui-state {entries}`: answers `{newer}` (saved entries newer than the ones sent).
pub async fn put_ui_state(State(state): State<Arc<AppState>>, Json(body): Json<PutBody>) -> Response {
    let data_dir = state.config.data_dir.clone();
    blocking(move || {
        let _guard = UI_STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut saved = read(&data_dir);
        let newer = match merge(&mut saved, body.entries, now_ms()) {
            Ok(n) => n,
            Err(PutError::BadKey(k)) => {
                return err_resp(StatusCode::BAD_REQUEST, crate::tr!("저장할 수 없는 항목입니다: {}", "This item can't be kept: {}", k))
            }
            Err(PutError::TooBig) => {
                return err_resp(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    crate::tr!(
                        "채팅 기록이 너무 많아 서버에 더 보관하지 못했습니다. 이 창에는 그대로 남아 있습니다.",
                        "There is too much chat history to keep more of it on the server. It is still in this window."
                    ),
                )
            }
        };
        if let Err(e) = write(&data_dir, &saved) {
            return err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                crate::tr!("화면 설정을 저장하지 못했습니다: {}", "Couldn't save the screen settings: {}", file_error_text(&e)),
            );
        }
        Json(serde_json::json!({ "newer": newer })).into_response()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(value: Option<&str>, at: i64) -> Entry {
        Entry { value: value.map(str::to_string), at }
    }

    fn map(items: &[(&str, Entry)]) -> BTreeMap<String, Entry> {
        items.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    #[test]
    fn last_write_wins_per_key_and_newer_ones_are_answered() {
        let mut s = UiState::default();
        let now = 1_000_000;
        merge(&mut s, map(&[("studymd_theme", e(Some("dark"), 10)), ("studymd_chat_history:a.md", e(Some("[1]"), 10))]), now).unwrap();
        // An older write loses and gets the saved value back; a newer one wins.
        let newer = merge(&mut s, map(&[("studymd_theme", e(Some("light"), 5)), ("studymd_chat_history:a.md", e(Some("[2]"), 20))]), now).unwrap();
        assert_eq!(newer, map(&[("studymd_theme", e(Some("dark"), 10))]));
        assert_eq!(s.entries["studymd_chat_history:a.md"], e(Some("[2]"), 20));
        // A delete is kept as a marker so it reaches the other ports.
        merge(&mut s, map(&[("studymd_chat_history:a.md", e(None, 30))]), now).unwrap();
        assert_eq!(s.entries["studymd_chat_history:a.md"], e(None, 30));
        // Old delete markers go away.
        merge(&mut s, BTreeMap::new(), 30 + TOMBSTONE_MS + 1).unwrap();
        assert!(!s.entries.contains_key("studymd_chat_history:a.md"));
        assert!(s.entries.contains_key("studymd_theme"));
    }

    #[test]
    fn only_app_keys_and_limits() {
        let mut s = UiState::default();
        for bad in ["mtl_session_token", "other", "studymd_\nx"] {
            assert!(matches!(merge(&mut s, map(&[(bad, e(Some("x"), 1))]), 0), Err(PutError::BadKey(_))), "{bad:?}");
        }
        let long_key = format!("studymd_{}", "k".repeat(MAX_KEY_BYTES));
        assert!(matches!(merge(&mut s, map(&[(&long_key, e(Some("x"), 1))]), 0), Err(PutError::BadKey(_))));
        let big = "x".repeat(MAX_VALUE_BYTES + 1);
        assert_eq!(merge(&mut s, map(&[("studymd_a", e(Some(&big), 1))]), 0), Err(PutError::TooBig));
        // Over the total: refused as a whole, nothing changes.
        let mb = "x".repeat(MAX_VALUE_BYTES - 64);
        let many: Vec<(String, Entry)> = (0..17).map(|i| (format!("studymd_chat_history:{i}"), e(Some(&mb), 1))).collect();
        let many: BTreeMap<String, Entry> = many.into_iter().collect();
        assert_eq!(merge(&mut s, many, 0), Err(PutError::TooBig));
        assert!(s.entries.is_empty());
    }

    #[test]
    fn a_full_store_drops_the_oldest_chat_histories_first() {
        let mut s = UiState::default();
        let mb = "x".repeat(MAX_VALUE_BYTES - 64);
        for i in 0..15 {
            merge(&mut s, map(&[(&format!("studymd_chat_history:{i}"), e(Some(&mb), 100 + i))]), 0).unwrap();
        }
        merge(&mut s, map(&[("studymd_theme", e(Some("dark"), 1))]), 0).unwrap();
        // Two more full chats: the two oldest chats make room; settings stay.
        merge(&mut s, map(&[("studymd_chat_history:new1", e(Some(&mb), 500)), ("studymd_chat_history:new2", e(Some(&mb), 501))]), 0).unwrap();
        assert!(!s.entries.contains_key("studymd_chat_history:0"));
        assert!(s.entries.contains_key("studymd_chat_history:new1"));
        assert!(s.entries.contains_key("studymd_chat_history:new2"));
        assert_eq!(s.entries["studymd_theme"], e(Some("dark"), 1));
        assert!(size_of(&s) <= MAX_TOTAL_BYTES);
    }

    #[test]
    fn saved_and_read_back_and_a_broken_file_is_kept_aside() {
        let dir = std::env::temp_dir().join(format!("mtl-uistate-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).unwrap();
        let mut s = UiState::default();
        merge(&mut s, map(&[("studymd_theme", e(Some("dark"), 1))]), 0).unwrap();
        write(&dir, &s).unwrap();
        assert_eq!(read(&dir).entries["studymd_theme"], e(Some("dark"), 1));
        fs::write(dir.join("ui-state.json"), "{not json").unwrap();
        assert!(read(&dir).entries.is_empty());
        assert!(dir.join("ui-state.json.broken").is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
