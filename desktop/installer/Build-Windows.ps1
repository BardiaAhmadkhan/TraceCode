[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Payload,[Parameter(Mandatory=$true)][string]$Destination,[string]$Bootstrap,[switch]$TestIdentity,[string]$SigningThumbprint)
$ErrorActionPreference='Stop'
$payloadPath=(Resolve-Path -LiteralPath $Payload).Path
foreach($file in @('TraceCode.exe','runtime\node.exe','app\bin\desktop-sidecar.js','app\lib\installation\setup.js','app\node_modules\node-pty\package.json')){
  if(-not(Test-Path -LiteralPath (Join-Path $payloadPath $file) -PathType Leaf)){throw "Incomplete desktop payload: $file"}
}
$release=(Get-Content -LiteralPath (Join-Path $payloadPath 'app\package.json') -Raw | ConvertFrom-Json).version
if ($release -notmatch '^(?<core>\d+\.\d+\.\d+)(?:-rc\.(?<candidate>[1-9]\d{0,3}))?$'){throw 'Invalid desktop release version.'}
$numericRelease = $Matches['core'] + '.0'
$out=[IO.Directory]::CreateDirectory($Destination).FullName
$compiler=Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Inno Setup 6\ISCC.exe'
if (-not(Test-Path -LiteralPath $compiler)){ $compiler=(Get-Command ISCC.exe -ErrorAction Stop).Source }
$stage=[IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) ('tracecode-setup-build-'+[guid]::NewGuid().ToString('N')))).FullName
try {
  if (-not $Bootstrap){$Bootstrap=Join-Path $stage 'MicrosoftEdgeWebview2Setup.exe'; Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $Bootstrap}
  $Bootstrap=(Resolve-Path -LiteralPath $Bootstrap).Path
  $sig=Get-AuthenticodeSignature -LiteralPath $Bootstrap
  if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)'){ throw 'The WebView2 bootstrapper must have a valid Microsoft signature.' }
  # Generate DPI-independent source artwork at both of Inno's raster sizes with the TraceCode mark.
  Add-Type -AssemblyName System.Drawing
  foreach ($spec in @(@('welcome.bmp',328,628),@('mark.bmp',116,116))){
    $img=New-Object Drawing.Bitmap([int]$spec[1],[int]$spec[2]);$g=[Drawing.Graphics]::FromImage($img)
    try {
      $g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $g.Clear([Drawing.ColorTranslator]::FromHtml('#233242'))
      $scale=if ($spec[0] -eq 'welcome.bmp'){2.0}else{1.55}
      $x=if ($spec[0] -eq 'welcome.bmp'){39}else{18}
      $y=if ($spec[0] -eq 'welcome.bmp'){88}else{30}
      foreach ($i in 0..2){
        $pen=New-Object Drawing.Pen([Drawing.ColorTranslator]::FromHtml(@('#dde6fa','#b3c5ed','#95bdb7')[$i]),[float](5*$scale))
        try {
          $dy=$y+$i*9*$scale
          $points=[Drawing.PointF[]]@([Drawing.PointF]::new($x,$dy),[Drawing.PointF]::new($x+14*$scale,$dy),[Drawing.PointF]::new($x+26*$scale,$dy+10*$scale),[Drawing.PointF]::new($x+48*$scale,$dy+10*$scale))
          $g.DrawLines($pen,$points)
        } finally {$pen.Dispose()}
      }
      $img.Save((Join-Path $stage $spec[0]),[Drawing.Imaging.ImageFormat]::Bmp)
    } finally {$g.Dispose();$img.Dispose()}
  }
  $iss=(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows.iss') -Raw -Encoding UTF8).Replace('..\TraceCode.ico',(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\TraceCode.ico')).Path)
  [IO.File]::WriteAllText((Join-Path $stage 'setup.iss'),$iss,[Text.UTF8Encoding]::new($true))
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'installed.json') -Destination $stage
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'tracecode.cmd') -Destination $stage
  $flags=@('/Qp',"/DPayload=$payloadPath","/DDestination=$out","/DBootstrap=$Bootstrap","/DRelease=$release","/DNumericRelease=$numericRelease")
  if ($TestIdentity){$flags+='/DTestSuffix=-SetupQA'}
  if($SigningThumbprint){
    if($SigningThumbprint -notmatch '^[a-fA-F0-9]{40}$'){throw 'Invalid signing certificate thumbprint.'}
    $signtool=(Get-Command signtool.exe -ErrorAction Stop).Source
    $flags+='/DPublicSign=1'
    $flags+=('/Stracecodesign=$q'+$signtool+'$q sign /sha1 '+$SigningThumbprint+' /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $f')
  }
  & $compiler @flags (Join-Path $stage 'setup.iss')
  if($LASTEXITCODE){throw "Installer compilation failed ($LASTEXITCODE)."}
} finally {
  $actual=(Resolve-Path -LiteralPath $stage).Path
  if([IO.Path]::GetDirectoryName($actual) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and [IO.Path]::GetFileName($actual) -match '^tracecode-setup-build-[a-f0-9]{32}$'){Remove-Item -LiteralPath $actual -Recurse -Force}
}
