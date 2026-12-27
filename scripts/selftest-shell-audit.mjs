#!/usr/bin/env node
/**
 * Shell 交互层回归（无浏览器，双端）：
 * - 载入构建产物 client.js，驱动快捷键桥 / 原生改派 / useModalFocus；
 * - 从 src/client/90-app.js 提取 openFile、Esc 监听与原生 dispatch，在 VM 里验证迟到响应与层级隔离。
 * 不替代真实浏览器 / 桌面实机验证。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(join(root, 'client.js'), 'utf8')
const appSrc = readFileSync(join(root, 'src/client/89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src/client/90-app.js'), 'utf8')
const shortcutsSrc = readFileSync(join(root, 'src/client/85-shortcuts.js'), 'utf8')
const pkgName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name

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
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

/* ── 最小 hooks 运行时（按真实 React 的顺序：render → layoutEffects → passiveEffects） ── */
function createHookRuntime() {
  const instances = new Map()
  let inst = null
  let cursor = 0
  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const slot = () => {
    if (inst.slots[cursor] === undefined) inst.slots[cursor] = {}
    return inst.slots[cursor++]
  }
  const runEffect = (item) => {
    const s = item.slot
    if (item.deps !== undefined && depsEqual(s.deps, item.deps)) return
    if (typeof s.cleanup === 'function') s.cleanup()
    s.deps = item.deps
    s.cleanup = item.fn()
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const s = slot()
      if (!('value' in s)) s.value = typeof initial === 'function' ? initial() : initial
      return [s.value, (v) => { s.value = typeof v === 'function' ? v(s.value) : v; inst.dirty = true }]
    },
    useRef(initial) {
      const s = slot()
      if (!('ref' in s)) s.ref = { current: initial }
      return s.ref
    },
    useMemo(factory, deps) {
      const s = slot()
      if (s.deps === undefined || !depsEqual(s.deps, deps)) { s.deps = deps; s.value = factory() }
      return s.value
    },
    useCallback(fn, deps) {
      const s = slot()
      if (s.deps === undefined || !depsEqual(s.deps, deps)) { s.deps = deps; s.value = fn }
      return s.value
    },
    useEffect(fn, deps) { inst.effects.push({ slot: slot(), fn, deps }) },
    useLayoutEffect(fn, deps) { inst.layout.push({ slot: slot(), fn, deps }) },
    memo: (fn) => fn,
  }
  function render(fn, id = 'default') {
    inst = instances.get(id) ?? null
    if (inst === null) { inst = { slots: [], layout: [], effects: [], dirty: false }; instances.set(id, inst) }
    let passes = 0
    let result
    do {
      cursor = 0
      inst.layout = []
      inst.effects = []
      inst.dirty = false
      result = fn()
      for (const item of inst.layout) runEffect(item)
      for (const item of inst.effects) runEffect(item)
    } while (inst.dirty && ++passes < 20)
    return result
  }
  return { React, render }
}

/* ── 假浏览器环境 ─────────────────────────────────────────────────────── */
const dom = {
  modalOpen: false,
  externalModal: false,
  overlayRoot: false,
  activeElement: null,
  listeners: [],
  addEventListener(type, fn) { if (type === 'keydown' && !this.listeners.includes(fn)) this.listeners.push(fn) },
  removeEventListener(type, fn) { if (type === 'keydown') this.listeners = this.listeners.filter((f) => f !== fn) },
  dispatch(event) {
    for (const fn of [...this.listeners]) {
      fn(event)
      if (event.stoppedImmediate === true) break
    }
  },
}
function makeNode(name) {
  return {
    name,
    addEventListener() {},
    removeEventListener() {},
    focus() { dom.activeElement = this },
    closest() { return null },
    querySelectorAll() { return [] },
  }
}
const documentStub = {
  documentElement: {
    dataset: {},
    hasAttribute(name) { return name === 'data-ide-external-modal' && dom.externalModal === true },
  },
  body: { hasAttribute: () => false, appendChild: () => {} },
  head: { append: () => {} },
  querySelector(selector) {
    if (selector === 'html[data-ide-external-modal]') return dom.externalModal === true ? {} : null
    if (selector === '.ide-overlay-root') return dom.overlayRoot === true ? {} : null
    if (selector === '.ide-modal-backdrop, .ide-session-backdrop, .ide-branch-dialog-backdrop') return dom.modalOpen === true ? {} : null
    return null
  },
  querySelectorAll: () => [],
  createElement: (tag) => ({ tag, dataset: {}, style: {}, setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {}, textContent: '' }),
  get activeElement() { return dom.activeElement },
  contains() { return true },
  addEventListener() {},
  removeEventListener() {},
}
const localStorageStub = {
  store: new Map(),
  getItem(k) { return this.store.has(k) ? this.store.get(k) : null },
  setItem(k, v) { this.store.set(k, String(v)) },
  removeItem(k) { this.store.delete(k) },
}
const navigatorStub = { platform: 'MacIntel', userAgent: '', clipboard: undefined }
const locationStub = { protocol: 'http:', host: '127.0.0.1:53091' }
const windowStub = {
  __ModuleLoader__: { load(def) { windowStub.__definition = def } },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: () => 0,
  clearInterval: () => {},
  listeners: dom.listeners,
  addEventListener: (t, fn) => dom.addEventListener(t, fn),
  removeEventListener: (t, fn) => dom.removeEventListener(t, fn),
  monaco: undefined,
  require: undefined,
}
const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: null }) })
class TextDecoderStub { decode(v) { return String(v) } }
class AbortControllerStub { constructor() { this.signal = { aborted: false } } abort() { this.signal.aborted = true } }
class MutationObserverStub { observe() {} disconnect() {} }

