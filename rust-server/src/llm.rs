use axum::extract::State;
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use url::{Host, Url};

use crate::config::{is_free, looks_masked, SettingsUpdate, BASE_URL_PROVIDERS, KEY_SLOTS, KNOWN_PROVIDERS, VOICE_ENGINES, WEB_SEARCH_PROVIDERS};
use crate::AppState;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Model list requests are short; the shared client has no total timeout (streams can be long).
const LIST_TIMEOUT: Duration = Duration::from_secs(30);
/// Time allowed until the AI server starts answering (headers).
const FIRST_RESPONSE_TIMEOUT: Duration = Duration::from_secs(120);
/// Time allowed between two chunks of a running answer.
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
/// Local models may need minutes to load into memory.
const OLLAMA_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_MESSAGE_BYTES: usize = 50_000;
const MAX_HISTORY: usize = 100;
const DEFAULT_OLLAMA_BASE: &str = "http://localhost:11434";

fn truncated_notice() -> &'static str {
    crate::i18n::tr(
        "\n\n> ⚠️ 답변이 길이 제한으로 잘렸습니다.",
        "\n\n> ⚠️ The answer was cut off by the length limit.",
    )
}
fn safety_notice() -> &'static str {
    crate::i18n::tr(
        "\n\n> ⚠️ AI 안전 정책 때문에 답변이 중간에 멈췄습니다.",
        "\n\n> ⚠️ The answer stopped partway because of the AI safety policy.",
    )
}
fn pause_notice_for(l: crate::i18n::Lang) -> &'static str {
    crate::i18n::tr_for(
        l,
        "\n\n(검색이 길어져 답이 중간에 멈췄습니다. 다시 물어 보세요.)",
        "\n\n(The search ran long and the answer stopped partway. Please ask again.)",
    )
}
fn pause_notice() -> &'static str {
    pause_notice_for(crate::i18n::current())
}
pub(crate) fn no_search_line() -> &'static str {
    crate::i18n::tr(
        "(이번 답은 웹 검색 없이 작성되었습니다)",
        "(This answer was written without web search)",
    )
}
pub(crate) fn search_denied_msg() -> &'static str {
    crate::i18n::tr(
        "웹 검색이 거부되었습니다. 무료 키이거나 검색 한도를 넘었을 수 있습니다. 설정에서 '무료 키'를 표시하면 이 스위치가 꺼집니다.",
        "Web search was refused. You may be on a free key or past the search limit. Marking the key as \"free\" in Settings turns this switch off.",
    )
}
pub(crate) fn search_off_hint() -> &'static str {
    crate::i18n::tr(" 웹 검색을 끄고 다시 해 보세요.", " Turn off web search and try again.")
}
pub(crate) fn free_503_hint() -> &'static str {
    crate::i18n::tr(
        "무료 키는 서버가 붐빌 때 먼저 거절됩니다. Flash 계열 모델을 쓰면 덜 막힙니다.",
        "Free keys are turned away first when the server is busy. A Flash-class model gets blocked less often.",
    )
}
const MAX_SOURCES: usize = 5;
const MAX_TITLE_CHARS: usize = 80;
fn custom_base_required() -> &'static str {
    crate::i18n::tr("Custom 주소(Base URL)를 먼저 입력해 주세요.", "Enter the Custom address (Base URL) first.")
}

#[derive(Debug, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Deserialize)]
pub struct ChatStreamRequest {
    pub messages: Vec<ChatMessage>,
    pub note_title: Option<String>,
    pub note_context: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub web_search: bool,
    /// `"voice"` = short spoken answers, web search off. Other values are ignored.
    #[serde(default)]
    pub style: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FollowUpStreamRequest {
    pub selected_text: String,
    #[serde(default)]
    pub surrounding_context: String,
    pub question: String,
    pub note_title: Option<String>,
    #[serde(default = "default_insert_mode")]
    pub insert_mode: String,
    pub model: Option<String>,
    #[serde(default)]
    pub web_search: bool,
}

fn default_insert_mode() -> String {
    "below".into()
}

#[derive(Debug, Deserialize)]
pub struct FetchModelsRequest {
    pub provider: String,
    pub api_key: Option<String>,
    pub api_base: Option<String>,
}

pub(crate) fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "detail": msg.into() }))).into_response()
}

fn short_text(s: &str, max_chars: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push('…');
    out
}

// ---------------------------------------------------------------------------
// Base URL validation (SSRF guard)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IpClass {
    /// Normal internet address.
    Public,
    /// Loopback / LAN / CGNAT / ULA: allowed only for providers the user points at themselves.
    Private,
    /// Never allowed (link-local incl. cloud metadata, multicast, reserved, documentation...).
    Forbidden,
}

fn classify_v4(v4: Ipv4Addr) -> IpClass {
    let o = v4.octets();
    if v4.is_unspecified()
        || o[0] == 0
        || v4.is_link_local()
        || v4.is_multicast()
        || v4.is_broadcast()
        || o[0] >= 240
        || v4.is_documentation()
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
    {
        return IpClass::Forbidden;
    }
    if v4.is_loopback() || v4.is_private() || (o[0] == 100 && (o[1] & 0xc0) == 64) {
        return IpClass::Private;
    }
    IpClass::Public
}

fn classify_v6(v6: Ipv6Addr) -> IpClass {
    if let Some(v4) = v6.to_ipv4_mapped() {
        return classify_v4(v4);
    }
    let s = v6.segments();
    if v6.is_loopback() {
        return IpClass::Private;
    }
    if v6.is_unspecified() || v6.is_multicast() {
        return IpClass::Forbidden;
    }
    // link-local fe80::/10, deprecated site-local fec0::/10
    if (s[0] & 0xffc0) == 0xfe80 || (s[0] & 0xffc0) == 0xfec0 {
        return IpClass::Forbidden;
    }
    // documentation 2001:db8::/32, Teredo 2001::/32
    if s[0] == 0x2001 && (s[1] == 0x0db8 || s[1] == 0) {
        return IpClass::Forbidden;
    }
    // NAT64 64:ff9b::/96 embeds an IPv4 address
    if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|&x| x == 0) {
        let v4 = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
        return classify_v4(v4);
    }
    // 6to4 2002::/16 embeds an IPv4 address
    if s[0] == 0x2002 {
        let v4 = Ipv4Addr::new((s[1] >> 8) as u8, s[1] as u8, (s[2] >> 8) as u8, s[2] as u8);
        return classify_v4(v4);
    }
    // deprecated IPv4-compatible ::a.b.c.d
    if s[0..6].iter().all(|&x| x == 0) {
        return IpClass::Forbidden;
    }
    // unique local fc00::/7
    if (s[0] & 0xfe00) == 0xfc00 {
        return IpClass::Private;
    }
    IpClass::Public
}

