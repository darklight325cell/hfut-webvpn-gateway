#!/usr/bin/env node
/**
 * HFUT WebVPN 模型聚合网关。
 *
 * 只监听回环地址：对外提供一个 OpenAI 兼容的 /v1，内部把请求改写成
 *   https://webvpn.hfut.edu.cn/{scheme}/{hex(iv)hex(AES-CFB(host))}{path}
 * 并附带 wengine 的 ticket cookie。多个校内上游会被聚合成一个模型列表。
 *
 * 命令：
 *   node gateway.mjs init
 *   node gateway.mjs ticket            # 从 stdin 读入 ticket，或交互式粘贴
 *   node gateway.mjs serve
 *   node gateway.mjs status
 */
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { createCipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { browserCasLogin } from './cas-login.mjs'
import { hasOcrFiles, recognizeCaptcha } from './captcha-ocr.mjs'
import { isAllowedLocalHost, isAllowedOrigin, loadUiHtml } from './ui.mjs'
import { hasPlaintextSecrets, protectConfigSecrets, revealConfigSecrets } from './secret-store.mjs'

export const DEFAULT_WEBVPN_BASE = 'https://webvpn.hfut.edu.cn'
export const DEFAULT_COOKIE_NAME = 'wengine_vpn_ticketwebvpn_hfut_edu_cn'
/** 网瑞达 wengine 的默认 wrdvpnKey / wrdvpnIV（HFUT 实测有效，见测试）。 */
export const DEFAULT_KEY_IV = 'wrdvpnisthebest!'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'content-encoding', 'content-length', 'set-cookie',
])

const DEFAULTS = {
  port: 18787,
  host: '127.0.0.1',
  keepAliveMs: 240_000,
  firstByteMs: 120_000,
  streamIdleMs: 120_000,
  heartbeatTimeoutMs: 20_000,
  modelsTimeoutMs: 60_000,
}

export function defaultConfigPath() {
  return process.env.HFUT_GATEWAY_CONFIG || join(dirname(fileURLToPath(import.meta.url)), 'config.json')
}

/** AES-CFB 加密主机名，返回 hex(iv) + hex(ciphertext)。 */
export function aesCfbHex(keyText, ivText, plainText) {
  const key = Buffer.from(keyText, 'utf8')
  const iv = Buffer.from(ivText, 'utf8')
  const cipher = createCipheriv(`aes-${key.length * 8}-cfb`, key, iv)
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()])
  return iv.toString('hex') + encrypted.toString('hex')
}

/** 把真实校内地址改写成 WebVPN 地址。非默认端口会写成 https-8443 这种段。 */
export function toWebvpnUrl(baseUrl, targetUrl, key = DEFAULT_KEY_IV, iv = DEFAULT_KEY_IV) {
  const target = new URL(targetUrl)
  const scheme = target.protocol.replace(':', '') + (target.port ? `-${target.port}` : '')
  return `${String(baseUrl).replace(/\/+$/, '')}/${scheme}/${aesCfbHex(key, iv, target.hostname)}${target.pathname}${target.search}`
}

export function normalizeBaseUrl(value) {
  return String(value ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/completions$/i, '')
    .replace(/\/+$/, '')
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const webvpn = input.webvpn && typeof input.webvpn === 'object' ? input.webvpn : {}
  const listen = input.listen && typeof input.listen === 'object' ? input.listen : {}
  const upstreams = Array.isArray(input.upstreams) ? input.upstreams : []
  const host = String(listen.host ?? DEFAULTS.host)
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('listen.host 只允许回环地址（127.0.0.1 / ::1 / localhost），不要把网关暴露到网络上')
  }
  const bindPort = Number(listen.port ?? DEFAULTS.port)
  if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) throw new Error('listen.port 无效')
  const localApiKey = typeof input.localApiKey === 'string' ? input.localApiKey : ''
  if (!localApiKey) throw new Error('localApiKey 不能为空：先运行 node gateway.mjs init 生成，或自己写入一个随机值')

  const normalizedUpstreams = upstreams.map((up, index) => {
    const id = String(up?.id ?? `upstream-${index + 1}`).trim()
    if (!id) throw new Error(`upstreams[${index}] 缺少 id`)
    const baseUrl = normalizeBaseUrl(up?.baseUrl)
    if (!baseUrl) throw new Error(`upstream ${id} 缺少 baseUrl`)
    try { new URL(baseUrl) } catch { throw new Error(`upstream ${id} 的 baseUrl 不是合法 URL`) }
    const models = Array.isArray(up?.models) ? up.models : []
    const via = up?.via === 'direct' ? 'direct' : 'webvpn'
    return {
      id,
      name: String(up?.name ?? id),
      baseUrl,
      via,
      apiKeyEnv: up?.apiKeyEnv ? String(up.apiKeyEnv) : '',
      apiKey: String(up?.apiKey ?? ''),
      headers: up?.headers && typeof up.headers === 'object' ? up.headers : {},
      models: models.map((m) => ({
        id: String(m?.id ?? '').trim(),
        alias: String(m?.alias ?? '').trim(),
        name: String(m?.name ?? m?.id ?? '').trim(),
        contextWindow: Number(m?.contextWindow) || 0,
        maxTokens: Number(m?.maxTokens) || 0,
        input: Array.isArray(m?.input) ? m.input.filter((x) => x === 'text' || x === 'image') : ['text'],
      })).filter((m) => m.id),
    }
  })
  const ids = new Set()
  for (const up of normalizedUpstreams) {
    if (ids.has(up.id)) throw new Error(`upstream id 重复：${up.id}`)
    ids.add(up.id)
  }
  // 旧版默认的 15 秒对学校当前的 /v1/models 响应太短（实测可达约 50 秒）；
  // 旧配置里若仍写着 15 秒，升级时自动提升到 60 秒，其它自定义值保持不变。
  const configuredModelsTimeout = Number(webvpn.modelsTimeoutMs ?? DEFAULTS.modelsTimeoutMs)
  return {
    listen: { host, port: bindPort },
    localApiKey,
    webvpn: {
      baseUrl: String(webvpn.baseUrl ?? DEFAULT_WEBVPN_BASE).replace(/\/+$/, ''),
      cookieName: String(webvpn.cookieName ?? DEFAULT_COOKIE_NAME),
      username: String(webvpn.username ?? ''),
      password: String(webvpn.password ?? ''),
      autoLogin: webvpn.autoLogin !== false,
      autoCaptcha: webvpn.autoCaptcha === true,
      keepAliveMs: Number(webvpn.keepAliveMs ?? DEFAULTS.keepAliveMs),
      firstByteMs: Number(webvpn.firstByteMs ?? DEFAULTS.firstByteMs),
      streamIdleMs: Number(webvpn.streamIdleMs ?? DEFAULTS.streamIdleMs),
      heartbeatTimeoutMs: Number(webvpn.heartbeatTimeoutMs ?? DEFAULTS.heartbeatTimeoutMs),
      modelsTimeoutMs: configuredModelsTimeout === 15_000 ? 60_000 : configuredModelsTimeout,
    },
    upstreams: normalizedUpstreams,
  }
}

function nowIso() {
  return new Date().toISOString()
}

function log(...args) {
  console.log(`[${nowIso()}]`, ...args)
}

