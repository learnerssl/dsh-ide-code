#!/usr/bin/env node
/**
 * PHP lint 孤儿容器回收自测：用 PATH 上的假 docker 验证只清理所有者 PID 已退出的容器，
 * 不碰并行 Host 的容器或无法判定归属的容器。真实 docker 不参与。
 */
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  check('假 docker 下 lint 正常完成', run.status === 0 && run.stdout === '{"diagnostics":[]}', JSON.stringify({ status: run.status, stdout: run.stdout, stderr: run.stderr }))
  check('扫描按 label 列出候选容器', lines.includes('ps'))
  check('所有者 PID 已退出的容器被回收', lines.includes('rm\t-f dead123'), JSON.stringify(lines))
  check('并行 Host 的容器与归属不明容器不回收', !lines.some((line) => line.includes('alive123') || line.includes('unlabeled123')), JSON.stringify(lines))
  const runLine = lines.find((line) => line.startsWith('run\t')) ?? ''
  check('新容器带本工具 label 与宿主 PID label', runLine.includes('--label\tide=php-lint') && /--label\tide_host_pid=\d+/.test(runLine), runLine)
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
