mod config;
mod llm;
mod notes;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use flate2::read::GzDecoder;
use rand::RngCore;
use std::collections::HashMap;
use std::io::Read;
use std::process::Command;
use std::sync::{Arc, RwLock};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

use crate::config::ConfigManager;
use crate::notes::StatsCache;

const CSP_HEADER: &str = "default-src 'self'; \
    script-src 'self'; \
    style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; \
    font-src 'self' https://cdn.jsdelivr.net data:; \
    img-src 'self' data: https:; \
    connect-src 'self' http://127.0.0.1:* http://localhost:* https:; \
    base-uri 'self'; \
    frame-ancestors 'none';";

pub struct AppState {
    pub config: ConfigManager,
    pub stats_cache: Arc<StatsCache>,
    pub http_client: reqwest::Client,
    pub session_token: String,
    pub sse_semaphore: Arc<Semaphore>,
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_allowed_host(host: &str) -> bool {
    let h = host.split(':').next().unwrap_or("").to_lowercase();
    matches!(h.as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

fn is_allowed_origin(origin: &str) -> bool {
    if let Ok(u) = url::Url::parse(origin) {
        if let Some(host) = u.host_str() {
            return matches!(host, "127.0.0.1" | "localhost");
        }
    }
    false
}

async fn security_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();

    if let Some(host) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        if !is_allowed_host(host) {
            return (StatusCode::BAD_REQUEST, "Invalid Host header").into_response();
        }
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

        let is_asset_get = method == Method::GET && path.starts_with("/api/notes/assets/");
        if path != "/api/health" && path != "/api/session" && !is_asset_get {
            let provided = req
                .headers()
                .get("x-studymd-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if provided.as_bytes() != state.session_token.as_bytes() {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(serde_json::json!({ "detail": "유효한 세션 토큰이 필요합니다." })),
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
    }
    resp
}

async fn health(State(state): State<Arc<AppState>>) -> Response {
    let settings = state.config.load();
    Json(serde_json::json!({
        "status": "ok",
        "provider": settings.provider,
        "model": settings.model,
        "engine": "rust-standalone"
    }))
    .into_response()
}

async fn get_session(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let sfs = req
        .headers()
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !sfs.eq_ignore_ascii_case("same-origin") && !is_allowed_origin(origin) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "detail": "허용되지 않은 출처의 세션 요청입니다." })),
        )
            .into_response();
    }
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({ "token": state.session_token })),
    )
        .into_response()
}

fn decompress_if_needed(asset: &EmbeddedAsset) -> Vec<u8> {
    if !asset.gzipped {
        return asset.bytes.to_vec();
    }
    let mut dec = GzDecoder::new(asset.bytes);
    let mut out = Vec::new();
    let _ = dec.read_to_end(&mut out);
    out
}

async fn serve_spa(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw_path = req.uri().path().trim_start_matches('/');
    let accepts_gzip = req
        .headers()
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.contains("gzip"))
        .unwrap_or(false);

    if !raw_path.is_empty() && raw_path != "index.html" {
        if raw_path.contains('\\') || raw_path.contains("..") || raw_path.contains('\0') {
            return (StatusCode::BAD_REQUEST, "Invalid path").into_response();
        }
        if let Some(asset) = get_asset(raw_path) {
            let mime = mime_guess::from_path(raw_path)
                .first_or_octet_stream()
                .as_ref()
                .to_string();
            if asset.gzipped && accepts_gzip {
                return (
                    [
                        (header::CONTENT_TYPE, mime),
                        (header::CONTENT_ENCODING, "gzip".into()),
                    ],
                    asset.bytes,
                )
                    .into_response();
            }
            let raw = decompress_if_needed(&asset);
            return ([(header::CONTENT_TYPE, mime)], raw).into_response();
        }
    }

    // Serve index.html with injected session token
    let Some(index_asset) = get_asset("index.html") else {
        return (StatusCode::NOT_FOUND, "Frontend bundle not found").into_response();
    };
    let html_bytes = decompress_if_needed(&index_asset);
    let mut html = String::from_utf8_lossy(&html_bytes).to_string();
    let meta = format!(
        r#"<meta name="studymd-token" content="{}" />"#,
        state.session_token
    );
    if let Some(pos) = html.find("</head>") {
        html.insert_str(pos, &format!("  {meta}\n  "));
    } else {
        html = format!("{meta}{html}");
    }
    ([(header::CACHE_CONTROL, "no-store")], Html(html)).into_response()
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
                if Command::new(browser).arg(&app_arg).spawn().is_ok() {
                    return;
                }
            }
        }
        let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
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

#[tokio::main]
async fn main() {
    let no_browser = std::env::args().any(|a| a == "--no-browser");
    let config = ConfigManager::new();
    let _ = config.load();

    let http_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .expect("failed to build HTTP client");

    let state = Arc::new(AppState {
        config,
        stats_cache: Arc::new(RwLock::new(HashMap::new())),
        http_client,
        session_token: generate_token(),
        sse_semaphore: Arc::new(Semaphore::new(4)),
    });

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/session", get(get_session))
        .route("/api/settings", get(llm::read_settings).put(llm::update_settings))
        .route("/api/models/fetch", post(llm::fetch_live_models))
        .route("/api/chat/stream", post(llm::chat_stream))
        .route("/api/chat/followup/stream", post(llm::followup_stream))
        .route("/api/notes", get(notes::list_notes).post(notes::create_note))
        .route("/api/notes/stats", get(notes::get_library_stats))
        .route("/api/notes/search", get(notes::search_notes))
        .route("/api/notes/folders", get(notes::list_folders).post(notes::create_folder))
        .route("/api/notes/folders/*path", delete(notes::delete_folder))
        .route("/api/notes/assets", post(notes::upload_asset))
        .route("/api/notes/assets/:filename", get(notes::get_asset))
        .route(
            "/api/notes/*path",
            get(notes::read_note)
                .put(notes::update_note)
                .patch(notes::rename_note)
                .delete(notes::delete_note),
        )
        .fallback(serve_spa)
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            security_middleware,
        ))
        .with_state(state);

    // Bind 127.0.0.1:8000 (or next free port if 8000 is busy)
    let mut listener = None;
    for port in 8000..=8015 {
        if let Ok(l) = TcpListener::bind(("127.0.0.1", port)).await {
            listener = Some(l);
            break;
        }
    }
    let listener = match listener {
        Some(l) => l,
        None => TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("failed to bind local port"),
    };

    let addr = listener.local_addr().unwrap();
    let url = format!("http://127.0.0.1:{}", addr.port());
    println!("============================================");
    println!("  My Tiny Library (초경량 단독 실행 버전)");
    println!("  주소: {url}");
    println!("  종료하려면 이 창을 닫거나 Ctrl+C를 누르세요.");
    println!("============================================");

    if !no_browser {
        let launch_url = url.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            launch_app_window(&launch_url);
        });
    }

    axum::serve(listener, app).await.expect("server error");
}
