//! Google Drive API v3 + OAuth2 PKCE client backed by `SyncHttp` (shared by desktop and mobile).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::applog;
use crate::config::atomic_write_bytes;
use crate::launch::{ct_eq, random_hex};
use crate::sync::engine::{DriveApi, RemoteFile};
use crate::sync::hash::{base64url_encode, pkce_challenge};
use crate::sync::http::{HttpRequest, SyncHttp};

pub const GOOGLE_DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DRIVE_FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL: &str = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_CHANGES_URL: &str = "https://www.googleapis.com/drive/v3/changes";
const DRIVE_START_PAGE_TOKEN_URL: &str = "https://www.googleapis.com/drive/v3/changes/startPageToken";
const DRIVE_ABOUT_URL: &str = "https://www.googleapis.com/drive/v3/about";
const DRIVE_FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const SYNC_AUTH_FILE: &str = "sync_auth.json";
const OAUTH_STATE_TTL: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone)]
pub struct OAuthConfig {
    pub client_id: String,
    pub client_secret: Option<String>,
}

impl OAuthConfig {
    /// Reads `MTL_GOOGLE_CLIENT_ID` from the environment, falling back to a build-time value.
    pub fn from_env() -> Option<Self> {
        let client_id = std::env::var("MTL_GOOGLE_CLIENT_ID")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| option_env!("MTL_GOOGLE_CLIENT_ID").map(str::to_string).filter(|s| !s.is_empty()))?;
        let client_secret = std::env::var("MTL_GOOGLE_CLIENT_SECRET")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                option_env!("MTL_GOOGLE_CLIENT_SECRET")
                    .map(str::to_string)
                    .filter(|s| !s.is_empty())
            })
            .map(|s| s.trim().to_string());
        if let Some(sec) = client_secret.as_deref() {
            applog::register_secret(sec);
        }
        Some(Self {
            client_id: client_id.trim().to_string(),
            client_secret,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncAuth {
    pub refresh_token: String,
    pub access_token: Option<String>,
    /// Unix epoch seconds when `access_token` expires.
    pub expires_at: Option<i64>,
    pub account_email: Option<String>,
}

fn register_auth_secrets(auth: &SyncAuth) {
    applog::register_secret(&auth.refresh_token);
    if let Some(tok) = auth.access_token.as_deref() {
        applog::register_secret(tok);
    }
}

pub fn load_auth(data_dir: &Path) -> Option<SyncAuth> {
    let text = fs::read_to_string(data_dir.join(SYNC_AUTH_FILE)).ok()?;
    let auth: SyncAuth = serde_json::from_str(&text).ok()?;
    register_auth_secrets(&auth);
    Some(auth)
}

pub fn save_auth(data_dir: &Path, auth: &SyncAuth) -> Result<(), String> {
    register_auth_secrets(auth);
    fs::create_dir_all(data_dir).map_err(|e| format!("create_dir_all: {e}"))?;
    let bytes = serde_json::to_vec_pretty(auth).map_err(|e| e.to_string())?;
    let path = data_dir.join(SYNC_AUTH_FILE);
    atomic_write_bytes(&path, &bytes, true).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn clear_auth(data_dir: &Path) {
    let _ = fs::remove_file(data_dir.join(SYNC_AUTH_FILE));
}

#[derive(Clone)]
pub struct PendingOAuth {
    pub state: String,
    pub verifier: String,
    pub redirect_uri: String,
    pub created: Instant,
}

/// Holds at most one active loopback OAuth flow (10 min TTL, single-use).
pub struct OAuthFlows {
    pending: Mutex<Option<PendingOAuth>>,
}

impl OAuthFlows {
    pub fn new() -> Self {
        Self {
            pending: Mutex::new(None),
        }
    }

    pub fn start(&self, cfg: &OAuthConfig, port: u16) -> String {
        let state = random_hex(24);
        let mut raw_verifier = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut raw_verifier);
        let verifier = base64url_encode(&raw_verifier);
        applog::register_one_time_secret(&state);
        applog::register_one_time_secret(&verifier);
        let challenge = pkce_challenge(&verifier);
        let redirect_uri = format!("http://127.0.0.1:{port}/oauth/google/callback");

        *self.pending.lock().unwrap_or_else(|p| p.into_inner()) = Some(PendingOAuth {
            state: state.clone(),
            verifier,
            redirect_uri: redirect_uri.clone(),
            created: Instant::now(),
        });

        let mut url = url::Url::parse(GOOGLE_AUTH_URL).expect("valid auth url");
        url.query_pairs_mut()
            .append_pair("client_id", &cfg.client_id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", GOOGLE_DRIVE_SCOPE)
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent")
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state);
        url.to_string()
    }

    pub fn take(&self, state: &str) -> Option<PendingOAuth> {
        let mut g = self.pending.lock().unwrap_or_else(|p| p.into_inner());
        let p = g.as_ref()?;
        if p.created.elapsed() > OAUTH_STATE_TTL {
            *g = None;
            return None;
        }
        if !ct_eq(p.state.as_bytes(), state.as_bytes()) {
            return None;
        }
        g.take()
    }
}

fn build_url(base: &str, query: &[(&str, &str)]) -> String {
    let mut u = url::Url::parse(base).expect("valid url");
    {
        let mut pairs = u.query_pairs_mut();
        for (k, v) in query {
            pairs.append_pair(k, v);
        }
    }
    u.to_string()
}

fn encode_form(pairs: &[(&str, &str)]) -> Vec<u8> {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        ser.append_pair(k, v);
    }
    ser.finish().into_bytes()
}

#[derive(Deserialize)]
struct TokenResp {
    access_token: String,
    expires_in: Option<i64>,
    refresh_token: Option<String>,
}

pub fn exchange_code(
    http: &dyn SyncHttp,
    cfg: &OAuthConfig,
    pending: &PendingOAuth,
    code: &str,
) -> Result<SyncAuth, String> {
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("client_id", cfg.client_id.as_str()),
        ("redirect_uri", pending.redirect_uri.as_str()),
        ("code_verifier", pending.verifier.as_str()),
    ];
    if let Some(secret) = cfg.client_secret.as_deref() {
        form.push(("client_secret", secret));
    }
    let resp = http.send(HttpRequest {
        method: "POST".to_string(),
        url: GOOGLE_TOKEN_URL.to_string(),
        headers: vec![("Content-Type".to_string(), "application/x-www-form-urlencoded".to_string())],
        body: Some(encode_form(&form)),
    })?;
    if !(200..300).contains(&resp.status) {
        let body = String::from_utf8_lossy(&resp.body);
        return Err(format!("token exchange HTTP {}: {body}", resp.status));
    }
    let tok: TokenResp = serde_json::from_slice(&resp.body).map_err(|e| format!("bad token json: {e}"))?;
    let refresh_token = tok
        .refresh_token
        .ok_or_else(|| "Google did not return a refresh_token (try reconnecting)".to_string())?;
    applog::register_secret(&refresh_token);
    applog::register_secret(&tok.access_token);
    let expires_at = tok.expires_in.map(|s| chrono::Utc::now().timestamp() + s - 60);
    let email = fetch_account_email(http, &tok.access_token).ok();
    Ok(SyncAuth {
        refresh_token,
        access_token: Some(tok.access_token),
        expires_at,
        account_email: email,
    })
}

