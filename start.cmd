@echo off
setlocal
cd /d "%~dp0"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=8787"
set "EXTRA="
if not "%~2"=="" set "EXTRA=%~2 %~3"

where node >nul 2>nul
if %errorlevel%==0 (
  set "NODE=node"
) else (
  set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
)

if not exist "demo\demo.mp4" (
  echo Generating demo video...
  %NODE% demo\make-demo.mjs
)

echo.
echo   Best Moments - video highlights cutter
echo   URL: http://127.0.0.1:%PORT%/
echo   Stop: Ctrl+C
echo.

start "" cmd /c "timeout /t 1 >nul & start "" http://127.0.0.1:%PORT%/"
%NODE% server.mjs --port %PORT% %EXTRA%
if errorlevel 1 (
  echo.
  echo Failed to start. Install Node.js from nodejs.org or check the error above.
  pause
)
endlocal
