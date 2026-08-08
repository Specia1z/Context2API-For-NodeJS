@echo off
setlocal EnableDelayedExpansion

:: ============================================================
::  Context2API - one-click launcher (Windows)
::
::  NOTE: intentionally ASCII-only. Chinese text inside a .bat
::  renders as garbage unless the file encoding and the console
::  code page match exactly, which is fragile across Windows
::  versions. All localized text lives in the web console.
::
::  Usage:
::    start.bat            default port from .env (or 8000)
::    start.bat 9000       override the port
::    stop.bat             stop the server / free the port
:: ============================================================

cd /d "%~dp0"

set "PORT_OVERRIDE=%~1"
set "MIN_NODE=24"

echo.
echo   ============================================
echo      Context2API - Relay + Account Pool
echo   ============================================
echo.

:: ---------- 1. Locate Node.js ----------
where node >nul 2>&1
if errorlevel 1 (
    echo   [X] Node.js not found.
    echo.
    echo       This project requires Node.js %MIN_NODE% or newer
    echo       ^(it uses the built-in node:sqlite module^).
    echo.
    echo       Download: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set "NODE_MAJOR=%%v"
for /f %%v in ('node -p "process.versions.node"') do set "NODE_FULL=%%v"

if !NODE_MAJOR! LSS %MIN_NODE% (
    echo   [X] Node.js !NODE_FULL! is too old.
    echo.
    echo       Required: v%MIN_NODE%+  ^(node:sqlite is built in from v22.5,
    echo       but this project targets v%MIN_NODE% and is tested there^).
    echo.
    echo       Download: https://nodejs.org/
    echo.
    pause
    exit /b 1
)
echo   [1/5] Node.js !NODE_FULL! OK

:: ---------- 2. Config ----------
if not exist ".env" (
    if not exist ".env.example" (
        echo   [X] Missing both .env and .env.example - broken checkout?
        pause
        exit /b 1
    )
    copy /y ".env.example" ".env" >nul
    echo   [2/5] Created .env from template
    echo.
    echo       ------------------------------------------------
    echo        First run: .env has been created with defaults.
    echo.
    echo        It works as-is IF you already have keys in the
    echo        pool database. To register NEW accounts you must
    echo        fill in the MAIL_* settings.
    echo       ------------------------------------------------
    echo.
    choice /c YN /t 15 /d N /m "   Open .env in Notepad now (auto-skip in 15s)"
    if !errorlevel! EQU 1 (
        notepad .env
    )
) else (
    echo   [2/5] Config .env OK
    rem An .env written before POOL_MODE existed defaults to "off", which mounts
    rem no /api routes and leaves the console showing only relay panels. Warn
    rem instead of letting that look like a bug.
    set "HAS_POOL_MODE="
    for /f "usebackq eol=# tokens=1 delims==" %%a in (".env") do (
        set "K=%%a"
        set "K=!K: =!"
        if /i "!K!"=="POOL_MODE" set "HAS_POOL_MODE=1"
    )
    if not defined HAS_POOL_MODE (
        echo.
        echo       [WARN] POOL_MODE is not set in .env - the account pool will be
        echo           DISABLED and the console will show relay panels only.
        echo           Add this line to .env to enable it:
        echo.
        echo               POOL_MODE=embedded
        echo.
    )
)

:: ---------- 3. Dependencies ----------
if not exist "node_modules\" (
    echo   [3/5] Installing dependencies ^(first run, may take a minute^)...
    call npm install --omit=dev
    if errorlevel 1 (
        echo.
        echo   [X] npm install failed. Check your network / proxy settings.
        pause
        exit /b 1
    )
) else (
    echo   [3/5] Dependencies OK
)

:: ---------- 4. Web console ----------
:: The console is compiled ahead of time and inlined into a .mjs module, so a
:: normal run needs no build step. Only rebuild if the bundle is missing AND
:: the frontend sources are present (a release copy may ship the bundle only).
if not exist "src\ui\bundle.mjs" (
    if exist "frontend\package.json" (
        echo   [4/5] Building web console ^(one-time^)...
        pushd frontend
        if not exist "node_modules\" call npm install
        call npm run build
        popd
        call node scripts\build-ui.mjs
        if errorlevel 1 (
            echo.
            echo   [X] Console build failed.
            pause
            exit /b 1
        )
    ) else (
        echo   [X] Web console bundle missing and no frontend sources found.
        pause
        exit /b 1
    )
) else (
    echo   [4/5] Web console OK
)

:: ---------- 5. Resolve port ----------
:: Precedence: command-line argument, then PORT in .env, then 8000.
set "PORT="
if defined PORT_OVERRIDE (
    set "PORT=%PORT_OVERRIDE%"
) else (
    for /f "usebackq eol=# tokens=1,* delims==" %%a in (".env") do (
        set "K=%%a"
        set "K=!K: =!"
        if /i "!K!"=="PORT" set "PORT=%%b"
    )
)
if not defined PORT set "PORT=8000"
set "PORT=%PORT: =%"

:: Refuse to start on an occupied port rather than dying with a raw EADDRINUSE.
netstat -ano | findstr /r /c:"LISTENING" | findstr /c:":%PORT% " >nul 2>&1
if not errorlevel 1 (
    echo.
    echo   [X] Port %PORT% is already in use.
    echo.
    echo       Run  stop.bat %PORT%   to free it,
    echo       or   start.bat 9000    to use another port.
    echo.
    pause
    exit /b 1
)
echo   [5/5] Port %PORT% is free

echo.
echo   ============================================
echo      Starting...  Console: http://localhost:%PORT%/
echo      Press Ctrl+C in this window to stop.
echo   ============================================
echo.

:: Open the console once the server is actually listening, so the browser does
:: not race startup and land on a connection error. Runs in a detached window
:: (start /min) rather than inline: an inline `for` loop echoes every iteration
:: into this console and drowns the server log. Uses PowerShell's Start-Sleep
:: because `timeout` fails when stdin is redirected.
start /min "" powershell -NoProfile -WindowStyle Hidden -Command ^
  "for($i=0;$i -lt 40;$i++){ try{ Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:%PORT%/health' ^| Out-Null; Start-Process 'http://localhost:%PORT%/'; break }catch{ Start-Sleep -Milliseconds 500 } }"

:: `set PORT=...` above already exported it into this process environment, and
:: a real env var wins over .env in the config loader - so a command-line port
:: override reaches the server without touching the config file.
node server.mjs

:: Reached only when the server exits.
echo.
echo   Server stopped.
pause
