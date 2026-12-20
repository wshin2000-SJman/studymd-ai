# My Tiny Library

AI와 대화하며 공부한 내용을 로컬 `.md` 파일로 차곡차곡 쌓아 나만의 도서관을 키워가는 마크다운 학습 앱입니다.  
제작자: **Wonseup Shin** ([wsshin.vercel.app](https://wsshin.vercel.app/))

## 주요 기능
- **멀티 AI 라우터**: 설정창에서 Gemini, OpenAI, Anthropic, OpenRouter, Ollama, Custom API 키와 모델을 입력하면 즉시 전환 (실시간 모델 목록 불러오기 지원)
- **채팅 → 마크다운 선택 삽입**: AI 답변 전체 추가 또는 원하는 문단만 드래그해 마크다운 노트에 바로 추가
- **마크다운 인라인 추가 질문**: 노트를 읽다가 단어/문장을 드래그해 추가 질문 후 **질문 위치 바로 아래 삽입(`<details>` / 콜아웃)** 또는 **표준 마크다운 주석(`[^번호]`)**으로 반영
- **옵시디언급 편집기 (CodeMirror 6)**: 실시간 문법 강조, `Ctrl+Z` 실행 취소, 표 크기 선택기, 미리보기 체크박스 클릭, LaTeX(KaTeX) 수식, 코드 하이라이팅/복사, 클립보드 이미지 붙여넣기(`Ctrl+V`), 전체 본문 검색, 4가지 눈 보호 테마(기본: 웜 페이퍼)
- **13단계 도서관 성장 등급**: `Lv.1 소박한 책꽂이` → … → `Lv.12 데이터센터` → `Lv.13 아카식레코드`

## 설치 및 실행 방법

### 1. Windows 설치 파일 (추천 — 외부 의존성 제로, 약 4.2 MB)
`installer/output/MyTinyLibrary-Setup-1.0.0.exe`를 실행해 일반 프로그램처럼 설치하고, Windows **설정 → 앱**에서 깔끔하게 제거할 수 있습니다. (한국어·영어·일본어 지원, 제거 시 사용자 `notes/` 폴더는 안전하게 보존)

### 2. 포터블 단독 실행 파일 (약 3.6 MB)
`MyTinyLibrary.exe` 파일 하나만 원하는 폴더에 두고 더블클릭하면 Python·Node.js 없이 즉시 실행됩니다.

### 3. 소스에서 직접 빌드하기
```powershell
# 1) 프론트엔드 빌드
cd frontend
npm.cmd install
npm.cmd run build

# 2) 초경량 단독 Rust 실행 파일 빌드
cd ..\rust-server
cargo build --release
Copy-Item target\release\MyTinyLibrary.exe ..\MyTinyLibrary.exe -Force

# 3) Windows 설치 파일(Setup.exe) 패키징 (Inno Setup 6 필요)
powershell -ExecutionPolicy Bypass -File ..\installer\build_installer.ps1
```
