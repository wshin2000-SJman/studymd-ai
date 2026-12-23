//! The app's own log: `<data_dir>/logs/app.log`, so a problem on a PC without a console
//! (Windows release builds) leaves something the user can send (S-M5).
//!
//! - One line per entry: `2026-12-24T10:00:00Z LEVEL area: message`. Extra lines of the same
//!   entry (a backtrace, a stack) follow, indented by two spaces.
//! - Rotates at 1 MB and keeps 5 files (`app.log`, `app.log.1` … `app.log.4`).
//! - Every line goes through `redact` first: API keys, the session token, the launch secret and
//!   anything that looks like a key are masked. Callers never pass note or draft text, only
//!   paths, sizes and error messages.
//! - Never panics and never blocks for long: a failed write falls back to stderr.
//! - Also written to stderr (nowhere on Windows release, which has no console).

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

pub const LOG_DIR: &str = "logs";
pub const LOG_FILE: &str = "app.log";
pub const MAX_BYTES: u64 = 1024 * 1024;
/// `app.log` plus `app.log.1` … `app.log.4`.
pub const KEEP_FILES: usize = 5;
const MASK: &str = "[hidden]";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
        }
    }
}

// ---------------------------------------------------------------------------
// Redaction

/// Exact secrets of this run (session token, launch secret, API keys seen in settings).
/// Kept for the whole run, so an old key stays masked after it was changed.
static SECRETS: RwLock<BTreeSet<String>> = RwLock::new(BTreeSet::new());

/// Masks `s` in every later log line. Short values (under 8 characters) are ignored: masking
/// them would hide ordinary words, and they are not real keys.
pub fn register_secret(s: &str) {
    let s = s.trim();
    if s.chars().count() < 8 {
        return;
    }
    let mut g = SECRETS.write().unwrap_or_else(|p| p.into_inner());
    if !g.contains(s) {
        g.insert(s.to_string());
    }
}

/// Key prefixes of the usual AI providers (OpenAI, Anthropic, OpenRouter: `sk-`; Google: `AIza`; …).
const KEY_PREFIXES: &[&str] = &["sk-", "sk_", "AIza", "gsk_", "xai-", "ghp_", "github_pat_", "hf_"];

/// Field names whose value is a secret (`name=value`, `"name": "value"`, `name: value`).
const SECRET_FIELDS: &[&str] = &[
    "api_key",
    "api-key",
    "apikey",
    "x-api-key",
    "x-goog-api-key",
    "x-studymd-token",
    "access_token",
    "refresh_token",
    "session_token",
    "launch_secret",
    "mtl_session",
    "authorization",
    "password",
    "secret",
    "token",
    "launch",
    "key",
];

fn is_key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Masks keys and tokens in one log line (or entry). Applied to everything the log writes,
/// including lines from the browser and lines read back for "Copy diagnostic info".
pub fn redact(input: &str) -> String {
    let mut s = input.to_string();
    {
        let g = SECRETS.read().unwrap_or_else(|p| p.into_inner());
        // Longest first, so a secret that contains another is masked whole.
        let mut list: Vec<&String> = g.iter().collect();
        list.sort_by_key(|x| std::cmp::Reverse(x.len()));
        for secret in list {
            if s.contains(secret.as_str()) {
                s = s.replace(secret.as_str(), MASK);
            }
        }
    }
    let s = mask_prefixed_keys(&s);
    let s = mask_secret_fields(&s);
    mask_long_tokens(&s)
}

