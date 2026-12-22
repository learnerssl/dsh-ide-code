#!/usr/bin/env node
/**
 * 终端恢复/任务归属与聊天存储提示的回归测试（读构建产物 client.js）。
 *
 * 用带状态的迷你 React 运行真实组件；仅模拟浏览器 API、终端通道与延迟的 terminal.list。
 * 运行：node scripts/selftest-terminal-chat-audit.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(join(rootDir, 'client.js'), 'utf8')

let passed = 0
const failures = []
const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

/* ── 迷你状态化 React ─────────────────────────────────────────────── */
const FRAGMENT = Symbol('Fragment')
let currentInst = null

function sameDeps(a, b) {
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
  return true
}

function createElement(type, props, ...children) {
  const normalized = { ...(props ?? {}) }
  if (children.length === 1) normalized.children = children[0]
  else if (children.length > 1) normalized.children = children
  return { type, props: normalized }
}

function useState(initial) {
  const inst = currentInst
  const i = inst.index
  inst.index += 1
  if (!(i in inst.hooks)) inst.hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
  const slot = inst.hooks[i]
  return [slot.value, (next) => {
    const value = typeof next === 'function' ? next(slot.value) : next
    if (!Object.is(value, slot.value)) {
      slot.value = value
      inst.dirty = true
    }
  }]
}

function useRef(initial) {
  const inst = currentInst
  const i = inst.index
  inst.index += 1
  if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
  return inst.hooks[i]
}

function useMemo(factory, deps) {
  const inst = currentInst
  const i = inst.index
  inst.index += 1
  const slot = inst.hooks[i]
  if (slot === undefined || !sameDeps(slot.deps, deps)) {
    inst.hooks[i] = { value: factory(), deps: deps === undefined ? undefined : [...deps] }
  }
  return inst.hooks[i].value
}

function useCallback(fn, deps) {
  return useMemo(() => fn, deps)
}

function useEffect(fn, deps) {
  const inst = currentInst
  inst.index += 1
  inst.pendingEffects.push({ fn, deps })
}

const React = {
  Fragment: FRAGMENT,
  createElement,
  useState,
  useRef,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect: useEffect,
  memo: (fn) => fn,
}

function mount(component, props) {
  const inst = {
    hooks: [],
    effectSlots: [],
    index: 0,
    dirty: false,
    alive: true,
    props: { ...props },
    pendingEffects: [],
    vnode: null,
  }
  const run = () => {
    if (!inst.alive) return
    inst.dirty = false
    inst.index = 0
    inst.pendingEffects = []
    const prev = currentInst
    currentInst = inst
    try {
      inst.vnode = component(inst.props)
    } finally {
      currentInst = prev
    }
    const effects = inst.pendingEffects
    for (let i = 0; i < effects.length; i += 1) {
      const effect = effects[i]
      const slot = inst.effectSlots[i]
      if (slot !== undefined && sameDeps(slot.deps, effect.deps)) continue
      if (slot !== undefined && typeof slot.cleanup === 'function') slot.cleanup()
      const cleanup = effect.fn()
      inst.effectSlots[i] = { deps: effect.deps === undefined ? undefined : [...effect.deps], cleanup }
    }
  }
  run()
  return {
    inst,
    get vnode() { return inst.vnode },
    flush() {
      let guard = 0
      while (inst.alive && inst.dirty && guard < 100) {
        guard += 1
        run()
      }
      return inst.vnode
    },
    setProps(patch) {
      inst.props = { ...inst.props, ...patch }
      inst.dirty = true
    },
    unmount() {
      inst.alive = false
      for (const slot of inst.effectSlots) {
        if (slot !== undefined && typeof slot.cleanup === 'function') {
          try { slot.cleanup() } catch { /* ignore */ }
        }
      }
      inst.effectSlots = []
    },
  }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  if (node.props !== undefined && node.props !== null) walk(node.props.children, visit)
}

