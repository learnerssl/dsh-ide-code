/**
 * 语言服务桥（LSP）：给 IDE 提供真正的语言级定义 / 悬停 / 补全 / 引用 / 语义诊断。
 *
 * 已接两个服务，各自按项目根开一个子进程：
 *   python → Pyright（npm 依赖 `pyright`）
 *   php    → Intelephense 免费档（npm 依赖 `intelephense`；rename/codeAction/
 *            typeHierarchy/foldingRange 等在 Premium 后，不在此列）
 *
 * Host 以子进程方式启动 `node <entry> --stdio`，用 JSON-RPC over stdio 管理
 * initialize / didOpen / didChange 与各种 textDocument/* 请求。浏览器侧不直连
 * LSP，而是通过 `lsp.*` API 调用，避免在 renderer 里再实现一遍 JSON-RPC。
 *
 * 诊断（publishDiagnostics）由服务端主动推送，这里是「订阅 + 等待」模型：
 * lsp.diagnostics 先登记等待者再发 didOpen/didChange，收到推送或超时后返回。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { inside, isSensitivePath, safeReal } from './paths.js'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { ApiError, badRequest, hostLog, HOST_LOG_PATH, missingArgument } from './context.js'
import { dirsWith, killProcessTree, resolveExecutable, spawnExternal } from './process-utils.js'
import { IDE_LANGUAGE_CAPABILITIES, IDE_LSP_SERVERS, IDE_LSP_LANGUAGES_LIST } from '../shared/languages.js'
import { filteredEnvironment } from './terminal-pty.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/**
 * 懒装服务与索引缓存落在用户目录，插件目录只放代码。
 * 放包内会在每次 `dsh plugin add` 升级时整目录替换：20–60s 的补装与
 * 整库索引全部丢一次，用户越频繁升级，代价重复得越多。
 */
export function lspStateRoot() {
  const custom = process.env.IDE_CODE_LSP_HOME
  return typeof custom === 'string' && custom !== '' ? custom : join(homedir(), '.dsh', 'ide-code')
}
const requireFromHere = createRequire(import.meta.url)

/** `${server}\u0000${root}` → session */
/* 会话表挂在 globalThis：闲置回收的定时器只在首次加载时建一次，热重载后仍要扫到新一代的会话表。 */
const idleStore = (globalThis.__ideLspIdleStore ??= { sessions: new Map(), timer: null })
const sessions = idleStore.sessions
/* 单条 LSP 消息体上限：超过即视为非法/损坏流，避免 Content-Length 伪造导致 buffer 无限膨胀 OOM */
const MAX_LSP_MESSAGE = 64 * 1024 * 1024
const installPromises = new Map()
/* server → { reason, at }：自动安装失败必须能从 lsp.status 看到。否则诊断通道把 500 吞掉后，
   用户只看到「未就绪 + 首次打开会自动装」，同一句话在失败后继续骗人。 */
const installFailures = new Map()
/* 自动补装失败后的冷却：断网时否则每个诊断/定义请求都重跑一次 npm（最长 180s） */
const INSTALL_RETRY_COOLDOWN_MS = 2 * 60 * 1000
/* 测试缝：单飞 / 退出码 / 缺入口三条分支不该靠真 npm 联网才能验证。 */
const installHooks = {
  spawn: (command, args, options) => spawnExternal(command, args, options),
  exists: async (file) => fileExists(file),
}

/** 仅测试用：替换 npm 启动与入口探测；传 null 恢复默认实现。 */
export function setInstallHooks(hooks) {
  const supplied = hooks !== null && typeof hooks === 'object' ? hooks : {}
  installHooks.spawn = typeof supplied.spawn === 'function' ? supplied.spawn : (command, args, options) => spawnExternal(command, args, options)
  installHooks.exists = typeof supplied.exists === 'function' ? supplied.exists : async (file) => fileExists(file)
  /* 换钩子等于换「安装世界」：残留的失败冷却会让测试看不到新钩子被调用 */
  installFailures.clear()
}

/** 仅测试用：直接驱动 ensureServer（生产路径由 resolveLaunch 调用）。 */
export async function ensureServerForTest(server, entry) {
  return await ensureServer(server, entry)
}

/** 自动安装失败对外只给稳定 code + 短句；npm 原文进诊断日志。 */
function installApiError(server, error) {
  const label = IDE_LSP_SERVERS[server]?.label ?? server
  const reason = String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 160)
  /* 手动命令必须指到状态目录：npm 按 --prefix 解析 node_modules，
     在用户项目里裸跑 `npm install <server>` 装进的是项目，补装仍会失败。 */
  return new ApiError(
    'lsp-install-failed',
    `自动安装 ${label} 失败：${reason}。检查网络后重试，或手动执行 npm install --no-save --no-package-lock --prefix ${lspStateRoot()} ${server}（详情见 ${HOST_LOG_PATH}）`,
    503,
  )
}

/** 用户自备语言服务命令/参数；默认 ~/.dsh/ide-code/language-servers.json。 */
export function lspConfigPath() {
  const custom = process.env.IDE_CODE_LSP_CONFIG
  return typeof custom === 'string' && custom !== '' ? custom : join(homedir(), '.dsh', 'ide-code', 'language-servers.json')
}

async function loadUserServers() {
  try {
    const parsed = JSON.parse(await readFile(lspConfigPath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function serverOfLanguage(language) {
  const spec = IDE_LANGUAGE_CAPABILITIES[language]?.lsp
  return typeof spec === 'string' && spec !== '' && spec !== 'ts' ? spec : ''
}

function serverEntry(server) {
  const spec = IDE_LSP_SERVERS[server]
  if (spec === undefined || !Array.isArray(spec.bundled)) return ''
  /* 安装到 profile 后 npm 会把依赖提升到 profile/node_modules，不能再假设包内一定有
     node_modules/<pkg>；先用 Node 解析定位真实包目录，失败再回退包内路径。 */
  if (spec.bundled.length >= 3 && spec.bundled[0] === 'node_modules') {
    try {
      const manifest = requireFromHere.resolve(`${spec.bundled[1]}/package.json`)
      return resolve(dirname(manifest), ...spec.bundled.slice(2))
    } catch {
      /* 回退包内路径；随后由 fileExists / ensureServer 判断 */
    }
    /* 旧版懒装把服务留在包目录里：升级前仍在用就先别重装。 */
    const legacy = resolve(packageRoot, ...spec.bundled)
    if (existsSync(legacy) === false) {
      return resolve(lspStateRoot(), ...spec.bundled)
    }
    return legacy
  }
  return resolve(lspStateRoot(), ...spec.bundled)
}

/**
 * 语言服务缺失时的提示：随包服务会自动 npm install，不能套用外部命令行的 PATH 说法。
 * @param {string} language
 * @param {string} label
 * @param {string} kind bundled | system | configured
 * @param {string} configPath
 */
export function missingServerHint(language, label, kind, configPath) {
  if (kind === 'bundled') {
    return `随包语言服务 ${label} 尚未就绪；首次打开 ${language} 文件会自动安装。若安装失败，可在 ${configPath} 指定 command（node 入口需带参数）。`
  }
  return `缺少 ${language} 语言服务 ${label}；可安装命令行或写入 ${configPath} 配置 command`
}

function userConfigFor(config, language, server) {
  const byLanguage = config?.[language]
  const byServer = config?.[server]
  const value = byLanguage !== null && typeof byLanguage === 'object' ? byLanguage : (byServer !== null && typeof byServer === 'object' ? byServer : null)
  return value ?? null
}

function jdtlsDefaultArgs() {
  const dataDir = join(homedir(), '.dsh', 'ide-code', 'jdtls-workspace')
  try { mkdirSync(dataDir, { recursive: true }) } catch {}
  return ['-data', dataDir]
}

function argsOf(spec, override, server = '') {
  if (override !== null && Array.isArray(override.args)) return override.args.map((item) => String(item))
  if (server === 'jdtls') return jdtlsDefaultArgs()
  const fallback = Array.isArray(spec.args) ? spec.args : []
  return fallback.map((item) => String(item))
}

function missingServer(language, server, configPath) {
  const command = server === '' ? '' : (IDE_LSP_SERVERS[server]?.command ?? server)
  return new ApiError(
    'lsp-missing',
    `缺少 ${language} 语言服务${command === '' ? '' : `（${server} / ${command}）`}；请安装 ${command || server} 并在 ${configPath} 中配置 command 路径`,
    503,
  )
}

/**
 * 解析一次会话的启动方式：
 * - 用户配置了 command → 按用户命令起（支持绝对路径/项目本地/PATH）
 * - 插件自带 npm 服务 → node <entry>
 * - 其余 → 探测系统 PATH
 */
async function resolveLaunch(language, root, config, allowInstall) {
  const server = serverOfLanguage(language)
  if (server === '') throw new ApiError('unsupported-language', `没有语义层的语言：${language}`, 400)
  const spec = IDE_LSP_SERVERS[server]
  const override = userConfigFor(config, language, server)
  if (override !== null && typeof override.command === 'string' && override.command.trim() !== '') {
    const exe = resolveExecutable(override.command, root)
    if (exe === '') throw missingServer(language, server, lspConfigPath())
    return { server, exe, args: argsOf(spec, override, server), kind: 'configured', localBin: true, initializationOptions: override.initializationOptions, settings: override.settings ?? null }
  }
  if (Array.isArray(spec.bundled)) {
    const entry = serverEntry(server)
    if (!(await fileExists(entry))) {
      if (!allowInstall) throw missingServer(language, server, lspConfigPath())
      await ensureServer(server, entry)
    }
    if (!(await fileExists(entry))) throw missingServer(language, server, lspConfigPath())
    return { server, exe: process.execPath, args: [entry, ...argsOf(spec, override, server)], kind: 'bundled', localBin: false, initializationOptions: override?.initializationOptions, settings: override?.settings ?? null }
  }
  const command = override !== null && typeof override.command === 'string' && override.command.trim() !== '' ? override.command : spec.command
  /* 自动启动不信任仓库里的 node_modules/.bin：clone 不受信项目再打开文件 = 直接执行仓库内二进制。
     需要项目本地服务时让用户在设置里显式配置 override.command（走 root 搜索）。 */
  const exe = resolveExecutable(command, override?.command ? root : '')
  if (exe === '') throw missingServer(language, server, lspConfigPath())
  return { server, exe, args: argsOf(spec, override, server), kind: 'system', localBin: false, initializationOptions: override?.initializationOptions, settings: override?.settings ?? null }
}

async function fileExists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

/** 只对插件自带 npm 服务自动补装；用户自备命令缺失只提示，不下载。 */
async function ensureServer(server, entry = serverEntry(server)) {
  if (entry === '' || (await installHooks.exists(entry))) {
    installFailures.delete(server)
    return entry
  }
  /* 刚失败过的补装不立刻重跑：断网时每个诊断/定义请求都会白等一次 npm（最长 180s）。
     冷却期内直接复用上次失败原因；冷却后或服务真被装上后自会重新尝试。 */
  const failed = installFailures.get(server)
  if (failed !== undefined && Date.now() - failed.at < INSTALL_RETRY_COOLDOWN_MS) {
    throw installApiError(server, new Error(failed.reason))
  }
  let pending = installPromises.get(server)
  if (pending === undefined) {
    pending = (async () => {
      const npm = resolveExecutable('npm') || (process.platform === 'win32' ? 'npm.cmd' : 'npm')
      try {
        await new Promise((resolvePromise, rejectPromise) => {
          /* --no-save/--no-package-lock：运行期补装不能改写插件自己的清单与锁文件。
             pnpm 管理的 profile 里插件目录常是 store 硬链，写上 package.json 会污染共享 store。 */
          /* --prefix 指到状态目录：补装不改插件包、也不随插件升级被删。 */
          mkdirSync(lspStateRoot(), { recursive: true })
          const child = installHooks.spawn(npm, ['install', server, '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--prefix', lspStateRoot()], {
            cwd: lspStateRoot(),
            /* 过滤敏感环境变量：npm postinstall 是任意代码，不该拿到模型 key/token。 */
            env: filteredEnvironment(process.env),
            stdio: ['ignore', 'ignore', 'pipe'],
          })
          let stderr = ''
          child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-64 * 1024) })
          const timer = setTimeout(() => {
            killProcessTree(child)
            rejectPromise(new Error(`安装 ${server} 超时（npm install）`))
          }, 180000)
          child.on('error', (error) => {
            clearTimeout(timer)
            rejectPromise(new Error(`无法执行 npm：${error.message}`))
          })
          child.on('exit', (code) => {
            clearTimeout(timer)
            if (code === 0) resolvePromise()
            else rejectPromise(new Error(`npm install ${server} 失败（exit ${code}）：${stderr.slice(-400)}`))
          })
        })
        if (!(await installHooks.exists(entry))) throw new Error(`${server} 安装完成但找不到入口文件`)
      } catch (error) {
        const reason = String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 160)
        installFailures.set(server, { reason, at: Date.now() })
        hostLog('lsp-install', `auto install ${server} failed`, error instanceof Error ? error.stack ?? error.message : String(error))
        throw installApiError(server, error)
      }
      installFailures.delete(server)
      return entry
    })().finally(() => { installPromises.delete(server) })
    installPromises.set(server, pending)
  }
  return await pending
}

