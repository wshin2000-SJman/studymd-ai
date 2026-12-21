# 웹 검색 스위치 + 무료 키 + 503 재시도 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 채팅에 웹 검색 스위치를 넣고, 설정의 "무료 키" 표시 하나로 검색 차단·유료 전용 모델 숨김·503 안내를 정리하고, 답 시작 전 503/502/504는 자동 재시도한다.

**Architecture:** 무료·지원 판단은 서버(`config.rs`)에 한 벌, 같은 규칙을 화면(`utils/aiAccess.ts`)에 한 벌 두고 둘 다 테스트한다. 서버는 회사별 요청에 검색 도구를 붙이고, 파서가 출처·검색 흔적을 새 `StreamEvent`로 모아 답 끝에 한 줄로 붙인다. 재시도 안내는 답에 저장되지 않는 SSE `status` 이벤트로 보낸다.

**Tech Stack:** Rust (axum 0.7, reqwest 0.12, serde_json), React 18 + TypeScript + Tailwind, node:test.

**Spec:** `docs/superpowers/specs/2026-12-21-web-search-free-key-design.md` (8절 "설계 검토 후 정한 것" 포함)

## Global Constraints

- 화면·안내 문구는 쉬운 한국어. 아래 고정 문구는 서버·화면이 글자 그대로 같게 쓴다:
  - `FREE_BLOCK_MSG` = `무료 API에서는 웹 검색을 쓸 수 없습니다. 설정에서 '무료 키' 표시를 끄거나 유료 키를 쓰세요.`
  - `UNSUPPORTED_MSG(label)` = `지금 고른 AI({label})는 이 앱에서 웹 검색을 지원하지 않습니다.`
  - `SEARCH_DENIED_MSG` = `웹 검색이 거부되었습니다. 무료 키이거나 검색 한도를 넘었을 수 있습니다. 설정에서 '무료 키'를 표시하면 이 스위치가 꺼집니다.`
  - `SEARCH_OFF_HINT` = ` 웹 검색을 끄고 다시 해 보세요.` (앞 공백 포함, 일반 403/429 안내 끝에 붙임)
  - `NO_SEARCH_LINE` = `(이번 답은 웹 검색 없이 작성되었습니다)`
  - `RETRY_STATUS(n)` = `AI 서버가 붐벼 다시 시도하는 중… ({n}/2)`
  - `FREE_503_HINT` = `무료 키는 서버가 붐빌 때 먼저 거절됩니다. Flash 계열 모델을 쓰면 덜 막힙니다.`
- 웹 검색 지원 회사: `gemini`, `anthropic`, `openrouter`. `openai`·`ollama`·`custom`은 미지원.
- 무료 판단: `free_keys[provider] == true` 또는 (provider == `openrouter` 이고 모델 id가 대소문자 무시 `:free`로 끝남). provider는 `route_model`과 같은 규칙으로 정한 실제 회사. 무료면 모델과 상관없이 검색 차단.
- 재시도: 답 시작 전 HTTP 502·503·504만, 최대 2번, 2초 → 4초. 429·401·403·404는 재시도 안 함. 멈춤을 누르면 즉시 중단.
- 출처: 답 끝 빈 줄 뒤 `출처: [제목](주소), …` 한 줄, 최대 5개, http/https 주소만, HTML 금지.
- 예전 settings.json(새 항목 없음)도 그대로 읽혀야 한다(`#[serde(default)]`).
- 타임아웃 값(120초/90초/300초)은 바꾸지 않는다.
- 명령: 서버 시험 `cd rust-server && ~/.cargo/bin/cargo test`. 화면 시험·빌드 `docker run --rm -v "$PWD/frontend":/app -v studymd-nm:/app/node_modules -w /app node:22-alpine sh -c 'npm test && npm run build'`.

## Review Focus

