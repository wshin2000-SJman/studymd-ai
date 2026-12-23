// Windows release builds open no console window: the app runs in the background
// and stops by itself a few minutes after its window is closed.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod applog;
mod audio;
mod config;
mod diag;
mod i18n;
mod launch;
mod links;
mod plugins;
mod llm;
mod history;
mod drafts;
mod trash;
mod notes;
mod presence;
mod uistate;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

#[cfg(windows)]
use crate::config::no_console_window;
use crate::config::{atomic_write_bytes, cleanup_stale_temp_files, cleanup_stale_temp_files_tree, ConfigManager};
use crate::notes::StatsCache;

const CSP_HEADER: &str = "default-src 'self'; \
    script-src 'self' 'wasm-unsafe-eval'; \
    style-src 'self' 'unsafe-inline'; \
    font-src 'self' data:; \
    img-src 'self' data: blob:; \
    media-src 'self' blob:; \
    connect-src 'self'; \
    object-src 'none'; \
    base-uri 'self'; \
    form-action 'self'; \
    frame-ancestors 'none';";

/// Notes are limited to 5 MB and images to 10 MB in the handlers; this caps any request body.
const MAX_BODY_BYTES: usize = 12 * 1024 * 1024;
const ENGINE_NAME: &str = "rust-standalone";

const RELAUNCH_PAGE: &str = r#"<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>My Tiny Library</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f0e4;color:#3b3127;font-family:"Pretendard","Apple SD Gothic Neo","Malgun Gothic",system-ui,sans-serif}
main{max-width:30rem;padding:2rem;text-align:center;line-height:1.7}
h1{font-size:1.35rem;margin:0 0 .75rem}
p{margin:0;color:#5c4f42}
</style>
</head>
<body>
<main>
<h1>앱 아이콘으로 다시 열어 주세요</h1>
<p>보안을 위해 My Tiny Library는 앱 아이콘(또는 실행 파일)으로 열었을 때만 화면을 보여 줍니다. 이 창을 닫고 앱 아이콘을 다시 눌러 주세요.</p>
<h1 style="margin-top:2rem">Please reopen the app from its icon</h1>
<p>For security, My Tiny Library only shows its screen when it is opened from the app icon (or the executable). Close this window and click the app icon again.</p>
</main>
</body>
</html>
"#;

/// A launch link (`/?launch=…`) that was already used or is older than 120 s.
const EXPIRED_LINK_PAGE: &str = r#"<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>My Tiny Library</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f0e4;color:#3b3127;font-family:"Pretendard","Apple SD Gothic Neo","Malgun Gothic",system-ui,sans-serif}
main{max-width:30rem;padding:2rem;text-align:center;line-height:1.7}
h1{font-size:1.35rem;margin:0 0 .75rem}
p{margin:0;color:#5c4f42}
</style>
</head>
<body>
<main>
<h1>이 링크는 더 이상 쓸 수 없습니다</h1>
<p>이 링크는 이미 쓰였거나 만료되었습니다. 앱을 다시 실행해 주세요. 보안을 위해 앱을 여는 링크는 한 번만, 2분 안에만 쓸 수 있습니다.</p>
<h1 style="margin-top:2rem">This link no longer works</h1>
<p>This link was already used or has expired. Please start the app again. For security, the link that opens the app works only once, within two minutes.</p>
<p style="margin-top:2rem"><a href="/" style="display:inline-block;padding:.6rem 1.2rem;border-radius:.5rem;background:#3b3127;color:#f6f0e4;text-decoration:none">앱으로 돌아가기 / Back to the app</a></p>
<p style="margin-top:.75rem;font-size:.9rem">이 창에서 앱을 쓰던 중이었다면 이 단추로 돌아갈 수 있습니다. 안 되면 앱을 다시 실행해 주세요. / If this window was already showing the app, this button takes you back. If it does not, start the app again.</p>
</main>
</body>
</html>
"#;

pub struct AppState {
    pub config: ConfigManager,
    pub stats_cache: Arc<StatsCache>,
    pub links_cache: Arc<links::LinksCache>,
    pub http_client: reqwest::Client,
    /// API token: sent in `X-StudyMD-Token`, handed out only by `/api/session`.
    pub session_token: String,
    /// Value of the HttpOnly session cookie (not the API token; SEC-L3).
    pub cookie_secret: String,
    /// Long-lived secret in `instance.json`, only for the second-start check (`launch.rs`).
    /// Never put in a URL or on a command line.
    pub instance_secret: String,
    /// One-time launch codes for `/?launch=` (120 s, once).
    pub launch_codes: launch::OneTimeCodes,
    /// Server challenges for the second-start check (10 s, once).
    pub instance_challenges: launch::OneTimeCodes,
    /// At most `CHALLENGES_PER_SECOND` challenges a second.
    pub challenge_rate: launch::RateLimit,
    /// The "did not prove the instance secret" warning: at most once a minute, with a count.
    pub bad_proof_log: launch::LogThrottle,
    /// `MTL_DEV=1` in a debug build: no cookie required (Vite dev server on another port).
    pub dev_mode: bool,
    pub port: u16,
    pub sse_semaphore: Arc<Semaphore>,
    pub started: Instant,
    /// Seconds since `started` when the app window last checked in.
    pub last_seen_secs: AtomicU64,
    pub had_client: AtomicBool,
    /// Open presence connections (`presence.rs`): while any is open the server never idles out.
    pub presence_open: AtomicUsize,
    /// Serializes `PUT /api/settings` (load -> validate -> save) so overlapping updates cannot lose each other.
    pub settings_lock: tokio::sync::Mutex<()>,
    /// Catalog and package downloads (https only; fails when no data arrives for 30 s).
    pub plugin_client: reqwest::Client,
    /// Serializes plugin install / enable / remove.
    pub plugin_lock: tokio::sync::Mutex<()>,
}

impl AppState {
    fn touch(&self) {
        self.last_seen_secs
            .store(self.started.elapsed().as_secs(), Ordering::Relaxed);
    }
}

/// Stops the server once no window has been there for the idle limit (`presence.rs`).
fn spawn_idle_watchdog(state: Arc<AppState>, limits: presence::IdleLimits) {
    tokio::spawn(async move {
        let mut last_tick = Instant::now();
        loop {
            tokio::time::sleep(limits.check_every).await;
            let now = Instant::now();
            // A long gap means the computer was asleep: don't count that as idle time.
            // An open presence connection means a window is there, asleep or not.
            if now.duration_since(last_tick) > limits.check_every * 4 || presence::open_count(&state) > 0 {
                state.touch();
            }
            last_tick = now;
            let seen = Duration::from_secs(state.last_seen_secs.load(Ordering::Relaxed));
            let idle = state.started.elapsed().saturating_sub(seen);
            if presence::should_exit(idle, presence::open_count(&state), state.had_client.load(Ordering::Relaxed), limits) {
                println!("{}", both!("창이 닫혀 있어 My Tiny Library를 종료합니다.", "The window is closed, so My Tiny Library is exiting."));
                applog::info("app", "the window is closed: exiting");
                std::process::exit(0);
            }
        }
    });
}

use crate::launch::{ct_eq, InstanceInfo};

fn generate_token() -> String {
    launch::random_hex(32)
}

/// Splits a Host header into (lowercase host, port). Handles `[::1]:8000`.
pub(crate) fn parse_host_header(host: &str) -> Option<(String, Option<u16>)> {
    let h = host.trim();
    if h.is_empty() {
        return None;
    }
    if let Some(rest) = h.strip_prefix('[') {
        let (addr, after) = rest.split_once(']')?;
        let port = if after.is_empty() {
            None
        } else {
            Some(after.strip_prefix(':')?.parse().ok()?)
        };
        return Some((addr.to_ascii_lowercase(), port));
    }
    match h.rsplit_once(':') {
        Some((name, p)) => {
            if name.is_empty() || name.contains(':') {
                return None; // bare IPv6 without brackets is not a valid Host header
            }
            Some((name.to_ascii_lowercase(), Some(p.parse().ok()?)))
        }
        None => Some((h.to_ascii_lowercase(), None)),
    }
}

fn is_loopback_name(h: &str) -> bool {
    matches!(h, "127.0.0.1" | "localhost" | "::1")
}

pub(crate) fn is_allowed_host(host: &str) -> bool {
    matches!(parse_host_header(host), Some((h, _)) if is_loopback_name(&h))
}

/// Origin must be this app (loopback host and the same port). With `port` None (dev mode) only the
/// Vite dev server origins `http://localhost:5173` / `http://127.0.0.1:5173` are allowed.
pub(crate) fn is_allowed_origin(origin: &str, port: Option<u16>) -> bool {
    let Ok(u) = url::Url::parse(origin) else {
        return false;
    };
    if u.scheme() != "http" {
        return false;
    }
    if port.is_none() {
        // Dev mode (Vite dev server): only its own origin, not any localhost port.
        return matches!(origin, "http://localhost:5173" | "http://127.0.0.1:5173");
    }
    let host_ok = match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    host_ok && port.map_or(true, |p| u.port_or_known_default() == Some(p))
}

fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .find(|(k, _)| k.trim() == name)
        .map(|(_, v)| v.trim())
}

fn has_valid_cookie(state: &AppState, headers: &HeaderMap) -> bool {
    cookie_value(headers, &launch::cookie_name(state.port))
        .map(|v| ct_eq(v.as_bytes(), state.cookie_secret.as_bytes()))
        .unwrap_or(false)
}

/// The cookie only counts for requests from this app's own pages (or direct navigation),
/// not from other local sites that share the same host name on a different port.
fn cookie_context_ok(headers: &HeaderMap) -> bool {
    match headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        None => true,
        Some(v) => v.eq_ignore_ascii_case("same-origin") || v.eq_ignore_ascii_case("none"),
    }
}

fn request_host(req: &Request) -> Option<String> {
    req.headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .or_else(|| req.uri().authority().map(|a| a.as_str().to_string()))
}

async fn security_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();

    // Missing Host is rejected too (DNS-rebinding guard).
    if !request_host(&req).map(|h| is_allowed_host(&h)).unwrap_or(false) {
        return (StatusCode::BAD_REQUEST, "Invalid Host header").into_response();
    }

    if path.starts_with("/api/") && method != Method::OPTIONS {
        if let Some(sfs) = req
            .headers()
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
        {
            if sfs.eq_ignore_ascii_case("cross-site") {
                return (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({ "detail": "Cross-site API access is blocked." })),
                )
                    .into_response();
            }
        }

        // The instance routes check their own HMAC proof (`launch.rs`).
        let is_public = path == "/api/health"
            || path == "/api/session"
            || path == "/api/instance/challenge"
            || path == "/api/instance/open";
        // Also plugin files: a module import() cannot send the token header.
        let is_asset_get = method == Method::GET
            && (path.starts_with("/api/notes/assets/") || path.starts_with("/api/plugins/files/"));
        if !is_public {
            let headers = req.headers();
            let header_ok = headers
                .get("x-studymd-token")
                .and_then(|v| v.to_str().ok())
                .map(|t| ct_eq(t.as_bytes(), state.session_token.as_bytes()))
                .unwrap_or(false);
            // The cookie is not API auth (SEC-L3): only for files the page loads by URL
            // (`<img>`, module `import()`), which cannot send the token header.
            let cookie_ok =
                is_asset_get && cookie_context_ok(headers) && has_valid_cookie(&state, headers);
            let dev_asset = state.dev_mode && is_asset_get;
            if !(header_ok || cookie_ok || dev_asset) {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(serde_json::json!({ "detail": crate::tr!("유효한 세션 토큰이 필요합니다.", "A valid session token is required.") })),
                )
                    .into_response();
            }
        }
    }

    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers
        .entry("X-Content-Type-Options")
        .or_insert(HeaderValue::from_static("nosniff"));
    headers
        .entry("X-Frame-Options")
        .or_insert(HeaderValue::from_static("DENY"));
    headers
        .entry("Referrer-Policy")
        .or_insert(HeaderValue::from_static("no-referrer"));
    headers
        .entry("Content-Security-Policy")
        .or_insert(HeaderValue::from_static(CSP_HEADER));
    if path.starts_with("/assets/") {
        headers
            .entry(header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("public, max-age=31536000, immutable"));
    } else {
        // Files without a version hash in their name (icons, manifest): always revalidate, so a
        // copy cached from another version or another program on this port is never reused.
        headers
            .entry(header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("no-cache"));
    }
    resp
}

