trap {
    $details = $_ | Out-String
    try {
        $logPath = Join-Path $env:TEMP 'service-desk-host-control-error.log'
        [System.IO.File]::WriteAllText($logPath, $details, [System.Text.UTF8Encoding]::new($true))
    } catch {}
    try {
        [System.Windows.Forms.MessageBox]::Show($details, '售服系統啟動錯誤', 'OK', 'Error') | Out-Null
    } catch {
        Write-Error $details
    }
    exit 1
}

Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
Add-Type -AssemblyName System.Drawing -ErrorAction Stop

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    [System.Windows.Forms.MessageBox]::Show('找不到 Node.js。請先安裝 Node.js 24 LTS，再重新啟動售服系統。', '售服系統', 'OK', 'Error') | Out-Null
    exit 1
}

$port = if ($env:SERVICE_DESK_PORT) { $env:SERVICE_DESK_PORT } else { '8080' }
$hostAddress = if ($env:SERVICE_DESK_HOST) { $env:SERVICE_DESK_HOST } else { '0.0.0.0' }
$probeHost = if ($hostAddress -in @('0.0.0.0', '::', '[::]')) { '127.0.0.1' } else { $hostAddress }
$localUrl = "http://${probeHost}:$port"

$form = New-Object System.Windows.Forms.Form
$form.Text = '售服系統'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.ClientSize = New-Object System.Drawing.Size(380, 210)
$form.Font = New-Object System.Drawing.Font('Microsoft JhengHei', 10)

$heading = New-Object System.Windows.Forms.Label
$heading.Text = '售服系統'
$heading.Font = New-Object System.Drawing.Font('Microsoft JhengHei', 14, [System.Drawing.FontStyle]::Bold)
$heading.Location = New-Object System.Drawing.Point(15, 15)
$heading.Size = New-Object System.Drawing.Size(350, 32)
$heading.TextAlign = 'MiddleCenter'
$form.Controls.Add($heading)

$status = New-Object System.Windows.Forms.Label
$status.Text = '正在啟動服務…'
$status.Location = New-Object System.Drawing.Point(15, 52)
$status.Size = New-Object System.Drawing.Size(350, 25)
$status.TextAlign = 'MiddleCenter'
$form.Controls.Add($status)

$urlLink = New-Object System.Windows.Forms.LinkLabel
$urlLink.Text = $localUrl
$urlLink.Location = New-Object System.Drawing.Point(15, 78)
$urlLink.Size = New-Object System.Drawing.Size(350, 24)
$urlLink.TextAlign = 'MiddleCenter'
$urlLink.Add_LinkClicked({ Start-Process $localUrl })
$form.Controls.Add($urlLink)

$backupButton = New-Object System.Windows.Forms.Button
$backupButton.Text = '手動備份'
$backupButton.Location = New-Object System.Drawing.Point(58, 121)
$backupButton.Size = New-Object System.Drawing.Size(125, 34)
$form.Controls.Add($backupButton)

$closeButton = New-Object System.Windows.Forms.Button
$closeButton.Text = '關閉程式'
$closeButton.Location = New-Object System.Drawing.Point(197, 121)
$closeButton.Size = New-Object System.Drawing.Size(125, 34)
$form.Controls.Add($closeButton)

$message = New-Object System.Windows.Forms.Label
$message.Text = ''
$message.Location = New-Object System.Drawing.Point(15, 165)
$message.Size = New-Object System.Drawing.Size(350, 36)
$message.TextAlign = 'MiddleCenter'
$form.Controls.Add($message)

$process = New-Object System.Diagnostics.Process
$process.StartInfo = New-Object System.Diagnostics.ProcessStartInfo
$process.StartInfo.FileName = $nodeCommand.Source
$process.StartInfo.Arguments = '"server.js" --host-control'
$process.StartInfo.WorkingDirectory = $projectRoot
$process.StartInfo.UseShellExecute = $false
$process.StartInfo.CreateNoWindow = $true
$process.StartInfo.RedirectStandardInput = $true
$process.StartInfo.RedirectStandardOutput = $true
$process.StartInfo.RedirectStandardError = $true
$process.StartInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$process.StartInfo.StandardErrorEncoding = [System.Text.Encoding]::UTF8
try {
    [void]$process.Start()
    $script:outputTask = $process.StandardOutput.ReadLineAsync()
    $script:errorTask = $process.StandardError.ReadLineAsync()
} catch {
    [System.Windows.Forms.MessageBox]::Show(("無法啟動售服服務。" + [Environment]::NewLine + $_.Exception.Message), '售服系統', 'OK', 'Error') | Out-Null
    exit 1
}

