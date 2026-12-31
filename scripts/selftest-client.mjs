#!/usr/bin/env node
/**
 * Client 半烟雾测试（无浏览器）：
 * - 在受控沙箱里执行构建产物 client.js，取出 lazy factory 并调用；
 * - 用假 React / 假文档调用 apply(ctx)，断言 sidebar.panellist / main / sidebar.footer.action / locale 注册；
 * - 逐个执行面板组件的函数体（假 hooks），捕获明显的未定义引用/逻辑崩溃。
 *
 * 注意：不能替代真实浏览器渲染验证。
 * 用法：node scripts/selftest-client.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(join(root, 'client.js'), 'utf8')
const pkgName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name

let passed = 0
let failed = 0
/* seam 缺失时整块断言会被守卫静默跳过：先显式判红，避免改名/删导出后测试仍然全绿。 */
function requireSeam(name) {
  const ok = windowStub.__IDE_CODE__?.G?.[name] !== undefined
  check(`客户端导出 ${name}`, ok)
  return ok
}

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

/* ── 假 React ─────────────────────────────────────────────────────────── */
const Fragment = Symbol('Fragment')
const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
const React = {
  Fragment,
  createElement,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: (value) => ({ current: value }),
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  memo: (fn) => fn,
}

/* ── 假 DOM / 浏览器 API ──────────────────────────────────────────────── */
const styleTags = []
const documentStub = {
  documentElement: { dataset: {} },
  body: { hasAttribute: () => false, appendChild: () => {} },
  head: { append: (node) => styleTags.push(node) },
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => ({ tag, dataset: {}, style: {}, setAttribute() {}, remove() {}, textContent: '' }),
}
const localStorageStub = {
  store: new Map(),
  getItem(key) { return this.store.has(key) ? this.store.get(key) : null },
  setItem(key, value) { this.store.set(key, String(value)) },
  removeItem(key) { this.store.delete(key) },
}
const navigatorStub = { platform: 'MacIntel', userAgent: '' }
const locationStub = { protocol: 'http:', host: '127.0.0.1:53091' }
const windowStub = {
  __ModuleLoader__: { load(definition) { windowStub.__definition = definition } },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  addEventListener: () => {},
  removeEventListener: () => {},
  monaco: undefined,
  require: undefined,
}
const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: null }) })
class TextDecoderStub {
  decode(value) { return String(value) }
}
class AbortControllerStub {
  constructor() { this.signal = { aborted: false } }
  abort() { this.signal.aborted = true }
}
class MutationObserverStub {
  observe() {}
  disconnect() {}
}

/* ── 执行 bundle，拿到 factory ────────────────────────────────────────── */
new Function(
  'window', 'document', 'localStorage', 'location', 'navigator', 'fetch', 'TextDecoder', 'AbortController', 'MutationObserver', 'console',
  code,
)(windowStub, documentStub, localStorageStub, locationStub, navigatorStub, fetchStub, TextDecoderStub, AbortControllerStub, MutationObserverStub, console)

check('bundle registers a module definition', windowStub.__definition !== undefined)
const definition = windowStub.__definition ?? {}
check(`module id is ${pkgName}`, definition.id === pkgName, definition.id)
check('factory is a function', typeof definition.factory === 'function')

let requireError = ''
const plugin = definition.factory((name) => {
  if (name === 'react') return React
  requireError = `unexpected require: ${name}`
  throw new Error(requireError)
})
check('factory returned a plugin', plugin !== undefined && typeof plugin.apply === 'function', String(plugin))

/* ── 假 Cordis ctx + slots ────────────────────────────────────────────── */
const registrations = []
const localeRegistrations = []
const slotApi = {
  inject(owner, callback) {
    const effect = callback()
    return typeof effect === 'function' ? effect : () => {}
  },
  register(options, component) {
    registrations.push({ options, component })
    return () => {}
  },
}
const localeApi = {
  register(ns, dicts) {
    localeRegistrations.push({ ns, dicts })
    return () => {}
  },
  bind(ns) {
    const dicts = localeRegistrations.find((item) => item.ns === ns)?.dicts ?? {}
    const dict = dicts.zh ?? {}
    return (key, params) => {
      const raw = dict[key] ?? key
      if (!params) return raw
      return raw.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
  },
  subscribe() {
    return () => {}
  },
}
const effects = []
const ctx = {
  get(name) {
    if (name === 'locale') return localeApi
    if (name === 'slots') return slotApi
    if (name === 'layout') return { selectPanel() {} }
    if (name === 'uiWorkspace') return { pickDirectory: async () => null }
    return undefined
  },
  effect(fn) {
    const dispose = fn()
    effects.push(typeof dispose === 'function' ? dispose : () => {})
    return () => {}
  },
  inject(names, callback) {
    const scope = {
      slots: slotApi,
      get: ctx.get,
      effect: ctx.effect,
    }
    callback(scope)
    return () => {}
  },
}
plugin.apply(ctx)

const mainPanel = registrations.find((item) => item.options.name === 'main')
const overlay = registrations.find((item) => item.options.name === 'shell.overlay')
check('no top-level sidebar.panellist entry', registrations.every((item) => item.options.name !== 'sidebar.panellist'))
check('no sidebar.panellist.actions entry', registrations.every((item) => item.options.name !== 'sidebar.panellist.actions'))
check('no sidebar.footer.action entry', registrations.every((item) => item.options.name !== 'sidebar.footer.action'))
check('registered main redirect', mainPanel !== undefined && mainPanel.options.key === 'ide-code')
check('registered shell.overlay IDE host', overlay !== undefined && overlay.options.id === 'ide-code-overlay')
check('registered locale dictionary', localeRegistrations.some((item) => item.ns === 'ide-code' && item.dicts.zh !== undefined))
check('injected styles', styleTags.length === 1, String(styleTags.length))

/* ── 组件函数体烟雾渲染（假 hooks；不验证真实渲染结果） ─────────────────── */
function smoke(name, fn) {
  try {
    fn()
    check(`render body: ${name}`, true)
  } catch (error) {
    check(`render body: ${name}`, false, error instanceof Error ? `${error.message}` : String(error))
  }
}

// 调试句柄暴露了 G（也方便浏览器控制台排查）
const G = windowStub.__IDE_CODE__?.G
check('debug handle exposes G', G !== undefined && typeof G === 'object')

check('workspace menu injector exposed', typeof G.installWorkspaceMenuEntry === 'function')
check('IdeApp is a component function', typeof mainPanel.component === 'function')

if (G !== undefined) {
  const tabs = [
    { path: 'src/app.ts', content: 'export const x = 1\n', language: 'typescript', revision: 'r1', dirty: false },
    { path: 'README.md', content: '# hi\n', language: 'markdown', revision: 'r2', dirty: true },
  ]
  const file = { path: 'src/app.ts', content: 'export const x = 1\n', language: 'typescript' }
  const project = { root: '/tmp/ide-smoke', name: 'ide-smoke', isGit: true }
  smoke('Explorer', () => G.Explorer({ root: project.root, activePath: 'src/app.ts', refreshToken: 0, gitStatuses: { 'src/app.ts': 'M' }, onOpenFile() {}, onNewFile() {}, onNewFolder() {}, onRename() {}, onDelete() {} }))
  smoke('Explorer (no project)', () => G.Explorer({ root: null, activePath: null, refreshToken: 0, gitStatuses: {}, onOpenFile() {}, onNewFile() {}, onNewFolder() {}, onRename() {}, onDelete() {} }))
  smoke('GitPanel', () => G.GitPanel({ root: project.root, refreshToken: 0, onStatus() {}, onOpenFile() {}, onChanged() {} }))
  smoke('SshPanel', () => G.SshPanel({ refreshToken: 0, onConnect() {} }))
  smoke('EditorPane (file)', () => G.EditorPane({ tabs, activePath: 'src/app.ts', theme: 'dark', root: project.root, onSelectTab() {}, onCloseTab() {}, onChange() {}, onSave() {}, onCursor() {} }))
  smoke('EditorPane (empty)', () => G.EditorPane({ tabs: [], activePath: null, theme: 'light', root: project.root, onSelectTab() {}, onCloseTab() {}, onChange() {}, onSave() {}, onCursor() {} }))
  smoke('TerminalPane', () => G.TerminalPane({ root: project.root, visible: true, height: 220, theme: 'dark', onToggleHeight() {} }))
  smoke('TerminalPane (no project)', () => G.TerminalPane({ root: null, visible: false, height: 220, theme: 'light', onToggleHeight() {} }))
  smoke('ChatDock', () => G.ChatDock({ project, activeFile: file, selection: { text: 'x = 1', path: 'src/app.ts', line: 1, column: 1 }, theme: 'dark', width: 360, active: false, onInsertCode() {}, onClose() {} }))
  smoke('ChatDock (no project)', () => G.ChatDock({ project: null, activeFile: null, selection: null, theme: 'light', width: 360, active: true, onInsertCode() {} }))
  smoke('OverlayHost (hidden)', () => G.OverlayHost({ useSessions: () => null }))
  smoke('MainRedirect', () => G.MainRedirect({}))
  check('UsageDock exists', typeof G.UsageDock === 'function')
  smoke('UsageDock', () => G.UsageDock({ active: true }))
  check('mode store present', typeof G.mode?.set === 'function' && typeof G.mode?.toggle === 'function' && typeof G.enterIde === 'function')
  check('mode default off', G.mode.get() === false)
  G.mode.set(true)
  check('mode toggle on', G.mode.get() === true && localStorageStub.getItem('ide-code:mode:v1') === '1')
  G.mode.set(false)
}

// 通过 fake hooks 直接调用主组件函数体（会执行 hooks 与首次渲染分支）
try {
  mainPanel.component({
    useSessions: () => null,
    usePanelInfo: () => ({ activePanelId: 'ide-code' }),
  })
  check('render body: IdeApp', true)
} catch (error) {
  check('render body: IdeApp', false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error))
}

/* ── 组件引用检查：h(SomeComponent) 必须是本文件的函数声明或 G.* 挂载 ───────── */
{
  const partFiles = ['10-icons.js', '20-editor.js', '30-terminal.js', '50-panels.js', '55-backdrop.js', '60-dock.js', '90-app.js']
  for (const file of partFiles) {
    let source = ''
    try {
      source = readFileSync(join(root, 'src', 'client', file), 'utf8')
    } catch {
      continue
    }
    const names = [...source.matchAll(/h\(\s*([A-Z][A-Za-z0-9_]*)\s*[,)]/g)].map((match) => match[1])
    for (const name of [...new Set(names)]) {
      const declared = new RegExp(`function\\s+${name}\\b`).test(source)
      const exposed = source.includes(`G.${name} =`) || source.includes(`G.${name}=`)
      check(`component ref ${file}: ${name} 有定义`, declared || exposed, declared || exposed ? '' : '未定义的裸组件引用')
    }
  }
}

/* ── 语言映射：客户端 languageOfPath 与 host LANG_BY_EXT 必须保持一致 ────── */
{
  let ok = false
  let detail = ''
  try {
    const { LANG_BY_EXT: hostTable } = await import('../host/fs.js')
    const { IDE_EXTENSION_LANGUAGE } = await import('../shared/languages.js')
    const hostKeys = Object.keys(hostTable).sort()
    const clientKeys = Object.keys(IDE_EXTENSION_LANGUAGE).sort()
    ok = hostKeys.length === clientKeys.length && hostKeys.every((key, index) => key === clientKeys[index] && hostTable[key] === IDE_EXTENSION_LANGUAGE[key])
    if (!ok) detail = `客户端与 host 语言表不一致：只在客户端 ${clientKeys.filter((key) => !(key in hostTable)).join(',') || '无'}；只在 host ${hostKeys.filter((key) => !(key in IDE_EXTENSION_LANGUAGE)).join(',') || '无'}`
    const mismatches = Object.entries(IDE_EXTENSION_LANGUAGE)
      .filter(([ext, language]) => G.languageOfPath(`demo.${ext}`) !== language)
      .map(([ext]) => ext)
    if (mismatches.length > 0) {
      ok = false
      detail = `languageOfPath 未按共享表解析：${mismatches.join(',')}`
    }
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error)
  }
  check('语言映射：客户端 languageOfPath 与 host LANG_BY_EXT 一致', ok, detail)
  try {
    const hostLanguage = (await import('../host/fs.js')).languageOf
    const cases = [['x.blade.php', 'blade'], ['x.html.liquid', 'liquid'], ['x.j2.html', 'jinja']]
    check('复合扩展名在客户端与 host 同解', cases.every(([path, language]) => typeof G?.languageOfPath === 'function' && G.languageOfPath(path) === language && hostLanguage(path) === language))
  } catch (error) {
    check('复合扩展名在客户端与 host 同解', false, error instanceof Error ? error.message : String(error))
  }
}

/* ── 品牌徽标与 icon.svg 同步：Seal 的几何/配色必须逐项等于仓库根 icon.svg ── */
{
  let ok = false
  let detail = ''
  try {
    const svgGlyphs = [...readFileSync(join(root, 'icon.svg'), 'utf8').matchAll(/<(?:rect|circle|path)\b/g)].length
    const src = readFileSync(join(root, 'src', 'client', '10-icons.js'), 'utf8')
    const sealSource = src.slice(src.indexOf('G.Seal ='), src.indexOf('/** 侧边栏 panel 图标'))
    const sealGlyphs = (sealSource.match(/h\('(?:rect|circle|path)'/g) ?? []).length
    ok = ['ideSealPanel', 'ideSealPrompt', '#63f5c9', '#4fa8ff', 'M31 58 L52 74.5 L31 91', 'x: 62, y: 84, width: 31']
      .every((needle) => sealSource.includes(needle)) && sealGlyphs === svgGlyphs
    if (!ok) detail = `Seal glyph=${sealGlyphs}, svg glyph=${svgGlyphs}`
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error)
  }
  check('品牌徽标 Seal 与 icon.svg 同步', ok, detail)
}