async fn health(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    // The app page checks in with this header; other callers (e.g. a second launch
    // probing whether we're alive) only keep an already-connected app alive.
    if headers.contains_key("x-mtl-heartbeat") {
        state.had_client.store(true, Ordering::Relaxed);
    }
    state.touch();
    let settings = state.config.load();
    Json(serde_json::json!({
        "status": "ok",
        "provider": settings.provider,
        "model": settings.model,
        "engine": ENGINE_NAME
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
struct SessionRequest {
    #[serde(default)]
    code: String,
}

/// `POST /api/session {code}`: the page served for a launch link trades the one-time launch code
/// for the API token (kept by the page in sessionStorage, per tab) and the cookie that lets
/// `<img>`/plugin `import()` load files. The cookie alone never gives out the token (SEC-L3):
/// a local program that sees the cookie cannot turn it into API access.
async fn post_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Json<SessionRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let sfs = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let origin_port = if state.dev_mode { None } else { Some(state.port) };
    if !sfs.eq_ignore_ascii_case("same-origin") && !is_allowed_origin(origin, origin_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "detail": crate::tr!("허용되지 않은 출처의 세션 요청입니다.", "Session request from a disallowed origin.") })),
        )
            .into_response();
    }
    let token = || {
        (
            [(header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({ "token": state.session_token })),
        )
    };
    // Debug builds with MTL_DEV=1 only: the Vite dev server page has no launch link.
    if state.dev_mode {
        return token().into_response();
    }
    let code = body.map(|Json(b)| b.code).unwrap_or_default();
    if code.is_empty() || !state.launch_codes.take(&code) {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({ "detail": crate::tr!("앱 아이콘으로 다시 열어 주세요.", "Please reopen the app from its icon.") })),
        )
            .into_response();
    }
    let cookie = format!(
        "{}={}; HttpOnly; SameSite=Strict; Path=/",
        launch::cookie_name(state.port),
        state.cookie_secret
    );
    let (cache, json) = token();
    ([(header::SET_COOKIE, cookie)], cache, json).into_response()
}

/// Content-Type for the embedded frontend files (the set of extensions Vite emits).
fn content_type_for(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "html" => "text/html; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "ttf" => "font/ttf",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "onnx" | "bin" => "application/octet-stream",
        _ => "application/octet-stream",
    }
}

fn gzip_required() -> Response {
    (
        StatusCode::NOT_ACCEPTABLE,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::VARY, "Accept-Encoding"),
        ],
        "This app needs a browser that accepts gzip.",
    )
        .into_response()
}

fn relaunch_page() -> Response {
    (
        StatusCode::FORBIDDEN,
        [(header::CACHE_CONTROL, "no-store")],
        Html(RELAUNCH_PAGE),
    )
        .into_response()
}

fn expired_link_page() -> Response {
    (
        StatusCode::FORBIDDEN,
        [(header::CACHE_CONTROL, "no-store")],
        Html(EXPIRED_LINK_PAGE),
    )
        .into_response()
}

/// Second start, step 1: a fresh server challenge (works once, within 10 s; at most 10 a second).
async fn instance_challenge(State(state): State<Arc<AppState>>) -> Response {
    // A loop minting challenges could push out a real second start's challenge.
    if !state.challenge_rate.allow() {
        return (StatusCode::TOO_MANY_REQUESTS, [(header::CACHE_CONTROL, "no-store")]).into_response();
    }
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({ "challenge": state.instance_challenges.mint() })),
    )
        .into_response()
}

/// Second start, step 2: if the caller proved it knows the instance secret, prove it back and
/// hand out a fresh launch code (`launch::ask_running_instance` is the other side).
async fn instance_open(
    State(state): State<Arc<AppState>>,
    body: Result<Json<launch::OpenRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let refused = || {
        (
            StatusCode::FORBIDDEN,
            [(header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({ "detail": "instance check failed" })),
        )
            .into_response()
    };
    let Ok(Json(req)) = body else {
        return refused();
    };
    // Take the challenge first, so a wrong guess also uses it up.
    if !state.instance_challenges.take(&req.challenge) {
        return refused();
    }
    if req.client_challenge.is_empty() || req.client_challenge.len() > 128 {
        return refused();
    }
    let expected =
        launch::client_proof(&state.instance_secret, state.port, &req.challenge, &req.client_challenge);
    if !ct_eq(req.proof.as_bytes(), expected.as_bytes()) {
        if let Some(n) = state.bad_proof_log.note() {
            applog::warn(
                "app",
                &format!("{n} second start(s) did not prove they know the instance secret (logged at most once a minute)"),
            );
        }
        return refused();
    }
    let code = state.launch_codes.mint();
    applog::register_one_time_secret(&code);
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(launch::OpenAnswer {
            proof: launch::server_proof(&state.instance_secret, state.port, &req.challenge, &req.client_challenge),
            code,
        }),
    )
        .into_response()
}

fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query?.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

async fn serve_spa(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw_path = req.uri().path().trim_start_matches('/');
    if raw_path == "api" || raw_path.starts_with("api/") {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "detail": crate::tr!("없는 API 주소입니다.", "No such API endpoint.") })),
        )
            .into_response();
    }
    let accepts_gzip = req
        .headers()
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.contains("gzip"))
        .unwrap_or(false);

    // Where a tab without its own token is sent (frontend `api/session.ts`).
    if raw_path == "relaunch" {
        return relaunch_page();
    }
    if !raw_path.is_empty() && raw_path != "index.html" {
        if raw_path.contains('\\') || raw_path.contains("..") || raw_path.contains('\0') {
            return (StatusCode::BAD_REQUEST, "Invalid path").into_response();
        }
        if let Some(asset) = get_asset(raw_path) {
            let mime = content_type_for(raw_path);
            if asset.gzipped {
                if !accepts_gzip {
                    return gzip_required();
                }
                return (
                    [
                        (header::CONTENT_TYPE, mime),
                        (header::CONTENT_ENCODING, "gzip"),
                        (header::VARY, "Accept-Encoding"),
                    ],
                    asset.bytes,
                )
                    .into_response();
            }
            return ([(header::CONTENT_TYPE, mime)], asset.bytes).into_response();
        }
    }

    // Launch link from the app icon: serve the page, which trades the one-time code itself at
    // `POST /api/session` (so the token never depends on the cookie). Looking does not use the
    // code up; a used or expired code shows the "already used or expired" page.
    let launch_code = query_param(req.uri().query(), "launch");
    if let Some(code) = &launch_code {
        if !state.launch_codes.is_waiting(code) {
            return expired_link_page();
        }
    } else if !state.dev_mode && !has_valid_cookie(&state, req.headers()) {
        return relaunch_page();
    }

    let Some(index_asset) = get_asset("index.html") else {
        return (StatusCode::NOT_FOUND, "Frontend bundle not found").into_response();
    };
    let mime = content_type_for("index.html");
    if index_asset.gzipped {
        if !accepts_gzip {
            return gzip_required();
        }
        return (
            [
                (header::CONTENT_TYPE, mime),
                (header::CONTENT_ENCODING, "gzip"),
                (header::CACHE_CONTROL, "no-store"),
                (header::VARY, "Accept-Encoding"),
            ],
            index_asset.bytes,
        )
            .into_response();
    }
    (
        [(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "no-store")],
        index_asset.bytes,
    )
        .into_response()
}

fn read_instance(path: &Path) -> Option<InstanceInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// Ports to try, in order: the home port (the first one this app used), the last used one, then
/// 8000-8015. The page's address, and so its saved browser data, stays the same whenever the
/// home port is free; a start elsewhere goes back home next time (S-M4).
fn port_candidates(home: Option<u16>, previous: Option<u16>) -> Vec<u16> {
    let mut out: Vec<u16> = Vec::new();
    for p in [home, previous].into_iter().flatten().chain(8000..=8015) {
        if p != 0 && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// The home port to remember: kept once set; otherwise the old file's port (an older version
/// had no home port), otherwise the port this start got.
fn home_port_for(previous: Option<&InstanceInfo>, bound: u16) -> u16 {
    previous
        .and_then(|p| p.home_port.or(Some(p.port)))
        .filter(|p| *p != 0)
        .unwrap_or(bound)
}

async fn bind_listener(home: Option<u16>, previous: Option<u16>) -> std::io::Result<TcpListener> {
    for port in port_candidates(home, previous) {
        if let Ok(l) = TcpListener::bind(("127.0.0.1", port)).await {
            return Ok(l);
        }
    }
    TcpListener::bind(("127.0.0.1", 0)).await
}

const STARTUP_ERROR_LOG: &str = "startup-error.log";

/// Writes the startup error into the first folder that accepts it (folders are never created).
fn write_startup_error_log(dirs: &[std::path::PathBuf], msg: &str) -> Option<std::path::PathBuf> {
    let text = format!(
        "{}\n{msg}\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    );
    dirs.iter()
        .map(|d| d.join(STARTUP_ERROR_LOG))
        .find(|p| std::fs::write(p, &text).is_ok())
}

const STARTUP_FAIL_HEAD: &str = "My Tiny Library를 시작하지 못했습니다.\nMy Tiny Library could not start.";

#[cfg(any(windows, test))]
fn startup_fail_dialog_text(detail: &str, log_path: Option<&Path>) -> String {
    let head = format!("{STARTUP_FAIL_HEAD}\n\n{detail}");
    match log_path {
        Some(p) => format!("{head}\n\n기록 파일 / Log file: {}", p.display()),
        None => head,
    }
}

#[cfg(windows)]
fn show_startup_error_dialog(text: &str) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            text: *const u16,
            caption: *const u16,
            u_type: u32,
        ) -> i32;
    }

    const MB_OK: u32 = 0x0000_0000;
    const MB_ICONERROR: u32 = 0x0000_0010;
    const MB_SETFOREGROUND: u32 = 0x0001_0000;

    let wide_text: Vec<u16> = OsStr::new(text)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let wide_caption: Vec<u16> = OsStr::new("My Tiny Library")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide_text.as_ptr(),
            wide_caption.as_ptr(),
            MB_OK | MB_ICONERROR | MB_SETFOREGROUND,
        );
    }
}

/// The Windows app has no console, so a startup failure would otherwise vanish without a trace:
/// report it on stderr and in `startup-error.log` (data folder, else next to the app, the current
/// folder or the temp folder), then exit 1.
fn startup_fail(data_dir: Option<&Path>, detail: &str) -> ! {
    let msg = format!("{STARTUP_FAIL_HEAD}\n\n{detail}");
    eprintln!("{msg}");
    applog::error("app", &format!("could not start: {detail}"));
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let dirs: Vec<std::path::PathBuf> = data_dir
        .map(Path::to_path_buf)
        .into_iter()
        .chain(exe_dir)
        .chain(std::env::current_dir().ok())
        .chain(std::iter::once(std::env::temp_dir()))
        .collect();
    let log_path = write_startup_error_log(&dirs, &msg);
    if let Some(p) = &log_path {
        eprintln!("{}", both!("오류 내용을 저장했습니다: {}", "Error details saved to: {}", p.display()));
    }
    #[cfg(windows)]
    show_startup_error_dialog(&startup_fail_dialog_text(detail, log_path.as_deref()));
    std::process::exit(1);
}

/// `--no-browser`: the address to open by hand. It works once and within 120 s; starting the app
/// again (also with `--no-browser`) prints a fresh one.
fn print_launch_url(launch_url: &str) {
    println!("  브라우저에서 이 주소로 여세요 / Open this address in your browser: {launch_url}");
    println!("  (2분 안에 한 번만 쓸 수 있습니다. 새 주소가 필요하면 앱을 다시 실행하세요. / Works once, within two minutes. Start the app again for a new one.)");
}

fn launch_app_window(url: &str) {
    #[cfg(windows)]
    {
        let app_arg = format!("--app={url}");
        let candidates = [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ];
        for browser in candidates {
            if std::path::Path::new(browser).exists() {
                if no_console_window(&mut Command::new(browser))
                    .arg(&app_arg)
                    .spawn()
                    .is_ok()
                {
                    return;
                }
            }
        }
        let _ = no_console_window(&mut Command::new("cmd"))
            .args(["/C", "start", "", url])
            .spawn();
    }

    #[cfg(target_os = "macos")]
    {
        let app_arg = format!("--app={url}");
        let candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ];
        for browser in candidates {
            if std::path::Path::new(browser).exists() {
                if Command::new(browser).arg(&app_arg).spawn().is_ok() {
                    return;
                }
            }
        }
        let _ = Command::new("open").arg(url).spawn();
    }

    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

/// All routes behind the security middleware (Host, cross-site and token checks, CSP).
/// Leftover temp files and the `.history` size check (see where it is scheduled in `main`).
fn housekeeping(state: &AppState) {
    let hour = Duration::from_secs(60 * 60);
    let notes_root = std::path::PathBuf::from(&state.config.load().notes_dir);
    cleanup_stale_temp_files_tree(&notes_root, hour, 24);
    cleanup_stale_temp_files(&state.config.data_dir, hour);
    drafts::cleanup(&state.config.data_dir);
    let pruned = history::prune_all(&notes_root);
    if pruned > 0 {
        applog::info("history", &format!("removed {pruned} old earlier versions"));
    }
}

