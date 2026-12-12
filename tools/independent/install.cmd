@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node.exe >nul 2>&1 || goto missing
where npm.cmd >nul 2>&1 || goto missing
where git.exe >nul 2>&1 || goto missing
where gcloud.cmd >nul 2>&1 || goto missing
if not exist "%APPDATA%\gcloud\application_default_credentials.json" (
  call gcloud.cmd auth application-default login
  if errorlevel 1 goto failed
)
call npm.cmd start
if errorlevel 1 goto failed
pause
exit /b 0
:missing
echo Install Node.js 22, Git and Google Cloud CLI first. See start.html.
start "" "%~dp0start.html"
:failed
pause
exit /b 1