class JsonRpcClient {
  constructor(child, root, name, settings = null) {
    this.child = child
    this.root = root
    this.name = name
    /* 用户配置的 settings：服务端发 workspace/configuration 时原样下发（sqls 靠它拿连接配置）。 */
    this.settings = settings
    this.buffer = Buffer.alloc(0)
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    this.closed = false
    /* uri → 最近一次 publishDiagnostics 的内容 */
    this.diagnostics = new Map()
    /* uri → 已同步的文档版本；带 version 的迟到推送据此过滤 */
    this.documentVersions = new Map()
    /* uri → 索引期的临时空推送；不写诊断缓存，仅用于等待稳定窗口 */
    this.provisionalDiagnostics = new Map()
    this.versionedDiagnostics = false
    /* uri → 收到推送的次数；诊断等待用它识别「本次同步之后的新推送」 */
    this.diagnosticSeq = new Map()
    /* uri → 等待该 uri 下一次推送的 resolve 列表 */
    this.diagnosticWaiters = new Map()
    /* Intelephense 的整库索引状态：indexingEnded 之前查定义会返回空 */
    this.indexing = name === 'intelephense'
    this.indexingWaiters = []
    child.stdout.on('data', (chunk) => this.onData(chunk))
    child.stderr?.on('data', (chunk) => {
      this.stderr += String(chunk)
      if (this.stderr.length > 16000) this.stderr = this.stderr.slice(-8000)
    })
    /* 读端错误（EIO/ENXIO 等）不监听听会成为 unhandled 'error'，整个 Host 进程一起退出（所有 IDE 会话全断） */
    child.stdout.on('error', (error) => {
      this.fail(new ApiError('lsp-error', `语言服务输出流错误：${error.message}`, 500))
    })
    child.stderr?.on('error', () => {
      this.fail(new ApiError('lsp-error', '语言服务错误输出流已中断', 500))
    })
    /* 子进程已关读端但父进程还没收到 exit 时，写入会异步发 EPIPE；不监听会成为 unhandled error */
    child.stdin?.on('error', (error) => {
      this.fail(new ApiError('lsp-error', `语言服务输入流错误：${error.message}`, 500))
    })
    child.on('exit', (code) => {
      this.fail(new ApiError('lsp-exited', `语言服务进程已退出（code ${code}）${this.stderr.slice(-300)}`, 500))
    })
    child.on('error', (error) => {
      this.fail(new ApiError('lsp-error', `语言服务进程错误：${error.message}`, 500))
    })
  }

  fail(failure) {
    if (this.closed) return
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(failure)
    }
    this.pending.clear()
    this.flushDiagnosticWaiters()
    /* 进程退出后再没人发 indexingEnded，索引等待者必须在这里唤醒，否则挂到 8s/30s 超时 */
    this.finishIndexing()
  }

  flushDiagnosticWaiters() {
    const waiters = [...this.diagnosticWaiters.values()].flat()
    this.diagnosticWaiters.clear()
    for (const wake of waiters) wake.abort()
  }

  onData(chunk) {
    if (this.closed) return
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) {
        /* 头部迟迟不结束且已超单条消息上限：损坏/伪装的流会在这里把 buffer 无上限撑到 OOM。 */
        if (this.buffer.length > MAX_LSP_MESSAGE) {
          this.buffer = Buffer.alloc(0)
          killProcessTree(this.child)
          this.fail(new ApiError('lsp-error', '语言服务消息头部超长', 500))
        }
        return
      }
      const header = this.buffer.subarray(0, headerEnd).toString('utf8')
      const lengthMatch = /content-length:\s*(\d+)/i.exec(header)
      if (lengthMatch === null) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(lengthMatch[1])
      /* Content-Length 无上限会让损坏/伪造的头部把 buffer 撑到 OOM；stderr 早有 16000 上限，这里对齐 */
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LSP_MESSAGE) {
        /* fail() 只拒绝 pending、不清 buffer 也不杀进程；不清空且不留守卫，坏头会随每个 chunk 反复触发并撑爆 buffer。 */
        this.buffer = Buffer.alloc(0)
        killProcessTree(this.child)
        this.fail(new ApiError('lsp-error', `语言服务消息长度非法：${lengthMatch[1]}`, 500))
        return
      }
      const total = headerEnd + 4 + length
      if (this.buffer.length < total) return
      const body = this.buffer.subarray(headerEnd + 4, total).toString('utf8')
      this.buffer = this.buffer.subarray(total)
      let message = null
      try {
        message = JSON.parse(body)
      } catch {
        /* 帧体坏了：这条流已不可信，继续等会让每个请求各自干等超时；直接判会话失效并重启 */
        this.buffer = Buffer.alloc(0)
        killProcessTree(this.child)
        this.fail(new ApiError('lsp-error', '语言服务返回了无法解析的消息', 500))
        return
      }
      this.dispatch(message)
    }
  }

  dispatch(message) {
    if (message === null || typeof message !== 'object') return
    if (typeof message.id === 'number' && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error !== undefined) entry.reject(new ApiError('lsp-error', String(message.error?.message ?? '语言服务返回错误'), 500))
      else entry.resolve(message.result ?? null)
      return
    }
    if (typeof message.method === 'string' && message.id !== undefined) {
      /* 服务端 → 客户端请求 */
      let result = null
      if (message.method === 'workspace/configuration') {
        const items = Array.isArray(message.params?.items) ? message.params.items : []
        const settings = this.settings
        result = items.map((item) => {
          if (settings === null || settings === undefined) return null
          const section = typeof item?.section === 'string' ? item.section : ''
          return section === '' ? settings : (settings[section] ?? null)
        })
      } else if (message.method === 'workspace/workspaceFolders') {
        result = [{ uri: pathToFileURL(this.root).href, name: this.root.split(sep).filter(Boolean).at(-1) ?? 'workspace' }]
      } else if (message.method === 'client/registerCapability' || message.method === 'window/workDoneProgress/create') {
        result = null
      } else if (message.method === 'workspace/applyEdit') {
        /* 协议要求 {applied:boolean}；编辑由客户端原地应用，服务端发来的编辑不执行。 */
        result = { applied: false }
      }
      this.send({ jsonrpc: '2.0', id: message.id, result })
      return
    }
    /* 通知：诊断与索引状态要留档，其余忽略但要消费 */
    if (message.method === 'textDocument/publishDiagnostics') this.receiveDiagnostics(message.params)
    else if (message.method === 'indexingStarted') this.indexing = true
    else if (message.method === 'indexingEnded') this.finishIndexing()
  }

  finishIndexing() {
    this.indexing = false
    const waiters = this.indexingWaiters
    this.indexingWaiters = []
    for (const wake of waiters) wake()
  }

  /** 等整库索引结束；已在索引完成态时立即返回。超时放行，不让索引卡住请求。 */
  waitForIndex(timeoutMs) {
    if (this.indexing !== true) return Promise.resolve(true)
    return new Promise((resolvePromise) => {
      let settled = false
      const waiter = () => finish(true)
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const index = this.indexingWaiters.indexOf(waiter)
        if (index !== -1) this.indexingWaiters.splice(index, 1)
        resolvePromise(value)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.indexingWaiters.push(waiter)
    })
  }

  receiveDiagnostics(params) {
    const uri = typeof params?.uri === 'string' ? params.uri : ''
    if (uri === '') return
    const items = Array.isArray(params.diagnostics) ? params.diagnostics : []
    const version = Number.isInteger(params?.version) ? params.version : null
    if (version !== null) {
      this.versionedDiagnostics = true
      const current = this.documentVersions.get(uri)
      if (current !== undefined && version !== current) return
    }
    const seq = (this.diagnosticSeq.get(uri) ?? 0) + 1
    this.diagnosticSeq.set(uri, seq)
    /* 索引没建完时的空数组只是临时状态，不写缓存；索引已建完后的空数组才是真的没错误。 */
    if (this.indexing === true && items.length === 0) {
      this.provisionalDiagnostics.set(uri, { seq, at: Date.now() })
    } else {
      this.provisionalDiagnostics.delete(uri)
      this.diagnostics.set(uri, { items, at: Date.now(), version })
    }
    const waiters = this.diagnosticWaiters.get(uri)
    if (waiters === undefined) return
    this.diagnosticWaiters.delete(uri)
    for (const wake of waiters) wake()
  }

  /** 等某个 uri 在 afterSeq 之后的下一次推送；超时或进程退出返回 false，不抛错。 */
  waitForDiagnostics(uri, timeoutMs, afterSeq = 0) {
    if ((this.diagnosticSeq.get(uri) ?? 0) > afterSeq) return Promise.resolve(true)
    return new Promise((resolvePromise) => {
      let settled = false
      const wake = () => finish(true)
      wake.abort = () => finish(false)
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const waiters = this.diagnosticWaiters.get(uri)
        if (waiters !== undefined) {
          const index = waiters.indexOf(wake)
          if (index >= 0) waiters.splice(index, 1)
          if (waiters.length === 0) this.diagnosticWaiters.delete(uri)
        }
        resolvePromise(value)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      const list = this.diagnosticWaiters.get(uri)
      if (list === undefined) this.diagnosticWaiters.set(uri, [wake])
      else list.push(wake)
    })
  }

  send(message) {
    if (this.closed) return
    try {
      const body = JSON.stringify(message)
      this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
    } catch (error) {
      this.fail(new ApiError('lsp-error', `语言服务写入失败：${String(error?.message ?? error)}`, 500))
    }
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  request(method, params, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new ApiError('lsp-exited', '语言服务进程已退出', 500))
    const id = this.nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new ApiError('lsp-timeout', `语言服务响应超时（${method}）`, 504))
        if (!this.closed) {
          try {
            this.notify('$/cancelRequest', { id })
          } catch {
            /* 取消失败不能掩盖已结算的超时错误，也不能制造未处理 rejection */
          }
        }
      }, timeoutMs)
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }
}

/* 项目外的定义（Python stdlib、Go module cache、JDK、Rust std、C/C++ 系统头）只能读「语言服务刚返回过」的文件：
   否则只读标签会变成绕过项目边界读取任意本机文件的入口。allowlist 按打开的项目隔离，TTL + 容量都有限。 */
const EXTERNAL_DEFINITION_TTL = 10 * 60 * 1000
const EXTERNAL_DEFINITION_LIMIT = 500
const EXTERNAL_FILE_LIMIT = 2 * 1024 * 1024
const externalDefinitionFiles = new Map()

function rememberExternalDefinition(root, absolute) {
  /* 语言服务能返回任意绝对路径（paths 配置、compile flags）；凭据/密钥目录不进白名单。
     软链指向凭据目录时词法路径看不出来，真实目标同样拒绝。 */
  const real = safeReal(absolute)
  if (isSensitivePath(absolute) || (real !== undefined && real !== absolute && isSensitivePath(real))) return
  let entries = externalDefinitionFiles.get(root)
  if (entries === undefined) {
    entries = new Map()
    externalDefinitionFiles.set(root, entries)
  }
  const now = Date.now()
  for (const [key, expiresAt] of entries) {
    if (expiresAt <= now) entries.delete(key)
  }
  while (entries.size >= EXTERNAL_DEFINITION_LIMIT) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
  entries.set(absolute, now + EXTERNAL_DEFINITION_TTL)
}

/** Intelephense 的索引缓存放用户状态目录，不污染用户项目，也不随插件升级被删。 */
function intelephenseStorage() {
  const base = join(lspStateRoot(), 'intelephense')
  try {
    mkdirSync(base, { recursive: true })
  } catch {
    /* 目录不可写时交给服务自己处理 */
  }
  const active = [...sessions.values()]
  void pruneIntelephenseCache(base, {
    protectedDirs: active.flatMap((session) => session.cacheDirs ?? []),
    /* 复用旧缓存目录时可能已无新目录生成；连带保护活跃会话期间写过的目录。 */
    minMtime: active.length === 0 ? Infinity : Math.min(...active.map((s) => s.touchedAt ?? Infinity)) - 60_000,
  })
  return base
}

