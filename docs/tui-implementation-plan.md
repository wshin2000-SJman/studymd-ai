# My Tiny Library — 초경량 Rust TUI (`ratatui`) 구현 계획

> **상태: 중단 (2026-12-21)**
>
> 이 계획의 1단계 전에 화면 견본을 먼저 만들어 써 보았다(ratatui 0.30, 3칸 화면·테마 4종·마크다운 보기·한글 입력 칸, 맥 기본 터미널).
>
> | 확인한 것 | 결과 |
> |---|---|
> | 메모리 | 견본 프로그램 자체 약 2.4 MB(터미널 앱 몫 별도) — 목표보다 가벼움 |
> | 테마·표·코드·할 일·강조 상자 | 터미널에서도 표시 가능 |
> | 사용 편의성 | **"개발자가 아니면 쓰기 어렵다"** — 키보드 위주 조작, 터미널 창에서 실행해야 하는 점이 일반 사용자에게 맞지 않음 |
>
> 결론: 판단 기준(편의성·시인성·보기 좋음)에서 탈락해 **브라우저 버전을 유지**한다. 앞서 해 본 Slint 견본도 브라우저보다 1.3~2.5배 가벼운 데 그쳐 보류했다.
> 다시 검토하려면 "터미널 없이 일반 창으로 뜨는가"를 먼저 해결해야 한다. 아래 계획은 기록으로 남긴다.

## 1. 배경 및 목표

현재 웹 기반 단독 실행 버전(`MyTinyLibrary.exe`)은 Rust 서버 자체는 5–10 MB만 사용하지만, UI를 띄우는 Chromium(Edge/Chrome) 프로세스가 **120–250 MB**의 메모리를 점유합니다.

이 계획은 브라우저 의존성을 제거한 **Rust `ratatui` 기반 TUI 버전**을 추가해, 기존 웹 버전의 핵심 학습 경험(노트 편집·AI 스트리밍 채팅·컬러 테마·이미지 붙여넣기·수식 보기·추가 질문/각주)을 유지하면서 **초경량·즉시 실행** 버전을 제공하는 것을 목표로 합니다.

### 목표 스펙
- **메모리 점유**: 약 **15–30 MB** (브라우저 버전 대비 1/8–1/15)
- **기동 속도**: **50 ms 이내**
- **100% 데이터 호환**: 기존 웹 버전과 동일한 노트 폴더(`Documents/MyTinyLibrary`) 및 설정 파일(`settings.json`) 공유
- **3 OS 지원**: Windows 11(Windows Terminal), macOS(iTerm2/Ghostty/WezTerm/Kitty + `Terminal.app` fallback), Linux

---

## 2. 아키텍처 & 기존 코드 재사용 전략

기존 웹 버전을 깨지 않고 공존할 수 있도록 **`rust-server`의 도메인 로직을 공유 모듈로 분리**하고, TUI는 HTTP/Axum/브라우저 계층 없이 도메인 함수를 직접 호출합니다.

```text
rust-server/
├── Cargo.toml                  # 기존 웹 바이너리(MyTinyLibrary) + TUI 바이너리(MyTinyLibrary-tui) 또는 --tui
└── src/
    ├── config.rs               # [그대로 재사용] ConfigManager, AppSettings, model_presets (Axum 무의존)
    ├── notes_core.rs           # [notes.rs에서 분리] 스캔/읽기/쓰기(mtime 충돌 감지)/검색/휴지통/에셋/통계
    ├── llm_core.rs             # [llm.rs에서 분리] resolve_target, normalize_messages, 스트리밍(mpsc<StreamEvent>)
    ├── main.rs                 # 기존 웹 서버 엔트리포인트
    └── tui/                    # 신규 TUI 모듈
        ├── mod.rs              # 이벤트 루프, 터미널 초기화(AlternateScreen + MouseCapture)
        ├── app.rs              # 전체 앱 상태(패널 포커스, 노트/채팅/모달/선택 상태)
        ├── theme.rs            # 기존 4종 테마(warm-paper, warm-dark, everforest, default-dark) TrueColor RGB
        ├── markdown.rs         # pulldown-cmark 기반 리치 마크다운 렌더링 + 인라인 유니코드 수식
        ├── media.rs            # arboard 클립보드 이미지 붙여넣기 + ratatui-image 렌더링 + 블록 수식 PNG 캐시
        └── ui/                 # 패널별 위젯(sidebar, note_pane, chat_pane, modals)
```

