# 플러그인 목록 서명 (한 번만 하면 되는 일)

PR 병합 후, 앱 태그를 올리기 전에 한 번 합니다.

새 앱(1.0.7부터)은 서명된 플러그인 목록만 믿습니다. 목록 파일 `plugins-index.json` 옆에 서명 파일 `plugins-index.json.sig`가 있어야 플러그인을 설치하거나 업데이트할 수 있습니다. 옛 앱(1.0.6까지)은 서명 파일을 보지 않으므로 영향이 없습니다.

**이 PR을 main에 병합한 뒤, 앱 태그(`v…`)를 올리기 전에 아래 1~3을 한 번 해 두세요.** (2번의 버튼은 병합 뒤에야 생깁니다.) 안 해 두면 앱 릴리스 작업(`release.yml`)이 태그로 돌 때 "Check the plugin index is signed" 단계에서 멈춥니다(일부러 막는 것입니다). 손으로 돌리는 시험 빌드는 이 검사를 건너뜁니다.

## 1. 비밀값 넣기 (처음 한 번)

서명 키(비밀 키)는 GitHub **환경(Environment) `plugin-signing`**의 비밀값 `PLUGIN_INDEX_SIGNING_KEY`로 넣습니다(2026-12-28 점검 F3). 서명하는 작업만 이 환경을 쓰고, 그 작업은 외부 패키지를 설치하거나 빌드하지 않습니다(F4).

1. GitHub 저장소 → **Settings → Environments → New environment** → 이름 `plugin-signing`.
   **Required reviewers**에 본인을 넣으면, 서명 작업이 돌 때마다 승인 버튼을 눌러야 진행됩니다(도용된 토큰만으로는 서명이 안 됨). **Deployment branches and tags**는 "Selected"로 하고 `main`과 태그 `plugin-*`만 허용합니다.
2. 키 내용은 화면에 띄우지 않고 파일에서 바로 넣습니다.

```
gh-personal secret set PLUGIN_INDEX_SIGNING_KEY --env plugin-signing --repo wshin2000-SJman/studymd-ai < ~/.config/mtl-plugin-signing/private.pem
```

3. 환경 비밀값이 들어간 것을 확인한 뒤, 예전 저장소 비밀값은 지웁니다: `gh-personal secret delete PLUGIN_INDEX_SIGNING_KEY --repo wshin2000-SJman/studymd-ai`

## 2. 지금 목록에 서명하기 (버튼 한 번)

GitHub 저장소 → **Actions** → **Plugin release** → **Run workflow**를 누릅니다.
명령으로 하려면:

```
gh workflow run plugins.yml --repo wshin2000-SJman/studymd-ai
```

이 작업은 먼저 지금 올라가 있는 `plugins-index.json`의 서명(`.sig`)이 앱의 공개 키로 맞는지 확인하고, 맞지 않거나 `.sig`가 없으면 아무것도 하지 않고 멈춥니다(누가 릴리스의 목록만 바꿔 둔 경우 공식 서명이 붙지 않게, F3). 맞으면 플러그인 항목은 그대로 두고 만든 시각 `generated_at`만 지금으로 바꿔 다시 서명하고, 목록과 `.sig`를 함께 올립니다. 키가 없거나 앱에 든 공개 키와 짝이 아니면 아무것도 올리지 않고 멈춥니다. 키는 기록에 찍히지 않습니다.

## 3. 확인

릴리스 `plugins-index`의 파일 목록에 `plugins-index.json.sig`가 보이면 끝입니다.

```
gh release view plugins-index --repo wshin2000-SJman/studymd-ai
```

## 그다음부터

플러그인을 새로 낼 때(태그 `plugin-<id>-v<판>`) 서명은 자동으로 됩니다(이때도 지금 목록의 서명을 먼저 확인합니다).

**유효 기간**: 앱은 `generated_at`이 180일보다 오래됐거나 하루보다 앞날인 목록을 거부합니다(예전 목록을 다시 내미는 공격 막기, R8). `generated_at`이 없는 예전 목록은 기록에 경고만 남기고 받아 줍니다. 반년 안에 새 플러그인을 내지 않으면 위 2번 버튼을 한 번 눌러 날짜를 새로 해 두세요(5개월쯤에 한 번 권장).

**키를 바꿀 때**: 앱의 공개 키를 새 것으로 바꾸면 지금 목록의 옛 서명은 새 키로 확인되지 않아 2번 작업이 멈춥니다. 이때는 지금 목록을 옛 공개 키로 손수 확인(`node scripts/plugins/verify-index.mjs`에 옛 키가 든 `plugins.rs`를 셋째 인자로)한 뒤, 맥에서 새 키로 `sign-index.mjs`를 돌려 두 파일을 올립니다. 서명 키를 바꾸면 앱의 공개 키(`rust-server/src/plugins.rs`의 `INDEX_PUBLIC_KEY_B64`, `scripts/plugins/sign-index.mjs`의 `PUBLIC_KEY_B64`)도 함께 바꾸고 앱 새 판을 내야 합니다.