/* ── IDE 专属快捷键（参考 VS Code） ──────────────────────────────────────── */
if (requireSeam('shortcutAction')) {
  const G0 = windowStub.__IDE_CODE__.G
  const mac = G0.isMacPlatform()
  const base = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '', code: '' }
  const mod = (patch) => (mac ? { ...base, metaKey: true, ...patch } : { ...base, ctrlKey: true, ...patch })
  check('shortcut: Cmd/Ctrl+K = clearTerminal', G0.shortcutAction(mod({ key: 'k', code: 'KeyK' })) === 'clearTerminal')
  check('shortcut: Cmd/Ctrl+S = save', G0.shortcutAction(mod({ key: 's', code: 'KeyS' })) === 'save')
  check('shortcut: Cmd/Ctrl+J = toggleTerminal', G0.shortcutAction(mod({ key: 'j', code: 'KeyJ' })) === 'toggleTerminal')
  check('shortcut: Cmd/Ctrl+` = toggleTerminal', G0.shortcutAction(mod({ code: 'Backquote' })) === 'toggleTerminal')
  check('shortcut: Cmd/Ctrl+B = toggleSidebar', G0.shortcutAction(mod({ key: 'b', code: 'KeyB' })) === 'toggleSidebar')
  check('shortcut: Cmd/Ctrl+W = closeTab', G0.shortcutAction(mod({ key: 'w', code: 'KeyW' })) === 'closeTab')
  check('shortcut: Shift+Cmd/Ctrl+E/G/H = panels',
    G0.shortcutAction(mod({ key: 'e', code: 'KeyE', shiftKey: true })) === 'panelExplorer' &&
    G0.shortcutAction(mod({ key: 'g', code: 'KeyG', shiftKey: true })) === 'panelGit' &&
    G0.shortcutAction(mod({ key: 'h', code: 'KeyH', shiftKey: true })) === 'panelSsh')
  check('shortcut: Cmd/Ctrl+Shift+F = panelSearch', G0.shortcutAction(mod({ key: 'f', code: 'KeyF', shiftKey: true })) === 'panelSearch')
  /* macOS 的 ⌘⇧` 属系统「反向切换窗口」，IDE 不能抢占；文档给出的新终端键是 ⌃⇧` */
  check('shortcut: Shift+Cmd/Ctrl+` = newTerminal（非 macOS）', G0.shortcutAction(mod({ code: 'Backquote', shiftKey: true })) === (mac ? null : 'newTerminal'))
  check('shortcut: Cmd/Ctrl+/ = toggle line comment', G0.shortcutAction(mod({ key: '/', code: 'Slash' })) === 'commentLine')
  check('shortcut: Cmd/Ctrl+Shift+/ = shortcuts help', G0.shortcutAction(mod({ key: '/', code: 'Slash', shiftKey: true })) === 'shortcuts')
  check('shortcut: Cmd/Ctrl+T = workspace symbol', G0.shortcutAction(mod({ key: 't', code: 'KeyT' })) === 'workspaceSymbol')
  check('shortcut: Alt+Cmd/Ctrl+T = rerun last task', G0.shortcutAction(mod({ key: 't', code: 'KeyT', altKey: true })) === 'rerunTask')
  {
    const saved = G0.isMacPlatform
    try {
      G0.isMacPlatform = () => true
      check('shortcut: mac Cmd+Shift+T = reopen closed tab', G0.shortcutAction({ ...base, metaKey: true, shiftKey: true, key: 't', code: 'KeyT' }) === 'reopenClosedTab')
      G0.isMacPlatform = () => false
      check('shortcut: Windows Ctrl+Shift+T = reopen closed tab', G0.shortcutAction({ ...base, ctrlKey: true, shiftKey: true, key: 't', code: 'KeyT' }) === 'reopenClosedTab')
      check('shortcut: Windows Alt+Shift+T = run task and Ctrl+Alt+T = rerun task',
        G0.shortcutAction({ ...base, altKey: true, shiftKey: true, key: 't', code: 'KeyT' }) === 'runTask' &&
        G0.shortcutAction({ ...base, ctrlKey: true, altKey: true, key: 't', code: 'KeyT' }) === 'rerunTask')
    } finally {
      G0.isMacPlatform = saved
    }
  }
  check('shortcut: no modifier ignored', G0.shortcutAction({ ...base, key: 'k', code: 'KeyK' }) === null)
  check('shortcut: Alt modifier ignored', G0.shortcutAction(mod({ key: 'k', code: 'KeyK', altKey: true })) === null)
  /* 导航历史键位按平台区分：mac 不能抢 Option+←/→（编辑器按词移动），Win 不能抢 Ctrl+-（缩放）。 */
  const savedIsMac = G0.isMacPlatform
  try {
    G0.isMacPlatform = () => true
    check('shortcut: mac Ctrl+- / Ctrl+Shift+- = navBack / navForward',
      G0.shortcutAction({ ...base, ctrlKey: true, key: '-', code: 'Minus' }) === 'navBack' &&
      G0.shortcutAction({ ...base, ctrlKey: true, shiftKey: true, key: '_', code: 'Minus' }) === 'navForward')
    check('shortcut: mac Option+Arrow still ignored for navigation',
      G0.shortcutAction({ ...base, altKey: true, key: 'ArrowLeft', code: 'ArrowLeft' }) === null)
    G0.isMacPlatform = () => false
    check('shortcut: Windows Alt+Left / Alt+Right = navBack / navForward',
      G0.shortcutAction({ ...base, altKey: true, key: 'ArrowLeft', code: 'ArrowLeft' }) === 'navBack' &&
      G0.shortcutAction({ ...base, altKey: true, key: 'ArrowRight', code: 'ArrowRight' }) === 'navForward')
    check('shortcut: Windows Ctrl+- remains unbound', G0.shortcutAction({ ...base, ctrlKey: true, key: '-', code: 'Minus' }) === null)
  } finally {
    G0.isMacPlatform = savedIsMac
  }
  check('shortcut list has clearTerminal', Array.isArray(G0.SHORTCUTS) && G0.SHORTCUTS.some((entry) => entry.action === 'clearTerminal'))
  check('shortcut list advertises commentLine on primary+/', Array.isArray(G0.SHORTCUTS) && G0.SHORTCUTS.some((entry) => entry.action === 'commentLine' && entry.shift === false && Array.isArray(entry.keys) && entry.keys.join('') === '/'))
  check('shortcut key text renders', mac ? G0.shortcutKeyText(G0.SHORTCUTS[0]) === '⌘S' : G0.shortcutKeyText(G0.SHORTCUTS[0]) === 'Ctrl+S', G0.shortcutKeyText(G0.SHORTCUTS[0]))
  /* 删文件 / 还原改动 / 文件消失时，缓冲区要按路径（含目录前缀）一起丢弃 */
  const dropped = G0.bufferPathsToDrop([{ path: 'dir/a.js' }, { path: 'dir/b/c.js' }, { path: 'dirx.js' }, null], 'dir')
  check('bufferPathsToDrop 覆盖目标与目录下标签', dropped.join('|') === 'dir/a.js|dir/b/c.js', dropped.join('|'))
  /* 说明表曾把 ⌘⇧B/⌘⇧W/⌘⇧/ 写成不带 shift，与真实绑定漂移 */
  check('shortcut 说明表与绑定一致（带 shift）', ['toggleSidebar', 'closeTab', 'shortcuts'].every((action) => {
    const entry = G0.SHORTCUTS.find((item) => item.action === action)
    return entry !== undefined && entry.shift === true
  }))
  /* 帮助弹窗的键位文字与真实 shortcutAction 曾多次漂移：每一项在 mac 与 Windows 键位下都必须映射回自身。 */
  {
    const saved = G0.isMacPlatform
    const bad = []
    const toEvent = (entry, macMode) => {
      const fallback = `${macMode ? `⌘${entry.shift === true ? '⇧' : ''}` : `Ctrl+${entry.shift === true ? 'Shift+' : ''}`}${String(entry.keys?.[0] ?? '').toUpperCase()}`
      const first = String((macMode ? entry.macText : entry.otherText) ?? fallback).split(' / ')[0]
      const ev = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: '', code: '' }
      if (macMode) {
        for (const [mark, field] of [['⌘', 'metaKey'], ['⌃', 'ctrlKey'], ['⌥', 'altKey'], ['⇧', 'shiftKey']]) if (first.includes(mark)) ev[field] = true
      } else {
        for (const part of first.split('+').slice(0, -1)) ev[{ Ctrl: 'ctrlKey', Alt: 'altKey', Shift: 'shiftKey' }[part]] = true
      }
      const token = macMode ? first.replace(/[⌘⌃⌥⇧]/g, '') : first.split('+').slice(-1)[0]
      const named = { '↵': ['Enter', 'Enter'], Enter: ['Enter', 'Enter'], '←': ['ArrowLeft', 'ArrowLeft'], '→': ['ArrowRight', 'ArrowRight'], '`': ['`', 'Backquote'], '/': ['/', 'Slash'], '-': ['-', 'Minus'] }[token]
      if (named !== undefined) { ev.key = named[0]; ev.code = named[1] } else { ev.key = macMode && ev.altKey ? '†' : token.toLowerCase(); ev.code = `Key${token.toUpperCase()}` }
      return ev
    }
    try {
      for (const macMode of [true, false]) {
        G0.isMacPlatform = () => macMode
        for (const entry of G0.SHORTCUTS) if (G0.shortcutAction(toEvent(entry, macMode)) !== entry.action) bad.push(`${macMode ? 'mac' : 'win'}:${entry.action}`)
      }
    } finally {
      G0.isMacPlatform = saved
    }
    check('shortcut 表每一项在 mac 与 Windows 键位下都能映射回自身', bad.length === 0, bad.join(', '))
  }
  /* 回归：1.14.0 把 IDE 快捷键写进 DSH 原生注册表，默认键位与内置命令冲突导致 web boot 失败。
     修复版不得调用 service.register，改为在 IDE 模式下改派内置命令的 resolve。 */
  check('shortcut native: no service.register call', typeof G0.ensureNativeIdeShortcuts === 'undefined')
  if (typeof G0.installShortcutIntegration === 'function' && typeof G0.isWindowsPlatform === 'function') {
    const savedMac = G0.isMacPlatform
    const savedWin = G0.isWindowsPlatform
    const savedMode = G0.mode.get()
    const makeService = (rows) => ({ registry: { commands: new Map(), catalog: { getSnapshot: () => rows } } })
    try {
      G0.mode.set(true)
      G0.isMacPlatform = () => false
      G0.isWindowsPlatform = () => false
      const linuxService = makeService([
        { id: 'session.search', keys: ['Ctrl', 'K'] },
        { id: 'demo.commands', keys: ['Ctrl', 'Shift', 'P'] },
        { id: 'demo.reopen', keys: ['Ctrl', 'Shift', 'T'] },
      ])
      G0.installShortcutIntegration(linuxService)
      check('shortcut catalog: Linux keys redirect session.search/demo.commands/reopen',
        linuxService.__ideCommandActions?.['session.search'] === 'clearTerminal' &&
        linuxService.__ideCommandActions?.['demo.commands'] === 'commands' &&
        linuxService.__ideCommandActions?.['demo.reopen'] === 'reopenClosedTab',
        JSON.stringify(linuxService.__ideCommandActions))
      G0.isWindowsPlatform = () => true
      const windowsService = makeService([
        { id: 'session.search', keys: ['Ctrl', '+', 'K'] },
        { id: 'demo.commands', keys: ['Ctrl', '+', 'Shift', '+', 'P'] },
        { id: 'demo.reopen', keys: ['Ctrl', '+', 'Shift', '+', 'T'] },
      ])
      G0.installShortcutIntegration(windowsService)
      check('shortcut catalog: Windows keys redirect session.search/demo.commands/reopen',
        windowsService.__ideCommandActions?.['session.search'] === 'clearTerminal' &&
        windowsService.__ideCommandActions?.['demo.commands'] === 'commands' &&
        windowsService.__ideCommandActions?.['demo.reopen'] === 'reopenClosedTab',
        JSON.stringify(windowsService.__ideCommandActions))
      G0.isMacPlatform = () => true
      G0.isWindowsPlatform = () => false
      const macService = makeService([{ id: 'demo.reopen', keys: ['⇧', '⌘', 'T'] }])
      G0.installShortcutIntegration(macService)
      check('shortcut catalog: macOS keys redirect reopenClosedTab',
        macService.__ideCommandActions?.['demo.reopen'] === 'reopenClosedTab',
        JSON.stringify(macService.__ideCommandActions))
    } finally {
      G0.isMacPlatform = savedMac
      G0.isWindowsPlatform = savedWin
      G0.mode.set(savedMode)
    }
    /* 回归：DSH 0.3.0-rc.4 内置的五个冲突命令必须经 resolve 改派，且不能新增原生注册。 */
    {
      const savedMac = G0.isMacPlatform
      const savedWin = G0.isWindowsPlatform
      const savedMode = G0.mode.get()
      const savedQuery = documentStub.querySelector
      const savedDispatch = windowStub.__ideIdeShortcutDispatch
      let nativeRegisterCalls = 0
      let disposedStale = 0
      const originalCalls = []
      const dispatched = []
      const conflictRows = [
        { id: 'session.search', keys: ['⌘', 'K'] },
        { id: 'workspace.files', keys: ['⌘', 'P'] },
        { id: 'browser.new', keys: ['⌘', 'T'] },
        { id: 'session.toggleRead', keys: ['⇧', '⌘', 'U'] },
        { id: 'pane.fullscreen.toggle', keys: ['⌥', '⌘', 'Enter'] },
      ]
      const commands = new Map(conflictRows.map((row) => [row.id, {
        id: row.id,
        resolve: () => ({ status: 'handled', run: () => originalCalls.push(row.id) }),
      }]))
      const fakeService = {
        register() { nativeRegisterCalls += 1; throw new Error('conflicting native register must not be called') },
        __ideNativeShortcutDisposers: [() => { disposedStale += 1 }, () => { disposedStale += 1 }],
        registry: {
          commands,
          catalog: { getSnapshot: () => conflictRows, subscribe: () => {} },
          dispatch: () => ({ status: 'pass' }),
        },
      }
      try {
        G0.isMacPlatform = () => true
        G0.isWindowsPlatform = () => false
        G0.mode.set(true)
        documentStub.querySelector = (selector) => selector === '.ide-overlay-root' ? {} : null
        windowStub.__ideIdeShortcutDispatch = (action) => { dispatched.push(action) }
        G0.installShortcutIntegration(fakeService)
        const savedActive = documentStub.activeElement
        documentStub.activeElement = { closest: (selector) => selector === '.monaco-editor' ? {} : null }
        const monacoPass = fakeService.registry.dispatch({ meta: true, control: false, shift: false, alt: false, key: 'k', code: 'KeyK', repeat: false }, {}, () => {})
        check('Monaco 聚焦时 Cmd/Ctrl+K 不被 IDE 改派为 clearTerminal', monacoPass?.status === 'pass' && dispatched.length === 0, JSON.stringify(monacoPass))
        documentStub.activeElement = savedActive
        const expected = {
          'session.search': 'clearTerminal',
          'workspace.files': 'quickOpen',
          'browser.new': 'workspaceSymbol',
          'session.toggleRead': 'panelSsh',
          'pane.fullscreen.toggle': 'insertSelectionRef',
        }
        const mapped = Object.entries(expected).every(([id, action]) => fakeService.__ideCommandActions?.[id] === action)
        for (const id of Object.keys(expected)) {
          const result = commands.get(id).resolve({ region: 'page', modal: null, target: null })
          if (result?.status === 'handled') result.run()
        }
        check('shortcut conflict: five built-in commands mapped by catalog keys', mapped, JSON.stringify(fakeService.__ideCommandActions))
        check('shortcut conflict: IDE dispatch replaces built-ins, original not run',
          dispatched.join('|') === 'clearTerminal|quickOpen|workspaceSymbol|panelSsh|insertSelectionRef' && originalCalls.length === 0,
          JSON.stringify({ dispatched, originalCalls }))
        check('shortcut conflict: no native register, stale 1.14.0 disposers released',
          nativeRegisterCalls === 0 && disposedStale === 2, JSON.stringify({ nativeRegisterCalls, disposedStale }))
        G0.mode.set(false)
        const nativeResult = commands.get('workspace.files').resolve({ region: 'page', modal: null, target: null })
        nativeResult.run()
        check('shortcut conflict: classic mode restores built-in command',
          nativeResult?.status === 'handled' && originalCalls.join('|') === 'workspace.files' && dispatched.length === 5,
          JSON.stringify({ originalCalls, dispatched }))
      } finally {
        G0.isMacPlatform = savedMac
        G0.isWindowsPlatform = savedWin
        G0.mode.set(savedMode)
        documentStub.querySelector = savedQuery
        if (savedDispatch === undefined) delete windowStub.__ideIdeShortcutDispatch
        else windowStub.__ideIdeShortcutDispatch = savedDispatch
      }
    }
  }
}

/* 打开文件时要把目录交给 project.open：根路径与盘符根不能被切错 */
{
  const G0 = windowStub.__IDE_CODE__?.G
  check('parentDirOf 保留 POSIX 根', G0.parentDirOf('/notes.txt') === '/', G0.parentDirOf('/notes.txt'))
  check('parentDirOf 保留 Windows 盘符根', G0.parentDirOf('D:\\notes.txt', true) === 'D:\\', G0.parentDirOf('D:\\notes.txt', true))
  check('parentDirOf 取普通文件的父目录', G0.parentDirOf('/Users/me/notes.txt') === '/Users/me', G0.parentDirOf('/Users/me/notes.txt'))
  check('parentDirOf 无分隔符时原样返回', G0.parentDirOf('notes.txt') === 'notes.txt', G0.parentDirOf('notes.txt'))
}

/* 平台探测：桌面注入的 dataset.platform 与 navigator.platform 都要覆盖 */
{
  const G0 = windowStub.__IDE_CODE__?.G
  const savedPlatform = navigatorStub.platform
  const savedDataset = documentStub.documentElement.dataset.platform
  try {
    documentStub.documentElement.dataset.platform = 'darwin'
    navigatorStub.platform = 'MacIntel'
    check('isWindowsPlatform: darwin → false', G0.isWindowsPlatform() === false, navigatorStub.platform)
    documentStub.documentElement.dataset.platform = 'win32'
    navigatorStub.platform = 'Win32'
    check('isWindowsPlatform: win32 → true', G0.isWindowsPlatform() === true, navigatorStub.platform)
  } finally {
    navigatorStub.platform = savedPlatform
    if (savedDataset === undefined) delete documentStub.documentElement.dataset.platform
    else documentStub.documentElement.dataset.platform = savedDataset
  }
}

/* ── 跳转历史（后退/前进 + 按项目隔离） ─────────────────────────────────── */
if (requireSeam('createNavigationHistory')) {
  const G0 = windowStub.__IDE_CODE__.G
  const nav = G0.createNavigationHistory(3)
  const a = { path: 'a.js', line: 1, column: 1 }
  const b = { path: 'a.js', line: 20, column: 5 }
  const c = { path: 'b.js', line: 3, column: 2 }
  const d = { path: 'c.js', line: 8, column: 1 }
  const e = { path: 'd.js', line: 9, column: 1 }
  check('nav: record pushes departure and enables back', nav.record('r1', a, b) === true && nav.availability('r1').back === true && nav.availability('r1').forward === false)
  check('nav: same departure/target is not recorded', nav.record('r1', a, a) === false && nav.peekBack('r1').path === 'a.js')
  nav.record('r1', b, c)
  const wentBack = nav.commitBack('r1', c)
  check('nav: back pops nearest departure and fills forward', wentBack?.line === 20 && nav.peekBack('r1').line === 1 && nav.peekForward('r1').path === 'b.js' && nav.availability('r1').back === true)
  const wentForward = nav.commitForward('r1', b)
  check('nav: forward returns to prior current', wentForward?.path === 'b.js' && nav.peekBack('r1').line === 20 && nav.availability('r1').forward === false)
  nav.commitBack('r1', c)
  check('nav: record clears forward stack', nav.record('r1', b, e) === true && nav.availability('r1').forward === false && nav.peekBack('r1').line === 20)
  nav.record('r1', c, d)
  check('nav: cap trims oldest entries', nav.record('r1', d, e) === true && nav.commitBack('r1', e)?.line === 8 && nav.commitBack('r1', d)?.line === 3 && nav.commitBack('r1', c)?.line === 20 && nav.peekBack('r1') === null)
  check('nav: projects keep isolated histories', nav.record('r2', d, e) === true && nav.peekBack('r2').path === 'c.js' && nav.availability('r3').back === false)
  check('nav: invalid departure ignored', nav.record('r2', null, e) === false && nav.peekBack('r2').path === 'c.js')
  check('nav: keyboard entries present in help and command palette',
    ['navBack', 'navForward'].every((action) => G0.SHORTCUTS.some((entry) => entry.action === action) && G0.COMMAND_ENTRIES.some((entry) => entry[0] === action)))
}