1. 예전 설정 파일(`free_keys` 없음) → 오류 없이 모두 유료로 읽혀야 한다. → Task 1 테스트 `old_settings_without_free_keys_load`.
2. 출처 제목에 `]`·`[`·줄바꿈, 주소에 `)`·공백이 있어도 마크다운 링크가 깨지지 않아야 한다. `javascript:` 주소는 빠져야 한다. → Task 3 테스트 `footer_escapes_titles_and_urls`.
3. 설정 회사는 gemini인데 모델이 `openrouter/…:free`처럼 다른 회사 접두어를 가진 경우 → 실제 회사(openrouter) 기준으로 무료 판단. → Task 1 `is_free_uses_routed_provider`, Task 5 `isFreeTarget routes by prefix`.
4. 재시도 대기 중 사용자가 멈춤 → 다음 요청을 보내지 않아야 한다. → Task 4에서 대기를 `tx.closed()`와 `select!`로 묶고, 수동 확인 단계에 포함.
5. 스위치를 켠 상태에서 설정에서 "무료 키"를 표시 → 스위치가 자동으로 꺼지고 알림이 한 번만 떠야 한다. → Task 7 수동 확인 단계.

---

### Task 1: 설정 — `free_keys`, 무료 판단, 지원 회사, 유료 전용 모델

**Files:**
- Modify: `rust-server/src/config.rs` (AppSettings, SettingsUpdate, PublicSettings, model_presets 근처, to_public, tests)
- Modify: `rust-server/src/llm.rs` (`update_settings`에 free_keys 반영)

**Interfaces:**
- Produces:
  - `AppSettings.free_keys: HashMap<String, bool>` (`#[serde(default)]`)
  - `SettingsUpdate.free_keys: Option<HashMap<String, bool>>`
  - `PublicSettings.free_keys: HashMap<String, bool>`, `PublicSettings.web_search_providers: Vec<String>`, `PublicSettings.paid_only_models: Vec<String>`
  - `pub const WEB_SEARCH_PROVIDERS: &[&str] = &["gemini", "anthropic", "openrouter"];`
  - `pub fn is_free(settings: &AppSettings, provider: &str, model_id: &str) -> bool`
  - `pub fn paid_only_models() -> Vec<String>` — 접두어 포함 전체 id(예: `gemini/gemini-4-neon`)
- 설계서 5.5의 `{id, free_ok}` 표는 "프리셋 목록은 그대로 + 유료 전용 id 목록"으로 구현한다(같은 정보, 예전 화면·Python 백엔드와 호환).

- [ ] **Step 1: 실패하는 테스트 작성** (config.rs tests)
  - `old_settings_without_free_keys_load`: `serde_json::from_str::<AppSettings>(r#"{"provider":"gemini","model":"gemini/gemini-3.8-flash"}"#)` 성공, `free_keys.is_empty()`, `is_free(&s,"gemini","gemini-3.8-flash") == false`.
  - `is_free_rules`: free_keys `{"gemini":true}` → `is_free(&s,"gemini","x") == true`, `is_free(&s,"anthropic","x") == false`; free_keys 비었을 때 `is_free(&s,"openrouter","meta/llama:FREE") == true`, `is_free(&s,"openrouter","meta/llama") == false`, `is_free(&s,"gemini","foo:free") == false`.
  - `is_free_uses_routed_provider`: `let (p, m) = crate::llm::route_model("openrouter/x/y:free", "gemini"); assert!(is_free(&s, &p, &m));`
  - `public_settings_expose_new_fields`: `to_public` 결과 JSON에 `free_keys`, `web_search_providers == ["gemini","anthropic","openrouter"]`, `paid_only_models`가 있고 `paid_only_models`의 모든 id가 `model_presets()` 어딘가에 있다.
