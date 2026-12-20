# 지식의 전당 (HALL OF KNOWLEDGE)

React(CodeMirror 6) + Python(FastAPI + LiteLLM) 기반의 로컬 마크다운 AI 학습 노트 앱입니다.

## 주요 기능
- **멀티 LLM 라우터 (LiteLLM)**: 설정창에서 Gemini, OpenAI, Anthropic, OpenRouter, Ollama 등의 API 키와 모델을 입력하면 즉시 전환 가능
- **채팅 → 마크다운 선택 삽입**: AI 답변 전체 추가 또는 원하는 문단만 드래그해 마크다운 노트에 바로 추가
- **마크다운 인라인 추가 질문**: 노트를 읽다가 단어/문장을 드래그해 추가 질문 후 **질문 위치 바로 아래 삽입(`<details>` / 인용구)** 또는 **표준 마크다운 주석(`[^번호]`)**으로 반영
- **실시간 목차(TOC) & 각주 팝오버**: `#`~`####` 헤더 실시간 목차 생성/이동, 각주 클릭 시 제자리 팝오버 표시
- **로컬 `.md` 파일 직접 저장**: Obsidian 볼트 등 로컬 폴더를 그대로 지정해 사용 가능

## 실행 방법

### 1. 간편 실행 (빌드된 프론트엔드 + 백엔드 통합 실행)
`start.bat`을 더블클릭하거나 터미널에서 아래 명령어를 실행하세요:
```powershell
cd d:\Antigravity\ai-study-notes\backend
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```
그 후 브라우저에서 `http://127.0.0.1:8000`에 접속합니다.

### 2. 개발 모드 (프론트엔드 핫 리로드)
- 백엔드: `cd backend; .\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000`
- 프론트엔드: `cd frontend; npm.cmd run dev` (접속: `http://localhost:5173`)