function json(res, status, payload) {
  if (res.headersSent) return
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

function errBody(type, message) {
  return { error: { type, message } }
}

/**
 * 把非流式的 chat.completion JSON 转成标准 OpenAI chat.completion.chunk SSE。
 * 用于绕过 HFUT WebVPN 在约 2 秒后截断上游 SSE 的问题。每个 emitted 事件都是
 * 单行合法 JSON + 空行，最后一个事件是 data: [DONE]。
 */
export function buildChatSseEvents(data, includeUsage = true) {
  const events = []
  const id = String(data?.id || `chatcmpl-${Date.now()}`)
  const created = Number(data?.created) || Math.floor(Date.now() / 1000)
  const model = String(data?.model || '')
  const fingerprint = data?.system_fingerprint
  const emit = (payload) => {
    if (fingerprint && payload.system_fingerprint === undefined) payload.system_fingerprint = fingerprint
    events.push(`data: ${JSON.stringify(payload)}\n\n`)
  }
  const emitDelta = (index, delta, finishReason = null) => {
    emit({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index, delta, finish_reason: finishReason }],
    })
  }

  for (const [choicePosition, choice] of (Array.isArray(data?.choices) ? data.choices : []).entries()) {
    const index = Number.isInteger(choice?.index) ? choice.index : choicePosition
    const message = choice?.message || {}
    emitDelta(index, { role: message.role || 'assistant', content: '' })

    const reasoning = message.reasoning_content ?? message.reasoning
    if (typeof reasoning === 'string' && reasoning) {
      emitDelta(index, { reasoning_content: reasoning })
    }
    if (typeof message.content === 'string' && message.content) {
      emitDelta(index, { content: message.content })
    }
    if (Array.isArray(message.tool_calls)) {
      for (const [toolIndex, tool] of message.tool_calls.entries()) {
        emitDelta(index, {
          tool_calls: [{
            index: toolIndex,
            id: tool?.id ?? `call_${toolIndex}`,
            type: tool?.type || 'function',
            function: { name: tool?.function?.name || '', arguments: '' },
          }],
        })
        const args = typeof tool?.function?.arguments === 'string' ? tool.function.arguments : ''
        if (args) emitDelta(index, { tool_calls: [{ index: toolIndex, function: { arguments: args } }] })
      }
    }
    emitDelta(index, {}, choice?.finish_reason ?? 'stop')
  }

  if (includeUsage && data?.usage) {
    emit({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage: data.usage,
    })
  }
  events.push('data: [DONE]\n\n')
  return events
}

function parseCookieHeader(raw) {
  const out = []
  for (const part of String(raw).split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) out.push([part.slice(0, eq).trim(), part.slice(eq + 1).trim()])
  }
  return out
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Windows 上弹一个带验证码图片的小对话框，返回用户输入的验证码。 */
function promptCaptchaDesktop(base64) {
  if (process.platform !== 'win32') {
    throw new Error('自动登录的验证码弹窗目前只支持 Windows；请用 node gateway.mjs ticket 手动更新 ticket')
  }
  const imagePath = join(tmpdir(), `hfut-cas-${process.pid}-${Date.now()}.jpg`)
  writeFileSync(imagePath, Buffer.from(base64, 'base64'))
  try {
    const captchaExe = process.env.HFUT_CAPTCHA_EXE || ''
    let run
    if (captchaExe && existsSync(captchaExe)) {
      run = spawnSync(captchaExe, ['--captcha', imagePath], {
        encoding: 'utf8',
        timeout: 125_000,
        windowsHide: false,
      })
    } else {
      const script = join(dirname(fileURLToPath(import.meta.url)), 'captcha-prompt.ps1')
      if (!existsSync(script)) throw new Error('缺少 captcha-prompt.ps1，无法弹验证码窗口')
      const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      run = spawnSync(ps, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, imagePath], {
        encoding: 'utf8',
        timeout: 125_000,
        windowsHide: false,
      })
    }
    if (run.error) throw run.error
    const code = String(run.stdout ?? '').trim()
    if (!code) throw new Error('验证码输入超时或已取消')
    return code
  } finally {
    try { rmSync(imagePath, { force: true }) } catch {}
  }
}

/**
 * 创建网关对象。stateDir 用来存 session.json（含 ticket，勿提交/外传）。
 * 不自动 listen，调用方调用 start()。
 */
