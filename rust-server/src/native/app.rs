//! 전용 화면의 첫 창: 왼쪽 노트 목록, 가운데 편집(왼쪽)·미리보기(오른쪽).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use eframe::egui::{self, text::LayoutJob, Event, FontId, ImeEvent, Key, RichText, TextFormat};

use crate::native::backend::{Backend, BackendError, NoteList};
use crate::native::i18n::{t, Lang, Msg};
use crate::native::jobs::{spawn_job, Pending};
use crate::native::prefs::{save_prefs, NativePrefs};
use crate::native::preview::{preview_blocks, Block, Span};
use crate::notes::{NoteContent, NoteSummary};

/// 글을 고친 뒤 이만큼 조용하면 미리보기를 다시 만든다(큰 노트에서 키마다 다시 만들지 않게).
const PREVIEW_DEBOUNCE: Duration = Duration::from_millis(200);

/// 한글 조합 중에 들어온 Enter를 조합이 끝날 때까지 미룬다.
/// 그대로 두면 Enter가 조합 중인 글자(선택 상태)를 지우고 줄바꿈으로 바꾼다.
#[derive(Default)]
pub struct ImeGuard {
    composing: bool,
    held_enter: Vec<Event>,
}

impl ImeGuard {
    pub fn filter(&mut self, events: &mut Vec<Event>) {
        let mut out = Vec::with_capacity(events.len());
        for ev in events.drain(..) {
            match &ev {
                Event::Ime(ImeEvent::Preedit { text, .. }) => {
                    let ended = text.is_empty() && self.composing;
                    self.composing = !text.is_empty();
                    out.push(ev);
                    if ended {
                        out.append(&mut self.held_enter);
                    }
                }
                Event::Ime(ImeEvent::Commit(_)) => {
                    self.composing = false;
                    out.push(ev);
                    out.append(&mut self.held_enter);
                }
                Event::Key { key: Key::Enter, .. } if self.composing => self.held_enter.push(ev),
                _ => out.push(ev),
            }
        }
        *events = out;
    }
}

struct OpenNote {
    path: String,
    name: String,
    text: String,
    blocks: Vec<Block>,
    preview_stale: bool,
    last_edit: Instant,
}

pub struct NativeApp<B: Backend> {
    backend: Arc<B>,
    lang: Lang,
    prefs: NativePrefs,
    data_dir: PathBuf,
    notes: Vec<NoteSummary>,
    truncated: bool,
    list_job: Option<Pending<Result<NoteList, BackendError>>>,
    list_requested: bool,
    open_job: Option<Pending<Result<NoteContent, BackendError>>>,
    current: Option<OpenNote>,
    error: Option<String>,
    show_notice: bool,
    ime: ImeGuard,
}

fn error_text(lang: Lang, e: &BackendError) -> String {
    let detail = match e {
        BackendError::Server(s) | BackendError::Network(s) => s.clone(),
        other => format!("{other:?}"),
    };
    format!("{}: {detail}", t(lang, Msg::LoadFailed))
}

impl<B: Backend> NativeApp<B> {
    pub fn new(backend: Arc<B>, prefs: NativePrefs, data_dir: PathBuf, lang: Lang) -> Self {
        let show_notice = !prefs.web_history_notice_shown;
        Self {
            backend,
            lang,
            prefs,
            data_dir,
            notes: Vec::new(),
            truncated: false,
            list_job: None,
            list_requested: false,
            open_job: None,
            current: None,
            error: None,
            show_notice,
            ime: ImeGuard::default(),
        }
    }

    #[cfg(test)]
    pub fn note_count(&self) -> usize {
        self.notes.len()
    }

    #[cfg(test)]
    pub fn editor_text(&self) -> Option<&str> {
        self.current.as_ref().map(|n| n.text.as_str())
    }

