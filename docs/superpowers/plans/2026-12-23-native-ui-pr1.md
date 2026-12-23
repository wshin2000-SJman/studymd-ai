# 전용 화면(egui) 0단계·PR 1 (뼈대·위험 확인) Implementation Plan

> **상태: Task 0~9 완료, Task 10 관문에서 중단(2026-12-23, A안).** 결과·이유는 설계 문서 10-1절·11절.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `--native`로 여는 egui 창에서 노트 목록·노트 열기·간단한 미리보기·한글 입력이 되고, 메모리·한글 입력·550 KB 노트 편집을 실측해 계속/중단을 정할 수 있게 한다.

**Architecture:** 실행 파일 하나. `native-ui` Cargo 기능을 켠 빌드에서 `--native`(또는 `MTL_UI=native`)면 tokio 런타임에서 지금 서버를 그대로 띄우고, 메인 스레드에서 eframe 창을 연다. 화면은 `Backend` 트레이트(창구) 하나로만 서버 `/api/...`를 부른다.

**Tech Stack:** Rust 1.100.1, axum 0.7(기존), eframe/egui(glow 기본, wgpu 비교), pulldown-cmark, egui_kittest(시험), reqwest(기존).

**Spec:** `docs/superpowers/specs/2026-12-23-native-ui-design.md` · 대조표 `docs/superpowers/specs/2026-12-23-native-ui-parity-checklist.md`

## Global Constraints

- 웹 화면 동작과 서버 API·보안 미들웨어·저장 규칙은 바꾸지 않는다(설계 5-4). `native-ui`를 끈 빌드는 지금과 바이트 수준 기능이 같다(실행 파일 크기만 기록).
- 새 크레이트는 Task 0 점검·사용자 승인 전에 `Cargo.toml`에 넣지 않는다. 딸려 오는 크레이트까지 전부 점검(설계 8절).
- 화면 문구는 한·영 둘 다. 서버 문구는 `tr!`/`both!`. 로직에서 한국어 문구를 비교하지 않는다.
- 화면 스레드는 네트워크·파일을 기다리지 않는다. 모든 요청은 작업 스레드 → 채널 → `ctx.request_repaint()`.
- 시간 제한: 일반 요청 30초.
- `RUSTFLAGS=-D warnings`(CI와 같음). `cargo test --locked`.
- 중단 기준(설계 6절 PR 1): 앱 전체 메모리 120 MB 초과, 한글 조합 오류, 550 KB 노트 타자 끊김 중 하나라도 있으면 PR 2로 가지 않고 사용자에게 보고.

## Review Focus

1. 한글 조합(IME) 중 확정한 글자가 두 번 들어가거나 사라짐 → Task 7 `ime_commit_inserts_once`.
2. 한글·공백·`#`·`%`가 들어간 노트 경로 → Task 4 `http_backend_roundtrips_odd_paths`.
3. 전용 화면이 떠 있는데 아이콘을 다시 누름(또는 그 반대) → Task 2 `second_launch_actions`.
4. `native-ui.json`이 깨져 있음 → Task 6 `prefs_corrupt_file_gives_defaults`.
5. 요청이 끝나기 전에 창을 닫음 → Task 5 `dropped_pending_does_not_panic`.

---

### Task 0: PR 1 크레이트 보안 점검 (승인 관문)

**Files:**
- Create: `docs/security/2026-12-23-native-ui-pr1-crates.md` (점검 보고서)
- 작업 폴더: scratchpad의 격리 폴더 `audit-pr1/` (저장소 밖)