function vnodes(root, predicate) {
  const out = []
  walk(root.vnode, (node) => {
    if (predicate(node)) out.push(node)
  })
  return out
}

function classIncludes(node, name) {
  return node.props !== undefined && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(name)
}

/* ── 浏览器替身与 bundle 载入 ──────────────────────────────────────── */
const storageMap = new Map()
let failWrites = false
const localStorageStub = {
  getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null },
  setItem(key, value) {
    if (failWrites) throw new Error('QuotaExceededError')
    storageMap.set(key, String(value))
  },
  removeItem(key) { storageMap.delete(key) },
}
let nextTimerId = 1
const timers = new Map()
const windowStub = {
  __ModuleLoader__: { load(definition) { windowStub.__definition = definition } },
  setTimeout: (fn, ms) => {
    const id = nextTimerId
    nextTimerId += 1
    timers.set(id, { fn, ms })
    return id
  },
  clearTimeout: (id) => { timers.delete(id) },
  setInterval: () => 0,
  clearInterval() {},
  addEventListener() {},
  removeEventListener() {},
  localStorage: localStorageStub,
}
const documentStub = {
  documentElement: { dataset: {} },
  body: { hasAttribute: () => false, append() {}, appendChild() {} },
  head: {
    append(node) {
      if (node === null || typeof node !== 'object') return
      queueMicrotask(() => {
        for (const fn of node.loadListeners ?? []) fn()
      })
    },
  },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {},
  createElement(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      dataset: {},
      style: {},
      loadListeners: [],
      setAttribute() {},
      remove() {},
      addEventListener(type, fn) { if (type === 'load') this.loadListeners.push(fn) },
    }
  },
}
const navigatorStub = { platform: 'MacIntel', userAgent: '' }
const locationStub = { protocol: 'http:', host: '127.0.0.1:65079' }
const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: null }) })
class TextDecoderStub { decode(value) { return String(value) } }
class AbortControllerStub {
  constructor() { this.signal = { aborted: false } }
  abort() { this.signal.aborted = true }
}
class MutationObserverStub { observe() {} disconnect() {} }

new Function(
  'window', 'document', 'localStorage', 'location', 'navigator', 'fetch', 'TextDecoder', 'AbortController', 'MutationObserver', 'console',
  code,
)(windowStub, documentStub, localStorageStub, locationStub, navigatorStub, fetchStub, TextDecoderStub, AbortControllerStub, MutationObserverStub, console)

