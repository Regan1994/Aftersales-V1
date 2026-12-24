@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 goto failed
set "SERVICE_DESK_HOST=0.0.0.0"
set "SERVICE_DESK_PORT=8080"
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0ServiceDeskHostControl.ps1"
if errorlevel 1 goto failed
exit /b 0
:failed
echo Service Desk startup failed.
echo Error log: %TEMP%\service-desk-host-control-error.log
pause
exit /b 1
