#!/usr/bin/env node
/**
 * 第三十二轮全功能深度审计回归断言：锁第31轮引入的两处回归修复。
 * 用法：node scripts/selftest-deep-audit-r32.mjs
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
check('rg 预筛不启用 --no-ignore 以免扫描 node_modules', !fsHost.includes("'--no-ignore'"))

const app = read('src/client/90-app.js')
check('入口代次在 openProjectPath 之后捕获', app.includes("if (targetPath !== '') await openProjectPath(targetPath)\n        const entryGeneration = sessionGenerationRef.current"))

console.log(`selftest-deep-audit-r32: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
