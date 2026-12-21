#!/usr/bin/env node
/**
 * 深度测试第三轮落地回归：5 项确有必要修复。
 *  1) 搜索替换框 Enter 忽略输入法组字（IME 守卫）
 *  2) 引用插入 input=undefined 不再误入并崩溃
 *  3) Windows cmd.exe 调用启用命令扩展 / 关闭延迟展开
 *  4) lint 的 docker 调用统一走 resolveExecutable（macOS GUI PATH 兼容）
 *  5) PHP 语法错误不再误报「Docker 不可用」
 * 用法：node scripts/selftest-deep-test-round3.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveExecutable } from '../host/process-utils.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const panelsSrc = readFileSync(join(ROOT, 'src/client/50-panels.js'), 'utf8')
const dragSrc = readFileSync(join(ROOT, 'src/client/58b-drag-ref.js'), 'utf8')
const procSrc = readFileSync(join(ROOT, 'host/process-utils.js'), 'utf8')
const lintSrc = readFileSync(join(ROOT, 'host/lint.js'), 'utf8')

/* ── 1. 替换框 Enter 的 IME 守卫 ─────────────────────────────────────────── */
check('替换框 Enter 忽略输入法组字',
  /onKeyDown: \(event\) => \{\s*if \(event\.key !== 'Enter'\) return\s*if \(G\.isImeEnter\(event\)\) return/.test(panelsSrc))

/* ── 2. 引用插入 input=undefined 防崩 ────────────────────────────────────── */
check('引用插入 input 为 undefined 不误入并崩溃',
  dragSrc.includes('if (input != null && typeof input.state?.getSnapshot === "function")'))

/* ── 3. Windows cmd.exe 调用参数 ─────────────────────────────────────────── */
check('cmd.exe 调用启用命令扩展并关闭延迟展开',
  /\['\/d', '\/e:on', '\/v:off', '\/s', '\/c',/.test(procSrc))

/* ── 4. docker 可执行文件解析（macOS GUI PATH） ─────────────────────────── */
{
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-docker-resolve-'))
  try {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    const shim = join(bin, 'docker')
    writeFileSync(shim, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const found = resolveExecutable('docker', '', { env: { PATH: bin } })
    check('resolveExecutable 在 PATH 中找到 docker', found === shim, String(found))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
check('lint 的 docker 调用统一走 resolveExecutable',
  lintSrc.includes("resolveExecutable('docker')") &&
  !/spawn(?:Sync)?\('docker',/.test(lintSrc) &&
  (lintSrc.match(/dockerBin\(\)/g) ?? []).length >= 8,
  `dockerBin() 调用数 ${(lintSrc.match(/dockerBin\(\)/g) ?? []).length}`)

/* ── 5. PHP 语法错误不误报 Docker 不可用（行为断言） ──────────────────────── */
{
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-docker-state-'))
  try {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    const win32 = process.platform === 'win32'
    const shim = join(bin, win32 ? 'docker.cmd' : 'docker')
    const lines = win32 ? [
      '@echo off',
      'if "%~1"=="ps" exit /b 0',
      'if "%~1"=="inspect" (',
      '  echo true',
      '  exit /b 0',
      ')',
      'if "%~1"=="exec" (',
      '  findstr /r "^" >nul',
      '  echo Parse error: syntax error in Standard input code on line 2',
      '  echo Errors parsing Standard input code',
      '  exit /b 255',
      ')',
      'exit /b 0',
      '',
    ] : [
      '#!/bin/sh',
      'case "$1" in',
      '  ps) exit 0 ;;',
      '  inspect) echo true; exit 0 ;;',
      '  exec) cat >/dev/null; echo "Parse error: syntax error in Standard input code on line 2"; echo "Errors parsing Standard input code"; exit 255 ;;',
      'esac',
      'exit 0',
      '',
    ]
    writeFileSync(shim, lines.join(win32 ? '\r\n' : '\n'), { mode: 0o755 })
    const project = join(tmp, 'proj')
    mkdirSync(project)
    const runner = join(tmp, 'runner.mjs')
    writeFileSync(runner, [
      'const { diagnose, dockerState } = await import(process.env.LINT_MODULE_URL)',
      'const result = await diagnose({ root: process.argv[2], path: "a.php", content: "<?php\\n$x = 1 }\\n" }, { projects: { ensure: (r) => ({ root: r }) } })',
      'process.stdout.write(JSON.stringify({ result, state: dockerState() }))',
      '',
    ].join('\n'))
    const env = {
      ...process.env,
      PATH: bin + delimiter + (process.env.PATH ?? ''),
      LINT_MODULE_URL: pathToFileURL(join(ROOT, 'host/lint.js')).href,
    }
    const run = spawnSync(process.execPath, [runner, project], { env, encoding: 'utf8', timeout: 30_000 })
    let out = null
    try { out = JSON.parse(run.stdout) } catch { /* keep null */ }
    check('PHP 语法错误产出 php-parse 诊断',
      out !== null && out.result.diagnostics.some((item) => item.code === 'php-parse'),
      JSON.stringify({ status: run.status, stdout: run.stdout.slice(0, 300), stderr: run.stderr.slice(0, 300) }))
    check('PHP 语法错误不误报 Docker 不可用',
      out !== null && out.state.available === true,
      JSON.stringify(out?.state))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