- [ ] **Step 2: 실패 확인** — `cd rust-server && ~/.cargo/bin/cargo test config::` → 컴파일 오류(필드·함수 없음).
- [ ] **Step 3: 구현**
  - 위 필드·상수·함수 추가. `default_with_notes_dir`에 `free_keys: HashMap::new()`.
  - `paid_only_models()` 값: 구글 공식 가격표 https://ai.google.dev/gemini-api/docs/pricing 를 열어 Gemini 프리셋 각각의 무료 요금제 가능 여부를 확인해 유료 전용만 넣는다. 확인 못 하면 설계서 근거대로 `gemini/gemini-4-neon`, `gemini/gemini-4-carbon`만 넣고 주석 `// 미확인: 2026-12-21 2차 자료 기준`을 단다. 다른 회사는 비운다.
  - `model_presets()`의 Gemini 목록은 무료 가능 모델이 위로 오게 순서만 바꾼다(모델 추가·삭제 없음).
  - `update_settings`: `req.free_keys`가 있으면 `KNOWN_PROVIDERS`에 있는 키만 반영(true면 insert, false면 remove).
- [ ] **Step 4: 통과 확인** — `~/.cargo/bin/cargo test` 전부 PASS.
- [ ] **Step 5: 커밋** — `feat(server): free-key flag, web search providers, paid-only models in settings`

### Task 2: 서버 — 웹 검색 요청 플래그, 차단, 회사별 검색 도구

**Files:**
- Modify: `rust-server/src/llm.rs` (ChatStreamRequest, FollowUpStreamRequest, LlmTarget, resolve_target, chat_stream, followup_stream, run_provider_stream, tests)

**Interfaces:**
- Consumes: Task 1 `is_free`, `WEB_SEARCH_PROVIDERS`.
- Produces:
  - `ChatStreamRequest.web_search: bool`, `FollowUpStreamRequest.web_search: bool` (둘 다 `#[serde(default)]`)
  - `LlmTarget { …, free: bool, web_search: bool }`
  - `pub(crate) fn web_search_block(provider: &str, free: bool) -> Option<String>` — 막아야 하면 안내 문구, 아니면 None
  - `pub(crate) fn provider_label(provider: &str) -> &'static str` — gemini→"Gemini", openai→"OpenAI", anthropic→"Claude", openrouter→"OpenRouter", ollama→"Ollama", custom→"사용자 지정"
  - `fn request_body(target: &LlmTarget, system_prompt: &str, messages: &[(String,String)]) -> Value` — run_provider_stream 안의 body 만들기를 회사별로 꺼낸 순수 함수(테스트용)

- [ ] **Step 1: 실패하는 테스트**
  - `web_search_block_rules`: `web_search_block("gemini", true) == Some(FREE_BLOCK_MSG)`, `web_search_block("openai", false)`가 `"OpenAI"`를 담은 UNSUPPORTED_MSG, `web_search_block("anthropic", false) == None`. 무료+미지원(`"ollama", true`)은 UNSUPPORTED_MSG(지원 안 함이 먼저).
  - `request_body_adds_search_tools`: web_search=true일 때
    - gemini body에 `tools == [{"google_search":{}}]`
    - anthropic body `tools[0].name == "web_search"`, `tools[0].max_uses == 5`, `tools[0].type`가 `"web_search_"`로 시작
    - openrouter body에 검색 설정(아래 Step 3에서 고른 방식의 필드)이 있음
    - web_search=false면 세 회사 모두 `tools`/검색 필드 없음.
- [ ] **Step 2: 실패 확인** — `cargo test llm::` 컴파일 오류.
- [ ] **Step 3: 구현**
  - `resolve_target(state, model_override, web_search: bool)`: `free = is_free(&settings, &provider, &model_id)`. web_search가 true이고 `web_search_block(&provider, free)`가 Some이면 `Err(err_resp(BAD_REQUEST, msg))`.
  - 회사별 검색 도구(공식 문서로 최종 확인 후 적용):
    - gemini: `"tools": [{"google_search": {}}]`
    - anthropic: `"tools": [{"type": "<최신 web_search 버전>", "name": "web_search", "max_uses": 5}]` — https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool 의 최신 type 문자열. 필요한 `anthropic-version`/beta 헤더가 있으면 함께.
    - openrouter: https://openrouter.ai/docs/guides/features/plugins/web-search 의 현재 권장 방식(서버 도구 `openrouter:web_search` 또는 `plugins: [{"id":"web","max_results":5}]`). 고른 방식과 이유를 코드 주석 한 줄로.
  - `chat_stream`·`followup_stream`은 `req.web_search`를 넘긴다.
