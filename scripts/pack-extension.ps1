# Builds the Chrome Web Store upload: dist/omni-browser-agent-<version>.zip (manifest.json at the zip root).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ext = Join-Path $root 'extension'
$version = (Get-Content (Join-Path $ext 'manifest.json') -Raw | ConvertFrom-Json).version
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$zip = Join-Path $dist "omni-browser-agent-$version.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($ext, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$kb = [math]::Round((Get-Item $zip).Length / 1KB)
Write-Output "Created $zip ($kb KB)"
