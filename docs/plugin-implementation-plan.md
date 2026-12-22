# My Tiny Library — 공식 플러그인 시스템 단계별 구현 계획서

> **상태: 확정안 (2026-12-22)** — 모든 핵심 정책 확정 완료. Phase 0부터 순차 구현 가능.

---

## 1. 한눈에 보는 결정 사항

| 항목 | 확정 내용 |
| :--- | :--- |
| **운영 범위** | 직접 제작·관리하는 **공식 플러그인 전용** (`studymd-ai/plugins/` 폴더에서 본체와 함께 관리) |
| **설치·관리 UX** | 설정창 **`[플러그인]` 탭에서 클릭 한 번으로 설치 · 켜기/끄기 · 삭제** (GitHub 공식 목록 + SHA256 무결성 검증) |
| **플러그인 #1 (링크·그래프)** | 좌측 탭(`노트`/`목차`)은 건드리지 않고, **열려 있는 노트 상단바**에 백링크(`🔗 N`)·`그래프` 버튼 배치 |
| **플러그인 #2 (음성 대화)** | **OpenAI/Gemini 음성 API + 로컬/커스텀 음성 서버(OpenAI 호환 주소·목소리/속도 설정)** 지원. 대화 전체는 **`음성대화/` 폴더에 날짜별 새 노트로 자동 저장**만 제공 |
| **플러그인 #3 (에이전트·MCP)** | 기본은 **읽기 자동 / 쓰기·외부 실행은 매번 확인**, 설정에서 **도구별 "앞으로 묻지 않기(자동 허용)"** 지원 |
| **플러그인 #4 (SQLite·RAG)** | 기본은 **API(OpenAI/Gemini) + 로컬 Ollama 임베딩** 지원(경량). 자체 로컬 AI 모델 내장형 완전 오프라인 RAG는 **추후 별도 플러그인**으로 확장 |

---

## 2. 설계 원칙

1. **본체 초경량 유지 (~5.2 MB)**: 본체(`MyTinyLibrary`)에는 SQLite, ONNX, WASM 런타임 등 무거운 의존성을 넣지 않는다.
2. **2트랙 플러그인 구조**:
   - **UI 플러그인 (`JS + CSS`)**: 브라우저 안에서 실행. OS 구분 없이 단일 패키지로 Windows·macOS 공용 배포.
   - **사이드카 / MCP 플러그인 (로컬 프로세스)**: 무거운 로컬 엔진(SQLite/RAG, MCP)용. UI 플러그인과 함께 하이브리드로 구성.
3. **보안 유지**:
   - 기존 CSP(`script-src 'self'`, `connect-src 'self'`)를 완화하지 않는다. 플러그인 정적 파일은 로컬 Rust 서버가 `/plugins/:id/*`로 서빙한다.
   - 공식 `registry.json`의 **SHA256 해시 검증** 통과 시에만 설치한다.
4. **장애 격리**: 플러그인 로드 실패·오류 시 본체 편집/채팅은 영향 없이 동작한다(`ErrorBoundary` + 실패 플러그인 자동 비활성화 안내).
5. **로컬 `.md` 호환성**: 사용자가 읽을 기록(음성 대화 등)은 일반 `.md` 노트로 저장하고, 검색 DB·캐시는 노트 폴더가 아닌 `<data_dir>/plugins/<id>/data/`에 분리 저장한다.

---

## 3. 저장소 및 데이터 폴더 구조

### 3.1 소스 저장소 (`studymd-ai/`)
```text
studymd-ai/
├── frontend/               # 본체 React 앱 (+ src/plugins/ 로더 & SDK)
├── rust-server/            # 본체 Rust 서버 (+ src/plugins.rs, src/mcp.rs)
├── installer/              # Windows 설치 마법사
├── docs/
│   └── plugin-implementation-plan.md
└── plugins/                # 공식 플러그인 모음
    ├── registry.json       # 공식 플러그인 목록(버전, 설명, OS별 다운로드 URL, SHA256)
    ├── mtl-links-graph/    # Phase 1: 링크 · 백링크 · 그래프뷰 (UI)
    ├── mtl-voice-chat/     # Phase 2: 음성 대화 + 자동 기록 (UI)
    ├── mtl-agent-mcp/      # Phase 3: 에이전트 · MCP 연동 (UI + MCP)
    └── mtl-rag-search/     # Phase 4: SQLite · RAG 검색 (사이드카/MCP + UI)
```