/** 只保留最新 maxDirs 个哈希目录；清理失败绝不抛给调用方。 */
export async function pruneIntelephenseCache(base, {
  maxDirs = 32,
  now = Date.now(),
  minMtime = Infinity,
  readDirFn = readdir,
  statFn = (target) => stat(target),
  rmFn = (target) => rm(target, { recursive: true, force: true }),
  protectedDirs = [],
} = {}) {
  try {
    const names = (await readDirFn(base)).filter((name) => /^[0-9a-f]{8}$/i.test(name))
    const protectedSet = new Set(protectedDirs.map((dir) => basename(dir)))
    const entries = await Promise.all(names.map(async (name) => {
      try {
        return { name, mtime: Number((await statFn(join(base, name)))?.mtimeMs) || 0 }
      } catch {
        return { name, mtime: now }
      }
    }))
    entries.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1))
    const keep = new Set([
      ...protectedSet,
      ...entries.filter((entry) => entry.mtime >= minMtime).map((entry) => entry.name),
      ...entries.slice(0, maxDirs).map((entry) => entry.name),
    ])
    const stale = entries.filter((entry) => !keep.has(entry.name))
    await Promise.all(stale.map(async (entry) => {
      try {
        await rmFn(join(base, entry.name))
      } catch {
        /* 单个目录删不掉（占用/权限）不影响会话 */
      }
    }))
    return stale.length
  } catch {
    return 0
  }
}

const terminating = new WeakMap()

/* 闲置回收：只靠 project.forget 收尾不够——用户在 IDE 里反复切换临时工作区却没 forget 时，
   intelephense 158MB / pyright 28MB 会一直挂着。15 分钟没有任何请求就摘掉并终止子进程。
   ponytail: 固定 15 分钟 + 60 秒轮询，不做按需续期；单次请求跑满 15 分钟的极端情况会被误杀。 */
const IDLE_SESSION_MS = 15 * 60 * 1000

function startIdleSweep() {
  if (idleStore.timer !== null) return
  idleStore.timer = setInterval(() => {
    const cutoff = Date.now() - IDLE_SESSION_MS
    for (const [key, session] of sessions) {
      if (typeof session.touchedAt === 'number' && session.touchedAt > cutoff) continue
      sessions.delete(key)
      void terminateSession(session)
    }
  }, 60 * 1000)
  idleStore.timer.unref?.()
}

/** 终止会话并等子进程真正退出；重复调用复用同一个 Promise。 */
function terminateSession(session) {
  const existing = terminating.get(session)
  if (existing !== undefined) return existing
  const task = (async () => {
    try {
      session.rpc.notify('exit', {})
    } catch {
      /* ignore */
    }
    killProcessTree(session.child)
    /* taskkill 静默失败/进程卡在 IO 时 exited 可能永不 resolve：不能让会话收尾永久挂住，
       这里超时放行，进程留给宿主退出或后续 kill 兜底。 */
    await Promise.race([session.exited, new Promise((resolvePromise) => setTimeout(resolvePromise, 5000))])
  })()
  terminating.set(session, task)
  return task
}

/** 无版本服务超时后旧推送无法辨别：摘掉会话并终止进程，后续请求换新会话。 */
function retireDiagnosticsSession(session) {
  if (session.key !== undefined && sessions.get(session.key) === session) sessions.delete(session.key)
  session.rpc.fail(new ApiError('lsp-exited', '语言服务诊断超时，正在重建会话', 500))
  void terminateSession(session)
}

async function startSession(root, language, launch, key, isCancelled = () => false) {
  const server = launch.server
  const child = spawnExternal(launch.exe, launch.args, {
    cwd: root,
    env: externalEnv(root, launch.localBin === true),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rpc = new JsonRpcClient(child, root, server, launch.settings ?? null)
  const exited = new Promise((resolvePromise) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolvePromise()
    }
    child.once('exit', finish)
    child.once('close', finish)
    child.once('error', finish)
  })
  const session = { root, server, language, key, child, rpc, ready: null, documents: new Map(), exited }
  session.ready = (async () => {
    const rootUri = pathToFileURL(root).href
    const params = {
      processId: process.pid,
      rootPath: root,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: root.split(sep).filter(Boolean).at(-1) ?? 'workspace' }],
      capabilities: {
        workspace: { workspaceFolders: true, configuration: true, symbol: {} },
        textDocument: {
          synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
          definition: { linkSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          completion: { completionItem: { snippetSupport: true, documentationFormat: ['markdown', 'plaintext'] } },
          signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'] } },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          rename: { prepareSupport: true },
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: { valueSet: ['quickfix', 'source.organizeImports', 'source.fixAll'] },
            },
          },
          publishDiagnostics: { relatedInformation: false },
        },
      },
      clientInfo: { name: 'ide-code', version: '1.0.0' },
    }
    if (server === 'intelephense') {
      const storage = intelephenseStorage()
      params.initializationOptions = {
        storagePath: storage,
        globalStoragePath: storage,
        clearCache: false,
        telemetry: { enabled: false },
      }
    }
    if (launch.initializationOptions !== null && typeof launch.initializationOptions === 'object') {
      params.initializationOptions = { ...(params.initializationOptions ?? {}), ...launch.initializationOptions }
    }
    const storage = server === 'intelephense' ? params.initializationOptions.storagePath : ''
    const before = storage !== '' ? new Set(await readdir(storage).catch(() => [])) : new Set()
    await rpc.request('initialize', params, 30000)
    rpc.notify('initialized', {})
    if (storage !== '') {
      /* 记录本次会话实际生成的缓存目录，后续清理不能动活跃会话。 */
      const after = await readdir(storage).catch(() => [])
      session.cacheDirs = after.filter((name) => !before.has(name)).map((name) => join(storage, name))
    }
    return true
  })()
  session.ready.catch(() => {
    /* 只清理自己这一条：并发重试可能已经换了新 session，盲目按 key 删会把健康的那条弄丢 */
    if (sessions.get(key) === session) sessions.delete(key)
    void terminateSession(session)
  })
  return session
}

/**
 * 外部语言服务子进程的环境：PATH 用 resolveExecutable 探测时的同一份目录表。
 * 从 Finder/Dock 启动时 GUI 进程的 PATH 常缺 homebrew/go/cargo/dotnet 目录——
 * 服务本体靠补全目录找得到，但它内部再 spawn `java`/`go`/`cargo` 时只看自己的 PATH，于是起得来却不出结果。
 */
function externalEnv(root, localBin) {
  /* 与 npm 补装同口径过滤敏感变量：外部语言服务会按仓库里的构建脚本再 spawn 进程，
     不该把模型 key/token 带进任何由仓库代码控制的子进程。 */
  const env = filteredEnvironment(process.env)
  env.PYTHONUNBUFFERED = '1'
  /* localBin 只在用户显式配置 command 时打开：自动启动的服务若把项目 node_modules/.bin 排在最前，
     clone 来的不受信仓库可借服务内部 spawn（java/go/cargo）执行仓库内二进制。 */
  const merged = dirsWith(localBin === true ? root : '').join(delimiter)
  env.PATH = merged
  /* Windows 上大小写不敏感，但部分工具只读 Path；两处都给。 */
  if (process.platform === 'win32') env.Path = merged
  return env
}

/** 冷启动去重：并发的诊断/定义请求撞上同一个 root 时只起一次 LSP。
 *  不去重会各起一个子进程（intelephense 常驻约 158MB），只有一个进 sessions，另一个无人回收。 */
const starting = new Map()

/** 会话身份必须包含实际启动配置；同一 server（如 c/cpp 共用 clangd）的不同语言配置不能复用旧会话。 */
function sessionKey(root, language, launch) {
  return `${launch.server}\u0000${root}\u0000${language}\u0000${JSON.stringify([
    launch.exe,
    launch.args,
    launch.kind,
    launch.initializationOptions ?? null,
    launch.settings ?? null,
  ])}`
}

function cancelStaleSessions(root, language, server, keepKey) {
  for (const [key, session] of [...sessions]) {
    if (key === keepKey || session.root !== root || session.language !== language || session.server !== server) continue
    sessions.delete(key)
    void terminateSession(session)
  }
}

async function getSession(root, language) {
  const server = serverOfLanguage(language)
  if (server === '') throw new ApiError('unsupported-language', `没有语义层的语言：${language}`, 400)
  startIdleSweep()
  /* 配置签名要读磁盘才能算，但占位必须同步登记：dropSessions 可能紧跟第一次请求调用。 */
  const pendingKey = `${server}\u0000${root}\u0000${language}`
  for (let attempt = 0; ; attempt += 1) {
    const inflight = starting.get(pendingKey)
    if (inflight !== undefined) {
      const session = await inflight.promise
      /* 冷启动途中用户可能改了配置：旧 inflight 完成后按当前配置重新校验，
         不一致就重新走启动流程（本请求成为新配置的 starter），不能直接复用旧会话。 */
      const config = await loadUserServers()
      const launch = await resolveLaunch(language, root, config, true)
      if (sessionKey(root, language, launch) === session.key) return session
      if (attempt >= 3) throw new ApiError('lsp-config-changed', '语言服务配置在启动期间持续变化，未能建立会话', 503)
      continue
    }
    const entry = { root, language, server, cancelled: false, session: null, promise: null }
    const promise = (async () => {
      try {
        const config = await loadUserServers()
        if (entry.cancelled) throw new ApiError('lsp-dropped', '语言服务会话已关闭', 503)
        const launch = await resolveLaunch(language, root, config, true)
        if (entry.cancelled) throw new ApiError('lsp-dropped', '语言服务会话已关闭', 503)
        const key = sessionKey(root, language, launch)
        /* 用户改了配置：旧配置的会话不再复用，立即收尾，避免继续占着进程与内存。 */
        cancelStaleSessions(root, language, server, key)
        const existing = sessions.get(key)
        if (existing !== undefined && existing.rpc.closed !== true) {
          entry.session = existing
          existing.touchedAt = Date.now()
          await existing.ready
          if (entry.cancelled) throw new ApiError('lsp-dropped', '语言服务会话已关闭', 503)
          return existing
        }
        /* rpc 已 closed 的会话子进程可能还活着：摘掉的同时必须收尾，否则进程脱管到宿主退出。 */
        if (existing !== undefined) {
          sessions.delete(key)
          void terminateSession(existing)
        }
        if (entry.cancelled) throw new ApiError('lsp-dropped', '语言服务会话已关闭', 503)
        const next = await startSession(root, language, launch, key, () => entry.cancelled)
        entry.session = next
        /* drop 可能发生在启动途中：结果到了也不能再挂回 sessions，先收尾再报错。 */
        if (entry.cancelled) {
          await terminateSession(next)
          throw new ApiError('lsp-dropped', '语言服务会话已关闭', 503)
        }
        sessions.set(key, next)
        next.touchedAt = Date.now()
        try {
          await next.ready
        } catch (error) {
          if (sessions.get(key) === next) sessions.delete(key)
          await terminateSession(next)
          throw error
        }
        if (entry.cancelled) {
          if (sessions.get(key) === next) sessions.delete(key)
          await terminateSession(next)
          throw new ApiError('lsp-dropped', '语言服务会话已关闭', 503)
        }
        return next
      } finally {
        /* 必须在 promise settle 前清掉占位，否则等待者醒来后会再次命中已完成的旧 inflight。 */
        if (starting.get(pendingKey) === entry) starting.delete(pendingKey)
      }
    })()
    entry.promise = promise
    /* 同步占位，必须在第一次 await 之前登记，否则同 root 的并发请求会各起一个进程。 */
    starting.set(pendingKey, entry)
    return await promise
  }
}

/**
 * 关掉一个项目的所有语言服务会话。
 *
 * 不关会漏：intelephense 常驻约 158MB、pyright 约 28MB，每开一个工作区就各起一份。
 * `project.forget` 之后没人再用它们，实测不释放时开两个临时项目就能在 `ps` 里看到
 * 两对子进程一直挂着。所以 forget 时要显式收尾。
 */
function dropSessionsWhere(matches) {
  let closed = 0
  const stopped = new Set()
  for (const [key, session] of [...sessions]) {
    if (!matches(session.root)) continue
    sessions.delete(key)
    closed += 1
    stopped.add(session)
    void terminateSession(session)
  }
  for (const [key, entry] of [...starting]) {
    if (!matches(entry.root)) continue
    entry.cancelled = true
    starting.delete(key)
    if (entry.session === null) {
      closed += 1
    } else if (!stopped.has(entry.session)) {
      closed += 1
      void terminateSession(entry.session)
    }
  }
  return closed
}

export function dropSessions(root) {
  if (typeof root !== 'string' || root === '') return 0
  workspaceSymbolsCache.delete(root)
  externalDefinitionFiles.delete(root)
  for (const key of recentDiagnosticsRetire.keys()) {
    if (key.startsWith(`${root}\0`)) recentDiagnosticsRetire.delete(key)
  }
  return dropSessionsWhere((sessionRoot) => sessionRoot === root)
}

/**
 * 标签关闭后释放服务端文档。
 * 不通知 didClose 时文档与诊断常驻：长会话反复开关文件内存持续上涨，
 * 重开同一文件还可能拿到关闭前那一版诊断。
 */
