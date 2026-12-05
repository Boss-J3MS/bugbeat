@echo off

echo Starting Backend...
start "BugBeat Backend" cmd /k "cd /d "%~dp0backend" && node server.js"

timeout /t 2 >nul

echo Starting ML Service...
start "BugBeat ML Service" cmd /k "cd /d "%~dp0ml-service" && python main.py"

echo.
echo All services started!
pause