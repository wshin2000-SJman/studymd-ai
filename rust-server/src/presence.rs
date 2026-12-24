//! Presence connection (S-M7): an open app window keeps `GET /api/presence` open (a server-sent
//! events stream that never ends by itself). While at least one is open the server never stops
//! for being idle. A closed window drops its connection at once; a frozen tab, a sleeping laptop
//! or Modern Standby keep it open, unlike the 30 s heartbeat timer, which they pause.
//!
//! The server stops when no presence connection and no heartbeat (`/api/health` with
//! `X-MTL-Heartbeat`, still sent by every window and the only signal from older windows) has been
//! seen for the idle limit (3 minutes). `--no-browser` and the dev server never stop by themselves.

use std::convert::Infallible;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::StreamExt;

use crate::server::AppState;

/// At most this many presence connections at once (one per window; browsers share one per site).
pub(crate) const MAX_PRESENCE: usize = 32;
/// A comment line this often: a window that is gone is noticed when the write fails.
const PING_EVERY: Duration = Duration::from_secs(15);

/// Counts one open connection while it lives; dropping it (the window went away) counts it out
/// and starts the idle time from now.
struct PresenceGuard {
    state: Arc<AppState>,
    /// Keeps the stream open: it ends only when the client goes away.
    _tx: mpsc::Sender<Result<Event, Infallible>>,
}

impl Drop for PresenceGuard {
    fn drop(&mut self) {
        self.state.presence_open.fetch_sub(1, Ordering::Relaxed);
        self.state.touch();
    }
}

pub(crate) fn open_count(state: &AppState) -> usize {
    state.presence_open.load(Ordering::Relaxed)
}

/// `GET /api/presence` (needs the token, like every API call).
pub async fn presence(State(state): State<Arc<AppState>>) -> Response {
    if state.presence_open.fetch_add(1, Ordering::Relaxed) >= MAX_PRESENCE {
        state.presence_open.fetch_sub(1, Ordering::Relaxed);
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({ "detail": crate::tr!("열린 창이 너무 많습니다.", "Too many windows are open.") })),
        )
            .into_response();
    }
    state.had_client.store(true, Ordering::Relaxed);
    state.touch();
    let (tx, rx) = mpsc::channel(1);
    let _ = tx.try_send(Ok(Event::default().event("hello").data("ok")));
    let guard = PresenceGuard { state, _tx: tx };
    let stream = ReceiverStream::new(rx).map(move |e| {
        let _alive = &guard;
        e
    });
    let mut resp = Sse::new(stream).keep_alive(KeepAlive::new().interval(PING_EVERY)).into_response();
    resp.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    resp
}

/// Whether the idle watchdog should stop the server now. `idle` counts from the last heartbeat
/// or the moment the last presence connection closed; an open presence connection means "never".
pub(crate) fn should_exit(idle: Duration, presence_open: usize, had_client: bool, limits: IdleLimits) -> bool {
    presence_open == 0 && idle > if had_client { limits.after_window } else { limits.no_window }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct IdleLimits {
    /// After the last window went away.
    pub after_window: Duration,
    /// When no window ever connected (the browser failed to open).
    pub no_window: Duration,
    /// How often the watchdog looks.
    pub check_every: Duration,
}

pub(crate) const DEFAULT_LIMITS: IdleLimits = IdleLimits {
    after_window: Duration::from_secs(180),
    no_window: Duration::from_secs(600),
    check_every: Duration::from_secs(15),
};

/// The watchdog's limits, or `None` when the server must never stop by itself (`--no-browser`,
/// the dev server). Debug builds only: `MTL_IDLE_EXIT_SECS=<n>` turns the watchdog on with an
/// n-second limit even with `--no-browser` (browser checks of the presence connection).
pub(crate) fn idle_limits(no_browser: bool, dev_mode: bool, test_secs: Option<&str>, debug_build: bool) -> Option<IdleLimits> {
    if debug_build {
        if let Some(n) = test_secs.and_then(|s| s.trim().parse::<u64>().ok()).filter(|n| *n > 0) {
            let limit = Duration::from_secs(n);
            return Some(IdleLimits {
                after_window: limit,
                no_window: limit,
                check_every: Duration::from_secs((n / 4).clamp(1, 15)),
            });
        }
    }
    if no_browser || dev_mode {
        None
    } else {
        Some(DEFAULT_LIMITS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_open_presence_connection_never_exits() {
        let l = DEFAULT_LIMITS;
        assert!(!should_exit(Duration::from_secs(10 * 3600), 1, true, l), "asleep all night");
        assert!(!should_exit(Duration::from_secs(60), 0, true, l));
        assert!(should_exit(Duration::from_secs(181), 0, true, l));
        assert!(!should_exit(Duration::from_secs(300), 0, false, l));
        assert!(should_exit(Duration::from_secs(601), 0, false, l));
    }

    #[test]
    fn limits_by_mode() {
        assert_eq!(idle_limits(false, false, None, false), Some(DEFAULT_LIMITS));
        assert_eq!(idle_limits(true, false, None, false), None);
        assert_eq!(idle_limits(false, true, None, true), None);
        // The test switch is read by debug builds only.
        assert_eq!(idle_limits(true, false, Some("8"), false), None);
        let t = idle_limits(true, false, Some("8"), true).unwrap();
        assert_eq!((t.after_window, t.check_every), (Duration::from_secs(8), Duration::from_secs(2)));
        assert_eq!(idle_limits(true, false, Some("x"), true), None);
    }
}
