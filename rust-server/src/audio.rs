//! Audio helpers for the voice relay: WAV header, base64, multipart body.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::server::err_resp;
use crate::llm::{http_error_message, pinned_client, read_body_limited, validate_base_async, ValidatedBase};
use crate::server::AppState;

/// Wrap raw 16-bit PCM in a 44-byte WAV (RIFF) header.
pub(crate) fn wav_from_pcm16(pcm: &[u8], sample_rate: u32, channels: u16) -> Vec<u8> {
    let data_len = pcm.len() as u32;
    let block_align = channels.saturating_mul(2);
    let byte_rate = sample_rate.saturating_mul(block_align as u32);
    let mut w = Vec::with_capacity(44 + pcm.len());
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36u32.saturating_add(data_len)).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&channels.to_le_bytes());
    w.extend_from_slice(&sample_rate.to_le_bytes());
    w.extend_from_slice(&byte_rate.to_le_bytes());
    w.extend_from_slice(&block_align.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data_len.to_le_bytes());
    w.extend_from_slice(pcm);
    w
}

pub(crate) fn b64_encode(data: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        out.push(A[(n >> 18) as usize & 63] as char);
        out.push(A[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { A[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { A[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Lenient decoder: whitespace and any '=' are skipped (padding is not required or checked)
/// and leftover trailing bits are dropped. Only characters outside the alphabet give None.
pub(crate) fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3 + 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for ch in s.bytes() {
        let v = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a' + 26,
            b'0'..=b'9' => ch - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => return None,
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// Builds a multipart/form-data body. Field names, file name and mime are written as-is,
/// NOT escaped: callers must pass validated values (no CR, LF or quotes).
pub(crate) fn multipart_body(
    boundary: &str,
    fields: &[(&str, &str)],
    file_field: &str,
    file_name: &str,
    mime: &str,
    file: &[u8],
) -> Vec<u8> {
    let mut b = Vec::with_capacity(file.len() + 512);
    for (name, value) in fields {
        b.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                .as_bytes(),
        );
    }
    b.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{file_name}\"\r\nContent-Type: {mime}\r\n\r\n")
            .as_bytes(),
    );
    b.extend_from_slice(file);
    b.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    b
}

// ---------------------------------------------------------------------------
// Relay routes: browser audio <-> OpenAI / Gemini / user-set OpenAI-compatible server
// ---------------------------------------------------------------------------


// Default models and voices. Sources: developers.openai.com (audio transcriptions reference,
// text-to-speech guide) and ai.google.dev/gemini-api/docs/speech-generation, checked 2026-12-23.
// Users can override them in Settings (voice.stt_model / voice.tts_model / voice.voice).
// `speed` may be ignored by gpt-4o-mini-tts (OpenAI) and is not sent to Gemini.
const OPENAI_STT_MODEL: &str = "gpt-transcribe";
const OPENAI_TTS_MODEL: &str = "gpt-4o-mini-tts";
const OPENAI_VOICE: &str = "alloy";
const GEMINI_STT_MODEL: &str = "gemini-3.8-flash";
const GEMINI_TTS_MODEL: &str = "gemini-3.8-flash-tts";
const GEMINI_VOICE: &str = "Kore";
/// Local servers have no known defaults; these are what most OpenAI-compatible servers accept.
const LOCAL_STT_MODEL: &str = "whisper-1";
const LOCAL_TTS_MODEL: &str = "tts-1";
const LOCAL_VOICE: &str = "alloy";

pub(crate) const PLUGIN_ID: &str = "mtl-voice-chat";
const MAX_WAV_BYTES: usize = 4 * 1024 * 1024;
const MAX_TEXT_CHARS: usize = 1000;
const MAX_STT_REPLY: usize = 1024 * 1024;
const MAX_TTS_REPLY: usize = 10 * 1024 * 1024;
/// Gemini returns the audio as base64 inside JSON (about 4/3 of the audio size).
const MAX_GEMINI_TTS_REPLY: usize = MAX_TTS_REPLY / 3 * 4 + 4096;
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(60);
const GEMINI_BASE: &str = "https://generativelanguage.googleapis.com/v1beta/models";

#[derive(Clone, Copy, PartialEq)]
enum Engine {
    OpenAi,
    Gemini,
    Local,
}

struct Ctx {
    engine: Engine,
    key: String,
    voice: String,
    speed: f32,
    stt_model: String,
    tts_model: String,
    base: Option<ValidatedBase>,
}

fn plugin_off() -> Response {
    err_resp(
        StatusCode::NOT_FOUND,
        crate::i18n::tr("음성 대화 플러그인이 켜져 있지 않습니다.", "The voice chat plugin isn't turned on."),
    )
}

/// Model and voice names go into a multipart header and a URL: keep them plain.
fn name_ok(s: &str) -> bool {
    !s.chars().any(|c| c == '\r' || c == '\n' || c == '"' || c.is_control())
}

fn bad_name() -> Response {
    err_resp(
        StatusCode::BAD_REQUEST,
        crate::i18n::tr(
            "음성 설정의 모델·목소리 이름에 사용할 수 없는 문자가 있습니다.",
            "The model or voice name in the voice settings has a character that isn't allowed.",
        ),
    )
}

async fn resolve(state: &AppState) -> Result<Ctx, Response> {
    if !crate::plugins::is_enabled(&state.config.data_dir.join("plugins"), PLUGIN_ID) {
        return Err(plugin_off());
    }
    let settings = state.config.load();
    let v = &settings.voice;
    let (engine, key_slot, label) = match v.engine.as_str() {
        "openai" => (Engine::OpenAi, "openai", "OpenAI"),
        "gemini" => (Engine::Gemini, "gemini", "Gemini"),
        "local" => (Engine::Local, "voice_local", ""),
        _ => {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                crate::i18n::tr(
                    "알 수 없는 음성 엔진입니다. 설정에서 OpenAI, Gemini, 내 서버 중 하나를 고르세요.",
                    "Unknown voice engine. Pick OpenAI, Gemini or your own server in Settings.",
                ),
            ))
        }
    };
    let key = settings.api_keys.get(key_slot).map(|k| k.trim().to_string()).unwrap_or_default();
    if engine != Engine::Local && key.is_empty() {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            crate::tr!(
                "음성 엔진 키가 없습니다. 설정에서 {label} 키를 넣어 주세요.",
                "The voice engine key is missing. Add your {label} key in Settings."
            ),
        ));
    }
    let base = if engine == Engine::Local {
        if v.local_base.trim().is_empty() {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                crate::i18n::tr(
                    "내 서버 주소가 없습니다. 설정에서 음성 서버 주소를 넣어 주세요.",
                    "The server address is missing. Add the voice server address in Settings.",
                ),
            ));
        }
        Some(validate_base_async(v.local_base.clone(), true).await?)
    } else {
        None
    };
    let pick = |own: &str, dflt: &str| if own.trim().is_empty() { dflt.to_string() } else { own.trim().to_string() };
    let (d_stt, d_tts, d_voice) = match engine {
        Engine::OpenAi => (OPENAI_STT_MODEL, OPENAI_TTS_MODEL, OPENAI_VOICE),
        Engine::Gemini => (GEMINI_STT_MODEL, GEMINI_TTS_MODEL, GEMINI_VOICE),
        Engine::Local => (LOCAL_STT_MODEL, LOCAL_TTS_MODEL, LOCAL_VOICE),
    };
    let ctx = Ctx {
        engine,
        key,
        voice: pick(&v.voice, d_voice),
        speed: if v.speed.is_finite() { v.speed.clamp(0.5, 2.0) } else { 1.0 },
        stt_model: pick(&v.stt_model, d_stt),
        tts_model: pick(&v.tts_model, d_tts),
        base,
    };
    if ![&ctx.voice, &ctx.stt_model, &ctx.tts_model].into_iter().all(|n| name_ok(n)) {
        return Err(bad_name());
    }
    Ok(ctx)
}

