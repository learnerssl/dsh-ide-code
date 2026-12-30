#!/usr/bin/env node
/**
 * 第三十三轮全功能深度审计回归断言：锁非提升工作区 ESLint v9 子包解析。
 * 用法：node scripts/selftest-deep-audit-r33.mjs
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { diagnose } from '../host/lint.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const lint = readFileSync(join(ROOT, 'host/lint.js'), 'utf8')
check('flat config 目录优先解析项目 eslint 再回落根', lint.includes('for (const dir of [configDir, root]) {'))

/* 非提升（pnpm 式）工作区：根无 eslint，子包有 eslint@9 与 eslint.config.js 声明 window 全局。
   旧逻辑只按 root 解析会落回内置 ESLint 8 的 no-undef 规则，误报 window 未定义。 */
const root = mkdtempSync(join(tmpdir(), 'ide-code-r33-eslint-'))
const app = join(root, 'packages', 'app')
try {
  mkdirSync(join(app, 'src'), { recursive: true })
  mkdirSync(join(app, 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"r33-root"}\n')
  writeFileSync(join(app, 'package.json'), '{"name":"r33-app","type":"module"}\n')
  writeFileSync(join(app, 'eslint.config.js'), 'export default [{ languageOptions: { globals: { window: "readonly" } }, rules: {} }];\n')
  symlinkSync(join(ROOT, 'node_modules', 'eslint9'), join(app, 'node_modules', 'eslint'))
  const env = { projects: { ensure: (r) => ({ root: r }) } }
  const result = await diagnose({ root, path: 'packages/app/src/a.js', content: 'window.foo = 1;\n' }, env)
  check('子包 flat config 的 globals 生效，不报假 no-undef', result.diagnostics.length === 0, JSON.stringify(result.diagnostics))
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`selftest-deep-audit-r33: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
