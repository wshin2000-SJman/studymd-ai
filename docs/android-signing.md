# 안드로이드 앱 서명 (한 번만 하면 되는 일)

안드로이드 앱 파일(APK)에는 "누가 만들었는지"를 보여 주는 **서명**이 들어갑니다. 휴대폰은 같은 서명이 있는 새 판만 기존 앱 위에 업데이트로 깔아 줍니다. 그래서 서명에 쓰는 **열쇠 파일(키스토어, keystore)** 하나를 처음에 만들고, 그 뒤로는 계속 같은 파일을 씁니다.

GitHub Actions의 **Android** 작업(`.github/workflows/android.yml`)이 태그(`v…`)를 올릴 때 이 열쇠로 APK에 서명하고 릴리스에 `MyTinyLibrary-<판>-android.apk`를 붙입니다. 열쇠와 비밀번호는 저장소의 **비밀값(Secrets)** 4개로 넣어 둡니다. PR 확인 작업에는 비밀값이 필요 없습니다.

| 비밀값 이름 | 들어가는 것 |
|---|---|
| `ANDROID_KEYSTORE_B64` | 열쇠 파일 `release.jks`를 글자(base64)로 바꾼 것 |
| `ANDROID_KEYSTORE_PASSWORD` | 열쇠 파일 비밀번호 |
| `ANDROID_KEY_ALIAS` | 열쇠 이름 — `mtl` |
| `ANDROID_KEY_PASSWORD` | 열쇠 비밀번호 (아래 명령으로 만들면 열쇠 파일 비밀번호와 **같은 값**) |

> 이 문서에는 실제 비밀번호나 열쇠 내용을 절대 적지 않습니다. 저장소(git)에도 열쇠 파일을 넣지 않습니다.

## 1. 열쇠 파일 만들기 (처음 한 번)

`keytool`은 Java(JDK)에 들어 있는 도구라서 Java(JDK)가 필요합니다.

터미널에서:

```
mkdir -p ~/.config/mtl-android-signing
chmod 700 ~/.config/mtl-android-signing
keytool -genkeypair -v -keystore ~/.config/mtl-android-signing/release.jks -alias mtl -keyalg RSA -keysize 4096 -validity 36500
```

- 비밀번호를 두 번 묻습니다. 길고 새 비밀번호를 쓰고, 바로 비밀번호 관리 앱에 적어 두세요.
- 이름·조직·도시 등을 묻습니다. 아무 값이나 괜찮습니다(앱 정보에 보일 수 있으니 개인 정보는 피하세요). 마지막에 `yes`를 칩니다.
- `-validity 36500`은 100년 동안 쓸 수 있다는 뜻입니다.
- 열쇠 비밀번호를 따로 묻지 않으면 열쇠 파일 비밀번호와 같은 값입니다(요즘 Java의 기본 방식).

## 2. 백업하기 (꼭, 두 곳에)

열쇠 파일 `release.jks`와 비밀번호를 **저장소 밖 두 곳**에 보관합니다. 예:

| 보관 장소 | 무엇을 |
|---|---|
| 비밀번호 관리 앱 | 비밀번호 + `release.jks` 첨부 |
| 암호를 건 USB 또는 개인 클라우드의 암호화된 폴더 | `release.jks` (비밀번호는 같은 곳에 두지 않기) |

- 회사 공유 폴더, 메신저, 메일, 이 저장소(`studymd-ai`)에는 두지 않습니다.
- 맥의 `~/.config/mtl-android-signing/release.jks`는 그대로 둡니다(세 번째 사본).

## 3. 비밀값 4개 넣기 (처음 한 번)

비밀값은 GitHub **환경(Environment) `android-signing`**에 넣습니다(2026-12-28 점검 F4). 이 환경은 APK에 서명만 하는 작업(`android.yml`의 `sign`)이 씁니다. 그 작업은 저장소 코드도 받지 않고, 빌드가 끝난 서명 안 된 APK만 받아 SDK의 `zipalign`·`apksigner`로 서명합니다. npm·Gradle 같은 빌드 도구는 키가 없는 앞 작업에서만 돕니다.

