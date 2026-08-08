@echo off
setlocal EnableDelayedExpansion

:: ============================================================
::  Context2API - stop the running server
::
::  Frees the port if the launcher window was closed without the
::  server shutting down cleanly.
::
::  Usage:
::    stop.bat          stop the port configured in .env (or 8000)
::    stop.bat 9000     stop a specific port
:: ============================================================

cd /d "%~dp0"

set "PORT=%~1"
if not defined PORT (
    if exist ".env" (
        for /f "usebackq eol=# tokens=1,* delims==" %%a in (".env") do (
            set "K=%%a"
            set "K=!K: =!"
            if /i "!K!"=="PORT" set "PORT=%%b"
        )
    )
)
if not defined PORT set "PORT=8000"
set "PORT=%PORT: =%"

echo.
echo   Stopping Context2API on port %PORT%...
echo.

set "FOUND="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:"LISTENING" ^| findstr /c:":%PORT% "') do (
    if not "%%p"=="0" (
        set "FOUND=1"
        echo   Killing PID %%p
        taskkill /f /pid %%p >nul 2>&1
    )
)

if not defined FOUND (
    echo   Nothing was listening on port %PORT%.
) else (
    echo.
    echo   Stopped.
    echo.
    echo   Note: SQLite may leave pool.db-wal / pool.db-shm behind after an
    echo   unclean exit. That is normal - they are recovered on next start.
)

echo.
:: ping instead of timeout: `timeout` fails outright when stdin is redirected
:: (e.g. run from a CI step or another script).
ping -n 3 127.0.0.1 >nul 2>&1
