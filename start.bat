@echo off
chcp 65001 >nul
cd /d "%~dp0backend"
echo ============================================
echo   지식의 전당 (HALL OF KNOWLEDGE) 서버 시작
echo   준비가 완료되면 브라우저가 자동으로 열립니다.
echo   주소: http://127.0.0.1:8000
echo ============================================

start /b "" powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/api/health' -TimeoutSec 1; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:8000'; break } } catch {}; Start-Sleep -Milliseconds 500 }"

".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port 8000
pause
