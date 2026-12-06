$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -Path (Join-Path $PSScriptRoot 'ProjectFolderDialog.cs')
$ownerWindow = [IntPtr]::Zero
if ($env:TRACECODE_PICKER_OWNER) {
  $app = Get-Process -Id ([int]$env:TRACECODE_PICKER_OWNER) -ErrorAction SilentlyContinue
  if ($app -and $app.ProcessName -eq 'TraceCode') { $ownerWindow = $app.MainWindowHandle }
}
$chosen = [TraceCode.ProjectFolderDialog]::Choose($env:TRACECODE_PICKER_START, $ownerWindow)
if ($chosen) { [Console]::Write($chosen) }
