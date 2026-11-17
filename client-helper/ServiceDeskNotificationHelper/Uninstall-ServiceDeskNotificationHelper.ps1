[CmdletBinding()]
param(
  [string]$InstallPath = (Join-Path $env:LOCALAPPDATA 'ServiceDesk\NotificationHelper')
)

$ErrorActionPreference = 'Stop'
Get-Process -Name 'ServiceDeskNotificationHelper' -ErrorAction SilentlyContinue | Stop-Process -Force
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
Remove-ItemProperty -Path $runKey -Name 'ServiceDeskNotificationHelper' -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $InstallPath) { Remove-Item -LiteralPath $InstallPath -Recurse -Force }
Write-Host 'Service Desk notification helper removed.'
