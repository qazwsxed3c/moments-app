@echo off
setlocal
cd /d "%~dp0"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=8787"
set "EXTRA="
if not "%~2"=="" set "EXTRA=%~2 %~3"

where npm >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22 or newer and npm from nodejs.org, then run this file again.
  pause
  exit /b 1
)

if not exist "node_modules\.bin\esbuild.cmd" (
  call npm ci --include=dev
  if errorlevel 1 exit /b 1
)
call npm run build
if errorlevel 1 exit /b 1

if not exist "demo\demo.mp4" (
  echo Generating demo video...
  node demo\make-demo.mjs
)

echo.
echo   Best Moments - video highlights cutter
echo   URL: http://127.0.0.1:%PORT%/
echo   Stop: Ctrl+C
echo.

start "" cmd /c "timeout /t 1 >nul & start "" http://127.0.0.1:%PORT%/"
node server.mjs --port %PORT% %EXTRA%
if errorlevel 1 (
  echo.
  echo Failed to start. Install Node.js from nodejs.org or check the error above.
  pause
)
endlocal
