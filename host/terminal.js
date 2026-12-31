/**
 * 终端能力：真实 PTY + 桌面壳 SSE / 通用 WebSocket 桥 + 断线重连回放。
 *
 * 架构：
 *   - PTY 由 DSH Host 服务 `ctx.subprocess.spawnTerminal()` 分配（本地实现走 node-pty，
 *     但不直接依赖 node-pty 包）。handle 约定：output(Node stream) / write(data) /
 *     resize(cols, rows) / terminate() / done({ exitCode, signal })。
 *   - 终端实例按项目 root 分组保存在内存 Map（每组最多 8 个），WebSocket 断开不 kill PTY；
 *     只有 `terminal.close` 才终止进程。Host 模块热重载（改 host/*.js）不杀 PTY，下一代接管。
 *   - 每个终端保留最近 2MB 输出用于回放；客户端重连时带 `since=<已收字节数>`，
 *     服务端只补发缺失部分；缓冲已滑出窗口时先发 `{type:'reset'}` 再发完整回放。
 *
 * 传输：
 *   - 桌面壳页面（dsh-app://）：/ide-code/terminal-stream SSE（票据），注册在 webserver/request
 *     中间件里自行鉴权，绕过自定义路由的默认鉴权与来源围栏。
 *   - 通用 WebSocket：/ide-code/ws?channel=terminal&root=<enc>&id=<id>&since=<n>（标准路由鉴权）。
 *
 * WS 协议：
 *   客户端 → { type:'input', data } / { type:'resize', cols, rows }
 *   服务端 → { type:'output', data, offset?, replay? } / { type:'reset' } /
 *            { type:'exit', code, signal? } / { type:'error', message }
 *   offset 是该段文本在终端输出流中的绝对 UTF-8 字节偏移，客户端据此校准 since。
 */
import { appendLogLine } from './log-file.js'
import { isSensitivePath, inside, safeReal } from './paths.js'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { ApiError, missingArgument, parseWsJson, wsJson } from './context.js'
import {
  clampInteger,
  defaultShellPath,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  filteredEnvironment,
  MAX_COLS,
  MAX_ROWS,
  MAX_TERMINALS_PER_ROOT,
  MIN_COLS,
  MIN_ROWS,
  ReplayBuffer,
  resolveShellPath,
  TERMINAL_GRACE_MS,
  TERMINAL_TYPE,
  terminalUtf8Args,
  terminalShellArgs,
  terminalTitleFor,
} from './terminal-pty.js'

/** 诊断日志：桌面壳的页面在 dsh-app:// 下，排查 WS 问题时把关键信息落到本机文件。 */
const DEBUG_LOG_DIR = join(homedir(), '.dsh', 'ide-code', 'logs')
const DEBUG_LOG_PATH = join(DEBUG_LOG_DIR, 'ide-code-debug.log')
function debugLog(...parts) {
  if (process.env.DEBUG_LOG !== '1' && process.env.DEBUG_LOG !== 'true' && process.env.IDE_CODE_DEBUG !== '1') return
  const line = `[${new Date().toISOString()}] ${parts
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ')}
`
  appendLogLine(DEBUG_LOG_PATH, line)
}

/** 终端 WS 的短期票据：页面通过已鉴权的 HTTP API 取票，桌面壳（dsh-app://）下用它替代 Origin 围栏。 */
const WS_TICKET_TTL_MS = 120_000
/** ws 的 OPEN 常量（不 import 具体实现，避免与 context.js 的 ws 版本耦合）。 */
const WS_OPEN = 1
/** WS 积压达到该值时断开慢连接，客户端重连后按 since 回放。 */
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024
const MAX_SSE_BUFFERED_BYTES = 8 * 1024 * 1024
function writeSseFrame(res, frame, onOverflow) {
  if (res.writableEnded || res.destroyed) return false
  if ((res.writableLength ?? 0) + Buffer.byteLength(frame) > MAX_SSE_BUFFERED_BYTES) {
    onOverflow()
    return false
  }
  try {
    const ok = res.write(frame)
    if ((res.writableLength ?? 0) > MAX_SSE_BUFFERED_BYTES) {
      onOverflow()
      return false
    }
    return ok !== false
  } catch {
    onOverflow()
    return false
  }
}
/** 单次键盘输入上限（字节），异常巨大的输入直接忽略。 */
const MAX_INPUT_BYTES = 1024 * 1024
/** 心跳间隔：保活本地长连接。 */
const HEARTBEAT_MS = 25_000
/** 显式关闭终端时等待 terminate 完成的上限。 */
const CLOSE_WAIT_MS = 12_000

/** 取得 subprocess 服务（缺失时给出可读错误，而不是崩溃）。 */
function requireSubprocess(env) {
  const service = env.ctx?.get?.('subprocess')
  if (service === undefined || service === null) {
    throw new ApiError('terminal-unavailable', '终端服务不可用：ctx.subprocess 尚未加载', 503)
  }
  if (typeof service.spawnTerminal !== 'function') {
    throw new ApiError('terminal-unavailable', '终端服务未实现 spawnTerminal（缺少本地 PTY 后端）', 503)
  }
  return service
}

/* 终端里点击项目外路径的短期单次票据：只有该路径确实出现在该项目终端输出里才签发，
   fs.readExternal 只认票据，避免变成任意本机文件只读端点。 */
const EXTERNAL_TICKET_TTL_MS = 60_000
const EXTERNAL_TICKET_LIMIT = 200
function externalTicketStore() {
  const key = '__ideExternalTicketStore'
  if (!(globalThis[key] instanceof Map)) globalThis[key] = new Map()
  const store = globalThis[key]
  const now = Date.now()
  for (const [token, entry] of store) if (entry.expiresAt <= now) store.delete(token)
  return store
}

