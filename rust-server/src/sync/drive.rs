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
use crate::sync::engine::{DriveApi, RemoteFile, NETWORK_ERROR_PREFIX, ROOT_FOLDER_GONE};
use crate::sync::hash::{base64url_encode, pkce_challenge};
use crate::sync::http::{HttpRequest, HttpResponse, SyncHttp, META_TIMEOUT, TRANSFER_TIMEOUT};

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
    /// Google refused the saved sign-in (revoked, expired, password changed): sync can't work
    /// until the user connects again. Cleared by a new sign-in.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_reconnect: bool,
}

/// Error text when Google no longer accepts the saved sign-in (`invalid_grant`, 400/401).
pub const RECONNECT_NEEDED: &str = "google sign-in expired or was revoked: reconnect needed";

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
        rand::TryRng::try_fill_bytes(&mut rand::rngs::SysRng, &mut raw_verifier)
            .expect("the operating system's random number source failed");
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
        timeout: META_TIMEOUT,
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
        needs_reconnect: false,
    })
}

pub fn ensure_access_token(
    http: &dyn SyncHttp,
    cfg: &OAuthConfig,
    data_dir: &Path,
) -> Result<String, String> {
    let mut auth = load_auth(data_dir).ok_or_else(|| "Google Drive is not connected".to_string())?;
    if auth.needs_reconnect {
        // Asking again would only be refused again.
        return Err(RECONNECT_NEEDED.to_string());
    }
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
        timeout: META_TIMEOUT,
    })
    .map_err(|e| format!("{NETWORK_ERROR_PREFIX}{e}"))?;
    if matches!(resp.status, 400 | 401) {
        // `invalid_grant` and friends: the saved sign-in no longer works (revoked in the Google
        // account, expired, or the password changed). Remember it so the settings say
        // "connect again" instead of retrying every few minutes.
        let reason = serde_json::from_slice::<serde_json::Value>(&resp.body)
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string))
            .unwrap_or_default();
        applog::warn("sync", &format!("token refresh HTTP {} {reason}: reconnect needed", resp.status));
        auth.needs_reconnect = true;
        auth.access_token = None;
        save_auth(data_dir, &auth)?;
        return Err(RECONNECT_NEEDED.to_string());
    }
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
        timeout: META_TIMEOUT,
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
    /// createdTime of the folder kept in `folder_cache` per path, to pick the oldest of duplicates.
    folder_created: Mutex<HashMap<String, String>>,
}

impl HttpDrive {
    pub fn new(http: Arc<dyn SyncHttp>, token: String) -> Self {
        Self {
            http,
            token,
            folder_cache: Mutex::new(HashMap::new()),
            folder_created: Mutex::new(HashMap::new()),
        }
    }

    fn auth_header(&self) -> (String, String) {
        ("Authorization".to_string(), format!("Bearer {}", self.token))
    }