async function closeDocument(body, env) {
  if (typeof body?.root !== 'string' || body.root === '') throw missingArgument('root')
  /* 与 open 同口径解析根（符号链接路径要和会话的 root 对上）；测试环境没有 project 表时按原值。 */
  const root = env?.projects?.ensure !== undefined ? env.projects.ensure(body.root).root : body.root
  const rawPath = typeof body?.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const uri = pathToFileURL(absolute).href
  let closed = 0
  for (const session of sessions.values()) {
    if (session.root !== root) continue
    /* 关闭也走每 URI 排队：close 与排队的 change/open 交错时，先删登记再看队列会留下幽灵文档 */
    const release = await lockDocument(session.rpc, uri)
    try {
      if (session.documents.delete(uri) !== true) continue
      closed += 1
      /* 版本号不随关闭清零：重开后叫回旧版本，迟到发布的旧代诊断会被 receiveDiagnostics 当成当前 */
      session.rpc.diagnostics.delete(uri)
      session.rpc.provisionalDiagnostics.delete(uri)
      session.rpc.notify('textDocument/didClose', { textDocument: { uri } })
    } finally {
      release()
    }
  }
  return { closed }
}

/** Host 卸载/重启时收尾所有语言服务：插件被卸载后不能再留一堆 158MB 的常驻进程。 */
export function dropAllSessions() {
  workspaceSymbolsCache.clear()
  externalDefinitionFiles.clear()
  return dropSessionsWhere(() => true)
}

function languageIdOf(language) {
  if (language === 'phtml' || language === 'ctp') return 'php'
  return language
}

function syncDocument(session, absolutePath, content, languageId, force = false) {
  const uri = pathToFileURL(absolutePath).href
  const existing = session.documents.get(uri)
  if (existing === undefined) {
    const version = (session.rpc.documentVersions.get(uri) ?? 0) + 1
    const document = { uri, version, content }
    session.documents.set(uri, document)
    session.rpc.documentVersions.set(uri, version)
    session.rpc.diagnostics.delete(uri)
    session.rpc.provisionalDiagnostics.delete(uri)
    session.rpc.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version, text: content },
    })
    return true
  }
  if (existing.content !== content || force === true) {
    existing.version += 1
    existing.content = content
    session.rpc.documentVersions.set(uri, existing.version)
    session.rpc.diagnostics.delete(uri)
    session.rpc.provisionalDiagnostics.delete(uri)
    session.rpc.notify('textDocument/didChange', {
      textDocument: { uri, version: existing.version },
      contentChanges: [{ text: content }],
    })
    return true
  }
  return false
}

/**
 * 统一解析请求参数并把文档同步给语言服务。
 * 返回 {session, root, absolute, uri, content, language, line, column}。
 */
async function openDocument(body, env, beforeSync, holdLock = false) {
  if (typeof body.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  const language = typeof body.language === 'string' && body.language !== '' ? body.language : 'python'
  const server = serverOfLanguage(language)
  if (server === '') throw new ApiError('unsupported-language', `没有语义层的语言：${language}`, 400)
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  /* 词法路径在根内不代表真实文件在根内：项目内指向外部的软链不能借 LSP 打开越界文件。 */
  /* 项目目录可能已被删除/改名：realpath 失败时按词法根继续，与 embedded.js 同口径，不要 500。 */
  const realRoot = safeReal(root) ?? root
  let realAbsolute
  realAbsolute = safeReal(absolute) ?? null
  if (realAbsolute !== null && !inside(realRoot, realAbsolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  let content
  if (typeof body.content === 'string') {
    content = body.content
  } else {
    try {
      content = await readFile(absolute, 'utf8')
    } catch {
      throw new ApiError('not-found', `文件不存在：${rawPath}`, 404)
    }
  }
  const session = await getSession(root, language)
  const uri = pathToFileURL(absolute).href
  /* 索引是整库状态：在拿文档锁之前等，避免所有请求排队各等一次 8s。 */
  if (server === 'intelephense') await session.rpc.waitForIndex(8000)
  const existing = session.documents.get(uri)
  /* 内容没变时不会发 didChange，也就没有文档同步需要串行；请求可直接并发。 */
  if (holdLock !== true && existing !== undefined && existing.content === content) {
    return { session, root, absolute, uri, content, language, server, changed: false, release: () => {} }
  }
  /* 需要 didOpen/didChange 的请求拿同一 URI 的锁并持有到操作结束，保证请求按文档版本有序：
     别的请求不能在诊断等待期间同步别的内容，也不能在它之后插队触发推送。 */
  const release = await lockDocument(session.rpc, uri)
  try {
    /* 诊断接口必须在下发 didOpen/didChange 之前就把等待者登记好，
       否则推送可能比订阅更早到达而被错过，只能白等到超时。 */
    const force = typeof beforeSync === 'function' ? (await beforeSync(session, uri, content)) === true : false
    const changed = syncDocument(session, absolute, content, languageIdOf(language), force)
    return { session, root, absolute, uri, content, language, server, changed, release }
  } catch (error) {
    release()
    throw error
  }
}

function positionOf(body) {
  const line = Number(body.line)
  const column = Number(body.column)
  if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 1) throw badRequest('line/column is invalid')
  return { line: line - 1, character: column - 1 }
}

function normalizeLocations(root, result, allowExternal = false) {
  const raw = Array.isArray(result) ? result : (result === null || result === undefined ? [] : [result])
  const matches = []
  const seen = new Set()
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const uri = typeof item.uri === 'string' ? item.uri : (typeof item.targetUri === 'string' ? item.targetUri : '')
    /* LocationLink 的 targetSelectionRange 才是标识符选区；targetRange 可能只覆盖整条声明/属性。
       LocationLink 形态（有 targetUri）下 item.range 是发起方文件的 originSelectionRange，
       误配给 targetUri 会跳到目标文件的错误行列，因此只在普通 Location 时使用。 */
    const range = (typeof item.targetUri === 'string'
      ? [item.targetSelectionRange, item.targetRange, item.range]
      : [item.range])
      .find((value) => value !== null && typeof value === 'object')
    if (uri === '' || range === undefined) continue
    let absolute = ''
    try {
      absolute = fileURLToPath(uri)
    } catch {
      continue
    }
    const isExternal = !inside(root, absolute)
    if (isExternal && !allowExternal) continue
    const rel = isExternal ? absolute : relative(root, absolute).split(sep).join('/')
    const line = Number(range.start?.line)
    const character = Number(range.start?.character)
    if (!Number.isFinite(line) || !Number.isFinite(character)) continue
    const key = `${rel}:${line}:${character}`
    if (seen.has(key)) continue
    seen.add(key)
    /* end 是给「重命名」用的：只按起点的行列猜词长会在 `$x` / `Foo::` 这类位置切错。
       location 结果里没有 end 时留空，调用方自己按词边界兜底。 */
    const endLine = Number(range.end?.line)
    const endCharacter = Number(range.end?.character)
    const exact = Number.isFinite(endLine) && Number.isFinite(endCharacter)
    if (isExternal) rememberExternalDefinition(root, absolute)
    matches.push({
      path: rel,
      line: line + 1,
      column: character + 1,
      kind: 'lsp',
      score: 100,
      preview: '',
      ...(isExternal ? { external: true, absolutePath: absolute } : {}),
      ...(exact ? { endLine: endLine + 1, endColumn: endCharacter + 1 } : {}),
    })
  }
  return matches
}

function unsupportedLocationCount(result) {
  const raw = Array.isArray(result) ? result : (result === null || result === undefined ? [] : [result])
  let count = 0
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const uri = typeof item.uri === 'string' ? item.uri : (typeof item.targetUri === 'string' ? item.targetUri : '')
    if (uri === '') continue
    try {
      fileURLToPath(uri)
    } catch {
      count += 1
    }
  }
  return count
}

async function readExternal(body, env) {
  if (typeof body?.root !== 'string' || body.root === '') throw missingArgument('root')
  if (typeof body?.path !== 'string' || body.path === '' || body.path.includes('\u0000')) throw missingArgument('path')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const target = resolve(body.path)
  const entries = externalDefinitionFiles.get(root)
  const expiresAt = entries?.get(target)
  if (expiresAt === undefined || expiresAt <= Date.now()) {
    if (expiresAt !== undefined) entries?.delete(target)
    throw new ApiError('external-not-allowed', '该外部文件未被当前语言服务引用，或授权已过期。请重新跳转定义。', 403)
  }
  /* 登记后软链可能被换成指向凭据目录：读之前按真实目标复核一次 */
  const realTarget = safeReal(target)
  if (realTarget !== undefined && realTarget !== target && isSensitivePath(realTarget)) {
    throw new ApiError('external-not-allowed', '该路径属于凭据或密钥目录，不提供只读查看', 403)
  }
  let info
  try {
    info = await stat(target)
  } catch {
    throw new ApiError('not-found', `外部定义文件不存在：${basename(target)}`, 404)
  }
  if (!info.isFile()) throw new ApiError('not-a-file', '外部定义不是普通文件', 400)
  if (info.size > EXTERNAL_FILE_LIMIT) throw new ApiError('external-too-large', '外部定义文件超过 2 MB，无法以只读标签打开', 400)
  let buffer
  try {
    buffer = await readFile(target)
  } catch (error) {
    throw new ApiError('read-failed', `读取外部定义失败：${String(error?.message ?? error)}`, 500)
  }
  if (buffer.includes(0)) throw new ApiError('external-binary', '外部定义是二进制文件，无法以只读标签打开', 400)
  /* 与 fs.readExternal 同口径：非 UTF-8 文本不能当有效内容打开，否则用户一保存就写成 U+FFFD */
  let notUtf8 = false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    notUtf8 = true
  }
  return { content: notUtf8 ? '' : buffer.toString('utf8'), absolutePath: target, name: basename(target), size: buffer.length, notUtf8 }
}

/** Hover 的 contents 有四种形状：字符串 / {kind,value} / MarkedString / 数组。统一成 markdown 字符串。 */
function hoverText(contents) {
  if (typeof contents === 'string') return contents
  if (contents === null || contents === undefined) return ''
  if (Array.isArray(contents)) return contents.map((item) => hoverText(item)).filter((part) => part !== '').join('\n\n---\n\n')
  if (typeof contents === 'object') {
    if (typeof contents.value === 'string') return contents.value
    if (typeof contents.language === 'string' && typeof contents.value === 'string') return contents.value
    if (typeof contents.contents !== 'undefined') return hoverText(contents.contents)
  }
  return ''
}

async function definition(body, env) {
  const context = await openDocument(body, env)
  try {
    const position = positionOf(body)
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/definition', {
        textDocument: { uri: context.uri },
        position,
      }, 25000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务查询失败：${String(error?.message ?? error)}`, 500)
    }
    const matches = normalizeLocations(context.root, result, true)
    return {
      matches,
      unsupported: unsupportedLocationCount(result),
      current: { path: relative(context.root, context.absolute).split(sep).join('/'), line: position.line + 1, column: position.character + 1 },
      language: context.language,
      server: context.server,
    }
  } finally {
    context.release()
  }
}

async function hover(body, env) {
  const context = await openDocument(body, env)
  try {
    const position = positionOf(body)
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/hover', {
        textDocument: { uri: context.uri },
        position,
      }, 20000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务查询失败：${String(error?.message ?? error)}`, 500)
    }
    const range = result !== null && typeof result === 'object' && result.range !== null && typeof result.range === 'object' ? result.range : null
    return {
      contents: hoverText(result?.contents),
      line: range !== null && Number.isFinite(Number(range.start?.line)) ? Number(range.start.line) + 1 : null,
      column: range !== null && Number.isFinite(Number(range.start?.character)) ? Number(range.start.character) + 1 : null,
      endLine: range !== null && Number.isFinite(Number(range.end?.line)) ? Number(range.end.line) + 1 : null,
      endColumn: range !== null && Number.isFinite(Number(range.end?.character)) ? Number(range.end.character) + 1 : null,
      language: context.language,
      server: context.server,
    }
  } finally {
    context.release()
  }
}