pub(crate) fn classify_ip(ip: IpAddr) -> IpClass {
    match ip {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

/// Pure policy: every resolved address must be allowed; plain http only to local/private targets.
pub(crate) fn check_base_policy(
    is_https: bool,
    ips: &[IpAddr],
    allow_private: bool,
) -> Result<(), String> {
    if ips.is_empty() {
        return Err(crate::i18n::tr("API Base URL 호스트를 찾을 수 없습니다.", "Couldn't find the API Base URL host.").into());
    }
    let mut all_private = true;
    for ip in ips {
        match classify_ip(*ip) {
            IpClass::Forbidden => {
                return Err(crate::i18n::tr("예약된 IP 대역(링크-로컬·메타데이터 등)은 Base URL로 사용할 수 없습니다.", "Reserved IP ranges (link-local, metadata and similar) can't be used as a Base URL.").into())
            }
            IpClass::Private => {
                if !allow_private {
                    return Err(crate::i18n::tr("내부망·로컬 주소는 Ollama 또는 Custom 제공자에서만 사용할 수 있습니다.", "Internal and local addresses can only be used with the Ollama or Custom provider.").into());
                }
            }
            IpClass::Public => all_private = false,
        }
    }
    if !is_https && !all_private {
        return Err(crate::i18n::tr("외부 API Base URL은 보안을 위해 https:// 만 허용됩니다.", "For security, external API Base URLs must use https://.").into());
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedBase {
    pub url: String,
    /// Host name to pin to `addrs` (None for IP literals).
    domain: Option<String>,
    addrs: Vec<SocketAddr>,
}

fn provider_allows_private(provider: &str) -> bool {
    BASE_URL_PROVIDERS.contains(&provider)
}

/// Blocking (DNS). Call through `spawn_blocking`.
pub fn validate_api_base(raw: &str, allow_private: bool) -> Result<ValidatedBase, String> {
    let cleaned = raw.trim().trim_end_matches('/').to_string();
    let invalid = || crate::i18n::tr("유효한 http/https Base URL을 입력해 주세요.", "Enter a valid http/https Base URL.").to_string();
    if cleaned.is_empty() {
        return Err(invalid());
    }
    let parsed = Url::parse(&cleaned).map_err(|_| invalid())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(invalid());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(crate::i18n::tr("Base URL에 아이디·비밀번호를 넣을 수 없습니다.", "The Base URL can't contain a username or password.").into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(crate::i18n::tr("Base URL에는 ?나 # 뒤의 내용을 넣을 수 없습니다.", "The Base URL can't contain anything after ? or #.").into());
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let (domain, ips): (Option<String>, Vec<IpAddr>) = match parsed.host() {
        Some(Host::Ipv4(ip)) => (None, vec![IpAddr::V4(ip)]),
        Some(Host::Ipv6(ip)) => (None, vec![IpAddr::V6(ip)]),
        Some(Host::Domain(d))
            if d.eq_ignore_ascii_case("localhost") || d.eq_ignore_ascii_case("localhost.") =>
        {
            (
                Some(d.to_ascii_lowercase()),
                vec![IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)],
            )
        }
        Some(Host::Domain(d)) => {
            let d = d.to_ascii_lowercase();
            let ips: Vec<IpAddr> = (d.as_str(), port)
                .to_socket_addrs()
                .map_err(|_| crate::i18n::tr("API Base URL 호스트를 찾을 수 없습니다.", "Couldn't find the API Base URL host.").to_string())?
                .map(|sa| sa.ip())
                .collect();
            (Some(d), ips)
        }
        None => return Err(invalid()),
    };
    check_base_policy(scheme == "https", &ips, allow_private)?;
    Ok(ValidatedBase {
        url: cleaned,
        domain,
        addrs: ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect(),
    })
}

/// A slow or offline resolver (e.g. a dropped VPN) must not hold the request for the OS timeout.
const DNS_TIMEOUT: Duration = Duration::from_secs(5);
fn dns_timeout_msg() -> &'static str {
    crate::i18n::tr(
        "API Base URL 호스트를 찾는 데 시간이 너무 오래 걸립니다. 주소와 네트워크를 확인해 주세요.",
        "Looking up the API Base URL host is taking too long. Check the address and your network.",
    )
}

async fn with_dns_timeout<T>(
    limit: Duration,
    fut: impl std::future::Future<Output = Result<T, Response>>,
) -> Result<T, Response> {
    tokio::time::timeout(limit, fut)
        .await
        .unwrap_or_else(|_| Err(err_resp(StatusCode::BAD_REQUEST, dns_timeout_msg())))
}

pub(crate) async fn validate_base_async(raw: String, allow_private: bool) -> Result<ValidatedBase, Response> {
    with_dns_timeout(DNS_TIMEOUT, async move {
        tokio::task::spawn_blocking(move || validate_api_base(&raw, allow_private))
            .await
            .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::i18n::tr("주소 검증 중 오류가 발생했습니다.", "Something went wrong while checking the address.")))?
            .map_err(|m| err_resp(StatusCode::BAD_REQUEST, m))
    })
    .await
}

/// HTTP client that can only connect to the addresses checked during validation
/// (prevents DNS rebinding between the check and the request).
pub(crate) fn pinned_client(base: &ValidatedBase) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .no_proxy();
    if let Some(domain) = &base.domain {
        builder = builder.resolve_to_addrs(domain, &base.addrs);
    }
    builder
        .build()
        .map_err(|_| crate::i18n::tr("HTTP 연결을 준비하지 못했습니다.", "Couldn't prepare the HTTP connection.").to_string())
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

pub async fn read_settings(State(state): State<Arc<AppState>>) -> Response {
    // Reading settings.json and checking the folder wait for the disk (S-L9).
    crate::notes::blocking(move || {
        let settings = state.config.load();
        let mut public = state.config.to_public(&settings);
        // Tell the UI once that a broken settings file (or some of its fields) was backed up and reset.
        if let Some(notice) = state.config.take_reset_notice() {
            public.settings_reset_backup = Some(notice.backup);
            public.settings_reset_fields = Some(notice.fields);
        }
        public.notes_folder = Some(crate::notes::folder_status(&state));
        Json(public).into_response()
    })
    .await
}

pub async fn update_settings(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SettingsUpdate>,
) -> Response {
    let _settings_guard = state.settings_lock.lock().await;
    // A settings file that exists but cannot be read must not be replaced by defaults + this change.
    let Ok(mut settings) = state.config.try_load() else {
        return err_resp(StatusCode::SERVICE_UNAVAILABLE, crate::config::settings_busy_msg());
    };
    if let Some(p) = req.provider {
        let p = p.trim().to_lowercase();
        if !KNOWN_PROVIDERS.contains(&p.as_str()) {
            return err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("지원하지 않는 제공자입니다.", "That provider isn't supported."));
        }
        settings.provider = p;
    }
    if let Some(m) = req.model {
        settings.model = m.trim().to_string();
    }

    let mut base_changes: Vec<(String, String)> = Vec::new();
    if let Some(map) = req.provider_bases {
        for (k, v) in map {
            base_changes.push((k.trim().to_lowercase(), v));
        }
    }

    let mut custom_base_changed = false;
    for (prov, raw) in base_changes {
        let trimmed = raw.trim().trim_end_matches('/').to_string();
        if !BASE_URL_PROVIDERS.contains(&prov.as_str()) {
            if trimmed.is_empty() {
                continue;
            }
            return err_resp(
                StatusCode::BAD_REQUEST,
                crate::i18n::tr("이 제공자는 서버 주소(Base URL)를 바꿀 수 없습니다.", "This provider's server address (Base URL) can't be changed."),
            );
        }
        let new_val = if trimmed.is_empty() {
            String::new()
        } else {
            match validate_base_async(trimmed, provider_allows_private(&prov)).await {
                Ok(v) => v.url,
                Err(r) => return r,
            }
        };
        if prov == "custom" && new_val != settings.base_for("custom") {
            custom_base_changed = true;
        }
        if new_val.is_empty() {
            settings.provider_bases.remove(&prov);
        } else {
            settings.provider_bases.insert(prov, new_val);
        }
    }

    // Only a different folder counts as picking one (the settings window always sends the
    // field): saving other settings must never create the notes folder (see `save_other_settings`).
    let mut notes_dir_chosen = false;
    if let Some(dir) = req.notes_dir {
        let dir = dir.trim();
        if !dir.is_empty() && dir != settings.notes_dir {
            settings.notes_dir = dir.to_string();
            notes_dir_chosen = true;
        }
    }
    if let Some(prompt) = req.system_prompt {
        settings.system_prompt = prompt;
    }

    let mut voice_base_changed = false;
    if let Some(mut v) = req.voice {
        v.engine = v.engine.trim().to_lowercase();
        if !VOICE_ENGINES.contains(&v.engine.as_str()) {
            return err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("지원하지 않는 음성 엔진입니다.", "That voice engine isn't supported."));
        }
        v.speed = if v.speed.is_finite() { v.speed.clamp(0.5, 2.0) } else { 1.0 };
        v.voice = v.voice.trim().to_string();
        v.stt_model = v.stt_model.trim().to_string();
        v.tts_model = v.tts_model.trim().to_string();
        let raw = v.local_base.trim().trim_end_matches('/').to_string();
        v.local_base = if raw.is_empty() {
            String::new()
        } else {
            match validate_base_async(raw, true).await {
                Ok(b) => b.url,
                Err(r) => return r,
            }
        };
        voice_base_changed = same_base_key(&v.local_base) != same_base_key(&settings.voice.local_base);
        settings.voice = v;
    }

    let mut new_custom_key = false;
    let mut new_voice_key = false;
    if let Some(keys) = req.api_keys {
        for (k, v) in keys {
            let k = k.trim().to_lowercase();
            if !KNOWN_PROVIDERS.contains(&k.as_str()) && !KEY_SLOTS.contains(&k.as_str()) {
                continue;
            }
            let existing = settings.api_keys.get(&k).cloned().unwrap_or_default();
            if looks_masked(&v, &existing) {
                continue;
            }
            let v = v.trim().to_string();
            if k == "custom" && !v.is_empty() {
                new_custom_key = true;
            }
            if k == "voice_local" && !v.is_empty() {
                new_voice_key = true;
            }
            settings.api_keys.insert(k, v);
        }
    }
    if let Some(fk) = req.free_keys {
        crate::config::apply_free_keys(&mut settings, &fk);
    }
    // Never send an old custom key to a new, different server.
    if custom_base_changed && !new_custom_key {
        settings.api_keys.insert("custom".into(), String::new());
    }
    // Same rule for the local voice server key.
    if voice_base_changed && !new_voice_key {
        settings.api_keys.insert("voice_local".into(), String::new());
    }

    // Saving waits for the disk (and on Windows for icacls): keep it off the async runtime.
    let st = Arc::clone(&state);
    let save = move || {
        if notes_dir_chosen {
            st.config.save(&settings)
        } else {
            st.config.save_other_settings(&settings)
        }
    };
    match tokio::task::spawn_blocking(save).await {
        Ok(Ok(saved)) => {
            let mut public = state.config.to_public(&saved);
            public.notes_folder = Some(crate::notes::folder_status_async(&state).await);
            Json(public).into_response()
        }
        Ok(Err(crate::config::SaveError::Busy)) => {
            err_resp(StatusCode::SERVICE_UNAVAILABLE, crate::config::settings_busy_msg())
        }
        Ok(Err(crate::config::SaveError::Other(msg))) => err_resp(StatusCode::BAD_REQUEST, msg),
        Err(_) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, crate::i18n::tr("설정 저장 중 오류가 발생했습니다.", "Something went wrong while saving settings.")),
    }
}

// ---------------------------------------------------------------------------
// Provider error helpers
// ---------------------------------------------------------------------------

/// `{"error": "..."}` or `{"error": {"message": "..."}}` (OpenAI, Anthropic, Gemini, Ollama, OpenRouter).
fn stream_error_message(v: &Value) -> Option<String> {
    match v.get("error")? {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        Value::Object(obj) => obj
            .get("message")
            .and_then(|m| m.as_str())
            .filter(|m| !m.trim().is_empty())
            .map(|m| m.to_string())
            .or_else(|| Some(crate::i18n::tr("알 수 없는 오류", "Unknown error").into())),
        _ => None,
    }
}

fn extract_error_detail(body: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(body);
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        // Gemini sometimes wraps errors in an array.
        let v = match v.as_array().and_then(|a| a.first()) {
            Some(first) => first.clone(),
            None => v,
        };
        return stream_error_message(&v)
            .or_else(|| v.get("message").and_then(|m| m.as_str()).map(|s| s.to_string()))
            .or_else(|| v.get("detail").and_then(|m| m.as_str()).map(|s| s.to_string()))
            .map(|m| short_text(&m, 300));
    }
    if t.starts_with('<') {
        return None; // HTML error page
    }
    Some(short_text(t, 200))
}

fn map_http_error(status: u16) -> String {
    match status {
        401 => crate::i18n::tr("API 키가 유효하지 않거나 인증에 실패했습니다. 설정에서 API 키를 확인해 주세요.", "The API key is invalid or authentication failed. Check the API key in Settings.").into(),
        403 => crate::i18n::tr("해당 모델 또는 API에 접근할 권한이 없습니다. 계정 권한과 요금제를 확인해 주세요.", "You don't have access to this model or API. Check your account permissions and plan.").into(),
        404 => crate::i18n::tr("요청한 모델을 찾을 수 없습니다. 설정에서 모델 이름이 올바른지 확인해 주세요.", "The requested model wasn't found. Check the model name in Settings.").into(),
        429 => crate::i18n::tr("요청 한도(Rate Limit)를 초과했습니다. 잠시 후 다시 시도하거나 할당량을 확인해 주세요.", "The rate limit was exceeded. Try again in a moment or check your quota.").into(),
        500..=599 => crate::tr!("AI 서버 일시적 오류가 발생했습니다 (HTTP {status}). 잠시 후 다시 시도해 주세요.", "The AI server had a temporary error (HTTP {status}). Please try again in a moment."),
        _ => crate::tr!("AI 요청이 거부되었습니다 (HTTP {status}). 모델 이름과 설정을 확인해 주세요.", "The AI request was rejected (HTTP {status}). Check the model name and settings."),
    }
}

pub(crate) async fn read_body_limited(mut resp: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while out.len() < limit {
        match resp.chunk().await {
            Ok(Some(c)) => out.extend_from_slice(&c),
            _ => break,
        }
    }
    out.truncate(limit);
    out
}

pub(crate) fn retry_status(n: u32) -> String {
    crate::tr!("AI 서버가 붐벼 다시 시도하는 중… ({n}/2)", "The AI server is busy, retrying… ({n}/2)")
}

/// Wait before retry number `attempt + 1` (attempt starts at 0); only 502/503/504, at most 2 retries.
pub(crate) fn retry_delay(status: u16, attempt: u32) -> Option<Duration> {
    match status {
        502 | 503 | 504 if attempt < 2 => Some(Duration::from_secs(2u64 << attempt)),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SearchHint {
    Denied,
    Off,
}

/// Extra guidance for 400/402/403/429 when web search was on.
pub(crate) fn search_error_hint(status: u16, body_detail: &str, web_search: bool) -> Option<SearchHint> {
    if !web_search || !matches!(status, 400 | 402 | 403 | 429) {
        return None;
    }
    let d = body_detail.to_lowercase();
    if ["search", "grounding", "tool"].iter().any(|k| d.contains(k)) {
        Some(SearchHint::Denied)
    } else if matches!(status, 403 | 429) {
        Some(SearchHint::Off)
    } else {
        None
    }
}

/// Composes the final error text from the general message, the provider's detail and the hints.
fn final_error_message(
    status: u16,
    base_msg: String,
    detail: Option<&str>,
    provider: &str,
    free: bool,
    web_search: bool,
) -> String {
    let hint = search_error_hint(status, detail.unwrap_or(""), web_search);
    let mut msg = if hint == Some(SearchHint::Denied) { search_denied_msg().to_string() } else { base_msg };
    if (500..=599).contains(&status) && free && provider == "gemini" {
        msg.push('\n');
        msg.push_str(free_503_hint());
    }
    if let Some(d) = detail {
        msg.push_str(&crate::tr!("\n(AI 서버 메시지: {d})", "\n(AI server message: {d})"));
    }
    if hint == Some(SearchHint::Off) {
        msg.push_str(search_off_hint());
    }
    msg
}

/// Reads the (size- and time-limited) error body of a failed response.
async fn read_error_detail(resp: reqwest::Response) -> Option<String> {
    let body = tokio::time::timeout(Duration::from_secs(10), read_body_limited(resp, 16 * 1024))
        .await
        .unwrap_or_default();
    extract_error_detail(&body)
}

/// Friendly Korean message plus a short excerpt of what the provider said.
pub(crate) async fn http_error_message(resp: reqwest::Response) -> String {
    let base = map_http_error(resp.status().as_u16());
    match read_error_detail(resp).await {
        Some(detail) => crate::tr!("{base}\n(AI 서버 메시지: {detail})", "{base}\n(AI server message: {detail})"),
        None => base,
    }
}

// ---------------------------------------------------------------------------
// Model listing
// ---------------------------------------------------------------------------

async fn get_json(builder: reqwest::RequestBuilder, label: &str) -> Result<Value, Response> {
    let resp = builder
        .timeout(LIST_TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            let msg = if e.is_timeout() {
                crate::tr!("{label} 서버가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.", "{label} isn't responding. Please try again in a moment.")
            } else {
                crate::tr!("{label} 서버에 연결할 수 없습니다.", "Can't connect to {label}.")
            };
            err_resp(StatusCode::BAD_GATEWAY, msg)
        })?;
    if !resp.status().is_success() {
        let detail = http_error_message(resp).await;
        return Err(err_resp(StatusCode::BAD_GATEWAY, crate::tr!("모델 목록 조회 실패: {detail}", "Couldn't load the model list: {detail}")));
    }
    resp.json()
        .await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, crate::i18n::tr("응답 파싱 실패", "Couldn't read the response.")))
}

