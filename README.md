# HFUT WebVPN 本地模型网关

[![test](https://github.com/darklight325cell/hfut-webvpn-gateway/actions/workflows/test.yml/badge.svg)](https://github.com/darklight325cell/hfut-webvpn-gateway/actions/workflows/test.yml)

把只能经**合肥工业大学 WebVPN** 访问的 OpenAI 兼容模型服务，变成你电脑上的一个本地地址：

```
http://127.0.0.1:18787/v1
```

它只在本机监听，任何支持「自定义 OpenAI 兼容提供商」的软件（Chatbox、Cherry Studio、LobeChat、Open WebUI、VS Code 插件、DeepSeek Harness 等）都能直接接。**不需要装 DSH 插件。**

> 这个仓库不含任何账号、密码、Cookie、API Key 或校内地址。你只使用自己的 HFUT 账号和已获授权的校内服务；本项目不绕过登录或验证码。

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
2. **填该服务的 API Key**（如果页面给了；没有就直接回车）。
3. 在浏览器打开 <https://webvpn.hfut.edu.cn> 并登录（统一认证）。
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

## 在客户端里怎么填

任意支持 OpenAI API 的客户端里选「自定义提供商 / OpenAI 兼容」：

| 填什么 | 填什么值 |
|---|---|
| Base URL / API 地址 | `http://127.0.0.1:18787/v1` |
| API Key | 向导显示的 `hfut-…`；也可以在 `config.json` 的 `localApiKey` 找到 |
| Model / 模型 | 向导列出的模型名，或让客户端从 `/models` 拉取 |

如果客户端要求选择 API 协议，选 **OpenAI Chat Completions**（openai-completions）。

想先验证一下？新开一个 PowerShell 窗口：

```powershell
$cfg = Get-Content "D:\hfut-webvpn-gateway\config.json" -Raw | ConvertFrom-Json
curl.exe -sS "http://127.0.0.1:18787/v1/models" -H "Authorization: Bearer $($cfg.localApiKey)"
```

返回的 `data` 里就是可用模型。

也可以直接调用一次聊天：

```powershell
curl.exe -sS "http://127.0.0.1:18787/v1/chat/completions" `
  -H "Authorization: Bearer $($cfg.localApiKey)" `
  -H "Content-Type: application/json" `
  -d '{"model":"<上面列表里的模型名>","messages":[{"role":"user","content":"你好"}]}'
```

## 之后每次使用

- 双击 **`start.cmd`** 即可（会记住上次配置和登录态）。
- WebVPN 会话过期了（客户端报 `webvpn_session_expired`）：
  在浏览器重新登录 WebVPN → 双击 **`update-ticket.cmd`** → 粘贴新的 ticket 值。
  正在运行的网关会自动热更新，不用重启。
- 想看配置或换模型/换上游：编辑 `config.json`；改完关掉启动窗口再双击 `start.cmd`。

### 想把它放到后台常驻（可选）

仓库里的 `run-gateway.ps1` 是给 Windows「任务计划程序」用的启动脚本：新建一个「登录时」任务，操作为
`powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "D:\hfut-webvpn-gateway\run-gateway.ps1"`。
不想折腾就忽略这一节，开着窗口完全够用。

---

## 它到底做了什么

```
你的客户端 ──OpenAI API──► http://127.0.0.1:18787/v1   （只监听本机）
                              │
                              │  自动把真实的校内地址改写成
                              │  https://webvpn.hfut.edu.cn/https/<token>/…
                              │  并带上登录后的 wengine ticket cookie
                              ▼
                       webvpn.hfut.edu.cn ──► 校内模型服务
```

- **多上游 / 模型聚合**：可以配置多个校内上游；`/v1/models` 聚合它们的模型；`/v1/chat/completions` 等按 `model` 找到对应上游转发。
- **WebVPN 地址改写**：使用网瑞达 wengine 的 AES-128-CFB 方案（默认 key/iv `wrdvpnisthebest!`，HFUT 实测有效）。
- **会话保温**：每 4 分钟请求一次 `/user/info`；若返回 302 到 `/login`，标记会话过期并告诉客户端。
- **SSE 流式**：逐块透传，支持思考模型。首字节 120 秒、静默 120 秒超时。
- **安全**：只监听 `127.0.0.1`；每个 `/v1/*` 请求都要带本地 `localApiKey`；不保存 HFUT 密码。

### 文件说明

| 文件 | 作用 |
|---|---|
| `start.cmd` | 小白入口：双击，自动走向导并启动 |
| `update-ticket.cmd` | 双击更新 WebVPN ticket（正在运行的网关会热更新） |
| `wizard.mjs` | 上面的向导（首次填上游 / 粘 ticket / 打印配置） |
| `gateway.mjs` | 网关主体 + 命令行：`init` `ticket` `serve` `status` `probe` |
| `config.example.json` | `config.json` 的示例结构 |
| `test/gateway.test.mjs` | 零依赖自动测试 |
| `run-gateway.ps1` | 后台计划任务的启动脚本 |

运行时会在目录里生成 **`config.json`** 和 **`session.json`**，还有 `logs/`。它们都在 `.gitignore` 里，**千万别人工提交**：

- `config.json`：你的 `localApiKey`、上游地址、上游 API Key；
- `session.json`：WebVPN ticket。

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

更多命令：

```powershell
node gateway.mjs status   # 看会话/配置
node gateway.mjs probe    # 用当前 ticket 探测上游 /v1/models
node gateway.mjs ticket   # 更新 ticket（交互式粘贴）
node gateway.mjs serve    # 只启动网关（不走向导）
node gateway.mjs init     # 重新生成配置文件（已有配置时不会覆盖）
```

## 常见问题

**打不开 / Connection refused**
网关窗口还在吗？要先双击 `start.cmd` 并看到「网关已启动」。

**`webvpn_not_signed_in` 或 `webvpn_session_expired`**
ticket 没了或过期了：浏览器重新登录 WebVPN → 双击 `update-ticket.cmd` → 粘贴新值。

**`unknown_model`**
模型名要用向导列出的 / `/v1/models` 返回的名字；先调一次 `/v1/models`。

**上游 /v1/models 列表为空**
有些平台不按标准格式返回模型列表。在 `config.json` 的 `upstreams[].models` 里手工写模型 `id`，再重启。

**没有 API Key 可以吗？**
上游或者本网关都可以留空试试（向导里直接回车）。别人能调用本网关的关键是 `localApiKey`，向导会给你随机生成。

**这是 DSH 插件吗？**
不是。它就是独立的本地 HTTP 服务，任何 OpenAI 兼容客户端都能接。

## 开发与测试

零第三方依赖，只有 Node.js 内置模块。

```powershell
node test/gateway.test.mjs
```

测试覆盖：wengine 地址加密（用真实 HFUT CAS 地址校验 token）、模型聚合与 alias、路由改写、只带上游 key、SSE 透传、ticket 过期识别、心跳、换 ticket 恢复。

实现参考了 [lcandy2/webvpn-converter](https://github.com/lcandy2/webvpn-converter) 的地址改写方案与 [cjq99419/dsh-zju-webvpn](https://github.com/cjq99419/dsh-zju-webvpn) 的 wengine 接入思路。

## 许可

MIT