const runtime = createHookRuntime()
new Function(
  'window', 'document', 'localStorage', 'location', 'navigator', 'fetch', 'TextDecoder', 'AbortController', 'MutationObserver', 'console',
  code,
)(windowStub, documentStub, localStorageStub, locationStub, navigatorStub, fetchStub, TextDecoderStub, AbortControllerStub, MutationObserverStub, console)

const definition = windowStub.__definition ?? {}
check(`bundle id ${pkgName}`, definition.id === pkgName && typeof definition.factory === 'function', definition.id)
const plugin = definition.factory((name) => {
  if (name === 'react') return runtime.React
  throw new Error(`unexpected require: ${name}`)
})
const registrations = []
const slotApi = {
  inject(owner, cb) { const off = cb(); return typeof off === 'function' ? off : () => {} },
  register(options, component) { registrations.push({ options, component }); return () => {} },
}
const localeApi = { register() { return () => {} }, bind() { return (k) => k }, subscribe() { return () => {} } }
const effects = []
const ctx = {
  get(name) {
    if (name === 'locale') return localeApi
    if (name === 'slots') return slotApi
    if (name === 'layout') return { selectPanel() {} }
    if (name === 'uiWorkspace') return { pickDirectory: async () => null }
    return undefined
  },
  effect(fn) { const off = fn(); effects.push(typeof off === 'function' ? off : () => {}); return () => {} },
  inject(names, cb) { cb({ slots: slotApi, get: ctx.get, effect: ctx.effect }); return () => {} },
}
plugin.apply(ctx)
const G = windowStub.__IDE_CODE__?.G
check('debug handle exposes G', G !== undefined && typeof G === 'object')

/* ── 1. 统一拦截判定 + 四个派发入口 ─────────────────────────────────── */
check('G.ideShortcutsBlocked 已暴露', typeof G.ideShortcutsBlocked === 'function')
if (typeof G.ideShortcutsBlocked === 'function') {
  dom.modalOpen = false; dom.externalModal = false
  check('无弹窗不拦截 save', G.ideShortcutsBlocked('save') === false)
  dom.modalOpen = true
  check('IDE 弹窗拦截 save', G.ideShortcutsBlocked('save') === true)
  check('shortcuts 例外不被拦截', G.ideShortcutsBlocked('shortcuts') === false)
  dom.modalOpen = false; dom.externalModal = true
  check('官方外部弹窗拦截 save', G.ideShortcutsBlocked('save') === true)
  check('官方外部弹窗不拦截 shortcuts', G.ideShortcutsBlocked('shortcuts') === false)
  dom.externalModal = false
}

