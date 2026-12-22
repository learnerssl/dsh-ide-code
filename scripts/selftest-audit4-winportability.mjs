#!/usr/bin/env node
/**
 * 审计 4 Windows 可移植性修复的静态断言。
 *   行为断言：%APPDATA%\npm / %LOCALAPPDATA%\pnpm / %LOCALAPPDATA%\Yarn\bin 在候选目录里，
 *   用临时目录 + 注入 env，不依赖本机真实安装。
 * 用法：node scripts/selftest-audit4-winportability.mjs
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveExecutable } from '../host/process-utils.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (name) => readFileSync(join(ROOT, name), 'utf8')

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const deep = read('scripts/selftest-deep-test-round3.mjs')
const turns = read('scripts/selftest-turns.mjs')
const host = read('scripts/selftest-host.mjs')
const release = read('docs/RELEASE.md')

check('deep-test-round3 按 process.platform 选择 docker.cmd / sh',
  /process\.platform === 'win32'[\s\S]{0,300}docker\.cmd[\s\S]{0,400}@echo off/.test(deep) &&
  deep.includes('#!/bin/sh') &&
  /PATH: bin \+ delimiter/.test(deep))
check('deep-test-round3 .cmd shim 等价 case 分发',
  deep.includes('"%~1"=="ps"') && deep.includes('"%~1"=="inspect"') &&
  deep.includes('"%~1"=="exec"') && deep.includes('exit /b 255'))

const turnsMarker = "chmodSync(join(modeRepo, 'script.sh'), 0o755)"
const turnsGuard = /process\.platform === 'win32'/.test(turns.slice(Math.max(0, turns.indexOf(turnsMarker) - 600), turns.indexOf(turnsMarker) + 1600))
check('selftest-turns.mjs chmod 模式断言有 win32 守卫',
  turnsGuard && /let skipped = 0/.test(turns) && /skipped \+= 1/.test(turns) &&
  !/check\(true,\s*'skip'\)/.test(turns))

const hostMarker = 'chmodSync(scriptPath, 0o755)'
const hostGuard = /process\.platform === 'win32'/.test(host.slice(Math.max(0, host.indexOf(hostMarker) - 600), host.indexOf(hostMarker) + 800))
check('selftest-host.mjs chmod 模式断言有 win32 守卫',
  hostGuard && /let skipped = 0/.test(host) && /skipped \+= 1/.test(host) &&
  !/check\(true,\s*'skip'\)/.test(host))

check('RELEASE.md 不再声称没有 .github/workflows',
  !release.includes('没有 .github/workflows') && !/没有\*\*`\.github\/workflows`/.test(release))
check('RELEASE.md 准确描述 CI 仅跑测试、不发版',
  release.includes('.github/workflows/test.yml') && release.includes('CI 仅跑测试、不发版'))
check('RELEASE.md 不再写死 48 组',
  !release.includes('48 组') && release.includes('package.json scripts.test') && release.includes('全部自测脚本'))

/* C1：Windows GUI 进程 PATH 常缺版本管理器目录；临时目录里放工具，断言候选目录覆盖。
 * PATHEXT 大写后缀在大小写不敏感卷上也精确命中（文件名用 .CMD），不依赖本机 npm 安装。 */
const winHome = mkdtempSync(join(tmpdir(), 'dsh-port-win-'))
const appdata = join(winHome, 'appdata')
const local = join(winHome, 'local')
const winEnv = {
  USERPROFILE: winHome,
  APPDATA: appdata,
  LOCALAPPDATA: local,
  PATH: '',
  PATHEXT: '.EXE;.CMD',
}
function seedWinTool(dir, name) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.CMD`), '@echo off\r\n')
}
function resolveWin(command) {
  try {
    return resolveExecutable(command, '', { platform: 'win32', env: winEnv })
  } catch {
    return 'ERR'
  }
}

seedWinTool(join(appdata, 'npm'), 'npm-probe')
check('%APPDATA%\\npm 在 win32 候选目录里', resolveWin('npm-probe') === join(appdata, 'npm', 'npm-probe.CMD'), resolveWin('npm-probe'))

seedWinTool(join(local, 'pnpm'), 'pnpm-probe')
check('%LOCALAPPDATA%\\pnpm 在 win32 候选目录里', resolveWin('pnpm-probe') === join(local, 'pnpm', 'pnpm-probe.CMD'), resolveWin('pnpm-probe'))

seedWinTool(join(local, 'Yarn', 'bin'), 'yarn-probe')
check('%LOCALAPPDATA%\\Yarn\\bin 在 win32 候选目录里', resolveWin('yarn-probe') === join(local, 'Yarn', 'bin', 'yarn-probe.CMD'), resolveWin('yarn-probe'))

const winPathDir = join(winHome, 'on-path')
seedWinTool(winPathDir, 'path-probe')
seedWinTool(join(appdata, 'npm'), 'path-probe')
const pathEnv = { ...winEnv, PATH: winPathDir }
const resolvedOnPath = resolveExecutable('path-probe', '', { platform: 'win32', env: pathEnv })
check('PATH 目录仍优先于新增候选目录', resolvedOnPath === join(winPathDir, 'path-probe.CMD'), resolvedOnPath)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