fn mask_prefixed_keys(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    'outer: while i < chars.len() {
        let boundary = i == 0 || !is_key_char(chars[i - 1]);
        if boundary {
            for p in KEY_PREFIXES {
                let pc: Vec<char> = p.chars().collect();
                if chars[i..].starts_with(&pc) {
                    let mut j = i + pc.len();
                    while j < chars.len() && is_key_char(chars[j]) {
                        j += 1;
                    }
                    if j - i - pc.len() >= 8 {
                        out.push_str(p);
                        out.push_str("***");
                        i = j;
                        continue 'outer;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn mask_secret_fields(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let lower: Vec<char> = chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        let boundary = i == 0 || !(chars[i - 1].is_ascii_alphanumeric() || chars[i - 1] == '_');
        let mut done = false;
        if boundary {
            // "Bearer <token>"
            let bearer: Vec<char> = "bearer ".chars().collect();
            if lower[i..].starts_with(&bearer) {
                let mut j = i + bearer.len();
                while j < chars.len() && chars[j] == ' ' {
                    j += 1;
                }
                let start = j;
                while j < chars.len() && !is_value_end(chars[j]) {
                    j += 1;
                }
                if j > start {
                    out.extend(&chars[i..start]);
                    out.push_str("***");
                    i = j;
                    done = true;
                }
            }
            if !done {
                for name in SECRET_FIELDS {
                    let nc: Vec<char> = name.chars().collect();
                    if !lower[i..].starts_with(&nc) {
                        continue;
                    }
                    let mut j = i + nc.len();
                    // The name must end here (`keyboard` is not `key`).
                    if j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_' || chars[j] == '-') {
                        continue;
                    }
                    if j < chars.len() && (chars[j] == '"' || chars[j] == '\'') {
                        j += 1;
                    }
                    while j < chars.len() && chars[j] == ' ' {
                        j += 1;
                    }
                    if j >= chars.len() || (chars[j] != '=' && chars[j] != ':') {
                        continue;
                    }
                    j += 1;
                    while j < chars.len() && chars[j] == ' ' {
                        j += 1;
                    }
                    if j < chars.len() && (chars[j] == '"' || chars[j] == '\'') {
                        j += 1;
                    }
                    let lower_rest: String = lower[j..].iter().take(7).collect();
                    if lower_rest == "bearer " {
                        j += 7;
                    }
                    let start = j;
                    let mask: Vec<char> = MASK.chars().collect();
                    if chars[start..].starts_with(&mask) {
                        break; // already masked (a registered secret)
                    }
                    while j < chars.len() && !is_value_end(chars[j]) {
                        j += 1;
                    }
                    if j > start {
                        out.extend(&chars[i..start]);
                        out.push_str("***");
                        i = j;
                        done = true;
                    }
                    break;
                }
            }
        }
        if !done {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn is_value_end(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '&' | ',' | ';' | '}' | ']' | ')' | '<' | '>')
}

/// A run of 32+ key characters that is all lowercase hex (tokens, hashes) or mixes upper case,
/// lower case and digits (most API keys). Ordinary words and folder names are left alone.
fn mask_long_tokens(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        if is_key_char(chars[i]) {
            let mut j = i;
            while j < chars.len() && is_key_char(chars[j]) {
                j += 1;
            }
            let run = &chars[i..j];
            let alnum: Vec<&char> = run.iter().filter(|c| c.is_ascii_alphanumeric()).collect();
            let hex = alnum.len() >= 32 && alnum.iter().all(|c| c.is_ascii_digit() || ('a'..='f').contains(*c) || ('A'..='F').contains(*c));
            let mixed = run.len() >= 32
                && run.iter().any(|c| c.is_ascii_uppercase())
                && run.iter().any(|c| c.is_ascii_lowercase())
                && run.iter().any(|c| c.is_ascii_digit());
            if hex || mixed {
                out.push_str(MASK);
            } else {
                out.extend(run);
            }
            i = j;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Lines and the log file

pub fn now_stamp() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

/// `stamp LEVEL area: message`; further lines of `message` are indented by two spaces.
pub fn format_entry(stamp: &str, level: Level, area: &str, message: &str) -> String {
    let mut lines = message.lines();
    let first = lines.next().unwrap_or("");
    let mut out = format!("{stamp} {} {area}: {first}\n", level.as_str());
    for l in lines {
        out.push_str("  ");
        out.push_str(l);
        out.push('\n');
    }
    redact(&out)
}

pub struct LogFile {
    dir: PathBuf,
    file: Option<File>,
    size: u64,
    max_bytes: u64,
}

impl LogFile {
    pub fn open(dir: &Path) -> Self {
        Self::with_limit(dir, MAX_BYTES)
    }

    pub fn with_limit(dir: &Path, max_bytes: u64) -> Self {
        let mut lf = LogFile { dir: dir.to_path_buf(), file: None, size: 0, max_bytes };
        lf.reopen();
        lf
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(LOG_FILE)
    }

    fn reopen(&mut self) {
        let _ = fs::create_dir_all(&self.dir);
        self.file = OpenOptions::new().create(true).append(true).open(self.path()).ok();
        self.size = fs::metadata(self.path()).map(|m| m.len()).unwrap_or(0);
    }

    /// `app.log.3` -> `.4`, … , `app.log` -> `app.log.1`; the oldest falls off.
    fn rotate(&mut self) {
        self.file = None;
        let name = |n: usize| {
            if n == 0 {
                self.dir.join(LOG_FILE)
            } else {
                self.dir.join(format!("{LOG_FILE}.{n}"))
            }
        };
        let _ = fs::remove_file(name(KEEP_FILES - 1));
        for n in (0..KEEP_FILES - 1).rev() {
            let from = name(n);
            if from.exists() {
                let to = name(n + 1);
                let _ = fs::remove_file(&to); // Windows: rename does not replace
                let _ = fs::rename(&from, &to);
            }
        }
        self.reopen();
    }

    /// Appends an already formatted (and redacted) entry. False when it could not be written.
    pub fn write_entry(&mut self, entry: &str) -> bool {
        let len = entry.len() as u64;
        if self.size > 0 && self.size + len > self.max_bytes {
            self.rotate();
        }
        if self.file.is_none() {
            self.reopen();
        }
        let Some(f) = self.file.as_mut() else { return false };
        match f.write_all(entry.as_bytes()) {
            Ok(()) => {
                self.size += len;
                true
            }
            Err(_) => {
                self.file = None;
                false
            }
        }
    }
}

struct Sink {
    file: Option<LogFile>,
    /// Entries from before `init` (settings are read before the data folder is known).
    pending: Vec<String>,
}

const MAX_PENDING: usize = 200;

static LOG: Mutex<Sink> = Mutex::new(Sink { file: None, pending: Vec::new() });

/// Starts writing to `<data_dir>/logs/app.log`, beginning with the entries made before.
pub fn init(data_dir: &Path) {
    let mut lf = LogFile::open(&data_dir.join(LOG_DIR));
    let mut g = LOG.lock().unwrap_or_else(|p| p.into_inner());
    for e in std::mem::take(&mut g.pending) {
        lf.write_entry(&e);
    }
    g.file = Some(lf);
}

pub fn log_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LOG_DIR)
}

fn to_stderr(entry: &str) {
    // Not eprint!: it panics when stderr is gone.
    let _ = std::io::stderr().write_all(entry.as_bytes());
}

fn write_global(entry: &str, wait: bool) {
    let mut written = false;
    let guard = if wait {
        Some(LOG.lock().unwrap_or_else(|p| p.into_inner()))
    } else {
        // From the panic hook: the panicking thread may hold the lock already. Wait a little, then
        // give up on the file rather than hang.
        let end = Instant::now() + Duration::from_millis(200);
        loop {
            match LOG.try_lock() {
                Ok(g) => break Some(g),
                Err(std::sync::TryLockError::Poisoned(p)) => break Some(p.into_inner()),
                Err(std::sync::TryLockError::WouldBlock) if Instant::now() < end => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break None,
            }
        }
    };
    if let Some(mut g) = guard {
        let sink = &mut *g;
        match sink.file.as_mut() {
            Some(lf) => written = lf.write_entry(entry),
            None if sink.pending.len() < MAX_PENDING => sink.pending.push(entry.to_string()),
            None => {}
        }
    }
    if !written || cfg!(debug_assertions) || cfg!(not(windows)) {
        to_stderr(entry);
    }
}

pub fn log(level: Level, area: &str, message: &str) {
    write_global(&format_entry(&now_stamp(), level, area, message), true);
}

pub fn info(area: &str, message: &str) {
    log(Level::Info, area, message);
}

pub fn warn(area: &str, message: &str) {
    log(Level::Warn, area, message);
}

pub fn error(area: &str, message: &str) {
    log(Level::Error, area, message);
}

// ---------------------------------------------------------------------------
// Panics

/// The log entry for a panic: message, where it happened, and the backtrace.
/// The backtrace is cut to `PANIC_BACKTRACE_LINES` lines, so "Copy diagnostic info" (the last 200
/// log lines) still shows the panic line itself.
pub fn panic_message(payload: &str, location: Option<String>, backtrace: &str) -> String {
    let at = location.unwrap_or_else(|| "unknown place".into());
    let lines: Vec<&str> = backtrace.lines().collect();
    let mut bt = lines.iter().take(PANIC_BACKTRACE_LINES).copied().collect::<Vec<_>>().join("\n");
    if lines.len() > PANIC_BACKTRACE_LINES {
        bt.push_str(&format!("\n…({} more backtrace lines)", lines.len() - PANIC_BACKTRACE_LINES));
    }
    format!("the app hit an internal error (panic) at {at}: {payload}\n{bt}")
}

pub const PANIC_BACKTRACE_LINES: usize = 80;

/// Writes every panic (message, location, backtrace) to the log, then runs the default hook.
/// Release builds use `panic = "abort"`: the hook still runs first, then the process stops.
pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "(no message)".into());
        let location = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
        let bt = std::backtrace::Backtrace::force_capture().to_string();
        let msg = panic_message(&payload, location, &bt);
        write_global(&format_entry(&now_stamp(), Level::Error, "panic", &msg), false);
        default(info);
    }));
}

