/**
 * 外部工具（LSP / 格式化器）的可执行文件解析与启动。
 *
 * 难点只在 Windows：PATH 里的 npm 全局工具通常是 `.cmd` 包装，Node 在 shell:false
 * 下不能直接 spawn；这里按 PATHEXT 找到文件，再通过 cmd.exe 调它。macOS 保持
 * 直接 spawn，不经过 shell。
 */
import { execFile, spawn, spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function pathExts(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return ['']
  const raw = env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM'
  return raw.split(';').filter(Boolean)
}

/** 家目录允许用 env 注入（selftest / 便携环境）；生产等价于 os.homedir()。 */
function homeDir(platform, env) {
  const injected = platform === 'win32' ? env.USERPROFILE ?? env.HOME : env.HOME
  return typeof injected === 'string' && injected !== '' ? injected : homedir()
}

/**
 * 版本管理器装的全局 bin。GUI 启动的进程 PATH 只有系统目录（macOS 为 /usr/bin:/bin:/usr/sbin:/sbin），
 * nvm/volta/asdf/pnpm 装的 LSP/格式化工具不在这里就直接「不存在」；只补候选目录，不改解析顺序。
 */
function managerDirs(platform, home, env) {
  if (platform === 'darwin') {
    const dirs = [join(home, 'Library', 'pnpm'), join(home, '.volta', 'bin'), join(home, '.asdf', 'shims')]
    /* nvm 没有稳定的活动版本 bin 路径，只能枚举已装版本 */
    try {
      /* 按版本号降序：多个版本都装了同一工具时稳定取最新，避免每次启动解析结果漂移 */
      const versions = readdirSync(join(home, '.nvm', 'versions', 'node'))
        .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
      for (const version of versions) {
        dirs.push(join(home, '.nvm', 'versions', 'node', version, 'bin'))
      }
    } catch { /* 未装 nvm */ }
    return dirs
  }
  if (platform === 'win32') {
    const roaming = env.APPDATA ?? join(home, 'AppData', 'Roaming')
    const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const dirs = [join(roaming, 'npm'), join(local, 'pnpm'), join(local, 'Yarn', 'bin')]
    /* nvm-windows 把 node.exe 直接放在 %APPDATA%\nvm\v* 下，同样按版本号降序取最新 */
    try {
      const versions = readdirSync(join(roaming, 'nvm'))
        .filter((name) => /^v\d+/.test(name))
        .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
      for (const version of versions) dirs.push(join(roaming, 'nvm', version))
    } catch { /* 未装 nvm-windows */ }
    return dirs
  }
  return []
}

let lastDirsKey = ''
let lastDirs = []

export function dirsWith(root, platform = process.platform, env = process.env) {
  /* 一次 lsp.status 会连续解析 18 个 LSP + 11 个格式化器，目录表相同；
     单条缓存的键覆盖本函数读到的全部 env 字段，环境变化立即失效，不跨请求复用解析结果。 */
  const key = JSON.stringify([root, platform, env.PATH, env.Path, env.HOME, env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA])
  if (key === lastDirsKey) return lastDirs
  const home = homeDir(platform, env)
  const dirs = []
  if (typeof root === 'string' && root !== '') dirs.push(join(root, 'node_modules', '.bin'))
  dirs.push(join(dirname(dirname(fileURLToPath(import.meta.url))), 'node_modules', '.bin'))
  const pathValue = env.PATH ?? env.Path ?? ''
  for (const part of pathValue.split(delimiter)) if (part !== '') dirs.push(part)
  if (platform === 'darwin') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', join(home, 'go', 'bin'), join(home, '.cargo', 'bin'))
  } else if (platform === 'win32') {
    dirs.push(join(home, 'go', 'bin'), join(home, '.cargo', 'bin'), join(env.LOCALAPPDATA ?? home, 'Programs'))
  }
  dirs.push(...managerDirs(platform, home, env))
  /* dotnet tool install -g 的默认全局目录：macOS/Windows GUI 进程的 PATH 常没有它 */
  dirs.push(join(home, '.dotnet', 'tools'))
  lastDirsKey = key
  lastDirs = [...new Set(dirs)]
  return lastDirs
}

