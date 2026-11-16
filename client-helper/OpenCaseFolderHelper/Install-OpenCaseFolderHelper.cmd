@echo off
setlocal
set "SCRIPT_DIR=%~dp0"

echo Installing Service Desk folder helper for the current Windows user...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%Install-OpenCaseFolderHelper.ps1"
if errorlevel 1 (
  echo.
  echo Installation failed. Please keep this window open and provide the error message to IT.
  pause
  exit /b 1
)

echo.
echo Installation completed. Return to Service Desk and test the open folder button.
pause
