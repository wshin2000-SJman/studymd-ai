# My Tiny Library — 작업 메모

## 알아둔 함정
- 이 맥에는 node가 없다. 화면 빌드·시험은 도커로 한다(`node:22-alpine`, node_modules는 도커 볼륨 `studymd-nm`을 `/app/node_modules`에 붙인다). Rust는 2026-12-21부터 맥에 있다(`~/.cargo/bin/cargo`, PATH에는 없음).
- 맥에서 서버를 직접 띄우면(`.app` 밖) 노트·설정이 `rust-server/target/release/notes`·`data`에 생긴다. 시험 노트는 거기에 둔다.
- KaTeX·highlight.js는 노트에 수식(`$`)이나 언어가 붙은 코드 블록이 있을 때만 불러온다(`markdownExtrasNeeded`). `vite.config.ts`의 markdown-vendor 묶음에 다시 넣지 않는다.
- Rust 실행 파일 이름은 `MyTinyLibrary`다(`target/debug/MyTinyLibrary`). 패키지 이름 `my-tiny-library`가 아니다.
- Windows 릴리스 빌드에는 콘솔 창이 없다(`windows_subsystem`). 서버는 앱 창이 30초마다 보내는 `/api/health`(헤더 `X-MTL-Heartbeat`)가 3분 끊기면 스스로 꺼진다. `--no-browser`나 `MTL_DEV=1`이면 꺼지지 않는다.
- 화면에 쓰는 그림은 `public/`의 고정 주소 말고 `src/assets`에서 import 한다. 주소에 해시가 붙어야 브라우저에 남은 옛 캐시와 섞이지 않는다.
