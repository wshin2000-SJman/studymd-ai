use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
#[cfg(windows)]
use std::process::{Command, Stdio};
use std::sync::RwLock;
use std::thread;
use std::time::{Duration, SystemTime};

const WELCOME_NOTE: &str = r#"# Getting Started with My Tiny Library

Welcome! **My Tiny Library** is a Markdown study app: you chat with an AI, and what you learn piles up as **local `.md` files**, growing into a library of your own.

> [!tip] A warm paper theme that's easy on the eyes
> The default theme is **Warm Paper (sepia)**, made for long reading sessions. In the **API Keys / Settings** window at the top right you can switch to Warm Dark, Evergreen or Default Dark at any time.

## What you can do

### 1. Set an API key and switch between AIs
Click the **API Keys / Settings (gear)** button at the top right and enter an API key for the AI you want (Gemini, OpenAI, Anthropic, OpenRouter, Ollama and more). You can start right away.

### 2. Move only what you want from the AI chat into a note
- Click **Add to note** under an AI answer to append the whole answer to the end of the current note.
- **Drag just the sentence or paragraph you want** in an answer, then click the **Add selection to note** button that appears to keep only the key part.

### 3. Ask a follow-up while reading a note
In the Markdown preview, drag a word or sentence you're curious about. For example, drag a concept like ==transformer attention mechanism==[^en1] and an **Ask about this** button appears.

---

## Today's study checklist
- [ ] Enter an AI API key in Settings
- [ ] Ask the AI chat on the right about a topic you're curious about
- [ ] Drag a word in the text, ask a follow-up, and attach the answer as an annotation

[^en1]: In a Transformer model, this is the core mechanism where each token of the input sequence computes its relevance (weight) to every other token in order to understand context.

---

# My Tiny Library 시작하기

환영합니다! **My Tiny Library**는 AI와 대화하며 공부한 내용을 **로컬 `.md` 파일**로 차곡차곡 쌓아 나만의 도서관을 키워가는 마크다운 학습 앱입니다.

> [!tip] 눈이 편한 웜 페이퍼 테마
> 기본 테마는 장시간 독서에 편한 **웜 페이퍼(세피아)**로 설정되어 있습니다. 오른쪽 상단 **API 키 / 설정** 창에서 웜 다크, 에버포레스트, 기본 다크로 언제든 전환할 수 있습니다.

## 주요 기능 안내

### 1. API 키 설정 및 멀티 AI 전환
오른쪽 상단의 **API 키 / 설정(톱니바퀴)** 버튼을 눌러 Gemini, OpenAI, Anthropic, OpenRouter, Ollama 등 원하는 AI의 API 키를 입력하면 바로 사용할 수 있습니다.

### 2. AI 채팅에서 원하는 내용만 노트로 옮기기
- AI 답변 하단의 **노트에 추가** 버튼을 누르면 답변 전체가 현재 노트 끝에 추가됩니다.
- AI 답변 중 **원하는 문장이나 문단만 드래그**하면 뜨는 **선택 영역 노트에 추가** 버튼으로 핵심만 쏙 뽑아 정리할 수 있습니다.

### 3. 노트 읽다가 바로 추가 질문하기
마크다운 미리보기 화면에서 궁금한 단어나 문장을 드래그해 보세요. 예를 들어 ==트랜스포머 어텐션 메커니즘==[^1] 같은 개념을 드래그하면 **이 내용 추가 질문** 버튼이 나타납니다.

---

## 오늘의 학습 체크리스트
- [ ] 설정창에서 AI API 키 입력하기
- [ ] 오른쪽 AI 채팅에서 궁금한 주제 질문해 보기
- [ ] 본문 단어를 드래그해 추가 질문 → 주석으로 달아보기

---

[^1]: 트랜스포머(Transformer) 모델에서 입력 시퀀스의 각 토큰이 다른 모든 토큰과의 관련성(가중치)을 계산해 문맥을 파악하는 핵심 메커니즘입니다.
"#;

const FORBIDDEN_WIN_ROOT_DIRS: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "system volume information",
    "$recycle.bin",
];

#[cfg(unix)]
const FORBIDDEN_UNIX_ROOT_DIRS: &[&str] = &[
    "system",
    "library",
    "applications",
    "etc",
    "usr",
    "bin",
    "sbin",
    "lib",
    "lib64",
    "boot",
    "opt",
    "root",
    "run",
    "snap",
    "cores",
    "var",
    "private",
    "dev",
    "proc",
    "sys",
];

/// Folders that only group user profiles or mounted drives (e.g. `/Users`, `C:\Users`).
const PROFILE_ROOT_DIRS: &[&str] = &["users", "home", "volumes", "media", "mnt"];

/// Providers whose server address (Base URL) can be changed by the user.
pub const BASE_URL_PROVIDERS: &[&str] = &["ollama", "custom"];

#[cfg(feature = "desktop")]
pub const KNOWN_PROVIDERS: &[&str] = &["gemini", "openai", "anthropic", "openrouter", "ollama", "custom"];

/// Key slots in `api_keys` that are not providers (accepted by PUT /api/settings).
pub const KEY_SLOTS: &[&str] = &["voice_local"];

#[cfg(feature = "desktop")]
pub const VOICE_ENGINES: &[&str] = &["openai", "gemini", "local"];

/// Voice chat settings (engine, voice, speed, local server, models, barge-in).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct VoiceSettings {
    /// "openai" | "gemini" | "local"
    pub engine: String,
    /// "" = engine default
    pub voice: String,
    /// 0.5..=2.0
    pub speed: f32,
    pub local_base: String,
    /// "" = default
    pub stt_model: String,
    pub tts_model: String,
    pub barge_in: bool,
}

