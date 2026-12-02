@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-daemon.ps1"
echo.
echo Dashboard: http://127.0.0.1:18790/
pause
