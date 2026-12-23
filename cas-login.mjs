/**
 * 自动 CAS 登录：启动一个只用于登录的 headless Edge/Chrome，
 * 让统一认证页面自己的 JS 生成 SESSION / LOGIN_FLAVORING 等 cookie，
 * 填入账号密码，处理图片验证码（回调让用户输入），最后把 wengine ticket 读回来。
 *
 * 不绕过验证码；验证码由 promptCaptcha 回调交给用户输入。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

export const CAS_LOGIN_URL = 'https://webvpn.hfut.edu.cn/login?cas_login=true'
export const CAS_COOKIE_NAME = 'wengine_vpn_ticketwebvpn_hfut_edu_cn'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function findBrowser() {
  const env = process.env.HFUT_BROWSER_PATH
  if (env && existsSync(env)) return env
  const local = process.env.LOCALAPPDATA || ''
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        local ? join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
        local ? join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ]
  return candidates.find((candidate) => candidate && existsSync(candidate)) || ''
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitUntil(check, { timeoutMs = 30_000, intervalMs = 300, label = '等待超时' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label}${lastError ? `：${lastError.message}` : ''}`)
}

class PageSession {
  constructor(ws) {
    this.ws = ws
    this.nextId = 0
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(event.data) } catch { return }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)))
        else resolve(message.result)
      }
      if (message.method === 'Page.javascriptDialogOpening') {
        // 统一认证页的正常提示很少，遇到弹窗就接受，避免卡住。
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
      }
    })
  }

  send(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }
      }, 30_000).unref?.()
    })
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || '页面脚本执行失败')
    }
    return result.result?.value
  }

  async cookies(urls) {
    const result = await this.send('Network.getCookies', urls ? { urls } : {})
    return result.cookies ?? []
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 }) } catch {}
  } else {
    try { child.kill('SIGKILL') } catch {}
  }
}

async function connectPage(port) {
  let pages = []
  await waitUntil(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`)
    pages = await response.json()
    return pages.some((p) => p.type === 'page')
  }, { timeoutMs: 20_000, label: '浏览器没有在 20 秒内就绪' })
  const page = pages.find((p) => p.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('连接无头浏览器 CDP 失败')), { once: true })
  })
  const session = new PageSession(ws)
  await session.send('Page.enable')
  await session.send('Runtime.enable')
  await session.send('Network.enable')
  return session
}

/** 从 Network.getCookies 结果里找到 wengine ticket。 */
function pickTicket(cookies, cookieName) {
  return cookies.find((c) => c.name === cookieName)?.value ?? cookies.find((c) => c.name.startsWith('wengine_vpn_ticket'))?.value ?? ''
}

async function ticketIsValid(baseUrl, cookieName, ticket) {
  if (!ticket) return false
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/user/info`, {
      headers: { accept: 'application/json', cookie: `${cookieName}=${ticket}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status >= 300) return false
    const info = await response.json().catch(() => null)
    return Boolean(info && (info.username || info.wrdvpnKey))
  } catch {
    return false
  }
}

function shortText(text, limit = 200) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
}

/**
 * 运行一次 CAS 自动登录。
 *
 * @param {object} options
 * @param {string} options.username
 * @param {string} options.password
 * @param {(image:{base64:string}) => Promise<string>} options.promptCaptcha
 * @param {string} [options.baseUrl]
 * @param {string} [options.cookieName]
 * @param {(message:string)=>void} [options.log]
 * @returns {Promise<{ticket:string, username:string}>}
 */
