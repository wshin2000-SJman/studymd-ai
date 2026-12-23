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
    /// 편집 칸이 초점을 잃었거나 창이 비활성이 되면 조합 상태를 잊는다.
    /// (맥은 조합 중 다른 곳을 누르면 끝났다는 신호를 보내지 않으므로, 잊지 않으면 다음 Enter가 묶인다.)
    pub fn reset(&mut self) {
        self.composing = false;
        self.held_enter.clear();
    }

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
    heights: PreviewHeights,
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
    editor_id: Option<egui::Id>,
    bench: Option<Bench>,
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
            editor_id: None,
            bench: None,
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
                            heights: PreviewHeights::default(),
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
        let editor_focused = self.editor_id.is_some() && ctx.memory(|m| m.focused()) == self.editor_id;
        let window_blurred = ctx.input(|i| i.events.iter().any(|e| matches!(e, Event::WindowFocused(false))));
        if !editor_focused || window_blurred {
            self.ime.reset();
        }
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

        let mut editor_id = None;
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
                        editor_id = Some(resp.id);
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
                    .show_viewport(&mut cols[1], |ui, viewport| {
                        show_blocks(ui, viewport, &note.blocks, &mut note.heights)
                    });
            });
        });

        if editor_id.is_some() {
            self.editor_id = editor_id;
        }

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

/// 미리보기 덩어리 높이 기억. 화면에 보이는 덩어리만 그리므로(큰 노트에서 메모리·시간 절약)
/// 안 보이는 덩어리는 기억한 높이(처음엔 어림값)로 자리만 잡는다.
/// 덩어리 내용으로 찾으므로 다시 나눈 뒤에도 안 바뀐 덩어리는 높이를 그대로 쓴다(스크롤이 튀지 않게).
#[derive(Default)]
struct PreviewHeights {
    width: f32,
    by_key: std::collections::HashMap<u64, f32>,
}

const BODY_SIZE: f32 = 14.0;
const BLOCK_GAP: f32 = 4.0;

fn block_key(b: &Block) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    match b {
        Block::Heading { level, text, .. } => (0u8, level, text).hash(&mut h),
        Block::Paragraph { spans, .. } => {
            1u8.hash(&mut h);
            for s in spans {
                (&s.text, s.bold, s.italic, s.code).hash(&mut h);
            }
        }
        Block::ListItem { depth, spans, .. } => {
            (2u8, depth).hash(&mut h);
            for s in spans {
                (&s.text, s.bold, s.italic, s.code).hash(&mut h);
            }
        }
        Block::Code { lang, text, .. } => (3u8, lang, text).hash(&mut h),
        Block::Rule => 4u8.hash(&mut h),
    }
    h.finish()
}

/// 그리기 전 어림 높이: 글자 수 × 글자 폭으로 줄 수를 어림한다.
fn estimate_height(b: &Block, width: f32) -> f32 {
    let line = BODY_SIZE * 1.4;
    let lines = |chars: usize| ((chars as f32 * BODY_SIZE * 0.6) / width.max(50.0)).ceil().max(1.0);
    match b {
        Block::Heading { .. } => 34.0,
        Block::Paragraph { spans, .. } | Block::ListItem { spans, .. } => {
            let n: usize = spans.iter().map(|s| s.text.chars().count()).sum();
            lines(n) * line + BLOCK_GAP
        }
        Block::Code { text, .. } => text.lines().count().max(1) as f32 * line + 12.0 + BLOCK_GAP,
        Block::Rule => 8.0,
    }
}

fn show_blocks(ui: &mut egui::Ui, viewport: egui::Rect, blocks: &[Block], heights: &mut PreviewHeights) {
    let width = ui.available_width();
    if (heights.width - width).abs() > 0.5 {
        heights.width = width;
        heights.by_key.clear();
    }
    let top = ui.max_rect().top();
    let left = ui.max_rect().left();
    let mut y = 0.0;
    let mut changed = false;
    for b in blocks {
        let key = block_key(b);
        let h = heights.by_key.get(&key).copied().unwrap_or_else(|| estimate_height(b, width));
        if y + h >= viewport.top() && y <= viewport.bottom() {
            let rect = egui::Rect::from_min_size(egui::pos2(left, top + y), egui::vec2(width, f32::INFINITY));
            let used = ui
                .scope_builder(egui::UiBuilder::new().max_rect(rect), |ui| show_block(ui, b))
                .response
                .rect
                .height();
            if (used - h).abs() > 0.5 {
                heights.by_key.insert(key, used);
                changed = true;
            }
            y += used;
        } else {
            y += h;
        }
    }
    // 내용 전체 높이만큼 자리를 잡아야 스크롤 막대가 맞다.
    ui.set_min_height(y);
    if changed {
        ui.ctx().request_repaint();
    }
}

