#!/usr/bin/env node
/**
 * PHP lint 孤儿容器回收自测：用 PATH 上的假 docker 验证只清理所有者 PID 已退出的容器，
 * 不碰并行 Host 的容器或无法判定归属的容器。真实 docker 不参与。
 */
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const self = fileURLToPath(import.meta.url)

if (process.env.IDE_LINT_MOCK === '1') {
  const args = process.argv.slice(2)
  const log = process.env.IDE_LINT_LOG
  if (args[0] === 'ps') {
    appendFileSync(log, 'ps\n')
    process.stdout.write('dead123\nalive123\nunlabeled123\n')
  } else if (args[0] === 'inspect') {
    const format = args[2] ?? ''
    const id = args.at(-1)
    if (format.includes('.State.Running')) process.exit(1)
    if (format.includes('ide_host_pid')) {
      if (id === 'dead123') console.log(process.env.MOCK_DEAD_PID)
      else if (id === 'alive123') console.log(process.env.MOCK_ALIVE_PID)
      else console.log('')
    }
  } else if (args[0] === 'rm') {
    appendFileSync(log, `rm\t${args.slice(1).join(' ')}\n`)
  } else if (args[0] === 'run') {
    appendFileSync(log, `run\t${args.join('\t')}\n`)
  } else if (args[0] === 'exec') {
    process.stdin.resume()
    process.stdin.on('end', () => process.exit(0))
    await new Promise(() => {})
  }
  process.exit(0)
}

