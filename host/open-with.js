/**
 * 系统文件关联（"IDE编程 Open"）。
 *
 * 目标：安装插件后，用户在 Finder/资源管理器里右键文件 →「打开方式」能看到「IDE编程」；
 * 选中后唤起 DSH，插件读到 pending 请求 → 自动进入 IDE（工作区 = 文件所在目录）并打开文件。
 *
 * macOS 实现：在 ~/Applications 生成一个极薄的 .app 包装（AppleScript applet），
 * 注册 LaunchServices 文档类型；不修改 DSH 本体、不需要管理员权限。
 * Windows/Linux 的实现留待后续补充（当前 route 返回 supported:false）。
 */
import { execFile } from 'node:child_process'
import { access, cp, mkdir, readFile, realpath, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants, readFileSync, watch } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ApiError, badRequest } from './context.js'
import { debugLog } from './dev.js'

const run = promisify(execFile)
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version ?? '0')
  } catch {
    return '0'
  }
})()
const PENDING_DIR = join(homedir(), '.dsh')
const PENDING_FILE = join(PENDING_DIR, 'ide-open-pending.txt')
const OPENER_ID = 'com.ide-code.opener'
const OPENER_NAME = 'IDE编程'
const OPENER_APP = join(homedir(), 'Applications', 'IdeCodeOpen.app')

/** 注册到「打开方式」的文件扩展名：常见的编程/文本/HTML/Markdown。 */
export const OPEN_WITH_EXTENSIONS = [
  'md', 'markdown', 'mdx', 'txt', 'text', 'log', 'rst', 'adoc',
  'json', 'jsonc', 'json5', 'yml', 'yaml', 'toml', 'ini', 'conf', 'env',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'astro',
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less',
  'py', 'pyw', 'rb', 'php', 'phtml', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'm', 'mm',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hxx', 'cs', 'fs', 'vb',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'proto', 'tf', 'hcl', 'lua', 'pl', 'pm', 'r', 'dart', 'ex', 'exs',
  'xml', 'svg', 'csv', 'tsv', 'gitignore', 'editorconfig',
]

let installPromise = null

async function exists(path) {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

async function plistJson(path) {
  const { stdout } = await run('plutil', ['-convert', 'json', '-o', '-', path], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 })
  return JSON.parse(stdout)
}

async function writePlist(path, value) {
  const jsonPath = `${path}.json`
  await writeFile(jsonPath, JSON.stringify(value), 'utf8')
  await run('plutil', ['-convert', 'xml1', jsonPath], { timeout: 10000 })
  await rename(jsonPath, path)
}

/** 生成 AppleScript applet：接收 Finder 的打开事件，把路径写入 pending 并唤起 DSH。 */
function openerScript() {
  return [
    'on open theFiles',
    '  set homePath to POSIX path of (path to home folder)',
    '  set dirPath to homePath & ".dsh"',
    '  set outPath to dirPath & "/ide-open-pending.txt"',
    '  try',
    '    do shell script "mkdir -p " & quoted form of dirPath',
    '    set fh to open for access (POSIX file outPath) with write permission',
    '    set eof fh to 0',
    '    repeat with f in theFiles',
    '      write ((POSIX path of f) & linefeed) to fh as «class utf8»',
    '    end repeat',
    '    close access fh',
    '  end try',
    '  try',
    '    do shell script "open -b com.deepseek.dsh \'dsh://open\'"',
    '  on error',
    '    try',
    '      do shell script "open -a \'DeepSeek Harness\' \'dsh://open\'"',
    '    end try',
    '  end try',
    'end open',
  ].join('\r')
}

