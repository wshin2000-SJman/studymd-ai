# Google Drive 동기화 OAuth 설정 및 공개 심사 가이드

My Tiny Library의 Google Drive 동기화는 Non-sensitive 스코프(`https://www.googleapis.com/auth/drive.file`)만 사용합니다.
따라서 유료 보안 감사(CASA) 없이 **무료 브랜드 심사**만으로 공개 배포할 수 있습니다.

---

## 1. GitHub Pages 활성화 (홈페이지 · 개인정보처리방침 호스팅)

1. GitHub 저장소 **Settings → Pages** 이동
2. **Source**: `Deploy from a branch`
3. **Branch**: `main`, **Folder**: `/docs` → **Save**
4. 몇 분 뒤 아래 주소가 활성화됩니다:
   - 홈페이지: `https://wshin2000-SJman.github.io/studymd-ai/`
   - 개인정보처리방침: `https://wshin2000-SJman.github.io/studymd-ai/privacy.html`
   - 이용약관: `https://wshin2000-SJman.github.io/studymd-ai/terms.html`

> 참고: Google OAuth 동의 화면의 **승인된 도메인(Authorized domains)** 심사에는 본인 소유 도메인(Google Search Console 인증)을 연결하는 것이 가장 매끄럽습니다. 커스텀 도메인이 있다면 GitHub Pages의 **Custom domain**에 연결하세요.

---

## 2. Google Cloud Console 설정

1. [Google Cloud Console](https://console.cloud.google.com/)에서 새 프로젝트 생성 (예: `my-tiny-library`).
2. **APIs & Services → Library**에서 **Google Drive API** 검색 후 **Enable**.
3. **APIs & Services → OAuth consent screen** 설정:
   - **User Type**: `External`
   - **App name**: `My Tiny Library`
   - **User support email / Developer contact**: 본인 이메일
   - **App logo**: `frontend/public/icon-192.png`
   - **Application home page**: 위 홈페이지 URL
   - **Privacy policy link**: 위 `privacy.html` URL
   - **Terms of service link**: 위 `terms.html` URL
   - **Scopes**: `https://www.googleapis.com/auth/drive.file` **단 하나만** 추가
4. **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - **Application type**: `Desktop app`
   - 이름: `My Tiny Library`
   - 생성된 **Client ID** (및 Desktop app에서 발급된 경우 **Client Secret**)를 기록합니다.
   - > **중요**: PC와 안드로이드 모두 로컬 루프백(`/oauth/google/callback`) + PKCE를 사용하므로 같은 프로젝트의 Desktop/Installed OAuth 클라이언트 ID를 공유하면 PC와 안드로이드가 동일한 `MyTinyLibrary/` 폴더에 접근할 수 있습니다.

---

## 3. 로컬 테스트 및 릴리스 빌드에 Client ID 넣기

### 로컬 개발 테스트
```powershell
$env:MTL_GOOGLE_CLIENT_ID="발급받은-클라이언트-ID.apps.googleusercontent.com"
$env:MTL_GOOGLE_CLIENT_SECRET="발급받은-시크릿"   # 필요한 경우
```
위 환경 변수를 설정하고 `MyTinyLibrary`를 실행한 뒤, **설정 → Google 드라이브 동기화 → Google 드라이브 연결**을 눌러 동작을 확인합니다.

### GitHub Actions 릴리스 빌드
저장소 **Settings → Secrets and variables → Actions**에 아래 값을 추가하고, `release.yml` / `android.yml`의 Rust 빌드 단계 `env:`에 전달하면 컴파일 시(`option_env!`) 바이너리에 포함됩니다:
- `MTL_GOOGLE_CLIENT_ID`
- `MTL_GOOGLE_CLIENT_SECRET` (선택)

---

## 4. Google OAuth 공개 심사 제출

1. 개발·테스트 단계(Testing 상태)에서는 **Test users**에 본인·지인 구글 계정(최대 100명)을 등록해 심사 없이 즉시 사용할 수 있습니다.
2. 불특정 다수에게 공개하려면 **OAuth consent screen → Publish App → Prepare for verification** 진행:
   - 요청 스코프가 `drive.file` 하나뿐이므로 **Non-sensitive 브랜드 심사**로 분류됩니다.
   - 앱에서 **Google 드라이브 연결 → 동의 화면(주소창의 client_id가 보이게) → 동기화 실행 → Google 드라이브의 `MyTinyLibrary` 폴더 생성 확인** 과정을 1~2분 분량으로 녹화해 비공개 YouTube 링크로 제출합니다.
   - 보통 3~7영업일 내에 승인됩니다.