    fn poll_jobs(&mut self, ctx: &egui::Context) {
        if !self.list_requested {
            self.list_requested = true;
            let b = Arc::clone(&self.backend);
            self.list_job = Some(spawn_job(ctx, move || b.list_notes()));
        }
        if let Some(job) = self.list_job.as_mut() {
            if let Some(res) = job.poll() {
                self.list_job = None;
                match res {
                    Ok(list) => {
                        self.notes = list.notes;
                        self.truncated = list.truncated;
                    }
                    Err(e) => self.error = Some(error_text(self.lang, &e)),
                }
            }
        }
        if let Some(job) = self.open_job.as_mut() {
            if let Some(res) = job.poll() {
                self.open_job = None;
                match res {
                    Ok(note) => {
                        let blocks = preview_blocks(&note.content);
                        self.current = Some(OpenNote {
                            path: note.path,
                            name: note.name,
                            text: note.content,
                            blocks,
                            preview_stale: false,
                            last_edit: Instant::now(),
                        });
                    }
                    Err(e) => self.error = Some(error_text(self.lang, &e)),
                }
            }
        }
    }

    fn open(&mut self, ctx: &egui::Context, path: String) {
        let b = Arc::clone(&self.backend);
        self.error = None;
        self.open_job = Some(spawn_job(ctx, move || b.get_note(&path)));
    }

    fn dismiss_notice(&mut self) {
        self.show_notice = false;
        self.prefs.web_history_notice_shown = true;
        if let Err(e) = save_prefs(&self.data_dir, &self.prefs) {
            eprintln!("native-ui.json: {e}");
        }
    }

    /// 창 하나를 그린다(시험에서도 이 함수를 그대로 쓴다).
    pub fn show(&mut self, ui: &mut egui::Ui) {
        let ctx = ui.ctx().clone();
        ctx.input_mut(|i| self.ime.filter(&mut i.events));
        self.poll_jobs(&ctx);
        let lang = self.lang;

        let mut clicked: Option<String> = None;
        egui::Panel::left("notes")
            .resizable(true)
            .default_size(220.0)
            .show(ui, |ui| {
                ui.heading(t(lang, Msg::Notes));
                if self.truncated {
                    ui.colored_label(ui.visuals().warn_fg_color, t(lang, Msg::ListTruncated));
                }
                if self.list_job.is_some() {
                    ui.label(t(lang, Msg::Loading));
                }
                let current = self.current.as_ref().map(|n| n.path.clone());
                egui::ScrollArea::vertical().show(ui, |ui| {
                    for n in &self.notes {
                        let selected = current.as_deref() == Some(n.path.as_str());
                        if ui.selectable_label(selected, &n.name).on_hover_text(&n.path).clicked() {
                            clicked = Some(n.path.clone());
                        }
                    }
                });
            });
        if let Some(path) = clicked {
            self.open(&ctx, path);
        }

        egui::Panel::top("note-bar").show(ui, |ui| {
            ui.horizontal(|ui| {
                match &self.current {
                    Some(n) => ui.strong(&n.name),
                    None => ui.label(t(lang, Msg::PickANote)),
                };
                if self.open_job.is_some() {
                    ui.spinner();
                }
            });
            if self.current.is_some() {
                ui.colored_label(ui.visuals().warn_fg_color, t(lang, Msg::NotSavedYet));
            }
            if let Some(e) = &self.error {
                ui.colored_label(ui.visuals().error_fg_color, e);
            }
        });

        egui::CentralPanel::default().show(ui, |ui| {
            let Some(note) = self.current.as_mut() else {
                return;
            };
            ui.columns(2, |cols| {
                egui::ScrollArea::vertical()
                    .id_salt("editor-scroll")
                    .show(&mut cols[0], |ui| {
                        let resp = ui.add(
                            egui::TextEdit::multiline(&mut note.text)
                                .id_salt("editor")
                                .font(egui::TextStyle::Monospace)
                                .desired_width(f32::INFINITY)
                                .desired_rows(30),
                        )
                        .accessible_name(t(lang, Msg::Editor));
                        if resp.changed() {
                            note.preview_stale = true;
                            note.last_edit = Instant::now();
                        }
                    });
                if note.preview_stale {
                    let quiet = note.last_edit.elapsed();
                    if quiet >= PREVIEW_DEBOUNCE {
                        note.blocks = preview_blocks(&note.text);
                        note.preview_stale = false;
                    } else {
                        cols[1].ctx().request_repaint_after(PREVIEW_DEBOUNCE - quiet);
                    }
                }
                cols[1].weak(t(lang, Msg::Preview));
                egui::ScrollArea::vertical()
                    .id_salt("preview-scroll")
                    .show(&mut cols[1], |ui| show_blocks(ui, &note.blocks));
            });
        });

        if self.show_notice {
            let mut ok = false;
            egui::Modal::new(egui::Id::unique("web-history-notice")).show(&ctx, |ui| {
                ui.set_max_width(420.0);
                ui.label(t(lang, Msg::WebHistoryNotice));
                ui.add_space(8.0);
                if ui.button(t(lang, Msg::Ok)).clicked() {
                    ok = true;
                }
            });
            if ok {
                self.dismiss_notice();
            }
        }
    }
}

