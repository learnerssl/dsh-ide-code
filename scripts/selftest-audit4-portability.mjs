#!/usr/bin/env node
/**
 * audit4 移植性回归（静态断言）：
 *   - 4 个脚本不得再用 `import(join(...))`（Windows 下 c: 协议抛 ERR_UNSUPPORTED_ESM_URL_SCHEME）；
 *   - 两个 skip 脚本须用独立 skip 计数，结尾输出 N passed, N failed, N skipped。
 *   - darwin：GUI 启动的进程 PATH 里没有 nvm/volta/asdf/pnpm 时，全局工具仍可解析（临时 HOME，不依赖本机安装）。
 * 用法：node scripts/selftest-audit4-portability.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveExecutable } from '../host/process-utils.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`  FAIL ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const importScripts = [
  'scripts/test-chat.mjs',
  'scripts/selftest-audit3-chat-abort.mjs',
  'scripts/selftest-fs-fixes.mjs',
  'scripts/selftest-chat-code-fixes.mjs',
]
const skipScripts = [
  'scripts/selftest-fs-fixes.mjs',
  'scripts/selftest-chat-code-fixes.mjs',
]

for (const rel of importScripts) {
  check(`${rel} 不含 import(join(`, () => {
    assert.ok(!read(rel).includes('import(join('), '发现 import(join(')
  })
}
for (const rel of skipScripts) {
  const source = read(rel)
  check(`${rel} 定义独立 skip 函数`, () => {
    assert.ok(/function skip\(/.test(source), '缺少 function skip(')
    assert.ok(/skipped \+= 1/.test(source), '缺少 skipped += 1')
  })
  check(`${rel} 结尾输出 skipped 计数`, () => {
    assert.ok(/\$\{skipped\} skipped/.test(source), '缺少 ${skipped} skipped 输出')
  })
  check(`${rel} 不再用 check(..., true, 'skip: ...)`, () => {
    assert.ok(!source.includes(", true, 'skip: "), '发现伪通过的 skip check')
  })
}

/* C1：Finder/launchd 启动的进程 PATH 只有 /usr/bin:/bin 等系统目录，nvm/volta/asdf/pnpm 装的全局工具
 * 也必须能被解析。用临时 HOME 注入，不依赖本机真实安装的版本管理器。 */
const probe = 'dsh-port-probe'
const seedTool = (dir) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, probe), '#!/bin/sh\nexit 0\n')
}
const resolveDarwin = (home, pathValue = '') => resolveExecutable(probe, '', {
  platform: 'darwin',
  env: { HOME: home, PATH: pathValue },
})

const managerHome = mkdtempSync(join(tmpdir(), 'dsh-port-'))
seedTool(join(managerHome, 'Library', 'pnpm'))
seedTool(join(managerHome, '.volta', 'bin'))
seedTool(join(managerHome, '.asdf', 'shims'))
check('darwin 解析 ~/Library/pnpm 等版本管理器目录', () => {
  assert.equal(resolveDarwin(managerHome), join(managerHome, 'Library', 'pnpm', probe))
})

const nvmHome = mkdtempSync(join(tmpdir(), 'dsh-port-nvm-'))
seedTool(join(nvmHome, '.nvm', 'versions', 'node', 'v9.0.0', 'bin'))
seedTool(join(nvmHome, '.nvm', 'versions', 'node', 'v10.0.0', 'bin'))
check('darwin 枚举 ~/.nvm/versions/node/*/bin 且按版本号降序取最新', () => {
  assert.equal(resolveDarwin(nvmHome), join(nvmHome, '.nvm', 'versions', 'node', 'v10.0.0', 'bin', probe))
})

const bareHome = mkdtempSync(join(tmpdir(), 'dsh-port-bare-'))
check('darwin 未装任何版本管理器时不报错也不误命中', () => {
  assert.equal(resolveDarwin(bareHome), '')
})

const pathHome = mkdtempSync(join(tmpdir(), 'dsh-port-path-'))
const onPath = join(pathHome, 'on-path')
seedTool(onPath)
seedTool(join(pathHome, 'Library', 'pnpm'))
check('PATH 目录仍优先于新增候选目录', () => {
  assert.equal(resolveDarwin(pathHome, onPath), join(onPath, probe))
})

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
