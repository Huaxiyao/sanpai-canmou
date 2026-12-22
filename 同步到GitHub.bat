@echo off
rem Push local commits to GitHub. Double-click to run. Needs internet.
rem The website (GitHub Pages) updates itself one or two minutes after the push.
chcp 65001 >nul
cd /d "%~dp0"
where git >nul 2>nul
if errorlevel 1 (
  echo [!] Git was not found. Install it from https://git-scm.com/ then run this again.
  echo.
  pause
  exit /b 1
)
git diff --quiet
if errorlevel 1 echo [!] You have changes that are not committed yet. They will NOT be uploaded.
git diff --cached --quiet
if errorlevel 1 echo [!] You have staged changes that are not committed yet. They will NOT be uploaded.
echo.
echo Uploading to GitHub...
git push origin main
if errorlevel 1 goto :failed
echo.
echo Done. The website updates itself in a minute or two:
echo https://huaxiyao.github.io/sanpai-canmou/
echo.
pause
exit /b 0
:failed
echo.
echo Upload failed. Read the messages above.
echo If a browser window asked you to sign in to GitHub, finish it and run this again.
echo.
pause
exit /b 1
