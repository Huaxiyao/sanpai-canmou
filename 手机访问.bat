@echo off
rem Start a tiny web server so phones and tablets on the same Wi-Fi can open this page in their browser.
rem Close this window (or press Ctrl+C) to stop it.
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js was not found. Install it from https://nodejs.org/ then run this again.
  echo.
  pause
  exit /b 1
)
node tools\serve.mjs
echo.
pause