export function createGateway({ config: rawConfig, stateDir, configPath, uiToken }) {
  const config = normalizeConfig(rawConfig)
  const resolvedConfigPath = configPath || join(stateDir, 'config.json')
  const resolvedUiToken = typeof uiToken === 'string' && uiToken ? uiToken : randomBytes(24).toString('hex')
  const sessionPath = join(stateDir, 'session.json')
  const state = {
    ticket: '',
    username: '',
    urlKey: DEFAULT_KEY_IV,
    urlIv: DEFAULT_KEY_IV,
    sessionStatus: 'missing', // missing | ok | expired
    updatedAt: 0,
    lastHeartbeatAt: 0,
    lastError: '',
    lastHeartbeatError: '',
    routeCount: 0,
    discovered: [],
    discoveryAt: 0,
    requests: 0,
    proxyErrors: 0,
    startedAt: Date.now(),
    loginInProgress: false,
    lastLoginAttemptAt: 0,
    lastLoginAt: 0,
    lastLoginError: '',
    port: 0,
  }
  let heartbeatTimer = null
  let server = null
  let loginPromise = null
  let runtimePath = null

  // ------------------------------------------------------------- session --
  function readSession() {
    if (!existsSync(sessionPath)) return
    try {
      const saved = JSON.parse(readFileSync(sessionPath, 'utf8'))
      if (typeof saved.ticket === 'string' && saved.ticket) state.ticket = saved.ticket
      if (typeof saved.username === 'string') state.username = saved.username
      if (typeof saved.urlKey === 'string' && saved.urlKey) state.urlKey = saved.urlKey
      if (typeof saved.urlIv === 'string' && saved.urlIv) state.urlIv = saved.urlIv
      if (saved.ticket) state.sessionStatus = 'ok'
      state.updatedAt = Number(saved.updatedAt) || 0
    } catch (error) {
      log('读取 session.json 失败：', error instanceof Error ? error.message : String(error))
    }
  }

  function writeSession() {
    mkdirSync(stateDir, { recursive: true })
    const tmp = `${sessionPath}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({
      ticket: state.ticket,
      username: state.username,
      urlKey: state.urlKey,
      urlIv: state.urlIv,
      updatedAt: state.updatedAt,
    }, null, 2))
    renameSync(tmp, sessionPath)
    try { /* 仅 POSIX 有意义；Windows 上忽略 */ } catch {}
  }

  readSession()

  function cookieHeader() {
    return `${config.webvpn.cookieName}=${state.ticket}`
  }

  function rememberCookies(response) {
    let raw = []
    if (typeof response.headers.getSetCookie === 'function') raw = response.headers.getSetCookie()
    else if (response.headers.get('set-cookie')) raw = [response.headers.get('set-cookie')]
    for (const line of raw) {
      const first = String(line).split(';')[0] ?? ''
      const eq = first.indexOf('=')
      if (eq <= 0) continue
      const name = first.slice(0, eq).trim()
      const value = first.slice(eq + 1).trim()
      if (name === config.webvpn.cookieName && value) {
        state.ticket = value
      }
    }
  }

  function isLoginRedirect(response) {
    if (response.status < 300 || response.status >= 400) return false
    const loc = response.headers.get('location') ?? ''
    return loc.includes('/login')
  }

  async function fetchWithTimeout(url, init, ms) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ms)
    try {
      return await fetch(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  /** GET /user/info 验证 ticket，成功时更新 username / urlKey / urlIv。 */
  async function fetchUserInfo() {
    const response = await fetchWithTimeout(`${config.webvpn.baseUrl}/user/info`, {
      headers: { accept: 'application/json', cookie: cookieHeader() },
      redirect: 'manual',
    }, config.webvpn.heartbeatTimeoutMs)
    rememberCookies(response)
    if (response.status >= 300) {
      try { await response.body?.cancel() } catch {}
      return { ok: false, why: isLoginRedirect(response) ? 'expired' : `http-${response.status}` }
    }
    let info = null
    try { info = await response.json() } catch {}
    if (!info || typeof info !== 'object') return { ok: false, why: 'not-json' }
    if (!info.username && !info.wrdvpnKey) return { ok: false, why: 'not-user-info' }
    if (typeof info.username === 'string' && info.username) state.username = info.username
    if (typeof info.wrdvpnKey === 'string' && info.wrdvpnKey) state.urlKey = info.wrdvpnKey
    if (typeof info.wrdvpnIV === 'string' && info.wrdvpnIV) state.urlIv = info.wrdvpnIV
    return { ok: true }
  }

  function parseTicket(raw) {
    const text = String(raw ?? '').trim()
    if (!text) throw new Error('ticket 为空')
    if (!text.includes('=')) return text
    for (const [name, value] of parseCookieHeader(text)) {
      if (name === config.webvpn.cookieName || name.startsWith('wengine_vpn_ticket')) return value
    }
    throw new Error(`没有在粘贴内容里找到 ${config.webvpn.cookieName}（或其它 wengine_vpn_ticket cookie）`)
  }

  /** 粘贴 ticket 后调用：先在 /user/info 验证，再写入 session.json。 */
  async function setTicket(raw) {
    const ticket = parseTicket(raw)
    const previous = state.ticket
    state.ticket = ticket
    let info
    try {
      info = await fetchUserInfo()
    } catch (error) {
      state.ticket = previous
      throw new Error(`验证 ticket 失败（网络错误）：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!info.ok) {
      state.ticket = previous
      throw new Error(`ticket 无效或已过期（${info.why}）：请在浏览器重新登录 https://webvpn.hfut.edu.cn 后再复制`)
    }
    state.sessionStatus = 'ok'
    state.updatedAt = Date.now()
    state.lastHeartbeatAt = Date.now()
    state.lastError = ''
    state.lastHeartbeatError = ''
    writeSession()
    log(`ticket 已保存，账号：${state.username || '(未知)'}`)
    return { ok: true, username: state.username }
  }

  /**
   * 用 config.webvpn.username / password 跑一次自动 CAS 登录。
   * 验证码由 captcha-prompt.ps1 弹窗交给用户输入；同一时间只跑一个登录。
   */
  async function tryAutoLogin(reason = '') {
    if (!config.webvpn.autoLogin || !config.webvpn.username || !config.webvpn.password) return false
    if (loginPromise) return loginPromise
    const run = (async () => {
      state.loginInProgress = true
      state.lastLoginAttemptAt = Date.now()
      log(`WebVPN 会话需要重建，开始自动 CAS 登录${reason ? `（${reason}）` : ''}…`)
      try {
        let result = null
        let lastError = null
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            result = await browserCasLogin({
              baseUrl: config.webvpn.baseUrl,
              cookieName: config.webvpn.cookieName,
              username: config.webvpn.username,
              password: config.webvpn.password,
              promptCaptcha: async ({ base64 }) => {
                if (config.webvpn.autoCaptcha) {
                  try {
                    const code = recognizeCaptcha(base64, (message) => log(`[CAS] ${message}`), stateDir)
                    log(`[CAS] 自动识别验证码：${code}`)
                    return code
                  } catch (error) {
                    log(`[CAS] 自动识别失败，改为人工输入：${error instanceof Error ? error.message : String(error)}`)
                  }
                }
                return promptCaptchaDesktop(base64)
              },
              log: (message) => log(`[CAS] ${message}`),
            })
            break
          } catch (error) {
            lastError = error
            const message = error instanceof Error ? error.message : String(error)
            if (attempt < 3 && message.includes('验证码')) {
              log(`[CAS] 第 ${attempt} 次验证码没有通过，自动换一张重试`)
              continue
            }
            break
          }
        }
        if (!result) throw lastError ?? new Error('自动 CAS 登录没有完成')
        state.ticket = result.ticket
        state.sessionStatus = 'ok'
        state.updatedAt = Date.now()
        state.lastHeartbeatAt = Date.now()
        state.lastLoginAt = Date.now()
        state.lastLoginError = ''
        state.lastError = ''
        state.lastHeartbeatError = ''
        writeSession()
        await fetchUserInfo().catch(() => {})
        log(`自动 CAS 登录成功：${result.username || state.username || ''}`)
        // 重新登录成功后原来的模型发现缓存是空的；补一次后台拉取，
        // 避免界面/客户端在下次主动刷新前一直显示“没有模型”。
        setTimeout(() => {
          void collectModels().catch((error) => log(`登录后拉取模型列表失败：${error instanceof Error ? error.message : String(error)}`))
        }, 200).unref?.()
        return true
      } catch (error) {
        state.lastLoginError = error instanceof Error ? error.message : String(error)
        state.lastError = `自动 CAS 登录失败：${state.lastLoginError}`
        log(state.lastError)
        return false
      } finally {
        state.loginInProgress = false
      }
    })()
    loginPromise = run
    void run.then(() => { if (loginPromise === run) loginPromise = null })
    return run
  }

  // ----------------------------------------------------------- heartbeat --
  async function heartbeat() {
    if (!state.ticket) {
      state.sessionStatus = 'missing'
      if (await tryAutoLogin('缺少 ticket')) return { ok: true, status: 'ok', relogged: true }
      return { ok: false, status: 'missing' }
    }
    try {
      const info = await fetchUserInfo()
      if (info.ok) {
        state.sessionStatus = 'ok'
        state.lastHeartbeatAt = Date.now()
        state.lastHeartbeatError = ''
        state.lastError = ''
        writeSession()
        return { ok: true, status: 'ok' }
      }
      if (info.why === 'expired') {
        if (state.sessionStatus !== 'expired') log('心跳：WebVPN 会话已过期，请重新登录并更新 ticket')
        state.sessionStatus = 'expired'
        state.lastError = 'WebVPN 登录态已过期；需要重新登录（可自动 CAS 登录，或 node gateway.mjs ticket 手动更新）'
        if (await tryAutoLogin('心跳检测到过期')) return { ok: true, status: 'ok', relogged: true }
        return { ok: false, status: 'expired' }
      }
      state.lastHeartbeatError = `HTTP ${info.why ?? '异常'}`
      return { ok: false, status: 'error' }
    } catch (error) {
      state.lastHeartbeatError = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 'error' }
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    const period = config.webvpn.keepAliveMs
    if (!(period > 0)) return
    heartbeatTimer = setInterval(() => { void heartbeat() }, period)
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
    void heartbeat()
  }

  // ------------------------------------------------------------- upstream --
  function resolveApiKey(up) {
    if (up.apiKeyEnv && process.env[up.apiKeyEnv]) return process.env[up.apiKeyEnv]
    return up.apiKey
  }

  function upstreamTarget(up, relayPath) {
    if (/\/v1$/.test(up.baseUrl)) return up.baseUrl + relayPath.replace(/^\/v1(?=\/|$)/, '')
    return up.baseUrl + relayPath
  }

  function upstreamUrl(up, relayPath) {
    const target = upstreamTarget(up, relayPath)
    if (up.via === 'direct') return target
    return toWebvpnUrl(config.webvpn.baseUrl, target, state.urlKey, state.urlIv)
  }

  function upstreamHeaders(up, responseType = 'json') {
    const headers = {
      accept: responseType === 'stream' ? 'text/event-stream, application/json' : 'application/json',
      'accept-encoding': 'identity',
      cookie: cookieHeader(),
    }
    for (const [name, value] of Object.entries(up.headers ?? {})) {
      if (value !== undefined && value !== null) headers[name.toLowerCase()] = String(value)
    }
    const key = resolveApiKey(up)
    if (key) headers.authorization = `Bearer ${key}`
    return headers
  }

  function markExpired() {
    state.sessionStatus = 'expired'
    state.lastError = 'WebVPN 登录态已过期；需要重新登录（自动 CAS 登录，或 node gateway.mjs ticket 手动更新）'
  }

  /** 每个上游只取 id 列表；供 /v1/models 聚合与路由发现使用。 */
  async function discoverModels(up) {
    let response
    try {
      response = await fetchWithTimeout(upstreamUrl(up, '/v1/models'), {
        method: 'GET',
        headers: upstreamHeaders(up),
        redirect: 'manual',
      }, config.webvpn.modelsTimeoutMs)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), models: [] }
    }
    if (isLoginRedirect(response)) {
      try { await response.body?.cancel() } catch {}
      markExpired()
      return { ok: false, error: 'webvpn_session_expired', models: [] }
    }
    if (!response.ok) {
      let text = ''
      try { text = (await response.text()).slice(0, 200) } catch {}
      return { ok: false, error: `HTTP ${response.status} ${text}`.trim(), models: [] }
    }
    let body
    try { body = await response.json() } catch { return { ok: false, error: '不是 JSON', models: [] } }
    const arr = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : [])
    return {
      ok: true,
      models: arr.filter((m) => m && typeof m.id === 'string').map((m) => ({
        id: m.id,
        name: typeof m.name === 'string' ? m.name : (typeof m.display_name === 'string' ? m.display_name : m.id),
        contextWindow: Number(m.context_length ?? m.contextWindow ?? m.context_window) || 0,
        maxTokens: Number(m.max_tokens ?? m.maxTokens ?? m.max_output_tokens) || 0,
      })),
    }
  }

  function configuredRoutes() {
    const routes = new Map()
    for (const up of config.upstreams) {
      for (const model of up.models) {
        const alias = model.alias || model.id
        if (!alias) continue
        if (routes.has(alias)) {
          log(`警告：模型别名 ${alias} 在多个上游重复，保留第一个（${routes.get(alias).upstream.id}）`)
          continue
        }
        routes.set(alias, { upstream: up, upstreamModel: model.id, meta: model })
      }
    }
    return routes
  }

  /** 调用 /v1/models 时顺便刷新 discover 缓存，合并出所有可用模型。 */
  async function collectModels() {
    const routes = configuredRoutes()
    const configuredByUpstreamModel = new Map()
    for (const [alias, route] of routes) {
      configuredByUpstreamModel.set(`${route.upstream.id}\u0000${route.upstreamModel}`, alias)
    }
    const discovered = []
    const errors = []
    for (const up of config.upstreams) {
      const result = await discoverModels(up)
      if (!result.ok) {
        errors.push(`${up.id}: ${result.error}`)
        continue
      }
      for (const m of result.models) {
        // 已配置 alias 的模型：只按配置的名字暴露，不再重复列原始 id。
        if (configuredByUpstreamModel.has(`${up.id}\u0000${m.id}`)) continue
        let alias = m.id
        if (routes.has(alias)) {
          alias = `${up.id}/${m.id}`
          if (routes.has(alias)) continue
        }
        routes.set(alias, { upstream: up, upstreamModel: m.id, meta: m })
        discovered.push({ alias, upstream: up, upstreamModel: m.id, meta: m })
      }
    }
    state.discovered = discovered
    state.discoveryAt = Date.now()
    state.routeCount = routes.size
    return { routes, errors }
  }

  function resolveRoute(model) {
    const routes = configuredRoutes()
    if (routes.has(model)) return { ...routes.get(model), alias: model }
    for (const d of state.discovered) {
      if (d.alias === model) return { upstream: d.upstream, upstreamModel: d.upstreamModel, meta: d.meta, alias: model }
    }
    if (config.upstreams.length === 1) {
      const up = config.upstreams[0]
      if (!up.models.length) return { upstream: up, upstreamModel: model, meta: null, alias: model }
    }
    return null
  }

  function sanitizeConfig() {
    return {
      ok: true,
      configPath: resolvedConfigPath,
      dataDir: stateDir,
      localApiKey: config.localApiKey,
      listen: { host: config.listen.host, port: config.listen.port },
      webvpn: {
        baseUrl: config.webvpn.baseUrl,
        cookieName: config.webvpn.cookieName,
        username: config.webvpn.username,
        hasPassword: Boolean(config.webvpn.password),
        autoLogin: config.webvpn.autoLogin,
        autoCaptcha: config.webvpn.autoCaptcha,
      },
      upstreams: config.upstreams.map((up) => ({
        id: up.id,
        name: up.name,
        baseUrl: up.baseUrl,
        via: up.via,
        hasApiKey: Boolean(up.apiKey),
        apiKeyEnv: up.apiKeyEnv,
        models: up.models,
      })),
    }
  }

  /** 热更新配置：校验后原子写入磁盘，并原地刷新内存配置。 */
  function updateConfig(patch) {
    const input = patch && typeof patch === 'object' ? patch : {}
    const webvpnPatch = input.webvpn && typeof input.webvpn === 'object' ? input.webvpn : {}
    const listenPatch = input.listen && typeof input.listen === 'object' ? input.listen : {}

    let nextPassword = config.webvpn.password
    if (webvpnPatch.clearPassword === true) {
      nextPassword = ''
    } else if (typeof webvpnPatch.password === 'string' && webvpnPatch.password.length > 0) {
      nextPassword = webvpnPatch.password
    }

    const nextWebvpn = {
      ...config.webvpn,
      ...(webvpnPatch.baseUrl !== undefined ? { baseUrl: webvpnPatch.baseUrl } : {}),
      ...(webvpnPatch.cookieName !== undefined ? { cookieName: webvpnPatch.cookieName } : {}),
      ...(webvpnPatch.username !== undefined ? { username: String(webvpnPatch.username).trim() } : {}),
      ...(webvpnPatch.autoLogin !== undefined ? { autoLogin: Boolean(webvpnPatch.autoLogin) } : {}),
      ...(webvpnPatch.autoCaptcha !== undefined ? { autoCaptcha: Boolean(webvpnPatch.autoCaptcha) } : {}),
      password: nextPassword,
    }

    const existingUpstreams = new Map(config.upstreams.map((up) => [up.id, up]))
    const nextUpstreams = Array.isArray(input.upstreams)
      ? input.upstreams.map((item, index) => {
          const id = String(item?.id ?? `upstream-${index + 1}`).trim()
          const prev = existingUpstreams.get(id)
          let apiKey = prev ? prev.apiKey : ''
          if (item?.clearApiKey === true) {
            apiKey = ''
          } else if (typeof item?.apiKey === 'string' && item.apiKey.length > 0) {
            apiKey = item.apiKey.trim()
          }
          return {
            id,
            name: item?.name !== undefined ? String(item.name).trim() || id : (prev?.name ?? id),
            baseUrl: item?.baseUrl ?? (prev?.baseUrl ?? ''),
            via: item?.via ?? (prev?.via ?? 'webvpn'),
            apiKeyEnv: item?.apiKeyEnv !== undefined ? String(item.apiKeyEnv).trim() : (prev?.apiKeyEnv ?? ''),
            apiKey,
            headers: item?.headers && typeof item.headers === 'object' ? item.headers : (prev?.headers ?? {}),
            models: Array.isArray(item?.models) ? item.models : (prev?.models ?? []),
          }
        })
      : config.upstreams

    const nextLocalApiKey = (typeof input.localApiKey === 'string' && input.localApiKey.trim())
      ? input.localApiKey.trim()
      : config.localApiKey

    const nextListen = {
      host: listenPatch.host !== undefined ? listenPatch.host : config.listen.host,
      port: listenPatch.port !== undefined ? listenPatch.port : config.listen.port,
    }

    const normalized = normalizeConfig({
      listen: nextListen,
      localApiKey: nextLocalApiKey,
      webvpn: nextWebvpn,
      upstreams: nextUpstreams,
    })

    mkdirSync(dirname(resolvedConfigPath), { recursive: true })
    const tmp = `${resolvedConfigPath}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(protectConfigSecrets(normalized), null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, resolvedConfigPath)

    config.listen = normalized.listen
    config.localApiKey = normalized.localApiKey
    config.webvpn = normalized.webvpn
    config.upstreams = normalized.upstreams
    state.discovered = []
    state.discoveryAt = 0
    state.routeCount = configuredRoutes().size
    if (nextWebvpn.username && nextWebvpn.password && !state.loginInProgress) {
      state.lastLoginError = ''
    }
    return sanitizeConfig()
  }

  // -------------------------------------------------------------- http api --
  function safeBearerEquals(header, expectedText) {
    if (!expectedText) return false
    const match = /^Bearer\s+(.+)$/i.exec(header || '')
    if (!match) return false
    const provided = Buffer.from(match[1])
    const expected = Buffer.from(expectedText)
    return provided.length === expected.length && timingSafeEqual(provided, expected)
  }

  function hasValidLocalKey(req) {
    return safeBearerEquals(req.headers.authorization, config.localApiKey)
  }

  function hasValidManagementKey(req) {
    return hasValidLocalKey(req) || safeBearerEquals(req.headers.authorization, resolvedUiToken)
  }

  async function readBody(req, limit = 32 * 1024 * 1024) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  function shapeModel(alias, route) {
    const meta = route.meta ?? {}
    const out = { id: alias, object: 'model', created: 0, owned_by: route.upstream.id }
    if (meta.name) out.name = meta.name
    if (meta.contextWindow) out.context_window = meta.contextWindow
    if (meta.maxTokens) out.max_tokens = meta.maxTokens
    if (Array.isArray(meta.input) && meta.input.length) out.input_modalities = meta.input
    return out
  }

  async function handleListModels(req, res) {
    const { routes, errors } = await collectModels()
    const data = []
    for (const [alias, route] of routes) data.push(shapeModel(alias, route))
    // 已配置但上游 /v1/models 没列出来的，也保留在列表里（用配置的 alias）。
    for (const [alias, route] of configuredRoutes()) {
      if (!data.some((m) => m.id === alias)) data.push(shapeModel(alias, route))
    }
    if (errors.length) {
      state.lastHeartbeatError = state.lastHeartbeatError || errors[0]
      log('models 聚合有上游失败：', errors.join(' | '))
    }
    json(res, 200, { object: 'list', data })
  }

  async function forward(up, method, relayPath, body, signal, wantStream) {
    const headers = upstreamHeaders(up, wantStream ? 'stream' : 'json')
    if (body && body.length) headers['content-type'] = 'application/json'
    return fetch(upstreamUrl(up, relayPath), {
      method,
      headers,
      body: body && body.length ? body : undefined,
      redirect: 'manual',
      signal,
    })
  }

  async function proxyModel(req, res, relayPath) {
    state.requests += 1
    if (!state.ticket) {
      if (!(await tryAutoLogin('请求时没有 ticket'))) {
        return json(res, 401, errBody(
          'webvpn_not_signed_in',
          '还没有 WebVPN ticket：配置 webvpn.username/password 自动 CAS 登录，或用 node gateway.mjs ticket 粘贴 ticket',
        ))
      }
    }
    let raw
    try { raw = await readBody(req) } catch (error) {
      return json(res, 413, errBody('invalid_request', error instanceof Error ? error.message : String(error)))
    }
    let payload
    try { payload = JSON.parse(raw.toString('utf8')) } catch {
      return json(res, 400, errBody('invalid_json', '请求体不是 JSON'))
    }
    const model = typeof payload?.model === 'string' ? payload.model : ''
    if (!model) return json(res, 400, errBody('invalid_request', '请求里缺少 model'))
    const route = resolveRoute(model)
    if (!route) {
      const known = [...configuredRoutes().keys(), ...state.discovered.map((d) => d.alias)]
      return json(res, 404, errBody('unknown_model', `未知模型 ${model}。可用模型：${known.join(', ') || '（无）'}；请先 GET /v1/models`))
    }
    if (payload.model !== route.upstreamModel) payload.model = route.upstreamModel
    let body = Buffer.from(JSON.stringify(payload))
    let wantStream = payload.stream === true || String(req.headers.accept || '').includes('text/event-stream')
    let bridgeChatStream = false
    let includeUsage = true
    // HFUT WebVPN 会在约 2 秒后截断上游 SSE，表现为永远没有 finish_reason / [DONE]，
    // 有时还会截在半个 JSON 上（OpenAI SDK 报 malformed server-sent event JSON）。
    // chat/completions 的流式请求因此改为：上游非流式拉完整响应，再在本地合成为标准 SSE。
    if (payload.stream === true && relayPath.replace(/\/+$/, '') === '/v1/chat/completions') {
      bridgeChatStream = true
      includeUsage = payload.stream_options?.include_usage !== false
      payload = { ...payload, stream: false }
      delete payload.stream_options
      body = Buffer.from(JSON.stringify(payload))
      wantStream = false
    }

    const controller = new AbortController()
    let timeoutKind = ''
    let closed = false
    const firstByteTimer = setTimeout(() => { timeoutKind = 'first-byte'; controller.abort() }, config.webvpn.firstByteMs)
    const onClose = () => { closed = true; controller.abort() }
    res.on('close', onClose)

    let upstream
    try {
      upstream = await forward(route.upstream, req.method ?? 'POST', relayPath, body, controller.signal, wantStream)
    } catch (error) {
      clearTimeout(firstByteTimer)
      res.off('close', onClose)
      state.proxyErrors += 1
      if (res.headersSent || res.writableEnded) return
      if (timeoutKind === 'first-byte') {
        return json(res, 504, errBody('webvpn_timeout', `上游 ${Math.round(config.webvpn.firstByteMs / 1000)} 秒没有响应`))
      }
      if (closed) return
      const message = error instanceof Error ? error.message : String(error)
      return json(res, 502, errBody('webvpn_proxy_error', `WebVPN 转发失败：${message}`))
    }
    clearTimeout(firstByteTimer)

    if (isLoginRedirect(upstream)) {
      try { await upstream.body?.cancel() } catch {}
      markExpired()
      const relogged = await tryAutoLogin('代理请求被 302 到 /login')
      if (!relogged) {
        res.off('close', onClose)
        state.proxyErrors += 1
        return json(res, 401, errBody('webvpn_session_expired', 'WebVPN 会话已过期：重新登录后重试，或配置 webvpn.username/password 以自动 CAS 登录'))
      }
      if (closed) return
      const retryTimer = setTimeout(() => { timeoutKind = 'first-byte'; controller.abort() }, config.webvpn.firstByteMs)
      try {
        upstream = await forward(route.upstream, req.method ?? 'POST', relayPath, body, controller.signal, wantStream)
      } catch (error) {
        clearTimeout(retryTimer)
        res.off('close', onClose)
        state.proxyErrors += 1
        if (res.headersSent || res.writableEnded) return
        if (timeoutKind === 'first-byte') {
          return json(res, 504, errBody('webvpn_timeout', `自动登录后重试上游仍 ${Math.round(config.webvpn.firstByteMs / 1000)} 秒没有响应`))
        }
        if (closed) return
        return json(res, 502, errBody('webvpn_proxy_error', `自动登录后重试失败：${error instanceof Error ? error.message : String(error)}`))
      }
      clearTimeout(retryTimer)
      if (isLoginRedirect(upstream)) {
        try { await upstream.body?.cancel() } catch {}
        res.off('close', onClose)
        state.proxyErrors += 1
        return json(res, 401, errBody('webvpn_session_expired', '自动 CAS 登录后 WebVPN 仍要求登录，请稍后再试或手动更新 ticket'))
      }
    }

    if (bridgeChatStream && upstream.status === 200) {
      let data
      try {
        data = await upstream.json()
      } catch (error) {
        res.off('close', onClose)
        if (closed) return
        state.proxyErrors += 1
        return json(res, 502, errBody('upstream_invalid_json', `上游非流式响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`))
      }
      if (closed) return
      const events = buildChatSseEvents(data, includeUsage)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()
      res.socket?.setNoDelay?.(true)
      for (const event of events) res.write(event)
      res.end()
      res.off('close', onClose)
      return
    }

    if (upstream.status === 401 || upstream.status === 403) {
      // 不是 WebVPN 过期，而是上游自己的鉴权；原样透传响应，让 DSH 显示上游的报错。
    }

    for (const [name, value] of upstream.headers) {
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower)) continue
      try { res.setHeader(name, value) } catch { /* invalid header from upstream: ignore */ }
    }
    if (!res.getHeader('content-type')) res.setHeader('content-type', 'application/json')
    res.writeHead(upstream.status)
    res.flushHeaders?.()
    res.socket?.setNoDelay?.(true)
    if (!upstream.body) { res.off('close', onClose); res.end(); clearTimeout(firstByteTimer); return }

    const reader = upstream.body.getReader()
    let idleTimer = null
    const armIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => { timeoutKind = 'idle'; controller.abort() }, config.webvpn.streamIdleMs)
    }
    armIdle()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        armIdle()
        if (value && value.length && !res.write(Buffer.from(value))) {
          await new Promise((resolve) => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve() }
            res.once('drain', done)
            res.once('close', done)
          })
        }
      }
    } catch {
      /* client closed, idle timeout, or upstream aborted */
    } finally {
      clearTimeout(idleTimer)
      res.off('close', onClose)
      try { res.end() } catch {}
    }
  }

  function maskTicket(ticket) {
    return ticket ? `${ticket.slice(0, 4)}…` : ''
  }

  function formatLoopbackHost(host) {
    return host === '::1' ? '[::1]' : host
  }

  async function handle(req, res) {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = requestUrl.pathname
    try {
      if ((path === '/ui' || path === '/ui/') && req.method === 'GET') {
        if (!isAllowedLocalHost(req.headers.host)) {
          return json(res, 403, errBody('forbidden_host', '控制台仅允许通过本机回环地址访问'))
        }
        const html = Buffer.from(loadUiHtml(), 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': html.length,
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
        })
        return res.end(html)
      }

      if ((path === '/' || path === '') && req.method === 'GET' && !req.headers.authorization && String(req.headers.accept || '').includes('text/html')) {
        if (!isAllowedLocalHost(req.headers.host)) {
          return json(res, 403, errBody('forbidden_host', '仅允许通过本机回环地址访问'))
        }
        res.writeHead(302, { location: '/ui' })
        return res.end()
      }

      if (path.startsWith('/__gateway/')) {
        if (!isAllowedLocalHost(req.headers.host)) {
          return json(res, 403, errBody('forbidden_host', '管理接口仅允许通过本机回环地址访问'))
        }
        if (!isAllowedOrigin(req.headers.origin)) {
          return json(res, 403, errBody('forbidden_origin', '已拒绝跨站请求'))
        }
        if (!hasValidManagementKey(req)) {
          return json(res, 401, errBody('invalid_api_key', '缺少或错误的管理凭证'))
        }
        if (path === '/__gateway/status' && req.method === 'GET') {
          const listenHost = formatLoopbackHost(config.listen.host)
          return json(res, 200, {
            ok: true,
            configured: config.upstreams.length > 0,
            baseUrl: `http://${listenHost}:${state.port}/v1`,
            dataDir: stateDir,
            configPath: resolvedConfigPath,
            ocrAvailable: hasOcrFiles(stateDir),
            session: {
              status: state.sessionStatus,
              username: state.username,
              hasTicket: Boolean(state.ticket),
              ticketHint: maskTicket(state.ticket),
              updatedAt: state.updatedAt,
              lastHeartbeatAt: state.lastHeartbeatAt,
              lastError: state.lastError,
              lastHeartbeatError: state.lastHeartbeatError,
              autoLogin: {
                enabled: config.webvpn.autoLogin,
                configured: Boolean(config.webvpn.username && config.webvpn.password),
                autoCaptcha: config.webvpn.autoCaptcha,
                inProgress: state.loginInProgress,
                lastAttemptAt: state.lastLoginAttemptAt,
                lastLoginAt: state.lastLoginAt,
                lastLoginError: state.lastLoginError,
              },
            },
            upstreams: config.upstreams.map((up) => ({
              id: up.id, name: up.name, via: up.via, baseUrl: up.baseUrl,
              configuredModels: up.models.map((m) => m.alias || m.id),
            })),
            discoveredModels: state.discovered.map((d) => d.alias),
            requestCount: state.requests,
            proxyErrors: state.proxyErrors,
            startedAt: state.startedAt,
            port: state.port,
          })
        }
        if (path === '/__gateway/config' && req.method === 'GET') {
          return json(res, 200, sanitizeConfig())
        }
        if (path === '/__gateway/config' && req.method === 'POST') {
          let input
          try { input = JSON.parse((await readBody(req)).toString('utf8') || '{}') } catch {
            return json(res, 400, errBody('invalid_json', '请求体不是合法 JSON'))
          }
          let sanitized
          try {
            sanitized = updateConfig(input)
          } catch (error) {
            return json(res, 400, errBody('invalid_config', error instanceof Error ? error.message : String(error)))
          }
          const errors = []
          if (input.connect === true) {
            const needWebvpn = config.upstreams.some((up) => up.via !== 'direct')
            if (needWebvpn && state.sessionStatus !== 'ok' && config.webvpn.autoLogin && config.webvpn.username && config.webvpn.password) {
              await heartbeat()
            }
            if (config.upstreams.length > 0 && (!needWebvpn || state.sessionStatus === 'ok' || config.upstreams.some((up) => up.via === 'direct'))) {
              const collected = await collectModels()
              errors.push(...collected.errors)
            }
          }
          return json(res, 200, {
            ok: true,
            config: sanitized,
            sessionStatus: state.sessionStatus,
            username: state.username,
            discoveredModels: state.discovered.map((d) => d.alias),
            errors,
            loginError: state.lastLoginError,
          })
        }
        if (path === '/__gateway/discover' && req.method === 'POST') {
          const { routes, errors } = await collectModels()
          return json(res, 200, { ok: true, models: [...routes.keys()], errors })
        }
        if (path === '/__gateway/test-chat' && req.method === 'POST') {
          let input
          try { input = JSON.parse((await readBody(req)).toString('utf8') || '{}') } catch { input = {} }
          const configuredModels = [...configuredRoutes().keys()]
          const model = String(input.model || configuredModels[0] || state.discovered[0]?.alias || '').trim()
          if (!model) {
            return json(res, 400, errBody('no_model', '当前没有可用模型，请先刷新模型或检查上游地址'))
          }
          const listenHost = formatLoopbackHost(config.listen.host)
          const startedAt = Date.now()
          try {
            const response = await fetchWithTimeout(`http://${listenHost}:${state.port}/v1/chat/completions`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${config.localApiKey}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: '你好，请只回复 OK' }],
                max_tokens: 32,
                stream: false,
              }),
            }, 30_000)
            const latencyMs = Date.now() - startedAt
            const data = await response.json().catch(() => null)
            if (!response.ok) {
              const message = data?.error?.message || `HTTP ${response.status}`
              return json(res, 200, { ok: false, status: response.status, model, error: message, latencyMs })
            }
            const choice = data?.choices?.[0]
            const reply = String(choice?.message?.content ?? choice?.text ?? '').trim()
            return json(res, 200, { ok: true, model, reply, latencyMs })
          } catch (error) {
            return json(res, 200, {
              ok: false,
              model,
              error: error instanceof Error ? error.message : String(error),
              latencyMs: Date.now() - startedAt,
            })
          }
        }
        if (path === '/__gateway/ticket' && req.method === 'POST') {
          let input
          try { input = JSON.parse((await readBody(req)).toString('utf8') || '{}') } catch { input = {} }
          try {
            const result = await setTicket(input.ticket ?? input.cookie ?? '')
            return json(res, 200, { ok: true, username: result.username })
          } catch (error) {
            return json(res, 400, errBody('invalid_ticket', error instanceof Error ? error.message : String(error)))
          }
        }
        if (path === '/__gateway/ping') return json(res, 200, { ok: true })
        if (path === '/__gateway/relogin' && req.method === 'POST') {
          if (!config.webvpn.autoLogin || !config.webvpn.username || !config.webvpn.password) {
            return json(res, 400, errBody('auto_login_not_configured', '没有配置 webvpn.username / webvpn.password，或 autoLogin=false'))
          }
          const ok = await tryAutoLogin('手动触发重新登录')
          return ok
            ? json(res, 200, { ok: true, username: state.username })
            : json(res, 502, errBody('auto_login_failed', state.lastLoginError || '自动登录失败'))
        }
        return json(res, 404, errBody('not_found', `没有这个端点：${req.method} ${path}`))
      }

      if (!hasValidLocalKey(req)) {
        return json(res, 401, errBody('invalid_api_key', '缺少或错误的本地 API Key（Authorization: Bearer <localApiKey>）'))
      }
      if (path === '/v1/models' && req.method === 'GET') return await handleListModels(req, res)
      if (path.startsWith('/v1/') && (req.method === 'POST' || req.method === 'PUT')) return await proxyModel(req, res, path)
      if (path === '/' || path === '') {
        return json(res, 200, { ok: true, name: 'hfut-webvpn-gateway', hint: 'OpenAI-compatible base URL: /v1' })
      }
      return json(res, 404, errBody('not_found', `没有这个端点：${req.method} ${path}`))
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      log('处理请求出错：', state.lastError)
      if (!res.headersSent) json(res, 500, errBody('gateway_error', state.lastError))
      else try { res.end() } catch {}
    }
  }

  async function start(portOverride) {
    const preferred = portOverride ?? config.listen.port
    const candidates = preferred === 0
      ? [0]
      : Array.from({ length: 20 }, (_, i) => preferred + i).filter((p) => p <= 65535)
    let lastError = null
    for (const port of candidates) {
      const candidate = http.createServer((req, res) => { void handle(req, res) })
      candidate.requestTimeout = 0
      candidate.headersTimeout = 60_000
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => { candidate.off('listening', onListening); reject(error) }
          const onListening = () => { candidate.off('error', onError); resolve() }
          candidate.once('error', onError)
          candidate.once('listening', onListening)
          candidate.listen(port, config.listen.host)
        })
        server = candidate
        if (preferred !== 0 && port !== preferred) log(`端口 ${preferred} 被占用，自动改用 ${port}`)
        break
      } catch (error) {
        try { candidate.close() } catch {}
        if (error?.code !== 'EADDRINUSE') throw error
        lastError = error
      }
    }
    if (!server) throw lastError ?? new Error('没有找到空闲端口')

    state.port = server.address().port
    const listenHost = formatLoopbackHost(config.listen.host)
    try {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(join(stateDir, 'runtime.json'), JSON.stringify({
        pid: process.pid,
        host: config.listen.host,
        port: state.port,
        url: `http://${listenHost}:${state.port}/v1`,
        uiUrl: `http://${listenHost}:${state.port}/ui`,
        uiToken: resolvedUiToken,
        startedAt: state.startedAt,
        updatedAt: Date.now(),
      }, null, 2))
    } catch (error) {
      log(`写 runtime.json 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    startHeartbeat()
    if (state.ticket) {
      setTimeout(() => {
        void collectModels().catch((error) => log(`启动后拉取模型列表失败：${error instanceof Error ? error.message : String(error)}`))
      }, 200).unref?.()
    }
    log(`HFUT WebVPN 网关已监听 http://${listenHost}:${state.port}/v1`)
    log(`控制台地址：http://${listenHost}:${state.port}/ui`)
    log(`ticket: ${state.ticket ? '已加载' : '未设置'}；上游 ${config.upstreams.length} 个`)
    return { port: state.port }
  }

  async function stop() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (server) await new Promise((resolve) => server.close(resolve))
    server = null
    try { rmSync(join(stateDir, 'runtime.json'), { force: true }) } catch {}
  }

  return {
    config,
    state,
    sessionPath,
    configPath: resolvedConfigPath,
    uiToken: resolvedUiToken,
    updateConfig,
    start,
    stop,
    heartbeat,
    setTicket,
    handle,
    collectModels,
    tryAutoLogin,
  }
}

