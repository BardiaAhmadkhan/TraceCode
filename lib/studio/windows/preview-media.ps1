param([ValidateSet('image','video')][string]$Kind,[string]$InputFile,[string]$OutputFile)
$ErrorActionPreference='Stop'
if($Kind -eq 'image'){
  Add-Type -AssemblyName PresentationCore
  $inputStream=[IO.File]::OpenRead($InputFile)
  try{
    $decoder=[Windows.Media.Imaging.BitmapDecoder]::Create($inputStream,[Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,[Windows.Media.Imaging.BitmapCacheOption]::OnDemand)
    $frame=$decoder.Frames[0]
    if([long]$frame.PixelWidth*$frame.PixelHeight -gt 32000000){throw 'Image exceeds decoder size limit.'}
    $encoder=New-Object Windows.Media.Imaging.PngBitmapEncoder
    $encoder.Frames.Add($frame)
    $outputStream=[IO.File]::Open($OutputFile,[IO.FileMode]::CreateNew)
    try{$encoder.Save($outputStream)}finally{$outputStream.Dispose()}
  }finally{$inputStream.Dispose()}
  exit 0
}
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$storage=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$encoding=[Windows.Media.MediaProperties.MediaEncodingProfile,Windows.Media.MediaProperties,ContentType=WindowsRuntime]
$quality=[Windows.Media.MediaProperties.VideoEncodingQuality,Windows.Media.MediaProperties,ContentType=WindowsRuntime]
$transcoderType=[Windows.Media.Transcoding.MediaTranscoder,Windows.Media.Transcoding,ContentType=WindowsRuntime]
$preparedType=[Windows.Media.Transcoding.PrepareTranscodeResult,Windows.Media.Transcoding,ContentType=WindowsRuntime]
$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object {$_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1}
$operation=$asTask|Where-Object {$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'}|Select-Object -First 1
$progress=$asTask|Where-Object {$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncActionWithProgress`1'}|Select-Object -First 1
function AwaitResult($value,[Type]$type){$task=$operation.MakeGenericMethod($type).Invoke($null,@($value));$task.Wait();return $task.Result}
$src=AwaitResult ($storage::GetFileFromPathAsync($InputFile)) $storage
$stream=[IO.File]::Open($OutputFile,[IO.FileMode]::CreateNew)
$stream.Dispose()
$dst=AwaitResult ($storage::GetFileFromPathAsync($OutputFile)) $storage
$original=AwaitResult ($encoding::CreateFromFileAsync($src)) $encoding
if(!$original.Video -or !$original.Video.Width -or !$original.Video.Height){throw 'No decodable video track.'}
$scale=[Math]::Min(1.0,1280.0/[Math]::Max($original.Video.Width,$original.Video.Height))
$profile=$encoding::CreateMp4($quality::HD720p)
$profile.Video.Width=[Math]::Max(2,2*[Math]::Floor($original.Video.Width*$scale/2))
$profile.Video.Height=[Math]::Max(2,2*[Math]::Floor($original.Video.Height*$scale/2))
if(!$original.Audio){$profile.Audio=$null}
$transcoder=[Activator]::CreateInstance($transcoderType)
$prepared=AwaitResult ($transcoder.PrepareFileTranscodeAsync($src,$dst,$profile)) $preparedType
if(!$prepared.CanTranscode){throw ('Windows cannot decode this video: '+$prepared.FailureReason)}
$work=$progress.MakeGenericMethod([double]).Invoke($null,@($prepared.TranscodeAsync()))
while(!$work.Wait(350)){if((Get-Item -LiteralPath $OutputFile).Length -gt 134217728){throw 'Preview exceeds the output limit.'}}
