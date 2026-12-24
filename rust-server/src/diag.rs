//! Diagnosis routes (S-M5): browser errors into the app log, and the text behind
//! "진단 정보 복사 / Copy diagnostic info".

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use crate::applog::{self, Admit, Level};
use crate::server::AppState;

/// Bigger bodies are refused before they are read (the message is capped at 4 KB anyway).
pub const CLIENT_LOG_MAX_BODY: usize = 32 * 1024;
pub const DIAG_LOG_LINES: usize = 200;
/// Panics older than the last 200 lines are added too (newest 3).
pub const DIAG_EARLIER_PANICS: usize = 3;

#[derive(Deserialize)]
pub struct ClientLog {
    #[serde(default)]
    level: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    stack: Option<String>,
    /// The page address; only its path is kept.
    #[serde(default)]
    url: Option<String>,
}

fn client_level(s: &str) -> Level {
    match s.trim().to_ascii_lowercase().as_str() {
        "info" => Level::Info,
        "warn" | "warning" => Level::Warn,
        _ => Level::Error,
    }
}

/// `POST /api/client-log`: one line from the page (`window.onerror`, `unhandledrejection`, an
/// error boundary). At most 20 a minute; the rest are counted and reported in one line.
pub async fn client_log(Json(body): Json<ClientLog>) -> Response {
    let admit = applog::CLIENT_LIMIT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .admit(Instant::now());
    let Admit::Yes { dropped } = admit else {
        return (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({ "logged": false }))).into_response();
    };
    let level = client_level(&body.level);
    let msg = applog::client_message(&body.message, body.stack.as_deref(), body.url.as_deref());
    tokio::task::spawn_blocking(move || {
        if dropped > 0 {
            applog::warn("ui", &format!("dropped {dropped} lines from the page (more than {} a minute)", applog::CLIENT_PER_MINUTE));
        }
        applog::log(level, "ui", &msg);
    })
    .await
    .ok();
    Json(serde_json::json!({ "logged": true })).into_response()
}

/// The plain text that "Copy diagnostic info" puts on the clipboard. Paths are included on
/// purpose (the button says so); keys and tokens never are: the log lines are redacted, and
/// the whole text goes through `redact` once more.
pub fn diagnostic_text(state: &AppState) -> String {
    let settings = state.config.load();
    let log_dir = applog::log_dir(&state.config.data_dir);
    #[cfg(feature = "desktop")]
    let plugins = crate::plugins::read_installed(&state.config.data_dir.join("plugins"));
    let mut out = String::new();
    out.push_str("My Tiny Library - diagnostic info\n");
    out.push_str(&format!("time: {}\n", applog::now_stamp()));
    out.push_str(&format!("version: {}\n", env!("CARGO_PKG_VERSION")));
    out.push_str(&format!("os: {}/{} ({})\n", std::env::consts::OS, std::env::consts::ARCH, std::env::consts::FAMILY));
    out.push_str(&format!("build: {}\n", if cfg!(debug_assertions) { "debug" } else { "release" }));
    out.push_str(&format!("portable: {}\n", state.config.portable));
    out.push_str(&format!("running for: {} s\n", state.started.elapsed().as_secs()));
    out.push_str(&format!("data folder: {}\n", state.config.data_dir.display()));
    out.push_str(&format!("notes folder: {}\n", settings.notes_dir));
    out.push_str(&format!("log folder: {}\n", log_dir.display()));
    #[cfg(feature = "desktop")]
    {
        out.push_str(&format!("AI provider/model: {} / {}\n", settings.provider, settings.model));
        if plugins.is_empty() {
            out.push_str("plugins: none\n");
        } else {
            out.push_str("plugins:\n");
            for p in &plugins {
                out.push_str(&format!("  {} {} ({})\n", p.id, p.version, if p.enabled { "on" } else { "off" }));
            }
        }
    }
    #[cfg(feature = "mobile")]
    out.push_str("build: phone (no AI, no plugins)\n");
    let (panics, lines) = applog::tail_with_panics(&log_dir, DIAG_LOG_LINES, DIAG_EARLIER_PANICS);
    if !panics.is_empty() {
        out.push_str(&format!("\nearlier panics ({}):\n", panics.len()));
        for block in panics {
            for l in block {
                out.push_str(&l);
                out.push('\n');
            }
        }
    }
    out.push_str(&format!("\nlast {} log lines:\n", lines.len()));
    for l in lines {
        out.push_str(&l);
        out.push('\n');
    }
    mask_run_secrets(state, &applog::redact(&out))
}

/// This run's session token, cookie value and instance secret, masked even if they were never
/// registered.
fn mask_run_secrets(state: &AppState, text: &str) -> String {
    let mut out = text.to_string();
    #[cfg(feature = "desktop")]
    let secrets = [&state.session_token, &state.cookie_secret, &state.instance_secret];
    #[cfg(feature = "mobile")]
    let secrets = [&state.session_token, &state.cookie_secret];
    for secret in secrets {
        if !secret.is_empty() {
            out = out.replace(secret.as_str(), "[hidden]");
        }
    }
    out
}

/// `GET /api/diagnostics`: `{ text, log_dir }`.
pub async fn diagnostics(State(state): State<Arc<AppState>>) -> Response {
    let st = Arc::clone(&state);
    match tokio::task::spawn_blocking(move || (diagnostic_text(&st), applog::log_dir(&st.config.data_dir))).await {
        Ok((text, dir)) => Json(serde_json::json!({ "text": text, "log_dir": path_text(&dir) })).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "detail": "diagnostics failed" }))).into_response(),
    }
}

fn path_text(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

/// Debug builds only (`/api/debug/panic`): a panic inside a request, so the browser check can
/// see the panic hook write to the log. Not compiled into release builds.
#[cfg(debug_assertions)]
pub async fn debug_panic() -> Response {
    let r = tokio::task::spawn_blocking(|| -> () { panic!("test panic from /api/debug/panic") }).await;
    let _ = r;
    (StatusCode::INTERNAL_SERVER_ERROR, "panicked (debug test route)").into_response()
}
