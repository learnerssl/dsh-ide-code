#!/usr/bin/env node
/**
 * 第三轮审计回归：旧式 .eslintrc extends 依赖失效 + Docker 不可用（exit 125）冷却后复探仍失败不得标为可用。
 * 真实 ESLint 8 + 假 docker，不启动 Harness。
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

let passed = 0
let failed = 0
let skipped = 0
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.log(`  FAIL ${name}${ok ? '' : ` — ${detail}`}`) }
}

process.env.PATH = join(tmpdir(), 'never') + delimiter
const lint = await import('../host/lint.js')
const tmp = mkdtempSync(join(tmpdir(), 'ide-r3-lint-'))
try {
  /* 1) 旧式 .eslintrc.json extends "./base.json"：改 base.json 后规则必须生效 */
  const legacy = join(tmp, 'legacy')
  mkdirSync(legacy)
  const base = join(legacy, 'base.json')
  writeFileSync(base, JSON.stringify({ rules: { 'no-debugger': 'error' } }))
  writeFileSync(join(legacy, '.eslintrc.json'), JSON.stringify({ root: true, extends: './base.json', env: { es2020: true } }))
  const env = { projects: { ensure: (root) => ({ root }) } }
  const first = await lint.diagnose({ root: legacy, path: 'a.js', content: 'debugger\n' }, env)
  const firstCodes = (first.diagnostics ?? []).map((d) => d.code)
  check('旧式 extends 初始规则生效', firstCodes.includes('no-debugger'), JSON.stringify(first))
  const t = new Date(Date.now() + 5000)
  writeFileSync(base, JSON.stringify({ rules: { 'no-console': 'error' } }))
  utimesSync(base, t, t)
  const second = await lint.diagnose({ root: legacy, path: 'a.js', content: 'debugger\nconsole.log(1)\n' }, env)
  const secondCodes = (second.diagnostics ?? []).map((d) => d.code)
  check('修改旧式 extends 目标文件后规则更新', secondCodes.includes('no-console') && !secondCodes.includes('no-debugger'), JSON.stringify(second))

  /* 1b) 子目录自己的 .eslintrc：改它必须让同一份内容的诊断失效，不能吃 root 级签名旧缓存 */
  const nested = join(tmp, 'nested')
  mkdirSync(join(nested, 'src'), { recursive: true })
  const nestedConfig = join(nested, 'src', '.eslintrc.json')
  writeFileSync(nestedConfig, JSON.stringify({ root: true, parserOptions: { ecmaVersion: 2022 }, rules: { 'no-debugger': 'off' } }))
  const before = await lint.diagnose({ root: nested, path: 'src/a.js', content: 'debugger\n' }, env)
  check('子目录配置初始规则生效', !(before.diagnostics ?? []).map((d) => d.code).includes('no-debugger'), JSON.stringify(before))
  writeFileSync(nestedConfig, JSON.stringify({ root: true, parserOptions: { ecmaVersion: 2022 }, rules: { 'no-debugger': 'error' } }))
  const after = await lint.diagnose({ root: nested, path: 'src/a.js', content: 'debugger\n' }, env)
  check('修改子目录配置后诊断更新', (after.diagnostics ?? []).map((d) => d.code).includes('no-debugger'), JSON.stringify(after))

  /* 2) docker daemon 不可用后进入冷却；冷却期过后探测仍失败时必须持续不可用 */
  const bin = join(tmp, 'bin')
  mkdirSync(bin)
  const shim = join(bin, 'docker')
  writeFileSync(shim, '#!/bin/sh\nexit 125\n')
  chmodSync(shim, 0o755)
  const phpProject = join(tmp, 'php')
  mkdirSync(phpProject)
  const oldPath = process.env.PATH
  process.env.PATH = bin + delimiter + oldPath
  const realNow = Date.now
  await lint.diagnose({ root: phpProject, path: 'a.php', content: '<?php echo 1;\n' }, env)
  check('docker daemon 不可用后标记不可用', lint.dockerState().available === false, JSON.stringify(lint.dockerState()))
  let advanced = realNow() + 60000
  Date.now = () => advanced
  await lint.diagnose({ root: phpProject, path: 'a.php', content: '<?php echo 2;\n' }, env)
  check('冷却期后再次探测仍失败则保持不可用', lint.dockerState().available === false, JSON.stringify(lint.dockerState()))
  Date.now = realNow
  process.env.PATH = oldPath
} finally {
  process.env.PATH = process.env.PATH ?? ''
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
if (failed > 0) process.exitCode = 1
