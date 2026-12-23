//! 화면 방식 고르기: 웹(브라우저 창) 또는 전용 화면(egui).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiMode {
    Web,
    Native,
}

/// 이 실행 파일에 전용 화면이 들어 있는지.
#[allow(dead_code)] // Task 3에서 시작 흐름이 쓴다.
pub const NATIVE_BUILT: bool = cfg!(feature = "native-ui");

/// 실행 인자(`--native`/`--web`)가 환경 변수 `MTL_UI`보다 우선한다. 둘 다 없으면 웹.
#[allow(dead_code)] // Task 3에서 시작 흐름이 쓴다.
pub fn ui_mode(args: &[String], env_ui: Option<&str>) -> UiMode {
    // 마지막에 적힌 인자가 이긴다.
    for arg in args.iter().skip(1).rev() {
        match arg.as_str() {
            "--native" => return UiMode::Native,
            "--web" => return UiMode::Web,
            _ => {}
        }
    }
    match env_ui.map(|v| v.trim().to_ascii_lowercase()) {
        Some(v) if v == "native" => UiMode::Native,
        _ => UiMode::Web,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_mode_from_args_then_env() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(ui_mode(&a(&["app"]), None), UiMode::Web);
        assert_eq!(ui_mode(&a(&["app", "--native"]), None), UiMode::Native);
        assert_eq!(ui_mode(&a(&["app"]), Some("native")), UiMode::Native);
        assert_eq!(ui_mode(&a(&["app"]), Some(" NATIVE ")), UiMode::Native);
        assert_eq!(ui_mode(&a(&["app", "--web"]), Some("native")), UiMode::Web); // 인자가 환경 변수보다 우선
        assert_eq!(ui_mode(&a(&["app"]), Some("other")), UiMode::Web);
    }
}
