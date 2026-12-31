#!/usr/bin/env node
/**
 * host/git.js 审计修复回归：push 远端优先级、stage/unstage 整批路径校验、
 * HOME/.dsh 软链下的受管 worktree、checkout 拒绝 @{-1} 简写。
 * 用法：node scripts/selftest-git-audit-fixes.mjs
 */
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { ProjectRegistry } from '../host/context.js'
import * as git from '../host/git.js'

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

function makeRouter() {
  return { methods: new Map(), method(name, fn) { this.methods.set(name, fn) } }
}

async function call(router, name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}

async function caught(promise) {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}

async function tryCall(promise) {
  try {
    return { value: await promise, error: null }
  } catch (error) {
    return { value: null, error }
  }
}

function runGit(cwd, args, options = {}) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', ...options }).trim()
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: dir })
  runGit(dir, ['config', 'user.email', 'selftest@example.com'])
  runGit(dir, ['config', 'user.name', 'ide selftest'])
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  runGit(dir, ['add', 'README.md'])
  runGit(dir, ['commit', '-q', '-m', 'init'])
  return runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-git-audit-')))
const oldHome = process.env.HOME
const oldUserProfile = process.env.USERPROFILE

try {
  const projects = new ProjectRegistry()
  const router = makeRouter()
  /* AI 回合进行中时，改工作树的 Git 操作必须被拒绝（见 host/git.js assertNoActiveTurn）。 */
  const turnsState = { active: false }
  const env = { projects, turns: { hasActiveTurn: async () => turnsState.active } }
  git.register(router, env)

  /* ── 1. 无上游时 push 远端优先级：pushRemote > remote.pushDefault > branch.remote > origin ── */
  console.log('git.push push-remote priority')
  const pushCases = [
    ['pushRemote', 'other', [['branch.main.pushRemote', 'other'], ['remote.pushDefault', 'backup'], ['branch.main.remote', 'origin']]],
    ['pushDefault', 'other', [['branch.main.pushRemote', ''], ['remote.pushDefault', 'other'], ['branch.main.remote', 'origin']]],
    ['branch.remote', 'other', [['branch.main.remote', 'other']]],
    ['origin-default', 'origin', []],
  ]
  for (const [label, expected, configs] of pushCases) {
    const root = join(temp, `push-${label}`)
    const branch = initRepo(root)
    const remotes = ['backup', 'origin', 'other']
    for (const remote of remotes) {
      const bare = join(temp, `push-${label}-${remote}.git`)
      execFileSync('git', ['init', '--bare', '-q', bare])
      runGit(root, ['remote', 'add', remote, bare])
    }
    for (const [key, value] of configs) {
      runGit(root, ['config', key.replace('branch.main.', `branch.${branch}.`), value])
    }
    await projects.open(root)
    const pushed = await tryCall(call(router, 'git.push', { root }))
    const hasRef = (remote) => {
      const bare = join(temp, `push-${label}-${remote}.git`)
      try {
        execFileSync('git', ['-C', bare, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    }
    const pushedTo = remotes.filter(hasRef)
    const upstream = runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
    check(`push ${label} -> ${expected}`, pushed.error === null && pushedTo.length === 1 && pushedTo[0] === expected && upstream === `${expected}/${branch}`, JSON.stringify({ pushed: pushed.error?.message, pushedTo, upstream }))
  }

  /* ── 2. stage/unstage 先完整校验，混合或单个非法路径整批拒绝 ── */
  console.log('git.stage / git.unstage invalid path')
  const stageRoot = join(temp, 'stage-repo')
  initRepo(stageRoot)
  await projects.open(stageRoot)
  writeFileSync(join(stageRoot, 'a.txt'), 'a\n')
  writeFileSync(join(stageRoot, 'b.txt'), 'b\n')
  runGit(stageRoot, ['add', 'a.txt', 'b.txt'])
  runGit(stageRoot, ['commit', '-q', '-m', 'files'])
  writeFileSync(join(stageRoot, 'a.txt'), 'a changed\n')
  writeFileSync(join(stageRoot, 'b.txt'), 'b changed\n')

  const stagedNames = () => runGit(stageRoot, ['diff', '--cached', '--name-only'])
  const mixedStage = await caught(call(router, 'git.stage', { root: stageRoot, paths: ['a.txt', '../escape.txt'] }))
  check('stage mixed valid+invalid rejects whole batch without staging', mixedStage?.code === 'invalid-argument' && mixedStage.message === '参数无效：path' && stagedNames() === '', JSON.stringify({ code: mixedStage?.code, message: mixedStage?.message, staged: stagedNames() }))
  const singleStage = await caught(call(router, 'git.stage', { root: stageRoot, paths: ['../escape.txt'] }))
  check('stage single invalid path rejected', singleStage?.code === 'invalid-argument' && singleStage.message === '参数无效：path' && stagedNames() === '', JSON.stringify({ code: singleStage?.code, message: singleStage?.message }))
  const emptyStage = await caught(call(router, 'git.stage', { root: stageRoot, paths: [] }))
  const missingStage = await caught(call(router, 'git.stage', { root: stageRoot }))
  check('stage empty/non-array still reports paths is required', emptyStage?.message === 'paths is required' && missingStage?.message === 'paths is required', JSON.stringify({ empty: emptyStage?.message, missing: missingStage?.message }))

  runGit(stageRoot, ['add', 'a.txt', 'b.txt'])
  check('stage valid paths still works', stagedNames().split('\n').sort().join(',') === 'a.txt,b.txt', stagedNames())
  const mixedUnstage = await caught(call(router, 'git.unstage', { root: stageRoot, paths: ['a.txt', '../escape.txt'] }))
  check('unstage mixed valid+invalid rejects whole batch without unstaging', mixedUnstage?.code === 'invalid-argument' && mixedUnstage.message === '参数无效：path' && stagedNames().split('\n').sort().join(',') === 'a.txt,b.txt', JSON.stringify({ code: mixedUnstage?.code, message: mixedUnstage?.message, staged: stagedNames() }))
  const singleUnstage = await caught(call(router, 'git.unstage', { root: stageRoot, paths: ['../escape.txt'] }))
  check('unstage single invalid path rejected', singleUnstage?.code === 'invalid-argument' && singleUnstage.message === '参数无效：path' && stagedNames().split('\n').sort().join(',') === 'a.txt,b.txt', JSON.stringify({ code: singleUnstage?.code, message: singleUnstage?.message }))
  const emptyUnstage = await caught(call(router, 'git.unstage', { root: stageRoot, paths: [] }))
  check('unstage empty array still reports paths is required', emptyUnstage?.message === 'paths is required', emptyUnstage?.message)
  await call(router, 'git.unstage', { root: stageRoot, paths: ['a.txt'] })
  check('unstage valid path still works', stagedNames() === 'b.txt', stagedNames())

  /* ── 3. HOME/.dsh 为软链/junction 时受管 worktree 仍可识别、合回、删除 ── */
  console.log('worktree with symlinked HOME/.dsh')
  const fakeHome = join(temp, 'home')
  const realDsh = join(temp, 'real-dsh')
  mkdirSync(fakeHome)
  mkdirSync(realDsh)
  symlinkSync(realDsh, join(fakeHome, '.dsh'), process.platform === 'win32' ? 'junction' : 'dir')
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  const wtRepo = join(temp, 'worktree-repo')
  initRepo(wtRepo)
  await projects.open(wtRepo)
  const created = await call(router, 'git.worktreeCreate', { root: wtRepo })
  const createdPath = resolve(created.path)
  const listedAfterCreate = await call(router, 'git.worktrees', { root: wtRepo })
  const managedRecord = listedAfterCreate.worktrees.find((item) => item.managed === true && item.branch === created.branch)
  check('worktree created under symlinked .dsh is listed as managed', created.ok === true && existsSync(createdPath) && managedRecord !== undefined, JSON.stringify(listedAfterCreate.worktrees))

  writeFileSync(join(createdPath, 'linked.txt'), 'via symlink home\n')
  runGit(createdPath, ['add', 'linked.txt'])
  runGit(createdPath, ['commit', '-q', '-m', 'linked change'])
  const merged = await tryCall(call(router, 'git.worktreeMerge', { root: wtRepo, path: createdPath }))
  check('worktree merge works under symlinked .dsh', merged.error === null && merged.value?.merged === true && existsSync(join(wtRepo, 'linked.txt')), merged.error?.message ?? JSON.stringify(merged.value))
  const removed = await tryCall(call(router, 'git.worktreeRemove', { root: wtRepo, path: createdPath }))
  check('worktree remove works under symlinked .dsh', removed.error === null && removed.value?.ok === true && !existsSync(createdPath), removed.error?.message ?? JSON.stringify(removed.value))

  /* ── 4. checkout 拒绝 @{-1} 简写，正常分支切换不受影响 ── */
  console.log('git.checkout shorthand rejection')
  const coRoot = join(temp, 'checkout-repo')
  const coBranch = initRepo(coRoot)
  await projects.open(coRoot)
  runGit(coRoot, ['checkout', '-q', '-b', 'side'])
  runGit(coRoot, ['checkout', '-q', coBranch])
  /* 当前在 coBranch，@{-1} 指向 side；再切到 side 让 @{-1} 指向 coBranch */
  runGit(coRoot, ['checkout', '-q', 'side'])
  const shorthand = await caught(call(router, 'git.checkout', { root: coRoot, branch: '@{-1}' }))
  const headAfter = runGit(coRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
  check('checkout rejects @{-1} shorthand and stays on current branch', shorthand !== null && ['branch-invalid', 'branch-missing'].includes(shorthand.code) && headAfter === 'side', JSON.stringify({ code: shorthand?.code, message: shorthand?.message, headAfter }))
  const normal = await tryCall(call(router, 'git.checkout', { root: coRoot, branch: coBranch }))
  check('checkout normal branch still works', normal.error === null && normal.value?.ok === true && normal.value?.branch === coBranch && runGit(coRoot, ['rev-parse', '--abbrev-ref', 'HEAD']) === coBranch, normal.error?.message ?? JSON.stringify(normal.value))

  /* ── 5. git.fileVersion 非 UTF-8 版本不返回乱码 ── */
  console.log('git.fileVersion non-UTF8')
  const fvRoot = join(temp, 'file-version-repo')
  initRepo(fvRoot)
  await projects.open(fvRoot)
  writeFileSync(join(fvRoot, 'gbk.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]))
  runGit(fvRoot, ['add', 'gbk.txt'])
  runGit(fvRoot, ['commit', '-q', '-m', 'gbk'])
  const fvHash = runGit(fvRoot, ['rev-parse', 'HEAD'])
  const fv = await call(router, 'git.fileVersion', { root: fvRoot, hash: fvHash, path: 'gbk.txt' })
  check('git.fileVersion 非 UTF-8 内容返回 notUtf8 且不给乱码', fv.notUtf8 === true && fv.text === '' && fv.binary !== true, JSON.stringify(fv))

  /* ── 6. amend 只重写 HEAD：message 为空沿用原信息，新 message 替换，提交数不变 ── */
  console.log('git.amendCommit rewrites HEAD only')
  const amendRoot = join(temp, 'amend-repo')
  initRepo(amendRoot)
  await projects.open(amendRoot)
  writeFileSync(join(amendRoot, 'b.txt'), 'b\n')
  runGit(amendRoot, ['add', 'b.txt'])
  const amendCount = runGit(amendRoot, ['rev-list', '--count', 'HEAD'])
  const amend1 = await tryCall(call(router, 'git.amendCommit', { root: amendRoot, message: 'revised subject' }))
  const subject1 = runGit(amendRoot, ['log', '-1', '--format=%s'])
  const files1 = runGit(amendRoot, ['show', '--name-only', '--format=', 'HEAD'])
  check('amend 改写 HEAD 提交信息并保持提交数', amend1.error === null && subject1 === 'revised subject' && runGit(amendRoot, ['rev-list', '--count', 'HEAD']) === amendCount && files1.split('\n').includes('b.txt'), amend1.error?.message ?? JSON.stringify({ subject1, files1 }))

  writeFileSync(join(amendRoot, 'c.txt'), 'c\n')
  runGit(amendRoot, ['add', 'c.txt'])
  const amend2 = await tryCall(call(router, 'git.amendCommit', { root: amendRoot, message: '' }))
  const subject2 = runGit(amendRoot, ['log', '-1', '--format=%s'])
  const files2 = runGit(amendRoot, ['show', '--name-only', '--format=', 'HEAD'])
  check('amend 空 message 沿用原信息且带上新暂存', amend2.error === null && subject2 === 'revised subject' && files2.split('\n').includes('c.txt') && runGit(amendRoot, ['rev-list', '--count', 'HEAD']) === amendCount, amend2.error?.message ?? JSON.stringify({ subject2, files2 }))

  const noHeadRoot = join(temp, 'amend-no-head')
  mkdirSync(noHeadRoot, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: noHeadRoot })
  await projects.open(noHeadRoot)
  const amend3 = await caught(call(router, 'git.amendCommit', { root: noHeadRoot, message: 'x' }))
  check('无 HEAD 时 amend 返回 no-commit', amend3 !== null && amend3.code === 'no-commit', amend3?.message)

  /* ── 7. abort signal 触发时杀掉 git 子进程树（git() / gitSpawn()） ── */
  console.log('git abort signal kills process tree')
  const gitSource = readFileSync(new URL('../host/git.js', import.meta.url), 'utf8')
  function extractSource(marker) {
    const start = gitSource.indexOf(marker)
    if (start < 0) throw new Error(`missing source: ${marker}`)
    let depth = 0
    for (let i = start; i < gitSource.length; i += 1) {
      const ch = gitSource[i]
      if (ch === '{') depth += 1
      else if (ch === '}' && --depth === 0) return gitSource.slice(start, i + 1)
    }
    throw new Error(`unterminated source: ${marker}`)
  }
  function extractHandler(marker) {
    const start = gitSource.indexOf(marker)
    if (start < 0) return ''
    /* 从 `=>` 后的函数体大括号开始数，跳过 `(body, context = {})` 里的默认参数 {}。 */
    const brace = gitSource.indexOf('{', gitSource.indexOf('=>', start))
    let depth = 0
    for (let i = brace; i < gitSource.length; i += 1) {
      const ch = gitSource[i]
      if (ch === '{') depth += 1
      else if (ch === '}' && --depth === 0) return gitSource.slice(start, i + 1)
    }
    return ''
  }
  function makeHelpers(killSpy) {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = new EventEmitter()
    child.stdin.end = () => {}
    child.pid = 424242
    child.kill = () => {}
    class FakeApiError extends Error {
      constructor(code, message, status) { super(message); this.code = code; this.status = status }
    }
    /* 用真实 host/git.js 的函数源码 + 注入的假 spawn/killProcessTree 驱动，不依赖文本匹配。 */
    const factory = new Function(
      'spawn', 'gitEnv', 'MAX_BUFFER', 'ApiError', 'killProcessTree', 'process',
      `return { git: ${extractSource('async function git(')}, gitSpawn: ${extractSource('function gitSpawn(')} }`,
    )
    const helpers = factory(
      () => child,
      () => ({}),
      32 * 1024 * 1024,
      FakeApiError,
      (target) => { killSpy.push(target) },
      { platform: 'linux' },
    )
    return { child, ...helpers }
  }
  const killA = []
  const { child: childA, git: gitA } = makeHelpers(killA)
  const ctrlA = new AbortController()
  const pendingA = gitA('/repo', ['fetch'], 60_000, ctrlA.signal)
  const caughtA = caught(pendingA)
  check('git() 未 abort 时不动进程树', killA.length === 0, `kills=${killA.length}`)
  ctrlA.abort()
  await new Promise((r) => setTimeout(r, 10))
  check('git() abort 时杀掉整棵进程树', killA.length === 1 && killA[0] === childA, `kills=${killA.length}`)
  childA.emit('close', 0)
  await caughtA

  const killB = []
  const { child: childB, gitSpawn: gitSpawnB } = makeHelpers(killB)
  const ctrlB = new AbortController()
  const pendingB = gitSpawnB('/repo', ['apply'], Buffer.alloc(0), 30_000, ctrlB.signal)
  const caughtB = caught(pendingB)
  check('gitSpawn() 未 abort 时不动进程树', killB.length === 0, `kills=${killB.length}`)
  ctrlB.abort()
  await new Promise((r) => setTimeout(r, 10))
  check('gitSpawn() abort 时杀掉整棵进程树', killB.length === 1 && killB[0] === childB, `kills=${killB.length}`)
  childB.emit('close', 0)
  await caughtB

  for (const name of ['git.fetch', 'git.push', 'git.pull']) {
    const handler = extractHandler(`router.method('${name}'`)
    check(`${name} 把 context.signal 传给 git()`, handler.includes('context.signal'), 'handler 未引用 context.signal')
  }

  /* ── 8. 审计修复：冲突标记提交拦截、status Y 列、暂存删除 diff、内嵌仓库目录 ── */
  console.log('git.commit conflict marker guard')
  const conflictRoot = join(temp, 'conflict-repo')
  const conflictBranch = initRepo(conflictRoot)
  await projects.open(conflictRoot)
  writeFileSync(join(conflictRoot, 's.txt'), 'base\n')
  runGit(conflictRoot, ['add', 's.txt'])
  runGit(conflictRoot, ['commit', '-q', '-m', 'base'])
  runGit(conflictRoot, ['checkout', '-q', '-b', 'side'])
  writeFileSync(join(conflictRoot, 's.txt'), 'side\n')
  runGit(conflictRoot, ['commit', '-q', '-am', 'side'])
  runGit(conflictRoot, ['checkout', '-q', conflictBranch])
  writeFileSync(join(conflictRoot, 's.txt'), 'main\n')
  runGit(conflictRoot, ['commit', '-q', '-am', 'main'])
  try {
    execFileSync('git', ['-C', conflictRoot, 'merge', 'side'], { stdio: 'ignore' })
  } catch {
    /* 预期冲突：两个分支改同一行 */
  }
  /* 模拟客户端把仍有冲突标记的文件直接暂存：git add 会清掉 unmerged 状态，只能由 commit 兜底 */
  runGit(conflictRoot, ['add', 's.txt'])
  const conflictHeadBefore = runGit(conflictRoot, ['rev-parse', 'HEAD'])
  const blockedCommit = await caught(call(router, 'git.commit', { root: conflictRoot, message: 'merge side' }))
  check(
    'commit 拒绝暂存区冲突标记（409）且 HEAD 未动',
    blockedCommit?.code === 'unresolved-conflicts' && blockedCommit.status === 409 && runGit(conflictRoot, ['rev-parse', 'HEAD']) === conflictHeadBefore,
    JSON.stringify({ code: blockedCommit?.code, status: blockedCommit?.status, message: blockedCommit?.message }),
  )
  writeFileSync(join(conflictRoot, 's.txt'), 'merged\n')
  runGit(conflictRoot, ['add', 's.txt'])
  const resolvedCommit = await tryCall(call(router, 'git.commit', { root: conflictRoot, message: 'merge side' }))
  check(
    '解决冲突后 commit 正常完成',
    resolvedCommit.error === null && runGit(conflictRoot, ['log', '-1', '--format=%s']) === 'merge side',
    resolvedCommit.error?.message ?? JSON.stringify(resolvedCommit.value),
  )

  const amendMarkerRoot = join(temp, 'amend-marker-repo')
  initRepo(amendMarkerRoot)
  await projects.open(amendMarkerRoot)
  writeFileSync(join(amendMarkerRoot, 'x.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> side\n')
  runGit(amendMarkerRoot, ['add', 'x.txt'])
  const blockedAmend = await caught(call(router, 'git.amendCommit', { root: amendMarkerRoot, message: '' }))
  check(
    'amend 拒绝暂存区冲突标记（409）',
    blockedAmend?.code === 'unresolved-conflicts' && blockedAmend.status === 409,
    JSON.stringify({ code: blockedAmend?.code, status: blockedAmend?.status }),
  )

  const normalTextRoot = join(temp, 'normal-text-repo')
  initRepo(normalTextRoot)
  await projects.open(normalTextRoot)
  writeFileSync(join(normalTextRoot, 'notes.md'), 'title\n=======\nplain line\n')
  runGit(normalTextRoot, ['add', 'notes.md'])
  const normalTextCommit = await tryCall(call(router, 'git.commit', { root: normalTextRoot, message: 'docs' }))
  check('普通文本含单行 ======= 不被误拦', normalTextCommit.error === null && normalTextCommit.value?.ok === true, normalTextCommit.error?.message)

  console.log('git.status worktree (Y) column')
  const yRoot = join(temp, 'status-y-repo')
  initRepo(yRoot)
  await projects.open(yRoot)
  writeFileSync(join(yRoot, 'm.txt'), 'one\n')
  runGit(yRoot, ['add', 'm.txt'])
  runGit(yRoot, ['commit', '-q', '-m', 'm'])
  writeFileSync(join(yRoot, 'm.txt'), 'two\n')
  runGit(yRoot, ['add', 'm.txt'])
  writeFileSync(join(yRoot, 'm.txt'), 'three\n')
  writeFileSync(join(yRoot, 's2.txt'), 's2\n')
  runGit(yRoot, ['add', 's2.txt'])
  writeFileSync(join(yRoot, 'u.txt'), 'u\n')
  const yStatus = await call(router, 'git.status', { root: yRoot })
  const halfStaged = yStatus.changes.find((change) => change.path === 'm.txt')
  const stagedOnly = yStatus.changes.find((change) => change.path === 's2.txt')
  const untrackedEntry = yStatus.changes.find((change) => change.path === 'u.txt')
  check(
    '半暂存文件同时标记 staged/unstaged，并保留老字段',
    halfStaged?.staged === true && halfStaged?.unstaged === true && halfStaged?.worktreeStatus === 'M' && halfStaged?.status === 'M' && halfStaged?.untracked === false,
    JSON.stringify(halfStaged),
  )
  check(
    '仅暂存文件 unstaged=false',
    stagedOnly?.staged === true && stagedOnly?.unstaged === false && stagedOnly?.worktreeStatus === ' ',
    JSON.stringify(stagedOnly),
  )
  check(
    'untracked 文件不改动老分组语义，且 unstaged=false',
    untrackedEntry?.staged === false && untrackedEntry?.untracked === true && untrackedEntry?.unstaged === false,
    JSON.stringify(untrackedEntry),
  )

  console.log('git.show staged deletion')
  const delShowRoot = join(temp, 'show-deleted-repo')
  initRepo(delShowRoot)
  await projects.open(delShowRoot)
  writeFileSync(join(delShowRoot, 'gone.txt'), 'bye\n')
  runGit(delShowRoot, ['add', 'gone.txt'])
  runGit(delShowRoot, ['commit', '-q', '-m', 'gone'])
  runGit(delShowRoot, ['rm', '-q', 'gone.txt'])
  const goneShow = await tryCall(call(router, 'git.show', { root: delShowRoot, rev: 'index', path: 'gone.txt' }))
  check(
    '暂存删除的索引版本返回 missing 而不是 500',
    goneShow.error === null && goneShow.value?.missing === true && goneShow.value?.text === '',
    goneShow.error?.message ?? JSON.stringify(goneShow.value),
  )

  console.log('git.show 未跟踪 / fileVersion 父版本')
  const untrackedRoot = join(temp, 'untracked-show')
  initRepo(untrackedRoot)
  await projects.open(untrackedRoot)
  writeFileSync(join(untrackedRoot, 'z.txt'), 'z\n')
  const untrackedShow = await tryCall(call(router, 'git.show', { root: untrackedRoot, rev: 'index', path: 'z.txt' }))
  check(
    '未跟踪文件 rev=index 返回 missing（新版 git 措辞不带引号）',
    untrackedShow.error === null && untrackedShow.value?.missing === true && untrackedShow.value?.text === '',
    untrackedShow.error?.message ?? JSON.stringify(untrackedShow.value),
  )
  console.log('embedded repository directory')
  const outerRoot = join(temp, 'outer-repo')
  initRepo(outerRoot)
  await projects.open(outerRoot)
  const innerRoot = join(outerRoot, 'sub')
  initRepo(innerRoot)
  const outerStatus = await call(router, 'git.status', { root: outerRoot })
  const innerEntry = outerStatus.changes.find((change) => change.path === 'sub/')
  check('内嵌仓库以未跟踪目录项出现', innerEntry?.untracked === true, JSON.stringify(outerStatus.changes))
  const embeddedStage = await caught(call(router, 'git.stage', { root: outerRoot, paths: ['sub/'] }))
  check(
    'stage 内嵌仓库目录返回 409，不写 gitlink',
    embeddedStage?.code === 'embedded-repository' && embeddedStage.status === 409 && runGit(outerRoot, ['ls-files', '-s', '--', ':(literal)sub/']) === '' && existsSync(join(innerRoot, '.git')),
    JSON.stringify({ code: embeddedStage?.code, status: embeddedStage?.status }),
  )
  const embeddedDiscard = await caught(call(router, 'git.discard', { root: outerRoot, paths: ['sub/'] }))
  check(
    'discard 未跟踪目录返回 409，且目录未被移走',
    embeddedDiscard?.code === 'untracked-directory' && embeddedDiscard.status === 409 && existsSync(join(innerRoot, '.git')),
    JSON.stringify({ code: embeddedDiscard?.code, status: embeddedDiscard?.status }),
  )
  const allDiscard = await tryCall(call(router, 'git.discardAll', { root: outerRoot }))
  check(
    'discardAll 跳过未跟踪目录并上报 skipped',
    allDiscard.error === null && allDiscard.value?.skipped?.includes('sub/') === true && allDiscard.value?.removed?.length === 0 && existsSync(join(innerRoot, '.git')),
    allDiscard.error?.message ?? JSON.stringify(allDiscard.value),
  )

  console.log('staged deletion discard')
  const stagedRoot = join(temp, 'staged-delete')
  initRepo(stagedRoot)
  writeFileSync(join(stagedRoot, 'gone.txt'), 'keep me\n')
  runGit(stagedRoot, ['add', 'gone.txt'])
  runGit(stagedRoot, ['commit', '-q', '-m', 'add gone'])
  runGit(stagedRoot, ['rm', '-q', 'gone.txt'])
  await projects.open(stagedRoot)
  const stagedDiscard = await tryCall(call(router, 'git.discard', { root: stagedRoot, paths: ['gone.txt'] }))
  check(
    'discard 已暂存删除的文件恢复索引与工作区',
    stagedDiscard.error === null
      && existsSync(join(stagedRoot, 'gone.txt'))
      && readFileSync(join(stagedRoot, 'gone.txt'), 'utf8') === 'keep me\n'
      && runGit(stagedRoot, ['diff', '--cached', '--name-only']) === '',
    stagedDiscard.error?.message ?? JSON.stringify(stagedDiscard.value),
  )
/* ── AI 回合进行中拒绝改工作树的 Git 操作（切分支/拉取/暂存/合回/弹 stash） ── */
{
  const root = join(temp, 'turn-guard')
  const branch = initRepo(root)
  await projects.open(root)
  turnsState.active = true
  const blocked = await caught(call(router, 'git.checkout', { root, branch: 'no-such-branch' }, env))
  check('AI 回合进行中拒绝切换分支', blocked !== null && blocked.code === 'turn-active')
  const popped = await caught(call(router, 'git.stashPop', { root, ref: 'stash@{0}' }, env))
  check('AI 回合进行中拒绝弹出暂存', popped !== null && popped.code === 'turn-active')
  const pulled = await caught(call(router, 'git.pull', { root }, env))
  check('AI 回合进行中拒绝拉取', pulled !== null && pulled.code === 'turn-active', pulled?.message)
  const mergedBack = await caught(call(router, 'git.worktreeMerge', { root, path: join(temp, 'turn-guard-no-wt') }, env))
  check('AI 回合进行中拒绝合回隔离工作区', mergedBack !== null && mergedBack.code === 'turn-active', mergedBack?.message)
  writeFileSync(join(root, 'README.md'), 'dirty during turn\n')
  const stashed = await caught(call(router, 'git.stashPush', { root }, env))
  check('AI 回合进行中拒绝暂存改动', stashed !== null && stashed.code === 'turn-active', stashed?.message)
  turnsState.active = false
  const allowed = await caught(call(router, 'git.checkout', { root, branch }, env))
  check('无进行中回合时切分支不被互斥拦截', allowed === null || allowed.code !== 'turn-active')
  const stashedAfter = await caught(call(router, 'git.stashPush', { root }, env))
  check('无进行中回合时暂存改动正常执行', stashedAfter === null)
  const pullAfter = await caught(call(router, 'git.pull', { root }, env))
  check('无进行中回合时拉取只被上游校验拦截', pullAfter === null || (pullAfter.code !== 'turn-active' && pullAfter.status === 400), pullAfter?.code)
  const mergeAfter = await caught(call(router, 'git.worktreeMerge', { root, path: join(temp, 'turn-guard-no-wt') }, env))
  check('无进行中回合时合回只被隔离工作区校验拦截', mergeAfter === null || (mergeAfter.code !== 'turn-active' && mergeAfter.status === 400), mergeAfter?.code)

  /* 老 git 回落判据：switch 因索引锁等真实原因失败时，不能再用 checkout 把真实错误盖掉。
     PATH 垫片让 switch 失败、其余子命令委托真 git；错误文案由开关文件切换。 */
  const shimDir = join(temp, 'bin')
  mkdirSync(shimDir, { recursive: true })
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const shimMode = join(temp, 'switch-mode')
  const shim = join(shimDir, 'git')
  writeFileSync(shim, [
    '#!/bin/sh',
    'case " $* " in',
    '  *" switch "*)',
    `    mode=$(cat "${shimMode}" 2>/dev/null)`,
    '    if [ "$mode" = "unknown" ]; then',
    '      echo "git: \'switch\' is not a git command. See \'git --help\'." >&2',
    '    else',
    '      echo "fatal: Unable to create \'$PWD/.git/index.lock\': File exists." >&2',
    '    fi',
    '    exit 128',
    '  ;;',
    'esac',
    `exec "${realGit}" "$@"`,
  ].join('\n'), { mode: 0o755 })
  const oldPath = process.env.PATH
  process.env.PATH = `${shimDir}:${oldPath}`
  try {
    writeFileSync(shimMode, 'lock')
    const masked = await tryCall(call(router, 'git.createBranch', { root, name: 'switch-masked' }, env))
    check('createBranch 保留 switch 的真实失败原因', masked.error !== null && /index\.lock/u.test(String(masked.error.message)), masked.error?.message)
    check('createBranch 不因回落而偷偷建出分支', runGit(root, ['branch', '--list', 'switch-masked']).trim() === '')
    writeFileSync(shimMode, 'unknown')
    const fellBack = await tryCall(call(router, 'git.createBranch', { root, name: 'switch-fallback' }, env))

    check('老 git 没有 switch 子命令时回落 checkout 建分支', fellBack.error === null && runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() === 'switch-fallback', fellBack.error?.message)
  } finally {
    process.env.PATH = oldPath
  }
}

} finally {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = oldUserProfile
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