const definition = windowStub.__definition
assert.ok(definition !== undefined && typeof definition.factory === 'function', 'client.js 应注册模块定义')
windowStub.Terminal = function Terminal() {}
windowStub.FitAddon = { FitAddon: function FitAddon() {} }
windowStub.SearchAddon = { SearchAddon: function SearchAddon() {} }
const plugin = definition.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})
const slotApi = {
  inject(owner, callback) { const effect = callback(); return typeof effect === 'function' ? effect : () => {} },
  register() { return () => {} },
}
const localeDicts = {}
const localeApi = {
  register(ns, dicts) { localeDicts[ns] = dicts; return () => {} },
  bind(ns) {
    const dict = localeDicts[ns]?.zh ?? {}
    return (key, params) => {
      const raw = dict[key] ?? key
      if (!params) return raw
      return raw.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
  },
  subscribe() { return () => {} },
}
plugin.apply({
  get(name) {
    if (name === 'locale') return localeApi
    if (name === 'slots') return slotApi
    if (name === 'layout') return { selectPanel() {} }
    if (name === 'uiWorkspace') return { pickDirectory: async () => null }
    return undefined
  },
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  inject(names, callback) {
    callback({ slots: slotApi, get: this.get, effect: this.effect })
    return () => {}
  },
})
const G = windowStub.__IDE_CODE__?.G
assert.ok(G !== undefined && typeof G.TerminalPane === 'function', '应暴露 G.TerminalPane')
assert.ok(typeof G.ChatPanel === 'function', '应暴露 G.ChatPanel')

/* ── 终端替身 ─────────────────────────────────────────────────────── */
function createTerminalEnv(createdIds = []) {
  const env = {
    apiCalls: [],
    createCalls: [],
    closeCalls: [],
    lists: [],
    nextCreated: [...createdIds],
    views: new Map(),
    registered: new Set(),
    tabs: new Map(),
    contexts: [],
    toasts: [],
    async api(method, body) {
      env.apiCalls.push({ method, body })
      if (method === 'terminal.list') {
        return new Promise((resolveList, rejectList) => {
          env.lists.push({ root: body.root, resolve: resolveList, reject: rejectList })
        })
      }
      if (method === 'terminal.create') {
        env.createCalls.push(body)
        const id = env.nextCreated.shift() ?? `auto-${env.createCalls.length}`
        return { id, title: id }
      }
      if (method === 'terminal.close') {
        env.closeCalls.push(body)
        return null
      }
      return null
    },
  }
  return env
}

function installTerminalEnv(env) {
  G.api = env.api
  G.refToast = (message, kind) => env.toasts.push({ message, kind })
  G.readLastTask = (root) => env.lastTasks?.get(root) ?? null
  G.focusComposer = () => {}
}

function mountTerminal(env, props) {
  installTerminalEnv(env)
  return mount(G.TerminalPane, {
    root: '/repo',
    visible: true,
    height: 230,
    theme: 'dark',
    onToggleHeight() {},
    onContext: (context) => env.contexts.push(context),
    ...props,
  })
}

function syncTerminal(root, env) {
  const views = new Map()
  const tabs = new Map()
  walk(root.vnode, (node) => {
    const p = node.props
    if (p === undefined || p === null || p.session === undefined || p.session === null || typeof p.session.id !== 'string') return
    if (typeof p.onSelect === 'function' && typeof p.onClose === 'function') tabs.set(p.session.id, node)
    if (typeof p.register === 'function' && typeof p.unregister === 'function') views.set(p.session.id, node)
  })
  env.tabs = tabs
  for (const [id, node] of views) {
    if (!env.registered.has(id)) {
      env.registered.add(id)
      const entry = {
        props: node.props,
        sent: [],
        output: '',
        channel: {
          send(text) { entry.sent.push(text) },
          getOutput() { return entry.output },
          getSelection() { return '' },
        },
      }
      env.views.set(id, entry)
      node.props.register(id, entry.channel)
    } else {
      env.views.get(id).props = node.props
    }
  }
  for (const id of [...env.registered]) {
    if (views.has(id)) continue
    const entry = env.views.get(id)
    env.registered.delete(id)
    env.views.delete(id)
    entry.props.unregister(id)
  }
}

async function tick(root, env, rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((done) => setImmediate(done))
    root.flush()
    if (env !== undefined) syncTerminal(root, env)
  }
  root.flush()
  if (env !== undefined) syncTerminal(root, env)
}

function iconButton(root, iconName) {
  return vnodes(root, (node) => node.type === G.IconButton && node.props.children?.props?.name === iconName)[0] ?? null
}

function emptyNewButton(root) {
  return vnodes(root, (node) => node.type === G.Button && node.props.icon === 'plus')[0] ?? null
}

function tabIds(root) {
  return [...new Set(vnodes(root, (node) => {
    const p = node.props
    return p !== undefined && p.session && typeof p.session.id === 'string' && typeof p.onSelect === 'function' && typeof p.onClose === 'function'
  }).map((node) => node.props.session.id))]
}

async function waitRestoringList(root, env, index = 0) {
  for (let i = 0; i < 20 && env.lists.length <= index; i += 1) await tick(root, env, 1)
  assert.ok(env.lists.length > index, `应发起 terminal.list（第 ${index} 次）`)
  await tick(root, env, 6)
}