const calls = { save: 0, shortcuts: 0 }
runtime.render(() => {
  G.useIdeShortcuts({
    save: () => { calls.save += 1 },
    shortcuts: () => { calls.shortcuts += 1 },
  })
}, 'shortcuts')
const mac = G.isMacPlatform()
const keyEvent = (patch) => {
  const base = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '', code: '', defaultPrevented: false, target: { tagName: 'DIV' }, preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.stopped = true } }
  return { ...base, ...(mac ? { metaKey: true } : { ctrlKey: true }), ...patch }
}
const saveEvent = () => keyEvent({ key: 's', code: 'KeyS' })
const shortcutsEvent = () => keyEvent({ key: '/', code: 'Slash', shiftKey: true })
dom.modalOpen = true
dom.dispatch(saveEvent())
check('DOM 桥：IDE 弹窗内原生改派被拦截', calls.save === 0, `save=${calls.save}`)
const se = shortcutsEvent()
dom.dispatch(se)
check('DOM 桥：shortcuts 例外仍打开', calls.shortcuts === 1 && se.defaultPrevented === true)
dom.modalOpen = false; dom.externalModal = true
dom.dispatch(saveEvent())
check('DOM 桥：官方外部弹窗拦截原生改派', calls.save === 0)
dom.externalModal = false
dom.dispatch(saveEvent())
check('DOM 桥：无弹窗正常触发', calls.save === 1)
check('DOM 桥：复用 G.ideShortcutsBlocked', shortcutsSrc.includes('G.ideShortcutsBlocked(action)') && !shortcutsSrc.includes('const modalOpen = document.querySelector'))

/* makeResolve / registry.dispatch 补丁 */
{
  dom.overlayRoot = true; dom.modalOpen = false; dom.externalModal = false
  const prevMode = G.mode.get()
  const prevDispatch = windowStub.__ideIdeShortcutDispatch
  const emitted = []
  const dispatched = []
  const bus = G.bus
  const origEmit = bus?.emit
  if (bus !== undefined && bus !== null) bus.emit = (name, payload) => { emitted.push([name, payload]) }
  windowStub.__ideIdeShortcutDispatch = (action) => { dispatched.push(action) }
  const original = { 'session.search': 0, 'edrv.goToLine': 0 }
  const commands = new Map()
  const mkCmd = (id) => {
    const command = { resolve(ctxA) { original[id] += 1; return { status: 'original', id } } }
    commands.set(id, command)
    return command
  }
  mkCmd('session.search'); mkCmd('edrv.goToLine'); mkCmd('edrv.searchInFiles')
  let nativeDispatch = 0
  const registry = {
    commands,
    catalog: { getSnapshot: () => [], subscribe: () => () => {} },
    dispatch(gesture, context, consume) { nativeDispatch += 1; return { status: 'native' } },
  }
  const service = { registry, catalog: registry.catalog, config: { subscribe: () => () => {} } }
  G.mode.set(true)
  const dispose = G.installShortcutIntegration(service)
  check('改派表 edrv.searchInFiles → panelSearch', service.__ideCommandActions?.['edrv.searchInFiles'] === 'panelSearch', String(service.__ideCommandActions?.['edrv.searchInFiles']))
  check('安装后 dispatch 打补丁', typeof registry.dispatch === 'function' && registry.__ideDispatchPatched === true)
  check('安装后 resolve 被包装', typeof commands.get('session.search')?.resolve === 'function')

  const r1 = commands.get('session.search').resolve({})
  check('无弹窗：原生改派返回 handled', r1.status === 'handled')
  r1.run()
  check('无弹窗：Cmd+K 改派到 clearTerminal', dispatched.includes('clearTerminal'), JSON.stringify(dispatched))
  const rEd = commands.get('edrv.goToLine').resolve({})
  rEd.run()
  check('editor: 直发 G.bus', emitted.some(([name, payload]) => name === 'editor:command' && payload === 'editor.action.gotoLine'), JSON.stringify(emitted))

  dom.modalOpen = true
  const beforeOrig = original['session.search']; const beforeDispatch = dispatched.length
  const r2 = commands.get('session.search').resolve({})
  check('IDE 弹窗：makeResolve 退回原命令', r2.status === 'original' && original['session.search'] === beforeOrig + 1)
  const r3 = commands.get('edrv.goToLine').resolve({})
  check('IDE 弹窗：editor: 分支同样退回原命令', r3.status === 'original')
  const g1 = { defaultPrevented: false, composing: false, code: 'KeyK', meta: mac, control: !mac, shift: false, alt: false, repeat: false }
  let consumed = 0
  const d1 = registry.dispatch(g1, {}, () => { consumed += 1 })
  check('IDE 弹窗：registry.dispatch 补丁拦截 Cmd+K', d1.status === 'native' && consumed === 0 && nativeDispatch >= 1 && dispatched.length === beforeDispatch)

  dom.modalOpen = false; dom.externalModal = true
  const r4 = commands.get('session.search').resolve({})
  check('官方外部弹窗：makeResolve 退回原命令', r4.status === 'original')
  const d2 = registry.dispatch(g1, {}, () => { consumed += 1 })
  check('官方外部弹窗：registry.dispatch 补丁拦截', d2.status === 'native' && consumed === 0)
  dom.externalModal = false

  const d3 = registry.dispatch(g1, {}, () => { consumed += 1 })
  check('无弹窗：registry.dispatch 补丁接管 Cmd+K', d3.status === 'handled' && d3.commandId === 'ide.ide.clearTerminal' && consumed === 1 && dispatched.filter((a) => a === 'clearTerminal').length === 2)
  const editorNode = makeNode('editor'); editorNode.closest = (sel) => (sel === '.monaco-editor' ? {} : null)
  dom.activeElement = editorNode
  const g2 = { ...g1, shift: true }
  const d4 = registry.dispatch(g2, {}, () => { consumed += 1 })
  check('无弹窗编辑器内：Shift+Cmd+K 接管 deleteLine', d4.status === 'handled' && d4.commandId === 'ide.ide.deleteLine' && dispatched.includes('deleteLine'))
  dom.modalOpen = true
  const beforeDel = dispatched.length
  const d5 = registry.dispatch(g2, {}, () => { consumed += 1 })
  check('IDE 弹窗：Shift+Cmd+K 不拦截', d5.status === 'native' && dispatched.length === beforeDel)
  dom.modalOpen = false

  if (typeof service.__ideShortcutDispose === 'function') service.__ideShortcutDispose()
  if (bus !== undefined && bus !== null) bus.emit = origEmit
  windowStub.__ideIdeShortcutDispatch = prevDispatch
  G.mode.set(prevMode)
  dom.overlayRoot = false
  dom.activeElement = null
  check('dispose 后 dispatch 补丁还原', registry.dispatch(g1, {}, () => { consumed += 1 }).status === 'native')
}

