@echo off
rem Update ranked stats and pro comps. Double-click to run. Needs internet.
rem Keeps your edited ban/pick lists and all pro-match data already cached.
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
if errorlevel 1 goto :failed
node tools\fetch-comps.mjs
if errorlevel 1 goto :failed
node tools\build-offline.mjs
if errorlevel 1 goto :failed
echo.
echo Done. Ranked stats, classes, pro comps and the offline HTML are up to date.
echo Send the HTML in the dist folder to your phone or tablet.
echo.
pause
exit /b 0
:failed
echo.
echo One of the update steps failed. Read the messages above.
echo.
pause
exit /b 1