    /// Sends a request; a request that never got an answer is marked as a connection problem
    /// (the engine stops the pass after a few of those in a row).
    fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
        self.http.send(req).map_err(|e| format!("{NETWORK_ERROR_PREFIX}{e}"))
    }

    /// Folders named `name` directly in `parent_id`, oldest first.
    fn folders_named(&self, parent_id: &str, name: &str) -> Result<Vec<(String, String)>, String> {
        let q = format!(
            "name = '{}' and mimeType = '{}' and '{}' in parents and trashed = false",
            Self::escape_q(name),
            DRIVE_FOLDER_MIME,
            Self::escape_q(parent_id),
        );
        let resp = self.send(HttpRequest {
            method: "GET".to_string(),
            url: build_url(
                DRIVE_FILES_URL,
                &[
                    ("q", q.as_str()),
                    ("orderBy", "createdTime asc"),
                    ("pageSize", "20"),
                    ("fields", "files(id,createdTime)"),
                ],
            ),
            headers: vec![self.auth_header()],
            body: None,
            timeout: META_TIMEOUT,
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive list folder HTTP {}", resp.status));
        }
        let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
        let mut out: Vec<(String, String)> = v["files"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|f| {
                        let id = f["id"].as_str()?.to_string();
                        let created = f["createdTime"].as_str().unwrap_or("").to_string();
                        Some((id, created))
                    })
                    .collect()
            })
            .unwrap_or_default();
        // Oldest first, then by id: every device picks the same one.
        out.sort_by(|a, b| (a.1.as_str(), a.0.as_str()).cmp(&(b.1.as_str(), b.0.as_str())));
        Ok(out)
    }

    /// The `MyTinyLibrary` folder: the oldest one when there are several (two devices that
    /// connected at the same moment can each make one), so every device uses the same folder.
    /// A folder is made only when none exists; if another device made one at the same moment,
    /// ours is put back in the Drive trash (while still empty) and the older one is used.
    fn find_or_create_root(&self, name: &str) -> Result<String, String> {
        let found = self.folders_named("root", name)?;
        if let Some((id, _)) = found.first() {
            if found.len() > 1 {
                applog::warn(
                    "sync",
                    &format!(
                        "{} folders named {name} on Google Drive; using the oldest one. Move notes from the others into it.",
                        found.len()
                    ),
                );
            }
            return Ok(id.clone());
        }
        let created = self.create_folder("root", name)?;
        let again = self.folders_named("root", name).unwrap_or_default();
        match again.first() {
            Some((oldest, _)) if *oldest != created => {
                applog::warn("sync", &format!("another device made the {name} folder at the same time; using that one"));
                if self.folder_is_empty(&created).unwrap_or(false) {
                    if let Err(e) = self.trash_file(&created) {
                        applog::warn("sync", &format!("couldn't remove the extra {name} folder: {e}"));
                    }
                }
                Ok(oldest.clone())
            }
            _ => Ok(created),
        }
    }

    fn folder_is_empty(&self, folder_id: &str) -> Result<bool, String> {
        let q = format!("'{}' in parents and trashed = false", Self::escape_q(folder_id));
        let resp = self.send(HttpRequest {
            method: "GET".to_string(),
            url: build_url(DRIVE_FILES_URL, &[("q", q.as_str()), ("pageSize", "1"), ("fields", "files(id)")]),
            headers: vec![self.auth_header()],
            body: None,
            timeout: META_TIMEOUT,
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive list HTTP {}", resp.status));
        }
        let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
        Ok(v["files"].as_array().map(|a| a.is_empty()).unwrap_or(false))
    }

    /// Fails with `ROOT_FOLDER_GONE` when the folder was deleted or put in the Drive trash.
    fn check_root_folder(&self, root_id: &str) -> Result<(), String> {
        let resp = self.send(HttpRequest {
            method: "GET".to_string(),
            url: build_url(&format!("{DRIVE_FILES_URL}/{root_id}"), &[("fields", "id,trashed")]),
            headers: vec![self.auth_header()],
            body: None,
            timeout: META_TIMEOUT,
        })?;
        if resp.status == 404 {
            return Err(ROOT_FOLDER_GONE.to_string());
        }
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive folder HTTP {}", resp.status));
        }
        let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
        if v["trashed"].as_bool() == Some(true) {
            return Err(ROOT_FOLDER_GONE.to_string());
        }
        Ok(())
    }

    fn create_folder(&self, parent_id: &str, name: &str) -> Result<String, String> {
        let body = serde_json::json!({
            "name": name,
            "mimeType": DRIVE_FOLDER_MIME,
            "parents": [parent_id],
        });
        let create = self.send(HttpRequest {
            method: "POST".to_string(),
            url: build_url(DRIVE_FILES_URL, &[("fields", "id")]),
            headers: vec![
                self.auth_header(),
                ("Content-Type".to_string(), "application/json; charset=UTF-8".to_string()),
            ],
            body: Some(body.to_string().into_bytes()),
            timeout: META_TIMEOUT,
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
        match self.folders_named(parent_id, name)?.into_iter().next() {
            Some((id, _)) => Ok(id),
            None => self.create_folder(parent_id, name),
        }
    }

    /// Records the Drive folder for `rel`. Two devices can make the same subfolder at the same
    /// moment; new files then go into the oldest one (as `find_or_create_child_folder` picks),
    /// and the duplicate is reported so the user can merge them. Files in both are still listed.
    fn remember_folder(&self, rel: &str, id: &str, created: &str) {
        let mut cache = self.folder_cache.lock().unwrap();
        let mut times = self.folder_created.lock().unwrap();
        if let Some(prev_id) = cache.get(rel) {
            if prev_id != id {
                applog::warn(
                    "sync",
                    &format!("two folders named {rel} on Google Drive; new files go into the oldest one. Move files from the other into it."),
                );
                let prev_created = times.get(rel).cloned().unwrap_or_default();
                let newer = (created, id) > (prev_created.as_str(), prev_id.as_str());
                if newer {
                    return;
                }
            }
        }
        cache.insert(rel.to_string(), id.to_string());
        times.insert(rel.to_string(), created.to_string());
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
                ("fields", "nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime,size,createdTime)"),
            ];
            if let Some(pt) = page_token.as_deref() {
                params.push(("pageToken", pt));
            }
            let resp = self.send(HttpRequest {
                method: "GET".to_string(),
                url: build_url(DRIVE_FILES_URL, &params),
                headers: vec![self.auth_header()],
                body: None,
                timeout: META_TIMEOUT,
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
                        let created = item["createdTime"].as_str().unwrap_or("").to_string();
                        self.remember_folder(&rel, id, &created);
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
        self.find_or_create_root(name)
    }

    fn list_tree(&self, root_id: &str) -> Result<Vec<RemoteFile>, String> {
        self.check_root_folder(root_id)?;
        let mut out = Vec::new();
        self.list_folder_recursive(root_id, "", &mut out)?;
        Ok(out)
    }

    fn download_file(&self, file_id: &str) -> Result<Vec<u8>, String> {
        let url = build_url(&format!("{DRIVE_FILES_URL}/{file_id}"), &[("alt", "media")]);
        let resp = self.send(HttpRequest {
            method: "GET".to_string(),
            url,
            headers: vec![self.auth_header()],
            body: None,
            timeout: TRANSFER_TIMEOUT,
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
        let resp = self.send(HttpRequest {
            method,
            url,
            headers: vec![
                self.auth_header(),
                ("Content-Type".to_string(), format!("multipart/related; boundary={boundary}")),
            ],
            body: Some(body),
            timeout: TRANSFER_TIMEOUT,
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
        let resp = self.send(HttpRequest {
            method: "PATCH".to_string(),
            url: format!("{DRIVE_FILES_URL}/{file_id}"),
            headers: vec![
                self.auth_header(),
                ("Content-Type".to_string(), "application/json; charset=UTF-8".to_string()),
            ],
            body: Some(serde_json::json!({ "trashed": true }).to_string().into_bytes()),
            timeout: META_TIMEOUT,
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("drive trash HTTP {}", resp.status));
        }
        Ok(())
    }

    fn check_changes(&self, change_token: Option<&str>) -> Result<(bool, Option<String>), String> {
        let Some(tok) = change_token else {
            let resp = self.send(HttpRequest {
                method: "GET".to_string(),
                url: DRIVE_START_PAGE_TOKEN_URL.to_string(),
                headers: vec![self.auth_header()],
                body: None,
                timeout: META_TIMEOUT,
            })?;
            if !(200..300).contains(&resp.status) {
                return Err(format!("drive startPageToken HTTP {}", resp.status));
            }
            let v: serde_json::Value = serde_json::from_slice(&resp.body).map_err(|e| e.to_string())?;
            return Ok((true, v["startPageToken"].as_str().map(str::to_string)));
        };
        let resp = self.send(HttpRequest {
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
            timeout: META_TIMEOUT,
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

#[cfg(test)]
mod tests {
    use super::*;

    type Answer = Box<dyn Fn(&HttpRequest) -> Result<HttpResponse, String> + Send + Sync>;

    /// Answers requests with a closure and remembers them.
    struct FakeHttp {
        answer: Answer,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl FakeHttp {
        fn new(answer: impl Fn(&HttpRequest) -> Result<HttpResponse, String> + Send + Sync + 'static) -> Arc<Self> {
            Arc::new(Self { answer: Box::new(answer), seen: Mutex::new(Vec::new()) })
        }
        fn seen(&self) -> Vec<HttpRequest> {
            self.seen.lock().unwrap().clone()
        }
    }

    impl SyncHttp for FakeHttp {
        fn send(&self, req: HttpRequest) -> Result<HttpResponse, String> {
            self.seen.lock().unwrap().push(req.clone());
            (self.answer)(&req)
        }
    }

    fn json(status: u16, v: serde_json::Value) -> Result<HttpResponse, String> {
        Ok(HttpResponse { status, body: v.to_string().into_bytes() })
    }

    fn query_of(req: &HttpRequest) -> String {
        let u = url::Url::parse(&req.url).unwrap();
        u.query_pairs().find(|(k, _)| k == "q").map(|(_, v)| v.into_owned()).unwrap_or_default()
    }

    fn tmp_data(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("mtl-drive-test-{tag}-{}-{}", std::process::id(), random_hex(4)));
        fs::create_dir_all(&d).unwrap();
        d
    }

    // L1: two MyTinyLibrary folders: every device picks the oldest, and none is made.
    #[test]
    fn the_oldest_of_several_root_folders_is_used() {
        let http = FakeHttp::new(|req| {
            assert_eq!(req.method, "GET", "no folder may be created");
            json(200, serde_json::json!({ "files": [
                { "id": "newer", "createdTime": "2026-12-28T10:00:01Z" },
                { "id": "older", "createdTime": "2026-12-28T10:00:00Z" },
            ]}))
        });
        let drive = HttpDrive::new(http.clone(), "t".into());
        assert_eq!(drive.find_or_create_root_folder("MyTinyLibrary").unwrap(), "older");
    }

    // L1: a folder made at the same moment as another device's: the older one wins and ours
    // (still empty) goes to the Drive trash.
    #[test]
    fn a_root_folder_made_at_the_same_time_as_another_device_yields_to_the_older_one() {
        let made = std::sync::atomic::AtomicBool::new(false);
        let http = FakeHttp::new(move |req| {
            let q = query_of(req);
            match req.method.as_str() {
                "POST" => {
                    made.store(true, std::sync::atomic::Ordering::SeqCst);
                    json(200, serde_json::json!({ "id": "mine" }))
                }
                "PATCH" => json(200, serde_json::json!({})),
                _ if q.contains("'mine' in parents") => json(200, serde_json::json!({ "files": [] })),
                _ if made.load(std::sync::atomic::Ordering::SeqCst) => json(200, serde_json::json!({ "files": [
                    { "id": "mine", "createdTime": "2026-12-28T10:00:02Z" },
                    { "id": "theirs", "createdTime": "2026-12-28T10:00:01Z" },
                ]})),
                _ => json(200, serde_json::json!({ "files": [] })),
            }
        });
        let drive = HttpDrive::new(http.clone(), "t".into());
        assert_eq!(drive.find_or_create_root_folder("MyTinyLibrary").unwrap(), "theirs");
        let trashed: Vec<_> = http.seen().into_iter().filter(|r| r.method == "PATCH").collect();
        assert_eq!(trashed.len(), 1);
        assert!(trashed[0].url.contains("/mine"));
    }

    // M2: a deleted or trashed root folder is reported as gone (the engine looks again).
    #[test]
    fn a_deleted_or_trashed_root_folder_is_reported_as_gone() {
        let http = FakeHttp::new(|_| json(404, serde_json::json!({})));
        let drive = HttpDrive::new(http, "t".into());
        assert_eq!(drive.list_tree("r").unwrap_err(), ROOT_FOLDER_GONE);

        let http = FakeHttp::new(|_| json(200, serde_json::json!({ "id": "r", "trashed": true })));
        let drive = HttpDrive::new(http, "t".into());
        assert_eq!(drive.list_tree("r").unwrap_err(), ROOT_FOLDER_GONE);
    }

    // M1: lists use the short limit, file transfers the long one; a request with no answer is
    // marked as a connection problem.
    #[test]
    fn requests_carry_time_limits_and_network_failures_are_marked() {
        let http = FakeHttp::new(|req| {
            if req.url.contains("alt=media") {
                Ok(HttpResponse { status: 200, body: b"x".to_vec() })
            } else if req.url.contains("/upload/") {
                json(200, serde_json::json!({ "id": "f", "md5Checksum": "m", "size": "1" }))
            } else {
                json(200, serde_json::json!({ "files": [] }))
            }
        });
        let drive = HttpDrive::new(http.clone(), "t".into());
        drive.download_file("f").unwrap();
        drive.upload_file("r", Some("f"), "a.md", b"x").unwrap();
        drive.find_or_create_child_folder("r", "sub").ok();
        let seen = http.seen();
        assert_eq!(seen[0].timeout, TRANSFER_TIMEOUT);
        assert_eq!(seen[1].timeout, TRANSFER_TIMEOUT);
        assert_eq!(seen[2].timeout, META_TIMEOUT);

        let down = HttpDrive::new(FakeHttp::new(|_| Err("timed out".into())), "t".into());
        assert!(down.download_file("f").unwrap_err().starts_with(NETWORK_ERROR_PREFIX));
    }

    fn connected(data: &Path) {
        save_auth(
            data,
            &SyncAuth {
                refresh_token: "refresh-test-token".into(),
                access_token: None,
                expires_at: None,
                account_email: Some("a@example.com".into()),
                needs_reconnect: false,
            },
        )
        .unwrap();
    }

    fn cfg() -> OAuthConfig {
        OAuthConfig { client_id: "cid".into(), client_secret: None }
    }

    // L2: a revoked or expired sign-in is remembered as "connect again", and Google is not
    // asked again every few minutes.
    #[test]
    fn a_refused_sign_in_is_marked_reconnect_needed() {
        let data = tmp_data("reconnect");
        connected(&data);
        let http = FakeHttp::new(|_| json(400, serde_json::json!({ "error": "invalid_grant" })));
        let err = ensure_access_token(http.as_ref(), &cfg(), &data).unwrap_err();
        assert_eq!(err, RECONNECT_NEEDED);
        assert!(load_auth(&data).unwrap().needs_reconnect);

        let calls = http.seen().len();
        assert_eq!(ensure_access_token(http.as_ref(), &cfg(), &data).unwrap_err(), RECONNECT_NEEDED);
        assert_eq!(http.seen().len(), calls);
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn a_server_error_on_refresh_is_not_a_reconnect() {
        let data = tmp_data("refresh500");
        connected(&data);
        let http = FakeHttp::new(|_| json(503, serde_json::json!({})));
        assert_ne!(ensure_access_token(http.as_ref(), &cfg(), &data).unwrap_err(), RECONNECT_NEEDED);
        assert!(!load_auth(&data).unwrap().needs_reconnect);
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn an_old_sign_in_file_still_loads() {
        let data = tmp_data("oldauth");
        fs::write(
            data.join(SYNC_AUTH_FILE),
            br#"{"refresh_token":"old-refresh-token","access_token":null,"expires_at":null,"account_email":null}"#,
        )
        .unwrap();
        assert!(!load_auth(&data).unwrap().needs_reconnect);
        let _ = fs::remove_dir_all(&data);
    }

    // A subfolder made twice (two devices at once): files in both are listed, and new files go
    // into the oldest one, the same one find_or_create_child_folder would pick.
    #[test]
    fn new_files_go_into_the_oldest_of_two_same_named_subfolders() {
        let http = FakeHttp::new(|req| {
            let q = query_of(req);
            match req.method.as_str() {
                "POST" => json(200, serde_json::json!({
                    "id": "new-file", "md5Checksum": "x", "modifiedTime": "2026-12-28T10:00:00Z", "size": "1"
                })),
                _ if q.contains("'r' in parents") => json(200, serde_json::json!({ "files": [
                    { "id": "m-old", "name": "math", "mimeType": DRIVE_FOLDER_MIME, "createdTime": "2026-12-28T10:00:00Z" },
                    { "id": "m-new", "name": "math", "mimeType": DRIVE_FOLDER_MIME, "createdTime": "2026-12-28T10:00:05Z" },
                ]})),
                _ if q.contains("'m-new' in parents") => json(200, serde_json::json!({ "files": [
                    { "id": "a", "name": "a.md", "md5Checksum": "1", "modifiedTime": "t", "size": "1" },
                ]})),
                _ if q.contains("'m-old' in parents") => json(200, serde_json::json!({ "files": [
                    { "id": "b", "name": "b.md", "md5Checksum": "2", "modifiedTime": "t", "size": "1" },
                ]})),
                _ => json(200, serde_json::json!({ "files": [] })),
            }
        });
        let drive = HttpDrive::new(http.clone(), "t".into());
        let mut listed: Vec<String> = drive.list_tree("r").unwrap().into_iter().map(|f| f.rel_path).collect();
        listed.sort();
        assert_eq!(listed, vec!["math/a.md", "math/b.md"]);

        drive.upload_file("r", None, "math/c.md", b"c").unwrap();
        let post = http.seen().into_iter().find(|r| r.method == "POST").expect("an upload");
        let body = String::from_utf8_lossy(post.body.as_deref().unwrap_or_default()).into_owned();
        assert!(body.contains("m-old"), "uploaded into the oldest folder: {body}");
        assert!(!body.contains("m-new"), "not into the newer duplicate: {body}");
    }
}
