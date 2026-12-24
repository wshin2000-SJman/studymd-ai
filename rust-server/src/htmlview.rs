//! Sandboxed view of a study HTML file.
//!
//! `POST /api/view/html?path=<rel>` (token required) hands out a ticket for the folder that holds
//! the file; `GET /view/<ticket>/<path inside that folder>` serves the file and its images,
//! styles, scripts and fonts with no token and no cookie: the ticket is the authority. Every
//! `/view/` response carries a sandbox CSP (opaque origin, no network, no forms, no top
//! navigation) so the page can never read the app's token or notes (`lock_down_headers`, which
//! the security middleware applies to every `/view` response, errors included).

use axum::extract::rejection::PathRejection;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::launch::ct_eq;
use crate::notes::{self, FileKind};
use crate::server::{err_resp, AppState};
use crate::applog;

pub const TICKET_TTL: Duration = Duration::from_secs(10 * 60);
pub const MAX_TICKETS: usize = 64;
/// Hex characters in a ticket (16 random bytes).
const TICKET_LEN: usize = 32;
/// Biggest file `/view/` serves (a study page with its pictures; nothing near this in practice).
const MAX_VIEW_FILE_BYTES: u64 = 64 * 1024 * 1024;
const EXPIRED_TEXT: &str =
    "이 화면은 만료되었습니다. 파일을 다시 열어 주세요. / This view has expired. Open the file again.";

/// Live view tickets: (ticket, canonical folder, created). Oldest first.
pub struct ViewTickets {
    entries: Mutex<Vec<(String, PathBuf, Instant)>>,
}

impl ViewTickets {
    pub fn new() -> Self {
        ViewTickets { entries: Mutex::new(Vec::new()) }
    }

    /// A new ticket for `folder` (canonical). Drops expired tickets and, past 64, the oldest.
    pub fn mint(&self, folder: PathBuf) -> String {
        let now = Instant::now();
        let ticket = crate::launch::random_hex(TICKET_LEN / 2);
        let mut g = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|(_, _, made)| now.saturating_duration_since(*made) <= TICKET_TTL);
        while g.len() >= MAX_TICKETS {
            g.remove(0);
        }
        g.push((ticket.clone(), folder, now));
        ticket
    }

    /// The folder of a live ticket (not used up: the page loads many files with it).
    pub fn folder_of(&self, ticket: &str) -> Option<PathBuf> {
        self.folder_of_at(ticket, Instant::now())
    }

    /// [`folder_of`](Self::folder_of) at a given moment (tests move the clock forward).
    pub(crate) fn folder_of_at(&self, ticket: &str, now: Instant) -> Option<PathBuf> {
        let mut g = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|(_, _, made)| now.saturating_duration_since(*made) <= TICKET_TTL);
        // Look at every entry (no early exit), so timing does not tell how far a guess got.
        let mut found = None;
        for (t, folder, _) in g.iter() {
            if ct_eq(t.as_bytes(), ticket.as_bytes()) {
                found = Some(folder.clone());
            }
        }
        found
    }
}

impl Default for ViewTickets {
    fn default() -> Self {
        Self::new()
    }
}

