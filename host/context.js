/**
 * Host 半的公共设施：错误、HTTP 读写、鉴权、项目根白名单、路由注册器。
 *
 * 所有路由挂在同一个前缀 `/ide-code` 下：
 *   POST /ide-code/api/<method>   JSON 请求/响应（鉴权 + 同源）
 *   POST /ide-code/api/<stream>    预留的 SSE 通道
 *   GET  /ide-code/asset/<prefix>/<path>  静态资产（Monaco / xterm）
 *   WS   /ide-code/ws/<path>      终端等长连接
 *
 * 鉴权复用 Harness 的 connection 服务（0.3 起是 admit，旧的 requestRejection 已移除），是本机已登录浏览器才能用。
 */
import { createReadStream, realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { appendLogLine } from './log-file.js'

/** 诊断日志：DSH 桌面壳里 logger 看不到，排查接口 400 全落这个文件。 */
export const HOST_LOG_PATH = join(tmpdir(), 'ide-host.log')
/**
 * 上传接口的整包上限：文件内容走 base64 塞在一个 JSON body 里，8MB 默认上限
 * 会让「拖一个 10MB 文件」直接 413，与 fs.js 里声明的单文件上限也对不上。
 * 只有 fs.upload 放宽，其余接口保持 8MB。
 */
export const UPLOAD_BODY_LIMIT = 64 * 1024 * 1024
export function hostLog(...parts) {
  /* 统一走 log-file：拒软链、O_NOFOLLOW、5MB 轮转；日志失败不影响功能。 */
  const line = `[${new Date().toISOString()}] ${parts
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ')}\n`
  appendLogLine(HOST_LOG_PATH, line)
}
hostLog('boot', 'host/context.js loaded', process.pid)

/** 日志里的 URL 只留路径：终端 ws 的 ticket 在 query 上，落盘等于把票据写进明文日志。 */
function loggedUrl(url) {
  const raw = typeof url === 'string' ? url : ''
  const mark = raw.indexOf('?')
  return mark < 0 ? raw : raw.slice(0, mark)
}

/** 诊断包装：handler 抛错时 DSH 只回 400 空 body，先把栈落盘再抛。 */
export function guarded(tag, handler) {
  return async (req, res) => {
    try {
      return await handler(req, res)
    } catch (error) {
      hostLog(tag, 'threw', req.method, loggedUrl(req.url), error instanceof Error ? error.stack ?? error.message : String(error))
      throw error
    }
  }
}

/** 业务错误：带稳定 code 与 HTTP 状态；params 供客户端按语言渲染文案。 */
export class ApiError extends Error {
  constructor(code, message, status = 400, params = null) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.params = params !== null && typeof params === 'object' ? params : null
  }
}

/** 路由里的百分号解码失败必须落回本插件的 JSON 400，而不是抛 URIError 给宿主。 */
function decodeUriPath(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw invalidArgument('path')
  }
}

export function badRequest(message) {
  return new ApiError('bad-request', message, 400)
}

/** 必填参数缺失：文案在这里给中文，参数给客户端拼英文文案。 */
export function missingArgument(field) {
  return new ApiError('missing-argument', `缺少必要参数：${field}`, 400, { field })
}

/** 参数格式不对（路径解码失败等）：同上。 */
export function invalidArgument(field) {
  return new ApiError('invalid-argument', `参数无效：${field}`, 400, { field })
}

/** 读取 JSON 请求体（对象）。 */
export async function readBody(req, limit = 8 * 1024 * 1024) {
  const chunks = []
  let size = 0
  let tooLarge = false
  for await (const chunk of req) {
    /* 超限不 break：中断 for-await 会销毁请求流，之后 413 写不回去（客户端只见连接断开）。
       停止收集但继续排空到请求结束，再统一抛错。 */
    if (tooLarge) continue
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += value.length
    if (size > limit) {
      tooLarge = true
      continue
    }
    chunks.push(value)
  }
  if (tooLarge) throw new ApiError('too-large', '请求体过大', 413)
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw badRequest('request body must be valid JSON')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw badRequest('request body must be a JSON object')
  return value
}

