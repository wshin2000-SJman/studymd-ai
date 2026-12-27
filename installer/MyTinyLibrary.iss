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
korean.AskDeleteSettings=설정과 API 키도 삭제할까요?%n%n[예]를 누르면 아래 두 가지만 지웁니다.%n- 설정 파일(AI 서비스 API 키 포함)과 그 예비 사본%n- 구글 드라이브 연결 정보%n[아니요]를 누르면 다시 설치했을 때 그대로 쓸 수 있게 남겨 둡니다.%n%n작성한 노트(문서\MyTinyLibrary 등)는 어느 쪽을 골라도 지우지 않습니다. 저장하지 못한 글, 복습 기록, 대화 기록, 플러그인, 앱 기록도 남겨 둡니다. 이것까지 지우려면 아래 폴더를 직접 지워 주세요.%n%1
english.AskDeleteSettings=Also delete your settings and API keys?%n%nYes deletes only these two things:%n- the settings file (including your AI service API keys) and its backup copies%n- the Google Drive connection%nNo keeps them for a future reinstall.%n%nYour notes (e.g. Documents\MyTinyLibrary) are never deleted. Unsaved writing, review history, chat history, plugins and the app log are kept as well. To remove those too, delete this folder yourself:%n%1
japanese.AskDeleteSettings=設定と API キーも削除しますか?%n%n[はい] 次の 2 つだけを削除します。%n- 設定ファイル (AI サービスの API キーを含む) とその予備コピー%n- Google ドライブの接続情報%n[いいえ] 再インストール時のために残します。%n%n作成したノート (ドキュメント\MyTinyLibrary など) はどちらを選んでも削除されません。保存していない文章、復習の記録、チャット履歴、プラグイン、アプリのログも残ります。これらも消すには、次のフォルダーを手動で削除してください。%n%1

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

// Deletes the files in Dir whose names match Pattern (wildcards); folders are skipped.
procedure DeleteMatching(Dir, Pattern: String);
var
  Rec: TFindRec;
begin
  if FindFirst(AddBackslash(Dir) + Pattern, Rec) then
  begin
    try
      repeat
        if (Rec.Attributes and FILE_ATTRIBUTE_DIRECTORY) = 0 then
          DeleteFile(AddBackslash(Dir) + Rec.Name);
      until not FindNext(Rec);
    finally
      FindClose(Rec);
    end;
  end;
end;

// Only the files that hold keys or tokens (stability audit A3): settings.json (AI keys) and its
// backups and sync_auth.json (Google Drive refresh token), each with the app's leftover temp
// files (.<name>.<n>.tmp). Drafts, review data, chat history (ui-state.json), plugins, logs, the
// sync record and instance.json (which keeps the app's address, so the browser data stays) stay.
procedure DeleteKeysAndTokens(DataDir: String);
begin
  if not DirExists(DataDir) then
    Exit;
  DeleteMatching(DataDir, 'settings.json');
  DeleteMatching(DataDir, 'settings.json.bak-*');
  DeleteMatching(DataDir, '.settings.json.*.tmp');
  DeleteMatching(DataDir, 'sync_auth.json');
  DeleteMatching(DataDir, '.sync_auth.json.*.tmp');
end;

// On uninstall, ask whether to delete settings/API keys/tokens. Notes are never deleted, and
// neither is anything else in the data folder (the question names the folder to delete by hand).
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep <> usPostUninstall then
    Exit;
  // Silent uninstall: keep settings (cannot ask).
  if UninstallSilent then
    Exit;
  // Current location: %APPDATA%\MyTinyLibrary\data
  DataDir := ExpandConstant('{userappdata}\MyTinyLibrary\data');
  if MsgBox(FmtMessage(CustomMessage('AskDeleteSettings'), [DataDir]),
            mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then
    Exit;

  DeleteKeysAndTokens(DataDir);
  // Legacy location from older versions: <install folder>\data. ({app}\notes is kept.)
  DeleteKeysAndTokens(ExpandConstant('{app}\data'));
end;
