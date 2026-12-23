import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createGateway, normalizeConfig, toWebvpnUrl } from '../gateway.mjs'

const COOKIE = 'wengine_vpn_ticketwebvpn_hfut_edu_cn'
const LOCAL_KEY = 'test-local-key'

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  return server.address().port
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

/** 假的「webvpn + 两个校内上游」：同一端口模拟 /user/info 和被改写的 /https/<token>/... 路径。 */
async function createMock() {
  const state = {
    ticket: 'ticket-1',
    calls: [],
    lastBody: null,
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/user/info') {
      const ok = String(req.headers.cookie ?? '').includes(`${COOKIE}=${state.ticket}`)
      if (!ok) {
        res.writeHead(302, { location: '/login?next=/user/info' })
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ username: 'student1', wrdvpnKey: 'wrdvpnisthebest!', wrdvpnIV: 'wrdvpnisthebest!' }))
    }
    const match = /^\/https\/[0-9a-f]+(\/.*)$/.exec(url.pathname)
    if (!match) {
      res.writeHead(404)
      return res.end('not found')
    }
    const targetPath = match[1]
    const ok = String(req.headers.cookie ?? '').includes(`${COOKIE}=${state.ticket}`)
    if (!ok) {
      res.writeHead(302, { location: '/login?next=/https/x' })
      return res.end()
    }
    const bodyText = await readBody(req)
    const entry = { method: req.method, targetPath, headers: req.headers, body: bodyText }
    state.calls.push(entry)

    if (targetPath === '/a/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }, { id: 'ax', name: 'A extra' }, { id: 'shared' }] }))
    }
    if (targetPath === '/b/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'b1' }, { id: 'shared' }] }))
    }
    if (req.method === 'POST' && (targetPath === '/a/v1/chat/completions' || targetPath === '/b/v1/chat/completions')) {
      const payload = JSON.parse(bodyText)
      state.lastBody = payload
      if (payload.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
        setTimeout(() => {
          res.write('data: {"choices":[{"delta":{"content":"!"}}]}\n\n')
          res.end('data: [DONE]\n\n')
        }, 20)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: payload.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      }))
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `mock has no route ${targetPath}` } }))
  })
  const port = await listen(server)
  return { server, port, state, url: `http://127.0.0.1:${port}` }
}

test('toWebvpnUrl 复现 HFUT 真实的 CAS 加密路径', () => {
  const got = toWebvpnUrl('https://webvpn.hfut.edu.cn', 'http://cas.hfut.edu.cn/cas/login?service=hello')
  assert.equal(
    got,
    'https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421f3f652d22f367d44300d8db9d6562d/cas/login?service=hello',
  )
  const portUrl = toWebvpnUrl('https://webvpn.hfut.edu.cn', 'https://campus.example:8443/v1/models')
  assert.match(portUrl, /^https:\/\/webvpn\.hfut\.edu\.cn\/https-8443\/[0-9a-f]+\/v1\/models$/)
})

test('验证码自动识别默认可选关闭，显式 autoCaptcha=true 才开', () => {
  assert.equal(normalizeConfig({ localApiKey: 'x', upstreams: [] }).webvpn.autoCaptcha, false)
  assert.equal(normalizeConfig({ localApiKey: 'x', upstreams: [], webvpn: { autoCaptcha: true } }).webvpn.autoCaptcha, true)
})

