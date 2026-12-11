@echo off
rem Double-click to run the Windows app from this folder (development copy).
cd /d "%~dp0"
if not exist node_modules\electron (
  echo First run: downloading Electron...
  call npm.cmd install || goto :fail
)
call npm.cmd start || goto :fail
exit /b 0

:fail
echo.
echo Something went wrong. Please send a screenshot of this window.
pause
