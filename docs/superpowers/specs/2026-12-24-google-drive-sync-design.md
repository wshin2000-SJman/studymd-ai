# My Tiny Library: Google Drive 동기화 설계 (2026-12-24)

## 목적
PC(노트 작성 중심)와 안드로이드(노트 열람·복습 중심) 사이에서 **별도 동기화 앱 없이 My Tiny Library만 설치하면** 노트를 자동으로 동기화한다.

- **운영비 0원**: 개발자 서버·스토리지 없이 사용자 본인의 Google Drive를 사용한다.
- **공개 배포 가능**: Google OAuth 공개 심사를 통과해 "확인되지 않은 앱" 경고 없이 배포한다.
- **기존 안전성 유지**: 노트는 여전히 로컬 일반 파일이며, 충돌 시 절대 덮어쓰지 않는다.

---

## 핵심 결정: OAuth 스코프 (`drive.file`)

- **요청 스코프**: `https://www.googleapis.com/auth/drive.file` **단 하나만** 요청한다.
  - Non-sensitive 스코프이므로 유료 CASA 보안 감사 없이 **무료 일반 OAuth 브랜드 심사**로 공개 배포할 수 있다.
  - 사용자 Google Drive 최상위에 `MyTinyLibrary/` 폴더가 직접 보이므로 투명하며 사용자가 직접 백업을 확인할 수 있다.
- **중요 제약 및 규칙**:
  - Desktop OAuth 클라이언트와 Android OAuth 클라이언트는 **반드시 같은 Google Cloud 프로젝트**에 속해야 한다. 그래야 PC에서 만든 `MyTinyLibrary/` 폴더와 파일을 안드로이드 앱에서도 읽고 쓸 수 있다.
  - `drive.file` 권한 특성상 Google Drive 웹에서 사용자가 직접 올린 외부 파일은 앱이 볼 수 없다. 설정 화면에 *"동기화는 My Tiny Library 앱을 통해 이루어지며, 드라이브 웹에서 직접 올린 파일은 동기화되지 않습니다"* 안내를 명시한다.

---

## 인증 흐름 (OAuth 2.0 + PKCE)

### PC (Desktop)
1. 사용자가 설정 → **Google 드라이브 연결** 클릭.
2. Rust 서버가 PKCE `code_verifier` / `code_challenge`와 `state`를 생성하고, 로컬 루프백(`http://127.0.0.1:<port>/api/sync/oauth/callback`)을 대기.
3. 기본 브라우저로 Google OAuth 동의 화면 오픈.
4. 콜백으로 받은 `code`를 토큰 엔드포인트(`https://oauth2.googleapis.com/token`)에서 `access_token` + `refresh_token`으로 교환.
5. `refresh_token`은 앱 데이터 폴더(`data/sync_auth.json`, 소유자 전용 권한)에 저장하며, 로그(`applog`)에는 토큰이 절대 기록되지 않도록 마스킹한다.