/* ── Git Graph 泳道布局 ─────────────────────────────────────────────────── */
if (requireSeam('gitGraphLayout')) {
  const G0 = windowStub.__IDE_CODE__.G
  /* 直接执行客户端源码，避免测试只覆盖尚未重建的 client.js 产物。 */
  const graphG = {}
  new Function('G', readFileSync(join(root, 'src/client/46-gitgraph.js'), 'utf8'))(graphG)
  const layout = graphG.gitGraphLayout([
    { hash: 'c3', parents: ['c2'], subject: 'third' },
    { hash: 'c2', parents: ['c1', 'b1'], subject: 'merge' },
    { hash: 'c1', parents: [], subject: 'first' },
    { hash: 'b1', parents: ['c1'], subject: 'branch' },
  ])
  check('gitGraphLayout rows', layout.rows.length === 4 && layout.laneCount >= 2)
  check('gitGraphLayout hashRow', layout.hashRow.get('c1') === 2 && layout.hashRow.get('c3') === 0)
  check('gitGraphLayout merge row', layout.rows[1].commit.parents.length === 2 && layout.rows[1].lane === 0)
  check('gitGraphLayout merge fixture lanes unchanged',
    layout.laneCount === 2 &&
    JSON.stringify(layout.rows.map((row) => [row.lane, row.lanesBefore, row.lanesAfter])) ===
      JSON.stringify([[0, ['c3'], ['c2']], [0, ['c2'], ['c1', 'b1']], [0, ['c1', 'b1'], [null, 'b1']], [1, [null, 'b1'], []]]))
  const linear = graphG.gitGraphLayout([
    { hash: 'c', parents: ['b'] },
    { hash: 'b', parents: ['a'] },
    { hash: 'a', parents: [] },
  ])
  check('gitGraphLayout linear lanes unchanged',
    linear.laneCount === 1 &&
    JSON.stringify(linear.rows.map((row) => [row.lane, row.lanesBefore, row.lanesAfter])) ===
      JSON.stringify([[0, ['c'], ['b']], [0, ['b'], ['a']], [0, ['a'], []]]))
  const merge = graphG.gitGraphLayout([
    { hash: 'M', parents: ['A', 'B'] },
    { hash: 'B', parents: [] },
    { hash: 'A', parents: [] },
  ])
  check('gitGraphLayout merge lanes unchanged',
    merge.laneCount === 2 &&
    JSON.stringify(merge.rows.map((row) => [row.lane, row.lanesBefore, row.lanesAfter])) ===
      JSON.stringify([[0, ['M'], ['A', 'B']], [1, ['A', 'B'], ['A']], [0, ['A'], []]]))
  const repro = graphG.gitGraphLayout([
    { hash: 'M', parents: ['A', 'B'] },
    { hash: 'C', parents: ['B'] },
    { hash: 'B', parents: ['A'] },
    { hash: 'A', parents: [] },
  ])
  check('gitGraphLayout repro lanes deduplicated',
    repro.laneCount === 3 &&
    JSON.stringify(repro.rows.map((row) => [row.lane, row.lanesBefore, row.lanesAfter])) ===
      JSON.stringify([
        [0, ['M'], ['A', 'B', 'C']],
        [2, ['A', 'B', 'C'], ['A', 'B']],
        [1, ['A', 'B'], ['A']],
        [0, ['A'], []],
      ]))
  const activePending = (lanes) => lanes.filter((hash) => hash !== null)
  check('gitGraphLayout repro has no duplicate active lanes',
    repro.rows.every((row) => {
      const before = activePending(row.lanesBefore)
      const after = activePending(row.lanesAfter)
      return new Set(before).size === before.length && new Set(after).size === after.length
    }))
  check('gitGraphLayout repro parents connect to expected lanes',
    repro.rows.every((row, rowIndex) => (row.commit.parents ?? []).every((parent) => {
      const targetRow = repro.hashRow.get(parent)
      const targetLane = targetRow === undefined ? -1 : repro.rows[targetRow].lane
      return targetRow > rowIndex && (targetLane === row.lane || row.lanesAfter[targetLane] === parent)
    })))
  /* merge 第二父连线（RED）：criss-cross merge 下应落到下一行实际泳道，而非父提交自身行泳道 */
  const cross = graphG.gitGraphLayout([
    { hash: 'c3', parents: ['c2', 'c1'] },
    { hash: 'c2', parents: ['c1', 'c0'] },
    { hash: 'c1', parents: ['c0'] },
    { hash: 'c0', parents: [] },
  ])
  check('gitGraphParentLane uses next-row lane for second parent',
    graphG.gitGraphParentLane(cross.rows[0], 'c1', cross.rows, cross.hashRow) === 1 &&
    graphG.gitGraphParentLane(cross.rows[0], 'c2', cross.rows, cross.hashRow) === 0,
    `c1=${graphG.gitGraphParentLane(cross.rows[0], 'c1', cross.rows, cross.hashRow)} c2=${graphG.gitGraphParentLane(cross.rows[0], 'c2', cross.rows, cross.hashRow)}`)
  /* 新泳道压缩保留 c0 在 0 列：上一行 c1 的父提交属于下一行 lanesAfter，不再被旧压缩推到 1 列 */
  check('gitGraphParentLane uses next-row parent lane without compression drift',
    graphG.gitGraphParentLane(cross.rows[2], 'c0', cross.rows, cross.hashRow) === 0)
  check('gitGraphParentLane falls back to hashRow when parent absent from next row',
    graphG.gitGraphParentLane({ lanesAfter: [] }, 'c0', cross.rows, cross.hashRow) === cross.rows[cross.hashRow.get('c0')].lane)

  const single = graphG.gitGraphLayout([{ hash: 'a', parents: [] }])
  check('gitGraphLayout single commit', single.laneCount === 1 && single.rows[0].lane === 0)
  smoke('GitGraphView (no project)', () => G0.GitGraphView({ root: null, refreshToken: 0 }))
  check('LineHistoryView exported', typeof G0.LineHistoryView === 'function')
  const patchRows = G0.historyPatchRows('diff --git a/f b/f\nindex 111..222 100644\n--- a/f\n+++ b/f\n@@ -2,2 +2,2 @@\n ctx\n-old\n+new\n')
  check('historyPatchRows kinds', patchRows.filter((row) => row.kind === 'meta').length === 4
    && patchRows.filter((row) => row.kind === 'hunk').length === 1
    && patchRows.some((row) => row.kind === 'add' && row.text === '+new')
    && patchRows.some((row) => row.kind === 'del' && row.text === '-old'))
  check('historyPatchRows empty', G0.historyPatchRows('').length === 0 && G0.historyPatchRows(undefined).length === 0)
  /* hunk 内以 '-- '/'++ ' 开头的内容行拼上前缀就是 '--- '/'+++ '，不能被当成文件头丢掉 */
  const commentRows = G0.historyPatchRows('diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n--- old sql comment\n+++ new sql comment\n ctx\n')
  check('historyPatchRows hunk 内注释行仍按增删着色', commentRows.filter((row) => row.kind === 'meta').length === 4
    && commentRows.some((row) => row.kind === 'del' && row.text === '--- old sql comment')
    && commentRows.some((row) => row.kind === 'add' && row.text === '+++ new sql comment'))
  smoke('LineHistoryView (no project)', () => G0.LineHistoryView({ root: null, path: '', start: 1, end: 1 }))
  smoke('LineHistoryView (no commits)', () => G0.LineHistoryView({ root: '/proj', path: 'src/a.ts', start: 2, end: 4, commits: [] }))
}

/* ── 代码区跟随滑动变祖配色（Monaco 动态主题 + 调色板 store） ─────────────── */
if (requireSeam('paletteStore')) {
  const G0 = windowStub.__IDE_CODE__.G
  const seen = []
  const off = G0.paletteStore.subscribe((value) => seen.push(value))
  const first = { bg: 'rgb(30, 28, 24)' }
  G0.paletteStore.set(first)
  check('palette store publishes', seen.length === 1 && seen[0] === first)
  off()
  G0.paletteStore.set({ bg: 'rgb(1, 2, 3)' })
  check('palette store unsubscribe', seen.length === 1)
  const internals = G0.EditorPane?.internals
  check('editor internals expose skinMonacoTheme', typeof internals?.skinMonacoTheme === 'function')
  const darkSkin = internals.skinMonacoTheme({
    bg: 'rgb(30, 28, 24)', text: 'rgb(236, 238, 241)', textDim: 'rgb(160, 160, 160)',
    layer: 'rgb(50, 48, 44)', layer2: 'rgb(60, 57, 52)', accent: 'rgb(193, 154, 73)', isDark: true,
  })
  check('skin monaco theme dark generated', darkSkin !== null && darkSkin.data.base === 'vs-dark' && darkSkin.data.colors['editor.background'] === '#1e1c18', JSON.stringify(darkSkin?.data?.colors?.['editor.background']))
  check('skin monaco theme uses accent for cursor/selection', darkSkin.data.colors['editorCursor.foreground'] === '#c19a49' && String(darkSkin.data.colors['editor.selectionBackground']).startsWith('#c19a49'), darkSkin.data.colors['editorCursor.foreground'])
  check('skin monaco theme uses skin foreground', darkSkin.data.colors['editor.foreground'] === '#eceef1')
  const lightSkin = internals.skinMonacoTheme({
    bg: 'rgb(248, 248, 244)', text: 'rgb(24, 26, 30)', textDim: 'rgb(92, 98, 106)',
    layer: 'rgb(238, 239, 235)', layer2: 'rgb(224, 224, 218)', accent: 'rgb(181, 43, 36)', isDark: false,
  })
  check('skin monaco theme light generated', lightSkin !== null && lightSkin.data.base === 'vs' && lightSkin.data.colors['editor.background'] === '#f8f8f4')
  check('skin monaco theme rejects empty palette', internals.skinMonacoTheme(null) === null && internals.skinMonacoTheme({}) === null)
}

/* ── 梁圣皮肤背景读取（皮肤 DOM/样式 → IDE 背景层） ─────────────────────── */
if (requireSeam('__backdrop')) {
  const B = windowStub.__IDE_CODE__.G.__backdrop
  check('backdrop unavailable without skin', B.read().available === false)
  const skinImg = { src: 'https://127.0.0.1/plugins/skin/assets/portrait-source-v2/stage-02.webp', currentSrc: '' }
  const skinNode = {
    getAttribute(name) {
      return name === 'data-media' ? 'sequence' : name === 'data-mask' ? 'on' : null
    },
    querySelector() {
      return skinImg
    },
  }
  documentStub.querySelector = (selector) => (selector === '.liang-skin-backdrop' ? skinNode : null)
  documentStub.body.hasAttribute = (name) => name === 'data-liang-skin'
  windowStub.getComputedStyle = (element) => {
    if (element === skinNode) return { backgroundColor: 'rgb(24, 26, 30)', backgroundImage: 'none' }
    return { display: 'block', opacity: '0.62', transform: 'matrix(1.5, 0, 0, 1.5, 0, 0)' }
  }
  const meta = B.read()
  check('backdrop reads skin meta', meta.available === true && meta.pageColor === 'rgb(24, 26, 30)' && meta.portraitSrc.endsWith('stage-02.webp'), JSON.stringify(meta))
  check('backdrop reads portrait opacity/scale', Math.abs(meta.portraitOpacity - 0.62) < 1e-6 && Math.abs(meta.portraitScale - 1.5) < 1e-6, JSON.stringify(meta))
  check('backdrop reads mask flag', meta.mask === true)
  const G2 = windowStub.__IDE_CODE__.G
  const rendered = G2.SkinBackdrop({ meta, enabled: true })
  check('backdrop renders layer', rendered !== null && rendered.type === 'div' && rendered.props.className === 'ide-backdrop')
  check('backdrop renders portrait image', JSON.stringify(rendered.children).includes('ide-backdrop-portrait'))
  check('backdrop disabled renders nothing', G2.SkinBackdrop({ meta, enabled: false }) === null)
  const strong = G2.SkinBackdrop({ meta, enabled: true, strength: 30 })
  const strongImg = strong.children.find((child) => child !== null && child.props !== undefined && child.props.className === 'ide-backdrop-portrait')
  check('backdrop strength scales portrait opacity', strongImg !== undefined && Math.abs(strongImg.props.style.opacity - 0.3) < 1e-6, JSON.stringify(strongImg?.props?.style))
  const slider = G2.BackdropStrengthSlider({ value: 42, onChange() {}, onReset() {} })
  check('strength slider renders range input', slider.props.className === 'ide-strength' && slider.children[1].props.type === 'range' && slider.children[1].props.value === 42)
  check('strength pref persists', (() => {
    G2.backdropStrengthPref.set(66)
    const stored = G2.backdropStrengthPref.get()
    G2.backdropStrengthPref.set(null)
    return stored === 66 && G2.backdropStrengthPref.get() === null
  })())
  // 还原桩
  documentStub.querySelector = () => null
  documentStub.body.hasAttribute = () => false
  delete windowStub.getComputedStyle
}

/* ── 滑动变祖「31 档细分」：只开一次、可读回、写 marker ─────────────────── */
if (requireSeam('ensureSkinFineStops')) {
  const G3 = windowStub.__IDE_CODE__.G
  localStorageStub.removeItem('dsh-liang-intensity-skin.settings.v1')
  localStorageStub.removeItem('ide-code:skin-fine-stops:v1')
  const first = G3.ensureSkinFineStops()
  check('fine stops applied on first run', first.applied === true, JSON.stringify(first))
  check('fine stops readable', G3.readSkinFineStops() === true)
  check('fine stops keeps other defaults', (() => {
    const raw = localStorageStub.getItem('dsh-liang-intensity-skin.settings.v1')
    const record = raw === null ? null : JSON.parse(raw)
    return record !== null && record.version === 1 && record.values.fineStopsEnabled === true && record.values.bindEffort === true && record.values.hideSlider === false
  })())
  const second = G3.ensureSkinFineStops()
  check('fine stops applied only once', second.applied === false, JSON.stringify(second))
  localStorageStub.removeItem('dsh-liang-intensity-skin.settings.v1')
  localStorageStub.removeItem('ide-code:skin-fine-stops:v1')
}

/* ── 不透明配色（皮肤把主题 token 变透明时的适配） ────────────────────── */
if (requireSeam('__palette')) {
  const P = windowStub.__IDE_CODE__.G.__palette
  const rgb = P.parseCssColor('rgba(10, 20, 30, 0.5)')
  check('palette parses rgba', rgb !== null && rgb[0] === 10 && rgb[1] === 20 && rgb[2] === 30 && Math.abs(rgb[3] - 0.5) < 1e-6, JSON.stringify(rgb))
  check('palette parses transparent', (P.parseCssColor('transparent') ?? [1])[3] === 0)
  check('palette parses hex', JSON.stringify(P.parseCssColor('#ff8800')) === JSON.stringify([255, 136, 0, 1]))
  const mixed = P.compositeColor([255, 255, 255, 0.5], [0, 0, 0, 1])
  check('palette composites translucent over opaque', mixed[0] === 128 && mixed[1] === 128 && mixed[2] === 128 && mixed[3] === 1, JSON.stringify(mixed))
  const opaque = P.compositeColor([10, 20, 30, 0], [200, 100, 50, 1])
  check('palette treats transparent as backdrop', opaque[0] === 200 && opaque[1] === 100 && opaque[2] === 50)
  const fallback = P.resolveSolidPalette(null)
  check('palette fallback returns opaque bg', P.parseCssColor(fallback.bg)?.[3] === 1 && P.parseCssColor(fallback.layer)?.[3] === 1 && P.parseCssColor(fallback.overlay)?.[3] === 1, JSON.stringify(fallback))
}

/* ── 停靠逻辑：官方会话浮到右侧 AI 栏 / 还原 / 定位修正 ─────────────────── */
if (requireSeam('__dock')) {
  const D = windowStub.__IDE_CODE__.G.__dock

  function fakeElement(kind, rect, offset) {
    const attributes = new Map()
    const style = {
      setProperty(name, value) {
        style[name] = value
      },
      removeProperty(name) {
        delete style[name]
      },
    }
    const node = {
      style,
      getBoundingClientRect() {
        if (kind === 'host') return { ...rect }
        const left = Number.parseFloat(style.left || '0') + (offset?.x ?? 0)
        const top = Number.parseFloat(style.top || '0') + (offset?.y ?? 0)
        return { left, top, width: Number.parseFloat(style.width || String(rect.width)), height: Number.parseFloat(style.height || String(rect.height)) }
      },
      getAttribute(name) {
        return attributes.has(name) ? attributes.get(name) : null
      },
      setAttribute(name, value) {
        attributes.set(name, String(value))
      },
      removeAttribute(name) {
        if (name === 'style') {
          for (const key of Object.keys(style)) {
            if (key !== 'setProperty' && key !== 'removeProperty') delete style[key]
          }
        }
        attributes.delete(name)
      },
    }
    return node
  }

  const conversation = fakeElement('target', { left: 0, top: 0, width: 0, height: 0 })
  const host = fakeElement('host', { left: 800, top: 44, width: 360, height: 700 })
  const saved = D.snapshot(conversation)
  check('dock snapshot before place', saved.style === null && saved.dock === null)
  check('dock placement succeeds', D.placeDockedConversation(conversation, host) === true)
  check('dock uses fixed positioning', conversation.style.position === 'fixed')
  check('dock aligns to host rect', conversation.style.left === '800px' && conversation.style.top === '44px' && conversation.style.width === '360px' && conversation.style.height === '700px', JSON.stringify(conversation.style))
  check('dock z-index above frame overlay layer', Number(conversation.style.zIndex) > 20, conversation.style.zIndex)
  check('dock narrow-width custom props', conversation.style['--dsh-chat-user-width'] === 'calc(100% - 24px)' && conversation.style['--dsh-conversation-column-width'] === '360px')
  check('dock marker attribute', conversation.getAttribute('data-ide-dock') === '1')
  D.restore(conversation, saved)
  check('undock removes marker', conversation.getAttribute('data-ide-dock') === null)
  check('undock clears inline styles', Object.keys(conversation.style).filter((key) => key !== 'setProperty' && key !== 'removeProperty').length === 0, JSON.stringify(Object.keys(conversation.style)))

  documentStub.querySelector = (selector) => (selector === '[data-conversation-scroll]' ? { closest: () => conversation } : null)
  check('finder locates conversation root', D.findConversationRoot() === conversation)
  documentStub.querySelector = () => null
  check('finder returns null without conversation', D.findConversationRoot() === null)

  // position:fixed 被祖先 transform 影响时的补偿
  const shiftedConversation = fakeElement('target', { left: 0, top: 0, width: 0, height: 0 }, { x: -120, y: -40 })
  const host2 = fakeElement('host', { left: 700, top: 40, width: 380, height: 640 })
  const saved2 = D.snapshot(shiftedConversation)
  D.placeDockedConversation(shiftedConversation, host2)
  const actual = shiftedConversation.getBoundingClientRect()
  check('dock corrects transformed containing block', Math.abs(actual.left - 700) <= 1 && Math.abs(actual.top - 40) <= 1, JSON.stringify(actual))
  D.restore(shiftedConversation, saved2)
}

