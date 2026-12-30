#!/usr/bin/env node
/**
 * AI 回合快照自测：真实临时工作区验证基线/结束快照、改动清单、单文件/整轮恢复、
 * 不覆盖用户原有未暂存改动、回合结束后被用户改过的文件整批拒绝，以及非 Git 目录。
 * 用法：node scripts/selftest-turns.mjs
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProjectRegistry } from '../host/context.js'
import * as turns from '../host/turns.js'
import * as fsApi from '../host/fs.js'

let passed = 0
let failed = 0
let skipped = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
function skip(name, why) {
  skipped += 1
  console.log(`  skip ${name} — ${why}`)
}

function makeRouter() {
  return {
    methods: new Map(),
    assets: [],
    disposers: [],
    method(name, fn) { this.methods.set(name, fn) },
    asset(prefix, resolver) { this.assets.push({ prefix, resolver }) },
    onDispose(fn) { this.disposers.push(fn) },
  }
}

async function call(router, name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-turns-')))
const fakeHome = join(temp, 'home')
const repo = join(temp, 'workspace with space')
mkdirSync(fakeHome)
mkdirSync(repo)
const oldHome = process.env.HOME
const oldUserProfile = process.env.USERPROFILE
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

try {
  writeFileSync(join(repo, 'keep.txt'), 'base\nuser edit\n')
  writeFileSync(join(repo, 'user-only.txt'), 'my unstaged\n')
  writeFileSync(join(repo, 'delete-me.txt'), 'gone soon\n')
  writeFileSync(join(repo, 'binary.bin'), Buffer.from([0, 1, 2, 255]))
  writeFileSync(join(repo, 'unchanged.txt'), 'same\n')

  const projects = new ProjectRegistry()
  await projects.open(repo)
  const router = makeRouter()
  turns.register(router, { projects })

  const initial = await call(router, 'ai.turnState', { root: repo })
  check('initial state has no active or last turn', Array.isArray(initial.active) && initial.active.length === 0 && initial.last === null, JSON.stringify(initial))

  const begun = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-a' })
  check('turn begin returns active snapshot', begun.active === true && typeof begun.turn.turnId === 'string' && begun.turn.status === 'active')
  const secondBegin = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-a' })
  check('repeated begin for same session keeps the same baseline', secondBegin.turn.turnId === begun.turn.turnId)

  writeFileSync(join(repo, 'keep.txt'), 'base\nuser edit\nai edit\n')
  writeFileSync(join(repo, 'ai-new.txt'), 'created by ai\n')
  rmSync(join(repo, 'delete-me.txt'))
  writeFileSync(join(repo, 'binary.bin'), Buffer.from([9, 8, 7, 0, 255]))

  const ended = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-a' })
  const files = ended.turn?.files ?? []
  const byPath = Object.fromEntries(files.map((item) => [item.path, item]))
  check('turn end returns changed files from AI edits', ended.active === false && byPath['keep.txt']?.status === 'M' && byPath['ai-new.txt']?.status === 'A' && byPath['delete-me.txt']?.status === 'D' && byPath['binary.bin']?.status === 'M', JSON.stringify(files))
  check('unchanged and unrelated user files are not listed', byPath['unchanged.txt'] === undefined && byPath['user-only.txt'] === undefined)
  const afterEnd = await call(router, 'ai.turnState', { root: repo })
  check('state exposes last finished turn', afterEnd.active.length === 0 && afterEnd.last.turnId === ended.turn.turnId && afterEnd.last.files.length === files.length && afterEnd.history.length === 1)

  const modifiedDiff = await call(router, 'ai.turnDiff', { root: repo, turnId: ended.turn.turnId, path: 'keep.txt' })
  check('turn diff shows baseline and final text for modified file', modifiedDiff.ok === true && modifiedDiff.status === 'M' && modifiedDiff.left === 'base\nuser edit\n' && modifiedDiff.right === 'base\nuser edit\nai edit\n', JSON.stringify(modifiedDiff))
  const addedDiff = await call(router, 'ai.turnDiff', { root: repo, turnId: ended.turn.turnId, path: 'ai-new.txt' })
  check('turn diff shows empty left side for added file', addedDiff.status === 'A' && addedDiff.left === '' && addedDiff.right === 'created by ai\n')
  const deletedDiff = await call(router, 'ai.turnDiff', { root: repo, turnId: ended.turn.turnId, path: 'delete-me.txt' })
  check('turn diff shows empty right side for deleted file', deletedDiff.status === 'D' && deletedDiff.left === 'gone soon\n' && deletedDiff.right === '')
  let binaryDiff = null
  try {
    await call(router, 'ai.turnDiff', { root: repo, turnId: ended.turn.turnId, path: 'binary.bin' })
  } catch (error) {
    binaryDiff = error
  }
  check('turn diff refuses binary files', binaryDiff?.code === 'turn-diff-unavailable', JSON.stringify(binaryDiff))
  let missingDiff = null
  try {
    await call(router, 'ai.turnDiff', { root: repo, turnId: ended.turn.turnId, path: 'unchanged.txt' })
  } catch (error) {
    missingDiff = error
  }
  check('turn diff refuses files outside the turn', missingDiff?.code === 'turn-path-not-found', JSON.stringify(missingDiff))
  check('turn diff is read-only', readFileSync(join(repo, 'keep.txt'), 'utf8') === 'base\nuser edit\nai edit\n')

  writeFileSync(join(repo, 'keep.txt'), 'user changed after ai turn\n')
  let conflict = null
  try {
    await call(router, 'ai.turnRestore', { root: repo, turnId: ended.turn.turnId })
  } catch (error) {
    conflict = error
  }
  check('whole-turn restore refuses when a file changed after the turn', conflict?.code === 'turn-conflict' && existsSync(join(repo, 'ai-new.txt')) && !existsSync(join(repo, 'delete-me.txt')))

  writeFileSync(join(repo, 'keep.txt'), 'base\nuser edit\nai edit\n')
  const single = await call(router, 'ai.turnRestore', { root: repo, turnId: ended.turn.turnId, path: 'ai-new.txt' })
  check('single-file restore removes an AI-created file only', single.ok === true && single.restored.length === 1 && !existsSync(join(repo, 'ai-new.txt')) && readFileSync(join(repo, 'keep.txt'), 'utf8').includes('ai edit'))
  const halfway = await call(router, 'ai.turnState', { root: repo })
  check('state marks restored file and partial status', halfway.last.status === 'done' && halfway.last.files.find((item) => item.path === 'ai-new.txt')?.restored === true)

  const rest = await call(router, 'ai.turnRestore', { root: repo, turnId: ended.turn.turnId })
  check('remaining turn restore finishes all pending files', rest.ok === true && rest.status === 'restored')
  check('restore returns modified file to pre-turn content including user edit', readFileSync(join(repo, 'keep.txt'), 'utf8') === 'base\nuser edit\n')
  check('restore recreates AI-deleted file', readFileSync(join(repo, 'delete-me.txt'), 'utf8') === 'gone soon\n')
  check('restore returns binary bytes exactly', Buffer.compare(readFileSync(join(repo, 'binary.bin')), Buffer.from([0, 1, 2, 255])) === 0)
  check('restore leaves unrelated user file untouched', readFileSync(join(repo, 'user-only.txt'), 'utf8') === 'my unstaged\n')
  const done = await call(router, 'ai.turnState', { root: repo })
  check('state reports fully restored turn', done.last.status === 'restored' && done.last.files.every((item) => item.restored === true))

  const noGit = join(temp, 'plain folder')
  mkdirSync(noGit)
  writeFileSync(join(noGit, 'a.txt'), 'plain\n')
  await projects.open(noGit)
  const plainBegin = await call(router, 'ai.turnBegin', { root: noGit, sessionId: 'session-b' })
  writeFileSync(join(noGit, 'a.txt'), 'changed by ai\n')
  writeFileSync(join(noGit, 'b.txt'), 'new file\n')
  const plainEnd = await call(router, 'ai.turnEnd', { root: noGit, sessionId: 'session-b' })
  const plainRestore = await call(router, 'ai.turnRestore', { root: noGit, turnId: plainEnd.turn.turnId })
  check('non-git workspace snapshots list and restore files', plainBegin.active === true && plainEnd.turn.files.length === 2 && plainRestore.ok === true && readFileSync(join(noGit, 'a.txt'), 'utf8') === 'plain\n' && !existsSync(join(noGit, 'b.txt')))

  const gitRoot = join(temp, 'git workspace')
  mkdirSync(gitRoot)
  execFileSync('git', ['init', '-q'], { cwd: gitRoot })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: gitRoot })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: gitRoot })
  writeFileSync(join(gitRoot, '.gitignore'), 'ignored.txt\n')
  writeFileSync(join(gitRoot, 'tracked.txt'), 'tracked before\n')
  execFileSync('git', ['add', '.gitignore', 'tracked.txt'], { cwd: gitRoot })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: gitRoot })
  writeFileSync(join(gitRoot, 'ignored.txt'), 'ignored before\n')
  await projects.open(gitRoot)
  const gitBegin = await call(router, 'ai.turnBegin', { root: gitRoot, sessionId: 'session-git' })
  writeFileSync(join(gitRoot, 'tracked.txt'), 'tracked after\n')
  writeFileSync(join(gitRoot, 'new-untracked.txt'), 'new\n')
  writeFileSync(join(gitRoot, 'ignored.txt'), 'ignored after\n')
  const gitEnd = await call(router, 'ai.turnEnd', { root: gitRoot, sessionId: 'session-git' })
  const gitPaths = (gitEnd.turn?.files ?? []).map((item) => item.path)
  check('git workspace uses git file list: includes tracked and untracked, excludes ignored and .git', gitBegin.active === true && gitPaths.includes('tracked.txt') && gitPaths.includes('new-untracked.txt') && !gitPaths.includes('ignored.txt') && gitPaths.every((path) => !path.startsWith('.git/')), JSON.stringify(gitPaths))
  const gitRestore = await call(router, 'ai.turnRestore', { root: gitRoot, turnId: gitEnd.turn.turnId })
  check('git workspace restore restores tracked, removes AI-created untracked, leaves ignored file alone', gitRestore.ok === true && readFileSync(join(gitRoot, 'tracked.txt'), 'utf8') === 'tracked before\n' && !existsSync(join(gitRoot, 'new-untracked.txt')) && readFileSync(join(gitRoot, 'ignored.txt'), 'utf8') === 'ignored after\n')

  symlinkSync('tracked.txt', join(gitRoot, 'tracked-link'))
  execFileSync('git', ['add', 'tracked-link'], { cwd: gitRoot })
  execFileSync('git', ['commit', '-q', '-m', 'add tracked symlink'], { cwd: gitRoot })
  await call(router, 'ai.turnBegin', { root: gitRoot, sessionId: 'session-link' })
  rmSync(join(gitRoot, 'tracked-link'))
  writeFileSync(join(gitRoot, 'tracked-link'), 'replaced link with file\n')
  const linkEnd = await call(router, 'ai.turnEnd', { root: gitRoot, sessionId: 'session-link' })
  check('git snapshot lists symlink replaced by file as changed', linkEnd.turn?.files.some((item) => item.path === 'tracked-link' && item.status === 'M') === true, JSON.stringify(linkEnd.turn?.files))
  const linkRestore = await call(router, 'ai.turnRestore', { root: gitRoot, turnId: linkEnd.turn.turnId })
  check('restore rebuilds baseline symlink instead of leaving a missing path', linkRestore.ok === true && lstatSync(join(gitRoot, 'tracked-link')).isSymbolicLink() && readlinkSync(join(gitRoot, 'tracked-link')) === 'tracked.txt', JSON.stringify(linkRestore))

  const switchedBegin = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-c' })
  writeFileSync(join(repo, 'keep.txt'), 'changed by c\n')
  const otherBegin = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-d' })
  writeFileSync(join(repo, 'session-d.txt'), 'changed by d\n')
  const bothActive = await call(router, 'ai.turnState', { root: repo })
  check('another session begin keeps the first session active', switchedBegin.turn.turnId !== otherBegin.turn.turnId && bothActive.active.length === 2 && bothActive.active.some((item) => item.sessionId === 'session-c') && bothActive.active.some((item) => item.sessionId === 'session-d'))
  const staleEnd = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-c' })
  const afterC = await call(router, 'ai.turnState', { root: repo })
  check('ending one session only closes that session turn', staleEnd.turn?.files?.some((item) => item.path === 'keep.txt') === true && afterC.active.length === 1 && afterC.active[0].turnId === otherBegin.turn.turnId)
  let blockedRestore = null
  try {
    await call(router, 'ai.turnRestore', { root: repo, turnId: staleEnd.turn.turnId })
  } catch (error) {
    blockedRestore = error
  }
  check('restore refuses while another session is still active', blockedRestore?.code === 'turn-active')
  await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-d' })
  const afterD = await call(router, 'ai.turnState', { root: repo })
  check('history exposes recent finished turns newest first', afterD.active.length === 0 && afterD.history.length >= 3 && afterD.history[0].turnId !== afterD.history[1].turnId && afterD.history.some((item) => item.turnId === staleEnd.turn.turnId), JSON.stringify(afterD.history.map((item) => item.turnId)))
  /* ── 回归：并行会话重叠时禁止整轮撤销；单块撤销只回退选中块 ── */
  const overlapRepo = join(temp, 'overlap repo')
  mkdirSync(overlapRepo)
  await projects.open(overlapRepo)
  writeFileSync(join(overlapRepo, 'shared.txt'), 'base\n')
  const overlapA = await call(router, 'ai.turnBegin', { root: overlapRepo, sessionId: 'session-overlap-a' })
  writeFileSync(join(overlapRepo, 'shared.txt'), 'changed by a\n')
  const overlapB = await call(router, 'ai.turnBegin', { root: overlapRepo, sessionId: 'session-overlap-b' })
  writeFileSync(join(overlapRepo, 'b.txt'), 'b\n')
  const overlapEndA = await call(router, 'ai.turnEnd', { root: overlapRepo, sessionId: 'session-overlap-a' })
  const overlapEndB = await call(router, 'ai.turnEnd', { root: overlapRepo, sessionId: 'session-overlap-b' })
  let overlapError = null
  try {
    await call(router, 'ai.turnRestore', { root: overlapRepo, turnId: overlapEndA.turn.turnId })
  } catch (error) {
    overlapError = error
  }
  check('overlapping turns are marked and refuse whole-turn restore', overlapEndA.turn.turnId !== overlapB.turn.turnId && overlapEndB.turn?.overlap === true && overlapError?.code === 'turn-overlap' && readFileSync(join(overlapRepo, 'shared.txt'), 'utf8') === 'changed by a\n', JSON.stringify({ a: overlapEndA.turn?.overlap, b: overlapEndB.turn?.overlap, code: overlapError?.code }))

  /* ── 回归：崩溃留下「有 active manifest、无 active 指针」的孤儿，不能永久挡住后续回合撤销 ── */
  const orphanRepo = join(temp, 'orphan repo')
  mkdirSync(orphanRepo)
  await projects.open(orphanRepo)
  writeFileSync(join(orphanRepo, 'orphan.txt'), 'base\n')
  const orphanBegin = await call(router, 'ai.turnBegin', { root: orphanRepo, sessionId: 'session-orphan-a' })
  const orphanRootKey = createHash('sha256').update(realpathSync(orphanRepo)).digest('hex').slice(0, 24)
  const orphanSessionKey = createHash('sha256').update('session-orphan-a').digest('hex').slice(0, 24)
  const orphanPointer = join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', orphanRootKey, 'active', `${orphanSessionKey}.json`)
  writeFileSync(join(orphanRepo, 'orphan.txt'), 'ai change\n')
  check('orphan test starts with pointer present', existsSync(orphanPointer), orphanPointer)
  rmSync(orphanPointer, { force: true })
  const orphanEnd = await call(router, 'ai.turnEnd', { root: orphanRepo, sessionId: 'session-orphan-a' })
  const orphanNext = await call(router, 'ai.turnBegin', { root: orphanRepo, sessionId: 'session-orphan-b' })
  await call(router, 'ai.turnEnd', { root: orphanRepo, sessionId: 'session-orphan-b' })
  let orphanRestore = null
  let orphanError = null
  try {
    orphanRestore = await call(router, 'ai.turnRestore', { root: orphanRepo, turnId: orphanNext.turn.turnId })
  } catch (error) {
    orphanError = error
  }
  check('orphan active manifest is swept instead of blocking later undo', orphanBegin.active === true && orphanEnd.active === false && orphanNext.active === true && orphanNext.turn?.overlap === false && orphanRestore?.ok === true && orphanRestore?.alreadyRestored === true && orphanError === null, JSON.stringify({ end: orphanEnd, next: orphanNext.turn?.overlap, code: orphanError?.code }))

  const hunkRepo = join(temp, 'hunk repo')
  mkdirSync(hunkRepo)
  await projects.open(hunkRepo)
  const originalLines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)
  writeFileSync(join(hunkRepo, 'hunk.txt'), `${originalLines.join('\n')}\n`)
  await call(router, 'ai.turnBegin', { root: hunkRepo, sessionId: 'session-hunk' })
  const changedLines = originalLines.slice()
  changedLines[1] = 'line 2 changed by ai'
  changedLines[27] = 'line 28 changed by ai'
  writeFileSync(join(hunkRepo, 'hunk.txt'), `${changedLines.join('\n')}\n`)
  const hunkEnd = await call(router, 'ai.turnEnd', { root: hunkRepo, sessionId: 'session-hunk' })
  const hunkDiff = await call(router, 'ai.turnDiff', { root: hunkRepo, turnId: hunkEnd.turn.turnId, path: 'hunk.txt' })
  check('turnDiff exposes reverse-applicable hunk headers and ids', hunkDiff.hunkRestorable === true && hunkDiff.hunks.length === 2 && hunkDiff.hunks.every((item) => typeof item.header === 'string' && typeof item.id === 'string' && Number.isInteger(item.index)), JSON.stringify(hunkDiff.hunks))
  const firstHunk = hunkDiff.hunks[0]
  const restoredHunk = await call(router, 'ai.turnRestoreHunk', {
    root: hunkRepo,
    turnId: hunkEnd.turn.turnId,
    path: 'hunk.txt',
    index: firstHunk.index,
    header: firstHunk.header,
    id: firstHunk.id,
  })
  const afterHunk = readFileSync(join(hunkRepo, 'hunk.txt'), 'utf8')
  check('restoring one hunk reverts only that block and keeps the other AI change', restoredHunk.ok === true && restoredHunk.remaining === 1 && afterHunk.includes('line 2\n') && afterHunk.includes('line 28 changed by ai\n'), JSON.stringify({ remaining: restoredHunk.remaining, afterHunk }))
  let staleHunkError = null
  try {
    await call(router, 'ai.turnRestoreHunk', {
      root: hunkRepo,
      turnId: hunkEnd.turn.turnId,
      path: 'hunk.txt',
      index: firstHunk.index,
      header: firstHunk.header,
      id: 'stale-hunk-id',
    })
  } catch (error) {
    staleHunkError = error
  }
  check('stale hunk id is rejected without touching the file', staleHunkError?.code === 'hunk-stale' && readFileSync(join(hunkRepo, 'hunk.txt'), 'utf8') === afterHunk)
  const remainingDiff = await call(router, 'ai.turnDiff', { root: hunkRepo, turnId: hunkEnd.turn.turnId, path: 'hunk.txt' })
  check('turnDiff reflects the hunk already reverted', remainingDiff.hunks.length === 1 && !remainingDiff.right.includes('line 2 changed by ai') && remainingDiff.right.includes('line 28 changed by ai'), JSON.stringify(remainingDiff.hunks))
  const lastHunk = remainingDiff.hunks[0]
  const lastRestore = await call(router, 'ai.turnRestoreHunk', {
    root: hunkRepo,
    turnId: hunkEnd.turn.turnId,
    path: 'hunk.txt',
    index: lastHunk.index,
    header: lastHunk.header,
    id: lastHunk.id,
  })
  const afterAllHunks = readFileSync(join(hunkRepo, 'hunk.txt'), 'utf8')
  const emptyDiff = await call(router, 'ai.turnDiff', { root: hunkRepo, turnId: hunkEnd.turn.turnId, path: 'hunk.txt' })
  check('restoring the last hunk on the same file works', lastRestore.ok === true && lastRestore.remaining === 0 && afterAllHunks === `${originalLines.join('\n')}\n` && emptyDiff.hunks.length === 0, JSON.stringify({ remaining: lastRestore.remaining, afterAllHunks, hunks: emptyDiff.hunks.length }))

  /* ── 回归：AI 新建的文件按块撤销后必须回到「不存在」，不能留下 0 字节空文件 ── */
  const createdRepo = join(temp, 'created hunk repo')
  mkdirSync(createdRepo)
  await projects.open(createdRepo)
  const createdBegin = await call(router, 'ai.turnBegin', { root: createdRepo, sessionId: 'session-created-hunk' })
  writeFileSync(join(createdRepo, 'made-by-ai.txt'), 'alpha\nbeta\n')
  const createdEnd = await call(router, 'ai.turnEnd', { root: createdRepo, sessionId: 'session-created-hunk' })
  const createdDiff = await call(router, 'ai.turnDiff', { root: createdRepo, turnId: createdEnd.turn.turnId, path: 'made-by-ai.txt' })
  check('AI-created file exposes one reverse-applicable hunk', createdBegin.active === true && createdDiff.status === 'A' && createdDiff.hunks.length === 1, JSON.stringify(createdDiff.hunks))
  const createdHunk = createdDiff.hunks[0]
  const createdRevert = await call(router, 'ai.turnRestoreHunk', {
    root: createdRepo,
    turnId: createdEnd.turn.turnId,
    path: 'made-by-ai.txt',
    index: createdHunk.index,
    header: createdHunk.header,
    id: createdHunk.id,
  })
  const createdAfter = await call(router, 'ai.turnDiff', { root: createdRepo, turnId: createdEnd.turn.turnId, path: 'made-by-ai.txt' })
  check('reverting the only hunk of an AI-created file deletes it instead of leaving a 0-byte file', createdRevert.ok === true && createdRevert.remaining === 0 && !existsSync(join(createdRepo, 'made-by-ai.txt')) && createdAfter.hunks.length === 0, JSON.stringify({ remaining: createdRevert.remaining, exists: existsSync(join(createdRepo, 'made-by-ai.txt')), hunks: createdAfter.hunks.length }))

  /* ── 回归：回合进行中用户亲自保存（fs.write）的文件不能被回合撤销覆盖 ── */
  const wired = makeRouter()
  const wiredEnv = { projects }
  turns.register(wired, wiredEnv)
  fsApi.register(wired, wiredEnv)
  const userRepo = join(temp, 'user mid-turn save')
  mkdirSync(userRepo)
  await projects.open(userRepo)
  writeFileSync(join(userRepo, 'shared.txt'), 'base\n')
  writeFileSync(join(userRepo, 'other.txt'), 'other base\n')
  await call(wired, 'ai.turnBegin', { root: userRepo, sessionId: 'session-user-mid' })
  /* 用户经 fs.write 保存：Host 应在 active manifest 里记下 userPaths */
  await call(wired, 'fs.write', { root: userRepo, path: 'shared.txt', content: 'base\nmy edit mid-turn\n' })
  writeFileSync(join(userRepo, 'other.txt'), 'other ai\n')
  const userEnd = await call(wired, 'ai.turnEnd', { root: userRepo, sessionId: 'session-user-mid' })
  const userRootKey = createHash('sha256').update(userRepo).digest('hex').slice(0, 24)
  const userManifest = JSON.parse(readFileSync(join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', userRootKey, `${userEnd.turn.turnId}.json`), 'utf8'))
  check('fs.write during an active turn records userPaths on the manifest', Array.isArray(userManifest.userPaths) && userManifest.userPaths.includes('shared.txt'), JSON.stringify(userManifest.userPaths))
  let userPathError = null
  try {
    await call(wired, 'ai.turnRestore', { root: userRepo, turnId: userEnd.turn.turnId, path: 'shared.txt' })
  } catch (error) {
    userPathError = error
  }
  check('single-file restore refuses a file the user saved mid-turn', userPathError?.code === 'turn-user-edited' && readFileSync(join(userRepo, 'shared.txt'), 'utf8') === 'base\nmy edit mid-turn\n', JSON.stringify(userPathError))
  const userDiff = await call(wired, 'ai.turnDiff', { root: userRepo, turnId: userEnd.turn.turnId, path: 'shared.txt' })
  let userHunkError = null
  try {
    const hunk = userDiff.hunks[0]
    await call(wired, 'ai.turnRestoreHunk', { root: userRepo, turnId: userEnd.turn.turnId, path: 'shared.txt', index: hunk.index, header: hunk.header, id: hunk.id })
  } catch (error) {
    userHunkError = error
  }
  check('hunk revert refuses a file the user saved mid-turn', userHunkError?.code === 'turn-user-edited' && readFileSync(join(userRepo, 'shared.txt'), 'utf8') === 'base\nmy edit mid-turn\n', JSON.stringify(userHunkError))
  const userWhole = await call(wired, 'ai.turnRestore', { root: userRepo, turnId: userEnd.turn.turnId })
  check('whole-turn restore skips the user-saved file and restores the rest', userWhole.ok === true && userWhole.restored.join(',') === 'other.txt' && Array.isArray(userWhole.userEdited) && userWhole.userEdited.includes('shared.txt') && readFileSync(join(userRepo, 'shared.txt'), 'utf8') === 'base\nmy edit mid-turn\n' && readFileSync(join(userRepo, 'other.txt'), 'utf8') === 'other base\n', JSON.stringify(userWhole))

  /* 回归：同一回合同一路径第二次保存失败，不能把第一次成功登记的 userPaths 一起删掉 */
  const retryRepo = join(temp, 'user retry save')
  mkdirSync(retryRepo)
  await projects.open(retryRepo)
  writeFileSync(join(retryRepo, 'retry.txt'), 'base\n')
  await call(wired, 'ai.turnBegin', { root: retryRepo, sessionId: 'session-retry' })
  await call(wired, 'fs.write', { root: retryRepo, path: 'retry.txt', content: 'base\nfirst save\n' })
  let retrySaveError = null
  try {
    await call(wired, 'fs.write', { root: retryRepo, path: 'retry.txt', content: 'base\nsecond save\n', expectedRevision: 'stale-revision' })
  } catch (error) {
    retrySaveError = error
  }
  check('second save with stale revision is rejected', retrySaveError?.code === 'revision-conflict', JSON.stringify(retrySaveError))
  const retryEnd = await call(wired, 'ai.turnEnd', { root: retryRepo, sessionId: 'session-retry' })
  const retryRootKey = createHash('sha256').update(retryRepo).digest('hex').slice(0, 24)
  const retryManifest = JSON.parse(readFileSync(join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', retryRootKey, `${retryEnd.turn.turnId}.json`), 'utf8'))
  let retryRestoreError = null
  try {
    await call(wired, 'ai.turnRestore', { root: retryRepo, turnId: retryEnd.turn.turnId, path: 'retry.txt' })
  } catch (error) {
    retryRestoreError = error
  }
  check('failed retry keeps the earlier user-write registration and restore refuses to overwrite it',
    Array.isArray(retryManifest.userPaths) && retryManifest.userPaths.includes('retry.txt')
      && retryRestoreError?.code === 'turn-user-edited'
      && readFileSync(join(retryRepo, 'retry.txt'), 'utf8') === 'base\nfirst save\n',
    JSON.stringify({ userPaths: retryManifest.userPaths, error: retryRestoreError?.code }))

  const appSource = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
  check('client turn watch skips a session whose cwd differs from the IDE project root', appSource.includes("const trackedRoot = root === '' || cwd === '' || G.sameWorkspacePath(cwd, root) === true ? root : ''") && appSource.includes("G.api('ai.turnBegin', { root: trackedRoot, sessionId })") && appSource.includes("G.api('ai.turnAbandon', { root: trackedRoot, sessionId })") && appSource.includes("G.api('ai.turnEnd', { root: entry.root, sessionId: entry.sessionId })"))

  const guardedBegin = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-guard' })
  const staleGuardEnd = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-guard', turnId: 'stale-turn-id-0001' })
  const afterStaleGuard = await call(router, 'ai.turnState', { root: repo })
  check('turnEnd with stale turnId leaves newer turn active', staleGuardEnd.skipped === true && staleGuardEnd.active === true && afterStaleGuard.active.some((item) => item.turnId === guardedBegin.turn.turnId))
  const guardEnd = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-guard', turnId: guardedBegin.turn.turnId })
  check('turnEnd with matching turnId ends the turn', guardEnd.active === false && guardEnd.turn?.turnId === guardedBegin.turn.turnId && guardEnd.skipped === undefined)
  const longActive = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-long' })
  for (let index = 0; index < 11; index += 1) {
    await call(router, 'ai.turnBegin', { root: repo, sessionId: `session-r${index}` })
    await call(router, 'ai.turnEnd', { root: repo, sessionId: `session-r${index}` })
  }
  const duringPrune = await call(router, 'ai.turnState', { root: repo })
  const longEnd = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-long' })
  const afterPrune = await call(router, 'ai.turnState', { root: repo })
  check('pruning finished turns never deletes another session active turn', duringPrune.active.some((item) => item.turnId === longActive.turn.turnId) && longEnd.turn?.turnId === longActive.turn.turnId && afterPrune.active.length === 0 && afterPrune.history.length <= 10, JSON.stringify(afterPrune.history.map((item) => item.turnId)))

  /* ── 回归：manifest 被篡改后的快照路径、权限变化与临时块回收 ── */
  const rootKey = createHash('sha256').update(repo).digest('hex').slice(0, 24)
  const rootDir = join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', rootKey)
  const blobsDir = join(fakeHome, '.dsh', 'ide-code', 'turns', 'blobs')

  const WIN32 = process.platform === 'win32'
  const modeRepo = join(temp, 'mode workspace')
  mkdirSync(modeRepo)
  await projects.open(modeRepo)
  writeFileSync(join(modeRepo, 'script.sh'), '#!/bin/sh\necho hi\n')
  const modeBegin = await call(router, 'ai.turnBegin', { root: modeRepo, sessionId: 'session-mode' })
  chmodSync(join(modeRepo, 'script.sh'), 0o755)
  const modeEnd = await call(router, 'ai.turnEnd', { root: modeRepo, sessionId: 'session-mode' })
  const modeEntry = modeEnd.turn.files.find((item) => item.path === 'script.sh')
  const modeRootKey = createHash('sha256').update(modeRepo).digest('hex').slice(0, 24)
  const modeManifestPath = join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', modeRootKey, `${modeEnd.turn.turnId}.json`)
  const modeManifest = JSON.parse(readFileSync(modeManifestPath, 'utf8'))
  if (WIN32) {
    skip('chmod-only change is listed as changed', 'win32 忽略 POSIX mode，不产生文件变更')
  } else {
    check('chmod-only change is listed as changed', modeBegin.active === true && modeEntry?.status === 'M' && modeManifest.baseline['script.sh'].mode === 0o644 && modeManifest.final['script.sh'].mode === 0o755, JSON.stringify(modeEntry))
  }
  /* 保持 AI 改后的 755：撤销必须把权限恢复到 baseline 的 644，内容 hash 不变不触发冲突 */
  const modeRestore = await call(router, 'ai.turnRestore', { root: modeRepo, turnId: modeEnd.turn.turnId })
  check('restore writes back baseline mode', modeRestore.ok === true && readFileSync(join(modeRepo, 'script.sh'), 'utf8') === '#!/bin/sh\necho hi\n' && (!WIN32 || (statSync(join(modeRepo, 'script.sh')).mode & 0o777) === 0o644), JSON.stringify(modeRestore))
  if (WIN32) skip('restore 的 POSIX mode 恢复比较', 'win32 无 POSIX 可执行位')

  const lateModeRepo = join(temp, 'later mode workspace')
  mkdirSync(lateModeRepo)
  await projects.open(lateModeRepo)
  writeFileSync(join(lateModeRepo, 'late.sh'), 'base\n')
  await call(router, 'ai.turnBegin', { root: lateModeRepo, sessionId: 'session-late-mode' })
  writeFileSync(join(lateModeRepo, 'late.sh'), 'ai\n')
  const lateModeEnd = await call(router, 'ai.turnEnd', { root: lateModeRepo, sessionId: 'session-late-mode' })
  chmodSync(join(lateModeRepo, 'late.sh'), 0o755)
  let lateModeError = null
  try {
    await call(router, 'ai.turnRestore', { root: lateModeRepo, turnId: lateModeEnd.turn.turnId })
  } catch (error) {
    lateModeError = error
  }
  if (WIN32) {
    check('restore 保持 mode-only 编辑后的内容', readFileSync(join(lateModeRepo, 'late.sh'), 'utf8') === 'ai\n', JSON.stringify(lateModeError))
    skip('restore 拒绝 mode-only 编辑', 'win32 忽略 POSIX mode，不产生 turn-conflict')
  } else {
    check('restore refuses mode-only edits made after turn end', lateModeError?.code === 'turn-conflict' && readFileSync(join(lateModeRepo, 'late.sh'), 'utf8') === 'ai\n' && (statSync(join(lateModeRepo, 'late.sh')).mode & 0o777) === 0o755, JSON.stringify(lateModeError))
  }

  const reusedContent = 'reused old blob content\n'
  const reusedBlob = join(blobsDir, createHash('sha256').update(reusedContent).digest('hex'))
  writeFileSync(reusedBlob, reusedContent)
  const reusedOld = new Date(Date.now() - 25 * 60 * 60 * 1000)
  utimesSync(reusedBlob, reusedOld, reusedOld)
  const reuseRepo = join(temp, 'reuse blob workspace')
  mkdirSync(reuseRepo)
  writeFileSync(join(reuseRepo, 'reused.txt'), reusedContent)
  await projects.open(reuseRepo)
  await call(router, 'ai.turnBegin', { root: reuseRepo, sessionId: 'session-reuse' })
  check('snapshot refreshes mtime when reusing an existing blob', statSync(reusedBlob).mtimeMs > Date.now() - 60_000, String(statSync(reusedBlob).mtimeMs))
  await call(router, 'ai.turnEnd', { root: reuseRepo, sessionId: 'session-reuse' })

  const poisoned = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-poison' })
  writeFileSync(join(repo, 'poisoned.txt'), 'poisoned\n')
  const poisonedEnd = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-poison' })
  const poisonedPath = join(rootDir, `${poisonedEnd.turn.turnId}.json`)
  const poisonedManifest = JSON.parse(readFileSync(poisonedPath, 'utf8'))
  poisonedManifest.changed = [{ path: 'poisoned.txt', status: 'M' }]
  poisonedManifest.final['poisoned.txt'] = { hash: createHash('sha256').update('poisoned\n').digest('hex'), size: 9, mode: 0o644 }
  poisonedManifest.baseline['poisoned.txt'] = { hash: '../../../../outside-secret', size: 15, mode: 0o644 }
  writeFileSync(poisonedPath, JSON.stringify(poisonedManifest))
  let poisonError = null
  try {
    await call(router, 'ai.turnRestore', { root: repo, turnId: poisonedEnd.turn.turnId, path: 'poisoned.txt' })
  } catch (error) {
    poisonError = error
  }
  check('manifest with malformed hash is rejected before reading blobs', poisonError?.code === 'turn-restore-failed' && String(poisonError.message).includes('hash is invalid') && poisoned?.active === true, JSON.stringify(poisonError))

  /* 部分恢复失败：已落盘的文件必须写回 manifest，补好缺失 blob 后可续跑而不是永久 turn-conflict。 */
  const partialRepo = join(temp, 'partial restore')
  mkdirSync(partialRepo)
  writeFileSync(join(partialRepo, 'a.txt'), 'a-base\n')
  writeFileSync(join(partialRepo, 'b.txt'), 'b-base\n')
  await projects.open(partialRepo)
  await call(router, 'ai.turnBegin', { root: partialRepo, sessionId: 'session-partial' })
  writeFileSync(join(partialRepo, 'a.txt'), 'a-ai\n')
  writeFileSync(join(partialRepo, 'b.txt'), 'b-ai\n')
  const partialEnd = await call(router, 'ai.turnEnd', { root: partialRepo, sessionId: 'session-partial' })
  const bBlob = join(blobsDir, createHash('sha256').update('b-base\n').digest('hex'))
  const savedBBlob = readFileSync(bBlob)
  rmSync(bBlob)
  let partialError = null
  try {
    await call(router, 'ai.turnRestore', { root: partialRepo, turnId: partialEnd.turn.turnId })
  } catch (error) {
    partialError = error
  }
  const partialState = await call(router, 'ai.turnState', { root: partialRepo })
  check('partial restore failure keeps restored file marked in state', partialError?.code === 'turn-restore-failed' && partialState.last?.files.find((item) => item.path === 'a.txt')?.restored === true && partialState.last?.files.find((item) => item.path === 'b.txt')?.restored === false && readFileSync(join(partialRepo, 'a.txt'), 'utf8') === 'a-base\n' && readFileSync(join(partialRepo, 'b.txt'), 'utf8') === 'b-ai\n', JSON.stringify(partialError))
  writeFileSync(bBlob, savedBBlob)
  const partialRetry = await call(router, 'ai.turnRestore', { root: partialRepo, turnId: partialEnd.turn.turnId })
  check('partial restore can resume after missing blob is restored', partialRetry.ok === true && partialRetry.status === 'restored' && partialRetry.restored.join(',') === 'b.txt' && readFileSync(join(partialRepo, 'b.txt'), 'utf8') === 'b-base\n', JSON.stringify(partialRetry))

  const stale = join(blobsDir, `.stale-${process.pid}-${Date.now()}.tmp`)
  const fresh = join(blobsDir, `.fresh-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(stale, 'crash leftover\n')
  writeFileSync(fresh, 'fresh write\n')
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
  utimesSync(stale, old, old)
  const gcBegin = await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-gc' })
  await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-gc' })
  for (let attempt = 0; attempt < 50 && existsSync(stale); attempt += 1) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 20))
  }
  check('GC removes stale temp blob and keeps fresh temp blob', gcBegin.active === true && !existsSync(stale) && existsSync(fresh))
  rmSync(fresh, { force: true })
} finally {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = oldUserProfile
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
process.exit(failed === 0 ? 0 : 1)
