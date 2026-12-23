/**
 * 用 ddddocr（Python + ONNX）自动识别 CAS 的字母数字验证码。
 * ddddocr 是可选的：没安装时 ensureOcr() 会用 pip 装到本目录 .ocr-lib/，
 * 装不上就抛错，让调用方回退到人工弹窗。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_OCR_LIB = join(HERE, 'vendor', 'ocr-lib')
const LIB = process.env.HFUT_DDDDOCR_LIB || DEFAULT_OCR_LIB

/** 优先用仓库 vendor/python-embed 内置的 Windows Python，找不到再用系统 python。 */
function getPython() {
  if (process.env.HFUT_PYTHON) return process.env.HFUT_PYTHON
  if (process.platform === 'win32') {
    const bundled = join(HERE, 'vendor', 'python-embed', 'python.exe')
    if (existsSync(bundled)) return bundled
    return 'python'
  }
  return 'python3'
}

function pyEnv() {
  return { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
}

function probeCode() {
  return `import sys\nsys.path.insert(0, ${JSON.stringify(LIB)})\nimport ddddocr\nprint("OCR_OK")\n`
}

export function hasOcr() {
  try {
    const result = spawnSync(getPython(), ['-c', probeCode()], { encoding: 'utf8', env: pyEnv(), timeout: 60_000 })
    return result.status === 0 && String(result.stdout || '').includes('OCR_OK')
  } catch {
    return false
  }
}

let installed = null
/** @returns {boolean} 本机是否已经能 import ddddocr（缺了可自动 pip 安装）。 */
export function ensureOcr(install = true, log = () => {}) {
  if (installed === true) return true
  if (hasOcr()) { installed = true; return true }
  if (!install) return false
  try {
    log('首次自动识别验证码：正在安装 ddddocr（约 300 MB，可能花一两分钟）…')
    const result = spawnSync(
      getPython(),
      ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', '--target', LIB, 'ddddocr'],
      { encoding: 'utf8', env: pyEnv(), timeout: 300_000 },
    )
    if (result.status !== 0) {
      log(`安装 ddddocr 失败，将回退为人工输入验证码：${String(result.stderr || result.error || '').slice(-200)}`)
      return false
    }
  } catch (error) {
    log(`安装 ddddocr 失败，将回退为人工输入验证码：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  installed = hasOcr()
  return installed
}

/**
 * @param {string} base64 JPEG 验证码
 * @param {(message:string)=>void} [log]
 * @returns {string} 纯字母数字
 */
export function recognizeCaptcha(base64, log = () => {}) {
  if (!ensureOcr(true, log)) throw new Error('没有可用的验证码识别器（Python + ddddocr）')
  const image = join(tmpdir(), `hfut-captcha-${process.pid}-${Date.now()}.jpg`)
  writeFileSync(image, Buffer.from(base64, 'base64'))
  try {
    const code = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(LIB)})`,
      'import ddddocr',
      'ocr = ddddocr.DdddOcr(show_ad=False)',
      "print(ocr.classification(open(sys.argv[1], 'rb').read()))",
    ].join('\n')
    const result = spawnSync(getPython(), ['-c', code, image], { encoding: 'utf8', env: pyEnv(), timeout: 60_000 })
    if (result.status !== 0) throw new Error(`OCR 进程失败：${String(result.stderr || result.error || '').slice(-200)}`)
    const text = String(result.stdout || '').replace(/[^0-9A-Za-z]/g, '')
    if (!text) throw new Error('OCR 没有识别出字符')
    return text
  } finally {
    try { rmSync(image, { force: true }) } catch {}
  }
}