/* ── 第一/二梯队新增的纯函数（快速打开 / 命令面板 / 冲突合并 / 任务 / 终端链接） ── */
{
  check('fuzzy matches subsequence', G.fuzzyScore('abc', 'src/app/big-component.js') > 0)
  check('fuzzy rejects out-of-order chars', G.fuzzyScore('cba', 'abc') === 0)
  check('fuzzy prefers prefix matches', G.fuzzyScore('app', 'app.js') > G.fuzzyScore('app', 'vendor/xapp.js'))
  check('pickerFilter empty query returns list', G.pickerFilter([{ id: 'a', label: 'a' }], '', 'fuzzy').length === 1)
  check('pickerFilter keeps matching item only', G.pickerFilter([{ id: 'a', label: 'alpha' }, { id: 'b', label: 'beta' }], 'alp', 'fuzzy').map((item) => item.id).join(',') === 'a')
  check('pickerFilter text mode uses label', G.pickerFilter([{ id: 'a', label: '运行任务' }], '运行', 'text').length === 1)
  const symItems = G.workspaceSymbolItems({ symbols: [
    { name: 'main', kind: 12, container: 'main', path: 'main.go', line: 3, column: 1 },
    { name: 'bad', path: '', line: 1, column: 1 },
    null,
    { name: 'helper', container: '', path: 'src/util.go', line: 0, column: 2.9 },
  ] })
  check('workspaceSymbolItems filters bad entries and clamps positions',
    symItems.length === 2 && symItems[0].label === 'main' && symItems[0].detail === 'main · main.go' && symItems[0].hint === '3:1'
    && symItems[1].label === 'helper' && symItems[1].detail === 'src/util.go' && symItems[1].line === 1 && symItems[1].column === 2 && symItems[1].path === 'src/util.go',
    JSON.stringify(symItems))
  check('workspaceSymbolItems tolerates missing symbols', Array.isArray(G.workspaceSymbolItems(null)) && G.workspaceSymbolItems(null).length === 0)
  check('workspace symbol language uses only external LSP languages',
    G.ideWorkspaceSymbolLanguage({ path: 'main.go', language: 'go' }) === 'go'
    && G.ideWorkspaceSymbolLanguage({ path: 'app.py' }) === 'python'
    && G.ideWorkspaceSymbolLanguage({ path: 'whatever.txt', language: 'rust' }) === 'rust'
    && G.ideWorkspaceSymbolLanguage({ path: 'x.js', language: 'javascript' }) === ''
    && G.ideWorkspaceSymbolLanguage({ path: 'README.md' }) === ''
    && G.ideWorkspaceSymbolLanguage(null) === '')

  const conflict = [
    'header',
    '<<<<<<< HEAD',
    'mine',
    '=======',
    'theirs',
    '>>>>>>> feature',
    'footer',
  ].join('\n')
  check('conflict merge keeps ours', G.resolveConflictText(conflict, 'ours') === 'header\nmine\nfooter')
  check('conflict merge keeps theirs', G.resolveConflictText(conflict, 'theirs') === 'header\ntheirs\nfooter')
  check('conflict merge keeps both', G.resolveConflictText(conflict, 'both') === 'header\nmine\ntheirs\nfooter')
  const withBase = ['<<<<<<< HEAD', 'mine', '||||||| base', 'old', '=======', 'theirs', '>>>>>>> x'].join('\n')
  check('conflict merge drops diff3 base section', G.resolveConflictText(withBase, 'ours') === 'mine')
  check('conflict diff3 theirs keeps their side', G.resolveConflictText(withBase, 'theirs') === 'theirs')
  check('conflict diff3 both keeps both sides', G.resolveConflictText(withBase, 'both') === 'mine\ntheirs')
  check('conflict merge returns null without markers', G.resolveConflictText('plain text', 'ours') === null)
  check('conflict merge refuses truncated block', G.resolveConflictText('<<<<<<< HEAD\nmine', 'ours') === null)
  /* 正文里恰好 7 个 = 的行（setext 标题）在冲突块之外，不能被当成坏标记：否则整次合并对该文件永久失败 */
  const withSetext = ['title', '=======', '<<<<<<< HEAD', 'mine', '=======', 'theirs', '>>>>>>> x'].join('\n')
  check('conflict merge keeps setext ===== line outside block', G.resolveConflictText(withSetext, 'ours') === 'title\n=======\nmine')
  /* 单侧十几万行时 out.push(...lines) 会超 V8 参数上限抛 RangeError，必须逐行 push */
  const bigBlock = `<<<<<<< HEAD\n${'x\n'.repeat(130000)}=======\ntheirs\n>>>>>>> x\n`
  let bigMerge = null
  try {
    bigMerge = G.resolveConflictText(bigBlock, 'ours')
  } catch {
    bigMerge = null
  }
  check('conflict merge survives oversized conflict side', bigMerge !== null && bigMerge.split('\n').length === 130001)

  const tasks = G.taskItemsFromManifests(
    JSON.stringify({ scripts: { build: 'vite build', test: ['a', 'b'] } }),
    JSON.stringify({ scripts: { 'cs-fix': 'php-cs-fixer fix' } }),
  )
  check('task list reads npm scripts', tasks.some((item) => item.id === 'npm run build'))
  check('task list keeps array scripts', tasks.some((item) => item.id === 'npm run test' && item.detail === 'a && b'))
  check('task list reads composer scripts', tasks.some((item) => item.id === 'composer run-script cs-fix'))
  check('task list tolerates broken json', G.taskItemsFromManifests('{oops', '').length === 0)
  const makeTargets = G.makeTaskTargets('# comment\n.PHONY: test\nVAR := x\nbuild: deps\n\t@echo build\ntest: build\n\t@echo test\n%.o: %.c\n')
  check('make targets pick column-zero targets only', makeTargets.join('|') === 'build|test', makeTargets.join('|'))
  const projectTasks = G.taskItemsFromProject({
    packageText: JSON.stringify({ scripts: { dev: 'vite' } }),
    composerText: '',
    makefileText: 'build: deps\n\t@echo build\ntest: build\n\t@echo test\n',
    files: ['package.json', 'packages/web/package.json', 'apps/api/pyproject.toml', 'go.mod', 'Cargo.toml', 'src/a.py'],
    manifests: [
      { path: 'packages/web/package.json', text: JSON.stringify({ name: 'web', scripts: { build: 'vite build' } }) },
      { path: 'node_modules/x/package.json', text: JSON.stringify({ scripts: { bad: 'x' } }) },
    ],
  })
  check('task list keeps root scripts', projectTasks.some((item) => item.id === 'npm run dev'))
  check('task list reads Makefile targets', projectTasks.some((item) => item.id === 'make build') && projectTasks.some((item) => item.id === 'make test'))
  check('task list reads workspace package scripts with prefix', projectTasks.some((item) => item.id === 'npm --prefix "packages/web" run "build"' && item.label === 'web · build'))
  check('task list ignores node_modules manifests', !projectTasks.some((item) => item.id.includes('node_modules')))
  /* 只有 Windows 用 python（官方安装器提供）；macOS 与只带 python3 的 Linux 用 python3 */
  const expectedPytest = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() ? 'python -m pytest' : 'python3 -m pytest'
  check('task list adds pytest entry for python projects', projectTasks.some((item) => item.id === expectedPytest))
  check('task list adds go and cargo test entries', projectTasks.some((item) => item.id === 'go test ./...') && projectTasks.some((item) => item.id === 'cargo test'))
  check('task list dedupes ids', new Set(projectTasks.map((item) => item.id)).size === projectTasks.length)

  const links = G.ideTermLinksIn('Error at src/app/foo.php:12:5 and /Users/x/bar.md:3, at 12:30')
  check('terminal link finds file:line:col', links.length === 2 && links[0].path === 'src/app/foo.php' && links[0].line === 12 && links[0].column === 5)
  check('terminal link accepts absolute path', links[1].path === '/Users/x/bar.md' && links[1].column === 1)
  check('terminal link ignores timestamps', G.ideTermLinksIn('build finished at 12:30:44').length === 0)
  check('terminal link ignores urls', G.ideTermLinksIn('https://example.com/a.php:1').length === 0)
  const multiDot = G.ideTermLinksIn('at src/views/home.blade.php:12:3')
  check('terminal link keeps multi-dot filename', multiDot.length === 1 && multiDot[0].path === 'src/views/home.blade.php' && multiDot[0].line === 12 && multiDot[0].column === 3)
  /* Windows 侧回归：反斜杠相对路径、`C:\` 与 `C:/` 盘符绝对路径都要可点 */
  const winRel = G.ideTermLinksIn('at src\\app\\foo.php:7')
  check('terminal link accepts backslash relative path', winRel.length === 1 && winRel[0].path === 'src\\app\\foo.php' && winRel[0].line === 7)
  const winAbs = G.ideTermLinksIn('Error at C:\\Users\\x\\bar.js:4:2 and C:/Users/x/baz.md:9')
  check('terminal link accepts drive-letter absolute paths', winAbs.length === 2
    && winAbs[0].path === 'C:\\Users\\x\\bar.js' && winAbs[0].column === 2
    && winAbs[1].path === 'C:/Users/x/baz.md' && winAbs[1].column === 1)
  check('terminal link still ignores windows timestamps', G.ideTermLinksIn('started 12:30:44 C:\\dir').length === 0)
  const unc = G.ideTermLinksIn('open \\\\fileserver\\share\\dir\\app.ts:12:3 done')
  check('terminal link keeps UNC double leading backslash', unc.length === 1
    && unc[0].start === 5
    && unc[0].path === '\\\\fileserver\\share\\dir\\app.ts'
    && unc[0].line === 12 && unc[0].column === 3, JSON.stringify(unc))
  const winSpace = G.ideTermLinksIn('Error at C:\\Users\\John Doe\\proj\\src\\a.js:12:3 done')
  check('terminal link keeps spaces in windows path', winSpace.length === 1
    && winSpace[0].path === 'C:\\Users\\John Doe\\proj\\src\\a.js'
    && winSpace[0].line === 12 && winSpace[0].column === 3, JSON.stringify(winSpace))
  const posixSpace = G.ideTermLinksIn('Error at /Users/me/My Project/src/a.js:7 done')
  check('terminal link keeps spaces in posix path', posixSpace.length === 1
    && posixSpace[0].path === '/Users/me/My Project/src/a.js'
    && posixSpace[0].line === 7, JSON.stringify(posixSpace))
  const unicodeSpace = G.ideTermLinksIn('at src/测试 文件.js:4')
  check('terminal link keeps unicode and spaces in relative path', unicodeSpace.length === 1
    && unicodeSpace[0].path === 'src/测试 文件.js'
    && unicodeSpace[0].line === 4, JSON.stringify(unicodeSpace))
  const quotedSpace = G.ideTermLinksIn('see "src/My Project/a.js:8:2" now')
  check('terminal link supports quoted relative path with spaces', quotedSpace.length === 1
    && quotedSpace[0].path === 'src/My Project/a.js'
    && quotedSpace[0].line === 8 && quotedSpace[0].column === 2, JSON.stringify(quotedSpace))
  const pathQuery = G.pickerFilter([{ id: 'src/main.js', label: 'main.js', detail: 'src' }, { id: 'src/other.js', label: 'other.js', detail: 'src' }], 'src/main.js', 'fuzzy')
  check('picker matches path query', pathQuery.length === 1 && pathQuery[0].id === 'src/main.js')
  check('terminal relative path strips root', G.ideTermRelativePath('/repo', '/repo/src/a.ts') === 'src/a.ts')
  check('terminal relative path keeps dot-slash form', G.ideTermRelativePath('/repo', './src/a.ts') === 'src/a.ts')
  check('terminal relative path keeps outside absolute', G.ideTermRelativePath('/repo', '/tmp/a.ts') === '/tmp/a.ts')

  check('command palette entries exist', Array.isArray(G.COMMAND_ENTRIES) && G.COMMAND_ENTRIES.some((entry) => entry[0] === 'quickOpen'))
  check('command palette includes language capability inspector', G.COMMAND_ENTRIES.some((entry) => entry[0] === 'languageStatus'))
  check('command palette includes workspace symbol and rerun task', G.COMMAND_ENTRIES.some((entry) => entry[0] === 'workspaceSymbol') && G.COMMAND_ENTRIES.some((entry) => entry[0] === 'rerunTask'))
  check('shortcut help lists workspace symbol and rerun task', ['workspaceSymbol', 'rerunTask'].every((action) => G.SHORTCUTS.some((entry) => entry.action === action)))
  /* SSH 连接必须用 host 探测到的 binary，PATH 里没有 ssh 的 Windows 才能连 */
  check('ssh 命令默认 ssh', G.sshTerminalCommand(undefined, 'prod') === 'ssh prod', String(G.sshTerminalCommand?.(undefined, 'prod')))
  check('ssh 命令使用探测到的 Windows OpenSSH 路径', G.sshTerminalCommand('C:\\Windows\\System32\\OpenSSH\\ssh.exe', 'prod') === 'C:\\Windows\\System32\\OpenSSH\\ssh.exe prod', String(G.sshTerminalCommand?.('C:\\Windows\\System32\\OpenSSH\\ssh.exe', 'prod')))
  const winSshQuote = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const spacedSsh = winSshQuote ? '"C:\\Program Files\\OpenSSH\\ssh.exe" prod' : "'C:\\Program Files\\OpenSSH\\ssh.exe' prod"
  check('ssh 命令给含空格的路径加引号', G.sshTerminalCommand('C:\\Program Files\\OpenSSH\\ssh.exe', 'prod') === spacedSsh, String(G.sshTerminalCommand?.('C:\\Program Files\\OpenSSH\\ssh.exe', 'prod')))
  check('ssh 命令拒绝含 shell 元字符的别名', G.sshTerminalCommand(undefined, 'x$(id)') === '' && G.sshTerminalCommand(undefined, '!bastion') === '')
  check('client maps vue / svelte / astro / toml to explicit dialects', G.languageOfPath('A.Vue') === 'vue' && G.languageOfPath('a.svelte') === 'svelte' && G.languageOfPath('a.astro') === 'astro' && G.languageOfPath('a.toml') === 'toml')
  check('shortcut map binds quick open', typeof G.shortcutAction === 'function')

  /* 二进制预览：扩展名决定走 <img> / <iframe> / 空状态，路径与版本号进 asset URL */
  check('preview kind: png is image', G.previewKindOf('docs/a.png') === 'image')
  check('preview kind: uppercase jpg is image', G.previewKindOf('A.JPG') === 'image')
  check('preview kind: pdf is pdf', G.previewKindOf('out/report.pdf') === 'pdf')
  check('preview kind: text is null', G.previewKindOf('src/app.js') === null)
  check('preview kind: no extension is null', G.previewKindOf('LICENSE') === null)
  const assetUrl = G.projectAssetUrl('/tmp/proj', 'docs/图 1.png', 'abcdef1234567890')
  check('project asset url encodes path spaces', assetUrl.includes('docs/%E5%9B%BE%201.png'), assetUrl)
  check('project asset url stays origin-relative', assetUrl.startsWith('/ide-code/asset/project/') && !/^[a-z]+:\/\//i.test(assetUrl), assetUrl)
  const savedTransport = globalThis.__DSH_TRANSPORT__
  globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'http://127.0.0.1:63410' }
  const desktopAssetUrl = G.projectAssetUrl('/tmp/proj', 'docs/a.png', 'abcdef1234567890')
  check('desktop asset url routes through dsh-app instead of direct host', desktopAssetUrl.startsWith('/ide-code/asset/project/'), desktopAssetUrl)
  if (savedTransport === undefined) delete globalThis.__DSH_TRANSPORT__
  else globalThis.__DSH_TRANSPORT__ = savedTransport
  /* Markdown 安全渲染：常用块级/行内语法可用，原始 HTML 与危险协议不得执行。 */
  const mdHtml = G.markdown.render([
    '# 标题',
    '',
    '**粗体**、`a < b` 与 [链接](https://example.com)',
    '[跳转](#标题)',
    '',
    '- [x] 完成',
    '- 项目',
    '',
    '```js',
    'const x = "<script>"',
    '```',
    '',
    '![图](../assets/图 1.png)',
    '',
    '[危险](javascript:alert(1))',
    '[协议相对](//evil.example/x)',
    '<img src=x onerror=alert(1)>',
  ].join('\n'), { resolveImage: (src) => G.markdown.resolveImage('/tmp/proj', 'docs/readme.md', src, '') })
  check('markdown renders headings and lists', mdHtml.includes('<h1 id="标题">标题</h1>') && mdHtml.includes('<ul>') && mdHtml.includes('type="checkbox"'), mdHtml)
  check('markdown fragment links stay in page', mdHtml.includes('<a href="#标题">跳转</a>'), mdHtml)
  check('markdown escapes code and raw html', mdHtml.includes('const x = &quot;&lt;script&gt;&quot;') && !mdHtml.includes('<img src=x'), mdHtml)
  check('markdown allows safe links and resolves relative images', mdHtml.includes('href="https://example.com"') && mdHtml.includes('/ide-code/asset/project/assets/%E5%9B%BE%201.png'), mdHtml)
  check('markdown drops javascript urls', !/href="javascript:/i.test(mdHtml) && !/<a[^>]*alert/.test(mdHtml), mdHtml)
  check('markdown drops protocol-relative urls', !mdHtml.includes('evil.example'), mdHtml)
  check('markdown image path cannot escape project root', G.markdown.resolveImage('/tmp/proj', 'docs/readme.md', '../../etc/passwd', '') === null)
  /* 预览内相对链接（RED）：项目内文件解析为项目相对路径交给 IDE 打开；外链/锚点原样，越界拒绝。 */
  check('markdown preview link resolves in-project paths',
    G.markdown.resolvePreviewLink('docs/readme.md', './guide.md') === 'docs/guide.md' &&
    G.markdown.resolvePreviewLink('docs/readme.md', '../README.md') === 'README.md' &&
    G.markdown.resolvePreviewLink('docs/readme.md', '/src/app.ts') === 'src/app.ts')
  check('markdown preview link keeps external and fragment urls',
    G.markdown.resolvePreviewLink('docs/readme.md', 'https://example.com/x') === 'https://example.com/x' &&
    G.markdown.resolvePreviewLink('docs/readme.md', 'mailto:a@b.c') === 'mailto:a@b.c' &&
    G.markdown.resolvePreviewLink('docs/readme.md', '#标题') === '#标题')
  check('markdown preview link cannot escape project root',
    G.markdown.resolvePreviewLink('docs/readme.md', '../../etc/passwd') === null &&
    G.markdown.resolvePreviewLink('docs/readme.md', 'javascript:alert(1)') === null)

  /* 工作区会话持久化：只存普通标签、过滤虚拟标签/越界/重复、限 40 个，光标只在指向当前标签时保留 */
  /* 反斜杠归一只在 Windows 成立（macOS 文件名可含字面反斜杠），此块构造的就是 Windows 风格路径。 */
  const savedWinForSession = G.isWindowsPlatform
  G.isWindowsPlatform = () => true
  const builtSession = G.workspaceSession.build([
    { path: 'src\\a.ts', kind: undefined },
    { path: 'src/a.ts' },
    { path: 'ide-diff:src/a.ts::src/b.ts', kind: 'diff' },
    { path: 'ide-graph', kind: 'graph' },
    { path: 'ide-commit:abc:src/a.ts', kind: 'history' },
    { path: '../outside.ts' },
    { path: 'src/b.ts' },
  ], 'src/b.ts', { path: 'src/b.ts', line: 12.9, column: 4.2 })
  check('workspace session keeps only unique normal tabs', builtSession.tabs.length === 2 && builtSession.tabs[0].path === 'src/a.ts' && builtSession.tabs[1].path === 'src/b.ts', JSON.stringify(builtSession))
  check('workspace session keeps active path and integer cursor', builtSession.activePath === 'src/b.ts' && builtSession.cursor.line === 12 && builtSession.cursor.column === 4, JSON.stringify(builtSession.cursor))
  const mismatchSession = G.workspaceSession.build([{ path: 'src/a.ts' }, { path: 'src/b.ts' }], 'src/b.ts', { path: 'src/a.ts', line: 3, column: 1 })
  check('workspace session drops cursor from another tab', mismatchSession.cursor === null && mismatchSession.activePath === 'src/b.ts', JSON.stringify(mismatchSession))
  const virtualActiveSession = G.workspaceSession.build([{ path: 'src/a.ts' }, { path: 'ide-diff:x::y', kind: 'diff' }], 'ide-diff:x::y', null)
  check('workspace session falls back to last normal tab when virtual tab active', virtualActiveSession.activePath === 'src/a.ts', JSON.stringify(virtualActiveSession))
  const manySession = G.workspaceSession.build(Array.from({ length: 60 }, (_, i) => ({ path: `src/f${i}.js` })), 'src/f59.js', null)
  check('workspace session caps tabs at 40', manySession.tabs.length === 40 && manySession.activePath === 'src/f39.js', JSON.stringify({ count: manySession.tabs.length, active: manySession.activePath }))
  check('workspace session parse rejects garbage', G.workspaceSession.parse('not json') === null && G.workspaceSession.parse({ version: 2, tabs: [] }) === null && G.workspaceSession.parse(JSON.stringify({ version: 1, tabs: [] })) === null)
  const parsedSession = G.workspaceSession.parse(JSON.stringify(builtSession))
  check('workspace session parse round-trips', parsedSession !== null && parsedSession.activePath === 'src/b.ts' && parsedSession.tabs.length === 2 && parsedSession.cursor.line === 12)
  check('workspace session key keeps Windows roots distinct', G.workspaceSession.key('C:\\work\\app') === 'ide-code:tabs:v1:C:\\work\\app' && G.workspaceSession.key('C:\\work\\app') !== G.workspaceSession.key('C:\\work\\APP'))
  G.isWindowsPlatform = savedWinForSession

  /* 未保存草稿与重开关闭标签：只存真实可写文件、按项目隔离、栈上限生效 */
  check('draft eligibility: normal files only', G.ideDraftEligible({ path: 'src/a.js', content: 'x' }) === true &&
    G.ideDraftEligible({ path: 'ide-config.js', content: 'x' }) === true &&
    G.ideDraftEligible({ path: 'ide-graph', kind: 'graph', content: 'x' }) === false &&
    G.ideDraftEligible({ path: 'ide-diff:a::b', kind: 'diff', content: 'x', diff: { compare: true, editable: true } }) === false &&
    G.ideDraftEligible({ path: 'src/a.js', kind: 'diff', content: 'x', diff: { editable: true } }) === true &&
    G.ideDraftEligible({ path: '~typescript/lib.d.ts', content: 'x' }) === false &&
    G.ideDraftEligible({ path: 'src/a.js', content: 'x', binary: true }) === false &&
    G.ideDraftEligible({ path: 'src/a.js', content: 'x', tooLarge: true }) === false &&
    G.ideDraftEligible({ path: 'src/a.js', content: 'x', external: true }) === false)
  check('draft eligibility rejects malformed tab', G.ideDraftEligible(null) === false && G.ideDraftEligible({ path: '' }) === false && G.ideDraftEligible({ path: 'src/a.js' }) === false)
  const reopen = G.createReopenHistory(2)
  check('reopen history records and caps per project', reopen.record('/projA', { path: 'a.js', line: 1, column: 2 }) === true &&
    reopen.record('/projA', { path: 'b.js', line: 3, column: 4 }) === true &&
    reopen.record('/projA', { path: 'c.js', line: 5, column: 6 }) === true && reopen.size('/projA') === 2 && reopen.peek('/projA')?.path === 'c.js')
  check('reopen history pops most recent first and isolates projects', reopen.pop('/projA')?.path === 'c.js' && reopen.pop('/projA')?.path === 'b.js' && reopen.pop('/projA') === null && reopen.size('/projB') === 0)
  const roundedReopen = reopen.record('/projB', { path: 'x.js', line: 2.9, column: 0 }) === true && reopen.record('/projB', { path: '' }) === false && reopen.record('/projB', null) === false
  const poppedReopen = reopen.pop('/projB')
  check('reopen history rejects invalid entries and round-trips integers', roundedReopen && poppedReopen?.line === 2 && poppedReopen?.column === 1, JSON.stringify(poppedReopen))
  reopen.record('/projA', { path: 'keep.js', line: 1, column: 1 }); reopen.clear('/projA')
  check('reopen history clear removes only that project and commands expose reopen', reopen.size('/projA') === 0 && G.COMMAND_ENTRIES.some((entry) => entry[0] === 'reopenClosedTab') && G.SHORTCUTS.some((entry) => entry.action === 'reopenClosedTab'))
}

/* 回归：草稿恢复回调的依赖数组在渲染期求值，patchTab 必须先声明。
   顺序颠倒时 esbuild 压缩后在真实桌面触发 TDZ（Cannot access 'nt' before initialization），
   IDE 覆盖层整页渲染失败；fake hooks 的烟雾测试抓不到这一点。 */
{
  const appSource = readFileSync(join(root, 'src/client/89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src/client/90-app.js'), 'utf8')
  const patchDecl = appSource.indexOf('const patchTab = useCallback(')
  const draftDecl = appSource.indexOf('const advanceDraftPrompt = useCallback(')
  check('patchTab is declared before draft recovery callback (no render-time TDZ)', patchDecl > 0 && draftDecl > patchDecl)
  /* ProblemsPanel 的 onReference 在主渲染对象里求值，晚于它声明会整页 TDZ。 */
  const composerDecl = appSource.indexOf('const insertComposerContext = useCallback(')
  const composerUse = appSource.indexOf('onReference: insertComposerContext')
  check('insertComposerContext is declared before ProblemsPanel references it (no render-time TDZ)', composerDecl > 0 && composerUse > composerDecl)
}

/* 性能：诊断阶段只复制一次文档内容给三路检查；搜索结果渲染有低于后端的上限。 */
{
  const editorSource = readFileSync(join(root, 'src/client/20-editor.js'), 'utf8')
  const start = editorSource.indexOf('const runLint = async (model, path) => {')
  const end = editorSource.indexOf('const scheduleLint = (model, path) => {', start)
  const body = start > 0 && end > start ? editorSource.slice(start, end) : ''
  const copies = (body.match(/model\.getValue\(\)/g) ?? []).length
  check('lint copies document once for all three checks', start > 0 && end > start && copies === 1, `getValue calls=${copies}`)
  check('runLint gates by capability helper, not a hard-coded short whitelist',
    body.includes('ideLintCapabilities(language)') && body.includes('if (lintCaps.lsp)') && body.includes('if (lintCaps.embedded)') && !body.includes("language !== 'html'"))

  const limiter = G.limitSearchRender
  check('limitSearchRender null passes through', typeof limiter === 'function' && limiter(null) === null)
  const view = { files: [
    { path: 'a.js', matches: [{ line: 1 }, { line: 2 }, { line: 3 }] },
    { path: 'b.js', matches: [{ line: 4 }, { line: 5 }] },
  ], total: 5 }
  const capped = limiter(view, 1, 2)
  check('limitSearchRender caps files and matches, counts hidden', capped.files.length === 1 && capped.files[0].matches.length === 2 && capped.total === 2 && capped.renderHidden === 3, JSON.stringify(capped))
  const wide = limiter(view, 10, 10)
  check('limitSearchRender keeps all when under cap', wide.files.length === 2 && wide.total === 5 && wide.renderHidden === 0, JSON.stringify(wide))
  const noMatches = limiter({ files: [{ path: 'x.js', matches: [] }], total: 0 }, 10, 10)
  check('limitSearchRender drops empty files', noMatches.files.length === 0 && noMatches.total === 0, JSON.stringify(noMatches))
}

/* 双端：任务命令用 CR 提交（cmd/ConPTY 与 POSIX PTY 都认）；提交提示不硬编码单一平台修饰键。 */
{
  const appSource = readFileSync(join(root, 'src/client/89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src/client/90-app.js'), 'utf8')
  check('terminal task submit uses CR (cross-platform)', appSource.includes('${task.id}\\r') && !appSource.includes('${task.id}\\n'), 'terminal:send payload')
  const i18nSource = readFileSync(join(root, 'src/client/05-i18n.js'), 'utf8')
  const messages = [...i18nSource.matchAll(/'git\.commitNeedsMessage':\s*'([^']*)'/g)].map((match) => match[1])
  check('commit hint keeps both locales', messages.length === 2, JSON.stringify(messages))
  check('commit hint is platform-neutral (no hardcoded ⌘)', messages.length === 2 && messages.every((message) => !message.includes('⌘')), JSON.stringify(messages))
}

/* 资源管理器右键：文件夹也要有「重命名」。曾因 `menu.kind !== 'dir'` 把目录排除，
   而 F2（onRename）和 submitModal 的 fs.rename + moveOpenPaths 本就支持目录，仅右键入口缺失。 */
{
  const panelsSource = readFileSync(join(root, 'src/client/50-panels.js'), 'utf8')
  const renameLine = panelsSource.split('\n').find((line) => line.includes("label: t('explorer.rename')"))
  const renameGate = renameLine === undefined ? '' : panelsSource.split('\n')[panelsSource.split('\n').indexOf(renameLine) - 1]
  check('explorer context menu exposes rename for folders', typeof renameLine === 'string' && !renameGate.includes("menu.kind !== 'dir'") && renameGate.includes('single'), `gate=${renameGate.trim()}`)
}

/* 性能：资源管理器只渲染视口附近行（24px 固定行高），上下用占位撑开；目录行摊平后仍保留层级/空态/错误。 */
{
  const range = G.explorerVirtualRange
  check('explorerVirtualRange returns nearest rows with overscan', typeof range === 'function' &&
    JSON.stringify(range(1000, 0, 240, 24, 2)) === JSON.stringify({ start: 0, end: 13 }), JSON.stringify(range(1000, 0, 240, 24, 2)))
  const middle = range(1000, 2400, 240, 24, 3)
  check('explorerVirtualRange centers window around scrollTop', middle.start === 97 && middle.end === 114, JSON.stringify(middle))
  const tail = range(1000, 24000, 240, 24, 5)
  check('explorerVirtualRange clamps at list end', tail.start === 995 && tail.end === 1000, JSON.stringify(tail))
  check('explorerVirtualRange handles empty / tiny / invalid input', JSON.stringify(range(0, 100, 200)) === JSON.stringify({ start: 0, end: 0 }) &&
    JSON.stringify(range(3, 0, 0)) === JSON.stringify({ start: 0, end: 3 }) &&
    JSON.stringify(range(3, -50, 100, -1, -1)) === JSON.stringify({ start: 0, end: 3 }))

  const build = G.explorerBuildRows
  const t = (key) => key
  const dirs = {
    '': { status: 'ready', entries: [
      { path: 'src', name: 'src', kind: 'dir' },
      { path: 'README.md', name: 'README.md', kind: 'file' },
      { path: 'big', name: 'big', kind: 'dir' },
    ], truncated: true, total: 500 },
    src: { status: 'ready', entries: [
      { path: 'src/a.js', name: 'a.js', kind: 'file' },
      { path: 'src/sub', name: 'sub', kind: 'dir' },
    ] },
    'src/sub': { status: 'ready', entries: [] },
  }
  const rows = build(dirs, { src: true, 'src/sub': true }, t)
  const keys = rows.map((row) => row.key)
  check('explorerBuildRows flattens expanded dirs with depth', JSON.stringify(keys) === JSON.stringify(['src', 'src/a.js', 'src/sub', 'src/sub:empty', 'README.md', 'big', ':truncated']) && rows[0].depth === 0 && rows[1].depth === 1 && rows[2].depth === 1 && rows[0].isExpanded === true, JSON.stringify(keys))
  check('explorerBuildRows marks loading/error rows', build({ '': { status: 'loading' } }, {}, t)[0].type === 'loading' && build({ '': { status: 'error', error: 'EACCES' } }, {}, t)[0].text === 'EACCES')
  check('explorerBuildRows shows idle hint for unloaded dir', build({}, {}, t)[0].type === 'hint' && build({}, {}, t)[0].text === 'explorer.loading')
}

/* 性能：编辑器按键只登记懒读取器，flush/保存/备份才 getValue；同步回环不触发 setValue。 */
{
  const appSource = readFileSync(join(root, 'src/client/89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src/client/90-app.js'), 'utf8')
  const editorSource = readFileSync(join(root, 'src/client/20-editor.js'), 'utf8')
  check('editor lazy change path registers reader before returning', editorSource.includes('onLazyChange(path, () => {') && editorSource.includes('lastPropContentRef.current.set(path, value)'))
  check('app wires onLazyChange to markEditorDirty', appSource.includes('onLazyChange: markEditorDirty') && appSource.includes('editorPendingReadersRef.current.set(path, readContent)'))
  check('pending readers materialize before flush', appSource.includes('const flushEditorBuffers = useCallback(() => {\n    capturePendingEditorBuffers()'))
  const opsPending = new Map()
  const opsBuffers = new Map()
  const ops = G.createEditorBufferOps(opsPending, opsBuffers)
  let calls = 0
  ops.set('a.js', 'first')
  check('buffer ops set/has/read fallback', ops.has('a.js') && ops.read('a.js', 'fallback') === 'first' && ops.read('missing.js', 'fallback') === 'fallback')
  const pending = new Map([['b.js', () => { calls += 1; return 'second' }], ['empty.js', () => ''], ['bad.js', () => { throw new Error('disposed') }]])
  const pendingBuffers = new Map([['b.js', 'old'], ['bad.js', 'kept']])
  const pendingOps = G.createEditorBufferOps(pending, pendingBuffers)
  check('buffer ops read invokes pending reader once and overwrites cache', pendingOps.read('b.js', '') === 'second' && calls === 1 && pendingBuffers.get('b.js') === 'second' && !pending.has('b.js'))
  check('buffer ops read handles empty string and throwing reader', pendingOps.read('empty.js', 'fallback') === '' && pendingOps.read('bad.js', 'fallback') === 'kept' && !pending.has('bad.js'))
  ops.set('c.js', 'old')
  ops.set('c.js', undefined)
  check('buffer ops set non-string drops buffer and pending reader', !ops.has('c.js'))
  ops.set('d.js', 'old')
  opsPending.set('d.js', () => 'new')
  ops.set('d.js', 'typed')
  check('buffer ops set clears stale pending reader', ops.read('d.js', '') === 'typed' && opsPending.get('d.js') === undefined)
  opsPending.set('e.js', () => 'captured')
  ops.capture()
  check('buffer ops capture reads all pending readers', ops.read('e.js', '') === 'captured' && opsPending.size === 0)
  ops.set('f.js', 'value')
  opsPending.set('f.js', () => 'late')
  ops.drop('f.js')
  check('buffer ops drop removes pending reader and buffer', !ops.has('f.js') && opsPending.get('f.js') === undefined)
  opsPending.set('g.js', () => 'value')
  ops.clear()
  check('buffer ops clear empties both maps', !ops.has('g.js') && opsPending.size === 0)
}

/* 状态栏能力提示：未接语义 LSP 的语言按真实能力生成文案，不再笼统说补全/诊断不可用。 */
{
  const hint = windowStub.__IDE_CODE__?.G?.ideNoLspHint
  check('ideNoLspHint 暴露为纯函数', typeof hint === 'function')
  if (typeof hint === 'function') {
    /* 测试环境未接 DSH locale 服务，G.translate 走绑定桩；用字典桩验证组合逻辑。 */
    const dict = {
      'status.cap.emmet': 'Emmet 缩写',
      'status.cap.embedded': '内嵌块代码补全/诊断',
      'status.cap.lint': '诊断',
      'status.cap.format': '{tool} 格式化',
      'status.cap.none': '语法高亮与正则定义搜索',
      'status.capJoin': '、',
      'status.languageNoLspHint': '支持{features}；未接语义语言服务。',
    }
    const t = (key, params) => (dict[key] ?? key).replace(/\{(\w+)\}/g, (_m, name) => (params?.[name] ?? ''))
    const css = hint(t, { emmet: true, lint: true, format: 'prettier', lsp: '' }, 'Prettier')
    check('ideNoLspHint 列出 Emmet/诊断/格式化能力', css.includes('Emmet') && css.includes('诊断') && css.includes('Prettier') && !css.includes('不可用'), css)
    const vue = hint(t, { emmet: true, embedded: true, format: 'prettier', lsp: '' }, 'Prettier')
    check('ideNoLspHint 列出内嵌块补全并避免重复诊断', vue.includes('内嵌块') && (vue.match(/诊断/g) ?? []).length === 1, vue)
    const plain = hint(t, { lsp: '' }, '')
    check('ideNoLspHint 空能力回落到语法高亮', plain.includes('语法高亮') && !plain.includes('格式化'), plain)
    const en = hint(t, { emmet: true, lsp: '' }, '')
    check('ideNoLspHint 走 G.translate 单一字典', typeof en === 'string' && en.length > 0, en)
  }
}

/* git.status 客户端 2s TTL 缓存：命中/过期、root+repo+generation 隔离、clear 穿透。 */
{
  const cache = windowStub.__IDE_CODE__?.G?.gitStatusCache
  check('gitStatusCache 暴露 TTL 缓存', cache !== undefined && typeof cache.key === 'function' && typeof cache.clear === 'function')
  if (cache !== undefined && typeof cache.key === 'function') {
    cache.clear()
    const k1 = cache.key('/a', '/a')
    const t0 = 1_000_000
    check('gitStatusCache store/value 命中', cache.store(k1, { branch: 'main' }, t0) !== undefined && cache.value(k1, t0 + 1999)?.branch === 'main')
    check('gitStatusCache 2s 过期', cache.value(k1, t0 + 2000) === undefined)
    const kRootB = cache.key('/b', '/b')
    const kRepo = cache.key('/a', '/a/sub')
    check('gitStatusCache root/repo key 隔离', k1 !== kRootB && k1 !== kRepo && kRepo !== kRootB)
    cache.store(k1, 'old', t0)
    cache.store(kRepo, 'sub', t0)
    check('gitStatusCache 不同 key 不串值', cache.value(k1, t0) === 'old' && cache.value(kRepo, t0) === 'sub')
    /* clear() 现在推进 generation（防在途旧响应回写），故换代要用比当前更大的 token。 */
    check('gitStatusCache setGeneration 换代清空', cache.setGeneration(2) === true && cache.value(k1, t0) === undefined && cache.value(kRepo, t0) === undefined)
    check('gitStatusCache setGeneration 同代幂等', cache.setGeneration(2) === false)
    cache.store(k1, 'x', t0)
    cache.clear()
    check('gitStatusCache clear 穿透', cache.value(k1, t0) === undefined)
    /* clear 推进 generation：旧 key 不再被新请求复用，防在途旧响应污染；且代次只增不减。 */
    const keyAfterClear = cache.key('/a', '/a')
    check('gitStatusCache clear 推进 generation', keyAfterClear !== k1 && cache.setGeneration(2) === false)
  }
}

/* 上下文引用：Problems / 终端选区 → 对话输入框 */
{
  const G2 = windowStub.__IDE_CODE__?.G
  check('problemsContextText 暴露', typeof G2?.problemsContextText === 'function')
  if (typeof G2?.problemsContextText === 'function') {
    const problems = {
      'src/b.ts': { errors: 0, warnings: 1, items: [{ line: 7, column: 2, severity: 0, message: 'warn thing' }] },
      'src/a file.ts': { errors: 1, warnings: 0, items: [
        { line: 9, column: 1, severity: 2, message: 'hint thing' },
        { line: 3, column: 4, severity: 1, message: 'cannot find\nname' },
      ] },
    }
    const all = G2.problemsContextText(problems)
    check('problemsContextText 引用文件并保留行列', all.includes('@"src/a file.ts" L3:4 [error] cannot find name') && all.includes('@src/b.ts L7:2 [warning] warn thing'), all)
    check('problemsContextText 错误优先', all.indexOf('src/a file.ts') < all.indexOf('src/b.ts') && all.indexOf('cannot find') < all.indexOf('hint thing'), all)
    const onlyB = G2.problemsContextText(problems, 'src/b.ts')
    check('problemsContextText 支持仅当前文件', onlyB.includes('@src/b.ts') && !onlyB.includes('src/a file.ts'), onlyB)
    check('problemsContextText 空问题返回空串', G2.problemsContextText({}) === '' && G2.problemsContextText(problems, 'src/none.ts') === '')
    const many = G2.problemsContextText({ 'src/x.ts': { errors: 60, warnings: 0, items: Array.from({ length: 60 }, (_, i) => ({ line: i + 1, column: 1, severity: 1, message: `err-${i}` })) } })
    check('problemsContextText 限量 50 条并标明省略数', many.includes('err-49') && !many.includes('err-50') && many.includes('10'), many.slice(-160))
  }

  check('terminalContextText 暴露', typeof G2?.terminalContextText === 'function')
  if (typeof G2?.terminalContextText === 'function') {
    check('terminalContextText 空选区或纯空白返回空串', G2.terminalContextText('') === '' && G2.terminalContextText(' \r\n\t') === '')
    const plain = G2.terminalContextText('line1\r\n  line2\n\n')
    check('terminalContextText 规范换行并保留缩进', plain.includes('```text\nline1\n  line2\n```'), plain)
    const nested = G2.terminalContextText('```js\nx\n```')
    check('terminalContextText 围栏长于内容中的反引号', nested.includes('````text\n```js\nx\n```\n````'), nested)
    const huge = G2.terminalContextText('x'.repeat(25000))
    check('terminalContextText 截断超长选区并标明', huge.length < 21000 && huge.includes('20000') && huge.includes('25000'), String(huge.length))
  }
  check('terminalTaskOutputContext 暴露', typeof G2?.terminalTaskOutputContext === 'function')
  if (typeof G2?.terminalTaskOutputContext === 'function') {
    check('terminalTaskOutputContext 无任务或无输出返回空串', G2.terminalTaskOutputContext(null, 'out') === '' && G2.terminalTaskOutputContext({ id: 'npm test' }, '  \r\n\t') === '')
    const ansi = G2.terminalTaskOutputContext({ id: 'npm test', label: '测试' }, '\u001B[31mFAIL\u001B[0m\r\n\u001B]0;title\u0007line2\u001B[?25l\r\n')
    check('terminalTaskOutputContext 去 ANSI 控制序列并保留命令与标签', ansi.includes('测试') && ansi.includes('npm test') && ansi.includes('FAIL\nline2') && !ansi.includes('\u001B') && ansi.includes('不代表任务成功'), ansi)
    const hugeOutput = `HEAD-${'x'.repeat(20000)}-TAIL`
    const huge = G2.terminalTaskOutputContext({ id: 'make' }, hugeOutput)
    check('terminalTaskOutputContext 超长只保留末尾并标明截断', huge.includes('-TAIL') && !huge.includes('HEAD') && huge.includes('12000') && huge.includes(String(hugeOutput.length)), String(huge.length))
    const fenced = G2.terminalTaskOutputContext({ id: 'cat' }, '```\ncode\n```')
    check('terminalTaskOutputContext 围栏长于输出中的反引号', fenced.includes('````text\n```\ncode\n```\n````'), fenced)
  }
  check('hoverTipPosition 暴露', typeof G2?.hoverTipPosition === 'function')
  if (typeof G2?.hoverTipPosition === 'function') {
    const rect = { left: 100, top: 20, width: 30, height: 20, right: 130, bottom: 40 }
    const below = G2.hoverTipPosition(rect, { width: 80, height: 24 }, { width: 800, height: 600 })
    check('hoverTipPosition 默认在图标下方居中', below.left === 75 && below.top === 46, JSON.stringify(below))
    const right = G2.hoverTipPosition({ left: 760, top: 20, width: 30, height: 20, right: 790, bottom: 40 }, { width: 120, height: 24 }, { width: 800, height: 600 })
    check('hoverTipPosition 靠右时不超出视口', right.left === 672 && right.top === 46, JSON.stringify(right))
    const above = G2.hoverTipPosition({ left: 100, top: 560, width: 30, height: 20, right: 130, bottom: 580 }, { width: 80, height: 24 }, { width: 800, height: 600 })
    check('hoverTipPosition 底部空间不足时翻到图标上方', above.left === 75 && above.top === 530, JSON.stringify(above))
    const tight = G2.hoverTipPosition({ left: 0, top: 10, width: 20, height: 20, right: 20, bottom: 30 }, { width: 900, height: 700 }, { width: 800, height: 600 })
    check('hoverTipPosition 超大提示仍限制在视口内', tight.left === 8 && tight.top === 8, JSON.stringify(tight))
  }
  check('installHoverTips 暴露', typeof G2?.installHoverTips === 'function')

  const problemsSource = readFileSync(new URL('../src/client/50-panels.js', import.meta.url), 'utf8')
  const terminalSource = readFileSync(new URL('../src/client/30-terminal.js', import.meta.url), 'utf8')
  const appSource = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
  check('Problems 面板发送入口仅在选区非空时可用', problemsSource.includes('onReference') && problemsSource.includes('G.problemsContextText') && problemsSource.includes('disabled: currentGroup === undefined') && problemsSource.includes('disabled: groups.length === 0'))
  const coreSource = readFileSync(new URL('../src/client/00-core.js', import.meta.url), 'utf8')
  const mainSource = readFileSync(new URL('../src/client/99-main.js', import.meta.url), 'utf8')
  check('图标悬停提示全局接线且保留 title/aria-label', coreSource.includes('G.installHoverTips') && coreSource.includes("closest('[title], [data-ide-tip]')") && coreSource.includes("'aria-label': props.title") && mainSource.includes('G.installHoverTips'))
  check('终端选区发送入口已接线', terminalSource.includes('getSelection()') && terminalSource.includes('onSelectionChange') && terminalSource.includes('G.terminalContextText') && terminalSource.includes('disabled: hasSelection !== true'))
  check('终端最近任务输出发送入口已接线', terminalSource.includes('getOutput(maxLines = 200)') && terminalSource.includes('G.terminalTaskOutputContext') && terminalSource.includes('sendTaskOutputToChat') && terminalSource.includes('tasks.outputSend'))
  check('任务运行事件携带任务信息与状态字段', appSource.includes('G.bus.emit(\'terminal:send\', { text: `${task.id}\\r`, task, root })') && terminalSource.includes('taskTargetRef.current = { task, channelId: activeAlive ? activeId : null, exited: false, exitCode: null }') && terminalSource.includes('targetState.task?.id === lastTask.id') && terminalSource.includes('started: true'))
  check('工作区弹窗接线隔离工作区创建与清理', appSource.includes('git.worktreeCreate') && appSource.includes('git.worktrees') && appSource.includes('git.worktreeRemove'))
}

/* AI 回合改动、提交区 AI 提示词与隔离工作区合回的客户端接线 */
{
  const G3 = windowStub.__IDE_CODE__?.G
  check('aiCommitPrompt 暴露', typeof G3?.aiCommitPrompt === 'function')
  if (typeof G3?.aiCommitPrompt === 'function') {
    const review = G3.aiCommitPrompt('review', 'C:\\work\\repo with space', ['src/a.ts', 'src/b c.ts'])
    check('aiCommitPrompt 审查只带精确暂存文件范围', review.includes('C:\\work\\repo with space') && review.includes('- src/a.ts') && review.includes('- src/b c.ts') && review.includes('共 2 个，仅这些文件') && review.includes('已暂存') && review.includes('不要审查或修改未暂存改动') && review.includes('不要自动提交、暂存或修改任何文件'), review)
    const commit = G3.aiCommitPrompt('commit-message', '/repo', ['src/a.ts'])
    check('aiCommitPrompt 提交信息只要求回复建议', commit.includes('提交信息') && commit.includes('- src/a.ts') && commit.includes('未暂存改动不在范围内') && commit.includes('不要执行提交、暂存或修改'))
  check('aiCommitPrompt 空暂存清单返回空串', G3.aiCommitPrompt('review', '/repo', []) === '')
  }
  if (typeof G3?.selectionContextText === 'function') {
    const selection = G3.selectionContextText('src/a.ts L2 ', 'const x = 1')
    check('selectionContextText 保留引用与选区内容', selection.includes('src/a.ts L2') && selection.includes('```text\nconst x = 1\n```'), selection)
    const fencedSelection = G3.selectionContextText('src/a.md ', '```js\nx\n```')
    check('selectionContextText 围栏长于选区里的反引号', fencedSelection.includes('````text\n```js\nx\n```\n````'), fencedSelection)
    const emptySelection = G3.selectionContextText('src/a.ts L1 ', '')
    check('selectionContextText 无文本时退化为纯引用', emptySelection.trim() === 'src/a.ts L1', emptySelection)
  }
  if (typeof G3?.sameWorkspacePath === 'function') {
    const wins = G3.isWindowsPlatform
    const macs = G3.isMacPlatform
    try {
      G3.isWindowsPlatform = () => true
      check('sameWorkspacePath Windows 忽略盘符大小写与分隔符', G3.sameWorkspacePath('C:\\Work\\Repo\\', 'c:/work/repo') === true && G3.sameWorkspacePath('C:\\Work\\Repo', 'C:\\Work\\Other') === false)
      G3.isWindowsPlatform = () => false
      G3.isMacPlatform = () => false
      check('sameWorkspacePath 非 Windows 保留大小写并忽略尾斜杠', G3.sameWorkspacePath('/Users/A/Repo/', '/Users/A/Repo') === true && G3.sameWorkspacePath('/Users/A/Repo', '/Users/A/repo') === false)
      check('sameWorkspacePath 非 Windows 不把字面反斜杠当分隔符', G3.sameWorkspacePath('/Users/me/p\\A', '/Users/me/p/A') === false)
      G3.isMacPlatform = () => true
      /* macOS APFS 可大小写敏感：宿主已用 realpath 归一化，客户端不再无条件折叠 */
      check('sameWorkspacePath darwin 保留大小写并忽略尾斜杠', G3.sameWorkspacePath('/Users/A/Repo', '/Users/A/repo') === false && G3.sameWorkspacePath('/Users/A/Repo/', '/Users/A/Repo') === true)
    } finally {
      G3.isWindowsPlatform = wins
      G3.isMacPlatform = macs
    }
  }
  if (typeof G3?.sameWorkspacePath === 'function') {
    const appSourceForPath = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
    const workspaceChecks = [
      ['入口会话归属', "G.sameWorkspacePath(sessionCwd, targetPath)"],
      ['入口项目根对齐', "if (!G.sameWorkspacePath(liveRoot, targetPath)) await openProjectPath(targetPath)"],
      ['会话 cwd 跟随', "project !== null && G.sameWorkspacePath(project.root, sessionCwd)"],
      ['新建会话匹配工作区', "G.sameWorkspacePath(item.path, project.root)"],
      ['会话弹窗匹配工作区', "G.sameWorkspacePath(item.path, path)"],
      ['右侧会话 pin 判断', "!G.sameWorkspacePath(path, project.root)"],
      ['清理隔离工作区列表', "!G.sameWorkspacePath(workspace.path, entry.path)"],
      ['当前工作区标记', "G.sameWorkspacePath(project.root, workspace.path)"],
      ['当前隔离工作区标记', "G.sameWorkspacePath(project.root, entry.path)"],
    ]
    for (const [label, fragment] of workspaceChecks) check('工作区路径比较统一归一：' + label, appSourceForPath.includes(fragment))
    const start = appSourceForPath.indexOf('G.ideOpenRelativePath = function ideOpenRelativePath(')
    const end = appSourceForPath.indexOf('\n}\n', start)
    const helperSource = start >= 0 && end > start ? appSourceForPath.slice(start, end + 3) : ''
    check('open-with helper 暴露为纯函数', helperSource !== '')
    if (helperSource !== '') {
      const winsPath = G3.isWindowsPlatform
      try {
        G3.isWindowsPlatform = () => true
        new Function('G', helperSource)(G3)
        check('打开方式 Windows 盘符大小写不一致仍取相对路径',
          G3.ideOpenRelativePath('c:/work/repo', 'C:/work/repo/src/a.ts') === 'src/a.ts',
          G3.ideOpenRelativePath('c:/work/repo', 'C:/work/repo/src/a.ts'))
      } finally {
        G3.isWindowsPlatform = winsPath
      }
    }
  }
  if (typeof G3?.terminalTaskOutputContext === 'function') {
    const exitZero = G3.terminalTaskOutputContext({ id: 'npm test', label: '测试' }, '2 passed', { started: true, exited: true, exitCode: 0 })
    check('terminalTaskOutputContext 标明退出码 0 且不宣称成功', exitZero.includes('退出码：0') && exitZero.includes('不代表任务成功') && !exitZero.includes('任务成功：'), exitZero)
    const failed = G3.terminalTaskOutputContext({ id: 'npm test' }, '1 failed', { started: true, exited: true, exitCode: 2 })
    check('terminalTaskOutputContext 标明非零退出码', failed.includes('退出码：2'), failed)
    const running = G3.terminalTaskOutputContext({ id: 'sleep 10' }, '...', { started: true, exited: false, exitCode: null })
    check('terminalTaskOutputContext 标明仍在运行', running.includes('运行中'), running)
    const queued = G3.terminalTaskOutputContext({ id: 'make' }, '...', { started: false, exited: false, exitCode: null })
    check('terminalTaskOutputContext 标明排队未开始', queued.includes('排队'), queued)
    const noCode = G3.terminalTaskOutputContext({ id: 'make' }, 'done', { started: true, exited: true, exitCode: null })
    check('terminalTaskOutputContext 无退出码时不编造', noCode.includes('平台未提供退出码') && !/退出码：/.test(noCode), noCode)
  }
  check('aiConflictPrompt 暴露', typeof G3?.aiConflictPrompt === 'function')
  if (typeof G3?.aiConflictPrompt === 'function') {
    const conflictPrompt = G3.aiConflictPrompt('C:\\work\\repo with space', 'src/冲突.ts')
    check('aiConflictPrompt 只带仓库与冲突文件并限制自动动作', conflictPrompt.includes('C:\\work\\repo with space') && conflictPrompt.includes('src/冲突.ts') && conflictPrompt.includes('不要自动暂存、提交或丢弃') && conflictPrompt.includes('人工复核'), conflictPrompt)
    check('aiConflictPrompt 空文件返回空串', G3.aiConflictPrompt('/repo', '  ') === '')
  }
  const coreSource = readFileSync(new URL('../src/client/00-core.js', import.meta.url), 'utf8')
  const i18nSource = readFileSync(new URL('../src/client/05-i18n.js', import.meta.url), 'utf8')
  const newKeys = ['worktree.merge', 'worktree.mergeConfirm', 'worktree.merged', 'worktree.mergeUpToDate', 'git.aiReview', 'git.aiCommitMessage', 'git.aiNeedsStaged', 'git.aiInsertFailed', 'git.aiStagedOnlyHint', 'git.aiResolveConflict', 'git.aiConflictHint', 'ai.changesRunning', 'ai.changesTitle', 'ai.recentTurns', 'ai.turnOptionLatest', 'ai.turnOption', 'ai.restoreFile', 'ai.restoreFileConfirm', 'ai.restoreAll', 'ai.restoreAllConfirm', 'ai.restored', 'ai.restoredAll', 'ai.viewDiff', 'tasks.outputSend', 'tasks.outputSendNone', 'tasks.outputEmpty', 'tasks.outputSent', 'tasks.outputInsertFailed', 'shortcuts.commentLine', 'dock.workspaceMismatch', 'dock.switchSession', 'ref.workspaceMismatch', 'tasks.retry', 'tasks.retryDetail', 'tasks.loadFailed', 'tasks.partialFailed', 'app.enterIdeHint', 'explorer.collapseAll', 'git.currentBranchLabel', 'editor.closeOthers', 'editor.closeAll', 'editor.copyPath', 'editor.copyRelativePath', 'editor.pinTab', 'editor.closeOthersConfirm', 'editor.closeAllConfirm']
  check('新增文案中英成对', newKeys.every((key) => (i18nSource.match(new RegExp(`'${key.replaceAll('.', '\\.')}'`, 'g')) ?? []).length === 2), newKeys.filter((key) => (i18nSource.match(new RegExp(`'${key.replaceAll('.', '\\.')}'`, 'g')) ?? []).length !== 2).join(','))
  const panelSource = readFileSync(new URL('../src/client/50-panels.js', import.meta.url), 'utf8')
  const appSource = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
  const aiEditorSource = readFileSync(new URL('../src/client/20-editor.js', import.meta.url), 'utf8')
  const replaceBody = panelSource.slice(panelSource.indexOf('const applyReplace = useCallback('), panelSource.indexOf('const replaceOne = (path, match)'))
  check('单条替换传实际命中串 matched', panelSource.includes("typeof match.matched === 'string' ? match.matched : undefined") && !panelSource.includes("typeof match.text === 'string' ? match.text : undefined"))
  check('批量替换截断先同步已写盘文件', replaceBody.includes('value?.truncated === true') && replaceBody.indexOf('onFilesChanged') >= 0 && replaceBody.indexOf('onFilesChanged') < replaceBody.indexOf("setReplaceError(t('search.truncated'))"))
  const compareBody = appSource.slice(appSource.indexOf('const compareFiles = useCallback('), appSource.indexOf('const compareFiles = useCallback(') + 2500)
  check('两文件对比拒绝 binary/tooLarge/notUtf8', compareBody.includes('file.binary === true') && compareBody.includes('file.tooLarge === true') && compareBody.includes('file.notUtf8 === true') && compareBody.indexOf('editor.tooLarge') >= 0 && compareBody.indexOf('editor.notUtf8') < compareBody.indexOf('const tab = {'))
  check('Git 面板接线 AI 回合列表与撤销', panelSource.includes('G.AiTurnsPanel = function') && panelSource.includes("G.api('ai.turnState'") && panelSource.includes("G.api('ai.turnRestore'") && panelSource.includes('last.files') && panelSource.includes('ai.restoreAll') && panelSource.includes('ai.restoreFile'))
  check('AI 回合改动只读 diff 已接线且不被缺失文件清理误关', panelSource.includes('ai.viewDiff') && panelSource.includes('onOpenTurnDiff') && appSource.includes("G.api('ai.turnDiff'") && appSource.includes('openAiTurnDiff') && appSource.includes('editable: false') && appSource.includes("!tab.path.startsWith('ai-turn:')"))
  check('快捷键注释与帮助不再共用同一动作', appSource.includes('commentLine: () => {') && appSource.includes("G.bus.emit('editor:command', 'editor.action.commentLine')") && i18nSource.includes("'shortcuts.commentLine'") && i18nSource.includes("'shortcuts.help'"))
  check('未保存选区文本随引用进入 AI 输入', aiEditorSource.includes('text: model.getValueInRange(range)') && appSource.includes('G.selectionContextText(reference, range.text)') && appSource.includes('G.selectionContextText(`${G.mentionOfPath(activePath)}${suffix} `, range.text)'))
  check('跨工作区会话有可见提示与切换入口', appSource.includes('sessionWorkspaceMismatch') && appSource.includes('workspaceMismatch: sessionWorkspaceMismatch') && appSource.includes('onSwitchSessionToProject'))
  check('引用插入统一入口拦截跨工作区会话',
    appSource.includes("if (sessionWorkspaceMismatch) {\n      setBanner(t('ref.workspaceMismatch'))") &&
    appSource.includes('onReference: insertComposerContext') && appSource.includes('onContext: insertComposerContext'))
  check('Git AI 直插入口被统一包装拦截',
    appSource.includes('G.insertIntoComposer = guarded') &&
    appSource.includes('sessionWorkspaceMismatchRef.current === true') &&
    appSource.includes('return false'))
  const dockSource = readFileSync(new URL('../src/client/60-dock.js', import.meta.url), 'utf8')
  check('Dock 渲染跨工作区提示并可一键切换', dockSource.includes('ide-dock-mismatch') && dockSource.includes('dock.workspaceMismatch') && dockSource.includes('onSwitchSessionToProject'))
  check('任务读取失败不再伪装为空列表', appSource.includes('tasks.loadFailed') && appSource.includes('tasks.partialFailed') && appSource.includes("key: '__retry__'") && appSource.includes("error?.code === 'not-found'"))
  check('Git 提交区只把已暂存文件交给 AI', panelSource.includes("G.api('git.status'") && panelSource.includes('staged.map((item) => item.path)') && panelSource.includes('askAiAboutStaged') && panelSource.includes('G.insertIntoComposer(prompt)'))
  check('Git 面板支持切换最近 AI 回合并按会话列表显示', panelSource.includes('selectedId') && panelSource.includes('history.length > 1') && panelSource.includes("'aria-label': t('ai.recentTurns')") && panelSource.includes('ai.turnOptionLatest'))
  check('Git 冲突弹窗接线让 AI 解决冲突', panelSource.includes('askAiResolveConflict') && panelSource.includes('G.aiConflictPrompt') && panelSource.includes('git.aiResolveConflict'))
  check('客户端按会话独立记录 AI 回合快照', appSource.includes("G.api('ai.turnBegin'") && appSource.includes("G.api('ai.turnEnd'") && appSource.includes('aiTurnWatchRef') && appSource.includes('sessions: new Map()') && appSource.includes('sessions.has(key)') && appSource.includes('status?.running === true') && !appSource.includes('previous.running === true'))
  check('工作区弹窗接线隔离工作区合回', appSource.includes("G.api('git.worktreeMerge'") && appSource.includes('mergeWorktree') && appSource.includes('worktree.mergeConfirm'))
  /* 审计落地：停靠快捷提问 + 双端路径兼容 + 性能精简（源码级断言，行为由各专项 selftest 覆盖）。 */
  const insertSource = readFileSync(new URL('../src/client/58-insert-ref.js', import.meta.url), 'utf8')
  const editorSource = readFileSync(new URL('../src/client/20-editor.js', import.meta.url), 'utf8')
  check('快捷提问单一来源且停靠可注入', Array.isArray(G3?.IDE_CHAT_QUICK_PROMPTS) && G3.IDE_CHAT_QUICK_PROMPTS.length >= 4 && G3.IDE_CHAT_QUICK_PROMPTS.every((a) => a.key && a.labelKey && a.prompt) && dockSource.includes('G.IDE_CHAT_QUICK_PROMPTS') && dockSource.includes('onQuickPrompt') && appSource.includes('insertQuickPrompt') && appSource.includes('onQuickPrompt: insertQuickPrompt'))
  check('停靠快捷提问只注入引用+模板不自动发送', appSource.includes('insertComposerContext(`${text}${prompt}`)') && appSource.includes('G.selectionContextText(reference, selectionForChat.text)') && dockSource.includes("props.activeFile == null") && dockSource.includes("props.workspaceMismatch === true"))
  check('停靠新建会话交给 App 按当前项目解析工作区', appSource.includes('onNewSession: startNewSession') && dockSource.includes('props.onNewSession'))
  if (typeof G3?.mentionOfPath === 'function') {
    const wins = G3.isWindowsPlatform
    try {
      G3.isWindowsPlatform = () => false
      check('mentionOfPath 非 Windows 保留字面反斜杠', G3.mentionOfPath('dir\\with\\backslash.js') === '@dir\\with\\backslash.js')
      G3.isWindowsPlatform = () => true
      check('mentionOfPath Windows 归一反斜杠', G3.mentionOfPath('dir\\with space\\a.js') === '@"dir/with space/a.js"')
    } finally {
      G3.isWindowsPlatform = wins
    }
  }
  check('路径归一按平台条件替换反斜杠', insertSource.includes("win ? raw.replace(/\\\\/g, '/') : raw") && appSource.includes("win ? raw.replace(/\\\\/g, '/') : raw"))
  check('打开方式目标工作区比较用 sameWorkspacePath', appSource.includes('G.sameWorkspacePath(projectRef.current?.root, targetRoot)'))
  check('诊断基线键不含正文全文', coreSource.includes('ideBaselineKey') && !coreSource.includes('${createHashHint(text)}${text}') && coreSource.includes('${createHashHint(text)}`'))
  check('git 状态自推进 token 跳过一次 effect 避免双发', appSource.includes('gitSelfTokenRef.current = true') && appSource.includes('if (gitSelfTokenRef.current)') && appSource.includes('}, [refreshGit, gitRefreshToken])'))
  check('错误游标随标签关闭清理', appSource.includes('pipelineErrorCursorRef.current.keys()'))
  check('hover 移除未使用 cache Map', !editorSource.includes('cache: new Map()'))
  const dragRefSource = readFileSync(new URL('../src/client/58b-drag-ref.js', import.meta.url), 'utf8')
  const hostFsSource = readFileSync(new URL('../host/fs.js', import.meta.url), 'utf8')
  const hostTurnsSource = readFileSync(new URL('../host/turns.js', import.meta.url), 'utf8')
  const terminalAuditSource = readFileSync(new URL('../src/client/30-terminal.js', import.meta.url), 'utf8')
  check('终端外部链接走独立只读入口', terminalAuditSource.includes("source: 'terminal'") && appSource.includes("G.api('fs.readExternal'") && appSource.includes('isTerminalExternal') && hostFsSource.includes("router.method('fs.readExternal'"))
  check('Git 仓库列表跟随全局刷新且切换根才清空', panelSource.includes('[workspaceRoot, reloadToken, props.refreshToken]') && panelSource.includes('loadedRootRef') && panelSource.includes('setRepos(null)'))
  check('Git 摘要单路刷新且详情复用父级结果', panelSource.includes('[workspaceRoot, repos, summaryTick, active]') && !panelSource.includes('[workspaceRoot, repos, props.refreshToken') && panelSource.includes('summaryStatus: activePath'))
  check('旧版插入引用缓存迁移到当前项目根', dragRefSource.includes('parsed.version === void 0') && dragRefSource.includes('if (migrated) saveRefs()') && dragRefSource.includes('const root = currentRefRoot()'))
  check('流水线预览在守卫通过后才标记已预览', appSource.includes('G.savePipeline.markPreviewed(project.root, pending.path)') && !appSource.includes('G.savePipeline.markPreviewed(pending.path)'))
  /* 第43轮：不可信通道下的基线结果不入缓存；并发切换按序号让位；伪路径标签不给复制路径入口 */
  check('不可信通道的磁盘基线不写入缓存', coreSource.includes('if (baseResult.unchecked !== true) ideBaselineSet(cacheKey, baselineErrors)'))
  check('并发 applyProject 按序号让位', appSource.includes('const seq = ++applySeqRef.current') && appSource.includes('if (seq !== applySeqRef.current) return true'))
  check('伪路径标签不提供复制路径菜单', appSource.includes("String(tabMenu.path).startsWith('~') ? null : h(G.MenuItem, { icon: 'file'") && appSource.includes("String(tabMenu.path).startsWith('~') ? null : h(G.MenuItem, { icon: 'code'"))
  check('重命名两分支共用计划校验且 stale 显式报错', editorSource.includes('applyRenamePlan') && editorSource.includes('problems.renameStale') && !editorSource.includes('ideFormatRequestIsCurrent(item.openModel, item.version, null)) return'))
  check('崩溃取消回合携带 turnId 且复制异步不跨卸载', appSource.includes('turnId: item.turnId') && hostTurnsSource.includes('expectedTurnId') && hostTurnsSource.includes('active.turnId !== expectedTurnId'))
  /* 易用性 1–6：首次引导、快捷键上手指南、插入反馈、非 Git AI 改动弹窗、LSP 引导、命令别名分组。 */
  const terminalSource = readFileSync(new URL('../src/client/30-terminal.js', import.meta.url), 'utf8')
  const workbenchSource = readFileSync(new URL('../src/client/62-workbench.js', import.meta.url), 'utf8')
  const usabilityCounts = new Map()
  for (const match of i18nSource.matchAll(/^\s*'((?:onboarding|shortcuts\.tab|shortcuts\.guide|ai\.turns|ai\.promptInserted|lspGuide|commands\.group)\.[^']+)':/gm)) {
    usabilityCounts.set(match[1], (usabilityCounts.get(match[1]) ?? 0) + 1)
  }
  check('易用性新增文案中英成对', usabilityCounts.size >= 30 && [...usabilityCounts.values()].every((count) => count === 2), [...usabilityCounts].filter(([, count]) => count !== 2).map(([key, count]) => `${key}:${count}`).join(','))
  check('首次引导与 LSP 引导组件暴露', typeof G3?.FirstRunGuide === 'function' && typeof G3?.LspGuideDialog === 'function' && typeof G3?.onboarding?.dismiss === 'function' && G3?.ONBOARDING_KEY === 'ide-code:onboarding:v1')
  check('空编辑器接线首次引导并可关闭', appSource.includes('G.FirstRunGuide') && appSource.includes('onboardingDismissed') && appSource.includes('G.onboarding.dismiss') && appSource.includes('onboardingAi'))
  check('快捷键弹窗有快捷键与上手指南两页', appSource.includes('shortcutsTab') && appSource.includes("setShortcutsTab('guide')") && appSource.includes("t('shortcuts.tabGuide')") && appSource.includes("t('shortcuts.guide.title')"))
  check('AI 插入反馈 helpers 与样式接线', typeof G3?.flashComposer === 'function' && typeof G3?.focusComposer === 'function' && coreSource.includes('.ide-composer-attention') && insertSource.includes('G.flashComposer()') && panelSource.includes("G.refToast(t('ai.promptInserted'), 'ok')") && appSource.includes("t('context.inserted')") && terminalSource.includes('G.focusComposer()'))
  check('非 Git 工作区可从状态栏/活动栏打开 AI 改动弹窗', appSource.includes('aiTurnsOpen') && appSource.includes('renderAiTurnsDialog') && appSource.includes("t('ai.turnsTitle')") && panelSource.includes('G.AiTurnsPanel = function') && panelSource.includes('showEmpty'))
  check('AI 回合结束/恢复后刷新改动卡', appSource.includes('setGitRefreshToken((token) => token + 1)') && panelSource.includes('props.onRestored?.()') && panelSource.includes('props.refreshToken'))
  check('LSP 缺失引导可从状态栏、命令与跳转失败触发', appSource.includes('openLspGuide') && appSource.includes("G.bus.on('lsp:definition-missing'") && appSource.includes('G.LspGuideDialog') && editorSource.includes("G.bus.emit('lsp:definition-missing'") && appSource.includes('silentReady'))
  check('命令面板命令带中文别名与分组', Array.isArray(G3?.COMMAND_ENTRIES) && G3.COMMAND_ENTRIES.every((entry) => Array.isArray(entry) && entry.length >= 4 && typeof entry[2] === 'string' && Array.isArray(entry[3])) && appSource.includes('commands.group.${group') && workbenchSource.includes("item.group === 'string'"))
  if (typeof G3?.pickerFilter === 'function') {
    const items = [
      { id: 'explorer', label: 'Explorer', hint: '⌘⇧E' },
      { id: 'terminal', label: 'Terminal', detail: 'Panel', keywords: ['终端', '命令行'], hint: '⌘`' },
      { id: 'search', label: 'Search', detail: '终端搜索' },
    ]
    const alias = G3.pickerFilter(items, '终端', 'text')
    const detail = G3.pickerFilter(items, '终端', 'text')
    check('命令面板可按中文别名与分组搜索', alias[0]?.id === 'terminal' && detail.some((item) => item.id === 'search'))
  }
}

