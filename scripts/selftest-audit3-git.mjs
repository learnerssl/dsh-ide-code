#!/usr/bin/env node
/**
 * audit3 git 修复回归：git.show / git.fileVersion 区分缺路径与执行错误，
 * git.undoLastCommit 仅在确认单提交、attached、HEAD 未变且失败来自 HEAD~1 不存在时删引用。
 * 用 router + git/gitSpawn 调用桩驱动真实 handler，不运行真实 git。
 * 用法：node scripts/selftest-audit3-git.mjs
 */
import { readFileSync } from 'node:fs'

import { ApiError } from '../host/context.js'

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

const gitUrl = new URL('../host/git.js', import.meta.url)
const hostDir = new URL('../host/', gitUrl)
const gitOpen = 'async function git(root, args, timeout = 30_000, signal) {'
const spawnOpen = 'function gitSpawn(root, args, input, timeout = 30_000, signal) {'
let source = readFileSync(gitUrl, 'utf8')
if (!source.includes(gitOpen) || !source.includes(spawnOpen)) {
  throw new Error('host/git.js 的 git/gitSpawn 函数签名已变化，桩无法注入')
}
source = source.replace(/from '\.\/([^']+)'/gu, (_, spec) => `from '${new URL(spec, hostDir).href}'`)
source = source.replace(gitOpen, `${gitOpen}\n  return await globalThis.__selftestGit(...arguments);`)
source = source.replace(spawnOpen, `${spawnOpen}\n  return globalThis.__selftestGitSpawn(...arguments);`)

const calls = []
let handler = null
globalThis.__selftestGit = async (root, args) => {
  const key = args.join(' ')
  if (key === 'rev-parse --show-toplevel') return root
  calls.push(key)
  return await handler('git', args)
}
globalThis.__selftestGitSpawn = async (root, args) => {
  const key = args.join(' ')
  calls.push(key)
  return await handler('gitSpawn', args)
}

const { register } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
const root = '/fake/repo'
const router = { methods: new Map(), method(name, fn) { this.methods.set(name, fn) } }
register(router, { projects: { ensure: async (r) => ({ root: r, isGit: true }) } })

const apiError = (message) => new ApiError('git-failed', message, 400)

async function call(name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  calls.length = 0
  try {
    return { value: await fn({ root, ...body }, {}), error: null }
  } catch (error) {
    return { value: null, error }
  }
}

async function withResponse(response, fn) {
  handler = () => response
  return await fn()
}

/* ── 1. git.show / git.fileVersion 只把缺路径/缺版本当 missing ── */
const fatalCases = [
  ['超时', 'git 操作超时，请重试'],
  ['32MB 上限', 'git 输出超过 33554432 字节'],
  ['传输错误', "fatal: unable to access 'https://example.com/repo.git/': Could not resolve host"],
  ['取消', 'git 操作已取消'],
  ['非 git 仓库', 'fatal: not a git repository (or any of the parent directories): .git'],
  ['对象损坏', 'fatal: unable to read tree abcdef'],
]
const showCases = [
  ['HEAD 缺路径', { path: 'a.txt', rev: 'head' }, "fatal: path 'a.txt' does not exist in 'HEAD'"],
  ['index 缺路径', { path: 'a.txt' }, "fatal: path 'a.txt' does not exist in 'index'"],
  ['index 未跟踪文件', { path: 'a.txt' }, "fatal: path 'a.txt' exists on disk, but not in 'index'"],
  ['HEAD 缺版本/路径', { path: 'a.txt', rev: 'head' }, "fatal: ambiguous argument 'HEAD:a.txt': unknown revision or path not in the working tree."],
  ['invalid object name', { path: 'a.txt', rev: 'head' }, "fatal: invalid object name 'HEAD:a.txt'."],
  ['bad revision', { path: 'a.txt', rev: 'head' }, "fatal: bad revision 'HEAD:a.txt'"],
]
const fileVersionCases = [
  ['缺路径', { path: 'a.txt', hash: 'abcdef' }, "fatal: path 'a.txt' does not exist in 'abcdef'"],
  ['缺版本/路径', { path: 'a.txt', hash: 'abcdef' }, "fatal: ambiguous argument 'abcdef:a.txt': unknown revision or path not in the working tree."],
  ['invalid object name', { path: 'a.txt', hash: 'abcdef' }, "fatal: invalid object name 'abcdef:a.txt'."],
  ['bad revision', { path: 'a.txt', hash: 'abcdef' }, "fatal: bad revision 'abcdef:a.txt'"],
  ['父提交不存在', { path: 'a.txt', hash: 'abcdef', parent: true }, "fatal: invalid object name 'abcdef^:a.txt'."],
]

for (const [name, body] of [
  ['git.show', { path: 'a.txt', rev: 'head' }],
  ['git.fileVersion', { path: 'a.txt', hash: 'abcdef' }],
]) {
  console.log(`${name} missing vs fatal`)
  for (const [label, message] of fatalCases) {
    const result = await withResponse(Promise.reject(apiError(message)), () => call(name, body))
    check(`${name} ${label} -> 原样抛出`, result.error instanceof ApiError && result.error.message === message, JSON.stringify({ code: result.error?.code, message: result.error?.message, value: result.value }))
  }
  const ok = await withResponse(Buffer.from('hello\n'), () => call(name, body))
  check(`${name} 正常内容不受影响`, ok.error === null && ok.value?.missing === false && ok.value?.text === 'hello\n', JSON.stringify({ code: ok.error?.code, message: ok.error?.message, value: ok.value }))
}
for (const [label, body, message] of showCases) {
  const result = await withResponse(Promise.reject(apiError(message)), () => call('git.show', body))
  check(`git.show ${label} -> missing:true`, result.error === null && result.value?.missing === true && result.value?.text === '', JSON.stringify({ code: result.error?.code, message: result.error?.message, value: result.value }))
}
for (const [label, body, message] of fileVersionCases) {
  const result = await withResponse(Promise.reject(apiError(message)), () => call('git.fileVersion', body))
  check(`git.fileVersion ${label} -> missing:true`, result.error === null && result.value?.missing === true && result.value?.text === '', JSON.stringify({ code: result.error?.code, message: result.error?.message, value: result.value }))
}

