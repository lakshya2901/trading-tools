@echo off
setlocal
title Market Lab - http://localhost:8810
rem Starts the dashboard at http://localhost:8810 and opens it in the browser. Keep this window open while you use it.
cd /d "%~dp0"
set PYTHONUTF8=1
if not exist ".venv\Scripts\python.exe" (
  echo.
  echo  Market Lab is not installed yet. Double-click install.bat first.
  echo.
  pause
  exit /b 1
)
rem open the browser a few seconds later, once the server is up
start "" /min cmd /c "timeout /t 6 /nobreak >nul & start http://localhost:8810"
".venv\Scripts\python.exe" -u app.py
echo.
echo  Market Lab stopped. If you see an error above, run install.bat again, then run.bat.
echo.
pause