impl Default for VoiceSettings {
    fn default() -> Self {
        Self {
            engine: "openai".into(),
            voice: String::new(),
            speed: 1.0,
            local_base: String::new(),
            stt_model: String::new(),
            tts_model: String::new(),
            barge_in: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_api_keys")]
    pub api_keys: HashMap<String, String>,
    /// Per-provider server address (only `ollama` and `custom` are used).
    #[serde(default)]
    pub provider_bases: HashMap<String, String>,
    /// Legacy single base URL (read for migration only, never written again).
    #[serde(default, skip_serializing)]
    pub api_base: String,
    #[serde(default)]
    pub notes_dir: String,
    #[serde(default = "default_system_prompt")]
    pub system_prompt: String,
    /// Providers whose API key is a free-tier key (web search is blocked for them).
    #[serde(default)]
    pub free_keys: HashMap<String, bool>,
    #[serde(default)]
    pub voice: VoiceSettings,
}

fn default_provider() -> String {
    "gemini".to_string()
}
fn default_model() -> String {
    "gemini/gemini-3.8-flash".to_string()
}
fn default_system_prompt() -> String {
    // Empty = use the default for the UI language at request time (see i18n::effective_system_prompt).
    String::new()
}
fn default_api_keys() -> HashMap<String, String> {
    let mut m = HashMap::new();
    for k in ["gemini", "openai", "anthropic", "openrouter", "custom", "voice_local"] {
        m.insert(k.to_string(), String::new());
    }
    m
}

impl AppSettings {
    pub fn default_with_notes_dir(notes_dir: &Path) -> Self {
        Self {
            provider: default_provider(),
            model: default_model(),
            api_keys: default_api_keys(),
            provider_bases: HashMap::new(),
            api_base: String::new(),
            notes_dir: notes_dir.to_string_lossy().to_string(),
            system_prompt: default_system_prompt(),
            free_keys: HashMap::new(),
            voice: VoiceSettings::default(),
        }
    }

    /// Moves an old single `api_base` into `provider_bases[provider]` and drops empty entries.
    fn migrate_legacy_base(&mut self) {
        let legacy = std::mem::take(&mut self.api_base);
        let legacy = legacy.trim().trim_end_matches('/');
        if !legacy.is_empty()
            && BASE_URL_PROVIDERS.contains(&self.provider.as_str())
            && !self.provider_bases.contains_key(&self.provider)
        {
            self.provider_bases
                .insert(self.provider.clone(), legacy.to_string());
        }
        self.provider_bases
            .retain(|k, v| BASE_URL_PROVIDERS.contains(&k.as_str()) && !v.trim().is_empty());
    }

    pub fn base_for(&self, provider: &str) -> String {
        self.provider_bases
            .get(provider)
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .unwrap_or_default()
    }
}

#[cfg(feature = "desktop")]
#[derive(Debug, Deserialize)]
pub struct SettingsUpdate {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub api_keys: Option<HashMap<String, String>>,
    pub provider_bases: Option<HashMap<String, String>>,
    pub notes_dir: Option<String>,
    pub system_prompt: Option<String>,
    pub free_keys: Option<HashMap<String, bool>>,
    pub voice: Option<VoiceSettings>,
}

#[derive(Debug, Serialize)]
pub struct PublicSettings {
    pub provider: String,
    pub model: String,
    pub api_keys_masked: HashMap<String, String>,
    pub has_api_keys: HashMap<String, bool>,
    pub provider_bases: HashMap<String, String>,
    pub notes_dir: String,
    pub settings_file: String,
    pub system_prompt: String,
    pub presets: HashMap<String, Vec<String>>,
    pub free_keys: HashMap<String, bool>,
    pub web_search_providers: Vec<String>,
    pub paid_only_models: Vec<String>,
    pub voice: VoiceSettings,
    /// Set once (GET /api/settings) after a broken settings.json was backed up and reset:
    /// the backup's file name, e.g. `settings.json.bak-20261221-101500`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_reset_backup: Option<String>,
    /// With `settings_reset_backup`: the fields that were invalid and now use their default
    /// (e.g. `model`, `api_keys.openai`). Empty = the whole file was unreadable and reset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_reset_fields: Option<Vec<String>>,
    /// Whether the notes folder can be used (GET/PUT /api/settings).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes_folder: Option<crate::notes::NotesFolderStatus>,
}

/// A broken settings.json was backed up: `backup` is the copy's file name, `fields` the
/// settings that use their default now (empty = the whole file was reset).
#[derive(Debug, Clone, PartialEq)]
pub struct ResetNotice {
    pub backup: String,
    pub fields: Vec<String>,
}

/// Parses settings.json. One invalid field (or one invalid entry of a map such as `api_keys`)
/// only drops that field to its default; every other setting, the notes folder above all, is
/// kept. Returns the settings and the dropped field names (sorted), or None if the text is not
/// a JSON object at all.
fn parse_settings_lenient(text: &str) -> Option<(AppSettings, Vec<String>)> {
    use serde_json::{Map, Value};
    if let Ok(s) = serde_json::from_str::<AppSettings>(text) {
        return Some((s, Vec::new()));
    }
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(text) else {
        return None;
    };
    let fits = |k: &str, v: &Value| {
        let mut one = Map::new();
        one.insert(k.to_string(), v.clone());
        serde_json::from_value::<AppSettings>(Value::Object(one)).is_ok()
    };
    let mut good = Map::new();
    let mut dropped = Vec::new();
    for (k, v) in obj {
        if fits(&k, &v) {
            good.insert(k, v);
            continue;
        }
        if let Value::Object(inner) = &v {
            let mut kept = Map::new();
            for (ik, iv) in inner {
                let mut one = Map::new();
                one.insert(ik.clone(), iv.clone());
                if fits(&k, &Value::Object(one)) {
                    kept.insert(ik.clone(), iv.clone());
                } else {
                    dropped.push(format!("{k}.{ik}"));
                }
            }
            let kept = Value::Object(kept);
            if fits(&k, &kept) {
                good.insert(k, kept);
                continue;
            }
        }
        dropped.push(k);
    }
    let settings = serde_json::from_value::<AppSettings>(Value::Object(good)).ok()?;
    dropped.sort();
    Some((settings, dropped))
}

/// Providers that support the web search switch.
pub const WEB_SEARCH_PROVIDERS: &[&str] = &["gemini", "anthropic", "openrouter"];

#[cfg(feature = "desktop")]
/// True when `provider` (already routed, see `llm::route_model`) is used with a free key/model.
pub fn is_free(settings: &AppSettings, provider: &str, model_id: &str) -> bool {
    settings.free_keys.get(provider).copied().unwrap_or(false)
        || (provider == "openrouter" && model_id.to_lowercase().ends_with(":free"))
}

#[cfg(feature = "desktop")]
/// Applies a free-key update: only known providers; true inserts, false removes.
pub fn apply_free_keys(settings: &mut AppSettings, update: &HashMap<String, bool>) {
    for (k, v) in update {
        let k = k.trim().to_lowercase();
        if !KNOWN_PROVIDERS.contains(&k.as_str()) {
            continue;
        }
        if *v {
            settings.free_keys.insert(k, true);
        } else {
            settings.free_keys.remove(&k);
        }
    }
}

/// Full model ids (with provider prefix) that have no free tier.
pub fn paid_only_models() -> Vec<String> {
    // 2026-12-21 구글 공식 가격표 기준(Free Tier "Not available"). argon·2.5-flash는 표에 없어 미확인 → 숨기지 않음.
    vec![
        "gemini/gemini-4-neon".into(),
        "gemini/gemini-4-carbon".into(),
        "gemini/gemini-3.1-pro-preview".into(),
    ]
}

pub fn model_presets() -> HashMap<String, Vec<String>> {
    let mut m = HashMap::new();
    m.insert(
        "gemini".into(),
        vec![
            "gemini/gemini-3.8-flash".into(),
            "gemini/gemini-4-hydrogen".into(),
            "gemini/gemini-4-argon".into(),
            "gemini/gemini-3.1-flash-lite".into(),
            "gemini/gemini-2.5-flash".into(),
            "gemini/gemini-3.1-pro-preview".into(),
            "gemini/gemini-4-neon".into(),
            "gemini/gemini-4-carbon".into(),
        ],
    );
    m.insert(
        "openai".into(),
        vec![
            "openai/gpt-6.2-sol".into(),
            "openai/gpt-6.2-astra".into(),
            "openai/gpt-6.1-terra".into(),
            "openai/gpt-6-luna".into(),
            "openai/gpt-5.6-sol".into(),
            "openai/gpt-5.6-terra".into(),
            "openai/gpt-5.6-luna".into(),
        ],
    );
    m.insert(
        "anthropic".into(),
        vec![
            "anthropic/claude-sonnet-5-5".into(),
            "anthropic/claude-opus-5-5".into(),
            "anthropic/claude-haiku-5-5".into(),
            "anthropic/claude-sonnet-4-6".into(),
            "anthropic/claude-opus-4-6".into(),
            "anthropic/claude-haiku-4-5".into(),
        ],
    );
    m.insert(
        "openrouter".into(),
        vec![
            "openrouter/google/gemini-3.8-flash".into(),
            "openrouter/openai/gpt-6.2-sol".into(),
            "openrouter/anthropic/claude-sonnet-5-5".into(),
        ],
    );
    m.insert(
        "ollama".into(),
        vec![
            // 2026-12-21 ollama.com/library 기준. 개인 PC에서 돌릴 만한 크기만.
            "ollama/gemma4:12b".into(),
            "ollama/gemma4:e4b".into(),
            "ollama/qwen3.5:9b".into(),
            "ollama/qwen3.8:27b".into(),
            "ollama/gpt-oss:20b".into(),
            "ollama/llama3.2".into(),
        ],
    );
    m.insert("custom".into(), vec![]);
    m
}

const MASK_PREFIX: &str = "••••";

/// Shows only the last 4 characters. Short keys (8 chars or less) reveal nothing.
pub fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.trim().chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() <= 8 {
        return MASK_PREFIX.to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{MASK_PREFIX}{tail}")
}

#[cfg(feature = "desktop")]
/// True when a submitted key is (or looks like) a masked placeholder rather than a real key.
pub fn looks_masked(submitted: &str, saved: &str) -> bool {
    let s = submitted.trim();
    if s.is_empty() {
        return false;
    }
    s.contains('•') || s.contains("**") || (!saved.trim().is_empty() && s == mask_key(saved))
}

/// A file error that usually goes away on its own: on Windows another program (antivirus,
/// backup, cloud sync) has the file open — access denied (also "delete pending"),
/// ERROR_SHARING_VIOLATION (32) or ERROR_LOCK_VIOLATION (33). Elsewhere a permission error
/// is a real permission problem, so nothing is retried.
pub(crate) fn is_transient_lock(e: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        e.kind() == std::io::ErrorKind::PermissionDenied
            || matches!(e.raw_os_error(), Some(32) | Some(33))
    }
    #[cfg(not(windows))]
    {
        let _ = e;
        false
    }
}

pub(crate) fn file_locked_msg() -> &'static str {
    crate::i18n::tr(
        "다른 프로그램이 이 파일을 쓰고 있습니다. 그 프로그램을 닫고 다시 해 보세요.",
        "Another program is using this file. Close that program and try again.",
    )
}

/// Windows "access denied" that is still there after the retries (S-L4): a read-only file or
/// folder, or Windows Security's Controlled folder access (it guards Documents, where the notes
/// folder usually is). Antivirus or sync holding the file can look the same, so that is said too.
pub(crate) fn no_permission_msg() -> &'static str {
    crate::i18n::tr(
        "이 파일을 바꿀 권한이 없습니다. 파일이나 폴더가 읽기 전용이거나, Windows 보안의 '랜섬웨어 방지 → 제어된 폴더 액세스'가 이 폴더를 막고 있을 수 있습니다. 그런 설정이 없다면 백신·동기화 프로그램이 잠시 잡고 있는 것일 수 있으니 잠시 뒤 다시 해 보세요.",
        "You don't have permission to change this file. The file or folder may be read-only, or Windows Security's \"Ransomware protection → Controlled folder access\" may be blocking this folder. If neither is the case, antivirus or sync software may be holding it for a moment: try again shortly.",
    )
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum FileProblem {
    /// Another program has the file open (Windows sharing / lock violation).
    InUse,
    /// Access denied.
    NoPermission,
    Other,
}

/// What kind of file error this is. `windows` is a parameter so both mappings are tested on
/// every platform (`raw_os_error` numbers mean different things elsewhere).
pub(crate) fn file_problem(e: &std::io::Error, windows: bool) -> FileProblem {
    if windows && matches!(e.raw_os_error(), Some(32) | Some(33)) {
        return FileProblem::InUse;
    }
    if e.kind() == std::io::ErrorKind::PermissionDenied || (windows && e.raw_os_error() == Some(5)) {
        return FileProblem::NoPermission;
    }
    FileProblem::Other
}

/// Text for a file error shown to the user, after `retry_win_io` gave up. On Windows a lock by
/// another program and a missing permission get plain words; anything else keeps the OS text.
pub(crate) fn file_error_text(e: &std::io::Error) -> String {
    file_error_text_for(e, cfg!(windows))
}

pub(crate) fn file_error_text_for(e: &std::io::Error, windows: bool) -> String {
    match (file_problem(e, windows), windows) {
        (FileProblem::InUse, _) => file_locked_msg().into(),
        (FileProblem::NoPermission, true) => no_permission_msg().into(),
        _ => e.to_string(),
    }
}

/// Runs `f` up to 5 times while it fails with a transient lock error
/// (waits 100, 200, 300, 400 ms in between: about 1 s in total).
pub fn retry_win_io<T, F>(mut f: F) -> std::io::Result<T>
where
    F: FnMut() -> std::io::Result<T>,
{
    let mut attempt = 0u64;
    loop {
        match f() {
            Ok(v) => return Ok(v),
            Err(e) if is_transient_lock(&e) && attempt < 4 => {
                attempt += 1;
                thread::sleep(Duration::from_millis(100 * attempt));
            }
            Err(e) => return Err(e),
        }
    }
}

/// Writes `data` to a temp file next to `path`, then renames it over `path`.
/// With `restrict_acl`, the temp file is created owner-only *before* any data is written.
pub fn atomic_write_bytes(path: &Path, data: &[u8], restrict_acl: bool) -> std::io::Result<()> {
    atomic_write_with(path, data, restrict_acl, &mut |a, b| fs::rename(a, b))
}

/// `atomic_write_bytes` with the final rename injected (tests simulate a failing rename).
fn atomic_write_with(
    path: &Path,
    data: &[u8],
    restrict_acl: bool,
    rename: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        rand::random::<u32>()
    );
    let tmp_path = path.with_file_name(tmp_name);

    let write_result = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            if restrict_acl {
                opts.mode(0o600);
            }
        }
        let mut f = opts.open(&tmp_path)?;
        #[cfg(unix)]
        {
            // Keep the permissions of the file being replaced (e.g. a note the user shared).
            if !restrict_acl {
                if let Ok(existing) = fs::metadata(path) {
                    let _ = f.set_permissions(existing.permissions());
                }
            }
        }
        f.write_all(data)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    #[cfg(windows)]
    {
        if restrict_acl {
            apply_owner_only_acl(&tmp_path);
        }
    }

    if let Err(e) = retry_win_io(|| rename(&tmp_path, path)) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    // Make the rename itself durable (a power cut could otherwise bring back the old file).
    #[cfg(unix)]
    {
        if let Some(parent) = path.parent() {
            let _ = fs::File::open(parent).and_then(|d| d.sync_all());
        }
    }
    Ok(())
}