/* 图标悬浮提示：title 暂存、定位、第二次悬停不丢目标、离开还原 */
{
  const G4 = windowStub.__IDE_CODE__?.G
  const makeNode = (tag, attrs = {}) => ({
    tag,
    attrs: { ...attrs },
    style: {},
    children: [],
    parentNode: null,
    isConnected: true,
    offsetWidth: 80,
    offsetHeight: 24,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null },
    setAttribute(name, value) { this.attrs[name] = String(value) },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) },
    removeAttribute(name) { delete this.attrs[name] },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child },
    removeChild(child) { this.children = this.children.filter((item) => item !== child); child.parentNode = null },
    remove() { if (this.parentNode && typeof this.parentNode.removeChild === 'function') this.parentNode.removeChild(this) },
  })
  const body = makeNode('body')
  const root = makeNode('div', { class: 'ide-root' })
  const icon = makeNode('button', { title: '新建文件' })
  icon.getBoundingClientRect = () => ({ left: 100, top: 20, width: 26, height: 26, right: 126, bottom: 46 })
  icon.closest = (selector) => {
    if (selector.includes('.ide-root') || selector.includes('#ide-portal-root')) return root
    if (selector.includes('[title]') || selector.includes('[data-ide-tip]')) {
      return icon.hasAttribute('title') || icon.hasAttribute('data-ide-tip') ? icon : null
    }
    return null
  }
  root.closest = (selector) => (selector.includes('.ide-root') || selector.includes('#ide-portal-root') ? root : null)
  let hit = icon
  const handlers = new Map()
  const add = (type, fn) => {
    if (!handlers.has(type)) handlers.set(type, [])
    handlers.get(type).push(fn)
  }
  const remove = (type, fn) => { handlers.set(type, (handlers.get(type) ?? []).filter((item) => item !== fn)) }
  const emit = (type, event) => { for (const fn of [...(handlers.get(type) ?? [])]) fn({ type, target: icon, ...event }) }
  const saved = {
    body, add: documentStub.addEventListener, remove: documentStub.removeEventListener,
    elementFromPoint: documentStub.elementFromPoint, elementsFromPoint: documentStub.elementsFromPoint,
    createElement: documentStub.createElement, winAdd: windowStub.addEventListener, winRemove: windowStub.removeEventListener,
  }
  documentStub.body = body
  documentStub.addEventListener = add
  documentStub.removeEventListener = remove
  documentStub.elementFromPoint = () => hit
  documentStub.elementsFromPoint = () => [hit]
  documentStub.createElement = (tag) => makeNode(tag)
  windowStub.addEventListener = add
  windowStub.removeEventListener = remove
  try {
    const dispose = G4.installHoverTips()
    emit('pointermove', { pointerType: 'mouse', clientX: 110, clientY: 30 })
    await new Promise((resolve) => setTimeout(resolve, 230))
    const tip = body.children.find((node) => typeof node.className === 'string' && node.className.includes('ide-hover-tip'))
    check('悬浮提示延迟显示并暂存 title（关闭慢速原生提示）', tip !== undefined && tip.style.display === 'block' && tip.textContent === '新建文件' && tip.style.left === '73px' && tip.style.top === '52px' && !icon.hasAttribute('title') && icon.getAttribute('data-ide-tip') === '新建文件', JSON.stringify({ tip: tip?.style, attrs: icon.attrs }))
    emit('pointermove', { pointerType: 'mouse', clientX: 111, clientY: 31 })
    check('悬浮提示在图标内移动不丢失目标', tip?.style.display === 'block' && tip?.textContent === '新建文件' && icon.getAttribute('data-ide-tip') === '新建文件')
    hit = root
    emit('pointermove', { pointerType: 'mouse', clientX: 300, clientY: 30 })
    check('离开图标后隐藏并还原 title', tip?.style.display === 'none' && icon.getAttribute('title') === '新建文件' && !icon.hasAttribute('data-ide-tip'), JSON.stringify(icon.attrs))
    hit = icon
    emit('focusin', {})
    check('键盘聚焦图标也显示悬浮提示', tip?.style.display === 'block' && tip?.textContent === '新建文件' && !icon.hasAttribute('title'))
    emit('keydown', { key: 'Escape' })
    check('Esc 关闭悬浮提示并还原 title', tip?.style.display === 'none' && icon.getAttribute('title') === '新建文件')
    emit('pointerdown', {})
    emit('focusin', {})
    check('鼠标点击后的聚焦不弹出提示', tip?.style.display === 'none' && icon.getAttribute('title') === '新建文件')
    dispose()
    check('卸载悬浮提示时移除监听并还原 title', icon.getAttribute('title') === '新建文件' && !icon.hasAttribute('data-ide-tip') && (handlers.get('pointermove') ?? []).length === 0)
  } finally {
    documentStub.body = saved.body
    documentStub.addEventListener = saved.add
    documentStub.removeEventListener = saved.remove
    documentStub.elementFromPoint = saved.elementFromPoint
    documentStub.elementsFromPoint = saved.elementsFromPoint
    documentStub.createElement = saved.createElement
    windowStub.addEventListener = saved.winAdd
    windowStub.removeEventListener = saved.winRemove
  }
}

