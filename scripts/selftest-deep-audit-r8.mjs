#!/usr/bin/env node
/**
 * 第八轮深度审计落地特征测试（全功能只读审计后的确有必要修复）。
 * 用源码提取 + VM 驱动真实函数，失败即回归。覆盖：
 *  1) 99-main IdeHeaderEntry 用 G.t（裸 t 会 ReferenceError）
 *  2) 20-editor onMonacoMouseMove 未按修饰键也记录 hover 位置
 *  3) 18-markdown parseBracket 两循环有长度上界（防 O(n²)）
 *  4) 10-icons FooterAction active 态 aria-label 随状态更新 / aria-pressed
 *  5) 90-app open-with 反斜杠归一按平台守卫
 *  6) 90-app manifestPaths 反斜杠归一按平台守卫
 *  7) 90-app 外部定义 pseudoPath 反斜杠归一按平台守卫
 *  8) 62-workbench manifest.path / files 反斜杠归一按平台守卫
 *  9) gitEnv 剔除六个 GIT_* 定位变量（数据完整性）
 * 10) gitSpawn stdout/stderr data 有 MAX_BUFFER 检查
 * 11) lsp onData 对超大 Content-Length 调 fail 终止会话
 * 用法：node scripts/selftest-deep-audit-r8.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const mainSrc = read('src/client/99-main.js')
const editorSrc = read('src/client/20-editor.js')
const markdownSrc = read('src/client/18-markdown.js')
const iconsSrc = read('src/client/10-icons.js')
const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
const workbenchSrc = read('src/client/62-workbench.js')
const gitSrc = read('host/git.js')
const gitEnvSrc = read('host/git-env.js')
const coreSrc = read('src/client/00-core.js')
const lspSrc = read('host/lsp.js')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}
function attempt(name, fn) {
  try { fn() } catch (error) { failed += 1; console.error(`  FAIL ${name} — 抛异常: ${error?.message ?? error}`) }
}

function matchingBrace(src, open) {
  let depth = 0
  let i = open
  while (i < src.length) {
    const c = src[i], n = src[i + 1]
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
function run(fnSrc, ctx) { return vm.runInNewContext(`(${fnSrc})`, ctx) }
/* 用标记截取文本段，避开 matchingBrace 对正则字面量的误判 */
function seg(src, startMark, before, after) {
  const at = src.indexOf(startMark)
  if (at < 0) return ''
  const from = before === 0 ? at : at - before
  const to = after === undefined ? src.length : at + after
  return src.slice(Math.max(0, from), to)
}

/* ── 1) IdeHeaderEntry 用 G.t ─────────────────────────────────────────── */
attempt('IdeHeaderEntry 渲染不抛 ReferenceError', () => {
  const G = { useMode: () => false, enterIde: () => {}, t: (k) => k }
  const h = (tag, props, child) => ({ tag, props, child })
  const fn = run(extractFn(mainSrc, 'G.IdeHeaderEntry = function IdeHeaderEntry()'), { G, h })
  const el = fn()
  check('IdeHeaderEntry 渲染不抛 ReferenceError', el && el.tag === 'button')
  check('IdeHeaderEntry title/aria-label 走 G.t', el.props.title === 'app.enterIdeHint' && el.props['aria-label'] === 'app.title')
})

/* ── 2) onMonacoMouseMove 未按修饰键也记录 hover 位置 ──────────────────── */
attempt('onMonacoMouseMove 记录 hover 位置', () => {
  const body = extractFn(editorSrc, 'const onMonacoMouseMove = (editorEvent) => {')
  check('onMonacoMouseMove 未按修饰键也写回 hover.lastPosition',
    /hover\.lastPosition\s*=\s*position/.test(body) && /hover\.lastWordInfo\s*=\s*wordInfo/.test(body),
    body.slice(0, 900))
})

/* ── 3) parseBracket 两循环有上界 ─────────────────────────────────────── */
attempt('parseBracket 防 O(n²)', () => {
  const body = seg(markdownSrc, 'function parseBracket(text, i) {', 0, 1100)
  check('parseBracket label/target 两循环均有长度上界',
    /Math\.min\(text\.length,\s*i\s*\+\s*\d+\)/.test(body) && /Math\.min\(text\.length,\s*k\s*\+\s*\d+\)/.test(body),
    body.slice(0, 700))
})

/* ── 4) FooterAction active 态 aria-label ─────────────────────────────── */
attempt('FooterAction active 无障碍状态', () => {
  const G = { useMode: () => true, mode: { get: () => true, set: () => {} }, enterIde: () => {}, t: (k) => k, Seal: () => null }
  const h = (tag, props) => ({ tag, props })
  const fn = run(extractFn(iconsSrc, 'G.FooterAction = function FooterAction(props)'), { G, h })
  const el = fn({})
  check('FooterAction active 态 aria-label 随状态更新或带 aria-pressed',
    el.props['aria-label'] === 'app.exit' || el.props['aria-pressed'] === true,
    JSON.stringify(el.props))
})

