# Windows에서 확인·작업할 것 (v1.0.6)

v1.0.4 안정화 작업은 맥에서 했습니다. 아래는 맥에서 만들 수도, 시험할 수도 없는 것들입니다.
Windows PC에서 저장소를 받은 뒤 이 순서대로 확인하고, 끝난 줄은 `[x]`로 바꿔 주세요.

## 0. 준비

| 할 일 | 명령(PowerShell) |
|---|---|
| 저장소 받기 | `git clone https://github.com/wshin2000-SJman/studymd-ai.git` |
| Rust 설치 | https://rustup.rs 에서 `rustup-init.exe` (1.100 이상) |
| Node 설치 | https://nodejs.org 의 22 LTS |
| 화면 빌드 | `cd frontend` → `npm ci --ignore-scripts` → `npm run build` |

## 1. 자동 시험 (맥에서 한 번도 안 돌아간 코드)

> **이제 PR마다 자동으로 돌아갑니다.** PR을 올리면 GitHub의 "PR checks"(`.github/workflows/ci.yml`)가 Windows 컴퓨터에서 `cargo test --locked`와 `cargo check --release --locked`를 돌립니다(경고도 오류로 침). 아래 표의 Windows 전용 코드가 처음으로 컴파일되는 곳이 바로 이 검사입니다. 태그를 올려 배포할 때도(`release.yml`) 시험을 먼저 통과해야 빌드합니다.
> 그래서 이 절은 PR 검사가 초록색이면 끝난 것으로 봐도 됩니다. 빨간색이면 그 기록에서 오류 위치를 보고, 아래 표부터 확인하세요. Windows PC에서 직접 돌려 보고 싶을 때만 아래 명령을 씁니다.

- [x] `cd rust-server` → `cargo test` 가 모두 통과하는가
  - Windows는 파일 이름 대소문자를 가리지 않아서, 이름 충돌·대소문자만 바꾸기 시험이 맥과 다른 길로 갑니다.
- [x] `cargo build --release` 에서 경고·오류가 없는가
  - `#[cfg(windows)]` 코드는 맥에서 컴파일되지 않습니다. 오류가 나면 아래 위치부터 보세요.

| 파일 | 함수 | 내용 |
|---|---|---|
| `rust-server/src/config.rs` | `no_console_window` | 프로그램 실행 시 검은 창 숨김(`CREATE_NO_WINDOW` = `0x0800_0000`) |
| `rust-server/src/config.rs` | `apply_owner_only_acl` | 설정 파일 권한 제한(`icacls`) |
| `rust-server/src/config.rs` | `is_transient_lock` | 파일 잠김 오류 32·33을 "잠시 뒤 다시 시도"로 처리 |
| `rust-server/src/main.rs` | `launch_app_window` | Edge·Chrome 앱 창 열기, 실패 시 `cmd /C start` |
| `rust-server/build.rs` | (Windows 블록) | 아이콘 넣기, 실패하면 경고만 |

## 2. 손으로 확인