### 안드로이드 (Mobile)
(2026-12-28 실제 구현에 맞춰 고침, OWASP 점검 R2.) 처음 설계는 Android용 OAuth 클라이언트와 Custom Tabs, "APK에 `client_secret`을 넣지 않음"이었으나, 실제로는 PC와 같은 길을 쓴다.
1. 설정 → **Google 드라이브 연결** 클릭.
2. 폰 안의 Rust 서버(`libmtl.so`)가 PC와 똑같이 PKCE `code_verifier`/`code_challenge`·`state`를 만들고 루프백(`http://127.0.0.1:<port>/oauth/google/callback`)을 기다린다. Kotlin 셸은 동의 화면 주소를 폰의 기본 브라우저로 연다.
3. 받은 `code`를 토큰 엔드포인트에서 바꾸고, `refresh_token`은 앱 전용 저장소(app-private 파일, 다른 앱이 못 읽음)에 둔다. 로그에는 마스킹.
4. **APK에는 PC판과 같은 "데스크톱 앱" 유형 OAuth 클라이언트의 ID와 `client_secret`이 들어간다**(`android.yml`의 "Build libmtl.so" 단계가 `MTL_GOOGLE_CLIENT_ID`·`MTL_GOOGLE_CLIENT_SECRET`을 빌드 때 넣음, `sync/drive.rs::OAuthConfig::from_env`). 이것을 받아들이는 이유:
   - 구글은 데스크톱(설치형) 앱의 `client_secret`을 비밀로 지킬 수 없는 값으로 보고, 그렇게 취급하라고 안내한다(배포된 실행 파일에서 누구나 꺼낼 수 있다). PC판 실행 파일에도 이미 같은 값이 들어 있다.
   - 토큰 교환은 PKCE로 지킨다: 가로챈 `code`만으로는 그 로그인을 시작한 앱의 `code_verifier` 없이 토큰을 받을 수 없다. 리다이렉트는 루프백 주소뿐이다.
   - 값이 새어 나가도 할 수 있는 일은 "이 앱 이름으로 동의 화면을 띄우기" 정도이고, 사용자 데이터나 토큰에는 닿지 않는다. 앱은 이 값을 `applog::register_secret`으로 기록에서 가린다.
   - 뒷날 Android 전용 OAuth 클라이언트(패키지 이름·서명 지문으로 확인, secret 없음)로 바꾸면 APK에서 secret을 뺄 수 있다. 그때 이 절을 다시 고친다.

---

## 동기화 엔진 설계

### 1. 동기화 대상 및 제외
- **포함**: `.md`, `.markdown`, `.html`, `.htm`, `.pdf`, 그리고 노트가 참조하는 첨부 이미지/에셋 폴더(예: `assets/`).
- **제외**: `.history/`, `.trash/`, 숨김 파일/폴더(`.`으로 시작), 임시 파일(`.tmp`), 단일 파일 50 MB 초과.
- **앱 전용 데이터**: 복습 일정(`review.json`), 읽기 위치, 설정(`settings.json`), AI API 키는 동기화하지 않는다(노트·학습 자료만 동기화).

### 2. 상태 파일 (`sync_state.json`)
- 앱 데이터 폴더(`data/sync_state.json`)에 저장한다. **노트 파일 내부에는 메타데이터를 절대 넣지 않는다.**
- 저장 항목:
  - `root_folder_id`: Drive 상의 `MyTinyLibrary/` 폴더 ID
  - `change_token`: Drive `changes.list` 증분 조회용 `startPageToken`
  - `entries`: 상대 경로(`"folder/note.md"`) → `{ file_id, parent_id, md5, modified_time, size }`

### 3. 루트 폴더 탐색 (중복 생성 방지)
- 최초 동기화 시 `name = 'MyTinyLibrary' and mimeType = 'application/vnd.google-apps.folder' and 'root' in parents and trashed = false`를 `orderBy=createdTime asc`로 조회.
- 존재하면 가장 먼저 생성된 폴더를 사용, 없을 때만 새로 생성.

### 4. 3-way 비교 및 충돌 처리
Drive API는 일반 파일 메타데이터에 `md5Checksum`을 기본 제공하므로, 파일을 내려받지 않고도 원격 변경 여부를 판별할 수 있다.

| 로컬 변경 여부 (`local_md5 != synced_md5`) | 원격 변경 여부 (`remote_md5 != synced_md5`) | 동작 |
|---|---|---|
| 변경 없음 | 변경 없음 | 아무것도 안 함 |
| 변경됨 | 변경 없음 | 로컬 → Drive 업로드 |
| 변경 없음 | 변경됨 | Drive → 로컬 원자적 다운로드 |
| **양쪽 모두 변경 (충돌)** | **양쪽 모두 변경 (충돌)** | **원격 버전을 `이름 (충돌 YYYY-MM-DD HHMM).확장자`로 별도 저장하고, 로컬 파일은 유지** (데이터 손실 0) |
| 로컬 삭제 | 원격 변경 없음 | Drive 파일을 휴지통으로 이동(`trashed = true`, 영구 삭제 안 함) |
| 로컬 변경 없음 | 원격 삭제(`trashed`) | 로컬 파일을 `.trash/`로 이동 (영구 삭제 안 함) |
| 로컬 삭제 | 원격 변경됨 | 원격 버전을 로컬에 복원 (변경 내용 우선 보존) |

