# My Tiny Library — 작업 메모

## 알아둔 함정
- 이 맥에는 node·cargo가 없다. 빌드·시험은 도커로 한다(frontend: `node:22-alpine`, rust: `rust:1-slim`).
- Rust 실행 파일 이름은 `MyTinyLibrary`다(`target/debug/MyTinyLibrary`). 패키지 이름 `my-tiny-library`가 아니다.
- Windows 릴리스 빌드에는 콘솔 창이 없다(`windows_subsystem`). 서버는 앱 창이 30초마다 보내는 `/api/health`(헤더 `X-MTL-Heartbeat`)가 3분 끊기면 스스로 꺼진다. `--no-browser`나 `MTL_DEV=1`이면 꺼지지 않는다.
- 화면에 쓰는 그림은 `public/`의 고정 주소 말고 `src/assets`에서 import 한다. 주소에 해시가 붙어야 브라우저에 남은 옛 캐시와 섞이지 않는다.
- "무료 키" 판단 규칙은 두 곳에 있다: rust-server `config.rs::is_free` 와 frontend `utils/aiAccess.ts`. 바꿀 때 두 곳을 함께 고친다.
- 유료 전용 모델 목록은 `config.rs::paid_only_models()` 다(구글 공식 가격표 기준, 2026-12-21). 구글 가격이 바뀌면 고친다.
- 재시도 안내는 글자(delta)가 아니라 SSE `status` 이벤트로 보낸다.
- 웹 검색 스위치는 실제 설정이 다 불러와진 뒤(`settingsLoaded`)에 판단한다. 그 전에 판단하면 저장해 둔 선택이 지워진다.
