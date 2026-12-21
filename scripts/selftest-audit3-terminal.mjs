#!/usr/bin/env node
/**
 * audit3 终端 4 个已核实 bug 的红-绿回归自检（vm / 桩，不依赖浏览器）。
 *
 * 复用 selftest-terminal-client.mjs 的做法：拼接 00-core + 10-icons + 30-terminal
 * 在 vm 沙箱里执行，用最小 React hooks 运行时驱动 G.TerminalView 的 effect，
 * 通过 G.api / fetch / register 桩观察真实行为。
 *
 * 用法：node scripts/selftest-audit3-terminal.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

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

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readPart = (name) => readFileSync(join(packageRoot, 'src', 'client', name), 'utf8')

/* ── 最小 React hooks 运行时 ─────────────────────────────────────────── */
let currentHooks = null
function makeHooks() {
  const hooks = { states: [], refs: [], effects: [], index: 0 }
  currentHooks = hooks
  return hooks
}
const Fragment = Symbol('Fragment')
const ReactStub = {
  Fragment,
  createElement(type, props, ...children) {
    const merged = { ...(props === null || props === undefined ? {} : props) }
    if (children.length === 1) merged.children = children[0]
    else if (children.length > 1) merged.children = children
    return { type, props: merged }
  },
  useState(initial) {
    const hooks = currentHooks
    const index = hooks.index
    hooks.index += 1
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial
    return [hooks.states[index], (next) => {
      hooks.states[index] = typeof next === 'function' ? next(hooks.states[index]) : next
    }]
  },
  useRef(initial) {
    const index = currentHooks.index
    currentHooks.index += 1
    if (!(index in currentHooks.refs)) currentHooks.refs[index] = { current: initial }
    return currentHooks.refs[index]
  },
  useEffect(fn) {
    currentHooks.index += 1
    currentHooks.effects.push(fn)
  },
  useLayoutEffect(fn) {
    currentHooks.index += 1
    currentHooks.effects.push(fn)
  },
  useCallback(fn) {
    currentHooks.index += 1
    return fn
  },
  useMemo(fn) {
    currentHooks.index += 1
    return fn()
  },
}
function renderComponent(component, props) {
  const hooks = makeHooks()
  let vnode
  try {
    vnode = component(props)
  } finally {
    currentHooks = null
  }
  return { vnode, hooks, hookCount: hooks.index }
}
function runAllEffects(rendered) {
  for (const effect of rendered.hooks.effects) effect()
}

/* ── 拼接 factory 并在沙箱执行 ────────────────────────────────────────── */
const parts = ['00-core.js', '10-icons.js', '30-terminal.js']
const sharedSource = readFileSync(join(packageRoot, 'shared', 'languages.js'), 'utf8').replace(/^export\s+/gm, '')
const header = `window.__ModuleLoader__.load({
  id: 'dsh-ide-code',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React
`
const footer = `
  ;globalThis.__IDE_TEST__ = { G, IdeTerminalView, ideTermLinkProvider }
  return { inject: [], apply() {} }
  },
})
`
const source = header + `\n/* ── shared/languages.js ── */\n${sharedSource}\n` + parts.map((name) => `\n/* ── ${name} ── */\n${readPart(name)}\n`).join('') + footer