$script:closingRequested = $false
$script:allowClose = $false
$script:backupPending = $false
$script:serverError = ''
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.Add_Tick({
    while ($script:outputTask -and $script:outputTask.IsCompleted) {
        $line = $script:outputTask.GetAwaiter().GetResult()
        if ($null -eq $line) { $script:outputTask = $null; break }
        $script:outputTask = $process.StandardOutput.ReadLineAsync()
        if ($line.StartsWith('HOST_CONTROL ')) {
            try {
                $result = $line.Substring(13) | ConvertFrom-Json
                if ($result.type -eq 'backup') {
                    $script:backupPending = $false
                    $backupButton.Enabled = $true
                    if ($result.ok) {
                        $message.Text = "備份完成並通過完整性檢查：$($result.file)"
                    } else {
                        $message.Text = "備份失敗：$($result.error)"
                    }
                }
            } catch {
                $message.Text = '收到無法辨識的服務回覆，請查看伺服器狀態。'
            }
        }
    }
    while ($script:errorTask -and $script:errorTask.IsCompleted) {
        $errorLine = $script:errorTask.GetAwaiter().GetResult()
        if ($null -eq $errorLine) { $script:errorTask = $null; break }
        $script:errorTask = $process.StandardError.ReadLineAsync()
        if ($errorLine.Contains('EADDRINUSE')) { $script:serverError = '連接埠已被其他程式使用。' }
        elseif ($errorLine.Contains('MODULE_NOT_FOUND')) { $script:serverError = '找不到 Node.js 程式檔。' }
    }

    if ($process.HasExited) {
        $status.Text = "伺服器已停止（代碼 $($process.ExitCode)）。"
        if ($script:serverError) { $message.Text = $script:serverError }
        $backupButton.Enabled = $false
        if ($script:closingRequested) {
            $script:allowClose = $true
            $timer.Stop()
            $form.Close()
        }
        return
    }

    try {
        $response = Invoke-RestMethod -Uri "$localUrl/api/health" -TimeoutSec 1
        if ($response.ok) {
            $status.Text = '伺服器運行中'
            if (-not $script:backupPending) { $backupButton.Enabled = $true }
        } else {
            $status.Text = '伺服器尚未就緒…'
            $backupButton.Enabled = $false
        }
    } catch {
        $status.Text = '伺服器正在啟動或目前無法連線…'
        $backupButton.Enabled = $false
    }
})

$backupButton.Add_Click({
    if ($process.HasExited -or $script:backupPending) { return }
    $script:backupPending = $true
    $backupButton.Enabled = $false
    $message.Text = '正在建立並檢查 SQLite 備份…'
    try {
        $process.StandardInput.WriteLine('backup')
        $process.StandardInput.Flush()
    } catch {
        $script:backupPending = $false
        $message.Text = "無法要求備份：$($_.Exception.Message)"
    }
})

$requestShutdown = {
    if ($script:closingRequested) { return }
    $script:closingRequested = $true
    $status.Text = '正在安全關閉服務…'
    $backupButton.Enabled = $false
    $closeButton.Enabled = $false
    try {
        if (-not $process.HasExited) {
            $process.StandardInput.WriteLine('shutdown')
            $process.StandardInput.Flush()
        }
    } catch {
        $message.Text = "正在等待服務關閉：$($_.Exception.Message)"
    }
    $timer.Start()
}

$closeButton.Add_Click({
    if ([System.Windows.Forms.MessageBox]::Show('關閉後，其他電腦將無法使用售服系統。確定要停止服務嗎？', '確認關閉', 'YesNo', 'Question') -eq 'Yes') {
        & $requestShutdown
    }
})

$form.Add_FormClosing({
    param($sender, $eventArgs)
    if ($script:allowClose) { return }
    $eventArgs.Cancel = $true
    if ($script:closingRequested) { return }
    if ([System.Windows.Forms.MessageBox]::Show('關閉後，其他電腦將無法使用售服系統。確定要停止服務嗎？', '確認關閉', 'YesNo', 'Question') -eq 'Yes') {
        & $requestShutdown
    }
})

$timer.Start()
[void]$form.ShowDialog()
$timer.Stop()
$timer.Dispose()
try { $process.StandardInput.Close() } catch {}
$process.Dispose()