/// Exactly the name `atomic_write_with` creates: `.<file name>.<u32>.tmp`.
/// Anything else (another app's `.x.tmp`, the old `.rename-<n>.tmp` that may hold a note) is kept.
fn is_own_temp_name(name: &str) -> bool {
    let Some(inner) = name.strip_prefix('.').and_then(|n| n.strip_suffix(".tmp")) else {
        return false;
    };
    match inner.rsplit_once('.') {
        Some((file, num)) => {
            !file.is_empty()
                && !num.is_empty()
                && num.bytes().all(|b| b.is_ascii_digit())
                && num.parse::<u32>().is_ok()
        }
        None => false,
    }
}

/// Removes the app's own leftover atomic-write temp files (`.<name>.<u32>.tmp`) older than `max_age`
/// directly inside `dir` (not in subfolders). Returns how many were removed.
pub fn cleanup_stale_temp_files(dir: &Path, max_age: Duration) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let now = SystemTime::now();
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !is_own_temp_name(&name) {
            continue;
        }
        // symlink_metadata: never follow a link; only plain files are removed.
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let old = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .map(|age| age > max_age)
            .unwrap_or(false);
        if old && fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// `cleanup_stale_temp_files` in `dir` and every folder below it, down to `max_depth` levels
/// (hidden ones like `.trash` and `.history` too, but not `.git`/`node_modules`). Links are
/// never followed. Returns how many
/// files were removed.
pub fn cleanup_stale_temp_files_tree(dir: &Path, max_age: Duration, max_depth: usize) -> usize {
    let mut removed = 0;
    let mut visited = 0usize;
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((d, depth)) = stack.pop() {
        visited += 1;
        if visited > 100_000 {
            break;
        }
        removed += cleanup_stale_temp_files(&d, max_age);
        if depth >= max_depth {
            continue;
        }
        let Ok(entries) = fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            // file_type() never follows a link. Repositories and packages hold no notes.
            let name = e.file_name();
            if matches!(name.to_str(), Some(".git" | "node_modules")) {
                continue;
            }
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                stack.push((e.path(), depth + 1));
            }
        }
    }
    removed
}

/// Windows: start a child process without a console window. The app itself has none
/// (`windows_subsystem`), so Windows would otherwise open a new one that flashes on screen.
#[cfg(windows)]
pub(crate) fn no_console_window(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW)
}

/// Full path of a Windows system program in `<root>\System32`. `root` is `%SystemRoot%`; when it is
/// missing or not an absolute path (`X:\…` or `\\server\…`), `C:\Windows` is used.
/// Never start a Windows program by bare name: Windows looks in the app's own folder first, so an
/// `icacls.exe` or `cmd.exe` downloaded next to the portable app would run instead (F6).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn system32_exe_from(root: Option<String>, exe: &str) -> PathBuf {
    fn absolute(r: &str) -> bool {
        let b = r.as_bytes();
        (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
            || r.starts_with(r"\\")
    }
    let root = root.map(|r| r.trim().to_string()).filter(|r| absolute(r)).unwrap_or_else(|| r"C:\Windows".to_string());
    PathBuf::from(root).join("System32").join(exe)
}

/// `system32_exe_from` with this computer's `%SystemRoot%`.
#[cfg(windows)]
pub(crate) fn system32_exe(exe: &str) -> PathBuf {
    system32_exe_from(std::env::var("SystemRoot").ok(), exe)
}

/// Runs `icacls` and waits for it: call from blocking code (`spawn_blocking`), not an async task.
#[cfg(windows)]
fn apply_owner_only_acl(path: &Path) {
    let user = std::env::var("USERNAME").unwrap_or_default();
    let user = user.trim();
    if user.is_empty() {
        crate::applog::warn("settings", "could not restrict the settings file permissions: the user name is unknown");
        return;
    }
    let principal = match std::env::var("USERDOMAIN") {
        Ok(domain) if !domain.trim().is_empty() => format!("{}\\{}", domain.trim(), user),
        _ => user.to_string(),
    };
    let grant = format!("{principal}:F");
    let result = no_console_window(&mut Command::new(system32_exe("icacls.exe")))
        .arg(path)
        .args(["/inheritance:r", "/grant:r", grant.as_str()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match result {
        Ok(status) if status.success() => {}
        Ok(status) => crate::applog::warn("settings", &format!("restricting the settings file permissions (icacls) failed: {status}")),
        Err(e) => crate::applog::warn("settings", &format!("could not run icacls to restrict the settings file permissions: {e}")),
    }
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let raw = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let raw = std::env::var_os("HOME");
    raw.filter(|s| !s.is_empty()).map(PathBuf::from)
}

/// Removes the Windows `\\?\` prefix that `canonicalize` adds.
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p
}

/// Canonicalizes the nearest existing ancestor and re-appends the missing tail,
/// so paths that do not exist yet still compare correctly (e.g. `/var` -> `/private/var`).
fn canonicalize_lenient(p: &Path) -> PathBuf {
    let mut existing = p.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(canon) = fs::canonicalize(&existing) {
            let mut out = strip_verbatim(canon);
            for part in tail.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (existing.file_name().map(|s| s.to_os_string()), existing.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name);
                existing = parent.to_path_buf();
            }
            _ => return p.to_path_buf(),
        }
    }
}

/// Path components for comparison (case-insensitive on Windows/macOS file systems).
fn comparable_parts(p: &Path) -> Vec<String> {
    p.components()
        .filter(|c| !matches!(c, Component::CurDir))
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().to_string();
            if cfg!(any(windows, target_os = "macos")) {
                s.to_lowercase()
            } else {
                s
            }
        })
        .collect()
}

/// True if `ancestor` is `p` itself or one of its parent folders.
fn is_same_or_ancestor(ancestor: &Path, p: &Path) -> bool {
    let a = comparable_parts(ancestor);
    let b = comparable_parts(p);
    !a.is_empty() && b.len() >= a.len() && b[..a.len()] == a[..]
}

/// Pure policy check for a (normalized, absolute) notes folder path.
pub(crate) fn check_notes_dir_policy(
    path: &Path,
    home: Option<&Path>,
    data_dir: &Path,
) -> Result<(), String> {
    if path.parent().is_none() {
        return Err(crate::tr!("드라이브 루트 폴더는 노트 폴더로 지정할 수 없습니다.", "A drive root can't be used as the notes folder."));
    }
    let normal_parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect();
    let Some(first) = normal_parts.first() else {
        return Err(crate::tr!("드라이브 루트 폴더는 노트 폴더로 지정할 수 없습니다.", "A drive root can't be used as the notes folder."));
    };
    if FORBIDDEN_WIN_ROOT_DIRS.contains(&first.as_str()) {
        return Err(crate::tr!("시스템 디렉터리는 노트 폴더로 지정할 수 없습니다.", "A system directory can't be used as the notes folder."));
    }
    #[cfg(unix)]
    {
        if FORBIDDEN_UNIX_ROOT_DIRS.contains(&first.as_str()) {
            return Err(crate::tr!("시스템 디렉터리는 노트 폴더로 지정할 수 없습니다.", "A system directory can't be used as the notes folder."));
        }
    }
    if normal_parts.len() == 1 && PROFILE_ROOT_DIRS.contains(&first.as_str()) {
        return Err(crate::tr!("사용자 폴더 전체(또는 드라이브 목록 폴더)는 노트 폴더로 지정할 수 없습니다.", "The Users folder itself (or a drive's profile list folder) can't be used as the notes folder."));
    }
    if let Some(home) = home {
        if is_same_or_ancestor(path, home) {
            return Err(crate::tr!(
                "홈 폴더 전체는 노트 폴더로 지정할 수 없습니다. 그 안에 폴더를 하나 만들어 지정해 주세요.",
                "Your whole home folder can't be used as the notes folder. Create a folder inside it and use that instead."
            ));
        }
    }
    if is_same_or_ancestor(path, data_dir) || is_same_or_ancestor(data_dir, path) {
        return Err(crate::tr!("앱 설정 폴더(또는 그 상위·하위 폴더)는 노트 폴더로 지정할 수 없습니다.", "The app settings folder (or a folder above or inside it) can't be used as the notes folder."));
    }
    Ok(())
}

fn dir_has_entries(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

/// Platform data/notes locations. `None` falls back to the folder next to the executable.
#[cfg(target_os = "macos")]
fn platform_dirs(exe_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    if !exe_dir.ends_with("Contents/MacOS") {
        return None;
    }
    let home = home_dir()?;
    Some((
        home.join("Library")
            .join("Application Support")
            .join("MyTinyLibrary")
            .join("data"),
        home.join("Documents").join("MyTinyLibrary"),
    ))
}

#[cfg(windows)]
fn platform_dirs(_exe_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let appdata = std::env::var_os("APPDATA")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)?;
    let home = home_dir()?;
    Some((
        appdata.join("MyTinyLibrary").join("data"),
        home.join("Documents").join("MyTinyLibrary"),
    ))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_dirs(_exe_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let home = home_dir()?;
    let config_root = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".config"));
    Some((
        config_root.join("MyTinyLibrary"),
        home.join("Documents").join("MyTinyLibrary"),
    ))
}

#[cfg(not(any(unix, windows)))]
fn platform_dirs(_exe_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    None
}

/// Copies settings from the old "next to the executable" layout into the new data folder,
/// keeping the old notes folder in use if that is where the notes are.
fn migrate_legacy_settings(exe_dir: &Path, new_settings: &Path) {
    if new_settings.exists() {
        return;
    }
    let old_settings = exe_dir.join("data").join("settings.json");
    let old_notes = exe_dir.join("notes");
    let old_notes_used = dir_has_entries(&old_notes);

    let mut value = if old_settings.is_file() {
        let parsed = fs::read_to_string(&old_settings)
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s.trim_start_matches('\u{feff}')).ok());
        match parsed {
            Some(v @ serde_json::Value::Object(_)) => v,
            _ => return,
        }
    } else if old_notes_used {
        serde_json::json!({})
    } else {
        return;
    };

    let notes_dir_empty = value
        .get("notes_dir")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().is_empty())
        .unwrap_or(true);
    if notes_dir_empty && old_notes_used {
        value["notes_dir"] = serde_json::Value::String(old_notes.to_string_lossy().to_string());
    }
    match serde_json::to_string_pretty(&value) {
        Ok(text) => {
            if let Err(e) = atomic_write_bytes(new_settings, text.as_bytes(), true) {
                crate::applog::warn("settings", &format!("could not move the old settings to the new location: {e}"));
            } else {
                crate::applog::info("settings", &format!("moved the old settings to the new location: {}", new_settings.display()));
            }
        }
        Err(e) => crate::applog::warn("settings", &format!("could not read the old settings: {e}")),
    }
}

