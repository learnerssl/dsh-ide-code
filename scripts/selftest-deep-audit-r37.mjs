#!/usr/bin/env node
/**
 * 第三十七轮全功能审计回归断言：HOME 外项目同一进程内修改个人 ESLint 配置必须让诊断失效。
 * 用法：node scripts/selftest-deep-audit-r37.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const base = mkdtempSync(join(tmpdir(), 'ide-code-r37-'))
let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

try {
  const home = join(base, 'home')
  const proj = join(base, 'proj')
  mkdirSync(home, { recursive: true })
  mkdirSync(proj, { recursive: true })
  const personal = join(home, '.eslintrc.json')
  writeFileSync(personal, JSON.stringify({ parserOptions: { ecmaVersion: 2022 }, rules: { 'no-undef': 'off' } }))
  process.env.HOME = home
  const { diagnose } = await import('../host/lint.js')
  const env = { projects: { ensure: (r) => ({ root: r }) } }
  const args = { root: proj, path: 'src.js', content: 'const x = 1;\nfooUndefined(x);\n' }
  const codes = async () => (await diagnose(args, env)).diagnostics.map((d) => d.code)
  check('HOME 外项目初始按个人配置不误报 no-undef', !(await codes()).includes('no-undef'))
  writeFileSync(personal, JSON.stringify({ parserOptions: { ecmaVersion: 2022 }, rules: { 'no-undef': 'error' } }))
  check('同进程修改个人配置后诊断缓存失效', (await codes()).includes('no-undef'))
} finally {
  rmSync(base, { recursive: true, force: true })
}

console.log(`selftest-deep-audit-r37: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