- [ ] **Step 4: 통과 확인** — `cargo test` PASS.
- [ ] **Step 5: 커밋** — `feat(server): web_search flag, free/unsupported guard, provider search tools`

### Task 3: 서버 — 출처·검색 흔적 파싱과 답 끝 한 줄

**Files:**
- Modify: `rust-server/src/llm.rs` (StreamEvent, parse_gemini_line, parse_anthropic_line, parse_openai_line, emit_events, pump_stream, tests)

**Interfaces:**
- Consumes: Task 2 `LlmTarget.web_search`.
- Produces:
  - `StreamEvent::Source { title: String, url: String }`, `StreamEvent::SearchUsed`, `StreamEvent::SearchQuery(String)`, `StreamEvent::SearchError`
  - `pub(crate) fn search_footer(web_search: bool, used: bool, search_error: bool, sources: &[(String, String)], queries: &[String]) -> Option<String>`
  - `pump_stream(resp, idle, tx, parse, web_search: bool)` — 스트림 끝에서 `search_footer` 결과를 마지막 delta로 보낸다.

- [ ] **Step 1: 실패하는 테스트**
  - `parse_search_events`:
    - gemini 줄 `{"candidates":[{"content":{"parts":[{"text":"a"}]},"groundingMetadata":{"webSearchQueries":["날씨"],"groundingChunks":[{"web":{"uri":"https://x.com/a","title":"X"}}]}}]}` → `Delta("a")`, `SearchUsed`, `SearchQuery("날씨")`, `Source{title:"X",url:"https://x.com/a"}` 포함.
    - anthropic `content_block_start`의 `content_block.type == "server_tool_use"` → `SearchUsed`; `content_block.type == "web_search_tool_result"`, `content`가 `[{"type":"web_search_result","url":"https://y.com","title":"Y"}]` → `Source{..}`; `content`가 `{"type":"web_search_tool_result_error","error_code":"too_many_requests"}` → `SearchError`.
    - openai 형식 `{"choices":[{"delta":{"annotations":[{"type":"url_citation","url_citation":{"url":"https://z.com","title":"Z"}}]}}]}` → `SearchUsed`, `Source{..}`.
  - `footer_rules`:
    - `search_footer(false, …) == None`
    - `search_footer(true, true, false, &[("A","https://a.com")], &[]) == Some("\n\n출처: [A](https://a.com)")`
    - 출처 6개 → 앞 5개만, 같은 url 중복은 하나로.
    - `search_footer(true, false, false, &[], &[]) == Some("\n\n(이번 답은 웹 검색 없이 작성되었습니다)")`
    - `search_footer(true, _, true, &[], &[])`는 `SEARCH_DENIED_MSG`를 담은 `"\n\n> "` 인용 한 줄.
    - queries `["a","b"]`가 있으면 출처 줄 다음 줄에 `검색어: a, b`.
  - `footer_escapes_titles_and_urls`: 제목 `"a]b\n[c"` → 링크 텍스트에 `]`·`[`·줄바꿈 없음. url `"https://x.com/p (1)"` → `)`·공백이 `%29`·`%20`으로. url `"javascript:alert(1)"` → 빠짐. `search_footer(true, true, false, &[("J","javascript:alert(1)")], &[]) == None`(검색은 했으나 쓸 출처가 없으면 아무 줄도 붙이지 않음).
