#!/usr/bin/env node
/**
 * host/open-with.js 定向回归：
 *   macOS 打开器完整性校验（Info.plist 匹配但可执行文件缺失必须重装）、
 *   旁路构造 + rename 替换、失败回滚旧版且无半成品、
 *   Windows 完整性校验（版本匹配但 command 缺失必须重装）、
 *   注册表半写后可重装、失败保留旧脚本。
 * 用法：node scripts/selftest-open-with-fixes.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import * as realFs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as openWith from '../host/open-with.js'

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const sandbox = mkdtempSync(join(tmpdir(), 'ide-open-with-fixes-'))

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  FAIL ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const fsDeps = {
  access: realFs.access,
  cp: realFs.cp,
  mkdir: realFs.mkdir,
  readFile: realFs.readFile,
  rename: realFs.rename,
  rm: realFs.rm,
  stat: realFs.stat,
  writeFile: realFs.writeFile,
}

/** 假 plutil / osacompile / codesign / lsregister，写入真实临时目录。 */
function macDeps(appPath, options = {}) {
  const calls = []
  const wrappedFs = {
    ...fsDeps,
    rename: async (from, to) => {
      if (options.failRename && to === appPath && String(from).endsWith('.app')) {
        options.failRename = false
        throw new Error('injected rename failure')
      }
      return realFs.rename(from, to)
    },
  }
  const run = async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'plutil') {
      if (args[1] === 'json') return { stdout: readFileSync(args[4], 'utf8'), stderr: '' }
      return { stdout: '', stderr: '' }
    }
    if (cmd === 'osacompile') {
      if (options.failCompile) throw new Error('injected osacompile failure')
      const out = args[1]
      mkdirSync(join(out, 'Contents', 'MacOS'), { recursive: true })
      mkdirSync(join(out, 'Contents', 'Resources'), { recursive: true })
      writeFileSync(join(out, 'Contents', 'Info.plist'), JSON.stringify({
        CFBundleExecutable: 'applet',
        CFBundleVersion: '1',
        CFBundleIdentifier: 'com.ide-code.opener',
      }))
      if (options.omitExecutable !== true) writeFileSync(join(out, 'Contents', 'MacOS', 'applet'), '#!/bin/sh\n')
      return { stdout: '', stderr: '' }
    }
    return { stdout: '', stderr: '' }
  }
  return { deps: { platform: 'darwin', fs: wrappedFs, run, openerApp: appPath }, calls }
}

/** 构造一个 Info.plist 版本匹配、可执行文件可选的旧 app。 */
function seedMacApp(appPath, { withExecutable, version: appVersion = version }) {
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), JSON.stringify({
    CFBundleExecutable: 'applet',
    CFBundleVersion: appVersion,
    CFBundleIdentifier: 'com.ide-code.opener',
  }))
  if (withExecutable) writeFileSync(join(appPath, 'Contents', 'MacOS', 'applet'), 'OLD-EXEC')
}

