//! UI language for server-produced text.
//!
//! The language is one process-wide value (not task-local) so that errors created inside
//! `spawn_blocking` or the chat stream task still follow the language of the latest request.
//! `lang_middleware` sets it from the `X-MTL-Lang` header when the header is present (unknown
//! value means Korean). A request WITHOUT the header leaves the value unchanged (heartbeat,
//! `<img>` and lazy chunk requests carry no header and must not flip a running stream); the
//! initial value is Korean.
//!
//! Usage in other modules: call the macro by path, `crate::tr!(ko, en, args...)`, which returns a
//! `String`. Both texts must be string literals; inline captures work (`crate::tr!("실패: {e}",
//! "Failed: {e}")`). For plain `&'static str` values use `crate::i18n::tr(ko, en)`.
//! `both!` (also `crate::both!`) joins both languages with a newline and is for startup messages,
//! which are shown before any request has chosen a language.

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;
use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Lang {
    Ko,
    En,
}

pub const LANG_HEADER: &str = "x-mtl-lang";

static CURRENT: AtomicU8 = AtomicU8::new(0);

pub fn lang_from_header(v: Option<&str>) -> Lang {
    match v {
        Some(s) if s.trim().eq_ignore_ascii_case("en") => Lang::En,
        _ => Lang::Ko,
    }
}

/// Header present -> the language to switch to (unknown value = Ko); header missing -> keep current.
pub fn lang_update(header: Option<&str>) -> Option<Lang> {
    header.map(|s| lang_from_header(Some(s)))
}

pub fn current() -> Lang {
    if CURRENT.load(Ordering::Relaxed) == 1 {
        Lang::En
    } else {
        Lang::Ko
    }
}

pub fn set_current(l: Lang) {
    CURRENT.store(if l == Lang::En { 1 } else { 0 }, Ordering::Relaxed);
}

pub fn tr_for(l: Lang, ko: &'static str, en: &'static str) -> &'static str {
    match l {
        Lang::Ko => ko,
        Lang::En => en,
    }
}

pub fn tr(ko: &'static str, en: &'static str) -> &'static str {
    tr_for(current(), ko, en)
}

/// `tr!(ko_literal, en_literal, args...) -> String`, formatted with the current language's text.
#[macro_export]
macro_rules! tr {
    ($ko:literal, $en:literal $(, $($args:tt)*)?) => {
        match $crate::i18n::current() {
            $crate::i18n::Lang::Ko => format!($ko $(, $($args)*)?),
            $crate::i18n::Lang::En => format!($en $(, $($args)*)?),
        }
    };
}

/// `both!(ko_literal, en_literal, args...) -> String` = Korean, newline, English. Startup only.
#[macro_export]
macro_rules! both {
    ($ko:literal, $en:literal $(, $($args:tt)*)?) => {
        format!("{}\n{}", format!($ko $(, $($args)*)?), format!($en $(, $($args)*)?))
    };
}

pub async fn lang_middleware(req: Request, next: Next) -> Response {
    let hv = req.headers().get(LANG_HEADER);
    if let Some(l) = lang_update(hv.map(|v| v.to_str().unwrap_or(""))) {
        set_current(l);
    }
    next.run(req).await
}

// Keep byte-identical to `defaultSystemPrompt` in frontend/src/i18n/ko.ts (KO) and en.ts (EN)
// (the Settings textarea placeholder shows it).
#[cfg(feature = "desktop")]
pub const DEFAULT_SYSTEM_PROMPT_KO: &str =
    "당신은 친절하고 명쾌한 학습 도우미입니다. 답변은 깔끔한 마크다운 형식으로 작성하며, 핵심 개념을 이해하기 쉽게 설명해 주세요. 필요할 때는 예시, 표, 코드 블록을 적절히 활용해 주세요.";

#[cfg(feature = "desktop")]
pub const DEFAULT_SYSTEM_PROMPT_EN: &str =
    "You are a friendly, clear study assistant. Write answers in clean Markdown and explain key concepts in an easy-to-understand way. Use examples, tables and code blocks where they help. Answer in the language the user writes in.";

#[cfg(feature = "desktop")]
/// An empty (or whitespace-only) saved prompt means "use the default for the current language".
pub fn effective_system_prompt(saved: &str, l: Lang) -> String {
    if saved.trim().is_empty() {
        tr_for(l, DEFAULT_SYSTEM_PROMPT_KO, DEFAULT_SYSTEM_PROMPT_EN).to_string()
    } else {
        saved.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_parsing() {
        assert_eq!(lang_from_header(Some("en")), Lang::En);
        assert_eq!(lang_from_header(Some(" EN ")), Lang::En);
        assert_eq!(lang_from_header(Some("ko")), Lang::Ko);
        assert_eq!(lang_from_header(None), Lang::Ko);
        assert_eq!(lang_from_header(Some("fr")), Lang::Ko);
    }

    #[test]
    fn missing_header_keeps_current_language() {
        assert_eq!(lang_update(None), None);
        assert_eq!(lang_update(Some("en")), Some(Lang::En));
        assert_eq!(lang_update(Some("ko")), Some(Lang::Ko));
        assert_eq!(lang_update(Some("xx")), Some(Lang::Ko));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn system_prompt_placeholders_match_frontend() {
        let ko = include_str!("../../frontend/src/i18n/ko.ts");
        let en = include_str!("../../frontend/src/i18n/en.ts");
        assert!(ko.contains(DEFAULT_SYSTEM_PROMPT_KO), "ko.ts defaultSystemPrompt drifted");
        assert!(en.contains(DEFAULT_SYSTEM_PROMPT_EN), "en.ts defaultSystemPrompt drifted");
    }

    #[test]
    fn tr_for_picks_language() {
        assert_eq!(tr_for(Lang::En, "가", "a"), "a");
        assert_eq!(tr_for(Lang::Ko, "가", "a"), "가");
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn effective_prompt() {
        assert_eq!(effective_system_prompt("", Lang::En), DEFAULT_SYSTEM_PROMPT_EN);
        assert_eq!(effective_system_prompt("  ", Lang::Ko), DEFAULT_SYSTEM_PROMPT_KO);
        assert_eq!(effective_system_prompt("mine", Lang::En), "mine");
    }

    #[test]
    fn macros_format_args_and_captures() {
        // Global stays Korean in tests (parallel tests share it).
        let e = "boom";
        assert_eq!(crate::tr!("실패: {}", "Failed: {}", 1), "실패: 1");
        assert_eq!(crate::tr!("실패: {e}", "Failed: {e}"), "실패: boom");
        assert_eq!(crate::tr!("고정", "fixed"), "고정");
        assert_eq!(crate::both!("실패: {e}", "Failed: {e}"), "실패: boom\nFailed: boom");
        assert_eq!(crate::both!("{}개", "{} items", 3), "3개\n3 items");
    }
}
