#!/usr/bin/env node
/**
 * 第三十四轮全功能深度审计回归断言：legacy 祖先配置与 v9 候选回落。
 * 用法：node scripts/selftest-deep-audit-r34.mjs
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { diagnose, fix } from '../host/lint.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const lint = readFileSync(join(ROOT, 'host/lint.js'), 'utf8')
check('legacy 配置按文件目录向上级联探测', lint.includes('function hasLegacyRegexConfig(from, root = from) {'))
check('项目 eslint 候选跳过 v8 继续找 v9', lint.includes("if (ProjectESLint.configType === 'eslintrc') continue"))
const app = readFileSync(join(ROOT, 'src/client/90-app.js'), 'utf8')
check('入口与切工作区切根后按同步 G.projectRoot 判活性', app.includes('const entryRoot = G.projectRoot') && app.includes('const targetRoot = G.projectRoot') && app.includes('G.projectRoot !== entryRoot') && app.includes('&& G.projectRoot === targetRoot'))
check('保存并关闭与保存流水线跨切根活性守卫', app.includes("if ((await saveTabForClose(modal.path)) !== true) throw new Error(t('editor.saveFailed'))\n        if (isStale()) return") && app.includes('const saveGeneration = sessionGenerationRef.current') && app.includes('if (!stillCurrent()) return'))
const editor = readFileSync(join(ROOT, 'src/client/20-editor.js'), 'utf8')
check('Tab 宽度回自动用 detectIndentation 保留文件缩进', editor.includes('model.detectIndentation(defaults.insertSpaces !== false, defaults.tabSize)'))

const env = { projects: { ensure: (r) => ({ root: r }) } }
const base = mkdtempSync(join(tmpdir(), 'ide-code-r34-eslint-'))
try {
  /* A: 工作区是 monorepo 子包，祖先 .eslintrc.json 关闭 no-undef 并要求双引号。
     旧逻辑只看 root → 落回 fallback，按单引号/var→const 静默改写用户代码。 */
  const a = join(base, 'a')
  mkdirSync(join(a, 'packages', 'app'), { recursive: true })
  writeFileSync(join(a, '.eslintrc.json'), JSON.stringify({ env: { browser: true }, rules: { 'no-undef': 'off', quotes: ['error', 'double'] } }))
  writeFileSync(join(a, 'packages', 'app', 'package.json'), '{"name":"app"}\n')
  const rootA = join(a, 'packages', 'app')
  const codeA = 'var x = "ok";\nwindow.foo = x;\n'
  check('祖先 legacy 规则生效，自动修复不按 fallback 风格改写', (await fix({ root: rootA, path: 'src.js', content: codeA }, env)).content === codeA)

  /* B: flat config 在祖先（装 eslint@8），子包工作区装 eslint@9。
     旧逻辑在祖先拿到 v8 就 break，永不尝试子包 v9，项目 quotes 规则失效。 */
  const b = join(base, 'b')
  mkdirSync(join(b, 'node_modules'), { recursive: true })
  mkdirSync(join(b, 'packages', 'app', 'node_modules'), { recursive: true })
  writeFileSync(join(b, 'eslint.config.js'), 'export default [{ rules: { quotes: ["error","double"] } }];\n')
  writeFileSync(join(b, 'package.json'), '{"name":"b","type":"module"}\n')
  writeFileSync(join(b, 'packages', 'app', 'package.json'), '{"name":"app","type":"module"}\n')
  symlinkSync(join(ROOT, 'node_modules', 'eslint'), join(b, 'node_modules', 'eslint'))
  symlinkSync(join(ROOT, 'node_modules', 'eslint9'), join(b, 'packages', 'app', 'node_modules', 'eslint'))
  const rootB = join(b, 'packages', 'app')
  const diagB = await diagnose({ root: rootB, path: 'src.js', content: "const x = 'hi';\n" }, env)
  check('祖先 v8 时继续命中子包 v9，flat config 规则生效', diagB.diagnostics.some((d) => d.code === 'quotes'), JSON.stringify(diagB.diagnostics))
} finally {
  rmSync(base, { recursive: true, force: true })
}

console.log(`selftest-deep-audit-r34: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
