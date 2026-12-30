#!/usr/bin/env node
/**
 * 第二十九轮全功能深度审计回归断言：锁本轮确认并修复的 5 个缺陷边界。
 * 用法：node scripts/selftest-deep-audit-r29.mjs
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
const savedAt = fsHost.indexOf('saved = await withWriteLock(root, body.path')
const reRegisterAt = fsHost.indexOf('if (added.length === 0) await env.turns.noteUserWrite(root, notes)')
check('并发补登在路径写锁外，不与撤销死锁', savedAt > 0 && reRegisterAt > savedAt
  && !fsHost.includes('const saved = await withWriteLock(root, body.path'))
check('非 Git 搜索文件枚举与候选扫描同口径', fsHost.includes('if (!entry.isFile() || searchDirExcluded(entry.name)) continue'))
check('单点替换经软链写入时登记真实目标', fsHost.includes('const files = [relativePath(root, absolute)]')
  && fsHost.includes('if (real !== undefined && real !== absolute && withinRoot(root, real)) files.push(relativePath(root, real))')
  && fsHost.includes('return { replacedFiles: files, replacedCount: 1'))

const gitHost = read('host/git.js')
const guards = gitHost.match(/await assertNoActiveTurn\(env, (?:ctx\.)?project\.root,/g) ?? []
check('全部 Git 工作树操作按项目根检查 AI 回合', guards.length === 8
  && !gitHost.includes('assertNoActiveTurn(env, apiBase,')
  && !gitHost.includes('assertNoActiveTurn(env, ctx.apiBase,'))

const main = read('src/client/99-main.js')
check('刷新恢复 IDE 模式时暂停皮肤动效', main.includes("G.mode.get() === true) {\n        document.documentElement.setAttribute('data-ide', '')\n        /* 刷新后恢复 IDE 模式走不到 G.mode.set 的切换分支，这里补暂停皮肤动效 */\n        G.suspendSkinEffects?.()"))

console.log(`selftest-deep-audit-r29: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