### 재사용 포인트
1. **`config.rs`**: Axum 의존성이 없으므로 그대로 공유. API 키 마스킹, `settings.json` 원자적 저장, 플랫폼별 경로 규칙 동일 유지.
2. **`notes.rs` → `notes_core.rs`**: Axum `Response` 래핑만 `notes.rs`에 남기고, 파일 읽기/쓰기(`base_mtime` 충돌 방지), `.trash` 이동, 본문 검색, `assets/` 이미지 저장, 도서관 등급 통계 계산을 순수 Rust 함수로 분리.
3. **`llm.rs` → `llm_core.rs`**: 현재 `SseSender`로 직렬화하는 부분을 `mpsc::Sender<StreamEvent>`로 분리하면 웹 서버는 SSE로, TUI는 채팅 버퍼로 바로 소비 가능.
4. **4종 컬러 테마 이식**: `frontend/src/index.css`의 RGB 변수를 `ratatui::style::Color::Rgb(r, g, b)` 팔레트로 그대로 이식하여 터미널 기본 테마와 무관하게 동일한 색감 제공.

---

## 3. 기술 스택 (크레이트 선정)

| 영역 | 크레이트 | 선정 이유 |
|---|---|---|
| TUI 프레임워크 | `ratatui`, `crossterm` | 표준 Rust TUI 스택, 24bit TrueColor RGB, `EnableMouseCapture`(클릭/휠/드래그) |
| 마크다운 편집 | `tui-textarea` | `unicode-width` 기반 한글 2칸 전각 폭 처리, Undo/Redo, OS 네이티브 터미널 IME 활용 |
| 마크다운 파싱 | `pulldown-cmark` | 빠르고 가벼운 순수 Rust CommonMark/GFM 파서 (단일 `~` 취소선 오인 방지: `~~`만 취소선) |
| 클립보드 이미지 | `arboard`, `image` | Windows/macOS/Linux 클립보드 이미지 읽기 → PNG 인코딩 후 `notes/assets/` 저장 |
| 이미지 렌더링 | `ratatui-image` | Windows Terminal(Sixel), Ghostty/Kitty/WezTerm(Kitty), iTerm2 자동 감지 + 미지원 터미널 반블록(`▀▄`) fallback |
| 수식 렌더링 | 하이브리드 (자체 유니코드 치환 + `mitex`/`typst-render` 또는 `rex`) | 인라인 `$...$`는 줄 높이를 깨지 않는 유니코드(`x² + α ≤ β`), 블록 `$$...$$`만 PNG 생성 + 해시 캐싱 후 `ratatui-image` 표시 |

---

## 4. UI 레이아웃 및 인터랙션 설계

```text
┌─ My Tiny Library ────────── [Lv.1 소박한 책꽂이] ─ [gemini-3.1-flash-lite] ─ [웜 페이퍼] ─┐
│ 노트 / 목차       │ 시작하기.md [보기/편집]                   │ AI 채팅 [노트참고✓]      │
│ ───────────────  │ ─────────────────────────────────────── │ ──────────────────────── │
│ > 📁 AI 공부      │ # My Tiny Library 시작하기              │ Q: 어텐션 쉽게 설명해줘   │
│   📄 LLM 기초     │                                         │                          │
│   📄 시작하기*    │ 본문 마크다운, 콜아웃, 체크박스,         │ A: 핵심은 쿼리-키-밸류... │
│                  │ 인라인 수식(x² + α ≤ β),                 │                          │
│ [실시간 목차]     │ [블록 수식 / 인라인 이미지 픽셀 표시]    │ [a] 전체 노트 추가       │
│  # 시작하기       │                                         │ [v] 부분 선택 → 추가     │
│  ## 주요 기능     │                                         │ ──────────────────────── │
│                  │                                         │ > 질문 입력... (Enter)   │
└─ [Tab] 패널이동  [e] 편집/보기  [Ctrl+V] 이미지  [f] 추가질문  [Ctrl+S] 저장  [,] 설정 ──┘
```

### 주요 조작 (키보드 + 마우스 병행)
- **패널 전환**: `Tab` / `Shift+Tab` 또는 마우스 클릭
- **노트 보기 ↔ 편집**: `e` (보기 모드에서는 체크박스 클릭/스페이스 토글, 각주 `[^1]` 팝오버 확인)
- **이미지 붙여넣기**: 편집 모드에서 `Ctrl+V` → 클립보드에 이미지가 있으면 `notes/assets/img_YYYYMMDD_HHMMSS.png` 저장 후 마크다운 삽입, 텍스트면 일반 붙여넣기
- **이미지 원본 열기**: 이미지 블록에서 `o` → OS 기본 이미지 뷰어로 열기 (`Terminal.app` 등 저해상도 환경 보완)
- **부분 선택 & 추가 질문**: 마우스 드래그 또는 키보드 `v`(비주얼 선택) → `f`로 추가 질문 모달 → **아래 삽입(접기/콜아웃)** 또는 **주석(`[^1]`)** 반영
- **검색**: `/` (노트 이름 / 전체 본문 토글)
- **설정 모달**: `,` (제공자, API 키, 모델, 4종 테마 실시간 미리보기, 노트 폴더)

