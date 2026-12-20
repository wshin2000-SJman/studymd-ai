use axum::extract::State;
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use url::Url;

use crate::config::{mask_key, resolve_provider_from_model, ConfigManager, SettingsUpdate};
use crate::AppState;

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

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "detail": msg.into() }))).into_response()
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

pub fn validate_api_base(raw: &str, allow_local: bool) -> Result<String, String> {
    let cleaned = raw.trim().trim_end_matches('/').to_string();
    if cleaned.is_empty() {
        return Ok(String::new());
    }
    let parsed = Url::parse(&cleaned)
        .map_err(|_| "유효한 http/https Base URL을 입력해 주세요.".to_string())?;
    let scheme = parsed.scheme().to_lowercase();
    let host = parsed
        .host_str()
        .unwrap_or("")
        .to_lowercase();
    if (scheme != "http" && scheme != "https") || host.is_empty() {
        return Err("유효한 http/https Base URL을 입력해 주세요.".into());
    }
    let is_local = matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]");
    if is_local {
        if !allow_local {
            return Err("로컬 주소(localhost/127.0.0.1)는 Ollama 제공자에서만 사용할 수 있습니다.".into());
        }
        return Ok(cleaned);
    }
    if scheme != "https" {
        return Err("외부 API Base URL은 보안을 위해 https:// 만 허용됩니다.".into());
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|_| "API Base URL 호스트를 찾을 수 없습니다.".to_string())?;
    for sock in addrs {
        if is_blocked_ip(sock.ip()) {
            return Err("내부망 또는 예약된 IP 대역은 API Base URL로 사용할 수 없습니다.".into());
        }
    }
    Ok(cleaned)
}

pub async fn read_settings(State(state): State<Arc<AppState>>) -> Response {
    let settings = state.config.load();
    Json(ConfigManager::to_public(&settings)).into_response()
}

pub async fn update_settings(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SettingsUpdate>,
) -> Response {
    let mut settings = state.config.load();
    let next_provider = req
        .provider
        .as_deref()
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| settings.provider.clone());
    if req.provider.is_some() {
        settings.provider = next_provider.clone();
    }
    if let Some(m) = req.model {
        settings.model = m.trim().to_string();
    }
    if next_provider != "ollama" && next_provider != "custom" {
        settings.api_base.clear();
    } else if let Some(base) = req.api_base {
        let trimmed = base.trim().to_string();
        if trimmed.is_empty() {
            settings.api_base.clear();
        } else {
            let allow_local = next_provider == "ollama";
            match tokio::task::spawn_blocking(move || validate_api_base(&trimmed, allow_local)).await {
                Ok(Ok(valid)) => settings.api_base = valid,
                Ok(Err(msg)) => return err_resp(StatusCode::BAD_REQUEST, msg),
                Err(_) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, "URL 검증 오류"),
            }
        }
    }
    if let Some(dir) = req.notes_dir {
        if !dir.trim().is_empty() {
            settings.notes_dir = dir.trim().to_string();
        }
    }
    if let Some(prompt) = req.system_prompt {
        settings.system_prompt = prompt;
    }
    if let Some(keys) = req.api_keys {
        for (k, v) in keys {
            let existing = settings.api_keys.get(&k).cloned().unwrap_or_default();
            if !existing.is_empty() && v == mask_key(&existing) {
                continue;
            }
            settings.api_keys.insert(k, v.trim().to_string());
        }
    }

    match state.config.save(&settings) {
        Ok(saved) => Json(ConfigManager::to_public(&saved)).into_response(),
        Err(msg) => err_resp(StatusCode::BAD_REQUEST, msg),
    }
}

