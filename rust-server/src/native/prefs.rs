//! 전용 화면만의 설정 파일 `native-ui.json`(데이터 폴더). 웹 설정(settings.json)과 섞지 않는다.

use std::path::Path;

use serde::{Deserialize, Serialize};

const PREFS_FILE: &str = "native-ui.json";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct NativePrefs {
    /// "ko" / "en". 없으면 운영체제 언어.
    pub language: Option<String>,
    pub theme: Option<String>,
    /// 웹 화면의 채팅 기록은 전용 화면에서 보이지 않는다는 안내를 이미 보였는지.
    pub web_history_notice_shown: bool,
}

/// 파일이 없거나 깨졌으면 기본값.
pub fn load_prefs(data_dir: &Path) -> NativePrefs {
    std::fs::read(data_dir.join(PREFS_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub fn save_prefs(data_dir: &Path, p: &NativePrefs) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(p).map_err(std::io::Error::other)?;
    crate::config::atomic_write_bytes(&data_dir.join(PREFS_FILE), &bytes, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tempdir_in_target() -> Dir {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-tmp")
            .join(format!("prefs-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&p).unwrap();
        Dir(p)
    }

    #[test]
    fn prefs_roundtrip_and_missing_file() {
        let dir = tempdir_in_target();
        assert!(!load_prefs(&dir.0).web_history_notice_shown);
        save_prefs(&dir.0, &NativePrefs { web_history_notice_shown: true, ..Default::default() }).unwrap();
        assert!(load_prefs(&dir.0).web_history_notice_shown);
    }

    #[test]
    fn prefs_corrupt_file_gives_defaults() {
        let dir = tempdir_in_target();
        std::fs::write(dir.0.join("native-ui.json"), b"{not json").unwrap();
        assert!(!load_prefs(&dir.0).web_history_notice_shown);
    }
}
