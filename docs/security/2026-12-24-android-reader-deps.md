# 안드로이드 열람판 — 새로 들어올 도구·패키지 설치 전 보안 점검 (2026-12-24)

대상: 안드로이드 열람판(`android/` 폴더, 서버를 `.so`로 앱에 넣는 방식)에 새로 필요한 것들. **아무것도 설치하지 않았다.** 소스는 임시 폴더에 내려받아 읽기만 했고(`curl`로 crate 파일, `git clone`으로 액션 저장소, 공개 API 조회), `cargo tree`는 임시 복사본에서만 돌렸다(빌드 스크립트 실행 없음, 작업 폴더의 `Cargo.toml`·`Cargo.lock`은 건드리지 않음). npm 쪽 새 패키지는 없다.

## 한눈에 보기 (쉬운 말)

| 항목 | 위험도 | 한 줄 요약 |
|---|---|---|
| 러스트 `jni` 0.21.1 + 딸려 오는 crate | 안전 | 안드로이드 쪽 자바 연결용 표준 라이브러리. 내려받기 누적 약 1.4억(2026-12-24 crates.io 기준), 수상한 코드 없음 |
| 러스트 타깃 `aarch64-linux-android`, `x86_64-linux-android` | 안전 | 러스트 공식 배포처에서 받는 공식 부품 |
| Gradle 9.9.4 | 안전 | 공식 배포처, 체크섬 두 곳에서 일치 |
| 안드로이드 빌드 플러그인(AGP) 9.5.3 + 코틀린 | 안전 | 구글 공식 저장소, 코틀린은 AGP에 내장 |
| `actions/setup-java` v6.3.0 | 안전 | GitHub 공식 |
| `reactivecircus/android-emulator-runner` v2.38.0 | 주의 | 개인·소규모 단체 관리, 많이 쓰이고 코드가 작아 직접 읽어 확인. 해시로 고정 |
| `android-actions/setup-android` | 불필요 | 실행기에 이미 들어 있어 쓰지 않는다 |

**전체 위험도: 안전 (한 항목 주의, 해시 고정)**. 권장 조치: **설치 진행**(아래 고정 값 그대로, 설치 중 스크립트는 따로 돌지 않음).

**사용자 승인: 2026-12-24**

**알아 둘 점(쉬운 말)**: 안드로이드 빌드 도구(AGP, Gradle)가 설치 때 구글 저장소와 Maven Central에서 딸린 부품(jar 파일)을 더 내려받는다. 이 딸린 부품들은 **이름·버전만 믿고** 받는다(파일별 검증 목록 `verification-metadata.xml`은 쓰지 않음). 이번 승인은 이 점을 알고 하는 승인이다. 코틀린 표준 라이브러리(`kotlin-stdlib` 2.2.10)도 같은 방식으로 Maven Central에서 받는다.

## 고정할 값 (그대로 쓴다)

| 항목 | 고정 값 |
|---|---|
| `jni` | `=0.22.5` (`[target.'cfg(target_os = "android")'.dependencies]` 아래에만, 2026-12-28 0.21.1에서 올림: 맨 아래 추가 절) |
| 러스트 타깃 | `aarch64-linux-android` (배포용), `x86_64-linux-android` (CI 에뮬레이터용) — 러스트 1.100.1 |
| Gradle | 9.9.4, `distributionSha256Sum=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b` |
| `gradle-wrapper.jar` | sha256 `621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8` (gradle.org 게시값, 저장소에 넣을 때 대조) |
| Android Gradle Plugin | `com.android.application` 9.5.3 (9.5.x의 최신 안정판. 9.6은 rc, 9.7은 alpha라 제외) |
| 코틀린 | AGP 9.5.3에 내장된 코틀린 지원 사용 → 코틀린 Gradle 플러그인 2.2.10이 AGP에 딸려 옴(별도 줄 불필요). 따로 올리고 싶으면 안정판 2.5.0 |
| Kotlin 표준 라이브러리 | `org.jetbrains.kotlin:kotlin-stdlib:2.2.10` (Maven Central, JetBrains 공식). 별도 선언 없이 AGP 9 내장 코틀린이 앱 모듈에 기본으로 자동 추가한다(KGP 기본 동작, 버전은 내장 KGP와 같은 2.2.10). 모듈의 `dependencies`에 직접 쓰지 않아도 되며, 쓰려면 같은 좌표·버전으로 고정한다. 딸림: `org.jetbrains:annotations` |
| compileSdk / targetSdk | 둘 다 36 (Play 규정: 2026-08-31부터 신규·업데이트 앱은 API 36 이상. AGP 9.5 지원 상한은 37) |
| Build-Tools / JDK | 36.0.0 / 17 (AGP 9.5 기본·최소값) |
| `actions/setup-java` | `d1374f8ac74474200d16ef8ecee22c7ae7a51880` # v6.3.0 (Temurin 17) |
| `reactivecircus/android-emulator-runner` | `a421e43855164a8197daf9d8d40fe71c6996bb0d` # v2.38.0 (태그 객체가 아니라 **커밋** 해시) |
| `actions/checkout` | 기존 `3d3c42e5aac5ba805825da76410c181273ba90b1` # v7.0.1 그대로 |