- [ ] **Step 1:** 격리 폴더에 빈 Cargo 프로젝트를 만들고 `[dependencies]`에 PR 1 후보만 적는다: `eframe`(default-features = false, features = ["glow", "default_fonts"]; 비교용 두 번째 목록에 "wgpu"), `pulldown-cmark`(default-features = false), dev용 `egui_kittest`. 버전은 crates.io 최신 안정판을 적고 보고서에 남긴다.
- [ ] **Step 2:** `cargo vendor`로 소스만 내려받는다(빌드·실행 금지). glow 목록과 wgpu 목록 각각 `Cargo.lock`을 만든다. 저장소의 기존 `Cargo.lock`과 비교해 **새로 생기는 크레이트 목록**을 뽑는다.
- [ ] **Step 3:** 새 크레이트 전부에 대해 4단계 점검(설계 8절). 자동 검색 패턴: `std::net`, `TcpStream`, `reqwest|ureq|curl`, `std::process::Command`, `env::var`, `home_dir|\.ssh|\.aws|Keychain|security find`, `LaunchAgents|\.bashrc|\.zshrc|crontab|systemd`, 길이 200 이상 Base64/Hex 문자열, `include_bytes!`로 들어오는 실행 파일, 보이지 않는 유니코드(U+200B~U+200F, U+202A~U+202E, U+2066~U+2069, U+E0000~U+E007F). `build.rs`와 proc-macro 크레이트는 전체를 읽는다. 걸린 줄은 직접 읽고 판정한다. crates.io 소유자·내려받기 수·마지막 배포일, 이름 사칭 여부, RustSec 권고(공개 데이터베이스를 내려받아 대조)도 적는다.
- [ ] **Step 4:** 보고서에 크레이트별 표(이름·버전·소유자·위험도·발견 사항)와 요약(위험도 / 주요 발견 / 권장 조치)을 쓴다. glow만 / glow+wgpu 두 경우의 크레이트 수를 함께 적는다.
- [ ] **Step 5: 멈추고 사용자 승인을 받는다.** 승인 전에는 Task 1 이후로 가지 않는다. 승인받은 목록과 버전만 쓴다.
- [ ] **Step 6: Commit** — `git add docs/security/... && git commit -m "docs: security review of PR 1 native-ui crates"`

### Task 1: `native-ui` 기능과 실행 방식 고르기

**Files:**
- Modify: `rust-server/Cargo.toml` (승인된 크레이트를 optional로, 기능 `native-ui = ["dep:eframe", "dep:pulldown-cmark"]`, 비교용 `native-wgpu = ["native-ui", "eframe/wgpu"]`, dev-dependency `egui_kittest`)
- Create: `rust-server/src/ui_mode.rs`
- Modify: `rust-server/src/main.rs` (mod 선언)

**Interfaces:**
- Produces: `pub enum UiMode { Web, Native }`, `pub fn ui_mode(args: &[String], env_ui: Option<&str>) -> UiMode`, `pub const NATIVE_BUILT: bool = cfg!(feature = "native-ui");`

- [ ] **Step 1: Write the failing test** (`ui_mode.rs` 안 `#[cfg(test)]`)

```rust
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
```

- [ ] **Step 2:** `cd rust-server && ~/.cargo/bin/cargo test --locked ui_mode` → 컴파일 실패(정의 없음) 확인.
- [ ] **Step 3:** `ui_mode` 구현. PR 8 전까지 기본은 `Web`.
- [ ] **Step 4:** 시험 통과 확인. `cargo build --release` 크기가 기능 끈 상태로 main과 같은지(±1 KB) 기록.
- [ ] **Step 5: Commit** `feat(native): native-ui feature and --native switch`

### Task 2: 한 번에 하나만 실행 (실행 방식 기록)

**Files:**
- Modify: `rust-server/src/main.rs:139-142` (`InstanceInfo`), `main.rs:767-788` (기존 인스턴스 처리)

**Interfaces:**
- Consumes: `UiMode` (Task 1)
- Produces: `InstanceInfo { port, launch_secret, #[serde(default = "web")] mode: String }`, `enum SecondLaunch { OpenWebWindow, NoticeAndExit }`, `fn second_launch_action(prev_mode: &str, requested: UiMode) -> SecondLaunch`

- [ ] **Step 1: Write the failing test** (main.rs tests)

```rust
#[test]
fn second_launch_actions() {
    assert_eq!(second_launch_action("web", UiMode::Web), SecondLaunch::OpenWebWindow);
    assert_eq!(second_launch_action("web", UiMode::Native), SecondLaunch::NoticeAndExit);
    assert_eq!(second_launch_action("native", UiMode::Web), SecondLaunch::NoticeAndExit);
    assert_eq!(second_launch_action("native", UiMode::Native), SecondLaunch::NoticeAndExit);
    assert_eq!(second_launch_action("", UiMode::Web), SecondLaunch::OpenWebWindow); // 옛 instance.json(mode 없음) = web
}

#[test]
fn old_instance_json_reads_as_web() {
    let info: InstanceInfo = serde_json::from_str(r#"{"port":8000,"launch_secret":"x"}"#).unwrap();
    assert_eq!(info.mode, "web");
}
```

