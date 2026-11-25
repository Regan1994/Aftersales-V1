@echo off
setlocal
title Service Desk Server

cd /d "%~dp0"
set "SERVICE_DESK_HOST=0.0.0.0"
set "SERVICE_DESK_PORT=8080"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 22 or newer was not found.
  echo.
  pause
  exit /b 1
)

echo Starting Service Desk...
echo Other computers can connect to this server on port 8080.
start "" "http://127.0.0.1:8080"
node server.js

echo.
echo Service Desk stopped. Start this file again to restart it.
pause
