@echo off
rem Open the main page in the default browser.
cd /d "%~dp0"
if not exist "index.html" (
  echo index.html was not found in this folder.
  echo.
  pause
  exit /b 1
)
start "" "index.html"