const tmp = mkdtempSync(join(tmpdir(), 'ide-lint-test-'))
try {
  const bin = join(tmp, 'bin')
  const project = join(tmp, 'proj')
  mkdirSync(bin)
  mkdirSync(project)
  writeFileSync(join(project, 'a.php'), '<?php echo 1;\n')
  const log = join(tmp, 'docker.log')
  writeFileSync(log, '')
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'docker.cmd'), `@echo off\r\nset IDE_LINT_MOCK=1\r\n"${process.execPath}" "${self}" %*\r\n`)
  } else {
    const shim = join(bin, 'docker')
    writeFileSync(shim, `#!/bin/sh\nIDE_LINT_MOCK=1 exec "${process.execPath}" "${self}" "$@"\n`)
    chmodSync(shim, 0o755)
  }
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid
  const runner = join(tmp, 'runner.mjs')
  const lintUrl = pathToFileURL(join(dirname(self), '..', 'host', 'lint.js')).href
  writeFileSync(runner, [
    'const { diagnose } = await import(process.env.LINT_MODULE_URL)',
    'const result = await diagnose({ root: process.argv[2], path: "a.php", content: "<?php echo 1;" }, { projects: { ensure: (root) => ({ root }) } })',
    'process.stdout.write(JSON.stringify(result))',
    '',
  ].join('\n'))
  const env = {
    ...process.env,
    PATH: bin + delimiter + (process.env.PATH ?? ''),
    LINT_MODULE_URL: lintUrl,
    IDE_LINT_LOG: log,
    MOCK_DEAD_PID: String(deadPid),
    MOCK_ALIVE_PID: String(process.pid),
  }
  const run = spawnSync(process.execPath, [runner, project], { env, encoding: 'utf8', timeout: 30_000 })
  const lines = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean)
  let passed = 0
  let failed = 0
  const check = (name, ok, detail = '') => {
    if (ok) passed += 1
    else failed += 1
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`)
  }
  /* 结果多带一个 complete：客户端要靠它区分「php -l 通过」与「php -l 没跑完」 */
  const lintResult = run.status === 0 ? JSON.parse(run.stdout) : null
  check('假 docker 下 lint 正常完成', lintResult !== null && Array.isArray(lintResult.diagnostics) && lintResult.diagnostics.length === 0 && lintResult.complete === true, JSON.stringify({ status: run.status, stdout: run.stdout, stderr: run.stderr }))
  check('扫描按 label 列出候选容器', lines.includes('ps'))
  check('所有者 PID 已退出的容器被回收', lines.includes('rm\t-f dead123'), JSON.stringify(lines))
  check('并行 Host 的容器与归属不明容器不回收', !lines.some((line) => line.includes('alive123') || line.includes('unlabeled123')), JSON.stringify(lines))
  const runLine = lines.find((line) => line.startsWith('run\t')) ?? ''
  check('新容器带本工具 label 与宿主 PID label', runLine.includes('--label\tide=php-lint') && /--label\tide_host_pid=\d+/.test(runLine), runLine)

  /* ESLint 配置依赖失效：eslint.config.mjs 静态 import 的 shared-config.mjs 改动后，
     诊断与 fix 都不能命中旧实例/旧结果；根配置修改仍要失效。 */
  const cacheProject = join(tmp, 'eslint-cache-project')
  mkdirSync(join(cacheProject, 'node_modules', 'eslint'), { recursive: true })
  writeFileSync(join(cacheProject, 'shared-config.mjs'), "export default { rules: { 'no-console': 'error' } }\n")
  writeFileSync(join(cacheProject, 'eslint.config.mjs'), [
    "import shared from './shared-config.mjs'",
    "export default { ...shared, rules: { ...shared.rules, 'no-debugger': 'error' } }",
    '',
  ].join('\n'))
  writeFileSync(join(cacheProject, 'node_modules', 'eslint', 'package.json'), '{"name":"eslint","version":"0.0.0","main":"index.cjs"}\n')
  writeFileSync(join(cacheProject, 'node_modules', 'eslint', 'index.cjs'), [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    'function parseRules(text) {',
    '  const rules = {}',
    "  for (const match of text.matchAll(/['\"]([a-z][a-z0-9-]*)['\"]\\s*:\\s*['\"](error|off|warn)['\"]/g)) rules[match[1]] = match[2]",
    '  return rules',
    '}',
    'class ESLint {',
    '  constructor(options = {}) {',
    '    this.cwd = options.cwd',
    '    this.fix = options.fix === true',
    "    const configPath = path.join(this.cwd, 'eslint.config.mjs')",
    "    const configText = fs.readFileSync(configPath, 'utf8')",
    '    const rules = {}',
    "    const importMatch = /from\\s+['\"](\\.\\/[^'\"]+)['\"]/.exec(configText)",
    '    if (importMatch !== null) {',
    '      const sharedPath = path.resolve(this.cwd, importMatch[1])',
    "      Object.assign(rules, parseRules(fs.readFileSync(sharedPath, 'utf8')))",
    '    }',
    '    Object.assign(rules, parseRules(configText))',
    '    this.rules = rules',
    '  }',
    '  async lintText(text, options = {}) {',
    '    const filePath = options.filePath',
    '    const messages = []',
    '    let output = text',
    "    const apply = (ruleId, pattern, replacement, message) => {",
    "      if (this.rules[ruleId] !== 'error' || !pattern.test(output)) return",
    '      if (this.fix) { output = output.replace(pattern, replacement); return }',
    "      const index = output.search(pattern)",
    "      messages.push({ ruleId, severity: 2, message, line: output.slice(0, index).split('\\n').length, column: 1 })",
    '    }',
    "    apply('no-console', /console\\.log/g, 'void 0', 'Unexpected console statement.')",
    "    apply('no-alert', /\\balert\\b/g, 'window.alert', 'Unexpected alert.')",
    "    apply('no-debugger', /\\bdebugger\\b/g, 'void 0', 'Unexpected debugger statement.')",
    '    return [{ filePath, messages, ...(this.fix && output !== text ? { output } : {}) }]',
    '  }',
    '}',
    'module.exports = { ESLint }',
    '',
  ].join('\n'))
  const cacheRunner = join(tmp, 'cache-runner.mjs')
  writeFileSync(cacheRunner, [
    "import { utimesSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'const { diagnose, fix } = await import(process.env.LINT_MODULE_URL)',
    'const project = process.argv[2]',
    'const env = { projects: { ensure: (root) => ({ root }) } }',
    "const shared = join(project, 'shared-config.mjs')",
    "const rootConfig = join(project, 'eslint.config.mjs')",
    'let tick = 1',
    'const bump = (file) => {',
    '  const t = new Date(Date.now() + tick * 2000)',
    '  tick += 1',
    '  utimesSync(file, t, t)',
    '}',
    "const source = 'console.log(1)\\nalert(1)\\ndebugger\\n'",
    "const fixSource = 'console.log(1)\\n'",
    "const codes = (result) => result.diagnostics.map((item) => item.code)",
    "const before = codes(await diagnose({ root: project, path: 'a.js', content: source }, env))",
    "const fixBefore = await fix({ root: project, path: 'a.js', content: fixSource }, env)",
    "writeFileSync(shared, \"export default { rules: { 'no-alert': 'error' } }\\n\")",
    'bump(shared)',
    "const afterShared = codes(await diagnose({ root: project, path: 'a.js', content: source }, env))",
    "const fixAfterShared = await fix({ root: project, path: 'a.js', content: fixSource }, env)",
    'writeFileSync(rootConfig, [',
    "  \"import shared from './shared-config.mjs'\",",
    "  'export default { ...shared, rules: { ...shared.rules } }',",
    "  '',",
    "].join('\\n'))",
    'bump(rootConfig)',
    "const afterRoot = codes(await diagnose({ root: project, path: 'a.js', content: source }, env))",
    'process.stdout.write(JSON.stringify({ before, fixBefore, afterShared, fixAfterShared, afterRoot }))',
    '',
  ].join('\n'))
  const cacheRun = spawnSync(process.execPath, [cacheRunner, cacheProject], {
    env: { ...process.env, LINT_MODULE_URL: lintUrl },
    encoding: 'utf8',
    timeout: 30_000,
  })
  let observed = null
  try {
    observed = JSON.parse(cacheRun.stdout)
  } catch {
    observed = null
  }
  check('ESLint 缓存回归 runner 正常完成', cacheRun.status === 0 && observed !== null, JSON.stringify({ status: cacheRun.status, stdout: cacheRun.stdout, stderr: cacheRun.stderr }))
  check('共享配置初始诊断生效', observed !== null && JSON.stringify(observed.before) === JSON.stringify(['no-console', 'no-debugger']), JSON.stringify(observed))
  check('共享配置初始 fix 生效', observed !== null && observed.fixBefore?.fixed === true && observed.fixBefore?.content === 'void 0(1)\n', JSON.stringify(observed?.fixBefore))
  check('修改 shared-config.mjs 后诊断反映新规则', observed !== null && JSON.stringify(observed.afterShared) === JSON.stringify(['no-alert', 'no-debugger']), JSON.stringify(observed?.afterShared))
  check('修改 shared-config.mjs 后 fix 使用新规则', observed !== null && observed.fixAfterShared?.fixed === false && observed.fixAfterShared?.content === 'console.log(1)\n', JSON.stringify(observed?.fixAfterShared))
  check('修改根配置仍使缓存失效', observed !== null && JSON.stringify(observed.afterRoot) === JSON.stringify(['no-alert']), JSON.stringify(observed?.afterRoot))

  const legacyProject = join(tmp, 'eslint-legacy')
  mkdirSync(legacyProject)
  writeFileSync(join(legacyProject, '.eslintrc.json'), JSON.stringify({ root: true, parserOptions: { ecmaVersion: 2022 }, rules: { 'no-debugger': 'error' } }))
  writeFileSync(join(legacyProject, 'a.js'), 'debugger\n')
  const legacyRunner = join(tmp, 'legacy-eslint-runner.mjs')
  writeFileSync(legacyRunner, [
    'import { writeFileSync } from "node:fs"',
    'const { diagnose } = await import(process.env.LINT_MODULE_URL)',
    'const project = process.argv[2]',
    'const env = { projects: { ensure: (root) => ({ root }) } }',
    "const source = 'debugger\\n'",
    'const codes = (r) => r.diagnostics.map((d) => d.code)',
    'const before = codes(await diagnose({ root: project, path: "a.js", content: source }, env))',
    "writeFileSync(project + '/.eslintignore', 'a.js\\n')",
    'const after = codes(await diagnose({ root: project, path: "a.js", content: source }, env))',
    'process.stdout.write(JSON.stringify({ before, after }))',
    '',
  ].join('\n'))
  const legacyRun = spawnSync(process.execPath, [legacyRunner, legacyProject], { env, encoding: 'utf8', timeout: 30_000 })
  let legacy = null
  try { legacy = JSON.parse(legacyRun.stdout) } catch {}
  check('编辑 .eslintignore 后诊断反映新忽略规则', legacyRun.status === 0 && JSON.stringify(legacy?.before) === JSON.stringify(['no-debugger']) && Array.isArray(legacy?.after) && legacy.after.length === 0, JSON.stringify({ status: legacyRun.status, stdout: legacyRun.stdout, stderr: legacyRun.stderr }))

  const lintSrc = readFileSync(join(dirname(self), '..', 'host', 'lint.js'), 'utf8')
  const syncDockerCalls = lintSrc.match(/spawnSyncExternal\(dockerBin\(\)/g) ?? []
  check('lint 的 Docker 调用经 Windows .cmd 安全封装', syncDockerCalls.length === 1 && /spawnExternal\(dockerBin\(\)/.test(lintSrc) && /async function runDocker/.test(lintSrc), `sync=${syncDockerCalls.length}`)

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
