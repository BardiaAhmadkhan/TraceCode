#ifndef Payload
  #error Provide the path to the verified Windows desktop payload.
#endif
#ifndef Release
  #error Provide the release version.
#endif
#ifndef TestSuffix
  #define TestSuffix ""
#endif
[Setup]
AppId=TraceCode.Workbench{#TestSuffix}
AppName=TraceCode{#TestSuffix}
AppVersion={#Release}
#ifdef NumericRelease
VersionInfoVersion={#NumericRelease}
#endif
AppPublisher=TraceCode contributors
DefaultDirName={localappdata}\Programs\TraceCode{#TestSuffix}
DefaultGroupName=TraceCode{#TestSuffix}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableDirPage=auto
DisableProgramGroupPage=yes
DisableWelcomePage=no
UninstallDisplayIcon={app}\TraceCode.exe
SetupIconFile=..\TraceCode.ico
WizardStyle=modern
WizardSizePercent=110,110
WizardImageFile=welcome.bmp
WizardSmallImageFile=mark.bmp
Compression=lzma2/fast
SolidCompression=yes
OutputDir={#Destination}
OutputBaseFilename=TraceCode-{#Release}-windows-x64-Setup{#TestSuffix}
CloseApplications=yes
RestartApplications=no
#ifdef PublicSign
SignTool=tracecodesign
SignedUninstaller=yes
#endif

[Messages]
WelcomeLabel1=Install TraceCode
WelcomeLabel2=Open a project, explore how it works, and work with your coding assistant.%n%nSetup installs TraceCode for your Windows account. Your project folders stay where they are.
FinishedHeadingLabel=TraceCode is installed.
FinishedLabel=Open TraceCode to check your project tools and finish setting up this computer.

[Tasks]
Name: desktopicon; Description: "Add a desktop shortcut"; GroupDescription: "Shortcuts:"; Flags: unchecked

[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Bootstrap}"; DestDir: "{tmp}"; DestName: "TraceCode-WebView2.exe"; Flags: dontcopy
Source: "tracecode.cmd"; DestDir: "{app}\cli"; Flags: ignoreversion
Source: "installed.json"; DestDir: "{app}\app\lib\installation"; Flags: ignoreversion

[Icons]
Name: "{group}\TraceCode{#TestSuffix}"; Filename: "{app}\TraceCode.exe"
Name: "{userdesktop}\TraceCode{#TestSuffix}"; Filename: "{app}\TraceCode.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\TraceCode.exe"; Description: "Open TraceCode"; Flags: postinstall nowait skipifsilent

[Code]
function HasWebView2(): Boolean;
var Key, Version: String;
begin
  Key := 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  Result := (RegQueryStringValue(HKLM32, Key, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0')) or
    (RegQueryStringValue(HKCU32, Key, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Code: Integer;
begin
  Result := '';
  if HasWebView2() then exit;
  WizardForm.StatusLabel.Caption := 'Installing the Microsoft WebView2 display runtime…';
  ExtractTemporaryFile('TraceCode-WebView2.exe');
  if not Exec(ExpandConstant('{tmp}\TraceCode-WebView2.exe'), '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, Code) then begin
    Result := 'Windows could not start the Microsoft display runtime installer. Try again.'; exit;
  end;
  if (Code = 3010) or (Code = 1641) then begin
    NeedsRestart := True; Result := 'Restart Windows, then open TraceCode Setup again.'; exit;
  end;
  if not HasWebView2() then
    Result := 'Microsoft WebView2 is required to display TraceCode. Check your internet connection and choose Install to retry. Managed computers may need their administrator to install WebView2.';
end;
