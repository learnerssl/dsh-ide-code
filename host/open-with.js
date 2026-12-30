/**
 * 系统文件关联（"IDE编程 Open"）。
 *
 * 目标：安装插件后，用户在 Finder/资源管理器里右键文件 →「打开方式」能看到「IDE编程」；
 * 选中后唤起 DSH，插件读到 pending 请求 → 自动进入 IDE（工作区 = 文件所在目录）并打开文件。
 *
 * macOS 实现：在 ~/Applications 生成一个极薄的 .app 包装（AppleScript applet），
 * 注册 LaunchServices 文档类型；不修改 DSH 本体、不需要管理员权限。
 * Windows 实现：在 %LOCALAPPDATA%\IdeCodeOpen 生成一个 PowerShell 启动脚本，向
 * HKCU\Software\Classes\*\shell 写一个右键菜单项（用户级注册表，不需要管理员权限，
 * 不抢默认打开方式）；Linux 仍返回 supported:false。
 */
import { access, cp, mkdir, readFile, realpath, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants, readFileSync, watch } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApiError, badRequest } from './context.js'
import { debugLog } from './dev.js'
import { runCommand as run } from './process-utils.js'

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
const WIN_LAUNCHER_DIR = join(process.env.LOCALAPPDATA || homedir(), 'IdeCodeOpen')
const WIN_SCRIPT = join(WIN_LAUNCHER_DIR, 'open.ps1')
export const WIN_VERB_KEY = 'HKCU:\\Software\\Classes\\*\\shell\\IdeCodeOpen'

/** 「系统打开」只在 macOS / Windows 上有实现。 */
const platformSupported = () => process.platform === 'darwin' || process.platform === 'win32'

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

const installPromises = new Map()

const defaultDeps = {
  platform: process.platform,
  fs: { access, cp, mkdir, readFile, rename, rm, stat, writeFile },
  run,
  openerApp: OPENER_APP,
  winLauncherDir: WIN_LAUNCHER_DIR,
  winScript: WIN_SCRIPT,
  winVerbKey: WIN_VERB_KEY,
  openerName: OPENER_NAME,
}

