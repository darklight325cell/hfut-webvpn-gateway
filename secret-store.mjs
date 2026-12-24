/**
 * Windows DPAPI 凭据保护（与 hfut-ai-proxy 的凭据存储思路一致）。
 *
 * config.json 中的 webvpn.password 与 upstreams[].apiKey 在 Windows 上以
 * `dpapi:<base64>` 形式落盘，只有当前 Windows 用户能解密；内存中的运行时
 * 配置仍然是明文，调用方不需要关心存储格式。非 Windows 系统保持明文，
 * 与旧版 config.json 完全兼容（读到非 dpapi: 前缀的值原样返回）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import process from 'node:process'

const PREFIX = 'dpapi:'
const PS = process.env.SystemRoot
  ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  : 'powershell.exe'

const PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  "$s = [Environment]::GetEnvironmentVariable('HFUT_DPAPI_INPUT')",
  "$b = [System.Text.Encoding]::UTF8.GetBytes($s)",
  '$e = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($e))',
].join('; ')

const UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  "$s = [Environment]::GetEnvironmentVariable('HFUT_DPAPI_INPUT')",
  '$b = [Convert]::FromBase64String($s)',
  '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '$utf8 = New-Object System.Text.UTF8Encoding($false)',
  '[Console]::OutputEncoding = $utf8',
  '[Console]::Out.Write($utf8.GetString($p))',
].join('; ')

export function isProtectedSecret(value) {
  return typeof value === 'string' && value.startsWith(PREFIX)
}

function runPowerShell(script, input) {
  if (!existsSync(PS) && PS !== 'powershell.exe') {
    throw new Error(`找不到 Windows PowerShell：${PS}`)
  }
  const result = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HFUT_DPAPI_INPUT: input },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const err = String(result.stderr || '').trim().split(/\r?\n/).slice(-1)[0] || `exit ${result.status}`
    throw new Error(`Windows DPAPI 调用失败：${err}`)
  }
  return result.stdout
}

/** 把明文加密为 dpapi:<base64>；空串原样返回。 */
export function protectSecret(plain) {
  if (plain === undefined || plain === null || plain === '') return ''
  const text = String(plain)
  if (isProtectedSecret(text)) return text
  if (process.platform !== 'win32') return text
  return PREFIX + runPowerShell(PROTECT_SCRIPT, text).trim()
}

/** 把 dpapi:<base64> 解密为明文；旧配置里的明文原样返回。 */
export function revealSecret(value) {
  if (value === undefined || value === null || value === '') return ''
  const text = String(value)
  if (!isProtectedSecret(text)) return text
  if (process.platform !== 'win32') {
    throw new Error('配置中的密文需要 Windows DPAPI 才能解密（请在同一台 Windows 电脑、同一 Windows 用户下运行）')
  }
  return runPowerShell(UNPROTECT_SCRIPT, text.slice(PREFIX.length))
}

/**
 * 返回用于落盘的副本：密码与每个上游的 apiKey 加密。
 * 不修改入参，调用方内存里的 runtime config 继续使用明文。
 */
export function protectConfigSecrets(config) {
  const out = structuredClone(config)
  if (out.webvpn) out.webvpn.password = protectSecret(out.webvpn.password)
  if (Array.isArray(out.upstreams)) {
    for (const up of out.upstreams) up.apiKey = protectSecret(up.apiKey)
  }
  return out
}

/** 返回可用于运行时的副本（解密后的凭据）。 */
export function revealConfigSecrets(config) {
  const out = structuredClone(config)
  if (out.webvpn) out.webvpn.password = revealSecret(out.webvpn.password)
  if (Array.isArray(out.upstreams)) {
    for (const up of out.upstreams) up.apiKey = revealSecret(up.apiKey)
  }
  return out
}

/** 旧版 config.json 的明文密码 / 上游 Key 是否还存在（用于启动时自动迁移）。 */
export function hasPlaintextSecrets(config) {
  const values = [config?.webvpn?.password]
  if (Array.isArray(config?.upstreams)) for (const up of config.upstreams) values.push(up?.apiKey)
  return values.some((value) => typeof value === 'string' && value.length > 0 && !isProtectedSecret(value))
}

export const SECRET_PREFIX = PREFIX
