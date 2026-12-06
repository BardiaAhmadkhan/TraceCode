param(
  [int]$AppId,
  [string]$Folder,
  [ValidateSet('cancel','choose','legacy')][string]$Action,
  [string]$Capture
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function ByProperty($property, $value) {
  New-Object Windows.Automation.PropertyCondition($property, $value)
}
function Test-AppDescendant([int]$ProcessNumber) {
  for ($level = 0; $ProcessNumber -gt 0 -and $level -lt 5; $level++) {
    if ($ProcessNumber -eq $AppId) { return $true }
    $processEntry = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessNumber"
    if (!$processEntry) { break }
    $ProcessNumber = $processEntry.ParentProcessId
  }
  return $false
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PickerTestWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Bounds { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, uint msg, IntPtr w, string value);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Bounds bounds);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
}
'@
function Save-DialogImage([IntPtr]$WindowHandle, [string]$ImagePath) {
  Add-Type -AssemblyName System.Drawing
  $priorDpi = [PickerTestWindow]::SetThreadDpiAwarenessContext([IntPtr](-1))
  try {
    $bounds = New-Object 'PickerTestWindow+Bounds'
    if (![PickerTestWindow]::GetWindowRect($WindowHandle, [ref]$bounds)) { throw 'Cannot measure the test dialog.' }
    $image = [Drawing.Bitmap]::new(($bounds.Right - $bounds.Left), ($bounds.Bottom - $bounds.Top))
    try {
      $graphics = [Drawing.Graphics]::FromImage($image)
      try {
        $dc = $graphics.GetHdc()
        try {
          if (![PickerTestWindow]::PrintWindow($WindowHandle, $dc, 2)) { throw 'Cannot capture the test dialog.' }
        } finally { $graphics.ReleaseHdc($dc) }
        $image.Save($ImagePath, [Drawing.Imaging.ImageFormat]::Png)
      } finally { $graphics.Dispose() }
    } finally { $image.Dispose() }
  } finally {
    if ($priorDpi -ne [IntPtr]::Zero) { $null = [PickerTestWindow]::SetThreadDpiAwarenessContext($priorDpi) }
  }
}

$root = [Windows.Automation.AutomationElement]::RootElement
$children = [Windows.Automation.TreeScope]::Children
$descendants = [Windows.Automation.TreeScope]::Descendants
$classProperty = [Windows.Automation.AutomationElement]::ClassNameProperty
$wantedTitle = if ($Action -eq 'legacy') { 'Browse For Folder' } else { 'Open a project in TraceCode' }
$deadline = (Get-Date).AddSeconds(25)
do {
  foreach ($candidate in $root.FindAll($children, (ByProperty $classProperty '#32770'))) {
    if ($candidate.Current.Name -eq $wantedTitle -and (Test-AppDescendant $candidate.Current.ProcessId)) {
      $dialog = $candidate
      break
    }
  }
  if (!$dialog) { Start-Sleep -Milliseconds 160 }
} while (!$dialog -and (Get-Date) -lt $deadline)
if (!$dialog) { throw 'The test-owned picker did not open.' }
$handle = [IntPtr]$dialog.Current.NativeWindowHandle
if ($Action -ne 'legacy') {
  $deadline = (Get-Date).AddSeconds(9)
  do {
    $field = [PickerTestWindow]::GetDlgItem($handle, 1152)
    $address = $dialog.FindFirst($descendants, (ByProperty $classProperty 'Breadcrumb Parent'))
    $search = $dialog.FindFirst($descendants, (ByProperty $classProperty 'SearchEditBox'))
    if ($field -ne [IntPtr]::Zero -and $address -and $search) { break }
    Start-Sleep -Milliseconds 150
  } while ((Get-Date) -lt $deadline)
  if ($field -eq [IntPtr]::Zero -or !$address -or !$search) { throw 'Missing Explorer address, search or folder entry.' }
}
if ($Capture) { Save-DialogImage $handle $Capture }
if ($Action -in @('cancel','legacy')) {
  $null = [PickerTestWindow]::PostMessage($handle, 16, [IntPtr]::Zero, [IntPtr]::Zero)
  return
}
# Target only controls in this test app's dialog. A user's other Explorer windows keep their focus.
$null = [PickerTestWindow]::SendMessage($field, 12, [IntPtr]::Zero, $Folder)
$ok = [PickerTestWindow]::GetDlgItem($handle, 1)
if ($ok -eq [IntPtr]::Zero -or ![PickerTestWindow]::PostMessage($ok, 245, [IntPtr]::Zero, [IntPtr]::Zero)) {
  throw 'Could not confirm the test folder.'
}
