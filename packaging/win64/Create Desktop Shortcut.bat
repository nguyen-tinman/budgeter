@echo off
title Create BudgetKit Shortcut
setlocal
cd /d "%~dp0"

if not exist "Start BudgetKit.bat" (
  echo ERROR: Start BudgetKit.bat was not found in this folder.
  pause
  exit /b 1
)

echo Creating a BudgetKit shortcut on your Desktop...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $desk = [Environment]::GetFolderPath('Desktop'); $lnk = $ws.CreateShortcut((Join-Path $desk 'BudgetKit.lnk')); $lnk.TargetPath = '%~dp0Start BudgetKit.bat'; $lnk.WorkingDirectory = '%~dp0'; $lnk.Description = 'Start BudgetKit (local-first personal finance)'; $lnk.Save()"

if errorlevel 1 (
  echo.
  echo Could not create the Desktop shortcut automatically.
  echo You can right-click "Start BudgetKit.bat" and choose Send to - Desktop.
) else (
  echo Done! You can now launch BudgetKit from your Desktop.
)
echo.
pause
