//! The phone build: the notes server on 127.0.0.1 inside the Android app. Kotlin calls
//! `run_mobile` (through JNI, a later task) with the folders it chose, gets the port, and
//! mints a launch code for every WebView it opens. There is no instance file, no window
//! watching and no idle exit: Android decides when the process lives.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use crate::config::ConfigManager;
use crate::server::{build_app, generate_token, housekeeping, AppState};
use crate::{applog, launch};

/// The folders the app gives the server.
pub struct MobileDirs {
    /// App-private data: settings, drafts, logs, plugins-free.
    pub data_dir: PathBuf,
    /// Where the notes live.
    pub notes_dir: PathBuf,
    /// True when the folder the user picked could not be used and `notes_dir` is a stand-in.
    pub notes_fallback: bool,
}

/// A running phone server. The server stops when the runtime that called `run_mobile` stops.
pub struct MobileHandle {
    pub port: u16,
    state: Arc<AppState>,
}

impl MobileHandle {
    /// A fresh single-use code (120 s) for one WebView: open `/?launch=<code>`.
    pub fn new_launch_code(&self) -> String {
        let code = self.state.launch_codes.mint();
        applog::register_one_time_secret(&code);
        code
    }
}

/// Starts the server on the current tokio runtime and returns at once; the caller owns the runtime.
pub async fn run_mobile(dirs: MobileDirs) -> Result<MobileHandle, String> {
    applog::install_panic_hook();
    // Before the settings are read, so their warnings reach the log.
    applog::init(&dirs.data_dir);
    let config = tokio::task::spawn_blocking(move || {
        let config = ConfigManager::for_mobile(&dirs);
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
    .map_err(|e| format!("could not prepare the settings: {e}"))?;
    if !config.data_dir.is_dir() {
        return Err(format!("could not create the data folder: {}", config.data_dir.display()));
    }

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("could not open a local port: {e}"))?;
    let port = listener.local_addr().map_err(|e| format!("could not read the local port: {e}"))?.port();

    let session_token = generate_token();
    let cookie_secret = generate_token();
    applog::register_secret(&session_token);
    applog::register_secret(&cookie_secret);
    let state = Arc::new(AppState {
        config,
        stats_cache: Arc::new(RwLock::new(HashMap::new())),
        links_cache: Arc::new(RwLock::new(HashMap::new())),
        session_token,
        cookie_secret,
        launch_codes: launch::OneTimeCodes::new(launch::LAUNCH_CODE_TTL),
        view_tickets: crate::htmlview::ViewTickets::new(),
        dev_mode: false,
        port,
        started: Instant::now(),
    });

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
            "started: My Tiny Library {} (phone) on {}/{}, port={port}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
        ),
    );
    let app = build_app(Arc::clone(&state));
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            applog::error("app", &format!("server error: {e}"));
        }
    });
    Ok(MobileHandle { port, state })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::tests::TmpDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// One plain HTTP/1.1 request to the running server; returns (status, body).
    async fn http(port: u16, method: &str, path: &str, body: &str) -> (u16, String) {
        http_with(port, method, path, body, "").await
    }

    async fn http_with(port: u16, method: &str, path: &str, body: &str, token: &str) -> (u16, String) {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept-Encoding: gzip\r\nSec-Fetch-Site: same-origin\r\nX-StudyMD-Token: {token}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).await.unwrap();
        let text = String::from_utf8_lossy(&out).into_owned();
        let status = text.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap();
        (status, text.split("\r\n\r\n").nth(1).unwrap_or("").to_string())
    }

    fn dirs(t: &TmpDir, fallback: bool) -> MobileDirs {
        MobileDirs { data_dir: t.0.join("phone-data"), notes_dir: t.0.join("phone-notes"), notes_fallback: fallback }
    }

    #[tokio::test]
    async fn run_mobile_serves_after_it_returns_and_codes_work_once() {
        let t = TmpDir::new();
        let handle = run_mobile(dirs(&t, false)).await.unwrap();
        assert_ne!(handle.port, 0);
        // No instance file and no second-start routes on the phone.
        assert!(!t.0.join("phone-data/instance.json").exists());

        let code = handle.new_launch_code();
        assert_ne!(code, handle.new_launch_code(), "each WebView gets its own code");
        let (status, _) = http(handle.port, "GET", &format!("/?launch={code}"), "").await;
        assert_eq!(status, 200, "the launch link serves the page");
        let body = format!(r#"{{"code":"{code}"}}"#);
        let (status, text) = http(handle.port, "POST", "/api/session", &body).await;
        assert_eq!(status, 200, "{text}");
        assert!(text.contains("token"), "{text}");
        let (status, _) = http(handle.port, "POST", "/api/session", &body).await;
        assert_eq!(status, 401, "a code works once");
        let (status, _) = http(handle.port, "GET", "/api/notes", "").await;
        assert_eq!(status, 401, "no token, no notes");
    }

    #[tokio::test]
    async fn first_run_writes_the_welcome_note_only_once() {
        let t = TmpDir::new();
        let d = dirs(&t, false);
        let cm = ConfigManager::for_mobile(&d);
        assert!(!cm.portable);
        assert_eq!(cm.data_dir, d.data_dir);
        assert!(d.notes_dir.join("시작하기.md").is_file());
        cm.try_load().unwrap();
        // The user deletes it: a later start must not bring it back.
        std::fs::remove_file(d.notes_dir.join("시작하기.md")).unwrap();
        let again = ConfigManager::for_mobile(&d);
        assert!(!d.notes_dir.join("시작하기.md").exists());
        assert_eq!(again.load().notes_dir, d.notes_dir.to_string_lossy());
        assert_eq!(again.notes_dir_fallback(), None);
    }

    #[tokio::test]
    async fn fallback_state_survives_loads() {
        let t = TmpDir::new();
        let cm = ConfigManager::for_mobile(&dirs(&t, true));
        assert!(cm.notes_dir_fallback().is_some());
        cm.load();
        cm.load();
        assert!(cm.notes_dir_fallback().is_some(), "still reported after the settings were read");
    }

    /// Starts the server, trades a launch code for the session token, returns `/api/capabilities`.
    async fn capabilities_of(handle: &MobileHandle) -> serde_json::Value {
        let body = format!(r#"{{"code":"{}"}}"#, handle.new_launch_code());
        let (status, text) = http(handle.port, "POST", "/api/session", &body).await;
        assert_eq!(status, 200, "{text}");
        let token = serde_json::from_str::<serde_json::Value>(&text).unwrap()["token"].as_str().unwrap().to_string();
        let (status, text) = http_with(handle.port, "GET", "/api/capabilities", "", &token).await;
        assert_eq!(status, 200, "{text}");
        serde_json::from_str(&text).unwrap()
    }

    #[tokio::test]
    async fn the_folder_the_app_passes_wins_on_every_start() {
        let t = TmpDir::new();
        let data = t.0.join("phone-data");
        let a = t.0.join("notes-a");
        let b = t.0.join("notes-b");
        let first = run_mobile(MobileDirs { data_dir: data.clone(), notes_dir: a.clone(), notes_fallback: true }).await.unwrap();
        let caps = capabilities_of(&first).await;
        assert_eq!(caps["notes_dir"], a.to_string_lossy().as_ref());
        assert_eq!(caps["notes_fallback"], true, "the fallback flag reaches the page");
        // Next start: permission granted, the app passes another folder.
        assert!(data.join("settings.json").is_file(), "the first start saved its folder");
        let second = run_mobile(MobileDirs { data_dir: data.clone(), notes_dir: b.clone(), notes_fallback: false }).await.unwrap();
        let caps = capabilities_of(&second).await;
        assert_eq!(caps["notes_dir"], b.to_string_lossy().as_ref());
        assert_eq!(caps["notes_fallback"], false);
        let cm = ConfigManager::for_mobile(&MobileDirs { data_dir: data, notes_dir: b.clone(), notes_fallback: false });
        assert_eq!(cm.load().notes_dir, b.to_string_lossy());
    }
}