// ------------------------------------------------------------------- CLI --
function initConfigText() {
  return {
    listen: { host: '127.0.0.1', port: DEFAULTS.port },
    localApiKey: `hfut-${randomBytes(24).toString('hex')}`,
    webvpn: {
      baseUrl: DEFAULT_WEBVPN_BASE,
      cookieName: DEFAULT_COOKIE_NAME,
      keepAliveMs: DEFAULTS.keepAliveMs,
      firstByteMs: DEFAULTS.firstByteMs,
      streamIdleMs: DEFAULTS.streamIdleMs,
    },
    upstreams: [],
  }
}

function printHelp() {
  console.log([
    'HFUT WebVPN 本地模型网关',
    '',
    '用法：',
    '  node gateway.mjs init              在脚本旁生成 config.json',
    '  node gateway.mjs serve [--auto-init]  启动网关（默认 127.0.0.1:18787）',
    '  node gateway.mjs ticket [ticket]   验证并保存 WebVPN ticket；省略参数则交互式粘贴',
    '  node gateway.mjs status            查看会话/配置状态',
    '  node gateway.mjs probe             用当前 ticket 逐个探测上游 /v1/models',
    '  node gateway.mjs relogin           用 config.webvpn 里的账号密码自动 CAS 登录',
    '',
    '环境变量 HFUT_GATEWAY_CONFIG 可指定另一份配置文件路径。',
  ].join('\n'))
}