pub struct ConfigManager {
    pub data_dir: PathBuf,
    /// `portable.txt` next to the app: data and notes live next to it.
    pub portable: bool,
    pub settings_file: PathBuf,
    pub default_notes_dir: PathBuf,
    cache: RwLock<Option<(Option<SystemTime>, AppSettings)>>,
    /// The last reset of a broken settings.json (or of some of its fields), until the UI has been told.
    reset_notice: std::sync::Mutex<Option<ResetNotice>>,
    /// Set while the configured notes folder can't be used and the default folder is used
    /// instead: the configured value ("" if it was not even text).
    fallback_from: RwLock<Option<String>>,
    /// The phone app could not use the notes folder the user picked, so `default_notes_dir` is a
    /// stand-in: `notes_dir_fallback` keeps answering (with "" = unknown) however the settings file reads.
    forced_fallback: bool,
    /// Phone app: the folder the app passes in wins over the `notes_dir` stored in settings.json
    /// on every start (there is no settings screen to change it).
    app_owns_notes_dir: bool,
}

impl ConfigManager {
    /// A manager whose data lives in `root/data` and notes in `root/notes` (tests in other modules).
    #[cfg(test)]
    pub(crate) fn for_test(root: &Path) -> Self {
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        Self {
            settings_file: data.join("settings.json"),
            data_dir: data,
            portable: false,
            default_notes_dir: root.join("notes"),
            cache: RwLock::new(None),
            reset_notice: std::sync::Mutex::new(None),
            fallback_from: RwLock::new(None),
            forced_fallback: false,
            app_owns_notes_dir: false,
        }
    }

    /// The phone app: the folders come from the app (no platform folders, never portable). The
    /// welcome note is written only on the first run, as on the computer.
    #[cfg(feature = "mobile")]
    pub fn for_mobile(dirs: &crate::mobile::MobileDirs) -> ConfigManager {
        let data_dir = dirs.data_dir.clone();
        let default_notes_dir = dirs.notes_dir.clone();
        let settings_file = data_dir.join("settings.json");
        let _ = fs::create_dir_all(&data_dir);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o700));
        }
        let first_run = !settings_file.exists();
        if first_run {
            let _ = fs::create_dir_all(&default_notes_dir);
        }
        if first_run && !dir_has_entries(&default_notes_dir) {
            let _ = atomic_write_bytes(&default_notes_dir.join("시작하기.md"), WELCOME_NOTE.as_bytes(), false);
        }
        ConfigManager {
            data_dir,
            portable: false,
            settings_file,
            default_notes_dir,
            cache: RwLock::new(None),
            reset_notice: std::sync::Mutex::new(None),
            fallback_from: RwLock::new(None),
            forced_fallback: dirs.notes_fallback,
            app_owns_notes_dir: true,
        }
    }

    pub fn new() -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

        let portable = exe_dir.join("portable.txt").is_file();
        let (data_dir, default_notes_dir) = if portable {
            (exe_dir.join("data"), exe_dir.join("notes"))
        } else {
            platform_dirs(&exe_dir).unwrap_or_else(|| (exe_dir.join("data"), exe_dir.join("notes")))
        };

        let settings_file = data_dir.join("settings.json");
        let _ = fs::create_dir_all(&data_dir);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o700));
        }

        if data_dir != exe_dir.join("data") {
            migrate_legacy_settings(&exe_dir, &settings_file);
        }
        let first_run = !settings_file.exists();

        // Only on the first run: a notes folder that disappeared later (renamed, drive not
        // plugged in, access denied) must show up as missing, not as a new empty library.
        if first_run {
            let _ = fs::create_dir_all(&default_notes_dir);
        }
        // Create welcome note on first run if the notes folder is completely empty
        if first_run && !dir_has_entries(&default_notes_dir) {
            let _ = atomic_write_bytes(
                &default_notes_dir.join("시작하기.md"),
                WELCOME_NOTE.as_bytes(),
                false,
            );
        }

        Self {
            data_dir,
            portable,
            settings_file,
            default_notes_dir,
            cache: RwLock::new(None),
            reset_notice: std::sync::Mutex::new(None),
            fallback_from: RwLock::new(None),
            forced_fallback: false,
            app_owns_notes_dir: false,
        }
    }

    pub fn validate_notes_dir(&self, raw: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err(crate::tr!("유효하지 않은 노트 폴더 경로입니다.", "That isn't a valid notes folder path."));
        }
        if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
            return Err(crate::tr!("네트워크(UNC) 경로는 노트 폴더로 지정할 수 없습니다.", "A network (UNC) path can't be used as the notes folder."));
        }
        let home = home_dir();
        let expanded = if trimmed == "~" {
            home.clone().unwrap_or_else(|| PathBuf::from(trimmed))
        } else if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            match &home {
                Some(h) => h.join(rest),
                None => PathBuf::from(trimmed),
            }
        } else {
            PathBuf::from(trimmed)
        };
        if expanded
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(crate::tr!("노트 폴더 경로에 '..'는 쓸 수 없습니다.", "The notes folder path can't contain '..'."));
        }
        if !expanded.is_absolute() {
            return Err(crate::tr!("노트 폴더는 전체 경로로 입력해 주세요.", "Please enter the full path for the notes folder."));
        }

        let clean_path = canonicalize_lenient(&expanded);
        let home_canon = home.map(|h| canonicalize_lenient(&h));
        let data_canon = canonicalize_lenient(&self.data_dir);
        check_notes_dir_policy(&clean_path, home_canon.as_deref(), &data_canon)?;
        // Keep the path as the user typed it (e.g. a mapped drive `Z:\Notes`).
        // The canonical form is only for the safety check: on Windows it can turn a
        // mapped drive into a `\\server\share` path that the UNC rule would reject
        // on the next start, silently switching the user to the default folder.
        Ok(expanded)
    }

    /// Settings for reading. While the file cannot be read, the last settings that were read
    /// successfully are used (so notes stay in the user's folder); defaults only if there are none.
    pub fn load(&self) -> AppSettings {
        self.try_load().unwrap_or_else(|_| {
            self.cached()
                .unwrap_or_else(|| AppSettings::default_with_notes_dir(&self.default_notes_dir))
        })
    }

    /// Like `load`, but reports a settings file that exists and could not be read (Err),
    /// so callers that would save or create files can refuse instead of using stale or
    /// default settings.
    pub fn try_load(&self) -> Result<AppSettings, std::io::Error> {
        self.load_with(&backup_settings_file)
    }

    fn cached(&self) -> Option<AppSettings> {
        self.cache
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|(_, s)| s.clone()))
    }

    fn load_with(
        &self,
        backup: &dyn Fn(&Path) -> std::io::Result<PathBuf>,
    ) -> Result<AppSettings, std::io::Error> {
        // `None` = the file changed while defaults were about to be written: read it again.
        for _ in 0..3 {
            if let Some(s) = self.load_once(backup)? {
                return Ok(s);
            }
        }
        // Still changing under us: nothing written; writers refuse, `load` uses cache/defaults.
        Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            crate::tr!("settings.json이 계속 바뀌고 있습니다.", "settings.json keeps changing."),
        ))
    }

    fn load_once(
        &self,
        backup: &dyn Fn(&Path) -> std::io::Result<PathBuf>,
    ) -> Result<Option<AppSettings>, std::io::Error> {
        let mtime = fs::metadata(&self.settings_file)
            .ok()
            .and_then(|m| m.modified().ok());

        if let Ok(guard) = self.cache.read() {
            if let Some((cached_mtime, cached)) = guard.as_ref() {
                if *cached_mtime == mtime && mtime.is_some() {
                    return Ok(Some(cached.clone()));
                }
            }
        }

        let defaults = || AppSettings::default_with_notes_dir(&self.default_notes_dir);
        let bytes = match fs::read(&self.settings_file) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // First run: create the defaults file, unless a save created it meanwhile
                // (this runs outside `settings_lock`, so never overwrite a just-saved file).
                if fs::symlink_metadata(&self.settings_file).is_ok() {
                    return Ok(None);
                }
                let d = defaults();
                let _ = self.save_defaults(&d);
                return Ok(Some(d));
            }
            Err(e) => {
                // Could not read it (sharing violation, I/O error, ...): never write over it,
                // never cache. `load` falls back to the last good settings.
                if !UNREADABLE_LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    crate::applog::warn("settings", &format!("{SETTINGS_UNREADABLE_LOG}: {e}"));
                }
                return Err(e);
            }
        };
        // Invalid UTF-8 is unusable content like a parse error: back up, then reset.
        let parsed = std::str::from_utf8(&bytes)
            .ok()
            .and_then(|s| parse_settings_lenient(s.trim_start_matches('\u{feff}')));
        let (mut settings, dropped) = match parsed {
            Some(s) => s,
            None => {
                let d = defaults();
                // Only replace the file when the unparsable original is safely backed up.
                // If the backup fails, keep the file and report an error (writers refuse;
                // `load` falls back to cache/defaults for this call).
                // The same broken bytes already backed up (an earlier reset could not write
                // the defaults)? Reuse that copy instead of making another on every load.
                let backup_path = match newest_settings_backup(&self.settings_file)
                    .filter(|b| fs::read(b).ok().as_deref() == Some(&bytes[..]))
                {
                    Some(existing) => existing,
                    None => {
                        let made = backup(&self.settings_file)?;
                        prune_settings_backups(&self.settings_file, 3);
                        made
                    }
                };
                // Still the same broken bytes? A save may have replaced them meanwhile.
                if fs::read(&self.settings_file).ok().as_deref() != Some(&bytes[..]) {
                    return Ok(None);
                }
                if self.save_defaults(&d).is_ok() {
                    self.set_reset_notice(&backup_path, Vec::new());
                }
                if let Ok(mut g) = self.fallback_from.write() {
                    *g = None;
                }
                return Ok(Some(d));
            }
        };
        if !dropped.is_empty() {
            // Some fields were invalid: they use their default, the rest is kept. The file is
            // left as it is (the next save writes clean values); a copy is kept for the user.
            // Told once: the same broken bytes already have a backup from an earlier start, so
            // the user was told then. No pruning here: an older backup may hold the user's last
            // good settings.
            let already = settings_backups(&self.settings_file)
                .iter()
                .any(|b| fs::read(b).ok().as_deref() == Some(&bytes[..]));
            if !already {
                if let Ok(b) = backup(&self.settings_file) {
                    self.set_reset_notice(&b, dropped.clone());
                }
            }
        }
        settings.migrate_legacy_base();
        if self.app_owns_notes_dir {
            settings.notes_dir = self.default_notes_dir.to_string_lossy().to_string();
        }

        // A configured folder that can't be used falls back to the default folder; the UI is
        // told (see `notes_dir_fallback`). Only the default folder is ever created here, and
        // only when no folder was configured: a configured folder that disappeared is not
        // re-created empty.
        let configured = settings.notes_dir.trim().to_string();
        let fallback = if configured.is_empty() {
            settings.notes_dir = self.default_notes_dir.to_string_lossy().to_string();
            if dropped.iter().any(|f| f == "notes_dir") {
                Some(String::new())
            } else {
                let _ = fs::create_dir_all(&self.default_notes_dir);
                None
            }
        } else if self.validate_notes_dir(&configured).is_err() {
            settings.notes_dir = self.default_notes_dir.to_string_lossy().to_string();
            Some(configured)
        } else {
            None
        };
        if let Some(f) = &fallback {
            if self.fallback_from.read().map(|g| g.as_ref() != Some(f)).unwrap_or(true) {
                crate::applog::warn("settings", &format!("the notes folder in the settings can't be used ({f}); using the default folder for now"));
            }
        }
        if let Ok(mut g) = self.fallback_from.write() {
            *g = fallback;
        }

        remember_keys(&settings);
        if let Ok(mut guard) = self.cache.write() {
            *guard = Some((mtime, settings.clone()));
        }
        Ok(Some(settings))
    }

    /// Explicit save (update_settings, run in `spawn_blocking`): owner-only file on every platform.
    pub fn save(&self, settings: &AppSettings) -> Result<AppSettings, SaveError> {
        self.save_with(settings, true, true)
    }

    /// Like `save`, for a change that did not pick a notes folder (a model, a key, the voice
    /// settings ...). The notes folder is never created here: a configured folder that is
    /// missing right now (drive unplugged, renamed) must stay missing, not come back empty.
    /// While the configured folder can't be used and the default one stands in (fallback),
    /// the configured value is written back as it was, so the user's choice is not lost.
    pub fn save_other_settings(&self, settings: &AppSettings) -> Result<AppSettings, SaveError> {
        self.save_with(settings, true, false)
    }

    /// Defaults written by `load()` (first run, or after a corrupt file was backed up). `load()` runs
    /// inside async handlers, so on Windows the icacls step is skipped: the defaults hold no API keys,
    /// and the next explicit `save` restricts the file. Unix still creates it as 0600 (no process).
    fn save_defaults(&self, settings: &AppSettings) -> Result<AppSettings, SaveError> {
        self.save_with(settings, cfg!(not(windows)), true)
    }

    /// `notes_dir_chosen`: the user picked this notes folder now (or these are the first-run
    /// defaults), so it may be created. Otherwise the folder is left alone (see
    /// `save_other_settings`).
    fn save_with(
        &self,
        settings: &AppSettings,
        restrict_acl: bool,
        notes_dir_chosen: bool,
    ) -> Result<AppSettings, SaveError> {
        let fallback = self.notes_dir_fallback().filter(|c| !c.trim().is_empty());
        let keep_configured = !notes_dir_chosen
            && fallback.is_some()
            && settings.notes_dir == self.default_notes_dir.to_string_lossy();
        let mut to_save = settings.clone();
        if !keep_configured {
            let valid_dir = self.validate_notes_dir(&settings.notes_dir).map_err(SaveError::Other)?;
            if notes_dir_chosen {
                fs::create_dir_all(&valid_dir).map_err(|e| {
                    SaveError::Other(crate::tr!("노트 폴더 생성 실패: {e}", "Couldn't create the notes folder: {e}"))
                })?;
            }
            to_save.notes_dir = valid_dir.to_string_lossy().to_string();
        }
        to_save.migrate_legacy_base();
        // The file keeps the configured folder during a fallback; the app keeps using the default.
        let mut on_disk = to_save.clone();
        if keep_configured {
            on_disk.notes_dir = fallback.clone().unwrap_or_default();
        }
        let json = serde_json::to_string_pretty(&on_disk).map_err(|e| SaveError::Other(e.to_string()))?;
        atomic_write_bytes(&self.settings_file, json.as_bytes(), restrict_acl).map_err(|e| {
            // Locked by another program: same answer as an unreadable file (503, try again).
            if is_transient_lock(&e) {
                SaveError::Busy
            } else {
                SaveError::Other(crate::tr!("설정 저장 실패: {e}", "Couldn't save settings: {e}"))
            }
        })?;

        let mtime = fs::metadata(&self.settings_file)
            .ok()
            .and_then(|m| m.modified().ok());
        remember_keys(&to_save);
        if let Ok(mut guard) = self.cache.write() {
            *guard = Some((mtime, to_save.clone()));
        }
        // The folder just saved passed the checks: nothing falls back any more.
        if !keep_configured {
            if let Ok(mut g) = self.fallback_from.write() {
                *g = None;
            }
        }
        Ok(to_save)
    }

    fn set_reset_notice(&self, backup_path: &Path, fields: Vec<String>) {
        let backup = backup_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let what = if fields.is_empty() { "the whole file".to_string() } else { fields.join(", ") };
        crate::applog::warn("settings", &format!("settings.json was partly or wholly unusable and was reset ({what}); backup: {backup}"));
        if let Ok(mut g) = self.reset_notice.lock() {
            *g = Some(ResetNotice { backup, fields });
        }
    }

    /// The last settings reset, returned only once (then forgotten).
    pub fn take_reset_notice(&self) -> Option<ResetNotice> {
        self.reset_notice.lock().ok().and_then(|mut g| g.take())
    }

    /// The configured notes folder value while it can't be used and the default folder is
    /// used instead ("" when the setting was not valid text); None when nothing fell back.
    pub fn notes_dir_fallback(&self) -> Option<String> {
        let found = self.fallback_from.read().ok().and_then(|g| g.clone());
        // The phone app's stand-in folder stays reported whatever the settings file says
        // (saving settings clears `fallback_from`).
        if self.forced_fallback && found.is_none() {
            return Some(String::new());
        }
        found
    }

    pub fn to_public(&self, settings: &AppSettings) -> PublicSettings {
        let mut masked = HashMap::new();
        let mut has = HashMap::new();
        for (k, v) in &settings.api_keys {
            masked.insert(k.clone(), mask_key(v));
            has.insert(k.clone(), !v.trim().is_empty());
        }
        // Settings files written before the voice slot existed still report it.
        for k in KEY_SLOTS {
            masked.entry(k.to_string()).or_insert_with(String::new);
            has.entry(k.to_string()).or_insert(false);
        }
        PublicSettings {
            provider: settings.provider.clone(),
            model: settings.model.clone(),
            api_keys_masked: masked,
            has_api_keys: has,
            provider_bases: settings.provider_bases.clone(),
            notes_dir: settings.notes_dir.clone(),
            settings_file: self.settings_file.to_string_lossy().to_string(),
            system_prompt: settings.system_prompt.clone(),
            presets: model_presets(),
            free_keys: settings.free_keys.clone(),
            web_search_providers: WEB_SEARCH_PROVIDERS.iter().map(|s| s.to_string()).collect(),
            paid_only_models: paid_only_models(),
            voice: settings.voice.clone(),
            settings_reset_backup: None,
            settings_reset_fields: None,
            notes_folder: None,
        }
    }
}