async function signature(body, env) {
  const context = await openDocument(body, env)
  try {
    const position = positionOf(body)
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/signatureHelp', {
        textDocument: { uri: context.uri },
        position,
      }, 20000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务查询失败：${String(error?.message ?? error)}`, 500)
    }
    const raw = Array.isArray(result?.signatures) ? result.signatures : []
    const signatures = raw.slice(0, 20).map((item) => {
      const label = String(item?.label ?? '')
      return {
        label,
        documentation: typeof item?.documentation === 'string' ? item.documentation : String(item?.documentation?.value ?? ''),
        parameters: Array.isArray(item?.parameters)
          ? item.parameters.slice(0, 40).map((param) => ({
            /* 参数 label 是 [start, end) 偏移时，按签名 label 还原出参数文本。 */
            label: typeof param?.label === 'string' ? param.label : (Array.isArray(param?.label) ? label.slice(param.label[0], param.label[1]) : ''),
            documentation: typeof param?.documentation === 'string' ? param.documentation : String(param?.documentation?.value ?? ''),
          }))
          : [],
      }
    })
    return {
      signatures,
      activeSignature: Number.isInteger(result?.activeSignature) ? result.activeSignature : 0,
      activeParameter: Number.isInteger(result?.activeParameter) ? result.activeParameter : 0,
      language: context.language,
      server: context.server,
    }
  } finally {
    context.release()
  }
}

/** LSP 的 CompletionItemKind / SymbolKind 是 1-based 枚举；客户端按 0-based 数组取名称，输出边界统一转成索引。 */
function kindIndexOf(kind) {
  return Number.isInteger(kind) && kind > 0 ? kind - 1 : 0
}

async function completion(body, env) {
  const context = await openDocument(body, env)
  try {
    const position = positionOf(body)
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/completion', {
        textDocument: { uri: context.uri },
        position,
      }, 20000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务查询失败：${String(error?.message ?? error)}`, 500)
    }
    const raw = Array.isArray(result) ? result : (Array.isArray(result?.items) ? result.items : [])
    /* intelephense 在短前缀 + 大候选集时会给出同名同 kind 的两条（类与函数同名、类型与函数同名），
       Monaco 的 suggest 合并层不做同标签折叠，界面就会重复。这里先去重再截断，
       否则重复项还会白白占掉 300 条的预算。 */
    const seen = new Set()
    const items = []
    for (const item of raw) {
      const label = String(item?.label ?? '')
      if (label === '') continue
      const kind = kindIndexOf(item?.kind)
      const next = {
        label,
        kind,
        detail: typeof item?.detail === 'string' ? item.detail : '',
        documentation: typeof item?.documentation === 'string' ? item.documentation : String(item?.documentation?.value ?? ''),
        insertText: typeof item?.insertText === 'string' ? item.insertText : label,
        insertTextFormat: Number.isInteger(item?.insertTextFormat) && item.insertTextFormat > 0 ? item.insertTextFormat : 1,
        filterText: typeof item?.filterText === 'string' ? item.filterText : '',
        sortText: typeof item?.sortText === 'string' ? item.sortText : '',
        preselect: item?.preselect === true,
      }
      /* textEdit 可能是 TextEdit 或 InsertReplaceEdit：只透传可安全重建为 Monaco 编辑的普通区间形式；
         其它字段保持不变，由客户端决定 snippet 规则。 */
      const edit = item?.textEdit !== null && typeof item?.textEdit === 'object' ? item.textEdit : null
      if (edit !== null && typeof edit.newText === 'string' && edit.insert !== null && typeof edit.insert === 'object' && edit.replace !== null && typeof edit.replace === 'object') {
        next.textEdit = { insert: edit.insert, replace: edit.replace, newText: edit.newText }
      } else if (edit !== null && typeof edit.newText === 'string' && edit.range !== null && typeof edit.range === 'object') {
        next.textEdit = { range: edit.range, newText: edit.newText }
      } else if (typeof item?.textEditText === 'string') {
        next.textEditText = item.textEditText
      }
      /* 只按 label+kind 去重会把同名重载（不同签名/textEdit）折掉；按完整归一结果做稳定 key。 */
      const key = JSON.stringify(next)
      if (seen.has(key)) continue
      seen.add(key)
      items.push(next)
      if (items.length >= 300) break
    }
    return { items, language: context.language, server: context.server }
  } finally {
    context.release()
  }
}

async function references(body, env) {
  const context = await openDocument(body, env)
  try {
    const position = positionOf(body)
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/references', {
        textDocument: { uri: context.uri },
        position,
        context: { includeDeclaration: body.includeDeclaration !== false },
      }, 25000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务查询失败：${String(error?.message ?? error)}`, 500)
    }
    return { matches: normalizeLocations(context.root, result), language: context.language, server: context.server }
  } finally {
    context.release()
  }
}

function rangeOf(body) {
  const start = positionOf(body)
  const endLine = Number(body.endLine ?? body.line)
  const endColumn = Number(body.endColumn ?? body.column)
  if (!Number.isInteger(endLine) || endLine < 1 || !Number.isInteger(endColumn) || endColumn < 1) {
    throw badRequest('endLine/endColumn is invalid')
  }
  const end = { line: endLine - 1, character: endColumn - 1 }
  if (end.line < start.line || (end.line === start.line && end.character < start.character)) throw badRequest('range is invalid')
  return { start, end }
}

function uriPathInRoot(root, uri) {
  if (typeof uri !== 'string' || uri === '') return null
  try {
    const absolute = fileURLToPath(uri)
    return inside(root, absolute) ? absolute : null
  } catch {
    return null
  }
}

/** 文本的换行风格；混合换行返回 ''，调用方不做转换。 */
function lineEndingOf(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/\n/g) ?? []).length - crlf
  if (crlf > 0 && lf > 0) return ''
  return crlf > 0 ? '\r\n' : (lf > 0 ? '\n' : '')
}

/** 行首偏移表，按 \n 切行；\r\n 的 \r 属于上一行行尾，不参与列计算。 */
function lineStartsOf(text) {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function offsetAtPosition(text, starts, position) {
  const line = Number(position?.line)
  const character = Number(position?.character)
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return null
  if (line >= starts.length) return null
  const lineStart = starts[line]
  const nextStart = line + 1 < starts.length ? starts[line + 1] : text.length
  let lineEnd = nextStart
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd -= 1
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1
  return Math.min(lineStart + character, lineEnd)
}

/**
 * 应用 textDocument/formatting 返回的 TextEdit[]（0-based，UTF-16 列）。
 * 编辑按位置从后往前应用；任一编辑无效应、越界或互相重叠时整批拒绝，返回原文，
 * 避免半应用产生比原文更差的代码。
 * 服务端按 LF 返回时，保持原文的 CRLF——否则 Windows 文件会被整篇改写行尾。
 */
export function applyFormattingEdits(content, edits) {
  if (typeof content !== 'string') return ''
  const source = Array.isArray(edits) ? edits : []
  const starts = lineStartsOf(content)
  const changes = []
  for (const [index, edit] of source.entries()) {
    if (edit === null || typeof edit !== 'object' || typeof edit.newText !== 'string') return content
    const start = offsetAtPosition(content, starts, edit.range?.start)
    const end = offsetAtPosition(content, starts, edit.range?.end)
    if (start === null || end === null || end < start) return content
    changes.push({ start, end, text: edit.newText, index })
  }
  /* 从后往前应用；同位置同长度的多条插入按服务端数组顺序落地，
     所以同分时用原始下标倒序排，应用完即恢复成原顺序。 */
  changes.sort((left, right) => right.start - left.start || right.end - left.end || right.index - left.index)
  let boundary = content.length + 1
  for (const change of changes) {
    /* 与已应用的编辑重叠：格式化的编辑本应互不相交，出现即服务端异常，整批拒绝。 */
    if (change.end > boundary) return content
    boundary = change.start
  }
  let next = content
  for (const change of changes) {
    next = next.slice(0, change.start) + change.text + next.slice(change.end)
  }
  const sourceEol = lineEndingOf(content)
  if (sourceEol === '') return next
  if (lineEndingOf(next) === sourceEol) return next
  /* 服务端可能只对插入位置用 LF、保留其余 CRLF：按原文风格统一，避免混合换行。 */
  return sourceEol === '\r\n'
    ? next.replace(/\r\n|\r|\n/g, '\r\n')
    : next.replace(/\r\n|\r/g, '\n')
}

/** offset → LSP 位置（0-based 行列），按 UTF-16 列计算。 */
function positionAtOffset(text, offset) {
  const starts = lineStartsOf(text)
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (starts[mid] <= offset) low = mid
    else high = mid - 1
  }
  const lineStart = starts[low]
  let lineEnd = low + 1 < starts.length ? starts[low + 1] - 1 : text.length
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1
  return { line: low, character: Math.max(0, Math.min(offset, lineEnd) - lineStart) }
}

async function formatViaLsp(body, env, method) {
  if (typeof body.root !== 'string' || body.root === '' || typeof body.path !== 'string' || body.path === '') {
    throw badRequest('root and path are required')
  }
  const language = typeof body.language === 'string' && body.language !== '' ? body.language : 'python'
  /* 持锁到请求结束：formatting 返回的是按服务端当前文档内容生成的 TextEdit，
     若不持锁，并发 didChange 换内容后结果会套在旧内容上产生损坏文件。 */
  const opened = await openDocument({ ...body, language }, env, undefined, true)
  try {
    const options = {
      tabSize: Number.isInteger(body.tabSize) && body.tabSize > 0 && body.tabSize <= 16 ? body.tabSize : 2,
      insertSpaces: body.insertSpaces !== false,
    }
    const params = { textDocument: { uri: opened.uri }, options }
    if (method === 'textDocument/rangeFormatting') {
      const start = Number(body.rangeStart)
      const end = Number(body.rangeEnd)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > opened.content.length || start >= end) {
        throw new ApiError('bad-range', '选区范围无效', 400)
      }
      params.range = { start: positionAtOffset(opened.content, start), end: positionAtOffset(opened.content, end) }
    }
    const result = await opened.session.rpc.request(method, params, 20000)
    return {
      content: applyFormattingEdits(opened.content, result),
      language: opened.language,
      server: opened.server,
      formatter: 'lsp',
    }
  } finally {
    if (typeof opened.release === 'function') opened.release()
  }
}

/**
 * 用当前文档的语言服务格式化整篇。外部格式器缺失/不支持时由 format.js 兜底调用；
 * 这里不判断工具是否存在，只把 LSP 的 TextEdit 应用到打开时的文档内容。
 */
export async function formatDocumentLsp(body, env) {
  return formatViaLsp(body, env, 'textDocument/formatting')
}

/** 同 formatDocumentLsp，但只请求选区；TextEdit 仍按整篇应用，由服务端保证不改选区外内容。 */
export async function formatRangeLsp(body, env) {
  return formatViaLsp(body, env, 'textDocument/rangeFormatting')
}

function normalizeTextEdit(edit) {
  if (edit === null || typeof edit !== 'object') return null
  const range = edit.range
  if (range === null || typeof range !== 'object') return null
  const line = Number(range.start?.line)
  const character = Number(range.start?.character)
  const endLine = Number(range.end?.line)
  const endCharacter = Number(range.end?.character)
  if (![line, character, endLine, endCharacter].every(Number.isInteger)) return null
  if (line < 0 || character < 0 || endLine < line || endCharacter < 0) return null
  if (endLine === line && endCharacter < character) return null
  if (typeof edit.newText !== 'string') return null
  return { line: line + 1, column: character + 1, endLine: endLine + 1, endColumn: endCharacter + 1, newText: edit.newText }
}

/**
 * 把 LSP WorkspaceEdit 的两种标准形态（changes / documentChanges）统一成
 * 1-based 行列的文本编辑列表。只收项目内的纯文本编辑；文件创建/重命名/删除、
 * 项目外 URI 与畸形编辑都计入 skipped，由调用方决定拒绝还是跳过整条动作。
 */
export function normalizeWorkspaceEdit(root, result) {
  const out = { edits: [], skipped: 0 }
  if (result === null || typeof result !== 'object') return out
  const seen = new Set()
  const addEdits = (uri, edits) => {
    const absolute = uriPathInRoot(root, uri)
    if (absolute === null || !Array.isArray(edits)) {
      out.skipped += 1
      return
    }
    const rel = relative(root, absolute).split(sep).join('/')
    for (const raw of edits) {
      const edit = normalizeTextEdit(raw)
      if (edit === null) {
        out.skipped += 1
        continue
      }
      const key = `${rel}:${edit.line}:${edit.column}:${edit.endLine}:${edit.endColumn}:${edit.newText}`
      if (seen.has(key)) continue
      seen.add(key)
      out.edits.push({ path: rel, ...edit })
    }
  }
  /* LSP 规范：同时给出两种形态时以 documentChanges 为准，避免把回退用的 changes
     再叠加一遍；没有 documentChanges 时才读取 changes。 */
  const hasDocumentChanges = Array.isArray(result.documentChanges)
  if (!hasDocumentChanges && result.changes !== null && typeof result.changes === 'object') {
    for (const [uri, edits] of Object.entries(result.changes)) addEdits(uri, edits)
  }
  if (hasDocumentChanges) {
    for (const change of result.documentChanges) {
      if (change !== null && typeof change === 'object' && typeof change.textDocument?.uri === 'string' && Array.isArray(change.edits)) {
        addEdits(change.textDocument.uri, change.edits)
      } else {
        out.skipped += 1
      }
    }
  }
  return out
}

async function rename(body, env) {
  const context = await openDocument(body, env)
  try {
    const position = positionOf(body)
    const newName = typeof body.newName === 'string' ? body.newName : ''
    if (newName.trim() === '' || /[\u0000-\u001f]/.test(newName) || Array.from(newName).length > 200) {
      throw badRequest('newName is invalid')
    }
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/rename', {
        textDocument: { uri: context.uri },
        position,
        newName,
      }, 25000)
    } catch (error) {
      const detail = String(error?.message ?? error)
      /* 只有语言服务明确不支持 rename 时才允许客户端回退到文本替换；
         超时、进程退出或服务内部报错必须展示给用户，避免悄悄换语义。 */
      if (error instanceof ApiError && error.code === 'lsp-error' && /method not found|not supported|not implemented|unsupported|不支持/i.test(detail)) {
        throw new ApiError('lsp-rename-unsupported', `语言服务不支持重命名：${detail}`, 501)
      }
      throw new ApiError('lsp-failed', `语言服务重命名失败：${detail}`, 500)
    }
    const normalized = normalizeWorkspaceEdit(context.root, result)
    if (normalized.skipped > 0) {
      throw new ApiError('lsp-unsupported-edit', '语言服务返回了无法安全应用的编辑（含文件级操作或非法范围）', 422)
    }
    /* 原文档版本：LSP 返回的编辑基于本次同步的文档内容计算，客户端应用前应确认本地文档仍是这一版。 */
    const version = context.session.documents.get(context.uri)?.version ?? null
    return { edits: normalized.edits, version, language: context.language, server: context.server }
  } finally {
    context.release()
  }
}

function normalizeContextDiagnostics(raw) {
  const out = []
  for (const item of (Array.isArray(raw) ? raw : []).slice(0, 50)) {
    if (item === null || typeof item !== 'object') continue
    const line = Number(item.line)
    const column = Number(item.column)
    const endLine = Number(item.endLine ?? item.line)
    const endColumn = Number(item.endColumn ?? item.column)
    if (![line, column, endLine, endColumn].every(Number.isInteger) || line < 1 || column < 1 || endLine < 1 || endColumn < 1) continue
    const severity = Number.isInteger(item.severity) && item.severity >= 1 && item.severity <= 4 ? item.severity : 1
    const message = typeof item.message === 'string' && item.message !== '' ? item.message : 'Diagnostic'
    const diagnostic = {
      range: {
        start: { line: line - 1, character: column - 1 },
        end: { line: Math.max(line - 1, endLine - 1), character: Math.max(0, endColumn - 1) },
      },
      severity,
      message,
    }
    if (typeof item.source === 'string' && item.source !== '') diagnostic.source = item.source
    if (typeof item.code === 'string' || typeof item.code === 'number') diagnostic.code = item.code
    out.push(diagnostic)
  }
  return out
}

function allowedCodeActionKind(kind) {
  if (kind === '' || kind === 'quickfix' || kind.startsWith('quickfix.')) return true
  return kind === 'source.organizeImports' || kind.startsWith('source.organizeImports.')
    || kind === 'source.fixAll' || kind.startsWith('source.fixAll.')
}

function editsOverlap(edits) {
  const sorted = [...edits].sort((a, b) => a.line - b.line || a.column - b.column || a.endLine - b.endLine || a.endColumn - b.endColumn)
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]
    const next = sorted[i]
    const nextBeforePrevEnd = next.line < prev.endLine || (next.line === prev.endLine && next.column < prev.endColumn)
    if (nextBeforePrevEnd) return true
  }
  return false
}

async function codeActions(body, env) {
  const context = await openDocument(body, env)
  try {
    const range = rangeOf(body)
    const only = Array.isArray(body.only) ? body.only.filter((kind) => typeof kind === 'string' && kind !== '') : []
    const requestContext = {
      diagnostics: normalizeContextDiagnostics(body.diagnostics),
      triggerKind: Number.isInteger(body.triggerKind) ? body.triggerKind : 1,
    }
    if (only.length > 0) requestContext.only = only
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/codeAction', {
        textDocument: { uri: context.uri },
        range,
        context: requestContext,
      }, 15000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务代码操作失败：${String(error?.message ?? error)}`, 500)
    }
    const currentPath = relative(context.root, context.absolute).split(sep).join('/')
    const actions = []
    const seen = new Set()
    for (const raw of Array.isArray(result) ? result : []) {
      if (raw === null || typeof raw !== 'object' || raw.disabled === true) continue
      const title = typeof raw.title === 'string' ? raw.title.trim() : ''
      if (title === '') continue
      const kind = typeof raw.kind === 'string' ? raw.kind : ''
      if (!allowedCodeActionKind(kind)) continue
      if (raw.edit === null || typeof raw.edit !== 'object') continue
      const normalized = normalizeWorkspaceEdit(context.root, raw.edit)
      /* 当前客户端只原地应用当前文件；跨文件或带资源操作的动作不能假装已经执行 */
      if (normalized.skipped > 0 || normalized.edits.length === 0) continue
      const edits = normalized.edits.filter((edit) => edit.path === currentPath)
      if (edits.length !== normalized.edits.length || editsOverlap(edits)) continue
      const key = `${kind}\u0000${title}`
      if (seen.has(key)) continue
      seen.add(key)
      actions.push({ title, kind, isPreferred: raw.isPreferred === true, edits })
      if (actions.length >= 50) break
    }
    return { actions, language: context.language, server: context.server }
  } finally {
    context.release()
  }
}