- [ ] **Step 2: 실패 확인** — `cargo test llm::` 실패.
- [ ] **Step 3: 구현** — 파서는 새 이벤트를 push만 한다. `emit_events`는 Source/SearchQuery/SearchUsed/SearchError를 화면으로 보내지 않고 `pump_stream`의 지역 상태(sources Vec, queries Vec, used, search_error)에 모은다. 스트림이 정상으로 끝나면 `search_footer`가 Some일 때 그 글을 `delta`로 보내고 `got_answer`에는 영향을 주지 않는다(빈 답 판정은 그대로).
- [ ] **Step 4: 통과 확인** — `cargo test` PASS.
- [ ] **Step 5: 커밋** — `feat(server): collect web sources and append one-line footer`

### Task 4: 서버 — 503 재시도, status 이벤트, 오류 안내

**Files:**
- Modify: `rust-server/src/llm.rs` (send_request, http_error_message, run_provider_stream, tests)

**Interfaces:**
- Consumes: Task 2 `LlmTarget.free/web_search`.
- Produces:
  - `pub(crate) fn retry_delay(status: u16, attempt: u32) -> Option<Duration>` — attempt는 0부터; 502/503/504이고 attempt<2면 `2s * 2^attempt`, 아니면 None
  - SSE 이벤트 `{"type":"status","message":"…"}`
  - `pub(crate) fn search_error_hint(status: u16, body_detail: &str, web_search: bool) -> Option<&'static str>` — 검색 관련이면 `SEARCH_DENIED_MSG`, 일반 403/429+검색 켬이면 `SEARCH_OFF_HINT`, 아니면 None
- [ ] **Step 1: 실패하는 테스트**
  - `retry_delay_rules`: `(503,0)→2s`, `(503,1)→4s`, `(503,2)→None`, `(502,0)→2s`, `(504,0)→2s`, `(429,0)`·`(500,0)`·`(401,0)`·`(403,0)`·`(404,0)`→None.
  - `search_error_hint_rules`: `(403,"Search grounding is not supported",true)`→SEARCH_DENIED_MSG; `(429,"Tool use quota",true)`→SEARCH_DENIED_MSG; `(429,"quota exceeded",true)`→SEARCH_OFF_HINT; `(429,"quota exceeded",false)`→None; `(500,"search",true)`→None.
- [ ] **Step 2: 실패 확인.**
- [ ] **Step 3: 구현**
  - `send_request`가 `builder.try_clone()`으로 최대 3번 보낸다. 실패 응답이 `retry_delay`에 걸리면 응답 본문을 버리고 `{"type":"status","message":RETRY_STATUS(n)}`를 보낸 뒤 `select!{ _ = tx.closed() => return Ok(None), _ = sleep(d) => {} }`.
  - 끝내 실패하면 지금의 `http_error_message` 결과에: 5xx이고 `target.free && provider=="gemini"`면 줄바꿈 + `FREE_503_HINT`; 403/429면 `search_error_hint` 결과(SEARCH_DENIED_MSG는 일반 안내를 대신, SEARCH_OFF_HINT는 끝에 덧붙임).
  - status 이벤트는 답 글자에 들어가지 않는다(delta 아님).
- [ ] **Step 4: 통과 확인** — `cargo test` PASS.
- [ ] **Step 5: 커밋** — `feat(server): retry 502/503/504 before the answer starts, clearer errors`

### Task 5: 화면 — 타입, API, 무료·지원 판단 함수

**Files:**
- Create: `frontend/src/utils/aiAccess.ts`
- Create: `frontend/tests/aiAccess.test.ts`
- Modify: `frontend/src/types.ts` (AppSettings), `frontend/src/api/client.ts` (streamChat, streamFollowUp, consumeSseStream, updateSettings)

