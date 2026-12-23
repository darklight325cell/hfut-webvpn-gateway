/**
 * 本地 Web 控制台静态资源与回环安全校验（零第三方依赖）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const UI_HTML_PATH = join(HERE, 'ui', 'index.html')

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

let cachedHtml = null

function parseHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** 校验 Host 头是否指向本机回环地址，防止 DNS 重绑定。 */
export function isAllowedLocalHost(hostHeader) {
  if (!hostHeader) return true
  const raw = String(hostHeader).trim()
  if (!raw) return true
  const hostname = parseHostname(`http://${raw}`)
  return LOOPBACK_HOSTS.has(hostname)
}

/** 校验 Origin 头为空或来自本机回环地址，防止网页跨站 CSRF。 */
export function isAllowedOrigin(originHeader) {
  if (originHeader === undefined || originHeader === null) return true
  const raw = String(originHeader).trim()
  if (!raw) return true
  const hostname = parseHostname(raw)
  return LOOPBACK_HOSTS.has(hostname)
}

/** 读取并缓存内置控制台页面 ui/index.html。 */
export function loadUiHtml() {
  if (cachedHtml !== null) return cachedHtml
  const html = readFileSync(UI_HTML_PATH, 'utf8')
  cachedHtml = html
  return html
}