function terminalTextForRoot(root) {
  const group = globalThis.__ideTerminalStore?.groups?.get(root)
  if (group === undefined) return ''
  let text = ''
  for (const session of group.values()) {
    try {
      text += session.replay?.toString?.() ?? ''
    } catch {
      /* ignore */
    }
  }
  return text
}

/* 路径出现在终端输出时前后常跟 :行:列 或分隔符，不能把 /tmp/a.txt 误判成 /tmp/a.txt.evil，
   也不能把 /var/tmp/a.txt 当成 /tmp/a.txt 打印过。 */
function outputMentionsPath(text, candidate) {
  let at = text.indexOf(candidate)
  while (at !== -1) {
    const next = text[at + candidate.length]
    const previous = at === 0 ? undefined : text[at - 1]
    if ((next === undefined || !/[A-Za-z0-9_.-]/.test(next)) && (previous === undefined || !/[A-Za-z0-9_.-/]/.test(previous))) return true
    at = text.indexOf(candidate, at + 1)
  }
  return false
}

export function issueExternalTicket(body, env) {
  const project = env.projects.ensure(body?.root)
  const rawPath = typeof body?.path === 'string' ? body.path : ''
  if (rawPath === '' || rawPath.includes('\0') || rawPath.length > 4096) throw missingArgument('path')
  if (!isAbsolute(rawPath)) throw new ApiError('path-invalid', '外部文件路径必须是绝对路径', 400)
  const target = resolve(rawPath)
  const output = terminalTextForRoot(project.root)
  const slashPath = rawPath.replace(/\\/g, '/')
  const normalizedOutput = output.replace(/\\/g, '/')
  if (!outputMentionsPath(output, rawPath) && !outputMentionsPath(normalizedOutput, slashPath)) {
    throw new ApiError('external-not-allowed', '该路径未出现在当前项目的终端输出中', 403)
  }
  /* 打印过不等于该看：凭据/密钥目录一律不发票据；项目自身在 ~/.dsh 下时按「根内」放行。
     词法路径看不出软链：项目内的软链指向 ~/.ssh/id_rsa 时词法判「根内」直接放行，
     所以真实目标必须同样判定，并以真实目标判断项目内外。 */
  const realTarget = safeReal(target)
  for (const candidate of realTarget === undefined || realTarget === target ? [target] : [target, realTarget]) {
    if (!inside(project.root, candidate) && isSensitivePath(candidate)) {
      throw new ApiError('external-not-allowed', '该路径属于凭据或密钥目录，不提供只读查看', 403)
    }
  }
  const store = externalTicketStore()
  const expiresAt = Date.now() + EXTERNAL_TICKET_TTL_MS
  const ticket = randomUUID()
  store.set(ticket, { root: project.root, path: target, expiresAt })
  while (store.size > EXTERNAL_TICKET_LIMIT) store.delete(store.keys().next().value)
  return { ticket, path: target, expiresAt }
}

export function consumeExternalTicket(body, env) {
  const ticket = typeof body?.ticket === 'string' ? body.ticket : ''
  if (ticket === '') return false
  const store = externalTicketStore()
  const entry = store.get(ticket)
  if (entry === undefined) return false
  store.delete(ticket)
  if (entry.expiresAt <= Date.now()) return false
  const project = env.projects.ensure(body?.root)
  return entry.root === project.root && entry.path === resolve(String(body?.path ?? ''))
}

/** 项目被忘记时终止并移除该 root 下全部终端，避免留下永不退出的孤儿 PTY。 */
export async function disposeTerminalsForRoot(root) {
  const store = globalThis.__ideTerminalStore
  const group = store?.groups?.get(root)
  /* 空组也要删：terminal.create 会先建组再 await spawn，忘了项目时组是空的，
     此时提前返回会让 spawn 完成后的 `!groups.has(root)` 判断失效，PTY 掉进已遗忘项目变成孤儿。 */
  if (group === undefined) return
  const sessions = [...group.values()]
  group.clear()
  store.groups.delete(root)
  for (const session of sessions) store.sessions?.delete(session)
  await Promise.allSettled(sessions.map((session) => session.dispose()))
}

/** 给 promise 加超时：超时后照常返回（不 reject），用于关闭路径兜底。 */
function settleWithTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    Promise.resolve(promise).then(finish, finish)
  })
}

/** 读取 provider 的默认 shell（不可用时返回 undefined）。 */
async function detectPreferredShell(subprocess, signal) {
  if (typeof subprocess.terminalEnvironment !== 'function') return undefined
  try {
    const info = await subprocess.terminalEnvironment(signal)
    return typeof info?.defaultShell === 'string' ? info.defaultShell : undefined
  } catch {
    return undefined
  }
}

/** 一个终端实例：PTY handle + 回放缓冲 + WS 订阅者。 */
class TerminalSession {
  #decoder = new TextDecoder('utf-8')
  #disposePromise = null

  /** @param {{ id: string, root: string, title: string, shell: string, handle: object, cols: number, rows: number }} options */
  constructor(options) {
    this.id = options.id
    this.root = options.root
    this.title = options.title
    this.shell = options.shell
    this.handle = options.handle
    this.cols = options.cols
    this.rows = options.rows
    this.createdAt = Date.now()
    this.exited = false
    this.exitCode = null
    this.exitSignal = null
    this.closed = false
    this.replay = new ReplayBuffer()
    /** @type {Set<object>} */
    this.subscribers = new Set()
    this.loggedFirstOutput = false
    this.loggedFirstInput = false
    this.onData = (chunk) => this.receive(chunk)
    this.onEnd = () => this.flushDecoder()
    this.onError = (error) => this.fail(error)
    this.handle.output?.on?.('data', this.onData)
    this.handle.output?.once?.('end', this.onEnd)
    this.handle.output?.once?.('error', this.onError)
    if (this.handle.done !== undefined) {
      this.handle.done.then(
        (outcome) => this.settle(outcome?.exitCode ?? null, outcome?.signal ?? null),
        (error) => this.fail(error),
      )
    }
  }