/// API keys are masked in the log (`applog::redact`), also after they were changed.
fn remember_keys(settings: &AppSettings) {
    for v in settings.api_keys.values() {
        crate::applog::register_secret(v);
    }
}

static UNREADABLE_LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

const SETTINGS_UNREADABLE_LOG: &str =
    "settings.json could not be read; running with the last good settings or defaults for now (the file is left untouched)";

/// 503 text when a save or a new file is refused because settings.json cannot be read right now.
pub(crate) fn settings_busy_msg() -> &'static str {
    crate::i18n::tr(
        "설정 파일을 지금 읽을 수 없어 저장하지 않았습니다. 잠시 뒤 다시 시도해 주세요.",
        "Settings couldn't be read right now, so nothing was saved. Please try again in a moment.",
    )
}

/// Why `save` failed: `Busy` = settings.json is locked by another program (503, try again).
#[derive(Debug)]
pub enum SaveError {
    Busy,
    Other(String),
}

/// Copy the settings file to `settings.json.bak-YYYYMMDD-HHMMSS` (`-1`, `-2`, ... if that
/// name exists). Returns the backup path; never overwrites an existing backup.
fn backup_settings_file(path: &Path) -> std::io::Result<PathBuf> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let base = format!("{name}.bak-{stamp}");
    // Next free suffix = highest existing one for this second + 1, so a pruned lower
    // suffix is never reused (it would sort as the oldest and be pruned immediately).
    let prefix = format!("{name}.bak-");
    let mut next: Option<u32> = None;
    if let Ok(rd) = fs::read_dir(path.parent().unwrap_or(Path::new("."))) {
        for e in rd.filter_map(|e| e.ok()) {
            let n = e.file_name().to_string_lossy().to_string();
            if n.starts_with(&base) {
                let (_, k) = backup_sort_key(&n, &prefix);
                next = Some(next.map_or(k + 1, |m| m.max(k + 1)));
            }
        }
    }
    for i in next.unwrap_or(0)..next.unwrap_or(0) + 1000 {
        let cand = if i == 0 { base.clone() } else { format!("{base}-{i}") };
        let dest = path.with_file_name(cand);
        if dest.exists() {
            continue;
        }
        fs::copy(path, &dest)?;
        return Ok(dest);
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "too many backups"))
}

/// Sort key from a backup name `<name>.bak-YYYYMMDD-HHMMSS[-N]`: (timestamp, N).
/// File mtimes are not used because `fs::copy` keeps the source's mtime on some platforms.
fn backup_sort_key(name: &str, prefix: &str) -> (String, u32) {
    let rest = name.strip_prefix(prefix).unwrap_or(name);
    let mut parts = rest.splitn(3, '-');
    let date = parts.next().unwrap_or("");
    let time = parts.next().unwrap_or("");
    let n = parts.next().and_then(|x| x.parse().ok()).unwrap_or(0);
    (format!("{date}-{time}"), n)
}

/// Keep only the newest `keep` `settings.json.bak-*` files (by the timestamp in the name).
/// The settings backups next to `path`, oldest first.
fn settings_backups(path: &Path) -> Vec<PathBuf> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else { return Vec::new() };
    let prefix = format!("{}.bak-", name.to_string_lossy());
    let Ok(rd) = fs::read_dir(dir) else { return Vec::new() };
    let mut found: Vec<((String, u32), PathBuf)> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.starts_with(&prefix).then(|| (backup_sort_key(&n, &prefix), e.path()))
        })
        .collect();
    found.sort();
    found.into_iter().map(|(_, p)| p).collect()
}

fn newest_settings_backup(path: &Path) -> Option<PathBuf> {
    settings_backups(path).pop()
}