fn spans_job(ui: &egui::Ui, spans: &[Span], size: f32) -> LayoutJob {
    let mut job = LayoutJob::default();
    let normal = ui.visuals().text_color();
    let strong = ui.visuals().strong_text_color();
    for s in spans {
        let mut fmt = TextFormat {
            font_id: if s.code { FontId::monospace(size) } else { FontId::proportional(size) },
            color: if s.bold { strong } else { normal },
            italics: s.italic,
            ..Default::default()
        };
        if s.code {
            fmt.background = ui.visuals().faint_bg_color;
        }
        job.append(&s.text, 0.0, fmt);
    }
    job.wrap.max_width = ui.available_width();
    job
}

fn show_blocks(ui: &mut egui::Ui, blocks: &[Block]) {
    let body = 14.0;
    for b in blocks {
        match b {
            Block::Heading { level, text, .. } => {
                let size = match level {
                    1 => 26.0,
                    2 => 22.0,
                    3 => 19.0,
                    _ => 16.0,
                };
                ui.add_space(6.0);
                ui.label(RichText::new(text).size(size).strong());
            }
            Block::Paragraph { spans, .. } => {
                let job = spans_job(ui, spans, body);
                ui.label(job);
                ui.add_space(4.0);
            }
            Block::ListItem { depth, spans, .. } => {
                ui.horizontal_wrapped(|ui| {
                    ui.add_space(12.0 + 16.0 * f32::from(*depth));
                    ui.label("•");
                    let job = spans_job(ui, spans, body);
                    ui.label(job);
                });
            }
            Block::Code { text, .. } => {
                egui::Frame::new()
                    .fill(ui.visuals().faint_bg_color)
                    .inner_margin(6.0)
                    .show(ui, |ui| {
                        ui.label(RichText::new(text.trim_end_matches('\n')).monospace());
                    });
                ui.add_space(4.0);
            }
            Block::Rule => {
                ui.separator();
            }
        }
    }
}

impl<B: Backend> eframe::App for NativeApp<B> {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        self.show(ui);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::backend::{BackendError, NoteList};
    use crate::notes::{NoteContent, NoteSummary};
    use eframe::egui::{self, Event, ImeEvent, Key};
    use egui_kittest::kittest::Queryable;
    use egui_kittest::Harness;
    use std::path::{Path, PathBuf};