/// `{base}/v1/audio/{what}`, or `{base}/audio/{what}` when the base already ends with `/v1`
/// (same convention as the custom chat provider, whose base includes `/v1`).
fn audio_url(base: &ValidatedBase, what: &str) -> String {
    if base.url.ends_with("/v1") {
        format!("{}/audio/{what}", base.url)
    } else {
        format!("{}/v1/audio/{what}", base.url)
    }
}

fn client_for(ctx: &Ctx, shared: &reqwest::Client) -> Result<reqwest::Client, Response> {
    match &ctx.base {
        Some(b) => pinned_client(b).map_err(|m| err_resp(StatusCode::BAD_GATEWAY, m)),
        None => Ok(shared.clone()),
    }
}

/// Sends the request and reads at most `limit` bytes of the reply; any failure is a 502.
async fn call_upstream(
    builder: reqwest::RequestBuilder,
    label: &'static str,
    limit: usize,
) -> Result<Vec<u8>, Response> {
    let deadline = tokio::time::Instant::now() + UPSTREAM_TIMEOUT;
    let timed_out = || {
        err_resp(
            StatusCode::BAD_GATEWAY,
            crate::tr!("{label} 서버가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.", "{label} isn't responding. Please try again in a moment."),
        )
    };
    let resp = tokio::time::timeout_at(deadline, builder.send())
        .await
        .map_err(|_| timed_out())?
        .map_err(|e| {
            let msg = if e.is_timeout() {
                crate::tr!("{label} 서버가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.", "{label} isn't responding. Please try again in a moment.")
            } else {
                crate::tr!("{label} 서버에 연결할 수 없습니다.", "Can't connect to {label}.")
            };
            err_resp(StatusCode::BAD_GATEWAY, msg)
        })?;
    if !resp.status().is_success() {
        return Err(err_resp(StatusCode::BAD_GATEWAY, http_error_message(resp).await));
    }
    let body = tokio::time::timeout_at(deadline, read_body_limited(resp, limit + 1))
        .await
        .map_err(|_| timed_out())?;
    if body.len() > limit {
        return Err(err_resp(
            StatusCode::BAD_GATEWAY,
            crate::i18n::tr("음성 서버의 응답이 너무 큽니다.", "The voice server's reply is too large."),
        ));
    }
    Ok(body)
}