async function exists(path, fsImpl = defaultDeps.fs) {
  try {
    await fsImpl.access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

async function plistJson(path, deps = defaultDeps) {
  const { stdout } = await deps.run('plutil', ['-convert', 'json', '-o', '-', path], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 })
  return JSON.parse(stdout)
}

async function writePlist(path, value, deps = defaultDeps) {
  const jsonPath = `${path}.json`
  await deps.fs.writeFile(jsonPath, JSON.stringify(value), 'utf8')
  await deps.run('plutil', ['-convert', 'xml1', jsonPath], { timeout: 10000 })
  await deps.fs.rename(jsonPath, path)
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
    '    repeat with f in theFiles',
    '      write ((POSIX path of f) & linefeed) to fh as «class utf8» starting at eof',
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

/**
 * 安装判定：Info.plist 可解析且版本匹配，CFBundleExecutable 指向的 MacOS 可执行文件存在。
 * 只看 Info.plist 会把覆盖安装中断留下的半成品当已安装，后续 ensure 永远跳过修复。
 */
export async function isMacOpenerComplete(appPath, version = PLUGIN_VERSION, deps = defaultDeps) {
  const infoPath = join(appPath, 'Contents', 'Info.plist')
  if (!(await exists(infoPath, deps.fs))) return false
  let info
  try {
    info = await plistJson(infoPath, deps)
  } catch {
    return false
  }
  if (String(info?.CFBundleVersion ?? '') !== String(version)) return false
  const executable = typeof info?.CFBundleExecutable === 'string' ? info.CFBundleExecutable.trim() : ''
  if (executable === '' || executable === '.' || executable === '..' || executable.includes('/') || executable.includes('\\')) return false
  try {
    return (await deps.fs.stat(join(appPath, 'Contents', 'MacOS', executable))).isFile()
  } catch {
    return false
  }
}

async function buildOpenerApp(deps = defaultDeps) {
  const f = deps.fs
  const appPath = deps.openerApp
  const parent = dirname(appPath)
  const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tmpScript = join(tmpdir(), `ide-code-open-${tag}.applescript`)
  /* 与目标同目录，rename 才是同卷原子操作；在旁路构造完整并校验通过前不动旧 app。 */
  const tmpApp = join(parent, `.IdeCodeOpen-${tag}.app`)
  const backupApp = join(parent, `.IdeCodeOpen-${tag}.old.app`)
  try {
    await f.writeFile(tmpScript, openerScript(), 'utf8')
    await f.mkdir(parent, { recursive: true })
    await f.rm(tmpApp, { recursive: true, force: true })
    await deps.run('osacompile', ['-o', tmpApp, tmpScript], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 })
    const infoPath = join(tmpApp, 'Contents', 'Info.plist')
    const info = await plistJson(infoPath, deps)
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
    await writePlist(infoPath, info, deps)
    try {
      await deps.run('codesign', ['--force', '--deep', '-s', '-', tmpApp], { timeout: 30000 })
    } catch {
      /* Apple Silicon 强制校验签名：Info.plist 改写后签名失败却继续安装，会得到装好却打不开的 app。 */
      throw new Error('打开器签名失败，已保留原版本')
    }
    if (!(await isMacOpenerComplete(tmpApp, PLUGIN_VERSION, deps))) throw new Error('生成的打开器不完整')
    let hadOld = false
    try {
      await f.rename(appPath, backupApp)
      hadOld = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    try {
      await f.rename(tmpApp, appPath)
    } catch (error) {
      if (hadOld) await f.rename(backupApp, appPath).catch(() => {})
      throw error
    }
    if (hadOld) await f.rm(backupApp, { recursive: true, force: true }).catch(() => {})
  } finally {
    await f.rm(tmpScript, { force: true }).catch(() => {})
    await f.rm(tmpApp, { recursive: true, force: true }).catch(() => {})
    /* 替换失败且回滚也失败时，backupApp 是旧版唯一副本，保留它，绝不删除。 */
  }
}

async function lsregister(path, unregister = false, deps = defaultDeps) {
  const candidates = [
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister',
  ]
  let binary = ''
  for (const candidate of candidates) {
    if (await exists(candidate, deps.fs)) {
      binary = candidate
      break
    }
  }
  if (binary === '') return false
  await deps.run(binary, unregister ? ['-u', path] : ['-f', path], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }).catch(() => undefined)
  return true
}

/** 确保 macOS 打开器已安装/更新（幂等）。 */
export async function ensureMacOpener(deps = defaultDeps) {
  if (deps.platform !== 'darwin') return { supported: false, installed: false, reason: '目前仅支持 macOS' }
  const key = `mac:${deps.openerApp}`
  if (installPromises.has(key)) return installPromises.get(key)
  const promise = (async () => {
    if (!(await isMacOpenerComplete(deps.openerApp, PLUGIN_VERSION, deps))) {
      await buildOpenerApp(deps)
    }
    await lsregister(deps.openerApp, false, deps)
    return { supported: true, installed: true, appPath: deps.openerApp, version: PLUGIN_VERSION, extensions: OPEN_WITH_EXTENSIONS.length }
  })().finally(() => {
    installPromises.delete(key)
  })
  installPromises.set(key, promise)
  return promise
}

/**
 * Windows 打开器脚本：Explorer 把被点文件的路径作为参数传进来，写进 pending 并唤起 DSH。
 * 用 [IO.File]::WriteAllLines 而不是 Set-Content -Encoding UTF8 —— 后者（PowerShell 5）会写 BOM，
 * readPending 里 isAbsolute 会因首行带 BOM 而判为无效。
 *
 * 多选时 Explorer 会对每个文件各起一次命令，多个 PowerShell 进程共用同一个 pending 文件。
 * 所以写入必须拿跨进程独占锁、读出旧行、追加本次路径再整体写回；只用追加仍会丢并发写入。
 */
export function windowsOpenScript() {
  return [
    'param([string]$Path)',
    "$dir = Join-Path $env:USERPROFILE '.dsh'",
    'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
    "$file = Join-Path $dir 'ide-open-pending.txt'",
    "$lockFile = Join-Path $dir 'ide-open-pending.lock'",
    'if ([string]::IsNullOrWhiteSpace($Path)) { exit 0 }',
    '$lock = $null',
    'for ($i = 0; $i -lt 100; $i++) {',
    '  try {',
    '    $lock = [IO.File]::Open($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)',
    '    break',
    '  } catch {',
    '    Start-Sleep -Milliseconds 50',
    '  }',
    '}',
    'if ($lock -eq $null) { exit 1 }',
    'try {',
    '  $lines = @()',
    '  if (Test-Path -LiteralPath $file) { $lines = @([IO.File]::ReadAllLines($file)) }',
    '  $lines = @($lines | Where-Object { -not [string]::IsNullOrEmpty($_) })',
    '  if (-not ($lines -ccontains $Path)) { $lines += $Path }',
    '  [IO.File]::WriteAllLines($file, $lines)',
    '} finally {',
    '  if ($lock -ne $null) { $lock.Dispose() }',
    '}',
    "Start-Process 'dsh://open'",
  ].join('\r\n')
}

/** 注册表里记录的命令行：`%1` 是 Explorer 传进来的文件路径。 */
export function windowsOpenCommand(scriptPath = WIN_SCRIPT) {
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}" "%1"`
}