fn prune_settings_backups(path: &Path, keep: usize) {
    let found = settings_backups(path);
    let excess = found.len().saturating_sub(keep);
    for p in found.into_iter().take(excess) {
        let _ = fs::remove_file(p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_programs_run_from_system32_by_full_path() {
        // F6: a bare name would be looked up in the app's own folder first (Downloads).
        let p = system32_exe_from(Some(r"D:\Win".into()), "icacls.exe");
        assert_eq!(p, PathBuf::from(r"D:\Win").join("System32").join("icacls.exe"));
        // Missing, empty, relative or odd values fall back to C:\Windows.
        let fallback = PathBuf::from(r"C:\Windows").join("System32").join("cmd.exe");
        for root in [None, Some(String::new()), Some("  ".into()), Some("Windows".into()), Some(r".\x".into()), Some("C:rel".into())] {
            assert_eq!(system32_exe_from(root.clone(), "cmd.exe"), fallback, "{root:?}");
        }
        // UNC roots are absolute too.
        assert_eq!(
            system32_exe_from(Some(r"\\srv\win".into()), "cmd.exe"),
            PathBuf::from(r"\\srv\win").join("System32").join("cmd.exe")
        );
    }

    #[test]
    fn welcome_note_has_english_first_then_korean() {
        assert!(WELCOME_NOTE.starts_with("# Getting Started with My Tiny Library"));
        let ko = WELCOME_NOTE.find("# My Tiny Library 시작하기").expect("Korean section");
        assert!(ko > WELCOME_NOTE.find("Welcome!").unwrap());
        assert!(WELCOME_NOTE.contains("[^1]: 트랜스포머(Transformer)"));
        assert!(WELCOME_NOTE.contains("[^en1]: In a Transformer model"));
    }

    struct TmpDir(PathBuf);
    impl TmpDir {
        fn new() -> Self {
            // Under target/ (not the OS temp dir): on macOS /var is rejected by the notes-dir policy.
            let p = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("test-tmp")
                .join(format!("cfg-{}", rand::random::<u64>()));
            fs::create_dir_all(&p).unwrap();
            TmpDir(p)
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(self.0.join("data/settings.json"), fs::Permissions::from_mode(0o600));
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn cm_in(t: &TmpDir) -> ConfigManager {
        ConfigManager::for_test(&t.0)
    }

    fn backups(cm: &ConfigManager) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(&cm.data_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("settings.json.bak-"))
            .collect();
        v.sort();
        v
    }

    #[test]
    fn garbage_settings_are_backed_up_then_reset_and_backups_pruned() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, "{ not json").unwrap();
        let s = cm.load();
        assert_eq!(s.provider, AppSettings::default_with_notes_dir(&cm.default_notes_dir).provider);
        let b = backups(&cm);
        assert_eq!(b.len(), 1);
        assert_eq!(fs::read_to_string(cm.data_dir.join(&b[0])).unwrap(), "{ not json");
        // defaults were saved
        assert!(serde_json::from_str::<AppSettings>(&fs::read_to_string(&cm.settings_file).unwrap()).is_ok());

        // second garbage event in the same second keeps the first backup
        fs::write(&cm.settings_file, "garbage two").unwrap();
        *cm.cache.write().unwrap() = None;
        cm.load();
        let b = backups(&cm);
        assert_eq!(b.len(), 2);
        let contents: Vec<String> = b.iter().map(|n| fs::read_to_string(cm.data_dir.join(n)).unwrap()).collect();
        assert!(contents.contains(&"{ not json".to_string()));
        assert!(contents.contains(&"garbage two".to_string()));

        // more than 3 -> oldest removed
        for i in 0..4 {
            fs::write(&cm.settings_file, format!("bad {i}")).unwrap();
            *cm.cache.write().unwrap() = None;
            cm.load();
        }
        let b = backups(&cm);
        assert_eq!(b.len(), 3);
        let contents: Vec<String> = b.iter().map(|n| fs::read_to_string(cm.data_dir.join(n)).unwrap()).collect();
        assert!(!contents.contains(&"{ not json".to_string()));
        assert!(contents.contains(&"bad 3".to_string()));
    }

    #[test]
    fn reset_backup_name_is_reported_once() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        assert_eq!(cm.take_reset_notice().map(|n| n.backup), None);
        fs::write(&cm.settings_file, "{ not json").unwrap();
        cm.load();
        let name = cm.take_reset_notice().map(|n| n.backup).expect("backup name");
        assert_eq!(backups(&cm), vec![name.clone()]);
        assert!(!name.contains('/') && !name.contains('\\'), "file name only: {name}");
        assert_eq!(cm.take_reset_notice().map(|n| n.backup), None);
    }

    #[test]
    fn unwritable_defaults_do_not_pile_up_backups() {
        let t = TmpDir::new();
        let mut cm = cm_in(&t);
        // A notes folder the policy rejects, so the reset to defaults cannot be saved.
        cm.default_notes_dir = PathBuf::from("relative/notes");
        fs::write(&cm.settings_file, "{ not json").unwrap();
        for _ in 0..4 {
            cm.load();
        }
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), "{ not json");
        let b = backups(&cm);
        assert_eq!(b.len(), 1, "one backup of the same broken file: {b:?}");
        assert_eq!(fs::read_to_string(cm.data_dir.join(&b[0])).unwrap(), "{ not json");
    }

    #[test]
    fn failed_backup_means_nothing_is_written() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, "{ not json").unwrap();
        let fail = |_: &Path| -> std::io::Result<PathBuf> {
            Err(std::io::Error::new(std::io::ErrorKind::Other, "no space"))
        };
        assert!(cm.load_with(&fail).is_err(), "writers must refuse");
        assert!(cm.cache.read().unwrap().is_none());
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), "{ not json");
        assert!(backups(&cm).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_settings_are_never_overwritten() {
        use std::os::unix::fs::PermissionsExt;
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let original = r#"{"provider":"gemini","api_keys":{"gemini":"k"}}"#;
        fs::write(&cm.settings_file, original).unwrap();
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(&cm.settings_file).is_ok() {
            // running as root: permissions do not apply
            return;
        }
        let s = cm.load();
        assert_eq!(s.notes_dir, cm.default_notes_dir.to_string_lossy());
        assert!(cm.cache.read().unwrap().is_none());
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), original);
        assert!(backups(&cm).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_settings_keep_last_good_settings() {
        use std::os::unix::fs::PermissionsExt;
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let my_notes = t.0.join("my-notes");
        let good = format!(r#"{{"provider":"gemini","notes_dir":{}}}"#, serde_json::json!(my_notes.to_string_lossy()));
        fs::write(&cm.settings_file, &good).unwrap();
        assert_eq!(cm.load().notes_dir, my_notes.to_string_lossy());

        // Changed on disk (new mtime, so the cache is not used), then unreadable.
        let changed = good.replace("gemini", "openai");
        fs::write(&cm.settings_file, &changed).unwrap();
        let f = fs::OpenOptions::new().write(true).open(&cm.settings_file).unwrap();
        f.set_modified(SystemTime::now() + Duration::from_secs(5)).unwrap();
        drop(f);
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(&cm.settings_file).is_ok() {
            // running as root: permissions do not apply
            return;
        }
        let s = cm.load();
        assert_eq!(s.notes_dir, my_notes.to_string_lossy(), "last good notes folder is kept");
        assert_eq!(s.provider, "gemini");
        assert!(cm.try_load().is_err(), "writers still see the error");
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), changed);
        assert!(backups(&cm).is_empty());
    }

    #[test]
    fn defaults_never_overwrite_a_file_saved_meanwhile() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, "{ not json").unwrap();
        let saved = r#"{"provider":"openai"}"#;
        // A PUT lands between reading the broken file and writing the defaults.
        let backup_then_save = |p: &Path| -> std::io::Result<PathBuf> {
            let b = backup_settings_file(p)?;
            fs::write(p, saved)?;
            Ok(b)
        };
        let s = cm.load_with(&backup_then_save).unwrap();
        assert_eq!(s.provider, "openai");
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), saved);
    }

    #[test]
    fn settings_that_keep_changing_are_an_error_and_never_overwritten() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, "{ bad 0").unwrap();
        let n = std::cell::Cell::new(0);
        // Every round, something else writes new broken content right after the backup.
        let backup_then_change = |p: &Path| -> std::io::Result<PathBuf> {
            let b = backup_settings_file(p)?;
            n.set(n.get() + 1);
            fs::write(p, format!("{{ bad {}", n.get()))?;
            Ok(b)
        };
        assert!(cm.load_with(&backup_then_change).is_err(), "writers must refuse");
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), "{ bad 3");
        assert_eq!(cm.take_reset_notice().map(|n| n.backup), None);
    }

    #[test]
    fn file_problems_tell_permission_from_another_program() {
        use std::io::{Error, ErrorKind};
        // Windows: 5 = access denied, 32 = sharing violation, 33 = lock violation.
        assert_eq!(file_problem(&Error::from_raw_os_error(5), true), FileProblem::NoPermission);
        assert_eq!(file_problem(&Error::from(ErrorKind::PermissionDenied), true), FileProblem::NoPermission);
        assert_eq!(file_problem(&Error::from_raw_os_error(32), true), FileProblem::InUse);
        assert_eq!(file_problem(&Error::from_raw_os_error(33), true), FileProblem::InUse);
        assert_eq!(file_problem(&Error::from(ErrorKind::NotFound), true), FileProblem::Other);
        // Elsewhere the same numbers mean other things; only PermissionDenied counts.
        assert_eq!(file_problem(&Error::from(ErrorKind::PermissionDenied), false), FileProblem::NoPermission);
        assert_eq!(file_problem(&Error::new(ErrorKind::Other, "x"), false), FileProblem::Other);

        crate::i18n::set_current(crate::i18n::Lang::Ko);
        let perm = file_error_text_for(&Error::from(ErrorKind::PermissionDenied), true);
        assert!(perm.starts_with("이 파일을 바꿀 권한이 없습니다"), "{perm}");
        assert!(perm.contains("제어된 폴더 액세스"), "{perm}");
        let busy = file_error_text_for(&Error::from_raw_os_error(32), true);
        assert!(busy.starts_with("다른 프로그램이 이 파일을 쓰고 있습니다"), "{busy}");
        assert_ne!(perm, busy);
        // Not Windows: the system's own words stay.
        let denied = Error::from(ErrorKind::PermissionDenied);
        assert_eq!(file_error_text_for(&denied, false), denied.to_string());
        assert_eq!(file_error_text_for(&Error::new(ErrorKind::Other, "disk full"), true), "disk full");
    }

    #[test]
    fn transient_lock_errors() {
        use std::io::{Error, ErrorKind};
        assert_eq!(is_transient_lock(&Error::from(ErrorKind::PermissionDenied)), cfg!(windows));
        assert!(!is_transient_lock(&Error::from(ErrorKind::NotFound)));
        assert!(!is_transient_lock(&Error::new(ErrorKind::Other, "boom")));
        // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION on Windows (other codes elsewhere).
        assert_eq!(is_transient_lock(&Error::from_raw_os_error(32)), cfg!(windows));
        assert_eq!(is_transient_lock(&Error::from_raw_os_error(33)), cfg!(windows));

        let mut calls = 0;
        let r: std::io::Result<()> = retry_win_io(|| {
            calls += 1;
            Err(Error::new(ErrorKind::Other, "boom"))
        });
        assert!(r.is_err());
        assert_eq!(calls, 1, "other errors are not retried");
        let mut calls = 0;
        let r = retry_win_io(|| {
            calls += 1;
            if calls < 3 { Err(Error::from(ErrorKind::PermissionDenied)) } else { Ok(calls) }
        });
        if cfg!(windows) {
            assert_eq!(r.unwrap(), 3, "retried until it worked");
        } else {
            assert!(r.is_err());
            assert_eq!(calls, 1, "a real permission error is not retried");
        }
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn old_settings_without_free_keys_load() {
        let s: AppSettings =
            serde_json::from_str(r#"{"provider":"gemini","model":"gemini/gemini-3.8-flash"}"#).unwrap();
        assert!(s.free_keys.is_empty());
        assert!(!is_free(&s, "gemini", "gemini-3.8-flash"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn apply_free_keys_rules() {
        let mut s = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        let mut u = HashMap::new();
        u.insert("bogus".to_string(), true);
        u.insert(" Gemini ".to_string(), true);
        u.insert("openrouter".to_string(), true);
        apply_free_keys(&mut s, &u);
        assert_eq!(s.free_keys.get("gemini"), Some(&true));
        assert_eq!(s.free_keys.get("openrouter"), Some(&true));
        assert!(!s.free_keys.contains_key("bogus"));
        let mut u2 = HashMap::new();
        u2.insert("GEMINI".to_string(), false);
        apply_free_keys(&mut s, &u2);
        assert!(!s.free_keys.contains_key("gemini"));
        assert!(s.free_keys.contains_key("openrouter"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn is_free_rules() {
        let mut s = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        s.free_keys.insert("gemini".into(), true);
        assert!(is_free(&s, "gemini", "x"));
        assert!(!is_free(&s, "anthropic", "x"));
        let s = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        assert!(is_free(&s, "openrouter", "meta/llama:FREE"));
        assert!(!is_free(&s, "openrouter", "meta/llama"));
        assert!(!is_free(&s, "gemini", "foo:free"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn is_free_uses_routed_provider() {
        let s = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        let (p, m) = crate::llm::route_model("openrouter/x/y:free", "gemini");
        assert!(is_free(&s, &p, &m));
    }

    #[test]
    fn public_settings_expose_new_fields() {
        // Built directly so the test never touches real user folders.
        let cm = ConfigManager {
            data_dir: PathBuf::from("/tmp/n/data"),
            portable: false,
            settings_file: PathBuf::from("/tmp/n/data/settings.json"),
            default_notes_dir: PathBuf::from("/tmp/n"),
            cache: RwLock::new(None),
            reset_notice: std::sync::Mutex::new(None),
            fallback_from: RwLock::new(None),
            forced_fallback: false,
            app_owns_notes_dir: false,
        };
        let s = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        let v = serde_json::to_value(cm.to_public(&s)).unwrap();
        assert!(v.get("free_keys").is_some());
        assert_eq!(
            v["web_search_providers"],
            serde_json::json!(["gemini", "anthropic", "openrouter"])
        );
        let all: Vec<String> = model_presets().into_values().flatten().collect();
        let paid = v["paid_only_models"].as_array().unwrap();
        assert!(!paid.is_empty());
        for id in paid {
            assert!(all.contains(&id.as_str().unwrap().to_string()));
        }
    }

    #[test]
    fn mask_key_shows_only_last_four() {
        assert_eq!(mask_key(""), "");
        assert_eq!(mask_key("short"), "••••");
        assert_eq!(mask_key("12345678"), "••••");
        assert_eq!(mask_key("sk-abcdefghijkl1234"), "••••1234");
        assert!(!mask_key("sk-abcdefghijkl1234").contains("sk-"));
        assert_eq!(mask_key("가나다라마바사아자차"), "••••사아자차");
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn masked_input_detection() {
        let saved = "sk-abcdefghijkl1234";
        assert!(looks_masked("••••1234", saved));
        assert!(looks_masked("sk-a***********1234", saved));
        assert!(looks_masked("••••", ""));
        assert!(!looks_masked("sk-newkey-999999", saved));
        assert!(!looks_masked("", saved));
    }

    #[test]
    fn legacy_api_base_migrates_to_current_provider() {
        let mut s = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        s.provider = "ollama".into();
        s.api_base = "http://192.168.0.5:11434/".into();
        s.migrate_legacy_base();
        assert_eq!(s.base_for("ollama"), "http://192.168.0.5:11434");
        assert_eq!(s.api_base, "");
        // Serialized form no longer carries api_base
        let json = serde_json::to_value(&s).unwrap();
        assert!(json.get("api_base").is_none());
        assert!(json.get("provider_bases").is_some());

        let mut g = AppSettings::default_with_notes_dir(Path::new("/tmp/n"));
        g.provider = "gemini".into();
        g.api_base = "https://example.com".into();
        g.migrate_legacy_base();
        assert!(g.provider_bases.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn notes_dir_policy_unix() {
        let home = Path::new("/home/alice");
        let data = Path::new("/home/alice/.config/MyTinyLibrary");
        let ok = |p: &str| check_notes_dir_policy(Path::new(p), Some(home), data);
        assert!(ok("/home/alice/Documents/MyTinyLibrary").is_ok());
        assert!(ok("/home/alice/notes").is_ok());
        assert!(ok("/mnt/usb/notes").is_ok());
        assert!(ok("/").is_err());
        assert!(ok("/etc").is_err());
        assert!(ok("/usr/local/notes").is_err());
        assert!(ok("/home").is_err());
        assert!(ok("/Users").is_err());
        assert!(ok("/Volumes").is_err());
        assert!(ok("/home/alice").is_err());
        assert!(ok("/home/alice/.config").is_err());
        assert!(ok("/home/alice/.config/MyTinyLibrary").is_err());
        assert!(ok("/home/alice/.config/MyTinyLibrary/notes").is_err());
        assert!(ok("/Windows/System32").is_err());
    }

    #[test]
    fn ancestor_check_is_component_based() {
        assert!(is_same_or_ancestor(Path::new("/a/b"), Path::new("/a/b/c")));
        assert!(is_same_or_ancestor(Path::new("/a/b"), Path::new("/a/b")));
        assert!(!is_same_or_ancestor(Path::new("/a/b"), Path::new("/a/bc")));
        assert!(!is_same_or_ancestor(Path::new("/a/b/c"), Path::new("/a/b")));
    }

    #[test]
    fn prune_orders_by_name_not_mtime() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        // Names say 2 < 10 < 11 < newer-second; mtimes are all "now" in creation order reversed.
        for n in ["20260101-000000-10", "20260101-000000", "20260101-000000-2", "20260102-000000", "20250101-000000"] {
            fs::write(cm.data_dir.join(format!("settings.json.bak-{n}")), n).unwrap();
        }
        prune_settings_backups(&cm.settings_file, 3);
        assert_eq!(
            backups(&cm),
            vec![
                "settings.json.bak-20260101-000000-10".to_string(),
                "settings.json.bak-20260101-000000-2".to_string(),
                "settings.json.bak-20260102-000000".to_string(),
            ]
        );
    }

    #[test]
    fn invalid_utf8_is_backed_up_then_reset() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, [0xff, 0xfe, 0xfa, b'{']).unwrap();
        assert!(cm.try_load().is_ok());
        let b = backups(&cm);
        assert_eq!(b.len(), 1);
        assert_eq!(fs::read(cm.data_dir.join(&b[0])).unwrap(), vec![0xff, 0xfe, 0xfa, b'{']);
        assert!(serde_json::from_str::<AppSettings>(&fs::read_to_string(&cm.settings_file).unwrap()).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn settings_file_is_owner_only_on_every_write() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let t = TmpDir::new();
        let cm = cm_in(&t);
        // Defaults written by load() on first run (Windows skips only the icacls step there).
        let d = cm.load();
        assert_eq!(mode(&cm.settings_file), 0o600);
        // Explicit save (update_settings).
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o644)).unwrap();
        cm.save(&d).unwrap();
        assert_eq!(mode(&cm.settings_file), 0o600);
        // Defaults written by load() after a corrupt file was backed up.
        fs::write(&cm.settings_file, "{ not json").unwrap();
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o644)).unwrap();
        *cm.cache.write().unwrap() = None;
        cm.load();
        assert_eq!(mode(&cm.settings_file), 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn try_load_reports_unreadable_file() {
        use std::os::unix::fs::PermissionsExt;
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let original = r#"{"provider":"gemini"}"#;
        fs::write(&cm.settings_file, original).unwrap();
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(&cm.settings_file).is_ok() {
            return;
        }
        assert!(cm.try_load().is_err());
        fs::set_permissions(&cm.settings_file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), original);
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn atomic_write_failure_keeps_original_and_removes_temp() {
        let t = TmpDir::new();
        let target = t.0.join("note.md");
        fs::write(&target, "original").unwrap();
        let err = atomic_write_with(&target, b"new", false, &mut |_, _| {
            Err(std::io::Error::new(std::io::ErrorKind::Other, "boom"))
        });
        assert!(err.is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "original");
        assert_eq!(names_in(&t.0), vec!["note.md"]);
    }

    #[test]
    fn atomic_write_replaces_and_keeps_permissions() {
        let t = TmpDir::new();
        let target = t.0.join("note.md");
        fs::write(&target, "original").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        }
        atomic_write_bytes(&target, b"new", false).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert_eq!(names_in(&t.0), vec!["note.md"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o640);
        }
    }

    fn write_aged(path: &Path, age: Duration) {
        fs::write(path, "x").unwrap();
        let f = fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(SystemTime::now() - age).unwrap();
    }

    #[test]
    fn temp_cleanup_removes_only_old_own_temp_files() {
        let t = TmpDir::new();
        let day = Duration::from_secs(24 * 60 * 60);
        let old = day + Duration::from_secs(3600);
        write_aged(&t.0.join(".note.md.123.tmp"), old); // removed
        write_aged(&t.0.join(".settings.json.9.tmp"), old); // removed
        write_aged(&t.0.join(".fresh.md.1.tmp"), Duration::from_secs(60)); // too new
        write_aged(&t.0.join("visible.tmp"), old); // not dot-prefixed
        write_aged(&t.0.join(".hidden.txt"), old); // not .tmp
        write_aged(&t.0.join(".rename-5.tmp"), old); // old rename temp: may hold a user note
        write_aged(&t.0.join(".foo.tmp"), old); // another app's temp
        write_aged(&t.0.join(".note.md.99999999999.tmp"), old); // number is not a u32
        write_aged(&t.0.join("note~rename-5.md"), old); // a user note
        write_aged(&t.0.join("note.md"), old);
        fs::create_dir_all(t.0.join(".dir.tmp")).unwrap(); // folder, never touched
        fs::create_dir_all(t.0.join("sub")).unwrap();
        write_aged(&t.0.join("sub/.deep.md.7.tmp"), old); // shallow only
        let removed = cleanup_stale_temp_files(&t.0, day);
        assert_eq!(removed, 2);
        assert_eq!(
            names_in(&t.0),
            vec![
                ".dir.tmp",
                ".foo.tmp",
                ".fresh.md.1.tmp",
                ".hidden.txt",
                ".note.md.99999999999.tmp",
                ".rename-5.tmp",
                "note.md",
                "note~rename-5.md",
                "sub",
                "visible.tmp"
            ]
        );
        assert!(t.0.join("sub/.deep.md.7.tmp").exists());
        assert_eq!(cleanup_stale_temp_files(&t.0.join("missing"), day), 0);
    }

    // S-L10: leftover temp files are cleaned in every folder of the notes, not only the top.
    #[test]
    fn temp_cleanup_walks_every_folder_but_not_links() {
        let t = TmpDir::new();
        let hour = Duration::from_secs(3600);
        let old = hour + Duration::from_secs(60);
        fs::create_dir_all(t.0.join("a/b/c")).unwrap();
        fs::create_dir_all(t.0.join(".trash")).unwrap();
        write_aged(&t.0.join(".top.md.1.tmp"), old);
        write_aged(&t.0.join("a/b/c/.deep.md.2.tmp"), old);
        write_aged(&t.0.join(".trash/.x.mtl-trash.json.3.tmp"), old);
        write_aged(&t.0.join("a/.young.md.4.tmp"), Duration::from_secs(60));
        write_aged(&t.0.join("a/.foo.tmp"), old);
        let elsewhere = TmpDir::new();
        write_aged(&elsewhere.0.join(".outside.md.5.tmp"), old);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&elsewhere.0, t.0.join("a/link")).unwrap();
        assert_eq!(cleanup_stale_temp_files_tree(&t.0, hour, 3), 3);
        assert!(!t.0.join("a/b/c/.deep.md.2.tmp").exists());
        assert!(t.0.join("a/.young.md.4.tmp").exists());
        assert!(t.0.join("a/.foo.tmp").exists());
        assert!(elsewhere.0.join(".outside.md.5.tmp").exists(), "links are never followed");
        // The depth limit holds.
        write_aged(&t.0.join("a/b/c/.deep.md.6.tmp"), old);
        assert_eq!(cleanup_stale_temp_files_tree(&t.0, hour, 2), 0);
    }

    // Fix round 1 (M9): repository and package folders are skipped.
    #[test]
    fn temp_cleanup_skips_git_and_node_modules() {
        let t = TmpDir::new();
        let old = Duration::from_secs(7200);
        for d in [".git/objects", "node_modules/x", "notes"] {
            fs::create_dir_all(t.0.join(d)).unwrap();
            write_aged(&t.0.join(d).join(".f.md.1.tmp"), old);
        }
        assert_eq!(cleanup_stale_temp_files_tree(&t.0, Duration::from_secs(3600), 5), 1);
        assert!(t.0.join(".git/objects/.f.md.1.tmp").exists());
        assert!(t.0.join("node_modules/x/.f.md.1.tmp").exists());
    }

    #[test]
    fn voice_settings_default_when_missing() {
        let s: AppSettings = serde_json::from_str(r#"{"provider":"gemini"}"#).unwrap();
        assert_eq!(s.voice.engine, "openai");
        assert_eq!(s.voice.speed, 1.0);
        assert!(s.voice.barge_in);
    }

    #[test]
    fn public_settings_include_voice() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let s = AppSettings::default_with_notes_dir(&cm.default_notes_dir);
        let p = cm.to_public(&s);
        assert_eq!(p.voice.engine, "openai");
        assert_eq!(p.has_api_keys.get("voice_local"), Some(&false));
        // an older file without the slot still reports it
        let mut old = s.clone();
        old.api_keys.remove("voice_local");
        assert_eq!(cm.to_public(&old).has_api_keys.get("voice_local"), Some(&false));
    }

    fn settings_json(v: serde_json::Value) -> String {
        serde_json::to_string_pretty(&v).unwrap()
    }

    #[test]
    fn one_bad_field_keeps_every_other_setting() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let my_notes = t.0.join("my-notes");
        fs::create_dir_all(&my_notes).unwrap();
        let original = settings_json(serde_json::json!({
            "provider": "openai",
            "model": 5,
            "notes_dir": my_notes.to_string_lossy(),
            "api_keys": {"gemini": "g-key", "openai": 7},
            "voice": {"engine": "gemini", "speed": "fast"},
        }));
        fs::write(&cm.settings_file, &original).unwrap();
        let s = cm.load();
        assert_eq!(s.notes_dir, my_notes.to_string_lossy(), "notes folder survives");
        assert_eq!(s.provider, "openai");
        assert_eq!(s.model, default_model());
        assert_eq!(s.api_keys.get("gemini").map(String::as_str), Some("g-key"));
        assert_eq!(s.voice.engine, "gemini");
        assert_eq!(s.voice.speed, 1.0);
        // The file is left as it was; a copy is kept and the user is told which fields reset.
        assert_eq!(fs::read_to_string(&cm.settings_file).unwrap(), original);
        let b = backups(&cm);
        assert_eq!(b.len(), 1);
        let notice = cm.take_reset_notice().expect("notice");
        assert_eq!(notice.backup, b[0]);
        assert_eq!(notice.fields, vec!["api_keys.openai", "model", "voice.speed"]);
        assert!(cm.take_reset_notice().is_none());
        assert!(cm.notes_dir_fallback().is_none());
    }

    #[test]
    fn bad_notes_dir_type_falls_back_and_says_so() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, r#"{"provider":"openai","notes_dir":42}"#).unwrap();
        let s = cm.load();
        assert_eq!(s.provider, "openai");
        assert_eq!(s.notes_dir, cm.default_notes_dir.to_string_lossy());
        assert_eq!(cm.take_reset_notice().unwrap().fields, vec!["notes_dir"]);
        assert_eq!(cm.notes_dir_fallback(), Some(String::new()));
    }

    #[test]
    fn rejected_notes_dir_is_reported_as_fallback() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, r#"{"notes_dir":"relative/notes"}"#).unwrap();
        let s = cm.load();
        assert_eq!(s.notes_dir, cm.default_notes_dir.to_string_lossy());
        assert_eq!(cm.notes_dir_fallback(), Some("relative/notes".to_string()));
        // A good folder clears it again.
        let my_notes = t.0.join("my-notes");
        fs::create_dir_all(&my_notes).unwrap();
        fs::write(&cm.settings_file, settings_json(serde_json::json!({"notes_dir": my_notes.to_string_lossy()}))).unwrap();
        *cm.cache.write().unwrap() = None;
        cm.load();
        assert!(cm.notes_dir_fallback().is_none());
    }

    #[test]
    fn a_missing_configured_notes_folder_is_not_recreated() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let gone = t.0.join("usb-stick-notes");
        fs::write(&cm.settings_file, settings_json(serde_json::json!({"notes_dir": gone.to_string_lossy()}))).unwrap();
        let s = cm.load();
        assert_eq!(s.notes_dir, gone.to_string_lossy(), "the setting is kept");
        assert!(!gone.exists(), "an empty folder must not replace a missing one");
        assert!(cm.notes_dir_fallback().is_none());
    }

    // Fix round 1 (I-1): saving other settings never creates the notes folder.
    #[test]
    fn saving_other_settings_never_recreates_a_missing_notes_folder() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        let gone = t.0.join("renamed-in-finder");
        fs::write(&cm.settings_file, settings_json(serde_json::json!({"notes_dir": gone.to_string_lossy()}))).unwrap();
        let mut s = cm.load();
        s.model = "gemini/other".into();
        cm.save_other_settings(&s).unwrap();
        assert!(!gone.exists(), "an empty folder must not replace the missing one");
        let on_disk: AppSettings = serde_json::from_str(&fs::read_to_string(&cm.settings_file).unwrap()).unwrap();
        assert_eq!(on_disk.notes_dir, gone.to_string_lossy());
        assert_eq!(on_disk.model, "gemini/other");
        // Picking the folder (save) may create it.
        cm.save(&s).unwrap();
        assert!(gone.is_dir());
    }

    // Fix round 1 (m-9): during a fallback, saving other settings keeps the configured value.
    #[test]
    fn fallback_keeps_the_configured_notes_dir_in_the_file() {
        let t = TmpDir::new();
        let cm = cm_in(&t);
        fs::write(&cm.settings_file, r#"{"notes_dir":"relative/notes"}"#).unwrap();
        let mut s = cm.load();
        assert_eq!(s.notes_dir, cm.default_notes_dir.to_string_lossy());
        s.model = "gemini/other".into();
        let saved = cm.save_other_settings(&s).unwrap();
        assert_eq!(saved.notes_dir, cm.default_notes_dir.to_string_lossy(), "the app keeps using the default");
        let raw: serde_json::Value = serde_json::from_str(&fs::read_to_string(&cm.settings_file).unwrap()).unwrap();
        assert_eq!(raw["notes_dir"], "relative/notes");
        assert_eq!(raw["model"], "gemini/other");
        assert_eq!(cm.notes_dir_fallback(), Some("relative/notes".to_string()));
        assert_eq!(cm.load().model, "gemini/other");
        // Choosing a real folder ends the fallback.
        let mine = t.0.join("mine");
        s.notes_dir = mine.to_string_lossy().to_string();
        cm.save(&s).unwrap();
        assert!(cm.notes_dir_fallback().is_none());
        assert!(mine.is_dir());
    }

    // Fix round 1 (m-5): a partly broken file is reported once, not on every start, and the
    // partial path never prunes older backups.
    #[test]
    fn partial_reset_is_reported_once_across_starts() {
        let t = TmpDir::new();
        fs::create_dir_all(t.0.join("data")).unwrap();
        let file = t.0.join("data/settings.json");
        for i in 0..4 {
            fs::write(t.0.join("data").join(format!("settings.json.bak-2026010{i}-000000")), format!("old {i}")).unwrap();
        }
        fs::write(&file, r#"{"provider":"openai","model":3}"#).unwrap();
        let first = cm_in(&t);
        first.load();
        assert!(first.take_reset_notice().is_some());
        let next_start = cm_in(&t);
        next_start.load();
        assert!(next_start.take_reset_notice().is_none(), "already told at the last start");
        assert_eq!(backups(&next_start).len(), 5, "no backup pruned on the partial path");
    }
}