fn bad_reply() -> Response {
    err_resp(
        StatusCode::BAD_GATEWAY,
        crate::i18n::tr("음성 서버의 응답을 읽지 못했습니다.", "Couldn't read the voice server's reply."),
    )
}

fn label_of(engine: Engine) -> &'static str {
    match engine {
        Engine::OpenAi => "OpenAI",
        Engine::Gemini => "Gemini",
        Engine::Local => "Voice server",
    }
}

fn gemini_model_url(model: &str) -> Result<String, Response> {
    let m = crate::llm::normalize_gemini_model(model).ok_or_else(bad_name)?;
    Ok(format!("{GEMINI_BASE}/{m}:generateContent"))
}

// --- request building (pure, unit-testable) ---

fn gemini_stt_body(wav: &[u8]) -> Value {
    json!({
        "contents": [{ "parts": [
            { "text": "Transcribe this audio verbatim in its original language. Reply with the transcript only, no comments." },
            { "inline_data": { "mime_type": "audio/wav", "data": b64_encode(wav) } }
        ]}]
    })
}

fn gemini_tts_body(text: &str, voice: &str) -> Value {
    json!({
        "contents": [{ "parts": [{ "text": text }] }],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": { "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": voice } } }
        }
    })
}

fn gemini_stt_text(v: &Value) -> Option<String> {
    let parts = v.pointer("/candidates/0/content/parts")?.as_array()?;
    let text: String = parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect();
    Some(text.trim().to_string())
}

/// Gemini TTS reply: base64 raw PCM (s16le, rate in the mime type, default 24 kHz mono) -> WAV.
fn gemini_tts_wav(v: &Value) -> Option<Vec<u8>> {
    let parts = v.pointer("/candidates/0/content/parts")?.as_array()?;
    let inline = parts.iter().find_map(|p| p.get("inlineData").or_else(|| p.get("inline_data")))?;
    let data = inline.get("data")?.as_str()?;
    let mime = inline.get("mimeType").or_else(|| inline.get("mime_type")).and_then(Value::as_str).unwrap_or("");
    let rate = mime
        .split(';')
        .find_map(|p| p.trim().strip_prefix("rate="))
        .and_then(|r| r.parse::<u32>().ok())
        .filter(|r| (8000..=96000).contains(r))
        .unwrap_or(24000);
    let pcm = b64_decode(data)?;
    Some(wav_from_pcm16(&pcm, rate, 1))
}