/* ── 2. git.undoLastCommit 删引用条件 ── */
console.log('git.undoLastCommit update-ref -d HEAD')
const NO_PARENT = apiError("fatal: ambiguous argument 'HEAD~1': unknown revision or path not in the working tree.")
const LOCK_ERROR = apiError("fatal: Unable to create '/fake/repo/.git/index.lock': File exists.")
const baseResponses = () => ({
  'rev-parse HEAD': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
  'symbolic-ref -q HEAD': 'refs/heads/main\n',
  'rev-parse --verify HEAD~1': NO_PARENT,
  'rev-list --count HEAD': '1\n',
  'update-ref -d HEAD': '',
})

async function undoScenario(overrides = {}) {
  const responses = { ...baseResponses(), ...overrides }
  handler = (_kind, args) => {
    const key = args.join(' ')
    if (!(key in responses)) throw new Error(`unexpected git command: ${key}`)
    const value = responses[key]
    if (Array.isArray(value)) {
      if (value.length === 0) throw new Error(`unexpected git command (exhausted): ${key}`)
      return value.shift()
    }
    if (value instanceof Error) throw value
    return value
  }
  return await call('git.undoLastCommit')
}

const noDelete = (result) => result.error !== null && !calls.includes('update-ref -d HEAD')

const lockFailure = await undoScenario({ 'reset --soft HEAD~1': LOCK_ERROR })
check('非 HEAD~1 错误（锁冲突）重抛原错误且不删引用', noDelete(lockFailure) && lockFailure.error.message === LOCK_ERROR.message, JSON.stringify({ code: lockFailure.error?.code, message: lockFailure.error?.message, calls }))

const timeoutFailure = await undoScenario({ 'reset --soft HEAD~1': apiError('git 操作超时，请重试'), 'rev-parse --verify HEAD~1': apiError('git 操作超时，请重试') })
check('超时（连探查 HEAD~1 也超时）重抛原错误且不删引用', noDelete(timeoutFailure) && timeoutFailure.error.message === 'git 操作超时，请重试', JSON.stringify({ code: timeoutFailure.error?.code, message: timeoutFailure.error?.message, calls }))

const raceFailure = await undoScenario({
  'reset --soft HEAD~1': NO_PARENT,
  'rev-parse HEAD': ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n'],
})
check('HEAD 在失败期间变化时不删引用并重抛原错误', noDelete(raceFailure) && raceFailure.error.message === NO_PARENT.message, JSON.stringify({ code: raceFailure.error?.code, message: raceFailure.error?.message, calls }))

const branchRace = await undoScenario({
  'reset --soft HEAD~1': NO_PARENT,
  'symbolic-ref -q HEAD': ['refs/heads/main\n', 'refs/heads/other\n'],
})
check('HEAD 指向分支在失败期间变化时不删引用', noDelete(branchRace) && branchRace.error.message === NO_PARENT.message, JSON.stringify({ code: branchRace.error?.code, message: branchRace.error?.message, calls }))

const detached = await undoScenario({ 'reset --soft HEAD~1': NO_PARENT, 'symbolic-ref -q HEAD': apiError('fatal: ref HEAD is not a symbolic ref') })
check('detached HEAD 不删引用并重抛原错误', noDelete(detached) && detached.error.message === NO_PARENT.message, JSON.stringify({ code: detached.error?.code, message: detached.error?.message, calls }))

const multiCommit = await undoScenario({ 'reset --soft HEAD~1': LOCK_ERROR, 'rev-parse --verify HEAD~1': 'cccccccccccccccccccccccccccccccccccccccc\n', 'rev-list --count HEAD': '2\n' })
check('多提交仓库重抛原错误且不删引用', noDelete(multiCommit) && multiCommit.error.message === LOCK_ERROR.message, JSON.stringify({ code: multiCommit.error?.code, message: multiCommit.error?.message, calls }))

const singleCommit = await undoScenario({ 'reset --soft HEAD~1': NO_PARENT })
check('单提交 attached HEAD 且 HEAD 未变时正常删引用', singleCommit.error === null && singleCommit.value?.ok === true && calls.includes('update-ref -d HEAD'), JSON.stringify({ code: singleCommit.error?.code, message: singleCommit.error?.message, calls }))

const updateRefFails = await undoScenario({ 'reset --soft HEAD~1': NO_PARENT, 'update-ref -d HEAD': apiError('fatal: cannot lock ref') })
check('update-ref 失败时仍重抛原始 reset 错误', updateRefFails.error instanceof ApiError && updateRefFails.error.message === NO_PARENT.message && calls.includes('update-ref -d HEAD'), JSON.stringify({ code: updateRefFails.error?.code, message: updateRefFails.error?.message, calls }))

const resetOk = await undoScenario({ 'reset --soft HEAD~1': '' })
check('reset 成功时不删引用', resetOk.error === null && resetOk.value?.ok === true && !calls.includes('update-ref -d HEAD'), JSON.stringify({ code: resetOk.error?.code, message: resetOk.error?.message, calls }))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