## 1. 러스트 `jni` 0.21.1 와 새 crate

`jni`는 안드로이드 앱의 자바 코드와 러스트를 이어 주는 가장 많이 쓰는 crate다. 요청대로 0.21.x 최신(0.21.1)으로 고정한다. 최신은 0.22.5(2026-12-15)지만 0.22.0·0.22.1은 철회(yanked)됐고 큰 개정이라, 오래 검증된 0.21.1을 쓴다. 안드로이드 대상 의존 목록(`cargo tree --target aarch64-linux-android -e normal`)은 아래와 같다.

| crate | 버전 | 새 것? | 내려받기(누적, 2026-12-24 crates.io) | 관리자 | 빌드 스크립트 | 판정 |
|---|---|---|---|---|---|---|
| `jni` | 0.21.1 (2023-03) | 새 | 1.37억 | jni-rs 조직 (공식 저장소 github.com/jni-rs/jni-rs, 소유자 4명) | 없음 (`build-dependencies`에 walkdir가 적혀 있으나 build.rs가 없어 컴파일 안 됨) | 안전 |
| `jni-sys` | 0.3.1 | 새 | 6650만 | sfackler, rib | `build.rs` 있음: 환경변수 `_JNI_SYS_TEST`가 있을 때만 `JAVA_HOME`으로 링크 경로 출력(우리는 설정 안 함), 그 외에는 `cargo:` 안내 줄만 출력 | 안전 |
| `jni-sys` (딸림) | 0.4.1 | 새 | 1.43억 | sfackler, rib | 없음 | 안전 |
| `jni-sys-macros` | 0.4.1 | 새 | 1.43억 | rib | 없음 (proc-macro, `syn`·`quote`만 사용, 이미 쓰는 crate) | 안전 |
| `cesu8` | 1.1.0 (2016) | 새 | 1.65억 | emk | 없음, `unsafe` 2곳(문자열 변환) | 안전 (오래됐지만 490줄, 변경 없음) |
| `combine` | 4.6.10 | 새 | 4.0억 (최근 3개월 1.3억) | Marwes | 없음 | 안전 |
| `thiserror` + `thiserror-impl` | 1.0.69 | 새 (기존은 2.x) | 7.1억 | dtolnay | `build.rs`: 컴파일러가 어떤 기능을 지원하는지 `rustc`로 시험 컴파일하는 것뿐(기존 thiserror 2.x와 동일 방식) | 안전 |
| `cfg-if`, `log`, `bytes`, `memchr` | 기존 Cargo.lock과 같은 버전 | 아님 | — | — | — | 새 코드 없음 |

잠금 파일(`Cargo.lock`)에만 적히고 안드로이드·맥·윈도 빌드에서 컴파일되지 않는 것: `walkdir` 2.5.1, `same-file` 1.0.6, `winapi-util` 0.1.11(`jni`의 빌드 의존, build.rs가 없어 쓰이지 않음), `windows-sys` 0.45.0·`windows-targets` 0.42.2·`windows_*` 0.42.2 7개(`jni`의 윈도 전용 의존인데 `jni`를 안드로이드 전용으로만 넣으므로 윈도 빌드에서도 쓰이지 않음). 모두 BurntSushi 또는 Microsoft 공식 crate다. **`jni`는 반드시 `cfg(target_os = "android")` 아래에만 넣어** PC 판 빌드에 아무것도 늘지 않게 한다.