/* 90-app dispatch 入口守卫（从源码提取真实 dispatch 闭包） */
{
  const at = appSrc.indexOf('/* 原生快捷键服务派发到当前 App 的动作表')
  const arrowAt = appSrc.indexOf('const dispatch = (action) => {', at)
  check('找到 90-app 原生 dispatch', at >= 0 && arrowAt >= 0)
  if (arrowAt >= 0) {
    const open = appSrc.indexOf('{', arrowAt + 'const dispatch = (action) => '.length)
    const body = appSrc.slice(arrowAt + 'const dispatch = '.length, matchingBrace(appSrc, open) + 1)
    const seen = []
    const blocked = new Set(['save'])
    const dctx = vm.createContext({
      ideShortcutHandlers: { save: () => seen.push('save'), shortcuts: () => seen.push('shortcuts'), closeTab: () => seen.push('closeTab') },
      G: { ideShortcutsBlocked: (a) => blocked.has(a), api: async () => ({}) },
      window: {}, console,
    })
    const dispatch = vm.runInNewContext(`(${body})`, dctx)
    dispatch('save')
    check('90-app dispatch：弹窗拦截 save', seen.length === 0, JSON.stringify(seen))
    dispatch('shortcuts')
    check('90-app dispatch：shortcuts 例外放行', seen.length === 1 && seen[0] === 'shortcuts', JSON.stringify(seen))
    blocked.clear()
    dispatch('closeTab')
    check('90-app dispatch：无弹窗放行', seen.includes('closeTab'))
  }
}

