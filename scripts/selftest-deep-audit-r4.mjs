#!/usr/bin/env node
/**
 * 全功能深度审计第四轮回归：确有必要项的特征测试。
 * 用源码提取 + VM 驱动真实函数/回调，失败即回归。
 *  1) POSIX 文件名含字面反斜杠时不被当分隔符（20-editor.js / 90-app.js）
 *  2) pruneMissingTabs 不关闭已删除文件的 diff 标签（90-app.js）
 *  3) F8 同行多诊断按列跳转（90-app.js）
 *  4) gitStatusCache.clear() 推进 generation 防旧响应回写（90-app.js）
 *  5) terminal:send emit 携带发起工作区 root，终端用它标记 pending（90-app.js / 30-terminal.js）
 * 用法：node scripts/selftest-deep-audit-r4.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const editorSrc = readFileSync(join(ROOT, 'src/client/20-editor.js'), 'utf8')
const appSrc = readFileSync(join(ROOT, 'src/client/89-app-helpers.js'), 'utf8') + readFileSync(join(ROOT, 'src/client/90-app.js'), 'utf8')
const termSrc = readFileSync(join(ROOT, 'src/client/30-terminal.js'), 'utf8')
const dockSrc = readFileSync(join(ROOT, 'src/client/60-dock.js'), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

function matchingBrace(src, open) {
  let depth = 0
  let i = open
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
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

function extractFn(src, signature) {
  const at = src.indexOf(signature)
  if (at < 0) throw new Error(`missing ${signature}`)
  const open = src.indexOf('{', at)
  return src.slice(at, matchingBrace(src, open) + 1)
}

function extractUseCallback(src, name) {
  const marker = `const ${name} = useCallback(`
  const at = src.indexOf(marker)
  if (at < 0) throw new Error(`missing callback ${name}`)
  const start = at + marker.length
  const arrow = src.indexOf('=>', start)
  const open = src.indexOf('{', arrow)
  return src.slice(start, matchingBrace(src, open) + 1)
}

function extractArrowAfter(src, marker) {
  const at = src.indexOf(marker)
  if (at < 0) throw new Error(`missing ${marker}`)
  const paren = src.indexOf('(', at + marker.length)
  const open = src.indexOf('{', paren)
  return src.slice(paren, matchingBrace(src, open) + 1)
}

function run(fnSrc, ctx) { return vm.runInNewContext(`(${fnSrc})`, ctx) }

/* ── 1) POSIX 反斜杠平台归一 ─────────────────────────────────────────── */
{
  const posixG = { projectRoot: '/proj/rep\\ort.txt', isWindowsPlatform: () => false }
  const idpRootPosix = run(extractFn(editorSrc, 'function ideProjectRoot('), { G: posixG })
  check('ideProjectRoot POSIX 保留字面反斜杠', idpRootPosix() === '/proj/rep\\ort.txt', idpRootPosix())

  const idpRelPosix = run(extractFn(editorSrc, 'function ideProjectRelativePath('), { G: posixG })
  check('ideProjectRelativePath POSIX 保留字面反斜杠', idpRelPosix('/proj', '/proj/rep\\ort.txt') === 'rep\\ort.txt', idpRelPosix('/proj', '/proj/rep\\ort.txt'))

  const uriFn = run(extractFn(editorSrc, 'function ideModelUri('), { G: { isWindowsPlatform: () => false } })
  const monaco = { Uri: { file: (p) => ({ path: p }) } }
  check('ideModelUri POSIX 保留字面反斜杠', uriFn(monaco, '/proj', 'rep\\ort.txt').path === '/proj/rep\\ort.txt', uriFn(monaco, '/proj', 'rep\\ort.txt').path)

  const openRelPosix = run(extractFn(appSrc, 'function ideOpenRelativePath('), {
    G: { isWindowsPlatform: () => false, sameWorkspacePath: (a, b) => a === b },
  })
  check('ideOpenRelativePath POSIX 保留字面反斜杠', openRelPosix('/proj', '/proj/rep\\ort.txt') === 'rep\\ort.txt', openRelPosix('/proj', '/proj/rep\\ort.txt'))

  // matchingBrace 在正则字面量 `/^file:\/\//i` 的 `//` 处误判，故用源码窗口而非完整提取。
  const mentionAt = dockSrc.indexOf('async function ideOpenMention(')
  const mentionFn = dockSrc.slice(mentionAt, mentionAt + 900)
  check('ideOpenMention 源码含平台守卫', /isWindowsPlatform[\s\S]{0,300}\?\s*rawPath\.replace/.test(mentionFn), '未见平台守卫包裹反斜杠归一')

  const winG = { projectRoot: 'C:\\proj', isWindowsPlatform: () => true }
  const idpRootWin = run(extractFn(editorSrc, 'function ideProjectRoot('), { G: winG })
  check('ideProjectRoot Windows 仍归一反斜杠', idpRootWin() === 'C:/proj', idpRootWin())
}

