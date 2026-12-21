# Windows에서 확인·작업할 것 (v1.0.4)

v1.0.4 안정화 작업은 맥에서 했습니다. 아래는 맥에서 만들 수도, 시험할 수도 없는 것들입니다.
Windows PC에서 저장소를 받은 뒤 이 순서대로 확인하고, 끝난 줄은 `[x]`로 바꿔 주세요.

## 0. 준비

| 할 일 | 명령(PowerShell) |
|---|---|
| 저장소 받기 | `git clone https://github.com/wshin2000-SJman/studymd-ai.git` |
| Rust 설치 | https://rustup.rs 에서 `rustup-init.exe` (1.100 이상) |
| Node 설치 | https://nodejs.org 의 22 LTS |
| 화면 빌드 | `cd frontend` → `npm ci` → `npm run build` |

## 1. 자동 시험 (맥에서 한 번도 안 돌아간 코드)

- [ ] `cd rust-server` → `cargo test` 가 모두 통과하는가
  - Windows는 파일 이름 대소문자를 가리지 않아서, 이름 충돌·대소문자만 바꾸기 시험이 맥과 다른 길로 갑니다.
- [ ] `cargo build --release` 에서 경고·오류가 없는가
  - `#[cfg(windows)]` 코드는 맥에서 컴파일되지 않습니다. 오류가 나면 아래 위치부터 보세요.

| 파일 | 함수 | 내용 |
|---|---|---|
| `rust-server/src/config.rs` | `no_console_window` | 프로그램 실행 시 검은 창 숨김(`CREATE_NO_WINDOW` = `0x0800_0000`) |
| `rust-server/src/config.rs` | `apply_owner_only_acl` | 설정 파일 권한 제한(`icacls`) |
| `rust-server/src/config.rs` | `is_transient_lock` | 파일 잠김 오류 32·33을 "잠시 뒤 다시 시도"로 처리 |
| `rust-server/src/main.rs` | `launch_app_window` | Edge·Chrome 앱 창 열기, 실패 시 `cmd /C start` |
| `rust-server/build.rs` | (Windows 블록) | 아이콘 넣기, 실패하면 경고만 |

## 2. 손으로 확인

- [ ] **검은 창이 뜨지 않는가**: 설치본을 실행할 때, 환경설정에서 API 키를 저장할 때 콘솔 창이 깜빡이지 않아야 합니다.
- [ ] **실행 중 업그레이드** (배포 과정 PR이 병합된 뒤): 앱을 켜 둔 채 새 설치 파일을 실행하면 앱이 꺼지고 설치가 끝나는가, 노트가 그대로인가.
- [ ] **파일 잠김 재시도**: 노트 파일을 다른 프로그램(예: 워드패드)으로 연 채 앱에서 저장하거나 이름을 바꿀 때, 바로 실패하지 않고 약 1초 안에 다시 시도하는가. 계속 잠겨 있으면 "다른 프로그램이 파일을 쓰고 있습니다."가 나오는가.
- [ ] **설정 파일 잠김**: `%APPDATA%\MyTinyLibrary\data\settings.json`(포터블은 실행 파일 옆 `data\settings.json`)을 잠근 상태에서 설정을 저장하면 "설정 파일을 지금 읽을 수 없어 저장하지 않았습니다…"가 나오고 파일 내용이 그대로인가.
- [ ] **OneDrive 폴더**: 노트 폴더를 OneDrive 안에 두고 저장·이름 바꾸기·삭제가 정상인가.
- [ ] **포터블 실행**: `MyTinyLibrary.exe` 옆에 빈 `portable.txt` 를 두고 USB나 바탕화면 폴더에서 실행했을 때, 노트·설정이 그 폴더의 `notes`·`data` 에 생기는가.

## 3. 아직 만들지 않은 것 (Windows에서 작업)

- [ ] **앱이 켜지다 실패할 때 알림 창**: 지금은 Windows 릴리스에 콘솔이 없어서, 시작에 실패하면 아무 창도 뜨지 않고 `startup-error.log` 만 남습니다(데이터 폴더 → 실행 파일 옆 → 현재 폴더 → 임시 폴더 순).
  - 할 일: `rust-server/src/main.rs` 의 `startup_fail` 에서 Windows일 때 `MessageBoxW`(user32)로 "My Tiny Library를 시작하지 못했습니다. 자세한 내용: <로그 경로>"를 띄웁니다.
  - 새 크레이트 없이 `#[cfg(windows)] extern "system" { fn MessageBoxW(...) -> i32; }` + `#[link(name = "user32")]` 로 충분합니다.
  - 확인 방법: 데이터 폴더 자리에 같은 이름의 **파일**을 만들어 두고 실행 → 알림 창이 떠야 합니다.

## 끝나면

- 고친 코드는 브랜치를 만들어 PR로 올립니다(main에 바로 올리지 않기).
- 이 문서의 체크 표시도 같은 PR에 넣어 주세요.
