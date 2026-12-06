@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

echo.
echo   TOKENFLOW  -  Allow dashboard on LAN (TCP 8788)
echo   ---------------------------------------------
echo   This will request administrator permission (UAC).
echo   Rule scope: node.exe + TCP 8788 + Private + LocalSubnet.
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\open-firewall.ps1"

echo.
echo   If UAC was approved, retry from the other device:
echo   http://^<this-PC-IPv4^>:8788/
echo.
pause
endlocal
