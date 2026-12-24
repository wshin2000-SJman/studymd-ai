//! Google Drive sync (`drive.file` scope) — shared across desktop and Android mobile.

pub mod drive;
pub mod engine;
pub mod hash;
pub mod http;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{Html, IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::server::{err_resp, AppState};
use crate::{applog, notes};

pub struct SyncRuntime {
    pub flows: drive::OAuthFlows,
    pub lock: tokio::sync::Mutex<()>,
    pub syncing: AtomicBool,
    pub last_error: Mutex<Option<String>>,
    pub last_summary: Mutex<Option<engine::SyncSummary>>,
}

impl SyncRuntime {
    pub fn new() -> Self {
        Self {
            flows: drive::OAuthFlows::new(),
            lock: tokio::sync::Mutex::new(()),
            syncing: AtomicBool::new(false),
            last_error: Mutex::new(None),
            last_summary: Mutex::new(None),
        }
    }
}

#[cfg(feature = "desktop")]
fn build_http(state: &AppState) -> Result<Arc<dyn http::SyncHttp>, String> {
    Ok(Arc::new(http::ReqwestHttp::new(
        state.http_client.clone(),
        tokio::runtime::Handle::current(),
    )))
}

#[cfg(feature = "mobile")]
fn build_http(_state: &AppState) -> Result<Arc<dyn http::SyncHttp>, String> {
    http::get_mobile_http()
}

#[derive(Serialize)]
struct SyncStatusResp {
    configured: bool,
    connected: bool,
    syncing: bool,
    account_email: Option<String>,
    folder_name: &'static str,
    last_sync_at: Option<String>,
    last_error: Option<String>,
    last_summary: Option<engine::SyncSummary>,
}

pub async fn get_status(State(state): State<Arc<AppState>>) -> Response {
    let data_dir = &state.config.data_dir;
    let auth = drive::load_auth(data_dir);
    let st = engine::load_state(data_dir);
    let last_error = state.sync.last_error.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let last_summary = state.sync.last_summary.lock().unwrap_or_else(|p| p.into_inner()).clone();
    Json(SyncStatusResp {
        configured: drive::OAuthConfig::from_env().is_some(),
        connected: auth.is_some(),
        syncing: state.sync.syncing.load(Ordering::Relaxed),
        account_email: auth.and_then(|a| a.account_email),
        folder_name: engine::DRIVE_ROOT_FOLDER,
        last_sync_at: st.last_sync_at,
        last_error,
        last_summary,
    })
    .into_response()
}

pub async fn start_oauth(State(state): State<Arc<AppState>>) -> Response {
    let Some(cfg) = drive::OAuthConfig::from_env() else {
        return err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            crate::tr!(
                "Google OAuth 클라이언트 ID(MTL_GOOGLE_CLIENT_ID)가 설정되지 않았습니다.",
                "Google OAuth client ID (MTL_GOOGLE_CLIENT_ID) is not configured."
            ),
        );
    };
    let auth_url = state.sync.flows.start(&cfg, state.port);
    Json(serde_json::json!({ "auth_url": auth_url })).into_response()
}

#[derive(Deserialize)]
pub struct OAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

