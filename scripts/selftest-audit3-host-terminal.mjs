#!/usr/bin/env node
/**
 * audit3 host/terminal.js 3 项红-绿自检：router stub + 假 terminal manager / projects.ensure 桩，
 * 直接执行真实 handler 源码（不依赖浏览器、不启动服务）。
 *
 * 用法：node scripts/selftest-audit3-host-terminal.mjs
 */
import { EventEmitter } from 'node:events'
import { normalize, resolve as resolvePath } from 'node:path'

import { register } from '../host/terminal.js'

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const rootKey = (value) => resolvePath(normalize(value))
const ROOT_A = rootKey('/tmp/dsh-audit3-host-term/CaseRoot')
const ROOT_B = rootKey('/tmp/dsh-audit3-host-term/OtherRoot')
const ROOT_UNKNOWN = rootKey('/tmp/dsh-audit3-host-term/UnknownRoot')
const ROOTS = new Map([
  [ROOT_A.toLowerCase(), ROOT_A],
  [ROOT_B.toLowerCase(), ROOT_B],
])
/** 模拟 Windows/macOS 大小写不敏感 + 斜杠/尾斜杠归一化后的项目白名单。 */
const projects = {
  ensure(root) {
    if (typeof root !== 'string' || root === '') throw Object.assign(new Error('project-not-open'), { status: 403 })
    const key = resolvePath(normalize(root.replace(/\\/g, '/'))).toLowerCase()
    const canonical = ROOTS.get(key)
    if (canonical === undefined) throw Object.assign(new Error('project-not-open'), { status: 403 })
    return { root: canonical, name: canonical.split('/').pop(), isGit: false }
  },
}