- 백도어·악성 행위 검색(위 crate 전부의 `src/`와 빌드 스크립트): 네트워크(`std::net`, `reqwest` 등), `std::process`/`Command`(thiserror 빌드 스크립트의 `rustc` 시험 컴파일 하나만), `~/.ssh`·`~/.aws`·셸 설정·cron·LaunchAgents 접근, `eval`, Base64/Hex 덩어리: 해당 없음. 환경변수는 위 `jni-sys`/`thiserror` 빌드 스크립트의 컴파일러 관련 값뿐.
- 프롬프트 인젝션: README·소스·주석에 에이전트 지시문 없음, 보이지 않는 문자(제로폭·방향 제어·태그 문자) 0개.

## 2. 러스트 타깃

| 항목 | 내용 |
|---|---|
| 출처 | `rustup target add`는 `static.rust-lang.org`의 서명된 공식 채널 파일(`channel-rust-stable.toml`, 2026-11-27, 러스트 1.100.1)만 쓴다. 두 타깃 모두 `available = true` |
| 내려받는 것 | `rust-std-1.100.1-aarch64-linux-android.tar.xz`(해시 `d9daf1a4…798e64`), `rust-std-1.100.1-x86_64-linux-android.tar.xz`(해시 `2d102317…ed5e84`)(채널 파일 기준) — 이미 설치된 러스트(맥 1.100.1)와 같은 버전 |
| 판정 | 안전. 설치 스크립트 없음(표준 라이브러리 파일 묶음). 링커는 실행기의 NDK 27.3.13750724(기본)를 쓴다 |

## 3. Gradle · AGP · 코틀린

| 항목 | 확인 내용 |
|---|---|
| Gradle 9.9.4 | `services.gradle.org/versions/current`(현재 안정판, 2026-12-10 빌드)의 체크섬과 `.sha256` 파일 값이 일치. AGP 9.5의 최소 Gradle은 9.6.0이라 충족. 8.14.x가 아닌 9.x 선택 이유: AGP 9.5 요구 |
| 래퍼 | `gradlew` 스크립트와 `gradle-wrapper.jar`는 Gradle이 만들어 주는 파일. jar의 sha256을 위 값과 대조하고, `distributionSha256Sum`을 `gradle-wrapper.properties`에 넣으면 이후 받는 배포 파일도 검증된다. CI에는 `gradle/actions/wrapper-validation`을 쓰지 않아도 된다(값 고정으로 대체). |
| AGP 9.5.3 | `dl.google.com/dl/android/maven2` (구글 공식 Maven). 9.5.x 최신 안정판. 필요 최소: Gradle 9.6.0, JDK 17, Build-Tools 36.0.0. 딸림 의존은 구글·JetBrains 공식 좌표(kotlin-stdlib/kotlin-gradle-plugin 2.2.10 등) |
| 코틀린 | Maven Central 공식(`org.jetbrains.kotlin`). 최신 안정판은 2.5.0(2.5.20은 베타). AGP 9는 코틀린을 내장하므로 별도 선언 없이 2.2.10이 딸려 온다 — 새 줄이 하나 줄어든다 |
| 저장소 설정 | `settings.gradle.kts`에는 `google()`과 `mavenCentral()`만 둔다. `jcenter`·개인 저장소·`mavenLocal` 금지. 새 라이브러리는 AndroidX 포함 하나도 넣지 않는다(코틀린 stdlib만) |
| 초기화 스크립트 | 이 점검 범위에는 우리가 만들 `build.gradle.kts`·`settings.gradle.kts`만 있고 외부 init script 없음. 구글·JetBrains 플러그인은 모두 서명된 공식 좌표 |

