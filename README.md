# HFUT WebVPN 本地模型网关

[![test](https://github.com/darklight325cell/hfut-webvpn-gateway/actions/workflows/test.yml/badge.svg)](https://github.com/darklight325cell/hfut-webvpn-gateway/actions/workflows/test.yml)

把只能经**合肥工业大学 WebVPN** 访问的 OpenAI 兼容模型服务，变成你电脑上的一个本地地址：

```
http://127.0.0.1:18787/v1
```

它只监听本机，任何支持「自定义 OpenAI 兼容提供商」的软件（Chatbox、Cherry Studio、LobeChat、Open WebUI、VS Code 插件、DeepSeek Harness 等）都能直接接。**不需要装 DSH 插件。**

> 这个仓库不含任何账号、密码、Cookie、API Key 或校内地址。你只使用自己的 HFUT 账号和已获授权的校内服务。

---

## 适合谁

- 有 HFUT WebVPN 账号的师生；
- 有一个**校内模型服务**的 OpenAI 兼容地址（一般以 `/v1` 结尾，支持 `/models` 和 `/chat/completions`）；
- 想把这个服务接进自己常用的 AI 客户端，但不想折腾命令行。

## 三步上手（Windows）

### 第 1 步：安装 Node.js

打开 <https://nodejs.org/zh-cn>，下载 **LTS（长期支持版）** 的 Windows 安装包，双击安装，一路点「下一步」即可。需要 Node.js **22 或更高版本**。

### 第 2 步：下载本仓库

点页面右上角绿色的 **Code → Download ZIP**，解压到一个普通文件夹（例如 `D:\hfut-webvpn-gateway`）。

也可以：

```powershell
git clone https://github.com/darklight325cell/hfut-webvpn-gateway.git
```

> 一定要先解压再运行，不要在压缩包预览窗口里直接点。

### 第 3 步：双击 `start.cmd`

按窗口里的中文提示走就行：

1. **填校内模型服务的 Base URL**（不是 WebVPN 网址，也不是本项目的地址）。
   你的校内模型平台的「API 接入」页面一般会写「OpenAI 兼容 Base URL」，形如 `http://…/v1`。
   合肥工业大学 AI4S 科研一体化平台在「模型服务 → API 与模型接入」页面能看到它。
2. **WebVPN 学号、密码**：第一次配置时由你自己输入（密码不回显），用来在会话过期时自动 CAS 登录。
   验证码默认弹窗让你输入；如果额外安装了可选 OCR 组件并开启 `autoCaptcha`，则会自动识别。学号密码可以留空跳过，之后按提示手动贴 ticket。
3. 接下来程序会自动 CAS 登录并列出模型，完成首次配置。
4. 如果跳过了自动登录：浏览器打开 <https://webvpn.hfut.edu.cn> 并登录（统一认证）。
   然后按 **F12 → Application（应用）→ Cookies → https://webvpn.hfut.edu.cn → `wengine_vpn_ticketwebvpn_hfut_edu_cn` → 复制 Value**，
   粘贴回窗口回车。窗口不会显示你粘贴的内容。

看到下面这样就成功了：

```
==============================================
  网关已启动 ✓
  Base URL : http://127.0.0.1:18787/v1
  API Key  : hfut-……（每次安装随机生成）
  模型     : ……（自动从上游发现）
==============================================
```

**这个窗口要保持打开**；关掉窗口，网关就停了。

## API Key 说明

| 名字 | 哪里来 | 用在哪 |
|---|---|---|
| `localApiKey` | 向导**自动生成**（`hfut-…`），不问你 | **Harness 模型配置里填的 API Key**，与平时填内网提供商一样，用来访问本机 `127.0.0.1:18787` |

**向导不再问任何 API Key。** 你在 Harness 模型配置里填的 API Key，就是这里的 `localApiKey`（向导会在最后打印、也可从 `config.json` 或托盘菜单复制）。
只有上游确实要额外 key 时，才需要手工在 `config.json` 的 `upstreams[].apiKey` 填（经 WebVPN 访问通常不需要）。

## 在客户端里怎么填

任意支持 OpenAI API 的客户端里选「自定义提供商 / OpenAI 兼容」：

| 填什么 | 填什么值 |
|---|---|
| Base URL / API 地址 | 向导/托盘显示的 `http://127.0.0.1:<实际端口>/v1`，默认 `18787` |
| API Key | 向导显示的 `hfut-…`，也就是 `config.json` 里的 `localApiKey` |
| Model / 模型 | 向导列出的模型名，或让客户端从 `/models` 拉取 |

如果客户端要求选择 API 协议，选 **OpenAI Chat Completions**（openai-completions）。

想先验证一下？新开一个 PowerShell 窗口：

```powershell
$cfg = Get-Content "D:\hfut-webvpn-gateway\config.json" -Raw | ConvertFrom-Json
curl.exe -sS "http://127.0.0.1:18787/v1/models" -H "Authorization: Bearer $($cfg.localApiKey)"
```

返回的 `data` 里就是可用模型。也可以直接调用一次聊天：

```powershell
curl.exe -sS "http://127.0.0.1:18787/v1/chat/completions" `
  -H "Authorization: Bearer $($cfg.localApiKey)" `
  -H "Content-Type: application/json" `
  -d '{"model":"<上面列表里的模型名>","messages":[{"role":"user","content":"你好"}]}'
```

## 之后每次使用

- 双击 **`start.cmd`** 即可（会记住上次配置和登录态）。
- 想要「托盘 UI + 保活」：双击 **`start-tray.cmd`**（或登录自启的计划任务），系统托盘出现小图标。右键菜单可以复制 Base URL/API Key、打开配置、重新登录、重启网关、退出。
  托盘每 4 秒看一次网关；发现 node 进程退出会自动重启。
- WebVPN 会话过期了：如果配置了账号密码，会自动开无头浏览器填账号密码（验证码默认弹窗人工输入；开启可选的 `autoCaptcha` 后自动识别），登录成功后**自动重试刚才的请求**。没有配置账号密码时，双击 **`update-ticket.cmd`** 手动贴 ticket。
- 想看配置或换模型/换上游：编辑 `config.json`；改完重启（重启托盘/任务，或在托盘菜单点「重启网关」）。

> ⚠️ `start.cmd` 和 `start-tray.cmd` 二选一即可。已经开了 `start.cmd` 的网关窗口时再开托盘，会再起一个网关（端口自适应会选下一个端口）。

### 后台常驻（可选）

仓库里的 `tray.ps1` 是给 Windows「任务计划程序」用的托盘保活脚本，`run-gateway.ps1` 是无托盘的纯后台脚本。
例如：新建一个「登录时」任务，操作为

```text
powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "D:\hfut-webvpn-gateway\tray.ps1"
```

---

## 端口自适应

网关默认监听 `127.0.0.1:18787`。如果配置的端口被别的程序占了，会**自动尝试下一个端口**（最多往后找 19 个），并把真实端口写进 `runtime.json`；向导和托盘都会显示实际地址。

如果换了端口而你的客户端还在用旧端口，请在托盘菜单点「复制 Base URL 和 API Key」重新复制。

## 自动 CAS 登录怎么用

`config.json` 的 `webvpn` 里填：

```json
"username": "你的学号",
"password": "你的 WebVPN 密码",
"autoLogin": true,
"autoCaptcha": false
```

工作原理：

- 心跳每 4 分钟访问一次 `/user/info`；
- 发现会话过期（或者任意请求被 302 到 `/login`），用本机已装的 Edge/Chrome 开一个**无头窗口**打开统一认证页面；
- 自动填学号、密码；页面要求图片验证码时，默认弹出一个 Windows 小窗让你输入；若开启了可选的 `autoCaptcha`，则用 ddddocr 自动识别（失败再回退弹窗）；
- 登录成功后自动取回新的 wengine ticket，重试刚才的请求，并继续心跳。

边界与安全：

- 验证码自动识别是**可选组件，默认关闭**：默认不会加载 ddddocr、不会 pip install，主仓库也不带那 350 MB 的 Python 依赖。开启方法和可选包见下一节。
- 学号/密码以明文存在本机 `config.json` 里（已在 `.gitignore`，不会上传）；不想保存就不填，继续手动贴 ticket。
- 如果账号还要求额外的短信/动态口令等，程序会在托盘提示登录失败；此时请手动在浏览器登录后 `update-ticket.cmd`。

### 可选：验证码自动识别（默认关闭）

默认情况下验证码是 Windows 弹窗人工输入。想改成 ddddocr 自动识别，才需要装 OCR 组件：

1. 从 Release 下载可选 OCR 运行时（约 165 MB）：[hfut-ocr-win-x64.zip](https://github.com/darklight325cell/hfut-webvpn-gateway/releases/download/v1.4.0/hfut-ocr-win-x64.zip)。
   解压到本仓库根目录，得到 `vendor/python-embed/` 和 `vendor/ocr-lib/`（Windows x64 自带 Python 3.12 + ddddocr，不需要系统 Python）。
   如果本机已有 Python 3，也可以不下载：`python -m pip install --target vendor/ocr-lib ddddocr`（这时用系统 Python）。
2. 在 `config.json` 的 `webvpn` 里加 `"autoCaptcha": true`。
3. 保存后，在托盘里点「重启网关」。之后自动 CAS 登录才会自动识别验证码；识别失败仍会弹窗让你输入。

不装 OCR 组件、`autoCaptcha` 保持 `false` 时，一切照常工作，只是验证码要你手输一次。

## 它到底做了什么

```
你的客户端 ──OpenAI API──► http://127.0.0.1:<端口>/v1   （只监听本机）
                              │
                              │  自动把真实的校内地址改写成
                              │  https://webvpn.hfut.edu.cn/https/<token>/…
                              │  并带上登录后的 wengine ticket cookie
                              ▼
                       webvpn.hfut.edu.cn ──► 校内模型服务
```

- **多上游 / 模型聚合**：可以配置多个校内上游；`/v1/models` 聚合它们的模型；`/v1/chat/completions` 等按 `model` 找到对应上游转发。
- **WebVPN 地址改写**：使用网瑞达 wengine 的 AES-128-CFB 方案（默认 key/iv `wrdvpnisthebest!`，HFUT 实测有效）。
- **会话保温**：每 4 分钟请求一次 `/user/info`；若返回 302 到 `/login`，标记会话过期。支持自动 CAS 登录后重试，详见上一节。
- **SSE 流式**：逐块透传，支持思考模型。首字节 120 秒、静默 120 秒超时。
- **安全**：只监听 `127.0.0.1`；每个 `/v1/*` 请求都要带本地 `localApiKey`；不保存 HFUT 密码（除非你自己填了自动登录）。

### 文件说明

| 文件 | 作用 |
|---|---|
| `start.cmd` | 小白入口：双击，自动走向导并启动（控制台） |
| `start-tray.cmd` | 双击启动 Windows 托盘 UI 保活 |
| `update-ticket.cmd` | 双击手动更新 WebVPN ticket（正在运行的网关会热更新） |
| `wizard.mjs` | 上面的向导（首次填上游 / 账号密码 / 粘 ticket / 打印配置） |
| `gateway.mjs` | 网关主体 + 命令行：`init` `ticket` `serve` `status` `probe` `relogin` |
| `cas-login.mjs` | 自动 CAS 登录：无头浏览器填表 + 验证码回调 |
| `captcha-ocr.mjs` | 可选的 ddddocr 自动识别验证码（默认不启用） |
| Release `hfut-ocr-win-x64.zip` | 可选 OCR 组件（约 165 MB，不在主仓库；解压成 `vendor/`） |
| `tray.ps1` / `captcha-prompt.ps1` | Windows 托盘保活 UI、验证码弹窗 |
| `config.example.json` | `config.json` 的示例结构 |
| `test/gateway.test.mjs` | 零依赖自动测试 |
| `run-gateway.ps1` | 纯后台计划任务的启动脚本（无托盘） |

运行时会在目录里生成 **`config.json`**、**`session.json`**、**`runtime.json`**，还有 `logs/`。它们都在 `.gitignore` 里，**千万别人工提交**：

- `config.json`：你的 `localApiKey`、上游地址、上游 API Key、自动登录账号密码；
- `session.json`：WebVPN ticket；
- `runtime.json`：本次实际监听的端口和 PID。

## 进阶：配置 `config.json`

最小一份可行的 `config.json`：

```json
{
  "listen": { "host": "127.0.0.1", "port": 18787 },
  "localApiKey": "hfut-<随便一串随机字符>",
  "webvpn": {
    "baseUrl": "https://webvpn.hfut.edu.cn",
    "cookieName": "wengine_vpn_ticketwebvpn_hfut_edu_cn",
    "keepAliveMs": 240000
  },
  "upstreams": [
    { "id": "campus", "name": "校内模型", "baseUrl": "http://<校内服务器>/v1", "apiKey": "" }
  ]
}
```

- 不写 `models` 时：网关会请求上游的 `/v1/models` 自动发现，并把结果暴露在自己的 `/v1/models`。
- 想给模型改个短名字 / 重名时：在 `upstreams[].models` 里写 `{ "id": "上游的模型 id", "alias": "给客户端看的名" }`。
- 上游的 key 可以用 `"apiKey": "…"`，也可以用 `"apiKeyEnv": "环境变量名"`。
- `"via": "direct"` 可以跳过 WebVPN，直接连上游（默认是 `webvpn`）。
- `listen.host` 只允许回环地址；不要改成 0.0.0.0。
- 自动登录：在 `webvpn` 里加 `"username"`、`"password"`，并保持 `"autoLogin": true`（默认开）。

更多命令：

```powershell
node gateway.mjs status   # 看会话/配置
node gateway.mjs probe    # 用当前 ticket 探测上游 /v1/models
node gateway.mjs ticket   # 手动更新 ticket（交互式粘贴）
node gateway.mjs relogin  # 用 config 里的账号密码立刻自动 CAS 登录
node gateway.mjs serve    # 只启动网关（不走向导）
node gateway.mjs init     # 重新生成配置文件（已有配置时不会覆盖）
```

内部接口（都要 `Authorization: Bearer <localApiKey>`）：

- `GET /__gateway/status`：会话状态、自动登录状态、模型、端口等；
- `POST /__gateway/relogin`：立即自动 CAS 登录（托盘菜单用的）；
- `POST /__gateway/ticket`：JSON `{"ticket":"…"}`，校验并热更新 ticket。

## 常见问题

**打不开 / Connection refused**
网关窗口还在吗？要先双击 `start.cmd` 并看到「网关已启动」，或者托盘正在运行。端口被占用时网关会自动换端口，看窗口/托盘显示的实际地址。

**`webvpn_not_signed_in` 或 `webvpn_session_expired`**
ticket 没了或过期了：配置了账号密码会自动 CAS 登录（验证码默认弹窗；开启 `autoCaptcha` 后自动识别）；否则浏览器重新登录 WebVPN → 双击 `update-ticket.cmd` → 粘贴新值。

**`unknown_model`**
模型名要用向导列出的 / `/v1/models` 返回的名字；先调一次 `/v1/models`。

**上游 /v1/models 列表为空**
有些平台不按标准格式返回模型列表。在 `config.json` 的 `upstreams[].models` 里手工写模型 `id`，再重启。

**向导会问我 API Key 吗？**
不会。 Harness 模型配置里填的 API Key = 网关自动生成的 `localApiKey`；上游若需要 key，在 `config.json` 的 `upstreams[].apiKey` 里补。

**这是 DSH 插件吗？**
不是。它就是独立的本地 HTTP 服务，任何 OpenAI 兼容客户端都能接。

## 开发与测试

网关本体零第三方依赖，只有 Node.js 内置模块；自动登录使用本机已装的 Edge/Chrome（无头模式）。验证码 OCR 是可选组件（Release 的 `hfut-ocr-win-x64.zip`，解压到 `vendor/` 并在 config 里 `autoCaptcha: true`），默认不下载、不启用。

```powershell
node test/gateway.test.mjs
```

测试覆盖：wengine 地址加密（用真实 HFUT CAS 地址校验 token）、模型聚合与 alias、路由改写、只带上游 key、SSE 透传、ticket 过期识别、心跳、换 ticket 恢复、端口被占用时自动换端口。

实现参考了 [lcandy2/webvpn-converter](https://github.com/lcandy2/webvpn-converter) 的地址改写方案与 [cjq99419/dsh-zju-webvpn](https://github.com/cjq99419/dsh-zju-webvpn) 的 wengine 接入思路。

## 许可

MIT
