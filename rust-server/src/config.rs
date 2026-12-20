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

const DEFAULT_SYSTEM_PROMPT: &str =
    "당신은 친절하고 명쾌한 학습 도우미입니다. 답변은 깔끔한 마크다운 형식으로 작성하며, 핵심 개념을 이해하기 쉽게 설명해 주세요. 필요할 때는 예시, 표, 코드 블록을 적절히 활용해 주세요.";

const WELCOME_NOTE: &str = r#"# My Tiny Library 시작하기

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
    "etc",
    "usr",
    "bin",
    "sbin",
    "var",
    "private",
    "dev",
    "proc",
    "sys",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_api_keys")]
    pub api_keys: HashMap<String, String>,
    #[serde(default)]
    pub api_base: String,
    #[serde(default)]
    pub notes_dir: String,
    #[serde(default = "default_system_prompt")]
    pub system_prompt: String,
}

fn default_provider() -> String {
    "gemini".to_string()
}
fn default_model() -> String {
    "gemini/gemini-3.8-flash".to_string()
}
fn default_system_prompt() -> String {
    DEFAULT_SYSTEM_PROMPT.to_string()
}
fn default_api_keys() -> HashMap<String, String> {
    let mut m = HashMap::new();
    for k in ["gemini", "openai", "anthropic", "openrouter", "custom"] {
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
            api_base: String::new(),
            notes_dir: notes_dir.to_string_lossy().to_string(),
            system_prompt: default_system_prompt(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct SettingsUpdate {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub api_keys: Option<HashMap<String, String>>,
    pub api_base: Option<String>,
    pub notes_dir: Option<String>,
    pub system_prompt: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PublicSettings {
    pub provider: String,
    pub model: String,
    pub api_keys_masked: HashMap<String, String>,
    pub has_api_keys: HashMap<String, bool>,
    pub api_base: String,
    pub notes_dir: String,
    pub system_prompt: String,
    pub presets: HashMap<String, Vec<String>>,
}

pub fn model_presets() -> HashMap<String, Vec<String>> {
    let mut m = HashMap::new();
    m.insert(
        "gemini".into(),
        vec![
            "gemini/gemini-3.8-flash".into(),
            "gemini/gemini-3.1-pro-preview".into(),
            "gemini/gemini-4-neon".into(),
            "gemini/gemini-4-carbon".into(),
            "gemini/gemini-4-hydrogen".into(),
            "gemini/gemini-4-argon".into(),
            "gemini/gemini-3.1-flash-lite".into(),
            "gemini/gemini-2.5-flash".into(),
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
            "ollama/gemma3".into(),
            "ollama/qwen2.5:7b".into(),
            "ollama/llama3.2".into(),
        ],
    );
    m.insert("custom".into(), vec![]);
    m
}

pub fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() <= 8 {
        return "*".repeat(chars.len());
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{}{}{}", head, "*".repeat(chars.len() - 8), tail)
}

pub fn resolve_provider_from_model(model: &str, fallback: &str) -> String {
    let lower = model.to_lowercase();
    if lower.starts_with("gemini/") || lower.starts_with("vertex_ai/") {
        return "gemini".into();
    }
    if lower.starts_with("openai/")
        || lower.starts_with("gpt-")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
    {
        return "openai".into();
    }
    if lower.starts_with("anthropic/") || lower.starts_with("claude") {
        return "anthropic".into();
    }
    if lower.starts_with("openrouter/") {
        return "openrouter".into();
    }
    if lower.starts_with("ollama/") || lower.starts_with("ollama_chat/") {
        return "ollama".into();
    }
    fallback.to_string()
}

pub fn retry_win_io<T, F>(mut f: F) -> std::io::Result<T>
where
    F: FnMut() -> std::io::Result<T>,
{
    let mut last_err = None;
    for attempt in 0..3 {
        match f() {
            Ok(v) => return Ok(v),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                last_err = Some(e);
                if attempt < 2 {
                    thread::sleep(Duration::from_millis(60 * (attempt as u64 + 1)));
                }
            }
            Err(e) => return Err(e),
        }
    }
    Err(last_err.unwrap())
}

pub fn atomic_write_bytes(path: &Path, data: &[u8], restrict_acl: bool) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        rand::random::<u32>()
    );
    let tmp_path = path.with_file_name(tmp_name);
    {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    if let Err(e) = retry_win_io(|| fs::rename(&tmp_path, path)) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if restrict_acl {
        apply_owner_only_acl(path);
    }
    Ok(())
}

fn apply_owner_only_acl(path: &Path) {
    #[cfg(windows)]
    {
        if let Ok(username) = std::env::var("USERNAME") {
            if !username.trim().is_empty() {
                let _ = Command::new("icacls")
                    .args([
                        path.to_string_lossy().as_ref(),
                        "/inheritance:r",
                        "/grant:r",
                        &format!("{}:F", username.trim()),
                    ])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

pub struct ConfigManager {
    pub data_dir: PathBuf,
    pub settings_file: PathBuf,
    pub default_notes_dir: PathBuf,
    cache: RwLock<Option<(Option<SystemTime>, AppSettings)>>,
}

impl ConfigManager {
    pub fn new() -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

        #[cfg(target_os = "macos")]
        let (data_dir, default_notes_dir) = {
            let in_app_bundle = exe_dir.ends_with("Contents/MacOS");
            if in_app_bundle {
                if let Ok(home) = std::env::var("HOME") {
                    let home_path = PathBuf::from(home);
                    (
                        home_path
                            .join("Library")
                            .join("Application Support")
                            .join("MyTinyLibrary")
                            .join("data"),
                        home_path.join("Documents").join("MyTinyLibrary"),
                    )
                } else {
                    (exe_dir.join("data"), exe_dir.join("notes"))
                }
            } else {
                (exe_dir.join("data"), exe_dir.join("notes"))
            }
        };

        #[cfg(not(target_os = "macos"))]
        let (data_dir, default_notes_dir) = (exe_dir.join("data"), exe_dir.join("notes"));

        let settings_file = data_dir.join("settings.json");

        let _ = fs::create_dir_all(&data_dir);
        let _ = fs::create_dir_all(&default_notes_dir);

        // Create welcome note if notes folder is completely empty on first run
        if let Ok(mut entries) = fs::read_dir(&default_notes_dir) {
            if entries.next().is_none() {
                let _ = atomic_write_bytes(
                    &default_notes_dir.join("시작하기.md"),
                    WELCOME_NOTE.as_bytes(),
                    false,
                );
            }
        }

        Self {
            data_dir,
            settings_file,
            default_notes_dir,
            cache: RwLock::new(None),
        }
    }

    pub fn validate_notes_dir(&self, raw: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("유효하지 않은 노트 폴더 경로입니다.".into());
        }
        if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
            return Err("네트워크(UNC) 경로는 노트 폴더로 지정할 수 없습니다.".into());
        }
        let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
            if let Ok(home) = std::env::var("HOME") {
                PathBuf::from(home).join(rest)
            } else {
                PathBuf::from(trimmed)
            }
        } else {
            PathBuf::from(trimmed)
        };
        let resolved = if expanded.exists() {
            fs::canonicalize(&expanded).unwrap_or(expanded)
        } else {
            expanded
        };
        let clean_str = resolved.to_string_lossy();
        let stripped_prefix = clean_str.strip_prefix(r"\\?\").unwrap_or(&clean_str);
        let clean_path = PathBuf::from(stripped_prefix);

        if clean_path.parent().is_none() {
            return Err("드라이브 루트 폴더는 노트 폴더로 지정할 수 없습니다.".into());
        }

        let normal_parts: Vec<String> = clean_path
            .components()
            .filter_map(|c| match c {
                Component::Normal(os) => Some(os.to_string_lossy().to_lowercase()),
                _ => None,
            })
            .collect();
        if let Some(first) = normal_parts.first() {
            if FORBIDDEN_WIN_ROOT_DIRS.contains(&first.as_str()) {
                return Err("시스템 디렉터리는 노트 폴더로 지정할 수 없습니다.".into());
            }
            #[cfg(unix)]
            if FORBIDDEN_UNIX_ROOT_DIRS.contains(&first.as_str()) {
                return Err("시스템 디렉터리는 노트 폴더로 지정할 수 없습니다.".into());
            }
        }

        if let Ok(data_canon) = fs::canonicalize(&self.data_dir) {
            if let Ok(target_canon) = fs::canonicalize(&clean_path) {
                if target_canon.starts_with(&data_canon) {
                    return Err("앱 내부 설정 디렉터리는 노트 폴더로 지정할 수 없습니다.".into());
                }
            }
        }

        Ok(clean_path)
    }

    pub fn load(&self) -> AppSettings {
        let mtime = fs::metadata(&self.settings_file)
            .ok()
            .and_then(|m| m.modified().ok());

        if let Ok(guard) = self.cache.read() {
            if let Some((cached_mtime, cached)) = guard.as_ref() {
                if *cached_mtime == mtime && mtime.is_some() {
                    return cached.clone();
                }
            }
        }

        if !self.settings_file.exists() {
            let defaults = AppSettings::default_with_notes_dir(&self.default_notes_dir);
            let _ = self.save(&defaults);
            return defaults;
        }

        let content = fs::read_to_string(&self.settings_file).unwrap_or_default();
        let trimmed = content.trim_start_matches('\u{feff}');
        let mut settings: AppSettings = match serde_json::from_str(trimmed) {
            Ok(s) => s,
            Err(_) => {
                let _ = fs::copy(&self.settings_file, self.settings_file.with_extension("json.bak"));
                let defaults = AppSettings::default_with_notes_dir(&self.default_notes_dir);
                let _ = self.save(&defaults);
                return defaults;
            }
        };

        if settings.notes_dir.trim().is_empty()
            || self.validate_notes_dir(&settings.notes_dir).is_err()
        {
            settings.notes_dir = self.default_notes_dir.to_string_lossy().to_string();
        }
        let _ = fs::create_dir_all(&settings.notes_dir);

        if let Ok(mut guard) = self.cache.write() {
            *guard = Some((mtime, settings.clone()));
        }
        settings
    }

    pub fn save(&self, settings: &AppSettings) -> Result<AppSettings, String> {
        let valid_dir = self.validate_notes_dir(&settings.notes_dir)?;
        fs::create_dir_all(&valid_dir).map_err(|e| format!("노트 폴더 생성 실패: {e}"))?;

        let mut to_save = settings.clone();
        to_save.notes_dir = valid_dir.to_string_lossy().to_string();
        let json = serde_json::to_string_pretty(&to_save).map_err(|e| e.to_string())?;
        atomic_write_bytes(&self.settings_file, json.as_bytes(), true)
            .map_err(|e| format!("설정 저장 실패: {e}"))?;

        let mtime = fs::metadata(&self.settings_file)
            .ok()
            .and_then(|m| m.modified().ok());
        if let Ok(mut guard) = self.cache.write() {
            *guard = Some((mtime, to_save.clone()));
        }
        Ok(to_save)
    }

    pub fn to_public(settings: &AppSettings) -> PublicSettings {
        let mut masked = HashMap::new();
        let mut has = HashMap::new();
        for (k, v) in &settings.api_keys {
            masked.insert(k.clone(), mask_key(v));
            has.insert(k.clone(), !v.trim().is_empty());
        }
        PublicSettings {
            provider: settings.provider.clone(),
            model: settings.model.clone(),
            api_keys_masked: masked,
            has_api_keys: has,
            api_base: settings.api_base.clone(),
            notes_dir: settings.notes_dir.clone(),
            system_prompt: settings.system_prompt.clone(),
            presets: model_presets(),
        }
    }
}