fn ids_from(data: &Value, list_key: &str, id_key: &str) -> Vec<String> {
    data.get(list_key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get(id_key).and_then(|v| v.as_str()))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default()
}

pub async fn fetch_live_models(
    State(state): State<Arc<AppState>>,
    Json(req): Json<FetchModelsRequest>,
) -> Response {
    let settings = state.config.load();
    let provider = req.provider.trim().to_lowercase();
    if !KNOWN_PROVIDERS.contains(&provider.as_str()) {
        return err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("지원하지 않는 제공자입니다.", "That provider isn't supported."));
    }
    let raw_key = req.api_key.unwrap_or_default().trim().to_string();
    let saved_key = settings
        .api_keys
        .get(&provider)
        .cloned()
        .unwrap_or_default()
        .trim()
        .to_string();
    // A masked placeholder is never a real key.
    let typed_key = if raw_key.is_empty() || looks_masked(&raw_key, &saved_key) {
        None
    } else {
        Some(raw_key)
    };

    let req_base = req
        .api_base
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/')
        .to_string();
    let saved_base = settings.base_for(&provider);
    let base_changed = !req_base.is_empty() && req_base != saved_base;

    // The saved custom key belongs to the saved custom server only.
    let api_key = match typed_key {
        Some(k) => k,
        None if provider == "custom" && base_changed => String::new(),
        None => saved_key,
    };

    if !BASE_URL_PROVIDERS.contains(&provider.as_str()) && api_key.is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("'{}' API 키를 먼저 입력한 뒤 목록을 불러와 주세요.", "Enter the '{}' API key first, then load the list.", provider),
        );
    }

    let client = &state.http_client;
    let mut models: Vec<String> = Vec::new();

    let result: Result<(), Response> = async {
        match provider.as_str() {
            "gemini" => {
                let data = get_json(
                    client
                        .get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100")
                        .header("x-goog-api-key", &api_key),
                    "Gemini",
                )
                .await?;
                if let Some(arr) = data.get("models").and_then(|v| v.as_array()) {
                    for item in arr {
                        let supports = item
                            .get("supportedGenerationMethods")
                            .and_then(|v| v.as_array())
                            .map(|m| m.iter().any(|x| x.as_str() == Some("generateContent")))
                            .unwrap_or(false);
                        if !supports {
                            continue;
                        }
                        if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                            let short = name.strip_prefix("models/").unwrap_or(name);
                            if !short.is_empty() {
                                models.push(format!("gemini/{short}"));
                            }
                        }
                    }
                }
                models.sort_by(|a, b| b.cmp(a));
            }
            "openai" => {
                let data = get_json(
                    client.get("https://api.openai.com/v1/models").bearer_auth(&api_key),
                    "OpenAI",
                )
                .await?;
                for id in ids_from(&data, "data", "id") {
                    if !["embedding", "whisper", "tts", "dall-e", "moderation"]
                        .iter()
                        .any(|s| id.contains(s))
                    {
                        models.push(format!("openai/{id}"));
                    }
                }
                models.sort_by(|a, b| b.cmp(a));
            }
            "anthropic" => {
                let data = get_json(
                    client
                        .get("https://api.anthropic.com/v1/models")
                        .header("x-api-key", &api_key)
                        .header("anthropic-version", "2023-06-01"),
                    "Anthropic",
                )
                .await?;
                models.extend(ids_from(&data, "data", "id").into_iter().map(|id| format!("anthropic/{id}")));
            }
            "openrouter" => {
                let data = get_json(
                    client.get("https://openrouter.ai/api/v1/models").bearer_auth(&api_key),
                    "OpenRouter",
                )
                .await?;
                models.extend(ids_from(&data, "data", "id").into_iter().map(|id| format!("openrouter/{id}")));
            }
            "ollama" => {
                let raw = if !req_base.is_empty() {
                    req_base.clone()
                } else if !saved_base.is_empty() {
                    saved_base.clone()
                } else {
                    DEFAULT_OLLAMA_BASE.to_string()
                };
                let base = validate_base_async(raw, true).await?;
                let pinned = pinned_client(&base).map_err(|m| err_resp(StatusCode::INTERNAL_SERVER_ERROR, m))?;
                let data = get_json(pinned.get(format!("{}/api/tags", base.url)), "Ollama").await?;
                models.extend(ids_from(&data, "models", "name").into_iter().map(|n| format!("ollama/{n}")));
            }
            "custom" => {
                let raw = if !req_base.is_empty() { req_base.clone() } else { saved_base.clone() };
                if raw.is_empty() {
                    return Err(err_resp(StatusCode::BAD_REQUEST, custom_base_required()));
                }
                let base = validate_base_async(raw, true).await?;
                let pinned = pinned_client(&base).map_err(|m| err_resp(StatusCode::INTERNAL_SERVER_ERROR, m))?;
                let mut builder = pinned.get(format!("{}/models", base.url));
                if !api_key.is_empty() {
                    builder = builder.bearer_auth(&api_key);
                }
                let data = get_json(builder, "Custom").await?;
                models.extend(ids_from(&data, "data", "id"));
            }
            _ => return Err(err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("지원하지 않는 제공자입니다.", "That provider isn't supported."))),
        }
        Ok(())
    }
    .await;

    if let Err(resp) = result {
        return resp;
    }

    Json(json!({ "provider": provider, "models": models })).into_response()
}

// ---------------------------------------------------------------------------
// Model routing
// ---------------------------------------------------------------------------

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        s.get(prefix.len()..)
    } else {
        None
    }
}

/// Explicit prefixes that select a provider. Bare names never re-route.
const ROUTING_PREFIXES: &[(&str, &str)] = &[
    ("gemini/", "gemini"),
    ("openai/", "openai"),
    ("anthropic/", "anthropic"),
    ("openrouter/", "openrouter"),
    ("ollama/", "ollama"),
];

/// Returns (provider, model id sent to the provider).
/// The selected provider is used unless the model carries an explicit provider prefix.
/// OpenRouter/Custom model ids naturally contain slashes (`openai/gpt-4o`), so for them
/// only their own prefix is stripped.
pub(crate) fn route_model(model: &str, selected: &str) -> (String, String) {
    let model = model.trim();
    let selected = selected.trim().to_lowercase();

    let own_prefix = format!("{selected}/");
    if let Some(rest) = strip_prefix_ci(model, &own_prefix) {
        return (selected, rest.to_string());
    }
    if selected == "openrouter" || selected == "custom" {
        return (selected, model.to_string());
    }
    for (prefix, provider) in ROUTING_PREFIXES {
        if let Some(rest) = strip_prefix_ci(model, prefix) {
            return ((*provider).to_string(), rest.to_string());
        }
    }
    (selected, model.to_string())
}

/// Gemini model ids go into the URL path, so only plain characters are accepted.
pub(crate) fn normalize_gemini_model(id: &str) -> Option<String> {
    let id = id.trim();
    let id = id.strip_prefix("models/").unwrap_or(id);
    if !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        Some(id.to_string())
    } else {
        None
    }
}

struct LlmTarget {
    provider: String,
    model_id: String,
    api_key: String,
    base: Option<ValidatedBase>,
    free: bool,
    web_search: bool,
}

pub(crate) fn free_block_msg() -> &'static str {
    crate::i18n::tr(
        "무료 API에서는 웹 검색을 쓸 수 없습니다. 설정에서 '무료 키' 표시를 끄거나 유료 키를 쓰세요.",
        "Web search isn't available on a free API. Turn off the \"free key\" mark in Settings or use a paid key.",
    )
}

fn unsupported_msg(label: &str) -> String {
    crate::tr!("지금 고른 AI({label})는 이 앱에서 웹 검색을 지원하지 않습니다.", "The AI you picked ({label}) doesn't support web search in this app.")
}

pub(crate) fn provider_label(provider: &str) -> &'static str {
    match provider {
        "gemini" => "Gemini",
        "openai" => "OpenAI",
        "anthropic" => "Claude",
        "openrouter" => "OpenRouter",
        "ollama" => "Ollama",
        _ => crate::i18n::tr("사용자 지정", "Custom"),
    }
}

/// Returns the user-facing refusal when web search can't be used (unsupported first, then free key).
pub(crate) fn web_search_block(provider: &str, free: bool) -> Option<String> {
    if !WEB_SEARCH_PROVIDERS.contains(&provider) {
        Some(unsupported_msg(provider_label(provider)))
    } else if free {
        Some(free_block_msg().to_string())
    } else {
        None
    }
}

async fn resolve_target(
    state: &AppState,
    model_override: Option<&str>,
    web_search: bool,
) -> Result<LlmTarget, Response> {
    let settings = state.config.load();
    let full_model = model_override
        .filter(|m| !m.trim().is_empty())
        .unwrap_or(&settings.model)
        .trim()
        .to_string();
    if full_model.is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("설정에서 사용할 모델을 지정해 주세요.", "Choose a model to use in Settings.")));
    }
    let (provider, mut model_id) = route_model(&full_model, &settings.provider);
    if !KNOWN_PROVIDERS.contains(&provider.as_str()) {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("지원하지 않는 제공자입니다. 설정을 확인해 주세요.", "That provider isn't supported. Check your settings.")));
    }
    if model_id.is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("설정에서 사용할 모델을 지정해 주세요.", "Choose a model to use in Settings.")));
    }
    if provider == "gemini" {
        model_id = normalize_gemini_model(&model_id).ok_or_else(|| {
            err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("Gemini 모델 이름에 사용할 수 없는 문자가 있습니다.", "The Gemini model name contains characters that aren't allowed."))
        })?;
    }

    let free = is_free(&settings, &provider, &model_id);
    if web_search {
        if let Some(msg) = web_search_block(&provider, free) {
            return Err(err_resp(StatusCode::BAD_REQUEST, msg));
        }
    }

    let api_key = settings
        .api_keys
        .get(&provider)
        .cloned()
        .unwrap_or_default()
        .trim()
        .to_string();
    if !BASE_URL_PROVIDERS.contains(&provider.as_str()) && api_key.is_empty() {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!("설정창에서 '{}' API 키를 먼저 입력해 주세요.", "Enter the '{}' API key in Settings first.", provider),
        ));
    }

    let base = match provider.as_str() {
        "ollama" => {
            let raw = settings.base_for("ollama");
            let raw = if raw.is_empty() { DEFAULT_OLLAMA_BASE.to_string() } else { raw };
            Some(validate_base_async(raw, true).await?)
        }
        "custom" => {
            let raw = settings.base_for("custom");
            if raw.is_empty() {
                return Err(err_resp(StatusCode::BAD_REQUEST, custom_base_required()));
            }
            Some(validate_base_async(raw, true).await?)
        }
        _ => None,
    };

    Ok(LlmTarget {
        provider,
        model_id,
        api_key,
        base,
        free,
        web_search,
    })
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

