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
import { mkdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { ApiError, badRequest } from './context.js'
import { resolveExecutable, spawnExternal } from './process-utils.js'
import { IDE_LANGUAGE_CAPABILITIES, IDE_LSP_SERVERS, IDE_LSP_LANGUAGES_LIST } from '../shared/languages.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const requireFromHere = createRequire(import.meta.url)

/** `${server}\u0000${root}` → session */
const sessions = new Map()
const installPromises = new Map()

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
  }
  return resolve(packageRoot, ...spec.bundled)
}

function userConfigFor(config, language, server) {
  const byLanguage = config?.[language]
  const byServer = config?.[server]
  const value = byLanguage !== null && typeof byLanguage === 'object' ? byLanguage : (byServer !== null && typeof byServer === 'object' ? byServer : null)
  return value ?? null
}

function argsOf(spec, override) {
  if (override !== null && Array.isArray(override.args)) return override.args.map((item) => String(item))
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
    return { server, exe, args: argsOf(spec, override), kind: 'configured', initializationOptions: override.initializationOptions }
  }
  if (Array.isArray(spec.bundled)) {
    const entry = serverEntry(server)
    if (!(await fileExists(entry))) {
      if (!allowInstall) throw missingServer(language, server, lspConfigPath())
      await ensureServer(server, entry)
    }
    if (!(await fileExists(entry))) throw missingServer(language, server, lspConfigPath())
    return { server, exe: process.execPath, args: [entry, ...argsOf(spec, override)], kind: 'bundled', initializationOptions: override?.initializationOptions }
  }
  const command = override !== null && typeof override.command === 'string' && override.command.trim() !== '' ? override.command : spec.command
  const exe = resolveExecutable(command, root)
  if (exe === '') throw missingServer(language, server, lspConfigPath())
  return { server, exe, args: argsOf(spec, override), kind: 'system', initializationOptions: override?.initializationOptions }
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
  if (entry === '' || (await fileExists(entry))) return entry
  let pending = installPromises.get(server)
  if (pending === undefined) {
    pending = (async () => {
      const npm = resolveExecutable('npm') || (process.platform === 'win32' ? 'npm.cmd' : 'npm')
      await new Promise((resolvePromise, rejectPromise) => {
        const child = spawnExternal(npm, ['install', server, '--no-audit', '--no-fund'], {
          cwd: packageRoot,
          env: process.env,
          stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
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
      if (!(await fileExists(entry))) throw new Error(`${server} 安装完成但找不到入口文件`)
      return entry
    })().finally(() => { installPromises.delete(server) })
    installPromises.set(server, pending)
  }
  return await pending
}

class JsonRpcClient {
  constructor(child, root, name) {
    this.child = child
    this.root = root
    this.name = name
    this.buffer = Buffer.alloc(0)
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    this.closed = false
    /* uri → 最近一次 publishDiagnostics 的内容 */
    this.diagnostics = new Map()
    /* uri → 等待该 uri 下一次推送的 resolve 列表 */
    this.diagnosticWaiters = new Map()
    /* Intelephense 的整库索引状态：indexingEnded 之前查定义会返回空 */
    this.indexing = true
    this.indexingWaiters = []
    child.stdout.on('data', (chunk) => this.onData(chunk))
    child.stderr?.on('data', (chunk) => {
      this.stderr += String(chunk)
      if (this.stderr.length > 16000) this.stderr = this.stderr.slice(-8000)
    })
    child.on('exit', (code) => {
      this.closed = true
      const failure = new ApiError('lsp-exited', `语言服务进程已退出（code ${code}）${this.stderr.slice(-300)}`, 500)
      for (const entry of this.pending.values()) entry.reject(failure)
      this.pending.clear()
      this.flushDiagnosticWaiters()
    })
    child.on('error', (error) => {
      this.closed = true
      const failure = new ApiError('lsp-error', `语言服务进程错误：${error.message}`, 500)
      for (const entry of this.pending.values()) entry.reject(failure)
      this.pending.clear()
      this.flushDiagnosticWaiters()
    })
  }

  flushDiagnosticWaiters() {
    for (const waiters of this.diagnosticWaiters.values()) {
      for (const wake of waiters) wake()
    }
    this.diagnosticWaiters.clear()
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = this.buffer.subarray(0, headerEnd).toString('utf8')
      const lengthMatch = /content-length:\s*(\d+)/i.exec(header)
      if (lengthMatch === null) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(lengthMatch[1])
      const total = headerEnd + 4 + length
      if (this.buffer.length < total) return
      const body = this.buffer.subarray(headerEnd + 4, total).toString('utf8')
      this.buffer = this.buffer.subarray(total)
      let message = null
      try {
        message = JSON.parse(body)
      } catch {
        continue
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
        result = items.map(() => null)
      } else if (message.method === 'workspace/workspaceFolders') {
        result = [{ uri: pathToFileURL(this.root).href, name: this.root.split(sep).filter(Boolean).at(-1) ?? 'workspace' }]
      } else if (message.method === 'client/registerCapability' || message.method === 'window/workDoneProgress/create') {
        result = null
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
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.indexingWaiters.push(() => finish(true))
    })
  }

  receiveDiagnostics(params) {
    const uri = typeof params?.uri === 'string' ? params.uri : ''
    if (uri === '') return
    /* 记下这次推送发生时索引是否已经建完：索引没建完时 intelephense 会先推一次空数组，
       之后再也不会补推。所以「空数组 + 索引还没建完」不能当有效缓存，
       而「空数组 + 索引已建完」就是真的没错误，必须复用（否则干净文件每次诊断都白等 4s）。 */
    const items = Array.isArray(params.diagnostics) ? params.diagnostics : []
    this.diagnostics.set(uri, { items, at: Date.now() })
    const waiters = this.diagnosticWaiters.get(uri)
    if (waiters === undefined) return
    this.diagnosticWaiters.delete(uri)
    for (const wake of waiters) wake()
  }

  /** 等某个 uri 的下一次推送；超时返回 false，不抛错。 */
  waitForDiagnostics(uri, timeoutMs) {
    return new Promise((resolvePromise) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      const list = this.diagnosticWaiters.get(uri)
      if (list === undefined) this.diagnosticWaiters.set(uri, [() => finish(true)])
      else list.push(() => finish(true))
    })
  }

  send(message) {
    if (this.closed) return
    try {
      const body = JSON.stringify(message)
      this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
    } catch {
      /* broken pipe */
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
      }, timeoutMs)
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }
}

