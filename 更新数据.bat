@echo off
rem Fetch the latest ranked data from topbrawl.com. Double-click to run. Needs internet.
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js was not found. Install it from https://nodejs.org/ then run this again.
  echo.
  pause
  exit /b 1
)
node tools\fetch-data.mjs
echo.
pause