- [ ] **Step 2:** 실패 확인.
- [ ] **Step 3:** 구현. 새 인스턴스는 `mode`에 `"web"`/`"native"`를 적는다. `NoticeAndExit` 문구(`both!`): 이미 전용 화면/웹 화면으로 열려 있다는 안내. 콘솔에 찍고, Windows에서는 기존 `show_startup_error_dialog`와 같은 MessageBoxW 경로를 정보 아이콘(`MB_ICONINFORMATION`)으로 쓰는 `show_info_dialog(text)`를 더한다. 종료 코드 0.
- [ ] **Step 4:** 시험 통과 + 기존 시험 전부 통과.
- [ ] **Step 5: Commit** `feat(native): one instance at a time, aware of web/native`

### Task 3: 시작 흐름 나누기 (웹 그대로, 전용은 메인 스레드에 창)

**Files:**
- Modify: `rust-server/src/main.rs:734-960` (`#[tokio::main] async fn main` → `fn main()`)
- Create: `rust-server/src/native/mod.rs` (`#[cfg(feature = "native-ui")]`)

**Interfaces:**
- Produces: `async fn prepare_server(mode: UiMode) -> Prepared` where `struct Prepared { state: Arc<AppState>, listener: TcpListener, port: u16, launch_url: String }` (지금 main의 설정 읽기·인스턴스 처리·바인드·AppState 생성을 옮김); `native::run(rt: tokio::runtime::Handle, state: Arc<AppState>, port: u16) -> Result<(), String>`
- 웹: `rt.block_on(async { let p = prepare_server(UiMode::Web).await; …지금과 같은 출력·브라우저 띄우기·axum::serve… })`.
- 전용: `prepare_server(UiMode::Native)`를 `rt.block_on`으로 끝까지(리스너 바인드 완료) 마친 뒤 `rt.spawn(axum::serve(...))`, 그다음 메인 스레드에서 `native::run`. 창이 닫히면 `main`이 돌아와 프로세스가 끝난다. 전용 모드에서는 `spawn_idle_watchdog`을 부르지 않는다.
- `native-ui` 없이 `UiMode::Native`가 오면 `startup_fail(…, both!("이 실행 파일에는 전용 화면이 없습니다…", …))`.

- [ ] **Step 1:** 기존 시험 전부 통과 상태를 기록(`cargo test --locked` 결과 숫자, 맥에서 main과 같게 실패하는 config 시험 5~6개는 따로 표시).
- [ ] **Step 2:** 옮기기. 출력 문구·순서·종료 동작은 웹에서 한 글자도 바뀌지 않게 한다.
- [ ] **Step 3:** `cargo test --locked`(기능 끔)와 `cargo test --locked --features native-ui` 둘 다 Step 1과 같은 결과.
- [ ] **Step 4:** 수동 확인: 기능 끈 릴리스 빌드를 `--no-browser`로 띄워 `/api/health` 200, 웹 화면 로그인 흐름이 그대로인지.
- [ ] **Step 5: Commit** `refactor: split startup so the native window can own the main thread`

### Task 4: 창구 — `Backend`와 `HttpBackend`

**Files:**
- Create: `rust-server/src/native/backend.rs`
- Modify: `rust-server/src/notes.rs:44-63` (`NoteSummary`, `NoteContent`에 `Deserialize` 더하기; `mtime_ns`는 `#[serde(skip)]` 그대로라 기본값 필요 → `#[serde(skip, default)]`)

**Interfaces:**
- Consumes: `notes::{NoteSummary, NoteContent}`
- Produces:

```rust
pub trait Backend: Send + Sync + 'static {
    fn list_notes(&self) -> Result<NoteList, BackendError>;
    fn get_note(&self, path: &str) -> Result<NoteContent, BackendError>;
}
pub struct NoteList { pub notes: Vec<NoteSummary>, pub truncated: bool }
#[derive(Debug, Clone, PartialEq)]
pub enum BackendError { Conflict, NotFound, SettingsBusy, Unauthorized, TooLarge, Timeout, Server(String), Network(String) }
pub fn error_from_status(status: u16, detail: Option<String>) -> BackendError; // 409 Conflict, 404 NotFound, 503 SettingsBusy, 401 Unauthorized, 413 TooLarge, 그 밖 Server(detail 또는 "HTTP n")
pub fn note_url_path(path: &str) -> String; // 웹 client.ts와 같게: 조각마다 퍼센트 인코딩, '/'는 유지
pub struct HttpBackend { /* rt: tokio::runtime::Handle, base: String, token: String, lang: Arc<…>, client: reqwest::Client */ }
impl HttpBackend { pub fn new(rt: tokio::runtime::Handle, port: u16, token: String) -> Self }
```

  `HttpBackend` 메서드는 작업 스레드에서 불린다는 전제로 `rt.block_on`을 쓴다(메인·런타임 스레드에서 부르면 안 됨 — 문서 주석에 적기). 헤더 `X-StudyMD-Token`, `X-MTL-Lang`, 시간 제한 30초 → `Timeout`. `x-notes-truncated: 1|true` → `truncated`.
  토큰은 `native::run`이 `state.session_token`을 프로세스 안에서 넘긴다(밖으로 내보내지 않음).

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn status_codes_map_to_kinds() {
    assert_eq!(error_from_status(409, None), BackendError::Conflict);
    assert_eq!(error_from_status(404, None), BackendError::NotFound);
    assert_eq!(error_from_status(503, Some("busy".into())), BackendError::SettingsBusy);
    assert_eq!(error_from_status(401, None), BackendError::Unauthorized);
    assert_eq!(error_from_status(413, None), BackendError::TooLarge);
    assert_eq!(error_from_status(500, Some("boom".into())), BackendError::Server("boom".into()));
    assert_eq!(error_from_status(418, None), BackendError::Server("HTTP 418".into()));
}

#[test]
fn note_paths_encode_like_the_web_client() {
    assert_eq!(note_url_path("a b/한글#1.md"), "a%20b/%ED%95%9C%EA%B8%80%231.md");
    assert_eq!(note_url_path("x%y.md"), "x%25y.md");
}

#[test] // main.rs tests 모듈의 TmpDir·test_state 재사용; 127.0.0.1:0 에 axum::serve 를 띄워 진짜 HTTP로
fn http_backend_roundtrips_odd_paths() {
    // 노트 "a b/한글#1.md" 를 만들고 list_notes() 에 그 경로가 있고 get_note() 내용이 같음.
    // 틀린 토큰으로 만든 HttpBackend 는 Err(BackendError::Unauthorized).
}
```

- [ ] **Step 2:** 실패 확인(`cargo test --locked --features native-ui backend`).
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** 통과 + 기능 끈 시험도 통과(Deserialize 추가가 웹 응답을 바꾸지 않는지 기존 응답 시험으로 확인).
- [ ] **Step 5: Commit** `feat(native): Backend trait and HTTP implementation`

### Task 5: 화면을 막지 않는 요청 (`Pending`)

**Files:**
- Create: `rust-server/src/native/jobs.rs`

**Interfaces:**
- Produces: `pub struct Pending<T>`; `pub fn spawn_job<T: Send + 'static>(ctx: &egui::Context, f: impl FnOnce() -> T + Send + 'static) -> Pending<T>` (std 스레드에서 `f`를 돌리고 결과를 채널로, 끝나면 `ctx.request_repaint()`); `impl<T> Pending<T> { pub fn poll(&mut self) -> Option<T> }` (한 번만 `Some`).

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn pending_delivers_once() {
    let ctx = egui::Context::default();
    let mut p = spawn_job(&ctx, || 7);
    let got = (0..200).find_map(|_| { std::thread::sleep(std::time::Duration::from_millis(5)); p.poll() });
    assert_eq!(got, Some(7));
    assert_eq!(p.poll(), None);
}

#[test]
fn dropped_pending_does_not_panic() {
    let ctx = egui::Context::default();
    let p = spawn_job(&ctx, || { std::thread::sleep(std::time::Duration::from_millis(50)); 1 });
    drop(p);
    std::thread::sleep(std::time::Duration::from_millis(100)); // 작업 스레드가 보내기에 실패해도 패닉 없음
}
```