- **원자적 쓰기**: 다운로드한 파일은 임시 파일에 쓰고 `sync_all` 후 `rename`으로 교체하며, 에디터에서 열려 있는 노트가 바뀌면 기존 충돌/리로드 배너 흐름과 동일하게 알린다.

### 5. 동기화 트리거
- **수동**: 상단/설정의 **지금 동기화** 버튼 (진행 상태·마지막 동기화 시각·오류 메시지 표시).
- **자동**:
  - 앱 시작 시 1회
  - 노트 저장/이름변경/이동/삭제 후 디바운스(5초)
  - 앱이 열려 있는 동안 주기적 증분 체크(3분마다 `changes.list` 1회 호출 — 변경 없으면 트래픽 거의 0)
- **네트워크 오프라인**: 조용히 건너뛰고 오류 배너를 띄우지 않음. 연결 복구 시 다음 주기에 자동 재시도.

---

## 모바일 APK 크기 고려 (HTTP 클라이언트)
- 현재 `mobile` Cargo 피처는 APK 크기(≤ 15 MB) 유지를 위해 `reqwest`/`rustls`를 제외하고 있다.
- 구현 시 두 가지 선택지:
  1. **권장 (트레이트 주입)**: 동기화 알고리즘(3-way 비교, 매니페스트, 충돌 처리)은 Rust `sync.rs`에 하나로 두고, HTTP 호출만 `SyncHttp` 트레이트로 추상화. 데스크톱은 기존 `reqwest`, 안드로이드는 Kotlin의 내장 `HttpURLConnection`을 JNI로 연결 → **APK 크기 증가 거의 0**.
  2. **대안**: `mobile` 피처에 경량 HTTP 클라이언트 추가(APK +2~3 MB, JNI 브리지 단순화).

---

## Google OAuth 공개 심사 체크리스트

1. **Google Cloud Console 설정**
   - 프로젝트 생성 → **Google Drive API** 활성화.
   - OAuth 동의 화면: User Type = `External`, 앱 이름(`My Tiny Library`), 앱 로고, 지원 이메일 입력.
   - Scopes: `https://www.googleapis.com/auth/drive.file`만 등록.
   - OAuth 클라이언트 ID 2개 생성:
     - **Desktop app** (PC용)
     - **Android** (패키지명 + 릴리스 키스토어 SHA-1 등록)
2. **웹 페이지 준비 (GitHub Pages 또는 본인 도메인)**
   - **홈페이지**: 앱 소개, 다운로드 링크, 사용법.
   - **개인정보처리방침 (Privacy Policy)**:
     - Google Drive에서 수집·사용하는 데이터(`drive.file`로 앱이 생성한 노트 폴더만 동기화)
     - 개발자 서버에 어떠한 노트·토큰도 전송/저장하지 않음을 명시
     - Google API Services User Data Policy(Limited Use) 준수 문구 포함
   - Google Search Console에서 도메인 소유권 인증 완료.
3. **심사 제출 (Publish App → Verification)**
   - `drive.file`은 Non-sensitive 스코프이므로 **브랜드 심사** 대상(무료, 유료 CASA 감사 불필요).
   - OAuth 동의 화면 → 로그인 → 노트 동기화 동작을 보여주는 짧은 데모 영상(비공개 YouTube) 첨부.
   - 보통 3~7영업일 내 승인 완료.

---

## 단계별 구현 계획 (예시)

- **PR 1 (Core & Desktop)**: `rust-server/src/sync/` (OAuth PKCE, Drive API 클라이언트, 3-way 동기화 엔진, 단위 테스트) + 데스크톱 설정 UI.
- **PR 2 (Android)**: Kotlin Custom Tabs OAuth + `SyncHttp` 브리지 + 모바일 설정/동기화 상태 UI.
- **PR 3 (Docs & OAuth 제출)**: GitHub Pages용 홈페이지·개인정보처리방침 작성 및 Google OAuth 심사 제출.
