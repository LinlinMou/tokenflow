@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

echo.
echo   TOKENFLOW  -  Stop processes listening on 8787 / 8788
echo   ---------------------------------------------

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $stopped=0; $seen=$false; $pids=@{}; foreach($port in @(8787,8788)){ $listeners=@(Get-NetTCPConnection -LocalPort $port -State Listen); if($listeners.Count -eq 0){ Write-Host ('  - Port {0}: no listening process' -f $port); continue }; $seen=$true; foreach($listener in $listeners){ $procId=[int]$listener.OwningProcess; if($pids.ContainsKey($procId)){ continue }; $pids[$procId]=$true; if($procId -le 4){ Write-Host ('  ! Port {0}: PID {1} is a system process, skipped' -f $port,$procId); continue }; $proc=Get-Process -Id $procId; if($proc){ $name=$proc.ProcessName } else { $name='unknown' }; $cim=Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $procId) -ErrorAction SilentlyContinue; $cmd=if($cim){ [string]$cim.CommandLine } else { '' }; if($cmd -notmatch '(?i)tokenflow|src[\\/]server\.js'){ Write-Host ('  ! Port {0}: PID {1} ({2}) does not look like TokenFlow, skipped' -f $port,$procId,$name); continue }; Write-Host ('  * Port {0}: stopping PID {1} ({2})' -f $port,$procId,$name); try { Stop-Process -Id $procId -Force -ErrorAction Stop; $stopped++ } catch { Write-Host ('  ! Could not stop PID {0}: {1}' -f $procId,$_.Exception.Message) } } }; if($stopped -gt 0){ Start-Sleep -Milliseconds 600; Write-Host ('  Done: stopped {0} listening process(es).' -f $stopped) } elseif(-not $seen){ Write-Host '  Done: nothing was listening on 8787 / 8788.' } else { Write-Host '  Done: no process was stopped.' }"

echo   ---------------------------------------------
echo.
endlocal
