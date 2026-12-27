use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

#[cfg(windows)]
use crate::config::no_console_window;
use crate::config::{atomic_write_bytes, ConfigManager};
use crate::launch::InstanceInfo;
use crate::server::{
    bind_listener, build_app, generate_token, home_port_for, housekeeping, read_instance, AppState,
};
use crate::{applog, both, launch, plugins, presence, sync};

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
        let _ = no_console_window(&mut Command::new(crate::config::system32_exe("cmd.exe")))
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

pub async fn run_desktop() {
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
        view_tickets: crate::htmlview::ViewTickets::new(),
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
        sync: sync::SyncRuntime::new(),
    });
    // Without a console window there is nothing to close, so stop when the app window is gone.
    // Not with --no-browser or the dev server, where the user stops it by hand.
    let idle_test = std::env::var("MTL_IDLE_EXIT_SECS").ok();
    if let Some(limits) = presence::idle_limits(no_browser, dev_mode, idle_test.as_deref(), cfg!(debug_assertions)) {
        spawn_idle_watchdog(Arc::clone(&state), limits);
    }

    // A plugin update stopped between its two renames left the plugin folder empty: put the old
    // version back (or finish the cleanup) before any page can ask for plugin files (A7).
    {
        let plugins_dir = state.config.data_dir.join("plugins");
        let _ = tokio::task::spawn_blocking(move || crate::plugins::recover_unfinished_updates(&plugins_dir)).await;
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
    use crate::server::tests::TmpDir;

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

}
