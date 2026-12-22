//! Official plugins: catalog, download, install into `<data_dir>/plugins/<id>/`, serving.
//!
//! Layout per plugin: `<id>/pkg/` is the unpacked package (swapped as a whole on update and the
//! only folder served); `<id>/config.json` and `<id>/data/` belong to the plugin and survive
//! updates. `installed.json` lists `{id, version, enabled}`.
//!
//! No signatures: the package must match the size and SHA-256 listed in the catalog, which is
//! fetched over HTTPS from this project's GitHub releases (see the design doc).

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
    Io(String),
    Network(String),
    NeedsAppUpdate,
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
            PluginError::Io(why) => crate::tr!("플러그인 파일을 쓰지 못했습니다: {}", "Could not write the plugin files: {}", why),
            PluginError::Network(why) => crate::tr!("GitHub에 접속하지 못했습니다: {}", "Could not reach GitHub: {}", why),
            PluginError::NeedsAppUpdate => crate::tr!("이 플러그인을 쓰려면 앱을 먼저 업데이트하세요.", "Update the app first to use this plugin."),
        }
    }
}

impl From<std::io::Error> for PluginError {
    fn from(e: std::io::Error) -> Self {
        PluginError::Io(e.to_string())
    }
}

pub(crate) fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[derive(Deserialize)]
struct CatalogFile {
    #[serde(default)]
    plugins: Vec<serde_json::Value>,
}

/// The catalog's entries; entries with a bad id or missing fields are left out.
pub(crate) fn parse_catalog(bytes: &[u8]) -> Result<Vec<CatalogEntry>, PluginError> {
    let file: CatalogFile = serde_json::from_slice(bytes).map_err(|e| PluginError::BadPackage(e.to_string()))?;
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
        if !relative_inside(&rel.to_string_lossy().replace('\\', "/")) || raw_name.contains("..") {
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

fn remove_leftovers(dir: &Path) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with(".tmp-") || name.starts_with(".old-") {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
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
    let manifest = match unpack(bytes, &tmp).and_then(|_| check_manifest(&tmp, &entry.id)) {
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
    write_installed(plugins_dir, &list)?;
    let dir = plugins_dir.join(id);
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    Ok(())
}

pub(crate) fn read_manifest(plugins_dir: &Path, id: &str) -> Option<Manifest> {
    if !id_ok(id) {
        return None;
    }
    let raw = fs::read(plugins_dir.join(id).join("pkg").join("manifest.json")).ok()?;
    serde_json::from_slice(&raw).ok()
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

    #[test]
    fn parse_catalog_drops_bad_ids() {
        let json = r#"{"plugins":[
            {"id":"Bad/..","name":{"ko":"a","en":"a"},"version":"1","url":"https://x","size":1,"sha256":"00"},
            {"id":"ok-1","name":{"ko":"b","en":"b"},"version":"1","url":"https://x","size":1,"sha256":"00"}
        ]}"#;
        let list = parse_catalog(json.as_bytes()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "ok-1");
        assert!(matches!(parse_catalog(b"nope"), Err(PluginError::BadPackage(_))));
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
}

/// Lowercase hex SHA-256.
pub(crate) fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}
