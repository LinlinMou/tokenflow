@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

echo.
echo   TOKENFLOW  -  restart proxy 8787 and dashboard 8788
echo   ---------------------------------------------

if not exist "src\server.js" goto missing

echo   [1/3] Stopping the running instance...
call "%~dp0stop.cmd" >nul 2>&1
ping -n 2 127.0.0.1 >nul 2>&1

echo   [2/3] Starting a new instance...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','node src/server.js >> data\tokenflow.log 2>&1' -WorkingDirectory '%CD%' -WindowStyle Hidden" >nul 2>&1
if errorlevel 1 goto start_failed

echo   [3/3] Waiting for the health endpoints...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $deadline=(Get-Date).AddSeconds(30); do { Start-Sleep -Milliseconds 500; try { $proxy=(Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8787/health' -TimeoutSec 2).StatusCode; $dash=(Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8788/api/health' -TimeoutSec 2).StatusCode; if ($proxy -eq 200 -and $dash -eq 200) { Write-Host '  OK: proxy 8787 and dashboard 8788 are up.'; exit 0 } } catch { } } while ((Get-Date) -lt $deadline); Write-Host '  ERROR: health check did not pass within 30s.'; exit 1"
if errorlevel 1 goto health_failed

echo   ---------------------------------------------
echo   Restart complete.
exit /b 0

:missing
echo   [ERROR] src\server.js was not found. Run this from the TokenFlow folder.
exit /b 1

:start_failed
echo   [ERROR] Could not start the server process.
exit /b 1

:health_failed
echo   [ERROR] The server did not become healthy. Check data\tokenflow.log.
echo   Run stop.cmd, then start.cmd to see the startup error.
exit /b 1
