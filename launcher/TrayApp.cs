// Native Windows Tray Launcher & Captcha Dialog for HFUT WebVPN Gateway.
// Written in strict C# 5 syntax so Windows built-in .NET Framework 4.x csc.exe compiles it with zero extra SDKs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace HfutWebVpnGateway
{
    static class Program
    {
        private const string MutexName = "Local\\HFUT-WebVPN-Gateway-SingleInstance-v1";
        private const string RunKeyPath = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
        private const string RunValueName = "HFUTWebVPNGateway";

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // Fast native captcha prompt mode: HFUT-WebVPN-Gateway.exe --captcha <imagePath>
            if (args.Length >= 2 && string.Equals(args[0], "--captcha", StringComparison.OrdinalIgnoreCase))
            {
                return RunCaptchaDialog(args[1]);
            }

            bool isAutostart = HasFlag(args, "--autostart");
            bool forceOpenUi = HasFlag(args, "--open-ui");
            bool isPortable = HasFlag(args, "--portable");

            string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
            string dataDir = ResolveDataDir(exeDir, isPortable);

            bool createdNew = false;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // Already running: open the existing Web Console instead of starting a second gateway.
                    TrayContext.OpenConsoleFromDisk(dataDir);
                    return 0;
                }

                TrayContext context = new TrayContext(exeDir, dataDir, isAutostart, forceOpenUi);
                if (!context.Initialize())
                {
                    return 1;
                }
                Application.Run(context);
                GC.KeepAlive(mutex);
                return 0;
            }
        }

        private static bool HasFlag(string[] args, string flag)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private static string ResolveDataDir(string exeDir, bool isPortable)
        {
            string envCfg = Environment.GetEnvironmentVariable("HFUT_GATEWAY_CONFIG");
            if (!string.IsNullOrEmpty(envCfg))
            {
                try
                {
                    string parent = Path.GetDirectoryName(Path.GetFullPath(envCfg));
                    if (!string.IsNullOrEmpty(parent)) return parent;
                }
                catch { }
            }
            if (isPortable) return exeDir;
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(localAppData)) return exeDir;
            return Path.Combine(localAppData, "HFUT-WebVPN-Gateway");
        }

        private static int RunCaptchaDialog(string imagePath)
        {
            Form form = new Form();
            form.Text = "HFUT WebVPN - 请输入验证码";
            form.Size = new Size(460, 345);
            form.StartPosition = FormStartPosition.CenterScreen;
            form.TopMost = true;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            form.Font = new Font("Microsoft YaHei UI", 9.5f);

            try
            {
                Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (icon != null) form.Icon = icon;
            }
            catch { }

            Label title = new Label();
            title.Text = "WebVPN 会话需要重新登录，请输入图片里的验证码：";
            title.AutoSize = true;
            title.Location = new Point(20, 18);
            form.Controls.Add(title);

            PictureBox picture = new PictureBox();
            picture.Location = new Point(20, 48);
            picture.Size = new Size(404, 175);
            picture.SizeMode = PictureBoxSizeMode.Zoom;
            picture.BorderStyle = BorderStyle.FixedSingle;
            picture.BackColor = Color.White;
            try
            {
                if (File.Exists(imagePath))
                {
                    byte[] bytes = File.ReadAllBytes(imagePath);
                    using (MemoryStream ms = new MemoryStream(bytes))
                    {
                        using (Image img = Image.FromStream(ms))
                        {
                            picture.Image = new Bitmap(img);
                        }
                    }
                }
            }
            catch { }
            form.Controls.Add(picture);

            TextBox box = new TextBox();
            box.Location = new Point(20, 236);
            box.Size = new Size(404, 28);
            box.Font = new Font("Consolas", 14f);
            box.MaxLength = 12;
            form.Controls.Add(box);

            Button cancel = new Button();
            cancel.Text = "取消";
            cancel.Location = new Point(236, 272);
            cancel.Size = new Size(76, 28);
            cancel.DialogResult = DialogResult.Cancel;
            form.CancelButton = cancel;
            form.Controls.Add(cancel);

            Button ok = new Button();
            ok.Text = "确定并登录";
            ok.Location = new Point(320, 272);
            ok.Size = new Size(104, 28);
            ok.DialogResult = DialogResult.OK;
            form.AcceptButton = ok;
            form.Controls.Add(ok);

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 120000;
            timer.Tick += delegate
            {
                timer.Stop();
                form.DialogResult = DialogResult.Cancel;
                form.Close();
            };
            timer.Start();

            form.Shown += delegate
            {
                form.Activate();
                box.Focus();
            };

            DialogResult result = form.ShowDialog();
            timer.Stop();
            if (picture.Image != null) picture.Image.Dispose();
            form.Dispose();

            if (result == DialogResult.OK)
            {
                string code = (box.Text ?? "").Trim();
                if (code.Length > 0)
                {
                    Console.Out.Write(code);
                    return 0;
                }
            }
            return 1;
        }

        internal static bool IsAutostartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(RunValueName);
                    return val != null && !string.IsNullOrEmpty(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        internal static void SetAutostart(bool enable)
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true))
            {
                if (key == null) return;
                if (enable)
                {
                    string cmd = "\"" + Application.ExecutablePath + "\" --autostart";
                    key.SetValue(RunValueName, cmd, RegistryValueKind.String);
                }
                else
                {
                    key.DeleteValue(RunValueName, false);
                }
            }
        }
    }

    sealed class TrayContext : ApplicationContext
    {
        private readonly string _exeDir;
        private readonly string _dataDir;
        private readonly string _configPath;
        private readonly string _runtimePath;
        private readonly string _logDir;
        private readonly string _gatewayLog;
        private readonly string _trayLog;
        private readonly bool _isAutostart;
        private readonly bool _forceOpenUi;

        private string _nodeExe;
        private Process _gatewayProc;
        private StreamWriter _logWriter;
        private readonly object _logLock = new object();

        private NotifyIcon _notify;
        private Control _uiControl;
        private ToolStripMenuItem _statusItem;
        private ToolStripMenuItem _autostartItem;
        private System.Windows.Forms.Timer _timer;

        private bool _exiting;
        private bool _openedInitialUi;
        private bool _pollBusy;
        private bool _gatewayReady;
        private bool _startupFailed;
        private string _lastState = "";
        private string _lastBaseUrl = "";
        private string _lastApiKey = "";
        private string _lastUiToken = "";
        private int _lastPort = 18787;
        private bool _crashLimitNotified;
        private readonly List<string> _recentErrors = new List<string>();
        private readonly List<DateTime> _restartTimes = new List<DateTime>();

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        public TrayContext(string exeDir, string dataDir, bool isAutostart, bool forceOpenUi)
        {
            _exeDir = exeDir;
            _dataDir = dataDir;
            _configPath = Path.Combine(dataDir, "config.json");
            _runtimePath = Path.Combine(dataDir, "runtime.json");
            _logDir = Path.Combine(dataDir, "logs");
            _gatewayLog = Path.Combine(_logDir, "gateway.log");
            _trayLog = Path.Combine(_logDir, "tray.log");
            _isAutostart = isAutostart;
            _forceOpenUi = forceOpenUi;
        }

        public bool Initialize()
        {
            try
            {
                Directory.CreateDirectory(_dataDir);
                Directory.CreateDirectory(_logDir);
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法创建数据目录：\n" + _dataDir + "\n" + ex.Message, "HFUT WebVPN 网关", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }

            _nodeExe = ResolveNodeExe();
            if (string.IsNullOrEmpty(_nodeExe))
            {
                MessageBox.Show("未找到运行环境（runtime\\node.exe 或系统 Node.js）。\n请重新安装 HFUT WebVPN 网关。", "HFUT WebVPN 网关", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }

            string gatewayScript = Path.Combine(_exeDir, "gateway.mjs");
            if (!File.Exists(gatewayScript))
            {
                MessageBox.Show("未找到 gateway.mjs：\n" + gatewayScript + "\n请重新安装 HFUT WebVPN 网关。", "HFUT WebVPN 网关", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }

            BuildTrayUi();
            SystemEvents.SessionEnding += OnSessionEnding;

            StartGatewayChild();

            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 4000;
            _timer.Tick += delegate { PollTick(); };
            _timer.Start();

            // Do an immediate fast poll after startup so console opens promptly.
            ThreadPool.QueueUserWorkItem(delegate
            {
                for (int i = 0; i < 10 && !_exiting; i++)
                {
                    Thread.Sleep(350);
                    if (PollOnce()) break;
                }
            });

            WriteTrayLog("tray started dataDir=" + _dataDir);
            return true;
        }

        private string ResolveNodeExe()
        {
            string bundled = Path.Combine(_exeDir, "runtime", "node.exe");
            if (File.Exists(bundled)) return bundled;
            string sibling = Path.Combine(_exeDir, "node.exe");
            if (File.Exists(sibling)) return sibling;

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string d = dirs[i].Trim();
                if (string.IsNullOrEmpty(d)) continue;
                try
                {
                    string candidate = Path.Combine(d, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }

        private void BuildTrayUi()
        {
            _uiControl = new Control();
            IntPtr unusedHandle = _uiControl.Handle;
            if (unusedHandle == IntPtr.Zero) { }

            _notify = new NotifyIcon();
            try
            {
                Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                _notify.Icon = icon != null ? icon : SystemIcons.Application;
            }
            catch
            {
                _notify.Icon = SystemIcons.Application;
            }
            _notify.Text = "HFUT WebVPN 网关 · 启动中";
            _notify.Visible = true;
            _notify.DoubleClick += delegate { OpenConsole(); };

            ContextMenuStrip menu = new ContextMenuStrip();

            _statusItem = new ToolStripMenuItem("状态：正在启动…");
            _statusItem.Enabled = false;
            menu.Items.Add(_statusItem);

            ToolStripMenuItem openItem = new ToolStripMenuItem("打开控制台");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenConsole(); };
            menu.Items.Add(openItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem copyUrlItem = new ToolStripMenuItem("复制 Base URL");
            copyUrlItem.Click += delegate { CopyBaseUrl(); };
            menu.Items.Add(copyUrlItem);

            ToolStripMenuItem copyKeyItem = new ToolStripMenuItem("复制 API Key");
            copyKeyItem.Click += delegate { CopyApiKey(); };
            menu.Items.Add(copyKeyItem);

            ToolStripMenuItem copyBothItem = new ToolStripMenuItem("复制 Base URL 和 API Key");
            copyBothItem.Click += delegate { CopyBoth(); };
            menu.Items.Add(copyBothItem);

            ToolStripMenuItem reloginItem = new ToolStripMenuItem("重新登录 WebVPN");
            reloginItem.Click += delegate { TriggerRelogin(); };
            menu.Items.Add(reloginItem);

            menu.Items.Add(new ToolStripSeparator());

            _autostartItem = new ToolStripMenuItem("开机自启动");
            _autostartItem.CheckOnClick = false;
            _autostartItem.Checked = Program.IsAutostartEnabled();
            _autostartItem.Click += delegate { ToggleAutostart(); };
            menu.Items.Add(_autostartItem);

            ToolStripMenuItem openDataItem = new ToolStripMenuItem("打开数据目录");
            openDataItem.Click += delegate
            {
                try { Process.Start("explorer.exe", _dataDir); } catch { }
            };
            menu.Items.Add(openDataItem);

            ToolStripMenuItem openLogItem = new ToolStripMenuItem("打开网关日志");
            openLogItem.Click += delegate { OpenGatewayLog(); };
            menu.Items.Add(openLogItem);

            ToolStripMenuItem restartItem = new ToolStripMenuItem("重启网关");
            restartItem.Click += delegate
            {
                _restartTimes.Clear();
                _crashLimitNotified = false;
                _startupFailed = false;
                _gatewayReady = false;
                lock (_recentErrors) { _recentErrors.Clear(); }
                _statusItem.Text = "状态：正在启动…";
                _notify.Text = "HFUT WebVPN 网关 · 启动中";
                StopGatewayChild();
                StartGatewayChild();
                ShowBalloon("HFUT WebVPN 网关", "网关已重启。");
            };
            menu.Items.Add(restartItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem exitItem = new ToolStripMenuItem("退出（停止网关）");
            exitItem.Click += delegate { ExitApp(); };
            menu.Items.Add(exitItem);

            menu.Opening += delegate
            {
                _autostartItem.Checked = Program.IsAutostartEnabled();
            };

            _notify.ContextMenuStrip = menu;
        }

        private void RotateLogIfNeeded()
        {
            try
            {
                FileInfo fi = new FileInfo(_gatewayLog);
                if (fi.Exists && fi.Length > 5 * 1024 * 1024)
                {
                    string prev = Path.Combine(_logDir, "gateway.prev.log");
                    if (File.Exists(prev)) File.Delete(prev);
                    File.Move(_gatewayLog, prev);
                }
            }
            catch { }
        }

        private void WriteGatewayLog(string line)
        {
            if (line == null) return;
            lock (_logLock)
            {
                try
                {
                    if (_logWriter != null)
                    {
                        _logWriter.WriteLine(line);
                        _logWriter.Flush();
                    }
                }
                catch { }
            }
        }

        private void WriteTrayLog(string message)
        {
            try
            {
                string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + Environment.NewLine;
                File.AppendAllText(_trayLog, line, Encoding.UTF8);
            }
            catch { }
        }

        private void OpenGatewayLog()
        {
            try
            {
                if (!File.Exists(_gatewayLog))
                {
                    File.WriteAllText(_gatewayLog, "", new UTF8Encoding(false));
                }
                Process.Start("notepad.exe", _gatewayLog);
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法打开日志文件：\n" + _gatewayLog + "\n" + ex.Message, "HFUT WebVPN 网关", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private string GetRecentErrorSummary()
        {
            lock (_recentErrors)
            {
                if (_recentErrors.Count == 0) return "";
                return string.Join(Environment.NewLine, _recentErrors.ToArray());
            }
        }

        private void RecordErrorLine(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            string trimmed = line.Trim();
            if (trimmed.Length == 0) return;
            lock (_recentErrors)
            {
                _recentErrors.Add(trimmed);
                if (_recentErrors.Count > 6)
                {
                    _recentErrors.RemoveAt(0);
                }
            }
        }

        private void StartGatewayChild()
        {
            if (_exiting) return;
            if (_gatewayProc != null && !_gatewayProc.HasExited) return;

            try
            {
                try
                {
                    if (File.Exists(_runtimePath)) File.Delete(_runtimePath);
                }
                catch { }
                RotateLogIfNeeded();
                lock (_logLock)
                {
                    CloseLogWriterUnsafe();
                    _logWriter = new StreamWriter(_gatewayLog, true, new UTF8Encoding(false));
                }

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = _nodeExe;
                psi.Arguments = "\"gateway.mjs\" serve --auto-init";
                psi.WorkingDirectory = _exeDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                // Do not touch psi.EnvironmentVariables here: .NET Framework copies the
                // inherited environment into a case-insensitive StringDictionary, which
                // throws "已添加项。字典中的关键字:NO_PROXY" on Windows installs that have both
                // NO_PROXY and no_proxy. Setting the variables on this process lets the
                // child inherit them without that dictionary copy.
                Environment.SetEnvironmentVariable("HFUT_GATEWAY_CONFIG", _configPath);
                Environment.SetEnvironmentVariable("HFUT_DATA_DIR", _dataDir);
                Environment.SetEnvironmentVariable("HFUT_CAPTCHA_EXE", Application.ExecutablePath);

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { WriteGatewayLog(e.Data); };
                proc.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
                {
                    WriteGatewayLog(e.Data);
                    RecordErrorLine(e.Data);
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _gatewayProc = proc;
                WriteTrayLog("gateway started pid=" + proc.Id);
            }
            catch (Exception ex)
            {
                _startupFailed = true;
                RecordErrorLine(ex.Message);
                WriteTrayLog("start gateway failed: " + ex.Message);
                ShowBalloon("HFUT WebVPN 网关", "启动失败：" + ex.Message);
            }
        }

        private void CloseLogWriterUnsafe()
        {
            if (_logWriter != null)
            {
                try { _logWriter.Dispose(); } catch { }
                _logWriter = null;
            }
        }

        private void StopGatewayChild()
        {
            Process proc = _gatewayProc;
            _gatewayProc = null;
            if (proc != null)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        ProcessStartInfo killer = new ProcessStartInfo();
                        killer.FileName = "taskkill.exe";
                        killer.Arguments = "/PID " + proc.Id + " /T /F";
                        killer.UseShellExecute = false;
                        killer.CreateNoWindow = true;
                        Process k = Process.Start(killer);
                        if (k != null) k.WaitForExit(5000);
                    }
                }
                catch { }
                try { proc.Dispose(); } catch { }
            }
            lock (_logLock)
            {
                CloseLogWriterUnsafe();
            }
            WriteTrayLog("gateway stopped");
        }

        private void PollTick()
        {
            if (_exiting || _pollBusy) return;
            _pollBusy = true;

            if (_gatewayProc == null || _gatewayProc.HasExited)
            {
                DateTime now = DateTime.UtcNow;
                _restartTimes.RemoveAll(delegate(DateTime t) { return (now - t).TotalSeconds > 60.0; });
                if (_restartTimes.Count >= 5)
                {
                    _gatewayReady = false;
                    _startupFailed = true;
                    _statusItem.Text = "状态：启动失败（点菜单查看日志）";
                    _notify.Text = "HFUT 网关 · 启动失败";
                    if (!_crashLimitNotified)
                    {
                        _crashLimitNotified = true;
                        string errSummary = GetRecentErrorSummary();
                        string msg = "网关 1 分钟内连续退出多次，已暂停自动重启。";
                        if (!string.IsNullOrEmpty(errSummary))
                        {
                            if (errSummary.Length > 180) errSummary = errSummary.Substring(0, 180) + "…";
                            msg += "\n" + errSummary;
                        }
                        else
                        {
                            msg += "请点击托盘菜单「打开网关日志」。";
                        }
                        ShowBalloon("HFUT WebVPN 网关启动失败", msg);
                    }
                }
                else
                {
                    _gatewayReady = false;
                    _restartTimes.Add(now);
                    StartGatewayChild();
                }
            }

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    PollOnce();
                }
                finally
                {
                    _pollBusy = false;
                }
            });
        }

        private bool PollOnce()
        {
            Dictionary<string, object> runtime = ReadJsonFile(_runtimePath);
            int port = GetInt(runtime, "port", _lastPort);
            string uiToken = GetString(runtime, "uiToken");
            string apiKey = GetString(ReadJsonFile(_configPath), "localApiKey");
            if (string.IsNullOrEmpty(apiKey)) apiKey = _lastApiKey;
            string bearer = !string.IsNullOrEmpty(uiToken) ? uiToken : apiKey;
            if (port <= 0 || string.IsNullOrEmpty(bearer)) return false;

            Dictionary<string, object> status = HttpGetJson("http://127.0.0.1:" + port + "/__gateway/status", bearer, 3500);
            if (status == null) return false;

            _gatewayReady = true;
            _startupFailed = false;
            _lastPort = port;
            if (!string.IsNullOrEmpty(uiToken)) _lastUiToken = uiToken;
            if (!string.IsNullOrEmpty(apiKey)) _lastApiKey = apiKey;

            string baseUrl = GetString(status, "baseUrl");
            if (string.IsNullOrEmpty(baseUrl)) baseUrl = "http://127.0.0.1:" + port + "/v1";
            _lastBaseUrl = baseUrl;

            bool configured = GetBool(status, "configured", false);
            Dictionary<string, object> session = GetDict(status, "session");
            string state = GetString(session, "status");
            string username = GetString(session, "username");
            Dictionary<string, object> autoLogin = GetDict(session, "autoLogin");
            bool autoInProgress = GetBool(autoLogin, "inProgress", false);
            object[] models = GetArray(status, "discoveredModels");
            int modelCount = models != null ? models.Length : 0;

            BeginUi(delegate
            {
                if (_exiting) return;

                string tip;
                if (autoInProgress)
                {
                    tip = "HFUT 网关 · 自动登录中";
                    _statusItem.Text = "状态：自动登录中（请看验证码窗口）";
                }
                else if (!configured)
                {
                    tip = "HFUT 网关 · 待配置";
                    _statusItem.Text = "状态：等待首次配置";
                }
                else
                {
                    tip = string.Format("HFUT 网关 · :{0} · {1} · {2} 模型", port, state, modelCount);
                    _statusItem.Text = string.Format("状态：{0} · {1} · {2} 模型", state, string.IsNullOrEmpty(username) ? "未登录" : username, modelCount);
                }
                if (tip.Length > 63) tip = tip.Substring(0, 63);
                _notify.Text = tip;

                if (!_openedInitialUi)
                {
                    _openedInitialUi = true;
                    if (_forceOpenUi || !_isAutostart || !configured)
                    {
                        OpenConsole();
                    }
                }

                if (configured && state != _lastState)
                {
                    if (state == "ok" && !string.IsNullOrEmpty(_lastState))
                    {
                        ShowBalloon("HFUT WebVPN 网关", "已登录（" + username + "），" + modelCount + " 个模型可用。");
                    }
                    else if (state == "expired")
                    {
                        if (autoInProgress)
                            ShowBalloon("HFUT WebVPN 网关", "会话已过期，正在自动登录，请留意验证码窗口。");
                        else
                            ShowBalloon("HFUT WebVPN 网关", "会话已过期，右键托盘图标 → 重新登录 WebVPN。");
                    }
                }
                _lastState = state;
            });

            return true;
        }

        private void BeginUi(MethodInvoker action)
        {
            try
            {
                if (_uiControl != null && _uiControl.IsHandleCreated && !_uiControl.IsDisposed)
                {
                    _uiControl.BeginInvoke(action);
                }
            }
            catch { }
        }

        private void OpenConsole()
        {
            if (!_gatewayReady && !PollOnce())
            {
                string summary = GetRecentErrorSummary();
                if (_startupFailed)
                {
                    string text = "网关未能启动，无法打开控制台。";
                    if (!string.IsNullOrEmpty(summary)) text += "\n\n最近错误：\n" + summary;
                    text += "\n\n是否打开网关日志查看详情？";
                    if (MessageBox.Show(text, "HFUT WebVPN 网关", MessageBoxButtons.YesNo, MessageBoxIcon.Error) == DialogResult.Yes)
                    {
                        OpenGatewayLog();
                    }
                }
                else
                {
                    string text = "网关仍在启动中，请等待 2–3 秒后再试。\n\n如果长时间没有打开界面，可点击「是」查看网关日志。";
                    if (MessageBox.Show(text, "HFUT WebVPN 网关", MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                    {
                        OpenGatewayLog();
                    }
                }
                return;
            }
            OpenConsoleFromDisk(_dataDir, _lastPort, _lastUiToken);
        }

        internal static void OpenConsoleFromDisk(string dataDir)
        {
            OpenConsoleFromDisk(dataDir, 18787, "");
        }

        private static void OpenConsoleFromDisk(string dataDir, int fallbackPort, string fallbackToken)
        {
            Dictionary<string, object> runtime = ReadJsonFile(Path.Combine(dataDir, "runtime.json"));
            int port = GetInt(runtime, "port", fallbackPort);
            string uiToken = GetString(runtime, "uiToken");
            if (string.IsNullOrEmpty(uiToken)) uiToken = fallbackToken;
            string url = "http://127.0.0.1:" + port + "/ui";
            if (!string.IsNullOrEmpty(uiToken)) url += "#token=" + Uri.EscapeDataString(uiToken);

            string browser = FindAppBrowser();
            if (!string.IsNullOrEmpty(browser))
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = browser;
                    psi.Arguments = "--app=\"" + url + "\" --window-size=740,840";
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    return;
                }
                catch { }
            }
            try
            {
                Process.Start(url);
            }
            catch { }
        }

        private static string FindAppBrowser()
        {
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) ?? "";
            string[] candidates = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                string.IsNullOrEmpty(local) ? "" : Path.Combine(local, "Microsoft", "Edge", "Application", "msedge.exe"),
                string.IsNullOrEmpty(local) ? "" : Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe")
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (!string.IsNullOrEmpty(candidates[i]) && File.Exists(candidates[i]))
                {
                    return candidates[i];
                }
            }
            return null;
        }

        private void CopyBaseUrl()
        {
            string url = !string.IsNullOrEmpty(_lastBaseUrl) ? _lastBaseUrl : ("http://127.0.0.1:" + _lastPort + "/v1");
            TryCopy(url, "已复制 Base URL");
        }

        private void CopyApiKey()
        {
            string key = _lastApiKey;
            if (string.IsNullOrEmpty(key)) key = GetString(ReadJsonFile(_configPath), "localApiKey");
            if (string.IsNullOrEmpty(key))
            {
                ShowBalloon("HFUT WebVPN 网关", "暂未读取到 API Key，请先打开控制台确认。");
                return;
            }
            TryCopy(key, "已复制 API Key");
        }

        private void CopyBoth()
        {
            string url = !string.IsNullOrEmpty(_lastBaseUrl) ? _lastBaseUrl : ("http://127.0.0.1:" + _lastPort + "/v1");
            string key = _lastApiKey;
            if (string.IsNullOrEmpty(key)) key = GetString(ReadJsonFile(_configPath), "localApiKey");
            TryCopy("Base URL: " + url + "\r\nAPI Key: " + key, "已复制 Base URL 和 API Key");
        }

        private void TryCopy(string text, string tip)
        {
            try
            {
                Clipboard.SetText(text);
                ShowBalloon("HFUT WebVPN 网关", tip);
            }
            catch (Exception ex)
            {
                ShowBalloon("复制失败", ex.Message);
            }
        }

        private void ToggleAutostart()
        {
            try
            {
                bool next = !Program.IsAutostartEnabled();
                Program.SetAutostart(next);
                _autostartItem.Checked = next;
                ShowBalloon("HFUT WebVPN 网关", next ? "已开启开机自启动（静默常驻托盘）。" : "已关闭开机自启动。");
            }
            catch (Exception ex)
            {
                ShowBalloon("设置失败", ex.Message);
            }
        }

        private void TriggerRelogin()
        {
            int port = _lastPort;
            string bearer = !string.IsNullOrEmpty(_lastUiToken) ? _lastUiToken : GetString(ReadJsonFile(_configPath), "localApiKey");
            if (string.IsNullOrEmpty(bearer))
            {
                ShowBalloon("HFUT WebVPN 网关", "网关尚未就绪，请稍后再试。");
                return;
            }
            ShowBalloon("HFUT WebVPN 网关", "正在发起自动 CAS 登录，请留意验证码弹窗…");
            ThreadPool.QueueUserWorkItem(delegate
            {
                string err;
                bool ok = HttpPostEmpty("http://127.0.0.1:" + port + "/__gateway/relogin", bearer, 180000, out err);
                BeginUi(delegate
                {
                    if (ok) ShowBalloon("HFUT WebVPN 网关", "自动 CAS 登录已完成。");
                    else ShowBalloon("自动登录未完成", err);
                });
                PollOnce();
            });
        }

        private void ShowBalloon(string title, string text)
        {
            try
            {
                if (_notify != null && _notify.Visible)
                {
                    _notify.ShowBalloonTip(3500, title, text, ToolTipIcon.Info);
                }
            }
            catch { }
        }

        private void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            CleanupAndStop();
        }

        private void CleanupAndStop()
        {
            if (_exiting) return;
            _exiting = true;
            try { if (_timer != null) _timer.Stop(); } catch { }
            StopGatewayChild();
            try
            {
                if (_notify != null)
                {
                    _notify.Visible = false;
                    _notify.Dispose();
                }
            }
            catch { }
            try
            {
                if (_uiControl != null)
                {
                    _uiControl.Dispose();
                    _uiControl = null;
                }
            }
            catch { }
            try { SystemEvents.SessionEnding -= OnSessionEnding; } catch { }
        }

        private void ExitApp()
        {
            CleanupAndStop();
            ExitThread();
        }

        private static Dictionary<string, object> ReadJsonFile(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                string raw = File.ReadAllText(path, Encoding.UTF8);
                return Json.DeserializeObject(raw) as Dictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        private static Dictionary<string, object> HttpGetJson(string url, string bearer, int timeoutMs)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Proxy = null;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Headers.Add("Authorization", "Bearer " + bearer);
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                {
                    return Json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                }
            }
            catch
            {
                return null;
            }
        }

        private static bool HttpPostEmpty(string url, string bearer, int timeoutMs, out string errorMessage)
        {
            errorMessage = "";
            try
            {
                byte[] body = Encoding.UTF8.GetBytes("{}");
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.Proxy = null;
                req.ContentType = "application/json";
                req.ContentLength = body.Length;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Headers.Add("Authorization", "Bearer " + bearer);
                using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    return res.StatusCode == HttpStatusCode.OK;
                }
            }
            catch (WebException ex)
            {
                errorMessage = ex.Message;
                try
                {
                    if (ex.Response != null)
                    {
                        using (StreamReader reader = new StreamReader(ex.Response.GetResponseStream(), Encoding.UTF8))
                        {
                            Dictionary<string, object> errObj = Json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                            Dictionary<string, object> inner = GetDict(errObj, "error");
                            string m = GetString(inner, "message");
                            if (!string.IsNullOrEmpty(m)) errorMessage = m;
                        }
                    }
                }
                catch { }
                return false;
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
                return false;
            }
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key)) return null;
            return dict[key] as Dictionary<string, object>;
        }

        private static object[] GetArray(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key)) return null;
            return dict[key] as object[];
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return "";
            return dict[key].ToString();
        }

        private static int GetInt(Dictionary<string, object> dict, string key, int fallback)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return fallback;
            int val;
            return int.TryParse(dict[key].ToString(), out val) ? val : fallback;
        }

        private static bool GetBool(Dictionary<string, object> dict, string key, bool fallback)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return fallback;
            bool val;
            return bool.TryParse(dict[key].ToString(), out val) ? val : fallback;
        }
    }
}