async function readTicketCli() {
  const arg = process.argv.slice(3).find((a) => !a.startsWith('--'))
  if (arg) return arg
  if (!process.stdin.isTTY) {
    const chunks = []
    for await (const c of process.stdin) chunks.push(c)
    return Buffer.concat(chunks).toString('utf8')
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try { return await rl.question('粘贴 wengine_vpn_ticketwebvpn_hfut_edu_cn 的值（或整段 Cookie）后回车：\n') } finally { rl.close() }
}

function loadConfigOrExit(configPath) {
  if (!existsSync(configPath)) {
    console.error(`找不到配置文件：${configPath}`)
    console.error('先运行：node gateway.mjs init')
    process.exit(1)
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    const revealed = revealConfigSecrets(parsed)
    if (process.platform === 'win32' && hasPlaintextSecrets(parsed)) {
      try {
        const tmp = `${configPath}.${process.pid}.migrate.tmp`
        writeFileSync(tmp, JSON.stringify(protectConfigSecrets(revealed), null, 2) + '\n', { mode: 0o600 })
        renameSync(tmp, configPath)
        console.log('已用 Windows DPAPI（当前用户）加密 config.json 中的密码与上游 API Key')
      } catch (error) {
        console.error(`Windows DPAPI 加密旧配置失败（明文仍可用，下次保存会再试）：${error instanceof Error ? error.message : error}`)
      }
    }
    return revealed
  } catch (error) {
    console.error(`读取配置失败（JSON 格式错误或 Windows DPAPI 解密失败）：${configPath}\n${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
}

async function main() {
  const cmd = process.argv[2] ?? 'serve'
  const configPath = defaultConfigPath()
  const stateDir = dirname(configPath)

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { printHelp(); return }

  if (cmd === 'init') {
    if (existsSync(configPath)) {
      console.log(`配置已存在：${configPath}（不覆盖）`)
      return
    }
    mkdirSync(stateDir, { recursive: true })
    const config = initConfigText()
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
    console.log(`已创建：${configPath}`)
    console.log(`本地 API Key（DSH 自定义提供商里填这个）：${config.localApiKey}`)
    console.log('接下来：编辑 upstreams 列表，或先运行 node gateway.mjs ticket 保存 WebVPN ticket。')
    return
  }

  const autoInit = process.argv.includes('--auto-init') || process.env.HFUT_AUTO_INIT === '1'
  if (cmd === 'serve' && autoInit && !existsSync(configPath)) {
    mkdirSync(stateDir, { recursive: true })
    const config = initConfigText()
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
    console.log(`已自动创建配置：${configPath}`)
  }

  const raw = loadConfigOrExit(configPath)

  if (cmd === 'status') {
    const gateway = createGateway({ config: raw, stateDir })
    console.log(JSON.stringify({
      configPath,
      session: {
        status: gateway.state.sessionStatus,
        username: gateway.state.username,
        hasTicket: Boolean(gateway.state.ticket),
        updatedAt: gateway.state.updatedAt ? new Date(gateway.state.updatedAt).toISOString() : null,
        lastHeartbeatAt: gateway.state.lastHeartbeatAt ? new Date(gateway.state.lastHeartbeatAt).toISOString() : null,
        lastError: gateway.state.lastError,
      },
      upstreams: gateway.config.upstreams.map((up) => ({
        id: up.id, name: up.name, via: up.via, baseUrl: up.baseUrl,
        models: up.models.map((m) => m.alias || m.id),
      })),
    }, null, 2))
    return
  }

  if (cmd === 'ticket') {
    const gateway = createGateway({ config: raw, stateDir })
    const rawTicket = await readTicketCli()
    const result = await gateway.setTicket(rawTicket)
    console.log(`OK，ticket 已保存。账号：${result.username || '(未知)'}`)
    // 如果网关已经在跑：顺带热更新内存里的 ticket，不必重启。
    try {
      const host = raw.listen?.host === '::1' ? '[::1]' : (raw.listen?.host ?? '127.0.0.1')
      let livePort = raw.listen?.port ?? DEFAULTS.port
      try {
        const runtime = JSON.parse(readFileSync(join(stateDir, 'runtime.json'), 'utf8'))
        if (Number.isInteger(runtime.port) && runtime.port > 0) livePort = runtime.port
      } catch {}
      const url = `http://${host}:${livePort}/__gateway/ticket`
      const live = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${raw.localApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: rawTicket }),
      })
      if (live.ok) console.log('正在运行的网关已热更新 ticket')
    } catch {
      // 网关没在跑：只保存 session.json，下次 serve 会加载。
    }
    return
  }

  if (cmd === 'probe') {
    const gateway = createGateway({ config: raw, stateDir })
    if (!gateway.state.ticket) {
      console.error('还没有 ticket：先运行 node gateway.mjs ticket')
      process.exitCode = 1
      return
    }
    const beat = await gateway.heartbeat()
    console.log(`WebVPN 会话：${beat.status}${gateway.state.username ? `（${gateway.state.username}）` : ''}`)
    if (beat.status !== 'ok') {
      console.error('ticket 无效或已过期；请重新登录后更新 ticket')
      process.exitCode = 1
      return
    }
    const { routes, errors } = await gateway.collectModels()
    console.log(`发现 ${routes.size} 个模型：`)
    for (const [alias, route] of routes) {
      console.log(`  ${alias}${alias === route.upstreamModel ? '' : ` → ${route.upstream.id} / ${route.upstreamModel}`}`)
    }
    if (errors.length) {
      console.log('上游错误：')
      for (const error of errors) console.log(`  ${error}`)
      process.exitCode = 1
    }
    return
  }

  if (cmd === 'relogin') {
    const gateway = createGateway({ config: raw, stateDir })
    if (!gateway.config.webvpn.username || !gateway.config.webvpn.password) {
      console.error('没有配置自动登录：请在 config.json 的 webvpn 下填写 username 和 password（或运行 node wizard.mjs）。')
      process.exitCode = 1
      return
    }
    const ok = await gateway.tryAutoLogin('命令行触发')
    console.log(ok ? `自动登录成功：${gateway.state.username || '未知'}` : `自动登录失败：${gateway.state.lastLoginError || '未知错误'}`)
    if (!ok) process.exitCode = 1
    return
  }

  if (cmd === 'serve') {
    const gateway = createGateway({ config: raw, stateDir, configPath })
    const { port } = await gateway.start()
    console.log(`OpenAI 兼容接口：http://127.0.0.1:${port}/v1（API Key 见配置文件 localApiKey）`)
    let stopping = false
    const shutdown = () => {
      if (stopping) return
      stopping = true
      gateway.stop().then(() => process.exit(0), () => process.exit(1))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await new Promise(() => {})
    return
  }

  console.error(`未知命令：${cmd}`)
  printHelp()
  process.exitCode = 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