/* ── 2) pruneMissingTabs 不关闭 diff 标签 ────────────────────────────── */
{
  const code = extractUseCallback(appSrc, 'pruneMissingTabs')
  const diffTab = { path: 'src/deleted.ts', kind: 'diff', identity: 'd1' }
  const fileTab = { path: 'src/gone.ts', kind: 'file', identity: 'f1' }
  const tabs = [diffTab, fileTab]
  const ctx = {
    project: { root: '/proj' },
    tabs,
    sessionGenerationRef: { current: 0 },
    G: { api: async () => { throw { code: 'not-found' } }, projectRoot: '/proj' },
    setTabs: (updater) => { ctx.result = updater(tabs) },
    tabsRef: { current: tabs },
    dropEditorBuffer: () => {},
    setActivePath: () => {},
    showBanner: () => {},
  }
  const fn = run(code, ctx)
  await fn()
  check('pruneMissingTabs 关闭真实缺失文件', Array.isArray(ctx.result) && !ctx.result.some((t) => t.identity === 'f1'), JSON.stringify(ctx.result))
  check('pruneMissingTabs 保留已删除文件的 diff 标签', Array.isArray(ctx.result) && ctx.result.some((t) => t.identity === 'd1'), JSON.stringify(ctx.result))
}

/* ── 3) F8 同行多诊断按列跳转 ────────────────────────────────────────── */
{
  const code = extractUseCallback(appSrc, 'jumpProblem')
  const ctx = {
    G: {
      problemsStore: { value: { 'a.ts': { items: [{ line: 5, column: 3 }, { line: 5, column: 9 }] } } },
      cursorStore: { get: () => ({ path: 'a.ts', line: 5, column: 5 }) },
    },
    activePath: 'a.ts',
    patchUi: () => {},
    openFileAt: (path, line, column) => { ctx.opened = { path, line, column } },
  }
  const fn = run(code, ctx)
  fn(1)
  check('F8 同行跳到光标之后的诊断列', ctx.opened && ctx.opened.column === 9, JSON.stringify(ctx.opened))
}

/* ── 4) gitStatusCache.clear 推进 generation ─────────────────────────── */
{
  const start = appSrc.indexOf('G.gitStatusCache = (function createGitStatusCache()')
  const open = appSrc.indexOf('{', start)
  const iife = appSrc.slice(start + 'G.gitStatusCache = '.length, matchingBrace(appSrc, open) + 1) + ')'
  const cache = vm.runInNewContext(`(${iife})()`, { window: { addEventListener() {} } })
  const k1 = cache.key('/a', '/a')
  cache.store(k1, 'v', 1000)
  cache.clear()
  const k2 = cache.key('/a', '/a')
  check('gitStatusCache.clear 推进 generation', k1 !== k2, `${k1} vs ${k2}`)
  check('gitStatusCache.clear 清值', cache.value(k1, 1000) === undefined)
}

/* ── 5) terminal:send 携带发起工作区 root ────────────────────────────── */
{
  const emits = []
  const conn = run(extractUseCallback(appSrc, 'connectSsh'), {
    patchUi: () => {},
    projectRef: { current: { root: '/wsA' } },
    G: { sshTerminalCommand: () => 'ssh x', bus: { emit: (name, detail) => emits.push({ name, detail }) } },
    window: { setTimeout: (fn) => fn() },
  })
  conn('alias', 'ssh')
  check('connectSsh emit 携带发起 root', emits.length === 1 && emits[0].detail.root === '/wsA', JSON.stringify(emits))

  const emits2 = []
  const runTask = run(extractUseCallback(appSrc, 'runTerminalTask'), {
    project: { root: '/wsB' },
    writeJson: () => {},
    ideLastTaskKey: (r) => `k:${r}`,
    patchUi: () => {},
    G: { bus: { emit: (name, detail) => emits2.push({ name, detail }) } },
    window: { setTimeout: (fn) => fn() },
  })
  runTask({ id: 'npm test' })
  check('runTerminalTask emit 携带发起 root', emits2.length === 1 && emits2[0].detail.root === '/wsB', JSON.stringify(emits2))

  // 终端监听：收到带 root 的 detail 时用它标记 pending，而不是当前 rootRef
  const listener = extractArrowAfter(termSrc, "G.bus.on('terminal:send',")
  const pushed = []
  const ctxT = {
    detail: { text: 'cmd', root: '/wsA' },
    rootRef: { current: '/wsB' },
    bootRef: { current: 3 },
    pendingInputRef: { current: pushed },
    drainPending: () => {},
    setLastTask: () => {},
    activeRef: { current: null },
    sessionsRef: { current: [] },
    taskTargetRef: { current: null },
    creatingRef: { current: null },
    restoringRef: { current: false },
    createSession: () => {},
  }
  const listenerFn = run(listener, ctxT)
  listenerFn(ctxT.detail)
  check('terminal 监听用 detail.root 标记 pending', pushed.length === 1 && pushed[0].root === '/wsA', JSON.stringify(pushed))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
