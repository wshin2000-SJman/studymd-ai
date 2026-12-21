#define MyAppName "My Tiny Library"
#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif
#define MyAppPublisher "Wonseup Shin"
#define MyAppURL "https://wsshin.vercel.app/"
#define MyAppExeName "MyTinyLibrary.exe"

[Setup]
AppId={{8F6A2E1B-4C93-4D7A-9B85-7A2E3F1C9D44}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL=https://github.com/wshin2000-SJman/studymd-ai
DefaultDirName={localappdata}\Programs\{#MyAppName}
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
; Per-user install only (no admin rights, no "install for all users" option).
PrivilegesRequired=lowest
OutputDir=output
OutputBaseFilename=MyTinyLibrary-Setup-{#MyAppVersion}
SetupIconFile=..\frontend\public\favicon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes
CloseApplications=yes
; The app is closed by PrepareToInstall below; do not start it again from Restart Manager
; (the [Run] entry offers to launch it after install).
RestartApplications=no

[Languages]
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "japanese"; MessagesFile: "compiler:Languages\Japanese.isl"

[CustomMessages]
korean.AskDeleteSettings=설정과 API 키도 삭제할까요?%n%n[예]를 누르면 설정 파일(API 키 포함)을 지웁니다.%n[아니요]를 누르면 다시 설치했을 때 그대로 쓸 수 있게 남겨 둡니다.%n%n작성한 노트(문서\MyTinyLibrary 등)는 어느 쪽을 골라도 지우지 않습니다.
english.AskDeleteSettings=Also delete your settings and API keys?%n%nYes: delete the settings file (including API keys).%nNo: keep them for a future reinstall.%n%nYour notes (e.g. Documents\MyTinyLibrary) are never deleted.
japanese.AskDeleteSettings=設定と API キーも削除しますか?%n%n[はい] 設定ファイル (API キーを含む) を削除します。%n[いいえ] 再インストール時のために残します。%n%n作成したノート (ドキュメント\MyTinyLibrary など) はどちらを選んでも削除されません。

korean.AppRunningPrompt=My Tiny Library가 실행 중입니다. 설치를 계속하면 앱을 닫습니다. 저장하지 않은 글이 있으면 먼저 저장해 주세요.
english.AppRunningPrompt=My Tiny Library is running. If you continue, setup will close the app. Please save any unsaved writing first.
japanese.AppRunningPrompt=My Tiny Library が実行中です。続行するとアプリを閉じます。保存していない文章があれば先に保存してください。
korean.InstallCancelled=설치를 취소했습니다.
english.InstallCancelled=Setup was cancelled.
japanese.InstallCancelled=セットアップを取り消しました。

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce

[Files]
Source: "..\MyTinyLibrary.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
Name: "{autoprograms}\{#MyAppName} 제거"; Filename: "{uninstallexe}"; Languages: korean
Name: "{autoprograms}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"; Languages: english
Name: "{autoprograms}\{#MyAppName} アンインストール"; Filename: "{uninstallexe}"; Languages: japanese

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[Code]
// Is MyTinyLibrary.exe running (for this user)? find exits 0 only when tasklist listed it.
function IsAppRunning(): Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec(ExpandConstant('{cmd}'),
    '/C tasklist /FI "IMAGENAME eq {#MyAppExeName}" /NH | find /I "{#MyAppExeName}"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

// Before installing, close a running MyTinyLibrary.exe so the exe is not locked mid-upgrade.
// The app has no window (it runs in the background for up to 3 minutes), so Restart Manager
// (CloseApplications) may not be able to close it. If it is running, ask first (Cancel stops
// setup); silent installs just close it. Only the process is stopped: notes and settings are
// never touched here. taskkill always runs as a safety net; its result is ignored.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Result := '';
  if IsAppRunning() and not WizardSilent() then
  begin
    if MsgBox(CustomMessage('AppRunningPrompt'), mbConfirmation, MB_OKCANCEL) <> IDOK then
    begin
      Result := CustomMessage('InstallCancelled');
      Exit;
    end;
  end;
  if Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM {#MyAppExeName} /F', '', SW_HIDE,
          ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) then
    // A process was stopped: give Windows a moment to release the file.
    Sleep(1000);
end;

// On uninstall, ask whether to delete settings/API keys. Notes are never deleted.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep <> usPostUninstall then
    Exit;
  // Silent uninstall: keep settings (cannot ask).
  if UninstallSilent then
    Exit;
  if MsgBox(CustomMessage('AskDeleteSettings'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then
    Exit;

  // Current location: %APPDATA%\MyTinyLibrary\data (settings.json with API keys)
  DataDir := ExpandConstant('{userappdata}\MyTinyLibrary\data');
  if DirExists(DataDir) then
    DelTree(DataDir, True, True, True);
  // Remove the parent folder only if it is now empty.
  RemoveDir(ExpandConstant('{userappdata}\MyTinyLibrary'));

  // Legacy location from older versions: <install folder>\data. ({app}\notes is kept.)
  DataDir := ExpandConstant('{app}\data');
  if DirExists(DataDir) then
    DelTree(DataDir, True, True, True);
end;
