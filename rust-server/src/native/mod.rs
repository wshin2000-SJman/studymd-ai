//! 전용 화면(egui). `native-ui` 기능을 켠 빌드에만 들어간다.
//! 화면은 서버 `/api/...`를 창구(Backend) 하나로만 부른다(설계 5절).

pub mod app;
pub mod backend;
pub mod fonts;
pub mod i18n;
pub mod jobs;
pub mod prefs;
pub mod preview;

use std::sync::Arc;

use crate::AppState;

const ICON_PNG: &[u8] = include_bytes!("../../../frontend/public/icon-192.png");

/// 메인 스레드에서 부른다. 창이 닫히면 돌아온다.
pub fn run(rt: tokio::runtime::Handle, state: Arc<AppState>, port: u16) -> Result<(), String> {
    let data_dir = state.config.data_dir.clone();
    let prefs = prefs::load_prefs(&data_dir);
    let lang = i18n::initial_lang(prefs.language.as_deref());
    let http = backend::HttpBackend::new(rt, port, state.session_token.clone());
    http.set_lang(if lang == i18n::Lang::En { "en" } else { "ko" });
    let backend = Arc::new(http);

    let mut viewport = eframe::egui::ViewportBuilder::default()
        .with_title("My Tiny Library")
        .with_inner_size([1100.0, 720.0]);
    if let Ok(icon) = eframe::icon_data::from_png_bytes(ICON_PNG) {
        viewport = viewport.with_icon(icon);
    }
    let options = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };
    eframe::run_native(
        "My Tiny Library",
        options,
        Box::new(move |cc| {
            fonts::install_fonts(&cc.egui_ctx);
            Ok(Box::new(app::NativeApp::new(backend, prefs, data_dir, lang)))
        }),
    )
    .map_err(|e| e.to_string())
}