/** 发送 JSON 响应。 */
export function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** 发送统一错误响应。 */
export function sendError(res, error) {
  /* 未知异常只回统一文案：EACCES/路径不存在的原始 message 会带绝对路径，
     直接下发给客户端等于把本机目录结构暴露出去。细节写 Host 日志。 */
  const known = error instanceof ApiError
    ? error
    : (() => {
      hostLog('unhandled-error', error instanceof Error ? error.message : String(error))
      return new ApiError('internal', '内部错误', 500)
    })()
  if (res.headersSent) {
    try {
      /* 静态资源/流式响应中途出错：内容已写一半且 length 已知，end() 会让客户端
         把截断内容当成完整文件；destroy 让连接直接断开，客户端能看到失败。 */
      res.destroy()
    } catch {
      /* 流已中断 */
    }
    return
  }
  const payload = { code: known.code, message: known.message }
  if (known.params !== null) payload.params = known.params
  send(res, known.status, { ok: false, error: payload })
}

/**
 * 复用 Harness 鉴权与 Host/Origin 围栏，返回拒绝状态；undefined 表示放行。
 *
 * DSH 0.3 的 connection 服务把 requestRejection 换成了 admit(request) → { peer } | { rejection }，
 * 但插件从自己的 ctx 调用 admit 会抛 `cannot get property "connection.authentication" without inject`
 * （Cordis 只允许 inject 过该服务的 fiber 读取）。0.3 的 webServer 在进 handler 前已按路由 auth
 * 策略（默认 required）鉴权过，所以这里一旦发现 admit 不可用就只放行、不再重复鉴权。
 */
let admitUsable = true
export function rejectionOf(connection, req) {
  if (connection === undefined || connection === null) {
    hostLog('auth', 'no-connection-service')
    return 401
  }
  if (typeof connection.admit === 'function' && admitUsable) {
    let admission
    try {
      admission = connection.admit({ headers: req.headers, method: req.method, url: req.url, socket: req.socket })
    } catch (error) {
      // DSH 0.3.0-rc.1 实测：外部插件调用 admit 必抛 without-inject。降级为不重复鉴权。
      admitUsable = false
      hostLog('auth', 'admit-unusable', error instanceof Error ? error.message : String(error))
      /* 降级后仍先试宿主提供的 requestRejection，只有它也不可用才放行，别让一次失败永久失去第二道防线。 */
      return typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : undefined
    }
    if (admission === undefined || admission === null) {
      hostLog('auth', 'admit-undefined')
      return undefined
    }
    return admission !== null && typeof admission === 'object' && 'rejection' in admission ? admission.rejection : undefined
  }
  return typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : undefined
}

/** 复用 Harness 鉴权与 Host/Origin 围栏。返回 true 表示放行。 */
export function authorize(req, res, connection) {
  const rejection = rejectionOf(connection, req)
  if (rejection === undefined) return true
  hostLog('auth', 'denied', req.method, loggedUrl(req.url), rejection)
  send(res, rejection, { ok: false, error: { code: rejection === 401 ? 'unauthorized' : 'forbidden', message: '未授权：需要在 DSH 内访问' } })
  return false
}

