#ifndef AppVersion
  #define AppVersion "0.5.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\app"
#endif
#ifndef IconFile
  #define IconFile "..\dist\app.ico"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif

[Setup]
AppId={{9E5A3D6B-2F14-4C8E-9C35-48E7F10A2B91}}
AppName=HFUT WebVPN 本地模型网关
AppVersion={#AppVersion}
AppVerName=HFUT WebVPN 本地模型网关 {#AppVersion}
AppPublisher=hfut-webvpn-gateway
AppPublisherURL=https://github.com/darklight325cell/hfut-webvpn-gateway
AppSupportURL=https://github.com/darklight325cell/hfut-webvpn-gateway/issues
DefaultDirName={localappdata}\Programs\HFUT WebVPN Gateway
DefaultGroupName=HFUT WebVPN 本地模型网关
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
OutputDir={#OutputDir}
OutputBaseFilename=HFUT-WebVPN-Gateway-Setup-x64
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\HFUT-WebVPN-Gateway.exe
UninstallDisplayName=HFUT WebVPN 本地模型网关
CloseApplications=yes
RestartApplications=no

[Messages]
SetupWindowTitle=安装 - %1
WelcomeLabel1=欢迎使用 [name] 安装向导
WelcomeLabel2=本程序无需提前安装 Node.js、Python 或 Git，安装完成后即可在图形界面中配置校内模型服务，并在系统托盘常驻运行。%n%n建议在继续之前先关闭正在运行的旧版本。
ButtonNext=下一步(&N)
ButtonBack=上一步(&B)
ButtonCancel=取消(&C)
ButtonInstall=立即安装(&I)
ButtonFinish=完成(&F)
ButtonYes=是(&Y)
ButtonNo=否(&N)
SelectDirLabel3=安装程序将把程序文件安装到以下文件夹（默认无需管理员权限）。
SelectTasksLabel2=请选择要执行的附加任务：
ReadyLabel1=安装程序已准备好将 [name] 安装到您的计算机。
InstallingLabel=正在安装 [name]，请稍候…
FinishedHeadingLabel=[name] 安装完成
FinishedLabel=安装程序已成功完成安装。点击「完成」后将自动打开控制台界面进行 2 步配置。
UninstallAppTitle=卸载 %1
UninstallAppFullTitle=卸载 %1
ConfirmUninstall=确定要从您的计算机中卸载 %1 吗？

[CustomMessages]
LaunchAfterInstall=启动 HFUT WebVPN 本地模型网关并打开设置界面
CreateDesktopIcon=创建桌面快捷方式
EnableAutoStart=开机自动启动（静默常驻右下角托盘）
RemoveUserDataPrompt=是否同时删除本地配置与登录数据？%n（路径：%1）%n%n提示：保留配置可方便日后重新安装或升级。

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: checkedonce
Name: "autostart"; Description: "{cm:EnableAutoStart}"; Flags: checkedonce

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\HFUT WebVPN 本地模型网关"; Filename: "{app}\HFUT-WebVPN-Gateway.exe"; Parameters: "--open-ui"; IconFilename: "{app}\HFUT-WebVPN-Gateway.exe"
Name: "{autodesktop}\HFUT WebVPN 本地模型网关"; Filename: "{app}\HFUT-WebVPN-Gateway.exe"; Parameters: "--open-ui"; IconFilename: "{app}\HFUT-WebVPN-Gateway.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "HFUTWebVPNGateway"; ValueData: """{app}\HFUT-WebVPN-Gateway.exe"" --autostart"; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\HFUT-WebVPN-Gateway.exe"; Parameters: "--open-ui"; Description: "{cm:LaunchAfterInstall}"; Flags: nowait postinstall skipifsilent

[Code]
procedure StopRunningGateway();
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM HFUT-WebVPN-Gateway.exe /T /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningGateway();
  Sleep(400);
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    StopRunningGateway();
    Sleep(300);
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'HFUTWebVPNGateway');
    DataDir := ExpandConstant('{localappdata}\HFUT-WebVPN-Gateway');
    if DirExists(DataDir) then
    begin
      if MsgBox(FmtMessage(CustomMessage('RemoveUserDataPrompt'), [DataDir]), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      begin
        DelTree(DataDir, True, True, True);
      end;
    end;
  end;
end;
