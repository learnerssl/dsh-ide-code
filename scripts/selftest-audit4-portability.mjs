#!/usr/bin/env node
/**
 * audit4 移植性回归（静态断言）：
 *   - 4 个脚本不得再用 `import(join(...))`（Windows 下 c: 协议抛 ERR_UNSUPPORTED_ESM_URL_SCHEME）；
 *   - 两个 skip 脚本须用独立 skip 计数，结尾输出 N passed, N failed, N skipped。
 * 用法：node scripts/selftest-audit4-portability.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`  FAIL ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const importScripts = [
  'scripts/test-chat.mjs',
  'scripts/selftest-audit3-chat-abort.mjs',
  'scripts/selftest-fs-fixes.mjs',
  'scripts/selftest-chat-code-fixes.mjs',
]
const skipScripts = [
  'scripts/selftest-fs-fixes.mjs',
  'scripts/selftest-chat-code-fixes.mjs',
]

for (const rel of importScripts) {
  check(`${rel} 不含 import(join(`, () => {
    assert.ok(!read(rel).includes('import(join('), '发现 import(join(')
  })
}
for (const rel of skipScripts) {
  const source = read(rel)
  check(`${rel} 定义独立 skip 函数`, () => {
    assert.ok(/function skip\(/.test(source), '缺少 function skip(')
    assert.ok(/skipped \+= 1/.test(source), '缺少 skipped += 1')
  })
  check(`${rel} 结尾输出 skipped 计数`, () => {
    assert.ok(/\$\{skipped\} skipped/.test(source), '缺少 ${skipped} skipped 输出')
  })
  check(`${rel} 不再用 check(..., true, 'skip: ...)`, () => {
    assert.ok(!source.includes(", true, 'skip: "), '发现伪通过的 skip check')
  })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
