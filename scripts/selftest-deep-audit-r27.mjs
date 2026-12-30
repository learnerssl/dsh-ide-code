#!/usr/bin/env node
/**
 * 第二十七轮全功能深度审计回归断言：锁本轮确认并修复的 11 个缺陷边界。
 * 用法：node scripts/selftest-deep-audit-r27.mjs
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

const fsHost = read('host/fs.js')
check('xclip stdin 有 error 监听，EPIPE 不崩 Host', fsHost.includes("child.stdin.on('error', () => {})"))
check('并发写合并登记，全部在途写无一成功才回滚', fsHost.includes('const writeTurnNotes = (globalThis.__ideFsWriteTurnNotes ??= new Map())')
  && fsHost.includes('state.added.push(...added)') && fsHost.includes('if (!state.succeeded && state.added.length > 0)'))
check('批量替换按真实大小写路径回传并登记', fsHost.includes('capped: cappedInFile, path: relativePath(root, actual)')
  && fsHost.includes('replacedFiles.push(outcome.path)')
  && fsHost.includes('recordUserWrites(env, root, outcome.path)'))

check('候选扫描截断反映到 truncated', read('host/code.js').includes('if (candidates.length >= MAX_SCANNED) scanTruncated = true'))

const format = read('host/format.js')
check('有独立外部格式器时不借 LSP 兜底', format.includes("if ((IDE_LANGUAGE_CAPABILITIES[language]?.format ?? '') !== '') return ''"))

const lint = read('host/lint.js')
check('PHP 容器冷启动单飞', lint.includes('let phpContainerPromise = null')
  && lint.includes('phpContainerPromise = ensurePhpContainerOnce()')
  && lint.includes('try { return await phpContainerPromise } finally { phpContainerPromise = null }'))

check('桌面壳终端票据表跨热重载', read('host/terminal.js').includes('const tickets = (globalThis.__ideTerminalWsTickets ??= new Map())'))

const shortcuts = read('src/client/85-shortcuts.js')
check('原生命令改派遵守焦点区域与 Monaco 约束', shortcuts.includes('if (ideShortcutRegionsAllow(mapped, region) !== true) return originalResolve.call(this, context)')
  && shortcuts.includes("if (mapped === 'deleteLine' || mapped === 'commentLine')")
  && shortcuts.includes("active.closest('.monaco-editor') !== null"))
check('KeyK 兜底按 editable 区域放行普通输入框', shortcuts.includes("if (ideFocusRegion() === 'editable')"))

const term = read('src/client/30-terminal.js')
check('terminal:send 先核对发起 root 再写任务状态', term.includes('if (task !== null && rootRef.current === originRoot) {'))

const dragRef = read('src/client/58b-drag-ref.js')
check('引用回退不再粘贴源码正文', !dragRef.includes('typeIntoComposer(info.text)'))
check('无行号引用 chip 可点击打开', !dragRef.includes('if (info.startLine === void 0 || info.endLine === void 0) return;'))

const app = read('src/client/90-app.js')
check('提交文件版本差异拦截 notUtf8', app.includes("side?.notUtf8 === true") && app.includes("'diff.notUtf8'"))

console.log(`selftest-deep-audit-r27: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
