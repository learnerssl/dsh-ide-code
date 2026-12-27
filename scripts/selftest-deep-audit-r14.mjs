#!/usr/bin/env node
/**
 * 第十四轮全功能深度审计落地特征测试（1 个上游补漏 + 12 个确证缺陷）。
 * 用法：node scripts/selftest-deep-audit-r14.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/* ── 行为 1：格式化编辑同位置多条插入保持服务端数组顺序 ───────────────── */
{
  const { applyFormattingEdits } = await import('../host/lsp.js')
  const edit = (text) => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: text })
  const applied = applyFormattingEdits('x\n', [edit('A'), edit('B')])
  check('applyFormattingEdits 同位置插入按数组顺序', applied === 'ABx\n', applied)
  const forward = applyFormattingEdits('x\n', [edit('A'), edit('B'), { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: 'C' }])
  check('applyFormattingEdits 不同位置仍按由后向前应用', forward === 'ABxC\n', forward)
}

/* ── 行为 2：Emmet 无默认值的合法属性会展开，未知词仍拒绝 ────────────── */
{
  const { expand } = await import('../host/emmet.js')
  const run = (text) => expand({ content: text, offset: text.length - 2, language: 'css' })
  const radius = run('.a {\n  bdrs\n}')
  check('Emmet 展开无默认值属性 bdrs', radius.content === 'border-radius: ;', JSON.stringify(radius))
  const unknown = run('.a {\n  hello\n}')
  check('Emmet 仍拒绝未知属性 hello', unknown.content === null && unknown.reason === 'not-plausible', JSON.stringify(unknown))
  /* HTML 正文里的 `Hello.` 是句尾、`Text` 是大写单词：展开成标签会把正文改坏。 */
  const htmlText = (text, offset) => expand({ content: `${text}\n`, offset, language: 'html' })
  const sentence = htmlText('<p>Hello.</p>', '<p>Hello.'.length)
  check('Emmet 拒绝 HTML 正文的 Hello.', sentence.content === null && sentence.reason === 'not-plausible', JSON.stringify(sentence))
  const word = htmlText('<div>Text</div>', '<div>Text'.length)
  check('Emmet 拒绝 HTML 正文的 PascalCase 单词', word.content === null && word.reason === 'not-plausible', JSON.stringify(word))
}

/* ── 行为 3：Markdown 三重强调渲染为嵌套 strong+em ───────────────────── */
{
  const G = {}
  const factory = new Function('G', `${read('src/client/18-markdown.js')}\nreturn G.markdown`)
  const markdown = factory(G)
  const html = markdown.render('***foo***', {})
  check('Markdown ***foo*** 渲染嵌套强调', html.includes('<strong><em>foo</em></strong>'), html)
  const snake = markdown.render('foo___bar', {})
  check('Markdown 词内三下划线不误判强调', snake.includes('foo___bar'), snake)
}

/* ── 静态 4：fs.replace 传播候选清单截断 ─────────────────────────────── */
{
  const src = read('host/fs.js')
  check('fs.replace 记录候选清单截断', src.includes('listedTruncated = listed.truncated === true'))
  check('fs.replace 以候选截断作为初始 truncated', src.includes('let truncated = listedTruncated'))
}

/* ── 静态 5：整文件已恢复的回合 diff 取 baseline ──────────────────────── */
{
  check('turns.turnDiff 整文件恢复后右栏取 baseline', read('host/turns.js').includes('restoredPaths.has(path) ? baseline : adjusted ?? final'))
}

/* ── 静态 6：PHP use 插到 declare(strict_types=1) 之后 ──────────────── */
{
  const src = read('host/assist.js')
  check('assist.addMissingUse 识别 declare 位置', src.includes('const declareMatch = /\\bdeclare\\s*\\(\\s*strict_types\\s*=\\s*1\\s*\\)\\s*;/'))
  check('assist.addMissingUse 把 declare 行作为插入候选', src.includes('candidates.push(lineOfOffset(starts, declareMatch.index + declareMatch[0].length - 1))'))
}

/* ── 静态 7：tsc 诊断的导入按真实路径围栏 ────────────────────────────── */
{
  const src = read('host/lint.js')
  check('lint.diagnoseWithTsc 对解析文件取 realpath', src.includes('realResolved = realpathSync(resolved)'))
  check('lint.diagnoseWithTsc 用真实根围栏', src.includes('if (!inside(realRoot, realResolved)) continue'))
}

/* ── 静态 8：PSR-4 空前缀作为根映射 ─────────────────────────────────── */
{
  check('code.phpClassPaths 放行空前缀根映射', read('host/code.js').includes("if (prefix !== '' && name !== prefix"))
}

/* ── 静态 9：客户端守卫与数据保护 ────────────────────────────────────── */
{
  const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
  check('90-app 卸载时复位引用跨工作区守卫', appSrc.includes('G.ideRefWorkspaceMismatch = false }, [])'))
  const closeOthers = appSrc.slice(appSrc.indexOf('const closeOtherTabs'), appSrc.indexOf('const closeAllTabs'))
  const closeAll = appSrc.slice(appSrc.indexOf('const closeAllTabs'), appSrc.indexOf('const tabAbsolutePath'))
  check('closeOtherTabs 丢弃缓冲前备份草稿', closeOthers.includes('void backupDraftNowRef.current?.(tab.path)'))
  check('closeAllTabs 丢弃缓冲前备份草稿', closeAll.includes('void backupDraftNowRef.current?.(tab.path)'))
  check('编辑器字号偏好重挂载后仍生效', read('src/client/20-editor.js').split('G.editorPrefs.toOptions(G.editorPrefs.read())').length - 1 >= 2)
  check('85-shortcuts macOS 不抢占 ⌘⇧`', read('src/client/85-shortcuts.js').includes("return mac === true ? null : 'newTerminal'"))
  const panelsSrc = read('src/client/50-panels.js')
  check('50-panels 冲突行不渲染行内还原', panelsSrc.includes('onRevert: change.conflict === true ? undefined :'))
  check('50-panels 冲突行不渲染右键还原', panelsSrc.includes('rowMenu.change.staged !== true && rowMenu.change.conflict !== true'))
  check('00-core 不再保留失效的打开完整对话文案', !read('src/client/00-core.js').includes("'dock.fullConversation'"))
  check('README 不再宣称不存在的打开完整对话入口', !read('README.md').includes('打开完整对话'))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
