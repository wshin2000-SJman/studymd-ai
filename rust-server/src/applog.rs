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

use std::collections::{BTreeSet, VecDeque};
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

/// One-time values (launch codes, view tickets) registered last, oldest first. Only the last
/// [`ONE_TIME_KEPT`] launch codes (or [`TICKETS_KEPT`] view tickets) stay masked by value, so the
/// list does not grow with every start; older ones are used up or expired anyway (and `launch=`
/// values are masked by field name too).
static ONE_TIME: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
static TICKETS: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
const ONE_TIME_KEPT: usize = 16;
/// As many as the html view keeps alive at once (`TicketStore`, 64).
const TICKETS_KEPT: usize = 64;

/// Like [`register_secret`], for values that stop working soon (launch codes).
pub fn register_one_time_secret(s: &str) {
    register_kept(s, &ONE_TIME, ONE_TIME_KEPT);
}

/// Like [`register_one_time_secret`] for html view tickets: up to 64 are alive at once, so the
/// last 64 stay masked.
pub fn register_view_ticket(s: &str) {
    register_kept(s, &TICKETS, TICKETS_KEPT);
}

fn register_kept(s: &str, queue: &Mutex<VecDeque<String>>, kept: usize) {
    let s = s.trim();
    if s.chars().count() < 8 {
        return;
    }
    let mut q = queue.lock().unwrap_or_else(|p| p.into_inner());
    let mut g = SECRETS.write().unwrap_or_else(|p| p.into_inner());
    if g.contains(s) {
        return; // already masked (maybe as a long-lived secret): leave it
    }
    g.insert(s.to_string());
    q.push_back(s.to_string());
    while q.len() > kept {
        if let Some(old) = q.pop_front() {
            g.remove(&old);
        }
    }
}

/// Key prefixes of the usual AI providers (OpenAI, Anthropic, OpenRouter: `sk-`; Google: `AIza`;
/// Replicate: `r8_`; …).
const KEY_PREFIXES: &[&str] = &["sk-", "sk_", "AIza", "gsk_", "xai-", "ghp_", "github_pat_", "hf_", "r8_"];

/// Field names whose value is a secret (`name=value`, `"name": "value"`, `name: value`,
/// `name%3Dvalue`, `\"name\":\"value\"`).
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
    "instance_secret",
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