  /** 供 terminal.list 使用的公开描述。 */
  toInfo() {
    return {
      id: this.id,
      title: this.title,
      shell: this.shell,
      cols: this.cols,
      rows: this.rows,
      alive: !this.exited,
      exitCode: this.exitCode,
      createdAt: this.createdAt,
    }
  }

  /** 收到一段 PTY 输出：写入回放并广播。 */
  receive(chunk) {
    if (this.closed) return
    if (this.loggedFirstOutput !== true) {
      this.loggedFirstOutput = true
      debugLog('pty-first-output', { id: this.id, shell: this.shell, bytes: chunk?.length ?? null })
    }
    let text
    try {
      text = this.#decoder.decode(chunk, { stream: true })
    } catch {
      return
    }
    if (text === '') return
    const offset = this.replay.totalBytes
    this.replay.push(text)
    this.broadcast({ type: 'output', data: text, offset })
  }

  /** PTY 流结束时把解码器里可能残留的多字节字符吐出来。 */
  flushDecoder() {
    if (this.closed) return
    let tail = ''
    try {
      tail = this.#decoder.decode()
    } catch {
      tail = ''
    }
    if (tail === '') return
    const offset = this.replay.totalBytes
    this.replay.push(tail)
    this.broadcast({ type: 'output', data: tail, offset })
  }

  /** 向 PTY 写入键盘输入。 */
  write(data) {
    if (this.loggedFirstInput !== true) {
      this.loggedFirstInput = true
      debugLog('pty-first-input', { id: this.id, len: typeof data === 'string' ? data.length : null, exited: this.exited, closed: this.closed })
    }
    if (this.exited || this.closed) return true
    /* HTTP 与 WS 共用输入上限：超限输入直接丢弃，不能在 open()/write 处挂住整个请求。 */
    if (typeof data !== 'string' || data === '') return true
    /* 超限必须回传 false：静默丢弃会让客户端把未送达的粘贴当成已送达 */
    if (Buffer.byteLength(data, 'utf8') > MAX_INPUT_BYTES) return false
    try {
      const result = this.handle.write(data)
      if (result !== undefined && typeof result.then === 'function') result.catch((error) => this.fail(error))
    } catch (error) {
      this.fail(error)
    }
    return true
  }

  /** 调整 PTY 尺寸。 */
  resize(cols, rows) {
    if (this.exited || this.closed) return
    try {
      const result = this.handle.resize(cols, rows)
      /* 成功后才记下尺寸：失败时若先写死，下一次同尺寸 fit 会被「尺寸没变」跳过，永远修不回来 */
      const commit = () => {
        this.cols = cols
        this.rows = rows
      }
      if (result !== undefined && typeof result.then === 'function') result.then(commit, () => {})
      else commit()
    } catch {
      /* 进程可能恰好退出；尺寸只是尽力而为，保持旧值以便下次重试 */
    }
  }

  dropSubscriber(connection) {
    if (!this.subscribers.delete(connection)) return
    try {
      if (typeof connection.terminate === 'function') connection.terminate()
      else connection.close(1013, 'output backlog exceeded')
    } catch {}
  }

  /** 广播一帧给所有 WS 订阅者。 */
  broadcast(payload) {
    if (this.broadcastCount === undefined) this.broadcastCount = 0
    this.broadcastCount += 1
    if (this.broadcastCount <= 3) {
      debugLog('pty-broadcast', { id: this.id, n: this.broadcastCount, type: payload?.type, subscribers: this.subscribers.size, bytes: typeof payload?.data === 'string' ? payload.data.length : null })
    }
    /* 每帧只序列化一次；数十个订阅者共享同一份 JSON，SSE 再免去 parse/stringify 往返。 */
    const raw = JSON.stringify(payload)
    for (const connection of this.subscribers) {
      try {
        if (connection.readyState !== WS_OPEN) {
          this.subscribers.delete(connection)
          continue
        }
        if ((connection.bufferedAmount ?? 0) >= MAX_WS_BUFFERED_BYTES) {
          this.dropSubscriber(connection)
          continue
        }
        connection.send(raw)
        if ((connection.bufferedAmount ?? 0) >= MAX_WS_BUFFERED_BYTES) this.dropSubscriber(connection)
      } catch {
        this.dropSubscriber(connection)
      }
    }
  }

  /**
   * 新 WS 连接接入：按 since 补发缺失输出。
   * @param {object} connection
   * @param {number|null} since 客户端已收到的绝对字节偏移；null 表示首次连接
   */
  attach(connection, since) {
    debugLog('ws-attach', { id: this.id, since, closed: this.closed, exited: this.exited, replayBytes: this.replay.totalBytes, subscribers: this.subscribers.size + 1 })
    this.subscribers.add(connection)
    if (since === null) {
      const text = this.replay.toString()
      if (text !== '') {
        wsJson(connection, { type: 'output', data: text, replay: true, offset: this.replay.retainedStart })
      }
    } else {
      const slice = this.replay.sliceFrom(since)
      if (slice.lossy) {
        // 缓冲窗口已滑走：让客户端清屏后接收完整回放，避免花屏/重复。
        wsJson(connection, { type: 'reset' })
        const text = this.replay.toString()
        if (text !== '') {
          wsJson(connection, { type: 'output', data: text, replay: true, offset: this.replay.retainedStart })
        }
      } else if (slice.text !== '') {
        wsJson(connection, { type: 'output', data: slice.text, replay: true, offset: since })
      }
    }
    if (this.exited) wsJson(connection, { type: 'exit', code: this.exitCode, signal: this.exitSignal })
  }