/** DocumentSymbol 是嵌套树，摊平成「类 + 方法」的线性列表。 */
function flattenSymbols(list, depth, out) {
  if (!Array.isArray(list)) return out
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const name = String(item.name ?? '')
    if (name === '') continue
    const range = item.range !== null && typeof item.range === 'object' ? item.range : (item.location?.range ?? null)
    const selection = item.selectionRange !== null && typeof item.selectionRange === 'object' ? item.selectionRange : null
    const character = (selection?.start ?? range?.start)?.character
    out.push({
      name,
      kind: kindIndexOf(item.kind),
      detail: String(item.detail ?? ''),
      depth,
      line: range !== null && Number.isFinite(Number(range.start?.line)) ? Number(range.start.line) + 1 : 1,
      column: Number.isFinite(Number(character)) ? Number(character) + 1 : 1,
      endLine: range !== null && Number.isFinite(Number(range.end?.line)) ? Number(range.end.line) + 1 : 1,
    })
    if (Array.isArray(item.children) && item.children.length > 0) flattenSymbols(item.children, depth + 1, out)
  }
  return out
}

async function symbols(body, env) {
  const context = await openDocument(body, env)
  try {
    let result = null
    try {
      result = await context.session.rpc.request('textDocument/documentSymbol', {
        textDocument: { uri: context.uri },
      }, 20000)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError('lsp-failed', `语言服务查询失败：${String(error?.message ?? error)}`, 500)
    }
    return { symbols: flattenSymbols(result, 0, []), language: context.language, server: context.server }
  } finally {
    context.release()
  }
}

const SYMBOL_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target',
  '.venv', 'venv', '__pycache__', '.cache', '.next', '.nuxt', 'coverage',
  '.idea', '.vscode', '.dsh', '.ide-lsp',
])
const SYMBOL_EXT = {
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.ts': 'javascript', '.tsx': 'javascript', '.mts': 'javascript', '.cts': 'javascript',
  '.php': 'php', '.phtml': 'php',
  '.py': 'python', '.pyw': 'python',
  '.go': 'go', '.rs': 'rust', '.rb': 'ruby',
}
const SYMBOL_RULES = {
  javascript: [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g, kind: 12 },
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g, kind: 5 },
    { re: /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/g, kind: 11 },
    { re: /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/g, kind: 26 },
    { re: /^\s*(?:export\s+)?(?:declare\s+)?enum\s+([A-Za-z_$][\w$]*)/g, kind: 10 },
    { re: /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/g, kind: 14 },
    {
      re: /^\s{2,}(?:(?:public|private|protected|static|async|readonly|override)\s+)*(?:get\s+|set\s+)?(?!if\b|for\b|while\b|switch\b|catch\b|function\b|return\b)([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{}]+)?\{/g,
      kind: 6,
    },
  ],
  php: [
    { re: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)/g, kind: 12 },
    { re: /^\s*(?:abstract\s+|final\s+|readonly\s+)*class\s+([A-Za-z_]\w*)/g, kind: 5 },
    { re: /^\s*(?:abstract\s+|final\s+)*interface\s+([A-Za-z_]\w*)/g, kind: 11 },
    { re: /^\s*(?:abstract\s+|final\s+)*trait\s+([A-Za-z_]\w*)/g, kind: 5 },
    { re: /^\s*(?:abstract\s+|final\s+)*enum\s+([A-Za-z_]\w*)/g, kind: 10 },
    { re: /^\s*(?:(?:public|private|protected)\s+)?const\s+([A-Za-z_]\w*)\s*=/g, kind: 14 },
  ],
  python: [
    {
      re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/g,
      kind: (match) => (match[0].match(/^\s*/)[0].length > 0 ? 6 : 12),
    },
    { re: /^\s*class\s+([A-Za-z_]\w*)/g, kind: 5 },
  ],
  go: [
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g, kind: 12 },
    { re: /^\s*type\s+([A-Za-z_]\w*)\s+struct\b/g, kind: 23 },
    { re: /^\s*type\s+([A-Za-z_]\w*)\s+interface\b/g, kind: 11 },
    { re: /^\s*type\s+([A-Za-z_]\w*)\b/g, kind: 26 },
  ],
  rust: [
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/g, kind: 12 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/g, kind: 23 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/g, kind: 10 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/g, kind: 11 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/g, kind: 26 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_]\w*)/g, kind: 14 },
  ],
  ruby: [
    { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/g, kind: 12 },
    { re: /^\s*(?:class|module)\s+([A-Za-z_]\w*)/g, kind: 5 },
    { re: /^\s*([A-Z][A-Z0-9_]*)\s*=/g, kind: 14 },
  ],
}

function symbolLanguageOfFile(name) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return ''
  return SYMBOL_EXT[name.slice(dot).toLowerCase()] ?? ''
}

async function scanWorkspaceSymbols(root) {
  const MAX_FILES = 8000
  const MAX_SYMBOLS = 1500
  const files = []
  let hitFileLimit = false
  const walk = async (dir, rel) => {
    if (files.length >= MAX_FILES) {
      hitFileLimit = true
      return
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        hitFileLimit = true
        return
      }
      if (entry.isSymbolicLink()) continue
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SYMBOL_SKIP_DIRS.has(entry.name)) await walk(join(dir, entry.name), childRel)
        continue
      }
      if (!entry.isFile()) continue
      const lang = symbolLanguageOfFile(entry.name)
      if (lang !== '') files.push({ rel: childRel, abs: join(dir, entry.name), lang })
    }
  }
  await walk(root, '')
  const symbols = []
  let truncated = hitFileLimit
  for (const file of files) {
    if (symbols.length >= MAX_SYMBOLS) {
      truncated = true
      break
    }
    let text
    try {
      const info = await stat(file.abs)
      if (!info.isFile() || info.size > 512 * 1024) continue
      text = await readFile(file.abs, 'utf8')
    } catch {
      continue
    }
    if (text.includes('\u0000')) continue
    const lines = text.split(/\r?\n/)
    let perFile = 0
    for (let i = 0; i < lines.length; i += 1) {
      if (perFile >= 80 || symbols.length >= MAX_SYMBOLS) break
      const line = lines[i]
      if (line.length > 500) continue
      for (const rule of SYMBOL_RULES[file.lang] ?? []) {
        rule.re.lastIndex = 0
        let match
        while ((match = rule.re.exec(line)) !== null) {
          const name = typeof match[1] === 'string' ? match[1] : ''
          if (name === '') continue
          const kind = typeof rule.kind === 'function' ? rule.kind(match) : rule.kind
          const column = match.index + match[0].lastIndexOf(name) + 1
          symbols.push({
            name,
            kind: kindIndexOf(kind),
            container: file.lang,
            path: file.rel,
            line: i + 1,
            column: Math.max(1, column),
          })
          perFile += 1
          if (perFile >= 80 || symbols.length >= MAX_SYMBOLS) break
        }
        if (perFile >= 80 || symbols.length >= MAX_SYMBOLS) break
      }
    }
  }
  return { symbols, truncated }
}

const workspaceSymbolsCache = new Map()
const WORKSPACE_SYMBOLS_TTL = 20_000

async function fallbackWorkspaceSymbols(root, query) {
  const now = Date.now()
  const cached = workspaceSymbolsCache.get(root)
  let scan
  if (cached !== undefined && now - cached.at < WORKSPACE_SYMBOLS_TTL) {
    scan = cached.data
  } else {
    scan = await scanWorkspaceSymbols(root)
    workspaceSymbolsCache.set(root, { at: now, data: scan })
    if (workspaceSymbolsCache.size > 12) {
      const oldest = workspaceSymbolsCache.keys().next().value
      if (oldest !== undefined) workspaceSymbolsCache.delete(oldest)
    }
  }
  const needle = query.toLowerCase()
  const seen = new Set()
  const symbols = []
  let cut = false
  for (let i = 0; i < scan.symbols.length; i += 1) {
    const item = scan.symbols[i]
    if (needle !== '' && !`${item.name}\n${item.container}\n${item.path}`.toLowerCase().includes(needle)) continue
    const key = `${item.path}:${item.line}:${item.column}:${item.name}`
    if (seen.has(key)) continue
    seen.add(key)
    if (symbols.length >= 300) {
      cut = true
      break
    }
    symbols.push(item)
  }
  return { symbols, truncated: scan.truncated || cut }
}