/** 解析命令为可执行文件绝对路径；找不到返回 ''。 */
export function resolveExecutable(command, root = '', options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const value = String(command ?? '').trim()
  if (value === '') return ''
  const exts = pathExts(platform, env)
  const hasSep = value.includes('/') || value.includes('\\')
  if (isAbsolute(value) || hasSep) {
    /* 带分隔符但非绝对（./bin/lsp、tools\fmt.exe）按 root 解析；root 为空用当前目录。 */
    const baseValue = isAbsolute(value)
      ? value
      : resolve(typeof root === 'string' && root !== '' ? root : (options.cwd ?? process.cwd()), value.replace(/\\/g, '/'))
    const bases = []
    if (platform === 'win32' && extname(baseValue) === '') {
      /* 带分隔符的 bare 名称同样先按 PATHEXT 探测；npm/pnpm 的无扩展名 sh 垫片不能抢在 .exe/.cmd 前面。 */
      for (const ext of exts) bases.push(`${baseValue}${ext}`)
      bases.push(baseValue)
    } else {
      bases.push(baseValue)
    }
    for (const base of bases) if (isFile(base)) return base
    return ''
  }
  const dirs = dirsWith(root, platform, env)
  for (const dir of dirs) {
    const literal = join(dir, value)
    if (platform === 'win32' && extname(value) === '') {
      /* npm/pnpm 的全局 bin 常同时放无扩展名 sh 垫片与 .cmd；Windows 应先按 PATHEXT 找可执行包装。 */
      for (const ext of exts) {
        const file = join(dir, `${value}${ext}`)
        if (isFile(file)) return file
      }
      if (isFile(literal)) return literal
      const exe = join(dir, `${value}.exe`)
      if (isFile(exe)) return exe
      continue
    }
    /* 显式字面名优先：`foo.cmd` 不该被再拼后缀成 `foo.cmd.CMD`；已有扩展名时不再按 PATHEXT 探测。 */
    if (isFile(literal)) return literal
  }
  return ''
}

export function quoteCmdToken(value) {
  const text = String(value)
  /* cmd.exe 会把 CR/LF 当命令分隔符，任何参数都不应带换行。 */
  if (/[\r\n]/.test(text)) throw new TypeError('cmd.exe 参数不能包含换行')
  /* 与 cross-spawn 的 metaChars 集合对齐：未加引号时这些字符会被 cmd 当成分隔符/元字符。 */
  if (text !== '' && !/[\s%()[\]!^"`<>&|;,=*?]/.test(text)) return text
  /* 微软 C 运行时规则：双引号前的反斜杠要成对，结尾反斜杠也要成对；
     cmd.exe 不用反斜杠转义引号，双引号自身用 `""` 表示。 */
  let quoted = '"'
  let backslashes = 0
  for (const ch of text) {
    if (ch === '\\') {
      backslashes += 1
      continue
    }
    if (ch === '"') {
      quoted += `${'\\'.repeat(backslashes * 2)}""`
    } else {
      quoted += `${'\\'.repeat(backslashes)}${ch}`
    }
    backslashes = 0
  }
  quoted += `${'\\'.repeat(backslashes * 2)}"`
  /* `%VAR%` 在双引号内也会展开；`%%cd:~,%` 在 cmd 解析后变成空串的百分号写法，
     用来打断变量展开（与 cross-spawn 的 batchArgument 同一策略）。 */
  return quoted.replace(/%/g, '%%cd:~,%')
}

export function spawnExternal(exe, args, options = {}) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe)) {
    const line = [exe, ...args].map(quoteCmdToken).join(' ')
    /* cmd /s /c 要求整条命令再包一层引号，否则 exe 路径带空格时会被拆成两段。 */
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/e:on', '/v:off', '/s', '/c', `"${line}"`], { ...options, shell: false, windowsVerbatimArguments: true, windowsHide: true })
  }
  if (process.platform === 'win32' && /\.ps1$/i.test(exe)) {
    /* CreateProcess 不能直接执行 .ps1；交给 PowerShell，参数仍走 argv 不拼命令行。 */
    return spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', exe, ...args], { ...options, shell: false, windowsHide: true })
  }
  return spawn(exe, args, { ...options, shell: false, detached: process.platform !== 'win32', windowsHide: true })
}