// ---------------------------------------------------------------------------
// Reading back ("Copy diagnostic info")

/// The last `n` lines of the log (older files first when `app.log` alone has fewer), redacted
/// once more in case an older version wrote something unmasked.
pub fn tail(dir: &Path, n: usize) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for k in 0..KEEP_FILES {
        if lines.len() >= n {
            break;
        }
        let p = if k == 0 { dir.join(LOG_FILE) } else { dir.join(format!("{LOG_FILE}.{k}")) };
        let Ok(bytes) = fs::read(&p) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        let mut older: Vec<String> = text.lines().map(str::to_string).collect();
        older.append(&mut lines);
        lines = older;
    }
    let skip = lines.len().saturating_sub(n);
    // Only the kept lines are redacted (a full 1 MB file would be slow to scan).
    lines.split_off(skip).iter().map(|l| redact(l)).collect()
}

// ---------------------------------------------------------------------------
// Lines from the browser (`POST /api/client-log`)

pub const CLIENT_PER_MINUTE: u32 = 20;
pub const CLIENT_MAX_MESSAGE: usize = 4 * 1024;
pub const CLIENT_MAX_STACK: usize = 8 * 1024;

pub struct RateLimit {
    window_start: Option<Instant>,
    count: u32,
    dropped: u64,
    per_window: u32,
    window: Duration,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admit {
    /// Write it; `dropped` lines were refused since the last one written.
    Yes { dropped: u64 },
    No,
}

impl RateLimit {
    pub const fn new(per_window: u32, window: Duration) -> Self {
        RateLimit { window_start: None, count: 0, dropped: 0, per_window, window }
    }

