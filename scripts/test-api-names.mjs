#!/usr/bin/env node
/**
 * 接口名对表门禁：Host 的 `router.method/stream` 与客户端的 `G.api/G.stream` 全靠字符串约定，
 * 写错只会运行时 404（`unknown api method`），测试不会红。这里扫两边源码做集合比对：
 *   1) 客户端出现的每个名字都必须在 Host 注册过（拼错即失败）
 *   2) 注册侧每个名字格式合法，且不与其他模块重名（重复注册 Host 启动时会抛，别等到线上）
 * 注册了但暂时没人调用的接口允许存在（如 dev.log / workspaces.*）。
 * 用法：node scripts/test-api-names.mjs
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hostDir = join(repoRoot, 'host')
const clientDir = join(repoRoot, 'src', 'client')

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

function readAll(dir, suffix) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => ({ name, source: readFileSync(join(dir, name), 'utf8') }))
}

/* ── Host 注册表 ───────────────────────────────────────────────────────── */
const registered = new Map() // name -> [file, ...]
for (const file of readAll(hostDir, '.js')) {
  for (const match of file.source.matchAll(/router\.(method|stream)\('([^']+)'/g)) {
    const [, kind, name] = match
    if (!registered.has(name)) registered.set(name, [])
    registered.get(name).push(`${file.name}:${kind}`)
  }
}
const hostNames = new Set(registered.keys())
check(`Host 注册名可扫描（${hostNames.size} 个）`, hostNames.size >= 60, String(hostNames.size))

const duplicates = [...registered.entries()].filter(([, sites]) => sites.length > 1)
check('Host 注册名不重复（含跨文件）', duplicates.length === 0, duplicates.map(([name, sites]) => `${name}@${sites.join(',')}`).join(' '))

const badNames = [...hostNames].filter((name) => /^[A-Za-z0-9._-]+$/.test(name) === false)
check('Host 注册名只用字母/数字/点/连字符（含驼峰）', badNames.length === 0, badNames.join(','))

/* ── 客户端调用点 ──────────────────────────────────────────────────────── */
const calls = new Map() // name -> [file, ...]
for (const file of readAll(clientDir, '.js')) {
  for (const match of file.source.matchAll(/G\.(api|stream)\('([^']+)'/g)) {
    const [, kind, name] = match
    if (!calls.has(name)) calls.set(name, [])
    calls.get(name).push(`${file.name}:${kind}`)
  }
}
check(`客户端调用名可扫描（${calls.size} 个）`, calls.size >= 50, String(calls.size))

const unknown = [...calls.entries()].filter(([name]) => hostNames.has(name) === false)
check('客户端每个接口名都已在 Host 注册', unknown.length === 0, unknown.map(([name, sites]) => `${name}@${sites.join(',')}`).join(' '))

/* 反向不设门禁：注册了但客户端暂不调用的接口是预留与诊断接口（dev.log / workspaces.* 等）。 */
const unused = [...hostNames].filter((name) => calls.has(name) === false)
console.log(`  note Host 注册但客户端暂不直接调用：${unused.length} 个${unused.length === 0 ? '' : `（${unused.join(', ')}）`}`)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
