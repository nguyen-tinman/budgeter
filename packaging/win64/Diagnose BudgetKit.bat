@echo off
title BudgetKit Diagnostics
setlocal
cd /d "%~dp0"

if not exist "node\node.exe" (
  echo ERROR: node\node.exe is missing. Please right-click the ZIP and choose "Extract All..." first.
  pause
  exit /b 1
)

echo Running BudgetKit self-check...
echo (This report contains no financial data, balances, or merchant names.)
echo.

"%~dp0node\node.exe" "%~dp0server.mjs" --diagnose
set "EXITCODE=%ERRORLEVEL%"

echo.
if exist "data\logs\diagnostic-report.txt" (
  choice /C YN /M "Open diagnostic-report.txt in Notepad"
  if not errorlevel 2 start "" notepad "%~dp0data\logs\diagnostic-report.txt"
)
echo.
pause
exit /b %EXITCODE%
