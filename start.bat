@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem Port: use the PORT environment variable if set, otherwise 8000.
if "%PORT%"=="" set "PORT=8000"

if not exist "backend\.venv\Scripts\python.exe" (
  echo [안내] 파이썬 가상환경^(backend\.venv^)이 없습니다.
  echo   먼저 아래 명령을 한 번 실행해 주세요:
  echo     cd backend
  echo     python -m venv .venv
  echo     .venv\Scripts\python.exe -m pip install -r requirements.txt
  pause
  exit /b 1
)

if not exist "frontend\dist\index.html" (
  echo [안내] 화면 파일^(frontend\dist^)이 없습니다.
  echo   먼저 아래 명령을 한 번 실행해 주세요:
  echo     cd frontend
  echo     npm.cmd ci
  echo     npm.cmd run build
  pause
  exit /b 1
)

cd /d "%~dp0backend"
echo ============================================
echo   My Tiny Library 서버를 시작합니다...
echo   준비가 완료되면 브라우저가 자동으로 열립니다.
echo   주소: http://127.0.0.1:%PORT%
echo ============================================

start /b "" powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/api/health' -TimeoutSec 1; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:%PORT%'; break } } catch {}; Start-Sleep -Milliseconds 500 }"

".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port %PORT%
pause