/* ── 终端用例 ─────────────────────────────────────────────────────── */
test('终端：关闭任务终端后不回退活动终端，任务按钮禁用且不输出 B', async () => {
  const env = createTerminalEnv(['B'])
  const root = mountTerminal(env)
  try {
    await waitRestoringList(root, env, 0)
    assert.equal(env.lists[0].root, '/repo')
    const emptyBtn = emptyNewButton(root)
    assert.ok(emptyBtn !== null, '恢复占位期间仍应渲染新建按钮')
    assert.equal(emptyBtn.props.disabled, true, '恢复中空态新建按钮应禁用')
    assert.equal(iconButton(root, 'plus').props.disabled, true, '恢复中工具栏新建应禁用')
    G.bus.emit('terminal:new')
    G.bus.emit('terminal:send', { text: 'q1\r', task: { id: 'task1', label: '任务一' } })
    await tick(root, env)
    assert.equal(env.createCalls.length, 0, '恢复中不应用快捷键或 terminal:send 新建会话')

    env.lists[0].resolve({ terminals: [{ id: 'A', title: 'A', alive: true }] })
    await tick(root, env)
    assert.deepEqual(tabIds(root), ['A'])
    assert.equal(env.createCalls.length, 0, 'list 非空时不自动补建')
    assert.deepEqual(env.views.get('A')?.sent, ['q1\r'], '排队输入应发给恢复出的 A')
    env.views.get('A').output = 'A-output-OK'
    iconButton(root, 'sparkles').props.onClick()
    await tick(root, env)
    assert.equal(env.contexts.length, 1)
    assert.match(env.contexts[0], /A-output-OK/)
    assert.match(env.contexts[0], /任务一/)

    const beforeCreate = env.createCalls.length
    iconButton(root, 'plus').props.onClick()
    await tick(root, env)
    assert.equal(env.createCalls.length, beforeCreate + 1, '恢复后可手动新建 B')
    assert.deepEqual(tabIds(root).sort(), ['A', 'B'])
    env.tabs.get('B').props.onSelect('B')
    await tick(root, env)
    env.views.get('B').output = 'B-output-WRONG'
    env.views.get('A').props.onExit('A', 7)
    await tick(root, env)
    env.tabs.get('A').props.onClose('A')
    await tick(root, env)
    assert.deepEqual(tabIds(root), ['B'])

    const sparkles = iconButton(root, 'sparkles')
    assert.equal(sparkles.props.disabled, true, '关闭任务终端后输出按钮应禁用')
    const contextsBefore = env.contexts.length
    sparkles.props.onClick()
    await tick(root, env)
    assert.equal(env.contexts.length, contextsBefore, '不得把 B 的输出或被关终端的任务/退出码发给聊天')
    assert.ok(env.contexts.every((ctx) => !ctx.includes('B-output-WRONG')))
  } finally {
    root.unmount()
  }
})

test('终端：任务绑定终端的 channel 缺失时报告输出为空，不回退活动终端', async () => {
  const env = createTerminalEnv(['B'])
  const root = mountTerminal(env)
  try {
    await waitRestoringList(root, env, 0)
    env.lists[0].resolve({ terminals: [{ id: 'A', title: 'A', alive: true }] })
    await tick(root, env)
    G.bus.emit('terminal:send', { text: 'run\r', task: { id: 't2', label: '任务二' } })
    await tick(root, env)
    assert.deepEqual(env.views.get('A')?.sent, ['run\r'])
    env.views.get('A').output = 'A-output-OK'
    iconButton(root, 'sparkles').props.onClick()
    await tick(root, env)
    assert.equal(env.contexts.length, 1)
    assert.match(env.contexts[0], /A-output-OK/)
    assert.match(env.contexts[0], /任务二/)

    iconButton(root, 'plus').props.onClick()
    await tick(root, env)
    env.tabs.get('B').props.onSelect('B')
    await tick(root, env)
    env.views.get('B').output = 'B-output-WRONG'

    const entryA = env.views.get('A')
    env.registered.delete('A')
    entryA.props.unregister('A')
    const toastsBefore = env.toasts.length
    iconButton(root, 'sparkles').props.onClick()
    await tick(root, env)
    assert.equal(env.contexts.length, 1, 'A 的 channel 缺失时不得回退到 B 生成上下文')
    assert.equal(env.toasts.length, toastsBefore + 1)
    assert.equal(env.toasts.at(-1).kind, 'err')
    assert.equal(env.toasts.at(-1).message, G.t('tasks.outputEmpty'))
  } finally {
    root.unmount()
  }
})