/** 仅允许本机来源（终端等敏感长连接额外收紧）。 */
export function localRequestAllowed(req) {
  const host = req.headers.host
  if (host === undefined || req.headers['sec-fetch-site'] === 'cross-site') return false
  let hostname
  try {
    hostname = new URL(`http://${host}`).hostname
  } catch {
    return false
  }
  if (hostname !== 'localhost' && hostname !== '[::1]' && (isIP(hostname) !== 4 || !hostname.startsWith('127.'))) return false
  const origin = req.headers.origin
  try {
    return origin === undefined || new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * 已打开项目的白名单。只有用户显式「打开/新建项目」过的目录才能被后续文件操作访问，
 * 避免本插件变成任意路径读写器。
 */
export class ProjectRegistry {
  /** @type {Map<string, { root: string, name: string, isGit: boolean, openedAt: number }>} */
  #projects = new Map()
  #order = []

  get size() {
    return this.#projects.size
  }

  list() {
    return this.#order.map((root) => ({ ...this.#projects.get(root) }))
  }

  /** 登记一个已存在的目录为项目根；返回项目描述。 */
  async open(rawPath) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') throw missingArgument('path')
    if (!isAbsolute(rawPath)) throw badRequest('path must be absolute')
    const absolute = resolve(normalize(rawPath))
    let canonical
    try {
      canonical = await realpath(absolute)
    } catch {
      throw new ApiError('not-found', `目录不存在：${absolute}`, 404)
    }
    const info = await stat(canonical)
    if (!info.isDirectory()) throw new ApiError('not-directory', `不是目录：${canonical}`, 400)
    const isGit = await stat(resolve(canonical, '.git')).then(() => true, () => false)
    const name = canonical.split(sep).filter(Boolean).at(-1) ?? canonical
    if (!this.#projects.has(canonical)) this.#order.push(canonical)
    this.#projects.set(canonical, { root: canonical, name, isGit, openedAt: Date.now() })
    return { root: canonical, name, isGit }
  }

  forget(root) {
    let canonical = root
    try { canonical = this.ensure(root).root } catch { /* 未登记时保持原值，forget 本身保持幂等 */ }
    this.#projects.delete(canonical)
    this.#order = this.#order.filter((item) => item !== canonical)
    return canonical
  }

  /** 校验并返回项目根；root 必须是白名单内目录。 */
  ensure(root) {
    if (typeof root !== 'string' || root === '') throw missingArgument('root')
    let found = this.#projects.get(root)
    /* 客户端做路径匹配时会把 Windows 根里的反斜杠统一成正斜杠并可能带尾斜杠；
       项目注册表存的是系统原生 canonical root，这里先做同一路径归一化再查。 */
    if (found === undefined && (root.includes('/') || root.includes('\\'))) {
      let candidate = root
      try { candidate = resolve(normalize(root)) } catch { /* 非法路径保持原样，下面按未打开处理 */ }
      found = this.#projects.get(candidate)
      if (found === undefined && process.platform === 'darwin') {
        /* APFS 可大小写敏感：realpath.native 只消除别名/大小写展示差异，绝不折叠大小写。 */
        try {
          const canonical = realpathSync.native(candidate)
          found = this.#projects.get(canonical)
        } catch { /* realpath 失败时不给不存在的路径开后门 */ }
      } else if (found === undefined && process.platform === 'win32') {
        /* Windows 路径大小写不敏感，沿用历史折叠。 */
        const lower = candidate.toLowerCase()
        for (const [key, project] of this.#projects) {
          if (resolve(normalize(key)).toLowerCase() === lower) { found = project; break }
        }
      }
    }
    if (found === undefined) throw new ApiError('project-not-open', '项目未打开，请先打开项目', 403)
    return found
  }
}

/**
 * 创建路由注册器，并支持 Host 模块热重载：
 * - createScope() / installScope()：每一代 host 模块注册进独立 scope，重载时整体替换并执行旧 scope 的清理；
 * - setReloader(load, signature)：每次请求前比较 signature（host/*.js mtime），变化则重新 import 并替换。
 *
 * 这样改 host/*.js 后无需重启 Harness（下一次请求自动生效），便于联调。
 */
export function createRouter(ctx) {
  const wss = new WebSocketServer({ noServer: true })
  let scope = emptyScope()
  let reloader
  let signatureFn
  let loadedSignature
  let failedSignature
  let reloading

  function emptyScope() {
    return { methods: new Map(), streams: new Map(), sockets: [], assets: [], disposers: [] }
  }

  /** 新一代模块的注册器（模块通过 register(registrar, env) 使用）。 */
  function createScope() {
    const next = emptyScope()
    const registrar = {
      ctx,
      /** 注册一个 JSON RPC 方法：fn(body, { req, res, signal }) -> value */
      method(name, fn) {
        if (next.methods.has(name)) throw new Error(`duplicate api method ${name}`)
        next.methods.set(name, fn)
      },
      /** 注册一个 SSE 方法：fn(body, { req, res, signal, send, close }) */
      stream(name, fn) {
        if (next.streams.has(name)) throw new Error(`duplicate api stream ${name}`)
        next.streams.set(name, fn)
      },
      /** 注册静态资产：resolver(rawPath) -> { path, type } | undefined */
      asset(prefix, resolver) {
        next.assets.push({ prefix, resolver })
      },
      /** 注册 WebSocket 通道（客户端连 /ide-code/ws?channel=<name>）：handler(connection, url, req) -> cleanup */
      ws(channel, handler) {
        if (next.sockets.some((item) => item.channel === channel)) throw new Error(`duplicate ws channel ${channel}`)
        next.sockets.push({ channel, handler })
      },
      /** 注册本代作用域的清理（重载/卸载时执行）。 */
      onDispose(fn) {
        next.disposers.push(fn)
      },
      /** 测试用：直接访问本代方法表。 */
      peek(name) {
        return next.methods.get(name) ?? next.streams.get(name)
      },
    }
    return { scope: next, registrar }
  }

  /** 安装新一代 scope：切换后执行上一代清理。 */
  function installScope(next) {
    const previous = scope
    scope = next
    for (const dispose of previous.disposers.splice(0)) {
      try {
        dispose()
      } catch (error) {
        console.error('[ide-code] scope dispose failed', error)
      }
    }
  }

  async function ensureFresh() {
    if (reloader === undefined) return
    const signature = typeof signatureFn === 'function' ? signatureFn() : ''
    if (loadedSignature === signature || failedSignature === signature) return
    if (reloading !== undefined) {
      await reloading
      return
    }
    reloading = (async () => {
      try {
        await reloader()
        loadedSignature = signature
        failedSignature = undefined
      } catch (error) {
        failedSignature = signature
        console.error('[ide-code] host 模块加载失败', error)
        if (scope.methods.size === 0) throw new ApiError('module-load-failed', `host 模块加载失败：${error instanceof Error ? error.message : String(error)}`, 500)
      } finally {
        reloading = undefined
      }
    })()
    await reloading
  }

  const router = {
    ctx,
    createScope,
    installScope,
    setReloader(load, signature) {
      reloader = load
      signatureFn = signature
    },
    /** 测试钩子：直接调用一个 JSON 方法（跳过 HTTP 鉴权）。 */
    async __dispatch(name, body = {}) {
      await ensureFresh()
      const fn = scope.methods.get(name)
      if (fn === undefined) throw new ApiError('not-found', `未知的接口方法：${name}`, 404)
      return await fn(body, {})
    },
    /** 测试钩子：当前已注册的方法/通道/资产数量。 */
    __stats() {
      return { methods: scope.methods.size, streams: scope.streams.size, sockets: scope.sockets.length, assets: scope.assets.length }
    },
    /** 把全部路由挂到 webServer 生命周期上。 */
    mount() {
      ctx.on('webserver/request', async (req, res, next) => {
        if (process.env.IDE_CODE_DEBUG === '1' && req.url?.startsWith('/ide-code/')) {
          hostLog('req', req.method, loggedUrl(req.url), 'host=', req.headers.host, 'origin=', req.headers.origin, 'sfs=', req.headers['sec-fetch-site'], 'cookie=', req.headers.cookie === undefined ? 'no' : 'yes')
        }
        await next()
      })
      ctx.effect(() => ctx.webServer.register({
        kind: 'prefix',
        path: '/ide-code/api',
        handler: guarded('api', async (req, res) => {
          if (!authorize(req, res, ctx.connection)) return
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: { code: 'method', message: '此接口只接受 POST 请求' } })
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          const controller = new AbortController()
          req.once('aborted', () => controller.abort())
          // 流式响应（终端 SSE / open.watch）里客户端断开只有 res 的 'close'，req 的 'aborted'
          // 只在请求体还没读完时触发；只听 'aborted' 会让 SSE 订阅与目录 watcher 永久泄漏。
          res.once('close', () => controller.abort())
          try {
            /* 解码失败要给插件的 400 JSON 契约，不能抛在 try 外落到宿主默认错误处理。 */
            const name = decodeUriPath(url.pathname.slice('/ide-code/api/'.length))
            await ensureFresh()
            const body = await readBody(req, name === 'fs.upload' ? UPLOAD_BODY_LIMIT : undefined)
            const streamHandler = scope.streams.get(name)
            if (streamHandler !== undefined) {
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-store',
                'x-accel-buffering': 'no',
              })
              await streamHandler(body, {
                req,
                res,
                signal: controller.signal,
                send(event) {
                  if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`)
                },
                close() {
                  if (!res.writableEnded) res.end()
                },
              })
              if (!res.writableEnded) res.end()
              return
            }
            const fn = scope.methods.get(name)
            if (fn === undefined) throw new ApiError('not-found', `未知的接口方法：${name}`, 404)
            const value = await fn(body, { req, res, signal: controller.signal })
            send(res, 200, { ok: true, value: value ?? null })
          } catch (error) {
            sendError(res, error)
          }
        }),
      }), 'dsh-ide-code: api')

      ctx.effect(() => ctx.webServer.register({
        kind: 'prefix',
        path: '/ide-code/asset',
        handler: guarded('asset', async (req, res) => {
          if (!authorize(req, res, ctx.connection)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { ok: false, error: { code: 'method', message: '此接口只接受 GET 请求' } })
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          try {
            const rest = decodeUriPath(url.pathname.slice('/ide-code/asset/'.length))
            await ensureFresh()
            for (const { prefix, resolver } of scope.assets) {
              if (!rest.startsWith(`${prefix}/`)) continue
              const raw = rest.slice(prefix.length + 1)
              const found = await resolver(raw, url)
              if (found === undefined) throw new ApiError('not-found', '静态资源不存在', 404)
              const info = await stat(found.path)
              if (!info.isFile()) throw new ApiError('not-found', '静态资源不存在', 404)
              /* Monaco 主包 3.6MB：没有校验器时，每次刷新 IDE 都无条件 200 全量重传。
                 用 mtime+size 做 ETag（内容变了 mtime 必变），刷新走 304，只回几十字节。 */
              const etag = `"${Math.trunc(info.mtimeMs)}-${info.size}"`
              const validators = {
                etag,
                'last-modified': info.mtime.toUTCString(),
                'cache-control': found.cache ?? 'no-cache',
              }
              const ifNoneMatch = req.headers['if-none-match']
              const matchesEtag = typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag)
              if (matchesEtag) {
                res.writeHead(304, validators)
                res.end()
                return
              }
              res.writeHead(200, {
                ...validators,
                'content-type': found.type,
                'content-length': String(info.size),
                'x-content-type-options': 'nosniff',
              })
              if (req.method === 'HEAD') {
                res.end()
                return
              }
              await new Promise((resolvePipe, rejectPipe) => {
                const stream = createReadStream(found.path)
                stream.on('error', rejectPipe)
                stream.on('end', resolvePipe)
                /* 客户端中途取消（切页面/中断大资源下载）时 res 只发 close：不挂这个监听，
                   ReadStream 停在 paused 状态、fd 留到进程退出，Promise 也永远不 settle。 */
                res.once('close', () => {
                  if (!res.writableFinished) stream.destroy()
                  resolvePipe()
                })
                stream.pipe(res)
              })
              return
            }
            throw new ApiError('not-found', '静态资源不存在', 404)
          } catch (error) {
            sendError(res, error)
          }
        }),
      }), 'dsh-ide-code: assets')

      ctx.effect(() => ctx.webServer.registerUpgrade({
        path: '/ide-code/ws',
        handler: async (req, socket, head) => {
          if (rejectionOf(ctx.connection, req) !== undefined || !localRequestAllowed(req)) {
            socket.destroy()
            return
          }
          /* 模块首次加载失败时 ensureFresh 会抛；upgrade 无 try/catch 会留下挂起的 socket + unhandled rejection */
          try {
            await ensureFresh()
          } catch {
            socket.destroy()
            return
          }
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          const channel = url.searchParams.get('channel')
          const route = scope.sockets.find((item) => item.channel === channel)
          if (route === undefined) {
            socket.destroy()
            return
          }
          wss.handleUpgrade(req, socket, head, (connection) => {
            let cleanup
            try {
              cleanup = route.handler(connection, url, req)
            } catch (error) {
              try {
                connection.close(1011, String(error instanceof Error ? error.message : error))
              } catch {
                /* ignore */
              }
              return
            }
            if (typeof cleanup === 'function') connection.once('close', () => {
              try {
                cleanup()
              } catch {
                /* ignore */
              }
            })
          })
        },
      }), 'dsh-ide-code: websocket')

      ctx.effect(() => () => {
        for (const dispose of scope.disposers.splice(0)) {
          try {
            dispose()
          } catch {
            /* ignore */
          }
        }
        wss.close()
      }, 'dsh-ide-code: teardown')
    },
  }
  return router
}

/** 统一 WS 文本消息协议：JSON 对象。 */
export function wsJson(connection, value) {
  if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(value))
}

/** 解析 WS 文本消息，非法时返回 undefined。 */
export function parseWsJson(raw) {
  try {
    const value = JSON.parse(raw.toString())
    return value !== null && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

/** 常用 MIME 表。 */
export function mimeOf(path) {
  const ext = extname(path).toLowerCase()
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8'
  if (ext === '.css') return 'text/css; charset=utf-8'
  if (ext === '.json' || ext === '.map') return 'application/json; charset=utf-8'
  if (ext === '.ttf') return 'font/ttf'
  /* woff 与 woff2 是两种封装：旧 woff 标成 woff2 会被浏览器按 woff2 解析失败后回退。 */
  if (ext === '.woff') return 'font/woff'
  if (ext === '.woff2') return 'font/woff2'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.avif') return 'image/avif'
  if (ext === '.ico') return 'image/x-icon'
  if (ext === '.bmp') return 'image/bmp'
  if (ext === '.pdf') return 'application/pdf'
  return 'application/octet-stream'
}
