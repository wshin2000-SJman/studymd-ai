//! 한글 글꼴: 운영체제 글꼴을 먼저, 없으면 앱에 든 D2Coding.

use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

use eframe::egui::{self, FontData, FontDefinitions, FontFamily};

/// 운영체제마다 흔히 있는 한글 글꼴(앞에 있는 것부터).
pub fn korean_font_candidates() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if cfg!(windows) {
        let root = std::env::var_os("WINDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        v.push(root.join("Fonts").join("malgun.ttf"));
    } else if cfg!(target_os = "macos") {
        v.push(PathBuf::from("/System/Library/Fonts/AppleSDGothicNeo.ttc"));
        v.push(PathBuf::from("/System/Library/Fonts/Supplemental/AppleGothic.ttf"));
    } else {
        v.push(PathBuf::from("/usr/share/fonts/truetype/nanum/NanumGothic.ttf"));
        v.push(PathBuf::from("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"));
    }
    v
}

/// 웹 화면용으로 이미 들어 있는 D2Coding(이름에 해시가 붙음)을 꺼낸다.
pub fn embedded_d2coding() -> Option<Vec<u8>> {
    let path = crate::ASSET_PATHS
        .iter()
        .find(|p| p.starts_with("assets/D2Coding-Regular-"))?;
    let asset = crate::get_asset(path)?;
    if asset.gzipped {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(asset.bytes).read_to_end(&mut out).ok()?;
        Some(out)
    } else {
        Some(asset.bytes.to_vec())
    }
}

/// 기본 글꼴 뒤에 한글 글꼴을 대체 글꼴로 붙인다(영문은 기본 글꼴, 한글은 여기서).
pub fn install_fonts(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    let os_font = korean_font_candidates()
        .into_iter()
        .find_map(|p| std::fs::read(p).ok());
    let mut added = Vec::new();
    if let Some(bytes) = os_font {
        fonts
            .font_data
            .insert("korean-os".into(), Arc::new(FontData::from_owned(bytes)));
        added.push("korean-os");
    }
    if let Some(bytes) = embedded_d2coding() {
        fonts
            .font_data
            .insert("d2coding".into(), Arc::new(FontData::from_owned(bytes)));
        added.push("d2coding");
    }
    for family in [FontFamily::Proportional, FontFamily::Monospace] {
        let list = fonts.families.entry(family).or_default();
        for name in &added {
            list.push((*name).to_string());
        }
    }
    ctx.set_fonts(fonts);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_d2coding_is_a_truetype_font() {
        let b = embedded_d2coding().expect("D2Coding is in the embedded web assets");
        assert_eq!(&b[..4], &[0x00, 0x01, 0x00, 0x00]);
    }
}