/** 现有注册项里的版本号与 command 默认值；空串表示没注册过。 */
async function readWinRegistry(deps = defaultDeps) {
  try {
    const { stdout } = await deps.run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `$k = Get-ItemProperty -Path '${deps.winVerbKey}' -ErrorAction SilentlyContinue; $c = Get-ItemProperty -Path '${deps.winVerbKey}\\command' -ErrorAction SilentlyContinue; [pscustomobject]@{ version = [string]$k.IdeCodeVersion; command = [string]$c.'(default)' } | ConvertTo-Json -Compress`],
      { timeout: 10000, maxBuffer: 1024 * 1024 },
    )
    const parsed = JSON.parse(String(stdout).trim() || '{}')
    return {
      version: typeof parsed?.version === 'string' ? parsed.version : '',
      command: typeof parsed?.command === 'string' ? parsed.command : '',
    }
  } catch {
    /* 没有 powershell.exe（极端精简版 Windows）当未注册处理 */
    return { version: '', command: '' }
  }
}

/** 完整性判定：脚本存在 + 注册表版本匹配 + command 默认值非空。 */
export async function inspectWinOpener(deps = defaultDeps) {
  const scriptExists = await exists(deps.winScript, deps.fs)
  const { version, command } = await readWinRegistry(deps)
  return {
    scriptExists,
    version,
    command,
    complete: scriptExists && version === PLUGIN_VERSION && command.trim() !== '',
  }
}

/** 注册表写入脚本：先写 command 默认值，最后写版本号，中断时不会留下“版本匹配但无命令”的状态。 */
export function windowsRegisterScript(verbKey = WIN_VERB_KEY, openerName = OPENER_NAME) {
  return [
    `$key = '${verbKey}'`,
    'New-Item -Force -Path $key | Out-Null',
    `Set-ItemProperty -Path $key -Name '(default)' -Value '${openerName}'`,
    "New-Item -Force -Path (Join-Path $key 'command') | Out-Null",
    "Set-ItemProperty -Path (Join-Path $key 'command') -Name '(default)' -Value $env:IDE_OPEN_COMMAND",
    "Set-ItemProperty -Path $key -Name 'IdeCodeVersion' -Value $env:IDE_OPEN_VERSION",
  ].join('; ')
}

async function registerWinOpener(deps = defaultDeps) {
  await deps.run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsRegisterScript(deps.winVerbKey, deps.openerName)],
    {
      timeout: 20000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, IDE_OPEN_VERSION: PLUGIN_VERSION, IDE_OPEN_COMMAND: windowsOpenCommand(deps.winScript) },
    },
  )
}