function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** Intelephense 的索引缓存放插件目录下的 .ide-lsp，不污染用户项目。 */
function intelephenseStorage() {
  const base = join(packageRoot, '.ide-lsp', 'intelephense')
  try {
    mkdirSync(base, { recursive: true })
  } catch {
    /* 目录不可写时交给服务自己处理 */
  }
  return base
}

async function startSession(root, language, config) {
  const launch = await resolveLaunch(language, root, config, true)
  const server = launch.server
  const child = spawnExternal(launch.exe, launch.args, {
    cwd: root,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rpc = new JsonRpcClient(child, root, server)
  const session = { root, server, language, child, rpc, ready: null, documents: new Map() }
  session.ready = (async () => {
    const rootUri = pathToFileURL(root).href
    const params = {
      processId: process.pid,
      rootPath: root,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: root.split(sep).filter(Boolean).at(-1) ?? 'workspace' }],
      capabilities: {
        workspace: { workspaceFolders: true, configuration: true },
        textDocument: {
          synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
          definition: { linkSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          completion: { completionItem: { snippetSupport: true, documentationFormat: ['markdown', 'plaintext'] } },
          signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'] } },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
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
    await rpc.request('initialize', params, 30000)
    rpc.notify('initialized', {})
    return true
  })()
  session.ready.catch(() => {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
    /* 只清理自己这一条：并发重试可能已经换了新 session，盲目按 key 删会把健康的那条弄丢 */
    const key = `${server}\u0000${root}`
    if (sessions.get(key) === session) sessions.delete(key)
  })
  return session
}

/** 冷启动去重：并发的诊断/定义请求撞上同一个 root 时只起一次 LSP。
 *  不去重会各起一个子进程（intelephense 常驻约 158MB），只有一个进 sessions，另一个无人回收。 */
const starting = new Map()

async function getSession(root, language) {
  const server = serverOfLanguage(language)
  if (server === '') throw new ApiError('unsupported-language', `没有语义层的语言：${language}`, 400)
  const key = `${server}\u0000${root}`
  let session = sessions.get(key)
  if (session !== undefined && session.rpc.closed !== true) {
    await session.ready
    return session
  }
  if (session !== undefined) sessions.delete(key)
  const inflight = starting.get(key)
  if (inflight !== undefined) return inflight
  const config = await loadUserServers()
  const promise = (async () => {
    const next = await startSession(root, language, config)
    sessions.set(key, next)
    await next.ready
    return next
  })()
  starting.set(key, promise)
  try {
    return await promise
  } finally {
    if (starting.get(key) === promise) starting.delete(key)
  }
}

/**
 * 关掉一个项目的所有语言服务会话。
 *
 * 不关会漏：intelephense 常驻约 158MB、pyright 约 28MB，每开一个工作区就各起一份。
 * `project.forget` 之后没人再用它们，实测不释放时开两个临时项目就能在 `ps` 里看到
 * 两对子进程一直挂着。所以 forget 时要显式收尾。
 */
export function dropSessions(root) {
  if (typeof root !== 'string' || root === '') return 0
  let closed = 0
  for (const [key, session] of sessions) {
    if (session.root !== root) continue
    sessions.delete(key)
    closed += 1
    try {
      session.rpc.notify('exit', {}) 
    } catch {
      /* ignore */
    }
    try {
      session.child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  return closed
}

/** Host 卸载/重启时收尾所有语言服务：插件被卸载后不能再留一堆 158MB 的常驻进程。 */
export function dropAllSessions() {
  let closed = 0
  for (const [key, session] of [...sessions]) {
    sessions.delete(key)
    closed += 1
    try {
      session.rpc.notify('exit', {})
    } catch {
      /* ignore */
    }
    try {
      session.child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  return closed
}

function languageIdOf(language) {
  if (language === 'phtml' || language === 'ctp') return 'php'
  return language
}

function syncDocument(session, absolutePath, content, languageId) {
  const uri = pathToFileURL(absolutePath).href
  const existing = session.documents.get(uri)
  if (existing === undefined) {
    const document = { uri, version: 1, content }
    session.documents.set(uri, document)
    session.rpc.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: 1, text: content },
    })
    return true
  }
  if (existing.content !== content) {
    existing.version += 1
    existing.content = content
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
async function openDocument(body, env, beforeSync) {
  if (typeof body.root !== 'string' || body.root === '') throw badRequest('root is required')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw badRequest('path is required')
  const language = typeof body.language === 'string' && body.language !== '' ? body.language : 'python'
  const server = serverOfLanguage(language)
  if (server === '') throw new ApiError('unsupported-language', `没有语义层的语言：${language}`, 400)
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  let content = typeof body.content === 'string' ? body.content : ''
  if (content === '') {
    try {
      content = await readFile(absolute, 'utf8')
    } catch {
      throw new ApiError('not-found', `文件不存在：${rawPath}`, 404)
    }
  }
  const session = await getSession(root, language)
  /* 诊断接口必须在下发 didOpen/didChange 之前就把等待者登记好，
     否则推送可能比订阅更早到达而被错过，只能白等到超时。 */
  if (typeof beforeSync === 'function') beforeSync(session, pathToFileURL(absolute).href, content)
  const changed = syncDocument(session, absolute, content, languageIdOf(language))
  /* Intelephense 建完索引前定义/补全一律空，先等（上限 8s，超时照常查）。 */
  if (server === 'intelephense') await session.rpc.waitForIndex(8000)
  return { session, root, absolute, uri: pathToFileURL(absolute).href, content, language, server, changed }
}

function positionOf(body) {
  const line = Number(body.line)
  const column = Number(body.column)
  if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 1) throw badRequest('line/column is invalid')
  return { line: line - 1, character: column - 1 }
}

function normalizeLocations(root, result) {
  const raw = Array.isArray(result) ? result : (result === null || result === undefined ? [] : [result])
  const matches = []
  const seen = new Set()
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const uri = typeof item.uri === 'string' ? item.uri : (typeof item.targetUri === 'string' ? item.targetUri : '')
    const range = item.range !== null && typeof item.range === 'object' ? item.range : (item.targetRange ?? null)
    if (uri === '' || range === null || typeof range !== 'object') continue
    let absolute = ''
    try {
      absolute = fileURLToPath(uri)
    } catch {
      continue
    }
    if (!inside(root, absolute)) continue
    const rel = relative(root, absolute).split(sep).join('/')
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
    matches.push({
      path: rel,
      line: line + 1,
      column: character + 1,
      kind: 'lsp',
      score: 100,
      preview: '',
      ...(exact ? { endLine: endLine + 1, endColumn: endCharacter + 1 } : {}),
    })
  }
  return matches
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
  const matches = normalizeLocations(context.root, result)
  return {
    matches,
    current: { path: relative(context.root, context.absolute).split(sep).join('/'), line: position.line + 1, column: position.character + 1 },
    language: context.language,
    server: context.server,
  }
}

async function hover(body, env) {
  const context = await openDocument(body, env)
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
}

async function signature(body, env) {
  const context = await openDocument(body, env)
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
  const signatures = raw.slice(0, 20).map((item) => ({
    label: String(item?.label ?? ''),
    documentation: typeof item?.documentation === 'string' ? item.documentation : String(item?.documentation?.value ?? ''),
    parameters: Array.isArray(item?.parameters)
      ? item.parameters.slice(0, 40).map((param) => ({
        label: typeof param?.label === 'string' ? param.label : (Array.isArray(param?.label) ? String(param.label) : ''),
        documentation: typeof param?.documentation === 'string' ? param.documentation : String(param?.documentation?.value ?? ''),
      }))
      : [],
  }))
  return {
    signatures,
    activeSignature: Number.isInteger(result?.activeSignature) ? result.activeSignature : 0,
    activeParameter: Number.isInteger(result?.activeParameter) ? result.activeParameter : 0,
    language: context.language,
    server: context.server,
  }
}

async function completion(body, env) {
  const context = await openDocument(body, env)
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
    const kind = Number.isInteger(item?.kind) ? item.kind : 0
    const key = `${label}\u0000${kind}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({
      label,
      kind,
      detail: typeof item?.detail === 'string' ? item.detail : '',
      documentation: typeof item?.documentation === 'string' ? item.documentation : String(item?.documentation?.value ?? ''),
      insertText: typeof item?.insertText === 'string' ? item.insertText : label,
    })
    if (items.length >= 300) break
  }
  return { items, language: context.language, server: context.server }
}

async function references(body, env) {
  const context = await openDocument(body, env)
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
    out.push({
      name,
      kind: Number.isInteger(item.kind) ? item.kind : 0,
      detail: String(item.detail ?? ''),
      depth,
      line: range !== null && Number.isFinite(Number(range.start?.line)) ? Number(range.start.line) + 1 : 1,
      column: selection !== null && Number.isFinite(Number(selection.start?.character)) ? Number(selection.start.character) + 1 : 1,
      endLine: range !== null && Number.isFinite(Number(range.end?.line)) ? Number(range.end.line) + 1 : 1,
    })
    if (Array.isArray(item.children) && item.children.length > 0) flattenSymbols(item.children, depth + 1, out)
  }
  return out
}

async function symbols(body, env) {
  const context = await openDocument(body, env)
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
    /* 除 use 语句本身外，符号在文件里还出现过 -> 是被注解用掉的，不是真的没用 */
    let mentioned = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith('use ') || trimmed.startsWith('use function ') || trimmed.startsWith('use const ')) continue
      if (line.includes(symbol)) {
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
  let prior = null
  const context = await openDocument(body, env, (session, uri) => {
    prior = session.rpc.diagnostics.get(uri) ?? null
  })
  const rpc = context.session.rpc
  const delivered = rpc.diagnostics.get(context.uri) ?? null
  /* 同步之后是否真的收到了新推送（推送对象换过）。内容没变时不发 didChange，
     所以「对象没换」是常态，不能当作「还没分析完」。 */
  const fresh = delivered !== null && delivered !== prior
  /* 空结果要多等一会儿再信：intelephense 在索引还没建完时会先推一次空数组，
     随后才推真结果；刚拿到空就复用会让有错误的文件看起来是干净的。 */
  const emptyAge = delivered === null ? -1 : Date.now() - delivered.at
  const staleEmpty = delivered !== null && delivered.items.length === 0 && emptyAge < DIAGNOSTIC_SETTLE_MS
  /* 等多久：只有「本次同步产生了新内容」才值得等满 4s —— 那时服务端确实在分析。
     内容没变还空着，说明这一份要么早就分析过（推送丢了/没推），要么根本不会推；
     实测干净文件连查 5 次会出现一次 4004ms 打满，就是在白等一个不会来的推送。
     给 1.2s 让「刚好在路上的推送」落袋，剩下的直接返回手里已有的结果。 */
  const waitMs = context.changed === true ? 4000 : 1200
  /* 内容没变、手里又已经有一份「够旧」的结果：这已经是最终答案，不必再等。
     典型场景是保存流水线的基线（磁盘原文）与正文交替调用，双方都把对方的推送顶掉，
     每轮都要白等 1.2s —— 实测连按三次 ⌘S，基线各花 1100/1093/1098ms，全耗在这。 */
  const settled = delivered !== null && staleEmpty !== true && context.changed !== true
  if (settled !== true && (delivered === null || (context.changed === true && fresh !== true) || staleEmpty)) {
    await rpc.waitForDiagnostics(context.uri, waitMs)
  }
  const raw = rpc.diagnostics.get(context.uri)?.items ?? []
  const diagnostics = dropAnnotationNoise(diagnosticsOf(context.root, raw), context.content)
  return { diagnostics, language: context.language, server: context.server }
}

async function warm(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw badRequest('root is required')
  const project = env.projects.ensure(body.root)
  const requested = typeof body.language === 'string' && body.language !== '' ? body.language : ''
  const languages = requested === '' ? IDE_LSP_LANGUAGES_LIST : [requested]
  const warmed = []
  for (const language of languages) {
    const server = serverOfLanguage(language)
    if (server === '') continue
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

async function status(body) {
  const root = typeof body?.root === 'string' ? body.root : ''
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
      available = resolveExecutable(command, root) !== ''
    }
    servers.push({ language, server, label: spec.label ?? server, command, available, kind, hint: available ? '' : `缺少 ${language} 语言服务 ${spec.label ?? server}；可安装命令行或写入 ${configPath} 配置 command` })
  }
  const availableServers = servers.filter((item) => item.available)
  const languages = availableServers.map((item) => item.language)
  const hints = []
  const missing = servers.filter((item) => !item.available)
  if (missing.length > 0) hints.push(`缺少语言服务：${missing.map((item) => `${item.language}(${item.server})`).join('、')}；可安装或配置 ${configPath}`)
  /* 直接暴露「看起来没生效」的两类环境依赖，让用户不用翻日志就能自查：
     - php 语法诊断依赖 Docker，Docker 没起来时诊断会静默为空
     - 格式化配置每次现读，不走 Prettier 的模块级缓存（改 .prettierrc 立即生效） */
  let docker = { available: false, image: '', checkedAt: 0 }
  try {
    const lintModule = await import(new URL('./lint.js', import.meta.url).href)
    if (typeof lintModule.dockerState === 'function') docker = lintModule.dockerState()
  } catch {
    /* lint 模块还没加载/加载失败时不影响 status */
  }
  if (!docker.available) hints.push(`Docker 不可用（镜像 ${docker.image || 'php:8.1-cli'}）：PHP 语法诊断会静默降级为空`)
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
        manifest = resolve(packageRoot, 'node_modules', pkgName, 'package.json')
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
  router.method('lsp.diagnostics', (body) => diagnostics(body, env))
}

/* 供未来其他 host 模块复用 */
export { normalizeLocations }
