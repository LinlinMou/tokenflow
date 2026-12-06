#Requires -Version 5.1
<#
.SYNOPSIS
    Allow TokenFlow's dashboard (TCP 8788) through Windows Firewall for the
    local subnet on private networks. Requires administrator approval (UAC).

.DESCRIPTION
    The dashboard binds 0.0.0.0:8788, but Windows Firewall blocks unsolicited
    inbound connections unless a rule exists. This script adds a narrowly scoped
    rule for node.exe + TCP 8788 + Private profile + LocalSubnet.

    Run again with -Remove to delete the rule.

.NOTES
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\open-firewall.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\open-firewall.ps1 -Remove
#>
param(
    [switch]$Remove,
    [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
$RuleName = 'TokenFlow Dashboard (TCP 8788)'
$RuleGroup = 'TokenFlow'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Pause = -not $NoPause

function Test-IsAdmin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdmin)) {
    $arguments = @(
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', ('"{0}"' -f $PSCommandPath),
        '-NoPause'
    )
    if ($Remove) { $arguments += '-Remove' }
    try {
        Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments -WorkingDirectory $ProjectRoot -WindowStyle Hidden
        Write-Host '已请求管理员权限。请在 UAC 窗口点击“是”，规则会在几秒内生效。'
    } catch {
        Write-Host ('无法请求管理员权限：{0}' -f $_.Exception.Message) -ForegroundColor Red
        if ($Pause) { Read-Host '按 Enter 退出' | Out-Null }
        exit 1
    }
    exit 0
}

try {
    Write-Host ''
    Write-Host '  TokenFlow · Windows 防火墙' -ForegroundColor Cyan
    Write-Host '  ---------------------------------------------'

    if ($Remove) {
        $existing = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
        if ($existing) {
            Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction Stop
            Write-Host '  已删除防火墙规则。' -ForegroundColor Green
        } else {
            Write-Host '  未找到规则，无需删除。'
        }
    } else {
        $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
        if (-not $node) {
            throw '未找到 node.exe，请先安装 Node.js 24+ 并确认它在 PATH 中。'
        }
        Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue |
            Remove-NetFirewallRule -ErrorAction SilentlyContinue

        New-NetFirewallRule `
            -DisplayName $RuleName `
            -Group $RuleGroup `
            -Description 'TokenFlow dashboard on TCP 8788, private network and local subnet only.' `
            -Direction Inbound `
            -Action Allow `
            -Protocol TCP `
            -LocalPort 8788 `
            -Program $node `
            -Profile Private `
            -RemoteAddress LocalSubnet `
            -Enabled True | Out-Null

        $rule = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction Stop
        Write-Host '  已添加规则：' -ForegroundColor Green
        Write-Host ('  名称      {0}' -f $rule.DisplayName)
        Write-Host ('  程序      {0}' -f $node)
        Write-Host '  端口      TCP 8788'
        Write-Host '  范围      Private / LocalSubnet'
        Write-Host ''
        Write-Host '  局域网设备现在应能访问：'
        Write-Host '  http://<本机IPv4>:8788/'
    }
} catch {
    Write-Host ''
    Write-Host ('  [错误] {0}' -f $_.Exception.Message) -ForegroundColor Red
    exit 1
} finally {
    if ($Pause) { Read-Host '按 Enter 退出' | Out-Null }
}