/** 先在旁路写新脚本并校验，再改名替换旧脚本；返回 commit/rollback 供注册失败时还原。 */
async function installWinScript(deps = defaultDeps) {
  const f = deps.fs
  const scriptPath = deps.winScript
  const dir = dirname(scriptPath)
  await f.mkdir(dir, { recursive: true })
  const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tmpScript = join(dir, `.open-${tag}.ps1.tmp`)
  const backupScript = join(dir, `.open-${tag}.ps1.old`)
  const content = windowsOpenScript()
  let hadOld = false
  try {
    await f.writeFile(tmpScript, content, 'utf8')
    if ((await f.readFile(tmpScript, 'utf8')) !== content) throw new Error('Windows 打开脚本写入校验失败')
    try {
      await f.rename(scriptPath, backupScript)
      hadOld = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    try {
      await f.rename(tmpScript, scriptPath)
    } catch (error) {
      if (hadOld) await f.rename(backupScript, scriptPath).catch(() => {})
      throw error
    }
    return {
      commit: async () => {
        if (hadOld) await f.rm(backupScript, { force: true }).catch(() => {})
      },
      rollback: async () => {
        await f.rm(scriptPath, { force: true }).catch(() => {})
        if (hadOld) await f.rename(backupScript, scriptPath).catch(() => {})
      },
    }
  } catch (error) {
    await f.rm(tmpScript, { force: true }).catch(() => {})
    throw error
  }
}

/** 确保 Windows 右键打开项已安装/更新（幂等，用户级注册表）。 */
export async function ensureWinOpener(deps = defaultDeps) {
  if (deps.platform !== 'win32') return { supported: false, installed: false, reason: '仅 Windows 使用该实现' }
  const key = `win:${deps.winScript}`
  if (installPromises.has(key)) return installPromises.get(key)
  const promise = (async () => {
    if (!(await inspectWinOpener(deps)).complete) {
      const swap = await installWinScript(deps)
      try {
        await registerWinOpener(deps)
        await swap.commit()
      } catch (error) {
        await swap.rollback()
        throw error
      }
    }
    return { supported: true, installed: true, appPath: deps.winScript, version: PLUGIN_VERSION, extensions: OPEN_WITH_EXTENSIONS.length }
  })().finally(() => {
    installPromises.delete(key)
  })
  installPromises.set(key, promise)
  return promise
}

/** 删除 Windows 右键打开项与启动脚本。 */
async function uninstallWinOpener() {
  await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `Remove-Item -Path '${WIN_VERB_KEY}' -Recurse -Force -ErrorAction SilentlyContinue`],
    { timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
  ).catch(() => undefined)
  await rm(WIN_LAUNCHER_DIR, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * pending 是逐行协议（LF/CRLF）。只剥离行尾 CR，路径本身原样保留：
 * macOS 合法文件名可含首尾空格，trim 会把路径改坏指向不存在的文件。
 * 已知限制：文件名含换行无法用行分隔协议表示；修它需改写出协议并兼容旧 pending 文件。
 */
export function parsePendingPaths(text) {
  return String(text)
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line, index, all) => line !== '' && isAbsolute(line) && all.indexOf(line) === index)
}