pub fn ensure_access_token(
    http: &dyn SyncHttp,
    cfg: &OAuthConfig,
    data_dir: &Path,
) -> Result<String, String> {
    let mut auth = load_auth(data_dir).ok_or_else(|| "Google Drive is not connected".to_string())?;
    let now = chrono::Utc::now().timestamp();
    if let (Some(tok), Some(exp)) = (&auth.access_token, auth.expires_at) {
        if exp > now {
            return Ok(tok.clone());
        }
    }
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", auth.refresh_token.as_str()),
        ("client_id", cfg.client_id.as_str()),
    ];
    if let Some(secret) = cfg.client_secret.as_deref() {
        form.push(("client_secret", secret));
    }
    let resp = http.send(HttpRequest {
        method: "POST".to_string(),
        url: GOOGLE_TOKEN_URL.to_string(),
        headers: vec![("Content-Type".to_string(), "application/x-www-form-urlencoded".to_string())],
        body: Some(encode_form(&form)),
    })?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("token refresh HTTP {}", resp.status));
    }
    let tok: TokenResp = serde_json::from_slice(&resp.body).map_err(|e| format!("bad refresh json: {e}"))?;
    auth.access_token = Some(tok.access_token.clone());
    auth.expires_at = tok.expires_in.map(|s| chrono::Utc::now().timestamp() + s - 60);
    if auth.account_email.is_none() {
        auth.account_email = fetch_account_email(http, &tok.access_token).ok();
    }
    save_auth(data_dir, &auth)?;
    Ok(tok.access_token)
}