/// Collects raw bytes and yields only complete lines, so a UTF-8 character split
/// across two network chunks is never broken.
#[derive(Default)]
pub(crate) struct LineBuffer {
    buf: Vec<u8>,
}

impl LineBuffer {
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, &'static str> {
        let mut out = Vec::new();
        let mut search_from = self.buf.len();
        self.buf.extend_from_slice(chunk);
        let mut consumed = 0;
        while let Some(rel) = self.buf[search_from..].iter().position(|&b| b == b'\n') {
            let end = search_from + rel;
            out.push(decode_line(&self.buf[consumed..end]));
            consumed = end + 1;
            search_from = consumed;
        }
        self.buf.drain(..consumed);
        if self.buf.len() > MAX_LINE_BYTES {
            self.buf.clear();
            return Err(crate::i18n::tr("AI 서버 응답 형식이 올바르지 않습니다.", "The AI server's response format is invalid."));
        }
        Ok(out)
    }

    /// Remaining text without a trailing newline (end of stream).
    pub(crate) fn finish(&mut self) -> Option<String> {
        let rest = std::mem::take(&mut self.buf);
        let line = decode_line(&rest);
        if line.trim().is_empty() {
            None
        } else {
            Some(line)
        }
    }
}

fn decode_line(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    s.strip_suffix('\r').unwrap_or(&s).to_string()
}

