#!/usr/bin/env node
/**
 * 第二十八轮全功能深度审计回归断言：锁本轮确认并修复的 6 个缺陷边界。
 * 用法：node scripts/selftest-deep-audit-r28.mjs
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
check('rg 预筛保留 skippedBinary 计数口径', fsHost.includes("'--crlf', '--text', '--max-filesize', '2M'"))
check('LSP 收尾不随热重载触发', fsHost.includes("env.ctx.effect(() => () => {\n        lspTeardown.registered = false\n        dropAllSessions()")
  && !fsHost.includes('router.onDispose(() => {\n    dropAllSessions()\n  })'))
check('批量替换 revisions 按真实大小写归一', fsHost.includes('? { ...body.revisions } : null')
  && fsHost.includes('if (canonical !== key) revisions[canonical] = value'))

const turns = read('host/turns.js')
check('AI 回合锁与快照缓存跨热重载共享', turns.includes('globalThis.__ideTurnsState ??=')
  && turns.includes('turnsState.blobLock = result.catch(() => undefined)')
  && !turns.includes('let blobLock = Promise.resolve()'))

check('Docker 超时杀整棵进程树', read('host/lint.js').includes('killProcessTree(child)')
  && !read('host/lint.js').includes("try { child.kill('SIGKILL') } catch { /* 已退出 */ }"))

const dragRef = read('src/client/58b-drag-ref.js')
check('标题 chip 跨工作区围栏不漏旧根', dragRef.includes('for (const record of insertedRefs.values())')
  && dragRef.includes('info = stored ? Object.assign({}, stored)'))

console.log(`selftest-deep-audit-r28: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
