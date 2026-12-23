# HFUT WebVPN 本地网关的 Windows 托盘（保活 + 状态 + 快捷操作）
# 由任务计划程序登录时启动：
#   powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File tray.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $here
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$logDir = Join-Path $here 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$trayLog = Join-Path $logDir 'tray.log'
$gatewayLog = Join-Path $logDir 'tray-gateway.log'

function Write-TrayLog([string]$message) {
    try { Add-Content -LiteralPath $trayLog -Encoding UTF8 -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) } catch {}
}

function Read-JsonFile([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try { return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

$config = Read-JsonFile (Join-Path $here 'config.json')
if ($null -eq $config -or -not $config.localApiKey) {
    [System.Windows.Forms.MessageBox]::Show('找不到 config.json 或缺少 localApiKey。请先双击 start.cmd 完成向导。', 'HFUT WebVPN 网关') | Out-Null
    exit 1
}
$script:apiKey = [string]$config.localApiKey
$script:gatewayProc = $null
$script:lastState = ''
$script:lastNotice = ''
$script:exiting = $false

function Get-GatewayPort {
    $runtime = Read-JsonFile (Join-Path $here 'runtime.json')
    if ($null -ne $runtime -and $runtime.port) { return [int]$runtime.port }
    if ($null -ne $config.listen -and $config.listen.port) { return [int]$config.listen.port }
    return 18787
}

function Get-GatewayStatus {
    $port = Get-GatewayPort
    try {
        return Invoke-RestMethod -Uri "http://127.0.0.1:$port/__gateway/status" `
            -Headers @{ Authorization = "Bearer $($script:apiKey)" } -TimeoutSec 4
    } catch { return $null }
}

function Start-GatewayChild {
    if ($script:gatewayProc -and -not $script:gatewayProc.HasExited) { return }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $env:ComSpec
        $psi.Arguments = '/c node gateway.mjs serve >> logs\tray-gateway.log 2>&1'
        $psi.WorkingDirectory = $here
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $script:gatewayProc = [System.Diagnostics.Process]::Start($psi)
        Write-TrayLog "gateway child started pid=$($script:gatewayProc.Id)"
    } catch {
        Write-TrayLog "start gateway failed: $($_.Exception.Message)"
    }
}

function Stop-GatewayChild {
    if ($script:gatewayProc -and -not $script:gatewayProc.HasExited) {
        try { & taskkill.exe /PID $script:gatewayProc.Id /T /F 2>$null | Out-Null } catch {}
        Write-TrayLog "gateway child stopped"
    }
    $script:gatewayProc = $null
}

function Show-Balloon([string]$title, [string]$text) {
    try {
        $script:notify.ShowBalloonTip(3500, $title, $text, [System.Windows.Forms.ToolTipIcon]::Info)
    } catch {}
}

$script:notify = New-Object System.Windows.Forms.NotifyIcon
$script:notify.Icon = [System.Drawing.SystemIcons]::Application
$script:notify.Text = 'HFUT WebVPN 网关 · 启动中'
$script:notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem
$statusItem.Text = '状态：正在启动…'
$statusItem.Enabled = $false
[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$copyItem = New-Object System.Windows.Forms.ToolStripMenuItem
$copyItem.Text = '复制 Base URL 和 API Key'
$copyItem.Add_Click({
    $port = Get-GatewayPort
    $text = "Base URL: http://127.0.0.1:$port/v1`r`nAPI Key: $($script:apiKey)"
    try {
        [System.Windows.Forms.Clipboard]::SetText($text)
        Show-Balloon '已复制' '把 Base URL 和 API Key 贴到客户端的自定义 OpenAI 提供商里。'
    } catch {}
})
[void]$menu.Items.Add($copyItem)

$refreshItem = New-Object System.Windows.Forms.ToolStripMenuItem
$refreshItem.Text = '刷新状态'
$refreshItem.Add_Click({ Update-TrayState })
[void]$menu.Items.Add($refreshItem)

$reloginItem = New-Object System.Windows.Forms.ToolStripMenuItem
$reloginItem.Text = '重新登录 WebVPN（自动 CAS）'
$reloginItem.Add_Click({
    $port = Get-GatewayPort
    try {
        $body = '{}'
        Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/__gateway/relogin" `
            -Headers @{ Authorization = "Bearer $($script:apiKey)" } -ContentType 'application/json' -Body $body -TimeoutSec 180 | Out-Null
        Show-Balloon 'WebVPN' '自动 CAS 登录已完成。'
    } catch {
        $msg = $_.Exception.Message
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) { try { $msg = ($_.ErrorDetails.Message | ConvertFrom-Json).error.message } catch {} }
        Show-Balloon '自动登录未完成' ([string]$msg)
    }
    Update-TrayState
})
[void]$menu.Items.Add($reloginItem)

$openConfigItem = New-Object System.Windows.Forms.ToolStripMenuItem
$openConfigItem.Text = '打开 config.json'
$openConfigItem.Add_Click({ try { [System.Diagnostics.Process]::Start('notepad.exe', (Join-Path $here 'config.json')) | Out-Null } catch {} })
[void]$menu.Items.Add($openConfigItem)

$openLogItem = New-Object System.Windows.Forms.ToolStripMenuItem
$openLogItem.Text = '打开网关日志'
$openLogItem.Add_Click({ try { [System.Diagnostics.Process]::Start('notepad.exe', $gatewayLog) | Out-Null } catch {} })
[void]$menu.Items.Add($openLogItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$restartItem = New-Object System.Windows.Forms.ToolStripMenuItem
$restartItem.Text = '重启网关'
$restartItem.Add_Click({
    Stop-GatewayChild
    Start-GatewayChild
    Show-Balloon 'HFUT WebVPN' '网关已重启。'
})
[void]$menu.Items.Add($restartItem)

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem
$exitItem.Text = '退出（停止网关）'
$exitItem.Add_Click({
    $script:exiting = $true
    $script:timer.Stop()
    Stop-GatewayChild
    $script:notify.Visible = $false
    $script:notify.Dispose()
    [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($exitItem)
$script:notify.ContextMenuStrip = $menu

$script:notify.Add_DoubleClick({
    $port = Get-GatewayPort
    Show-Balloon 'HFUT WebVPN 网关' "http://127.0.0.1:$port/v1 · 右键图标有菜单"
})

function Update-TrayState {
    if ($script:exiting) { return }
    if (-not $script:gatewayProc -or $script:gatewayProc.HasExited) {
        Start-GatewayChild
    }
    $status = Get-GatewayStatus
    if ($null -eq $status) {
        $script:notify.Text = 'HFUT WebVPN 网关 · 启动中'
        $statusItem.Text = '状态：网关启动中…'
        return
    }
    $state = [string]$status.session.status
    $port = Get-GatewayPort
    $models = 0
    try { $models = @($status.discoveredModels).Count } catch {}
    $auto = ''
    if ($status.session.autoLogin.configured -and $status.session.autoLogin.enabled) { $auto = ' · 自动登录已配置' }
    $tip = "HFUT 网关 · :$port · $state · $models 模型$auto"
    if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
    $script:notify.Text = $tip
    $statusItem.Text = "状态：$state · 账号 $($status.session.username) · $models 模型"

    if ($state -ne $script:lastState) {
        if ($state -eq 'ok') {
            if ($script:lastState -ne '') { Show-Balloon 'HFUT WebVPN 网关' "已登录（$($status.session.username)），$models 个模型可用。" }
        } elseif ($state -eq 'expired') {
            if ($status.session.autoLogin.inProgress) { Show-Balloon 'HFUT WebVPN' 'WebVPN 登录已过期，自动 CAS 登录进行中（请查看验证码窗口）。' }
            else { Show-Balloon 'HFUT WebVPN' 'WebVPN 登录已过期。右键托盘图标 → 重新登录 WebVPN。' }
        } elseif ($state -eq 'missing') {
            Show-Balloon 'HFUT WebVPN' '还没有 WebVPN ticket。右键托盘图标 → 重新登录 WebVPN。'
        }
        $script:lastState = $state
    }
}

$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 4000
$script:timer.Add_Tick({ try { Update-TrayState } catch { Write-TrayLog "timer: $($_.Exception.Message)" } })
$script:timer.Start()

Start-GatewayChild
Update-TrayState
Write-TrayLog 'tray started'

[System.Windows.Forms.Application]::Run()