    pub fn admit(&mut self, now: Instant) -> Admit {
        let fresh = match self.window_start {
            Some(s) => now.duration_since(s) >= self.window,
            None => true,
        };
        if fresh {
            self.window_start = Some(now);
            self.count = 0;
        }
        if self.count >= self.per_window {
            self.dropped += 1;
            return Admit::No;
        }
        self.count += 1;
        let dropped = std::mem::take(&mut self.dropped);
        Admit::Yes { dropped }
    }
}

pub static CLIENT_LIMIT: Mutex<RateLimit> = Mutex::new(RateLimit::new(CLIENT_PER_MINUTE, Duration::from_secs(60)));

/// Cuts `s` to at most `max` bytes on a character boundary.
pub fn cap(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…(cut)", &s[..end])
}

/// Only the path of a page address: no query (the launch link carries a secret), no fragment.
pub fn path_only(url: &str) -> String {
    let after_origin = match url.find("://") {
        Some(i) => {
            let rest = &url[i + 3..];
            rest.find('/').map(|j| &rest[j..]).unwrap_or("/")
        }
        None => url,
    };
    let end = after_origin.find(['?', '#']).unwrap_or(after_origin.len());
    cap(&after_origin[..end], 200)
}

/// The message of one browser log line (stack on the following lines).
pub fn client_message(message: &str, stack: Option<&str>, url: Option<&str>) -> String {
    let one_line = cap(message, CLIENT_MAX_MESSAGE).replace(['\r', '\n'], " ");
    let mut out = one_line;
    if let Some(u) = url.filter(|u| !u.is_empty()) {
        out.push_str(&format!(" (page {})", path_only(u)));
    }
    if let Some(st) = stack.filter(|s| !s.trim().is_empty()) {
        out.push('\n');
        out.push_str(&cap(st, CLIENT_MAX_STACK));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-tmp")
            .join(format!("applog-{tag}-{}", rand::random::<u64>()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn redacts_provider_keys() {
        let line = "upstream said: invalid key sk-proj-AbCdEf1234567890xyz and AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUv";
        let r = redact(line);
        assert!(!r.contains("AbCdEf1234567890"), "{r}");
        assert!(!r.contains("SyA1b2C3d4E5f6"), "{r}");
        assert!(r.contains("sk-***") && r.contains("AIza***"), "{r}");
        assert!(r.starts_with("upstream said: invalid key"), "{r}");
    }

    #[test]
    fn redacts_fields_and_bearer() {
        let cases = [
            ("api_key=abc123secret", "abc123secret"),
            ("{\"api_key\": \"hunter2hunter2\"}", "hunter2hunter2"),
            ("Authorization: Bearer eyJhbGciOi.payload.sig", "eyJhbGciOi"),
            ("x-goog-api-key: plainvalue99", "plainvalue99"),
            ("GET /?launch=0123abcd&x=1", "0123abcd"),
            ("token=short1", "short1"),
            ("password: 'p@ss w'", "p@ss"),
        ];
        for (line, secret) in cases {
            let r = redact(line);
            assert!(!r.contains(secret), "{line} -> {r}");
            assert!(r.contains("***"), "{line} -> {r}");
        }
    }

    #[test]
    fn registered_secrets_are_masked_exactly() {
        register_secret("my-very-own-test-session-value");
        register_secret("short"); // ignored: too short to be a real key
        let r = redact("cookie mtl_x my-very-own-test-session-value end; short word");
        assert!(!r.contains("my-very-own-test-session-value"), "{r}");
        assert_eq!(redact("token=my-very-own-test-session-value!"), "token=[hidden]!");
        assert!(r.contains("short word"), "{r}");
    }

    #[test]
    fn long_tokens_are_masked_but_paths_and_words_stay() {
        let hex = "a".repeat(20) + &"0123456789abcdef".repeat(3);
        let r = redact(&format!("session {hex} ok"));
        assert_eq!(r, "session [hidden] ok");
        let mixed = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7c";
        assert_eq!(redact(&format!("k {mixed}")), "k [hidden]");
        let path = "/Users/someone/Documents/My Tiny Library notes/2026-12-24-hardening-design-notes-folder/a.md";
        assert_eq!(redact(path), path);
        let words = "WARN history: couldn't keep an earlier version of a note: keyboard monkey";
        assert_eq!(redact(words), words);
        // A key word without a value is not a field.
        assert_eq!(redact("missing key for gemini"), "missing key for gemini");
    }

    #[test]
    fn entry_format_and_continuation_lines() {
        let e = format_entry("2026-12-24T10:00:00Z", Level::Warn, "history", "first\nsecond");
        assert_eq!(e, "2026-12-24T10:00:00Z WARN history: first\n  second\n");
        let e = format_entry("2026-12-24T10:00:00Z", Level::Error, "ui", "bad key sk-ABCDEFGH12345678");
        assert_eq!(e, "2026-12-24T10:00:00Z ERROR ui: bad key sk-***\n");
    }

    #[test]
    fn rotates_and_keeps_five_files() {
        let dir = tmp("rotate");
        let mut lf = LogFile::with_limit(&dir, 100);
        for i in 0..20 {
            let line = format!("{i:02} {}\n", "x ".repeat(28));
            assert_eq!(line.len(), 60);
            assert!(lf.write_entry(&line));
        }
        let mut names: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, vec!["app.log", "app.log.1", "app.log.2", "app.log.3", "app.log.4"]);
        for n in &names {
            assert!(fs::metadata(dir.join(n)).unwrap().len() <= 100);
        }
        // The newest line is in app.log; tail reads across files, newest last.
        let t = tail(&dir, 3);
        assert_eq!(t.len(), 3);
        assert!(t[2].starts_with("19 "), "{t:?}");
        assert!(t[1].starts_with("18 "), "{t:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_redacts_what_it_reads() {
        let dir = tmp("tail");
        fs::write(dir.join(LOG_FILE), "old line api_key=leaked123\nnew line\n").unwrap();
        let t = tail(&dir, 200);
        assert_eq!(t, vec!["old line api_key=***".to_string(), "new line".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rate_limit_drops_and_reports_count() {
        let mut rl = RateLimit::new(3, Duration::from_secs(60));
        let t0 = Instant::now();
        for _ in 0..3 {
            assert_eq!(rl.admit(t0), Admit::Yes { dropped: 0 });
        }
        assert_eq!(rl.admit(t0), Admit::No);
        assert_eq!(rl.admit(t0 + Duration::from_secs(10)), Admit::No);
        assert_eq!(rl.admit(t0 + Duration::from_secs(61)), Admit::Yes { dropped: 2 });
        assert_eq!(rl.admit(t0 + Duration::from_secs(62)), Admit::Yes { dropped: 0 });
    }

    #[test]
    fn client_message_caps_and_strips_query() {
        let m = client_message("boom\nline2", Some("at f (x.js:1:2)\nat g"), Some("http://127.0.0.1:8000/?launch=abc#x"));
        assert_eq!(m, "boom line2 (page /)\nat f (x.js:1:2)\nat g");
        let long = "가".repeat(3000); // 9000 bytes
        let m = client_message(&long, None, None);
        assert!(m.len() <= CLIENT_MAX_MESSAGE + "…(cut)".len());
        assert!(m.ends_with("…(cut)"));
        assert_eq!(path_only("/notes/a?b=1"), "/notes/a");
    }

    #[test]
    fn panic_entry_has_message_location_and_backtrace() {
        let m = panic_message("index out of bounds", Some("src/x.rs:1:2".into()), "   0: frame_one\n   1: frame_two");
        let e = format_entry("2026-12-24T10:00:00Z", Level::Error, "panic", &m);
        assert!(e.starts_with("2026-12-24T10:00:00Z ERROR panic: the app hit an internal error (panic) at src/x.rs:1:2: index out of bounds\n"), "{e}");
        assert!(e.contains("\n     0: frame_one\n"), "{e}");
        let long: String = (0..200).map(|i| format!("  {i}: f\n")).collect();
        let m = panic_message("x", None, &long);
        assert_eq!(m.lines().count(), 1 + PANIC_BACKTRACE_LINES + 1);
        assert!(m.ends_with("…(120 more backtrace lines)"), "{m}");
    }
}