export function spawnSyncExternal(exe, args, options = {}) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe)) {
    const line = [exe, ...args].map(quoteCmdToken).join(' ')
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/e:on', '/v:off', '/s', '/c', `"${line}"`], { ...options, shell: false, windowsVerbatimArguments: true, windowsHide: true })
  }
  if (process.platform === 'win32' && /\.ps1$/i.test(exe)) {
    return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', exe, ...args], { ...options, shell: false, windowsHide: true })
  }
  return spawnSync(exe, args, { ...options, shell: false, windowsHide: true })
}

const execFileAsync = promisify(execFile)

/**
 * 一次性子进程（git / ssh / 打开外部程序等）统一入口。
 * Windows 上 GUI 宿主派发控制台程序会弹可见控制台窗，逐次闪黑框；所有调用都从这里走，
 * 默认 windowsHide 隐藏窗口。调用方显式传 windowsHide 时以调用方为准。
 */
export function runCommand(exe, args, options = {}) {
  return execFileAsync(exe, args, { windowsHide: true, ...options })
}

/** Windows 超时兜底：构造 taskkill 的参数数组，不经过 shell，避免命令注入。 */
export function taskkillArgs(pid) {
  return ['/PID', String(pid), '/T', '/F']
}

/**
 * 终止子进程及其整棵进程树。Windows 上 .cmd/.bat 由 cmd.exe 包装，裸 child.kill
 * 只结束壳、真正的服务进程会变孤儿；taskkill /T /F 才能连子树一起结束。
 * `platform` / `taskkill` 可注入仅供自测，生产走真实平台与 spawnSync。
 */
export function killProcessTree(child, options = {}) {
  const platform = options.platform ?? process.platform
  const taskkill = options.taskkill ?? ((args) => {
    try {
      spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true })
    } catch {
      /* ignore */
    }
  })
  if (platform === 'win32' && typeof child?.pid === 'number') {
    taskkill(taskkillArgs(child.pid))
    return
  }
  if (platform !== 'win32' && Number.isInteger(child?.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      /* ignore */
    }
  }
  try {
    child?.kill('SIGKILL')
  } catch {
    /* ignore */
  }
}

/** 通过 stdin 喂内容、收集 stdout；非零退出带 stderr 摘要。 */
export function runWithStdin(exe, args, input, options = {}) {
  const { cwd, timeoutMs = 15000, maxBytes = 8 * 1024 * 1024, env } = options
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawnExternal(exe, args, { cwd, env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      rejectPromise(error)
      return
    }
    const out = []
    const err = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const outputLimitError = () => new Error(`工具输出超限（stdout 超过 maxBytes=${maxBytes} 字节）：${exe}`)
    const timer = setTimeout(() => {
      killProcessTree(child)
      finish(() => rejectPromise(new Error(`工具执行超时：${exe}`)))
    }, timeoutMs)
    child.on('error', (error) => finish(() => rejectPromise(error)))
    child.stdout.on('data', (chunk) => {
      if (settled) return
      if (outBytes + chunk.length > maxBytes) {
        killProcessTree(child)
        finish(() => rejectPromise(outputLimitError()))
        return
      }
      out.push(chunk)
      outBytes += chunk.length
    })
    child.stderr.on('data', (chunk) => {
      if (errBytes < 16000) {
        err.push(chunk)
        errBytes += chunk.length
      }
    })
    child.on('close', (code) => {
      finish(() => {
        if (outBytes > maxBytes) {
          rejectPromise(outputLimitError())
          return
        }
        resolvePromise({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
      })
    })
    child.stdin.on('error', () => { /* 子进程提前退出时由 close 统一报错 */ })
    child.stdin.end(input)
  })
}
