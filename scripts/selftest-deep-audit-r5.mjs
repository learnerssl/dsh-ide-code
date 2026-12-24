#!/usr/bin/env node
/**
 * 第五轮深度审计落地特征测试：i18n 英文残留 + 双端边缘一致性。
 * 用源码提取 + VM 驱动真实函数/回调，失败即回归。
 *  1) 英文 locale 下 quick prompts 的 prompt 走 G.t
 *  2) IDE_CHAT_LABELS 走 G.t
 *  3) ideRenameIssue 错误串走 G.t
 *  4) DICT_ZH / DICT_EN 对称且新增 EN 值纯英文
 *  5) context.ensure() 的 darwin lowercase 折叠仅在 realpath 成功时启用
 *  6) git.isGitPath() POSIX 允许字面反斜杠
 *  7) openCodeEditor 反斜杠归一按平台守卫
 *  8) tabAbsolutePath / resolveConflict 按平台守卫
 * 用法：node scripts/selftest-deep-audit-r5.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const coreSrc = read('src/client/00-core.js')
const chatSrc = read('src/client/40-chat.js')
const editorSrc = read('src/client/20-editor.js')
const appSrc = read('src/client/90-app.js')
const panelSrc = read('src/client/50-panels.js')
const contextSrc = read('host/context.js')
const gitSrc = read('host/git.js')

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
function extractUseCallback(src, name) {
  const marker = `const ${name} = useCallback(`
  const at = src.indexOf(marker)
  if (at < 0) throw new Error(`missing callback ${name}`)
  const start = at + marker.length
  const arrow = src.indexOf('=>', start)
  const open = src.indexOf('{', arrow)
  return src.slice(start, matchingBrace(src, open) + 1)
}
function run(fnSrc, ctx) { return vm.runInNewContext(`(${fnSrc})`, ctx) }

/* ── DICT 抽取 ─────────────────────────────────────────────────────────── */
function dictBody(marker, endMarker) {
  const start = coreSrc.indexOf(marker)
  const from = start + marker.length
  const end = coreSrc.indexOf(endMarker, from)
  return coreSrc.slice(from, end)
}
const zhBody = dictBody('const DICT_ZH = {', '\nconst DICT_EN = {')
const enBody = dictBody('const DICT_EN = {', '\nG.translate = function translate')
const keys = (body) => [...body.matchAll(/^[ \t]*'([^']+)'[ \t]*:/gm)].map((m) => m[1])
const zhKeys = keys(zhBody), enKeys = keys(enBody)
const zhSet = new Set(zhKeys), enSet = new Set(enKeys)
const zhValues = new Map([...zhBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1], m[2]]))
const enValues = new Map([...enBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1], m[2]]))

const I18N_KEYS = [
  'chat.quickExplainPrompt', 'chat.quickBugPrompt', 'chat.quickCommentPrompt', 'chat.quickRefactorPrompt',
  'chat.notReady', 'chat.emptyReply', 'chat.stopped', 'chat.ctrlHint', 'chat.openFileHint', 'chat.newConversation', 'chat.clearHint',
  'problems.renameEmpty', 'problems.renameInvalidChars', 'problems.renameReservedName',
]

/* ── 1) quick prompts prompt 走 G.t ────────────────────────────────────── */
{
  const at = coreSrc.indexOf('G.IDE_CHAT_QUICK_PROMPTS = [')
  const open = coreSrc.indexOf('[', at)
  const close = coreSrc.indexOf(']', open)
  const arr = coreSrc.slice(open, close + 1)
  const enT = (key) => enValues.get(key) ?? key
  const prompts = vm.runInNewContext(`(${arr})`, { G: { t: enT } })
  const zhT = (key) => zhValues.get(key) ?? key
  const promptsZh = vm.runInNewContext(`(${arr})`, { G: { t: zhT } })
  check('quick prompts 至少 4 条均有 promptKey 且使用 G.t', prompts.length >= 4 && prompts.every((a) => typeof a.prompt === 'string' && a.prompt !== '' && !/[\u4e00-\u9fff]/.test(a.prompt)), JSON.stringify(prompts.map((a) => a.prompt)))
  check('quick prompts 中文回退仍为中文', promptsZh.every((a) => /[\u4e00-\u9fff]/.test(a.prompt)))
}

/* ── 2) IDE_CHAT_LABELS 走 G.t ────────────────────────────────────────── */
{
  const enT = (key) => enValues.get(key) ?? key
  const labels = vm.runInNewContext(`(${extractFn(chatSrc, 'const IDE_CHAT_LABELS = {').replace('const IDE_CHAT_LABELS = ', '')})`, { G: { t: enT } })
  check('IDE_CHAT_LABELS 英文无中文', Object.values(labels).every((v) => typeof v === 'string' && !/[\u4e00-\u9fff]/.test(v)), JSON.stringify(labels))
}