  detach(connection) {
    this.subscribers.delete(connection)
  }

  /** 记录退出（幂等）。 */
  settle(exitCode, signal) {
    if (this.exited) return
    this.flushDecoder()
    this.exited = true
    this.exitedAt = Date.now()
    this.exitCode = typeof exitCode === 'number' ? exitCode : null
    this.exitSignal = typeof signal === 'string' ? signal : null
    this.broadcast({ type: 'exit', code: this.exitCode, signal: this.exitSignal })
  }

  /** PTY 传输失败：先告知客户端，再按退出处理。 */
  fail(error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!this.closed) this.broadcast({ type: 'error', message: message.slice(0, 2000) })
    this.settle(null, null)
  }

  /** 终止 PTY 并释放监听（幂等，只由 terminal.close 调用；热重载不杀终端）。 */
  dispose() {
    if (this.#disposePromise !== null) return this.#disposePromise
    debugLog('session-dispose', { id: this.id, exited: this.exited })
    this.closed = true
    // 主动关闭已连上的 WS：客户端据此停止重连（host 热重载 / 显式关闭时避免僵尸连接）。
    for (const connection of this.subscribers) {
      try {
        wsJson(connection, { type: 'error', message: '终端已关闭，请新建终端' })
        connection.close(1010, 'terminal disposed')
      } catch {
        /* 连接可能已在关闭中 */
      }
    }
    this.subscribers.clear()
    try {
      this.handle.output?.off?.('data', this.onData)
      this.handle.output?.off?.('end', this.onEnd)
      this.handle.output?.off?.('error', this.onError)
    } catch {
      /* 流可能已销毁 */
    }
    this.#disposePromise = (async () => {
      try {
        if (typeof this.handle.terminate === 'function') {
          await settleWithTimeout(this.handle.terminate(), CLOSE_WAIT_MS)
        }
      } catch {
        /* PTY 可能已经退出 */
      }
    })()
    return this.#disposePromise
  }
}

/**
 * 注册终端能力。由 index.js 在插件 apply 时调用。
 * @param {ReturnType<import('./context.js').createRouter>} router
 * @param {{ ctx: object, projects: import('./context.js').ProjectRegistry }} env
 */