async function buildOpenerApp() {
  const tmpScript = join(tmpdir(), `ide-code-open-${process.pid}-${Date.now()}.applescript`)
  const tmpApp = join(tmpdir(), `IdeCodeOpen-${process.pid}-${Date.now()}.app`)
  try {
    await writeFile(tmpScript, openerScript(), 'utf8')
    await rm(tmpApp, { recursive: true, force: true })
    await run('osacompile', ['-o', tmpApp, tmpScript], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 })
    const infoPath = join(tmpApp, 'Contents', 'Info.plist')
    const info = await plistJson(infoPath)
    info.CFBundleIdentifier = OPENER_ID
    info.CFBundleName = OPENER_NAME
    info.CFBundleDisplayName = OPENER_NAME
    info.CFBundleShortVersionString = PLUGIN_VERSION
    info.CFBundleVersion = PLUGIN_VERSION
    info.LSUIElement = true
    info.NSHumanReadableCopyright = 'IDE编程 · AI 辅助（dsh-ide-code）'
    info.CFBundleDocumentTypes = [{
      CFBundleTypeName: 'IDE编程文档',
      CFBundleTypeRole: 'Editor',
      LSHandlerRank: 'Alternate',
      CFBundleTypeExtensions: OPEN_WITH_EXTENSIONS,
    }]
    await writePlist(infoPath, info)
    try {
      await run('codesign', ['--force', '--deep', '-s', '-', tmpApp], { timeout: 30000 })
    } catch {
      /* ad-hoc 签名失败不阻塞 */
    }
    await mkdir(dirname(OPENER_APP), { recursive: true })
    await rm(OPENER_APP, { recursive: true, force: true })
    await cp(tmpApp, OPENER_APP, { recursive: true })
  } finally {
    await rm(tmpScript, { force: true }).catch(() => {})
    await rm(tmpApp, { recursive: true, force: true }).catch(() => {})
  }
}

async function lsregister(path, unregister = false) {
  const candidates = [
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister',
  ]
  let binary = ''
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      binary = candidate
      break
    }
  }
  if (binary === '') return false
  await run(binary, unregister ? ['-u', path] : ['-f', path], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }).catch(() => undefined)
  return true
}

/** 确保 macOS 打开器已安装/更新（幂等）。 */
async function ensureMacOpener() {
  if (process.platform !== 'darwin') return { supported: false, installed: false, reason: '目前仅支持 macOS' }
  if (installPromise !== null) return installPromise
  installPromise = (async () => {
    let installed = false
    let currentVersion = ''
    if (await exists(join(OPENER_APP, 'Contents', 'Info.plist'))) {
      installed = true
      try {
        currentVersion = String((await plistJson(join(OPENER_APP, 'Contents', 'Info.plist'))).CFBundleVersion ?? '')
      } catch {
        currentVersion = ''
      }
    }
    if (installed !== true || currentVersion !== PLUGIN_VERSION) {
      await buildOpenerApp()
      installed = true
    }
    await lsregister(OPENER_APP)
    return { supported: true, installed: true, appPath: OPENER_APP, version: PLUGIN_VERSION, extensions: OPEN_WITH_EXTENSIONS.length }
  })().finally(() => {
    installPromise = null
  })
  return installPromise
}

/** 读取 pending 打开请求；不删除，等客户端处理成功后 open.ack 再删（避免启动竞态丢请求）。 */
async function readPending() {
  if (!(await exists(PENDING_FILE))) return { token: '', entries: [] }
  const info = await stat(PENDING_FILE).catch(() => null)
  if (info === null) return { token: '', entries: [] }
  /* 超过 2 分钟的旧请求直接过期，避免反复打开很久以前误触的文件 */
  if (Date.now() - info.mtimeMs > 120000) {
    await rm(PENDING_FILE, { force: true }).catch(() => {})
    return { token: '', entries: [] }
  }
  const token = `${Math.round(info.mtimeMs)}:${info.size}`
  let text = ''
  try {
    text = await readFile(PENDING_FILE, 'utf8')
  } catch {
    text = ''
  }
  const paths = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && isAbsolute(line))
  const entries = []
  for (const path of paths.slice(0, 20)) {
    /* 打开器拿到的路径可能含 symlink/大小写差异；项目根是 realpath，
       这里统一 canonical 化，客户端才能算出正确的相对路径。 */
    const canonical = await realpath(path).catch(() => path)
    const detail = await stat(canonical).catch(() => null)
    if (detail === null) continue
    entries.push({ path: canonical, kind: detail.isDirectory() ? 'dir' : 'file' })
  }
  return { token, entries }
}