> **2026-12-21 Windows 확인 결과(이슈 #15)**: 자동 시험·빌드, 이름 바꾸기 잠김, 짧은 잠김 뒤 저장, 포터블, OneDrive는 정상.
> 노트 저장·삭제와 설정 저장이 잠겼을 때 OS 오류 문구(os error 5)가 그대로 나오던 2건은 고쳤습니다.
> Windows 자동 시험이 같은 상황을 매번 확인합니다(`locked_note_save_and_delete_say_another_program_has_it`, `settings_update_while_file_locked_is_503`).
> 남은 것: 검은 창 깜빡임 눈으로 보기, 실행 중 업그레이드.

- [ ] **검은 창이 뜨지 않는가**: 설치본을 실행할 때, 환경설정에서 API 키를 저장할 때 콘솔 창이 깜빡이지 않아야 합니다.
- [ ] **실행 중 업그레이드** (이제 확인할 수 있음): 설치 파일이 시작 전에 켜져 있는 `MyTinyLibrary.exe`를 끄도록 바꿨습니다(`installer/MyTinyLibrary.iss`의 `PrepareToInstall`, `taskkill`). 예전 버전을 설치하고 앱을 켜 둔 채 새 설치 파일을 실행하면
  - "My Tiny Library가 실행 중입니다. 설치를 계속하면 앱을 닫습니다. 저장하지 않은 글이 있으면 먼저 저장해 주세요." 창이 뜨는가,
  - [취소]를 누르면 "설치를 취소했습니다."가 나오고 설치가 멈추며 앱은 그대로 켜져 있는가,
  - [확인]을 누르면 앱이 꺼지고 "파일을 사용 중" 오류 없이 설치가 끝나는가,
  - 앱이 꺼진 상태에서 설치하면 이 창이 뜨지 않는가,
  - 노트(`문서\MyTinyLibrary` 등)와 설정(API 키)이 그대로인가,
  - 제어판의 버전과 `MyTinyLibrary.exe` 파일 속성의 버전이 새 버전(예: 1.0.4)인가.
  - 참고: 같은 이름의 포터블 `MyTinyLibrary.exe`가 켜져 있어도 함께 꺼집니다(노트는 그대로).
- [x] **파일 잠김 재시도**: 노트 파일을 다른 프로그램(예: 워드패드)으로 연 채 앱에서 저장하거나 이름을 바꿀 때, 바로 실패하지 않고 약 1초 안에 다시 시도하는가. 계속 잠겨 있으면 "다른 프로그램이 파일을 쓰고 있습니다."가 나오는가.
- [x] **설정 파일 잠김**: `%APPDATA%\MyTinyLibrary\data\settings.json`(포터블은 실행 파일 옆 `data\settings.json`)을 잠근 상태에서 설정을 저장하면 "설정 파일을 지금 읽을 수 없어 저장하지 않았습니다…"가 나오고 파일 내용이 그대로인가.
- [x] **OneDrive 폴더**: 노트 폴더를 OneDrive 안에 두고 저장·이름 바꾸기·삭제가 정상인가.
- [x] **포터블 실행**: `MyTinyLibrary.exe` 옆에 빈 `portable.txt` 를 두고 USB나 바탕화면 폴더에서 실행했을 때, 노트·설정이 그 폴더의 `notes`·`data` 에 생기는가.
- [ ] **음성 대화: 마이크 허용 창**: Edge `--app` 창(설치한 앱 창)에서 음성 대화 플러그인을 설치하고 🎙을 누릅니다.
  → 마이크 허용 창이 뜨고, 허용하면 "듣는 중"이 됩니다. 거부하면 "마이크를 허용해 주세요" 안내가 뜨고 노트는 만들어지지 않습니다.
- [ ] **음성 대화: 노트북 스피커 끼어들기**: 이어폰 없이 노트북 스피커로 AI가 읽는 도중에 말합니다(끼어들기를 켠 상태, 그다음 끈 상태).
  → 켠 상태에서는 읽기가 멈추고, 끈 상태에서는 다 읽은 뒤에 듣기 시작합니다. 스피커 소리 때문에 대화가 꼬이지 않아야 합니다.

## 3. 아직 만들지 않은 것 (Windows에서 작업)

- [x] **앱이 켜지다 실패할 때 알림 창** (PR #17에서 만듦): 예전에는 Windows 릴리스에 콘솔이 없어서, 시작에 실패하면 아무 창도 뜨지 않고 `startup-error.log` 만 남았습니다(데이터 폴더 → 실행 파일 옆 → 현재 폴더 → 임시 폴더 순). 이제 실패 이유와 기록 파일 위치를 알림 창으로 보여 줍니다.
  - 할 일: `rust-server/src/main.rs` 의 `startup_fail` 에서 Windows일 때 `MessageBoxW`(user32)로 실패 이유와 기록 파일 위치(`startup-error.log`)를 띄웁니다.
  - 새 크레이트 없이 `#[cfg(windows)] extern "system" { fn MessageBoxW(...) -> i32; }` + `#[link(name = "user32")]` 로 충분합니다.
  - 확인 방법: 데이터 폴더 자리에 같은 이름의 **파일**을 만들어 두고 실행 → 알림 창이 떠야 합니다.

## 끝나면

- 고친 코드는 브랜치를 만들어 PR로 올립니다(main에 바로 올리지 않기).
- 이 문서의 체크 표시도 같은 PR에 넣어 주세요.