/* ── 2. useModalFocus：触发控件优先于弹窗内同步聚焦 ─────────────────── */
{
  dom.activeElement = null
  const trigger = makeNode('trigger')
  trigger.focus()
  const input = makeNode('modal-input')
  input.querySelectorAll = () => [input]
  input.contains = (node) => node === input
  const dialog = makeNode('dialog')
  dialog.querySelectorAll = () => [input]
  dialog.contains = (node) => node === input
  const rootEl = { ownerDocument: documentStub, querySelector: (sel) => (sel === '.ide-modal' ? dialog : null) }
  const ref = { current: rootEl }
  runtime.render(() => {
    runtime.React.useLayoutEffect(() => { input.focus() }, [])
    G.useModalFocus(true, ref, { selector: '.ide-modal' })
    return null
  }, 'focus1')
  check('打开后焦点进入弹窗（同步子 layout 聚焦）', dom.activeElement === input)
  runtime.render(() => {
    runtime.React.useLayoutEffect(() => { input.focus() }, [])
    G.useModalFocus(false, ref, { selector: '.ide-modal' })
    return null
  }, 'focus1')
  check('关闭后焦点归还 trigger（而非弹窗输入框）', dom.activeElement === trigger, dom.activeElement?.name)

  /* 关闭时取消待触发的 timer，不再抢焦点 */
  dom.activeElement = null
  const trigger2 = makeNode('trigger2'); trigger2.focus()
  const first = makeNode('first')
  const dialog2 = makeNode('dialog2'); dialog2.querySelectorAll = () => [first]; dialog2.contains = (n) => n === first
  const rootEl2 = { ownerDocument: documentStub, querySelector: () => dialog2 }
  const ref2 = { current: rootEl2 }
  const draw2 = (active) => runtime.render(() => { G.useModalFocus(active, ref2, { selector: '.ide-modal' }); return null }, 'focus2')
  draw2(true)
  draw2(false)
  await tick(20)
  check('关闭清理 timer：迟到的初始聚焦不执行', dom.activeElement === trigger2 && first !== dom.activeElement, dom.activeElement?.name)
  check('G.useModalFocus 源码不再是 effect 内读 activeElement 作为恢复点', !appSrc.includes('restoreFocusRef.current = doc?.activeElement ?? null'))
}

/* ── 3. branchMenu / lspGuide 接入 useModalFocus ─────────────────────── */
{
  check('branchMenu 弹窗有 role/aria-modal/aria-label/ref', /className: 'ide-branch-dialog',\s*\n\s*ref: branchDialogRef,\s*\n\s*role: 'dialog',\s*\n\s*'aria-modal': 'true',\s*\n\s*'aria-label':/.test(appSrc))
  check('branchMenu 调用 G.useModalFocus', appSrc.includes('G.useModalFocus(branchMenu !== null, branchDialogRef'))
  check('lspGuide 容器带 ref 并调用 G.useModalFocus', appSrc.includes('ref: lspGuideRef') && appSrc.includes('G.useModalFocus(lspGuide !== null, lspGuideRef'))
}