fn oauth_result_html(ok: bool, ko: &str, en: &str) -> Response {
    let color = if ok { "#4ade80" } else { "#f87171" };
    let html = format!(
        r#"<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>My Tiny Library — Google Drive</title>
<style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif}}
main{{max-width:28rem;padding:2rem;text-align:center;line-height:1.7;border-radius:12px;background:#1e293b}}
h1{{font-size:1.2rem;color:{color};margin:0 0 .75rem}}
p{{margin:.4rem 0;color:#cbd5e1;font-size:.92rem}}
</style>
</head>
<body>
<main>
<h1>My Tiny Library</h1>
<p>{ko}</p>
<p>{en}</p>
</main>
</body>
</html>"#
    );
    (if ok { StatusCode::OK } else { StatusCode::BAD_REQUEST }, Html(html)).into_response()
}

/// Public loopback OAuth callback (`/oauth/google/callback`): protected by the single-use
/// cryptographic `state` parameter (10 min TTL) rather than `X-StudyMD-Token`.
pub async fn oauth_callback(
    State(state): State<Arc<AppState>>,
    Query(q): Query<OAuthCallbackQuery>,
) -> Response {
    if let Some(err) = q.error {
        applog::warn("sync", &format!("google oauth cancelled or failed: {err}"));
        return oauth_result_html(
            false,
            "Google 드라이브 연결이 취소되었습니다. 이 창을 닫아 주세요.",
            "Google Drive connection was cancelled. You can close this tab.",
        );
    }
    let (Some(code), Some(st)) = (q.code, q.state) else {
        return oauth_result_html(
            false,
            "잘못된 인증 응답입니다. 앱에서 다시 시도해 주세요.",
            "Invalid OAuth response. Please try again from the app.",
        );
    };
    let Some(pending) = state.sync.flows.take(&st) else {
        return oauth_result_html(
            false,
            "인증 세션이 만료되었거나 이미 사용되었습니다. 앱에서 다시 시도해 주세요.",
            "This sign-in session expired or was already used. Please try again from the app.",
        );
    };
    let Some(cfg) = drive::OAuthConfig::from_env() else {
        return oauth_result_html(
            false,
            "Google OAuth 설정을 찾을 수 없습니다.",
            "Google OAuth configuration is missing.",
        );
    };
    let http = match build_http(&state) {
        Ok(h) => h,
        Err(e) => {
            applog::warn("sync", &format!("oauth http bridge unavailable: {e}"));
            return oauth_result_html(
                false,
                "네트워크 브리지를 사용할 수 없습니다.",
                "Network bridge is not available.",
            );
        }
    };
    let exchange = tokio::task::spawn_blocking(move || drive::exchange_code(http.as_ref(), &cfg, &pending, &code))
        .await
        .map_err(|e| format!("oauth task failed: {e}"))
        .and_then(|r| r);

    match exchange {
        Ok(auth) => {
            if let Err(e) = drive::save_auth(&state.config.data_dir, &auth) {
                applog::error("sync", &format!("failed to save sync auth: {e}"));
                return oauth_result_html(
                    false,
                    "인증 정보를 저장하지 못했습니다.",
                    "Could not save the sign-in credentials.",
                );
            }
            *state.sync.last_error.lock().unwrap_or_else(|p| p.into_inner()) = None;
            applog::info("sync", "connected to Google Drive");
            oauth_result_html(
                true,
                "Google 드라이브가 연결되었습니다! 이 창을 닫고 My Tiny Library로 돌아가세요.",
                "Google Drive is connected! Close this tab and return to My Tiny Library.",
            )
        }
        Err(e) => {
            applog::warn("sync", &format!("oauth exchange failed: {e}"));
            oauth_result_html(
                false,
                "Google 인증 토큰 교환에 실패했습니다. 앱에서 다시 시도해 주세요.",
                "Failed to finish Google sign-in. Please try again from the app.",
            )
        }
    }
}

#[derive(Deserialize, Default)]
pub struct SyncNowQuery {
    pub reason: Option<String>,
}

pub async fn sync_now(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SyncNowQuery>,
) -> Response {
    let poll_only = q.reason.as_deref() == Some("poll");
    let _guard = state.sync.lock.lock().await;
    let Some(cfg) = drive::OAuthConfig::from_env() else {
        return err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            crate::tr!(
                "Google OAuth 클라이언트 ID(MTL_GOOGLE_CLIENT_ID)가 설정되지 않았습니다.",
                "Google OAuth client ID (MTL_GOOGLE_CLIENT_ID) is not configured."
            ),
        );
    };
    let http = match build_http(&state) {
        Ok(h) => h,
        Err(e) => return err_resp(StatusCode::SERVICE_UNAVAILABLE, e),
    };
    let notes_root = match notes::notes_root_writable(&state).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    state.sync.syncing.store(true, Ordering::Relaxed);
    let data_dir: PathBuf = state.config.data_dir.clone();
    let result = tokio::task::spawn_blocking(move || {
        let token = drive::ensure_access_token(http.as_ref(), &cfg, &data_dir)?;
        let api = drive::HttpDrive::new(http, token);
        engine::sync_with_options(&notes_root, &data_dir, &api, poll_only)
    })
    .await
    .map_err(|e| format!("sync task failed: {e}"))
    .and_then(|r| r);

    state.sync.syncing.store(false, Ordering::Relaxed);
    match result {
        Ok(summary) => {
            *state.sync.last_error.lock().unwrap_or_else(|p| p.into_inner()) = None;
            if !summary.unchanged {
                *state.sync.last_summary.lock().unwrap_or_else(|p| p.into_inner()) = Some(summary.clone());
                applog::info(
                    "sync",
                    &format!(
                        "sync ok: +{} up, +{} down, {} conflicts",
                        summary.uploaded, summary.downloaded, summary.conflicts
                    ),
                );
            }
            Json(serde_json::json!({ "ok": true, "summary": summary })).into_response()
        }
        Err(e) => {
            *state.sync.last_error.lock().unwrap_or_else(|p| p.into_inner()) = Some(e.clone());
            applog::warn("sync", &format!("sync failed: {e}"));
            err_resp(StatusCode::BAD_GATEWAY, e)
        }
    }
}

pub async fn disconnect(State(state): State<Arc<AppState>>) -> Response {
    let _guard = state.sync.lock.lock().await;
    drive::clear_auth(&state.config.data_dir);
    let _ = std::fs::remove_file(state.config.data_dir.join(engine::SYNC_STATE_FILE));
    *state.sync.last_error.lock().unwrap_or_else(|p| p.into_inner()) = None;
    *state.sync.last_summary.lock().unwrap_or_else(|p| p.into_inner()) = None;
    applog::info("sync", "disconnected from Google Drive");
    Json(serde_json::json!({ "ok": true })).into_response()
}