#[derive(Debug, PartialEq)]
pub(crate) enum StreamEvent {
    Delta(String),
    /// Shown to the user as text, but does not count as an answer.
    Notice(&'static str),
    Error(String),
    /// A web page the provider consulted (collected for the footer, never shown inline).
    Source { title: String, url: String },
    SearchUsed,
    SearchQuery(String),
    SearchError,
}

/// Single-line text safe inside markdown link text: no brackets/backslash/angle brackets, newlines become spaces.
fn clean_text(text: &str) -> String {
    let cleaned: String = text
        .chars()
        .filter(|c| !matches!(c, '[' | ']' | '\\' | '<' | '>'))
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .collect();
    cleaned.trim().to_string()
}

/// Cleans one source for a markdown link. Returns None unless the URL is http(s).
fn clean_source(title: &str, url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) || url.chars().any(|c| c.is_control()) {
        return None;
    }
    let safe_url = url.replace(' ', "%20").replace('(', "%28").replace(')', "%29");
    let mut cleaned = clean_text(title);
    if cleaned.chars().count() > MAX_TITLE_CHARS {
        cleaned = cleaned.chars().take(MAX_TITLE_CHARS).collect::<String>().trim_end().to_string() + "…";
    }
    if cleaned.is_empty() {
        cleaned = Url::parse(url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_else(|| safe_url.clone());
    }
    Some((cleaned, safe_url))
}

/// The line(s) appended after the answer when web search was requested.
pub(crate) fn search_footer(
    web_search: bool,
    used: bool,
    search_error: bool,
    sources: &[(String, String)],
    queries: &[String],
) -> Option<String> {
    if !web_search {
        return None;
    }
    if search_error {
        return Some(format!("\n\n> {}", search_denied_msg()));
    }
    if !used {
        return Some(format!("\n\n{}", no_search_line()));
    }
    let mut seen: Vec<String> = Vec::new();
    let mut links: Vec<String> = Vec::new();
    for (title, url) in sources {
        if links.len() >= MAX_SOURCES {
            break;
        }
        let Some((t, u)) = clean_source(title, url) else { continue };
        if seen.contains(&u) {
            continue;
        }
        links.push(format!("[{t}]({u})"));
        seen.push(u);
    }
    let mut qs: Vec<String> = Vec::new();
    for q in queries {
        let q = clean_text(q);
        if !q.is_empty() && !qs.contains(&q) {
            qs.push(q);
        }
    }
    let mut parts: Vec<String> = Vec::new();
    if !links.is_empty() {
        parts.push(format!("{}: {}", crate::i18n::tr("출처", "Sources"), links.join(", ")));
    }
    if !qs.is_empty() {
        parts.push(format!("{}: {}", crate::i18n::tr("검색어", "Searches"), qs.join(", ")));
    }
    if parts.is_empty() {
        return None;
    }
    // two spaces + newline = markdown hard break
    Some(format!("\n\n{}", parts.join("  \n")))
}

fn sse_data(line: &str) -> Option<Value> {
    let data = line.trim().strip_prefix("data:")?.trim();
    if data.is_empty() || data == "[DONE]" {
        return None;
    }
    serde_json::from_str(data).ok()
}

fn mid_stream_error(msg: &str) -> StreamEvent {
    StreamEvent::Error(crate::tr!(
        "AI 서버가 답변 중 오류를 보냈습니다: {}",
        "The AI server sent an error while answering: {}",
        short_text(msg, 300)
    ))
}

pub(crate) fn parse_gemini_line(line: &str, out: &mut Vec<StreamEvent>) {
    let Some(v) = sse_data(line) else { return };
    if let Some(msg) = stream_error_message(&v) {
        out.push(mid_stream_error(&msg));
        return;
    }
    if let Some(reason) = v.pointer("/promptFeedback/blockReason").and_then(|r| r.as_str()) {
        out.push(StreamEvent::Error(crate::tr!(
            "질문이 AI 안전 정책에 의해 차단되었습니다 (사유: {reason}). 질문을 바꿔 다시 시도해 주세요.",
            "The question was blocked by the AI safety policy (reason: {reason}). Please rephrase it and try again."
        )));
        return;
    }
    if let Some(parts) = v.pointer("/candidates/0/content/parts").and_then(|p| p.as_array()) {
        for part in parts {
            if part.get("thought").and_then(|t| t.as_bool()) == Some(true) {
                continue;
            }
            if let Some(t) = part.get("text").and_then(|x| x.as_str()) {
                if !t.is_empty() {
                    out.push(StreamEvent::Delta(t.to_string()));
                }
            }
        }
    }
    if let Some(g) = v.pointer("/candidates/0/groundingMetadata") {
        let queries = g.get("webSearchQueries").and_then(|q| q.as_array());
        let chunks = g.get("groundingChunks").and_then(|c| c.as_array());
        if queries.is_some_and(|q| !q.is_empty()) || chunks.is_some_and(|c| !c.is_empty()) {
            out.push(StreamEvent::SearchUsed);
        }
        for q in queries.into_iter().flatten().filter_map(|q| q.as_str()) {
            out.push(StreamEvent::SearchQuery(q.to_string()));
        }
        for c in chunks.into_iter().flatten() {
            if let Some(url) = c.pointer("/web/uri").and_then(|u| u.as_str()) {
                let title = c.pointer("/web/title").and_then(|t| t.as_str()).unwrap_or("");
                out.push(StreamEvent::Source { title: title.to_string(), url: url.to_string() });
            }
        }
    }
    match v.pointer("/candidates/0/finishReason").and_then(|r| r.as_str()) {
        Some("MAX_TOKENS") => out.push(StreamEvent::Notice(truncated_notice())),
        Some("SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII" | "IMAGE_SAFETY") => {
            out.push(StreamEvent::Notice(safety_notice()))
        }
        _ => {}
    }
}

pub(crate) fn parse_anthropic_line(line: &str, out: &mut Vec<StreamEvent>) {
    let Some(v) = sse_data(line) else { return };
    if let Some(msg) = stream_error_message(&v) {
        out.push(mid_stream_error(&msg));
        return;
    }
    match v.get("type").and_then(|t| t.as_str()) {
        Some("content_block_delta") => {
            if let Some(t) = v.pointer("/delta/text").and_then(|x| x.as_str()) {
                if !t.is_empty() {
                    out.push(StreamEvent::Delta(t.to_string()));
                }
            }
        }
        Some("content_block_start") => match v.pointer("/content_block/type").and_then(|t| t.as_str()) {
            Some("server_tool_use") => out.push(StreamEvent::SearchUsed),
            Some("web_search_tool_result") => match v.pointer("/content_block/content") {
                Some(Value::Array(items)) => {
                    for it in items {
                        if let Some(url) = it.get("url").and_then(|u| u.as_str()) {
                            let title = it.get("title").and_then(|t| t.as_str()).unwrap_or("");
                            out.push(StreamEvent::Source { title: title.to_string(), url: url.to_string() });
                        }
                    }
                }
                Some(Value::Object(_)) => out.push(StreamEvent::SearchError),
                _ => {}
            },
            _ => {}
        },
        Some("message_delta") => match v.pointer("/delta/stop_reason").and_then(|x| x.as_str()) {
            Some("max_tokens") => out.push(StreamEvent::Notice(truncated_notice())),
            Some("refusal") => out.push(StreamEvent::Notice(safety_notice())),
            Some("pause_turn") => out.push(StreamEvent::Notice(pause_notice())),
            _ => {}
        },
        _ => {}
    }
}

pub(crate) fn parse_openai_line(line: &str, out: &mut Vec<StreamEvent>) {
    let Some(v) = sse_data(line) else { return };
    if let Some(msg) = stream_error_message(&v) {
        out.push(mid_stream_error(&msg));
        return;
    }
    if let Some(t) = v.pointer("/choices/0/delta/content").and_then(|x| x.as_str()) {
        if !t.is_empty() {
            out.push(StreamEvent::Delta(t.to_string()));
        }
    }
    if let Some(anns) = v.pointer("/choices/0/delta/annotations").and_then(|a| a.as_array()) {
        let mut any = false;
        for a in anns {
            if a.get("type").and_then(|t| t.as_str()) != Some("url_citation") {
                continue;
            }
            if let Some(url) = a.pointer("/url_citation/url").and_then(|u| u.as_str()) {
                if !any {
                    out.push(StreamEvent::SearchUsed);
                    any = true;
                }
                let title = a.pointer("/url_citation/title").and_then(|t| t.as_str()).unwrap_or("");
                out.push(StreamEvent::Source { title: title.to_string(), url: url.to_string() });
            }
        }
    }
    match v.pointer("/choices/0/finish_reason").and_then(|x| x.as_str()) {
        Some("length") => out.push(StreamEvent::Notice(truncated_notice())),
        Some("content_filter") => out.push(StreamEvent::Notice(safety_notice())),
        _ => {}
    }
}

pub(crate) fn parse_ollama_line(line: &str, out: &mut Vec<StreamEvent>) {
    let line = line.trim();
    if line.is_empty() {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    if let Some(msg) = stream_error_message(&v) {
        out.push(mid_stream_error(&msg));
        return;
    }
    if let Some(t) = v.pointer("/message/content").and_then(|x| x.as_str()) {
        if !t.is_empty() {
            out.push(StreamEvent::Delta(t.to_string()));
        }
    }
    if v.get("done").and_then(|d| d.as_bool()) == Some(true)
        && v.get("done_reason").and_then(|d| d.as_str()) == Some("length")
    {
        out.push(StreamEvent::Notice(truncated_notice()));
    }
}

type SseSender = mpsc::Sender<Result<Event, Infallible>>;

fn spawn_sse_stream(
    state: Arc<AppState>,
    target: LlmTarget,
    system_prompt: String,
    messages: Vec<(String, String)>,
) -> Response {
    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(64);

    tokio::spawn(async move {
        let _permit = tokio::select! {
            _ = tx.closed() => return,
            p = state.sse_semaphore.clone().acquire_owned() => match p {
                Ok(p) => p,
                Err(_) => return,
            },
        };

        let res = run_provider_stream(&state.http_client, &target, &system_prompt, &messages, &tx).await;
        let final_val = match res {
            Ok(()) => json!({ "type": "done" }),
            Err(msg) => json!({ "type": "error", "message": msg }),
        };
        let _ = tx.send(Ok(Event::default().data(final_val.to_string()))).await;
    });

    Sse::new(ReceiverStream::new(rx))
        .keep_alive(KeepAlive::default())
        .into_response()
}

/// Sends the request, waiting at most `wait` for the first response.
/// `Ok(None)` means the user closed the answer (client disconnected).
async fn send_request(
    builder: reqwest::RequestBuilder,
    wait: Duration,
    label: &str,
    target: &LlmTarget,
    tx: &SseSender,
) -> Result<Option<reqwest::Response>, String> {
    let mut builder = builder;
    let mut attempt: u32 = 0;
    loop {
        let next = builder.try_clone();
        let sent = tokio::select! {
            _ = tx.closed() => return Ok(None),
            r = tokio::time::timeout(wait, builder.send()) => r,
        };
        let resp = match sent {
            Err(_) => return Err(crate::tr!("{label} 서버가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.", "{label} isn't responding. Please try again in a moment.")),
            Ok(Err(e)) if e.is_connect() => return Err(crate::tr!("{label} 서버에 연결할 수 없습니다.", "Can't connect to {label}.")),
            Ok(Err(_)) => return Err(crate::tr!("{label} 서버와 통신하지 못했습니다.", "Couldn't communicate with {label}.")),
            Ok(Ok(r)) => r,
        };
        if resp.status().is_success() {
            return Ok(Some(resp));
        }
        let status = resp.status().as_u16();
        if let (Some(delay), Some(retry)) = (retry_delay(status, attempt), next) {
            drop(resp);
            attempt += 1;
            let ev = json!({"type": "status", "message": retry_status(attempt)});
            if tx.send(Ok(Event::default().data(ev.to_string()))).await.is_err() {
                return Ok(None);
            }
            tokio::select! {
                _ = tx.closed() => return Ok(None),
                _ = tokio::time::sleep(delay) => {}
            }
            builder = retry;
            continue;
        }
        let base = map_http_error(status);
        let detail = read_error_detail(resp).await;
        return Err(final_error_message(
            status,
            base,
            detail.as_deref(),
            &target.provider,
            target.free,
            target.web_search,
        ));
    }
}

/// Web-search facts gathered while streaming; turned into the footer at the end.
#[derive(Default)]
struct SearchState {
    sources: Vec<(String, String)>,
    queries: Vec<String>,
    used: bool,
    error: bool,
}

/// Decides what a normally ended stream yields: an error for an empty answer, else the optional footer.
fn end_of_stream(
    got_answer: bool,
    sent_notice: bool,
    web_search: bool,
    search: &SearchState,
) -> Result<Option<String>, String> {
    if !got_answer && !sent_notice {
        if web_search && search.error {
            return Err(search_denied_msg().into());
        }
        return Err(crate::i18n::tr("AI가 빈 답변을 보냈습니다. 모델 이름을 확인하거나 잠시 후 다시 시도해 주세요.", "The AI sent an empty answer. Check the model name or try again in a moment.").into());
    }
    Ok(search_footer(web_search, search.used, search.error, &search.sources, &search.queries))
}

/// Emits parsed events. Returns `Ok(false)` when the client went away.
async fn emit_events(
    events: &mut Vec<StreamEvent>,
    tx: &SseSender,
    got_answer: &mut bool,
    sent_notice: &mut bool,
    search: &mut SearchState,
) -> Result<bool, String> {
    for ev in events.drain(..) {
        let text = match ev {
            StreamEvent::Error(msg) => return Err(msg),
            StreamEvent::Delta(t) => {
                *got_answer = true;
                t
            }
            StreamEvent::Source { title, url } => {
                search.sources.push((title, url));
                continue;
            }
            StreamEvent::SearchQuery(q) => {
                search.queries.push(q);
                continue;
            }
            StreamEvent::SearchUsed => {
                search.used = true;
                continue;
            }
            StreamEvent::SearchError => {
                search.error = true;
                continue;
            }
            StreamEvent::Notice(n) => {
                if *sent_notice {
                    continue;
                }
                *sent_notice = true;
                n.to_string()
            }
        };
        let payload = json!({ "type": "delta", "content": text }).to_string();
        if tx.send(Ok(Event::default().data(payload))).await.is_err() {
            return Ok(false);
        }
    }
    Ok(true)
}

async fn pump_stream(
    mut resp: reqwest::Response,
    idle: Duration,
    tx: &SseSender,
    parse: fn(&str, &mut Vec<StreamEvent>),
    web_search: bool,
) -> Result<(), String> {
    let mut search = SearchState::default();
    let mut lines = LineBuffer::default();
    let mut events = Vec::new();
    let mut got_answer = false;
    let mut sent_notice = false;
    loop {
        let next = tokio::select! {
            _ = tx.closed() => return Ok(()),
            r = tokio::time::timeout(idle, resp.chunk()) => r,
        };
        let chunk = match next {
            Err(_) => {
                return Err(crate::i18n::tr("AI 서버의 응답이 너무 오래 멈춰 있어 연결을 끊었습니다. 잠시 후 다시 시도해 주세요.", "The AI server stopped responding for too long, so the connection was closed. Please try again in a moment.").into())
            }
            Ok(Ok(None)) => break,
            Ok(Err(_)) => return Err(crate::i18n::tr("스트림 수신 중 연결이 끊겼습니다.", "The connection dropped while receiving the stream.").into()),
            Ok(Ok(Some(b))) => b,
        };
        for line in lines.push(&chunk)? {
            parse(&line, &mut events);
        }
        if !emit_events(&mut events, tx, &mut got_answer, &mut sent_notice, &mut search).await? {
            return Ok(());
        }
    }
    if let Some(rest) = lines.finish() {
        parse(&rest, &mut events);
        if !emit_events(&mut events, tx, &mut got_answer, &mut sent_notice, &mut search).await? {
            return Ok(());
        }
    }
    if let Some(footer) = end_of_stream(got_answer, sent_notice, web_search, &search)? {
        let payload = json!({ "type": "delta", "content": footer }).to_string();
        let _ = tx.send(Ok(Event::default().data(payload))).await;
    }
    Ok(())
}

/// Builds the provider-specific JSON request body (adds the provider's search tool when asked).
fn request_body(target: &LlmTarget, system_prompt: &str, messages: &[(String, String)]) -> Value {
    match target.provider.as_str() {
        "gemini" => {
            let contents: Vec<Value> = messages
                .iter()
                .map(|(role, text)| {
                    let g_role = if role == "assistant" { "model" } else { "user" };
                    json!({ "role": g_role, "parts": [{ "text": text }] })
                })
                .collect();
            let mut body = json!({
                "system_instruction": { "parts": [{ "text": system_prompt }] },
                "contents": contents
            });
            if target.web_search {
                // Grounding with Google Search: sources arrive in candidates[0].groundingMetadata.
                body["tools"] = json!([{ "google_search": {} }]);
            }
            body
        }
        "anthropic" => {
            let msgs: Vec<Value> = messages
                .iter()
                .map(|(r, c)| json!({ "role": r, "content": c }))
                .collect();
            let mut body = json!({
                "model": target.model_id,
                "max_tokens": 4096,
                "system": system_prompt,
                "messages": msgs,
                "stream": true
            });
            if target.web_search {
                // 2025 tool version: returns plain web_search_tool_result blocks (newer versions default to code-execution results).
                body["tools"] = json!([{ "type": "web_search_20250305", "name": "web_search", "max_uses": 5 }]);
            }
            body
        }
        provider => {
            // ollama, openai, openrouter, custom: chat-style body
            let mut msgs = vec![json!({ "role": "system", "content": system_prompt })];
            for (r, c) in messages {
                msgs.push(json!({ "role": r, "content": c }));
            }
            let mut body = json!({
                "model": target.model_id,
                "messages": msgs,
                "stream": true
            });
            if target.web_search && provider == "openrouter" {
                // "web" plugin: results arrive as url_citation annotations in the streamed delta.
                body["plugins"] = json!([{ "id": "web", "max_results": 5 }]);
            }
            body
        }
    }
}

async fn run_provider_stream(
    shared_client: &reqwest::Client,
    target: &LlmTarget,
    system_prompt: &str,
    messages: &[(String, String)],
    tx: &SseSender,
) -> Result<(), String> {
    let pinned;
    let client = match &target.base {
        Some(base) => {
            pinned = pinned_client(base)?;
            &pinned
        }
        None => shared_client,
    };

    let body = request_body(target, system_prompt, messages);
    let (builder, label, wait, idle, parse): (
        reqwest::RequestBuilder,
        &str,
        Duration,
        Duration,
        fn(&str, &mut Vec<StreamEvent>),
    ) = match target.provider.as_str() {
        "gemini" => {
            let url = format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{}:streamGenerateContent?alt=sse",
                target.model_id
            );
            let b = client
                .post(url)
                .header("x-goog-api-key", &target.api_key)
                .json(&body);
            (b, "Gemini", FIRST_RESPONSE_TIMEOUT, IDLE_TIMEOUT, parse_gemini_line)
        }
        "anthropic" => {
            let b = client
                .post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", &target.api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            (b, "Anthropic", FIRST_RESPONSE_TIMEOUT, IDLE_TIMEOUT, parse_anthropic_line)
        }
        "ollama" => {
            let base = target
                .base
                .as_ref()
                .map(|b| b.url.as_str())
                .unwrap_or(DEFAULT_OLLAMA_BASE);
            let b = client.post(format!("{base}/api/chat")).json(&body);
            (b, "Ollama", OLLAMA_TIMEOUT, OLLAMA_TIMEOUT, parse_ollama_line)
        }
        // OpenAI, OpenRouter, Custom (OpenAI-compatible)
        provider => {
            let url = match provider {
                "openrouter" => "https://openrouter.ai/api/v1/chat/completions".to_string(),
                "custom" => match &target.base {
                    Some(base) => format!("{}/chat/completions", base.url),
                    None => return Err(custom_base_required().into()),
                },
                _ => "https://api.openai.com/v1/chat/completions".to_string(),
            };
            let mut b = client.post(url).json(&body);
            if !target.api_key.is_empty() {
                b = b.bearer_auth(&target.api_key);
            }
            let label = match provider {
                "openrouter" => "OpenRouter",
                "custom" => "Custom",
                _ => "OpenAI",
            };
            (b, label, FIRST_RESPONSE_TIMEOUT, IDLE_TIMEOUT, parse_openai_line)
        }
    };

    let Some(resp) = send_request(builder, wait, label, target, tx).await? else {
        return Ok(());
    };
    pump_stream(resp, idle, tx, parse, target.web_search).await
}

/// Validates chat history: drops empty assistant turns (e.g. a failed answer),
/// merges same-role neighbours and keeps the last `MAX_HISTORY` messages starting with a user turn.
pub(crate) fn normalize_messages(msgs: &[ChatMessage]) -> Result<Vec<(String, String)>, String> {
    let mut out: Vec<(String, String)> = Vec::with_capacity(msgs.len());
    for m in msgs {
        if m.role != "user" && m.role != "assistant" {
            return Err(crate::i18n::tr("허용되지 않은 메시지 역할입니다.", "That message role isn't allowed.").into());
        }
        if m.content.trim().is_empty() {
            if m.role == "assistant" {
                continue;
            }
            return Err(crate::i18n::tr("메시지를 입력해 주세요.", "Please enter a message.").into());
        }
        if m.content.len() > MAX_MESSAGE_BYTES {
            return Err(crate::i18n::tr("메시지 길이가 허용 범위를 초과했습니다.", "The message is too long.").into());
        }
        match out.last_mut() {
            Some((role, content)) if *role == m.role => {
                content.push_str("\n\n");
                content.push_str(&m.content);
            }
            _ => out.push((m.role.clone(), m.content.clone())),
        }
    }
    if out.len() > MAX_HISTORY {
        out.drain(..out.len() - MAX_HISTORY);
    }
    while out.first().map(|(r, _)| r != "user").unwrap_or(false) {
        out.remove(0);
    }
    if out.is_empty() {
        return Err(crate::i18n::tr("메시지를 입력해 주세요.", "Please enter a message.").into());
    }
    Ok(out)
}

/// A base address compared without spaces or trailing `/` (a hand-edited `http://x/` is the same server as `http://x`).
fn same_base_key(base: &str) -> &str {
    base.trim().trim_end_matches('/')
}

/// Voice chat never uses web search (answers are short and spoken).
pub(crate) fn effective_web_search(requested: bool, style: Option<&str>) -> bool {
    requested && style != Some("voice")
}

pub(crate) fn voice_style_prompt(l: crate::i18n::Lang) -> &'static str {
    crate::i18n::tr_for(
        l,
        "\n\n[음성 대화] 답은 소리로 읽힙니다. 2~4문장으로 짧게, 말하듯이 답하세요. 표·코드·목록 기호·마크다운을 쓰지 마세요. 사용자가 쓴 언어로 답하세요.",
        "\n\n[Voice chat] Your answer will be read aloud. Answer in 2–4 short spoken sentences. Don't use tables, code, list markers or Markdown. Answer in the language the user used.",
    )
}

