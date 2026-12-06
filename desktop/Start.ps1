$ErrorActionPreference = 'Stop'
$root=Split-Path $PSScriptRoot -Parent
$release=(Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$exe=Join-Path $root "output\desktop\win-x64-$release\TraceCode.exe"
if (!(Test-Path -LiteralPath $exe)) { & (Join-Path $PSScriptRoot 'Build.ps1') }
$env:TRACECODE_NODE=(Get-Command node.exe -ErrorAction Stop).Source
Start-Process -FilePath $exe -WorkingDirectory $root
