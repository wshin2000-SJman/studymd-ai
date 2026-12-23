# 음성 대화 플러그인 — 새 npm 패키지 설치 전 보안 점검 (2026-12-23)

대상: `plugins/mtl-voice-chat/`에 새로 들어갈 패키지. 설치는 하지 않고, 임시 도커 컨테이너(`node:22-alpine`)에서 `npm view` / `npm pack`(내려받기만, 스크립트 실행 없음)으로 확인했다.

## 대상

| 패키지 | 버전 | 라이선스 | 관리 | 주간 내려받기(12-16~22) | 최근 배포 |
|---|---|---|---|---|---|
| `@ricky0123/vad-web` | 0.0.31 | ISC | 개인(ricky0123) 1명 | 약 87만 | 2026-09-12 |
| `onnxruntime-web` | 1.31.1 | MIT | Microsoft (github.com/Microsoft/onnxruntime) | 약 916만 | 2026-11-12 |
| 딸린 패키지 | `onnxruntime-common` 1.31.1, `protobufjs` 7.6.6, `long` 5.3.2, `flatbuffers` 25.x, `guid-typescript` 1.0.9, `platform` 1.3.6 | | | | |
| `vite`, `typescript` | 앱 화면(`frontend/`)이 이미 쓰는 버전대(vite ^6.0.5, typescript ^5.7.2)를 그대로 쓴다 — 새 패키지 아님 | | | | |

이름 사칭 여부: 공식 이름 그대로이며 비슷한 이름의 다른 패키지가 아니다. `vad-web`은 Silero VAD(github.com/snakers4/silero-vad)를 브라우저에서 돌리는 가장 널리 쓰이는 패키지다.

## 1. 출처 · 공급망

- 설치 때 실행되는 스크립트: `protobufjs` 7.6.6에 `postinstall: node scripts/postinstall`이 있다. 내용을 열어 봤다 — 위 폴더의 `package.json`을 읽어 버전 표기 경고를 표준 오류로 찍을 뿐, 네트워크·파일 쓰기 없음. `onnxruntime-web`/`-common`의 `prepare`·`preprepare`는 레지스트리 설치 때는 돌지 않는다(깃 설치 때만).
- 그래도 **설치·CI 모두 `npm ci --ignore-scripts`로** 돌린다(아래 권장 조치).

## 2. 백도어 · 악성 행위

- `vad-web` 배포 파일에 적힌 외부 주소는 문서 링크뿐(github 이슈, silero-vad, web.dev, webpack 문서). 데이터를 보내는 주소 없음.
- 모델 파일은 `fetch(path)`로 **우리가 정한 경로**(플러그인 자기 폴더)에서만 받는다.
- 위험 API 검색(child process, 환경변수, `eval`, `new Function`, 쿠키, localStorage): 실제로 쓸 파일(`index.js`, `real-time-vad.js`, `vad.worklet.bundle.min.js` 등)에는 없음. `bundle.dev.js`·`vad.worklet.bundle.dev.js`에 `eval(`이 있는데 webpack 개발용 소스맵 방식이다 — **개발용 묶음은 플러그인에 넣지 않는다.**
- `onnxruntime-web`의 단일 스레드 실행 파일(`ort.wasm.min.mjs`, `ort-wasm-simd-threaded.mjs`)에는 문서 링크(web.dev) 하나뿐, 위험 API 없음.

## 3. 데이터 오염 · 프롬프트 인젝션

- 두 패키지 README에서 보이지 않는 문자(제로폭·방향 제어·태그 문자) 0개, 에이전트 지시문 같은 문구 없음.

## 4. 크기 (플러그인 zip 상한 60 MB)

| 파일 | 크기 |
|---|---|
| `ort-wasm-simd-threaded.wasm` (단일 스레드로 씀) | 14.8 MB |
| `silero_vad_v5.onnx` | 2.3 MB |
| VAD worklet + 플러그인 코드 | 수백 KB 예상 |

나머지 변형(`jsep` 29.5 MB, `asyncify` 28.7 MB, `jspi` 17.9 MB, webgl)은 복사하지 않는다. 압축하면 zip은 약 6~8 MB로 예상.

## 판정

- **위험도: 안전** (관리 중단·개인 관리 1명인 `vad-web`은 "주의"에 가깝지만, 내려받기 수가 많고 코드가 작아 직접 확인함)
- **주요 발견 사항**: `protobufjs` postinstall(무해한 경고 출력), `vad-web` 개발용 묶음의 `eval`(배포에 안 넣음). 그 밖에 특이사항 없음.
- **권장 조치**: 설치 진행. 단 ① `npm ci --ignore-scripts`(플러그인 빌드 스크립트 `scripts/plugins/pack-plugin.mjs`의 `npm ci`도 `--ignore-scripts`로), ② 버전 고정(`package-lock.json` 커밋), ③ 개발용 묶음·안 쓰는 wasm 변형은 복사하지 않음.