fn is_ticket(s: &str) -> bool {
    s.len() == TICKET_LEN && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Percent-encodes everything but RFC 3986 unreserved characters (a path segment).
pub(crate) fn encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The CSP of a `/view/` response. Only a well-formed ticket is put in the policy; anything else
/// (an error response for a made-up path) gets the same policy with no `/view/` source at all.
fn view_csp(port: u16, ticket: Option<&str>) -> String {
    let src = match ticket {
        Some(t) => format!(" http://127.0.0.1:{port}/view/{t}/"),
        None => String::new(),
    };
    format!(
        "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'{src}; \
         style-src 'unsafe-inline'{src}; img-src data: blob:{src}; font-src data:{src}; \
         media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; \
         frame-ancestors http://127.0.0.1:{port}"
    )
}

/// The headers of every `/view` response (replacing whatever was there): the sandbox CSP, no
/// `X-Frame-Options` (`frame-ancestors` lets only the app page frame it), no referrer, no cache.
pub(crate) fn lock_down_headers(headers: &mut HeaderMap, port: u16, path: &str) {
    let ticket = path
        .strip_prefix("/view/")
        .and_then(|rest| rest.split('/').next())
        .filter(|t| is_ticket(t));
    let csp = HeaderValue::from_str(&view_csp(port, ticket))
        .unwrap_or_else(|_| HeaderValue::from_static("sandbox; default-src 'none'"));
    headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    headers.remove(header::X_FRAME_OPTIONS);
    headers.remove(header::SET_COOKIE);
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
}

#[derive(Deserialize)]
pub struct TicketQuery {
    pub path: String,
}

/// `POST /api/view/html?path=<rel>` → `{"url": "/view/<ticket>/<file name>"}` for an html file.
pub async fn create_ticket(State(state): State<Arc<AppState>>, Query(q): Query<TicketQuery>) -> Response {
    let root = notes::notes_root(&state).await;
    notes::blocking(move || {
        let (file, kind) = match notes::resolve_existing_file_path(&q.path, &root) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if kind != FileKind::Html {
            return err_resp(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                crate::tr!("HTML 파일만 이렇게 열 수 있습니다.", "Only HTML files open this way."),
            );
        }
        let not_found = || err_resp(StatusCode::NOT_FOUND, crate::tr!("파일을 찾을 수 없습니다.", "The file was not found."));
        if !fs::symlink_metadata(&file).is_ok_and(|m| m.is_file()) {
            return not_found();
        }
        let (Ok(canon_root), Ok(canon_file)) = (fs::canonicalize(&root), fs::canonicalize(&file)) else {
            return not_found();
        };
        let Some(folder) = canon_file.parent().map(Path::to_path_buf) else {
            return not_found();
        };
        if !folder.starts_with(&canon_root) {
            return not_found();
        }
        let Some(name) = canon_file.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            return not_found();
        };
        let ticket = state.view_tickets.mint(folder);
        applog::register_view_ticket(&ticket);
        Json(serde_json::json!({ "url": format!("/view/{ticket}/{}", encode_component(&name)) })).into_response()
    })
    .await
}

/// Content-Type of a file `/view/` serves; None for anything else (notes, data, archives...).
fn view_content_type(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => return None,
    })
}

/// The segments of a path inside the ticket folder: no `.`/`..`, no hidden names, no
/// backslashes or NUL (and on Windows none of the characters that change a path's meaning).
fn view_segments(rel: &str) -> Option<Vec<&str>> {
    let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() || parts.len() > 32 {
        return None;
    }
    for seg in &parts {
        if seg.starts_with('.') || seg.contains(['\\', '\0']) {
            return None;
        }
        if cfg!(windows) && (seg.contains([':', '<', '>', '"', '|', '?', '*']) || seg.ends_with([' ', '.'])) {
            return None;
        }
    }
    Some(parts)
}

fn not_found_text() -> Response {
    (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], "Not found").into_response()
}

/// The file at `rel` inside `folder` (canonical), refusing symlinks and anything that ends up
/// outside the folder.
fn read_view_file(folder: &Path, rel: &str) -> Response {
    let Some(parts) = view_segments(rel) else {
        return not_found_text();
    };
    let Some(mime) = view_content_type(parts[parts.len() - 1]) else {
        return not_found_text();
    };
    let mut probe = folder.to_path_buf();
    for seg in &parts {
        probe.push(seg);
        match fs::symlink_metadata(&probe) {
            Ok(m) if !m.file_type().is_symlink() => {}
            _ => return not_found_text(),
        }
    }
    // The folder itself may have been moved or swapped for a link since the ticket was made.
    match fs::canonicalize(&probe) {
        Ok(real) if real.starts_with(folder) => {}
        _ => return not_found_text(),
    }
    match fs::metadata(&probe) {
        Ok(m) if m.is_file() && m.len() <= MAX_VIEW_FILE_BYTES => {}
        _ => return not_found_text(),
    }
    match fs::read(&probe) {
        Ok(bytes) => ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
        Err(_) => not_found_text(),
    }
}

