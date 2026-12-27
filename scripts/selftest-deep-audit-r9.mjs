#!/usr/bin/env node
/**
 * 第九轮深度审计落地特征测试（四轴审计确有必要项）。
 * 覆盖：
 *  1) fs.search 跳过非 UTF-8 文件（GBK 中文搜不到 / ASCII 预览乱码）
 *  2) git.show 返回 notUtf8，openDiff 拒绝打开非 UTF-8 差异
 *  3) i18n 残留：app.pathRequired / 平台占位符 / api.requestFailed / ref.line* / ref.reason.* / 快捷键英文
 *  4) import 预加载用 fs.mtimes 批量筛存在项
 *  5) PickerOverlay aria 语义
 * 用法：node scripts/selftest-deep-audit-r9.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync } from 'node:fs'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const coreSrc = read('src/client/00-core.js')
const i18nSrc = read('src/client/05-i18n.js')
const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
const dragSrc = read('src/client/58b-drag-ref.js')
const shortcutsSrc = read('src/client/85-shortcuts.js')
const editorSrc = read('src/client/20-editor.js')
const workbenchSrc = read('src/client/62-workbench.js')
const fsSrc = read('host/fs.js')
const gitSrc = read('host/git.js')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}
function attempt(name, fn) {
  try { fn() } catch (error) { failed += 1; console.error(`  FAIL ${name} — 抛异常: ${error?.message ?? error}`) }
}
function seg(src, startMark, before, after) {
  const at = src.indexOf(startMark)
  if (at < 0) return ''
  return src.slice(Math.max(0, at - before), at + after)
}
function dictBody(src, marker, endMarker) {
  const start = src.indexOf(marker)
  if (start < 0) throw new Error(`missing ${marker}`)
  const from = start + marker.length
  const end = src.indexOf(endMarker, from)
  if (end < 0) throw new Error(`missing ${endMarker}`)
  return src.slice(from, end)
}
const zhBody = dictBody(i18nSrc, 'const DICT_ZH = {', '\nconst DICT_EN = {')
const enBody = dictBody(i18nSrc, 'const DICT_EN = {', '\nG.translate = function translate')
const zhKeys = new Set([...zhBody.matchAll(/'([^']+)':/g)].map((m) => m[1]))
const enKeys = new Set([...enBody.matchAll(/'([^']+)':/g)].map((m) => m[1]))

/* ── 1) fs.search 跳过非 UTF-8 ───────────────────────────────────────── */
{
  const body = seg(fsSrc, 'const searchFile = async (rel) => {', 0, 1600)
  check('fs.search 用 isUtf8 早退非 UTF-8 文件',
    /buffer\.includes\(0\)\s*\|\|\s*isUtf8\(buffer\)\s*!==\s*true/.test(body), body.slice(0, 500))
}

