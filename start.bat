@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto node_missing
node "%~dp0dota.mjs" --serve --open
if errorlevel 1 goto failed
exit /b 0

:node_missing
echo Node.js 22 or newer is required: https://nodejs.org/
pause
exit /b 1

:failed
pause
exit /b 1