/// `GET /view/<ticket>/<path>`: no token or cookie, the ticket is the authority.
pub async fn serve_view(
    State(state): State<Arc<AppState>>,
    params: Result<UrlPath<(String, String)>, PathRejection>,
) -> Response {
    let Ok(UrlPath((ticket, rel))) = params else {
        return not_found_text();
    };
    let Some(folder) = state.view_tickets.folder_of(&ticket) else {
        return (StatusCode::UNAUTHORIZED, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], EXPIRED_TEXT)
            .into_response();
    };
    tokio::task::spawn_blocking(move || read_view_file(&folder, &rel))
        .await
        .unwrap_or_else(|_| not_found_text())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::tests::{body_text, get, test_app_with_state};
    use axum::body::Body;
    use axum::http::Method;
    use axum::Router;
    use tower::ServiceExt;

    /// Writes `files` under the notes folder and returns (app, token, state, notes dir).
    async fn app_with(files: &[(&str, &str)]) -> (Router, String, Arc<AppState>, PathBuf) {
        let (app, token, state) = test_app_with_state().await;
        let dir = crate::notes::notes_root(&state).await;
        for (p, body) in files {
            let full = dir.join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, body).unwrap();
        }
        (app, token, state, dir)
    }

    async fn ticket_url(app: &Router, token: &str, path: &str) -> Response {
        let req = axum::http::Request::builder()
            .method(Method::POST)
            .uri(format!("/api/view/html?path={}", encode_component(path)))
            .header(header::HOST, "127.0.0.1:8000")
            .header("x-studymd-token", token)
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(req).await.unwrap()
    }

    /// The `/view/<ticket>/` prefix for `path` (asserts the ticket request worked).
    async fn view_prefix(app: &Router, token: &str, path: &str) -> (String, String) {
        let resp = ticket_url(app, token, path).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_str(&body_text(resp).await).unwrap();
        let url = body["url"].as_str().unwrap().to_string();
        let rest = url.strip_prefix("/view/").expect("url starts with /view/");
        let (ticket, _) = rest.split_once('/').unwrap();
        assert_eq!(ticket.len(), 32);
        assert!(ticket.chars().all(|c| c.is_ascii_hexdigit()));
        (format!("/view/{ticket}/"), url)
    }

    async fn fetch(app: &Router, uri: &str) -> Response {
        app.clone().oneshot(get(uri).body(Body::empty()).unwrap()).await.unwrap()
    }

    #[tokio::test]
    async fn ticket_serves_file_and_same_folder_image() {
        let (app, token, _s, _d) = app_with(&[
            ("study/my page.html", "<h1>hi</h1><img src=\"img/a.png\">"),
            ("study/img/a.png", "PNG"),
            ("study/style.css", "h1{}"),
        ])
        .await;
        let (prefix, url) = view_prefix(&app, &token, "study/my page.html").await;
        assert_eq!(url, format!("{prefix}my%20page.html"));
        let resp = fetch(&app, &url).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "text/html; charset=utf-8");
        assert_eq!(body_text(resp).await, "<h1>hi</h1><img src=\"img/a.png\">");
        let resp = fetch(&app, &format!("{prefix}img/a.png")).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/png");
        let resp = fetch(&app, &format!("{prefix}style.css")).await;
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "text/css");
        // Only html files get a ticket; a missing file gets none.
        assert_eq!(ticket_url(&app, &token, "study/style.css").await.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(ticket_url(&app, &token, "study/missing.html").await.status(), StatusCode::NOT_FOUND);
        assert_eq!(ticket_url(&app, &token, "../x.html").await.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn ticket_refuses_parent_and_other_folders() {
        let (app, token, _s, _d) = app_with(&[
            ("study/page.html", "x"),
            ("study/.hidden/a.png", "x"),
            ("x.md", "secret"),
            ("x.png", "top"),
            ("other/b.png", "x"),
        ])
        .await;
        let (prefix, _) = view_prefix(&app, &token, "study/page.html").await;
        for p in [
            "../x.md",
            "../x.png",
            "../other/b.png",
            "%2E%2E/x.png",
            "..%2Fx.png",
            "img/..%2F..%2Fx.png",
            ".hidden/a.png",
            "a\\..\\..\\x.png",
            "nothing.png",
        ] {
            assert_eq!(fetch(&app, &format!("{prefix}{p}")).await.status(), StatusCode::NOT_FOUND, "{p}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ticket_refuses_symlinks() {
        let (app, token, _s, dir) = app_with(&[("study/page.html", "x"), ("secret.png", "s")]).await;
        std::os::unix::fs::symlink(dir.join("secret.png"), dir.join("study/link.png")).unwrap();
        std::os::unix::fs::symlink(&dir, dir.join("study/up")).unwrap();
        let (prefix, _) = view_prefix(&app, &token, "study/page.html").await;
        assert_eq!(fetch(&app, &format!("{prefix}link.png")).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(fetch(&app, &format!("{prefix}up/secret.png")).await.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn ticket_expires_after_ten_minutes() {
        let (app, token, state, _d) = app_with(&[("page.html", "x")]).await;
        let (prefix, url) = view_prefix(&app, &token, "page.html").await;
        assert_eq!(fetch(&app, &url).await.status(), StatusCode::OK);
        let ticket = prefix.trim_start_matches("/view/").trim_end_matches('/');
        let now = Instant::now();
        assert!(state.view_tickets.folder_of_at(ticket, now + Duration::from_secs(599)).is_some());
        assert!(state.view_tickets.folder_of_at(ticket, now + Duration::from_secs(601)).is_none());
        // Expired and unknown tickets answer the same way.
        let resp = fetch(&app, &format!("/view/{}/page.html", "0".repeat(32))).await;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert!(resp.headers().get("x-frame-options").is_none());
        assert_eq!(
            body_text(resp).await,
            "이 화면은 만료되었습니다. 파일을 다시 열어 주세요. / This view has expired. Open the file again."
        );
        // An unknown ticket is the same.
        let resp = fetch(&app, &format!("/view/{}/page.html", "0".repeat(32))).await;
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn ticket_list_keeps_at_most_64() {
        let t = ViewTickets::new();
        let first = t.mint(PathBuf::from("/a"));
        for _ in 0..MAX_TICKETS {
            t.mint(PathBuf::from("/b"));
        }
        assert!(t.folder_of(&first).is_none());
        assert_eq!(t.entries.lock().unwrap().len(), MAX_TICKETS);
    }

    #[tokio::test]
    async fn view_response_headers_are_locked_down() {
        let (app, token, _s, _d) = app_with(&[("study/page.html", "x")]).await;
        let (prefix, url) = view_prefix(&app, &token, "study/page.html").await;
        let src = format!("http://127.0.0.1:8000{prefix}");
        let want_csp = format!(
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' {src}; \
             style-src 'unsafe-inline' {src}; img-src data: blob: {src}; font-src data: {src}; \
             media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; \
             frame-ancestors http://127.0.0.1:8000"
        );
        for uri in [url.clone(), format!("{prefix}missing.png"), format!("{prefix}../x.md")] {
            let resp = fetch(&app, &uri).await;
            let h = resp.headers();
            assert_eq!(h["content-security-policy"], want_csp.as_str(), "{uri}");
            assert_eq!(h.get_all("content-security-policy").iter().count(), 1);
            assert!(h.get("x-frame-options").is_none(), "{uri}");
            assert_eq!(h["referrer-policy"], "no-referrer");
            assert_eq!(h["cache-control"], "no-store");
            assert_eq!(h["x-content-type-options"], "nosniff");
            assert!(h.get(header::SET_COOKIE).is_none());
        }
        // A path that is not a ticket never ends up in the policy.
        let resp = fetch(&app, "/view/x;script-src%20*/a.png").await;
        let csp = resp.headers()["content-security-policy"].to_str().unwrap().to_string();
        assert!(csp.starts_with("sandbox allow-scripts; default-src 'none'"), "{csp}");
        assert!(!csp.contains("x;") && !csp.contains('*'), "{csp}");
        assert!(resp.headers().get("x-frame-options").is_none());
        // `/view` itself is not the app page.
        let resp = fetch(&app, "/view").await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert!(resp.headers().get("x-frame-options").is_none());
        // The app page may frame its own views.
        let resp = fetch(&app, "/api/health").await;
        assert!(resp.headers()["content-security-policy"].to_str().unwrap().contains("frame-src 'self'"));
        assert_eq!(resp.headers()["x-frame-options"], "DENY");
    }

    #[tokio::test]
    async fn view_route_allows_cross_site_but_api_still_blocks() {
        let (app, token, _s, _d) = app_with(&[("study/page.html", "x"), ("study/img.png", "PNG")]).await;
        let (prefix, _) = view_prefix(&app, &token, "study/page.html").await;
        let req = get(&format!("{prefix}img.png")).header("sec-fetch-site", "cross-site").body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::OK);
        let req = get("/api/notes")
            .header("sec-fetch-site", "cross-site")
            .header("x-studymd-token", &token)
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::FORBIDDEN);
        // The Host check still applies to /view/.
        let req = axum::http::Request::builder()
            .uri(format!("{prefix}img.png"))
            .header(header::HOST, "evil.example:8000")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert_eq!(resp.headers()["x-content-type-options"], "nosniff");
        assert_eq!(resp.headers()["content-security-policy"], "sandbox; default-src 'none'");
    }

    #[tokio::test]
    async fn ticket_request_needs_token() {
        let (app, _token, _s, _d) = app_with(&[("page.html", "x")]).await;
        assert_eq!(ticket_url(&app, "", "page.html").await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(ticket_url(&app, "wrong", "page.html").await.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn markdown_files_are_not_served_by_view() {
        let (app, token, _s, _d) = app_with(&[
            ("study/page.html", "x"),
            ("study/note.md", "secret"),
            ("study/note.markdown", "secret"),
            ("study/data.json", "{}"),
        ])
        .await;
        let (prefix, _) = view_prefix(&app, &token, "study/page.html").await;
        for p in ["note.md", "NOTE.MD", "note.markdown", "data.json", "note"] {
            assert_eq!(fetch(&app, &format!("{prefix}{p}")).await.status(), StatusCode::NOT_FOUND, "{p}");
        }
    }
}
