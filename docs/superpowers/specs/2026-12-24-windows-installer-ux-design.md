# HFUT WebVPN 本地模型网关 — Windows 零依赖安装包与图形化体验设计

**日期**：2026-12-24  
**状态**：已批准  

## 1. 目标与背景

将 `hfut-webvpn-gateway` 从「先装 Node.js → 下载解压源码 → 双击黑框脚本 → 手动改 JSON」改造成面向普通师生的 **Windows 零依赖三步上手**形态：

1. 从 GitHub Releases 下载单个 **`HFUT-WebVPN-Gateway-Setup-x64.exe`**，双击安装（用户级，无需管理员权限）；
2. 安装完自动启动到右下角系统托盘，首次自动弹出独立图形窗口：填写「校内模型服务 Base URL」与「HFUT 学号/密码」（或切换手动贴 ticket），点击**「保存并连接」**；
3. 页面显示就绪后，一键复制 **Base URL / API Key / 模型名**（也可点击「测试对话」验证），贴进 Chatbox / Cherry Studio / LobeChat / Open WebUI / VS Code 插件等客户端即可使用。

## 2. 方案对比与选型

| 方案 | 做法 | 取舍 | 结论 |
|---|---|---|---|
| **方案 A：内置 `node.exe` + 轻量 C# 原生托盘启动器 + 网关内置 Web 控制台 + Inno Setup `Setup.exe`** | 复用现有零 npm 依赖的 `gateway.mjs` / `cas-login.mjs`；用 Windows 自带 `.NET Framework 4.x csc.exe` 编译 ~20 KB 原生托盘启动器；网关内置单页中文 Web 控制台（Edge `--app=` 独立小窗打开）；GitHub Actions 打用户级 `Setup.exe` | 零新增工具链、现有测试全复用、界面清爽易维护；安装包约 30–35 MB | **已选定** |
| 方案 B：内置 `node.exe` + 纯 C# WinForms 窗体 + Inno Setup `Setup.exe` | 所有向导和状态界面改用 WinForms 手写 | 不调用 Edge 窗口；但高分屏缩放、动态模型标签和测试对话交互维护成本高 | 放弃 |
| 方案 C：Go 全量重写单文件 exe + Inno Setup `Setup.exe` | 用 Go 重写 WebVPN 改写、代理、CDP 自动登录及测试 | 体积约 10 MB；但重写成本最高 | 放弃 |

## 3. 核心架构

### 3.1 网关核心（`gateway.mjs`、`captcha-ocr.mjs`、`ui.mjs`）
- **零 npm 依赖**：不引入任何第三方 `dependencies` 或 `devDependencies`。
- **`--auto-init` 模式**：`node gateway.mjs serve --auto-init` 在 `config.json` 不存在时自动创建目录并生成随机 `localApiKey`（允许上游为空直接启动）。
- **配置热更新**：新增 `updateConfig(patch)` 与 `POST /__gateway/config`，原子写入 `config.json` 并原地更新内存配置，保存后无需重启进程。
- **管理与交互 API**：
  - `GET /ui`（及浏览器访问 `GET /` 跳转 `/ui`）：提供内置单页中文控制台。
  - `GET /__gateway/status`：补充 `configured`、`baseUrl`、`dataDir`、`configPath`、`ocrAvailable`。
  - `GET /__gateway/config`：返回脱敏配置（绝不返回 `webvpn.password` 明文，仅返回 `hasPassword`）。
  - `POST /__gateway/config`：校验并热更新配置；传入 `connect: true` 时自动尝试登录/心跳与模型发现。
  - `POST /__gateway/discover`：主动刷新上游模型列表。
  - `POST /__gateway/test-chat`：使用本机 `localApiKey` 向 `/v1/chat/completions` 发起短测试并返回回复与耗时。
- **安全隔离**：
  - 严格仅监听回环地址（`127.0.0.1`、`::1`、`localhost`）。
  - `/ui` 和 `/__gateway/*` 校验证 `Host` 与 `Origin` 为本机回环地址，防范 DNS 重绑定与跨站 CSRF。
  - 每次启动生成随机内存级 `uiToken` 写入 `runtime.json`，通过 URL Hash（`/ui#token=...`）传入并立即清除地址栏。
  - `/__gateway/*` 接受 `Bearer <localApiKey>` 或 `Bearer <uiToken>`；`/v1/*` **严格只接受 `localApiKey`**，不接受 `uiToken`。
