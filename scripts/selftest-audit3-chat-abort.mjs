#!/usr/bin/env node
/**
 * audit3 回归：客户端在 chat.stream handler 启动前已断开时，不得再调用 llm.stream。
 *
 *   node scripts/selftest-audit3-chat-abort.mjs
 *
 * 红：旧代码仍调用 llm.stream / iterator.next（可能发起付费请求）。
 * 绿：signal 在进入 handler 前已 aborted → 两者调用次数均为 0，
 *     且事件、响应关闭语义与既有「客户端取消」路径一致。
 */
import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const host = await import(pathToFileURL(join(root, 'host/chat.js')).href)

/** 只记录注册回调的 router mock。 */
function mockRouter() {
  const streams = new Map()
  return {
    streams,
    method() {},
    stream(name, fn) {
      if (streams.has(name)) throw new Error(`duplicate ${name}`)
      streams.set(name, fn)
    },
  }
}

/** 最小 SSE 响应 mock：记录 headers/close，忽略写入。 */
function mockResponse() {
  const listeners = new Map()
  return {
    headersSent: false,
    writableEnded: false,
    writeHead() {
      this.headersSent = true
      return this
    },
    flushHeaders() {},
    once(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    removeListener(event, fn) {
      const list = listeners.get(event)
      if (!list) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    end() {
      this.writableEnded = true
    },
  }
}

/** 执行一次 chat.stream；abortBefore=true 表示进入 handler 前 signal 已 aborted。 */
async function run(abortBefore) {
  const counts = { stream: 0, next: 0 }
  const llm = {
    stream() {
      counts.stream += 1
      return (async function* gen() {
        counts.next += 1
        yield { type: 'text-delta', index: 0, text: '不该出现' }
      })()
    },
  }
  const router = mockRouter()
  host.register(router, {
    chatTimeoutMs: 1000,
    ctx: { get: (name) => (name === 'llm' ? llm : undefined) },
  })

  const controller = new AbortController()
  if (abortBefore) controller.abort()
  const res = mockResponse()
  const events = []
  let closed = 0
  await router.streams.get('chat.stream')(
    { messages: [{ role: 'user', content: 'hi' }] },
    {
      req: {},
      res,
      signal: controller.signal,
      send: (event) => events.push(event),
      close: () => {
        closed += 1
        res.end()
      },
    },
  )
  return { counts, events, closed, res }
}

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, pass: true })
    console.log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, pass: false })
    console.log(`FAIL ${name} :: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// 对照组：证明探针确实能观察到 stream/next，避免全零因探针失效而假绿。
const live = await run(false)
check('对照：未取消时 fake llm.stream 被调用且产出 delta', () => {
  assert.equal(live.counts.stream, 1)
  assert.ok(live.counts.next >= 1)
  assert.ok(live.events.some((event) => event.type === 'delta' && event.text === '不该出现'))
  assert.equal(live.closed, 1)
})

// 目标场景：进入 handler 前 signal 已 aborted。
const aborted = await run(true)
check('handler 启动前已断开：llm.stream 调用次数为 0', () => {
  assert.equal(aborted.counts.stream, 0, `llm.stream 被调用 ${aborted.counts.stream} 次`)
})
check('handler 启动前已断开：iterator.next 调用次数为 0', () => {
  assert.equal(aborted.counts.next, 0, `iterator.next 被调用 ${aborted.counts.next} 次`)
})
check('取消事件/清理语义不变：无事件、响应关闭一次', () => {
  assert.deepEqual(aborted.events, [])
  assert.equal(aborted.res.writableEnded, true)
  assert.equal(aborted.closed, 1)
})

const failed = results.filter((item) => !item.pass)
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`)
if (failed.length > 0) process.exitCode = 1