**Interfaces:**
- Produces:
  - `AppSettings`에 `free_keys?: Record<string, boolean>`, `web_search_providers?: string[]`, `paid_only_models?: string[]` (선택 항목: Python 백엔드는 안 보냄)
  - `effectiveProvider(model: string, selected: string): string` — 서버 `route_model`과 같은 규칙(접두어 표: gemini/, vertex_ai/→gemini, openai/, anthropic/, openrouter/, ollama/, ollama_chat/→ollama; 선택 회사가 openrouter·custom이면 자기 접두어만)
  - `isFreeTarget(settings: AppSettings, model: string): boolean`
  - `webSearchBlockReason(settings: AppSettings, model: string): string | null` — 미지원이면 UNSUPPORTED_MSG(라벨), 무료면 FREE_BLOCK_MSG, 아니면 null. 라벨은 서버 `provider_label`과 같은 표.
  - `FREE_BLOCK_MSG`, `NO_SEARCH_LINE` 등 Global Constraints 문구를 export
  - `isPaidOnly(settings: AppSettings, model: string): boolean`
  - `streamChat(params & { web_search?: boolean }, callbacks & { onStatus?: (msg: string) => void })`, `streamFollowUp` 동일. `consumeSseStream`이 `type==='status'`를 `onStatus`로 넘긴다.
  - `updateSettings` payload에 `free_keys?: Record<string, boolean>`
- [ ] **Step 1: 실패하는 테스트** (`tests/aiAccess.test.ts`)
  - `effectiveProvider`: `("gemini/gemini-3.8-flash","openai")→"gemini"`, `("openai/gpt","openrouter")→"openrouter"`, `("meta/llama","openrouter")→"openrouter"`, `("plain","anthropic")→"anthropic"`.
  - `isFreeTarget routes by prefix`: settings provider `gemini`, free_keys `{}`, model `openrouter/x:free` → true; free_keys `{gemini:true}`, model `gemini-3.8-flash` → true; model `anthropic/claude` → false.
  - `webSearchBlockReason`: `web_search_providers` 없음 → OpenAI·Gemini 모두 미지원 문구(옛 서버 대비); 지원+무료 → FREE_BLOCK_MSG; 지원+유료 → null; ollama → 미지원 문구.
  - `isPaidOnly`: `paid_only_models: ["gemini/gemini-4-neon"]`, provider gemini, model `gemini-4-neon` 또는 `gemini/gemini-4-neon` → true.
- [ ] **Step 2: 실패 확인** — docker `npm test` → import 오류.
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인** — docker `npm test && npx tsc --noEmit` PASS.
- [ ] **Step 5: 커밋** — `feat(ui): free/support rules and web_search/status in the API client`

### Task 6: 화면 — 설정의 "무료 키" 체크와 모델 목록 표시

**Files:**
- Modify: `frontend/src/components/SettingsModal.tsx`

**Interfaces:**
- Consumes: Task 5 `isPaidOnly`, `updateSettings({ free_keys })`, `AppSettings.free_keys/paid_only_models`.

- [ ] **Step 1: 구현**
  - API 키 입력칸 옆 체크 칸 `무료 키(무료 요금제)` (회사별, ollama·custom 제외). 저장 시 `free_keys`를 함께 보냄.
  - 프리셋 목록 각 모델 옆 작은 표시 `무료 가능`/`유료 전용`(`paid_only_models` 기준, 실시간 목록은 표시 없음).
  - 무료 키가 체크된 회사면 유료 전용 프리셋을 숨기고 목록 아래 `(무료 키라 유료 전용 모델 N개 숨김)`.
  - 저장된 모델이 유료 전용이고 무료 키면 모델 칸 아래 경고 `이 모델은 유료 전용입니다. 무료 키로는 거절될 수 있습니다.`(자동 변경 없음).
- [ ] **Step 2: 확인** — docker `npx tsc --noEmit && npm run build` PASS.
- [ ] **Step 3: 커밋** — `feat(ui): free-key checkbox and paid-only tags in settings`