- **验证码弹窗与 OCR 查找**：
  - `promptCaptchaDesktop()` 优先调用环境变量 `HFUT_CAPTCHA_EXE` 指定的原生 `--captcha <imagePath>` 弹窗，回退 `captcha-prompt.ps1`。
  - `captcha-ocr.mjs` 同时支持从 `HFUT_DATA_DIR/vendor/` 与程序目录 `vendor/` 查找可选 OCR 组件；提供纯文件系统探测 `hasOcrFiles()` 避免拉起 Python。

### 3.2 内置 Web 控制台（`ui/index.html`）
- 单文件零外部依赖（内联 CSS 与 vanilla JS）。
- 未配置时置顶显示 2 步引导卡片（校内模型 Base URL + 自动登录/手动贴 ticket）；配置完成后置顶显示客户端接入卡片（Base URL、掩码/明文 API Key、一键复制、模型胶囊、刷新模型、测试对话）。
- 每 5 秒轮询 `/__gateway/status`，不覆盖用户正在编辑的表单字段。

### 3.3 原生 Windows 托盘启动器（`launcher/TrayApp.cs`）
- 使用严格 **C# 5 语法**，由 Windows 内置 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` 编译，生成无黑框 `HFUT-WebVPN-Gateway.exe`。
- 单实例 `Mutex`（`Local\HFUT-WebVPN-Gateway-SingleInstance-v1`）：重复打开图标直接唤起控制台窗口，杜绝重复网关。
- 静默守护内置 `runtime\node.exe`，输出重定向到 `<dataDir>\logs\gateway.log`（启动时超过 5 MB 轮转）。
- 优先使用 Edge/Chrome `--app=` 独立小窗打开控制台，找不到则回退默认浏览器。
- 托盘右键提供：状态展示、打开控制台、复制 Base URL、复制 API Key、复制两者、重新登录 WebVPN、开机自启动（`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`）、打开数据目录、重启网关、退出（停止网关）。
- 内置 `--captcha <imagePath>` 置顶 WinForms 验证码弹窗（使用 `MemoryStream` 读取避免锁文件）。

### 3.4 目录分离与向后兼容
- **安装版**：程序位于 `%LOCALAPPDATA%\Programs\HFUT WebVPN Gateway`；用户数据（`config.json`、`session.json`、`runtime.json`、`logs/`）位于 `%LOCALAPPDATA%\HFUT-WebVPN-Gateway`，覆盖升级不丢配置。
- **源码模式**：直接运行 `node gateway.mjs` 或 `start.cmd` 仍读写仓库根目录，100% 向后兼容。

### 3.5 构建、安装与自动发版
- `scripts/make-icon.ps1`：使用 `System.Drawing` 生成多尺寸 `dist\app.ico`。
- `scripts/build-windows.ps1`：收集运行时文件、拉取官方 Node 22 LTS 单个 `node.exe`（或 `-UseLocalNode`）、编译 `HFUT-WebVPN-Gateway.exe`，可选生成便携 zip 并调用 Inno Setup 6 输出 `dist\HFUT-WebVPN-Gateway-Setup-x64.exe`。
- `installer/setup.iss`：UTF-8 BOM 内置简体中文向导文案（不依赖外部 `.isl`），免管理员安装、桌面快捷方式与开机自启复选框（默认勾选）、升级前自动关停旧进程、卸载清理启动项并可选保留用户数据。
- `.github/workflows/release.yml`：推送 `v*` 标签或手动触发时在 `windows-latest` 执行测试、打包 `Setup.exe` 与 `SHA256SUMS.txt` 并发布 GitHub Release。

## 4. 默认决定
- 用户数据默认存 `%LOCALAPPDATA%\HFUT-WebVPN-Gateway`。
- 开机自启动使用 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（参数 `--autostart` 静默进托盘），替代手工计划任务。
- 不使用付费代码签名证书，在 README 中说明 Windows SmartScreen 提示的处理步骤。
- 本地未安装 Inno Setup 时完成测试、C# 编译、图标生成与打包目录冒烟验证；`Setup.exe` 成品由 GitHub Actions `release.yml` 自动产出。

## 5. 非目标
- 不内置约 165 MB 的 Python / ddddocr 自动识别组件（仍保持可选扩展）。
- 不制作 macOS / Linux 安装包（源码模式继续可用）。
- 不内置自动在线热更新器（新版本通过下载最新 `Setup.exe` 覆盖安装，配置自动保留）。