function normalizeLspWorkspaceSymbols(root, result) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(result) ? result : []) {
    if (item === null || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (name === '') continue
    const location = item.location !== null && typeof item.location === 'object' ? item.location : null
    if (location === null) continue
    const absolute = uriPathInRoot(root, location.uri)
    if (absolute === null) continue
    const rel = relative(root, absolute).split(sep).join('/')
    const range = location.range !== null && typeof location.range === 'object'
      ? location.range
      : (item.range !== null && typeof item.range === 'object' ? item.range : null)
    let line = Number(range?.start?.line)
    let column = Number(range?.start?.character)
    if (!Number.isInteger(line) || line < 0) line = 0
    if (!Number.isInteger(column) || column < 0) column = 0
    const kind = Number.isInteger(item.kind) && item.kind >= 1 && item.kind <= 26 ? item.kind - 1 : 0
    const key = `${rel}:${line}:${column}:${name}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      name,
      kind,
      container: typeof item.containerName === 'string' ? item.containerName : '',
      path: rel,
      line: line + 1,
      column: column + 1,
    })
    if (out.length >= 500) break
  }
  return out
}

/**
 * 从项目根标记文件与根目录源码扩展名探测可用的外部 LSP 语言。
 * 仅返回有外部服务映射的语言（内置 TS/JS 不走外部 workspace/symbol）；
 * 同一服务只保留第一个语言，例如 C 与 C++ 共用 clangd，避免重复拉起/请求。
 */
const WORKSPACE_LANGUAGE_SIGNALS = {
  php: { markers: ['composer.json'], extensions: ['.php'] },
  python: { markers: ['pyproject.toml', 'setup.py', 'requirements.txt', 'pytest.ini'], extensions: ['.py'] },
  go: { markers: ['go.mod'], extensions: ['.go'] },
  rust: { markers: ['Cargo.toml'], extensions: ['.rs'] },
  java: { markers: ['pom.xml', 'build.gradle', 'settings.gradle', 'build.sbt'], extensions: ['.java'] },
  kotlin: { markers: ['build.gradle.kts', 'settings.gradle.kts'], extensions: ['.kt'] },
  csharp: { markerPattern: /\.(sln|csproj)$/i, extensions: ['.cs'] },
  c: { markers: ['compile_commands.json', 'CMakeLists.txt'], extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp'] },
  ruby: { markers: ['Gemfile'], extensions: ['.rb'] },
  swift: { markers: ['Package.swift'], extensions: ['.swift'] },
  dart: { markers: ['pubspec.yaml'], extensions: ['.dart'] },
  lua: { markers: ['.luarc.json', '.stylua.toml', 'stylua.toml'], extensions: ['.lua'] },
  sql: { extensions: ['.sql'] },
  shell: { markers: ['.bashrc', '.zshrc', '.bash_profile', '.zprofile', '.envrc'], extensions: ['.sh', '.bash', '.zsh', '.fish'] },
  yaml: { markers: ['.yamllint', '.yamllint.yml', '.yamllint.yaml', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'], extensions: ['.yaml', '.yml'] },
  toml: { markers: ['.taplo.toml', 'taplo.toml'], extensions: ['.toml'] },
  'objective-c': { markers: ['Podfile'], extensions: ['.m', '.mm'] },
}
const LEGACY_DETECTED_LANGUAGES = [
  'php', 'python', 'go', 'rust', 'java', 'kotlin', 'csharp', 'c', 'ruby', 'swift', 'dart', 'lua', 'sql',
]
const DETECTED_LANGUAGE_ORDER = [
  ...LEGACY_DETECTED_LANGUAGES,
  ...IDE_LSP_LANGUAGES_LIST.filter((language) =>
    WORKSPACE_LANGUAGE_SIGNALS[language] && !LEGACY_DETECTED_LANGUAGES.includes(language)),
]

export async function detectedWorkspaceLanguages(root) {
  let names
  try {
    const entries = await readdir(root, { withFileTypes: true })
    names = entries.filter((entry) => entry.isFile() || entry.isSymbolicLink()).map((entry) => entry.name)
  } catch {
    return []
  }
  const has = (name) => names.includes(name)
  /* 专属标记文件（pyproject.toml/Cargo.toml/pubspec.yaml/.stylua.toml 等）归各自语言，不触发通用 yaml/toml 探测 */
  const claimedMarkers = new Set(Object.values(WORKSPACE_LANGUAGE_SIGNALS).flatMap((signal) => signal.markers ?? []))
  const hasSignal = (signal) => {
    if (signal.markerPattern && names.some((name) => signal.markerPattern.test(name))) return true
    if ((signal.markers ?? []).some(has)) return true
    const extensions = signal.extensions ?? []
    if (extensions.length === 0) return false
    return names.some((name) =>
      !claimedMarkers.has(name) && extensions.some((extension) => name.toLowerCase().endsWith(extension)))
  }
  const out = []
  const seenServers = new Set()
  const add = (language) => {
    const server = serverOfLanguage(language)
    if (server === '' || seenServers.has(server)) return
    seenServers.add(server)
    out.push(language)
  }
  for (const language of DETECTED_LANGUAGE_ORDER) {
    if (WORKSPACE_LANGUAGE_SIGNALS[language] && hasSignal(WORKSPACE_LANGUAGE_SIGNALS[language])) add(language)
  }
  return out
}

async function workspaceSymbols(body, env) {
  if (typeof body?.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const query = typeof body.query === 'string' ? body.query.trim().slice(0, 200) : ''
  const requested = typeof body.language === 'string' ? body.language : ''
  const requestedLanguage = serverOfLanguage(requested) !== '' ? requested : ''
  const candidates = requestedLanguage !== ''
    ? [requestedLanguage]
    : await detectedWorkspaceLanguages(root)
  let missing = ''
  for (const language of candidates) {
    let session
    try {
      session = await getSession(root, language)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'lsp-missing' && missing === '') missing = error.message
      continue
    }
    try {
      const result = await session.rpc.request('workspace/symbol', { query }, 15000)
      const symbols = normalizeLspWorkspaceSymbols(root, result)
      if (symbols.length > 0) {
        return { symbols: symbols.slice(0, 300), truncated: symbols.length > 300, source: 'lsp', language, server: session.server }
      }
    } catch {
      /* 服务端不支持或超时：继续走项目扫描，至少让 ⌘T 有结果 */
    }
  }
  const fallback = await fallbackWorkspaceSymbols(root, query)
  return {
    symbols: fallback.symbols,
    truncated: fallback.truncated === true,
    source: 'fallback',
    language: candidates[0] ?? '',
    server: '',
    /* 文本兜底扫不到该语言时，明说「缺服务」而不是返回空列表让用户以为没符号。 */
    hint: fallback.symbols.length === 0 && missing !== '' ? missing : '',
  }
}

/** 诊断 severity：LSP 1=Error 2=Warning 4=Hint；沿用 lint 通道口径 1=Error 0=Warning 2=Info。 */
function diagnosticsOf(root, raw) {
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item === null || typeof item !== 'object') continue
    const range = item.range !== null && typeof item.range === 'object' ? item.range : null
    if (range === null) continue
    const lspSeverity = Number.isInteger(item.severity) ? item.severity : 3
    out.push({
      severity: lspSeverity === 1 ? 1 : (lspSeverity === 2 ? 0 : 2),
      lspSeverity,
      message: String(item.message ?? ''),
      line: Number(range.start?.line) + 1,
      column: Number(range.start?.character) + 1,
      endLine: Number(range.end?.line) + 1,
      endColumn: Number(range.end?.character) + 1,
      code: String(item.code ?? ''),
      source: String(item.source ?? ''),
    })
  }
  void root
  return out
}

/** 丢掉范围超出当前文档的迟到诊断：语言服务的旧内容推送可能在新内容同步之后才到。 */
function validDiagnosticsForContent(raw, content) {
  const lines = content.split('\n')
  const valid = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const range = item?.range
    if (range === null || typeof range !== 'object') continue
    const startLine = Number(range.start?.line)
    const startChar = Number(range.start?.character)
    const endLine = Number(range.end?.line)
    const endChar = Number(range.end?.character)
    if (!Number.isInteger(startLine) || !Number.isInteger(startChar) || !Number.isInteger(endLine) || !Number.isInteger(endChar)) continue
    if (startLine < 0 || startLine >= lines.length || endLine < startLine || endLine >= lines.length) continue
    const startLength = lines[startLine].replace(/\r$/, '').length
    const endLength = lines[endLine].replace(/\r$/, '').length
    if (startChar < 0 || startChar > startLength || endChar < 0 || endChar > endLength) continue
    if (startLine === endLine && endChar < startChar) continue
    valid.push(item)
  }
  return valid
}

/**
 * Intelephense 不认识 Swoft/Laravel 这类「文档注释即用法」的框架注解：
 * use 进来的类只出现在 `@ExceptionHandler(MpException::class)`、`@Middleware(ApiAppMiddleware::class)`
 * 这样的注释里，它照样报 P1003 "Symbol 'X' is declared but not used."。
 * 实测真实项目 12 个文件 11 条诊断全是这种假阳性 —— 直接展示会把编辑器刷满黄线，
 * 真出问题的那一条反而看不见。所以只丢「符号在别处确实出现过」的 P1003，其余照旧保留。
 */
const UNUSED_SYMBOL = /^Symbol '([^']+)' is declared but not used\.$/

function dropAnnotationNoise(diagnostics, content) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return diagnostics
  const lines = content.split('\n')
  const kept = []
  for (const item of diagnostics) {
    if (item.code !== 'P1003') {
      kept.push(item)
      continue
    }
    const matched = UNUSED_SYMBOL.exec(item.message)
    if (matched === null) {
      kept.push(item)
      continue
    }
    const symbol = matched[1]
    /* 除 use 语句本身外，符号在文件里还出现过 -> 是被注解用掉的，不是真的没用。
       必须按整词匹配：子串命中（Foo 落在 FooBar 里）会把真实未使用诊断一起吞掉。 */
    /* 边界不能用 \b：`$a`、`Foo\Bar` 的首尾是符号字符或反斜杠，\b 在词/非词切换处并不成立。
       用标识符字符集（字母数字、_、$、\）做前后 lookaround，保证只按整词命中。 */
    const symbolPattern = new RegExp(`(?<![A-Za-z0-9_$\\\\])${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$\\\\])`)
    let mentioned = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith('use ') || trimmed.startsWith('use function ') || trimmed.startsWith('use const ')) continue
      if (symbolPattern.test(line)) {
        mentioned = true
        break
      }
    }
    if (mentioned === false) kept.push(item)
  }
  return kept
}

/** 空诊断的稳定窗口：短于此值就当作「还在分析」，先等下一次推送再下结论。 */
const DIAGNOSTIC_SETTLE_MS = 1500
/* 无 version 推送的服务在首诊超时时会重建会话隔离旧推送；整库索引服务重连一次就可能再超时，
   两分钟内只允许重建一次，之后按 checked=false 如实返回，避免 spawn/索引循环。 */
const DIAGNOSTIC_RETIRE_COOLDOWN_MS = 120000
const recentDiagnosticsRetire = new Map()

/** 同一会话同一 URI 的同步与诊断等待共享一把异步锁：从 didOpen/didChange 前拿到操作结束（诊断要拿到结果）。
 *  不依赖 publishDiagnostics 的 version（intelephense 不返回，无法区分迟到推送属于哪一代）；
 *  锁只护文档同步与请求，不等待语言服务反压，任何路径都不在持锁时再次获取同一把锁。 */
const documentLocks = new WeakMap()

async function lockDocument(rpc, uri) {
  let locks = documentLocks.get(rpc)
  if (locks === undefined) {
    locks = new Map()
    documentLocks.set(rpc, locks)
  }
  const previous = locks.get(uri) ?? Promise.resolve()
  let release
  const gate = new Promise((resolvePromise) => { release = resolvePromise })
  const tail = previous.then(() => gate)
  locks.set(uri, tail)
  await previous
  let released = false
  return () => {
    if (released) return
    released = true
    release()
    if (locks.get(uri) === tail) locks.delete(uri)
  }
}

/**
 * 语义诊断。
 *
 * 关键点：intelephense 的 `publishDiagnostics` 推送里**不带 version**（实测只有
 * `uri` + `diagnostics`），所以没法用版本号判断「这份推送是不是针对当前内容」。
 * 唯一可靠的判据是**推送对象是否换过**：每一轮 didOpen/didChange 之后服务端都会重推一次
 * （实测同一内容再发一次 didChange 也会重推），所以
 *
 *   - 推送对象在本次同步之后变了 → 这份就是针对当前内容的，直接用；
 *   - 没变 → 说明本次同步后还没推，等它（4s 上限，超时用手里已有的）。
 *
 * 这样既不会把「刚开始分析时推的空数组」当成干净文件（那会让有错误的文件看起来没错误），
 * 也不会让干净文件每次白等 4s（内容没变时根本不发 didChange，推送对象自然就是上一份）。
 */
async function diagnostics(body, env) {
  let priorSeq = 0
  const context = await openDocument(body, env, (session, uri) => {
    priorSeq = session.rpc.diagnosticSeq.get(uri) ?? 0
    const cached = session.rpc.diagnostics.get(uri)
    const waitingIndex = session.server === 'intelephense' && session.rpc.indexing === true
    /* 索引期的空推送不进缓存；索引结束后没有可信缓存时，用同内容 didChange 触发补推。 */
    return waitingIndex !== true && cached === undefined
  }, true)
  try {
    const rpc = context.session.rpc
    const deadline = Date.now() + (context.changed === true ? 4000 : 1200)
    let seenSeq = priorSeq
    let delivered = rpc.diagnostics.get(context.uri) ?? null
    let trusted = false
    while (Date.now() < deadline) {
      const valid = delivered === null ? [] : validDiagnosticsForContent(delivered.items, context.content)
      const indexing = context.server === 'intelephense' && rpc.indexing === true
      const provisional = rpc.provisionalDiagnostics.get(context.uri)
      const provisionalFresh = provisional !== undefined && provisional.seq > priorSeq
      const fresh = delivered !== null && (context.changed !== true || seenSeq > priorSeq)
      if (fresh === true && valid.length > 0) {
        trusted = true
        break
      }
      const now = Date.now()
      /* 新推送为空（或全是越界噪声）时，在稳定窗口内继续等后续非空推送；
         索引还没结束或空推送只是临时状态时，窗口过后也不能认定干净。 */
      let waitUntil = deadline
      if (provisionalFresh === true) {
        waitUntil = Math.min(waitUntil, provisional.at + DIAGNOSTIC_SETTLE_MS)
      } else if (fresh === true && valid.length === 0 && indexing !== true) {
        waitUntil = Math.min(waitUntil, delivered.at + DIAGNOSTIC_SETTLE_MS)
      }
      if (waitUntil <= now) {
        if (fresh === true && valid.length === 0 && indexing !== true && provisionalFresh !== true) trusted = true
        break
      }
      const woken = await rpc.waitForDiagnostics(context.uri, waitUntil - now, seenSeq)
      if (woken !== true) break
      seenSeq = rpc.diagnosticSeq.get(context.uri) ?? seenSeq
      delivered = rpc.diagnostics.get(context.uri) ?? null
    }
    const currentSeq = rpc.diagnosticSeq.get(context.uri) ?? seenSeq
    const current = rpc.diagnostics.get(context.uri) ?? null
    /* 已被更新内容顶掉，或本次同步后没有收到新推送：旧诊断不能套到新内容上。 */
    const freshEnough = context.changed !== true || currentSeq > priorSeq
    const raw = freshEnough !== true ? [] : validDiagnosticsForContent(current?.items ?? [], context.content)
    if (context.server === 'intelephense') {
      const indexing = rpc.indexing === true
      const provisionalFresh = (rpc.provisionalDiagnostics.get(context.uri)?.seq ?? -1) > priorSeq
      const settled = current !== null && Date.now() >= current.at + DIAGNOSTIC_SETTLE_MS
      const usable = trusted === true || (freshEnough === true && current !== null && indexing !== true && provisionalFresh !== true && (raw.length > 0 || settled))
      if (usable !== true) {
        throw new ApiError('lsp-indexing', '语言服务索引尚未完成或诊断仍在分析，请稍后重试', 503)
      }
    }
    /* 无版本服务首轮超时：旧推送仍在途且无法按 version 过滤，直接重建会话隔离旧代。
       但重建本身要限流：gopls 等首次整库索引常超过 4s，每次请求都 retire 会陷入
       「spawn → 超时 → 再 spawn」循环，CPU/IO 被反复全量索引用满。 */
    if (context.changed === true && currentSeq <= priorSeq && rpc.versionedDiagnostics !== true) {
      const retireKey = `${context.root}\0${context.server}`
      const lastRetire = recentDiagnosticsRetire.get(retireKey) ?? 0
      if (Date.now() - lastRetire > DIAGNOSTIC_RETIRE_COOLDOWN_MS) {
        recentDiagnosticsRetire.set(retireKey, Date.now())
        retireDiagnosticsSession(context.session)
      }
    }
    const diagnostics = dropAnnotationNoise(diagnosticsOf(context.root, raw), context.content)
    /* 零诊断也可能只是「没等到针对当前内容的推送」——trusted 只在新推送为空且过稳定窗时成立。
       checked=false 让客户端显示「未检查」，而不是把空列表当成干净。 */
    const checked = trusted === true || raw.length > 0
    return { diagnostics, language: context.language, server: context.server, checked }
  } finally {
    context.release()
  }
}

async function warm(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const requested = typeof body.language === 'string' && body.language !== '' ? body.language : ''
  const languages = requested === '' ? IDE_LSP_LANGUAGES_LIST : [requested]
  const warmed = []
  for (const language of languages) {
    const server = serverOfLanguage(language)
    if (server === '') continue
    /* 显式预热/重试是用户主动要求，不受自动补装失败冷却的限制 */
    installFailures.delete(server)
    let session
    try {
      session = await getSession(project.root, language)
    } catch (error) {
      /* 批量预热时缺某个用户自备服务不拖垮其它语言；显式请求该语言时报真错。 */
      if (requested === '' && error instanceof ApiError) continue
      throw error
    }
    /* warm 的意义就是把索引等完，后续请求才不用付这笔时间 */
    if (server === 'intelephense') await session.rpc.waitForIndex(30000)
    warmed.push(server)
  }
  return { ready: true, server: warmed[0] ?? '', languages, servers: warmed }
}

async function status(body, env) {
  /* 其余 handler 都过项目白名单，这个也不能例外：root 会进可执行文件搜索路径。 */
  const root = typeof body?.root === 'string' && body.root !== '' ? (env === undefined ? body.root : env.projects.ensure(body.root).root) : ''
  const config = await loadUserServers()
  const configPath = lspConfigPath()
  const servers = []
  for (const language of IDE_LSP_LANGUAGES_LIST) {
    const server = serverOfLanguage(language)
    const spec = IDE_LSP_SERVERS[server]
    const override = userConfigFor(config, language, server)
    let command = ''
    let available = false
    let kind = 'system'
    if (override !== null && typeof override.command === 'string' && override.command.trim() !== '') {
      command = override.command
      available = resolveExecutable(command, root) !== ''
      kind = 'configured'
    } else if (Array.isArray(spec.bundled)) {
      command = serverEntry(server)
      available = await fileExists(command)
      kind = 'bundled'
    } else {
      command = spec.command
      /* 与自动启动同口径：不把仓库 node_modules/.bin 当成系统服务可用 */
      available = resolveExecutable(command, '') !== ''
    }
    servers.push({ language, server, label: spec.label ?? server, command, available, kind, hint: available ? '' : missingServerHint(language, spec.label ?? server, kind, configPath) })
  }
  const availableServers = servers.filter((item) => item.available)
  const languages = availableServers.map((item) => item.language)
  const hints = []
  /* 首次打开要等 npm install（20–60s，网络慢更久）；不给「正在装」提示时，
     这段时间界面只是没有响应，用户会以为卡死或功能坏了。 */
  if (installPromises.size > 0) {
    hints.push(`正在自动安装：${Array.from(installPromises.keys()).map((item) => (IDE_LSP_SERVERS[item]?.label ?? item)).join('、')}（首次约 20–60s，网络慢更久）`)
  }
  const missing = servers.filter((item) => !item.available)
  const missingBundled = missing.filter((item) => item.kind === 'bundled')
  if (missingBundled.length > 0) hints.push(`随包语言服务未就绪：${missingBundled.map((item) => `${item.language}(${item.server})`).join('、')}；首次打开对应文件会自动安装，失败可配置 ${configPath}`)
  /* 安装失败过就不再只说「会自动装」：把原因和日志路径摆出来，用户才知道去查网络还是查日志。 */
  const failedInstalls = servers.filter((item) => item.kind === 'bundled' && !item.available && installFailures.has(item.server))
  if (failedInstalls.length > 0) {
    hints.push(`自动安装失败：${failedInstalls.map((item) => `${item.server}（${installFailures.get(item.server).reason}）`).join('、')}；检查网络后重试，详见 ${HOST_LOG_PATH}`)
  }
  const missingExternal = missing.filter((item) => item.kind !== 'bundled')
  if (missingExternal.length > 0) hints.push(`缺少语言服务：${missingExternal.map((item) => `${item.language}(${item.server})`).join('、')}；可安装或配置 ${configPath}`)
  /* 直接暴露「看起来没生效」的两类环境依赖，让用户不用翻日志就能自查：
     - php 语法诊断依赖 Docker，Docker 没起来时诊断会静默为空
     - 格式化配置每次现读，不走 Prettier 的模块级缓存（改 .prettierrc 立即生效） */
  let docker = { available: false, image: '', checkedAt: 0 }
  try {
    /* lint.js 用 mtime query 热重载；必须和 fs.js 的 lint.javascript 用同一个模块 URL，
       否则 dockerState() 会是另一份实例，status 永远读到初始值。 */
    let stamp = '0'
    try {
      stamp = String(statSync(new URL('./lint.js', import.meta.url)).mtimeMs)
    } catch {
      stamp = '0'
    }
    const lintModule = await import(new URL(`./lint.js?ide-lint=${stamp}`, import.meta.url).href)
    if (typeof lintModule.dockerState === 'function') docker = lintModule.dockerState()
  } catch {
    /* lint 模块还没加载/加载失败时不影响 status */
  }
  /* checkedAt=0 是「还没探测」，不是「不可用」：首次打开就提示 Docker 不可用会误导 */
  if (Number(docker.checkedAt ?? 0) > 0 && !docker.available) hints.push(`Docker 不可用（镜像 ${docker.image || 'php:8.1-cli'}）：PHP 语法诊断会静默降级为空`)
  const py = servers.find((item) => item.server === 'pyright')
  const php = servers.find((item) => item.server === 'intelephense')
  let formatters = {}
  try {
    const { externalFormatterStatus } = await import('./format.js')
    formatters = await externalFormatterStatus(root)
  } catch {
    /* 格式化模块加载失败不影响语言服务状态 */
  }
  const versionOf = async (pkgName) => {
    try {
      let manifest
      try {
        manifest = requireFromHere.resolve(`${pkgName}/package.json`)
      } catch {
        const stateManifest = resolve(lspStateRoot(), 'node_modules', pkgName, 'package.json')
        manifest = existsSync(stateManifest) ? stateManifest : resolve(packageRoot, 'node_modules', pkgName, 'package.json')
      }
      const pkg = JSON.parse(await readFile(manifest, 'utf8'))
      return String(pkg.version ?? '')
    } catch {
      return ''
    }
  }
  return {
    available: languages.length > 0,
    server: availableServers[0]?.server ?? '',
    version: await versionOf('pyright'),
    phpVersion: await versionOf('intelephense'),
    phpAvailable: php?.available === true,
    languages,
    servers,
    capabilities: IDE_LANGUAGE_CAPABILITIES,
    configPath,
    formatters,
    docker,
    format: { editorconfig: true, configCache: false, sveltePlugin: true },
    hint: hints.join('；'),
  }
}

export function registerLsp(router, env) {
  router.method('lsp.status', (body) => status(body, env))
  router.method('lsp.warm', (body) => warm(body, env))
  router.method('lsp.definition', (body) => definition(body, env))
  router.method('lsp.hover', (body) => hover(body, env))
  router.method('lsp.signature', (body) => signature(body, env))
  router.method('lsp.completion', (body) => completion(body, env))
  router.method('lsp.references', (body) => references(body, env))
  router.method('lsp.symbols', (body) => symbols(body, env))
  router.method('lsp.rename', (body) => rename(body, env))
  router.method('lsp.codeActions', (body) => codeActions(body, env))
  router.method('lsp.workspaceSymbols', (body) => workspaceSymbols(body, env))
  router.method('lsp.readExternal', (body) => readExternal(body, env))
  router.method('lsp.diagnostics', (body) => diagnostics(body, env))
  router.method('lsp.didClose', (body) => closeDocument(body, env))
}

/** 测试缝：status 不对外暴露，自测要在不改路由的情况下看 hint 拼装。 */
export async function statusForTest(body, env) {
  return await status(body, env)
}

/* 供未来其他 host 模块复用 */
export { JsonRpcClient, normalizeLocations, unsupportedLocationCount }