fn show_block(ui: &mut egui::Ui, b: &Block) {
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
            let job = spans_job(ui, spans, BODY_SIZE);
            ui.label(job);
            ui.add_space(BLOCK_GAP);
        }
        Block::ListItem { depth, spans, .. } => {
            ui.horizontal_wrapped(|ui| {
                ui.add_space(12.0 + 16.0 * f32::from(*depth));
                ui.label("•");
                let job = spans_job(ui, spans, BODY_SIZE);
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
            ui.add_space(BLOCK_GAP);
        }
        Block::Rule => {
            ui.separator();
        }
    }
}

impl<B: Backend> eframe::App for NativeApp<B> {
    fn ui(&mut self, ui: &mut egui::Ui, frame: &mut eframe::Frame) {
        if self.bench.is_none() && std::env::var("MTL_NATIVE_BENCH").is_ok_and(|v| v == "1") {
            self.bench = Some(Bench::new());
        }
        if self.bench.is_some() {
            self.bench_step(ui.ctx(), frame.info().cpu_usage);
        }
        self.show(ui);
    }
}

/// 측정 모드(`MTL_NATIVE_BENCH=1`): 10초 쉬고 → 가장 큰 노트를 열고 3초 → 200글자를 치고 3초 → 창을 닫는다.
/// 단계마다 `BENCH stage=...`를 찍어 `scripts/native/measure-mem.sh`가 그때 메모리를 잰다.
/// 프레임 시간은 eframe이 재는 앞 프레임의 CPU 시간(화면 만들기+그리기 준비)이다.
struct Bench {
    started: Instant,
    stage: u8,
    stage_at: Instant,
    typed: usize,
    bytes_before: usize,
    idle: Vec<f32>,
    typing: Vec<f32>,
}

const BENCH_KEYS: usize = 200;

impl Bench {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            stage: 0,
            stage_at: Instant::now(),
            typed: 0,
            bytes_before: 0,
            idle: Vec::new(),
            typing: Vec::new(),
        }
    }
}

fn bench_stats(v: &mut [f32]) -> String {
    if v.is_empty() {
        return "n=0".into();
    }
    v.sort_by(|a, b| a.total_cmp(b));
    let ms = |s: f32| s * 1000.0;
    let avg = v.iter().sum::<f32>() / v.len() as f32;
    let p95 = v[((v.len() as f32 * 0.95) as usize).saturating_sub(1)];
    format!(
        "n={} avg={:.2} p95={:.2} max={:.2}",
        v.len(),
        ms(avg),
        ms(p95),
        ms(*v.last().unwrap_or(&0.0))
    )
}

