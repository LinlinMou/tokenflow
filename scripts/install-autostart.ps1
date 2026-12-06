#Requires -Version 5.1
<#
.SYNOPSIS
    Install the TokenFlow per-user logon scheduled task.

.DESCRIPTION
    Creates (or updates) a scheduled task named "TokenFlow" that runs
    start-hidden.vbs at the current user's logon. No administrator rights
    are required for a normal per-user task.

.NOTES
    If script execution is disabled, run once with:
      powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1
#>

$ErrorActionPreference = 'Stop'

try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $OutputEncoding = [Console]::OutputEncoding
} catch {
    # Keep going if the host does not allow changing the console encoding.
}

$TaskName = 'TokenFlow'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ServerPath = Join-Path $ProjectRoot 'src\server.js'
$VbsPath = Join-Path $ProjectRoot 'start-hidden.vbs'
$LogPath = Join-Path $ProjectRoot 'data\tokenflow.log'

try {
    Write-Host ''
    Write-Host '  TokenFlow  ·  安装开机自启' -ForegroundColor Cyan
    Write-Host '  ---------------------------------------------'

    if (-not (Test-Path -LiteralPath $ProjectRoot -PathType Container)) {
        throw "项目目录不存在：$ProjectRoot"
    }
    if (-not (Test-Path -LiteralPath $ServerPath -PathType Leaf)) {
        throw "找不到服务入口：$ServerPath"
    }
    if (-not (Test-Path -LiteralPath $VbsPath -PathType Leaf)) {
        throw "找不到隐藏启动脚本：$VbsPath"
    }

    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) {
        $node = Get-Command node -ErrorAction SilentlyContinue
    }
    if (-not $node) {
        throw '未在 PATH 中找到 node.exe。请安装 Node.js 24 或更高版本。'
    }

    $nodeVersion = [string](& $node.Source -p "process.versions.node" 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) {
        throw "无法读取 Node.js 版本：$($node.Source)"
    }

    $nodeMajor = 0
    if (-not [int]::TryParse(($nodeVersion -split '\.')[0], [ref]$nodeMajor)) {
        throw "无法解析 Node.js 版本：$nodeVersion"
    }
    if ($nodeMajor -lt 24) {
        throw "需要 Node.js 24 或更高版本，当前为 $nodeVersion。"
    }

    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    if (-not (Test-Path -LiteralPath $wscript -PathType Leaf)) {
        $wscript = 'wscript.exe'
    }

    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

    if ($existing) {
        Write-Host "  已存在计划任务 $TaskName，将更新现有配置（不会创建重复任务）。"
        if ($existing.State -eq 'Running') {
            Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 300
        }
    } else {
        Write-Host "  将创建计划任务 $TaskName。"
    }

    $action = New-ScheduledTaskAction `
        -Execute $wscript `
        -Argument ('//B //Nologo "{0}"' -f $VbsPath) `
        -WorkingDirectory $ProjectRoot

    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser

    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew

    $principal = New-ScheduledTaskPrincipal `
        -UserId $currentUser `
        -LogonType Interactive `
        -RunLevel Limited

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description 'TokenFlow local AI API usage proxy and dashboard' `
        -Force | Out-Null

    $installed = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop

    Write-Host ''
    Write-Host '  安装完成' -ForegroundColor Green
    Write-Host ('  任务名称  {0}' -f $TaskName)
    Write-Host ('  当前状态  {0}' -f $installed.State)
    Write-Host ('  触发条件  用户登录时（{0}）' -f $currentUser)
    Write-Host ('  运行内容  wscript.exe //B //Nologo "{0}"' -f $VbsPath)
    Write-Host ('  工作目录  {0}' -f $ProjectRoot)
    Write-Host ('  运行日志  {0}' -f $LogPath)
    Write-Host ''
    Write-Host '  下次登录会自动启动；也可以立即测试：'
    Write-Host ('    Start-ScheduledTask -TaskName {0}' -f $TaskName)
    Write-Host ''
    Write-Host '  卸载：.\scripts\uninstall-autostart.ps1'
    Write-Host ''
}
catch {
    Write-Host ''
    Write-Host ('  [错误] {0}' -f $_.Exception.Message) -ForegroundColor Red
    Write-Host '  本次安装未完成。无需管理员权限；若组策略禁止创建计划任务，请联系管理员。'
    Write-Host ''
    exit 1
}