fn build_app(state: Arc<AppState>) -> Router {
    let router = Router::new();
    // Debug builds only: lets the browser check see a panic reach the log.
    #[cfg(debug_assertions)]
    let router = router.route("/api/debug/panic", post(diag::debug_panic));
    router
        .route("/api/health", get(health))
        .route(
            "/api/client-log",
            post(diag::client_log).layer(DefaultBodyLimit::max(diag::CLIENT_LOG_MAX_BODY)),
        )
        .route("/api/diagnostics", get(diag::diagnostics))
        .route("/api/session", post(post_session))
        .route("/api/instance/challenge", get(instance_challenge))
        .route("/api/instance/open", post(instance_open))
        .route("/api/presence", get(presence::presence))
        .route("/api/ui-state", get(uistate::get_ui_state).put(uistate::put_ui_state))
        .route("/api/settings", get(llm::read_settings).put(llm::update_settings))
        .route("/api/models/fetch", post(llm::fetch_live_models))
        .route("/api/audio/transcribe", post(audio::transcribe))
        .route("/api/audio/speak", post(audio::speak))
        .route("/api/chat/stream", post(llm::chat_stream))
        .route("/api/chat/followup/stream", post(llm::followup_stream))
        .route("/api/plugins", get(plugins::list_plugins))
        .route("/api/plugins/catalog", post(plugins::get_catalog))
        .route("/api/plugins/install", post(plugins::install))
        .route("/api/plugins/files/:id/*path", get(plugins::serve_file))
        .route("/api/plugins/:id", delete(plugins::remove_route))
        .route("/api/plugins/:id/enabled", post(plugins::set_enabled_route))
        .route("/api/plugins/:id/config", get(plugins::get_config).put(plugins::put_config))
        .route("/api/notes", get(notes::list_notes).post(notes::create_note))
        .route("/api/notes/stats", get(notes::get_library_stats))
        .route("/api/notes/links", get(links::get_note_links))
        .route("/api/notes/search", get(notes::search_notes))
        .route("/api/notes/folders", get(notes::list_folders).post(notes::create_folder).delete(notes::delete_folder))
        .route("/api/notes/assets", post(notes::upload_asset))
        .route("/api/notes/assets/:filename", get(notes::get_asset))
        .route("/api/history", get(notes::list_history))
        .route("/api/history/version", get(notes::read_version))
        .route("/api/history/snapshot", post(notes::snapshot_note))
        .route("/api/history/restore", post(notes::restore_version))
        .route("/api/drafts", get(drafts::list_drafts).put(drafts::put_draft).delete(drafts::delete_draft))
        .route("/api/drafts/item", get(drafts::get_draft))
        .route("/api/trash", get(trash::list_trash))
        .route("/api/trash/restore", post(trash::restore_item))
        .route("/api/trash/delete", post(trash::delete_item))
        .route("/api/trash/empty", post(trash::empty_trash))
        .route("/api/notes-folder/recreate", post(notes::recreate_notes_folder))
        // A note's path goes in `?path=`, never in the route (S-M2).
        .route(
            "/api/note",
            get(notes::read_note).put(notes::update_note).patch(notes::rename_note).delete(notes::delete_note),
        )
        .fallback(serve_spa)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            security_middleware,
        ))
        .with_state(state)
        // Outermost: errors from the security middleware are translated too.
        .layer(middleware::from_fn(i18n::lang_middleware))
}

