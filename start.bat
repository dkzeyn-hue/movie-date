@echo off
setlocal enabledelayedexpansion
title MOVIE DATE - Local Server

echo ============================================================
echo   MOVIE DATE - Windows Local Setup ^& Launcher
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in your PATH.
    echo Please install Node.js LTS ^(v20 or v22^) from https://nodejs.org/
    echo After installing, close and reopen this script.
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%i in ('node -v') do set NODE_VER=%%i
echo [OK] Found Node.js %NODE_VER%

if not exist ".env" (
    if exist ".env.example" (
        echo [INFO] Creating .env from .env.example...
        copy /Y ".env.example" ".env" >nul
        for /f "tokens=*" %%s in ('node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"') do set GEN_SECRET=%%s
        powershell -NoProfile -Command "(Get-Content '.env') -replace 'change-me-to-a-long-random-secret-in-production', '!GEN_SECRET!' | Set-Content '.env'"
        echo [OK] Generated a secure local SESSION_SECRET in .env
    )
)

if not exist "node_modules" (
    echo [INFO] Installing dependencies ^(first run may take a minute^)...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed. Check your internet connection and output above.
        pause
        exit /b 1
    )
    echo [OK] Dependencies installed.
)

if not exist "uploads" mkdir "uploads"
if not exist "data" mkdir "data"

echo.
echo [INFO] Starting MOVIE DATE server...
echo [INFO] Local URL: http://localhost:8000
echo [INFO] To stop the server, press Ctrl+C in this window.
echo.

node server.js
if errorlevel 1 (
    echo.
    echo [ERROR] Server exited with an error. Check the messages above.
    pause
    exit /b 1
)

pause