function fakeElement(tagName) {
  return {
    tagName, dataset: {}, style: {}, children: [],
    clientWidth: 90, clientHeight: 28,
    append() {}, remove() {}, setAttribute() {},
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null },
  }
}
const documentStub = {
  activeElement: null,
  querySelector() { return null },
  createElement(tagName) { return fakeElement(tagName) },
  head: { append() {} },
  body: { hasAttribute() { return false }, append() {} },
  addEventListener() {}, removeEventListener() {},
}
const windowStub = {
  __ModuleLoader__: { load(module) { windowStub.__loaded = module } },
  addEventListener() {}, removeEventListener() {},
  requestAnimationFrame() { return 0 },
  cancelAnimationFrame() {},
}
const sandbox = {
  window: windowStub,
  document: documentStub,
  location: { protocol: 'http:', host: '127.0.0.1:53091', href: 'http://127.0.0.1:53091/' },
  console, setTimeout, clearTimeout, setImmediate,
  TextEncoder, TextDecoder, URL, AbortController,
  MutationObserver: class { observe() {} disconnect() {} },
  ResizeObserver: class { observe() {} disconnect() {} },
  localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
try {
  vm.runInContext(source, sandbox, { filename: 'dsh-ide-code.audit3.selftest.js' })
  const loadedModule = windowStub.__loaded
  if (loadedModule !== undefined) loadedModule.factory((name) => {
    if (name === 'react') return ReactStub
    throw new Error(`未预期的 require(${name})`)
  })
} catch (error) {
  failed += 1
  console.error(`  FAIL 拼接执行失败 — ${error instanceof Error ? error.stack : String(error)}`)
}

const exposed = sandbox.__IDE_TEST__
const G = exposed?.G
const View = exposed?.IdeTerminalView

/* ── 通用桩工具 ─────────────────────────────────────────────────────── */
const settle = () => new Promise((resolve) => setImmediate(resolve))

function installFakeTimers() {
  const timers = new Map()
  let seq = 0
  const set = (fn, delay) => { seq += 1; timers.set(seq, { fn, delay }); return seq }
  const clear = (id) => { timers.delete(id) }
  const saved = {
    sSet: sandbox.setTimeout, sClear: sandbox.clearTimeout,
    wSet: windowStub.setTimeout, wClear: windowStub.clearTimeout,
  }
  sandbox.setTimeout = set
  sandbox.clearTimeout = clear
  windowStub.setTimeout = set
  windowStub.clearTimeout = clear
  return {
    timers,
    fireDelay(delay) {
      for (const [id, entry] of timers) {
        if (entry.delay === delay) { timers.delete(id); entry.fn(); return true }
      }
      return false
    },
    restore() {
      sandbox.setTimeout = saved.sSet
      sandbox.clearTimeout = saved.sClear
      windowStub.setTimeout = saved.wSet
      windowStub.clearTimeout = saved.wClear
    },
  }
}

/** 捕获 requestAnimationFrame 回调，等宿主尺寸就绪后再手动触发 tryOpen。 */
function installRaf() {
  const callbacks = []
  const original = windowStub.requestAnimationFrame
  windowStub.requestAnimationFrame = (fn) => {
    callbacks.push(fn)
    return callbacks.length
  }
  return {
    count() { return callbacks.length },
    flushAll() {
      let n = 0
      while (callbacks.length > 0 && n < 20) {
        const cb = callbacks.pop()
        if (typeof cb === 'function') cb()
        n += 1
      }
    },
    restore() { windowStub.requestAnimationFrame = original },
  }
}

/** 可控 SSE fetch：ticket 记录 + 每条流一个 pushEvent 句柄。 */
function installFetch() {
  const records = []
  sandbox.fetch = (url, options = {}) => {
    const signal = options.signal
    const chunks = []
    let ended = false
    let pendingRead = null
    const record = {
      url: String(url), signal, aborted: false, ended: false,
      pushEvent(payload) {
        if (record.aborted || record.ended) return
        const bytes = new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`)
        if (pendingRead !== null) {
          const p = pendingRead; pendingRead = null
          p.resolve({ value: bytes, done: false })
        } else chunks.push(bytes)
      },
      end() {
        ended = true; record.ended = true
        if (pendingRead !== null) {
          const p = pendingRead; pendingRead = null
          p.resolve({ value: undefined, done: true })
        }
      },
    }
    const reader = {
      read() {
        if (chunks.length > 0) return Promise.resolve({ value: chunks.shift(), done: false })
        if (ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve, reject) => { pendingRead = { resolve, reject } })
      },
      cancel() { ended = true; return Promise.resolve() },
    }
    signal?.addEventListener('abort', () => { record.aborted = true }, { once: true })
    records.push(record)
    return Promise.resolve({ ok: true, status: 200, body: { getReader: () => reader } })
  }
  return records
}

function mountView(props) {
  const rendered = renderComponent(View, props)
  runAllEffects(rendered)
  return rendered
}

const readyAssets = { status: 'ready', Terminal: null, FitAddon: null, SearchAddon: null }
const failedAssets = { status: 'failed', Terminal: null, FitAddon: null, error: '测试降级' }

/* ═══════════════ Bug 1：ideTermLinkProvider 0 基行号 ═══════════════════ */
console.log('Bug1: ideTermLinkProvider 的 bufferLineNumber 为 0 基')
{
  if (typeof exposed?.ideTermLinkProvider !== 'function') {
    check('Bug1 测试环境可用', false, 'ideTermLinkProvider 未暴露')
  } else {
    const originalLinksIn = G.ideTermLinksIn
    try {
      const calls = []
      const line = { translateToString: () => 'src/app.js:42' }
      const terminalStub = { buffer: { active: { getLine(i) { calls.push(i); return i === 0 ? line : null } } } }
      G.ideTermLinksIn = () => [{ start: 0, end: 13, path: 'src/app.js', line: 42, column: null }]
      let links
      exposed.ideTermLinkProvider(terminalStub, () => '/proj').provideLinks(0, (value) => { links = value })
      check('Bug1 getLine 使用 0 基（getLine(0) 而非 getLine(-1)）',
        calls.length === 1 && calls[0] === 0, `calls=${JSON.stringify(calls)}`)
      check('Bug1 link range.y 为 1 基（start.y === end.y === 1）',
        Array.isArray(links) && links.length === 1 && links[0].range.start.y === 1 && links[0].range.end.y === 1,
        `links=${JSON.stringify(links)}`)
    } finally {
      G.ideTermLinksIn = originalLinksIn
    }
  }
}

/* ═══════════════ Bug 2：postInput 失败回填 + ready 重发 ════════════════ */
console.log('Bug2: postInput 失败回填父级 pendingInputRef，ready 后 drainPending 重发')
{
  if (typeof View !== 'function') {
    check('Bug2 测试环境可用', false, 'IdeTerminalView 未暴露')
  } else {
    const originalApi = G.api
    const originalFetch = sandbox.fetch
    const timers = installFakeTimers()
    const tickets = []
    let failInput = false
    const failedInputs = []
    let readyDrains = 0
    try {
      G.api = (method) => {
        if (method === 'dev.log') return Promise.resolve({ ok: true })
        if (method === 'terminal.wsTicket') return new Promise((resolve) => { tickets.push({ resolve }) })
        if (method === 'terminal.input') return failInput ? Promise.reject(new Error('input offline')) : Promise.resolve({ ok: true })
        return Promise.resolve({ ok: true })
      }
      // 一次性 ready 流：ticket resolve 后才会打开，保证断言顺序可控。
      sandbox.fetch = () => {
        const bytes = new TextEncoder().encode('data: {"type":"ready"}\n\n')
        let sent = false
        const reader = {
          read() {
            if (!sent) { sent = true; return Promise.resolve({ value: bytes, done: false }) }
            return Promise.resolve({ value: undefined, done: true })
          },
          cancel() { return Promise.resolve() },
        }
        return Promise.resolve({ ok: true, status: 200, body: { getReader: () => reader } })
      }
      let channel = null
      const props = {
        session: { id: 'term-b2', title: 'zsh', exited: false },
        root: '/tmp/ide-b2',
        active: true, visible: true, theme: 'dark',
        assets: failedAssets,
        register(_id, ch) { channel = ch },
        unregister() {}, onExit() {}, onTitle() {},
        onInputFailed: (text, root) => { failedInputs.push({ text, root }) },
        onReady: () => { readyDrains += 1 },
      }
      mountView(props)
      check('Bug2 测试 channel 可定位', channel !== null && typeof channel.send === 'function')

      // 成功项不得回填（不重复发送）
      channel.send('OK-ONE')
      await settle()
      check('Bug2 成功输入不回填队列', failedInputs.length === 0, `failed=${JSON.stringify(failedInputs)}`)

      // 失败项必须回填（含 root）
      failInput = true
      channel.send('LOST-ONE')
      await settle()
      check('Bug2 失败输入回填父级队列（data + root）',
        failedInputs.length === 1 && failedInputs[0].text === 'LOST-ONE' && failedInputs[0].root === '/tmp/ide-b2',
        `failed=${JSON.stringify(failedInputs)}`)

      // ready 后触发父级 drainPending 重发
      tickets[0]?.resolve({ ticket: 'b2' })
      await settle()
      check('Bug2 ready 后触发 drainPending 重发', readyDrains >= 1, `readyDrains=${readyDrains}`)
    } finally {
      G.api = originalApi
      sandbox.fetch = originalFetch
      timers.restore()
    }
  }
}

/* ── xterm stub（供 Bug3 / Bug4 复用） ───────────────────────────────── */
function makeTerminalClass(registry, options = {}) {
  return class TerminalStub {
    constructor() {
      this.cols = 80
      this.rows = 24
      this.options = {}
      this.buffer = { active: { getLine: () => null, length: 0 } }
      this.writes = []
      registry.push(this)
    }
    open() {
      if (options.throwOnOpen) throw new Error('open failed')
    }
    loadAddon() {}
    write(data) { this.writes.push(data) }
    onData(cb) { this._onData = cb }
    onResize(cb) { this._onResize = cb }
    onSelectionChange() { return { dispose() {} } }
    onTitleChange() {}
    registerLinkProvider() {}
    focus() {}
    clear() {}
    reset() {}
    dispose() {}
  }
}
class FitAddonStub { fit() {} }

/* ═══════════════ Bug 3：replay 结束补发当前尺寸 ════════════════════════ */
console.log('Bug3: replay 结束后 sendCurrentSize 补发当前尺寸')
{
  if (typeof View !== 'function') {
    check('Bug3 测试环境可用', false, 'IdeTerminalView 未暴露')
  } else {
    const originalApi = G.api
    const originalFetch = sandbox.fetch
    const timers = installFakeTimers()
    const raf = installRaf()
    const fetchRecords = installFetch()
    const tickets = []
    const terminals = []
    const resizeCalls = []
    try {
      G.api = (method, body) => {
        if (method === 'dev.log') return Promise.resolve({ ok: true })
        if (method === 'terminal.wsTicket') return new Promise((resolve) => { tickets.push({ resolve }) })
        if (method === 'terminal.resize') { resizeCalls.push(body); return Promise.resolve({ ok: true }) }
        return Promise.resolve({ ok: true })
      }
      const assets = { ...readyAssets, Terminal: makeTerminalClass(terminals), FitAddon: FitAddonStub }
      const rendered = mountView({
        session: { id: 'term-b3', title: 'zsh', exited: false },
        root: '/tmp/ide-b3', active: true, visible: true, theme: 'dark',
        assets, register() {}, unregister() {}, onExit() {}, onTitle() {},
      })
      // IdeTerminalView 首两个 hook 来自 G.useT()：useState + useEffect，故 ref 索引整体 +2
      const hostRef = rendered.hooks.refs[2]
      hostRef.current = fakeElement('div')
      raf.flushAll()
      check('Bug3 xterm stub 已创建', terminals.length === 1)
      const term = terminals[0]
      await settle()
      check('Bug3 建连时上报初始尺寸 80x24',
        resizeCalls.some((call) => call.cols === 80 && call.rows === 24),
        `resize=${JSON.stringify(resizeCalls)}`)

      tickets[0]?.resolve({ ticket: 'b3' })
      await settle()
      const stream = fetchRecords[0]
      check('Bug3 SSE 流可定位', stream !== undefined)

      stream.pushEvent({ type: 'output', data: 'REPLAY', replay: true, offset: 0 })
      await settle()
      // replay 期间的 onResize 被丢弃
      term.cols = 100
      term.rows = 30
      term._onResize({ cols: 100, rows: 30 })
      await settle()
      check('Bug3 replay 期间 onResize 被丢弃',
        !resizeCalls.some((call) => call.cols === 100 && call.rows === 30),
        `resize=${JSON.stringify(resizeCalls)}`)

      const fired = timers.fireDelay(600)
      await settle()
      check('Bug3 replay 定时器触发', fired)
      check('Bug3 replay 结束后补发当前尺寸 100x30',
        resizeCalls.some((call) => call.cols === 100 && call.rows === 30),
        `resize=${JSON.stringify(resizeCalls)}`)
    } finally {
      G.api = originalApi
      sandbox.fetch = originalFetch
      raf.restore()
      timers.restore()
    }
  }
}

/* ═══════════════ Bug 4：open 失败切 fallback 时 flush pendingOutput ════ */
console.log('Bug4: xterm open 失败切 fallback 时把 pendingOutput 灌入降级输出')
{
  if (typeof View !== 'function') {
    check('Bug4 测试环境可用', false, 'IdeTerminalView 未暴露')
  } else {
    const originalApi = G.api
    const originalFetch = sandbox.fetch
    const timers = installFakeTimers()
    const raf = installRaf()
    const fetchRecords = installFetch()
    const tickets = []
    const terminals = []
    try {
      G.api = (method) => {
        if (method === 'dev.log') return Promise.resolve({ ok: true })
        if (method === 'terminal.wsTicket') return new Promise((resolve) => { tickets.push({ resolve }) })
        return Promise.resolve({ ok: true })
      }
      const assets = {
        ...readyAssets,
        Terminal: makeTerminalClass(terminals, { throwOnOpen: true }),
        FitAddon: FitAddonStub,
      }
      const rendered = mountView({
        session: { id: 'term-b4', title: 'zsh', exited: false },
        root: '/tmp/ide-b4', active: true, visible: true, theme: 'dark',
        assets, register() {}, unregister() {}, onExit() {}, onTitle() {},
      })
      // 先让输出进入 pendingOutput（xterm 模式但 term 尚未创建）
      tickets[0]?.resolve({ ticket: 'b4' })
      await settle()
      fetchRecords[0].pushEvent({ type: 'output', data: 'PENDING-B4', offset: 0 })
      await settle()
      check('Bug4 pendingOutput 前置条件成立', terminals.length === 0)

      // 触发 tryOpen → open 抛错 → catch 切 fallback
      // IdeTerminalView 首两个 hook 来自 G.useT()：useState + useEffect，故 ref 索引整体 +2
      rendered.hooks.refs[2].current = fakeElement('div')
      raf.flushAll()
      await settle()
      check('Bug4 open 失败已切到 fallback', terminals.length === 1)
      const outputStates = rendered.hooks.states.filter((value) => typeof value === 'string')
      check('Bug4 pendingOutput 灌入降级输出',
        outputStates.some((value) => value.includes('PENDING-B4')),
        `states=${JSON.stringify(outputStates)}`)
    } finally {
      G.api = originalApi
      sandbox.fetch = originalFetch
      raf.restore()
      timers.restore()
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
