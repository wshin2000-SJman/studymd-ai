# My Tiny Library — 작업 메모

## 알아둔 함정
- 이 맥에는 node·cargo가 없다. 빌드·시험은 도커로 한다(frontend: `node:22-alpine`, rust: `rust:1-slim`).
- Rust 실행 파일 이름은 `MyTinyLibrary`다(`target/debug/MyTinyLibrary`). 패키지 이름 `my-tiny-library`가 아니다.
- Windows 릴리스 빌드에는 콘솔 창이 없다(`windows_subsystem`). 서버는 앱 창이 30초마다 보내는 `/api/health`(헤더 `X-MTL-Heartbeat`)가 3분 끊기면 스스로 꺼진다. `--no-browser`나 `MTL_DEV=1`이면 꺼지지 않는다.
- 화면에 쓰는 그림은 `public/`의 고정 주소 말고 `src/assets`에서 import 한다. 주소에 해시가 붙어야 브라우저에 남은 옛 캐시와 섞이지 않는다.