/* ── 4. Esc 分层：同一次 Esc 只关最上层 ─────────────────────────────── */
{
  const overlayMarker = '/* 更上层弹窗（快捷键说明 / AI 轮次 / LSP 指南）'
  check('存在独立的上层 Esc 监听', appSrc.includes(overlayMarker))
  if (appSrc.includes(overlayMarker)) {
    const olStart = appSrc.indexOf('useEffect(() => {', appSrc.indexOf(overlayMarker))
    const olOpen = appSrc.indexOf('{', olStart + 'useEffect(() => '.length)
    const olBody = appSrc.slice(olStart + 'useEffect(() => '.length, matchingBrace(appSrc, olOpen) + 1)
    /* 取出返回的函数体：const onKey = (event) => { ... } */
    const onStart = olBody.indexOf('const onKey = (event) => {')
    const onFnStart = onStart + 'const onKey = '.length
    const onOpen = olBody.indexOf('{', onFnStart)
    const onKeySrc = olBody.slice(onFnStart, matchingBrace(olBody, onOpen) + 1)

    const gMarker = '/* ── Esc 关闭基础弹窗'
    const gStart = appSrc.indexOf('useEffect(() => {', appSrc.indexOf(gMarker))
    const gOpen = appSrc.indexOf('{', gStart + 'useEffect(() => '.length)
    const gBody = appSrc.slice(gStart + 'useEffect(() => '.length, matchingBrace(appSrc, gOpen) + 1)
    const gOnStart = gBody.indexOf('const onKeyDown = (event) => {')
    const gOnFnStart = gOnStart + 'const onKeyDown = '.length
    const gOnOpen = gBody.indexOf('{', gOnFnStart)
    const gOnSrc = gBody.slice(gOnFnStart, matchingBrace(gBody, gOnOpen) + 1)

    const runScenario = (initial) => {
      const log = { shortcuts: 0, aiTurns: 0, lsp: 0, modal: 0, workspace: 0, definition: 0 }
      const fakeWin = {
        handlers: [],
        addEventListener(type, fn) { if (type === 'keydown') this.handlers.push(fn) },
        removeEventListener(type, fn) { if (type === 'keydown') this.handlers = this.handlers.filter((f) => f !== fn) },
      }
      const env = {
        window: fakeWin,
        modal: initial.modal ?? null,
        workspaceDialog: null,
        branchMenu: null,
        sessionsOpen: false,
        shortcutsOpen: initial.shortcuts === true,
        aiTurnsOpen: initial.aiTurns === true,
        lspGuide: initial.lsp ?? null,
        shellOverlayStateRef: { current: { shortcutsOpen: initial.shortcuts === true, aiTurnsOpen: initial.aiTurns === true, lspGuide: initial.lsp ?? null, definitionPicker: initial.definition === true ? { word: 'x' } : null } },
        definitionPicker: initial.definition === true ? { word: 'x' } : null,
        setModal: () => { log.modal += 1 },
        setModalError: () => {},
        closeWorkspaceDialog: () => { log.workspace += 1 },
        closeBranchMenu: () => {},
        setSessionsOpen: () => {},
        setShortcutsOpen: (v) => { if (v === false) log.shortcuts += 1; env.shortcutsOpen = v },
        setAiTurnsOpen: (v) => { if (v === false) log.aiTurns += 1; env.aiTurnsOpen = v },
        setLspGuide: (v) => { if (v === null) log.lsp += 1; env.lspGuide = v },
        setDefinitionPicker: () => { log.definition += 1; env.shellOverlayStateRef.current.definitionPicker = null },
        console,
      }
      const vctx = vm.createContext(env)
      const gFn = vm.runInNewContext(`(${gOnSrc})`, vctx)
      const oFn = vm.runInNewContext(`(${onKeySrc})`, vctx)
      /* 注册顺序模拟 App 挂载：全局先注册；Modal 的内层监听晚于上层常驻监听 */
      windowStub.addEventListener('keydown', gFn, true)
      windowStub.addEventListener('keydown', oFn, true)
      const modalCloser = (event) => {
        if (event.key !== 'Escape') return
        log.modal += 1
      }
      if (initial.modal !== null) windowStub.addEventListener('keydown', modalCloser, true)
      const event = {
        key: 'Escape', prevented: false, stopped: false, stoppedImmediate: false,
        preventDefault() { this.prevented = true },
        stopPropagation() { this.stopped = true },
        stopImmediatePropagation() { this.stoppedImmediate = true },
      }
      dom.dispatch(event)
      windowStub.removeEventListener('keydown', gFn, true)
      windowStub.removeEventListener('keydown', oFn, true)
      windowStub.removeEventListener('keydown', modalCloser, true)
      return { log, event }
    }
    let r = runScenario({ shortcuts: true, modal: 'm' })
    check('Esc：shortcuts 打开时只关 shortcuts，不关下层 Modal', r.log.shortcuts === 1 && r.log.modal === 0 && r.event.stoppedImmediate === true, JSON.stringify(r.log))
    r = runScenario({ shortcuts: true, aiTurns: true, lsp: { language: 'ts' } })
    check('Esc：三层叠加只关最上层 lspGuide', r.log.lsp === 1 && r.log.aiTurns === 0 && r.log.shortcuts === 0, JSON.stringify(r.log))
    r = runScenario({ shortcuts: true, aiTurns: true })
    check('Esc：shortcuts + aiTurns 只关 aiTurns', r.log.aiTurns === 1 && r.log.shortcuts === 0, JSON.stringify(r.log))
    r = runScenario({ shortcuts: true })
    check('Esc：仅 shortcuts 打开时关闭它', r.log.shortcuts === 1, JSON.stringify(r.log))
    r = runScenario({ definition: true, shortcuts: true })
    check('Esc：转到定义菜单压在最上层，先关它', r.log.definition === 1 && r.log.shortcuts === 0, JSON.stringify(r.log))
    r = runScenario({ modal: 'm' })
    check('Esc：无上层弹窗时全局仍关闭 Modal', r.log.modal >= 1, JSON.stringify(r.log))
  }
}

