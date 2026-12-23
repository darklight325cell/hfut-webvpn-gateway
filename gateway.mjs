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
import { createCipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
  modelsTimeoutMs: 15_000,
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
  return {
    listen: { host, port: bindPort },
    localApiKey,
    webvpn: {
      baseUrl: String(webvpn.baseUrl ?? DEFAULT_WEBVPN_BASE).replace(/\/+$/, ''),
      cookieName: String(webvpn.cookieName ?? DEFAULT_COOKIE_NAME),
      keepAliveMs: Number(webvpn.keepAliveMs ?? DEFAULTS.keepAliveMs),
      firstByteMs: Number(webvpn.firstByteMs ?? DEFAULTS.firstByteMs),
      streamIdleMs: Number(webvpn.streamIdleMs ?? DEFAULTS.streamIdleMs),
      heartbeatTimeoutMs: Number(webvpn.heartbeatTimeoutMs ?? DEFAULTS.heartbeatTimeoutMs),
      modelsTimeoutMs: Number(webvpn.modelsTimeoutMs ?? DEFAULTS.modelsTimeoutMs),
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

/**
 * 创建网关对象。stateDir 用来存 session.json（含 ticket，勿提交/外传）。
 * 不自动 listen，调用方调用 start()。
 */
export function createGateway({ config: rawConfig, stateDir }) {
  const config = normalizeConfig(rawConfig)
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
  }
  let heartbeatTimer = null
  let server = null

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

  // ----------------------------------------------------------- heartbeat --
  async function heartbeat() {
    if (!state.ticket) {
      state.sessionStatus = 'missing'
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
        state.lastError = 'WebVPN 登录态已过期；请重新登录 https://webvpn.hfut.edu.cn，然后用 node gateway.mjs ticket 更新'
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
    state.lastError = 'WebVPN 登录态已过期；请重新登录 https://webvpn.hfut.edu.cn，然后用 node gateway.mjs ticket 更新'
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

  // -------------------------------------------------------------- http api --
  function hasValidLocalKey(req) {
    const header = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(header)
    if (!match) return false
    const provided = Buffer.from(match[1])
    const expected = Buffer.from(config.localApiKey)
    return provided.length === expected.length && timingSafeEqual(provided, expected)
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
      return json(res, 401, errBody(
        'webvpn_not_signed_in',
        '还没有 WebVPN ticket：浏览器登录 https://webvpn.hfut.edu.cn 后，把 wengine_vpn_ticketwebvpn_hfut_edu_cn 的 cookie 值通过 node gateway.mjs ticket 贴进来',
      ))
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
    const body = Buffer.from(JSON.stringify(payload))
    const wantStream = payload.stream === true || String(req.headers.accept || '').includes('text/event-stream')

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
      res.off('close', onClose)
      markExpired()
      state.proxyErrors += 1
      return json(res, 401, errBody('webvpn_session_expired', 'WebVPN 会话已过期：请重新登录 https://webvpn.hfut.edu.cn 后更新 ticket（node gateway.mjs ticket）'))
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

  async function handle(req, res) {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = requestUrl.pathname
    try {
      if (!hasValidLocalKey(req)) {
        return json(res, 401, errBody('invalid_api_key', '缺少或错误的本地 API Key（Authorization: Bearer <localApiKey>）'))
      }
      if (path === '/__gateway/status' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          session: {
            status: state.sessionStatus,
            username: state.username,
            hasTicket: Boolean(state.ticket),
            ticketHint: maskTicket(state.ticket),
            updatedAt: state.updatedAt,
            lastHeartbeatAt: state.lastHeartbeatAt,
            lastError: state.lastError,
            lastHeartbeatError: state.lastHeartbeatError,
          },
          upstreams: config.upstreams.map((up) => ({
            id: up.id, name: up.name, via: up.via, baseUrl: up.baseUrl,
            configuredModels: up.models.map((m) => m.alias || m.id),
          })),
          discoveredModels: state.discovered.map((d) => d.alias),
          requestCount: state.requests,
          proxyErrors: state.proxyErrors,
          startedAt: state.startedAt,
        })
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
    const port = portOverride ?? config.listen.port
    server = http.createServer((req, res) => { void handle(req, res) })
    server.requestTimeout = 0
    server.headersTimeout = 60_000
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, config.listen.host, () => { server.off('error', reject); resolve() })
    })
    startHeartbeat()
    const addr = server.address()
    log(`HFUT WebVPN 网关已监听 http://${config.listen.host}:${addr.port}/v1`)
    log(`ticket: ${state.ticket ? '已加载' : '未设置'}；上游 ${config.upstreams.length} 个`)
    return { port: addr.port }
  }

  async function stop() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (server) await new Promise((resolve) => server.close(resolve))
    server = null
  }

  return { config, state, sessionPath, start, stop, heartbeat, setTicket, handle, collectModels }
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
    '  node gateway.mjs serve             启动网关（默认 127.0.0.1:18787）',
    '  node gateway.mjs ticket [ticket]   验证并保存 WebVPN ticket；省略参数则交互式粘贴',
    '  node gateway.mjs status            查看会话/配置状态',
    '  node gateway.mjs probe             用当前 ticket 逐个探测上游 /v1/models',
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
    return JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    console.error(`配置文件不是合法 JSON：${configPath}\n${error instanceof Error ? error.message : error}`)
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
      const url = `http://${host}:${raw.listen?.port ?? DEFAULTS.port}/__gateway/ticket`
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

  if (cmd === 'serve') {
    const gateway = createGateway({ config: raw, stateDir })
    const { port } = await gateway.start()
    console.log(`DSH 自定义提供商：Base URL = http://127.0.0.1:${port}/v1，API Key = 配置里的 localApiKey，协议 = openai-completions`)
    let stopping = false
    const shutdown = () => {
      if (stopping) return
      stopping = true
      gateway.stop().then(() => process.exit(0), () => process.exit(1))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    await sleep(24 * 60 * 60 * 1000)
    return
  }

  console.error(`未知命令：${cmd}`)
  printHelp()
  process.exitCode = 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
