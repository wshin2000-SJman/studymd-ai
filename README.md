<div align="center">
  <img src="frontend/public/icon-512.png" alt="My Tiny Library 마스코트" width="168" style="border-radius: 24px;" />
  <h1>My Tiny Library</h1>
  <p><strong>AI 사서와 대화하며 나만의 지식을 차곡차곡 쌓아가는 초경량 마크다운 학습 도서관</strong></p>
  <p>
    <a href="https://github.com/wshin2000-SJman/studymd-ai/releases/latest">
      <img src="https://img.shields.io/badge/Download-Windows%20%26%20macOS%20(Latest)-3B6E5C?style=for-the-badge" alt="Download Latest Release" />
    </a>
  </p>
  <p>
    Made by <strong>Wonseup Shin</strong> · <a href="https://wsshin.vercel.app/">wsshin.vercel.app</a>
  </p>
</div>

---

## My Tiny Library란?

AI 채팅으로 공부하다 보면 좋은 설명을 듣고도 대화가 위로 흘러가 버려, 나중에 마크다운 노트로 다시 옮겨 정리하는 과정이 매우 번거롭습니다.  
**My Tiny Library**는 **로컬 `.md` 노트 편집기**와 **멀티 AI 채팅**을 한 화면에 결합해, 대화 속 핵심만 바로 노트에 담고 노트를 읽다가 궁금한 단어는 그 자리에서 추가 질문해 **본문 아래** 또는 **표준 마크다운 주석(`[^1]`)**으로 즉시 기록할 수 있는 개인 학습용 데스크톱 앱입니다.

- **초경량 단독 실행 (약 `3.6 MB` / 설치 파일 약 `4.2 MB`)**: Python이나 Node.js를 설치할 필요가 전혀 없습니다.
- **100% 로컬 `.md` 파일 저장**: 노트는 내 PC의 평범한 `.md` 파일입니다. Obsidian 볼트 폴더를 노트 폴더로 지정해 함께 쓸 수 있습니다.
- **눈이 편한 4가지 테마**: 기본 **웜 페이퍼(세피아)**, **웜 다크(차콜)**, **에버포레스트**, **기본 다크**를 설정창에서 실시간 미리보기로 전환할 수 있습니다.
- **웹 검색으로 답하기**: 채팅에서 스위치를 켜면 Gemini·Claude·OpenRouter가 웹을 검색해 답합니다. 무료 키로 표시한 공급자에서는 막혀 있습니다.

---

## 빠른 설치 및 시작 (Windows & macOS)