- [ ] **Step 2:** 실패 확인. **Step 3:** 구현(보내기 실패는 무시). **Step 4:** 통과. **Step 5: Commit** `feat(native): background jobs that never block the UI`

### Task 6: 화면 설정 파일과 한글 글꼴

**Files:**
- Create: `rust-server/src/native/prefs.rs`, `rust-server/src/native/fonts.rs`
- Modify: `rust-server/build.rs` (생성 코드에 `pub const ASSET_PATHS: &[&str]` 추가 — 웹 동작 영향 없음)

**Interfaces:**
- Produces: `#[derive(Default, Serialize, Deserialize)] pub struct NativePrefs { pub language: Option<String>, pub theme: Option<String>, pub web_history_notice_shown: bool }`; `pub fn load_prefs(data_dir: &Path) -> NativePrefs` (`native-ui.json`, 없거나 깨지면 기본값); `pub fn save_prefs(data_dir: &Path, p: &NativePrefs) -> std::io::Result<()>` (`config::atomic_write_bytes`); `pub fn korean_font_candidates() -> Vec<PathBuf>` (Windows `C:\Windows\Fonts\malgun.ttf`; 맥 `/System/Library/Fonts/AppleSDGothicNeo.ttc`, `/System/Library/Fonts/Supplemental/AppleGothic.ttf`; 리눅스 `/usr/share/fonts/truetype/nanum/NanumGothic.ttf`); `pub fn embedded_d2coding() -> Option<Vec<u8>>` (`ASSET_PATHS`에서 `assets/D2Coding-Regular-`로 시작하는 것, gzip이면 풀기); `pub fn install_fonts(ctx: &egui::Context)` (운영체제 한글 글꼴 → 없으면 D2Coding을 Proportional·Monospace 뒤쪽 대체 글꼴로).

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn prefs_roundtrip_and_missing_file() {
    let dir = tempdir_in_target();               // 기존 시험의 TmpDir 방식
    assert!(!load_prefs(&dir).web_history_notice_shown);
    save_prefs(&dir, &NativePrefs { web_history_notice_shown: true, ..Default::default() }).unwrap();
    assert!(load_prefs(&dir).web_history_notice_shown);
}

#[test]
fn prefs_corrupt_file_gives_defaults() {
    let dir = tempdir_in_target();
    std::fs::write(dir.join("native-ui.json"), b"{not json").unwrap();
    assert!(!load_prefs(&dir).web_history_notice_shown);
}

