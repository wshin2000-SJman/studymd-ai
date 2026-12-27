//! Official plugins: catalog, download, install into `<data_dir>/plugins/<id>/`, serving.
//!
//! Layout per plugin: `<id>/pkg/` is the unpacked package (swapped as a whole on update and the
//! only folder served); `<id>/config.json` and `<id>/data/` belong to the plugin and survive
//! updates. `installed.json` lists `{id, version, enabled}`.
//!
//! The catalog (`plugins-index.json`) is signed with ed25519: the release also carries
//! `plugins-index.json.sig` (base64 of the 64-byte signature over the exact bytes of the list).
//! The app checks it with the public key built in here before reading the list, and the package
//! must then match the size and SHA-256 the signed list gives. A version lower than the installed
//! one is never installed.

use std::cmp::Ordering;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::atomic_write_bytes;

/// Most files in one package, and most bytes once unpacked.
const MAX_ENTRIES: usize = 2000;
const MAX_UNPACKED_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub(crate) struct LocalText {
    #[serde(default)]
    pub ko: String,
    #[serde(default)]
    pub en: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct CatalogEntry {
    pub id: String,
    pub name: LocalText,
    #[serde(default)]
    pub description: LocalText,
    pub version: String,
    #[serde(default)]
    pub min_app_version: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct WebPart {
    pub entry: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct Manifest {
    pub id: String,
    pub name: LocalText,
    #[serde(default)]
    pub description: LocalText,
    pub version: String,
    #[serde(default)]
    pub min_app_version: String,
    pub kind: String,
    #[serde(default)]
    pub web: Option<WebPart>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct InstalledEntry {
    pub id: String,
    pub version: String,
    pub enabled: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct InstalledFile {
    #[serde(default)]
    plugins: Vec<InstalledEntry>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum PluginError {
    BadId,
    NotFound,
    TooBig,
    Mismatch,
    BadPackage(String),
    BadIndex(String),
    Io(String),
    Network(String),
    NeedsAppUpdate,
    /// The list has no `.sig` next to it.
    Unsigned,
    /// The `.sig` does not match the list and the built-in key.
    BadSignature,
    /// The signed list is too old (a replay) or dated ahead of this computer's clock.
    StaleIndex,
    Downgrade { installed: String, offered: String },
}

impl PluginError {
    pub(crate) fn message(&self) -> String {
        match self {
            PluginError::BadId => crate::tr!("플러그인 이름이 올바르지 않습니다.", "The plugin id is not valid."),
            PluginError::NotFound => crate::tr!("플러그인을 찾을 수 없습니다.", "Plugin not found."),
            PluginError::TooBig => crate::tr!("플러그인 파일이 너무 큽니다.", "The plugin file is too big."),
            PluginError::Mismatch => crate::tr!(
                "받은 파일이 목록과 다릅니다. 내려받는 중에 손상됐을 수 있으니 다시 시도해 주세요.",
                "The downloaded file does not match the list. It may have been damaged on the way; please try again."
            ),
            PluginError::BadPackage(why) => crate::tr!("플러그인 파일이 올바르지 않습니다: {}", "The plugin file is not valid: {}", why),
            PluginError::BadIndex(why) => crate::tr!("플러그인 목록을 읽지 못했습니다: {}", "Could not read the plugin list: {}", why),
            PluginError::Io(why) => crate::tr!("플러그인 파일을 쓰지 못했습니다: {}", "Could not write the plugin files: {}", why),
            PluginError::Network(why) => crate::tr!("GitHub에 접속하지 못했습니다: {}", "Could not reach GitHub: {}", why),
            PluginError::NeedsAppUpdate => crate::tr!("이 플러그인을 쓰려면 앱을 먼저 업데이트하세요.", "Update the app first to use this plugin."),
            PluginError::Unsigned => crate::tr!(
                "플러그인 목록에 서명이 없어 믿을 수 없습니다. 안전을 위해 아무것도 설치하지 않았습니다. 나중에 다시 시도해 주세요.",
                "The plugin list is not signed, so it cannot be trusted. Nothing was installed, to be safe. Please try again later."
            ),
            PluginError::BadSignature => crate::tr!(
                "플러그인 목록의 서명이 맞지 않습니다. 누군가 목록을 바꿨거나 받는 중에 손상됐을 수 있어, 안전을 위해 아무것도 설치하지 않았습니다.",
                "The plugin list's signature does not match. The list may have been changed by someone or damaged on the way, so nothing was installed, to be safe."
            ),
            PluginError::StaleIndex => crate::tr!(
                "플러그인 목록의 날짜가 너무 오래됐거나 앞날로 되어 있어 믿을 수 없습니다. 안전을 위해 아무것도 설치하지 않았습니다. 컴퓨터 시계가 맞는지 확인하고 나중에 다시 시도해 주세요.",
                "The plugin list is too old or dated in the future, so it cannot be trusted. Nothing was installed, to be safe. Check that this computer's clock is right and try again later."
            ),
            PluginError::Downgrade { installed, offered } => crate::tr!(
                "이미 더 새 판({})이 설치되어 있어 옛 판({})으로 바꾸지 않았습니다.",
                "A newer version ({}) is already installed, so it was not replaced with the older {}.",
                installed,
                offered
            ),
        }
    }
}

impl From<std::io::Error> for PluginError {
    fn from(e: std::io::Error) -> Self {
        PluginError::Io(e.to_string())
    }
}

/// Names of fixed routes under /api/plugins/; a plugin with one of these ids could not be reached.
const RESERVED_IDS: [&str; 3] = ["catalog", "install", "files"];

pub(crate) fn id_ok(id: &str) -> bool {
    !RESERVED_IDS.contains(&id)
        && !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[derive(Deserialize)]
struct CatalogFile {
    #[serde(default)]
    plugins: Vec<serde_json::Value>,
}

/// The catalog's entries; entries with a bad id or missing fields are left out.
pub(crate) fn parse_catalog(bytes: &[u8]) -> Result<Vec<CatalogEntry>, PluginError> {
    let file: CatalogFile = serde_json::from_slice(bytes).map_err(|e| PluginError::BadIndex(e.to_string()))?;
    Ok(file
        .plugins
        .into_iter()
        .filter_map(|v| serde_json::from_value::<CatalogEntry>(v).ok())
        .filter(|e| id_ok(&e.id))
        .collect())
}

/// Dotted numeric versions: missing parts count as 0, a non-numeric part as 0.
pub(crate) fn version_cmp(a: &str, b: &str) -> Ordering {
    let parts = |s: &str| -> Vec<u64> { s.trim().split('.').map(|p| p.trim().parse().unwrap_or(0)).collect() };
    let (pa, pb) = (parts(a), parts(b));
    for i in 0..pa.len().max(pb.len()) {
        let o = pa.get(i).copied().unwrap_or(0).cmp(&pb.get(i).copied().unwrap_or(0));
        if o != Ordering::Equal {
            return o;
        }
    }
    Ordering::Equal
}

pub(crate) fn is_compatible(min_app_version: &str) -> bool {
    min_app_version.trim().is_empty() || version_cmp(env!("CARGO_PKG_VERSION"), min_app_version) != Ordering::Less
}

pub(crate) fn check_package(bytes: &[u8], entry: &CatalogEntry) -> Result<(), PluginError> {
    if bytes.len() as u64 != entry.size || !hex_sha256(bytes).eq_ignore_ascii_case(entry.sha256.trim()) {
        return Err(PluginError::Mismatch);
    }
    Ok(())
}

fn nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// A relative path with normal parts only (no `..`, root or drive).
fn relative_inside(p: &str) -> bool {
    let path = Path::new(p);
    !p.is_empty() && !p.contains('\\') && path.components().all(|c| matches!(c, Component::Normal(_)))
}

/// Unpacks `bytes` into `dest` (created), checking every entry path.
fn unpack(bytes: &[u8], dest: &Path) -> Result<(), PluginError> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| PluginError::BadPackage(e.to_string()))?;
    if archive.len() > MAX_ENTRIES {
        return Err(PluginError::BadPackage(format!("more than {MAX_ENTRIES} files")));
    }
    fs::create_dir_all(dest)?;
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| PluginError::BadPackage(e.to_string()))?;
        let raw_name = file.name().map(|n| n.to_string()).map_err(|e| PluginError::BadPackage(e.to_string()))?;
        let Some(rel) = file.enclosed_name() else {
            return Err(PluginError::BadPackage(format!("unsafe path {raw_name}")));
        };
        if !relative_inside(&rel.to_string_lossy().replace('\\', "/")) || raw_name.split(['/', '\\']).any(|part| part == "..") {
            return Err(PluginError::BadPackage(format!("unsafe path {raw_name}")));
        }
        let out = dest.join(&rel);
        if file.is_dir() {
            fs::create_dir_all(&out)?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut buf = Vec::new();
        let room = MAX_UNPACKED_BYTES.saturating_sub(total) + 1;
        file.by_ref().take(room).read_to_end(&mut buf).map_err(|e| PluginError::BadPackage(e.to_string()))?;
        total += buf.len() as u64;
        if total > MAX_UNPACKED_BYTES {
            return Err(PluginError::BadPackage("unpacked size too large".into()));
        }
        fs::write(&out, &buf)?;
    }
    Ok(())
}

/// Removes `.tmp-*` and `.old-*` left by an install that stopped part way.
/// If the app stopped between the two renames, `pkg` is missing: the newest `.old-*` becomes `pkg` again.
fn remove_leftovers(dir: &Path) {
    let pkg = dir.join("pkg");
    if !pkg.exists() {
        let newest_old = fs::read_dir(dir).ok().and_then(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.starts_with(".old-"))
                .max_by_key(|n| n[5..].parse::<u128>().unwrap_or(0))
        });
        if let Some(name) = newest_old {
            let _ = fs::rename(dir.join(name), &pkg);
        }
    }
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with(".tmp-") || name.starts_with(".old-") {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
}

/// At server start: finishes the cleanup of an install or update that stopped part way, for every
/// plugin (A7). An update stopped between its two renames leaves `pkg` missing; the old version
/// comes back instead of the plugin staying "installed" but empty until the next install.
pub(crate) fn recover_unfinished_updates(plugins_dir: &Path) {
    let Ok(rd) = fs::read_dir(plugins_dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if id_ok(&name) && e.file_type().is_ok_and(|t| t.is_dir()) {
            remove_leftovers(&e.path());
        }
    }
}

/// Refuses a version lower than the installed one (the same version is a repair and is fine).
fn refuse_downgrade(plugins_dir: &Path, id: &str, offered: &str) -> Result<(), PluginError> {
    // The list and the package on disk both say what is installed; the higher one counts, so a
    // lost or broken installed.json doesn't open the door to an older version.
    let listed = read_installed(plugins_dir).into_iter().find(|e| e.id == id).map(|e| e.version);
    let on_disk = read_manifest(plugins_dir, id).map(|m| m.version);
    let installed = match (listed, on_disk) {
        (Some(a), Some(b)) => Some(if version_cmp(&a, &b) == Ordering::Less { b } else { a }),
        (a, b) => a.or(b),
    };
    match installed {
        Some(v) if version_cmp(offered, &v) == Ordering::Less => {
            Err(PluginError::Downgrade { installed: v, offered: offered.to_string() })
        }
        _ => Ok(()),
    }
}

/// The catalog's version must not be lower than the installed one.
pub(crate) fn check_not_downgrade(plugins_dir: &Path, entry: &CatalogEntry) -> Result<(), PluginError> {
    refuse_downgrade(plugins_dir, &entry.id, &entry.version)
}

/// Installs or updates `entry.id` from a package already checked with `check_package`.
/// Only `<id>/pkg` is replaced; on any failure the installed version stays as it was.
pub(crate) fn install_package(plugins_dir: &Path, entry: &CatalogEntry, bytes: &[u8]) -> Result<Manifest, PluginError> {
    if !id_ok(&entry.id) {
        return Err(PluginError::BadId);
    }
    let dir = plugins_dir.join(&entry.id);
    fs::create_dir_all(&dir)?;
    remove_leftovers(&dir);
    let tmp = dir.join(format!(".tmp-{}", nanos()));
    let manifest = match unpack(bytes, &tmp)
        .and_then(|_| check_manifest(&tmp, &entry.id))
        .and_then(|m| refuse_downgrade(plugins_dir, &entry.id, &m.version).map(|_| m))
    {
        Ok(m) => m,
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp);
            return Err(e);
        }
    };

    let pkg = dir.join("pkg");
    let old = dir.join(format!(".old-{}", nanos()));
    let had_old = pkg.exists();
    if had_old {
        if let Err(e) = fs::rename(&pkg, &old) {
            let _ = fs::remove_dir_all(&tmp);
            return Err(e.into());
        }
    }
    if let Err(e) = fs::rename(&tmp, &pkg) {
        if had_old {
            let _ = fs::rename(&old, &pkg);
        }
        let _ = fs::remove_dir_all(&tmp);
        return Err(e.into());
    }
    if had_old {
        let _ = fs::remove_dir_all(&old);
    }

    let mut list = read_installed(plugins_dir);
    match list.iter_mut().find(|e| e.id == entry.id) {
        Some(e) => e.version = manifest.version.clone(),
        None => list.push(InstalledEntry { id: entry.id.clone(), version: manifest.version.clone(), enabled: true }),
    }
    write_installed(plugins_dir, &list)?;
    Ok(manifest)
}

fn check_manifest(pkg: &Path, id: &str) -> Result<Manifest, PluginError> {
    let raw = fs::read(pkg.join("manifest.json")).map_err(|_| PluginError::BadPackage("manifest.json missing".into()))?;
    let m: Manifest = serde_json::from_slice(&raw).map_err(|e| PluginError::BadPackage(e.to_string()))?;
    if m.id != id {
        return Err(PluginError::BadPackage(format!("manifest id {} is not {id}", m.id)));
    }
    if m.kind != "web" {
        return Err(PluginError::BadPackage(format!("unsupported kind {}", m.kind)));
    }
    match &m.web {
        Some(w) if relative_inside(&w.entry) && pkg.join(&w.entry).is_file() => Ok(m),
        _ => Err(PluginError::BadPackage("web.entry missing".into())),
    }
}

pub(crate) fn read_installed(plugins_dir: &Path) -> Vec<InstalledEntry> {
    fs::read(plugins_dir.join("installed.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<InstalledFile>(&raw).ok())
        .map(|f| f.plugins.into_iter().filter(|e| id_ok(&e.id)).collect())
        .unwrap_or_default()
}

pub(crate) fn write_installed(plugins_dir: &Path, list: &[InstalledEntry]) -> std::io::Result<()> {
    fs::create_dir_all(plugins_dir)?;
    let body = serde_json::to_vec_pretty(&InstalledFile { plugins: list.to_vec() }).map_err(std::io::Error::other)?;
    atomic_write_bytes(&plugins_dir.join("installed.json"), &body, false)
}

pub(crate) fn set_enabled(plugins_dir: &Path, id: &str, enabled: bool) -> Result<(), PluginError> {
    if !id_ok(id) {
        return Err(PluginError::BadId);
    }
    let mut list = read_installed(plugins_dir);
    let e = list.iter_mut().find(|e| e.id == id).ok_or(PluginError::NotFound)?;
    e.enabled = enabled;
    write_installed(plugins_dir, &list)?;
    Ok(())
}

pub(crate) fn remove_plugin(plugins_dir: &Path, id: &str) -> Result<(), PluginError> {
    if !id_ok(id) {
        return Err(PluginError::BadId);
    }
    let mut list = read_installed(plugins_dir);
    let before = list.len();
    list.retain(|e| e.id != id);
    if list.len() == before {
        return Err(PluginError::NotFound);
    }
    // The folder goes first: if it cannot be deleted, the entry stays and the user can try again.
    let dir = plugins_dir.join(id);
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    write_installed(plugins_dir, &list)?;
    Ok(())
}

/// True when the plugin is installed and switched on.
pub(crate) fn is_enabled(plugins_dir: &Path, id: &str) -> bool {
    id_ok(id) && read_installed(plugins_dir).iter().any(|e| e.id == id && e.enabled)
}

pub(crate) fn read_manifest(plugins_dir: &Path, id: &str) -> Option<Manifest> {
    if !id_ok(id) {
        return None;
    }
    let raw = fs::read(plugins_dir.join(id).join("pkg").join("manifest.json")).ok()?;
    serde_json::from_slice(&raw).ok()
}

// ---------------------------------------------------------------------------
// Network and HTTP handlers
// ---------------------------------------------------------------------------

pub(crate) const INDEX_URL: &str =
    "https://github.com/wshin2000-SJman/studymd-ai/releases/download/plugins-index/plugins-index.json";
const MAX_INDEX_BYTES: u64 = 1024 * 1024;
const MAX_PACKAGE_BYTES: u64 = 60 * 1024 * 1024;
const MAX_CONFIG_BYTES: usize = 64 * 1024;

/// Raw 32-byte ed25519 public key (base64) whose private half signs `plugins-index.json`.
/// The private key is a GitHub Actions secret (`PLUGIN_INDEX_SIGNING_KEY`).
pub(crate) const INDEX_PUBLIC_KEY_B64: &str = "zdH+O29kW0zF3DPnjjYKxec630n7P6OmRvJGMZ82aX0=";

/// The built-in key, unless both the test index URL and a test key are given (debug builds only
/// pass them in, see `index_public_key`).
pub(crate) fn public_key_from(test_url: Option<&str>, test_key: Option<&str>) -> Vec<u8> {
    let builtin = || crate::audio::b64_decode(INDEX_PUBLIC_KEY_B64).unwrap_or_default();
    match (test_url.map(str::trim), test_key.map(str::trim)) {
        (Some(u), Some(k)) if !u.is_empty() && !k.is_empty() => crate::audio::b64_decode(k).unwrap_or_default(),
        _ => builtin(),
    }
}

/// Debug builds only: `MTL_PLUGIN_INDEX_PUBKEY` (with `MTL_PLUGIN_INDEX_URL`) is a test key.
fn index_public_key() -> Vec<u8> {
    #[cfg(debug_assertions)]
    {
        let url = std::env::var("MTL_PLUGIN_INDEX_URL").ok();
        let key = std::env::var("MTL_PLUGIN_INDEX_PUBKEY").ok();
        public_key_from(url.as_deref(), key.as_deref())
    }
    #[cfg(not(debug_assertions))]
    public_key_from(None, None)
}

/// Checks `sig_file` (base64 of a 64-byte ed25519 signature) over the exact bytes of `index`.
pub(crate) fn verify_index(index: &[u8], sig_file: &[u8], public_key: &[u8]) -> Result<(), PluginError> {
    let text = std::str::from_utf8(sig_file).map_err(|_| PluginError::BadSignature)?;
    let sig = crate::audio::b64_decode(text.trim()).filter(|s| s.len() == 64).ok_or(PluginError::BadSignature)?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
        .verify(index, &sig)
        .map_err(|_| PluginError::BadSignature)
}

/// Debug builds only: `MTL_PLUGIN_INDEX_URL` points at a local test index.
fn index_url() -> String {
    #[cfg(debug_assertions)]
    if let Ok(u) = std::env::var("MTL_PLUGIN_INDEX_URL") {
        if !u.trim().is_empty() {
            return u.trim().to_string();
        }
    }
    INDEX_URL.to_string()
}

/// Loopback `http://` is accepted only in debug builds (local test server).
fn allow_loopback_http() -> bool {
    cfg!(debug_assertions)
}

pub(crate) fn download_url_ok(url: &str, allow_loopback_http: bool) -> bool {
    let Ok(u) = url::Url::parse(url) else { return false };
    match u.scheme() {
        "https" => u.host_str().is_some(),
        "http" => allow_loopback_http && matches!(u.host_str(), Some("127.0.0.1") | Some("localhost")),
        _ => false,
    }
}

/// HTTP client for the catalog and packages: follows at most 5 redirects, and only to https.
pub(crate) fn build_client() -> reqwest::Result<reqwest::Client> {
    let allow = allow_loopback_http();
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                attempt.error("too many redirects")
            } else if download_url_ok(attempt.url().as_str(), allow) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .connect_timeout(std::time::Duration::from_secs(10))
        // A stalled read fails here; the whole install download is capped by DOWNLOAD_TIMEOUT.
        .read_timeout(std::time::Duration::from_secs(30))
        .build()
}

/// The list from its HTTP answer: 404 means no plugins yet; otherwise the signature
/// (`None` = no `.sig` file) must check out before the list is read at all.
pub(crate) fn catalog_from_response(
    status: u16,
    bytes: &[u8],
    sig: Option<&[u8]>,
    public_key: &[u8],
) -> Result<Vec<CatalogEntry>, PluginError> {
    if status == 404 {
        return Ok(vec![]);
    }
    if !(200..300).contains(&status) {
        return Err(PluginError::Network(format!("HTTP {status}")));
    }
    verify_index(bytes, sig.ok_or(PluginError::Unsigned)?, public_key)?;
    check_index_fresh(bytes, chrono::Utc::now())?;
    parse_catalog(bytes)
}

/// A signed list older than this is refused, so an old list cannot be served again later (R8).
/// Every plugin release re-signs the list; run "Plugin release" by hand to refresh it otherwise.
const INDEX_MAX_AGE_DAYS: i64 = 180;
/// Clocks differ a little; a list dated further ahead than this is refused.
const INDEX_MAX_AHEAD_HOURS: i64 = 24;

/// Checks the signed list's `generated_at` (RFC 3339, set by scripts/plugins/sign-index.mjs).
/// Lists signed before the field existed have none and are still read, with a warning.
pub(crate) fn check_index_fresh(bytes: &[u8], now: chrono::DateTime<chrono::Utc>) -> Result<(), PluginError> {
    #[derive(Deserialize)]
    struct Dated {
        #[serde(default)]
        generated_at: Option<serde_json::Value>,
    }
    let dated: Dated = serde_json::from_slice(bytes).map_err(|e| PluginError::BadIndex(e.to_string()))?;
    let Some(value) = dated.generated_at else {
        crate::applog::warn("plugins", "the signed plugin list has no generated_at (signed before it was added); read anyway");
        return Ok(());
    };
    let at = value
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .ok_or_else(|| PluginError::BadIndex("generated_at is not an RFC 3339 time".into()))?
        .with_timezone(&chrono::Utc);
    if at > now + chrono::Duration::hours(INDEX_MAX_AHEAD_HOURS) || now - at > chrono::Duration::days(INDEX_MAX_AGE_DAYS) {
        crate::applog::warn("plugins", &format!("refused the plugin list: generated_at {at} is too old or ahead of now {now}"));
        return Err(PluginError::StaleIndex);
    }
    Ok(())
}

const MAX_SIG_BYTES: u64 = 1024;

async fn read_capped(mut resp: reqwest::Response, max: u64) -> Result<Vec<u8>, PluginError> {
    if resp.content_length().is_some_and(|n| n > max) {
        return Err(PluginError::TooBig);
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| PluginError::Network(e.to_string()))? {
        out.extend_from_slice(&chunk);
        if out.len() as u64 > max {
            return Err(PluginError::TooBig);
        }
    }
    Ok(out)
}

async fn download_capped(client: &reqwest::Client, url: &str, max: u64) -> Result<Vec<u8>, PluginError> {
    let resp = client.get(url).send().await.map_err(|e| PluginError::Network(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(PluginError::Network(format!("HTTP {}", resp.status().as_u16())));
    }
    read_capped(resp, max).await
}

/// Most time for fetching the list and the package of one install (60 MB on a slow line fits).
/// A server that trickles bytes would otherwise keep the install going for ever (A8).
const DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

async fn with_overall_timeout<T>(
    work: impl std::future::Future<Output = Result<T, PluginError>>,
    limit: std::time::Duration,
) -> Result<T, PluginError> {
    tokio::time::timeout(limit, work)
        .await
        .unwrap_or_else(|_| Err(PluginError::Network(format!("no answer within {} minutes", limit.as_secs() / 60))))
}

/// The list and its `.sig` are uploaded one after the other, so a read in between sees a new list
/// with the old signature. A bad signature is therefore read once more after a short wait.
const BAD_SIGNATURE_RETRY: std::time::Duration = std::time::Duration::from_secs(2);

async fn retry_bad_signature<T, F, Fut>(mut attempt: F, wait: std::time::Duration) -> Result<T, PluginError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, PluginError>>,
{
    match attempt().await {
        Err(PluginError::BadSignature) => {
            tokio::time::sleep(wait).await;
            attempt().await
        }
        other => other,
    }
}

async fn fetch_catalog(client: &reqwest::Client) -> Result<Vec<CatalogEntry>, PluginError> {
    retry_bad_signature(|| fetch_catalog_once(client), BAD_SIGNATURE_RETRY).await
}

async fn fetch_catalog_once(client: &reqwest::Client) -> Result<Vec<CatalogEntry>, PluginError> {
    let url = index_url();
    if !download_url_ok(&url, allow_loopback_http()) {
        return Err(PluginError::Network(format!("bad index url {url}")));
    }
    let resp = client.get(&url).send().await.map_err(|e| PluginError::Network(e.to_string()))?;
    let status = resp.status().as_u16();
    let bytes = if resp.status().is_success() { read_capped(resp, MAX_INDEX_BYTES).await? } else { Vec::new() };
    let sig = if resp_ok(status) { fetch_sig(client, &format!("{url}.sig")).await? } else { None };
    catalog_from_response(status, &bytes, sig.as_deref(), &index_public_key())
}

fn resp_ok(status: u16) -> bool {
    (200..300).contains(&status)
}

/// The `.sig` next to the list; `None` when the release has none (404).
async fn fetch_sig(client: &reqwest::Client, url: &str) -> Result<Option<Vec<u8>>, PluginError> {
    let resp = client.get(url).send().await.map_err(|e| PluginError::Network(e.to_string()))?;
    match resp.status().as_u16() {
        404 => Ok(None),
        s if resp_ok(s) => Ok(Some(read_capped(resp, MAX_SIG_BYTES).await?)),
        s => Err(PluginError::Network(format!("HTTP {s}"))),
    }
}

use axum::extract::{Path as AxumPath, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use std::sync::Arc;

use crate::server::AppState;

fn plugins_root(state: &AppState) -> PathBuf {
    state.config.data_dir.join("plugins")
}

fn err_resp(e: PluginError) -> Response {
    let status = match e {
        PluginError::BadId
        | PluginError::BadPackage(_)
        | PluginError::Mismatch
        | PluginError::NeedsAppUpdate
        | PluginError::Downgrade { .. } => StatusCode::BAD_REQUEST,
        PluginError::Unsigned | PluginError::BadSignature | PluginError::StaleIndex => StatusCode::BAD_GATEWAY,
        PluginError::NotFound => StatusCode::NOT_FOUND,
        PluginError::TooBig => StatusCode::PAYLOAD_TOO_LARGE,
        PluginError::Network(_) | PluginError::BadIndex(_) => StatusCode::BAD_GATEWAY,
        PluginError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, Json(serde_json::json!({ "detail": e.message() }))).into_response()
}

/// Runs blocking file work off the async threads.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, PluginError> + Send + 'static,
) -> Result<T, PluginError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| PluginError::Io(e.to_string()))?
}

#[derive(Serialize)]
struct ListedPlugin {
    id: String,
    name: LocalText,
    version: String,
    enabled: bool,
    kind: String,
    entry: String,
}

/// Installed plugins whose manifest can be read.
fn listed(dir: &Path) -> Vec<ListedPlugin> {
    read_installed(dir)
        .into_iter()
        .filter_map(|e| {
            let m = read_manifest(dir, &e.id)?;
            Some(ListedPlugin {
                id: e.id,
                name: m.name,
                version: m.version,
                enabled: e.enabled,
                kind: m.kind,
                entry: m.web.map(|w| w.entry).unwrap_or_default(),
            })
        })
        .collect()
}

fn is_installed(dir: &Path, id: &str) -> bool {
    read_installed(dir).iter().any(|e| e.id == id)
}

pub async fn list_plugins(State(state): State<Arc<AppState>>) -> Response {
    let dir = plugins_root(&state);
    match blocking(move || Ok(listed(&dir))).await {
        Ok(list) => Json(serde_json::json!({ "app_version": env!("CARGO_PKG_VERSION"), "plugins": list })).into_response(),
        Err(e) => err_resp(e),
    }
}

pub async fn get_catalog(State(state): State<Arc<AppState>>) -> Response {
    let entries = match fetch_catalog(&state.plugin_client).await {
        Ok(v) => v,
        Err(e) => return err_resp(e),
    };
    let dir = plugins_root(&state);
    let installed = match blocking(move || Ok(read_installed(&dir))).await {
        Ok(v) => v,
        Err(e) => return err_resp(e),
    };
    let plugins: Vec<serde_json::Value> = entries
        .into_iter()
        .map(|c| {
            let inst = installed.iter().find(|i| i.id == c.id).map(|i| i.version.clone());
            let update_available = inst.as_deref().is_some_and(|v| version_cmp(&c.version, v) == Ordering::Greater);
            serde_json::json!({
                "id": c.id,
                "name": c.name,
                "description": c.description,
                "version": c.version,
                "min_app_version": c.min_app_version,
                "installed_version": inst,
                "update_available": update_available,
                "compatible": is_compatible(&c.min_app_version),
            })
        })
        .collect();
    Json(serde_json::json!({ "plugins": plugins })).into_response()
}

#[derive(Deserialize)]
pub struct InstallBody {
    id: String,
}

pub async fn install(State(state): State<Arc<AppState>>, Json(body): Json<InstallBody>) -> Response {
    if !id_ok(&body.id) {
        return err_resp(PluginError::BadId);
    }
    let dir = plugins_root(&state);
    let result = async {
        // The download happens before the plugin lock is taken, with an overall time limit, so a slow
        // server never keeps switching, removing or installing other plugins waiting (A8).
        // install_package checks the version against what is installed again, under the lock.
        let (entry, bytes) = with_overall_timeout(
            async {
                let catalog = fetch_catalog(&state.plugin_client).await?;
                let entry = catalog.into_iter().find(|c| c.id == body.id).ok_or(PluginError::NotFound)?;
                if !is_compatible(&entry.min_app_version) {
                    return Err(PluginError::NeedsAppUpdate);
                }
                {
                    let (dir, entry) = (dir.clone(), entry.clone());
                    blocking(move || check_not_downgrade(&dir, &entry)).await?;
                }
                if !download_url_ok(&entry.url, allow_loopback_http()) {
                    return Err(PluginError::Network(format!("bad package url {}", entry.url)));
                }
                if entry.size > MAX_PACKAGE_BYTES {
                    return Err(PluginError::TooBig);
                }
                let bytes = download_capped(&state.plugin_client, &entry.url, MAX_PACKAGE_BYTES).await?;
                Ok((entry, bytes))
            },
            DOWNLOAD_TIMEOUT,
        )
        .await?;
        let _guard = state.plugin_lock.lock().await;
        let id = entry.id.clone();
        let dir = dir.clone();
        blocking(move || {
            check_package(&bytes, &entry)?;
            install_package(&dir, &entry, &bytes)?;
            listed(&dir).into_iter().find(|p| p.id == id).ok_or(PluginError::NotFound)
        })
        .await
    }
    .await;
    match result {
        Ok(p) => Json(p).into_response(),
        Err(e) => err_resp(e),
    }
}

#[derive(Deserialize)]
pub struct EnabledBody {
    enabled: bool,
}

pub async fn set_enabled_route(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<EnabledBody>,
) -> Response {
    let _guard = state.plugin_lock.lock().await;
    let dir = plugins_root(&state);
    match blocking(move || set_enabled(&dir, &id, body.enabled)).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => err_resp(e),
    }
}

