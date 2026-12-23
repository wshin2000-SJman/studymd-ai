# My Tiny Library — 작업 메모

## 알아둔 함정
- Python 백엔드는 v1.0.4에서 지웠다. 서버는 rust-server 하나다.
- 이 맥에는 node가 없다. 화면 빌드·시험은 도커로 한다(`node:22-alpine`, node_modules는 도커 볼륨 `studymd-nm`을 `/app/node_modules`에 붙인다). Rust는 2026-12-21부터 맥에 있다(`~/.cargo/bin/cargo`, PATH에는 없음).
- 맥에서 서버를 직접 띄우면(`.app` 밖) 노트·설정이 `rust-server/target/release/notes`·`data`에 생긴다. 시험 노트는 거기에 둔다.
- KaTeX·highlight.js는 노트에 수식(`$`)이나 언어가 붙은 코드 블록이 있을 때만 불러온다(`markdownExtrasNeeded`). `vite.config.ts`의 markdown-vendor 묶음에 다시 넣지 않는다.
- Rust 실행 파일 이름은 `MyTinyLibrary`다(`target/debug/MyTinyLibrary`). 패키지 이름 `my-tiny-library`가 아니다.
- Windows 릴리스 빌드에는 콘솔 창이 없다(`windows_subsystem`). 서버는 앱 창이 30초마다 보내는 `/api/health`(헤더 `X-MTL-Heartbeat`)가 3분 끊기면 스스로 꺼진다. `--no-browser`나 `MTL_DEV=1`이면 꺼지지 않는다.
- 화면에 쓰는 그림은 `public/`의 고정 주소 말고 `src/assets`에서 import 한다. 주소에 해시가 붙어야 브라우저에 남은 옛 캐시와 섞이지 않는다.
- "무료 키" 판단 규칙은 두 곳에 있다: rust-server `config.rs::is_free` 와 frontend `utils/aiAccess.ts`. 바꿀 때 두 곳을 함께 고친다.
- 유료 전용 모델 목록은 `config.rs::paid_only_models()` 다(구글 공식 가격표 기준, 2026-12-21). 구글 가격이 바뀌면 고친다.
- 재시도 안내는 글자(delta)가 아니라 SSE `status` 이벤트로 보낸다.
- 웹 검색 스위치는 실제 설정이 다 불러와진 뒤(`settingsLoaded`)에 판단한다. 그 전에 판단하면 저장해 둔 선택이 지워진다.
- settings.json을 못 읽는 동안 읽기는 마지막으로 읽은 설정(`config.load()`), 노트를 만들거나 바꾸는 API는 `try_load`로 503(`settings_busy_msg()`)을 낸다. 새 쓰기 API를 만들면 `notes_root_for_write`를 쓴다.
- 미리보기 `RichMarkdown`은 props가 같으면 다시 그리지 않는다(`sameRender`). 여기에 넘기는 콜백이 글자마다 새로 만들어지면 큰 노트 분할 보기에서 키마다 전체를 다시 그린다(547 KB에서 0.12초). 콜백 안에서 바뀌는 값은 ref로 읽는다.
- 넣을 자리 표시 줄은 `<!-- mtl-drop-spot -->` 이고, 넣기는 모두 `utils/dropSpot.ts`의 `insertAtDropSpot`/`applyDropSpotAnswer`로 한다. AI에게 보낼 노트 글은 `stripDropSpots`를 거친다. 노트 전체를 훑는 검사를 키 입력마다 돌리지 않는다(550 KB 노트).
- 새 화면 문구는 frontend/src/i18n/ko.ts·en.ts 에, 새 서버 사용자용 문구는 i18n::tr / tr! 로 넣는다. 한국어 문구를 비교하거나 고쳐 쓰지 않는다.
- 위키링크(`[[...]]`) 해석 규칙(대소문자·NFC·`.md`·`#`·같은 폴더 우선·`/이름`=맨 위 폴더)은 `frontend/src/utils/wikiLink.ts` 한 곳에만 있다. 서버 `links.rs`는 원본 대상 글자만 모아 준다. 링크·백링크·그래프는 설정의 "추가 기능" 스위치(localStorage `studymd_links_feature`)가 켜졌을 때만 불러온다.
- 플러그인은 `<data_dir>/plugins/<id>/`에 산다(`pkg/`=패키지, 업데이트 때 이것만 바꿈. `config.json`·`data/`는 남김). 파일은 `/api/plugins/files/`로 켜진 것만 내주고, 화면은 `frontend/src/plugins/loader.ts`가 불러온다. 서명은 없다: GitHub 릴리스 `plugins-index`의 목록(HTTPS)에 적힌 크기·SHA-256과 맞아야 설치한다. `MTL_PLUGIN_INDEX_URL`(시험용 목록 주소)은 디버그 빌드에서만 읽는다.
- `/api/audio/*`(음성 글자로/소리로 중계)는 플러그인 `mtl-voice-chat`이 설치돼 있고 켜진 때만 열린다(아니면 404, `audio::PLUGIN_ID`). 새 음성 API도 같은 검사를 거치게 한다.
- 음성 엔진 설정(엔진 OpenAI/Gemini/직접 지정 서버, 목소리, 주소)은 `settings.json`의 `voice`에, 키는 `settings.json`의 `api_keys`(`openai`, `gemini`, `voice_local`)에 둔다. 플러그인 `config.json`에는 절대 넣지 않는다(키가 플러그인 폴더에 남지 않게).
- 플러그인은 서버를 `host.api`로만 부른다(세션 토큰 헤더가 자동으로 붙음). 플러그인 안에서 `fetch`로 직접 부르면 401이 난다.
- 음성 대화 플러그인(`plugins/mtl-voice-chat`): `@ricky0123/vad-web`는 패키지 첫 파일 말고 `dist/real-time-vad.js`에서 불러온다(첫 파일은 WebGPU까지 든 onnxruntime-web 전체를 끌어와 묶음이 4배가 된다). Vite는 글자 그대로 쓴 `new URL('…', import.meta.url)`을 자산으로 바꿔 버리므로 `import.meta.url`을 변수에 담아 쓴다. 브라우저 확인은 `plugins/mtl-voice-chat/e2e/run.sh`(시험 폴더를 `/tmp` 아래 두면 앱이 시스템 폴더라며 거부한다).
- 노트 글은 서버가 BOM 없이 줄바꿈 `\n`으로만 바꿔서 주고, 저장할 때 파일의 원래 줄바꿈(CRLF)과 BOM을 되살린다(`notes::editor_text`/`bytes_for_file`). 화면은 받은 글을 `utils/noteSafety.ts`의 `toEditorText`로 한 번 더 맞출 뿐, 저장할 때 CRLF로 되돌리는 일은 서버만 한다. 편집기에 `\r`이 든 글을 주면 열기만 해도 노트가 "수정됨"이 되어 다시 저장된다.
- 노트 저장은 `base_hash`(내용 해시)로 충돌을 본다. 다른 노트 폴더에서 연 창의 저장은 `root_id`로 412, 읽기 전용 파일은 403이다. `force`여도 이 둘은 막는다.
- 노트 폴더는 서버가 함부로 만들지 않는다(첫 실행·설정 저장 때만). 폴더가 없거나 못 읽으면 `/api/notes`가 503을 주고, 화면 위에 배너가 뜬다(`notes_folder`).
- 버려지는 글(강제 덮어쓰기, 충돌 "다시 불러오기")은 `history::snapshot`으로 `<노트 폴더>/.history/<경로>/<시각>.md`에 먼저 보관한다. 보관에 실패하면 덮어쓰지 않는다.
- 노트 안전 브라우저 확인은 `e2e/note-safety/run.sh`(도커 Playwright, 결과는 `e2e/.work/`).
