$ErrorActionPreference = 'Stop'
$project = Join-Path $PSScriptRoot 'ServiceDeskNotificationHelper.csproj'
$publish = Join-Path $PSScriptRoot 'publish'

dotnet publish $project -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o $publish
Write-Host "Notification helper published: $publish"