/* ── 5) open-with 反斜杠平台守卫 ─────────────────────────────────────── */
{
  const body = seg(appSrc, 'const openDir = firstOpen.kind', 200, 120)
  check('open-with 反斜杠归一按平台守卫',
    /isWindowsPlatform/.test(body) && /G\.parentDirOf\(openPath, win\)/.test(body)
      && /G\.parentDirOf = \(value, win = false\)/.test(coreSrc) && /win \? text\.replace\(\/\\\\\/g, '\//.test(coreSrc), body)
}

/* ── 6) manifestPaths 反斜杠平台守卫 ─────────────────────────────────── */
{
  const body = seg(appSrc, 'const manifestPaths = files', 100, 180)
  check('90-app manifestPaths 反斜杠归一按平台守卫',
    /isWindowsPlatform/.test(body) && /filesWin\s*\?\s*path\.replace/.test(body), body)
}

/* ── 7) 外部定义 pseudoPath 平台守卫 ─────────────────────────────────── */
{
  const body = seg(appSrc, 'const normalized = fsWin ? absolutePath', 120, 120)
  check('pseudoPath 反斜杠归一按平台守卫',
    /isWindowsPlatform/.test(body) && /fsWin\s*\?\s*absolutePath\.replace/.test(body), body)
}

/* ── 8) workbench manifest.path / files 平台守卫 ──────────────────────── */
{
  const body = seg(workbenchSrc, 'const fsWin =', 0,
    workbenchSrc.indexOf('const hasRoot') - workbenchSrc.indexOf('const fsWin ='))
  check('62-workbench manifest/files 反斜杠归一按平台守卫',
    /const fsWin = typeof G\.isWindowsPlatform/.test(body)
      && /fsWin \? manifest\.path\.replace/.test(body)
      && /fsWin \? path\.replace/.test(body), body)
}

/* ── 9) gitEnv 剔除 GIT_* 定位、配置注入与 askpass 变量 ───────────────── */
attempt('gitEnv 剔除 GIT_* 定位变量', () => {
  const GIT_REDIRECT_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']
  const env = run(extractFn(gitEnvSrc, 'function gitEnv('), {
    GIT_REDIRECT_KEYS,
    process: { env: { HOME: '/h', GIT_DIR: '/b/.git', GIT_WORK_TREE: '/b', GIT_INDEX_FILE: '/b/id', GIT_OBJECT_DIRECTORY: '/b/o', GIT_COMMON_DIR: '/b/c', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/b/a', GIT_NAMESPACE: 'ns', GIT_PREFIX: 'p', GIT_CONFIG: '/b/cfg', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '/tmp', GIT_ASKPASS: '/ask', PATH: '/usr/bin' } },
  })()
  const bad = GIT_REDIRECT_KEYS
  check('gitEnv 删除 git 定位与配置注入变量', bad.every((k) => !(k in env)), JSON.stringify(env))
  check('gitEnv 保留普通变量并注入安全键', env.HOME === '/h' && env.PATH === '/usr/bin' && env.GIT_TERMINAL_PROMPT === '0' && env.GIT_OPTIONAL_LOCKS === '1' && env.LC_ALL === 'C')
})

/* ── 10) gitSpawn MAX_BUFFER 检查 ─────────────────────────────────────── */
attempt('gitSpawn MAX_BUFFER', () => {
  const body = extractFn(gitSrc, 'function gitSpawn(')
  const hits = (body.match(/bytes\s*>\s*MAX_BUFFER/g) ?? []).length
  check('gitSpawn stdout/stderr data 均有 MAX_BUFFER 检查', hits >= 2, `hits=${hits}`)
})

/* ── 11) lsp onData 超大 Content-Length 终止 ──────────────────────────── */
attempt('lsp 超大 Content-Length 终止', () => {
  const body = extractFn(lspSrc, '  onData(chunk) {')
  let failed = false
  let killed = false
  const obj = { buffer: Buffer.alloc(0), closed: false, child: {}, dispatch() {}, fail() { failed = true; this.closed = true } }
  const fn = run(body.replace('onData(chunk) {', 'function (chunk) {'), {
    Buffer, Number,
    MAX_LSP_MESSAGE: 64 * 1024 * 1024,
    killProcessTree() { killed = true },
    ApiError: class ApiError extends Error { constructor(code, msg, status) { super(msg); this.code = code; this.status = status } },
  })
  fn.call(obj, Buffer.from('Content-Length: 999999999999999999999\r\n\r\n'))
  check('lsp onData 超大 Content-Length 触发 fail', failed === true, `failed=${failed}`)
  check('lsp 非法长度清空 buffer 并杀子进程', obj.buffer.length === 0 && killed === true, `len=${obj.buffer.length} killed=${killed}`)
  // 坏头触发 fail 后再来数据应被 closed 守卫挡住，不再累积 buffer
  obj.buffer = Buffer.alloc(0)
  fn.call(obj, Buffer.from('Content-Length: 5\r\n\r\nhello'))
  check('lsp onData closed 后不再累积 buffer', obj.buffer.length === 0, `len=${obj.buffer.length}`)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