판정: 안전. 설치 때 Gradle이 구글·Maven Central에서 AGP와 그 딸림 jar를 내려받는다. 버전과 체크섬 고정으로 충분하다. **딸린 jar는 좌표+버전만 신뢰한다**: AGP·Gradle이 내려받는 딸린 jar(구글 Maven, Maven Central)는 파일별 체크섬 검증 없이(`gradle/verification-metadata.xml` 미사용) 좌표와 버전만 믿는다. 사용자 승인은 이를 알고 한 것이다. 나중에 더 엄격하게 하려면 `verification-metadata.xml`을 켤 수 있다.

## 4. GitHub 액션

| 액션 | 소유자 | 버전·해시 | 확인 내용 | 판정 |
|---|---|---|---|---|
| `actions/setup-java` | GitHub 공식 (actions 조직) | v6.3.0 (2026-11-14) / `d1374f8a…cd51880` | 커밋에 GitHub 서명 확인됨. `action.yml`은 `node24`, 실행 파일은 `dist/setup/index.js`(소스는 `src/`). 외부 주소는 Temurin 등 JDK 배포처(Adoptium API)와 Maven 중앙 저장소뿐, 시크릿 접근은 선택 입력(Maven 인증)에 한정 | 안전 |
| `reactivecircus/android-emulator-runner` | ReactiveCircus (소규모 조직, 별 약 1300, Apache-2.0, 보관 안 됨, 최근 푸시 2026-12-16) | v2.38.0 (2026-07-05) / 커밋 `a421e438…ca6bb0d` | 소스 629줄(`src/`) 전부 확인. 외부 주소는 `dl.google.com`(안드로이드 명령줄 도구 14742923, 에뮬레이터, 시스템 이미지)뿐. 실행하는 명령은 `sdkmanager`·`adb`·`emulator`와 우리가 넣은 `script` 입력. 환경변수는 `ANDROID_HOME`·`ANDROID_AVD_HOME`·`HOME` 용도뿐. 쓰기 위치는 `~/.android/avd`. 비밀·셸 설정 파일 접근 없음, 난독화 없음. `lib/`·`node_modules/`가 저장소에 들어 있어 빌드 결과물은 소스와 별도로 검증이 안 됐다(다만 의존은 `@actions/*`, `minimist`, `set-value` 5개) | 주의 → 해시 고정으로 수용 |
| `android-actions/setup-android` | android-actions | v4.0.4 | **쓰지 않는다.** `ubuntu-24.04` 실행기 이미지(24.04.5)에 이미 Platforms `android-36`(rev 2)·`android-37.0`, Build-Tools 36.0.0·37.0.0, Platform-Tools 37.0.3, NDK 27.3.13750724(기본)·29·30, CMake 가 들어 있다. 우리가 쓰는 compileSdk 36·Build-Tools 36.0.0이 다 있음 | 불필요 |

- KVM(에뮬레이터 가속): 공개 저장소의 `ubuntu-24.04` 표준 실행기에서도 `/dev/kvm`을 쓸 수 있다(GitHub가 2024년부터 제공). 단 권한을 열어 주는 단계가 필요하다 — emulator-runner README의 공식 3줄(`/etc/udev/rules.d/99-kvm4all.rules` 작성 + `udevadm` 재로드). 이 단계는 실행기 가상머신 안에서만 일어나고 우리 저장소·비밀값과 무관하다. KVM이 막히면 액션이 경고를 내고 가속 없이 진행하는 것으로 코드(`main.ts`)에서 보이지만 실제 동작은 **확인하지 못했다**(미확인). 아주 느려질 수 있으니 스모크 테스트 작업에 `timeout-minutes`를 건다. 이 부분은 이 맥에서 실제 실행으로 확인할 수 없고 첫 CI 실행에서 확인된다.
- 시스템 이미지(예: `system-images;android-29;default;x86_64`)는 emulator-runner가 CI에서 `sdkmanager`로 `dl.google.com`에서 받는다. 구글 공식 배포처이고 CI 일회용 가상머신 안에서만 쓰인다. 이 이미지는 Task 7·14에서 고정하며(`system-images;android-29;default;x86_64`), 받을 수 있는지는 첫 CI 실행에서 확인한다.

## 5. 데이터 오염 · 프롬프트 인젝션

- `jni` 계열 crate, `setup-java`, `android-emulator-runner`의 README·소스·`action.yml`에서 에이전트 지시를 무시하게 하거나 명령 실행을 시키는 문구 없음. 보이지 않는 문자(제로폭 공백·방향 제어·태그 문자) 검색 결과 0건.