pub async fn fetch_live_models(
    State(state): State<Arc<AppState>>,
    Json(req): Json<FetchModelsRequest>,
) -> Response {
    let settings = state.config.load();
    let provider = req.provider.trim().to_lowercase();
    let raw_key = req.api_key.unwrap_or_default().trim().to_string();
    let saved_key = settings
        .api_keys
        .get(&provider)
        .cloned()
        .unwrap_or_default()
        .trim()
        .to_string();

    let req_base = req.api_base.unwrap_or_default().trim().trim_end_matches('/').to_string();
    let saved_base = settings.api_base.trim().trim_end_matches('/').to_string();

    if provider == "custom" && !req_base.is_empty() && req_base != saved_base && raw_key.is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "새 Base URL로 조회할 때는 API 키를 직접 입력해 주세요.",
        );
    }

    let api_key = if !raw_key.is_empty() && raw_key != mask_key(&saved_key) {
        raw_key
    } else {
        saved_key
    };

    if provider != "ollama" && api_key.is_empty() {
        return err_resp(
            StatusCode::BAD_REQUEST,
            format!("'{}' API 키를 먼저 입력한 뒤 목록을 불러와 주세요.", provider),
        );
    }

    let client = &state.http_client;
    let mut models: Vec<String> = Vec::new();

    let result: Result<(), Response> = async {
        match provider.as_str() {
            "gemini" => {
                let resp = client
                    .get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100")
                    .header("x-goog-api-key", &api_key)
                    .send()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "Gemini 모델 목록 조회 실패"))?;
                if !resp.status().is_success() {
                    let code = resp.status().as_u16();
                    return Err(err_resp(
                        StatusCode::BAD_GATEWAY,
                        if code == 401 || code == 403 {
                            "API 키 인증에 실패했습니다. 키를 확인해 주세요.".into()
                        } else {
                            format!("모델 목록 조회 실패 (HTTP {code}).")
                        },
                    ));
                }
                let data: Value = resp
                    .json()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "응답 파싱 실패"))?;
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
                let resp = client
                    .get("https://api.openai.com/v1/models")
                    .bearer_auth(&api_key)
                    .send()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "OpenAI 모델 목록 조회 실패"))?;
                if !resp.status().is_success() {
                    return Err(err_resp(
                        StatusCode::BAD_GATEWAY,
                        format!("모델 목록 조회 실패 (HTTP {}).", resp.status().as_u16()),
                    ));
                }
                let data: Value = resp
                    .json()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "응답 파싱 실패"))?;
                if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            if !["embedding", "whisper", "tts", "dall-e", "moderation"]
                                .iter()
                                .any(|s| id.contains(s))
                            {
                                models.push(format!("openai/{id}"));
                            }
                        }
                    }
                }
                models.sort_by(|a, b| b.cmp(a));
            }
            "anthropic" => {
                let resp = client
                    .get("https://api.anthropic.com/v1/models")
                    .header("x-api-key", &api_key)
                    .header("anthropic-version", "2023-06-01")
                    .send()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "Anthropic 모델 목록 조회 실패"))?;
                if !resp.status().is_success() {
                    return Err(err_resp(
                        StatusCode::BAD_GATEWAY,
                        format!("모델 목록 조회 실패 (HTTP {}).", resp.status().as_u16()),
                    ));
                }
                let data: Value = resp
                    .json()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "응답 파싱 실패"))?;
                if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            models.push(format!("anthropic/{id}"));
                        }
                    }
                }
            }
            "openrouter" => {
                let resp = client
                    .get("https://openrouter.ai/api/v1/models")
                    .bearer_auth(&api_key)
                    .send()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "OpenRouter 모델 목록 조회 실패"))?;
                if !resp.status().is_success() {
                    return Err(err_resp(
                        StatusCode::BAD_GATEWAY,
                        format!("모델 목록 조회 실패 (HTTP {}).", resp.status().as_u16()),
                    ));
                }
                let data: Value = resp
                    .json()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "응답 파싱 실패"))?;
                if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            models.push(format!("openrouter/{id}"));
                        }
                    }
                }
            }
            "ollama" => {
                let raw = if !req_base.is_empty() {
                    req_base
                } else if !saved_base.is_empty() {
                    saved_base
                } else {
                    "http://localhost:11434".into()
                };
                let base = tokio::task::spawn_blocking(move || validate_api_base(&raw, true))
                    .await
                    .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "검증 오류"))?
                    .map_err(|m| err_resp(StatusCode::BAD_REQUEST, m))?;
                let resp = client
                    .get(format!("{base}/api/tags"))
                    .send()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "Ollama 서버에 연결할 수 없습니다."))?;
                if !resp.status().is_success() {
                    return Err(err_resp(
                        StatusCode::BAD_GATEWAY,
                        format!("Ollama 조회 실패 (HTTP {}).", resp.status().as_u16()),
                    ));
                }
                let data: Value = resp
                    .json()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "응답 파싱 실패"))?;
                if let Some(arr) = data.get("models").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                            models.push(format!("ollama/{name}"));
                        }
                    }
                }
            }
            "custom" => {
                let raw = if !req_base.is_empty() { req_base } else { saved_base };
                if raw.is_empty() {
                    return Err(err_resp(StatusCode::BAD_REQUEST, "Custom 제공자는 Base URL이 필요합니다."));
                }
                let base = tokio::task::spawn_blocking(move || validate_api_base(&raw, false))
                    .await
                    .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "검증 오류"))?
                    .map_err(|m| err_resp(StatusCode::BAD_REQUEST, m))?;
                let mut builder = client.get(format!("{base}/models"));
                if !api_key.is_empty() {
                    builder = builder.bearer_auth(&api_key);
                }
                let resp = builder
                    .send()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "Custom 서버에 연결할 수 없습니다."))?;
                if !resp.status().is_success() {
                    return Err(err_resp(
                        StatusCode::BAD_GATEWAY,
                        format!("모델 목록 조회 실패 (HTTP {}).", resp.status().as_u16()),
                    ));
                }
                let data: Value = resp
                    .json()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "응답 파싱 실패"))?;
                if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            models.push(id.to_string());
                        }
                    }
                }
            }
            _ => return Err(err_resp(StatusCode::BAD_REQUEST, "지원하지 않는 제공자입니다.")),
        }
        Ok(())
    }
    .await;

    if let Err(resp) = result {
        return resp;
    }

    Json(json!({ "provider": provider, "models": models })).into_response()
}