/* macOS DSH 的 MenuSurface 会在 body 追加一块不透明原生毛玻璃 backing（DOM 在菜单表面之后），
   插件不能把它抬到与菜单表面同层，否则整块 menu 只剩空白底板（菜单内容全被盖住）。 */
{
  const menuBlock = /html\[data-ide\] \[data-menu-material\][^{]*\{([^}]*)\}/.exec(code)
  const backingRule = /html\[data-ide\] \[data-menu-backing\]\s*\{([^}]*)\}/.exec(code)
  const menuZ = menuBlock === null ? NaN : Number(/z-index:\s*(\d+)/.exec(menuBlock[1])?.[1])
  const backingZ = backingRule === null ? NaN : Number(/z-index:\s*(\d+)/.exec(backingRule[1])?.[1])
  check('macOS 菜单原生 backing 层级低于菜单表面（避免空白弹层）',
    Number.isFinite(menuZ) && Number.isFinite(backingZ) && backingZ < menuZ && !/\[data-menu-material\],\s*html\[data-ide\] \[data-menu-backing\]/.test(code),
    JSON.stringify({ menuZ, backingZ }))
}

/* 易用性：快捷键动作 id、提交框守卫、指南无无关提示、焦点循环 helper 与目录刷新合并 */
if (windowStub.__IDE_CODE__?.G !== undefined) {
  const G0 = windowStub.__IDE_CODE__.G
  const entryIds = Array.isArray(G0.COMMAND_ENTRIES) ? G0.COMMAND_ENTRIES.map((entry) => entry[0]) : []
  check('快捷键弹窗动作 id 与命令表一致（shortcuts）',
    entryIds.includes('shortcuts') && !entryIds.includes('shortcutsDialog')
    && G0.SHORTCUTS.some((entry) => entry.action === 'shortcuts')
    && !/keyOf\('shortcutsDialog'\)/.test(code) && !/guide-lsp/.test(code))

  const savedActive = documentStub.activeElement
  try {
    documentStub.activeElement = { closest: (selector) => selector === '[data-ide-commit-message]' ? {} : null }
    check('提交输入框聚焦时允许 commit 动作', G0.isGitCommitInputFocused() === true)
    documentStub.activeElement = { closest: () => null }
    check('编辑器/普通控件聚焦时不触发 commit 动作', G0.isGitCommitInputFocused() === false)
    documentStub.activeElement = null
    check('无焦点时不触发 commit 动作', G0.isGitCommitInputFocused() === false)
  } finally {
    documentStub.activeElement = savedActive
  }
  const shortcutSrc = readFileSync(join(root, 'src', 'client', '85-shortcuts.js'), 'utf8')
  const appSrc = readFileSync(join(root, 'src', 'client', '89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src', 'client', '90-app.js'), 'utf8')
  const panelSrc = readFileSync(join(root, 'src', 'client', '50-panels.js'), 'utf8')
  check('提交快捷键仅由按键 bridge 守卫，命令面板可直接调用 handler',
    shortcutSrc.includes("if (action === 'commit' && G.isGitCommitInputFocused() !== true) return")
    && !/commit: \(\) => \{\s*if \(G\.isGitCommitInputFocused\(\) !== true\) return/.test(appSrc)
    && panelSrc.includes("'data-ide-commit-message': ''"))

  {
    let focused = ''
    const make = (name) => ({ name, hidden: false, focus() { focused = name } })
    const nodes = [make('first'), make('last')]
    const doc = { activeElement: nodes[1] }
    const dialog = { ownerDocument: doc, querySelectorAll: () => nodes }
    let prevented = 0
    const event = (shiftKey) => ({ key: 'Tab', shiftKey, preventDefault() { prevented += 1 } })
    G0.trapModalTab(dialog, event(false))
    check('弹窗焦点循环：末项 Tab 回到首项', focused === 'first' && prevented === 1)
    doc.activeElement = nodes[0]
    G0.trapModalTab(dialog, event(true))
    check('弹窗焦点循环：首项 Shift+Tab 回到末项', focused === 'last' && prevented === 2)
    doc.activeElement = null
    G0.trapModalTab(dialog, event(false))
    check('弹窗焦点循环：焦点在弹窗外时 Tab 进入首项', focused === 'first' && prevented === 3)
    doc.activeElement = null
    G0.trapModalTab(dialog, event(true))
    check('弹窗焦点循环：焦点在弹窗外时 Shift+Tab 进入末项', focused === 'last' && prevented === 4)
  }

  {
    const calls = []
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const refresh = G0.createKeyedRefreshQueue(async (key, value) => {
      calls.push([key, value])
      if (calls.length === 1) await gate
    })
    const first = refresh('dir', 1)
    const second = refresh('dir', 2)
    const other = refresh('other', 3)
    check('目录刷新合并：同 key 在途只发一次，不同 key 不受影响', calls.length === 2)
    release()
    await Promise.all([first, second, other])
    check('目录刷新合并：尾随一次并采用最新参数',
      calls.filter(([key]) => key === 'dir').map(([, value]) => value).join(',') === '1,2'
      && calls.filter(([key]) => key === 'other').length === 1)
  }
  {
    let attempts = 0
    const refresh = G0.createKeyedRefreshQueue(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('boom')
    })
    let failedOnce = false
    try { await refresh('dir') } catch { failedOnce = true }
    let recovered = false
    try { await refresh('dir'); recovered = true } catch { /* ignore */ }
    check('目录刷新合并：异常后释放队列，后续可重试', failedOnce && recovered && attempts === 2)
  }
}