test('终端：恢复中 terminal:new/send 不创建会话；list 返回 [] 只自动建一个且排队输入送达', async () => {
  const env = createTerminalEnv(['X'])
  const root = mountTerminal(env, { root: '/repo-empty' })
  try {
    await waitRestoringList(root, env, 0)
    assert.equal(emptyNewButton(root).props.disabled, true)
    G.bus.emit('terminal:new')
    G.bus.emit('terminal:send', { text: 'echo hi\r', task: { id: 't3', label: '任务三' } })
    await tick(root, env)
    assert.equal(env.createCalls.length, 0, 'list 未返回前不得新建')

    env.lists[0].resolve({ terminals: [] })
    await tick(root, env)
    assert.equal(env.createCalls.length, 1, 'list 为空只自动创建一个会话')
    assert.deepEqual(tabIds(root), ['X'])
    assert.equal(env.closeCalls.length, 0, '不应回收/孤儿化用户会话')
    assert.deepEqual(env.views.get('X')?.sent, ['echo hi\r'], '排队输入应落到唯一会话 X')
    env.views.get('X').output = 'X-output'
    iconButton(root, 'sparkles').props.onClick()
    await tick(root, env)
    assert.equal(env.contexts.length, 1)
    assert.match(env.contexts[0], /X-output/)
    assert.match(env.contexts[0], /任务三/)
    await tick(root, env)
    assert.equal(env.createCalls.length, 1, '稳定后不重复创建')
    assert.deepEqual(tabIds(root), ['X'])
  } finally {
    root.unmount()
  }
})

test('终端：恢复中 terminal:send 排队；list 返回 [A] 不覆盖也不多建', async () => {
  const env = createTerminalEnv(['X', 'Y'])
  const root = mountTerminal(env, { root: '/repo-a' })
  try {
    await waitRestoringList(root, env, 0)
    G.bus.emit('terminal:send', { text: 'queued\r', task: { id: 't4', label: '任务四' } })
    await tick(root, env)
    assert.equal(env.createCalls.length, 0, 'list 未返回前 terminal:send 不得新建')

    env.lists[0].resolve({ terminals: [{ id: 'A', title: 'A', alive: true }] })
    await tick(root, env)
    assert.equal(env.createCalls.length, 0, 'list 非空时不自动补建')
    assert.deepEqual(tabIds(root), ['A'], '恢复列表应直接落到唯一 A')
    assert.equal(env.closeCalls.length, 0)
    assert.deepEqual(env.views.get('A')?.sent, ['queued\r'])
    env.views.get('A').output = 'A-output'
    iconButton(root, 'sparkles').props.onClick()
    await tick(root, env)
    assert.equal(env.contexts.length, 1)
    assert.match(env.contexts[0], /A-output/)
    assert.match(env.contexts[0], /任务四/)
  } finally {
    root.unmount()
  }
})