struct LlmTarget {
    provider: String,
    model_id: String,
    api_key: String,
    api_base: String,
}

async fn resolve_target(
    state: &AppState,
    model_override: Option<&str>,
) -> Result<LlmTarget, Response> {
    let settings = state.config.load();
    let full_model = model_override
        .unwrap_or(&settings.model)
        .trim()
        .to_string();
    if full_model.is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "설정에서 사용할 모델을 지정해 주세요."));
    }
    let provider = resolve_provider_from_model(&full_model, &settings.provider);
    let api_key = settings
        .api_keys
        .get(&provider)
        .cloned()
        .unwrap_or_default()
        .trim()
        .to_string();
    if provider != "ollama" && api_key.is_empty() {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            format!("설정창에서 '{}' API 키를 먼저 입력해 주세요.", provider),
        ));
    }

    let prefix = format!("{provider}/");
    let model_id = full_model
        .strip_prefix(&prefix)
        .unwrap_or(&full_model)
        .to_string();

    let api_base = if (provider == "ollama" || provider == "custom")
        && !settings.api_base.trim().is_empty()
    {
        let raw = settings.api_base.trim().to_string();
        let allow_local = provider == "ollama";
        tokio::task::spawn_blocking(move || validate_api_base(&raw, allow_local))
            .await
            .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "검증 오류"))?
            .map_err(|m| err_resp(StatusCode::BAD_REQUEST, m))?
    } else {
        String::new()
    };

    Ok(LlmTarget {
        provider,
        model_id,
        api_key,
        api_base,
    })
}

fn map_http_error(status: u16) -> String {
    match status {
        401 => "API 키가 유효하지 않거나 인증에 실패했습니다. 설정에서 API 키를 확인해 주세요.".into(),
        403 => "해당 모델 또는 API에 접근할 권한이 없습니다. 계정 권한과 요금제를 확인해 주세요.".into(),
        404 => "요청한 모델을 찾을 수 없습니다. 설정에서 모델 이름이 올바른지 확인해 주세요.".into(),
        429 => "요청 한도(Rate Limit)를 초과했습니다. 잠시 후 다시 시도하거나 할당량을 확인해 주세요.".into(),
        500..=599 => format!("AI 서버 일시적 오류가 발생했습니다 (HTTP {status}). 잠시 후 다시 시도해 주세요."),
        _ => format!("AI 요청이 거부되었습니다 (HTTP {status}). 모델 이름과 설정을 확인해 주세요."),
    }
}