---

## 5. 단계별 구현 마일스톤

### Phase 1: 코어 분리 & 3패널 TUI MVP
- [ ] `rust-server/src/notes.rs` → `notes_core.rs`, `llm.rs` → `llm_core.rs` 도메인 로직 분리 (기존 웹 서버 테스트 100% 통과 유지)
- [ ] `tui/theme.rs`: 4종 컬러 테마(`warm-paper`, `warm-dark`, `everforest`, `default-dark`) RGB 팔레트 이식
- [ ] 3패널 기본 레이아웃(노트 트리, `tui-textarea` 편집기, AI 스트리밍 채팅) 및 `Ctrl+S` 저장(`mtime` 충돌 알림 포함)
- [ ] 설정 모달(제공자·API 키·모델·테마 전환)
- **완료 기준**: `MyTinyLibrary-tui` 실행 후 노트 작성·저장, AI 스트리밍 질문, 테마 4종 실시간 전환 동작

### Phase 2: 리치 마크다운 보기 & 학습 워크플로우
- [ ] `pulldown-cmark` 기반 보기 모드(헤더·굵게·기울임·인라인 코드·표·체크박스 토글·콜아웃 `> [!note]`·형광펜 `==강조==`·각주 `[^1]` 팝오버)
- [ ] 단일 물결표(`~`) 숫자 범위가 취소선으로 깨지지 않도록 `~~`만 취소선으로 처리
- [ ] 마우스 드래그 & 비주얼 선택(`v`) → 추가 질문 모달 → 아래 삽입 / 각주(`[^1]`) 삽입
- [ ] 실시간 목차(TOC) 점프, 전체 본문 검색(`/`), 도서관 성장 등급 표시
- **완료 기준**: 웹 버전의 핵심 학습 루프(질문 → 발췌 → 노트 반영 → 각주 확인)가 TUI에서 완결

### Phase 3: 이미지 붙여넣기 & 수식 하이브리드 렌더링
- [ ] `arboard` + `image`: `Ctrl+V` 클립보드 이미지 감지 → `notes/assets/` 저장 및 마크다운 삽입 (Linux Wayland/SSH 실패 시 안전 안내)
- [ ] `ratatui-image`: 노트 내 로컬 이미지 인라인 픽셀 렌더링(Sixel/Kitty/iTerm2 자동 감지 + 반블록 fallback + `o` 외부 뷰어 열기)
- [ ] 인라인 수식(`$...$`) 유니코드 변환기 구현 (`^`, `_`, 그리스 문자, 연산자, 분수 등)
- [ ] 블록 수식(`$$...$$`) PNG 렌더링 + 메모리 해시 캐시 + `ratatui-image` 출력
- **완료 기준**: Windows Terminal 및 macOS(Ghostty/iTerm2)에서 이미지 붙여넣기·표시와 인라인/블록 수식이 정상 렌더링됨

### Phase 4: 크로스플랫폼 실행 경험 & 성능 검증
- [ ] Windows 바로가기 실행 래퍼(`wt.exe --title "My Tiny Library" ...` 우선, 미설치 시 기본 콘솔 fallback)
- [ ] Windows(ClearType + 한글 IME), macOS(`iTerm2`/`Ghostty` + `Terminal.app` fallback), Linux(X11/Wayland) 실기 검증
- [ ] 작업 관리자 / `ps` 기준 메모리 점유(목표 15–30 MB) 및 실행 파일 크기 측정 후 README 갱신
- **완료 기준**: 3 OS에서 크래시 없이 동작하고, 브라우저 버전 대비 메모리 80% 이상 절감 확인

---

## 6. 리스크 및 대응 방안

1. **한글 IME 및 전각(2칸) 커서 밀림**: `tui-textarea` + `unicode-width`를 사용하고, Windows Terminal·macOS에서 한글 입력·백스페이스·줄바꿈 테스트 케이스를 Phase 1에서 우선 검증합니다.
2. **macOS 기본 `Terminal.app` 그래픽 미지원**: `ratatui-image` 자동 반블록 fallback + `o` 키로 OS 미리보기 열기 제공.
3. **블록 수식 엔진의 바이너리 크기 증가**: `typst-render` 계열이 바이너리를 과도하게 키울 경우, Feature flag(`--features math-render`)로 분리하거나 경량 렌더러(`rex` 등)와 크기 비교 후 결정합니다.
4. **웹 버전과 동시 편집 충돌**: 기존 `notes.rs`의 `mtime` 기반 충돌 감지와 `.trash` 안전 삭제를 그대로 공유하므로 데이터 손실 위험이 없습니다.
