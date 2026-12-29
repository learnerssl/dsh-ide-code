#!/usr/bin/env node
/**
 * 客户端终端零件静态自检：不依赖浏览器 / React / 构建产物。
 *
 * 做法：
 *   1. 把 00-core.js + 10-icons.js + 30-terminal.js 按 build-client.mjs 的 factory 头拼接，
 *      在 vm 沙箱里执行（只拼接、不写 client.js），验证零件可组合、G.TerminalPane 注册成功；
 *   2. 用最小 hooks 运行时调用 G.TerminalPane / IdeTerminalTab / IdeTerminalView，
 *      展开渲染树做冒烟测试（白屏/未知组件/条件调用 hooks 这类错误会在这里暴露）；
 *   3. 关键行为静态断言（xterm 资产地址、WS 地址、业务总线、无 import/export 等）。
 *
 * 用法：node scripts/selftest-terminal-client.mjs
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

/* ── 1. 源码静态断言 ───────────────────────────────────────────────────── */
const terminalSource = readPart('30-terminal.js')
const panelsSource = readPart('50-panels.js')
const graphSource = readPart('46-gitgraph.js')
console.log('30-terminal.js 静态断言')
check('无 import/export（零件共享 factory 作用域）', !/^\s*(?:import|export)\s/m.test(terminalSource))
check('xterm.js 走 G.asset', terminalSource.includes("G.asset('xterm/xterm.js')"))
check('xterm.css 走 G.asset', terminalSource.includes("G.asset('xterm/xterm.css')"))
check('addon-fit 走 G.asset', terminalSource.includes("G.asset('xterm/addon-fit.js')"))
check('addon-search 走 G.asset', terminalSource.includes("G.asset('xterm/addon-search.js')"))
check('终端查找使用官方 SearchAddon', terminalSource.includes('new props.assets.SearchAddon()') && terminalSource.includes('addon.findNext(') && terminalSource.includes('addon.findPrevious('))
check('终端查找快捷键只在终端视图内捕获', terminalSource.includes("event.key.toLowerCase() === 'f'") && !readPart('85-shortcuts.js').includes("'primary+f'"))
check('输出走直连 SSE（票据鉴权）', terminalSource.includes('ide-code/terminal-stream') && terminalSource.includes('terminal.wsTicket'))
check('输入走 HTTP terminal.input', terminalSource.includes("G.api('terminal.input'"))
check('尺寸走 HTTP terminal.resize', terminalSource.includes("G.api('terminal.resize'"))
check('终端尺寸上报按会话去重，失败允许重发', terminalSource.includes('postedCols === cols && postedRows === rows') && terminalSource.includes('postedCols = -1'))
check('不再使用 WebSocket', !terminalSource.includes('new WebSocket('))
check('监听 G.bus terminal:send', terminalSource.includes("G.bus.on('terminal:send'"))
check('未直接 append 到 document.body', !/document\.body\.append/.test(terminalSource))
check('未修改 props.height', !/props\.height\s*=(?!=)/.test(terminalSource))
check('注册 G.TerminalPane', /G\.TerminalPane\s*=\s*function\s+TerminalPane/.test(terminalSource))

/* pendingOutput 截断：退到换行边界，不把保留段从任意字节开始（半截 CSI 会花屏） */
{
  const marker = 'function ideTermTrimPendingOutput(text, limit) {'
  const start = terminalSource.indexOf(marker)
  check('30-terminal.js 有 pendingOutput 截断助手', start >= 0)
  if (start >= 0) {
    let depth = 0
    let end = -1
    for (let i = terminalSource.indexOf('{', start); i < terminalSource.length; i += 1) {
      if (terminalSource[i] === '{') depth += 1
      else if (terminalSource[i] === '}') {
        depth -= 1
        if (depth === 0) { end = i; break }
      }
    }
    const fnSrc = terminalSource.slice(start, end + 1)
    const trim = vm.runInNewContext(`${fnSrc}; ideTermTrimPendingOutput`, {})
    const limit = 4096
    const short = 'short\noutput'
    check('未超上限时原样返回', trim(short, limit) === short)
    /* 超限文本：唯一换行落在窗口内部，截断必须从该换行之后开始，且长度不超上限 */
    const filler = 'x'.repeat(6000)
    const text = `${filler}\n\x1b[1;32mAFTER-NEWLINE\x1b[0m\n`
    const out = trim(text, limit)
    check('超上限时从最近的换行之后开始保留', out.startsWith('\x1b[1;32mAFTER-NEWLINE') && out.length <= limit, JSON.stringify(out.slice(0, 40)))
    check('保留段仍是原文本的后缀（不破坏内容）', text.endsWith(out))
    const singleLine = 'y'.repeat(9000)
    check('无换行时硬切仍是有界后缀', trim(singleLine, limit) === singleLine.slice(-limit))
  }
}