function createHarness({ done = new Promise(() => {}), terminate = () => Promise.resolve() } = {}) {
  const handles = []
  const subprocess = {
    terminalEnvironment: async () => ({ defaultShell: '/bin/zsh' }),
    spawnTerminal: async () => {
      const handle = {
        pid: 4000 + handles.length,
        output: new EventEmitter(),
        done,
        writes: [],
        resizes: [],
        terminateCalls: 0,
        write(data) { this.writes.push(data) },
        resize(cols, rows) { this.resizes.push([cols, rows]) },
        terminate() {
          this.terminateCalls += 1
          return terminate(this)
        },
      }
      handles.push(handle)
      return handle
    },
  }
  const methods = new Map()
  const streams = new Map()
  const wsHandlers = new Map()
  const middlewares = []
  const router = {
    method(name, fn) { methods.set(name, fn) },
    stream(name, fn) { streams.set(name, fn) },
    ws(name, fn) { wsHandlers.set(name, fn) },
    onDispose() {},
  }
  const env = {
    projects,
    ctx: {
      get(name) { return name === 'subprocess' ? subprocess : undefined },
      on(event, fn) {
        if (event === 'webserver/request') middlewares.push(fn)
        return () => {}
      },
      webServer: {},
    },
  }
  const store = globalThis.__ideTerminalStore
  if (store !== undefined && store !== null) {
    store.groups?.clear()
    store.sessions?.clear()
    store.pending?.clear()
  }
  register(router, env)
  return { methods, streams, wsHandlers, middlewares, handles }
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

/* ── 1. terminal.create 构造失败路径：terminate() rejected promise 必须被捕获 ── */
async function testCreateTerminateRejection() {
  const unhandled = []
  const onUnhandled = (error) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  try {
    const h = createHarness({ done: null, terminate: () => Promise.reject(new Error('terminate-boom')) })
    let caught
    try {
      await h.methods.get('terminal.create')({ root: ROOT_A })
    } catch (error) {
      caught = error
    }
    await tick(40)
    check('1. create catch 捕获 handle.terminate() 的 rejected promise（无 unhandledRejection）',
      caught?.code === 'terminal-spawn-failed' && unhandled.length === 0 && h.handles[0]?.terminateCalls === 1,
      `caught=${caught?.code ?? caught}, unhandled=[${unhandled.map(String).join('; ')}], terminateCalls=${h.handles[0]?.terminateCalls}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
}

/* ── 2. terminal.close：未知 root / 其他项目 root 返回 404，不杀别的项目同 id 终端 ── */
async function testCloseNoGlobalFallback() {
  const h = createHarness()
  const created = await h.methods.get('terminal.create')({ root: ROOT_A })
  const id = created.id
  let unknownError
  try {
    await h.methods.get('terminal.close')({ root: ROOT_UNKNOWN, id })
  } catch (error) {
    unknownError = error
  }
  let otherProjectError
  try {
    await h.methods.get('terminal.close')({ root: ROOT_B, id })
  } catch (error) {
    otherProjectError = error
  }
  const listed = await h.methods.get('terminal.list')({ root: ROOT_A })
  check('2. close 未知 root / 其他项目同 id 返回 404 且不 terminate 他人终端',
    unknownError?.status === 404 && otherProjectError?.status === 404
      && h.handles[0]?.terminateCalls === 0
      && listed.terminals.some((item) => item.id === id),
    `unknown=${unknownError?.status ?? 'resolved'}, other=${otherProjectError?.status ?? 'resolved'}, terminateCalls=${h.handles[0]?.terminateCalls}, listed=${listed.terminals.length}`)
}

/* ── 3. input / resize / SSE 用 projects.ensure 归一化后的 root 查会话 ── */
async function testNormalizedRootLookup() {
  const h = createHarness()
  const created = await h.methods.get('terminal.create')({ root: ROOT_A })
  const id = created.id
  const variantRoot = `${ROOT_A.toLowerCase()}/`

  const inputResult = await h.methods.get('terminal.input')({ root: variantRoot, id, data: 'echo ok\r' }).catch((error) => ({ error }))
  check('3a. input 用归一化 root 找到同一会话',
    inputResult.ok === true && inputResult.error === undefined && h.handles[0]?.writes.includes('echo ok\r'),
    `result=${JSON.stringify(inputResult)}, writes=${JSON.stringify(h.handles[0]?.writes)}`)

  const resizeResult = await h.methods.get('terminal.resize')({ root: variantRoot, id, cols: 90, rows: 30 }).catch((error) => ({ error }))
  check('3b. resize 用归一化 root 找到同一会话',
    resizeResult.ok === true && resizeResult.error === undefined && h.handles[0]?.resizes.some(([c, r]) => c === 90 && r === 30),
    `result=${JSON.stringify(resizeResult)}, resizes=${JSON.stringify(h.handles[0]?.resizes)}`)

  const streamFrames = []
  const controller = new AbortController()
  const streamPending = h.streams.get('terminal.stream')(
    { root: variantRoot, id },
    { send: (frame) => streamFrames.push(frame), close: () => {}, signal: controller.signal },
  ).catch((error) => ({ error }))
  controller.abort()
  const streamResult = await streamPending
  check('3c. router.stream SSE 用归一化 root 找到同一会话',
    streamResult?.error === undefined && streamFrames.some((frame) => frame?.type === 'ready' && frame.id === id),
    `frames=${JSON.stringify(streamFrames)}, error=${streamResult?.error ?? 'none'}`)

  const { ticket } = await h.methods.get('terminal.wsTicket')({ root: ROOT_A, id })
  const middleware = h.middlewares[0]
  const sseFrames = []
  const res = new EventEmitter()
  Object.assign(res, {
    writableLength: 0,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    writeHead() {},
    write(frame) { sseFrames.push(String(frame)); return true },
    end() { this.writableEnded = true; this.emit('close') },
    destroy() { this.destroyed = true; this.emit('close') },
  })
  const url = `/ide-code/terminal-stream?ticket=${encodeURIComponent(ticket)}&root=${encodeURIComponent(variantRoot)}&id=${encodeURIComponent(id)}`
  const pending = middleware({ method: 'GET', url, headers: {} }, res, async () => {})
  await tick(15)
  res.emit('close')
  await pending
  check('3d. /ide-code/terminal-stream 原始 SSE 用归一化 root 找到同一会话',
    sseFrames.some((frame) => frame.includes(`"type":"ready"`) && frame.includes(id)),
    `frames=${JSON.stringify(sseFrames)}`)

  /* 票据单次使用 + 绑定 root/id：复用同一张票、或拿 A 的票连 B 的终端都必须被拒。 */
  const openSse = async (targetUrl) => {
    const frames = []
    const res2 = new EventEmitter()
    Object.assign(res2, {
      writableLength: 0,
      writableEnded: false,
      destroyed: false,
      setHeader() {},
      writeHead() {},
      write(frame) { frames.push(String(frame)); return true },
      end() { this.writableEnded = true; this.emit('close') },
      destroy() { this.destroyed = true; this.emit('close') },
    })
    const pending2 = middleware({ method: 'GET', url: targetUrl, headers: {} }, res2, async () => {})
    await tick(15)
    res2.emit('close')
    await pending2
    return frames
  }
  const reused = await openSse(url)
  check('3e. 同一票据不可复用', reused.length === 0, `frames=${JSON.stringify(reused)}`)
  const { ticket: otherTicket } = await h.methods.get('terminal.wsTicket')({ root: ROOT_A, id })
  const wrongRoot = await openSse(`/ide-code/terminal-stream?ticket=${encodeURIComponent(otherTicket)}&root=${encodeURIComponent(ROOT_B)}&id=${encodeURIComponent(id)}`)
  check('3f. 票据绑定 root：换 root 被拒', wrongRoot.length === 0, `frames=${JSON.stringify(wrongRoot)}`)
}

/* ── 0. ROOTS 白名单键与 projects.ensure() 归一化口径一致 ── */
function testRootsKeyConsistency() {
  const roots = [ROOT_A, ROOT_B]
  const consistent = roots.every((root) => {
    const key = resolvePath(normalize(root)).toLowerCase()
    return ROOTS.get(key) === root && projects.ensure(root).root === root
  })
  check('0. ROOTS 键与 projects.ensure() 的 resolvePath(normalize(...)) 归一化一致',
    consistent,
    `keys=${[...ROOTS.keys()].join(', ')}, roots=${roots.join(', ')}`)
}

/* ── 4. WS 用大小写/尾斜杠变体 root 仍能 attach，未知 root 仍返回 not-found ── */
async function testWsNormalizedRootLookup() {
  const h = createHarness()
  const created = await h.methods.get('terminal.create')({ root: ROOT_A })
  const id = created.id
  const variantRoot = `${ROOT_A.toLowerCase()}/`
  const wsHandler = h.wsHandlers.get('terminal')
  const connectWs = (root) => {
    const frames = []
    const connection = {
      readyState: 1,
      bufferedAmount: 0,
      send(raw) { frames.push(JSON.parse(String(raw))) },
      close(code, reason) { this.readyState = 3; this.closeReason = [code, reason] },
      ping() {},
      on() {},
      once() {},
    }
    const url = new URL(`/ide-code/ws?channel=terminal&root=${encodeURIComponent(root)}&id=${encodeURIComponent(id)}`, 'http://dsh.local')
    const detach = wsHandler(connection, url)
    return { frames, connection, detach }
  }

  const variant = connectWs(variantRoot)
  check('4a. router.ws 用大小写/尾斜杠变体 root attach 同一会话',
    variant.frames.some((frame) => frame?.type === 'hello' && frame.id === id)
      && !variant.frames.some((frame) => frame?.type === 'error')
      && variant.connection.readyState === 1
      && typeof variant.detach === 'function',
    `frames=${JSON.stringify(variant.frames)}, closeReason=${JSON.stringify(variant.connection.closeReason)}`)
  variant.detach?.()

  const unknown = connectWs(ROOT_UNKNOWN)
  check('4b. router.ws 未知 root 仍返回 not-found 并关闭连接',
    unknown.frames.some((frame) => frame?.type === 'error' && frame.message === '终端不存在或已关闭')
      && unknown.connection.closeReason?.[0] === 1011,
    `frames=${JSON.stringify(unknown.frames)}, closeReason=${JSON.stringify(unknown.connection.closeReason)}`)
}

testRootsKeyConsistency()
await testCreateTerminateRejection()
await testCloseNoGlobalFallback()
await testNormalizedRootLookup()
await testWsNormalizedRootLookup()
console.log(`\n通过 ${passed}，失败 ${failed}`)
process.exitCode = failed === 0 ? 0 : 1