export async function browserCasLogin(options) {
  const {
    username,
    password,
    promptCaptcha,
    baseUrl = 'https://webvpn.hfut.edu.cn',
    cookieName = CAS_COOKIE_NAME,
    log = () => {},
    timeoutMs = 60_000,
  } = options
  if (!username || !password) throw new Error('自动登录需要先配置 WebVPN 账号和密码')
  if (typeof promptCaptcha !== 'function') throw new Error('还没有验证码输入方式')

  const browser = findBrowser()
  if (!browser) throw new Error('没找到 Edge / Chrome；可设置环境变量 HFUT_BROWSER_PATH 指向浏览器可执行文件')

  const port = await freePort()
  const profileDir = mkdtempSync(join(tmpdir(), 'hfut-cas-browser-'))
  const child = spawn(browser, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--window-size=900,900',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })

  let page = null
  try {
    page = await connectPage(port)
    const loginUrl = new URL('/login?cas_login=true', baseUrl).href
    await page.send('Page.navigate', { url: loginUrl })

    await waitUntil(
      () => page.evaluate('!!document.querySelector("#username") && !!document.querySelector("#pwd")'),
      { timeoutMs: 45_000, label: 'CAS 统一认证页面没有加载出来' },
    )
    log('CAS 登录页已加载')

    // 页面加载后由 checkInitParams 决定是否显示验证码；等它的结果回来。
    await waitUntil(
      () => page.evaluate('typeof isCodeShow !== "undefined" && isCodeShow === true'),
      { timeoutMs: 5000 },
    ).catch(() => {})
    const needCaptcha = await page.evaluate(
      'typeof isCodeShow !== "undefined" ? Boolean(isCodeShow) : !document.querySelector("#required-code")',
    )

    const baseCookies = await page.cookies([`${baseUrl.replace(/\/+$/, '')}/`]).catch(() => [])
    const ticketBefore = pickTicket(baseCookies, cookieName)

    let captcha = ''
    if (needCaptcha) {
      log('本次 CAS 登录需要输入图片验证码')
      const image = await page.evaluate(`(async () => {
        const img = document.querySelector('#code-page')
        if (!img) return ''
        img.src = img.src + (img.src.includes('?') ? '&' : '?') + 't=' + Date.now()
        await new Promise((resolve) => { if (img.complete) resolve(); else img.onload = img.onerror = resolve })
        const r = await fetch(img.src, { credentials: 'include', cache: 'no-store' })
        const blob = await r.blob()
        return await new Promise((resolve) => {
          const fr = new FileReader()
          fr.onload = () => resolve(String(fr.result).split(',')[1] || '')
          fr.onerror = () => resolve('')
          fr.readAsDataURL(blob)
        })
      })()`)
      if (!image) throw new Error('没有拿到 CAS 验证码图片')
      captcha = String(await promptCaptcha({ base64: image }) ?? '').trim()
      if (!captcha) throw new Error('没有输入验证码')
      log('收到验证码，提交登录表单')
    }

    // 交给页面自己的函数填表单、加密密码并提交（加密密钥是页面自己设置的 LOGIN_FLAVORING cookie）。
    const fillAndSubmit = `(() => {
      const set = (id, value) => {
        const el = document.getElementById(id)
        if (!el) return false
        el.value = value
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      }
      set('username', ${JSON.stringify(username)})
      set('pwd', ${JSON.stringify(password)})
      ${needCaptcha ? "set('capcha', " + JSON.stringify(captcha) + ")" : ''}
      const button = document.getElementById('sb2')
      if (!button) return false
      button.click()
      return true
    })()`
    let filled = true
    try {
      filled = await page.evaluate(fillAndSubmit)
    } catch {
      // 点击登录按钮可能立刻开始导航，旧执行上下文被销毁，这是正常的。
    }
    if (!filled) throw new Error('CAS 登录页找不到登录按钮，页面结构可能变了')

    const deadline = Date.now() + timeoutMs
    let sawLoginPage = false
    let lastError = ''
    while (Date.now() < deadline) {
      await sleep(700)
      let state = null
      try {
        const raw = await page.evaluate(
          'JSON.stringify({href: location.href, text: (document.body && document.body.innerText || "").slice(0, 1500)})',
        )
        state = JSON.parse(raw || '{}')
      } catch {
        continue // page navigating, execution context destroyed
      }
      const text = String(state.text || '')
      const errorMessage = (text.match(/(验证码[^\n。]{0,20}(错误|不正确|失效|过期)[^\n。]{0,20}|密码[^\n。]{0,12}(错误|不正确)|账号[^\n。]{0,20}(错误|不存在|被锁定)[^\n。]{0,30})/) || [])[1]
      if (errorMessage) {
        lastError = shortText(errorMessage)
        if (!sawLoginPage) sawLoginPage = true
        break
      }
      if (String(state.href || '').includes('/cas/login')) sawLoginPage = true

      const cookies = await page.cookies([`${baseUrl.replace(/\/+$/, '')}/`]).catch(() => [])
      const candidate = pickTicket(cookies, cookieName)
      if (candidate && candidate !== ticketBefore && await ticketIsValid(baseUrl, cookieName, candidate)) {
        const info = await fetch(`${baseUrl.replace(/\/+$/, '')}/user/info`, {
          headers: { accept: 'application/json', cookie: `${cookieName}=${candidate}` },
        }).then((r) => r.json()).catch(() => ({}))
        return { ticket: candidate, username: info?.username || username }
      }
    }

    if (lastError) throw new Error(`CAS 登录未通过：${lastError}`)
    throw new Error('CAS 登录没有完成（可能账号密码不对/验证码不对/需要额外的二次验证）')
  } finally {
    try { page?.close() } catch {}
    killTree(child)
    try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
  }
}

/** 把 base64 图片存到临时文件，方便 Windows 弹窗或人工打开。 */
export function saveCaptchaImage(base64, path) {
  writeFileSync(path, Buffer.from(base64, 'base64'))
  return path
}