/** 客户端处理成功后确认该请求，Host 才删除 pending 文件。 */
async function ackPending(token) {
  const info = await stat(PENDING_FILE).catch(() => null)
  if (info === null) return { ok: false, reason: 'missing' }
  const current = `${Math.round(info.mtimeMs)}:${info.size}`
  if (typeof token === 'string' && token !== '' && token !== current) return { ok: false, reason: 'stale' }
  await rm(PENDING_FILE, { force: true }).catch(() => {})
  return { ok: true }
}

export function register(router) {
  router.method('open.pending', async () => {
    if (process.platform !== 'darwin') return { supported: false, token: '', entries: [] }
    const pending = await readPending()
    if (pending.entries.length > 0) {
      try { debugLog(`open-pending entries=${pending.entries.length} token=${pending.token} paths=${pending.entries.map((entry) => entry.path).join('|')}`) } catch { /* ignore */ }
    }
    return { supported: true, ...pending }
  })
  router.method('open.ack', async (body) => {
    if (process.platform !== 'darwin') return { ok: false }
    const result = await ackPending(typeof body?.token === 'string' ? body.token : '')
    try { debugLog(`open-ack token=${String(body?.token ?? '')} ok=${result.ok === true} reason=${result.reason ?? ''}`) } catch { /* ignore */ }
    return result
  })
  /* 事件推送：客户端连上后先发当前 pending，再 fs.watch 监听；不再由客户端轮询文件。 */
  router.stream('open.watch', async (body, context = {}) => {
    const send = typeof context.send === 'function' ? context.send : () => {}
    const signal = context.signal
    if (process.platform !== 'darwin') {
      try { send({ type: 'unsupported' }) } catch { /* ignore */ }
      return
    }
    await mkdir(PENDING_DIR, { recursive: true }).catch(() => {})
    let stopped = false
    let watcher = null
    let debounce = null
    let finish = null
    const emit = async () => {
      if (stopped) return
      const pending = await readPending().catch(() => ({ token: '', entries: [] }))
      if (stopped || pending.entries.length === 0) return
      try {
        send({ type: 'pending', token: pending.token, entries: pending.entries })
        debugLog(`open-watch emit entries=${pending.entries.length} token=${pending.token} paths=${pending.entries.map((entry) => entry.path).join('|')}`)
      } catch {
        /* 客户端已断开 */
      }
    }
    const stop = () => {
      stopped = true
      if (debounce !== null) {
        clearTimeout(debounce)
        debounce = null
      }
      if (watcher !== null) {
        try { watcher.close() } catch { /* ignore */ }
        watcher = null
      }
      if (signal !== undefined && signal !== null && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', stop) } catch { /* ignore */ }
      }
      if (typeof finish === 'function') finish()
    }
    if (signal !== undefined && signal !== null) {
      if (signal.aborted === true) return
      signal.addEventListener('abort', stop, { once: true })
    }
    await emit()
    try {
      watcher = watch(PENDING_DIR, { persistent: true }, (eventType, filename) => {
        if (filename !== null && filename !== undefined && basename(String(filename)) !== basename(PENDING_FILE)) return
        if (debounce !== null) clearTimeout(debounce)
        debounce = setTimeout(() => {
          debounce = null
          void emit()
        }, 80)
      })
      watcher.on?.('error', () => stop())
    } catch (error) {
      debugLog(`open-watch error=${String(error instanceof Error ? error.message : error)}`)
    }
    await new Promise((resolve) => {
      finish = resolve
      if (stopped) {
        finish()
        return
      }
      if (signal !== undefined && signal !== null && signal.aborted === true) stop()
    })
  })

  router.method('open.ensure', async () => {
    if (process.platform !== 'darwin') return { supported: false, installed: false, reason: '目前仅支持 macOS' }
    return ensureMacOpener()
  })
  router.method('open.status', async () => {
    if (process.platform !== 'darwin') return { supported: false, installed: false }
    return {
      supported: true,
      installed: await exists(OPENER_APP),
      appPath: OPENER_APP,
      pendingPath: PENDING_FILE,
      extensions: OPEN_WITH_EXTENSIONS.length,
    }
  })
  router.method('open.uninstall', async () => {
    if (process.platform !== 'darwin') return { ok: false, reason: '目前仅支持 macOS' }
    await lsregister(OPENER_APP, true)
    await rm(OPENER_APP, { recursive: true, force: true })
    return { ok: true }
  })
}
