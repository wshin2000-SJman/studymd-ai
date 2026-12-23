# 플러그인 목록 서명 (한 번만 하면 되는 일)

PR 병합 후, 앱 태그를 올리기 전에 한 번 합니다.

새 앱(1.0.7부터)은 서명된 플러그인 목록만 믿습니다. 목록 파일 `plugins-index.json` 옆에 서명 파일 `plugins-index.json.sig`가 있어야 플러그인을 설치하거나 업데이트할 수 있습니다. 옛 앱(1.0.6까지)은 서명 파일을 보지 않으므로 영향이 없습니다.

**이 PR을 main에 병합한 뒤, 앱 태그(`v…`)를 올리기 전에 아래 1~3을 한 번 해 두세요.** (2번의 버튼은 병합 뒤에야 생깁니다.) 안 해 두면 앱 릴리스 작업(`release.yml`)이 태그로 돌 때 "Check the plugin index is signed" 단계에서 멈춥니다(일부러 막는 것입니다). 손으로 돌리는 시험 빌드는 이 검사를 건너뜁니다.

## 1. 비밀값 넣기 (처음 한 번)

서명 키(비밀 키)를 GitHub 저장소 비밀값 `PLUGIN_INDEX_SIGNING_KEY`로 넣습니다. 키 내용은 화면에 띄우지 않고 파일에서 바로 넣습니다.

```
gh auth switch          # 개인 계정으로
gh secret set PLUGIN_INDEX_SIGNING_KEY --repo wshin2000-SJman/studymd-ai < ~/.config/mtl-plugin-signing/private.pem
gh auth switch          # 원래 계정으로
```

## 2. 지금 목록에 서명하기 (버튼 한 번)

GitHub 저장소 → **Actions** → **Plugin release** → **Run workflow**를 누릅니다.
명령으로 하려면:

```
gh workflow run plugins.yml --repo wshin2000-SJman/studymd-ai
```

이 작업은 지금 있는 `plugins-index.json`을 내용 그대로 두고 서명만 만들어 `plugins-index.json.sig`를 올립니다. 키가 없거나 앱에 든 공개 키와 짝이 아니면 아무것도 올리지 않고 멈춥니다. 키는 기록에 찍히지 않습니다.

## 3. 확인

릴리스 `plugins-index`의 파일 목록에 `plugins-index.json.sig`가 보이면 끝입니다.

```
gh release view plugins-index --repo wshin2000-SJman/studymd-ai
```

## 그다음부터

플러그인을 새로 낼 때(태그 `plugin-<id>-v<판>`) 서명은 자동으로 됩니다. 서명 키를 바꾸면 앱의 공개 키(`rust-server/src/plugins.rs`의 `INDEX_PUBLIC_KEY_B64`, `scripts/plugins/sign-index.mjs`의 `PUBLIC_KEY_B64`)도 함께 바꾸고 앱 새 판을 내야 합니다.