/** 假 powershell.exe：读/写 sandbox 内的注册表状态 JSON。 */
function winDeps(dir, stateFile, options = {}) {
  const state = () => {
    if (!existsSync(stateFile)) return { version: '', command: '' }
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  }
  const writes = []
  const run = async (cmd, args, opts) => {
    assert.equal(cmd, 'powershell.exe')
    const script = args[args.length - 1]
    if (script.includes('Get-ItemProperty')) {
      return { stdout: JSON.stringify(state()), stderr: '' }
    }
    if (script.includes('Set-ItemProperty')) {
      writes.push(script)
      if (options.failRegistry) throw new Error('injected registry failure')
      const next = { ...state() }
      const env = opts?.env ?? {}
      if (options.halfWriteBeforeVersion) {
        /* 模拟写完 command 默认值后、写版本前中断 */
        options.halfWriteBeforeVersion = false
        next.command = env.IDE_OPEN_COMMAND
        writeFileSync(stateFile, JSON.stringify(next))
        throw new Error('injected interruption before version')
      }
      next.command = env.IDE_OPEN_COMMAND
      next.version = env.IDE_OPEN_VERSION
      writeFileSync(stateFile, JSON.stringify(next))
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected powershell script: ${script}`)
  }
  const winScript = join(dir, 'open.ps1')
  return {
    deps: {
      platform: 'win32',
      fs: fsDeps,
      run,
      winLauncherDir: dir,
      winScript,
      winVerbKey: openWith.WIN_VERB_KEY,
      openerName: 'IDE编程',
    },
    writes,
    winScript,
    state,
  }
}

try {
  /* ---------- 纯判定：macOS ---------- */
  await test('macOS 完整性判定：Info.plist 版本匹配但可执行文件缺失 → 不完整', async () => {
    const appPath = join(sandbox, 'probe-mac', 'IdeCodeOpen.app')
    seedMacApp(appPath, { withExecutable: false })
    const { deps } = macDeps(appPath)
    assert.equal(await openWith.isMacOpenerComplete(appPath, version, deps), false)
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'applet'), 'EXEC')
    assert.equal(await openWith.isMacOpenerComplete(appPath, version, deps), true)
    assert.equal(await openWith.isMacOpenerComplete(appPath, '0.0.1', deps), false)
  })

  await test('macOS open.ensure：半安装 app（plist 匹配、缺可执行文件）被重装修复', async () => {
    const base = join(sandbox, 'repair-mac')
    const appPath = join(base, 'IdeCodeOpen.app')
    seedMacApp(appPath, { withExecutable: false })
    const { deps, calls } = macDeps(appPath)
    const result = await openWith.ensureMacOpener(deps)
    assert.equal(result.installed, true)
    assert.equal(existsSync(join(appPath, 'Contents', 'MacOS', 'applet')), true)
    assert.equal(calls.some((call) => call.cmd === 'osacompile'), true)
    assert.equal(await openWith.isMacOpenerComplete(appPath, version, deps), true)
    assert.deepEqual(readdirSync(base).filter((name) => name !== 'IdeCodeOpen.app'), [])
  })

  await test('macOS open.ensure：完整且版本匹配时不重装', async () => {
    const base = join(sandbox, 'skip-mac')
    const appPath = join(base, 'IdeCodeOpen.app')
    seedMacApp(appPath, { withExecutable: true })
    const { deps, calls } = macDeps(appPath)
    const result = await openWith.ensureMacOpener(deps)
    assert.equal(result.installed, true)
    assert.equal(calls.some((call) => call.cmd === 'osacompile'), false)
    assert.equal(readFileSync(join(appPath, 'Contents', 'MacOS', 'applet'), 'utf8'), 'OLD-EXEC')
  })

  await test('macOS 覆盖安装失败：保留旧版、清理新临时目录、不遗留半成品', async () => {
    const base = join(sandbox, 'rollback-mac')
    const appPath = join(base, 'IdeCodeOpen.app')
    seedMacApp(appPath, { withExecutable: true, version: '0.0.1' })
    const { deps, calls } = macDeps(appPath, { failRename: true })
    await assert.rejects(() => openWith.ensureMacOpener(deps), /injected rename failure/)
    assert.equal(calls.some((call) => call.cmd === 'osacompile'), true)
    assert.equal(readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8').includes('CFBundleVersion'), true)
    assert.equal(readFileSync(join(appPath, 'Contents', 'MacOS', 'applet'), 'utf8'), 'OLD-EXEC')
    assert.deepEqual(readdirSync(base).filter((name) => name !== 'IdeCodeOpen.app'), [])
  })

  await test('macOS 覆盖安装成功：旧版备份被删除，不留临时文件', async () => {
    const base = join(sandbox, 'replace-mac')
    const appPath = join(base, 'IdeCodeOpen.app')
    seedMacApp(appPath, { withExecutable: true, version: '0.0.1' })
    const { deps } = macDeps(appPath)
    await openWith.ensureMacOpener(deps)
    assert.notEqual(readFileSync(join(appPath, 'Contents', 'MacOS', 'applet'), 'utf8'), 'OLD-EXEC')
    assert.deepEqual(readdirSync(base).filter((name) => name !== 'IdeCodeOpen.app'), [])
  })

  /* ---------- 纯判定：Windows ---------- */
  await test('Windows 完整性判定：版本匹配但 command 缺失 → 不完整', async () => {
    const dir = join(sandbox, 'probe-win')
    mkdirSync(dir, { recursive: true })
    const stateFile = join(dir, 'state.json')
    writeFileSync(stateFile, JSON.stringify({ version, command: '' }))
    const { deps, winScript } = winDeps(dir, stateFile)
    writeFileSync(winScript, 'OLD-SCRIPT')
    const status = await openWith.inspectWinOpener(deps)
    assert.equal(status.complete, false)
    writeFileSync(stateFile, JSON.stringify({ version, command: 'powershell.exe -File x.ps1 "%1"' }))
    assert.equal((await openWith.inspectWinOpener(deps)).complete, true)
  })

  await test('Windows open.ensure：版本匹配但 command 缺失会重新注册', async () => {
    const dir = join(sandbox, 'repair-win')
    mkdirSync(dir, { recursive: true })
    const stateFile = join(dir, 'state.json')
    writeFileSync(stateFile, JSON.stringify({ version, command: '' }))
    const { deps, writes, state, winScript } = winDeps(dir, stateFile)
    writeFileSync(winScript, 'OLD-SCRIPT')
    const result = await openWith.ensureWinOpener(deps)
    assert.equal(result.installed, true)
    assert.equal(writes.length, 1)
    assert.equal(state().version, version)
    assert.equal(state().command, openWith.windowsOpenCommand(winScript))
    assert.equal((await openWith.inspectWinOpener(deps)).complete, true)
  })

  await test('Windows 注册脚本先写 command 再写版本（半写可重装）', async () => {
    const script = openWith.windowsRegisterScript(openWith.WIN_VERB_KEY, 'IDE编程')
    const commandAt = script.indexOf('IDE_OPEN_COMMAND')
    const versionAt = script.indexOf('IdeCodeVersion')
    assert.ok(commandAt > 0 && versionAt > 0 && commandAt < versionAt, script)
  })

  await test('Windows 注册表半写中断后再次 open.ensure 可完成注册', async () => {
    const dir = join(sandbox, 'half-win')
    mkdirSync(dir, { recursive: true })
    const stateFile = join(dir, 'state.json')
    writeFileSync(stateFile, JSON.stringify({ version: '0.0.1', command: 'old-cmd' }))
    const { deps, winScript, state } = winDeps(dir, stateFile, { halfWriteBeforeVersion: true })
    writeFileSync(winScript, 'OLD-SCRIPT')
    await assert.rejects(() => openWith.ensureWinOpener(deps), /interruption before version/)
    assert.equal(state().version, '0.0.1')
    assert.equal((await openWith.inspectWinOpener(deps)).complete, false)
    await openWith.ensureWinOpener(deps)
    assert.equal(state().version, version)
    assert.equal((await openWith.inspectWinOpener(deps)).complete, true)
    assert.deepEqual(readdirSync(dir).filter((name) => name !== 'open.ps1' && name !== 'state.json'), [])
  })

  await test('Windows 注册失败：恢复旧脚本并清理临时文件', async () => {
    const dir = join(sandbox, 'rollback-win')
    mkdirSync(dir, { recursive: true })
    const stateFile = join(dir, 'state.json')
    writeFileSync(stateFile, JSON.stringify({ version: '0.0.1', command: 'old-cmd' }))
    const { deps, winScript, state } = winDeps(dir, stateFile, { failRegistry: true })
    writeFileSync(winScript, 'OLD-SCRIPT')
    await assert.rejects(() => openWith.ensureWinOpener(deps), /injected registry failure/)
    assert.equal(readFileSync(winScript, 'utf8'), 'OLD-SCRIPT')
    assert.equal(state().version, '0.0.1')
    assert.deepEqual(readdirSync(dir).filter((name) => name !== 'open.ps1' && name !== 'state.json'), [])
  })
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