### 3.2 사용자 PC 설치 경로 (`<data_dir>/plugins/`)
기존 데이터 경로(`%APPDATA%\MyTinyLibrary\data\`, macOS `Application Support/MyTinyLibrary/data/`, 포터블 `data\`) 아래에 저장됩니다.

```text
<data_dir>/
├── settings.json
└── plugins/
    ├── installed.json              # 설치 목록, enabled 여부, 버전, 검증 해시
    └── <plugin-id>/
        ├── manifest.json           # 플러그인 메타데이터·권한·진입점
        ├── main.js                 # UI 진입점 (export function activate(api))
        ├── style.css               # 선택 스타일시트
        ├── config.json             # 플러그인 전용 설정 (settings.json과 분리)
        ├── bin/                    # 사이드카 실행 파일 (Phase 3~4)
        └── data/                   # 플러그인 전용 캐시·DB (예: index.db)
```

---

## 4. 단계별 상세 구현 계획

### Phase 0: 플러그인 공통 기반 (로더 · SDK · 원클릭 설치 UI)

#### 목표
- 설정창 `[플러그인]` 탭에서 공식 플러그인 목록 조회 → **클릭 한 번으로 설치 / 켜기·끄기 / 삭제** 가능.
- 활성화된 UI 플러그인이 안전하게 로드되어 앱의 지정된 위치(슬롯)에 버튼·팝오버·모달을 붙일 수 있음.

#### `manifest.json` 규격
```json
{
  "id": "mtl-links-graph",
  "name": "링크 · 백링크 · 그래프뷰",
  "description": "위키링크([[노트]])와 백링크, 노트 연결 그래프를 추가합니다.",
  "version": "0.1.0",
  "min_app_version": "1.1.0",
  "kind": "ui",
  "entry": "main.js",
  "style": "style.css",
  "permissions": ["notes:read", "ui:noteHeader", "ui:modal"],
  "sidecar": null
}
```
- `id`: 영소문자·숫자·하이픈만 허용 (`^[a-z0-9-]+$`) — 경로 탈출 차단.
- `kind`: `"ui"` | `"sidecar"` | `"hybrid"`.

#### Rust 서버 변경 (`rust-server/src/plugins.rs` 신규 + `main.rs`)
- `GET /api/plugins`: 설치된 플러그인 목록, 활성화 상태, 로드 오류 반환
- `GET /api/plugins/registry`: 공식 `registry.json` 조회 (설정창 `[플러그인]` 탭을 열 때만 요청, 실패 시 오프라인 안내)
- `POST /api/plugins/install`: `{ id }` → 레지스트리 URL 다운로드 → **SHA256 검증** → 임시 폴더 압축 해제 → 원자적 교체
- `POST /api/plugins/:id/toggle`: `{ enabled: bool }`
- `DELETE /api/plugins/:id`: 플러그인 삭제 (`keep_data` 옵션으로 설정/DB 보존 가능)
- `GET/PUT /api/plugins/:id/config`: 플러그인별 `config.json` 원자적 읽기/쓰기
- `GET /plugins/:id/*file`: 활성화된 플러그인의 JS/CSS 정적 서빙 (`security_middleware` 통과, 경로 탈출 검증, `Cache-Control: no-cache`)

#### 프론트엔드 SDK (`frontend/src/plugins/`)
- `main.js`는 `export function activate(api)` / `export function deactivate()`를 구현.
- React 버전 충돌을 피하기 위해 UI 마운트는 **순수 DOM 엘리먼트(`mount(el)`)** 전달 방식 사용.
- **UI 슬롯**:
  - `api.ui.registerNoteHeaderAction({ id, label, icon, badge?, onClick })` — **열려 있는 노트 상단바** 버튼 (Phase 1 백링크/그래프용)
  - `api.ui.registerTopBarAction({ id, label, icon, onClick })` — 앱 상단바 버튼 (Phase 2 음성 대화용)
  - `api.ui.registerChatSwitch({ id, label, checked, onChange })` — 채팅 상단 스위치 (Phase 4 전체 도서관 RAG용)
  - `api.ui.registerSearchMode({ id, label, search(query) })` — 좌측 검색창 모드 확장 (Phase 4 의미 검색용)
  - `api.ui.openPopover(anchorEl, mount)` / `api.ui.openModal({ title, mount })` / `api.ui.showToast(msg)`
- **노트 · 에디터 · 설정 API**:
  - `api.notes.list()`, `api.notes.read(path)`, `api.notes.create(path, content)`, `api.notes.save(path, content)` *(기존 `SaveQueue`·`base_mtime` 보호 경유)*
  - `api.notes.getActive()`, `api.notes.onActiveChange(cb)`, `api.notes.onContentChange(cb)`, `api.notes.open(path, { line? })`
  - `api.editor.registerCompletion(...)`, `api.preview.onClickLink(handler)`
  - `api.config.get()` / `api.config.set(obj)`

#### 완료 기준 (Phase 0)
- 테스트용 더미 UI 플러그인을 설정창에서 원클릭 설치 → 노트 상단바 버튼 표시 → 토글 OFF 시 버튼 사라짐 → 삭제 시 폴더 정리 확인.
- 잘못된 JS를 넣은 플러그인이 있어도 본체 앱이 깨지지 않고 오류 토스트만 표시.

---

### Phase 1: 플러그인 #1 — 링크 · 백링크 · 그래프뷰 (`mtl-links-graph`)

#### 사용자 경험
1. **위키링크 (`[[노트 이름]]`, `[[노트 이름|표시글]]`)**:
   - 에디터에서 `[[`를 입력하면 내 노트 목록 자동완성 팝업 표시.
   - 미리보기에서 위키링크 클릭 시 해당 노트로 즉시 이동(없는 노트면 새 노트 생성 확인).
2. **백링크 (노트 상단바)**:
   - 좌측 사이드바(`[노트] · [목차]`)는 그대로 유지.
   - 열려 있는 노트의 상단바에 **`🔗 3`** 형태의 버튼 표시 → 클릭 시 현재 노트를 참조하는 노트 목록과 주변 문장을 팝오버로 표시, 클릭 시 해당 노트로 점프.
3. **그래프뷰 (노트 상단바)**:
   - 노트 상단바의 **`그래프`** 버튼 클릭 시 화면 중앙 모달로 전체 노트 연결 지도 표시(Canvas 2D 경량 렌더링).
   - 폴더별 색상, 검색 필터, 확대/축소, 노드 클릭 시 해당 노트 열기.

#### 본체 최소 지원
- 노트가 수천 개일 때도 빠르게 링크를 수집할 수 있도록 `GET /api/notes/links` 경량 스캔 API 1개 추가(각 `.md`에서 `[[...]]` 패턴만 추출해 JSON 반환 — 외부 크레이트 불필요).

---

### Phase 2: 플러그인 #2 — TTS/STT 대화형 질의응답 + 자동 기록 (`mtl-voice-chat`)

#### 사용자 경험
1. **음성 대화 시작**: 상단바(또는 채팅창 옆) 마이크 버튼으로 음성 대화 모드 시작/종료.
2. **음성 엔진 설정 (플러그인 설정 화면)**:
   - **클라우드 고품질 음성**: 기존 설정된 **OpenAI / Gemini API 키** 사용 (목소리 선택, 말하기 속도 조절).
   - **로컬 · 커스텀 음성 모드**: OpenAI 호환 로컬 STT/TTS 서버 주소(`http://localhost:...`) + 원하는 **목소리 이름 / 모델명 / 속도** 입력.
     - 로컬 LLM(Ollama) 사용자 및 커스텀 목소리(Kokoro, Whisper 서버, XTTS, GPT-SoVITS 등) 튜닝 사용자 모두 본체 용량 증가 없이 바로 연동.
3. **대화 전체 자동 기록 (단순·안전 설계)**:
   - 음성 대화를 시작하면 전용 폴더(기본값: `음성대화/`, 플러그인 설정에서 변경 가능)에 **`YYYY-MM-DD_HHmm_음성대화.md`** 새 노트를 자동 생성.
   - *"현재 노트에 이어쓰기"* 기능은 제공하지 않음(기존 노트 덮어쓰기/충돌 위험 원천 차단, 편집은 사용자가 나중에 직접 진행).
   - 매 턴(사용자 발화 인식 완료 → AI 응답 완료)마다 타임스탬프와 함께 즉시 `.md` 파일에 누적 저장:
     ```markdown
     # 2026-12-22 14:05 음성 대화

     **나 (14:05:12)**: 트랜스포머에서 LayerNorm을 왜 Pre-LN으로 많이 써?

     **AI (14:05:18)**: 학습 초기 그래디언트 안정성 때문입니다...
     ```

#### 본체 최소 변경
- `rust-server/src/llm.rs`에 음성 중계 엔드포인트 2개 추가(CSP `connect-src 'self'` 유지 및 API 키 보호):
  - `POST /api/audio/transcribe` (OpenAI / Gemini / 로컬 OpenAI 호환 STT 주소 지원, 기존 SSRF 가드 재사용)
  - `POST /api/audio/speak` (OpenAI / Gemini / 로컬 OpenAI 호환 TTS 주소 지원)

---

### Phase 3: 사이드카/MCP 런타임 + 플러그인 #3 — 에이전트 · MCP 연동 (`mtl-agent-mcp`)

#### 본체 확장
1. **Tool Calling 루프 (`rust-server/src/llm.rs`)**:
   - Gemini / OpenAI / Anthropic / Ollama 공통 도구 호출 추상화.
   - LLM이 도구 호출 요청 시 SSE `tool_request` 이벤트 전송 → 승인/실행 → 결과를 대화에 붙여 재응답(무한 루프 방지를 위해 최대 턴 수 제한, 기본 8회).
2. **MCP 브릿지 & 사이드카 매니저 (`rust-server/src/mcp.rs`)**:
   - `stdio` (로컬 프로세스) 및 `Streamable HTTP` 방식 MCP 서버 연결.
   - 앱 종료(idle watchdog 포함) 시 실행 중인 모든 자식 프로세스 자동 정리.

#### 안전장치 정책 (확정: C방안)
- **기본 동작**:
  - **읽기 전용 도구** (`search_notes`, `read_note`, `list_folders` 등): 자동 실행(실행 내역은 채팅창에 접힌 카드로 투명하게 표시).
  - **쓰기 · 외부 실행 도구** (`create_note`, `update_note`, 외부 MCP 도구 등): 채팅창에 인라인 확인 카드(`[허용] [거절]`) 표시 후 사용자 승인 시 실행. 노트 수정 시 변경 요약 표시.
- **자동 허용 설정**:
  - 익숙한 사용자가 도구별로 **"앞으로 묻지 않기(자동 허용)"** 스위치를 켜고 끌 수 있음(승인 카드 내 체크박스 + 플러그인 설정 화면에서 일괄 관리).

#### 기본 제공 & 확장
- 내장 로컬 노트 도구(검색·읽기·생성·수정·폴더 목록) + 사용자가 외부 MCP 서버를 설정 화면에서 추가·켜기/끄기.

---

### Phase 4: 플러그인 #4 — SQLite · RAG 검색 고도화 (`mtl-rag-search`)

Phase 0(UI) + Phase 3(사이드카/MCP) 인프라 위에 올라가며, **본체 추가 수정 없이** 동작합니다.

#### 사용자 경험
1. **좌측 검색창 확장**: 기존 `[이름 / 본문]` 옆에 **`[의미(RAG)]`** 모드 추가. 정확한 키워드가 달라도 의미가 유사한 노트와 해당 문단을 바로 찾아 클릭 이동.
2. **AI 채팅창 확장**: 기존 `[현재 노트 참고]` 옆에 **`[내 도서관 전체 참고]`** 스위치 추가. 질문 시 관련 노트 청크 상위 K개를 자동 검색해 컨텍스트로 주입하고, 답변 하단에 **참고한 노트 링크** 표시.

#### 아키텍처 (1안 기본 — 경량)
- **사이드카 엔진 (`mtl-rag-engine`)**:
  - SQLite `FTS5`(키워드) + 벡터 유사도 검색을 결합한 하이브리드 검색.
  - 인덱스 DB는 `<data_dir>/plugins/mtl-rag-search/data/index.db`에 저장(노트 폴더 미오염).
  - 마크다운 헤딩(`# ~ ###`) 기준으로 청킹하고, 파일 `mtime`/해시 비교로 **변경된 노트만 증분 인덱싱**.
  - MCP 도구(`semantic_search`, `find_related_notes`)로도 노출되어 Phase 3 에이전트가 자동 활용.
- **임베딩 엔진 (선택 가능)**:
  - **AI API 임베딩**: 기존 설정된 OpenAI / Gemini API 키 사용(초고속·극소 비용).
  - **로컬 Ollama 임베딩**: 완전 무료·오프라인을 원하는 경우 Ollama 임베딩 모델(`nomic-embed-text`, `bge-m3` 등) 연결.

---

### Phase 4+ (향후 확장): 자체 모델 내장형 오프라인 RAG 플러그인
- API 키도 없고 Ollama도 설치하지 않은 사용자를 위한 **별도 공식 플러그인**(`mtl-rag-offline`, 선택 설치).
- 로컬 임베딩 모델과 추론 엔진을 플러그인 패키지 안에 포함해, 클릭 한 번으로 완전 오프라인 의미 검색 제공(용량 수백 MB 안내 표시).

---

## 5. 빌드 · 배포 파이프라인 (GitHub Actions)

- **UI 플러그인 (Phase 1, 2)**: 번들링 → `.zip` 생성 → GitHub Releases 업로드 + `registry.json`(버전·SHA256) 자동 갱신.
- **사이드카 플러그인 (Phase 3, 4)**: `windows-x64`, `macos-arm64`, `macos-x64` 매트릭스 빌드 → macOS ad-hoc 서명(`codesign -s -`) → `.zip` 업로드 + OS별 `SHA256` 기록.
