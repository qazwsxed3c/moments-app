@echo off
setlocal
cd /d "%~dp0"
where npm >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22 or newer and npm from nodejs.org, then run this file again.
  pause
  exit /b 1
)
call npm start -- --open %*
if errorlevel 1 pause
endlocal
