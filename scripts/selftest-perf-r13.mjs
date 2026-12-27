#!/usr/bin/env node
/**
 * 第十三轮性能精简等价性回归（4 项严格等价改动）。
 * 用法：node scripts/selftest-perf-r13.mjs
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const sandbox = mkdtempSync(join(tmpdir(), 'ide-perf-r13-'))
try {
  /* 1. code.resolvePath：hint 预筛后精确/后缀/基名匹配与排序不变，不存在返回空 */
  const { register: registerFs } = await import('../host/fs.js')
  const { ProjectRegistry } = await import('../host/context.js')
  const router = { methods: new Map(), assets: [], disposers: [], method(n, fn) { this.methods.set(n, fn) }, asset(prefix, resolver) { this.assets.push({ prefix, resolver }) }, onDispose(fn) { this.disposers.push(fn) } }
  const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry() }
  registerFs(router, env)
  const root = join(sandbox, 'proj')
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  mkdirSync(join(root, 'other'), { recursive: true })
  writeFileSync(join(root, 'src', 'deep', 'target.ts'), 'export const x = 1')
  writeFileSync(join(root, 'other', 'target.ts'), 'export const y = 2')
  writeFileSync(join(root, 'exact.ts'), 'export const z = 3')
  await env.projects.open(root)
  const resolveHint = (path, activePath = '') => router.methods.get('code.resolvePath')({ root, path, activePath }, {})
  const exact = await resolveHint('exact.ts')
  const suffix = await resolveHint('deep/target.ts')
  const base = await resolveHint('target.ts', 'src/deep/caller.ts')
  const missing = await resolveHint('no-such-file.ts')
  check('code.resolvePath 精确匹配', exact.path === 'exact.ts', JSON.stringify(exact))
  check('code.resolvePath 后缀匹配', suffix.path === 'src/deep/target.ts', JSON.stringify(suffix))
  check('code.resolvePath 基名匹配且 activeDir 优先', base.path === 'src/deep/target.ts' && base.matches.includes('other/target.ts'), JSON.stringify(base))
  check('code.resolvePath 不存在返回空', missing.path === null && missing.matches.length === 0, JSON.stringify(missing))
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

/* 2. resolveExecutable 目录表缓存：同 env 复用、env 变化立即失效 */
{
  const { resolveExecutable } = await import('../host/process-utils.js')
  const bin = mkdtempSync(join(tmpdir(), 'ide-perf-r13-bin-'))
  const tool = join(bin, 'ide-perf-tool')
  writeFileSync(tool, '#!/bin/sh\nexit 0\n')
  chmodSync(tool, 0o755)
  const env = { ...process.env, PATH: bin }
  try {
    const first = resolveExecutable('ide-perf-tool', '', { env })
    const second = resolveExecutable('ide-perf-tool', '', { env })
    const changed = resolveExecutable('ide-perf-tool', '', { env: { ...process.env, PATH: '/usr/bin' } })
    check('resolveExecutable 缓存命中与 PATH 变更失效一致', first === tool && second === tool && changed === '', `${first}/${second}/${changed}`)
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
}

/* 3. 静态守卫：git realRoot 提到循环外、App 行数单次数 \n */
{
  const gitSrc = read('host/git.js')
  const discard = gitSrc.slice(gitSrc.indexOf("router.method('git.discard'"), gitSrc.indexOf("router.method('git.undoLastCommit'"))
  const clean = gitSrc.slice(gitSrc.indexOf("router.method('git.discardAll'"), gitSrc.indexOf("router.method('git.diff'"))
  check('git.discard / git.clean 的 realRoot 各解析一次且在循环外',
    (discard.match(/const realRoot = await realpath\(ctx\.apiBase\)/g) ?? []).length === 1
    && discard.indexOf('const realRoot =') < discard.indexOf('for (const { gitPath, path } of requested)')
    && (clean.match(/const realRoot = await realpath\(ctx\.apiBase\)/g) ?? []).length === 1
    && clean.indexOf('const realRoot =') < clean.indexOf('for (const gitPath of untracked)'))
  const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
  check('App 行号用 useMemo 单次数换行而非 split',
    !/String\(activeTab\.content \?\? ''\)\.split\('\\n'\)/.test(appSrc)
    && /content\.charCodeAt\(i\) === 10/.test(appSrc)
    && /\[activeTab\?\.content, activeTab\?\.kind\]/.test(appSrc))
  const codeSrc = read('host/code.js')
  check('code.resolvePath 预筛保留原 pool 优先级',
    /hintMatches\(candidate\)/.test(codeSrc)
    && /candidates\.filter\(\(candidate\) => candidate === hint\)/.test(codeSrc))
}

console.log(`r13 result: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
