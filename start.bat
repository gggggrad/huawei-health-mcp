@echo off
chcp 65001 >nul 2>&1
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ============================================================
echo    Huawei Health MCP - One-Click Sync
echo ------------------------------------------------------------
echo    * Logged in : reuses existing browser window without popups
echo    * First run : complete login in browser window once
echo    * Output    : Desktop\huawei-health-report.txt
echo ============================================================
echo.

set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"

if not defined NODE_EXE (
  for /d %%d in ("%LOCALAPPDATA%\Programs\*") do (
    if exist "%%d\node.exe" set "NODE_EXE=%%d\node.exe"
  )
)

if not defined NODE_EXE (
  echo [ERROR] Node.js 18+ not found. Install from https://nodejs.org
  pause
  exit /b 1
)

if not exist "node_modules\puppeteer-core" (
  echo Installing Node dependencies...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

echo [1/2] Syncing Huawei Health data (last 24 months)...
"!NODE_EXE!" "%~dp0src\cli.js" sync --months 24
if errorlevel 1 goto :failed

echo [2/2] Exporting TXT report to Desktop...
"!NODE_EXE!" "%~dp0src\cli.js" export --out "%USERPROFILE%\Desktop\huawei-health-report.txt"
if errorlevel 1 goto :failed

echo.
echo Done! Report written to Desktop\huawei-health-report.txt
echo Cache saved in data\health-cache.json
pause
exit /b 0

:failed
echo.
echo [FAILED] Sync incomplete. Check data\sync.log for details.
pause
exit /b 1