/* ── 5. openFile 迟到响应：按 setTabs 当前态决定预览替换与 drop ───────── */
function matchingBrace(src, open) {
  let depth = 0
  let i = open
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1]
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue }
    if (c === "'" || c === '"' || c === '`') {
      const q = c; i += 1
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === q) { i += 1; break }
        i += 1
      }
      continue
    }
    if (c === '{') depth += 1
    else if (c === '}') { depth -= 1; if (depth === 0) return i }
    i += 1
  }
  throw new Error('unbalanced brace')
}
function extractCallback(src, marker) {
  const at = src.indexOf(marker)
  if (at < 0) throw new Error(`missing marker ${marker}`)
  const arrow = src.indexOf('async (', at)
  const open = src.indexOf('{', arrow)
  if (arrow < 0 || open < 0) throw new Error(`missing arrow ${marker}`)
  return src.slice(arrow, matchingBrace(src, open) + 1)
}
{
  const openCode = extractCallback(appSrc, 'const openFile = useCallback(')
  const normalize = (v) => String(v ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const makeRig = (initialTabs, initialBuffers = {}) => {
    const state = { tabs: initialTabs, activePath: null }
    const pendingRead = new Map()
    const buffers = new Map(Object.entries(initialBuffers))
    const dropped = []
    const activePathRef = { current: null }
    const vctx = vm.createContext({
      project: { root: '/projA' }, tabs: initialTabs, editorBuffersRef: { current: buffers },
      sessionGenerationRef: { current: 0 }, openSeqRef: { current: 0 }, tabIdentityRef: { current: 0 },
      flushBuffersRef: { current: () => {} }, reloadTabFromDiskRef: { current: async () => false },
      G: {
        projectRoot: '/projA',
        api: (method, params) => { if (method !== 'fs.read') throw new Error(method); return new Promise((r) => pendingRead.set(params.path, r)) },
        errorText: (e) => String(e?.message ?? e),
      },
      setTabs: (updater) => { state.tabs = typeof updater === 'function' ? updater(state.tabs) : updater },
      setActivePath: (value) => { state.activePath = value; activePathRef.current = value },
      activePathRef, recordNav: () => {}, captureNavLocation: () => null, setBanner: () => {},
      ideNormalizeProjectPath: normalize,
      dropEditorBuffer: (path) => { dropped.push(path); buffers.delete(path) },
      hasEditorBuffer: (path) => buffers.has(path),
      window: { setTimeout: () => 0 },
    })
    return { openFile: vm.runInNewContext(`(${openCode})`, vctx), state, buffers, dropped, pendingRead }
  }
  const previewA = () => ({ path: 'a.js', preview: true, dirty: false, kind: 'file', content: 'A', savedContent: 'A' })

  /* 迟到期间 A 变脏：保留 A（不 drop），B 追加为新预览 */
  let rig = makeRig([previewA()], { 'a.js': 'edited' })
  let p = rig.openFile('b.js', { preview: true }); await tick()
  rig.state.tabs = [{ ...rig.state.tabs[0], dirty: true, preview: false }]
  rig.pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: '1' }); await p
  check('openFile 迟到：A 已变脏 → 保留 A 且不 drop buffer，B 追加 preview',
    rig.state.tabs.map((t) => t.path).join(',') === 'a.js,b.js' && rig.state.tabs[0].dirty === true && rig.state.tabs[1].preview === true && rig.buffers.get('a.js') === 'edited' && !rig.dropped.includes('a.js'),
    JSON.stringify({ tabs: rig.state.tabs.map((t) => [t.path, t.dirty, t.preview]), buffers: [...rig.buffers.keys()], dropped: rig.dropped }))

  /* 迟到期间 A 被固定：保留 A，不 drop */
  rig = makeRig([previewA()], {})
  p = rig.openFile('b.js', { preview: true }); await tick()
  rig.state.tabs = [{ ...rig.state.tabs[0], preview: false }]
  rig.pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: '1' }); await p
  check('openFile 迟到：A 已固定 → 保留 A，B 追加 preview',
    rig.state.tabs.map((t) => t.path).join(',') === 'a.js,b.js' && rig.state.tabs[0].preview === false && rig.state.tabs[1].preview === true && !rig.dropped.includes('a.js'))

  /* 迟到期间 A 被关闭：不复活，只追加 B */
  rig = makeRig([previewA()], {})
  p = rig.openFile('b.js', { preview: true }); await tick()
  rig.state.tabs = []
  rig.pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: '1' }); await p
  check('openFile 迟到：A 已关闭不复活、不误 drop A', rig.state.tabs.length === 1 && rig.state.tabs[0].path === 'b.js' && rig.state.tabs[0].preview === true && !rig.dropped.includes('a.js'))

  /* 对照：A 仍为干净预览 → 原地替换并 drop A buffer */
  rig = makeRig([previewA()], { 'a.js': 'pending' })
  p = rig.openFile('b.js', { preview: true }); await tick()
  rig.pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: '1' }); await p
  check('openFile：A 仍干净预览 → 原地替换（不丢 buffer 则保留 A）', rig.state.tabs.some((t) => t.path === 'a.js') && rig.buffers.get('a.js') === 'pending' && !rig.dropped.includes('a.js'))
  rig = makeRig([previewA()], {})
  p = rig.openFile('b.js', { preview: true }); await tick()
  rig.pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: '1' }); await p
  check('openFile：A 干净且无 buffer → 原地替换为 B preview', rig.state.tabs.length === 1 && rig.state.tabs[0].path === 'b.js' && rig.state.tabs[0].preview === true && rig.dropped.includes('a.js'))

  /* 迟到期间目标 B 已被打开：不重复、不替换 A */
  rig = makeRig([previewA()], {})
  p = rig.openFile('b.js', { preview: true }); await tick()
  rig.state.tabs = [...rig.state.tabs, { path: 'b.js', preview: false, dirty: false, kind: 'file' }]
  rig.pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: '1' }); await p
  check('openFile 迟到：B 已存在 → 不产生活动路径无标签/重复，不误 drop A', rig.state.tabs.map((t) => t.path).join(',') === 'a.js,b.js' && !rig.dropped.includes('a.js'), JSON.stringify({ tabs: rig.state.tabs.map((t) => t.path), dropped: rig.dropped }))
}

