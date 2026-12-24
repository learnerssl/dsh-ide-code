#!/usr/bin/env node
/**
 * 第十轮全功能深度审计落地特征测试。覆盖确有必要、低风险、用户可见的修复：
 *  1) stageDiffFile 暂存前刷盘脏缓冲
 *  2) 终端重连 8 次硬停摆
 *  3) PickerOverlay IME 方向键/Esc 误触发
 *  4) format.applyEol 双向归一
 *  5) turns.gitOut 剔除 GIT_* 重定向变量
 *  6) 空回复占位不写回模型历史
 *  7) open.ack 失败不写 lastToken
 *  8) 隐藏外部弹窗仍判打开
 *  9) 文本 SVG 不被图片预览盖住
 * 10) palette 变化不重建 DiffEditor
 * 11) fs.list 目录软链判为 dir
 * 12) git.lineHistory 不 trim 首尾空格文件名
 * 13) turns 快照 symlink 报「快照已损坏」
 * 14) 冲突合并拒绝 UTF-8 BOM
 * 用法：node scripts/selftest-deep-audit-r10.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const app = read('src/client/90-app.js')
const term = read('src/client/30-terminal.js')
const workbench = read('src/client/62-workbench.js')
const format = read('host/format.js')
const turns = read('host/turns.js')
const chat = read('src/client/40-chat.js')
const main = read('src/client/99-main.js')
const dialog = read('src/client/59-dialog-layer.js')
const editor = read('src/client/20-editor.js')
const fs = read('host/fs.js')
const git = read('host/git.js')
const openWith = read('host/open-with.js')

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
function extractFn(src, signature) {
  const at = src.indexOf(signature)
  if (at < 0) throw new Error(`missing ${signature}`)
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(at, i + 1) }
  }
  throw new Error('unbalanced brace')
}
function run(fnSrc, ctx) { return vm.runInNewContext(`(${fnSrc})`, ctx) }

/* 1) stageDiffFile 刷盘 */
{
  const body = seg(app, 'const stageDiffFile = useCallback', 0, 2100)
  check('stageDiffFile 暂存前先落盘脏缓冲', /hasEditorBuffer\(path\)/.test(body) && /saveFileRef\.current\?\.\(path\)/.test(body), body)
  check('stageDiffFile 暂存后按缓冲状态关标签，不丢并发输入', /if \(!hasEditorBuffer\(path\)\)/.test(body) && !/dropEditorBuffer\(path\)/.test(body), body)
}
/* 1b) 冲突残缺标记拒绝暂存时去 BOM */
{
  const panels = read('src/client/50-panels.js')
  const at = panels.indexOf('标记残缺（被截断）仍拒绝暂存')
  const body = at < 0 ? '' : panels.slice(at, at + 320)
  check('冲突 BOM 文件残缺标记检测先去 BOM', /replace\(\/\^\\uFEFF\/, ''\)/.test(body), body)
}
/* 2) 终端重连硬停摆 */
{
  const body = seg(term, 'const scheduleReconnect = () => {', 0, 700)
  check('终端重连无 8 次硬停摆', !/attempts\s*>\s*8/.test(body), body)
}
/* 3) Picker IME */
{
  const body = seg(workbench, 'const onKeyDown = (event) => {', 0, 240)
  check('Picker onKeyDown 首行拦截 IME', /isImeEnter\(event\)/.test(body), body)
}
/* 4) applyEol 双向归一 */
attempt('applyEol 双向归一', () => {
  const fn = run(extractFn(format, 'function applyEol('), {})
  check('applyEol LF→CRLF', fn('a\nb\n', '\r\n') === 'a\r\nb\r\n')
  check('applyEol CRLF→LF', fn('a\r\nb\r\n', '\n') === 'a\nb\n')
  check('applyEol 裸 CR→LF', fn('a\rb\r', '\n') === 'a\nb\n')
  check('applyEol 空 eol 原样', fn('a\r\nb\n', '') === 'a\r\nb\n')
  check('applyEol 幂等', fn(fn('a\nb\n', '\r\n'), '\r\n') === 'a\r\nb\r\n')
})
/* 5) turns gitOut 剔除 GIT_* */
{
  const body = extractFn(turns, 'async function gitOut(')
  check('gitOut 剔除 GIT_DIR/WORK_TREE/INDEX_FILE', /GIT_DIR/.test(body) && /GIT_WORK_TREE/.test(body) && /GIT_INDEX_FILE/.test(body), body)
}
/* 6) 空回复占位不写回历史 */
{
  const body = seg(chat, 'IDE_CHAT_LABELS.emptyReply, empty: true', 0, 80)
  check('空回复消息打 empty 标记', /empty:\s*true/.test(body), body)
  const req = seg(chat, 'function ideChatRequestMessages(', 0, 900)
  check('ideChatRequestMessages 跳过 empty', /message\.empty\s*===\s*true/.test(req), req.slice(-500))
}
/* 7) open.ack 失败不写 lastToken */
{
  const body = seg(main, "const ack = await G.api('open.ack'", 0, 400)
  check('open.ack 成功后才写 lastToken', /ack\?\.ok\s*===\s*true/.test(body) && /lastToken\s*=\s*token/.test(body), body)
  const ack = extractFn(openWith, 'async function ackPending(')
  check('open.ack 空 token 拒绝且不删 pending', /typeof token !== 'string' \|\| token === ''/.test(ack) && /reason: 'missing-token'/.test(ack) && ack.indexOf('missing-token') < ack.indexOf('rename(PENDING_FILE') && /token !== current/.test(ack), ack)
}
/* 8) 隐藏弹窗可见性 */
{
  const body = extractFn(dialog, 'const isExternalDialog = (el) => {')
  check('isExternalDialog 校验可见性', /getClientRects/.test(body) && /display/.test(body), body)
}
/* 9) 文本 SVG 预览门控 */
{
  const body = seg(editor, 'const previewKind = ', 0, 160)
  check('previewKind 按 activeTab.binary 门控', /activeTab\.binary\s*!==\s*true\s*\?\s*null/.test(body), body)
}
/* 10) palette 不重建 DiffEditor */
{
  const sig = seg(editor, 'const signature = `${tab.path}|', 0, 240)
  check('diffSignature 不含 paletteKey', !/paletteKey/.test(sig), sig)
  const deps = seg(editor, '}, [status, activeIsDiff, activePath, activeDiffKey, theme])', 0, 90)
  check('DiffEditor effect 依赖不含 paletteKey', deps !== '' && !/paletteKey/.test(deps), deps)
}
/* 11) fs.list 目录软链 */
{
  const body = seg(fs, "router.method('fs.list'", 0, 1100)
  check('fs.list 对软链 stat 目标判 dir', /isSymbolicLink\?\.\(\)/.test(body) && /target\?\.isDirectory\(\)/.test(body), body)
}
/* 12) lineHistory 不 trim */
{
  const body = seg(git, "router.method('git.lineHistory'", 0, 600)
  check('lineHistory 保留首尾空格文件名', !/body\.path\s*?\.\s*trim\(\)/.test(body), body.slice(-400))
}
/* 13) turns symlink 快照 */
{
  const body = extractFn(turns, 'const readSide = async (side) => {')
  check('turnDiff 识别 link 快照', /link/.test(body), body.slice(0, 500))
}
/* 14) BOM 冲突 */
{
  const body = extractFn(workbench, 'G.resolveConflictText = function resolveConflictText(text, choice) {')
  check('resolveConflictText 去 BOM', /FEFF/.test(body), body.slice(0, 500))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