/// System prompt for chat: base prompt, optional note context, then the voice style (last).
pub(crate) fn chat_system_prompt(
    settings_prompt: &str,
    l: crate::i18n::Lang,
    note: Option<(Option<&str>, &str)>,
    style: Option<&str>,
) -> String {
    use crate::i18n::Lang;
    let mut out = crate::i18n::effective_system_prompt(settings_prompt, l);
    if let Some((title, ctx)) = note {
        if !ctx.trim().is_empty() {
            let excerpt: String = ctx.chars().take(8000).collect();
            let title = title.unwrap_or(crate::i18n::tr_for(l, "현재 노트", "Current note"));
            out.push_str(&match l {
                Lang::Ko => format!(
                    "\n\n[사용자가 현재 보고 있는 마크다운 노트: {title}]\n```markdown\n{excerpt}\n```\n필요 시 이 노트의 맥락을 참고하여 답변해 주세요. 사용자가 질문한 언어로 답해 주세요."
                ),
                Lang::En => format!(
                    "\n\n[Markdown note the user is currently viewing: {title}]\n```markdown\n{excerpt}\n```\nUse this note's context when helpful. Answer in the language the user asked in."
                ),
            });
        }
    }
    if style == Some("voice") {
        out.push_str(voice_style_prompt(l));
    }
    out
}

pub async fn chat_stream(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ChatStreamRequest>,
) -> Response {
    let clean_msgs = match normalize_messages(&req.messages) {
        Ok(m) => m,
        Err(msg) => return err_resp(StatusCode::UNPROCESSABLE_ENTITY, msg),
    };

    let web_search = effective_web_search(req.web_search, req.style.as_deref());
    let target = match resolve_target(&state, req.model.as_deref(), web_search).await {
        Ok(t) => t,
        Err(r) => return r,
    };

    let settings = state.config.load();
    let note = req.note_context.as_deref().map(|ctx| (req.note_title.as_deref(), ctx));
    let system_content = chat_system_prompt(&settings.system_prompt, crate::i18n::current(), note, req.style.as_deref());

    spawn_sse_stream(state, target, system_content, clean_msgs)
}

pub(crate) fn followup_system_prompt(l: crate::i18n::Lang, style_guide: &str) -> String {
    use crate::i18n::tr_for;
    format!(
        "{} {} {}",
        tr_for(
            l,
            "당신은 사용자의 마크다운 학습 노트를 보강해 주는 전문 튜터입니다.",
            "You are an expert tutor who enriches the user's Markdown study notes."
        ),
        style_guide,
        tr_for(l, "사용자가 질문한 언어로 답해 주세요.", "Answer in the language the user asked in.")
    )
}