/* ── 2) git.show notUtf8 + openDiff 守卫 ─────────────────────────────── */
{
  const body = seg(gitSrc, "router.method('git.show'", 0, 1400)
  check('git.show 用 gitSpawn 取原始字节', /gitSpawn\(/.test(body), body.slice(0, 500))
  check('git.show 返回 notUtf8 字段', /notUtf8/.test(body), body.slice(0, 900))
  const diffBody = seg(appSrc, 'const openDiffForChange = useCallback', 0, 4200)
  check('openDiff 对 notUtf8 拒绝打开', /diff\.notUtf8/.test(diffBody) && /notUtf8\s*===\s*true/.test(diffBody), diffBody.slice(-900))
  check('暂存 diff 不因工作树 GBK 被拒（右侧取索引内容）',
    /change\.staged\s*!==\s*true\s*&&\s*file\?\.notUtf8\s*===\s*true/.test(diffBody), diffBody.slice(-1200))
}
for (const key of ['diff.notUtf8']) {
  check(`DICT 含 ${key} (zh/en)`, zhKeys.has(key) && enKeys.has(key))
}

/* ── 3) i18n 残留 ───────────────────────────────────────────────────── */
for (const key of ['app.pathRequired', 'app.pathPlaceholderWin', 'api.requestFailed',
  'ref.lineSingle', 'ref.lineRange',
  'ref.reason.noSession', 'ref.reason.noSessions', 'ref.reason.noConversation',
  'ref.reason.scopeMissing', 'ref.reason.inputMissing', 'ref.reason.parseFailed',
  'ref.reason.insertReturnedFalse', 'ref.reason.insertException', 'ref.reason.noInput']) {
  check(`DICT 含 ${key} (zh/en)`, zhKeys.has(key) && enKeys.has(key))
}
{
  const body = seg(appSrc, "throw new Error(t('app.pathRequired'))", 60, 40)
  check('openPath 空输入报 pathRequired 而非占位符', /app\.pathRequired/.test(body), body)
}
{
  const body = seg(appSrc, "placeholder: t(typeof G.isWindowsPlatform", 120, 200)
  check('路径占位符按平台选 Windows 文案', /isWindowsPlatform/.test(body) && /app\.pathPlaceholderWin/.test(body), body)
}
{
  const apiBody = seg(coreSrc, 'G.api = async function api', 0, 3000)
  check('api 失败文案走 G.t api.requestFailed', (apiBody.match(/api\.requestFailed/g) ?? []).length >= 1, apiBody.slice(-800))
  const streamBody = seg(coreSrc, 'G.stream = function stream', 0, 2400)
  check('stream 失败文案走 G.t api.requestFailed', /api\.requestFailed/.test(streamBody), streamBody.slice(-900))
}
{
  const body = seg(dragSrc, 'function rangeText(', 0, 400)
  check('rangeText 行号走 G.t', /G\.t\(['"]ref\.line/.test(body) && !/行`/.test(body), body)
}
{
  const body = seg(dragSrc, 'let reason = "";', 0, 2200)
  const stale = ['找不到当前会话 id', 'sessions 服务不可用', 'conversation 服务不可用', '输入框不可用', '插入异常：']
  check('insertRef reason 全部走 G.t', stale.every((s) => !body.includes(s)) && /ref\.reason\./.test(body), body.slice(0, 900))
}
{
  const body = seg(shortcutsSrc, "'editorKeys.columnSelect'", 0, 120)
  check('列选择 mac 键位为英文 drag', /drag/.test(body) && !/鼠标拖拽/.test(body), body)
}

/* ── 4) import 预加载 fs.mtimes ─────────────────────────────────────── */
{
  const body = seg(editorSrc, 'async function idePreloadTsDependencies', 0, 3200)
  check('预加载用 fs.mtimes 批量筛', /fs\.mtimes/.test(body) && /fs\.read/.test(body), body.slice(-1600))
}

/* ── 5) PickerOverlay aria ──────────────────────────────────────────── */
{
  const body = seg(workbenchSrc, 'G.PickerOverlay = function PickerOverlay', 0, 6000)
  check('PickerOverlay dialog 语义', /role:\s*['"]dialog['"]/.test(body) && /aria-modal/.test(body) && /aria-label/.test(body), body.slice(0, 700))
  check('PickerOverlay listbox/option 语义', /role:\s*['"]listbox['"]/.test(body) && /role:\s*['"]option['"]/.test(body) && /aria-selected/.test(body), body.slice(-1400))
  check('PickerOverlay aria-activedescendant', /aria-activedescendant/.test(body), body.slice(-1400))
}

/* ── 6) GBK 真实行为：isUtf8 判定 ───────────────────────────────────── */
attempt('isUtf8 拒绝 GBK 字节', () => {
  const marker = 'const UTF8_DECODER = new TextDecoder('
  const body = seg(fsSrc, marker, 0, 1400)
  const fnSrc = body.slice(body.indexOf('function isUtf8('))
  const open = fnSrc.indexOf('{')
  let depth = 0, end = -1
  for (let i = open; i < fnSrc.length; i += 1) {
    if (fnSrc[i] === '{') depth += 1
    else if (fnSrc[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
  }
  const isUtf8 = vm.runInNewContext(`(${fnSrc.slice(0, end + 1)})`, {
    UTF8_DECODER: new TextDecoder('utf-8', { fatal: true }),
  })
  const gbk = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4])
  check('isUtf8 拒绝 GBK，接受 UTF-8', isUtf8(gbk) === false && isUtf8(Buffer.from('中文')) === true)
})

/* ── 7) 真实行为：GBK 文件在 fs.search / git.show 下不再乱码 ─────────── */
{
  const fsMod = await import('../host/fs.js')
  const gitMod = await import('../host/git.js')
  const projectMod = await import('../host/project.js')
  const { ProjectRegistry } = await import('../host/context.js')
  const sandbox = mkdtempSync(join(tmpdir(), 'ide-r9-'))
  const root = join(sandbox, 'gbk')
  mkdirSync(root, { recursive: true })
  /* GBK 字节：D6 D0 CE C4 = 中文 */
  writeFileSync(join(root, 'gbk.txt'), Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0x0A]))
  const router = {
    methods: new Map(),
    method(name, fn) { this.methods.set(name, fn) },
    stream() {},
    ws() {},
    asset() {},
    onDispose() {},
  }
  const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry(), draftDir: join(sandbox, 'drafts') }
  for (const mod of [fsMod, gitMod, projectMod]) mod.register(router, env)
  const call = (name, body) => router.methods.get(name)(body, {})
  try {
    await call('project.open', { path: root })
    const search = await call('fs.search', { root, query: '中文' })
    check('fs.search 跳过 GBK 文件（skippedBinary 计入，无乱码命中）',
      search.skippedBinary >= 1 && !search.files.some((f) => f.path === 'gbk.txt'),
      JSON.stringify({ skippedBinary: search.skippedBinary, files: search.files.map((f) => f.path) }))
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['config', 'user.email', 'r9@example.com'], { cwd: root })
    execFileSync('git', ['config', 'user.name', 'r9'], { cwd: root })
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: root })
    execFileSync('git', ['add', 'gbk.txt'], { cwd: root })
    execFileSync('git', ['commit', '-q', '-m', 'gbk'], { cwd: root })
    const shown = await call('git.show', { root, path: 'gbk.txt', rev: 'head' })
    check('git.show GBK 文件返回 notUtf8 且 text 为空',
      shown.notUtf8 === true && shown.text === '' && shown.binary === false,
      JSON.stringify(shown))
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

/* ── 6) G.stream：失败响应也要走 finish()，否则 open.watch 等调用方不再重连 ── */
{
  const marker = 'G.stream = function stream(method, body, onEvent, onEnd) {'
  const start = coreSrc.indexOf(marker)
  check('00-core.js 有 G.stream', start >= 0)
  if (start >= 0) {
    let depth = 0
    let end = -1
    for (let i = coreSrc.indexOf('{', start); i < coreSrc.length; i += 1) {
      if (coreSrc[i] === '{') depth += 1
      else if (coreSrc[i] === '}') {
        depth -= 1
        if (depth === 0) { end = i; break }
      }
    }
    const fnSrc = coreSrc.slice(start, end + 1)
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

    /* 失败分支：502 响应体存在，onEvent(error) 之后必须 onEnd 且取消 body、abort 请求 */
    {
      const events = []
      let ended = 0
      let cancelled = 0
      let signal = null
      const stream = vm.runInNewContext(`${fnSrc.replace(/^G\.stream = /, '')}; stream`, {
        G: { t: (key) => key, api: () => '/api' },
        AbortController,
        fetch: async (_url, options) => {
          signal = options?.signal ?? null
          return {
            ok: false,
            status: 502,
            json: async () => ({ message: 'bad gateway' }),
            body: { cancel: () => { cancelled += 1 } },
          }
        },
      })
      const abort = stream('open.watch', {}, (event) => events.push(event), () => { ended += 1 })
      await tick()
      check('失败响应触发 error 事件', events.length === 1 && events[0].type === 'error', JSON.stringify(events))
      check('失败响应仍调用 onEnd（调用方重连契约）', ended === 1, `ended=${ended}`)
      check('失败响应的 body 被取消', cancelled === 1, `cancelled=${cancelled}`)
      check('失败响应后请求已 abort', signal !== null && signal.aborted === true, String(signal?.aborted))
      check('abort 返回值仍可安全调用', typeof abort === 'function' && (abort(), true))
    }

    /* 成功分支：正常读完也必须 onEnd 一次，且不重复；取消后不再读 */
    {
      const chunks = [{ done: false, value: new TextEncoder().encode('data: {"type":"ready"}\n\n') }, { done: true }]
      let ended = 0
      const stream = vm.runInNewContext(`${fnSrc.replace(/^G\.stream = /, '')}; stream`, {
        G: { t: (key) => key, api: () => '/api' },
        AbortController,
        TextDecoder,
        fetch: async () => ({
          ok: true,
          status: 200,
          body: { getReader: () => ({ read: async () => chunks.shift() ?? { done: true }, releaseLock() {} }) },
        }),
      })
      const events = []
      stream('open.watch', {}, (event) => events.push(event), () => { ended += 1 })
      await tick()
      check('成功流结束只调用一次 onEnd', ended === 1, `ended=${ended}`)
      check('成功流把 ready 帧交给 onEvent', events.length >= 1 && events[0].type === 'ready', JSON.stringify(events))
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