export function register(router, env) {
  /* 注意：活动终端注册表挂在 globalThis 上，Host 模块热重载（改 host/*.js）后
     新代仍能列出/接管旧代创建的 PTY，不会再把用户正在用的终端「关掉」。 */
  const globalStore = (() => {
    const key = '__ideTerminalStore'
    if (globalThis[key] === undefined || globalThis[key] === null) globalThis[key] = { groups: new Map(), sessions: new Set() }
    return globalThis[key]
  })()
  if (!(globalStore.groups instanceof Map)) globalStore.groups = new Map()
  if (!(globalStore.sessions instanceof Set)) globalStore.sessions = new Set()
  /** @type {Map<string, number>} root → 正在创建中的终端预留数（跨热重载共享，防止并发超限） */
  if (!(globalStore.pending instanceof Map)) globalStore.pending = new Map()
  /** @type {Map<string, Map<string, TerminalSession>>} root → (id → session) */
  const groups = globalStore.groups
  /** @type {Set<TerminalSession>} 全部活动终端（含已退出但保留回放的） */
  const sessions = globalStore.sessions
  const pending = globalStore.pending
  let disposed = false
  /* 插件真正卸载（停用/重装）时收尾所有 PTY：热重载只走 router scope，不会触发这里的 effect，
     所以正在跑的 shell 不受改 host/*.js 影响。 */
  if (globalStore.teardownDispose === undefined && typeof env.ctx.effect === 'function') {
    globalStore.teardownDispose = env.ctx.effect(() => () => {
      globalStore.teardownDispose = undefined
      for (const root of [...groups.keys()]) void disposeTerminalsForRoot(root)
    }, 'dsh-ide-code: terminal teardown')
  }

  const groupFor = (root) => {
    let group = groups.get(root)
    if (group === undefined) {
      group = new Map()
      groups.set(root, group)
    }
    return group
  }

  const removeSession = (session) => {
    sessions.delete(session)
    const group = groups.get(session.root)
    if (group !== undefined) {
      group.delete(session.id)
      /* 空 group 必须留着：terminal.create 在 spawn await 后靠 `!groups.has(root)` 识别
         「项目已忘记」，提前删掉会把并发创建的新 PTY 当成孤立进程终止并报 409。
         真正忘记项目走 disposeTerminalsForRoot，那里显式删组。 */
    }
  }

  /* 已退出的终端只为回放保留，但只有 terminal.close 才释放：长时间开着 IDE 时每个退出终端
     各留一份 2MB 回放缓冲，还会占住 terminal.list 的条目。无订阅者的退出终端 30 分钟后回收。
     ponytail: 固定 30 分钟 + 5 分钟轮询，不按订阅续期。 */
  if (globalStore.sweepTimer === undefined) {
    globalStore.sweepTimer = setInterval(() => {
      const cutoff = Date.now() - 30 * 60 * 1000
      for (const session of sessions) {
        if (session.exited !== true || session.closed === true) continue
        /* 还有人连着就留着：客户端仍能往回滚，摘掉只会让它收到一条「终端已关闭」。 */
        if (session.subscribers.size > 0) continue
        if (typeof session.exitedAt !== 'number' || session.exitedAt > cutoff) continue
        removeSession(session)
        void session.dispose().catch(() => {})
      }
    }, 5 * 60 * 1000)
    globalStore.sweepTimer.unref?.()
  }

  router.method('terminal.list', async (body) => {
    if (disposed) return { terminals: [] }
    const project = env.projects.ensure(body?.root)
    const group = groups.get(project.root)
    const list = group === undefined ? [] : [...group.values()].map((session) => session.toInfo())
    debugLog('terminal-list', { root: project.root, count: list.length })
    return { terminals: list }
  })

  router.method('terminal.create', async (body, context = {}) => {
    if (disposed) throw new ApiError('terminal-unavailable', '终端能力已卸载', 503)
    const project = env.projects.ensure(body?.root)
    const subprocess = requireSubprocess(env)
    const group = groupFor(project.root)
    const pendingCount = pending.get(project.root) ?? 0
    /* 已退出但保留回放的终端不占用真实 PTY 名额，否则连续 exit 8 次后无法再开 */
    const liveCount = [...group.values()].filter((session) => session.exited !== true).length
    if (liveCount + pendingCount >= MAX_TERMINALS_PER_ROOT) {
      throw new ApiError('terminal-limit', `单个项目最多同时打开 ${MAX_TERMINALS_PER_ROOT} 个终端，请先关闭已有终端`, 409)
    }
    pending.set(project.root, pendingCount + 1)
    let reservationHeld = true
    const releaseReservation = () => {
      if (!reservationHeld) return
      reservationHeld = false
      const count = pending.get(project.root) ?? 0
      if (count <= 1) pending.delete(project.root)
      else pending.set(project.root, count - 1)
    }
    try {
      const cols = clampInteger(body?.cols, DEFAULT_COLS, MIN_COLS, MAX_COLS)
      const rows = clampInteger(body?.rows, DEFAULT_ROWS, MIN_ROWS, MAX_ROWS)
      const signal = context.signal
      const preferred = await detectPreferredShell(subprocess, signal)
      const shellPath = await resolveShellPath({
        explicit: typeof body?.shell === 'string' ? body.shell : undefined,
        preferred,
        env: process.env,
      })
      let handle
      try {
        handle = await subprocess.spawnTerminal({
          argv: [shellPath, ...terminalShellArgs(process.platform, shellPath), ...terminalUtf8Args(process.platform, shellPath)],
          cwd: project.root,
          env: (() => {
            const env = filteredEnvironment(process.env)
            // zsh 的 PROMPT_SP 会在首屏打印反显 % 的 PROMPT_EOL_MARK（提示上一行没换行）；
            // 集成终端里这是纯噪音，默认清空（用户自己设置过则尊重用户配置）。
            if (env.PROMPT_EOL_MARK === undefined) env.PROMPT_EOL_MARK = ''
            return env
          })(),
          rows,
          cols,
          terminalType: TERMINAL_TYPE,
          graceMs: TERMINAL_GRACE_MS,
          ...(signal === undefined ? {} : { signal }),
        })
      } catch (error) {
        debugLog('terminal-create-failed', { shellPath, message: error instanceof Error ? error.message : String(error) })
        if (signal?.aborted === true) throw new ApiError('aborted', '终端创建已取消', 499)
        const message = error instanceof Error ? error.message : String(error)
        throw new ApiError('terminal-spawn-failed', `无法启动终端（${shellPath}）：${message.slice(0, 2000)}`, 500)
      }
      /* provider 发布 handle 后不再理 abort：请求在分配窗口内被取消（页面刷新/切工作区）时，
         客户端拿不到 id、也永远发不出 close，这个 PTY 会一直留着占并发名额。 */
      if (signal?.aborted === true) {
        try {
          Promise.resolve(handle.terminate()).catch(() => {})
        } catch {
          /* ignore */
        }
        releaseReservation()
        throw new ApiError('aborted', '终端创建已取消', 499)
      }
      /* project.forget 可能在 await 期间清空并删除分组：此时立即终止新 PTY，避免残留孤儿进程。 */
      if (disposed || !groups.has(project.root)) {
        try {
          Promise.resolve(handle.terminate()).catch(() => {})
        } catch {
          /* ignore */
        }
        releaseReservation()
        throw new ApiError('terminal-unavailable', '项目已忘记，终端创建已取消', 409)
      }
      let session
      try {
        session = new TerminalSession({
          id: `term-${randomUUID()}`,
          root: project.root,
          title: terminalTitleFor(shellPath),
          shell: shellPath,
          handle,
          cols,
          rows,
        })
      } catch (error) {
        // 会话对象构造失败时不要让已分配的 PTY 泄漏
        try {
          Promise.resolve(handle.terminate()).catch(() => {})
        } catch {
          /* ignore */
        }
        throw new ApiError('terminal-spawn-failed', `终端初始化失败：${error instanceof Error ? error.message : String(error)}`, 500)
      }
      group.set(session.id, session)
      sessions.add(session)
      releaseReservation()
      debugLog('terminal-create', { id: session.id, shell: session.shell, pid: handle?.pid ?? null, rows, cols, root: project.root, total: sessions.size })
      return { id: session.id, title: session.title }
    } finally {
      releaseReservation()
    }
  })

  router.method('terminal.close', async (body) => {
    const project = (() => {
      try {
        return env.projects.ensure(body?.root)
      } catch {
        return undefined
      }
    })()
    const session = project === undefined ? undefined : groups.get(project.root)?.get(String(body?.id ?? ''))
    if (session === undefined) throw new ApiError('not-found', '终端不存在或已关闭', 404)
    removeSession(session)
    await session.dispose()
    return { ok: true }
  })

  router.method('terminal.issueExternalTicket', async (body) => issueExternalTicket(body, env))

  /* ── 自检探针：直接走 Live Host 的 subprocess.spawnTerminal，验证真实 PTY ── */
  router.method('terminal.probe', async (body) => {
    const result = { at: new Date().toISOString(), env: null, spawn: 'skipped', pid: null, firstOutput: '', afterWriteOutput: '', writeOk: false, exit: null, error: null }
    let handle
    try {
      const subprocess = requireSubprocess(env)
      try {
        result.env = typeof subprocess.terminalEnvironment === 'function' ? await subprocess.terminalEnvironment() : null
      } catch (error) {
        result.env = { error: String(error) }
      }
      let cwd = process.cwd()
      if (typeof body?.root === 'string' && body.root !== '') {
        try {
          cwd = env.projects.ensure(body.root).root
        } catch {
          /* 用 process.cwd() 兜底 */
        }
      }
      const shellPath = await resolveShellPath({ preferred: undefined, env: process.env }).catch(() => defaultShellPath(process.platform, process.env))
      try {
        handle = await subprocess.spawnTerminal({
          argv: [shellPath, ...terminalShellArgs(process.platform, shellPath), ...terminalUtf8Args(process.platform, shellPath)],
          cwd,
          env: filteredEnvironment(process.env),
          rows: 24,
          cols: 80,
          terminalType: TERMINAL_TYPE,
          graceMs: TERMINAL_GRACE_MS,
        })
        result.spawn = 'ok'
        result.pid = handle?.pid ?? null
      } catch (error) {
        result.spawn = 'failed'
        result.error = String(error)
        debugLog('terminal-probe', result)
        return result
      }
      let output = ''
      handle.output?.on?.('data', (chunk) => {
        if (output.length < 4000) output += String(chunk).slice(0, 4000)
      })
      handle.output?.once?.('error', (error) => {
        result.outputError = String(error)
      })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      result.firstOutput = output.slice(0, 2000)
      try {
        /* 写探针也不能无限悬挂：PTY 不响应时 5 秒后继续清理 */
        const wrote = await Promise.race([
          /* provider 可能同步返回 void：直接 .then 会抛 TypeError，探针误报写失败 */
          Promise.resolve(handle.write('echo IDE_PROBE_WRITE_OK\r')).then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
        ])
        /* 超时 resolves false：不能把「没写成功」记成 writeOk，探针结果要能真实反映失败 */
        if (wrote === true) result.writeOk = true
        else result.writeError = 'write timeout after 5000ms'
      } catch (error) {
        result.writeError = String(error)
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
      result.afterWriteOutput = output.slice(0, 4000)
    } catch (error) {
      result.error = String(error)
    } finally {
      /* 探针无论成功、写失败还是中途抛错都必须回收 PTY，否则异常路径会泄漏子 shell */
      if (handle !== undefined && handle !== null) {
        try {
          await settleWithTimeout(handle.terminate(), 3000)
          result.exit = 'terminated'
        } catch (error) {
          result.exitError = String(error)
        }
      }
    }
    debugLog('terminal-probe', result)
    return result
  })

  const findSessionByBody = (body) => {
    const root = typeof body?.root === 'string' ? body.root : ''
    const id = typeof body?.id === 'string' ? body.id : ''
    let project
    try {
      project = env.projects.ensure(root)
    } catch {
      return undefined
    }
    return groups.get(project.root)?.get(id)
  }

  router.method('terminal.input', async (body) => {
    const session = findSessionByBody(body)
    if (session === undefined) throw new ApiError('not-found', '终端不存在或已关闭', 404)
    if (typeof body?.data === 'string' && body.data !== '' && session.write(body.data) === false) {
      return { ok: false, dropped: true }
    }
    return { ok: true }
  })

  router.method('terminal.resize', async (body) => {
    const session = findSessionByBody(body)
    if (session === undefined) throw new ApiError('not-found', '终端不存在或已关闭', 404)
    const cols = clampInteger(body?.cols, session.cols, MIN_COLS, MAX_COLS)
    const rows = clampInteger(body?.rows, session.rows, MIN_ROWS, MAX_ROWS)
    if (cols !== session.cols || rows !== session.rows) session.resize(cols, rows)
    return { ok: true }
  })

  /* SSE 传输：桌面壳（dsh-app://）里 WS 上行可用、下行帧不达，输出改走 HTTP 流。 */
  router.stream('terminal.stream', async (body, { send, close, signal, res }) => {
    if (disposed) {
      send({ type: 'error', message: '终端能力已卸载' })
      close()
      return
    }
    const session = findSessionByBody(body)
    if (session === undefined) {
      send({ type: 'error', message: '终端不存在或已关闭' })
      close()
      return
    }
    let stopped = false
    let adapter
    const dropStream = () => {
      if (stopped) return
      stopped = true
      adapter.readyState = 3
      session.detach(adapter)
      try {
        if (res !== undefined && res !== null && typeof res.destroy === 'function') res.destroy()
        else if (res !== undefined && res !== null && !res.writableEnded) res.end()
        else close()
      } catch {}
    }
    const emitRaw = (raw) => {
      if (stopped) return
      if (res !== undefined && res !== null && typeof res.write === 'function') {
        writeSseFrame(res, `data: ${raw}\n\n`, dropStream)
        return
      }
      let event
      try {
        event = JSON.parse(String(raw))
      } catch {
        return
      }
      try {
        send(event)
      } catch {
        dropStream()
      }
    }
    adapter = {
      readyState: WS_OPEN,
      get bufferedAmount() {
        return res?.writableLength ?? 0
      },
      send(value) {
        emitRaw(typeof value === 'string' ? value : JSON.stringify(value))
      },
      close() {
        if (stopped) return
        stopped = true
        adapter.readyState = 3
        try {
          if (res !== undefined && res !== null && !res.writableEnded) res.end()
          else close()
        } catch {
          /* ignore */
        }
      },
      terminate: dropStream,
      ping() {},
    }
    const sinceRaw = body?.since
    const since = typeof sinceRaw === 'number' && Number.isSafeInteger(sinceRaw) && sinceRaw >= 0 ? sinceRaw : null
    debugLog('sse-attach', { id: session.id, since })
    send({ type: 'ready', id: session.id })
    session.attach(adapter, since)
    await new Promise((resolve) => {
      if (signal !== undefined && signal.aborted === true) {
        resolve()
        return
      }
      if (signal !== undefined) signal.addEventListener('abort', () => resolve(), { once: true })
    })
    stopped = true
    adapter.readyState = 3
    session.detach(adapter)
    debugLog('sse-detach', { id: session.id })
  })

  const handleSocket = (connection, url) => {
    if (disposed) {
      wsJson(connection, { type: 'error', message: '终端能力已卸载' })
      try {
        connection.close(1011, 'terminal disposed')
      } catch {
        /* ignore */
      }
      return undefined
    }
    const root = url.searchParams.get('root') ?? ''
    const id = url.searchParams.get('id') ?? ''
    const session = findSessionByBody({ root, id })
    debugLog('ws-socket', { id, root, found: session !== undefined, sockets: sessions.size })
    if (session === undefined) {
      wsJson(connection, { type: 'error', message: '终端不存在或已关闭' })
      try {
        connection.close(1011, 'terminal not found')
      } catch {
        /* ignore */
      }
      return undefined
    }
    const sinceRaw = url.searchParams.get('since')
    const parsedSince = sinceRaw === null ? Number.NaN : Number.parseInt(sinceRaw, 10)
    try {
      wsJson(connection, { type: 'hello', id: session.id })
      debugLog('ws-hello', { id: session.id, readyState: connection.readyState })
    } catch (error) {
      debugLog('ws-hello-error', String(error))
    }
    session.attach(connection, Number.isSafeInteger(parsedSince) && parsedSince >= 0 ? parsedSince : null)
    const hello2Timer = setTimeout(() => {
      try {
        wsJson(connection, { type: 'hello2' })
        debugLog('ws-hello2', { id: session.id, readyState: connection.readyState, bufferedAmount: connection.bufferedAmount })
      } catch (error) {
        debugLog('ws-hello2-error', String(error))
      }
    }, 800)

    const heartbeat = setInterval(() => {
      try {
        if (connection.readyState === WS_OPEN) connection.ping()
      } catch {
        /* 连接可能正在关闭 */
      }
    }, HEARTBEAT_MS)
    heartbeat.unref?.()

    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      clearInterval(heartbeat)
      clearTimeout(hello2Timer)
      session.detach(connection)
    }

    let receivedMessages = 0
    const onMessage = (raw) => {
      receivedMessages += 1
      if (receivedMessages <= 3) debugLog('ws-message', { id: session.id, n: receivedMessages, bytes: Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw)) })
      const message = parseWsJson(raw)
      if (message === undefined) return
      if (message.type === 'input') {
        if (session.write(message.data) === false) wsJson(connection, { type: 'dropped', reason: 'input-too-large' })
      } else if (message.type === 'resize') {
        const cols = clampInteger(message.cols, session.cols, MIN_COLS, MAX_COLS)
        const rows = clampInteger(message.rows, session.rows, MIN_ROWS, MAX_ROWS)
        if (cols !== session.cols || rows !== session.rows) session.resize(cols, rows)
      } else if (message.type === 'ping') {
        debugLog('ws-ping', { id: session.id })
        wsJson(connection, { type: 'pong' })
      }
    }
    const onClose = () => detach()
    connection.on('message', onMessage)
    connection.once('close', onClose)
    connection.on('error', () => {
      /* 关闭事件随后到达 */
    })
    return () => detach()
  }

  router.ws('terminal', handleSocket)

  /* ── 桌面壳（dsh-app://）专用的终端 WS 通道 ─────────────────────────────
   * 桌面壳的页面源是 dsh-app://app，直接连 ws://127.0.0.1:PORT 时 Host/Origin 围栏
   * 会拒绝（Origin 不是 http 同源）。这里注册一条独立升级路由，用「已鉴权 HTTP API
   * 签发的短期票据」认证；没有票据时仍回退到 Harness 的标准鉴权。 */
  /* 热重载会重新执行本模块，票据表挂在 globalThis 上避免已签发的桌面壳票据失效 */
  const tickets = (globalThis.__ideTerminalWsTickets ??= new Map())
  /* 票据绑定目标（root 归一化 + 终端 id）且单次使用：SSE 请求里只带票据，若票被
   * 多接一次或串到别的项目/终端，就等于把终端输出（env、token、ssh 输出）交给
   * 任何拿到 URL 的一方。root 用同口径 resolve+小写，桌面壳传变体路径仍可用。 */
  const ticketRoot = (root) => (typeof root === 'string' && root !== '' ? resolve(root).toLowerCase() : '')
  const issueTicket = (root, id) => {
    const now = Date.now()
    for (const [key, entry] of tickets) if (entry.expires <= now) tickets.delete(key)
    const ticket = randomUUID()
    tickets.set(ticket, { expires: now + WS_TICKET_TTL_MS, root: ticketRoot(root), id: typeof id === 'string' ? id : '' })
    return ticket
  }
  const takeTicket = (ticket, root, id) => {
    if (typeof ticket !== 'string' || ticket === '') return false
    const entry = tickets.get(ticket)
    if (entry === undefined) return false
    tickets.delete(ticket)
    if (entry.expires <= Date.now()) return false
    return entry.root === ticketRoot(root) && entry.id === (typeof id === 'string' ? id : '')
  }
  router.method('terminal.wsTicket', async (body) => ({ ticket: issueTicket(body?.root, body?.id) }))

  const webServer = env.ctx === undefined || env.ctx === null ? undefined : env.ctx.webServer

  /* 桌面壳 dsh-app:// 页面：webServer.register 路由默认 required 鉴权，且 connection 的
     webserver/authorize 会按 http(s) Origin 来源围栏拒绝 dsh-app:// 页面；所以必须走路由
     查找之前的 webserver/request 中间件，自行校验短期票据并接管响应（票据由已鉴权的 RPC 取）。 */
  if (webServer !== undefined && webServer !== null && typeof env.ctx?.on === 'function') {
    /* 只回显桌面壳自身的 Origin（精确匹配）：`startsWith('dsh-app://')` 会把
       dsh-app://evil 这种同样前缀的来源也放行，票据一旦进 URL 就跨站可读。 */
    const allowOrigin = (req) => {
      const origin = req.headers.origin
      return origin === 'dsh-app://app' ? origin : undefined
    }
    const sseHandler = async (req, res) => {
      try {
        const allow = allowOrigin(req)
        if (allow !== undefined) res.setHeader('access-control-allow-origin', allow)
        res.setHeader('vary', 'origin')
        res.setHeader('access-control-allow-methods', 'GET, OPTIONS')
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }
        if (req.method !== 'GET') {
          res.writeHead(405)
          res.end()
          return
        }
        let url
        try {
          url = new URL(req.url ?? '/', 'http://dsh.local')
        } catch {
          res.writeHead(400)
          res.end()
          return
        }
        const ticket = url.searchParams.get('ticket') ?? ''
        const root = url.searchParams.get('root') ?? ''
        const id = url.searchParams.get('id') ?? ''
        if (!takeTicket(ticket, root, id)) {
          debugLog('sse2-reject', { reason: 'ticket', origin: req.headers.origin, host: req.headers.host })
          const headers = { 'content-type': 'application/json' }
          if (allow !== undefined) headers['access-control-allow-origin'] = allow
          res.writeHead(401, headers)
          res.end(JSON.stringify({ ok: false, error: { code: 'unauthorized', message: '终端票据无效或已过期' } }))
          return
        }
        const okHeaders = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        }
        if (allow !== undefined) okHeaders['access-control-allow-origin'] = allow
        res.writeHead(200, okHeaders)
        let stopped = false
        let adapter = null
        let session = null
        let heartbeat = null
        const stopSubscriber = () => {
          if (stopped) return
          stopped = true
          if (heartbeat !== null) clearInterval(heartbeat)
          if (adapter !== null) {
            adapter.readyState = 3
            session?.detach(adapter)
          }
          try {
            if (res.writableEnded || res.destroyed) return
            if (typeof res.destroy === 'function') res.destroy()
            else res.end()
          } catch {}
        }
        const writeFrame = (frame) => writeSseFrame(res, frame, stopSubscriber)
        const writeEvent = (payload) => writeFrame(`data: ${JSON.stringify(payload)}\n\n`)
        writeFrame(': connected\n\n')
        if (disposed) {
          writeEvent({ type: 'error', message: '终端能力已卸载' })
          res.end()
          return
        }
        let project
        try {
          project = env.projects.ensure(root)
        } catch {
          project = undefined
        }
        session = project === undefined ? undefined : groups.get(project.root)?.get(id)
        if (session === undefined) {
          writeEvent({ type: 'error', message: '终端不存在或已关闭' })
          res.end()
          return
        }
        adapter = {
          readyState: WS_OPEN,
          get bufferedAmount() {
            return res.writableLength ?? 0
          },
          send(raw) {
            if (stopped) return
            try {
              writeEvent(JSON.parse(String(raw)))
            } catch {
              /* ignore */
            }
          },
          close() {
            if (stopped) return
            stopped = true
            adapter.readyState = 3
            if (heartbeat !== null) clearInterval(heartbeat)
            try {
              if (!res.writableEnded) res.end()
            } catch {
              /* ignore */
            }
          },
          terminate: stopSubscriber,
          ping() {},
        }
        writeEvent({ type: 'ready', id: session.id })
        const sinceRaw = url.searchParams.get('since')
        const parsedSince = sinceRaw === null ? Number.NaN : Number.parseInt(sinceRaw, 10)
        debugLog('sse2-attach', { id: session.id, origin: req.headers.origin })
        session.attach(adapter, Number.isSafeInteger(parsedSince) && parsedSince >= 0 ? parsedSince : null)
        heartbeat = setInterval(() => {
          writeFrame(': ping\n\n')
        }, 15000)
        heartbeat.unref?.()
        await new Promise((resolve) => {
          res.once('close', resolve)
          res.once('error', resolve)
        })
        if (heartbeat !== null) clearInterval(heartbeat)
        stopped = true
        adapter.readyState = 3
        session.detach(adapter)
        debugLog('sse2-detach', { id: session.id })
      } catch (error) {
        debugLog('sse2-error', String(error))
        try {
          if (!res.writableEnded) res.end()
        } catch {
          /* ignore */
        }
      }
    }
    const middleware = async (req, res, next) => {
      let pathname
      try {
        pathname = new URL(req.url ?? '/', 'http://dsh.local').pathname
      } catch {
        await next()
        return
      }
      if (pathname !== '/ide-code/terminal-stream') {
        await next()
        return
      }
      await sseHandler(req, res)
    }
    const disposeMiddleware = env.ctx.on('webserver/request', middleware)
    debugLog('sse2-middleware-installed')
    router.onDispose(() => {
      try {
        if (typeof disposeMiddleware === 'function') disposeMiddleware()
      } catch {
        /* ignore */
      }
    })
  }

  router.onDispose(() => {
    /* 只关本代的服务面，不 terminate 已建好的 PTY：注册表挂在 globalThis 上（见上），
       改 host/*.js 触发热重载时下一代要接管同一批进程，用户正在跑的 shell 不能因此被杀。
       真关终端只走 terminal.close，进程随 Host 退出一起回收。 */
    disposed = true
  })
}
