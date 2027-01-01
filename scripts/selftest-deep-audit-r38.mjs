#!/usr/bin/env node
/**
 * 第三十八轮审计回归断言：两文件对比标签有未保存改动时，关闭必须走「保存并关闭」确认，
 * 不能按「没有写盘路径」直接丢缓冲（saveCompareTab 会把左右两侧写回磁盘）。
 * 客户端模块依赖 React/Monaco，无法直接导入执行，这里断言 90-app.js 里的两处接线。
 * 用法：node scripts/selftest-deep-audit-r38.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(ROOT, 'src', 'client', '90-app.js'), 'utf8')
let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}`) }
}

/* closeTabWithConfirm：writable 判定不得排除 compare（排除就会静默关掉脏对比标签） */
const confirmStart = source.indexOf('const closeTabWithConfirm = useCallback')
const confirmBlock = confirmStart < 0 ? '' : source.slice(confirmStart, source.indexOf('}, [tabs, closeTab])', confirmStart))
check('closing a dirty compare tab is writable', confirmBlock.includes('tab.diff?.compare === true') && confirmBlock.includes("tab.diff?.editable === true"))
check('read-only diff still bypasses confirm', confirmBlock.includes("tab.diff?.merge !== true"))
check('no-path tabs still back up draft before close', confirmBlock.includes('backupDraftNowRef.current'))

/* saveTabForClose：compare 走 saveCompareTab，确认后才能真正落盘 */
const saveStart = source.indexOf('const saveTabForClose = useCallback')
const saveBlock = saveStart < 0 ? '' : source.slice(saveStart, source.indexOf('}, [saveFile, saveMergeTab, saveCompareTab])', saveStart))
check('compare tab saves through saveCompareTab', saveBlock.includes("tab.diff?.compare === true") && saveBlock.includes('saveCompareTab(path)'))

console.log(`selftest-deep-audit-r38: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