> **먼저 알아 두세요**: 이 앱은 무료 오픈소스라 Windows 코드 서명과 Apple 공증(Notarization, 애플의 사전 검사)을 받지 않았습니다. 그래서 처음 실행할 때 경고가 뜰 수 있습니다. 실행 전에 아래 **[내려받은 파일 확인하기](#내려받은-파일-확인하기-sha256)** 로 파일이 진짜인지 먼저 확인해 주세요.

### Windows
- **설치 파일 (추천)**: [Releases 페이지](https://github.com/wshin2000-SJman/studymd-ai/releases/latest)에서 **`MyTinyLibrary-Setup-*.exe`** (약 4.2 MB)를 다운로드해 실행합니다.
  - 한국어·영어·일본어 설치 마법사를 지원하며, 지금 로그인한 사용자 계정에만 설치되므로 관리자 권한이 필요 없습니다.
  - 서명되지 않은 앱이라 "Windows의 PC 보호" 창이 뜨면 **추가 정보 → 실행**을 누르면 됩니다.
  - 제거는 Windows **설정 → 앱**에서 합니다. 제거할 때 **"설정과 API 키도 삭제할까요?"** 라고 묻고, [예]를 누를 때만 설정 파일을 지웁니다. **작성한 노트는 어느 쪽을 골라도 지우지 않습니다.**
- **무설치 포터블**: **`MyTinyLibrary.exe`** (약 3.6 MB)만 받아 원하는 폴더에서 더블클릭으로 바로 실행할 수 있습니다.
- **저장 위치 (Windows)**
  - 노트: `문서\MyTinyLibrary` (`%USERPROFILE%\Documents\MyTinyLibrary`)
  - 설정·API 키: `%APPDATA%\MyTinyLibrary\data\settings.json`
  - 예전 버전에서 쓰던 `data\settings.json`(실행 파일 옆)이 있으면 처음 실행할 때 새 위치로 복사해 오고, 실행 파일 옆 `notes` 폴더에 노트가 있으면 그 폴더를 계속 씁니다.
- **포터블 모드**: 실행 파일과 같은 폴더에 `portable.txt` 라는 빈 파일을 만들어 두면, 설정과 노트를 실행 파일 옆 `data\`·`notes\` 폴더에 저장합니다(USB에 넣어 다닐 때 편리).

### macOS (Apple Silicon M1~M6 등 모든 M 칩 / Intel)
1. [Releases 페이지](https://github.com/wshin2000-SJman/studymd-ai/releases/latest)에서 맥 기종에 맞는 `.dmg` 파일을 다운로드합니다.
   - Apple Silicon (M1 이후 모든 M 칩, M6 포함): **`MyTinyLibrary-*-macos-apple-silicon.dmg`** — 칩 세대와 상관없이 같은 파일입니다. macOS 12 이상.
   - Intel Mac: **`MyTinyLibrary-*-macos-intel.dmg`**
2. `.dmg`를 열고 **`My Tiny Library.app`**을 **`Applications`** 폴더로 끌어다 놓습니다.
3. *(처음 실행 시)* Apple 공증을 받지 않은 앱이라 macOS가 "확인되지 않은 개발자" 경고를 띄웁니다. **먼저 [파일 확인](#내려받은-파일-확인하기-sha256)으로 `.dmg`가 진짜인지 확인한 뒤**, 앱 아이콘을 **`우클릭 → 열기`** 하거나 터미널에서 아래 명령을 한 번만 실행하고 열어 주세요. (이 명령은 "인터넷에서 받은 파일" 표시를 지워 경고를 끄는 것이므로, 믿을 수 있는 파일에만 쓰세요.)
   ```bash
   xattr -cr "/Applications/My Tiny Library.app"
   ```
4. macOS 앱 버전의 기본 노트 폴더는 `~/Documents/MyTinyLibrary`, 설정 파일은 `~/Library/Application Support/MyTinyLibrary/data/settings.json`(나만 읽을 수 있는 권한 `chmod 600`)에 저장됩니다.

### 실행 방식 알아 두기
- 앱을 실행하면 내 PC 안에서만 쓰는 작은 서버가 켜지고 기본 브라우저에 화면이 열립니다. 이미 실행 중일 때 아이콘을 다시 누르면 새로 켜지 않고 **기존 창을 다시 엽니다**(한 번에 하나만 실행).
- 따로 뜨는 검은 창(터미널)은 없습니다. **앱 창을 닫으면 약 3분 뒤 서버도 스스로 꺼집니다.** 그 사이에 아이콘을 다시 누르면 기존 서버가 그대로 창을 엽니다.
- 브라우저 주소를 직접 입력해 들어가면 "앱 아이콘으로 다시 열어 주세요" 안내가 나옵니다. 보안을 위해 앱 아이콘으로 연 창에서만 쓸 수 있습니다.

### 내려받은 파일 확인하기 (SHA256)
Releases 페이지에는 각 파일의 고유 값(SHA256 체크섬)을 적은 **`SHA256SUMS.txt`** 가 함께 올라갑니다. 내려받은 파일의 값이 이 파일에 적힌 값과 **똑같으면** 중간에 바뀌지 않은 진짜 파일입니다.
- **Windows** (PowerShell):
  ```powershell
  Get-FileHash .\MyTinyLibrary-Setup-1.2.3.exe -Algorithm SHA256
  ```
- **macOS** (터미널):
  ```bash
  shasum -a 256 ~/Downloads/MyTinyLibrary-1.2.3-macos-apple-silicon.dmg
  ```
  (`1.2.3` 자리에는 실제로 받은 파일 이름을 넣으세요.)

### 첫 실행 후 API 키 설정
1. 화면 오른쪽 상단의 **API 키 / 설정(톱니바퀴)** 버튼을 클릭합니다.
2. 사용할 AI 제공자(**Google Gemini**, **OpenAI**, **Anthropic Claude**, **OpenRouter**, **Ollama**, **Custom**)를 선택하고 API 키를 입력합니다. (Ollama와 키가 필요 없는 Custom 서버는 키 없이 쓸 수 있습니다. 서버 주소(Base URL)는 Ollama와 Custom에서만 바꿀 수 있습니다.)
3. **[API에서 실시간 모델 불러오기]** 버튼을 누르면 해당 API 키로 사용 가능한 최신 모델 목록을 바로 선택할 수 있습니다.
4. **저장하고 바로 적용**을 누르면 오른쪽 **AI 채팅**과 본문 **추가 질문**이 즉시 활성화됩니다.  
   *(API 키는 내 PC의 `settings.json`에만 저장되고(나만 읽을 수 있는 권한), 질문할 때 내가 고른 AI 회사로만 보냅니다. 설정창 화면에는 키의 끝 4자리만 보입니다. 설정 파일 위치는 설정창에도 표시됩니다.)*

---

## 주요 기능

### 1. AI 채팅 → 마크다운 선택 삽입
- **전체 추가**: AI 답변 하단의 **[노트에 추가]** 버튼으로 답변 전체를 현재 노트에 추가합니다.
- **부분 발췌**: AI 답변 중 **원하는 문장이나 문단만 드래그**하면 뜨는 **[선택 영역 노트에 추가]** 버튼으로 필요한 부분만 깔끔하게 옮깁니다.
- **현재 노트 참고**: 채팅 상단의 **[현재 노트 내용 참고]**를 켜두면 AI가 지금 보고 있는 노트 맥락을 이해하고 답변합니다.

### 2. 노트 읽다가 바로 추가 질문 → 아래 삽입 또는 주석(각주)
- 마크다운 미리보기(또는 편집기)에서 궁금한 단어·문장을 드래그하고 **[이 내용 추가 질문]**을 누르면 주변 문맥과 함께 AI에게 질문합니다.
- 답변을 노트에 반영할 때 3가지 방식 중 선택할 수 있습니다:
  - **아래 삽입 (접기)**: `<details>` 접기 블록으로 해당 문단 바로 아래에 삽입
  - **아래 삽입 (콜아웃)**: `> [!note]` 콜아웃(옵시디언과 같은 상자) 블록으로 삽입
  - **주석(각주)으로 달기**: 선택한 구절 뒤에 `[^번호]`를 달고 문서 하단에 표준 각주 추가 (미리보기에서 각주 번호 클릭 시 제자리 팝오버로 즉시 확인)

### 3. 옵시디언급 마크다운 편집기 (CodeMirror 6)
- **실시간 문법 강조 & `Ctrl+Z` / `Ctrl+Y` 실행 취소·다시 실행** (앱을 껐다 켜면 실행 취소 기록은 남지 않습니다)
- **시각적 표 크기 선택기** (6×6 그리드 및 최대 20×12 직접 입력)
- **미리보기 체크박스 클릭 토글** (`- [ ]` ↔ `- [x]` 원본 즉시 반영)
- **LaTeX(KaTeX) 수식** (`$E=mc^2$`, `$$...$$`), **코드 문법 강조 & 복사 버튼**
- **콜아웃(인용구 상자)** (`> [!note]`, `> [!tip]`, `> [!warning]` 등, 옵시디언과 같은 문법) 및 **형광펜 하이라이트** (`==강조==`)
- **클립보드 이미지 붙여넣기(`Ctrl+V`)** 및 드래그 첨부 (노트 폴더 안 `assets/` 폴더에 자동 저장, 이미지 한 장 최대 10MB)
- **외부 이미지는 자동으로 불러오지 않음**: 노트나 AI 답변에 인터넷 주소 이미지(`![](https://...)`)가 있으면, 내 정보가 새지 않도록 그림 대신 **"외부 이미지: 사이트 이름"** 링크로 보여 줍니다. 클릭하면 새 창에서 열립니다.
- **문서 내 찾기/바꾸기** (`Ctrl+F` 찾기, `Ctrl+H` 바꾸기 — 한글 찾기/바꾸기 패널)
- **노트 크기 제한**: 노트 한 개는 최대 5MB, 목록에는 최대 20,000개 노트와 20단계 깊이의 폴더까지 보이고, 넘으면 화면에 알려 줍니다. 점(.)으로 시작하는 폴더와 휴지통(`.trash`)은 목록에 나오지 않습니다.
- **다른 프로그램에서 바뀐 노트 보호**: 앱 밖(예: Obsidian)에서 같은 노트를 고친 뒤 저장하려 하면 "다른 프로그램에서 이 노트가 바뀌었습니다." 라고 알려 주어 덮어쓰기를 막습니다.

### 4. 서가(폴더) 관리 & 실시간 목차(TOC) & 전체 본문 검색
- 좌측 **노트** 탭에서 계층형 폴더 생성/삭제, 폴더 내 바로 노트 생성, **드래그 앤 드롭 이동**, 인라인 이름 변경을 지원합니다.
- 노트나 폴더를 삭제하면 바로 지우지 않고 노트 폴더 안의 숨은 **`.trash`** 폴더로 옮깁니다. 실수로 지웠다면 그 폴더에서 꺼내면 됩니다.
- 검색창의 **[이름 / 본문]** 토글로 폴더 안의 모든 `.md` 노트 본문을 검색하고 클릭 시 해당 줄로 바로 이동합니다.
- 좌측 **실시간 목차** 탭에서 `#`~`######` 헤더를 실시간 파싱해 클릭으로 즉시 점프할 수 있습니다.

### 5. 13단계 도서관 성장 등급 (My Tiny Library Rank)
노트를 쓰고 주석을 달아 지식을 쌓을수록(글자 `+1 pt` · 노트 `+300 pt` · 주석 `+150 pt`) 상단 도서관 등급이 성장합니다. 상단 등급 배지를 클릭하면 다음 등급까지의 진행률과 통계를 확인할 수 있습니다.

| Lv | 등급명 | 필요 포인트 | Lv | 등급명 | 필요 포인트 |
| :---: | :--- | :---: | :---: | :--- | :---: |
| **Lv.1** | 소박한 책꽂이 | `0 pt` | **Lv.8** | 구립 도서관 | `400,000 pt` |
| **Lv.2** | 근사한 책꽂이 | `3,000 pt` | **Lv.9** | 시립 도서관 | `760,000 pt` |
| **Lv.3** | 작은 책장 | `10,000 pt` | **Lv.10** | 국립 도서관 | `1,300,000 pt` |
| **Lv.4** | 육중한 책장 | `24,000 pt` | **Lv.11** | 대도서관 | `2,000,000 pt` |
| **Lv.5** | 아담한 서재 | `50,000 pt` | **Lv.12** | 데이터센터 | `3,000,000 pt` |
| **Lv.6** | 근사한 서재 | `100,000 pt` | **Lv.13** | **아카식레코드** | `5,000,000 pt` |
| **Lv.7** | 우리동네 도서관 | `200,000 pt` | | | |

---

## 주요 단축키

| 단축키 | 동작 |
| :--- | :--- |
| `Ctrl + S` | 현재 노트 즉시 저장 (자동 저장 1.2초 기본 활성화) |
| `Ctrl + E` | 보기 모드 전환 (미리보기 ↔ 분할 ↔ 편집) |
| `Ctrl + F` / `Ctrl + H` | 문서 내 찾기 / 바꾸기 |
| `Ctrl + B` / `Ctrl + I` | 굵게 (`**`) / 기울임 (`*`) 토글 |
| `Ctrl + Shift + H` | 형광펜 하이라이트 (`==강조==`) 토글 |
| `Ctrl + Shift + X` | 취소선 (`~~`) 토글 |
| `Ctrl + K` / ``Ctrl + ` `` | 링크 삽입 / 인라인 코드 토글 |
| `Tab` / `Shift + Tab` | 멀티라인 들여쓰기 / 내어쓰기 |
| `Alt + ↑` / `Alt + ↓` | 현재 줄 위/아래로 이동 |
| `Ctrl + V` (이미지) | 클립보드 스크린샷 로컬 저장 후 마크다운 자동 삽입 |

---

## 소스에서 직접 빌드하기

```powershell
# 1) 프론트엔드 빌드 (Node.js 22 권장)
cd frontend
npm.cmd ci
npm.cmd run build

# 2) 초경량 단독 Rust 실행 파일 빌드 (최신 stable Rust)
cd ..\rust-server
cargo build --release --locked
Copy-Item target\release\MyTinyLibrary.exe ..\MyTinyLibrary.exe -Force

# 3) Windows 설치 파일(Setup.exe) 패키징 (Inno Setup 6 필요, 버전은 생략 가능)
powershell -ExecutionPolicy Bypass -File ..\installer\build_installer.ps1 -Version 1.2.3
```

### (선택) Python 백엔드로 실행하기 — 개발·확장용
배포되는 앱은 Rust 서버이며, `backend/`의 Python(FastAPI + LiteLLM) 서버는 개발·실험용입니다. Windows 기준 순서입니다.

```powershell
# 0) 위 1)번처럼 frontend\dist 를 먼저 만들어 둡니다.

# 1) 가상환경 만들기 (Python 3.11 이상, 3.12 권장)
cd backend
python -m venv .venv

# 2) 필요한 패키지 설치 (requirements.txt 에 버전이 정확히 고정되어 있습니다)
.venv\Scripts\python.exe -m pip install -r requirements.txt

# 3) 저장소 맨 위 폴더에서 실행 → 준비되면 브라우저가 자동으로 열립니다
cd ..
.\start.bat
```
- 기본 주소는 `http://127.0.0.1:8000` 이며, 다른 포트를 쓰려면 실행 전에 포트를 정해 둡니다(PowerShell: `$env:PORT = 8010`, 명령 프롬프트: `set PORT=8010`).
- Python 백엔드는 설정과 API 키를 `backend\data\settings.json`에, 노트는 기본으로 저장소의 `notes\` 폴더에 저장합니다.

---

## 프로젝트 구조

```text
studymd-ai/
├── frontend/          # React + TypeScript + Tailwind CSS + CodeMirror 6 + KaTeX
├── rust-server/       # 초경량 단독 실행 Rust(Axum) 서버 & 멀티 LLM 스트리밍 라우터
├── backend/           # (선택) Python FastAPI + LiteLLM 개발/확장용 백엔드
├── installer/         # Inno Setup 6 Windows 설치 마법사 스크립트 (KR/EN/JP)
└── notes/             # 시작하기 노트 (Python 백엔드의 기본 노트 폴더)
```

---

## 글꼴

화면의 영문·한글은 모두 **D2Coding**(NAVER, SIL Open Font License 1.1)으로 표시합니다. 글꼴을 프로그램 안에 넣어 두어 Windows·macOS·Linux 어디서나 같은 모양으로 보입니다. 라이선스 전문: `frontend/src/assets/fonts/D2Coding-OFL.txt`

---

## 제작자

- **Wonseup Shin** — [https://wsshin.vercel.app/](https://wsshin.vercel.app/)