#[test]
fn embedded_d2coding_is_a_truetype_font() {
    let b = embedded_d2coding().expect("D2Coding is in the embedded web assets");
    assert_eq!(&b[..4], &[0x00, 0x01, 0x00, 0x00]);
}
```

- [ ] **Step 2:** 실패 확인. **Step 3:** 구현. **Step 4:** 통과. **Step 5: Commit** `feat(native): native-ui.json prefs and Korean fonts`

### Task 7: 첫 화면 — 목록·열기·미리보기·한글 입력

**Files:**
- Create: `rust-server/src/native/app.rs` (eframe `App`), `rust-server/src/native/preview.rs`, `rust-server/src/native/i18n.rs`
- Modify: `rust-server/src/native/mod.rs` (`run`)

**Interfaces:**
- Consumes: `Backend`, `spawn_job`/`Pending`, `NativePrefs`, `install_fonts`
- Produces: `pub struct NativeApp<B: Backend>`; `impl NativeApp<B> { pub fn new(backend: Arc<B>, prefs: NativePrefs, data_dir: PathBuf) -> Self }`; `pub fn preview_blocks(md: &str) -> Vec<Block>` where `pub enum Block { Heading { level: u8, text: String, src: Range<usize> }, Paragraph { spans: Vec<Span>, src: Range<usize> }, ListItem { depth: u8, spans: Vec<Span>, src: Range<usize> }, Code { lang: String, text: String, src: Range<usize> }, Rule }` and `pub struct Span { pub text: String, pub bold: bool, pub italic: bool, pub code: bool }` (pulldown-cmark offset iterator; PR 1 범위는 이 다섯 가지, 나머지 문법은 원문 그대로 Paragraph로).
- 화면: 왼쪽 노트 목록(서버 순서, 이름), 가운데 분할(왼쪽 `TextEdit::multiline` 편집, 오른쪽 미리보기), 위쪽 띠에 노트 이름. 저장은 PR 2(이번엔 "저장은 아직 안 됨" 표시를 띄움). 처음 열 때 `web_history_notice_shown == false`면 웹 채팅 기록 안내를 한 번 보이고 `true`로 저장. 문구는 `native/i18n.rs`(한·영 표, 언어는 prefs → 없으면 운영체제 로캘).

- [ ] **Step 1: Write the failing tests** (`egui_kittest`, 가짜 `Backend`)

```rust
#[test]
fn preview_blocks_keep_source_ranges() {
    let md = "# 제목\n\n**굵게** 와 `코드`\n\n- 하나\n";
    let b = preview_blocks(md);
    assert!(matches!(&b[0], Block::Heading { level: 1, text, src } if text == "제목" && &md[src.clone()] == "# 제목\n"));
    assert!(matches!(&b[1], Block::Paragraph { spans, .. } if spans[0].bold && spans.iter().any(|s| s.code)));
    assert!(matches!(&b[2], Block::ListItem { depth: 0, .. }));
}

#[test]
fn shows_note_list_and_opens_a_note() {
    // FakeBackend: 노트 2개("가.md", "나.md"), get_note("나.md") 내용 "# 나\n본문"
    // harness.run() 뒤 "가"와 "나" 라벨이 보임; "나" 클릭 → 편집 칸 내용이 "# 나\n본문", 미리보기에 "나" 제목
}

#[test]
fn ime_commit_inserts_once() {
    // 노트를 연 뒤 편집 칸에 포커스, 이벤트 순서: Ime(Enabled), Ime(Preedit("ㅎ")), Ime(Preedit("한")), Ime(Commit("한")), Ime(Preedit("ㄱ")), Ime(Preedit("글")), Ime(Commit("글")), Ime(Disabled)
    // 편집 칸 끝 텍스트가 정확히 "한글"로 끝나고 "한한"·"글글"이 없음
}

#[test]
fn enter_during_composition_does_not_add_newline() {
    // Preedit("한") 상태에서 Key::Enter 누름 → 줄바꿈이 조합 글자보다 먼저 들어가지 않음(결과에 "\n한" 없음)
}

#[test]
fn web_history_notice_shows_once() {
    // prefs 기본값 → 안내 문구 보임 → 닫기 → 새 NativeApp(같은 data_dir) → 안내 없음
}
```

- [ ] **Step 2:** 실패 확인(`cargo test --locked --features native-ui native::`).
- [ ] **Step 3:** 구현. `native::run`은 `eframe::run_native("My Tiny Library", options, …)`; 창 아이콘은 `frontend/public/icon-192.png`(`include_bytes!`); 시작 시 `install_fonts`.
- [ ] **Step 4:** 통과. 맥에서 `--native`로 실제 띄워 목록·열기·한글 타자(두벌식) 직접 확인, 결과를 메모.
- [ ] **Step 5: Commit** `feat(native): first window — note list, open, preview, Korean input`

### Task 8: 측정 — 메모리·큰 노트·그리기 백엔드

**Files:**
- Create: `rust-server/tests/native_large_note.rs` (`#[ignore]` 측정 시험), `scripts/native/measure-mem.sh` (맥), `scripts/native/make-large-note.py` (550 KB 시험 노트: 제목·문단·목록·코드·표가 섞인 한글 문서, 고정 시드)
- Modify: `docs/superpowers/specs/2026-12-23-native-ui-design.md` (10절에 결정 기록)

