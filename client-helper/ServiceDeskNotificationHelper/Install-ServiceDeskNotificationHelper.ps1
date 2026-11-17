[CmdletBinding()]
param(
  [string]$ServerUrl = 'http://DESKTOP-SERVER:8080',
  [string]$DeviceToken = '',
  [ValidateRange(30,300)][int]$PollSeconds = 60,
  [string]$InstallPath = (Join-Path $env:LOCALAPPDATA 'ServiceDesk\NotificationHelper')
)

$ErrorActionPreference = 'Stop'

function Test-InternalServerUrl([string]$Value) {
  $uri = $null
  if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri)) { return $false }
  if ($uri.Scheme -notin @('http','https') -or $uri.UserInfo) { return $false }
  $hostName = $uri.Host
  if ($hostName -eq 'localhost' -or $hostName.EndsWith('.local') -or -not $hostName.Contains('.')) { return $true }
  return $hostName -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)'
}

if (-not (Test-InternalServerUrl $ServerUrl)) { throw 'Server URL must be a company intranet address, for example http://DESKTOP-SERVER:8080.' }
if ([string]::IsNullOrWhiteSpace($DeviceToken)) {
  $secureToken = Read-Host 'Paste the device token created by the administrator (input is hidden)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
  try { $DeviceToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if ([string]::IsNullOrWhiteSpace($DeviceToken) -or $DeviceToken.Length -gt 256) { throw 'Invalid notification device token.' }

$source = Join-Path $PSScriptRoot 'publish\ServiceDeskNotificationHelper.exe'
if (-not (Test-Path -LiteralPath $source)) { throw "Helper executable was not found: $source. Run Build-ServiceDeskNotificationHelper.ps1 first." }

New-Item -ItemType Directory -Path $InstallPath -Force | Out-Null
$exePath = Join-Path $InstallPath 'ServiceDeskNotificationHelper.exe'
$configPath = Join-Path $InstallPath 'ServiceDeskNotificationHelper.json'
Copy-Item -LiteralPath $source -Destination $exePath -Force
@{ ServerUrl = $ServerUrl.TrimEnd('/'); DeviceToken = $DeviceToken; PollSeconds = $PollSeconds; Cursor = 0 } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8

$acl = Get-Acl -LiteralPath $configPath
$acl.SetAccessRuleProtection($true,$false)
$acl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($env:USERNAME,'FullControl','Allow')))
Set-Acl -LiteralPath $configPath -AclObject $acl

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
New-Item -Path $runKey -Force | Out-Null
Set-ItemProperty -Path $runKey -Name 'ServiceDeskNotificationHelper' -Value ('"{0}"' -f $exePath)
Start-Process -FilePath $exePath
Write-Host 'Service Desk notification helper installed and started.'
