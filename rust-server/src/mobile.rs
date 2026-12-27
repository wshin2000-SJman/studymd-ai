//! The phone build: the notes server on 127.0.0.1 inside the Android app. Kotlin calls
//! `run_mobile` (through JNI, a later task) with the folders it chose, gets the port, and
//! mints a launch code for every WebView it opens. There is no instance file, no window
//! watching and no idle exit: Android decides when the process lives.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use crate::config::ConfigManager;
use crate::server::{build_app, generate_token, housekeeping, AppState};
use crate::{applog, launch, sync};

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

/// `<data_dir>/phone-port.txt`: the first port the phone server got (its "home").
fn home_port_file(data_dir: &Path) -> PathBuf {
    data_dir.join("phone-port.txt")
}

/// The remembered home port, or None when there is none (or the file is damaged).
fn read_home_port(data_dir: &Path) -> Option<u16> {
    let text = std::fs::read_to_string(home_port_file(data_dir)).ok()?;
    text.trim().parse::<u16>().ok().filter(|p| *p != 0)
}

/// Saves the home port once. A failure only costs a new address next time, so it is just logged.
fn remember_home_port(data_dir: &Path, port: u16) {
    let path = home_port_file(data_dir);
    if let Err(e) = crate::config::atomic_write_bytes(&path, port.to_string().as_bytes(), false) {
        applog::warn("app", &format!("could not remember the port in {}: {e}", path.display()));
    }
}

/// The home port when it is free, otherwise any free port. The WebView keeps its saved data
/// (browser storage, the drafts copy) per address, so the same port every start keeps one copy
/// instead of a new pile per start (stability audit A5). Like the desktop's `home_port`, a start
/// on another port does not move home: the next start tries home again.
async fn bind_phone_listener(home: Option<u16>) -> std::io::Result<tokio::net::TcpListener> {
    if let Some(p) = home {
        if let Ok(l) = tokio::net::TcpListener::bind(("127.0.0.1", p)).await {
            return Ok(l);
        }
    }
    tokio::net::TcpListener::bind(("127.0.0.1", 0)).await
}