- [ ] **Step 1:** `native_large_note.rs`: 550 KB 노트를 연 `NativeApp`에 키 입력 200번(한 글자씩)을 넣고 프레임마다 걸린 시간을 재서 평균·95%·최대를 출력. 기준: 95% ≤ 16 ms면 `TextEdit` 유지, 아니면 PR 2에서 자체 편집기(설계 5-3).
- [ ] **Step 2:** `measure-mem.sh`: 임시 데이터 폴더(휴대용 모드 규칙은 `config.rs:790` 참고)에 시험 노트를 넣고 `--native`로 띄워 10초 뒤·노트 연 뒤·200타 뒤 RSS(`ps -o rss=`)를 찍는다.
- [ ] **Step 3:** glow 빌드와 `native-wgpu` 빌드 각각 측정: 릴리스 실행 파일 크기(기능 끈 빌드 대비 증가분), 위 RSS 세 값, 큰 노트 프레임 시간.
- [ ] **Step 4:** 결과로 기본 백엔드와 편집기 방식을 정해 설계 10절에 적고(숫자 포함), 고르지 않은 쪽 기능은 남기지 않는다(`native-wgpu`를 지우거나 반대로).
- [ ] **Step 5: Commit** `test(native): large-note and memory measurements; pick backend`

### Task 9: CI — 기능 켠 빌드·시험과 Windows 시험판

**Files:**
- Modify: `.github/workflows/ci.yml`

- [ ] **Step 1:** 리눅스 작업에 `cargo test --locked --features native-ui` 단계 추가(필요한 시스템 라이브러리 설치 단계 포함 — 어떤 apt 패키지인지 적고, 이 설치도 승인 범위인지 Task 0 보고서에 포함).
- [ ] **Step 2:** Windows 작업에 `cargo test --locked --features native-ui`와 `cargo build --release --locked --features native-ui` 추가, 실행 파일을 `actions/upload-artifact`(기존과 같은 방식으로 커밋 해시 고정)로 `MyTinyLibrary-native-test.exe` 이름으로 올린다(보관 7일).
- [ ] **Step 3:** 배포 워크플로(`release.yml`)는 건드리지 않는다.
- [ ] **Step 4:** PR을 올려 CI 통과 확인.
- [ ] **Step 5: Commit** `ci: native-ui build, tests and Windows test artifact`

### Task 10: 계속/중단 관문

- [ ] **Step 1:** PR 설명에 측정표(맥: 크기 증가, RSS 3값, 프레임 시간 / Windows: 비워 둠)와 대조표에서 이번에 끝낸 줄(없음 — PR 1은 위험 확인용)을 적는다.
- [ ] **Step 2:** 사용자에게 Windows 확인 방법을 쉬운 말로 안내: CI 시험판 내려받기 → `MyTinyLibrary-native-test.exe --native` 실행 → 작업 관리자에서 메모리(노트 열기 전·550 KB 노트 연 뒤) → 한글로 문장 몇 줄 쓰기(조합 중 Enter·Backspace 포함) → 결과 알려 주기.
- [ ] **Step 3: 멈춘다.** 사용자의 Windows 결과와 계속/중단 결정을 받기 전에는 PR 2 계획을 쓰지 않는다. 중단 기준(Global Constraints)에 걸리면 Slint 검토를 함께 보고.

---

## PR 2~8 개요 (각각 PR 1 결과를 보고 별도 계획서로)

| PR | 범위 (대조표 절) | 먼저 확인할 위험 |
|---|---|---|
| 2 편집기 | §4, §5(서식·표·그림·상태 줄), §17 저장 전체 | 저장 큐·충돌·응답 없는 저장을 웹과 같은 시험으로 |
| 3 미리보기 | §6 전체, §5(각주 카드·이동·분할 맞춤·노트 안 찾기), §3 노트 안 찾기 | 원문 위치 대응, 허용 HTML |
| 4 사이드바 | §2, §3, §14, §16 | 끌어 놓기 옮기기, 긴 목록 |
| 5 채팅 | §7, §8, §9, §10 | SSE 사건 규칙, 부분 스크랩 범위 |
| 6 설정·링크 | §11, §12, §13, §15, §18, §19, §20 | 테마 4종 색, 위키링크 규칙 |
| 7 수식 | §6 수식 | RaTeX/latex-rust 보안 점검·비교 |
| 8 대조·전환 | 전 항목, Windows·맥 | 사용자 승인 뒤 기본값 전환 |