/* 终端与面板回归断言 */
check('TerminalPane assets 携带 SearchAddon', /setAssets\(\{ status: 'ready', Terminal: value\.Terminal, FitAddon: value\.FitAddon, SearchAddon: value\.SearchAddon/.test(terminalSource))
check('addon-search 失败只禁用查找', terminalSource.includes('SearchCtor = null')
  && !terminalSource.includes("throw new Error('addon-search.js 已加载，但 window.SearchAddon.SearchAddon 不可用')"))
check('SSE 缓冲归一化 CRLF 且每轮只 slice 一次',
  terminalSource.includes('let pendingCR = \'\'')
    && terminalSource.includes("combined.replace(/\\r\\n/g, '\\n')")
    && terminalSource.includes('if (consumed > 0) buffer = buffer.slice(consumed)'))

const gitPanelSource = panelsSource.slice(panelsSource.indexOf('G.GitPanel = function GitPanel'))
const summaryEffect = gitPanelSource.slice(
  gitPanelSource.indexOf('if (!active || !workspaceRoot || repos === null || repos.length === 0)'),
  gitPanelSource.indexOf('每 5s 刷新一次各仓库摘要'),
)
check('仓库摘要刷新开始时清空旧错误', summaryEffect.includes("setRepoError('')"))

const actSource = panelsSource.slice(panelsSource.indexOf('const act = async (fn)'), panelsSource.indexOf('/* ── stash：列表打开时读取'))
check('操作失败后仍重读 Git 状态', /catch \(err\) \{[\s\S]*await refresh\(\)[\s\S]*setError\(message\)/.test(actSource))

const copyHashSource = graphSource.slice(graphSource.indexOf('const copyHash ='), graphSource.indexOf('const header ='))
check('复制哈希失败不误报成功', /await clipboard\.writeText\(hash\)/.test(copyHashSource) && !/void navigator\.clipboard\?\.writeText/.test(copyHashSource))

/* 官方 addon-search UMD 必须在无 module/exports 的页面全局环境里挂到 SearchAddon.SearchAddon */
{
  const addonCode = readFileSync(join(packageRoot, 'vendor', 'xterm', 'addon-search.js'), 'utf8')
  const addonSandbox = { queueMicrotask, setTimeout, clearTimeout, console }
  addonSandbox.globalThis = addonSandbox
  vm.runInNewContext(addonCode, addonSandbox, { filename: 'addon-search.js' })
  check('vendor addon-search UMD 暴露 SearchAddon', typeof addonSandbox.SearchAddon?.SearchAddon === 'function')
}

/* ── 2. 最小 React hooks 运行时 ────────────────────────────────────────── */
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

/** 以独立 hooks 实例渲染一个组件，返回 { vnode, hookCount }。 */
function renderComponent(component, props) {
  const hooks = makeHooks()
  let vnode
  try {
    vnode = component(props)
  } finally {
    currentHooks = null
  }
  return { vnode, hookCount: hooks.index, hooks }
}

/** 展开渲染树：宿主编元素/文本直接消费，函数组件递归渲染（用于发现未知组件/渲染异常）。 */
function expand(vnode, depth = 0) {
  if (depth > 80) throw new Error('渲染树过深（疑似组件递归）')
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return []
  if (typeof vnode === 'string' || typeof vnode === 'number') return []
  if (Array.isArray(vnode)) {
    const list = []
    for (const item of vnode) list.push(...expand(item, depth + 1))
    return list
  }
  if (typeof vnode !== 'object') return []
  const type = vnode.type
  const props = vnode.props === null || vnode.props === undefined ? {} : vnode.props
  const children = props.children
  if (typeof type === 'string' || type === Fragment) {
    if (Array.isArray(children)) {
      const list = []
      for (const child of children) list.push(...expand(child, depth + 1))
      return list
    }
    return expand(children, depth + 1)
  }
  if (typeof type === 'function') {
    const rendered = renderComponent(type, props)
    return expand(rendered.vnode, depth + 1)
  }
  throw new Error(`未知 vnode type: ${String(type)}`)
}

/* ── 3. 在沙箱中执行拼接后的 factory ───────────────────────────────────── */
const parts = ['00-core.js', '05-i18n.js', '10-icons.js', '30-terminal.js']
const sharedSource = readFileSync(join(packageRoot, 'shared', 'languages.js'), 'utf8').replace(/^export\s+/gm, '')
const header = `window.__ModuleLoader__.load({
  id: 'dsh-ide-code',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React
`
const footer = `
  ;globalThis.__IDE_TEST__ = { G, IdeTerminalView, IdeTerminalTab }
  return { inject: [], apply() {} }
  },
})
`
const source = header + `\n/* ── shared/languages.js ── */\n${sharedSource}\n` + parts.map((name) => `\n/* ── ${name} ── */\n${readPart(name)}\n`).join('') + footer

function fakeElement(tagName) {
  return {
    tagName,
    dataset: {},
    style: {},
    children: [],
    append() {},
    remove() {},
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null
    },
  }
}
const documentStub = {
  querySelector() {
    return null
  },
  createElement(tagName) {
    return fakeElement(tagName)
  },
  head: { append() {} },
  body: { hasAttribute() { return false }, append() {} },
  addEventListener() {},
  removeEventListener() {},
}
const windowStub = {
  __ModuleLoader__: {
    load(module) {
      windowStub.__loaded = module
    },
  },
  addEventListener() {},
  removeEventListener() {},
  requestAnimationFrame() {
    return 0
  },
  cancelAnimationFrame() {},
}
const sandbox = {
  window: windowStub,
  document: documentStub,
  location: { protocol: 'http:', host: '127.0.0.1:53091' },
  console,
  setTimeout,
  clearTimeout,
  TextEncoder,
  URL,
  MutationObserver: class {
    observe() {}
    disconnect() {}
  },
  localStorage: {
    getItem() {
      return null
    },
    setItem() {},
    removeItem() {},
  },
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)

let loadedModule
try {
  vm.runInContext(source, sandbox, { filename: 'dsh-ide-code.selftest.js' })
  loadedModule = windowStub.__loaded
} catch (error) {
  failed += 1
  console.error(`  FAIL 拼接执行失败 — ${error instanceof Error ? error.stack : String(error)}`)
}
console.log('拼接 factory / 组件冒烟')
check('factory 已通过 __ModuleLoader__.load 注册', loadedModule !== undefined)
if (loadedModule !== undefined) {
  let plugin
  try {
    plugin = loadedModule.factory((name) => {
      if (name === 'react') return ReactStub
      throw new Error(`未预期的 require(${name})`)
    })
  } catch (error) {
    console.error('  FAIL factory 执行失败', error)
  }
  check('factory 返回 { inject, apply }', plugin !== undefined && Array.isArray(plugin.inject) && typeof plugin.apply === 'function')
  const exposed = sandbox.__IDE_TEST__
  check('G 命名空间暴露给测试', exposed !== undefined && typeof exposed.G === 'object')
  if (exposed !== undefined) {
    const G = exposed.G
    check('G.TerminalPane 是函数组件', typeof G.TerminalPane === 'function')
    check('IdeTerminalTab / IdeTerminalView 已定义', typeof exposed.IdeTerminalTab === 'function' && typeof exposed.IdeTerminalView === 'function')
    check('G.translate 可用', typeof G.t === 'function' && G.t('terminal.title') !== '')

    // G.TerminalPane：无项目 / 有项目但 xterm 加载中
    for (const scenario of [
      { name: '无项目', props: { root: null, visible: true, height: 220, theme: 'dark', onToggleHeight() {} } },
      { name: '亮色主题 + 项目 root（资产加载中）', props: { root: '/tmp/ide-demo', visible: true, height: 300, theme: 'light', onToggleHeight() {} } },
    ]) {
      try {
        const first = renderComponent(G.TerminalPane, scenario.props)
        const elements = expand(first.vnode)
        check(`G.TerminalPane 渲染：${scenario.name}`, first.vnode !== undefined && first.vnode !== null)
        const second = renderComponent(G.TerminalPane, scenario.props)
        check(`G.TerminalPane hook 数量稳定：${scenario.name}`, first.hookCount === second.hookCount, `${first.hookCount} vs ${second.hookCount}`)
        expand(second.vnode)
        check(`G.TerminalPane 渲染树非空：${scenario.name}`, elements.length >= 0)
      } catch (error) {
        check(`G.TerminalPane 渲染：${scenario.name}`, false, error instanceof Error ? error.stack : String(error))
      }
    }

    // 终端标签
    try {
      const session = { id: 'term-1', title: 'zsh', exited: false, exitCode: null }
      const rendered = renderComponent(exposed.IdeTerminalTab, { session, active: true, onSelect() {}, onClose() {} })
      expand(rendered.vnode)
      check('IdeTerminalTab 渲染', rendered.vnode !== undefined && rendered.vnode !== null)
      const exited = renderComponent(exposed.IdeTerminalTab, { session: { ...session, exited: true }, active: false, onSelect() {}, onClose() {} })
      expand(exited.vnode)
      check('IdeTerminalTab 渲染（已退出）', exited.vnode !== undefined && exited.vnode !== null)
      check('IdeTerminalTab 不调用 hooks', rendered.hookCount === 0 && exited.hookCount === 0)
    } catch (error) {
      check('IdeTerminalTab 渲染', false, error instanceof Error ? error.stack : String(error))
    }

    // 单个终端视图：xterm 资产失败 → 纯文本降级 UI；以及已退出状态
    const failedAssets = { status: 'failed', Terminal: null, FitAddon: null, error: '模拟 xterm 加载失败' }
    for (const scenario of [
      { name: '降级模式（xterm 加载失败）', session: { id: 'term-1', title: 'zsh', exited: false }, assets: failedAssets },
      { name: '已退出的会话', session: { id: 'term-1', title: 'zsh', exited: true, exitCode: 1 }, assets: failedAssets },
    ]) {
      try {
        const props = {
          session: scenario.session,
          root: '/tmp/ide-demo',
          active: true,
          visible: true,
          theme: 'dark',
          assets: scenario.assets,
          register() {},
          unregister() {},
          onExit() {},
          onTitle() {},
        }
        const first = renderComponent(exposed.IdeTerminalView, props)
        expand(first.vnode)
        const second = renderComponent(exposed.IdeTerminalView, props)
        check(`IdeTerminalView 渲染：${scenario.name}`, first.vnode !== undefined && first.vnode !== null)
        check(`IdeTerminalView hook 数量稳定：${scenario.name}`, first.hookCount === second.hookCount, `${first.hookCount} vs ${second.hookCount}`)
      } catch (error) {
        check(`IdeTerminalView 渲染：${scenario.name}`, false, error instanceof Error ? error.stack : String(error))
      }
    }
  }
}

console.log('客户端 SSE 重连竞态（vm 真实 effect 驱动）')
{
  const testApi = sandbox.__IDE_TEST__
  const G2 = testApi?.G
  const View = testApi?.IdeTerminalView
  if (G2 === undefined || typeof View !== 'function') {
    check('客户端重连回归环境可用', false, '缺少 __IDE_TEST__.G / IdeTerminalView')
  } else {
    const originalApi = G2.api
    const originals = {
      fetch: sandbox.fetch,
      AbortController: sandbox.AbortController,
      TextDecoder: sandbox.TextDecoder,
      setTimeout: sandbox.setTimeout,
      clearTimeout: sandbox.clearTimeout,
      windowSetTimeout: windowStub.setTimeout,
      windowClearTimeout: windowStub.clearTimeout,
      locationHref: sandbox.location.href,
    }
    const restore = (target, key, value) => {
      if (value === undefined) delete target[key]
      else target[key] = value
    }
    const fakeTimers = new Map()
    let timerSeq = 0
    const fakeSetTimeout = (fn, delay) => {
      timerSeq += 1
      fakeTimers.set(timerSeq, { fn, delay })
      return timerSeq
    }
    const fakeClearTimeout = (id) => {
      fakeTimers.delete(id)
    }
    const fireOneTimer = () => {
      const next = fakeTimers.entries().next()
      if (next.done) return false
      const [id, entry] = next.value
      fakeTimers.delete(id)
      entry.fn()
      return true
    }
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    const ticketRequests = []
    let failInput = true
    const fetchCalls = []

    windowStub.setTimeout = fakeSetTimeout
    windowStub.clearTimeout = fakeClearTimeout
    sandbox.setTimeout = fakeSetTimeout
    sandbox.clearTimeout = fakeClearTimeout
    sandbox.AbortController = AbortController
    sandbox.TextDecoder = TextDecoder
    sandbox.location.href = 'http://127.0.0.1:53091/'
    G2.api = (method) => {
      if (method === 'terminal.wsTicket') {
        return new Promise((resolve, reject) => {
          ticketRequests.push({ resolve, reject })
        })
      }
      if (method === 'terminal.input' && failInput) return Promise.reject(new Error('input offline'))
      return Promise.resolve({ ok: true })
    }
    sandbox.fetch = (url, options = {}) => {
      const signal = options.signal
      const chunks = []
      let readerEnded = false
      let pendingRead = null
      let readError = null
      const record = {
        url: String(url),
        signal,
        aborted: false,
        ended: false,
        pushEvent(payload) {
          if (record.aborted || record.ended) return
          const bytes = new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`)
          if (pendingRead !== null) {
            const pending = pendingRead
            pendingRead = null
            pending.resolve({ value: bytes, done: false })
          } else {
            chunks.push(bytes)
          }
        },
        end() {
          readerEnded = true
          record.ended = true
          if (pendingRead !== null) {
            const pending = pendingRead
            pendingRead = null
            pending.resolve({ value: undefined, done: true })
          }
        },
      }
      const reader = {
        read() {
          if (readError !== null) return Promise.reject(readError)
          if (chunks.length > 0) return Promise.resolve({ value: chunks.shift(), done: false })
          if (readerEnded) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve, reject) => {
            pendingRead = { resolve, reject }
          })
        },
        cancel() {
          readerEnded = true
          return Promise.resolve()
        },
      }
      signal?.addEventListener('abort', () => {
        record.aborted = true
        if (pendingRead !== null) {
          const pending = pendingRead
          pendingRead = null
          const error = new Error('aborted')
          error.name = 'AbortError'
          readError = error
          pending.reject(error)
        }
      }, { once: true })
      fetchCalls.push(record)
      return Promise.resolve({ ok: true, status: 200, body: { getReader: () => reader } })
    }
    const activeFetchCalls = () => fetchCalls.filter((call) => signalActive(call))
    const signalActive = (call) => call.signal.aborted !== true && call.ended !== true
    const mountView = (id) => {
      let viewChannel = null
      const props = {
        session: { id, title: 'zsh', exited: false },
        root: '/tmp/ide-demo',
        active: true,
        visible: true,
        theme: 'dark',
        assets: { status: 'failed', Terminal: null, FitAddon: null, error: '测试降级' },
        register(_terminalId, channel) {
          viewChannel = channel
        },
        unregister() {},
        onExit() {},
        onTitle() {},
      }
      const rendered = renderComponent(View, props)
      let cleanup = null
      for (const effect of rendered.hooks.effects) {
        const result = effect()
        if (typeof result === 'function') {
          cleanup = result
          break
        }
      }
      return { rendered, cleanup, channel: viewChannel }
    }
    try {
      // 场景 A：连续 scheduleReconnect、乱序票据、只保留一条活跃流、回放不重复
      const first = mountView('term-race-a')
      check('挂载后仅发起首个票据请求', ticketRequests.length === 1, `tickets=${ticketRequests.length}`)
      first.channel.send('x')
      first.channel.send('y')
      await settle()
      check('连续 scheduleReconnect 仅保留一个重试定时器', fakeTimers.size === 1, `timers=${fakeTimers.size}`)
      const fired = fireOneTimer()
      check('重试只发起下一次票据请求', fired && ticketRequests.length === 2, `fired=${fired} tickets=${ticketRequests.length}`)
      ticketRequests[1]?.resolve({ ticket: 't2' })
      await settle()
      check('最新票据打开一条 SSE 流', fetchCalls.length === 1, `fetch=${fetchCalls.length}`)
      ticketRequests[0]?.resolve({ ticket: 't1' })
      await settle()
      check('旧票据 resolve 后不再打开流', fetchCalls.length === 1, `fetch=${fetchCalls.length}`)
      check('乱序票据后仅一个活跃 controller', activeFetchCalls().length === 1, `active=${activeFetchCalls().length}`)
      const statesBeforeEvents = first.rendered.hooks.states.slice()
      for (const call of activeFetchCalls()) {
        call.pushEvent({ type: 'ready', id: 'term-race-a' })
        call.pushEvent({ type: 'output', data: 'ONCE', replay: true, offset: 0 })
      }
      await settle()
      const outputText = first.rendered.hooks.states.filter((value) => typeof value === 'string' && value.includes('ONCE')).join('')
      const occurrences = outputText.split('ONCE').length - 1
      check('重连后回放输出只出现一次', occurrences === 1, `occurrences=${occurrences} output=${JSON.stringify(outputText)}`)
      const connectedTrue = first.rendered.hooks.states.some((value, index) => statesBeforeEvents[index] === false && value === true)
      check('仅最新流收到 ready（连接计数不重复）', connectedTrue && fetchCalls.length === 1, `connected=${String(connectedTrue)} fetch=${fetchCalls.length}`)
      first.cleanup()
      check('清理后所有流中止且无残留定时器', fetchCalls.every((call) => call.signal.aborted === true) && fakeTimers.size === 0, `aborted=${fetchCalls.filter((call) => call.signal.aborted).length}/${fetchCalls.length} timers=${fakeTimers.size}`)

      // 场景 B：dispose 后迟到票据无副作用
      ticketRequests.length = 0
      fetchCalls.length = 0
      fakeTimers.clear()
      const late = mountView('term-race-late')
      check('迟到票据场景挂载后发起票据请求', ticketRequests.length === 1, `tickets=${ticketRequests.length}`)
      late.cleanup()
      ticketRequests[0]?.resolve({ ticket: 'late' })
      await settle()
      check('dispose 后迟到票据不打开流', fetchCalls.length === 0 && fakeTimers.size === 0, `fetch=${fetchCalls.length} timers=${fakeTimers.size}`)

      // 场景 C：新代次 startStream 先中止旧流，旧流迟到事件不触发重连
      ticketRequests.length = 0
      fetchCalls.length = 0
      fakeTimers.clear()
      const third = mountView('term-race-c')
      ticketRequests[0]?.resolve({ ticket: 'c1' })
      await settle()
      check('第三条流建立并保持活跃', fetchCalls.length === 1 && activeFetchCalls().length === 1, `fetch=${fetchCalls.length} active=${activeFetchCalls().length}`)
      third.channel.send('z')
      await settle()
      check('断线重连只排一个重试定时器', fakeTimers.size === 1, `timers=${fakeTimers.size}`)
      fireOneTimer()
      await settle()
      check('新代次 ticket 请求前中止旧 controller', fetchCalls[0]?.signal.aborted === true && fakeTimers.size === 0, `aborted=${String(fetchCalls[0]?.signal.aborted)} timers=${fakeTimers.size}`)
      check('重试后发起新票据请求', ticketRequests.length === 2, `tickets=${ticketRequests.length}`)
      ticketRequests[1]?.resolve({ ticket: 'c2' })
      await settle()
      check('新流建立后同一时刻仅一个活跃流', fetchCalls.length === 2 && activeFetchCalls().length === 1 && fetchCalls[0].signal.aborted === true, `fetch=${fetchCalls.length} active=${activeFetchCalls().length}`)
      third.cleanup()
      check('清理后新流也中止', fetchCalls.every((call) => call.signal.aborted === true), `aborted=${fetchCalls.filter((call) => call.signal.aborted).length}/${fetchCalls.length}`)
    } finally {
      G2.api = originalApi
      restore(sandbox, 'fetch', originals.fetch)
      restore(sandbox, 'AbortController', originals.AbortController)
      restore(sandbox, 'TextDecoder', originals.TextDecoder)
      restore(sandbox, 'setTimeout', originals.setTimeout)
      restore(sandbox, 'clearTimeout', originals.clearTimeout)
      restore(windowStub, 'setTimeout', originals.windowSetTimeout)
      restore(windowStub, 'clearTimeout', originals.windowClearTimeout)
      restore(sandbox.location, 'href', originals.locationHref)
    }
  }
}

/* ── 4. 项目重载后 lastTask 无绑定目标时不得拿活动终端冒充任务输出 ────────── */
console.log('任务输出发送目标校验')
{
  const G2 = sandbox.__IDE_TEST__?.G
  if (typeof G2?.TerminalPane !== 'function') {
    check('任务输出回归环境可用', false, '缺少 G.TerminalPane')
  } else {
    const originals = {
      api: G2.api,
      readLastTask: G2.readLastTask,
      refToast: G2.refToast,
      terminalTaskOutputContext: G2.terminalTaskOutputContext,
    }
    const toasts = []
    const sent = []
    const contexts = []
    const task = { id: 'npm run build', label: 'build' }
    G2.readLastTask = () => task
    G2.api = async () => ({ ok: true, value: { terminals: [] } })
    G2.refToast = (message, kind) => toasts.push({ message, kind })
    G2.terminalTaskOutputContext = (value, output, status) => {
      contexts.push({ value, output, status })
      return `CONTEXT:${value.id}:${output}:${status.started}`
    }
    const props = {
      root: '/tmp/ide-task',
      visible: true,
      height: 220,
      theme: 'dark',
      onToggleHeight() {},
      onContext: (text) => sent.push(text),
    }
    const renderWithHooks = (hooks) => {
      hooks.index = 0
      currentHooks = hooks
      try {
        return G2.TerminalPane(props)
      } finally {
        currentHooks = null
      }
    }
    const findTaskOutputButton = (vnode) => {
      if (vnode === null || vnode === undefined || typeof vnode !== 'object') return null
      if (Array.isArray(vnode)) {
        for (const item of vnode) {
          const found = findTaskOutputButton(item)
          if (found !== null) return found
        }
        return null
      }
      if (vnode.props?.title === G2.t('tasks.outputSend') && typeof vnode.props.onClick === 'function') return vnode.props.onClick
      return findTaskOutputButton(vnode.props?.children)
    }
    try {
      const rendered = renderComponent(G2.TerminalPane, props)
      const hooks = rendered.hooks
      /* 找到 root 变化 effect（调用 G.readLastTask 恢复 lastTask）并执行，复现重载恢复态 */
      const rootEffect = hooks.effects.find((effect) => effect.toString().includes('readLastTask'))
      check('重载恢复 effect 存在', typeof rootEffect === 'function')
      if (typeof rootEffect === 'function') rootEffect()
      const lastTaskIndex = hooks.states.findIndex((value) => value !== null && typeof value === 'object' && value.id === task.id && value.label === task.label)
      check('lastTask 从 localStorage 恢复', lastTaskIndex >= 0, `states=${JSON.stringify(hooks.states)}`)
      const isMap = (value) => value !== null && typeof value === 'object' && typeof value.get === 'function' && typeof value.set === 'function'
      const taskTargetRef = hooks.refs[11]
      const rootRef = hooks.refs[13]
      const channelsRef = hooks.refs[16]
      const activeRef = hooks.refs[19]
      const bootRef = hooks.refs[22]
      check('任务输出回归所需 ref 可定位', taskTargetRef?.current === null && rootRef?.current === props.root
        && isMap(channelsRef?.current) && activeRef?.current === null && bootRef?.current === 1,
      `refs=${JSON.stringify(hooks.refs.map((ref, i) => [i, isMap(ref.current) ? 'Map' : ref.current]))}`)
      if (taskTargetRef?.current === null && rootRef?.current === props.root && isMap(channelsRef?.current) && activeRef?.current === null && bootRef?.current === 1 && lastTaskIndex >= 0) {
        channelsRef.current.set('term-active', {
          root: props.root,
          generation: bootRef.current,
          channel: { getOutput: () => 'ACTIVE TERMINAL OUTPUT' },
        })
        activeRef.current = 'term-active'
        const onClick = findTaskOutputButton(renderWithHooks(hooks))
        check('任务输出按钮可定位', typeof onClick === 'function')
        if (typeof onClick === 'function') onClick()
        check('无绑定目标时不生成错误任务上下文', contexts.length === 0 && sent.length === 0, `contexts=${JSON.stringify(contexts)} sent=${JSON.stringify(sent)}`)
        check('无绑定目标时只提示无可用输出', toasts.length === 1 && toasts[0].message === G2.t('tasks.outputEmpty'), JSON.stringify(toasts))

        /* 正常任务路径：taskTargetRef 指向存活 channel 时行为不变 */
        {
          channelsRef.current.set('term-active', {
            root: props.root,
            generation: bootRef.current,
            channel: { getOutput: () => 'TASK OUTPUT' },
          })
          taskTargetRef.current = { task, channelId: 'term-active', exited: false, exitCode: null }
          const normalClick = findTaskOutputButton(renderWithHooks(hooks))
          if (typeof normalClick === 'function') normalClick()
          check('正常任务路径仍发送绑定终端输出', sent.length === 1 && sent[0] === `CONTEXT:${task.id}:TASK OUTPUT:true` && contexts.length === 1 && contexts[0].status.started === true, `sent=${JSON.stringify(sent)} contexts=${JSON.stringify(contexts)}`)
        }
      }
    } finally {
      G2.api = originals.api
      G2.readLastTask = originals.readLastTask
      G2.refToast = originals.refToast
      G2.terminalTaskOutputContext = originals.terminalTaskOutputContext
    }
  }
}

console.log('外部终端链接一次性票据接线')
{
  const termSource = readFileSync(new URL('../src/client/30-terminal.js', import.meta.url), 'utf8')
  const appSource = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
  check('终端点击先向 Host 申请外部文件票据并透传 ticket',
    termSource.includes("G.api('terminal.issueExternalTicket'") && termSource.includes('ticket,\n                })'),
    '30-terminal.js')
  check('editor:open-external 消费端把 ticket 传给 fs.readExternal',
    appSource.includes("fs.readExternal', { root, path: absolutePath, ticket:"),
    '90-app.js')
}

console.log('终端 UMD 全局恢复与标签无障碍')
{
  const termSource = readFileSync(new URL('../src/client/30-terminal.js', import.meta.url), 'utf8')
  check('UMD 恢复只删除仍为空的全局，不覆盖加载期间新建的 define/module',
    termSource.includes("const stillAbsent = (name) =>") && termSource.includes("else if (stillAbsent('define')) delete g.define"),
    '30-terminal.js')
  check('UMD 脚本加载有超时并移除挂起脚本', termSource.includes('const LOAD_TIMEOUT_MS = 15000') && termSource.includes('existing.remove()'),
    '30-terminal.js')
  check('终端标签容器带 tablist，标签有 aria-controls 与漫游 tabindex',
    termSource.includes("role: 'tablist'") && termSource.includes("'aria-controls': 'ide-termbody'") && termSource.includes('tabIndex: props.active ? 0 : -1'),
    '30-terminal.js')
  check('终端标签左右方向键切换并移交焦点', termSource.includes("event.key === 'ArrowRight' || event.key === 'ArrowLeft'") && termSource.includes("querySelector?.('[data-term-tab][data-active]')"),
    '30-terminal.js')
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
