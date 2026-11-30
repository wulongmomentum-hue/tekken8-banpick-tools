@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\no-quickedit.ps1" >nul 2>&1
set BP_ONLINE=1
node server.js
pause
