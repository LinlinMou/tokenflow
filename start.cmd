@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

echo.
echo   TOKENFLOW  -  AI API usage ledger
echo   ---------------------------------------------

where node >nul 2>&1
if errorlevel 1 goto missing_node

set "NODE_VERSION="
for /f "delims=" %%V in ('node -p "process.versions.node" 2^>nul') do set "NODE_VERSION=%%V"
if not defined NODE_VERSION set "NODE_VERSION=unknown"

set "NODE_MAJOR=0"
for /f "tokens=1 delims=." %%M in ("%NODE_VERSION%") do set "NODE_MAJOR=%%M"
if not defined NODE_MAJOR set "NODE_MAJOR=0"

if %NODE_MAJOR% LSS 24 goto old_node

echo   Node.js    v%NODE_VERSION%
echo   Proxy      http://localhost:8787/
echo   Dashboard  http://localhost:8788/
echo   Stop       Ctrl+C, or run stop.cmd
echo   ---------------------------------------------
echo.

node src/server.js
set "EXIT_CODE=%ERRORLEVEL%"

echo.
echo   [TokenFlow] Server exited with code %EXIT_CODE%.
if "%EXIT_CODE%"=="0" goto clean_exit
if "%EXIT_CODE%"=="-1" goto terminated
goto failed

:missing_node
echo   [ERROR] Node.js was not found.
echo           Install Node.js 24 or newer: https://nodejs.org/
echo.
pause
exit /b 1

:old_node
echo   [ERROR] Node.js 24 or newer is required. Current: %NODE_VERSION%
echo           Upgrade Node.js and try again: https://nodejs.org/
echo.
pause
exit /b 1

:clean_exit
echo   Server stopped cleanly.
goto finished

:terminated
echo   Server process was terminated (for example by stop.cmd).
set "EXIT_CODE=0"
goto finished

:failed
echo   Check the log above for a port conflict, Node.js version, or config error.
echo   Try stop.cmd, or open http://localhost:8788/ to see whether an instance is running.

:finished
echo.
pause
if not "%EXIT_CODE%"=="0" exit /b %EXIT_CODE%
exit /b 0
