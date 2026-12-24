#!/usr/bin/env node
/**
 * 小白向导：第一次运行问两个问题，之后直接启动网关。
 *   node wizard.mjs
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { createGateway, DEFAULT_COOKIE_NAME, DEFAULT_WEBVPN_BASE } from './gateway.mjs'
import { protectConfigSecrets, revealConfigSecrets } from './secret-store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = process.env.HFUT_GATEWAY_CONFIG || join(HERE, 'config.json')
const STATE_DIR = dirname(CONFIG_PATH)
const PORT = 18787

function banner() {
  console.log('')
  console.log('==============================================')
  console.log('  HFUT WebVPN 本地模型网关 · 小白向导')
  console.log('==============================================')
}

function fail(message) {
  console.error(`\n[错误] ${message}`)
  process.exitCode = 1
}

function makeConfig() {
  return {
    listen: { host: '127.0.0.1', port: PORT },
    localApiKey: `hfut-${randomBytes(24).toString('hex')}`,
    webvpn: {
      baseUrl: DEFAULT_WEBVPN_BASE,
      cookieName: DEFAULT_COOKIE_NAME,
      keepAliveMs: 240000,
      firstByteMs: 120000,
      streamIdleMs: 120000,
    },
    upstreams: [],
  }
}

function saveConfig(config) {
  writeFileSync(CONFIG_PATH, JSON.stringify(protectConfigSecrets(config), null, 2) + '\n', { mode: 0o600 })
  console.log(`已保存配置：${CONFIG_PATH}`)
}

function loadOrCreateConfig() {
  if (existsSync(CONFIG_PATH)) {
    try {
      return revealConfigSecrets(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')))
    } catch (error) {
      throw new Error(`读取配置失败（JSON 格式错误或 Windows DPAPI 解密失败）：${CONFIG_PATH}：${error instanceof Error ? error.message : error}`)
    }
  }
  console.log('第一次使用：会生成 config.json（里面只存随机生成的本地 API Key，不存你的 HFUT 密码）。')
  const config = makeConfig()
  saveConfig(config)
  return config
}

function validHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

async function askCredentials(rl, config) {
  if (!config.webvpn) config.webvpn = {}
  if (config.webvpn.username) return
  console.log('')
  console.log('保存 WebVPN 学号和密码后，会话过期时程序会自动 CAS 登录。')
  console.log('（验证码默认弹窗让你输入；想自动识别可在 config 里设 webvpn.autoCaptcha=true，可选组件见 README。不填则以后只需手动贴 ticket。）')
  console.log('（账号密码只保存在本机 config.json 里，该文件已在 .gitignore 中，不会上传。）')
  const username = (await rl.question('WebVPN 学号（直接回车 = 不保存，跳过自动登录）：')).trim()
  if (!username) return
  config.webvpn.username = username
  config.webvpn.autoLogin = true
  saveConfig(config)
}

async function askUpstream(rl, config) {
  console.log('')
  console.log('第 1 步：填校内模型服务的地址。它必须兼容 OpenAI，一般以 /v1 结尾。')
  console.log('（合肥工业大学 AI4S 平台：模型服务 → API 与模型接入 页面会显示「OpenAI 兼容 Base URL」。）')
  console.log('（例如：http://你的校内服务器/v1 —— 不是学校 WebVPN 的网址。）')
  let baseUrl = ''
  while (!validHttpUrl(baseUrl)) {
    baseUrl = (await rl.question('校内模型服务 Base URL：')).trim().replace(/\/+$/, '')
    if (!validHttpUrl(baseUrl)) console.log('地址看起来不对，需要以 http:// 或 https:// 开头，再试一次。')
  }
  const name = (await rl.question('给它起个名字（直接回车 = 校内模型）：')).trim() || '校内模型'
  config.upstreams = [{
    id: 'campus',
    name,
    baseUrl,
    via: 'webvpn',
    apiKey: '',
    models: [],
  }]
  saveConfig(config)
}

async function askTicketHidden(promptText) {
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try { return (await rl.question(promptText)).trim() } finally { rl.close() }
  }
  return await new Promise((resolve) => {
    process.stdout.write(promptText)
    const stdin = process.stdin
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const finish = (result) => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stdout.write('\n')
      resolve(result)
    }
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130) }
        if (ch === '\r' || ch === '\n') { finish(value); return }
        if (ch === '\u007f' || ch === '\b') {
          if (value) { value = value.slice(0, -1); process.stdout.write('\b \b') }
        } else if (ch >= ' ') {
          value += ch
          process.stdout.write('*')
        }
      }
    }
    stdin.on('data', onData)
  })
}

async function askTicketValue(rl, promptText) {
  // TTY: read invisibly.  piped stdin: the already-open readline keeps its
  // buffered lines, so reuse it instead of creating a second interface.
  if (!process.stdin.isTTY) return (await rl.question(promptText)).trim()
  return await askTicketHidden(promptText)
}

async function ensureTicket(gateway, rl) {
  if (gateway.state.ticket) {
    process.stdout.write('正在用已保存的 WebVPN ticket 检查登录态… ')
    const beat = await gateway.heartbeat()
    if (beat.status === 'ok') {
      console.log(`有效（账号 ${gateway.state.username || '未知'}）`)
      return
    }
    console.log('已过期或暂时不可用，需要更新。')
  }

  if (gateway.config.webvpn.autoLogin && gateway.config.webvpn.username && gateway.config.webvpn.password) {
    console.log('')
    console.log('已配置自动登录：正在打开统一认证页面并尝试自动 CAS 登录…')
    const beat = await gateway.heartbeat()
    if (beat.status === 'ok') {
      console.log(`自动登录成功（账号 ${gateway.state.username || '未知'}）。`)
      return
    }
    console.log(`自动登录没有成功：${gateway.state.lastLoginError || '未知原因'}`)
    console.log('仍可手动贴 ticket：')
  }

  console.log('')
  console.log('第 2 步：拿 WebVPN ticket（浏览器已登录后可复制）')
  console.log('  1. 用浏览器打开 https://webvpn.hfut.edu.cn 并完成统一认证登录；')
  console.log('  2. 按 F12 打开开发者工具；')
  console.log('  3. 选 Application（应用）→ Cookies → https://webvpn.hfut.edu.cn；')
  console.log('  4. 找到 wengine_vpn_ticketwebvpn_hfut_edu_cn，复制它的 Value（只有一长串字符，不含名字）。')
  console.log('  （Chrome/Edge 若显示中文界面：应用 → Cookie → 对应网址。）')
  console.log('  也可以直接粘贴整段 Cookie；不会回显到屏幕上。')

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const raw = await askTicketValue(rl, '粘贴 ticket 后回车：')
    if (!raw) {
      console.log('没有输入。')
      continue
    }
    try {
      const result = await gateway.setTicket(raw)
      console.log(`ticket 已保存并通过验证（账号 ${result.username || '未知'}）。`)
      return
    } catch (error) {
      console.log(`验证失败（${attempt}/3）：${error instanceof Error ? error.message : String(error)}`)
      if (attempt < 3) console.log('请确认浏览器能正常打开 WebVPN，并且复制的是 wengine_vpn_ticketwebvpn_hfut_edu_cn 的值。')
    }
  }
  throw new Error('三次都没有通过 ticket 验证。请回到浏览器重新登录 WebVPN 后再运行本程序。')
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 22) {
    fail(`需要 Node.js 22 或更高版本，当前是 ${process.versions.node}。请到 https://nodejs.org/ 下载 LTS 版安装。`)
    return
  }

  banner()
  const config = loadOrCreateConfig()
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    if (!Array.isArray(config.upstreams) || config.upstreams.length === 0) {
      await askUpstream(rl, config)
    } else {
      console.log(`已读配置：${config.upstreams.length} 个上游 → ${config.upstreams.map((u) => u.name || u.id).join('、')}`)
    }
    await askCredentials(rl, config)
  } finally {
    if (process.stdin.isTTY) rl.close()
  }

  if (config.webvpn?.username && !config.webvpn?.password) {
    const password = await askTicketValue(rl, 'WebVPN 密码（不会显示，直接回车跳过）：')
    if (password) {
      config.webvpn.password = password.trim()
      saveConfig(config)
    }
  }

  const gateway = createGateway({ config, stateDir: STATE_DIR })
  try {
    await ensureTicket(gateway, rl)
  } finally {
    if (!process.stdin.isTTY) rl.close()
  }

  const { routes, errors } = await gateway.collectModels()
  if (routes.size > 0) console.log(`\n发现 ${routes.size} 个模型：${[...routes.keys()].join('、')}`)
  if (errors.length) {
    console.log('注意：有的上游此次没返回模型列表：')
    for (const error of errors) console.log(`  - ${error}`)
    console.log('网关仍会启动；如果接下来模型调用失败，请检查 config.json 里的 baseUrl / apiKey / ticket。')
  }
  if (routes.size === 0 && errors.length === 0) console.log('还没有可用模型。请检查 config.json 的 upstreams。')

  const { port } = await gateway.start()
  console.log('')
  console.log('==============================================')
  console.log('  网关已启动 ✓')
  console.log(`  Base URL : http://127.0.0.1:${port}/v1`)
  console.log(`  API Key  : ${config.localApiKey}`)
  console.log('  模型     : 见上面的模型列表')
  console.log('==============================================')
  console.log('在任意 OpenAI 兼容客户端里填入上面的 Base URL 和 API Key；模型选上面列表里的名字。')
  console.log('这个窗口要保持打开。想停止：按 Ctrl+C。想把 ticket 更新：双击 update-ticket.cmd。')
  console.log('')

  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    gateway.stop().then(() => process.exit(0), () => process.exit(1))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  await new Promise(() => {})
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