pub async fn remove_route(State(state): State<Arc<AppState>>, AxumPath(id): AxumPath<String>) -> Response {
    let _guard = state.plugin_lock.lock().await;
    let dir = plugins_root(&state);
    match blocking(move || remove_plugin(&dir, &id)).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => err_resp(e),
    }
}

pub async fn get_config(State(state): State<Arc<AppState>>, AxumPath(id): AxumPath<String>) -> Response {
    let dir = plugins_root(&state);
    let result = blocking(move || {
        if !id_ok(&id) {
            return Err(PluginError::BadId);
        }
        if !is_installed(&dir, &id) {
            return Err(PluginError::NotFound);
        }
        Ok(fs::read(dir.join(&id).join("config.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
            .unwrap_or(serde_json::Value::Null))
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(e) => err_resp(e),
    }
}

pub async fn put_config(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: axum::body::Bytes,
) -> Response {
    if body.len() > MAX_CONFIG_BYTES {
        return err_resp(PluginError::TooBig);
    }
    if serde_json::from_slice::<serde_json::Value>(&body).is_err() {
        return err_resp(PluginError::BadPackage("config is not JSON".into()));
    }
    let dir = plugins_root(&state);
    let result = blocking(move || {
        if !id_ok(&id) {
            return Err(PluginError::BadId);
        }
        if !is_installed(&dir, &id) {
            return Err(PluginError::NotFound);
        }
        atomic_write_bytes(&dir.join(&id).join("config.json"), &body, false)?;
        Ok(())
    })
    .await;
    match result {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => err_resp(e),
    }
}

/// A file of an installed, enabled plugin, from `<id>/pkg/` only.
pub async fn serve_file(
    State(state): State<Arc<AppState>>,
    AxumPath((id, rel)): AxumPath<(String, String)>,
) -> Response {
    let dir = plugins_root(&state);
    let found = blocking(move || {
        if !id_ok(&id) || !relative_inside(&rel) {
            return Err(PluginError::NotFound);
        }
        if !read_installed(&dir).iter().any(|e| e.id == id && e.enabled) {
            return Err(PluginError::NotFound);
        }
        let pkg = fs::canonicalize(dir.join(&id).join("pkg")).map_err(|_| PluginError::NotFound)?;
        let target = fs::canonicalize(pkg.join(&rel)).map_err(|_| PluginError::NotFound)?;
        if !target.starts_with(&pkg) || !target.is_file() {
            return Err(PluginError::NotFound);
        }
        let bytes = fs::read(&target).map_err(|_| PluginError::NotFound)?;
        Ok((bytes, rel))
    })
    .await;
    match found {
        Ok((bytes, rel)) => (
            [
                (header::CONTENT_TYPE, crate::server::content_type_for(&rel)),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => err_resp(PluginError::NotFound),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write;

    pub(crate) fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mtl-plugins-{tag}-{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A zip with the given (name, content) files.
    pub(crate) fn make_zip(files: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, body) in files {
            w.start_file(*name, opts).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    pub(crate) fn manifest_json(id: &str, version: &str) -> String {
        format!(
            r#"{{"id":"{id}","name":{{"ko":"안녕","en":"Hello"}},"version":"{version}","min_app_version":"1.0.0","kind":"web","web":{{"entry":"web/index.js"}}}}"#
        )
    }

    /// A catalog entry that matches `bytes`.
    pub(crate) fn entry_for(id: &str, version: &str, bytes: &[u8]) -> CatalogEntry {
        CatalogEntry {
            id: id.into(),
            name: LocalText { ko: "안녕".into(), en: "Hello".into() },
            description: LocalText::default(),
            version: version.into(),
            min_app_version: "1.0.0".into(),
            url: "https://example.invalid/x.zip".into(),
            size: bytes.len() as u64,
            sha256: hex_sha256(bytes),
        }
    }

    pub(crate) fn good_package(id: &str, version: &str) -> Vec<u8> {
        make_zip(&[("manifest.json", &manifest_json(id, version)), ("web/index.js", "export function activate() {}")])
    }

    /// A throwaway key pair made for the tests (the real private key is never needed).
    pub(crate) fn test_key() -> ring::signature::Ed25519KeyPair {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = ring::signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        ring::signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap()
    }

    /// The `.sig` file for `index`: base64 of the 64-byte signature, with a trailing newline.
    pub(crate) fn sig_file(key: &ring::signature::Ed25519KeyPair, index: &[u8]) -> Vec<u8> {
        format!("{}\n", crate::audio::b64_encode(key.sign(index).as_ref())).into_bytes()
    }

    fn public(key: &ring::signature::Ed25519KeyPair) -> Vec<u8> {
        use ring::signature::KeyPair;
        key.public_key().as_ref().to_vec()
    }

    #[test]
    fn catalog_404_is_empty() {
        let key = test_key();
        let pk = public(&key);
        assert_eq!(catalog_from_response(404, b"", None, &pk), Ok(vec![]));
        assert!(matches!(catalog_from_response(500, b"", None, &pk), Err(PluginError::Network(_))));
        let nope = b"nope";
        assert!(matches!(
            catalog_from_response(200, nope, Some(&sig_file(&key, nope)), &pk),
            Err(PluginError::BadIndex(_))
        ));
        let ok = br#"{"plugins":[{"id":"a","name":{"ko":"a","en":"a"},"version":"1","url":"https://x","size":1,"sha256":"00"}]}"#;
        assert_eq!(catalog_from_response(200, ok, Some(&sig_file(&key, ok)), &pk).unwrap().len(), 1);
    }

    #[test]
    fn built_in_public_key_is_32_bytes() {
        assert_eq!(crate::audio::b64_decode(INDEX_PUBLIC_KEY_B64).unwrap().len(), 32);
    }

    #[test]
    fn unsigned_index_is_refused() {
        let pk = public(&test_key());
        let ok = br#"{"plugins":[]}"#;
        assert_eq!(catalog_from_response(200, ok, None, &pk), Err(PluginError::Unsigned));
    }

    #[test]
    fn bad_signature_is_refused() {
        let key = test_key();
        let pk = public(&key);
        let ok = br#"{"plugins":[{"id":"a","name":{"ko":"a","en":"a"},"version":"1","url":"https://x","size":1,"sha256":"00"}]}"#;
        // Signed by another key.
        let other = sig_file(&test_key(), ok);
        assert_eq!(catalog_from_response(200, ok, Some(&other), &pk), Err(PluginError::BadSignature));
        // One byte of the list changed after signing (the size, say).
        let sig = sig_file(&key, ok);
        let changed = String::from_utf8(ok.to_vec()).unwrap().replace("\"size\":1", "\"size\":2");
        assert_eq!(catalog_from_response(200, changed.as_bytes(), Some(&sig), &pk), Err(PluginError::BadSignature));
        // Not base64, too short, empty.
        for junk in [&b"%%%"[..], b"AAAA", b"", b"\n"] {
            assert_eq!(catalog_from_response(200, ok, Some(junk), &pk), Err(PluginError::BadSignature), "{junk:?}");
        }
        // A key of the wrong length never verifies.
        assert_eq!(catalog_from_response(200, ok, Some(&sig), &pk[..31]), Err(PluginError::BadSignature));
        // The built-in key does not accept the test key's signature.
        let builtin = crate::audio::b64_decode(INDEX_PUBLIC_KEY_B64).unwrap();
        assert_eq!(catalog_from_response(200, ok, Some(&sig), &builtin), Err(PluginError::BadSignature));
    }

    #[test]
    fn signature_messages_are_clear() {
        assert!(PluginError::Unsigned.message().contains("서명") || PluginError::Unsigned.message().contains("signed"));
        assert!(PluginError::BadSignature.message().contains("서명") || PluginError::BadSignature.message().contains("signature"));
        let d = PluginError::Downgrade { installed: "0.2.0".into(), offered: "0.1.0".into() }.message();
        assert!(d.contains("0.2.0") && d.contains("0.1.0"), "{d}");
    }

    #[test]
    fn downgrade_is_refused_same_version_is_fine() {
        let root = temp_root("downgrade");
        let v2 = good_package("hello", "0.2.0");
        install_package(&root, &entry_for("hello", "0.2.0", &v2), &v2).unwrap();
        let v1 = good_package("hello", "0.1.0");
        assert_eq!(
            install_package(&root, &entry_for("hello", "0.1.0", &v1), &v1),
            Err(PluginError::Downgrade { installed: "0.2.0".into(), offered: "0.1.0".into() })
        );
        assert_eq!(read_installed(&root)[0].version, "0.2.0");
        assert!(read_manifest(&root, "hello").unwrap().version == "0.2.0");
        // The same version again is a repair, not a downgrade.
        install_package(&root, &entry_for("hello", "0.2.0", &v2), &v2).unwrap();
        // A catalog entry lower than what is installed is refused before downloading.
        assert!(matches!(check_not_downgrade(&root, &entry_for("hello", "0.1.9", &v1)), Err(PluginError::Downgrade { .. })));
        assert_eq!(check_not_downgrade(&root, &entry_for("hello", "0.2.0", &v2)), Ok(()));
        assert_eq!(check_not_downgrade(&root, &entry_for("other", "0.0.1", &v2)), Ok(()));
        // Review M-6: a lost installed.json still knows the version from the package on disk.
        fs::remove_file(root.join("installed.json")).unwrap();
        assert!(matches!(check_not_downgrade(&root, &entry_for("hello", "0.1.9", &v1)), Err(PluginError::Downgrade { .. })));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn debug_key_needs_the_debug_url_too() {
        let builtin = crate::audio::b64_decode(INDEX_PUBLIC_KEY_B64).unwrap();
        assert_eq!(public_key_from(None, Some("AAAA")), builtin);
        let k = crate::audio::b64_encode(&[7u8; 32]);
        assert_eq!(public_key_from(Some("http://127.0.0.1:9/i.json"), Some(&k)), vec![7u8; 32]);
        assert_eq!(public_key_from(Some("http://127.0.0.1:9/i.json"), None), builtin);
        assert_eq!(public_key_from(Some("http://127.0.0.1:9/i.json"), Some("  ")), builtin);
    }

    #[test]
    fn download_url_rules() {
        assert!(download_url_ok("https://x/a.zip", false));
        assert!(!download_url_ok("http://x/a.zip", false));
        assert!(!download_url_ok("http://127.0.0.1:9/x", false));
        assert!(download_url_ok("http://127.0.0.1:9/x", true));
        assert!(download_url_ok("http://localhost:9/x", true));
        assert!(!download_url_ok("http://example.com/x", true));
        assert!(!download_url_ok("file:///x", true));
        assert!(!download_url_ok("not a url", true));
    }

    #[test]
    fn parse_catalog_drops_bad_ids() {
        let json = r#"{"plugins":[
            {"id":"Bad/..","name":{"ko":"a","en":"a"},"version":"1","url":"https://x","size":1,"sha256":"00"},
            {"id":"ok-1","name":{"ko":"b","en":"b"},"version":"1","url":"https://x","size":1,"sha256":"00"}
        ]}"#;
        let list = parse_catalog(json.as_bytes()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "ok-1");
    }

    #[test]
    fn version_compare() {
        assert_eq!(version_cmp("1.10.0", "1.9.0"), Ordering::Greater);
        assert_eq!(version_cmp("1.0.4", "1.0.4"), Ordering::Equal);
        assert_eq!(version_cmp("1.0", "1.0.1"), Ordering::Less);
        assert!(is_compatible("1.0.0"));
        assert!(is_compatible(""));
        assert!(!is_compatible("999.0.0"));
    }

    #[test]
    fn check_package_size_and_hash() {
        let bytes = good_package("p", "0.1.0");
        let entry = entry_for("p", "0.1.0", &bytes);
        assert_eq!(check_package(&bytes, &entry), Ok(()));
        let mut changed = bytes.clone();
        changed[10] ^= 1;
        assert_eq!(check_package(&changed, &entry), Err(PluginError::Mismatch));
        let wrong_size = CatalogEntry { size: entry.size + 1, ..entry.clone() };
        assert_eq!(check_package(&bytes, &wrong_size), Err(PluginError::Mismatch));
    }

    #[test]
    fn install_extracts_and_records() {
        let root = temp_root("install");
        let bytes = good_package("hello", "0.1.0");
        let m = install_package(&root, &entry_for("hello", "0.1.0", &bytes), &bytes).unwrap();
        assert_eq!(m.version, "0.1.0");
        assert!(root.join("hello/pkg/web/index.js").is_file());
        assert!(root.join("hello/pkg/manifest.json").is_file());
        assert_eq!(
            read_installed(&root),
            vec![InstalledEntry { id: "hello".into(), version: "0.1.0".into(), enabled: true }]
        );
        assert_eq!(read_manifest(&root, "hello").unwrap().id, "hello");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_rejects_zip_slip() {
        let root = temp_root("slip");
        let bytes = make_zip(&[("manifest.json", &manifest_json("hello", "0.1.0")), ("../evil.js", "x")]);
        let r = install_package(&root, &entry_for("hello", "0.1.0", &bytes), &bytes);
        assert!(matches!(r, Err(PluginError::BadPackage(_))));
        assert!(!root.join("evil.js").exists());
        assert!(!root.join("hello/evil.js").exists());
        assert!(!root.join("hello/pkg").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_rejects_manifest_id_mismatch() {
        let root = temp_root("idmismatch");
        let bytes = good_package("other", "0.1.0");
        let r = install_package(&root, &entry_for("hello", "0.1.0", &bytes), &bytes);
        assert!(matches!(r, Err(PluginError::BadPackage(_))));
        assert!(read_installed(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .filter(|n| n.starts_with(".tmp-") || n.starts_with(".old-"))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn failed_update_keeps_old_version() {
        let root = temp_root("failupdate");
        let v1 = good_package("hello", "0.1.0");
        install_package(&root, &entry_for("hello", "0.1.0", &v1), &v1).unwrap();
        set_enabled(&root, "hello", false).unwrap();
        let broken = make_zip(&[("web/index.js", "no manifest")]);
        assert!(install_package(&root, &entry_for("hello", "0.2.0", &broken), &broken).is_err());
        assert_eq!(read_manifest(&root, "hello").unwrap().version, "0.1.0");
        assert_eq!(
            read_installed(&root),
            vec![InstalledEntry { id: "hello".into(), version: "0.1.0".into(), enabled: false }]
        );
        assert!(leftovers(&root.join("hello")).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn update_keeps_enabled_flag_and_config() {
        let root = temp_root("update");
        let v1 = good_package("hello", "0.1.0");
        install_package(&root, &entry_for("hello", "0.1.0", &v1), &v1).unwrap();
        set_enabled(&root, "hello", false).unwrap();
        fs::write(root.join("hello/config.json"), r#"{"k":1}"#).unwrap();
        fs::create_dir_all(root.join("hello/data")).unwrap();
        fs::write(root.join("hello/data/x"), "keep").unwrap();
        let v2 = good_package("hello", "0.2.0");
        install_package(&root, &entry_for("hello", "0.2.0", &v2), &v2).unwrap();
        assert_eq!(
            read_installed(&root),
            vec![InstalledEntry { id: "hello".into(), version: "0.2.0".into(), enabled: false }]
        );
        assert_eq!(read_manifest(&root, "hello").unwrap().version, "0.2.0");
        assert_eq!(fs::read_to_string(root.join("hello/config.json")).unwrap(), r#"{"k":1}"#);
        assert_eq!(fs::read_to_string(root.join("hello/data/x")).unwrap(), "keep");
        assert!(leftovers(&root.join("hello")).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_deletes_dir_and_entry() {
        let root = temp_root("remove");
        let v1 = good_package("hello", "0.1.0");
        install_package(&root, &entry_for("hello", "0.1.0", &v1), &v1).unwrap();
        remove_plugin(&root, "hello").unwrap();
        assert!(!root.join("hello").exists());
        assert!(read_installed(&root).is_empty());
        assert_eq!(remove_plugin(&root, "hello"), Err(PluginError::NotFound));
        assert_eq!(remove_plugin(&root, "../x"), Err(PluginError::BadId));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn route_names_are_not_ids() {
        for id in ["catalog", "install", "files"] {
            assert!(!id_ok(id), "{id}");
        }
        assert!(id_ok("catalogs"));
        assert!(id_ok("my-files"));
    }

    #[test]
    fn bad_index_is_not_a_bad_package() {
        let key = test_key();
        let html = b"<html>";
        assert!(matches!(catalog_from_response(200, html, Some(&sig_file(&key, html)), &public(&key)), Err(PluginError::BadIndex(_))));
        assert!(matches!(parse_catalog(b"nope"), Err(PluginError::BadIndex(_))));
    }

    #[test]
    fn double_dots_inside_a_name_are_fine() {
        let root = temp_root("dotdot");
        let ok = make_zip(&[("manifest.json", &manifest_json("hello", "0.1.0")), ("web/index.js", "x"), ("web/chunk..js", "y")]);
        install_package(&root, &entry_for("hello", "0.1.0", &ok), &ok).unwrap();
        assert!(root.join("hello/pkg/web/chunk..js").is_file());
        let bad = make_zip(&[("manifest.json", &manifest_json("hello", "0.2.0")), ("web/index.js", "x"), ("web/../up.js", "y")]);
        assert!(matches!(install_package(&root, &entry_for("hello", "0.2.0", &bad), &bad), Err(PluginError::BadPackage(_))));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn crash_between_renames_is_recovered() {
        let root = temp_root("crash");
        let v1 = good_package("hello", "0.1.0");
        install_package(&root, &entry_for("hello", "0.1.0", &v1), &v1).unwrap();
        // The app stopped after pkg -> .old-* and before .tmp-* -> pkg.
        fs::rename(root.join("hello/pkg"), root.join("hello/.old-1")).unwrap();
        let broken = make_zip(&[("web/index.js", "no manifest")]);
        assert!(install_package(&root, &entry_for("hello", "0.2.0", &broken), &broken).is_err());
        assert_eq!(read_manifest(&root, "hello").unwrap().version, "0.1.0");
        assert!(leftovers(&root.join("hello")).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn old_or_future_index_is_refused() {
        // R8: a signed list carries `generated_at`; a replayed old list or one dated ahead is refused.
        let now = chrono::DateTime::parse_from_rfc3339("2027-06-01T00:00:00Z").unwrap().with_timezone(&chrono::Utc);
        let at = |t: &str| format!(r#"{{"generated_at":"{t}","plugins":[]}}"#).into_bytes();
        assert_eq!(check_index_fresh(&at("2027-05-31T12:00:00Z"), now), Ok(()));
        assert_eq!(check_index_fresh(&at("2026-12-04T00:00:00Z"), now), Ok(()), "179 days");
        assert_eq!(check_index_fresh(&at("2027-06-01T23:00:00Z"), now), Ok(()), "clock a little behind");
        assert_eq!(check_index_fresh(&at("2026-12-02T00:00:00Z"), now), Err(PluginError::StaleIndex), "181 days");
        assert_eq!(check_index_fresh(&at("2027-06-02T01:00:00Z"), now), Err(PluginError::StaleIndex), "25 hours ahead");
        assert!(matches!(check_index_fresh(&at("yesterday"), now), Err(PluginError::BadIndex(_))));
        assert!(matches!(check_index_fresh(br#"{"generated_at":5,"plugins":[]}"#, now), Err(PluginError::BadIndex(_))));
        // The list published before this field existed has none: still read (with a warning).
        assert_eq!(check_index_fresh(br#"{"plugins":[]}"#, now), Ok(()));
        // Signed and fresh goes through catalog_from_response.
        let key = test_key();
        let fresh = format!(r#"{{"generated_at":"{}","plugins":[]}}"#, chrono::Utc::now().to_rfc3339()).into_bytes();
        assert_eq!(catalog_from_response(200, &fresh, Some(&sig_file(&key, &fresh)), &public(&key)), Ok(vec![]));
        let stale = at("2020-01-01T00:00:00Z");
        assert_eq!(
            catalog_from_response(200, &stale, Some(&sig_file(&key, &stale)), &public(&key)),
            Err(PluginError::StaleIndex)
        );
        assert!(PluginError::StaleIndex.message().len() > 10);
    }

    #[test]
    fn half_done_update_is_rolled_back_at_start() {
        // A7: the app stopped between pkg -> .old-* and .tmp-* -> pkg. Without a new install the
        // plugin would stay "installed" but empty; the start of the server puts the old one back.
        let root = temp_root("startrecover");
        let v1 = good_package("hello", "0.1.0");
        install_package(&root, &entry_for("hello", "0.1.0", &v1), &v1).unwrap();
        fs::rename(root.join("hello/pkg"), root.join("hello/.old-5")).unwrap();
        fs::create_dir_all(root.join("hello/.tmp-6/web")).unwrap();
        fs::write(root.join("hello/.tmp-6/web/index.js"), "half unpacked").unwrap();
        // Another plugin that is fine, a stray file and a folder with a bad id are left alone.
        let v2 = good_package("other", "1.0.0");
        install_package(&root, &entry_for("other", "1.0.0", &v2), &v2).unwrap();
        fs::write(root.join("notes.txt"), "x").unwrap();
        fs::create_dir_all(root.join("Bad Id/.old-1")).unwrap();
        assert!(read_manifest(&root, "hello").is_none());

        recover_unfinished_updates(&root);

        assert_eq!(read_manifest(&root, "hello").unwrap().version, "0.1.0");
        assert!(leftovers(&root.join("hello")).is_empty());
        assert_eq!(read_manifest(&root, "other").unwrap().version, "1.0.0");
        assert!(root.join("notes.txt").is_file());
        assert!(root.join("Bad Id/.old-1").is_dir());
        // No plugins folder yet: nothing happens.
        recover_unfinished_updates(&root.join("missing"));
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_download_that_never_ends_times_out() {
        // A8: a server that trickles bytes forever must not hold the install for ever.
        let never = std::future::pending::<Result<Vec<u8>, PluginError>>();
        let got = with_overall_timeout(never, std::time::Duration::from_millis(20)).await;
        assert!(matches!(got, Err(PluginError::Network(_))), "{got:?}");
        let quick = async { Ok(vec![1u8]) };
        assert_eq!(with_overall_timeout(quick, std::time::Duration::from_secs(5)).await, Ok(vec![1u8]));
        assert!(DOWNLOAD_TIMEOUT >= std::time::Duration::from_secs(60) && DOWNLOAD_TIMEOUT <= std::time::Duration::from_secs(30 * 60));
    }

    #[test]
    fn remove_keeps_entry_when_folder_delete_fails() {
        let root = temp_root("removefail");
        write_installed(&root, &[InstalledEntry { id: "hello".into(), version: "0.1.0".into(), enabled: true }]).unwrap();
        // A file where the folder should be: remove_dir_all fails on it.
        fs::write(root.join("hello"), "not a folder").unwrap();
        assert!(matches!(remove_plugin(&root, "hello"), Err(PluginError::Io(_))));
        assert_eq!(read_installed(&root).len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_bad_signature_is_read_once_more() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = AtomicUsize::new(0);
        let got = retry_bad_signature(
            || async {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 { Err(PluginError::BadSignature) } else { Ok(7) }
            },
            std::time::Duration::from_millis(1),
        )
        .await;
        assert_eq!(got, Ok(7));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // Still bad the second time: the error stands. Other errors are not retried.
        let calls = AtomicUsize::new(0);
        let got: Result<u8, _> = retry_bad_signature(
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(PluginError::BadSignature)
            },
            std::time::Duration::from_millis(1),
        )
        .await;
        assert_eq!(got, Err(PluginError::BadSignature));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let calls = AtomicUsize::new(0);
        let got: Result<u8, _> = retry_bad_signature(
            || async {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(PluginError::Unsigned)
            },
            std::time::Duration::from_millis(1),
        )
        .await;
        assert_eq!(got, Err(PluginError::Unsigned));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}

/// Lowercase hex SHA-256.
pub(crate) fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}