#[tokio::main]
async fn main() {
    // First, so a panic anywhere (also while starting) is written to the log.
    applog::install_panic_hook();
    let no_browser = std::env::args().any(|a| a == "--no-browser");
    let dev_env = std::env::var("MTL_DEV").ok();
    // SEC-L4: only debug builds honour MTL_DEV (it turns off the cookie check).
    let dev_mode = launch::dev_mode_from_env(dev_env.as_deref(), cfg!(debug_assertions));
    // Blocking file work (and on Windows icacls) stays off the async runtime.
    let config = tokio::task::spawn_blocking(|| {
        let config = ConfigManager::new();
        // settings.json may be briefly locked (antivirus, cloud sync): try a few times
        // before running on defaults.
        for attempt in 0..5 {
            if config.try_load().is_ok() {
                break;
            }
            if attempt < 4 {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        config
    })
    .await
    .unwrap_or_else(|e| startup_fail(None, &both!("설정을 준비하지 못했습니다: {e}", "Could not prepare settings: {e}")));
    if !config.data_dir.is_dir() {
        startup_fail(
            None,
            &both!(
                "데이터 폴더를 만들지 못했습니다: {}",
                "Could not create the data folder: {}",
                config.data_dir.display()
            ),
        );
    }
    let data_dir = config.data_dir.clone();
    applog::init(&data_dir);

    if dev_env.as_deref().map(str::trim) == Some("1") && !dev_mode {
        applog::warn("app", "MTL_DEV=1 is ignored: this is a release build");
    }

    // Single instance: if an earlier copy is still running, ask it for a fresh launch code and
    // open its window. Both sides first prove they know the secret in instance.json (SEC-L2), so a
    // program squatting on the port is never trusted.
    let instance_path = config.data_dir.join("instance.json");
    let previous = read_instance(&instance_path);
    if let Some(prev) = &previous {
        match launch::ask_running_instance(prev.port, &prev.instance_secret).await {
            Ok(code) => {
                applog::register_one_time_secret(&code);
                applog::info("app", &format!("already running on port {}: opening its window", prev.port));
                println!(
                    "{}",
                    both!(
                        "My Tiny Library가 이미 실행 중입니다 (http://127.0.0.1:{}). 기존 창을 엽니다.",
                        "My Tiny Library is already running (http://127.0.0.1:{}). Opening the existing window.",
                        prev.port
                    )
                );
                let launch_url = format!("http://127.0.0.1:{}/?launch={code}", prev.port);
                if no_browser {
                    print_launch_url(&launch_url);
                } else {
                    launch_app_window(&launch_url);
                }
                return;
            }
            Err(launch::CheckFailed::NotRunning) => {}
            Err(launch::CheckFailed::NotProven(why)) => {
                // An older version still running, or another program on that port: start a new
                // copy (on another port if that one is taken) instead of trusting it.
                applog::warn(
                    "app",
                    &format!("port {} did not pass the instance check ({why}): starting a new copy", prev.port),
                );
            }
        }
    }

    let listener = bind_listener(previous.as_ref().and_then(|p| p.home_port), previous.as_ref().map(|p| p.port))
        .await
        .unwrap_or_else(|e| {
            startup_fail(
                Some(&data_dir),
                &both!(
                    "로컬 포트를 열지 못했습니다(보안 프로그램이 막고 있을 수 있습니다): {e}",
                    "Could not open a local port (security software may be blocking it): {e}"
                ),
            )
        });
    let port = listener.local_addr().map(|a| a.port()).unwrap_or_else(|e| {
        startup_fail(Some(&data_dir), &both!("로컬 포트를 확인하지 못했습니다: {e}", "Could not read the local port: {e}"))
    });

    let instance_secret = generate_token();
    let session_token = generate_token();
    let cookie_secret = generate_token();
    // Never in the log, also not by accident (`applog::redact`).
    applog::register_secret(&instance_secret);
    applog::register_secret(&session_token);
    applog::register_secret(&cookie_secret);
    let info = InstanceInfo {
        port,
        instance_secret: instance_secret.clone(),
        home_port: Some(home_port_for(previous.as_ref(), port)),
    };
    match serde_json::to_vec_pretty(&info) {
        Ok(bytes) => {
            let path = instance_path.clone();
            let written =
                tokio::task::spawn_blocking(move || atomic_write_bytes(&path, &bytes, true)).await;
            match written {
                Ok(Ok(())) => {}
                Ok(Err(e)) => applog::warn("app", &format!("could not save the run-info file (instance.json): {e}")),
                Err(e) => applog::warn("app", &format!("saving the run-info file (instance.json) stalled: {e}")),
            }
        }
        Err(e) => applog::warn("app", &format!("could not create the run info: {e}")),
    }

    let http_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|e| {
            startup_fail(
                Some(&data_dir),
                &both!(
                    "인터넷 연결 준비(HTTP 클라이언트)에 실패했습니다: {e}",
                    "Could not set up the internet connection (HTTP client): {e}"
                ),
            )
        });

    let plugin_client = plugins::build_client().unwrap_or_else(|e| {
        startup_fail(
            Some(&data_dir),
            &both!(
                "인터넷 연결 준비(HTTP 클라이언트)에 실패했습니다: {e}",
                "Could not set up the internet connection (HTTP client): {e}"
            ),
        )
    });

    let state = Arc::new(AppState {
        config,
        stats_cache: Arc::new(RwLock::new(HashMap::new())),
        links_cache: Arc::new(RwLock::new(HashMap::new())),
        http_client,
        session_token,
        cookie_secret,
        instance_secret,
        launch_codes: launch::OneTimeCodes::new(launch::LAUNCH_CODE_TTL),
        instance_challenges: launch::OneTimeCodes::new(launch::CHALLENGE_TTL),
        challenge_rate: launch::RateLimit::new(launch::CHALLENGES_PER_SECOND, Duration::from_secs(1)),
        bad_proof_log: launch::LogThrottle::new(Duration::from_secs(60)),
        dev_mode,
        port,
        sse_semaphore: Arc::new(Semaphore::new(4)),
        started: Instant::now(),
        last_seen_secs: AtomicU64::new(0),
        had_client: AtomicBool::new(false),
        presence_open: AtomicUsize::new(0),
        settings_lock: tokio::sync::Mutex::new(()),
        plugin_client,
        plugin_lock: tokio::sync::Mutex::new(()),
    });
    // Without a console window there is nothing to close, so stop when the app window is gone.
    // Not with --no-browser or the dev server, where the user stops it by hand.
    let idle_test = std::env::var("MTL_IDLE_EXIT_SECS").ok();
    if let Some(limits) = presence::idle_limits(no_browser, dev_mode, idle_test.as_deref(), cfg!(debug_assertions)) {
        spawn_idle_watchdog(Arc::clone(&state), limits);
    }

    // Housekeeping at start and then every hour, in the background so a large or slow folder
    // never delays anything: leftover temp files from a crash or kill during a save (only the
    // app's own `.<name>.<u32>.tmp`, older than an hour, in every folder of the notes), and the
    // earlier-versions size check (`history::prune_all`).
    {
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut every_hour = tokio::time::interval(Duration::from_secs(60 * 60));
            loop {
                every_hour.tick().await;
                let state = Arc::clone(&state);
                let _ = tokio::task::spawn_blocking(move || housekeeping(&state)).await;
            }
        });
    }

    applog::info(
        "app",
        &format!(
            "started: My Tiny Library {} on {}/{}, portable={}, port={port}, dev_mode={dev_mode}, no_browser={no_browser}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
            state.config.portable,
        ),
    );
    // The first launch code, for the window this start opens (or prints with --no-browser).
    let launch_code = state.launch_codes.mint();
    applog::register_one_time_secret(&launch_code);
    let app = build_app(state);

    let url = format!("http://127.0.0.1:{port}");
    let launch_url = format!("{url}/?launch={launch_code}");
    println!("============================================");
    println!("  My Tiny Library (초경량 단독 실행 버전 / lightweight standalone)");
    println!("  주소 / Address: {url}");
    if no_browser {
        print_launch_url(&launch_url);
    }
    if dev_mode {
        println!("  [개발 모드 / Dev mode] MTL_DEV=1: 세션 쿠키 확인을 건너뜁니다. / Session cookie check is skipped.");
    }
    if no_browser || dev_mode {
        println!("  종료하려면 Ctrl+C를 누르세요. / Press Ctrl+C to quit.");
    } else {
        println!("  앱 창을 닫으면 몇 분 뒤 스스로 종료됩니다. / Closing the app window quits the server after a few minutes.");
    }
    println!("============================================");

    if !no_browser {
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            launch_app_window(&launch_url);
        });
    }

    if let Err(e) = axum::serve(listener, app).await {
        applog::error("app", &format!("server error: {e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_home_port_comes_first_and_stays() {
        assert_eq!(&port_candidates(Some(8000), Some(8001))[..3], &[8000, 8001, 8002]);
        assert_eq!(port_candidates(None, None)[0], 8000);
        assert_eq!(port_candidates(None, None).len(), 16);
        assert_eq!(&port_candidates(None, Some(8005))[..2], &[8005, 8000]);
        let old = InstanceInfo { port: 8000, instance_secret: String::new(), home_port: None };
        assert_eq!(home_port_for(Some(&old), 8001), 8000, "an older version's port becomes home");
        let moved = InstanceInfo { port: 8001, instance_secret: String::new(), home_port: Some(8000) };
        assert_eq!(home_port_for(Some(&moved), 8002), 8000, "home stays");
        assert_eq!(home_port_for(None, 8003), 8003, "first start");
        // v1.0.6's file (launch_secret, no instance_secret) still gives its port.
        let v106: InstanceInfo = serde_json::from_str(r#"{"port":8000,"launch_secret":"x"}"#).unwrap();
        assert_eq!(home_port_for(Some(&v106), 8001), 8000);
    }

    #[test]
    fn host_header_parsing() {
        assert_eq!(parse_host_header("127.0.0.1:8000"), Some(("127.0.0.1".into(), Some(8000))));
        assert_eq!(parse_host_header("LOCALHOST"), Some(("localhost".into(), None)));
        assert_eq!(parse_host_header("[::1]:8000"), Some(("::1".into(), Some(8000))));
        assert_eq!(parse_host_header("[::1]"), Some(("::1".into(), None)));
        assert_eq!(parse_host_header(""), None);
        assert_eq!(parse_host_header("::1"), None);
        assert_eq!(parse_host_header("[::1]x"), None);
        assert_eq!(parse_host_header("host:notaport"), None);

        assert!(is_allowed_host("127.0.0.1:8000"));
        assert!(is_allowed_host("localhost:8003"));
        assert!(is_allowed_host("[::1]:8000"));
        assert!(!is_allowed_host("evil.com"));
        assert!(!is_allowed_host("127.0.0.1.evil.com:8000"));
        assert!(!is_allowed_host("localhost.evil.com"));
        assert!(!is_allowed_host(""));
    }

    #[test]
    fn origin_check() {
        assert!(is_allowed_origin("http://127.0.0.1:8000", Some(8000)));
        assert!(is_allowed_origin("http://localhost:8000", Some(8000)));
        assert!(is_allowed_origin("http://[::1]:8000", Some(8000)));
        assert!(!is_allowed_origin("http://127.0.0.1:3000", Some(8000)));
        assert!(is_allowed_origin("http://localhost:5173", None));
        assert!(is_allowed_origin("http://127.0.0.1:5173", None));
        assert!(!is_allowed_origin("http://localhost:3000", None));
        assert!(!is_allowed_origin("http://127.0.0.1:8000", None));
        assert!(!is_allowed_origin("http://[::1]:5173", None));
        assert!(!is_allowed_origin("http://localhost.evil.com:5173", None));
        assert!(!is_allowed_origin("https://localhost:5173", None));
        assert!(!is_allowed_origin("https://evil.com", None));
        assert!(!is_allowed_origin("null", None));
    }

    #[test]
    fn content_types() {
        assert_eq!(content_type_for("assets/index-abc.js"), "text/javascript");
        assert_eq!(content_type_for("assets/index-abc.css"), "text/css");
        assert_eq!(content_type_for("index.html"), "text/html; charset=utf-8");
        assert_eq!(content_type_for("manifest.json"), "application/json");
        assert_eq!(content_type_for("icon-192.png"), "image/png");
        assert_eq!(content_type_for("favicon.ico"), "image/x-icon");
        assert_eq!(content_type_for("logo.svg"), "image/svg+xml");
        assert_eq!(content_type_for("assets/D2Coding.ttf"), "font/ttf");
        assert_eq!(content_type_for("assets/KaTeX_Main.woff2"), "font/woff2");
        assert_eq!(content_type_for("data.bin"), "application/octet-stream");
        assert_eq!(content_type_for("noext"), "application/octet-stream");
    }

    #[test]
    fn cookie_parsing_and_compare() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("a=1; mtl_session=abc ; b=2"));
        assert_eq!(cookie_value(&h, "mtl_session"), Some("abc"));
        assert_eq!(cookie_value(&h, "missing"), None);
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }

    #[test]
    fn launch_query_param() {
        assert_eq!(query_param(Some("launch=xyz&a=1"), "launch").as_deref(), Some("xyz"));
        assert_eq!(query_param(Some("a=1"), "launch"), None);
        assert_eq!(query_param(None, "launch"), None);
    }

    // ---- Router end-to-end (the same `build_app` main uses) ----

    use axum::body::Body;
    use tower::ServiceExt;

    const TOKEN: &str = "test-session-token";
    const SECRET: &str = "test-instance-secret";
    const COOKIE: &str = "test-cookie-value";

    struct TmpDir(std::path::PathBuf);
    impl TmpDir {
        fn new() -> Self {
            // Under target/ (not the OS temp dir): on macOS /var is rejected by the notes-dir policy.
            let p = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("test-tmp")
                .join(format!("main-{}", rand::random::<u64>()));
            std::fs::create_dir_all(&p).unwrap();
            TmpDir(p)
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(
                    self.0.join("data/settings.json"),
                    std::fs::Permissions::from_mode(0o600),
                );
            }
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn test_state(t: &TmpDir) -> Arc<AppState> {
        test_state_on(t, 8000)
    }

    fn test_state_on(t: &TmpDir, port: u16) -> Arc<AppState> {
        Arc::new(AppState {
            config: ConfigManager::for_test(&t.0),
            stats_cache: Arc::new(RwLock::new(HashMap::new())),
            links_cache: Arc::new(RwLock::new(HashMap::new())),
            http_client: reqwest::Client::new(),
            session_token: TOKEN.into(),
            cookie_secret: COOKIE.into(),
            instance_secret: SECRET.into(),
            launch_codes: launch::OneTimeCodes::new(launch::LAUNCH_CODE_TTL),
            instance_challenges: launch::OneTimeCodes::new(launch::CHALLENGE_TTL),
            challenge_rate: launch::RateLimit::new(launch::CHALLENGES_PER_SECOND, Duration::from_secs(1)),
            bad_proof_log: launch::LogThrottle::new(Duration::from_secs(60)),
            dev_mode: false,
            port,
            sse_semaphore: Arc::new(Semaphore::new(4)),
            started: Instant::now(),
            last_seen_secs: AtomicU64::new(0),
            had_client: AtomicBool::new(false),
            presence_open: AtomicUsize::new(0),
            settings_lock: tokio::sync::Mutex::new(()),
            plugin_client: plugins::build_client().unwrap(),
            plugin_lock: tokio::sync::Mutex::new(()),
        })
    }

    fn get(uri: &str) -> axum::http::request::Builder {
        axum::http::Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:8000")
    }

    async fn send(t: &TmpDir, req: axum::http::Request<Body>) -> Response {
        build_app(test_state(t)).oneshot(req).await.unwrap()
    }

    async fn body_json(resp: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn bad_host_is_rejected() {
        let t = TmpDir::new();
        let req = axum::http::Request::builder()
            .uri("/api/health")
            .header(header::HOST, "evil.com")
            .body(Body::empty())
            .unwrap();
        assert_eq!(send(&t, req).await.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn cross_site_api_call_is_forbidden_even_with_token() {
        let t = TmpDir::new();
        let req = get("/api/settings")
            .header("sec-fetch-site", "cross-site")
            .header("x-studymd-token", TOKEN)
            .body(Body::empty())
            .unwrap();
        assert_eq!(send(&t, req).await.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn api_without_token_is_unauthorized_and_with_token_ok() {
        let t = TmpDir::new();
        let req = get("/api/settings").body(Body::empty()).unwrap();
        assert_eq!(send(&t, req).await.status(), StatusCode::UNAUTHORIZED);
        // The session cookie only counts from this app's own pages.
        let req = get("/api/settings")
            .header(header::COOKIE, format!("mtl_session_8000={COOKIE}"))
            .header("sec-fetch-site", "same-site")
            .body(Body::empty())
            .unwrap();
        assert_eq!(send(&t, req).await.status(), StatusCode::UNAUTHORIZED);
        let req = get("/api/settings")
            .header("x-studymd-token", TOKEN)
            .body(Body::empty())
            .unwrap();
        assert_eq!(send(&t, req).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn health_is_public() {
        let t = TmpDir::new();
        let resp = send(&t, get("/api/health").body(Body::empty()).unwrap()).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()["x-frame-options"], "DENY");
        assert_eq!(body_json(resp).await["engine"], ENGINE_NAME);
    }

    async fn send_to(state: &Arc<AppState>, req: axum::http::Request<Body>) -> Response {
        build_app(Arc::clone(state)).oneshot(req).await.unwrap()
    }

    async fn body_string(resp: Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn session_post(code: &str, sfs: &str) -> axum::http::Request<Body> {
        axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/session")
            .header(header::HOST, "127.0.0.1:8000")
            .header(header::CONTENT_TYPE, "application/json")
            .header("sec-fetch-site", sfs.to_string())
            .body(Body::from(serde_json::json!({ "code": code }).to_string()))
            .unwrap()
    }

    #[tokio::test]
    async fn launch_link_serves_the_page_and_the_code_works_once() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let code = state.launch_codes.mint();
        let link = || get(&format!("/?launch={code}")).header(header::ACCEPT_ENCODING, "gzip").body(Body::empty()).unwrap();
        // The link serves the page (no cookie yet, nothing set) and does not use the code up.
        for _ in 0..2 {
            let resp = send_to(&state, link()).await;
            assert_eq!(resp.status(), StatusCode::OK);
            assert!(resp.headers().get(header::SET_COOKIE).is_none());
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        }
        // The page trades the code: token plus the file cookie.
        let resp = send_to(&state, session_post(&code, "same-origin")).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-store");
        let cookie = resp.headers()[header::SET_COOKIE].to_str().unwrap().to_string();
        assert_eq!(cookie, format!("mtl_session_8000={COOKIE}; HttpOnly; SameSite=Strict; Path=/"));
        assert!(!cookie.contains(TOKEN), "the cookie is not the API token");
        assert_eq!(body_json(resp).await["token"], TOKEN);

        // Used once: the code no longer trades, and the link shows the expired page.
        let resp = send_to(&state, session_post(&code, "same-origin")).await;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert!(resp.headers().get(header::SET_COOKIE).is_none());
        let resp = send_to(&state, link()).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(resp.headers().get(header::SET_COOKIE).is_none());
        let page = body_string(resp).await;
        assert!(page.contains("이 링크는 이미 쓰였거나 만료되었습니다. 앱을 다시 실행해 주세요."), "{page}");
        assert!(page.contains("This link was already used or has expired."), "{page}");
        assert!(page.contains(r#"<a href="/""#) && page.contains("앱으로 돌아가기 / Back to the app"), "{page}");

        for wrong in ["wrong", SECRET, TOKEN, COOKIE, ""] {
            let resp = send_to(&state, get(&format!("/?launch={wrong}")).body(Body::empty()).unwrap()).await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{wrong}");
            let resp = send_to(&state, session_post(wrong, "same-origin")).await;
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{wrong}");
            assert!(resp.headers().get(header::SET_COOKIE).is_none());
        }
    }

    #[tokio::test]
    async fn page_needs_the_cookie_of_this_port() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let page = |cookie: Option<String>| {
            let mut b = get("/");
            if let Some(c) = cookie {
                b = b.header(header::COOKIE, c);
            }
            b.header(header::ACCEPT_ENCODING, "gzip").body(Body::empty()).unwrap()
        };
        assert_eq!(send_to(&state, page(None)).await.status(), StatusCode::FORBIDDEN);
        // The old cookie (name without port, value = token) and another port's cookie do not count.
        assert_eq!(send_to(&state, page(Some(format!("mtl_session={TOKEN}")))).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(send_to(&state, page(Some(format!("mtl_session_8001={COOKIE}")))).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(send_to(&state, page(Some(format!("mtl_session_8000={TOKEN}")))).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(send_to(&state, page(Some(format!("mtl_session_8000={COOKIE}")))).await.status(), StatusCode::OK);
        // The "reopen the app" page for a tab without its own token, also with the cookie.
        let resp = send_to(&state, get("/relaunch").header(header::COOKIE, format!("mtl_session_8000={COOKIE}")).body(Body::empty()).unwrap()).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(body_string(resp).await.contains("앱 아이콘으로 다시 열어 주세요"));
    }

    #[tokio::test]
    async fn session_gives_the_token_only_for_a_launch_code_never_for_the_cookie() {
        let t = TmpDir::new();
        let state = test_state(&t);
        // The cookie alone (as a local program that saw it would replay it, with a forged
        // Origin): no token, by GET or POST.
        let with_cookie = |method: Method| {
            axum::http::Request::builder()
                .method(method)
                .uri("/api/session")
                .header(header::HOST, "127.0.0.1:8000")
                .header(header::ORIGIN, "http://127.0.0.1:8000")
                .header(header::COOKIE, format!("mtl_session_8000={COOKIE}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap()
        };
        assert_eq!(send_to(&state, with_cookie(Method::POST)).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(send_to(&state, with_cookie(Method::GET)).await.status(), StatusCode::METHOD_NOT_ALLOWED);
        // A valid code from another local site (same-site, other port) or cross-site: refused,
        // and the code is not used up by the refused try.
        let code = state.launch_codes.mint();
        assert_eq!(send_to(&state, session_post(&code, "same-site")).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(send_to(&state, session_post(&code, "cross-site")).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(send_to(&state, session_post(&code, "same-origin")).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn cookie_alone_is_not_api_auth_except_for_files() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let with_cookie = |uri: &str| {
            get(uri)
                .header(header::COOKIE, format!("mtl_session_8000={COOKIE}"))
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap()
        };
        assert_eq!(send_to(&state, with_cookie("/api/settings")).await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(send_to(&state, with_cookie("/api/notes")).await.status(), StatusCode::UNAUTHORIZED);
        // Images in notes and plugin modules are loaded by URL: the cookie lets them through
        // (then 404 here, because the file does not exist).
        let resp = send_to(&state, with_cookie("/api/notes/assets/missing.png")).await;
        assert_ne!(resp.status(), StatusCode::UNAUTHORIZED);
        let resp = send_to(&state, get("/api/notes/assets/missing.png").body(Body::empty()).unwrap()).await;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    fn open_req(challenge: &str, client_challenge: &str, proof: &str) -> axum::http::Request<Body> {
        let body = serde_json::json!({ "challenge": challenge, "client_challenge": client_challenge, "proof": proof });
        axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/instance/open")
            .header(header::HOST, "127.0.0.1:8000")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    async fn new_challenge(state: &Arc<AppState>) -> String {
        let resp = send_to(state, get("/api/instance/challenge").body(Body::empty()).unwrap()).await;
        assert_eq!(resp.status(), StatusCode::OK);
        body_json(resp).await["challenge"].as_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn instance_check_hands_out_a_launch_code_only_with_the_secret() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let s = new_challenge(&state).await;
        let c = "client-challenge-1";
        let resp = send_to(&state, open_req(&s, c, &launch::client_proof(SECRET, 8000, &s, c))).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let v = body_json(resp).await;
        assert_eq!(v["proof"], launch::server_proof(SECRET, 8000, &s, c));
        let code = v["code"].as_str().unwrap().to_string();
        let resp = send_to(&state, session_post(&code, "same-origin")).await;
        assert_eq!(resp.status(), StatusCode::OK, "the code opens the app once");
        assert_eq!(send_to(&state, session_post(&code, "same-origin")).await.status(), StatusCode::UNAUTHORIZED);
        // A proof made for another port does not count (the port is in the HMAC message).
        let s4 = new_challenge(&state).await;
        let resp = send_to(&state, open_req(&s4, c, &launch::client_proof(SECRET, 8001, &s4, c))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        // The same challenge does not work twice.
        let resp = send_to(&state, open_req(&s, c, &launch::client_proof(SECRET, 8000, &s, c))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        // A wrong secret, a made-up challenge, the server's own proof replayed: refused.
        let s2 = new_challenge(&state).await;
        let resp = send_to(&state, open_req(&s2, c, &launch::client_proof("other-secret", 8000, &s2, c))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp = send_to(&state, open_req(&s2, c, &launch::client_proof(SECRET, 8000, &s2, c))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "a wrong guess uses the challenge up");
        let made_up = "a".repeat(64);
        let resp = send_to(&state, open_req(&made_up, c, &launch::client_proof(SECRET, 8000, &made_up, c))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let s3 = new_challenge(&state).await;
        let resp = send_to(&state, open_req(&s3, c, &launch::server_proof(SECRET, 8000, &s3, c))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        // Not JSON: refused, not a 500.
        let bad = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/instance/open")
            .header(header::HOST, "127.0.0.1:8000")
            .body(Body::from("challenge=x"))
            .unwrap();
        assert_eq!(send_to(&state, bad).await.status(), StatusCode::FORBIDDEN);
    }

    /// Serves `router` on a free loopback port; returns the port.
    async fn serve_on_loopback(router: Router) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        serve_listener(listener, router);
        port
    }

    fn serve_listener(listener: TcpListener, router: Router) {
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
    }

    #[tokio::test]
    async fn challenges_are_rate_limited() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let mut statuses = Vec::new();
        for _ in 0..(launch::CHALLENGES_PER_SECOND + 1) {
            let resp = send_to(&state, get("/api/instance/challenge").body(Body::empty()).unwrap()).await;
            statuses.push(resp.status());
        }
        let ok = statuses.iter().filter(|s| **s == StatusCode::OK).count();
        assert!(ok <= launch::CHALLENGES_PER_SECOND as usize, "{statuses:?}");
        assert!(statuses.contains(&StatusCode::TOO_MANY_REQUESTS), "{statuses:?}");
    }

    #[tokio::test]
    async fn second_start_trusts_only_a_copy_that_knows_the_secret() {
        let t = TmpDir::new();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = test_state_on(&t, port);
        serve_listener(listener, build_app(Arc::clone(&state)));
        // The real copy: a fresh code that works once.
        let code = launch::ask_running_instance(port, SECRET).await.unwrap();
        assert!(state.launch_codes.take(&code));
        assert!(!state.launch_codes.take(&code));
        // A start whose instance.json has another secret is refused.
        assert!(matches!(
            launch::ask_running_instance(port, "not-the-secret").await,
            Err(launch::CheckFailed::NotProven(_))
        ));
        // instance.json from v1.0.6 (no instance secret): never trusted.
        assert!(matches!(launch::ask_running_instance(port, "").await, Err(launch::CheckFailed::NotProven(_))));

        // A squatter that copies the health answer and makes up a challenge and proof.
        let squatter = Router::new()
            .route("/api/health", axum::routing::get(|| async { Json(serde_json::json!({ "status": "ok", "engine": ENGINE_NAME })) }))
            .route("/api/instance/challenge", axum::routing::get(|| async { Json(serde_json::json!({ "challenge": "b".repeat(64) })) }))
            .route(
                "/api/instance/open",
                post(|| async { Json(serde_json::json!({ "proof": "c".repeat(64), "code": "d".repeat(64) })) }),
            );
        let sq = serve_on_loopback(squatter).await;
        assert!(matches!(launch::ask_running_instance(sq, SECRET).await, Err(launch::CheckFailed::NotProven(_))));

        // An older version (no instance routes: 401 before the route) is not trusted either.
        let old = Router::new().fallback(|| async { (StatusCode::UNAUTHORIZED, "token") });
        let old = serve_on_loopback(old).await;
        assert!(matches!(launch::ask_running_instance(old, SECRET).await, Err(launch::CheckFailed::NotProven(_))));

        // The right secret, but a copy that thinks it is on another port (a relay): refused.
        let t2 = TmpDir::new();
        let relay = serve_on_loopback(build_app(test_state_on(&t2, 8000))).await;
        assert!(matches!(launch::ask_running_instance(relay, SECRET).await, Err(launch::CheckFailed::NotProven(_))));

        // Nothing listening: the usual case after a restart.
        let closed = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            l.local_addr().unwrap().port()
        };
        assert_eq!(launch::ask_running_instance(closed, SECRET).await, Err(launch::CheckFailed::NotRunning));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn settings_update_refused_when_file_unreadable() {
        use std::os::unix::fs::PermissionsExt;
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        let file = t.0.join("data/settings.json");
        let original = b"{\"provider\":\"gemini\",\"model\":\"gemini/keep-me\"}";
        std::fs::write(&file, original).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(&file).is_ok() {
            eprintln!("skipped: running as root, the file stays readable");
            return;
        }
        let req = axum::http::Request::builder()
            .method(Method::PUT)
            .uri("/api/settings")
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", TOKEN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"model":"gemini/other"}"#))
            .unwrap();
        let resp = send(&t, req).await;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            body_json(resp).await["detail"],
            "설정 파일을 지금 읽을 수 없어 저장하지 않았습니다. 잠시 뒤 다시 시도해 주세요."
        );
        assert_eq!(std::fs::read(&file).unwrap(), original);
    }

    /// Windows: settings.json read once (cached), then locked by another program.
    /// Saving must answer 503 with the "try again" text and leave the file alone.
    #[cfg(windows)]
    #[tokio::test]
    async fn settings_update_while_file_locked_is_503() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        let file = t.0.join("data/settings.json");
        let original = b"{\"provider\":\"gemini\",\"model\":\"gemini/keep-me\"}";
        std::fs::write(&file, original).unwrap();
        let resp = send(&t, get("/api/settings").header("x-studymd-token", TOKEN).body(Body::empty()).unwrap()).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap();
        let req = axum::http::Request::builder()
            .method(Method::PUT)
            .uri("/api/settings")
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", TOKEN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"model":"gemini/other"}"#))
            .unwrap();
        let resp = send(&t, req).await;
        drop(lock);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body_json(resp).await["detail"], crate::config::settings_busy_msg());
        assert_eq!(std::fs::read(&file).unwrap(), original);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_note_refused_when_settings_unreadable() {
        use std::os::unix::fs::PermissionsExt;
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        let file = t.0.join("data/settings.json");
        let my_notes = t.0.join("my-notes");
        let original = format!(r#"{{"provider":"gemini","notes_dir":{}}}"#, serde_json::json!(my_notes.to_string_lossy()));
        std::fs::write(&file, &original).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(&file).is_ok() {
            eprintln!("skipped: running as root, the file stays readable");
            return;
        }
        let req = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/notes")
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", TOKEN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"name":"new-note","content":"hello"}"#))
            .unwrap();
        let resp = send(&t, req).await;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body_json(resp).await["detail"], crate::config::settings_busy_msg());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
        assert!(!t.0.join("notes/new-note.md").exists(), "nothing written to the default folder");
        assert!(!my_notes.join("new-note.md").exists());
    }

    #[tokio::test]
    async fn settings_reset_is_reported_once() {
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        std::fs::write(t.0.join("data/settings.json"), "{ not json").unwrap();
        let app = build_app(test_state(&t));
        let req = || get("/api/settings").header("x-studymd-token", TOKEN).body(Body::empty()).unwrap();
        let first = body_json(app.clone().oneshot(req()).await.unwrap()).await;
        let name = first["settings_reset_backup"].as_str().expect("backup name").to_string();
        assert!(name.starts_with("settings.json.bak-"), "{name}");
        assert!(t.0.join("data").join(&name).is_file());
        let second = body_json(app.oneshot(req()).await.unwrap()).await;
        assert!(second.get("settings_reset_backup").is_none(), "{second}");
    }

    // S-M3: a configured notes folder that disappeared is reported, never shown as an empty
    // library and never re-created.
    #[tokio::test]
    async fn missing_notes_folder_is_reported_and_not_recreated() {
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        let gone = t.0.join("usb-notes");
        std::fs::write(
            t.0.join("data/settings.json"),
            serde_json::json!({ "notes_dir": gone.to_string_lossy() }).to_string(),
        )
        .unwrap();
        let app = build_app(test_state(&t));
        let auth = |b: axum::http::request::Builder| b.header("x-studymd-token", TOKEN);

        let resp = app.clone().oneshot(auth(get("/api/notes")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_json(resp).await;
        assert_eq!(body["notes_folder"]["status"], "missing");
        assert!(body["detail"].as_str().unwrap().contains("노트는 지워지지 않았습니다"), "{body}");

        let req = auth(
            axum::http::Request::builder()
                .method(Method::POST)
                .uri("/api/notes")
                .header(header::HOST, "127.0.0.1:8000")
                .header(header::CONTENT_TYPE, "application/json"),
        )
        .body(Body::from(r#"{"name":"new"}"#))
        .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);

        let settings = body_json(app.clone().oneshot(auth(get("/api/settings")).body(Body::empty()).unwrap()).await.unwrap()).await;
        assert_eq!(settings["notes_folder"]["status"], "missing");
        assert_eq!(settings["notes_folder"]["path"], gone.to_string_lossy().as_ref());
        assert!(!gone.exists(), "the missing folder must not be re-created empty");

        // Plugged back in: everything works again.
        std::fs::create_dir_all(&gone).unwrap();
        std::fs::write(gone.join("a.md"), "x").unwrap();
        let resp = app.clone().oneshot(auth(get("/api/notes")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let settings = body_json(app.oneshot(auth(get("/api/settings")).body(Body::empty()).unwrap()).await.unwrap()).await;
        assert_eq!(settings["notes_folder"]["status"], "ok");
    }

    fn put_json(uri: &str, body: serde_json::Value) -> axum::http::Request<Body> {
        axum::http::Request::builder()
            .method(Method::PUT)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", TOKEN)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    // Fix round 1 (I-1): saving other settings (model, voice) while the configured notes folder
    // is missing never re-creates it; picking a folder does create it.
    #[tokio::test]
    async fn saving_other_settings_keeps_a_missing_notes_folder_missing() {
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        let gone = t.0.join("usb-notes");
        std::fs::write(
            t.0.join("data/settings.json"),
            serde_json::json!({ "notes_dir": gone.to_string_lossy() }).to_string(),
        )
        .unwrap();
        let app = build_app(test_state(&t));
        let path = gone.to_string_lossy().to_string();
        for body in [
            serde_json::json!({ "model": "gemini/other" }),
            serde_json::json!({ "voice": { "engine": "openai", "voice": "", "speed": 1.0, "local_base": "",
                "stt_model": "", "tts_model": "", "barge_in": true } }),
            // The settings window always sends the folder, unchanged.
            serde_json::json!({ "model": "gemini/third", "notes_dir": path }),
        ] {
            let resp = app.clone().oneshot(put_json("/api/settings", body.clone())).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "{body}");
            let json = body_json(resp).await;
            assert_eq!(json["notes_folder"]["status"], "missing", "{body}");
            assert!(!gone.exists(), "re-created by {body}");
        }
        let elsewhere = t.0.join("new-notes");
        let resp = app
            .oneshot(put_json("/api/settings", serde_json::json!({ "notes_dir": elsewhere.to_string_lossy() })))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(elsewhere.is_dir(), "a folder the user picks is created");
    }

    // Fix round 1 (m-6): earlier versions in .history never show up in search, stats or links.
    #[tokio::test]
    async fn history_copies_stay_out_of_search_stats_and_links() {
        let t = TmpDir::new();
        let notes = t.0.join("notes");
        std::fs::create_dir_all(notes.join(".history/n.md")).unwrap();
        std::fs::write(notes.join("n.md"), "plain").unwrap();
        std::fs::write(notes.join(".history/n.md/20261224-101500.md"), "findme [[secret-link]]").unwrap();
        let app = build_app(test_state(&t));
        let auth = |uri: &str| get(uri).header("x-studymd-token", TOKEN).body(Body::empty()).unwrap();
        let search = body_json(app.clone().oneshot(auth("/api/notes/search?q=findme")).await.unwrap()).await;
        assert_eq!(search, serde_json::json!([]));
        let stats = body_json(app.clone().oneshot(auth("/api/notes/stats")).await.unwrap()).await;
        assert_eq!(stats["total_notes"], 1);
        assert_eq!(stats["total_folders"], 0);
        let links = body_json(app.clone().oneshot(auth("/api/notes/links")).await.unwrap()).await;
        assert!(!links.to_string().contains("secret-link"), "{links}");
        let folders = body_json(app.oneshot(auth("/api/notes/folders")).await.unwrap()).await;
        assert_eq!(folders, serde_json::json!([]));
    }

    // S-M2: names that are fine on the disk (Mac, Linux) but not ones the app would create, and
    // top-level folders named like API routes, can be opened, saved, renamed, deleted and restored.
    #[cfg(unix)]
    #[tokio::test]
    async fn awkward_names_open_save_rename_and_delete() {
        let t = TmpDir::new();
        let notes = t.0.join("notes");
        for dir in ["Stats", "stats", "folders", "Search", "assets-not", "dir "] {
            let _ = std::fs::create_dir_all(notes.join(dir));
        }
        let names = [
            "왜 그럴까?.md",
            "Q&A: networking.md",
            "a*b \"c\" <d> |e.md",
            "CON.md",
            "aux.txt.md",
            "Stats/x.md",
            "stats/y.md",
            "stats.md",
            "folders/z.md",
            "folders.md",
            "Search/w.md",
            "search.md",
            "dir /v.md",
            "ends with dot..md",
            "100% #1 + more.md",
        ];
        let app = build_app(test_state(&t));
        let q = |p: &str| url::form_urlencoded::byte_serialize(p.as_bytes()).collect::<String>();
        for (i, name) in names.iter().enumerate() {
            if notes.join(name).exists() {
                continue; // "stats/y.md" and "Stats/x.md" share a folder on a case-blind disk
            }
            std::fs::write(notes.join(name), format!("text {i}")).unwrap();
            let r = app.clone().oneshot(authed(Method::GET, &format!("/api/note?path={}", q(name))).body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(r.status(), StatusCode::OK, "open {name}");
            let v = body_json(r).await;
            assert_eq!(v["content"], format!("text {i}"), "{name}");
            assert_eq!(v["path"], *name);
            let r = app.clone().oneshot(authed(Method::GET, &format!("/api/note?path={}&meta=1", q(name))).body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(r.status(), StatusCode::OK, "meta {name}");
            let r = app
                .clone()
                .oneshot(json_req(Method::PUT, &format!("/api/note?path={}", q(name)), &serde_json::json!({ "content": "saved" }).to_string()))
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::OK, "save {name}");
            assert_eq!(std::fs::read_to_string(notes.join(name)).unwrap(), "saved");
            let new_name = format!("renamed-{i}.md");
            let r = app
                .clone()
                .oneshot(json_req(Method::PATCH, &format!("/api/note?path={}", q(name)), &serde_json::json!({ "new_name": new_name }).to_string()))
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::OK, "rename {name}");
            assert!(!notes.join(name).exists() && notes.join(&new_name).is_file(), "{name}");
            // Back to the old place to delete it under its awkward name.
            std::fs::rename(notes.join(&new_name), notes.join(name)).unwrap();
            let r = app.clone().oneshot(authed(Method::DELETE, &format!("/api/note?path={}", q(name))).body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(r.status(), StatusCode::OK, "delete {name}");
            assert!(!notes.join(name).exists(), "{name}");
        }
        // Every deleted note can be restored from the trash to its own name.
        let items = body_json(app.clone().oneshot(authed(Method::GET, "/api/trash").body(Body::empty()).unwrap()).await.unwrap()).await;
        for item in items["items"].as_array().unwrap() {
            let id = item["id"].as_str().unwrap();
            let r = app.clone().oneshot(json_req(Method::POST, "/api/trash/restore", &serde_json::json!({ "id": id }).to_string())).await.unwrap();
            assert_eq!(r.status(), StatusCode::OK, "restore {id}");
        }
        assert!(notes.join("Q&A: networking.md").is_file());
        assert!(notes.join("왜 그럴까?.md").is_file());
        // A top-level folder named like a route can be deleted (to the trash) too.
        let r = app.clone().oneshot(authed(Method::DELETE, "/api/notes/folders?path=Search&recursive=true").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert!(!notes.join("Search").exists());
        // The fixed routes still answer.
        let r = app.clone().oneshot(authed(Method::GET, "/api/notes/stats").body(Body::empty()).unwrap()).await.unwrap();
        assert!(body_json(r).await["total_notes"].as_u64().unwrap() > 0);
        // New names keep the strict, works-everywhere rules, but Stats/ is fine now.
        let create = |name: &str| json_req(Method::POST, "/api/notes", &serde_json::json!({ "name": name }).to_string());
        for bad in ["new?.md", "a:b.md", "NUL.md", "x|y.md"] {
            assert_eq!(app.clone().oneshot(create(bad)).await.unwrap().status(), StatusCode::BAD_REQUEST, "{bad}");
        }
        assert_eq!(app.clone().oneshot(create("Stats/new.md")).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.clone().oneshot(create("folders.md")).await.unwrap().status(), StatusCode::CONFLICT, "exists already");
        // Renaming to an awkward name is refused; the note stays.
        let r = app
            .clone()
            .oneshot(json_req(Method::PATCH, "/api/note?path=Stats%2Fnew.md", &serde_json::json!({ "new_name": "why?.md" }).to_string()))
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        assert!(notes.join("Stats/new.md").is_file());
        // Hidden folders stay closed.
        for hidden in [".trash/x.md", ".history/x.md", "../x.md", "assets/x.md", "a/../../x.md"] {
            let r = app.clone().oneshot(authed(Method::GET, &format!("/api/note?path={}", q(hidden))).body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(r.status(), StatusCode::BAD_REQUEST, "{hidden}");
        }
    }

    // S-M7: the presence stream needs the token, counts while open and stops counting when the
    // window goes away (the response body is dropped).
    #[tokio::test]
    async fn presence_connection_counts_while_open() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let app = build_app(Arc::clone(&state));
        let r = app.clone().oneshot(get("/api/presence").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(presence::open_count(&state), 0);
        let r = app.clone().oneshot(authed(Method::GET, "/api/presence").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CONTENT_TYPE], "text/event-stream");
        assert!(state.had_client.load(Ordering::Relaxed));
        assert_eq!(presence::open_count(&state), 1);
        let mut body = r.into_body().into_data_stream();
        let first = tokio_stream::StreamExt::next(&mut body).await.unwrap().unwrap();
        assert!(String::from_utf8_lossy(&first).contains("event: hello"), "{first:?}");
        // Still open: nothing more arrives for a while.
        let more = tokio::time::timeout(Duration::from_millis(200), tokio_stream::StreamExt::next(&mut body)).await;
        assert!(more.is_err(), "the stream stays open");
        drop(body);
        assert_eq!(presence::open_count(&state), 0);
        // A cap on connections.
        let mut open = Vec::new();
        for _ in 0..presence::MAX_PRESENCE {
            open.push(app.clone().oneshot(authed(Method::GET, "/api/presence").body(Body::empty()).unwrap()).await.unwrap());
        }
        let r = app.clone().oneshot(authed(Method::GET, "/api/presence").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(presence::open_count(&state), presence::MAX_PRESENCE);
        drop(open);
        assert_eq!(presence::open_count(&state), 0);
    }

    // S-M4: chat history and UI preferences kept on the server, behind the token.
    #[tokio::test]
    async fn ui_state_round_trip() {
        let t = TmpDir::new();
        let state = test_state(&t);
        let app = build_app(Arc::clone(&state));
        let r = app.clone().oneshot(get("/api/ui-state").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
        let body = serde_json::json!({ "entries": { "studymd_theme": { "value": "dark", "at": 5 } } }).to_string();
        let r = app.clone().oneshot(json_req(Method::PUT, "/api/ui-state", &body)).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(body_json(r).await["newer"], serde_json::json!({}));
        let older = serde_json::json!({ "entries": { "studymd_theme": { "value": "light", "at": 1 } } }).to_string();
        let r = app.clone().oneshot(json_req(Method::PUT, "/api/ui-state", &older)).await.unwrap();
        assert_eq!(body_json(r).await["newer"]["studymd_theme"]["value"], "dark");
        let v = body_json(app.clone().oneshot(authed(Method::GET, "/api/ui-state").body(Body::empty()).unwrap()).await.unwrap()).await;
        assert_eq!(v["entries"]["studymd_theme"], serde_json::json!({ "value": "dark", "at": 5 }));
        assert!(state.config.data_dir.join("ui-state.json").is_file());
    }

    // PR 2: earlier versions and the trash are reachable through the API (and need the token).
    #[tokio::test]
    async fn history_and_trash_routes() {
        let t = TmpDir::new();
        let notes = t.0.join("notes");
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::write(notes.join("n.md"), "v0").unwrap();
        let app = build_app(test_state(&t));
        let call = |m: Method, uri: &str, body: serde_json::Value| json_req(m, uri, &body.to_string());
        let r = app.clone().oneshot(call(Method::PUT, "/api/note?path=n.md", serde_json::json!({ "content": "v1" }))).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let list = body_json(app.clone().oneshot(authed(Method::GET, "/api/history?path=n.md").body(Body::empty()).unwrap()).await.unwrap()).await;
        let id = list["versions"][0]["id"].as_str().unwrap().to_string();
        let v = body_json(app.clone().oneshot(authed(Method::GET, &format!("/api/history/version?path=n.md&id={id}")).body(Body::empty()).unwrap()).await.unwrap()).await;
        assert_eq!(v["content"], "v0");
        let r = app.clone().oneshot(call(Method::POST, "/api/history/restore", serde_json::json!({ "path": "n.md", "id": id }))).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(std::fs::read_to_string(notes.join("n.md")).unwrap(), "v0");

        let r = app.clone().oneshot(authed(Method::DELETE, "/api/note?path=n.md").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let items = body_json(app.clone().oneshot(authed(Method::GET, "/api/trash").body(Body::empty()).unwrap()).await.unwrap()).await;
        assert_eq!(items["items"][0]["original_path"], "n.md");
        let tid = items["items"][0]["id"].as_str().unwrap().to_string();
        let r = app.clone().oneshot(call(Method::POST, "/api/trash/restore", serde_json::json!({ "id": tid }))).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(std::fs::read_to_string(notes.join("n.md")).unwrap(), "v0");
        let r = app.clone().oneshot(call(Method::POST, "/api/trash/empty", serde_json::json!({ "ids": [] }))).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        // No token, no access.
        let r = app.oneshot(get("/api/trash").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    }

    // PR 3 (S-M6): unsaved text is kept in <data_dir>/drafts/ through the API (token needed),
    // listed only for the notes folder in use, and works while the notes folder is missing.
    #[tokio::test]
    async fn drafts_routes() {
        let t = TmpDir::new();
        let notes = t.0.join("notes");
        std::fs::create_dir_all(&notes).unwrap();
        let app = build_app(test_state(&t));
        let list = body_json(app.clone().oneshot(authed(Method::GET, "/api/drafts").body(Body::empty()).unwrap()).await.unwrap()).await;
        let root = list["root_id"].as_str().unwrap().to_string();
        assert_eq!(list["drafts"].as_array().unwrap().len(), 0);
        let body = serde_json::json!({ "root_id": root, "path": "a b/n.md", "text": "typed", "base_hash": "h", "saved_at": 5 });
        let r = app.clone().oneshot(json_req(Method::PUT, "/api/drafts", &body.to_string())).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let other = serde_json::json!({ "root_id": "0123456789abcdef", "path": "x.md", "text": "elsewhere" });
        let r = app.clone().oneshot(json_req(Method::PUT, "/api/drafts", &other.to_string())).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let list = body_json(app.clone().oneshot(authed(Method::GET, "/api/drafts").body(Body::empty()).unwrap()).await.unwrap()).await;
        let drafts = list["drafts"].as_array().unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0]["path"], "a b/n.md");
        let uri = format!("/api/drafts/item?root_id={root}&path=a%20b%2Fn.md");
        let item = body_json(app.clone().oneshot(authed(Method::GET, &uri).body(Body::empty()).unwrap()).await.unwrap()).await;
        assert_eq!(item["text"], "typed");
        // The notes folder going missing does not stop the text from being kept.
        std::fs::remove_dir_all(&notes).unwrap();
        let r = app.clone().oneshot(json_req(Method::PUT, "/api/drafts", &body.to_string())).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let hash = drafts::text_hash("typed");
        let r = app.clone().oneshot(authed(Method::DELETE, &format!("/api/drafts?root_id={root}&path=a%20b%2Fn.md&text_hash={hash}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let r = app.clone().oneshot(authed(Method::GET, &uri).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        // No token, no access.
        let r = app.oneshot(get("/api/drafts").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    }

    fn post_empty(uri: &str) -> axum::http::Request<Body> {
        axum::http::Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", TOKEN)
            .body(Body::empty())
            .unwrap()
    }

    // Fix round 2 (N-2): the user may ask for an empty folder at the configured place; exactly
    // that folder is created, never its missing parents, never during a fallback.
    #[tokio::test]
    async fn recreate_notes_folder_creates_exactly_the_configured_folder() {
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        let settings = t.0.join("data/settings.json");
        let gone = t.0.join("usb-notes");
        std::fs::write(&settings, serde_json::json!({ "notes_dir": gone.to_string_lossy() }).to_string()).unwrap();
        let app = build_app(test_state(&t));
        let resp = app.clone().oneshot(post_empty("/api/notes-folder/recreate")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body_json(resp).await["notes_folder"]["status"], "ok");
        assert!(gone.is_dir());
        assert_eq!(std::fs::read_dir(&gone).unwrap().count(), 0, "an empty folder, nothing else");
        // Already there: fine, nothing changes.
        std::fs::write(gone.join("a.md"), "x").unwrap();
        let resp = app.clone().oneshot(post_empty("/api/notes-folder/recreate")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(gone.join("a.md").exists());

        // The parent is missing too (a drive that isn't plugged in): refused, nothing created.
        let deep = t.0.join("unplugged-drive/Notes");
        std::fs::write(&settings, serde_json::json!({ "notes_dir": deep.to_string_lossy() }).to_string()).unwrap();
        let app = build_app(test_state(&t));
        let resp = app.oneshot(post_empty("/api/notes-folder/recreate")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert!(!t.0.join("unplugged-drive").exists());

        // During a fallback the folder in use isn't the configured one: refused.
        std::fs::write(&settings, r#"{"notes_dir":"relative/notes"}"#).unwrap();
        let app = build_app(test_state(&t));
        let resp = app.oneshot(post_empty("/api/notes-folder/recreate")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert!(!t.0.join("notes").exists());
    }

    #[tokio::test]
    async fn notes_folder_fallback_is_reported() {
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        std::fs::write(t.0.join("data/settings.json"), r#"{"notes_dir":"relative/notes"}"#).unwrap();
        let resp = send(&t, get("/api/settings").header("x-studymd-token", TOKEN).body(Body::empty()).unwrap()).await;
        let settings = body_json(resp).await;
        assert_eq!(settings["notes_folder"]["status"], "fallback");
        assert_eq!(settings["notes_folder"]["configured"], "relative/notes");
    }

    #[tokio::test]
    async fn partly_broken_settings_report_the_reset_fields() {
        let t = TmpDir::new();
        std::fs::create_dir_all(t.0.join("data")).unwrap();
        std::fs::write(t.0.join("data/settings.json"), r#"{"provider":"openai","model":3}"#).unwrap();
        let resp = send(&t, get("/api/settings").header("x-studymd-token", TOKEN).body(Body::empty()).unwrap()).await;
        let settings = body_json(resp).await;
        assert_eq!(settings["provider"], "openai");
        assert_eq!(settings["settings_reset_fields"], serde_json::json!(["model"]));
        assert!(settings["settings_reset_backup"].as_str().unwrap().starts_with("settings.json.bak-"));
    }

    // ---- Startup error log ----

    #[test]
    fn startup_error_log_falls_back_to_next_folder() {
        let t = TmpDir::new();
        let missing = t.0.join("no-such-dir");
        let ok = t.0.join("fallback");
        std::fs::create_dir_all(&ok).unwrap();
        let written = write_startup_error_log(&[missing.clone(), ok.clone()], "포트를 열지 못했습니다").unwrap();
        assert_eq!(written, ok.join(STARTUP_ERROR_LOG));
        let text = std::fs::read_to_string(&written).unwrap();
        assert!(text.contains("포트를 열지 못했습니다"), "{text}");
        assert!(!missing.exists(), "a missing folder is not created");

        let first = t.0.join("data");
        std::fs::create_dir_all(&first).unwrap();
        assert_eq!(write_startup_error_log(&[first.clone(), ok], "x"), Some(first.join(STARTUP_ERROR_LOG)));
        assert_eq!(write_startup_error_log(&[missing], "x"), None);
    }

    #[test]
    fn startup_fail_dialog_shows_reason_and_log_path() {
        let log = Path::new(r"C:\tmp\startup-error.log");
        assert_eq!(
            startup_fail_dialog_text("포트 오류", Some(log)),
            "My Tiny Library를 시작하지 못했습니다.\nMy Tiny Library could not start.\n\n포트 오류\n\n기록 파일 / Log file: C:\\tmp\\startup-error.log"
        );
        assert_eq!(
            startup_fail_dialog_text("포트 오류", None),
            "My Tiny Library를 시작하지 못했습니다.\nMy Tiny Library could not start.\n\n포트 오류"
        );
    }

    // --- plugins ---

    fn plugins_dir(t: &TmpDir) -> std::path::PathBuf {
        t.0.join("data").join("plugins")
    }

    fn install_fixture(t: &TmpDir, id: &str) {
        let bytes = plugins::tests::good_package(id, "0.1.0");
        plugins::install_package(&plugins_dir(t), &plugins::tests::entry_for(id, "0.1.0", &bytes), &bytes).unwrap();
    }

    fn authed(method: Method, uri: &str) -> axum::http::request::Builder {
        axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", TOKEN)
    }

    fn json_req(method: Method, uri: &str, body: &str) -> axum::http::Request<Body> {
        authed(method, uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    #[tokio::test]
    async fn list_plugins_empty_then_installed() {
        let t = TmpDir::new();
        let v = body_json(send(&t, authed(Method::GET, "/api/plugins").body(Body::empty()).unwrap()).await).await;
        assert_eq!(v["app_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(v["plugins"].as_array().unwrap().len(), 0);
        install_fixture(&t, "hello");
        let v = body_json(send(&t, authed(Method::GET, "/api/plugins").body(Body::empty()).unwrap()).await).await;
        let p = &v["plugins"][0];
        assert_eq!(p["id"], "hello");
        assert_eq!(p["version"], "0.1.0");
        assert_eq!(p["enabled"], true);
        assert_eq!(p["kind"], "web");
        assert_eq!(p["entry"], "web/index.js");
        assert_eq!(p["name"]["en"], "Hello");
    }

    #[tokio::test]
    async fn enabled_toggle_persists() {
        let t = TmpDir::new();
        install_fixture(&t, "hello");
        let r = send(&t, json_req(Method::POST, "/api/plugins/hello/enabled", r#"{"enabled":false}"#)).await;
        assert_eq!(r.status(), StatusCode::OK);
        let v = body_json(send(&t, authed(Method::GET, "/api/plugins").body(Body::empty()).unwrap()).await).await;
        assert_eq!(v["plugins"][0]["enabled"], false);
        let r = send(&t, json_req(Method::POST, "/api/plugins/nope/enabled", r#"{"enabled":true}"#)).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn files_only_for_enabled() {
        let t = TmpDir::new();
        install_fixture(&t, "hello");
        let r = send(&t, authed(Method::GET, "/api/plugins/files/hello/web/index.js").body(Body::empty()).unwrap()).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CONTENT_TYPE], "text/javascript");
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        assert_eq!(&bytes[..], b"export function activate() {}");
        send(&t, json_req(Method::POST, "/api/plugins/hello/enabled", r#"{"enabled":false}"#)).await;
        let r = send(&t, authed(Method::GET, "/api/plugins/files/hello/web/index.js").body(Body::empty()).unwrap()).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn files_reject_traversal() {
        let t = TmpDir::new();
        install_fixture(&t, "hello");
        std::fs::write(plugins_dir(&t).join("hello").join("config.json"), "{}").unwrap();
        for bad in [
            "/api/plugins/files/hello/../installed.json",
            "/api/plugins/files/hello/%2e%2e/installed.json",
            "/api/plugins/files/hello/..%2Finstalled.json",
            "/api/plugins/files/hello/..%2Fconfig.json",
            "/api/plugins/files/hello/web%5C..%5Cmanifest.json",
            "/api/plugins/files/hello/%2Fetc%2Fpasswd",
        ] {
            let r = send(&t, authed(Method::GET, bad).body(Body::empty()).unwrap()).await;
            assert_eq!(r.status(), StatusCode::NOT_FOUND, "{bad}");
        }
    }

    #[tokio::test]
    async fn plugin_config_roundtrip_and_cap() {
        let t = TmpDir::new();
        install_fixture(&t, "hello");
        let v = body_json(send(&t, authed(Method::GET, "/api/plugins/hello/config").body(Body::empty()).unwrap()).await).await;
        assert!(v.is_null());
        let r = send(&t, json_req(Method::PUT, "/api/plugins/hello/config", r#"{"a":1}"#)).await;
        assert_eq!(r.status(), StatusCode::OK);
        let v = body_json(send(&t, authed(Method::GET, "/api/plugins/hello/config").body(Body::empty()).unwrap()).await).await;
        assert_eq!(v, serde_json::json!({"a":1}));
        let big = format!(r#"{{"a":"{}"}}"#, "x".repeat(70 * 1024));
        let r = send(&t, json_req(Method::PUT, "/api/plugins/hello/config", &big)).await;
        assert!(matches!(r.status(), StatusCode::PAYLOAD_TOO_LARGE | StatusCode::BAD_REQUEST), "{}", r.status());
        let r = send(&t, json_req(Method::PUT, "/api/plugins/nope/config", r#"{"a":1}"#)).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        let r = send(&t, authed(Method::GET, "/api/plugins/nope/config").body(Body::empty()).unwrap()).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn remove_plugin_route() {
        let t = TmpDir::new();
        install_fixture(&t, "hello");
        let r = send(&t, authed(Method::DELETE, "/api/plugins/hello").body(Body::empty()).unwrap()).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert!(!plugins_dir(&t).join("hello").exists());
        let r = send(&t, authed(Method::DELETE, "/api/plugins/hello").body(Body::empty()).unwrap()).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn wasm_mime() {
        assert_eq!(content_type_for("a.wasm"), "application/wasm");
        assert_eq!(content_type_for("m.onnx"), "application/octet-stream");
        assert_eq!(content_type_for("a.mjs"), "text/javascript");
    }

    async fn put_settings(t: &TmpDir, body: &str) -> Response {
        send(t, json_req(Method::PUT, "/api/settings", body)).await
    }

    #[tokio::test]
    async fn voice_settings_update_and_key_reset() {
        let t = TmpDir::new();
        let resp = put_settings(
            &t,
            r#"{"voice":{"engine":"local","voice":"","speed":1.0,"local_base":"http://127.0.0.1:9000","stt_model":"","tts_model":"","barge_in":true},"api_keys":{"voice_local":"k1-secret-value"}}"#,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let v = body_json(send(&t, authed(Method::GET, "/api/settings").body(Body::empty()).unwrap()).await).await;
        assert_eq!(v["voice"]["engine"], "local");
        assert_eq!(v["voice"]["local_base"], "http://127.0.0.1:9000");
        assert_eq!(v["has_api_keys"]["voice_local"], true);
        assert_ne!(v["api_keys_masked"]["voice_local"], "k1-secret-value");
        assert_ne!(v["api_keys_masked"]["voice_local"], "");
        let resp = put_settings(
            &t,
            r#"{"voice":{"engine":"local","voice":"","speed":1.0,"local_base":"http://127.0.0.1:9001","stt_model":"","tts_model":"","barge_in":true}}"#,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let v = body_json(send(&t, authed(Method::GET, "/api/settings").body(Body::empty()).unwrap()).await).await;
        assert_eq!(v["has_api_keys"]["voice_local"], false);
    }

    #[tokio::test]
    async fn voice_key_kept_when_only_trailing_slash_differs() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let mut s = t_settings(&t);
        s.voice.engine = "local".into();
        // Hand-edited settings.json with a trailing slash.
        s.voice.local_base = "http://127.0.0.1:9000/".into();
        s.api_keys.insert("voice_local".into(), "k1-secret-value".into());
        t_save(&t, &s);
        use_voice(&t, "local", "http://127.0.0.1:9000").await;
        let v = body_json(send(&t, authed(Method::GET, "/api/settings").body(Body::empty()).unwrap()).await).await;
        assert_eq!(v["has_api_keys"]["voice_local"], true);
    }

    #[tokio::test]
    async fn voice_local_base_invalid_is_400_and_empty_is_ok() {
        let t = TmpDir::new();
        let body = |base: &str| {
            format!(
                r#"{{"voice":{{"engine":"local","voice":"","speed":1.0,"local_base":"{base}","stt_model":"","tts_model":"","barge_in":true}}}}"#
            )
        };
        assert_eq!(put_settings(&t, &body("ftp://x")).await.status(), StatusCode::BAD_REQUEST);
        use_voice(&t, "local", "http://127.0.0.1:9000").await;
        let resp = put_settings(&t, &body("")).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body_json(resp).await["voice"]["local_base"], "");
    }

    #[tokio::test]
    async fn speak_bad_json_is_400_when_plugin_on() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let (base, _seen) = fake_upstream().await;
        use_voice(&t, "local", &base).await;
        let r = send(&t, json_req(Method::POST, "/api/audio/speak", "not json")).await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn voice_engine_rejects_unknown() {
        let t = TmpDir::new();
        let resp = put_settings(
            &t,
            r#"{"voice":{"engine":"azure","voice":"","speed":1.0,"local_base":"","stt_model":"","tts_model":"","barge_in":true}}"#,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn voice_speed_clamped() {
        let t = TmpDir::new();
        let resp = put_settings(
            &t,
            r#"{"voice":{"engine":"openai","voice":"","speed":5.0,"local_base":"","stt_model":"","tts_model":"","barge_in":true}}"#,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(body_json(resp).await["voice"]["speed"], 2.0);
    }

    // --- voice relay ---

    type Seen = Arc<std::sync::Mutex<Vec<(String, String, Vec<u8>)>>>;

    /// Fake OpenAI-compatible server: records (path, content-type, body) and replies per path.
    async fn fake_upstream() -> (String, Seen) {
        let seen: Seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let rec = Arc::clone(&seen);
        let app = Router::new().fallback(move |uri: axum::http::Uri, headers: axum::http::HeaderMap, body: axum::body::Bytes| {
            let rec = Arc::clone(&rec);
            async move {
                let ct = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                rec.lock().unwrap().push((uri.path().to_string(), ct, body.to_vec()));
                if uri.path().ends_with("/transcriptions") {
                    Response::new(Body::from(r#"{"text":"안녕"}"#))
                } else {
                    Response::new(Body::from("ID3"))
                }
            }
        })
        .layer(DefaultBodyLimit::disable());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), seen)
    }

    async fn use_voice(t: &TmpDir, engine: &str, base: &str) {
        let body = format!(
            r#"{{"voice":{{"engine":"{engine}","voice":"","speed":1.0,"local_base":"{base}","stt_model":"","tts_model":"","barge_in":true}}}}"#
        );
        assert_eq!(put_settings(t, &body).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn transcribe_requires_wav_content_type_after_gate() {
        let t = TmpDir::new();
        let no_ct = || authed(Method::POST, "/api/audio/transcribe");
        // plugin off: 404 even with a wrong type
        let r = send(&t, no_ct().header(header::CONTENT_TYPE, "text/plain").body(Body::from("x")).unwrap()).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        install_fixture(&t, "mtl-voice-chat");
        let (base, _seen) = fake_upstream().await;
        use_voice(&t, "local", &base).await;
        let r = send(&t, no_ct().header(header::CONTENT_TYPE, "text/plain").body(Body::from("x")).unwrap()).await;
        assert_eq!(r.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let r = send(&t, no_ct().body(Body::from("x")).unwrap()).await;
        assert_eq!(r.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        for ct in ["audio/wav; codecs=1", "audio/x-wav"] {
            let r = send(&t, no_ct().header(header::CONTENT_TYPE, ct).body(Body::from("x")).unwrap()).await;
            assert_eq!(r.status(), StatusCode::OK, "{ct}");
        }
    }

    fn wav_req(len: usize) -> axum::http::Request<Body> {
        authed(Method::POST, "/api/audio/transcribe")
            .header(header::CONTENT_TYPE, "audio/wav")
            .body(Body::from(vec![7u8; len]))
            .unwrap()
    }

    #[tokio::test]
    async fn audio_routes_404_when_plugin_off() {
        let t = TmpDir::new();
        assert_eq!(send(&t, wav_req(10)).await.status(), StatusCode::NOT_FOUND);
        let r = send(&t, json_req(Method::POST, "/api/audio/speak", r#"{"text":"hi"}"#)).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        // Bad body and no content type: still 404 (the gate comes first).
        let r = send(&t, authed(Method::POST, "/api/audio/speak").body(Body::from("not json")).unwrap()).await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn transcribe_relays_multipart_and_returns_text() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let (base, seen) = fake_upstream().await;
        use_voice(&t, "local", &base).await;
        let r = send(&t, wav_req(100)).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(body_json(r).await, serde_json::json!({"text":"안녕"}));
        let seen = seen.lock().unwrap();
        let (path, ct, body) = &seen[0];
        assert_eq!(path, "/v1/audio/transcriptions");
        assert!(ct.starts_with("multipart/form-data; boundary="), "{ct}");
        let has = |n: &[u8]| body.windows(n.len()).any(|w| w == n);
        assert!(has(b"name=\"model\""));
        assert!(has(&[7u8; 100]));
    }

    #[tokio::test]
    async fn transcribe_rejects_over_4mb() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let (base, _seen) = fake_upstream().await;
        use_voice(&t, "local", &base).await;
        assert_eq!(send(&t, wav_req(4 * 1024 * 1024 + 1)).await.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(send(&t, wav_req(4 * 1024 * 1024)).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn speak_relays_and_sets_content_type() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let (base, seen) = fake_upstream().await;
        use_voice(&t, "local", &format!("{base}/v1")).await;
        let r = send(&t, json_req(Method::POST, "/api/audio/speak", r#"{"text":"hello"}"#)).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CONTENT_TYPE], "audio/mpeg");
        let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        assert_eq!(&bytes[..], b"ID3");
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, "/v1/audio/speech");
        let sent: serde_json::Value = serde_json::from_slice(&seen[0].2).unwrap();
        assert_eq!(sent["input"], "hello");
        assert_eq!(sent["response_format"], "mp3");
    }

    #[tokio::test]
    async fn speak_rejects_empty_and_long_text() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let (base, _seen) = fake_upstream().await;
        use_voice(&t, "local", &base).await;
        for text in [String::new(), "가".repeat(1001)] {
            let body = serde_json::json!({ "text": text }).to_string();
            let r = send(&t, json_req(Method::POST, "/api/audio/speak", &body)).await;
            assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        }
    }

    #[tokio::test]
    async fn missing_key_is_400() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        use_voice(&t, "openai", "").await;
        let r = send(&t, wav_req(10)).await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        assert!(!body_json(r).await["detail"].as_str().unwrap().is_empty());
    }

    #[tokio::test]
    async fn bad_engine_and_bad_names_are_400() {
        let t = TmpDir::new();
        install_fixture(&t, "mtl-voice-chat");
        let mut s = t_settings(&t);
        s.voice.engine = "bogus".into();
        t_save(&t, &s);
        assert_eq!(send(&t, wav_req(10)).await.status(), StatusCode::BAD_REQUEST);
        let (base, _seen) = fake_upstream().await;
        s.voice.engine = "local".into();
        s.voice.local_base = base;
        s.voice.stt_model = "a\"\r\nX: y".into();
        t_save(&t, &s);
        assert_eq!(send(&t, wav_req(10)).await.status(), StatusCode::BAD_REQUEST);
    }

    fn t_settings(t: &TmpDir) -> crate::config::AppSettings {
        ConfigManager::for_test(&t.0).load()
    }

    fn t_save(t: &TmpDir, s: &crate::config::AppSettings) {
        ConfigManager::for_test(&t.0).save(s).unwrap();
    }

    // ---- Diagnosis (S-M5) ----

    async fn body_text(resp: Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 22).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn client_log_needs_the_token_and_caps_the_body() {
        let t = TmpDir::new();
        let body = r#"{"level":"error","message":"boom","url":"http://127.0.0.1:8000/?launch=x"}"#;
        let no_token = get("/api/client-log")
            .method(Method::POST)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body))
            .unwrap();
        assert_eq!(send(&t, no_token).await.status(), StatusCode::UNAUTHORIZED);
        let resp = send(&t, json_req(Method::POST, "/api/client-log", body)).await;
        assert!(matches!(resp.status(), StatusCode::OK | StatusCode::TOO_MANY_REQUESTS), "{}", resp.status());
        let huge = format!(r#"{{"message":"{}"}}"#, "x".repeat(diag::CLIENT_LOG_MAX_BODY + 10));
        assert_eq!(send(&t, json_req(Method::POST, "/api/client-log", &huge)).await.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn diagnostics_has_version_paths_and_log_but_no_keys_or_token() {
        let t = TmpDir::new();
        let mut s = t_settings(&t);
        s.api_keys.insert("gemini".into(), "plain-gemini-key-for-test-01".into());
        t_save(&t, &s);
        let logs = t.0.join("data").join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join("app.log"),
            format!(
                "2026-12-24T10:00:00Z WARN x: key plain-gemini-key-for-test-01 token {TOKEN} secret {SECRET} c {COOKIE}\n2026-12-24T10:00:01Z INFO app: last line\n"
            ),
        )
        .unwrap();
        let resp = send(&t, authed(Method::GET, "/api/diagnostics").body(Body::empty()).unwrap()).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let v: serde_json::Value = serde_json::from_str(&body_text(resp).await).unwrap();
        let text = v["text"].as_str().unwrap();
        assert!(text.contains(&format!("version: {}", env!("CARGO_PKG_VERSION"))), "{text}");
        assert!(text.contains(&format!("os: {}/", std::env::consts::OS)), "{text}");
        assert!(text.contains("portable: false"), "{text}");
        assert!(text.contains(&t.0.join("data").display().to_string()), "{text}");
        assert!(text.contains("INFO app: last line"), "{text}");
        assert!(text.contains("plugins: none"), "{text}");
        for secret in ["plain-gemini-key-for-test-01", TOKEN, SECRET, COOKIE] {
            assert!(!text.contains(secret), "{secret} leaked: {text}");
        }
        assert!(v["log_dir"].as_str().unwrap().ends_with("logs"));

        // A panic pushed out of the last 200 lines by later lines is still included.
        let mut log = String::from("2026-12-24T09:00:00Z ERROR panic: the app hit an internal error (panic) at src/x.rs:1:1: boom\n  0: frame\n");
        for i in 0..250 {
            log.push_str(&format!("2026-12-24T09:01:00Z ERROR ui: page noise {i}\n"));
        }
        std::fs::write(logs.join("app.log"), log).unwrap();
        let resp = send(&t, authed(Method::GET, "/api/diagnostics").body(Body::empty()).unwrap()).await;
        let v: serde_json::Value = serde_json::from_str(&body_text(resp).await).unwrap();
        let text = v["text"].as_str().unwrap();
        assert!(text.contains("earlier panics (1):\n2026-12-24T09:00:00Z ERROR panic:"), "{text}");
        assert!(text.contains("last 200 log lines:") && !text.contains("page noise 49\n") && text.contains("page noise 50\n"), "{text}");
    }

    #[test]
    fn csp_allows_wasm_and_blob_media() {
        assert!(CSP_HEADER.contains("'wasm-unsafe-eval'"));
        assert!(CSP_HEADER.contains("media-src 'self' blob:"));
    }
}
