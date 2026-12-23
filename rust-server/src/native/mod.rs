//! 전용 화면(egui). `native-ui` 기능을 켠 빌드에만 들어간다.
//! 화면은 서버 `/api/...`를 창구(Backend) 하나로만 부른다(설계 5절).

pub mod backend;
pub mod fonts;
pub mod jobs;
pub mod prefs;

use std::sync::Arc;

use crate::AppState;

/// 메인 스레드에서 부른다. 창이 닫히면 돌아온다.
pub fn run(_rt: tokio::runtime::Handle, _state: Arc<AppState>, _port: u16) -> Result<(), String> {
    let options = eframe::NativeOptions {
        viewport: eframe::egui::ViewportBuilder::default()
            .with_title("My Tiny Library")
            .with_inner_size([1100.0, 720.0]),
        ..Default::default()
    };
    let mut fonts_ready = false;
    eframe::run_ui_native("My Tiny Library", options, move |ui, _frame| {
        if !fonts_ready {
            fonts::install_fonts(ui.ctx());
            fonts_ready = true;
        }
        ui.label("My Tiny Library — 한글 글꼴 확인");
    })
    .map_err(|e| e.to_string())
}