pub async fn followup_stream(
    State(state): State<Arc<AppState>>,
    Json(req): Json<FollowUpStreamRequest>,
) -> Response {
    if req.selected_text.trim().is_empty() || req.question.trim().is_empty() {
        return err_resp(StatusCode::UNPROCESSABLE_ENTITY, crate::i18n::tr("질문과 선택 구절이 필요합니다.", "A question and a selected passage are required."));
    }
    if req.selected_text.len() > MAX_MESSAGE_BYTES || req.question.len() > MAX_MESSAGE_BYTES {
        return err_resp(StatusCode::UNPROCESSABLE_ENTITY, crate::i18n::tr("메시지 길이가 허용 범위를 초과했습니다.", "The message is too long."));
    }
    let target = match resolve_target(&state, req.model.as_deref(), req.web_search).await {
        Ok(t) => t,
        Err(r) => return r,
    };

    let style_guide = if req.insert_mode == "footnote" {
        crate::i18n::tr(
            "이 답변은 마크다운 문서의 각주(주석)로 삽입될 예정입니다. 핵심 개념과 의미를 2~4문장 이내로 간결하고 명확하게 설명해 주세요. 불필요한 인사말이나 제목(#) 없이 본문 설명만 바로 작성해 주세요.",
            "This answer will be inserted as a footnote in a Markdown document. Explain the key idea and its meaning clearly in 2-4 sentences. Skip any greeting or heading (#) and write only the explanation.",
        )
    } else {
        crate::i18n::tr(
            "이 답변은 마크다운 문서에서 선택한 문단 바로 아래에 보충 설명으로 삽입될 예정입니다. 불필요한 인사말 없이 핵심 내용을 깔끔한 마크다운(요약, 예시, 필요시 코드/표)으로 정리해 주세요.",
            "This answer will be inserted as a supplementary explanation right below the selected paragraph in a Markdown document. Skip any greeting and organize the key points as clean Markdown (a summary, examples, and code or a table if useful).",
        )
    };

    let system_prompt = followup_system_prompt(crate::i18n::current(), style_guide);
    let ctx_excerpt: String = req.surrounding_context.chars().take(2500).collect();
    let user_prompt = crate::tr!(
        "노트 제목: {}\n\n[선택한 단어/문장]\n{}\n\n[주변 문맥]\n{}\n\n[추가 질문]\n{}",
        "Note title: {}\n\n[Selected word/sentence]\n{}\n\n[Surrounding context]\n{}\n\n[Follow-up question]\n{}",
        req.note_title.unwrap_or_else(|| crate::i18n::tr("제목 없음", "Untitled").into()),
        req.selected_text,
        ctx_excerpt,
        req.question
    );

    spawn_sse_stream(state, target, system_prompt, vec![("user".into(), user_prompt)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_style_prompt_both_languages() {
        use crate::i18n::Lang;
        assert!(voice_style_prompt(Lang::Ko).contains("2~4문장"));
        assert!(voice_style_prompt(Lang::En).contains("2–4 short"));
    }

    #[test]
    fn chat_stream_request_accepts_style() {
        let r = serde_json::from_str::<ChatStreamRequest>(r#"{"messages":[],"style":"voice"}"#).unwrap();
        assert_eq!(r.style.as_deref(), Some("voice"));
        let r = serde_json::from_str::<ChatStreamRequest>(r#"{"messages":[]}"#).unwrap();
        assert_eq!(r.style, None);
    }

    #[test]
    fn voice_style_appended_last() {
        use crate::i18n::Lang;
        let base = chat_system_prompt("", Lang::En, Some((Some("T"), "body")), None);
        assert!(base.contains("[Markdown note the user is currently viewing: T]"));
        assert!(!base.contains("[Voice chat]"));
        let v = chat_system_prompt("", Lang::En, Some((Some("T"), "body")), Some("voice"));
        assert_eq!(v, format!("{base}{}", voice_style_prompt(Lang::En)));
        assert_eq!(chat_system_prompt("", Lang::En, None, Some("other")), chat_system_prompt("", Lang::En, None, None));
        let k = chat_system_prompt("", Lang::Ko, None, Some("voice"));
        assert!(k.ends_with(voice_style_prompt(Lang::Ko)));
    }

    #[test]
    fn chat_system_prompt_golden_without_style() {
        use crate::i18n::Lang;
        assert_eq!(chat_system_prompt("SP", Lang::Ko, None, None), "SP");
        assert_eq!(chat_system_prompt("SP", Lang::En, None, None), "SP");
        assert_eq!(
            chat_system_prompt("SP", Lang::Ko, Some((Some("T"), "body")), None),
            "SP\n\n[사용자가 현재 보고 있는 마크다운 노트: T]\n```markdown\nbody\n```\n필요 시 이 노트의 맥락을 참고하여 답변해 주세요. 사용자가 질문한 언어로 답해 주세요."
        );
        assert_eq!(
            chat_system_prompt("SP", Lang::En, Some((Some("T"), "body")), None),
            "SP\n\n[Markdown note the user is currently viewing: T]\n```markdown\nbody\n```\nUse this note's context when helpful. Answer in the language the user asked in."
        );
        // No title: the default label; blank note: nothing added.
        assert!(chat_system_prompt("SP", Lang::Ko, Some((None, "b")), None).contains("[사용자가 현재 보고 있는 마크다운 노트: 현재 노트]"));
        assert!(chat_system_prompt("SP", Lang::En, Some((None, "b")), None).contains("[Markdown note the user is currently viewing: Current note]"));
        assert_eq!(chat_system_prompt("SP", Lang::En, Some((Some("T"), "  ")), None), "SP");
        // Empty saved prompt: the built-in default.
        assert_eq!(chat_system_prompt("", Lang::En, None, None), crate::i18n::effective_system_prompt("", Lang::En));
    }

    #[test]
    fn voice_turns_web_search_off() {
        assert!(effective_web_search(true, None));
        assert!(effective_web_search(true, Some("other")));
        assert!(!effective_web_search(true, Some("voice")));
        assert!(!effective_web_search(false, None));
        assert!(!effective_web_search(false, Some("voice")));
    }

    #[test]
    fn base_key_ignores_spaces_and_trailing_slash() {
        assert_eq!(same_base_key(" http://x:9000/ "), same_base_key("http://x:9000"));
        assert_eq!(same_base_key("http://x//"), "http://x");
        assert_ne!(same_base_key("http://x:9000"), same_base_key("http://x:9001"));
    }

    #[test]
    fn followup_prompt_has_language_sentence_in_both_languages() {
        use crate::i18n::Lang;
        assert_eq!(
            followup_system_prompt(Lang::Ko, "X"),
            "당신은 사용자의 마크다운 학습 노트를 보강해 주는 전문 튜터입니다. X 사용자가 질문한 언어로 답해 주세요."
        );
        assert_eq!(
            followup_system_prompt(Lang::En, "X"),
            "You are an expert tutor who enriches the user's Markdown study notes. X Answer in the language the user asked in."
        );
    }

    #[test]
    fn english_notice_text() {
        assert_eq!(
            pause_notice_for(crate::i18n::Lang::En),
            "\n\n(The search ran long and the answer stopped partway. Please ask again.)"
        );
    }

    #[test]
    fn retry_delay_rules() {
        let s = Duration::from_secs;
        assert_eq!(retry_delay(503, 0), Some(s(2)));
        assert_eq!(retry_delay(503, 1), Some(s(4)));
        assert_eq!(retry_delay(503, 2), None);
        assert_eq!(retry_delay(502, 0), Some(s(2)));
        assert_eq!(retry_delay(504, 0), Some(s(2)));
        for st in [429, 500, 401, 403, 404] {
            assert_eq!(retry_delay(st, 0), None, "{st}");
        }
    }

    #[test]
    fn search_error_hint_rules() {
        assert_eq!(search_error_hint(400, "web search not enabled", true), Some(SearchHint::Denied));
        assert_eq!(search_error_hint(402, "web search plugin needs credits", true), Some(SearchHint::Denied));
        assert_eq!(search_error_hint(400, "bad request", true), None);
        assert_eq!(search_error_hint(402, "no credits", true), None);
        assert_eq!(search_error_hint(400, "web search not enabled", false), None);
        assert_eq!(search_error_hint(403, "Search grounding is not supported", true), Some(SearchHint::Denied));
        assert_eq!(search_error_hint(429, "Tool use quota", true), Some(SearchHint::Denied));
        assert_eq!(search_error_hint(429, "quota exceeded", true), Some(SearchHint::Off));
        assert_eq!(search_error_hint(429, "quota exceeded", false), None);
        assert_eq!(search_error_hint(500, "search", true), None);
    }

    #[test]
    fn retry_status_text() {
        assert_eq!(retry_status(1), "AI 서버가 붐벼 다시 시도하는 중… (1/2)");
        assert_eq!(retry_status(2), "AI 서버가 붐벼 다시 시도하는 중… (2/2)");
    }

    #[test]
    fn final_error_message_composition() {
        let base = map_http_error(503);
        assert_eq!(
            final_error_message(503, base.clone(), None, "gemini", true, false),
            format!("{base}\n{}", free_503_hint())
        );
        assert_eq!(final_error_message(503, base.clone(), None, "gemini", false, false), base);
        assert_eq!(final_error_message(503, base.clone(), None, "openai", true, false), base);
        let b429 = map_http_error(429);
        assert_eq!(
            final_error_message(429, b429.clone(), Some("quota exceeded"), "gemini", false, true),
            format!("{b429}\n(AI 서버 메시지: quota exceeded){}", search_off_hint())
        );
        assert_eq!(
            final_error_message(403, map_http_error(403), Some("Search grounding is not supported"), "gemini", false, true),
            format!("{}\n(AI 서버 메시지: Search grounding is not supported)", search_denied_msg())
        );
        assert_eq!(final_error_message(429, b429.clone(), Some("x"), "gemini", false, false), format!("{b429}\n(AI 서버 메시지: x)"));
    }

    #[test]
    fn line_buffer_keeps_utf8_split_across_chunks() {
        let text = "data: {\"t\":\"안녕하세요\"}\n";
        let bytes = text.as_bytes();
        // Split inside the 3-byte encoding of '안'
        let split = text.find('안').unwrap() + 1;
        let mut lb = LineBuffer::default();
        assert!(lb.push(&bytes[..split]).unwrap().is_empty());
        let lines = lb.push(&bytes[split..]).unwrap();
        assert_eq!(lines, vec!["data: {\"t\":\"안녕하세요\"}".to_string()]);
        assert!(!lines[0].contains('\u{FFFD}'));
        assert_eq!(lb.finish(), None);
    }

    #[test]
    fn line_buffer_byte_by_byte_and_crlf_and_leftover() {
        let text = "첫 줄\r\n둘째 줄\n마지막";
        let mut lb = LineBuffer::default();
        let mut lines = Vec::new();
        for b in text.as_bytes() {
            lines.extend(lb.push(std::slice::from_ref(b)).unwrap());
        }
        assert_eq!(lines, vec!["첫 줄".to_string(), "둘째 줄".to_string()]);
        assert_eq!(lb.finish(), Some("마지막".to_string()));
        assert_eq!(lb.finish(), None);
    }

    #[test]
    fn line_buffer_multiple_lines_in_one_chunk() {
        let mut lb = LineBuffer::default();
        let lines = lb.push(b"a\nb\n\nc").unwrap();
        assert_eq!(lines, vec!["a", "b", ""]);
        assert_eq!(lb.finish(), Some("c".into()));
    }

    #[test]
    fn line_buffer_rejects_overlong_line() {
        let mut lb = LineBuffer::default();
        let chunk = vec![b'x'; 1024 * 1024];
        for _ in 0..8 {
            assert!(lb.push(&chunk).unwrap().is_empty());
        }
        assert!(lb.push(b"y").is_err(), "more than 8 MB without a newline");
        // The buffer is reset: the next line works again.
        assert_eq!(lb.push(b"ok\n").unwrap(), vec!["ok"]);
    }

    #[test]
    fn localhost_base_skips_dns() {
        let v = validate_api_base("http://localhost:11434/", true).unwrap();
        assert_eq!(v.url, "http://localhost:11434");
        assert_eq!(v.domain.as_deref(), Some("localhost"));
        let addrs: Vec<String> = v.addrs.iter().map(|a| a.to_string()).collect();
        assert_eq!(addrs, vec!["127.0.0.1:11434", "[::1]:11434"]);
        // Trailing dot (fully qualified name) is the same host.
        let v = validate_api_base("http://localhost.:11434", true).unwrap();
        assert_eq!(v.addrs.len(), 2);
        assert!(v.addrs.iter().all(|a| a.ip().is_loopback()));
        // Still only for providers that allow local addresses.
        assert!(validate_api_base("http://LOCALHOST:8080", false).is_err());
    }

    #[tokio::test]
    async fn slow_dns_times_out() {
        let slow = async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok::<_, Response>(())
        };
        let r = with_dns_timeout(Duration::from_millis(20), slow).await;
        let resp = r.unwrap_err();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(resp.into_body(), 1 << 16).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["detail"], dns_timeout_msg());
        assert!(with_dns_timeout(Duration::from_secs(1), async { Ok::<_, Response>(7) }).await.is_ok());
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn ip_classification() {
        use IpClass::*;
        for (addr, want) in [
            ("8.8.8.8", Public),
            ("1.1.1.1", Public),
            ("127.0.0.1", Private),
            ("10.1.2.3", Private),
            ("172.16.0.1", Private),
            ("192.168.1.10", Private),
            ("100.64.0.1", Private),
            ("100.127.255.255", Private),
            ("100.128.0.1", Public),
            ("169.254.169.254", Forbidden),
            ("0.0.0.0", Forbidden),
            ("0.1.2.3", Forbidden),
            ("198.18.0.1", Forbidden),
            ("198.19.255.255", Forbidden),
            ("198.20.0.1", Public),
            ("240.0.0.1", Forbidden),
            ("255.255.255.255", Forbidden),
            ("224.0.0.1", Forbidden),
            ("192.0.2.1", Forbidden),
            ("::1", Private),
            ("::", Forbidden),
            ("fe80::1", Forbidden),
            ("fd00::1", Private),
            ("ff02::1", Forbidden),
            ("::ffff:169.254.169.254", Forbidden),
            ("::ffff:127.0.0.1", Private),
            ("::ffff:8.8.8.8", Public),
            ("64:ff9b::a9fe:a9fe", Forbidden),
            ("2002:a9fe:a9fe::1", Forbidden),
            ("2001:db8::1", Forbidden),
            ("2606:4700:4700::1111", Public),
        ] {
            assert_eq!(classify_ip(ip(addr)), want, "{addr}");
        }
    }

    #[test]
    fn base_policy() {
        // public https ok for everyone
        assert!(check_base_policy(true, &[ip("8.8.8.8")], false).is_ok());
        // public over http never
        assert!(check_base_policy(false, &[ip("8.8.8.8")], true).is_err());
        // LAN only when allowed, http ok there
        assert!(check_base_policy(false, &[ip("192.168.0.5")], true).is_ok());
        assert!(check_base_policy(true, &[ip("192.168.0.5")], false).is_err());
        // mixed answers: one forbidden address poisons the host
        assert!(check_base_policy(true, &[ip("8.8.8.8"), ip("169.254.169.254")], true).is_err());
        // metadata never
        assert!(check_base_policy(false, &[ip("169.254.169.254")], true).is_err());
        assert!(check_base_policy(false, &[ip("fe80::1")], true).is_err());
        assert!(check_base_policy(true, &[], true).is_err());
    }

    #[test]
    fn validate_ip_literal_bases() {
        assert!(validate_api_base("http://127.0.0.1:11434/", true).is_ok());
        assert_eq!(
            validate_api_base("http://[::1]:11434", true).unwrap().url,
            "http://[::1]:11434"
        );
        assert!(validate_api_base("http://169.254.169.254", true).is_err());
        assert!(validate_api_base("http://[::ffff:a9fe:a9fe]", true).is_err());
        assert!(validate_api_base("ftp://127.0.0.1", true).is_err());
        assert!(validate_api_base("http://user:pw@127.0.0.1", true).is_err());
        assert!(validate_api_base("http://127.0.0.1/?x=1", true).is_err());
        assert!(validate_api_base("", true).is_err());
    }

    #[test]
    fn model_routing() {
        let r = |m: &str, p: &str| route_model(m, p);
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(r("gemini/gemini-2.5-flash", "gemini"), pair("gemini", "gemini-2.5-flash"));
        // bare names never re-route
        assert_eq!(r("gpt-4o", "custom"), pair("custom", "gpt-4o"));
        assert_eq!(r("claude-3-haiku", "openrouter"), pair("openrouter", "claude-3-haiku"));
        assert_eq!(r("o1-mini", "ollama"), pair("ollama", "o1-mini"));
        assert_eq!(r("gpt-4o", "openai"), pair("openai", "gpt-4o"));
        // explicit prefix selects provider
        assert_eq!(r("anthropic/claude-x", "gemini"), pair("anthropic", "claude-x"));
        assert_eq!(r("ollama/qwen2.5:7b", "openai"), pair("ollama", "qwen2.5:7b"));
        // openrouter/custom ids contain slashes; only own prefix stripped
        assert_eq!(
            r("openrouter/openai/gpt-4o", "openrouter"),
            pair("openrouter", "openai/gpt-4o")
        );
        assert_eq!(r("openai/gpt-4o", "openrouter"), pair("openrouter", "openai/gpt-4o"));
        assert_eq!(r("openai/gpt-4o", "custom"), pair("custom", "openai/gpt-4o"));
        // case-insensitive prefix, and odd unicode does not panic
        assert_eq!(r("Gemini/Gemini-Pro", "openai"), pair("gemini", "Gemini-Pro"));
        assert_eq!(r("\u{212A}x/y", "openai"), pair("openai", "\u{212A}x/y"));
        assert_eq!(r("가/나", "gemini"), pair("gemini", "가/나"));
    }

    #[test]
    fn gemini_model_validation() {
        assert_eq!(normalize_gemini_model("gemini-2.5-flash").as_deref(), Some("gemini-2.5-flash"));
        assert_eq!(normalize_gemini_model("models/gemini-pro").as_deref(), Some("gemini-pro"));
        assert!(normalize_gemini_model("../../v1/files").is_none());
        assert!(normalize_gemini_model("a?b").is_none());
        assert!(normalize_gemini_model("a b").is_none());
        assert!(normalize_gemini_model("").is_none());
    }

    fn msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage { role: role.into(), content: content.into() }
    }

    #[test]
    fn messages_normalization() {
        let out = normalize_messages(&[msg("user", "안녕"), msg("assistant", "  "), msg("user", "다시")])
            .unwrap();
        assert_eq!(out, vec![("user".to_string(), "안녕\n\n다시".to_string())]);

        assert_eq!(
            normalize_messages(&[msg("user", "  ")]).unwrap_err(),
            "메시지를 입력해 주세요."
        );
        let long = "가".repeat(20_000);
        assert_eq!(
            normalize_messages(&[msg("user", &long)]).unwrap_err(),
            "메시지 길이가 허용 범위를 초과했습니다."
        );
        assert!(normalize_messages(&[msg("system", "x")]).is_err());
        assert!(normalize_messages(&[]).is_err());

        // leading assistant dropped
        let out = normalize_messages(&[msg("assistant", "hi"), msg("user", "q")]).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, "user");

        // long history trimmed
        let many: Vec<ChatMessage> = (0..150)
            .map(|i| msg(if i % 2 == 0 { "user" } else { "assistant" }, "x"))
            .collect();
        let out = normalize_messages(&many).unwrap();
        assert!(out.len() <= MAX_HISTORY);
        assert_eq!(out[0].0, "user");
    }

    #[test]
    fn parse_provider_events() {
        let mut ev = Vec::new();
        parse_openai_line(r#"data: {"choices":[{"delta":{"content":"hi"}}]}"#, &mut ev);
        parse_openai_line(r#"data: {"choices":[{"delta":{},"finish_reason":"length"}]}"#, &mut ev);
        parse_openai_line("data: [DONE]", &mut ev);
        parse_openai_line(r#"data: {"error":{"message":"quota"}}"#, &mut ev);
        assert_eq!(ev[0], StreamEvent::Delta("hi".into()));
        assert_eq!(ev[1], StreamEvent::Notice(truncated_notice()));
        assert!(matches!(&ev[2], StreamEvent::Error(m) if m.contains("quota")));
        assert_eq!(ev.len(), 3);

        let mut ev = Vec::new();
        parse_anthropic_line(r#"data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"a"}}"#, &mut ev);
        parse_anthropic_line(r#"data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}"#, &mut ev);
        parse_anthropic_line(r#"data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#, &mut ev);
        parse_anthropic_line("event: ping", &mut ev);
        let mut pv = Vec::new();
        parse_anthropic_line(r#"data: {"type":"message_delta","delta":{"stop_reason":"pause_turn"}}"#, &mut pv);
        assert_eq!(pv, vec![StreamEvent::Notice(pause_notice())]);
        assert_eq!(pause_notice(), "\n\n(검색이 길어져 답이 중간에 멈췄습니다. 다시 물어 보세요.)");
        assert_eq!(ev[0], StreamEvent::Delta("a".into()));
        assert_eq!(ev[1], StreamEvent::Notice(truncated_notice()));
        assert!(matches!(&ev[2], StreamEvent::Error(m) if m.contains("Overloaded")));

        let mut ev = Vec::new();
        parse_gemini_line(r#"data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"MAX_TOKENS"}]}"#, &mut ev);
        parse_gemini_line(r#"data: {"promptFeedback":{"blockReason":"SAFETY"}}"#, &mut ev);
        parse_gemini_line(r#"data: {"candidates":[{"finishReason":"SAFETY"}]}"#, &mut ev);
        assert_eq!(ev[0], StreamEvent::Delta("x".into()));
        assert_eq!(ev[1], StreamEvent::Notice(truncated_notice()));
        assert!(matches!(&ev[2], StreamEvent::Error(m) if m.contains("SAFETY")));
        assert_eq!(ev[3], StreamEvent::Notice(safety_notice()));

        let mut ev = Vec::new();
        parse_ollama_line(r#"{"message":{"role":"assistant","content":"o"},"done":false}"#, &mut ev);
        parse_ollama_line(r#"{"done":true,"done_reason":"length","message":{"content":""}}"#, &mut ev);
        parse_ollama_line(r#"{"error":"model not found"}"#, &mut ev);
        assert_eq!(ev[0], StreamEvent::Delta("o".into()));
        assert_eq!(ev[1], StreamEvent::Notice(truncated_notice()));
        assert!(matches!(&ev[2], StreamEvent::Error(m) if m.contains("model not found")));
    }

    #[test]
    fn error_body_extraction() {
        assert_eq!(
            extract_error_detail(br#"{"error":{"message":"Invalid model"}}"#).as_deref(),
            Some("Invalid model")
        );
        assert_eq!(
            extract_error_detail(br#"[{"error":{"code":400,"message":"bad"}}]"#).as_deref(),
            Some("bad")
        );
        assert_eq!(extract_error_detail(br#"{"error":"nope"}"#).as_deref(), Some("nope"));
        assert_eq!(extract_error_detail(b"<html>502</html>"), None);
        assert_eq!(extract_error_detail(b""), None);
    }

    fn target(provider: &str, web_search: bool) -> LlmTarget {
        LlmTarget {
            provider: provider.into(),
            model_id: "m".into(),
            api_key: "k".into(),
            base: None,
            free: false,
            web_search,
        }
    }

    #[test]
    fn web_search_block_rules() {
        assert_eq!(web_search_block("gemini", true).as_deref(), Some(free_block_msg()));
        let m = web_search_block("openai", false).unwrap();
        assert_eq!(m, unsupported_msg("OpenAI"));
        assert!(m.contains("OpenAI"));
        assert_eq!(web_search_block("anthropic", false), None);
        assert_eq!(web_search_block("ollama", true).unwrap(), unsupported_msg("Ollama"));
        assert_eq!(provider_label("custom"), "사용자 지정");
        assert_eq!(provider_label("anthropic"), "Claude");
    }

    #[test]
    fn request_body_adds_search_tools() {
        let msgs = vec![("user".to_string(), "hi".to_string())];
        let g = request_body(&target("gemini", true), "sys", &msgs);
        assert_eq!(g["tools"], json!([{"google_search": {}}]));
        let a = request_body(&target("anthropic", true), "sys", &msgs);
        assert_eq!(a["tools"][0]["name"], "web_search");
        assert_eq!(a["tools"][0]["max_uses"], 5);
        assert!(a["tools"][0]["type"].as_str().unwrap().starts_with("web_search_"));
        let o = request_body(&target("openrouter", true), "sys", &msgs);
        assert_eq!(o["plugins"], json!([{"id": "web", "max_results": 5}]));
        for p in ["gemini", "anthropic", "openrouter"] {
            let b = request_body(&target(p, false), "sys", &msgs);
            assert!(b.get("tools").is_none() && b.get("plugins").is_none(), "{p}");
        }
    }

    #[test]
    fn parse_search_events() {
        let mut ev = Vec::new();
        parse_gemini_line(
            r#"data: {"candidates":[{"content":{"parts":[{"text":"a"}]},"groundingMetadata":{"webSearchQueries":["날씨"],"groundingChunks":[{"web":{"uri":"https://x.com/a","title":"X"}}]}}]}"#,
            &mut ev,
        );
        assert_eq!(ev[0], StreamEvent::Delta("a".into()));
        assert!(ev.contains(&StreamEvent::SearchUsed));
        assert!(ev.contains(&StreamEvent::SearchQuery("날씨".into())));
        assert!(ev.contains(&StreamEvent::Source { title: "X".into(), url: "https://x.com/a".into() }));

        let mut ev = Vec::new();
        parse_anthropic_line(
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"s","name":"web_search","input":{}}}"#,
            &mut ev,
        );
        assert_eq!(ev, vec![StreamEvent::SearchUsed]);
        let mut ev = Vec::new();
        parse_anthropic_line(
            r#"data: {"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","content":[{"type":"web_search_result","url":"https://y.com","title":"Y"}]}}"#,
            &mut ev,
        );
        assert_eq!(ev, vec![StreamEvent::Source { title: "Y".into(), url: "https://y.com".into() }]);
        let mut ev = Vec::new();
        parse_anthropic_line(
            r#"data: {"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","content":{"type":"web_search_tool_result_error","error_code":"too_many_requests"}}}"#,
            &mut ev,
        );
        assert_eq!(ev, vec![StreamEvent::SearchError]);

        let mut ev = Vec::new();
        parse_openai_line(
            r#"data: {"choices":[{"delta":{"annotations":[{"type":"url_citation","url_citation":{"url":"https://z.com","title":"Z"}}]}}]}"#,
            &mut ev,
        );
        assert!(ev.contains(&StreamEvent::SearchUsed));
        assert!(ev.contains(&StreamEvent::Source { title: "Z".into(), url: "https://z.com".into() }));
    }

    fn src(t: &str, u: &str) -> (String, String) {
        (t.to_string(), u.to_string())
    }

    #[test]
    fn footer_rules() {
        assert_eq!(search_footer(false, true, true, &[src("A", "https://a.com")], &[]), None);
        assert_eq!(
            search_footer(true, true, false, &[src("A", "https://a.com")], &[]),
            Some("\n\n출처: [A](https://a.com)".to_string())
        );
        let many: Vec<_> = (1..=6).map(|i| src(&format!("T{i}"), &format!("https://s{i}.com"))).collect();
        let f = search_footer(true, true, false, &many, &[]).unwrap();
        assert!(f.contains("T5") && !f.contains("T6"));
        let dup = vec![src("A", "https://a.com"), src("B", "https://a.com"), src("C", "https://c.com")];
        assert_eq!(
            search_footer(true, true, false, &dup, &[]),
            Some("\n\n출처: [A](https://a.com), [C](https://c.com)".to_string())
        );
        assert_eq!(
            search_footer(true, false, false, &[], &[]),
            Some(format!("\n\n{}", no_search_line()))
        );
        assert_eq!(no_search_line(), "(이번 답은 웹 검색 없이 작성되었습니다)");
        assert_eq!(
            search_footer(true, false, true, &[], &[]),
            Some(format!("\n\n> {}", search_denied_msg()))
        );
        assert_eq!(
            search_footer(true, true, false, &[src("A", "https://a.com")], &["a".to_string(), "b".to_string()]),
            Some("\n\n출처: [A](https://a.com)  \n검색어: a, b".to_string())
        );
        // no link survived but queries exist: just the query line
        assert_eq!(
            search_footer(true, true, false, &[], &["a".to_string()]),
            Some("\n\n검색어: a".to_string())
        );
        assert_eq!(search_footer(true, true, false, &[], &[]), None);
        // duplicate queries are shown once
        assert_eq!(
            search_footer(true, true, false, &[], &["a".to_string(), " a ".to_string(), "A".to_string(), "a".to_string()]),
            Some("\n\n검색어: a, A".to_string())
        );
    }

    #[test]
    fn footer_sanitizes_queries_and_long_titles() {
        let f = search_footer(
            true,
            true,
            false,
            &[src("a\\b <b>x</b>", "https://a.com")],
            &["x]\n[y".to_string(), "  ".to_string(), "ok".to_string()],
        )
        .unwrap();
        assert_eq!(f, "\n\n출처: [ab bx/b](https://a.com)  \n검색어: x y, ok");
        let long = "가".repeat(100);
        let f = search_footer(true, true, false, &[src(&long, "https://a.com")], &[]).unwrap();
        let expect = format!("\n\n출처: [{}…](https://a.com)", "가".repeat(80));
        assert_eq!(f, expect);
    }

    #[test]
    fn end_of_stream_decisions() {
        let mut st = SearchState::default();
        st.error = true;
        assert_eq!(end_of_stream(false, false, true, &st), Err(search_denied_msg().to_string()));
        let empty = SearchState::default();
        assert!(end_of_stream(false, false, true, &empty).unwrap_err().contains("빈 답변"));
        assert!(end_of_stream(false, false, false, &st).unwrap_err().contains("빈 답변"));
        assert_eq!(
            end_of_stream(true, false, true, &empty).unwrap(),
            Some(format!("\n\n{}", no_search_line()))
        );
    }

    #[tokio::test]
    async fn error_event_yields_no_footer() {
        let (tx, mut rx) = mpsc::channel(8);
        let mut events = vec![
            StreamEvent::Delta("hi".into()),
            StreamEvent::SearchUsed,
            StreamEvent::Source { title: "A".into(), url: "https://a.com".into() },
            StreamEvent::Error("boom".into()),
        ];
        let (mut got, mut notice, mut st) = (false, false, SearchState::default());
        let r = emit_events(&mut events, &tx, &mut got, &mut notice, &mut st).await;
        assert_eq!(r, Err("boom".to_string()));
        drop(tx);
        let mut n = 0;
        while rx.recv().await.is_some() {
            n += 1;
        }
        assert_eq!(n, 1, "only the answer delta is sent; the footer is built only on a normal end");
    }

    #[test]
    fn footer_escapes_titles_and_urls() {
        let f = search_footer(true, true, false, &[src("a]b\n[c", "https://x.com/p (1)")], &[]).unwrap();
        assert_eq!(f, "\n\n출처: [ab c](https://x.com/p%20%281%29)");
        assert_eq!(search_footer(true, true, false, &[src("J", "javascript:alert(1)")], &[]), None);
        let h = search_footer(true, true, false, &[src("", "HTTPS://Example.com/x")], &[]).unwrap();
        assert!(h.contains("[example.com](HTTPS://Example.com/x)"), "{h}");
    }
}