{
  /* 会话弹窗与 UsageDock 是组件内联逻辑，无可独立挂载的导出函数；这里钉住接线，
     行为侧分别由 test-client-races（会话新建过期）与 selftest-audit4-panels（冲突残留）覆盖。 */
  const appSrc = readFileSync(join(root, 'src', 'client', '89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src', 'client', '90-app.js'), 'utf8')
  const dockSrc = readFileSync(join(root, 'src', 'client', '60-dock.js'), 'utf8')
  check('会话弹窗：当前会话注入受弹窗工作区限制',
    appSrc.includes("const dialogIsCurrentWorkspace = dialogPath === '' || currentRoot === '' || G.sameWorkspacePath(dialogPath, currentRoot)")
    && appSrc.includes('const hostSessions = dialogIsCurrentWorkspace &&'))
  check('会话弹窗：本地回退列表按弹窗工作区过滤',
    appSrc.includes("const scopeRoot = dialogPath !== '' ? dialogPath : currentRoot")
    && appSrc.includes('!G.sameWorkspacePath(root, scopeRoot)')
    && !appSrc.includes("if (currentRoot !== '' && root !== '' && root !== currentRoot) return false"))
  check('UsageDock：侧栏面板消失时先还原再返回',
    dockSrc.includes("if (sidepanel === null || sidepanel === undefined) {\n        if (state.el !== null) restore()\n        return\n      }"))
}

