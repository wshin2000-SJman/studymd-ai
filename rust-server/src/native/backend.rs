//! 창구: 전용 화면이 서버를 부르는 유일한 길. 웹 화면과 같은 `/api/...`를 쓴다.

use std::sync::RwLock;
use std::time::Duration;

use crate::notes::{NoteContent, NoteSummary};

/// 일반 요청 시간 제한.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

pub trait Backend: Send + Sync + 'static {
    fn list_notes(&self) -> Result<NoteList, BackendError>;
    fn get_note(&self, path: &str) -> Result<NoteContent, BackendError>;
}

#[derive(Debug)]
pub struct NoteList {
    pub notes: Vec<NoteSummary>,
    /// 노트가 너무 많아 서버가 목록을 자름.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BackendError {
    Conflict,
    NotFound,
    SettingsBusy,
    Unauthorized,
    TooLarge,
    Timeout,
    Server(String),
    Network(String),
}

pub fn error_from_status(status: u16, detail: Option<String>) -> BackendError {
    match status {
        409 => BackendError::Conflict,
        404 => BackendError::NotFound,
        503 => BackendError::SettingsBusy,
        401 => BackendError::Unauthorized,
        413 => BackendError::TooLarge,
        _ => BackendError::Server(detail.unwrap_or_else(|| format!("HTTP {status}"))),
    }
}

/// 웹 `client.ts`와 같게: `encodeURIComponent`로 바꾼 뒤 `/`만 되살린다.
pub fn note_url_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len() * 3);
    for b in path.bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' | b'/');
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 같은 프로세스 안의 서버를 진짜 HTTP로 부른다.
///
/// 메서드는 **작업 스레드에서만** 부른다: 안에서 `Handle::block_on`을 쓰므로
/// 화면(메인) 스레드에서 부르면 화면이 멈추고, 런타임 스레드에서 부르면 패닉한다.
pub struct HttpBackend {
    rt: tokio::runtime::Handle,
    base: String,
    token: String,
    lang: RwLock<String>,
    client: reqwest::Client,
}

impl HttpBackend {
    /// `token`은 프로세스 안에서만 넘긴다(파일·화면에 남기지 않는다).
    pub fn new(rt: tokio::runtime::Handle, port: u16, token: String) -> Self {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            rt,
            base: format!("http://127.0.0.1:{port}"),
            token,
            lang: RwLock::new("ko".into()),
            client,
        }
    }

    /// 서버 문구 언어(`X-MTL-Lang`). 다음 요청부터 쓴다.
    #[allow(dead_code)] // Task 7 화면이 언어를 정할 때 쓴다.
    pub fn set_lang(&self, lang: &str) {
        if let Ok(mut l) = self.lang.write() {
            *l = lang.to_string();
        }
    }

    fn get(&self, path_and_query: &str) -> Result<reqwest::Response, BackendError> {
        let lang = self.lang.read().map(|l| l.clone()).unwrap_or_else(|_| "ko".into());
        let req = self
            .client
            .get(format!("{}{}", self.base, path_and_query))
            .header("x-studymd-token", &self.token)
            .header("x-mtl-lang", lang);
        // 요청 미래(future)는 런타임 안에서 만들어야 한다(시간 제한 타이머 때문).
        let resp = self.rt.block_on(async { req.send().await }).map_err(net_error)?;
        let status = resp.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(resp);
        }
        let detail = self
            .rt
            .block_on(async { resp.json::<serde_json::Value>().await })
            .ok()
            .and_then(|v| v.get("detail").and_then(|d| d.as_str()).map(str::to_string));
        Err(error_from_status(status, detail))
    }

    fn json<T: serde::de::DeserializeOwned>(&self, resp: reqwest::Response) -> Result<T, BackendError> {
        self.rt.block_on(async { resp.json::<T>().await }).map_err(net_error)
    }
}

fn net_error(e: reqwest::Error) -> BackendError {
    if e.is_timeout() {
        BackendError::Timeout
    } else {
        BackendError::Network(e.to_string())
    }
}

impl Backend for HttpBackend {
    fn list_notes(&self) -> Result<NoteList, BackendError> {
        let resp = self.get("/api/notes")?;
        let truncated = resp
            .headers()
            .get("x-notes-truncated")
            .and_then(|v| v.to_str().ok())
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        let notes = self.json::<Vec<NoteSummary>>(resp)?;
        Ok(NoteList { notes, truncated })
    }

    fn get_note(&self, path: &str) -> Result<NoteContent, BackendError> {
        let resp = self.get(&format!("/api/notes/{}", note_url_path(path)))?;
        self.json(resp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_codes_map_to_kinds() {
        assert_eq!(error_from_status(409, None), BackendError::Conflict);
        assert_eq!(error_from_status(404, None), BackendError::NotFound);
        assert_eq!(error_from_status(503, Some("busy".into())), BackendError::SettingsBusy);
        assert_eq!(error_from_status(401, None), BackendError::Unauthorized);
        assert_eq!(error_from_status(413, None), BackendError::TooLarge);
        assert_eq!(error_from_status(500, Some("boom".into())), BackendError::Server("boom".into()));
        assert_eq!(error_from_status(418, None), BackendError::Server("HTTP 418".into()));
    }

    #[test]
    fn note_paths_encode_like_the_web_client() {
        assert_eq!(note_url_path("a b/한글#1.md"), "a%20b/%ED%95%9C%EA%B8%80%231.md");
        assert_eq!(note_url_path("x%y.md"), "x%25y.md");
        // encodeURIComponent가 그대로 두는 글자
        assert_eq!(note_url_path("A-z_0.!~*'().md"), "A-z_0.!~*'().md");
    }
}
