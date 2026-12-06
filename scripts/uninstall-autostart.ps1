#Requires -Version 5.1
<#
.SYNOPSIS
    Remove the TokenFlow per-user logon scheduled task.

.DESCRIPTION
    Stops the scheduled task if it is running, then unregisters the task
    named "TokenFlow". Safe to run when the task does not exist.

.NOTES
    If script execution is disabled, run once with:
      powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1
#>

$ErrorActionPreference = 'Stop'

try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $OutputEncoding = [Console]::OutputEncoding
} catch {
    # Keep going if the host does not allow changing the console encoding.
}

$TaskName = 'TokenFlow'

try {
    Write-Host ''
    Write-Host '  TokenFlow  ·  移除开机自启' -ForegroundColor Cyan
    Write-Host '  ---------------------------------------------'

    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "  未找到计划任务 $TaskName，无需卸载。"
        Write-Host ''
        exit 0
    }

    Write-Host "  已找到计划任务 $TaskName（状态：$($existing.State)）。"

    if ($existing.State -eq 'Running') {
        Write-Host '  正在停止任务…'
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
    }

    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop

    Write-Host ''
    Write-Host '  卸载完成：计划任务已移除。' -ForegroundColor Green
    Write-Host '  数据库与日志不会被删除；需要停止当前服务时请运行 stop.cmd。'
    Write-Host ''
}
catch {
    Write-Host ''
    Write-Host ('  [错误] {0}' -f $_.Exception.Message) -ForegroundColor Red
    Write-Host '  若任务属于其他用户或被组策略锁定，请使用相应权限重试。'
    Write-Host ''
    exit 1
}