{
  /* G.setVisibleInterval：页面隐藏暂停、恢复重启、stop 幂等并移除监听。
     替换 window/document 的计时与监听桩，只测真实 helper，避免组件触发器介入。 */
  const listeners = []
  let starts = 0
  let stops = 0
  const savedSetInterval = windowStub.setInterval
  const savedClearInterval = windowStub.clearInterval
  const savedAddListener = documentStub.addEventListener
  const savedRemoveListener = documentStub.removeEventListener
  const savedVisibility = documentStub.visibilityState
  windowStub.setInterval = () => { starts += 1; return starts }
  windowStub.clearInterval = () => { stops += 1 }
  documentStub.addEventListener = (type, fn) => { if (type === 'visibilitychange') listeners.push(fn) }
  documentStub.removeEventListener = (type, fn) => {
    if (type !== 'visibilitychange') return
    const index = listeners.indexOf(fn)
    if (index >= 0) listeners.splice(index, 1)
  }
  documentStub.visibilityState = 'visible'
  try {
    const stop = G.setVisibleInterval(() => {}, 100)
    check('setVisibleInterval：可见时启动并监听 visibilitychange', starts === 1 && listeners.length === 1, `${starts}/${listeners.length}`)
    documentStub.visibilityState = 'hidden'
    listeners[0]()
    check('setVisibleInterval：页面隐藏时暂停计时器', starts === 1 && stops === 1, `${starts}/${stops}`)
    documentStub.visibilityState = 'visible'
    listeners[0]()
    check('setVisibleInterval：恢复可见时重启计时器', starts === 2 && stops === 1, `${starts}/${stops}`)
    stop()
    check('setVisibleInterval：stop 清计时器并移除监听', starts === 2 && stops === 2 && listeners.length === 0, `${starts}/${stops}/${listeners.length}`)
    stop()
    check('setVisibleInterval：重复 stop 不重复清理', starts === 2 && stops === 2 && listeners.length === 0, `${starts}/${stops}/${listeners.length}`)
  } finally {
    windowStub.setInterval = savedSetInterval
    windowStub.clearInterval = savedClearInterval
    documentStub.addEventListener = savedAddListener
    documentStub.removeEventListener = savedRemoveListener
    documentStub.visibilityState = savedVisibility
  }
}

console.log('本轮优化契约（诊断防抖 / DOM 扫描 / 文件树键盘 / 英文副标题）')
{
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  const editor = read('src/client/20-editor.js')
  const main = read('src/client/99-main.js')
  const panels = read('src/client/50-panels.js')
  const en = read('locale/en.json')
  check('onDidChangeMarkers 150ms 防抖且 dispose 清理计时器',
    editor.includes('publishProblemsTimer = window.setTimeout') && editor.includes('150') && editor.includes('window.clearTimeout(publishProblemsTimer)') && editor.includes('if (publishProblemsTimer !== 0)'),
    '20-editor.js')
  check('MutationObserver 仅在工作区菜单存在时排全量扫描',
    main.includes("if (isDeleteText(text) && isRenameMenuText(text))") && main.includes("scheduleScan(60)"),
    '99-main.js')
  check('文件树目录行标注 aria-expanded 并支持方向键/Home/End 导航',
    panels.includes("'aria-expanded': isDir") && panels.includes("event.key === 'ArrowDown'") && panels.includes("event.key === 'Home'"),
    '50-panels.js')
  check('英文副标题为 IDE CODE', en.includes('"subtitle": "IDE CODE"'), 'locale/en.json')
}

console.log('UI 精简与搜索命中上下文')
{
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  const core = read('src/client/00-core.js')
  const app = read('src/client/90-app.js')
  const dock = read('src/client/60-dock.js')
  const panels = read('src/client/50-panels.js')
  const shortcuts = read('src/client/85-shortcuts.js')
  const window = G.searchMatchWindow
  check('搜索命中窗口 helper 已导出', typeof window === 'function')
  if (typeof window === 'function') {
    const long = `${'x'.repeat(500)}NEEDLE${'y'.repeat(200)}`
    const cropped = window({ text: long, start: 500, end: 506 }, 160)
    check('超长命中行只保留命中附近上下文', cropped.hit === 'NEEDLE' && cropped.before.startsWith('…') && cropped.after.endsWith('…') && `${cropped.before}${cropped.hit}${cropped.after}`.length <= 162)
    const short = window({ text: 'abc', start: 1, end: 2 }, 160)
    check('短命中行原样分段', short.before === 'a' && short.hit === 'b' && short.after === 'c')
    const invalid = window({ text: 'abc', start: 9, end: 9 }, 160)
    check('越界命中回退原文', invalid.before === 'abc' && invalid.hit === '' && invalid.after === '')
  }
  check('标题栏提供布局/外观“更多”菜单', app.includes("t('app.layoutEditor')") && app.includes("t('app.appearance')") && app.includes("name: 'more'"))
  check('状态栏左右分组且保存流水线收进“保存时”弹层', app.includes("className: 'ide-statusbar-group ide-statusbar-left'") && app.includes("className: 'ide-statusbar-group ide-statusbar-right'") && app.includes("className: 'ide-menu ide-status-menu'") && app.includes('auto: pipelinePrefs.auto !== true'))
  check('标题栏与状态栏弹层走 portal 以免被停靠会话或状态栏裁剪', app.includes('className: \'ide-menu ide-titlebar-menu\'') && app.includes('G.portal(h(') && app.includes("!moreMenuRef.current?.contains?.(event.target)") && app.includes("!statusMenuRef.current?.contains?.(event.target)"))
  check('三个新弹层菜单复用焦点归还与键盘导航',
    app.includes('G.useExplorerMenuFocus(moreMenuOpen, moreMenuRef, moreMenuBtnRef') &&
    app.includes('G.useExplorerMenuFocus(statusMenuOpen, statusMenuRef, statusMenuBtnRef') &&
    dock.includes('G.useExplorerMenuFocus(quickMenuOpen, quickMenuRef, quickMenuBtnRef') &&
    !app.includes('onKeyDown: menuKeyDown') && !dock.includes('G.explorerMenuMove(event.currentTarget, event)'))
  check('布局预设菜单项暴露单选状态',
    app.includes("role: 'menuitemradio'") && app.includes('checked: layoutPreset === key') &&
    panels.includes("'aria-checked': props.checked") && panels.includes('[role="menuitemradio"]'))
  check('空编辑器提供打开文件/交给 AI/上手指引入口', app.includes("t('welcome.openFile')") && app.includes("t('welcome.ai')") && app.includes("t('welcome.guide')"))
  check('命令面板可重新打开上手引导', app.includes('reopenOnboarding:') && shortcuts.includes("'reopenOnboarding', 'palette.reopenOnboarding'"))
  check('聊天栏快捷提示收进 portal 菜单', dock.includes("className: 'ide-menu ide-dock-quickmenu'") && dock.includes('setQuickMenuOpen') && dock.includes('G.portal(h(') && dock.includes("!quickMenuRef.current?.contains?.(event.target)"))
  check('状态颜色不再硬编码红/黄', !app.includes("color: '#f85149'") && !app.includes("color: '#e5c07b'"))
  check('图标按钮约 32px 且状态语义色有 token', core.includes('.ide-iconbtn{width:32px;height:32px;') && core.includes('--ide-warning:') && core.includes('--ide-error:'))
  check('tooltip 不再使用硬编码深色底', !core.includes('background:#2c2f36'))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