test('终端：切换 root 后旧 root 的 list 响应被丢弃', async () => {
  const env = createTerminalEnv()
  const root = mountTerminal(env, { root: '/r1' })
  try {
    await waitRestoringList(root, env, 0)
    assert.equal(env.lists[0].root, '/r1')
    root.setProps({ root: '/r2' })
    await tick(root, env)
    assert.equal(env.lists.length, 2)
    assert.equal(env.lists[1].root, '/r2')
    env.lists[0].resolve({ terminals: [{ id: 'OLD', title: 'OLD', alive: true }] })
    await tick(root, env)
    assert.deepEqual(tabIds(root), [], '旧 root 响应不得落地')
    env.lists[1].resolve({ terminals: [{ id: 'NEW', title: 'NEW', alive: true }] })
    await tick(root, env)
    assert.deepEqual(tabIds(root), ['NEW'])
  } finally {
    root.unmount()
  }
})

/* ── 聊天用例 ─────────────────────────────────────────────────────── */
function createChatEnv() {
  const env = {
    streams: [],
    async api(method) {
      if (method === 'chat.info') return { provider: 'deepseek-official', model: 'deepseek-flash', ready: true }
      return null
    },
    stream(method, body, onEvent, onEnd) {
      env.streams.push({ method, body, onEvent, onEnd })
      return () => {}
    },
  }
  return env
}

function mountChat(env, projectRoot) {
  G.api = env.api
  G.stream = env.stream
  G.insertIntoComposer = () => false
  G.focusComposer = () => {}
  return mount(G.ChatPanel, {
    project: { root: projectRoot, name: projectRoot.split('/').at(-1) },
    activeFile: null,
    selection: null,
    theme: 'dark',
    onInsertCode() {},
  })
}

function chatTextarea(root) {
  return vnodes(root, (node) => node.type === 'textarea' && classIncludes(node, 'ide-chat-input'))[0] ?? null
}

function noticeText(root) {
  const node = vnodes(root, (item) => classIncludes(item, 'ide-chat-notice-text'))[0]
  return node === undefined ? '' : String(node.props.children ?? '')
}

async function typeChat(root, text) {
  const area = chatTextarea(root)
  assert.ok(area !== null, '应找到聊天输入框')
  area.props.onChange({ target: { value: text } })
  root.flush()
}

async function sendChat(root, env, text) {
  await typeChat(root, text)
  const area = chatTextarea(root)
  area.props.onKeyDown({
    key: 'Enter',
    shiftKey: false,
    nativeEvent: { isComposing: false },
    preventDefault() {},
  })
  await tick(root)
  assert.ok(env.streams.length > 0 && env.streams.at(-1).method === 'chat.stream', '应发起 chat.stream')
}

async function expectChatNotice(root, expected) {
  await tick(root)
  assert.equal(noticeText(root), expected)
}

test('聊天：项目切换 persist 失败保留失败提示；成功持久化后清除', async () => {
  storageMap.clear()
  failWrites = false
  const env = createChatEnv()
  const root = mountChat(env, '/proj/A')
  try {
    await tick(root)
    await sendChat(root, env, 'hello')
    await expectChatNotice(root, '')

    failWrites = true
    root.setProps({ project: { root: '/proj/B', name: 'B' } })
    await tick(root)
    assert.equal(noticeText(root), G.t('chat.saveFailed'), 'A→B 切换 persist 失败后应保留失败提示')

    await sendChat(root, env, 'second')
    assert.equal(noticeText(root), G.t('chat.saveFailed'), '发送消息 persist 失败也不应被无条件清空提示')

    failWrites = false
    root.setProps({ project: { root: '/proj/C', name: 'C' } })
    await tick(root)
    assert.equal(noticeText(root), '', 'B→C 切换 persist 成功后应清除失败提示')

    failWrites = true
    await sendChat(root, env, 'third')
    assert.equal(noticeText(root), G.t('chat.saveFailed'), '后续发送 persist 失败应显示失败提示')
    failWrites = false
    env.streams.at(-1).onEvent({ type: 'done' })
    await tick(root)
    assert.equal(noticeText(root), '', '后续 persist 成功应清除失败提示')
  } finally {
    failWrites = false
    root.unmount()
  }
})

/* ── 运行 ─────────────────────────────────────────────────────────── */
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`  ✗ ${name}\n    ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
