param([string]$OutputDirectory, [string]$SdkDirectory)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (!$OutputDirectory) {
  $release = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
  $OutputDirectory = Join-Path $root "output\desktop\win-x64-$release"
}
$version = '1.0.2651.64'
if (!$SdkDirectory) {
  $nuget = if ($env:NUGET_PACKAGES) {$env:NUGET_PACKAGES} else {Join-Path $env:USERPROFILE '.nuget\packages'}
  $SdkDirectory = Join-Path $nuget "microsoft.web.webview2\$version"
}
if (!(Test-Path -LiteralPath (Join-Path $SdkDirectory 'lib\net462\Microsoft.Web.WebView2.Core.dll'))) {
  $SdkDirectory = Join-Path $root ".tracecode\build\webview2-$version"
  $null = New-Item -ItemType Directory -Force -Path $SdkDirectory
  $zip = Join-Path $SdkDirectory 'sdk.zip'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg" -OutFile $zip
    $sha = [System.Security.Cryptography.SHA512]::Create()
    try { $hash = [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($zip))) } finally {$sha.Dispose()}
    if ($hash -ne (Get-Content -Raw (Join-Path $PSScriptRoot 'webview2.sha512')).Trim()) { throw 'WebView2 SDK digest mismatch.' }
    # Extract with the .NET Framework API. Newer Archive modules call an overload Windows PowerShell lacks.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $base = [IO.Path]::GetFullPath($SdkDirectory).TrimEnd('\') + '\'
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
      foreach ($entry in $archive.Entries) {
        if (!$entry.Name) { continue }
        $target = [IO.Path]::GetFullPath((Join-Path $base $entry.FullName))
        if (!$target.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected WebView2 SDK entry.' }
        $null = New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
      }
    } finally { $archive.Dispose() }
  } finally {if (Test-Path -LiteralPath $zip) {Remove-Item -LiteralPath $zip}}
}
$null = New-Item -ItemType Directory -Force -Path $OutputDirectory
$lib = Join-Path $SdkDirectory 'lib\net462'
$core = Join-Path $lib 'Microsoft.Web.WebView2.Core.dll'
$forms = Join-Path $lib 'Microsoft.Web.WebView2.WinForms.dll'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$icon = Join-Path $PSScriptRoot 'TraceCode.ico'
# The native host is always compiled from desktop/TraceCode.cs with the pinned WebView2 SDK.
if (!(Test-Path -LiteralPath $compiler)) {throw 'Install .NET Framework 4.8 on Windows x64 to build the desktop host.'}
& $compiler /nologo /target:winexe /platform:x64 /optimize+ "/win32icon:$icon" "/win32manifest:$PSScriptRoot\TraceCode.manifest" "/out:$OutputDirectory\TraceCode.exe" /reference:System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll "/reference:$core" "/reference:$forms" "$PSScriptRoot\TraceCode.cs"
if ($LASTEXITCODE -ne 0) { throw 'Desktop host compilation failed.' }
foreach ($file in @($core,$forms,(Join-Path $SdkDirectory 'runtimes\win-x64\native\WebView2Loader.dll'))) {Copy-Item -LiteralPath $file -Destination $OutputDirectory -Force}
foreach ($file in @('LICENSE.txt','NOTICE.txt')) {Copy-Item -LiteralPath (Join-Path $SdkDirectory $file) -Destination (Join-Path $OutputDirectory "WebView2-$file") -Force}
Write-Output (Join-Path $OutputDirectory 'TraceCode.exe')