/** 读取 pending 打开请求；不删除，等客户端处理成功后 open.ack 再删（避免启动竞态丢请求）。 */
export async function readPending(file = PENDING_FILE) {
  if (!(await exists(file))) return { token: '', entries: [] }
  const info = await stat(file).catch(() => null)
  if (info === null) return { token: '', entries: [] }
  /* 超过 2 分钟的旧请求直接过期，避免反复打开很久以前误触的文件 */
  if (Date.now() - info.mtimeMs > 120000) {
    await rm(file, { force: true }).catch(() => {})
    return { token: '', entries: [] }
  }
  const token = `${Math.round(info.mtimeMs)}:${info.size}`
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    text = ''
  }
  const paths = parsePendingPaths(text)
  const entries = []
  /* 不截断：Finder 一次多选可能超过 20 个，截断会静默丢掉后面的文件。 */
  for (const path of paths) {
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
  /* 空/缺失 token 不能当作「确认当前请求」：调用方漏传时删掉 pending 会静默丢掉一次打开。 */
  if (typeof token !== 'string' || token === '') return { ok: false, reason: 'missing-token' }
  /* stat→rm 之间 opener 可能写入下一次打开请求；先原子移开再核对 token，
     token 不匹配就放回（或保留新文件），避免把新请求一并删掉。 */
  const claimed = `${PENDING_FILE}.ack-${process.pid}-${Date.now()}`
  try {
    await rename(PENDING_FILE, claimed)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  const info = await stat(claimed).catch(() => null)
  const current = info === null ? '' : `${Math.round(info.mtimeMs)}:${info.size}`
  if (token !== current) {
    const newer = await stat(PENDING_FILE).catch(() => null)
    if (newer === null) await rename(claimed, PENDING_FILE).catch(() => {})
    await rm(claimed, { force: true }).catch(() => {})
    return { ok: false, reason: 'stale' }
  }
  await rm(claimed, { force: true }).catch(() => {})
  return { ok: true }
}

export function register(router) {
  router.method('open.pending', async () => {
    if (!platformSupported()) return { supported: false, token: '', entries: [] }
    const pending = await readPending()
    if (pending.entries.length > 0) {
      try { debugLog(`open-pending entries=${pending.entries.length} token=${pending.token} paths=${pending.entries.map((entry) => entry.path).join('|')}`) } catch { /* ignore */ }
    }
    return { supported: true, ...pending }
  })
  router.method('open.ack', async (body) => {
    if (!platformSupported()) return { ok: false }
    const result = await ackPending(typeof body?.token === 'string' ? body.token : '')
    try { debugLog(`open-ack token=${String(body?.token ?? '')} ok=${result.ok === true} reason=${result.reason ?? ''}`) } catch { /* ignore */ }
    return result
  })
  /* 事件推送：客户端连上后先发当前 pending，再 fs.watch 监听；不再由客户端轮询文件。 */
  router.stream('open.watch', async (body, context = {}) => {
    const send = typeof context.send === 'function' ? context.send : () => {}
    const signal = context.signal
    if (!platformSupported()) {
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
    /* emit() 期间客户端断开会先跑完 stop()（watcher/finish 当时都还是 null）；此时不能再建持久 watcher，否则成孤儿泄漏 FD */
    if (stopped) return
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
      try { send({ type: 'error', message: '无法监听外部打开请求，请检查数据目录权限或文件监听上限' }) } catch { /* 客户端已断开 */ }
      stop()
      return
    }
    /* 首次 emit 与 watcher 注册之间落盘的请求没人通知，补发一次覆盖这个窗口。 */
    await emit()
    if (stopped) return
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
    if (process.platform === 'darwin') return ensureMacOpener()
    if (process.platform === 'win32') return ensureWinOpener()
    return { supported: false, installed: false, reason: '目前仅支持 macOS 与 Windows' }
  })
  router.method('open.status', async () => {
    if (!platformSupported()) return { supported: false, installed: false }
    if (process.platform === 'win32') {
      return {
        supported: true,
        installed: (await inspectWinOpener()).complete,
        appPath: WIN_SCRIPT,
        pendingPath: PENDING_FILE,
        extensions: OPEN_WITH_EXTENSIONS.length,
      }
    }
    return {
      supported: true,
      installed: await isMacOpenerComplete(OPENER_APP),
      appPath: OPENER_APP,
      pendingPath: PENDING_FILE,
      extensions: OPEN_WITH_EXTENSIONS.length,
    }
  })
  router.method('open.uninstall', async () => {
    if (process.platform === 'win32') {
      await uninstallWinOpener()
      return { ok: true }
    }
    if (process.platform !== 'darwin') return { ok: false, reason: '目前仅支持 macOS 与 Windows' }
    await lsregister(OPENER_APP, true)
    await rm(OPENER_APP, { recursive: true, force: true })
    return { ok: true }
  })
}
