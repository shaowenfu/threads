@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 from https://nodejs.org/
  pause
  exit /b 1
)
if not defined PORT set PORT=4317
echo Open http://127.0.0.1:%PORT%/
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:%PORT%/'"
node server.mjs
pause
