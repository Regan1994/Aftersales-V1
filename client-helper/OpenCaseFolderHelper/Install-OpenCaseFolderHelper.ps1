[CmdletBinding()]
param(
  [string]$AttachmentRoot = '',
  [string]$InstallPath = (Join-Path $env:LOCALAPPDATA 'ServiceDesk\OpenCaseFolderHelper')
)

$ErrorActionPreference = 'Stop'
$AttachmentRoot = $AttachmentRoot.Trim()
if ([string]::IsNullOrWhiteSpace($AttachmentRoot)) {
  $AttachmentRoot = '\\DESKTOP-SERVER\' + [char]0x552E + [char]0x670D + [char]0x9644 + [char]0x4EF6
}

$source = Join-Path $PSScriptRoot 'publish\OpenCaseFolderHelper.exe'
if (-not (Test-Path -LiteralPath $source)) {
  throw "Helper executable was not found: $source. Run Build-OpenCaseFolderHelper.ps1 first."
}

New-Item -ItemType Directory -Path $InstallPath -Force | Out-Null
$exePath = Join-Path $InstallPath 'OpenCaseFolderHelper.exe'
Copy-Item -LiteralPath $source -Destination $exePath -Force
@{ AttachmentRoot = $AttachmentRoot } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $InstallPath 'OpenCaseFolderHelper.json') -Encoding utf8

$protocolKey = 'HKCU:\Software\Classes\servicedesk-open-folder'
New-Item -Path $protocolKey -Force | Out-Null
Set-ItemProperty -Path $protocolKey -Name '(Default)' -Value 'URL:Service Desk Open Case Folder'
Set-ItemProperty -Path $protocolKey -Name 'URL Protocol' -Value ''
New-Item -Path "$protocolKey\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path "$protocolKey\shell\open\command" -Name '(Default)' -Value ('"{0}" "%1"' -f $exePath)

Write-Host "Service Desk folder helper installed. Share root: $AttachmentRoot"