fn fetch_account_email(http: &dyn SyncHttp, token: &str) -> Result<String, String> {
    let resp = http.send(HttpRequest {
        method: "GET".to_string(),
        url: build_url(DRIVE_ABOUT_URL, &[("fields", "user(emailAddress)")]),
        headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
        body: None,
    })?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("about HTTP {}", resp.status));
    }
    let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
    v["user"]["emailAddress"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "no email".to_string())
}

/// Google Drive v3 client backed by any `SyncHttp` implementation (desktop reqwest or Android JNI).
pub struct HttpDrive {
    http: Arc<dyn SyncHttp>,
    token: String,
    folder_cache: Mutex<HashMap<String, String>>,
}

impl HttpDrive {
    pub fn new(http: Arc<dyn SyncHttp>, token: String) -> Self {
        Self {
            http,
            token,
            folder_cache: Mutex::new(HashMap::new()),
        }
    }

    fn auth_header(&self) -> (String, String) {
        ("Authorization".to_string(), format!("Bearer {}", self.token))
    }

    fn escape_q(s: &str) -> String {
        s.replace('\\', "\\\\").replace('\'', "\\'")
    }

    fn ensure_folder_path(&self, root_id: &str, dir_rel: &str) -> Result<String, String> {
        if dir_rel.is_empty() {
            return Ok(root_id.to_string());
        }
        if let Some(id) = self.folder_cache.lock().unwrap().get(dir_rel).cloned() {
            return Ok(id);
        }
        let mut parent = root_id.to_string();
        let mut built = String::new();
        for seg in dir_rel.split('/') {
            if !built.is_empty() {
                built.push('/');
            }
            built.push_str(seg);
            if let Some(id) = self.folder_cache.lock().unwrap().get(&built).cloned() {
                parent = id;
                continue;
            }
            let id = self.find_or_create_child_folder(&parent, seg)?;
            self.folder_cache.lock().unwrap().insert(built.clone(), id.clone());
            parent = id;
        }
        Ok(parent)
    }

