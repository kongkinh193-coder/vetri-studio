@echo off
echo === Installing Dependencies for VETRI Studio ===
call npm install
if errorlevel 1 exit /b 1

echo === Building Windows EXE Installer & Portable App ===
call npm run build:win
if errorlevel 1 exit /b 1

echo.
echo Done! Check the "dist" folder for your VETRI Studio Windows .exe files.
pause
