#!/usr/bin/env node
/**
 * 第三十一轮全功能深度审计回归断言：锁本轮确认并修复的 9 个缺陷边界。
 * 用法：node scripts/selftest-deep-audit-r31.mjs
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

const lsp = read('host/lsp.js')
check('lsp.status 系统探测不搜索项目本地二进制', lsp.includes("available = resolveExecutable(command, '') !== ''"))

const fsHost = read('host/fs.js')
check('rg 预筛忽略口径与候选集一致且保留大文件计数', fsHost.includes("'--no-ignore', '--glob', '!.git/**'")
  && fsHost.includes("'--crlf', '--text']") && !fsHost.includes("'--max-filesize', '2M'"))
check('用户文件操作登记失败明确报错', fsHost.includes("throw new ApiError('turn-register-failed', '无法登记本次用户改动，请稍后重试后再撤销 AI 回合', 409)")
  && !fsHost.includes('await expandTreePaths(root, list)).catch(() => undefined)'))
check('并发写按真实目标归并登记', fsHost.includes('const noteKey = `${root}\\0${real !== undefined && withinRoot(root, real) ? real : canonical}`'))

const editor = read('src/client/20-editor.js')
check('重命名回滚写不受活性守卫拦截', editor.includes('async function ideWriteRenameFiles(planned, checkOpen, write, rollbackWrite = write)')
  && editor.includes('await rollbackWrite(entry.item.path, entry.item.original')
  && (editor.match(/if \(ideProjectRoot\(\) !== info\.root\) throw new Error\(G\.t\('problems\.renameStale'\)\)/g) ?? []).length === 2)

const terminal = read('src/client/30-terminal.js')
check('终端关闭错误带根与代次守卫', terminal.includes('if (aliveRef.current && rootRef.current === targetRoot && bootRef.current === generation) setError(G.errorText(closeError))'))

const app = read('src/client/90-app.js')
check('入口工作区同步在对齐项目根前捕获代次', app.includes('const entryGeneration = sessionGenerationRef.current\n        if (targetPath !== \'\') await openProjectPath(targetPath)\n        if (sessionGenerationRef.current !== entryGeneration) return'))

console.log(`selftest-deep-audit-r31: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