/* ── 3) ideRenameIssue 错误串走 G.t ───────────────────────────────────── */
{
  const enT = (key, params) => {
    let raw = enValues.get(key) ?? key
    if (params) raw = raw.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m))
    return raw
  }
  const G = { t: enT }
  const fn = run(extractFn(editorSrc, 'function ideRenameIssue('), {
    G, IDE_RENAME_RESERVED: new Set(['class', 'this', 'super']),
  })
  const empty = fn('x', '   ')
  const invalid = fn('x', '1bad')
  const reserved = fn('x', 'class')
  check('rename 空名错误英文', empty !== '' && !/[\u4e00-\u9fff]/.test(empty), empty)
  check('rename 非法字符错误英文', invalid !== '' && !/[\u4e00-\u9fff]/.test(invalid), invalid)
  check('rename 关键字错误英文', reserved !== '' && !/[\u4e00-\u9fff]/.test(reserved), reserved)
}

/* ── 4) DICT 对称 + EN 纯英文 ─────────────────────────────────────────── */
{
  check(`DICT key 对称（ZH=${zhKeys.length}, EN=${enKeys.length}）`, zhKeys.length === enKeys.length && zhKeys.length > 0)
  check('DICT key 集合完全对称', zhKeys.every((k) => enSet.has(k)) && enKeys.every((k) => zhSet.has(k)),
    `仅ZH:${zhKeys.filter((k) => !enSet.has(k)).join(',')} 仅EN:${enKeys.filter((k) => !zhSet.has(k)).join(',')}`)
  const dirty = I18N_KEYS.filter((k) => !enValues.has(k) || !zhValues.has(k) || /[\u4e00-\u9fff]/.test(enValues.get(k)) || !/[\u4e00-\u9fff]/.test(zhValues.get(k)))
  check(`${I18N_KEYS.length} 个 i18n key ZH/EN 双向正确`, dirty.length === 0, dirty.join(','))
}

/* ── 5) context.ensure() darwin 用 realpath.native 精确查表，仅 win32 折叠 ── */
{
  const body = extractFn(contextSrc, '  ensure(root) {')
  check('ensure darwin 仅用 realpath.native 归一而不折叠大小写',
    /realpathSync\.native\(candidate\)/.test(body)
      && !/toLowerCase\(\)/.test(body.split("process.platform === 'win32'")[0])
      && /process\.platform === 'win32'/.test(body),
    body.slice(0, 500))
}

/* ── 6) git.isGitPath() POSIX 允许字面反斜杠 ──────────────────────────── */
{
  const fn = run(extractFn(gitSrc, 'function isGitPath('), { process: { platform: 'posix' } })
  check('isGitPath POSIX 允许字面反斜杠', fn('rep\\ort.txt') === true, String(fn('rep\\ort.txt')))
  check('isGitPath POSIX 仍拒绝 .. 段', fn('a/../b') === false)
  const winFn = run(extractFn(gitSrc, 'function isGitPath('), { process: { platform: 'win32' } })
  check('isGitPath Windows 仍拒绝反斜杠', winFn('a\\b') === false)
}

/* ── 7) openCodeEditor 按平台守卫 ─────────────────────────────────────── */
{
  const at = editorSrc.indexOf('openCodeEditor(source, resource, selectionOrPosition) {')
  const open = editorSrc.indexOf('{', at)
  const body = editorSrc.slice(at, matchingBrace(editorSrc, open) + 1)
  check('openCodeEditor 反斜杠归一按平台守卫', /isWindowsPlatform[\s\S]{0,160}\.replace\(\/\\\\\/g/.test(body), body.slice(0, 500))
}

/* ── 8) tabAbsolutePath / resolveConflict 按平台守卫 ──────────────────── */
{
  const tab = run(extractUseCallback(appSrc, 'tabAbsolutePath'), {
    project: { root: '/proj/rep\\ort' },
    G: { isWindowsPlatform: () => false },
  })
  check('tabAbsolutePath POSIX 不把 / 换成反斜杠', tab('a/b') === '/proj/rep\\ort/a/b', tab('a/b'))
  const tabWin = run(extractUseCallback(appSrc, 'tabAbsolutePath'), {
    project: { root: 'C:\\proj' },
    G: { isWindowsPlatform: () => true },
  })
  check('tabAbsolutePath Windows 仍用反斜杠', tabWin('a/b') === 'C:\\proj\\a\\b', tabWin('a/b'))

  const rcAt = panelSrc.indexOf('const resolveConflict = (choice) => {')
  const rcOpen = panelSrc.indexOf('{', rcAt)
  const rcBody = panelSrc.slice(rcAt, matchingBrace(panelSrc, rcOpen) + 1)
  check('resolveConflict 反斜杠归一按平台守卫', /isWindowsPlatform[\s\S]{0,240}\.replace\(\/\\\\\/g/.test(rcBody), rcBody.slice(0, 500))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