1. GitHub 저장소 → **Settings → Environments → New environment** → 이름 `android-signing`. **Required reviewers**에 본인을 넣으면 서명 때마다 승인 버튼을 누르게 됩니다. **Deployment branches and tags**는 "Selected"로 `main`과 태그 `v*`만 허용합니다.
2. 값은 화면에 띄우지 않습니다.

```
base64 -i ~/.config/mtl-android-signing/release.jks | gh-personal secret set ANDROID_KEYSTORE_B64 --env android-signing --repo wshin2000-SJman/studymd-ai
gh-personal secret set ANDROID_KEYSTORE_PASSWORD --env android-signing --repo wshin2000-SJman/studymd-ai
gh-personal secret set ANDROID_KEY_PASSWORD --env android-signing --repo wshin2000-SJman/studymd-ai
gh-personal secret set ANDROID_KEY_ALIAS --env android-signing --repo wshin2000-SJman/studymd-ai --body mtl
```

3. 확인한 뒤 예전 저장소 비밀값 4개는 지웁니다(`gh-personal secret delete <이름> --repo wshin2000-SJman/studymd-ai`).

- 두 번째·세 번째 줄은 값을 붙여 넣으라고 묻습니다(입력한 글자는 화면에 보이지 않음). 둘 다 1단계에서 정한 비밀번호입니다.
- 넣었는지는 `gh secret list --repo wshin2000-SJman/studymd-ai`로 이름만 확인할 수 있습니다(값은 GitHub도 다시 보여 주지 않습니다).

## 4. 확인 (버튼 한 번)

GitHub 저장소 → **Actions** → **Android** → **Run workflow**를 누릅니다. 명령으로는:

```
gh workflow run android.yml --repo wshin2000-SJman/studymd-ai
```

- 비밀값이 다 있으면 서명된 APK를 만들어 작업 결과(Artifacts)의 `android-release-apk`로 남깁니다. 손으로 돌린 것은 릴리스에 붙이지 않습니다(시험용).
- 그 전에 시험(`cargo test` 컴퓨터판·휴대폰판, 화면 `npm test`)이 먼저 돌고, 실패하면 빌드하지 않습니다(점검 A4).
- 비밀값이 하나라도 없으면 서명 작업(`sign`) 첫 단계에서 **"Android signing secrets missing: …"** 라고 빠진 이름을 알려 주고 서명하지 않고 멈춥니다.

## 그다음부터

- 앱 새 판은 지금처럼 `rust-server/Cargo.toml`의 판을 올리고 태그(`v1.2.3`)를 올리면 됩니다. APK의 판 번호도 `Cargo.toml`에서 자동으로 읽습니다(태그와 다르면 멈춤).
- 태그를 올리면 Android 작업이 `release.yml`이 릴리스를 만들 때까지(최대 30분) 기다렸다가 APK를 붙이고, `SHA256SUMS.txt`에 APK 줄을 더합니다.

## 열쇠를 잃어버리면

- **같은 앱으로 업데이트를 낼 수 없습니다.** 새 열쇠로 서명한 APK는 휴대폰이 "다른 앱"으로 보고 업데이트를 거부합니다.
- 사용자는 **앱을 지우고 새로 깔아야** 합니다. 이때 `Documents/MyTinyLibrary`(휴대폰의 문서 폴더)에 있는 **노트는 그대로 남습니다.** 앱 안에만 있던 것(화면 설정, 최근에 연 목록, 저장하지 못한 글 보관본 등)은 지워집니다. 노트 폴더 대신 앱 폴더를 쓰고 있었다면(파일 접근 권한을 주지 않은 경우) 그 노트도 함께 지워지니, 지우기 전에 옮겨 두게 안내합니다.
- 새 열쇠를 만들려면 1~3단계를 다시 하고(비밀값은 같은 이름으로 덮어씀), 릴리스 안내문에 "한 번 지우고 다시 설치"를 적습니다.
- 열쇠가 남에게 새어 나갔다고 의심되면(파일과 비밀번호가 함께) 잃어버린 것과 똑같이 새 열쇠로 바꿉니다. 그 열쇠로는 누구나 "업데이트처럼 보이는" 가짜 앱을 만들 수 있습니다.