// --- handlers ---

pub async fn transcribe(State(state): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let ctx = match resolve(&state).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let ctype = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if ctype != "audio/wav" && ctype != "audio/x-wav" {
        return err_resp(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            crate::i18n::tr("WAV 녹음만 보낼 수 있습니다.", "Only WAV recordings can be sent."),
        );
    }
    if body.len() > MAX_WAV_BYTES {
        return err_resp(
            StatusCode::PAYLOAD_TOO_LARGE,
            crate::i18n::tr("녹음이 너무 깁니다. 더 짧게 말해 주세요.", "The recording is too long. Please speak for a shorter time."),
        );
    }
    if body.is_empty() {
        return err_resp(StatusCode::BAD_REQUEST, crate::i18n::tr("녹음이 비어 있습니다.", "The recording is empty."));
    }
    let client = match client_for(&ctx, &state.http_client) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let label = label_of(ctx.engine);
    let text = match ctx.engine {
        Engine::Gemini => {
            let url = match gemini_model_url(&ctx.stt_model) {
                Ok(u) => u,
                Err(r) => return r,
            };
            let b = client.post(url).header("x-goog-api-key", &ctx.key).json(&gemini_stt_body(&body));
            let raw = match call_upstream(b, label, MAX_STT_REPLY).await {
                Ok(r) => r,
                Err(r) => return r,
            };
            serde_json::from_slice::<Value>(&raw).ok().and_then(|v| gemini_stt_text(&v))
        }
        Engine::OpenAi | Engine::Local => {
            let url = match &ctx.base {
                Some(b) => audio_url(b, "transcriptions"),
                None => "https://api.openai.com/v1/audio/transcriptions".to_string(),
            };
            let boundary = format!("----mtl{:016x}", rand_u64());
            let payload = multipart_body(&boundary, &[("model", &ctx.stt_model)], "file", "audio.wav", "audio/wav", &body);
            let mut b = client
                .post(url)
                .header(header::CONTENT_TYPE, format!("multipart/form-data; boundary={boundary}"))
                .body(payload);
            if !ctx.key.is_empty() {
                b = b.bearer_auth(&ctx.key);
            }
            let raw = match call_upstream(b, label, MAX_STT_REPLY).await {
                Ok(r) => r,
                Err(r) => return r,
            };
            serde_json::from_slice::<Value>(&raw)
                .ok()
                .and_then(|v| v.get("text").and_then(Value::as_str).map(|t| t.trim().to_string()))
        }
    };
    match text {
        Some(t) => Json(json!({ "text": t })).into_response(),
        None => bad_reply(),
    }
}

#[derive(Deserialize)]
pub struct SpeakBody {
    text: String,
}