/// `hay[i..]` starts with the ASCII `needle` (compared as given; pass a lowercased `hay` for a
/// case-insensitive match). No allocation: `redact` runs on every log line.
fn at(hay: &[char], i: usize, needle: &str) -> bool {
    let mut k = i;
    for n in needle.chars() {
        if k >= hay.len() || hay[k] != n {
            return false;
        }
        k += 1;
    }
    true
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
                if at(&chars, i, p) {
                    let mut j = i + p.len();
                    while j < chars.len() && is_key_char(chars[j]) {
                        j += 1;
                    }
                    if j - i - p.len() >= 8 {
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

fn skip_blanks(chars: &[char], mut j: usize) -> usize {
    while j < chars.len() && (chars[j] == ' ' || chars[j] == '\t') {
        j += 1;
    }
    j
}

/// An optional `"`, `'`, `\"` or `\'` at `j`.
fn skip_quote(chars: &[char], mut j: usize) -> usize {
    if j < chars.len() && chars[j] == '\\' && j + 1 < chars.len() && (chars[j + 1] == '"' || chars[j + 1] == '\'') {
        j += 1;
    }
    if j < chars.len() && (chars[j] == '"' || chars[j] == '\'') {
        j += 1;
    }
    j
}

/// The separator after a field name: `=`, `:`, or URL-encoded `%3D` / `%3A`. Answers the index
/// after it.
fn separator(lower: &[char], j: usize) -> Option<usize> {
    if j < lower.len() && (lower[j] == '=' || lower[j] == ':') {
        return Some(j + 1);
    }
    if at(lower, j, "%3d") || at(lower, j, "%3a") {
        return Some(j + 3);
    }
    None
}

fn value_end(chars: &[char], mut j: usize) -> usize {
    while j < chars.len() && !is_value_end(chars[j]) {
        j += 1;
    }
    j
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
            // "Bearer <token>" (space or tab)
            if at(&lower, i, "bearer") && i + 6 < chars.len() && (chars[i + 6] == ' ' || chars[i + 6] == '\t') {
                let start = skip_blanks(&chars, i + 6);
                let j = value_end(&chars, start);
                if j > start && !at(&chars, start, MASK) {
                    out.extend(&chars[i..start]);
                    out.push_str("***");
                    i = j;
                    done = true;
                }
            }
            if !done {
                for name in SECRET_FIELDS {
                    if !at(&lower, i, name) {
                        continue;
                    }
                    let mut j = i + name.len();
                    // The name must end here (`keyboard` is not `key`).
                    if j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_' || chars[j] == '-') {
                        continue;
                    }
                    j = skip_blanks(&chars, skip_quote(&chars, j));
                    let Some(after) = separator(&lower, j) else { continue };
                    let start = skip_quote(&chars, skip_blanks(&chars, after));
                    if at(&chars, start, MASK) {
                        break; // already masked (a registered secret)
                    }
                    let end = if *name == "authorization" {
                        // Any scheme ("Basic …", "Bearer …"): everything to the end of the line.
                        let mut e = start;
                        while e < chars.len() && chars[e] != '\n' && chars[e] != '"' && chars[e] != '\\' {
                            e += 1;
                        }
                        e
                    } else {
                        let mut v = start;
                        if at(&lower, v, "bearer") && v + 6 < chars.len() && (chars[v + 6] == ' ' || chars[v + 6] == '\t') {
                            v = skip_blanks(&chars, v + 6);
                        }
                        value_end(&chars, v)
                    };
                    if end > start {
                        out.extend(&chars[i..start]);
                        out.push_str("***");
                        i = end;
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
    c.is_whitespace() || matches!(c, '"' | '\'' | '\\' | '&' | ',' | ';' | '}' | ']' | ')' | '<' | '>')
}

/// A run of 32+ key characters that looks like a token: all hex (tokens, hashes), upper + lower
/// case + digits (most API keys), or letters and digits with no `-`/`_` at all. Ordinary words and
/// folder names are left alone, and so is a note file name (`….md`).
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
            let alnum = run.iter().filter(|c| c.is_ascii_alphanumeric()).count();
            let hex = alnum >= 32 && run.iter().all(|c| c.is_ascii_hexdigit() || *c == '-' || *c == '_');
            let upper = run.iter().any(|c| c.is_ascii_uppercase());
            let lower = run.iter().any(|c| c.is_ascii_lowercase());
            let digit = run.iter().any(|c| c.is_ascii_digit());
            let mixed = run.len() >= 32 && upper && lower && digit;
            let plain = run.len() >= 32 && (upper || lower) && digit && !run.iter().any(|c| *c == '-' || *c == '_');
            let file_name = at(&chars, j, ".md");
            if (hex || mixed || plain) && !file_name {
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
    /// Rotation failed (another program holds app.log open on Windows): don't try again before this.
    blocked_until: Option<Instant>,
    /// The one "log full" line has been written while rotation is blocked.
    full_noted: bool,
    /// `fs::rename`, replaceable in tests.
    pub(crate) rename: fn(&Path, &Path) -> std::io::Result<()>,
}

/// Extra room for panic entries while rotation is blocked and app.log is at its cap.
pub const PANIC_ALLOWANCE: u64 = 256 * 1024;

/// While rotation is blocked, wait this long before trying again.
const ROTATE_RETRY: Duration = Duration::from_secs(60);

impl LogFile {
    pub fn open(dir: &Path) -> Self {
        Self::with_limit(dir, MAX_BYTES)
    }

    pub fn with_limit(dir: &Path, max_bytes: u64) -> Self {
        let mut lf = LogFile {
            dir: dir.to_path_buf(),
            file: None,
            size: 0,
            max_bytes,
            blocked_until: None,
            full_noted: false,
            rename: |a, b| fs::rename(a, b),
        };
        lf.reopen();
        lf
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(LOG_FILE)
    }

    fn numbered(&self, n: usize) -> PathBuf {
        if n == 0 {
            self.dir.join(LOG_FILE)
        } else {
            self.dir.join(format!("{LOG_FILE}.{n}"))
        }
    }

    fn reopen(&mut self) {
        let _ = fs::create_dir_all(&self.dir);
        self.file = OpenOptions::new().create(true).append(true).open(self.path()).ok();
        self.size = fs::metadata(self.path()).map(|m| m.len()).unwrap_or(0);
    }

    /// `app.log` is moved aside first (`app.log.rotating`). Only when that worked are the older
    /// files shifted (`.3` -> `.4`, …, the oldest falls off) and `.rotating` becomes `.1`. If
    /// `app.log` can't be moved (another program has it open), nothing else is touched.
    fn rotate(&mut self) -> bool {
        self.file = None;
        let rotating = self.dir.join(format!("{LOG_FILE}.rotating"));
        let _ = fs::remove_file(&rotating);
        if (self.rename)(&self.path(), &rotating).is_err() {
            self.reopen();
            return false;
        }
        let _ = fs::remove_file(self.numbered(KEEP_FILES - 1));
        for n in (1..KEEP_FILES - 1).rev() {
            let from = self.numbered(n);
            if from.exists() {
                let to = self.numbered(n + 1);
                let _ = fs::remove_file(&to); // Windows: rename does not replace
                let _ = (self.rename)(&from, &to);
            }
        }
        let _ = (self.rename)(&rotating, &self.numbered(1));
        self.reopen();
        true
    }

    /// Appends an already formatted (and redacted) entry. False when it was not written.
    pub fn write_entry(&mut self, entry: &str) -> bool {
        self.write_entry_at(entry, Instant::now(), false)
    }

    /// `panic`: a panic entry gets `PANIC_ALLOWANCE` more room past the blocked cap (it is the
    /// one line that matters, and with `panic = "abort"` there is no second chance).
    pub(crate) fn write_entry_at(&mut self, entry: &str, now: Instant, panic: bool) -> bool {
        let len = entry.len() as u64;
        if self.size > 0 && self.size + len > self.max_bytes {
            let may_try = self.blocked_until.map_or(true, |t| now >= t);
            if may_try {
                if self.rotate() {
                    self.blocked_until = None;
                    self.full_noted = false;
                } else {
                    self.blocked_until = Some(now + ROTATE_RETRY);
                }
            }
            // Rotation blocked: let app.log grow to twice the limit, then drop new lines after
            // one line that says so.
            let cap = self.max_bytes * 2 + if panic { PANIC_ALLOWANCE } else { 0 };
            if self.blocked_until.is_some() && self.size + len > cap {
                if !self.full_noted && !panic {
                    self.full_noted = true;
                    let note = format_entry(
                        &now_stamp(),
                        Level::Warn,
                        "log",
                        "log full, rotation blocked: app.log could not be renamed (another program may have it open); new lines are dropped until it can be",
                    );
                    self.append(&note);
                }
                return false;
            }
        }
        self.append(entry)
    }

    fn append(&mut self, entry: &str) -> bool {
        if self.file.is_none() {
            self.reopen();
        }
        let Some(f) = self.file.as_mut() else { return false };
        match f.write_all(entry.as_bytes()) {
            Ok(()) => {
                self.size += entry.len() as u64;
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

impl Sink {
    const fn new() -> Self {
        Sink { file: None, pending: Vec::new() }
    }

    /// True when written to the file; before `start` the entry is kept for later.
    fn write(&mut self, entry: &str, panic: bool) -> bool {
        match self.file.as_mut() {
            Some(lf) => lf.write_entry_at(entry, Instant::now(), panic),
            None => {
                if self.pending.len() < MAX_PENDING {
                    self.pending.push(entry.to_string());
                }
                false
            }
        }
    }

    fn start(&mut self, mut lf: LogFile) {
        for e in std::mem::take(&mut self.pending) {
            lf.write_entry(&e);
        }
        self.file = Some(lf);
    }

    fn started(&self) -> bool {
        self.file.is_some()
    }
}

static LOG: Mutex<Sink> = Mutex::new(Sink::new());

/// Starts writing to `<data_dir>/logs/app.log`, beginning with the entries made before.
pub fn init(data_dir: &Path) {
    let lf = LogFile::open(&data_dir.join(LOG_DIR));
    LOG.lock().unwrap_or_else(|p| p.into_inner()).start(lf);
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
    let mut started = true;
    if let Some(mut g) = guard {
        written = g.write(entry, !wait);
        started = g.started();
    }
    if !started && !wait {
        // A panic before the data folder is known: with `panic = "abort"` the buffer above would
        // be lost, so it also goes to a file next to the app or in the temp folder.
        write_early_panic(entry);
    }
    if !written || cfg!(debug_assertions) || cfg!(not(windows)) {
        to_stderr(entry);
    }
}

pub const EARLY_PANIC_FILE: &str = "MyTinyLibrary-startup-panic.log";

fn write_early_panic(entry: &str) {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
    for dir in early_panic_dirs(exe_dir, &std::env::temp_dir()) {
        if append_no_symlink(&dir.join(EARLY_PANIC_FILE), entry) {
            return;
        }
    }
}

/// Where an early panic goes: next to the app, then the temp folder. Not inside a macOS `.app`
/// bundle (a new file there breaks the bundle's code-signature seal).
pub(crate) fn early_panic_dirs(exe_dir: Option<PathBuf>, temp: &Path) -> Vec<PathBuf> {
    let in_bundle = |d: &Path| d.components().any(|c| c.as_os_str().to_string_lossy().ends_with(".app"));
    exe_dir
        .filter(|d| !in_bundle(d))
        .into_iter()
        .chain(std::iter::once(temp.to_path_buf()))
        .collect()
}

/// Appends to `path`, but never through a symlink (a shared temp folder may hold one planted
/// under the fixed name): a new file is created with `create_new`, an existing one must be a
/// plain file.
pub(crate) fn append_no_symlink(path: &Path, entry: &str) -> bool {
    let file = match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_file() => OpenOptions::new().append(true).open(path),
        Ok(_) => return false,
        Err(_) => OpenOptions::new().write(true).create_new(true).open(path),
    };
    file.and_then(|mut f| f.write_all(entry.as_bytes())).is_ok()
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

/// The panic payload as text.
pub fn payload_text(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "(no message)".into())
}

pub const PANIC_PAYLOAD_CHARS: usize = 300;
const TEXT_HIDDEN: &str = "[text hidden]";

/// Std's panic texts quote the data involved (`… of \`<the string>\``, `'가'`, Debug output in
/// `unwrap`/`expect`), and that can be note text. Every quoted span (`…`, '…', "…") becomes
/// `[text hidden]` (an unclosed quote hides the rest), then the text is cut to 300 characters.
pub fn sanitize_panic_payload(payload: &str) -> String {
    hide_quoted(payload, PANIC_PAYLOAD_CHARS)
}

/// Every quoted span (`…`, '…', "…") becomes `[text hidden]` (an unclosed quote hides the
/// rest); an unquoted token after "Unexpected token " (old `JSON.parse` text, the token is
/// part of the input) too. Then cut to `max_chars` characters. Used for panic messages and for
/// every line from the page, whose error texts can quote the data involved (note text).
pub fn hide_quoted(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '`' || c == '\'' || c == '"' {
            let close = chars[i + 1..].iter().position(|x| *x == c).map(|p| i + 1 + p);
            if let (Some(e), '`') = (close, c) {
                let inner: String = chars[i + 1..e].iter().collect();
                if STD_PHRASES.contains(&inner.as_str()) {
                    out.extend(&chars[i..=e]);
                    i = e + 1;
                    continue;
                }
            }
            out.push_str(TEXT_HIDDEN);
            i = match close {
                Some(e) => e + 1,
                None => chars.len(),
            };
            continue;
        }
        out.push(c);
        i += 1;
        if out.ends_with("Unexpected token ") && i < chars.len() && !matches!(chars[i], '`' | '\'' | '"') {
            while i < chars.len() && !chars[i].is_whitespace() && chars[i] != ',' {
                i += 1;
            }
            out.push_str(TEXT_HIDDEN);
        }
    }
    // Masked before cutting, so a cut can't leave half a key behind.
    let out = redact(&out);
    if out.chars().count() > max_chars {
        let cut: String = out.chars().take(max_chars).collect();
        return format!("{cut}…(cut)");
    }
    out
}

/// Fixed std phrases inside backticks that hold no user data: kept readable in panic texts.
const STD_PHRASES: &[&str] = &[
    "Option::unwrap()",
    "Option::expect()",
    "Result::unwrap()",
    "Result::expect()",
    "Result::unwrap_err()",
    "Result::expect_err()",
    "None",
    "Some",
    "Err",
    "Ok",
];

/// Page message and stack lines keep at most this many characters each.
pub const CLIENT_LINE_CHARS: usize = 300;

/// Backtrace lines kept: 80 in debug builds; 20 in release, whose frames have no names
/// (`strip = true`).
pub fn backtrace_cap(debug: bool) -> usize {
    if debug {
        PANIC_BACKTRACE_LINES
    } else {
        20
    }
}

/// The log entry for a panic: message, where it happened, and the backtrace (frames without a
/// name are left out, at most `cap` lines), so "Copy diagnostic info" (the last 200 log lines)
/// still shows the panic line itself.
pub fn panic_message(payload: &str, location: Option<String>, backtrace: &str, cap: usize) -> String {
    let at = location.unwrap_or_else(|| "unknown place".into());
    let lines: Vec<&str> = backtrace
        .lines()
        .filter(|l| !l.trim_end().ends_with("<unknown>") && !l.trim().is_empty())
        .collect();
    let mut bt = lines.iter().take(cap).copied().collect::<Vec<_>>().join("\n");
    if lines.len() > cap {
        bt.push_str(&format!("\n…({} more backtrace lines)", lines.len() - cap));
    }
    format!("the app hit an internal error (panic) at {at}: {payload}\n{bt}")
}

pub const PANIC_BACKTRACE_LINES: usize = 80;

/// Writes every panic (message without quoted data, location, backtrace) to the log, then runs
/// the default hook. Release builds use `panic = "abort"`: the hook still runs first, then the
/// process stops.
pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = sanitize_panic_payload(&payload_text(info.payload()));
        let location = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
        let bt = std::backtrace::Backtrace::force_capture().to_string();
        let msg = panic_message(&payload, location, &bt, backtrace_cap(cfg!(debug_assertions)));
        write_global(&format_entry(&now_stamp(), Level::Error, "panic", &msg), false);
        default(info);
    }));
}

// ---------------------------------------------------------------------------
// Reading back ("Copy diagnostic info")

/// The last `n` lines of the log (across the numbered files), redacted.
#[cfg(test)]
pub fn tail(dir: &Path, n: usize) -> Vec<String> {
    tail_with_panics(dir, n, 0).1
}

/// All lines of the log files, oldest first.
fn all_lines(dir: &Path) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for k in (0..KEEP_FILES).rev() {
        let p = if k == 0 { dir.join(LOG_FILE) } else { dir.join(format!("{LOG_FILE}.{k}")) };
        if let Ok(bytes) = fs::read(&p) {
            lines.extend(String::from_utf8_lossy(&bytes).lines().map(str::to_string));
        }
    }
    lines
}

/// The last `n` lines, plus up to `panics` of the newest panic entries (each with its indented
/// lines) that start before those `n` lines, so page errors can't push a panic out of
/// "Copy diagnostic info". Everything is redacted.
pub fn tail_with_panics(dir: &Path, n: usize, panics: usize) -> (Vec<Vec<String>>, Vec<String>) {
    let lines = all_lines(dir);
    let skip = lines.len().saturating_sub(n);
    let mut blocks: Vec<Vec<String>> = Vec::new();
    let mut i = skip;
    while i > 0 && blocks.len() < panics {
        i -= 1;
        if lines[i].contains(" ERROR panic: ") {
            let mut block = vec![redact(&lines[i])];
            let mut j = i + 1;
            while j < skip && lines[j].starts_with("  ") {
                block.push(redact(&lines[j]));
                j += 1;
            }
            blocks.push(block);
        }
    }
    blocks.reverse();
    let tail = lines[skip..].iter().map(|l| redact(l)).collect();
    (blocks, tail)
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
/// A page stack keeps at most this many lines (a few page errors must not push a server panic
/// out of the last 200 lines).
pub const CLIENT_STACK_LINES: usize = 20;

/// Line breaks a log viewer might show that `lines()` does not split on.
fn flatten_breaks(s: &str) -> String {
    s.replace(['\r', '\u{2028}', '\u{2029}', '\u{0085}'], " ")
}

/// The message of one browser log line (stack on the following lines).
pub fn client_message(message: &str, stack: Option<&str>, url: Option<&str>) -> String {
    let one_line = flatten_breaks(&cap(message, CLIENT_MAX_MESSAGE)).replace('\n', " ");
    let mut out = hide_quoted(&one_line, CLIENT_LINE_CHARS);
    if let Some(u) = url.filter(|u| !u.is_empty()) {
        out.push_str(&format!(" (page {})", flatten_breaks(&path_only(u))));
    }
    if let Some(st) = stack.filter(|s| !s.trim().is_empty()) {
        let st = flatten_breaks(&cap(st, CLIENT_MAX_STACK));
        let lines: Vec<&str> = st.lines().collect();
        out.push('\n');
        let kept: Vec<String> = lines.iter().take(CLIENT_STACK_LINES).map(|l| hide_quoted(l, CLIENT_LINE_CHARS)).collect();
        out.push_str(&kept.join("\n"));
        if lines.len() > CLIENT_STACK_LINES {
            out.push_str(&format!("\n…({} more lines)", lines.len() - CLIENT_STACK_LINES));
        }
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
    fn one_time_secrets_keep_only_the_last_16() {
        let codes: Vec<String> = (0..20).map(|i| format!("one-time-test-code-{i:02}-zz")).collect();
        for c in &codes {
            register_one_time_secret(c);
        }
        // The newest are masked (only the last 8 checked: other tests may register codes meanwhile).
        for c in &codes[12..] {
            assert!(!redact(&format!("x {c} y")).contains(c.as_str()), "{c} masked");
        }
        let g = SECRETS.read().unwrap();
        for c in &codes[..4] {
            assert!(!g.contains(c.as_str()), "{c} dropped from the list");
        }
        drop(g);
        // A long-lived secret registered the normal way is never dropped by one-time values.
        register_secret("long-lived-test-secret-value");
        register_one_time_secret("long-lived-test-secret-value");
        for i in 0..20 {
            register_one_time_secret(&format!("one-time-test-flush-{i:02}-zz"));
        }
        assert!(SECRETS.read().unwrap().contains("long-lived-test-secret-value"));
    }

    #[test]
    fn view_tickets_keep_the_last_64() {
        // A private queue: other tests register real tickets in `TICKETS` at the same time.
        assert_eq!(TICKETS_KEPT, 64);
        let queue = Mutex::new(VecDeque::new());
        let tickets: Vec<String> = (0..65).map(|i| format!("view-ticket-test-{i:02}-zzzzzz")).collect();
        for t in &tickets[..64] {
            register_kept(t, &queue, TICKETS_KEPT);
        }
        for t in &tickets[..64] {
            assert!(!redact(&format!("x {t} y")).contains(t.as_str()), "{t} masked");
        }
        register_kept(&tickets[64], &queue, TICKETS_KEPT);
        assert!(!SECRETS.read().unwrap().contains(tickets[0].as_str()), "the 65th pushes the first out");
        assert!(SECRETS.read().unwrap().contains(tickets[64].as_str()));
        // The public entry point feeds the ticket queue.
        register_view_ticket("view-ticket-public-test-zzzzzz");
        assert!(!redact("a view-ticket-public-test-zzzzzz b").contains("view-ticket-public-test-zzzzzz"));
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
        let m = panic_message("index out of bounds", Some("src/x.rs:1:2".into()), "   0: frame_one\n   1: frame_two", 80);
        let e = format_entry("2026-12-24T10:00:00Z", Level::Error, "panic", &m);
        assert!(e.starts_with("2026-12-24T10:00:00Z ERROR panic: the app hit an internal error (panic) at src/x.rs:1:2: index out of bounds\n"), "{e}");
        assert!(e.contains("\n     0: frame_one\n"), "{e}");
        let long: String = (0..200).map(|i| format!("  {i}: f\n")).collect();
        let m = panic_message("x", None, &long, PANIC_BACKTRACE_LINES);
        assert_eq!(m.lines().count(), 1 + PANIC_BACKTRACE_LINES + 1);
        assert!(m.ends_with("…(120 more backtrace lines)"), "{m}");
    }

    // ---- Fix round 1 ----

    #[test]
    fn panic_payload_hides_quoted_text_and_is_capped() {
        // A real std panic: slicing inside a character quotes the string being sliced.
        let note = "가나다 secret diary line";
        let caught = std::panic::catch_unwind(|| {
            let s = std::hint::black_box(note);
            s[0..1].len()
        });
        let raw = payload_text(&*caught.unwrap_err());
        assert!(raw.contains('가'), "std quotes the character: {raw}");
        let safe = sanitize_panic_payload(&raw);
        assert!(!safe.contains('가'), "{safe}");
        assert!(safe.contains("is not a char boundary") && safe.contains("[text hidden]"), "{safe}");
        // unwrap() on an Err quotes its Debug text, which can be a whole line of a note.
        let caught = std::panic::catch_unwind(|| {
            let r: Result<(), String> = Err(std::hint::black_box(note).to_string());
            r.unwrap()
        });
        let raw = payload_text(&*caught.unwrap_err());
        assert!(raw.contains("secret diary"), "{raw}");
        let safe = sanitize_panic_payload(&raw);
        assert!(!safe.contains("secret diary") && !safe.contains('가'), "{safe}");
        assert!(safe.starts_with("called `Result::unwrap()` on an `Err` value") || safe.contains("[text hidden]"), "{safe}");
        let m = panic_message(&safe, Some("src/links.rs:10:5".into()), "", 80);
        assert!(m.contains("at src/links.rs:10:5:"), "{m}");
        // All three quote kinds; an unclosed quote hides the rest.
        assert_eq!(sanitize_panic_payload("a `x` b 'y' c \"z\" d"), "a [text hidden] b [text hidden] c [text hidden] d");
        assert_eq!(sanitize_panic_payload("open `never closed"), "open [text hidden]");
        let long = sanitize_panic_payload(&"x".repeat(1000));
        assert!(long.chars().count() <= PANIC_PAYLOAD_CHARS + 10 && long.ends_with("…(cut)"), "{long}");
    }

    static FAIL_RENAME: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    fn flaky_rename(a: &Path, b: &Path) -> std::io::Result<()> {
        if FAIL_RENAME.load(std::sync::atomic::Ordering::SeqCst) && a.file_name().map(|n| n == LOG_FILE).unwrap_or(false) {
            return Err(std::io::Error::from_raw_os_error(32));
        }
        fs::rename(a, b)
    }

    #[test]
    fn blocked_rotation_keeps_old_files_and_caps_growth() {
        let dir = tmp("blocked");
        for n in 1..KEEP_FILES {
            fs::write(dir.join(format!("{LOG_FILE}.{n}")), format!("old {n}\n")).unwrap();
        }
        let mut lf = LogFile::with_limit(&dir, 100);
        lf.rename = flaky_rename;
        FAIL_RENAME.store(true, std::sync::atomic::Ordering::SeqCst);
        let t0 = Instant::now();
        let line = format!("{}\n", "x ".repeat(14)); // 29 bytes
        let mut t = t0;
        for _ in 0..40 {
            lf.write_entry_at(&line, t, false);
            t += Duration::from_millis(100);
        }
        for n in 1..KEEP_FILES {
            assert_eq!(fs::read_to_string(dir.join(format!("{LOG_FILE}.{n}"))).unwrap(), format!("old {n}\n"), "app.log.{n} kept");
        }
        let current = fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        assert!(current.len() as u64 <= 200 + 200, "capped near 2 x the limit: {}", current.len());
        assert_eq!(current.matches("rotation blocked").count(), 1, "{current}");
        // A minute later, with the file free again, it rotates.
        FAIL_RENAME.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(lf.write_entry_at(&line, t0 + Duration::from_secs(61), false));
        assert!(fs::read_to_string(dir.join(format!("{LOG_FILE}.1"))).unwrap().contains("rotation blocked"));
        assert_eq!(fs::read_to_string(dir.join(format!("{LOG_FILE}.2"))).unwrap(), "old 1\n");
        assert!(!dir.join(format!("{LOG_FILE}.5")).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn redaction_gaps_from_review_are_closed() {
        let cases = [
            ("Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpw"),
            (r#"{\"api_key\":\"lowercasekeyvalue1\"}"#, "lowercasekeyvalue1"),
            ("Bearer\tabc.def.ghi", "abc.def"),
            ("url?token%3Dsecretvalue99", "secretvalue99"),
            ("tok abcdefghijklmnopqrstuvwxyz0123456789ab", "abcdefghijklmnop"),
            ("r8_AbCdEfGh12345678", "AbCdEfGh"),
        ];
        for (line, secret) in cases {
            let r = redact(line);
            assert!(!r.contains(secret), "{line} -> {r}");
        }
        // A long CamelCase note name stays readable.
        let p = "notes/MyStudyNotesAboutChapter2026Summary.md";
        assert_eq!(redact(p), p);
    }

    #[test]
    fn client_stack_is_capped_to_twenty_lines_without_lone_cr() {
        let stack: String = (0..50).map(|i| format!("at f{i}\r")).collect::<Vec<_>>().join("\n");
        let m = client_message("boom\u{2028}x", Some(&stack), None);
        assert!(!m.contains('\r') && !m.contains('\u{2028}'), "{m:?}");
        assert_eq!(m.lines().count(), 1 + CLIENT_STACK_LINES + 1, "{m}");
        assert!(m.ends_with("…(30 more lines)"), "{m}");
    }

    #[test]
    fn release_backtrace_is_short_and_skips_unknown_frames() {
        let bt = "   0: <unknown>\n   1: my_tiny_library::f\n             at src/x.rs:1:1\n   2: <unknown>\n";
        let m = panic_message("p", None, bt, 20);
        assert!(!m.contains("<unknown>"), "{m}");
        assert!(m.contains("my_tiny_library::f"), "{m}");
        assert_eq!(backtrace_cap(false), 20);
        assert_eq!(backtrace_cap(true), PANIC_BACKTRACE_LINES);
    }

    #[test]
    fn tail_keeps_earlier_panics() {
        let dir = tmp("panics");
        let mut text = String::new();
        for k in 0..4 {
            text.push_str(&format!("2026-12-24T10:00:0{k}Z ERROR panic: the app hit an internal error (panic) at a.rs:{k}:1: p{k}\n  frame {k}\n"));
        }
        for i in 0..300 {
            text.push_str(&format!("2026-12-24T10:01:00Z INFO x: line {i}\n"));
        }
        fs::write(dir.join(LOG_FILE), text).unwrap();
        let (panics, lines) = tail_with_panics(&dir, 200, 3);
        assert_eq!(lines.len(), 200);
        assert_eq!(panics.len(), 3, "{panics:?}");
        assert!(panics[0][0].contains("a.rs:1:1") && panics[2][0].contains("a.rs:3:1"), "{panics:?}");
        assert_eq!(panics[0][1], "  frame 1");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn entries_before_init_are_kept_and_written_on_init() {
        let dir = tmp("pending");
        let mut sink = Sink::new();
        assert!(!sink.write("early panic\n", true));
        sink.start(LogFile::open(&dir));
        assert_eq!(fs::read_to_string(dir.join(LOG_FILE)).unwrap(), "early panic\n");
        let _ = fs::remove_dir_all(&dir);
    }

    // ---- Fix round 2 ----

    #[test]
    fn client_messages_hide_quoted_input_and_are_capped() {
        // New V8 JSON.parse text quotes the input.
        let m = client_message(
            r#"unhandledrejection: SyntaxError: Unexpected token 'm', "my secret diary entry" is not valid JSON"#,
            Some("SyntaxError: Unexpected token 'm', \"my secret diary entry\" is not valid JSON\n    at JSON.parse (<anonymous>)"),
            None,
        );
        assert!(!m.contains("secret diary"), "{m}");
        assert!(m.starts_with("unhandledrejection: SyntaxError: Unexpected token [text hidden], [text hidden] is not valid JSON"), "{m}");
        assert!(m.contains("at JSON.parse (<anonymous>)"), "{m}");
        // Old V8: "Unexpected token m in JSON at position 3" (the token is part of the input).
        let m = client_message("SyntaxError: Unexpected token m in JSON at position 3", None, None);
        assert_eq!(m, "SyntaxError: Unexpected token [text hidden] in JSON at position 3");
        // Long messages and stack lines are cut to 300 characters.
        let long = "y".repeat(1000);
        let m = client_message(&long, Some(&long), None);
        for line in m.lines() {
            assert!(line.chars().count() <= 300 + "…(cut)".len(), "{}", line.len());
        }
    }

    // ---- Fix round 3 ----

    #[test]
    fn panic_lines_get_room_beyond_the_blocked_cap() {
        let dir = tmp("panicroom");
        let mut lf = LogFile::with_limit(&dir, 100);
        lf.rename = |_, _| Err(std::io::Error::from_raw_os_error(32));
        let t = Instant::now();
        let line = format!("{}\n", "x ".repeat(14));
        for _ in 0..20 {
            lf.write_entry_at(&line, t, false);
        }
        assert!(!lf.write_entry_at(&line, t, false), "ordinary lines are dropped at the cap");
        assert!(lf.write_entry_at("ERROR panic: boom\n", t, true), "a panic still gets in");
        let big = "p".repeat(PANIC_ALLOWANCE as usize + 10);
        assert!(!lf.write_entry_at(&big, t, true), "but only within the allowance");
        assert!(fs::read_to_string(dir.join(LOG_FILE)).unwrap().contains("ERROR panic: boom"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn std_phrases_in_panics_stay_readable() {
        assert_eq!(
            sanitize_panic_payload("called `Option::unwrap()` on a `None` value"),
            "called `Option::unwrap()` on a `None` value"
        );
        assert_eq!(
            sanitize_panic_payload("called `Result::unwrap()` on an `Err` value: \"diary\""),
            "called `Result::unwrap()` on an `Err` value: [text hidden]"
        );
        assert_eq!(sanitize_panic_payload("x `None of my notes`"), "x [text hidden]");
    }

    #[test]
    fn early_panic_file_skips_app_bundles_and_symlinks() {
        let temp = PathBuf::from("/tmp-like");
        let bundle = PathBuf::from("/Applications/My Tiny Library.app/Contents/MacOS");
        assert_eq!(early_panic_dirs(Some(bundle), &temp), vec![temp.clone()]);
        let plain = PathBuf::from("/opt/mtl");
        assert_eq!(early_panic_dirs(Some(plain.clone()), &temp), vec![plain, temp.clone()]);
        let dir = tmp("nofollow");
        let target = dir.join("target.txt");
        fs::write(&target, "keep").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, dir.join("link.log")).unwrap();
            assert!(!append_no_symlink(&dir.join("link.log"), "x\n"), "a symlink is refused");
            assert_eq!(fs::read_to_string(&target).unwrap(), "keep");
        }
        assert!(append_no_symlink(&dir.join("new.log"), "a\n"));
        assert!(append_no_symlink(&dir.join("new.log"), "b\n"));
        assert_eq!(fs::read_to_string(dir.join("new.log")).unwrap(), "a\nb\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn secrets_are_masked_before_a_line_is_cut() {
        register_secret("zzregisteredsecretvalue0123456789");
        let m = hide_quoted(&format!("{} zzregisteredsecretvalue0123456789", "a".repeat(290)), 300);
        assert!(!m.contains("zzregis"), "{m}");
    }
}
