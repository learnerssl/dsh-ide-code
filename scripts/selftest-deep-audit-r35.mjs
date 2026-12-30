#!/usr/bin/env node
/**
 * 第三十五轮全功能深度审计回归断言：ESLint 口径、保存/拖拽竞态、外部文件编码与缩进。
 * 用法：node scripts/selftest-deep-audit-r35.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatDocument } from '../host/format.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const lint = readFileSync(join(ROOT, 'host/lint.js'), 'utf8')
check('legacy 探测止步 homedir 且按项目根判个人配置', lint.includes('function hasLegacyRegexConfig(from, root = from)') && lint.includes('if (level === home && root !== home) break') && (lint.match(/hasLegacyRegexConfig\(from, root\)/g) ?? []).length === 2)
check('extends 解析只作用于 legacy 配置与 package.json#eslintConfig', lint.includes('if (LEGACY_CONFIG_FILES.includes(baseName)) legacy = legacyExtendsSpecifiers(text)') && lint.includes('legacyExtendsSpecifiers(JSON.stringify(pkg.eslintConfig))'))
check('fix 与 diagnose 同用词法目录发现配置', lint.includes('const eslint = await getEslintFixer(root, dirname(absolute))') && lint.includes('const from = dirname(absolute)'))
const app = readFileSync(join(ROOT, 'src/client/90-app.js'), 'utf8')
check('保存流水线错误分支拒绝陈旧快照', app.includes('if (readEditorBuffer(path, content) !== content) return\n    if (prepared.errors.length > 0)'))
const core = readFileSync(join(ROOT, 'src/client/00-core.js'), 'utf8')
check('PHP 自检以宿主 complete 为准不依赖缓存提示', core.includes('phpLintOk = result?.complete === true'))
const drag = readFileSync(join(ROOT, 'src/client/58b-drag-ref.js'), 'utf8')
check('拖拽引用带来源根并在落点拒绝跨工作区', drag.includes('root: canonicalRoot(currentRefRoot())') && drag.includes("toast(G.t('ref.crossWorkspaceCannotOpen'), \"err\")"))
const lsp = readFileSync(join(ROOT, 'host/lsp.js'), 'utf8')
check('LSP 外部定义按严格 UTF-8 返回 notUtf8', lsp.includes("new TextDecoder('utf-8', { fatal: true })") && lsp.includes('notUtf8 ? \'\' : buffer.toString(\'utf8\')'))
const fmt = readFileSync(join(ROOT, 'host/format.js'), 'utf8')
check('Prettier 路径接收编辑器缩进选项且项目配置优先', fmt.includes('tabWidth: options.tabSize') && fmt.includes('useTabs: !options.insertSpaces') && (fmt.match(/runPrettier\(body\.content, parser, absolute, config, root, body\)|runPrettier\(original, parser, absolute, config, root, body\)/g) ?? []).length === 2)

const env = { projects: { ensure: (r) => ({ root: r }) } }
const base = mkdtempSync(join(tmpdir(), 'ide-code-r35-'))
try {
  /* 项目在 HOME 之下且只有 ~/.eslintrc.json：ESLint 8 不加载个人配置，必须启用 fallback 规则。 */
  const home = join(base, 'home')
  const proj = join(home, 'proj')
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(home, '.eslintrc.json'), JSON.stringify({ rules: { 'no-undef': 'off' } }))
  const code = "const x = 'hi';\nfooUndefined(x);\n"
  const probe = `import { diagnose } from ${JSON.stringify(join(ROOT, 'host/lint.js'))}
const env = { projects: { ensure: (r) => ({ root: r }) } }
const result = await diagnose({ root: ${JSON.stringify(proj)}, path: 'src.js', content: ${JSON.stringify(code)} }, env)
process.stdout.write(JSON.stringify(result.diagnostics.map((d) => d.code)))`
  const homeDiag = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { env: { ...process.env, HOME: home }, encoding: 'utf8' }))
  check('HOME 下项目的个人 legacy 配置不抑制 fallback 规则', homeDiag.includes('no-undef'), JSON.stringify(homeDiag))

  /* 无项目 Prettier 配置时，模型 tabSize=4 必须传给 Prettier。 */
  const fmtDir = join(base, 'fmt')
  mkdirSync(fmtDir, { recursive: true })
  const out = await formatDocument({ root: fmtDir, path: 'a.js', content: 'function f(){return 1}\n', tabSize: 4, insertSpaces: true }, env)
  check('Prettier 按 tabSize=4 缩进', /function f\(\) \{\n    return 1;\n\}/.test(out.content), JSON.stringify(out.content))
} finally {
  rmSync(base, { recursive: true, force: true })
}

console.log(`selftest-deep-audit-r35: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