/* ── 6. 键盘可达性与自检 timer 的模式守卫（源码文本 + 回调行为） ─────── */
{
  /* v3 ⌘/ 自检 timer：退出 IDE 后不得把按键派发给经典模式原生 resolve */
  const v3Marker = "window.sessionStorage.getItem('ide-shortcut-selftest-v3')"
  const v3At = shortcutsSrc.indexOf(v3Marker)
  const v3TimerAt = v3At >= 0 ? shortcutsSrc.indexOf('window.setTimeout(() => {', v3At) : -1
  const v3Open = v3TimerAt >= 0 ? shortcutsSrc.indexOf('{', v3TimerAt + 'window.setTimeout(() => '.length) : -1
  const v3Body = v3Open >= 0 ? shortcutsSrc.slice(v3Open + 1, matchingBrace(shortcutsSrc, v3Open)) : ''
  check('找到 v3 ⌘/ 自检 timer 回调', v3TimerAt >= 0 && v3Open >= 0 && v3Body.length > 0)
  if (v3Body.length > 0) {
    let v3DispatchCount = 0
    let v3LogCalls = 0
    const v3Window = { __ideIdeShortcutDispatch: undefined }
    const v3G = {
      mode: { get: () => false },
      isMacPlatform: () => true,
      api: () => { v3LogCalls += 1; return { catch: () => {} } },
    }
    const v3Service = { registry: { dispatch: () => { v3DispatchCount += 1; return { status: 'native' } } } }
    vm.runInNewContext(`(() => {${v3Body}})()`, {
      G: v3G, window: v3Window, service: v3Service, console,
    })
    check('v3 ⌘/ 自检 timer：mode=false 早退（不派发、不写日志）',
      v3DispatchCount === 0 && v3LogCalls === 0, `dispatchCount=${v3DispatchCount} logCalls=${v3LogCalls}`)
  }
}

/* ── 易用性接线：活动栏提示与状态栏诊断入口（源码级；UI 渲染仍靠实机） ────── */
check('活动栏 title 走 activityTip（名称 + 键位 + 徽章）',
  appSrc.includes('title: activityTip(item)') && appSrc.includes('shortcutKeyOf(item.action)'))
const problemsItem = appSrc.slice(
  appSrc.indexOf("activeTab !== null && problems[activeTab.path] !== undefined"),
  appSrc.indexOf('? null,', appSrc.indexOf("activeTab !== null && problems[activeTab.path] !== undefined")),
)
check('状态栏诊断计数是按钮（可点开问题面板）',
  problemsItem.includes("h('button'") && problemsItem.includes("view: 'problems'"), problemsItem.slice(0, 120))
check('活动栏键位字段覆盖七个入口',
  ['panelExplorer', 'panelSearch', 'panelGit', 'panelSsh', 'panelProblems', 'toggleTerminal']
    .every((action) => appSrc.includes(`action: '${action}'`)))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