## 판정

- **위험도: 안전 (한 항목 주의, 해시 고정)** (`android-emulator-runner`만 "주의"에 가깝다: 개인·소규모 조직 관리. 하지만 널리 쓰이고 코드가 629줄이며 직접 읽어 확인했고, 커밋 해시로 고정한다)
- **주요 발견 사항**: 의심 파일·패턴 없음. 확인한 것은 `jni-sys` 0.3.1·`thiserror` 1.0.69의 `build.rs`(무해: 링크 경로 안내·컴파일러 기능 시험), `android-emulator-runner`의 KVM 권한 단계(`sudo` 사용, 실행기 안에서만), `jni`의 윈도 전용 의존(잠금 파일에만 기록).
- **권장 조치**: 설치 진행. 조건 ① `jni`는 `=0.21.1`로, 안드로이드 전용 의존 아래에만 ② 액션은 위 커밋 해시로 고정(주석에 버전) ③ Gradle은 9.9.4 + `distributionSha256Sum` ④ 저장소는 `google()`·`mavenCentral()`만 ⑤ AndroidX 등 다른 라이브러리는 추가하지 않음 ⑥ `android-actions/setup-android`는 쓰지 않음 ⑦ npm은 변경 없음.

## 추가: `jni` 0.22.5로 올림 (2026-12-28, 사용자 승인)

Dependabot #62를 대신하는 PR. 안드로이드 전용 의존 아래 그대로, `=0.22.5`로 고정한다.

| crate | 판 | 새/기존 | 내려받기 | 소유자 | 빌드 때 실행되는 코드 | 판단 |
|---|---|---|---|---|---|---|
| `jni` | 0.22.5 | 판 올림 | 3.1억 | jni-rs 조직(소유자 4명) | `build.rs`: 대상 OS가 윈도면 FLS, 아니면 TLS 설정 한 줄을 고르는 것뿐(환경변수 `_JNI_WINDOWS_FORCE_USE_TLS`만 읽음) | 안전 |
| `jni-macros` | 0.22.5 | 새 | 1.2억 | rib(jni-rs) | proc-macro. `build.rs`: `rustc_version`으로 `rustc --version`만 확인해 `has_unsafe_attr` 설정 | 안전 |
| `simd_cesu8` | 1.2.1 | 새 | 1.2억 | seancroach | 없음 | 안전 |
| `rustc_version` | 0.4.1 | 새(빌드 의존) | 10.8억 | Kimundi, djc | 없음(`rustc`를 실행해 판만 읽는 라이브러리) | 안전 |
| `semver` | 1.0.28 | 새(빌드 의존) | 14.2억 | dtolnay | 없음 | 안전 |
| `windows-link` | 0.100.0 | 새(잠금 파일만) | 7.3억 | kennykerr(Microsoft windows-rs) | 없음 | 안전 |

빠진 것: `cesu8`, `combine`, `jni-sys` 0.3.1, `thiserror` 1.x, `walkdir`·`same-file`·`winapi-util`, `windows-sys` 0.45·`windows-targets`/`windows_*` 0.42.

- 백도어·악성 행위 검색(위 crate의 `src/`와 빌드 스크립트): 네트워크·`~/.ssh` 등 민감 경로·셸 설정·난독화 없음. 프로세스 실행은 `rustc_version`의 `rustc --version` 하나.
- 코드 변경(`rust-server/src/android.rs`): 0.22의 `EnvUnowned::with_env`·`attach_current_thread_for_scope`(0.21과 같은 범위 붙임)·`Global<JClass>`·`jni_str!`/`jni_sig!`로 옮김. 함수 이름(JNI 진입점)은 그대로라 `proguard-rules.pro`는 바꾸지 않는다. Kotlin에 예외를 던지지 않는 규칙도 그대로이고, `guarded` 밖에서 난 panic(디버그 빌드)은 이제 Java로 풀려 나가지 않고 null을 돌려준다.
- **위험도**: 안전. **권장 조치**: 설치 진행(`=0.22.5` 고정, 안드로이드 전용 유지).