    fn find_or_create_child_folder(&self, parent_id: &str, name: &str) -> Result<String, String> {
        let q = format!(
            "name = '{}' and mimeType = '{}' and '{}' in parents and trashed = false",
            Self::escape_q(name),
            DRIVE_FOLDER_MIME,
            Self::escape_q(parent_id),
        );
        let resp = self.http.send(HttpRequest {
            method: "GET".to_string(),
            url: build_url(
                DRIVE_FILES_URL,
                &[
                    ("q", q.as_str()),
                    ("orderBy", "createdTime asc"),
                    ("pageSize", "1"),
                    ("fields", "files(id)"),
                ],
            ),
            headers: vec![self.auth_header()],
            body: None,
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive list folder HTTP {}", resp.status));
        }
        let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
        if let Some(id) = v["files"][0]["id"].as_str() {
            return Ok(id.to_string());
        }
        let body = serde_json::json!({
            "name": name,
            "mimeType": DRIVE_FOLDER_MIME,
            "parents": [parent_id],
        });
        let create = self.http.send(HttpRequest {
            method: "POST".to_string(),
            url: build_url(DRIVE_FILES_URL, &[("fields", "id")]),
            headers: vec![
                self.auth_header(),
                ("Content-Type".to_string(), "application/json; charset=UTF-8".to_string()),
            ],
            body: Some(body.to_string().into_bytes()),
        })?;
        if !(200..300).contains(&create.status) {
            return Err(format!("drive create folder HTTP {}", create.status));
        }
        let cv: serde_json::Value = serde_json::from_slice(&create.body).map_err(|e| e.to_string())?;
        cv["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "drive create folder: missing id".to_string())
    }

    fn list_folder_recursive(
        &self,
        folder_id: &str,
        prefix: &str,
        out: &mut Vec<RemoteFile>,
    ) -> Result<(), String> {
        let q = format!("'{}' in parents and trashed = false", Self::escape_q(folder_id));
        let mut page_token: Option<String> = None;
        let mut subfolders: Vec<(String, String)> = Vec::new();
        loop {
            let mut params = vec![
                ("q", q.as_str()),
                ("pageSize", "200"),
                ("fields", "nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime,size)"),
            ];
            if let Some(pt) = page_token.as_deref() {
                params.push(("pageToken", pt));
            }
            let resp = self.http.send(HttpRequest {
                method: "GET".to_string(),
                url: build_url(DRIVE_FILES_URL, &params),
                headers: vec![self.auth_header()],
                body: None,
            })?;
            if !(200..300).contains(&resp.status) {
                return Err(format!("drive list HTTP {}", resp.status));
            }
            let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
            if let Some(arr) = v["files"].as_array() {
                for item in arr {
                    let Some(id) = item["id"].as_str() else { continue };
                    let Some(name) = item["name"].as_str() else { continue };
                    let rel = if prefix.is_empty() {
                        name.to_string()
                    } else {
                        format!("{prefix}/{name}")
                    };
                    if item["mimeType"].as_str() == Some(DRIVE_FOLDER_MIME) {
                        self.folder_cache.lock().unwrap().insert(rel.clone(), id.to_string());
                        subfolders.push((id.to_string(), rel));
                    } else if let Some(md5) = item["md5Checksum"].as_str() {
                        let size = item["size"]
                            .as_str()
                            .and_then(|s| s.parse::<u64>().ok())
                            .unwrap_or(0);
                        let modified_time = item["modifiedTime"].as_str().unwrap_or("").to_string();
                        out.push(RemoteFile {
                            id: id.to_string(),
                            rel_path: rel,
                            md5: md5.to_string(),
                            modified_time,
                            size,
                        });
                    }
                }
            }
            page_token = v["nextPageToken"].as_str().map(str::to_string);
            if page_token.is_none() {
                break;
            }
        }
        for (sub_id, sub_rel) in subfolders {
            self.list_folder_recursive(&sub_id, &sub_rel, out)?;
        }
        Ok(())
    }
}

impl DriveApi for HttpDrive {
    fn find_or_create_root_folder(&self, name: &str) -> Result<String, String> {
        self.find_or_create_child_folder("root", name)
    }

    fn list_tree(&self, root_id: &str) -> Result<Vec<RemoteFile>, String> {
        let mut out = Vec::new();
        self.list_folder_recursive(root_id, "", &mut out)?;
        Ok(out)
    }

    fn download_file(&self, file_id: &str) -> Result<Vec<u8>, String> {
        let url = build_url(&format!("{DRIVE_FILES_URL}/{file_id}"), &[("alt", "media")]);
        let resp = self.http.send(HttpRequest {
            method: "GET".to_string(),
            url,
            headers: vec![self.auth_header()],
            body: None,
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive download HTTP {}", resp.status));
        }
        Ok(resp.body)
    }

    fn upload_file(
        &self,
        root_id: &str,
        existing_id: Option<&str>,
        rel_path: &str,
        bytes: &[u8],
    ) -> Result<RemoteFile, String> {
        let (dir_rel, file_name) = match rel_path.rsplit_once('/') {
            Some((d, f)) => (d, f),
            None => ("", rel_path),
        };
        let parent_id = if existing_id.is_none() {
            Some(self.ensure_folder_path(root_id, dir_rel)?)
        } else {
            None
        };
        let boundary = format!("mtl_sync_{}", random_hex(12));
        let meta = match parent_id {
            Some(pid) => serde_json::json!({ "name": file_name, "parents": [pid] }),
            None => serde_json::json!({ "name": file_name }),
        };
        let mut body = Vec::with_capacity(bytes.len() + 512);
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(meta.to_string().as_bytes());
        body.extend_from_slice(
            format!("\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let (method, base_url) = match existing_id {
            Some(id) => ("PATCH".to_string(), format!("{DRIVE_UPLOAD_URL}/{id}")),
            None => ("POST".to_string(), DRIVE_UPLOAD_URL.to_string()),
        };
        let url = build_url(
            &base_url,
            &[("uploadType", "multipart"), ("fields", "id,md5Checksum,modifiedTime,size")],
        );
        let resp = self.http.send(HttpRequest {
            method,
            url,
            headers: vec![
                self.auth_header(),
                ("Content-Type".to_string(), format!("multipart/related; boundary={boundary}")),
            ],
            body: Some(body),
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive upload HTTP {}", resp.status));
        }
        let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
        Ok(RemoteFile {
            id: v["id"].as_str().unwrap_or("").to_string(),
            rel_path: rel_path.to_string(),
            md5: v["md5Checksum"].as_str().unwrap_or("").to_string(),
            modified_time: v["modifiedTime"].as_str().unwrap_or("").to_string(),
            size: v["size"]
                .as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(bytes.len() as u64),
        })
    }

    fn trash_file(&self, file_id: &str) -> Result<(), String> {
        let resp = self.http.send(HttpRequest {
            method: "PATCH".to_string(),
            url: format!("{DRIVE_FILES_URL}/{file_id}"),
            headers: vec![
                self.auth_header(),
                ("Content-Type".to_string(), "application/json; charset=UTF-8".to_string()),
            ],
            body: Some(serde_json::json!({ "trashed": true }).to_string().into_bytes()),
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive trash HTTP {}", resp.status));
        }
        Ok(())
    }

    fn check_changes(&self, change_token: Option<&str>) -> Result<(bool, Option<String>), String> {
        let Some(tok) = change_token else {
            let resp = self.http.send(HttpRequest {
                method: "GET".to_string(),
                url: DRIVE_START_PAGE_TOKEN_URL.to_string(),
                headers: vec![self.auth_header()],
                body: None,
            })?;
            if !(200..300).contains(&resp.status) {
                return Err(format!("drive startPageToken HTTP {}", resp.status));
            }
            let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
            return Ok((true, v["startPageToken"].as_str().map(str::to_string)));
        };
        let resp = self.http.send(HttpRequest {
            method: "GET".to_string(),
            url: build_url(
                DRIVE_CHANGES_URL,
                &[
                    ("pageToken", tok),
                    ("pageSize", "1"),
                    ("fields", "newStartPageToken,changes(fileId)"),
                ],
            ),
            headers: vec![self.auth_header()],
            body: None,
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive changes HTTP {}", resp.status));
        }
        let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
        let has_changes = v["changes"].as_array().map(|a| !a.is_empty()).unwrap_or(true);
        let next = v["newStartPageToken"].as_str().map(str::to_string);
        Ok((has_changes, next))
    }
}
