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

- **초경량 단독 실행 (`3.6 MB` / 설치 파일 `4.2 MB`)**: Python이나 Node.js를 설치할 필요가 전혀 없습니다.
- **100% 로컬 `.md` 파일 저장**: Obsidian 볼트 폴더를 그대로 지정해 완벽하게 호환해서 쓸 수 있습니다.
- **눈이 편한 4가지 테마**: 기본 **웜 페이퍼(세피아)**, **웜 다크(차콜)**, **에버포레스트**, **기본 다크**를 설정창에서 실시간 미리보기로 전환할 수 있습니다.

---

## 빠른 설치 및 시작 (Windows & macOS)

### Windows
- **설치 파일 (추천)**: [Releases 페이지](https://github.com/wshin2000-SJman/studymd-ai/releases/latest)에서 **`MyTinyLibrary-Setup-*.exe`** (약 4.2 MB)를 다운로드해 실행합니다.
  - 한국어·영어·일본어 설치 마법사를 지원하며 관리자 권한이 필요 없습니다.
  - 제거 시 Windows **설정 → 앱**에서 한 번에 제거할 수 있고, 사용자가 작성한 `notes/` 폴더는 안전하게 보존됩니다.
- **무설치 포터블**: **`MyTinyLibrary.exe`** (약 3.6 MB)만 받아 원하는 폴더에서 더블클릭으로 바로 실행할 수 있습니다.

### macOS (Apple Silicon M1~M4 / Intel)
1. [Releases 페이지](https://github.com/wshin2000-SJman/studymd-ai/releases/latest)에서 맥 기종에 맞는 `.dmg` 파일을 다운로드합니다.
   - Apple Silicon (M1/M2/M3/M4): **`MyTinyLibrary-*-macos-apple-silicon.dmg`**
   - Intel Mac: **`MyTinyLibrary-*-macos-intel.dmg`**
2. `.dmg`를 열고 **`My Tiny Library.app`**을 **`Applications`** 폴더로 끌어다 놓습니다.
3. *(처음 실행 시)* Apple 공증이 없는 오픈소스 무료 배포 앱이므로 보안 경고가 뜨면 앱 아이콘을 **`우클릭 → 열기`** 하거나, 터미널에서 아래 명령을 한 번만 실행한 뒤 열어 주세요.
   ```bash
   xattr -cr "/Applications/My Tiny Library.app"
   ```
4. macOS 앱 버전의 기본 노트 폴더는 `~/Documents/MyTinyLibrary`, 설정 파일은 `~/Library/Application Support/MyTinyLibrary/data/settings.json`(`chmod 600`)에 안전하게 저장됩니다.

### 첫 실행 후 API 키 설정
1. 화면 오른쪽 상단의 **API 키 / 설정(톱니바퀴)** 버튼을 클릭합니다.
2. 사용할 AI 제공자(**Google Gemini**, **OpenAI**, **Anthropic Claude**, **OpenRouter**, **Ollama**, **Custom**)를 선택하고 API 키를 입력합니다.
3. **[API에서 실시간 모델 불러오기]** 버튼을 누르면 해당 API 키로 사용 가능한 최신 모델 목록을 바로 선택할 수 있습니다.
4. **저장하고 바로 적용**을 누르면 오른쪽 **AI 채팅**과 본문 **추가 질문**이 즉시 활성화됩니다.  
   *(API 키는 외부로 전송되지 않으며, 내 PC의 `data/settings.json`에 소유자 전용 권한으로 로컬 저장됩니다.)*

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
  - **아래 삽입 (콜아웃)**: `> [!note]` 옵시디언 콜아웃 블록으로 삽입
  - **주석(각주)으로 달기**: 선택한 구절 뒤에 `[^번호]`를 달고 문서 하단에 표준 각주 추가 (미리보기에서 각주 번호 클릭 시 제자리 팝오버로 즉시 확인)

### 3. 옵시디언급 마크다운 편집기 (CodeMirror 6)
- **실시간 문법 강조 & 완벽한 `Ctrl+Z` 실행 취소**
- **시각적 표 크기 선택기** (6×6 그리드 및 최대 20×12 직접 입력)
- **미리보기 체크박스 클릭 토글** (`- [ ]` ↔ `- [x]` 원본 즉시 반영)
- **LaTeX(KaTeX) 수식** (`$E=mc^2$`, `$$...$$`), **코드 문법 강조 & 복사 버튼**
- **옵시디언 콜아웃** (`> [!note]`, `> [!tip]`, `> [!warning]` 등) 및 **형광펜 하이라이트** (`==강조==`)
- **클립보드 이미지 붙여넣기(`Ctrl+V`)** 및 드래그 첨부 (로컬 `notes/assets/` 자동 저장)
- **문서 내 검색/바꾸기** (제목 줄 인라인 검색창 + 한글화 찾기/바꾸기 패널)

### 4. 서가(폴더) 관리 & 실시간 목차(TOC) & 전체 본문 검색
- 좌측 **노트** 탭에서 계층형 폴더 생성/삭제, 폴더 내 바로 노트 생성, **드래그 앤 드롭 이동**, 인라인 이름 변경을 지원합니다.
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
# 1) 프론트엔드 빌드 (Node.js 18+)
cd frontend
npm.cmd install
npm.cmd run build

# 2) 초경량 단독 Rust 실행 파일 빌드 (Rust 1.75+)
cd ..\rust-server
cargo build --release
Copy-Item target\release\MyTinyLibrary.exe ..\MyTinyLibrary.exe -Force

# 3) Windows 설치 파일(Setup.exe) 패키징 (Inno Setup 6 필요)
powershell -ExecutionPolicy Bypass -File ..\installer\build_installer.ps1
```

---

## 프로젝트 구조

```text
ai-study-notes/
├── frontend/          # React + TypeScript + Tailwind CSS + CodeMirror 6 + KaTeX
├── rust-server/       # 초경량 단독 실행 Rust(Axum) 서버 & 멀티 LLM 스트리밍 라우터
├── backend/           # (선택) Python FastAPI + LiteLLM 개발/확장용 백엔드
├── installer/         # Inno Setup 6 Windows 설치 마법사 스크립트 (KR/EN/JP)
└── notes/             # 기본 로컬 마크다운 노트 폴더
```

---

## 제작자

- **Wonseup Shin** — [https://wsshin.vercel.app/](https://wsshin.vercel.app/)
