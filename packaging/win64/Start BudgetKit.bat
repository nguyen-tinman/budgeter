@echo off
title BudgetKit
setlocal
cd /d "%~dp0"

if not exist "node\node.exe" goto missing_node
if not exist "server.mjs" goto missing_files
if not exist "app\web\index.html" goto missing_files
if not exist "app\api\dist\index.js" goto missing_files

echo Starting BudgetKit...
echo Your browser will open automatically once ready.
echo.

"%~dp0node\node.exe" "%~dp0server.mjs"
set "EXITCODE=%ERRORLEVEL%"

if "%EXITCODE%"=="0" exit /b 0

echo.
echo =========================================================
echo   BudgetKit stopped with an error (code %EXITCODE%).
echo =========================================================
echo.
if exist "Diagnose BudgetKit.bat" (
  choice /C YN /M "Run automatic self-check (Diagnose BudgetKit) now"
  if not errorlevel 2 (
    echo.
    call "%~dp0Diagnose BudgetKit.bat"
    exit /b %EXITCODE%
  )
)
pause
exit /b %EXITCODE%

:missing_node
echo.
echo ERROR: node\node.exe was not found next to this launcher.
echo.
echo If you opened this file straight from inside the ZIP download:
echo   1. Close this window.
echo   2. Right-click the ZIP file and choose "Extract All...".
echo   3. Open the extracted folder and double-click "Start BudgetKit.bat".
echo.
pause
exit /b 1

:missing_files
echo.
echo ERROR: One or more BudgetKit app files are missing from this folder.
echo Please re-extract the full ZIP file without moving files out of it.
echo.
pause
exit /b 1