impl<B: Backend> NativeApp<B> {
    fn bench_step(&mut self, ctx: &egui::Context, cpu: Option<f32>) {
        let Some(mut b) = self.bench.take() else { return };
        // 치는 동안만 쉬지 않고 그린다. 기다리는 동안은 평소처럼 드물게(초당 10번) 그려
        // 메모리가 평소 쓰임과 같게 재지게 한다.
        if b.stage == 3 {
            ctx.request_repaint();
        } else {
            ctx.request_repaint_after(Duration::from_millis(100));
        }
        match b.stage {
            0 if b.started.elapsed() >= Duration::from_secs(10) && !self.notes.is_empty() => {
                println!("BENCH stage=idle");
                // 안내 창이 떠 있으면 그 뒤의 편집 칸에 초점이 가지 않는다(저장은 하지 않음).
                self.show_notice = false;
                b.stage = 6;
                b.stage_at = Instant::now();
            }
            // 메모리를 잴 틈(2초)을 두고 연다.
            6 if b.stage_at.elapsed() >= Duration::from_secs(2) => {
                let biggest = self.notes.iter().max_by_key(|n| n.size).map(|n| n.path.clone());
                if let Some(p) = biggest {
                    self.open(ctx, p);
                }
                b.stage = 1;
            }
            1 if self.current.is_some() => {
                if let Some(id) = self.editor_id {
                    ctx.memory_mut(|m| m.request_focus(id));
                    println!("BENCH stage=open");
                    b.bytes_before = self.current.as_ref().map_or(0, |n| n.text.len());
                    b.stage = 2;
                    b.stage_at = Instant::now();
                }
            }
            2 => {
                if let Some(c) = cpu {
                    b.idle.push(c);
                }
                if b.stage_at.elapsed() >= Duration::from_secs(3) {
                    b.stage = 3;
                }
            }
            3 => {
                // 앞 프레임에 친 글자의 시간이 이번 프레임에 들어온다.
                if b.typed > 0 {
                    if let Some(c) = cpu {
                        b.typing.push(c);
                    }
                }
                if b.typed < BENCH_KEYS {
                    let ch = if b.typed % 2 == 0 { "가" } else { "나" };
                    ctx.input_mut(|i| i.events.push(Event::Text(ch.into())));
                    b.typed += 1;
                } else {
                    println!("BENCH stage=typed");
                    let after = self.current.as_ref().map_or(0, |n| n.text.len());
                    println!("BENCH text_bytes before={} after={} (200타면 +600)", b.bytes_before, after);
                    println!("BENCH idle_frame_ms {}", bench_stats(&mut b.idle));
                    println!("BENCH typing_frame_ms {}", bench_stats(&mut b.typing));
                    b.stage = 4;
                    b.stage_at = Instant::now();
                }
            }
            4 if b.stage_at.elapsed() >= Duration::from_secs(3) => {
                println!("BENCH stage=done");
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                b.stage = 5;
            }
            _ => {}
        }
        self.bench = Some(b);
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

    /// 측정용(평소엔 건너뜀): `MTL_LARGE_NOTE=<파일> cargo test --release --features native-ui -- --ignored large_note`
    /// 550 KB 노트를 연 창에 한 글자씩 200번 쳐서 프레임마다 걸린 시간을 잰다(화면 그리기 전 단계, CPU).
    #[test]
    #[ignore]
    fn large_note_typing_frame_times() {
        struct Large(String);
        impl Backend for Large {
            fn list_notes(&self) -> Result<NoteList, BackendError> {
                Ok(NoteList {
                    notes: vec![NoteSummary {
                        path: "큰.md".into(),
                        name: "큰".into(),
                        updated_at: String::new(),
                        size: self.0.len() as u64,
                        mtime_ns: 0,
                    }],
                    truncated: false,
                })
            }
            fn get_note(&self, path: &str) -> Result<NoteContent, BackendError> {
                Ok(NoteContent {
                    path: path.into(),
                    name: "큰".into(),
                    content: self.0.clone(),
                    updated_at: String::new(),
                    mtime: 0,
                })
            }
        }
        let Ok(file) = std::env::var("MTL_LARGE_NOTE") else {
            eprintln!("MTL_LARGE_NOTE not set; skipped");
            return;
        };
        let text = std::fs::read_to_string(file).unwrap();
        let dir = data_dir();
        let prefs = NativePrefs { web_history_notice_shown: true, ..Default::default() };
        let app = NativeApp::new(Arc::new(Large(text.clone())), prefs, dir.0.clone(), Lang::Ko);
        let mut h = Harness::builder()
            .with_size(egui::vec2(1400.0, 900.0))
            .with_context_setup(crate::native::fonts::install_fonts)
            .build_ui_state(|ui, app: &mut NativeApp<Large>| app.show(ui), app);
        for _ in 0..200 {
            h.step();
            if h.state().notes.len() == 1 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let t0 = Instant::now();
        h.get_by_label("큰").click();
        for _ in 0..400 {
            h.step();
            if h.state().current.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        h.run();
        let open_ms = t0.elapsed().as_secs_f64() * 1000.0;
        h.get_by_role(egui::accesskit::Role::MultilineTextInput).focus();
        h.run();

        let t1 = Instant::now();
        let blocks = preview_blocks(&text);
        let parse_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let mut idle = Vec::new();
        for _ in 0..20 {
            let s = Instant::now();
            h.step();
            idle.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let mut frames = Vec::new();
        for i in 0..200 {
            h.event(Event::Text(if i % 2 == 0 { "가".into() } else { "나".into() }));
            let s = Instant::now();
            h.step();
            frames.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        assert!(h.state().editor_text().unwrap().len() >= text.len() + 600);
        let stats = |v: &mut Vec<f64>| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let avg = v.iter().sum::<f64>() / v.len() as f64;
            let p95 = v[(v.len() as f64 * 0.95) as usize - 1];
            (avg, p95, *v.last().unwrap())
        };
        let (a, p, m) = stats(&mut frames);
        let (ia, ip, im) = stats(&mut idle);
        println!("MEASURE note_bytes={} blocks={} open_ms={open_ms:.1} parse_ms={parse_ms:.1}", text.len(), blocks.len());
        println!("MEASURE typing_frame_ms avg={a:.2} p95={p:.2} max={m:.2}");
        println!("MEASURE idle_frame_ms avg={ia:.2} p95={ip:.2} max={im:.2}");
    }

    #[test]
    fn preview_draws_only_visible_blocks() {
        struct Many;
        impl Backend for Many {
            fn list_notes(&self) -> Result<NoteList, BackendError> {
                Ok(NoteList {
                    notes: vec![NoteSummary {
                        path: "긴.md".into(),
                        name: "긴".into(),
                        updated_at: String::new(),
                        size: 1,
                        mtime_ns: 0,
                    }],
                    truncated: false,
                })
            }
            fn get_note(&self, path: &str) -> Result<NoteContent, BackendError> {
                let content = (0..400).map(|i| format!("문단{i}끝")).collect::<Vec<_>>().join("\n\n");
                Ok(NoteContent { path: path.into(), name: "긴".into(), content, updated_at: String::new(), mtime: 0 })
            }
        }
        let dir = data_dir();
        let prefs = NativePrefs { web_history_notice_shown: true, ..Default::default() };
        let app = NativeApp::new(Arc::new(Many), prefs, dir.0.clone(), Lang::Ko);
        let mut h = Harness::builder()
            .with_size(egui::vec2(1000.0, 700.0))
            .with_context_setup(crate::native::fonts::install_fonts)
            .build_ui_state(|ui, app: &mut NativeApp<Many>| app.show(ui), app);
        for _ in 0..200 {
            h.step();
            if !h.state().notes.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        h.get_by_label("긴").click();
        for _ in 0..200 {
            h.step();
            if h.state().current.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        h.run();
        assert!(h.query_by_label("문단0끝").is_some());
        assert!(h.query_by_label("문단399끝").is_none(), "off-screen blocks must not be laid out");
    }

    #[test]
    fn enter_works_after_composition_abandoned_by_losing_focus() {
        let dir = data_dir();
        let mut h = opened(&dir.0);
        focus_editor(&mut h);
        h.event(preedit("한"));
        h.run();
        // 조합 중에 다른 곳으로 초점이 감(맥은 이때 아무 신호도 보내지 않음)
        h.key_press(Key::Escape);
        h.run();
        focus_editor(&mut h);
        let before = h.state().editor_text().unwrap().matches('\n').count();
        h.key_press(Key::Enter);
        h.run();
        let after = h.state().editor_text().unwrap().matches('\n').count();
        assert_eq!(after, before + 1, "{:?}", h.state().editor_text());
    }

    #[test]
    fn ime_guard_holds_enter_until_commit() {
        let mut g = ImeGuard::default();
        let enter = Event::Key {
            key: Key::Enter,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers: egui::Modifiers::NONE,
        };
        let mut ev = vec![preedit("한"), enter.clone()];
        g.filter(&mut ev);
        assert_eq!(ev.len(), 1);
        let mut ev = vec![Event::Ime(ImeEvent::Commit("한".into()))];
        g.filter(&mut ev);
        assert_eq!(ev.len(), 2);
        assert!(matches!(ev[1], Event::Key { key: Key::Enter, .. }));
        // 조합이 없을 때 Enter는 그대로
        let mut ev = vec![enter];
        g.filter(&mut ev);
        assert_eq!(ev.len(), 1);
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