### Task 7: 화면 — 채팅·따라 묻기의 웹 검색 스위치와 재시도 안내

**Files:**
- Modify: `frontend/src/components/ChatPanel.tsx`, `frontend/src/components/FollowUpModal.tsx`, `frontend/src/App.tsx`

**Interfaces:**
- Consumes: Task 5 `webSearchBlockReason`, `streamChat/streamFollowUp`의 `web_search`·`onStatus`.
- Produces: `ChatPanelProps`에 `settings: AppSettings`, `onToast: (msg: string) => void`; `FollowUpModalProps`에 `settings: AppSettings`, `onToast`. 저장소 키 `studymd_web_search` (`'1'`/`'0'`), 기본 꺼짐. 두 화면이 같은 키를 읽고 쓴다.

- [ ] **Step 1: 구현**
  - 입력창 아래 줄 `🌐 웹 검색` 스위치. `webSearchBlockReason`이 미지원이면 회색, 누르면 그 문구로 `onToast`. 무료면 누를 때 켜지지 않고 `onToast(FREE_BLOCK_MSG)`.
  - 켜진 상태에서 settings·model이 바뀌어 막히게 되면 스위치를 끄고 그 사유로 `onToast` 한 번(같은 사유 반복 알림 없음).
  - 요청에 `web_search: 켬여부` 전달. `onStatus` 글은 답 말풍선 아래 회색 한 줄로 보이고, 첫 delta가 오거나 끝나면 지운다(대화 기록에 저장 안 함).
  - 서버가 400으로 거절하면(화면 판단과 어긋난 경우) 그 문구를 오류로 보여 준다(기존 오류 표시 사용).
  - App.tsx는 `settings`와 `showToast`를 두 컴포넌트에 넘긴다.
- [ ] **Step 2: 확인** — docker `npm test && npx tsc --noEmit && npm run build` PASS.
- [ ] **Step 3: 커밋** — `feat(ui): web search toggle in chat and follow-up with retry status`

### Task 8: 정리와 실제 확인

**Files:**
- Modify: `backend/app/config.py` (MODEL_PRESETS 순서를 Rust와 같게), `CLAUDE.md` (알아둔 함정), `README.md` (주요 기능에 웹 검색 한 줄)

- [ ] **Step 1:** Python `MODEL_PRESETS`를 Rust `model_presets()`와 같은 순서·내용으로. `python3 -c "import ast,sys"`로 문법만 확인(실행 안 함): `python3 -m py_compile backend/app/config.py`.
- [ ] **Step 2:** CLAUDE.md에 한 줄씩: 무료 판단 규칙은 `config.rs::is_free`와 `utils/aiAccess.ts` 두 곳(바꿀 때 함께), 유료 전용 표는 `paid_only_models()`(구글 가격 바뀌면 고침), 재시도 안내는 delta가 아닌 status 이벤트.
- [ ] **Step 3:** 전체 확인 — `cd rust-server && ~/.cargo/bin/cargo test && ~/.cargo/bin/cargo build --release`, docker 화면 `npm test && npm run build`, 다시 `cargo build --release`(새 dist 반영).
- [ ] **Step 4:** 수동 확인(맥에서 `target/release/MyTinyLibrary` 실행, Safari): (a) Gemini 키에 무료 표시 → 스위치 누르면 켜지지 않고 알림, (b) 스위치 켠 뒤 무료 표시 → 자동으로 꺼지고 알림 1번(Review Focus 5), (c) 무료 키 + 모델 목록에서 neon·carbon 숨김과 `숨김 N개` 문구, (d) 공급자를 Ollama로 바꾸면 스위치 회색, (e) 답 생성 중 멈춤이 정상(재시도 대기 중 멈춤은 503을 일부러 만들 수 없으니 코드 리뷰로 확인).
- [ ] **Step 5: 커밋** — `docs: web search notes, presets in sync`
