#!/usr/bin/env node
/**
 * 第三十六轮全功能深度审计回归断言：锁文件、TS 依赖版本、PHP 容器清理、
 * 内嵌块缩进、自动保存竞态、跨工作区拖拽与孤儿回合清理、home 外 ESLint 个人配置。
 * 用法：node scripts/selftest-deep-audit-r36.mjs
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
check('intelephense 锁文件版本与 resolved / devDependencies 一致',
  lock.packages['node_modules/intelephense'].version === '1.18.5'
  && lock.packages['node_modules/intelephense'].resolved.endsWith('/intelephense-1.18.5.tgz')
  && pkg.devDependencies.intelephense === '^1.18.5')
const embedded = readFileSync(join(ROOT, 'host/embedded.js'), 'utf8')
check('TS LanguageService 非虚拟依赖按磁盘内容算版本', embedded.includes("createHash('sha1').update(raw).digest('hex')"))
const lint = readFileSync(join(ROOT, 'host/lint.js'), 'utf8')
check('stopPhpContainer 无状态早退，热重载后仍清理常驻容器',
  lint.includes("export function stopPhpContainer() {\n  phpContainerState = 'unknown'"))
check('home 外项目个人配置进入签名与 legacy 探测',
  (lint.match(/if \(!inside\(home, root\)\)/g) ?? []).length === 2 && lint.includes('pkg.eslintConfig !== undefined'))
const fmt = readFileSync(join(ROOT, 'host/format.js'), 'utf8')
check('模型缩进默认值传入内嵌块展开与 Prettier 主路径',
  fmt.includes('expandEmbeddedBlocks(content, absolute, effective)') && fmt.includes('...effective,'))
const app = readFileSync(join(ROOT, 'src/client/90-app.js'), 'utf8')
check('关闭其他/全部标签同步撤销在途自动保存计时器',
  (app.match(/autoSaveTimersRef\.current\.get\(tab\.path\)/g) ?? []).length === 2)
check('格式化在途继续输入时拒绝陈旧快照落盘',
  app.includes('if (readEditorBuffer(path, content) !== content) return\n    if (prepared.errors.length > 0)'))
const drag = readFileSync(join(ROOT, 'src/client/58b-drag-ref.js'), 'utf8')
check('点击引用 chip 拒绝跨工作区打开', drag.includes("if (G.ideRefWorkspaceMismatch === true)"))
const turns = readFileSync(join(ROOT, 'host/turns.js'), 'utf8')
check('hasActiveTurn 回收孤儿 active 清单',
  turns.includes('await sweepOrphanActiveManifests(root)\n    const manifests = await listManifests(root)'))

const env = { projects: { ensure: (r) => ({ root: r }) } }
const base = mkdtempSync(join(tmpdir(), 'ide-code-r36-'))
try {
  /* 项目在 HOME 之外时，Prettier 内嵌块也要按模型 tabSize=4 缩进。 */
  const fmtDir = join(base, 'fmt')
  mkdirSync(fmtDir, { recursive: true })
  const php = '<?php\nfunction f() {\n?>\n<script>function g(){return 1}</script>\n<?php\n}\n'
  const out = await formatDocument({ root: fmtDir, path: 'a.php', content: php, tabSize: 4, insertSpaces: true }, env)
  check('PHP 内嵌 JS 按 tabSize=4 缩进', out.content.includes('<script>\n    function g() {\n        return 1;\n    }\n</script>'), JSON.stringify(out.content))

  /* HOME 之外项目：ESLint 8 必须加载 ~/.eslintrc.json 个人配置，且其变更进入缓存签名。 */
  const home = join(base, 'home')
  const proj = join(base, 'proj')
  mkdirSync(home, { recursive: true })
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(home, '.eslintrc.json'), JSON.stringify({ parserOptions: { ecmaVersion: 2022 }, rules: { 'no-undef': 'off' } }))
  const probe = `import { diagnose } from ${JSON.stringify(join(ROOT, 'host/lint.js'))}
const env = { projects: { ensure: (r) => ({ root: r }) } }
const result = await diagnose({ root: ${JSON.stringify(proj)}, path: 'src.js', content: "const x = 1;\\nfooUndefined(x);\\n" }, env)
process.stdout.write(JSON.stringify(result.diagnostics.map((d) => d.code)))`
  const runLintProbe = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { env: { ...process.env, HOME: home }, encoding: 'utf8' }))
  const first = runLintProbe()
  check('HOME 外项目不因 fallback 覆盖个人配置而误报 no-undef', !first.includes('no-undef'), JSON.stringify(first))
  writeFileSync(join(home, '.eslintrc.json'), JSON.stringify({ parserOptions: { ecmaVersion: 2022 }, rules: { 'no-undef': 'error' } }))
  const second = runLintProbe()
  check('HOME 内个人配置变更触发 home 外项目诊断缓存失效', second.includes('no-undef'), JSON.stringify(second))

  /* 无指针的 active 清单：hasActiveTurn 必须先回收，否则 Git 工作树操作永久 409。 */
  const home2 = join(base, 'home2')
  mkdirSync(home2, { recursive: true })
  const turnId = 'orphan-turn-1234'
  const rootKey = createHash('sha256').update(resolve(proj)).digest('hex').slice(0, 24)
  const manifestPath = join(home2, '.dsh', 'ide-code', 'turns', 'roots', rootKey, `${turnId}.json`)
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, JSON.stringify({ turnId, sessionId: 's1', status: 'active', startedAt: Date.now(), changed: [] }))
  const turnProbe = `import { hasActiveTurn } from ${JSON.stringify(join(ROOT, 'host/turns.js'))}
process.stdout.write(String(await hasActiveTurn(${JSON.stringify(proj)})))`
  const active = execFileSync(process.execPath, ['--input-type=module', '-e', turnProbe], { env: { ...process.env, HOME: home2 }, encoding: 'utf8' })
  check('hasActiveTurn 回收崩溃残留的孤儿清单', active === 'false', active)
} finally {
  rmSync(base, { recursive: true, force: true })
}

console.log(`selftest-deep-audit-r36: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
