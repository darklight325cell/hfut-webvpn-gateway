# HFUT WebVPN 本地模型网关

[![test](https://github.com/darklight325cell/hfut-webvpn-gateway/actions/workflows/test.yml/badge.svg)](https://github.com/darklight325cell/hfut-webvpn-gateway/actions/workflows/test.yml)

把只能经**合肥工业大学 WebVPN** 访问的 OpenAI 兼容模型服务，变成你电脑上的本地地址（默认 `http://127.0.0.1:18787/v1`）。

**零前置依赖**：不需要装 Node.js、Python 或 Git，不用开黑框命令行，不用手动改 JSON。  
任何支持「自定义 OpenAI 兼容提供商」的客户端（Chatbox、Cherry Studio、LobeChat、Open WebUI、VS Code 插件等）都能直接用。

> 本仓库不包含任何账号、密码、Cookie、API Key 或校内地址。你只使用自己的 HFUT 账号和已获授权的校内服务。

---

## Windows 三步上手（推荐）

### 第 1 步：下载并安装

1. 前往本仓库右侧 **Releases** 页面，下载最新的 **`HFUT-WebVPN-Gateway-Setup-x64.exe`**；
2. 双击安装（用户级安装，**不需要管理员权限**，默认勾选桌面快捷方式与开机自启动）。

> [!NOTE]
> 安装包没有购买商业代码签名证书。如果 Windows Defender SmartScreen 弹出「Windows 已保护你的电脑」，点击**「更多信息」→「仍要运行」**即可。

### 第 2 步：在图形界面填写三项

安装完成后会自动常驻右下角系统托盘，并弹出独立设置窗口：

1. **校内模型服务 Base URL**：填写平台提供的 OpenAI 兼容地址（通常以 `/v1` 结尾）。  
   例如：合肥工业大学 AI4S 平台在「模型服务 → API 与模型接入」页面可以看到它。
2. **上游 API Key**：在 AI4S 平台「模型服务 → **API 密钥**」页面复制一个密钥填进去。  
   平台现在的模型接口会校验这个 Key；不填会返回 401「缺少 API Key」。这不是客户端里要填的本地 `hfut-…` Key。
3. **WebVPN 登录方式**：
   - **自动登录（推荐）**：填写你的 HFUT 学号和统一认证密码（仅保存在你的电脑上，不上传）。会话过期时会自动重登；遇到图片验证码会弹出小窗让你输入。
   - **手动粘贴 Ticket**：如果不想在本机保存密码，切换到该标签页按 3 步提示粘贴 `wengine_vpn_ticketwebvpn_hfut_edu_cn` 即可。

点击**「保存并连接」**，看到绿色「运行中 · 已登录」和模型列表就成功了。

### 第 3 步：复制到你的 AI 客户端

在设置页面点击**「一键复制 Base URL 和 API Key」**，还可以先点**「测试对话」**当场验证连通性。

然后在任意支持 OpenAI API 的客户端里选「自定义提供商 / OpenAI 兼容」：

| 填写项 | 填入内容 |
|---|---|
| Base URL / API 地址 | 控制台显示的 `http://127.0.0.1:18787/v1`（如端口被占用会自动顺延） |
| API Key | 控制台显示的 `hfut-…`（安装后自动随机生成） |
| Model / 模型 | 点击控制台上的模型标签即可复制模型名，或让客户端自动拉取 |

如果客户端需要选协议，选 **OpenAI Chat Completions**（`openai-completions`）。

> DeepSeek Harness（DSH）的 `hfut` provider 也必须写 `api: openai-completions`（`$HOME/.dsh/profiles/desktop/cordis.patch.yml`）。
> 校内平台的 `/v1/responses` 流同样会被 WebVPN 截断，用 `openai-responses` 会报 `malformed server-sent event JSON`。

---

## 日常使用说明

- **关闭窗口不会停止网关**：网关会继续在右下角系统托盘运行。
- **双击桌面图标或托盘图标**：随时重新打开设置界面（不会启动多个重复进程）。
- **托盘右键菜单**：打开控制台 / 复制 Base URL / 复制 API Key / 复制两者 / 重新登录 WebVPN / **开机自启动**（一键勾选开关） / 打开数据目录 / 重启网关 / 退出（停止网关）。
- **升级与卸载**：
  - 你的配置和登录态保存在 `%LOCALAPPDATA%\HFUT-WebVPN-Gateway`，下载新版 `Setup.exe` 覆盖安装**不会丢失配置**。
  - 在 Windows「应用和功能」里标准卸载时，会询问是否顺带删除本地配置（默认保留）。
- **端口自适应**：默认 `18787`，若被其他程序占用会自动尝试下一个空闲端口，控制台和托盘菜单会自动显示实际端口。

---

## 常见问题

**Q：会弹黑框窗口吗？**  
不会。安装版使用原生 Windows 托盘程序静默守护后台进程。

**Q：API Key 要我自己申请吗？**  
有两个：
- 控制台里显示、填进你 AI 客户端的 `hfut-…` 是安装后自动生成的本地鉴权密钥，不用申请；
- **上游 API Key** 需要你到 AI4S 平台「模型服务 → API 密钥」页面复制或新建一个，填在安装向导「第 2 步 上游 API Key」。现在不填的话 AI4S 的模型接口会返回 401「缺少 API Key」。

**Q：自动登录弹出验证码怎么办？**  
直接看着小窗里的图片输入验证码回车即可。验证码弹窗置顶显示，120 秒未输入会自动取消。

**Q：客户端提示连接失败 / `Connection refused`？**  
确认右下角托盘里有蓝色 **H** 图标；如果之前手动退出了，双击桌面快捷方式重新启动即可。另外确认客户端里的端口与控制台显示的端口一致。

**Q：账号启用了短信/动态口令等额外验证？**  
自动登录可能无法完成，可在设置页切到「手动粘贴 Ticket」标签页粘贴浏览器登录后的 `wengine_vpn_ticketwebvpn_hfut_edu_cn`。

---

## 工作原理

```
你的客户端 ──OpenAI API──► http://127.0.0.1:<端口>/v1   （仅监听本机回环地址）
                              │
                              │  自动将校内地址改写为
                              │  https://webvpn.hfut.edu.cn/https/<token>/…
                              │  并携带 wengine ticket cookie
                              ▼
                       webvpn.hfut.edu.cn ──► 校内模型服务
```

- **零第三方 npm 依赖**：核心网关与控制台页面全部使用 Node.js 内置模块与原生 HTML/JS。
- **本机安全隔离**：仅监听 `127.0.0.1`；`/v1/*` 严格校验 `localApiKey`；控制台管理接口使用独立临时 `uiToken` 与 `Host`/`Origin` 回环校验；管理接口不回显密码明文。
- **Windows 凭据加密**：`config.json` 中的 WebVPN 密码与上游 API Key 使用当前 Windows 用户的 DPAPI 加密保存（`dpapi:…`），旧版明文配置加载时自动迁移。只有同一台电脑、同一个 Windows 用户能解密；macOS/Linux 源码模式仍为普通本地配置文件。
- **多上游聚合与 SSE 兼容桥接**：支持配置多个校内上游，`/v1/models` 自动聚合。由于 HFUT WebVPN 会在约 2 秒后截断上游 SSE（没有 `finish_reason` / `[DONE]`，有时截在半个 JSON 上），`/v1/chat/completions` 的 `stream:true` 请求会先由网关非流式拉完，再在本地合成标准 SSE（含 `reasoning_content`、`content`、`tool_calls`、`usage` 与 `[DONE]`）；代价是首个内容块要等整次生成完成。
- **会话保温与自动重登**：每 4 分钟检查 `/user/info`；会话过期时自动用本机已装 Edge/Chrome 无头模式完成 CAS 登录并重试当前请求。

---

<details>
<summary><strong>开发者与源码模式说明（点击展开）</strong></summary>

### 从源码运行（Windows / macOS / Linux）

需要 **Node.js 22 或更高版本**，无第三方 npm 依赖。

```powershell
git clone https://github.com/darklight325cell/hfut-webvpn-gateway.git
cd hfut-webvpn-gateway
node gateway.mjs serve --auto-init
```

在源码模式下，配置和数据默认读写仓库根目录（`config.json`、`session.json`、`runtime.json`、`logs/`，均已在 `.gitignore` 中忽略）。

也可以继续使用原有脚本：

- `start.cmd`：命令行交互向导 + 启动网关；
- `start-tray.cmd`：PowerShell 版托盘保活；
- `update-ticket.cmd`：手动更新 WebVPN ticket。

常用 CLI 命令：

```powershell
node gateway.mjs init                  # 生成 config.json
node gateway.mjs serve [--auto-init]   # 启动网关（--auto-init 首次自动生成配置）
node gateway.mjs status                # 查看会话与配置状态
node gateway.mjs probe                 # 探测上游 /v1/models
node gateway.mjs ticket                # 交互式更新 ticket（运行中会热更新）
node gateway.mjs relogin               # 立即触发自动 CAS 登录
```

### 在本机自行构建 Windows 安装包

需要 Windows PowerShell + Node.js 22+ + Windows 自带 `.NET Framework 4.x csc.exe`；若要直接生成 `Setup.exe`，需安装 Inno Setup 6。

```powershell
# 仅构建 dist/app/ 可运行目录（免装 Inno Setup）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-windows.ps1 -UseLocalNode -SkipInstaller

# 完整构建 Setup.exe（需要 Inno Setup 6）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-windows.ps1
```

推送 `v*` 标签（例如 `git tag v0.5.0 && git push origin v0.5.0`）或在 GitHub Actions 手动运行 `release` 工作流，会自动跑测试、构建 `HFUT-WebVPN-Gateway-Setup-x64.exe` 与 `SHA256SUMS.txt` 并发布到 Releases。

### 可选：验证码自动识别（默认关闭）

默认情况下验证码由置顶小窗人工输入，不加载任何 Python 依赖。如需开启 ddddocr 自动识别：

1. 从 Release 下载可选组件 [hfut-ocr-win-x64.zip](https://github.com/darklight325cell/hfut-webvpn-gateway/releases/download/v1.4.0/hfut-ocr-win-x64.zip)，解压到**数据目录**（安装版为 `%LOCALAPPDATA%\HFUT-WebVPN-Gateway\vendor\`）或仓库根目录 `vendor/`；  
   若本机已有 Python 3，也可执行 `python -m pip install --target vendor/ocr-lib ddddocr`。
2. 在控制台「修改配置 → 第 2 步」勾选「启用可选 ddddocr 自动识别验证码」，或在 `config.json` 中设置 `"autoCaptcha": true` 后保存。

### 运行自动测试

```powershell
node test/gateway.test.mjs
```

### 目录结构

| 路径 | 说明 |
|---|---|
| `gateway.mjs` | 网关主体、热更新、管理接口与 CLI |
| `ui.mjs` / `ui/index.html` | 零依赖内置 Web 控制台与回环安全校验 |
| `launcher/TrayApp.cs` | 原生 C# 5 托盘启动器、单实例锁、开机自启与验证码弹窗 |
| `cas-login.mjs` | 无头 Edge/Chrome 自动 CAS 登录 |
| `captcha-ocr.mjs` | 可选 ddddocr 自动识别（默认关闭） |
| `scripts/make-icon.ps1` | 生成多尺寸应用图标 `dist/app.ico` |
| `scripts/build-windows.ps1` | Windows 打包脚本 |
| `installer/setup.iss` | Inno Setup 6 安装包脚本（免管理员、内置简体中文文案） |
| `.github/workflows/release.yml` | GitHub Actions 自动构建与发布 `Setup.exe` |
| `test/gateway.test.mjs` | 零依赖自动测试 |

</details>

## 致谢与许可

实现参考了 [lcandy2/webvpn-converter](https://github.com/lcandy2/webvpn-converter) 的地址改写方案与 [cjq99419/dsh-zju-webvpn](https://github.com/cjq99419/dsh-zju-webvpn) 的 wengine 接入思路。

[MIT License](LICENSE)