test('网关：聚合模型、路由改写、流式透传、ticket 过期后恢复', async (t) => {
  const mock = await createMock()
  const dir = mkdtempSync(join(tmpdir(), 'hfut-gw-'))
  const gateway = createGateway({
    stateDir: dir,
    config: {
      localApiKey: LOCAL_KEY,
      listen: { host: '127.0.0.1', port: 0 },
      webvpn: {
        baseUrl: mock.url,
        cookieName: COOKIE,
        keepAliveMs: 0,
        firstByteMs: 5000,
        streamIdleMs: 5000,
        heartbeatTimeoutMs: 2000,
        modelsTimeoutMs: 2000,
      },
      upstreams: [
        {
          id: 'a',
          name: '上游 A',
          baseUrl: 'https://campus.example/a/v1',
          apiKey: 'key-a',
          models: [{ id: 'm1', alias: 'alpha-m1', name: 'Alpha M1', contextWindow: 111, maxTokens: 22 }],
        },
        { id: 'b', name: '上游 B', baseUrl: 'https://campus.example/b/v1', apiKey: 'key-b' },
      ],
    },
  })
  t.after(async () => {
    await gateway.stop()
    await new Promise((resolve) => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  const { port } = await gateway.start()
  const base = `http://127.0.0.1:${port}`
  const auth = { authorization: `Bearer ${LOCAL_KEY}`, 'content-type': 'application/json' }

  // 没有本地 key：拒绝
  assert.equal((await fetch(`${base}/v1/models`)).status, 401)

  // 没有 ticket：明确的未登录错误
  let r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'alpha-m1', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(r.status, 401)
  assert.equal((await r.json()).error.type, 'webvpn_not_signed_in')

  await assert.rejects(() => gateway.setTicket('wrong-ticket'))
  await gateway.setTicket('ticket-1')
  assert.equal(gateway.state.username, 'student1')

  // 聚合：配置别名 + A 的发现模型 + B 的发现模型；b 与 a 冲突的 shared 变成 b/shared
  r = await fetch(`${base}/v1/models`, { headers: auth })
  assert.equal(r.status, 200)
  const list = await r.json()
  const ids = list.data.map((m) => m.id)
  assert.deepEqual(ids, ['alpha-m1', 'ax', 'shared', 'b1', 'b/shared'])
  assert.equal(list.data.find((m) => m.id === 'alpha-m1').context_window, 111)
  assert.ok(!ids.includes('m1'), '已配置 alias 的模型不应重复暴露原始 id')

  // 路由到 A：model 被改写成上游原始 id m1，只带 upstream 的 key，不带本地 key
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'alpha-m1', messages: [{ role: 'user', content: 'ping' }], stream: false }),
  })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).choices[0].message.content, 'pong')
  const callA = mock.state.calls.filter((c) => c.targetPath === '/a/v1/chat/completions').at(-1)
  assert.equal(mock.state.lastBody.model, 'm1')
  assert.equal(callA.headers.authorization, 'Bearer key-a')
  assert.ok(!JSON.stringify(callA.headers).includes(LOCAL_KEY))
  assert.equal(callA.headers.cookie, `${COOKIE}=ticket-1`)

  // 用发现出来的模型 ax 也能路由到 A
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'ax', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 200)
  assert.equal(mock.state.lastBody.model, 'ax')

  // B 的模型到 B，且带 B 的 key
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'b1', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 200)
  const callB = mock.state.calls.filter((c) => c.targetPath === '/b/v1/chat/completions').at(-1)
  assert.equal(callB.headers.authorization, 'Bearer key-b')

  // 未知模型
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'nope', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 404)
  assert.equal((await r.json()).error.type, 'unknown_model')

  // SSE 流透传
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'alpha-m1', stream: true, messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/)
  const text = await r.text()
  assert.ok(text.includes('"content":"hi"'))
  assert.ok(text.includes('[DONE]'))

  // 模拟 WebVPN ticket 失效：上游改成只认 ticket-2
  mock.state.ticket = 'ticket-2'
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'alpha-m1', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 401)
  assert.equal((await r.json()).error.type, 'webvpn_session_expired')
  assert.equal(gateway.state.sessionStatus, 'expired')
  assert.equal((await gateway.heartbeat()).status, 'expired')

  // 更新 ticket 后恢复；/__gateway/ticket 也走同一套验证
  assert.equal((await gateway.setTicket('ticket-2')).ok, true)
  assert.equal(gateway.state.sessionStatus, 'ok')
  assert.equal((await gateway.heartbeat()).status, 'ok')
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'alpha-m1', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 200)
  r = await fetch(`${base}/__gateway/ticket`, {
    method: 'POST', headers: auth, body: JSON.stringify({ ticket: `junk=1; ${COOKIE}=ticket-2; other=2` }),
  })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).username, 'student1')
  r = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'alpha-m1', messages: [{ role: 'user', content: 'ping' }] }),
  })
  assert.equal(r.status, 200)

  // 状态端点
  r = await fetch(`${base}/__gateway/status`, { headers: auth })
  assert.equal(r.status, 200)
  const status = await r.json()
  assert.equal(status.session.status, 'ok')
  assert.equal(status.session.username, 'student1')
  assert.ok(Array.isArray(status.upstreams))
})

test('端口自适应：配置的端口被占用时自动用下一个，并写 runtime.json', async (t) => {
  const blocker = http.createServer((req, res) => res.end('occupied'))
  const occupied = await listen(blocker)
  const dir = mkdtempSync(join(tmpdir(), 'hfut-gw-port-'))
  const gateway = createGateway({
    stateDir: dir,
    config: {
      localApiKey: 'port-test-key',
      listen: { host: '127.0.0.1', port: occupied },
      webvpn: { keepAliveMs: 0, heartbeatTimeoutMs: 1000 },
      upstreams: [],
    },
  })
  t.after(async () => {
    await gateway.stop().catch(() => {})
    await new Promise((resolve) => blocker.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  const { port } = await gateway.start()
  assert.equal(port, occupied + 1)
  const runtime = JSON.parse(readFileSync(join(dir, 'runtime.json'), 'utf8'))
  assert.equal(runtime.port, port)
  assert.equal(runtime.pid, process.pid)
  const response = await fetch(`http://127.0.0.1:${port}/__gateway/ping`, {
    headers: { authorization: 'Bearer port-test-key' },
  })
  assert.equal(response.status, 200)
  await gateway.stop()
  assert.equal(existsSync(join(dir, 'runtime.json')), false)
})
