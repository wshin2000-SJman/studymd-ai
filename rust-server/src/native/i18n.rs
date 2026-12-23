//! 전용 화면 문구(한·영). 언어는 화면 설정 → 없으면 운영체제 언어 → 그래도 모르면 한국어.

pub use crate::i18n::Lang;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Msg {
    Notes,
    Loading,
    PickANote,
    NotSavedYet,
    WebHistoryNotice,
    Ok,
    LoadFailed,
    ListTruncated,
    Preview,
    Editor,
}

pub fn t(lang: Lang, m: Msg) -> &'static str {
    let (ko, en) = match m {
        Msg::Notes => ("노트", "Notes"),
        Msg::Loading => ("불러오는 중…", "Loading…"),
        Msg::PickANote => ("왼쪽에서 노트를 고르세요.", "Pick a note on the left."),
        Msg::NotSavedYet => (
            "시험판: 전용 화면은 아직 저장하지 않습니다. 고친 내용은 창을 닫으면 사라집니다.",
            "Preview build: the native window does not save yet. Changes are lost when you close it.",
        ),
        Msg::WebHistoryNotice => (
            "전용 화면은 테마·언어·채팅 기록을 새로 시작합니다. 웹 화면의 채팅 기록은 웹 화면에 그대로 있습니다.",
            "The native window starts with its own theme, language and chat history. Your chat history in the web screen stays there.",
        ),
        Msg::Ok => ("확인", "OK"),
        Msg::LoadFailed => ("불러오지 못했습니다", "Could not load"),
        Msg::ListTruncated => (
            "노트가 너무 많아 목록 일부만 보입니다.",
            "There are too many notes; only part of the list is shown.",
        ),
        Msg::Preview => ("미리보기", "Preview"),
        Msg::Editor => ("노트 편집", "Note editor"),
    };
    crate::i18n::tr_for(lang, ko, en)
}

/// 화면 설정에 언어가 있으면 그것, 없으면 운영체제 언어(LC_ALL·LC_MESSAGES·LANG, Windows는 UI 언어).
pub fn initial_lang(pref: Option<&str>) -> Lang {
    if let Some(p) = pref {
        return crate::i18n::lang_from_header(Some(p));
    }
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(v) = std::env::var(var) {
            let v = v.trim().to_ascii_lowercase();
            if v.is_empty() || v == "c" || v == "posix" || v.starts_with("c.") {
                continue;
            }
            return if v.starts_with("ko") { Lang::Ko } else { Lang::En };
        }
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        // 기본 언어 번호 0x12 = 한국어
        let id = unsafe { GetUserDefaultUILanguage() };
        return if id & 0x3ff == 0x12 { Lang::Ko } else { Lang::En };
    }
    #[allow(unreachable_code)]
    Lang::Ko
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefs_language_wins() {
        assert_eq!(initial_lang(Some("en")), Lang::En);
        assert_eq!(initial_lang(Some("ko")), Lang::Ko);
    }

    #[test]
    fn every_message_has_both_languages() {
        for m in [
            Msg::Notes,
            Msg::Loading,
            Msg::PickANote,
            Msg::NotSavedYet,
            Msg::WebHistoryNotice,
            Msg::Ok,
            Msg::LoadFailed,
            Msg::ListTruncated,
            Msg::Preview,
            Msg::Editor,
        ] {
            assert!(!t(Lang::Ko, m).is_empty() && !t(Lang::En, m).is_empty());
            assert_ne!(t(Lang::Ko, m), t(Lang::En, m));
        }
    }
}
