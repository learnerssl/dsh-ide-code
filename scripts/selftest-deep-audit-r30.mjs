#!/usr/bin/env node
/**
 * 第三十轮全功能深度审计回归断言：锁本轮确认并修复的 10 个缺陷边界。
 * 用法：node scripts/selftest-deep-audit-r30.mjs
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

const workbench = read('src/client/62-workbench.js')
check('任务脚本名与子包路径按平台引用防注入', workbench.includes('function ideTaskArg(value, forceQuote)')
  && workbench.includes('id: `${prefix} ${arg}`')
  && workbench.includes('id: `npm --prefix ${dirArg} run ${nameArg}`')
  && workbench.includes("text.replace(/'/g, `'\\\\''`)"))

const embedded = read('host/embedded.js')
check('内嵌 TS 掩码与单段坐标系缓存分离', embedded.includes('function tsEntryOf(fileName, text, root, scope)')
  && embedded.includes("tsEntryOf(fileName, masked, root, 'mask')")
  && embedded.includes("tsEntryOf(fileName, masked, root, 'segment')"))

const lint = read('host/lint.js')
check('ESLint v9 扁平配置按文件目录定位并设置 cwd', lint.includes('new ProjectESLint({ cwd: configDir,')
  && lint.includes('async function getEslint(root, signature = configSignature(root), from = root)')
  && lint.includes('eslintCache.get(cacheKey)') && lint.includes('eslintFixCache.get(cacheKey)'))

const fsHost = read('host/fs.js')
check('并发保存合并登记，全部在途写无一成功才回滚', fsHost.includes('const writeTurnNotes = (globalThis.__ideFsWriteTurnNotes ??= new Map())')
  && fsHost.includes('state.added.push(...added)')
  && fsHost.includes('if (!state.succeeded && state.added.length > 0)'))

const app = read('src/client/90-app.js')
check('工作区切换丢弃过期续体', app.includes('const switchWorkspaceSeqRef = useRef(0)')
  && app.includes('const stillCurrent = () => switchWorkspaceSeqRef.current === seq'))
check('入口工作区同步在会话查询后核代次', app.includes('const entryGeneration = sessionGenerationRef.current')
  && app.includes('if (sessionGenerationRef.current !== entryGeneration || projectRef.current?.root !== entryRoot) return'))

const terminal = read('src/client/30-terminal.js')
check('终端关闭的 UI 移除带根与代次守卫', terminal.includes('const generation = bootRef.current')
  && terminal.includes('if (!aliveRef.current || rootRef.current !== targetRoot || bootRef.current !== generation) return'))

const editor = read('src/client/20-editor.js')
check('重命名计划写盘前核对工作区根', (editor.match(/if \(ideProjectRoot\(\) !== info\.root\) throw new Error\(G\.t\('problems\.renameStale'\)\)/g) ?? []).length === 2)

const core = read('src/client/00-core.js')
check('保存预览已读标记仅遗留 1 参调用匹配裸路径', core.includes('list.includes(key) || (legacy && list.includes(target))'))
check('Tab 宽度切回自动时重置 detectIndentation', core.includes('} else options.detectIndentation = true'))

console.log(`selftest-deep-audit-r30: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