fn spawn_sse_stream(
    state: Arc<AppState>,
    target: LlmTarget,
    system_prompt: String,
    messages: Vec<(String, String)>,
) -> Response {
    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(64);

    tokio::spawn(async move {
        let _permit = match state.sse_semaphore.clone().acquire_owned().await {
            Ok(p) => p,
            Err(_) => return,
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

async fn run_provider_stream(
    client: &reqwest::Client,
    target: &LlmTarget,
    system_prompt: &str,
    messages: &[(String, String)],
    tx: &mpsc::Sender<Result<Event, Infallible>>,
) -> Result<(), String> {
    let emit_delta = |text: String| {
        let tx = tx.clone();
        async move {
            if text.is_empty() {
                return true;
            }
            let payload = json!({ "type": "delta", "content": text }).to_string();
            tx.send(Ok(Event::default().data(payload))).await.is_ok()
        }
    };

    match target.provider.as_str() {
        "gemini" => {
            let url = format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{}:streamGenerateContent?alt=sse",
                target.model_id
            );
            let contents: Vec<Value> = messages
                .iter()
                .map(|(role, text)| {
                    let g_role = if role == "assistant" { "model" } else { "user" };
                    json!({ "role": g_role, "parts": [{ "text": text }] })
                })
                .collect();
            let body = json!({
                "system_instruction": { "parts": [{ "text": system_prompt }] },
                "contents": contents
            });
            let resp = client
                .post(&url)
                .header("x-goog-api-key", &target.api_key)
                .json(&body)
                .timeout(std::time::Duration::from_secs(60))
                .send()
                .await
                .map_err(|_| "Gemini 서버에 연결할 수 없습니다.".to_string())?;
            if !resp.status().is_success() {
                return Err(map_http_error(resp.status().as_u16()));
            }
            let mut stream = resp.bytes_stream();
            let mut buf = String::new();
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|_| "스트림 수신 중 연결이 끊겼습니다.".to_string())?;
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim().to_string();
                    buf.drain(..=pos);
                    if let Some(json_str) = line.strip_prefix("data:") {
                        let json_str = json_str.trim();
                        if json_str.is_empty() || json_str == "[DONE]" {
                            continue;
                        }
                        if let Ok(v) = serde_json::from_str::<Value>(json_str) {
                            if let Some(parts) = v
                                .pointer("/candidates/0/content/parts")
                                .and_then(|p| p.as_array())
                            {
                                for part in parts {
                                    if let Some(t) = part.get("text").and_then(|x| x.as_str()) {
                                        if !emit_delta(t.to_string()).await {
                                            return Ok(());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(())
        }
        "anthropic" => {
            let msgs: Vec<Value> = messages
                .iter()
                .map(|(r, c)| json!({ "role": r, "content": c }))
                .collect();
            let body = json!({
                "model": target.model_id,
                "max_tokens": 4096,
                "system": system_prompt,
                "messages": msgs,
                "stream": true
            });
            let resp = client
                .post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", &target.api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .timeout(std::time::Duration::from_secs(60))
                .send()
                .await
                .map_err(|_| "Anthropic 서버에 연결할 수 없습니다.".to_string())?;
            if !resp.status().is_success() {
                return Err(map_http_error(resp.status().as_u16()));
            }
            let mut stream = resp.bytes_stream();
            let mut buf = String::new();
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|_| "스트림 수신 중 연결이 끊겼습니다.".to_string())?;
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim().to_string();
                    buf.drain(..=pos);
                    if let Some(json_str) = line.strip_prefix("data:") {
                        if let Ok(v) = serde_json::from_str::<Value>(json_str.trim()) {
                            if v.get("type").and_then(|t| t.as_str()) == Some("content_block_delta")
                            {
                                if let Some(t) = v.pointer("/delta/text").and_then(|x| x.as_str()) {
                                    if !emit_delta(t.to_string()).await {
                                        return Ok(());
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(())
        }
        "ollama" => {
            let base = if target.api_base.is_empty() {
                "http://localhost:11434"
            } else {
                &target.api_base
            };
            let mut msgs = vec![json!({ "role": "system", "content": system_prompt })];
            for (r, c) in messages {
                msgs.push(json!({ "role": r, "content": c }));
            }
            let body = json!({
                "model": target.model_id,
                "messages": msgs,
                "stream": true
            });
            let resp = client
                .post(format!("{base}/api/chat"))
                .json(&body)
                .timeout(std::time::Duration::from_secs(120))
                .send()
                .await
                .map_err(|_| "Ollama 로컬 서버에 연결할 수 없습니다.".to_string())?;
            if !resp.status().is_success() {
                return Err(map_http_error(resp.status().as_u16()));
            }
            let mut stream = resp.bytes_stream();
            let mut buf = String::new();
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|_| "Ollama 스트림 연결이 끊겼습니다.".to_string())?;
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim().to_string();
                    buf.drain(..=pos);
                    if line.is_empty() {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        if let Some(t) = v.pointer("/message/content").and_then(|x| x.as_str()) {
                            if !emit_delta(t.to_string()).await {
                                return Ok(());
                            }
                        }
                    }
                }
            }
            Ok(())
        }
        // OpenAI, OpenRouter, Custom (OpenAI-compatible)
        _ => {
            let url = match target.provider.as_str() {
                "openrouter" => "https://openrouter.ai/api/v1/chat/completions".to_string(),
                "custom" if !target.api_base.is_empty() => {
                    format!("{}/chat/completions", target.api_base)
                }
                _ => "https://api.openai.com/v1/chat/completions".to_string(),
            };
            let mut msgs = vec![json!({ "role": "system", "content": system_prompt })];
            for (r, c) in messages {
                msgs.push(json!({ "role": r, "content": c }));
            }
            let body = json!({
                "model": target.model_id,
                "messages": msgs,
                "stream": true
            });
            let mut builder = client
                .post(&url)
                .json(&body)
                .timeout(std::time::Duration::from_secs(60));
            if !target.api_key.is_empty() {
                builder = builder.bearer_auth(&target.api_key);
            }
            let resp = builder
                .send()
                .await
                .map_err(|_| "AI 서버에 연결할 수 없습니다.".to_string())?;
            if !resp.status().is_success() {
                return Err(map_http_error(resp.status().as_u16()));
            }
            let mut stream = resp.bytes_stream();
            let mut buf = String::new();
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|_| "스트림 수신 중 연결이 끊겼습니다.".to_string())?;
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim().to_string();
                    buf.drain(..=pos);
                    if let Some(json_str) = line.strip_prefix("data:") {
                        let json_str = json_str.trim();
                        if json_str.is_empty() || json_str == "[DONE]" {
                            continue;
                        }
                        if let Ok(v) = serde_json::from_str::<Value>(json_str) {
                            if let Some(t) = v
                                .pointer("/choices/0/delta/content")
                                .and_then(|x| x.as_str())
                            {
                                if !emit_delta(t.to_string()).await {
                                    return Ok(());
                                }
                            }
                        }
                    }
                }
            }
            Ok(())
        }
    }
}

pub async fn chat_stream(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ChatStreamRequest>,
) -> Response {
    if req.messages.is_empty() || req.messages.len() > 100 {
        return err_resp(StatusCode::UNPROCESSABLE_ENTITY, "유효한 메시지를 입력해 주세요.");
    }
    let mut clean_msgs = Vec::with_capacity(req.messages.len());
    for m in &req.messages {
        if m.role != "user" && m.role != "assistant" {
            return err_resp(StatusCode::UNPROCESSABLE_ENTITY, "허용되지 않은 메시지 역할입니다.");
        }
        if m.content.is_empty() || m.content.len() > 50_000 {
            return err_resp(StatusCode::UNPROCESSABLE_ENTITY, "메시지 길이가 허용 범위를 초과했습니다.");
        }
        clean_msgs.push((m.role.clone(), m.content.clone()));
    }

    let target = match resolve_target(&state, req.model.as_deref()).await {
        Ok(t) => t,
        Err(r) => return r,
    };

    let settings = state.config.load();
    let mut system_content = settings.system_prompt;
    if let Some(ctx) = req.note_context {
        if !ctx.trim().is_empty() {
            let excerpt: String = ctx.chars().take(8000).collect();
            let title = req.note_title.unwrap_or_else(|| "현재 노트".into());
            system_content.push_str(&format!(
                "\n\n[사용자가 현재 보고 있는 마크다운 노트: {title}]\n```markdown\n{excerpt}\n```\n필요 시 이 노트의 맥락을 참고하여 답변해 주세요."
            ));
        }
    }

    spawn_sse_stream(state, target, system_content, clean_msgs)
}

pub async fn followup_stream(
    State(state): State<Arc<AppState>>,
    Json(req): Json<FollowUpStreamRequest>,
) -> Response {
    if req.selected_text.trim().is_empty() || req.question.trim().is_empty() {
        return err_resp(StatusCode::UNPROCESSABLE_ENTITY, "질문과 선택 구절이 필요합니다.");
    }
    let target = match resolve_target(&state, req.model.as_deref()).await {
        Ok(t) => t,
        Err(r) => return r,
    };

    let style_guide = if req.insert_mode == "footnote" {
        "이 답변은 마크다운 문서의 각주(주석)로 삽입될 예정입니다. 핵심 개념과 의미를 2~4문장 이내로 간결하고 명확하게 설명해 주세요. 불필요한 인사말이나 제목(#) 없이 본문 설명만 바로 작성해 주세요."
    } else {
        "이 답변은 마크다운 문서에서 선택한 문단 바로 아래에 보충 설명으로 삽입될 예정입니다. 불필요한 인사말 없이 핵심 내용을 깔끔한 마크다운(요약, 예시, 필요시 코드/표)으로 정리해 주세요."
    };

    let system_prompt = format!(
        "당신은 사용자의 마크다운 학습 노트를 보강해 주는 전문 튜터입니다. {style_guide}"
    );
    let ctx_excerpt: String = req.surrounding_context.chars().take(2500).collect();
    let user_prompt = format!(
        "노트 제목: {}\n\n[선택한 단어/문장]\n{}\n\n[주변 문맥]\n{}\n\n[추가 질문]\n{}",
        req.note_title.unwrap_or_else(|| "제목 없음".into()),
        req.selected_text,
        ctx_excerpt,
        req.question
    );

    spawn_sse_stream(state, target, system_prompt, vec![("user".into(), user_prompt)])
}
