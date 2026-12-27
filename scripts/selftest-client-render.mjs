#!/usr/bin/env node
/**
 * 渲染冒烟：把 client 零件拼成未压缩产物，用假 React 与最小 DOM 直接调用根组件。
 *
 * 为什么必须跑：渲染期在 `useState` / `useMemo` 里读到的 const 若声明在更下面，
 * 就是 TDZ（`Cannot access 'x' before initialization`），打开 IDE 直接白屏；
 * 静态 grep 与只抽函数的自测都抓不到，只有真跑一遍组件函数才会炸。
 * 假 React 立即执行 useMemo/useCallback、忽略 effect，足已暴露顺序问题。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outPath = join(mkdtempSync(join(tmpdir(), 'ide-client-render-')), 'client.js')
execFileSync(process.execPath, ['scripts/build-client.mjs', '--no-minify', '--out', outPath], { cwd: repoRoot, stdio: 'inherit' })

const noop = () => {}
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (value) => [typeof value === 'function' ? value() : value, noop],
  useEffect: noop,
  useRef: (value) => ({ current: value }),
  useMemo: (factory) => factory(),
  useCallback: (factory) => factory,
  useLayoutEffect: noop,
}

globalThis.window = globalThis
globalThis.document = {
  documentElement: { getAttribute: () => 'dark', setAttribute: noop, style: {} },
  body: { appendChild: noop, classList: { add: noop, remove: noop, toggle: noop } },
  createElement: () => ({ style: {}, appendChild: noop, setAttribute: noop, addEventListener: noop, classList: { add: noop, remove: noop, toggle: noop } }),
  getElementById: () => null,
  addEventListener: noop,
  removeEventListener: noop,
  querySelector: () => null,
}
globalThis.localStorage = { getItem: () => null, setItem: noop, removeItem: noop }
globalThis.fetch = () => Promise.resolve({ ok: true, json: async () => ({}), text: async () => '' })
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
globalThis.matchMedia = () => ({ matches: false, addEventListener: noop, removeEventListener: noop })
globalThis.MonacoEnvironment = {}
globalThis.__ModuleLoader__ = { load: ({ factory }) => { globalThis.__IDE_FACTORY__ = factory } }

eval(readFileSync(outPath, 'utf8'))
const plugin = globalThis.__IDE_FACTORY__(() => fakeReact)
const G = globalThis.__IDE_CODE__?.G
assert.ok(G !== undefined, 'factory 应暴露 window.__IDE_CODE__.G')
assert.equal(typeof G.IdeApp, 'function', 'G.IdeApp 必须是组件函数')
assert.ok(plugin !== null && typeof plugin === 'object', 'factory 应返回插件对象')

G.ctx = { get: () => null }
G.api = async () => ({})
G.serverBase = () => ''
G.useT = () => (key) => key
G.useTheme = () => 'dark'
G.useProblems = () => []
G.isWindowsPlatform = () => false
G.projectRoot = ''
G.backdropPref = { get: () => false }
G.backdropStrengthPref = { get: () => 0 }

assert.doesNotThrow(() => G.IdeApp({ useSessions: () => undefined }))
console.log('selftest-client-render: 1 passed, 0 failed')