    struct FakeBackend;
    impl Backend for FakeBackend {
        fn list_notes(&self) -> Result<NoteList, BackendError> {
            let s = |p: &str, n: &str| NoteSummary {
                path: p.into(),
                name: n.into(),
                updated_at: String::new(),
                size: 1,
                mtime_ns: 0,
            };
            Ok(NoteList { notes: vec![s("가.md", "가"), s("나.md", "나")], truncated: false })
        }
        fn get_note(&self, path: &str) -> Result<NoteContent, BackendError> {
            if path != "나.md" {
                return Err(BackendError::NotFound);
            }
            Ok(NoteContent {
                path: path.into(),
                name: "나".into(),
                content: "# 나\n본문".into(),
                updated_at: String::new(),
                mtime: 0,
            })
        }
    }

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn data_dir() -> Dir {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-tmp")
            .join(format!("app-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&p).unwrap();
        Dir(p)
    }

    fn harness(dir: &Path, prefs: NativePrefs) -> Harness<'static, NativeApp<FakeBackend>> {
        let app = NativeApp::new(Arc::new(FakeBackend), prefs, dir.to_path_buf(), Lang::Ko);
        Harness::builder()
            .with_size(egui::vec2(1000.0, 700.0))
            .with_context_setup(crate::native::fonts::install_fonts)
            .build_ui_state(|ui, app: &mut NativeApp<FakeBackend>| app.show(ui), app)
    }

    /// 작업 스레드 결과가 올 때까지 몇 프레임 돌린다.
    fn run_until(h: &mut Harness<'static, NativeApp<FakeBackend>>, cond: impl Fn(&NativeApp<FakeBackend>) -> bool) {
        for _ in 0..200 {
            h.step();
            if cond(h.state()) {
                h.run();
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("timed out");
    }

    fn opened(dir: &Path) -> Harness<'static, NativeApp<FakeBackend>> {
        let prefs = NativePrefs { web_history_notice_shown: true, ..Default::default() };
        let mut h = harness(dir, prefs);
        run_until(&mut h, |a| a.note_count() == 2);
        h.get_by_label("나").click();
        run_until(&mut h, |a| a.editor_text().is_some());
        h
    }

    #[test]
    fn shows_note_list_and_opens_a_note() {
        let dir = data_dir();
        let h = opened(&dir.0);
        assert!(h.query_by_label("가").is_some());
        assert_eq!(h.state().editor_text(), Some("# 나\n본문"));
        // 미리보기 제목
        assert!(h.query_all_by_label("나").count() >= 2);
    }

    fn focus_editor(h: &mut Harness<'static, NativeApp<FakeBackend>>) {
        h.get_by_role(egui::accesskit::Role::MultilineTextInput).focus();
        h.run();
        // 끝으로
        h.key_press_modifiers(egui::Modifiers::COMMAND, Key::End);
        h.run();
    }

    fn preedit(s: &str) -> Event {
        Event::Ime(ImeEvent::Preedit { text: s.into(), active_range_chars: None })
    }

    #[test]
    fn ime_commit_inserts_once() {
        let dir = data_dir();
        let mut h = opened(&dir.0);
        focus_editor(&mut h);
        for e in [
            preedit("ㅎ"),
            preedit("하"),
            preedit("한"),
            Event::Ime(ImeEvent::Commit("한".into())),
            preedit("ㄱ"),
            preedit("그"),
            preedit("글"),
            Event::Ime(ImeEvent::Commit("글".into())),
        ] {
            h.event(e);
            h.run();
        }
        let t = h.state().editor_text().unwrap().to_string();
        assert!(t.ends_with("한글"), "{t:?}");
        assert!(!t.contains("한한") && !t.contains("글글"), "{t:?}");
    }

    #[test]
    fn enter_during_composition_does_not_add_newline() {
        let dir = data_dir();
        let mut h = opened(&dir.0);
        focus_editor(&mut h);
        h.event(preedit("한"));
        h.run();
        h.key_press(Key::Enter);
        h.run();
        h.event(Event::Ime(ImeEvent::Commit("한".into())));
        h.run();
        let t = h.state().editor_text().unwrap().to_string();
        assert!(!t.contains("\n한"), "{t:?}");
        assert!(t.contains("본문한"), "{t:?}");
    }

    #[test]
    fn web_history_notice_shows_once() {
        let dir = data_dir();
        let mut h = harness(&dir.0, crate::native::prefs::load_prefs(&dir.0));
        h.run();
        assert!(h.query_by_label_contains("채팅 기록").is_some());
        h.get_by_label("확인").click();
        h.run();
        assert!(h.query_by_label_contains("채팅 기록").is_none());
        drop(h);
        let mut h = harness(&dir.0, crate::native::prefs::load_prefs(&dir.0));
        h.run();
        assert!(h.query_by_label_contains("채팅 기록").is_none());
    }
}