/// Starts the server on the current tokio runtime and returns at once; the caller owns the runtime.
pub async fn run_mobile(dirs: MobileDirs) -> Result<MobileHandle, String> {
    // Once per process (every test calls this): a second hook would chain onto the first, and the
    // log must stay where the first call pointed it. Before the settings are read, so their
    // warnings reach the log.
    static LOG_ONCE: std::sync::Once = std::sync::Once::new();
    LOG_ONCE.call_once(|| {
        applog::install_panic_hook();
        applog::init(&dirs.data_dir);
    });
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

    let home = read_home_port(&config.data_dir);
    let listener = bind_phone_listener(home).await.map_err(|e| format!("could not open a local port: {e}"))?;
    let port = listener.local_addr().map_err(|e| format!("could not read the local port: {e}"))?.port();
    if home.is_none() {
        remember_home_port(&config.data_dir, port);
    }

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
        sync: sync::SyncRuntime::new(),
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

/// The one running phone server of this process, with the runtime that drives it.
struct Running {
    /// Kept alive for as long as the process lives: the server stops when it drops.
    _runtime: tokio::runtime::Runtime,
    handle: MobileHandle,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

fn running() -> std::sync::MutexGuard<'static, Option<Running>> {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Starts the server once per process on a runtime of its own (Kotlin has none). A second call
/// returns the running port with a fresh launch code. Blocks until the port is open.
pub fn start(dirs: MobileDirs) -> Result<(u16, String), String> {
    let mut slot = running();
    if let Some(r) = slot.as_ref() {
        let cfg = &r.handle.state.config;
        let running_notes = cfg.load().notes_dir;
        if cfg.data_dir != dirs.data_dir || Path::new(&running_notes) != dirs.notes_dir {
            applog::info(
                "app",
                &format!(
                    "start called again with other folders (data {}, notes {}); keeping the running server (data {}, notes {})",
                    dirs.data_dir.display(),
                    dirs.notes_dir.display(),
                    cfg.data_dir.display(),
                    running_notes
                ),
            );
        }
        return Ok((r.handle.port, r.handle.new_launch_code()));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("mtl-server")
        .enable_all()
        .build()
        .map_err(|e| format!("could not start the runtime: {e}"))?;
    let handle = runtime.block_on(run_mobile(dirs))?;
    let out = (handle.port, handle.new_launch_code());
    *slot = Some(Running { _runtime: runtime, handle });
    Ok(out)
}

/// A fresh launch code, or "" when the server is not started.
pub fn launch_code() -> String {
    running().as_ref().map(|r| r.handle.new_launch_code()).unwrap_or_default()
}

fn notes_root() -> Result<PathBuf, String> {
    let guard = running();
    let r = guard.as_ref().ok_or_else(|| "the server is not started".to_string())?;
    Ok(PathBuf::from(r.handle.state.config.load().notes_dir))
}

/// Copies a file into the inbox of the current library; returns the library-relative path.
pub fn import_file_now(src: &str, wanted_name: &str) -> Result<String, String> {
    crate::inbox::import_file(&notes_root()?, std::path::Path::new(src), wanted_name)
}

/// Saves shared text as a new note in the current library; returns the library-relative path.
pub fn import_text_now(title: &str, text: &str) -> Result<String, String> {
    crate::inbox::import_text(&notes_root()?, title, text)
}

/// JSON for `NativeServer.start`: `{"port":n,"code":"…"}` or `{"error":"…"}`.
pub fn start_result_json(r: Result<(u16, String), String>) -> String {
    match r {
        Ok((port, code)) => serde_json::json!({ "port": port, "code": code }).to_string(),
        Err(error) => serde_json::json!({ "error": error }).to_string(),
    }
}

/// JSON for the import calls: `{"path":"…"}` or `{"error":"…"}`.
pub fn path_result_json(r: Result<String, String>) -> String {
    match r {
        Ok(path) => serde_json::json!({ "path": path }).to_string(),
        Err(error) => serde_json::json!({ "error": error }).to_string(),
    }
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

    #[test]
    fn start_result_json_ok() {
        let v: serde_json::Value = serde_json::from_str(&start_result_json(Ok((4242, "abc".into())))).unwrap();
        assert_eq!(v["port"], 4242);
        assert_eq!(v["code"], "abc");
        assert!(v.get("error").is_none());
    }

    #[test]
    fn start_result_json_error() {
        let v: serde_json::Value = serde_json::from_str(&start_result_json(Err("bad \"x\"".into()))).unwrap();
        assert_eq!(v["error"], "bad \"x\"");
        assert!(v.get("port").is_none());
        let p: serde_json::Value = serde_json::from_str(&path_result_json(Ok("받은 파일/a.md".into()))).unwrap();
        assert_eq!(p["path"], "받은 파일/a.md");
        let e: serde_json::Value = serde_json::from_str(&path_result_json(Err("no".into()))).unwrap();
        assert_eq!(e["error"], "no");
    }

    // Relies on the process-global server (`RUNNING`): no other test may call `start`.
    #[test]
    fn start_twice_returns_same_port() {
        let t = TmpDir::new();
        assert_eq!(launch_code(), "", "no code before the start");
        assert!(import_text_now("t", "x").is_err(), "no import before the start");
        let (port, code) = start(dirs(&t, false)).unwrap();
        let (port2, code2) = start(dirs(&t, false)).unwrap();
        assert_ne!(port, 0);
        assert_eq!(port, port2);
        assert_ne!(code, code2, "a second start gives a fresh code");
        assert_ne!(launch_code(), "");
        let path = import_text_now("공유", "본문").unwrap();
        assert!(t.0.join("phone-notes").join(&path).is_file(), "{path}");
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

    /// A port that was free a moment ago.
    fn free_port() -> u16 {
        std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn the_first_port_is_remembered_and_tried_first() {
        let t = TmpDir::new();
        let d = dirs(&t, false);
        let first = run_mobile(dirs(&t, false)).await.unwrap();
        assert_eq!(read_home_port(&d.data_dir), Some(first.port), "the first start remembers its port");
        // Same address next time when it is free (the page's saved browser data stays with it).
        let home = free_port();
        std::fs::write(home_port_file(&d.data_dir), home.to_string()).unwrap();
        let again = run_mobile(dirs(&t, false)).await.unwrap();
        assert_eq!(again.port, home, "the remembered port comes first");
        // Taken (the server above still holds it): another port, and home stays as it was.
        let third = run_mobile(dirs(&t, false)).await.unwrap();
        assert_ne!(third.port, home);
        assert_eq!(read_home_port(&d.data_dir), Some(home), "home is kept for the next start");
    }

    #[test]
    fn a_damaged_port_file_is_ignored() {
        let t = TmpDir::new();
        let data = t.0.join("d");
        std::fs::create_dir_all(&data).unwrap();
        for bad in ["", "abc", "0", "70000", "-1"] {
            std::fs::write(home_port_file(&data), bad).unwrap();
            assert_eq!(read_home_port(&data), None, "{bad:?}");
        }
        std::fs::write(home_port_file(&data), " 8123\n").unwrap();
        assert_eq!(read_home_port(&data), Some(8123));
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