pub async fn speak(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    // The plugin gate comes first: with the plugin off the answer is 404 whatever the body is.
    let ctx = match resolve(&state).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let Ok(req) = serde_json::from_slice::<SpeakBody>(&body) else {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::i18n::tr("요청 내용이 올바르지 않습니다.", "The request isn't valid."),
        );
    };
    let n = req.text.chars().count();
    if req.text.trim().is_empty() || n > MAX_TEXT_CHARS {
        return err_resp(
            StatusCode::BAD_REQUEST,
            crate::i18n::tr("읽을 글은 1~1000자여야 합니다.", "The text to read must be 1 to 1000 characters."),
        );
    }
    let client = match client_for(&ctx, &state.http_client) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let label = label_of(ctx.engine);
    let (bytes, mime) = match ctx.engine {
        Engine::Gemini => {
            let url = match gemini_model_url(&ctx.tts_model) {
                Ok(u) => u,
                Err(r) => return r,
            };
            let b = client.post(url).header("x-goog-api-key", &ctx.key).json(&gemini_tts_body(&req.text, &ctx.voice));
            let raw = match call_upstream(b, label, MAX_GEMINI_TTS_REPLY).await {
                Ok(r) => r,
                Err(r) => return r,
            };
            match serde_json::from_slice::<Value>(&raw).ok().and_then(|v| gemini_tts_wav(&v)) {
                Some(w) => (w, "audio/wav"),
                _ => return bad_reply(),
            }
        }
        Engine::OpenAi | Engine::Local => {
            let url = match &ctx.base {
                Some(b) => audio_url(b, "speech"),
                None => "https://api.openai.com/v1/audio/speech".to_string(),
            };
            let mut b = client.post(url).json(&json!({
                "model": ctx.tts_model,
                "voice": ctx.voice,
                "input": req.text,
                "speed": ctx.speed,
                "response_format": "mp3",
            }));
            if !ctx.key.is_empty() {
                b = b.bearer_auth(&ctx.key);
            }
            match call_upstream(b, label, MAX_TTS_REPLY).await {
                Ok(r) if !r.is_empty() => (r, "audio/mpeg"),
                Ok(_) => return bad_reply(),
                Err(r) => return r,
            }
        }
    };
    let mut resp = bytes.into_response();
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn rand_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    std::collections::hash_map::RandomState::new().build_hasher().finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn contains(h: &[u8], n: &[u8]) -> bool {
        h.windows(n.len()).any(|w| w == n)
    }

    #[test]
    fn wav_header_is_44_bytes_and_sizes_match() {
        let w = wav_from_pcm16(&[1, 2, 3, 4], 24000, 1);
        assert_eq!(w.len(), 48);
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(&w[8..12], b"WAVE");
        assert_eq!(u32::from_le_bytes(w[24..28].try_into().unwrap()), 24000);
        assert_eq!(u32::from_le_bytes(w[40..44].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(w[4..8].try_into().unwrap()), 40);
        assert_eq!(u32::from_le_bytes(w[28..32].try_into().unwrap()), 48000);
        assert_eq!(&w[44..], &[1, 2, 3, 4]);
    }

    #[test]
    fn b64_roundtrip() {
        let all: Vec<u8> = (0..=255u8).collect();
        for d in [&b""[..], b"f", b"fo", b"foo", &all[..]] {
            assert_eq!(b64_decode(&b64_encode(d)), Some(d.to_vec()));
        }
        assert_eq!(b64_encode(b"foo"), "Zm9v");
        assert_eq!(b64_decode("Zm9v\n"), Some(b"foo".to_vec()));
        assert_eq!(b64_decode("Zm9"), Some(b"fo".to_vec()));
        assert_eq!(b64_decode("!!!!"), None);
    }

    #[test]
    fn multipart_has_fields_and_file() {
        let b = multipart_body("B", &[("model", "gpt")], "file", "a.wav", "audio/wav", b"xyz");
        assert!(contains(
            &b,
            b"--B\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\ngpt\r\n"
        ));
        assert!(contains(&b, b"filename=\"a.wav\""));
        assert!(contains(&b, b"Content-Type: audio/wav"));
        assert!(contains(&b, b"\r\n\r\nxyz\r\n--B--\r\n"));
        assert!(b.ends_with(b"--B--\r\n"));
    }
    #[test]
    fn gemini_tts_response_becomes_wav() {
        let v: Value = serde_json::from_str(
            r#"{"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"audio/L16;codec=pcm;rate=24000","data":"AAA="}}]}}]}"#,
        )
        .unwrap();
        let w = gemini_tts_wav(&v).unwrap();
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(w[24..28].try_into().unwrap()), 24000);
        assert_eq!(w.len(), 44 + 2);
    }

    #[test]
    fn gemini_stt_text_joins_parts_and_names_are_checked() {
        let v: Value = serde_json::from_str(r#"{"candidates":[{"content":{"parts":[{"text":"안녕 "},{"text":"하세요\n"}]}}]}"#).unwrap();
        assert_eq!(gemini_stt_text(&v).unwrap(), "안녕 하세요");
        assert!(name_ok("alloy") && !name_ok("a\"b") && !name_ok("a\r\nb"));
    }

    #[test]
    fn audio_url_handles_v1_suffix() {
        let b = |u: &str| crate::llm::validate_api_base(u, true).unwrap();
        assert_eq!(audio_url(&b("http://127.0.0.1:9/v1"), "speech"), "http://127.0.0.1:9/v1/audio/speech");
        assert_eq!(audio_url(&b("http://127.0.0.1:9"), "speech"), "http://127.0.0.1:9/v1/audio/speech");
    }
}
