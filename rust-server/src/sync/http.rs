//! Minimal synchronous HTTP abstraction for Google Drive sync.
//!
//! - Desktop uses the existing `reqwest::Client` on the Tokio runtime.
//! - Android uses Kotlin's `HttpURLConnection` via JNI (`android.rs`), keeping `reqwest` and
//!   `rustls` out of the mobile APK.

#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

pub trait SyncHttp: Send + Sync {
    fn send(&self, req: HttpRequest) -> Result<HttpResponse, String>;
}

#[cfg(feature = "desktop")]
pub struct ReqwestHttp {
    client: reqwest::Client,
    rt: tokio::runtime::Handle,
}

#[cfg(feature = "desktop")]
impl ReqwestHttp {
    pub fn new(client: reqwest::Client, rt: tokio::runtime::Handle) -> Self {
        Self { client, rt }
    }
}

#[cfg(feature = "desktop")]
impl SyncHttp for ReqwestHttp {
    fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        let method = reqwest::Method::from_bytes(req.method.as_bytes())
            .map_err(|e| format!("bad http method: {e}"))?;
        self.rt.block_on(async {
            let mut builder = self.client.request(method, &req.url);
            for (k, v) in &req.headers {
                builder = builder.header(k.as_str(), v.as_str());
            }
            if let Some(b) = req.body {
                builder = builder.body(b);
            }
            let resp = builder
                .send()
                .await
                .map_err(|e| format!("http request failed: {e}"))?;
            let status = resp.status().as_u16();
            let body = resp
                .bytes()
                .await
                .map(|b| b.to_vec())
                .map_err(|e| format!("http body failed: {e}"))?;
            Ok(HttpResponse { status, body })
        })
    }
}

#[cfg(feature = "mobile")]
mod mobile_bridge {
    use super::SyncHttp;
    use std::sync::{Arc, OnceLock};

    static BRIDGE: OnceLock<Arc<dyn SyncHttp>> = OnceLock::new();

    /// Registers the platform HTTP bridge (called once by `android.rs` on startup).
    #[allow(dead_code)]
    pub fn set_mobile_http(http: Arc<dyn SyncHttp>) {
        let _ = BRIDGE.set(http);
    }

    pub fn get_mobile_http() -> Result<Arc<dyn SyncHttp>, String> {
        BRIDGE
            .get()
            .cloned()
            .ok_or_else(|| "Google Drive sync HTTP bridge is not available in this host build".to_string())
    }
}

#[cfg(feature = "mobile")]
#[allow(unused_imports)]
pub use mobile_bridge::{get_mobile_http, set_mobile_http};
