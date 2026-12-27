#!/usr/bin/env node
/**
 * 隔离工作区（git worktree）Host 行为自测：用真实临时仓库验证创建、隔离、列出、拒绝越界与删除。
 * 用法：node scripts/selftest-worktree.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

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
  const router = { methods: new Map(), method(name, fn) { this.methods.set(name, fn) } }
  return router
}

async function call(router, name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-worktree-')))
const repo = join(temp, 'repo with space')
const fakeHome = join(temp, 'home')
mkdirSync(repo)
mkdirSync(fakeHome)
const oldHome = process.env.HOME
const oldUserProfile = process.env.USERPROFILE
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

try {
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

  const projects = new ProjectRegistry()
  await projects.open(repo)
  const router = makeRouter()
  git.register(router, { projects })

  const initial = await call(router, 'git.worktrees', { root: repo })
  check('worktrees lists main and marks it unmanaged', initial.isGit === true && initial.worktrees.length === 1 && initial.worktrees[0].main === true && initial.worktrees[0].managed === false, JSON.stringify(initial))

  const created = await call(router, 'git.worktreeCreate', { root: repo })
  const createdPath = resolve(created.path)
  check('worktree create returns branch and path', created.ok === true && typeof created.branch === 'string' && created.branch.startsWith('dsh/') && createdPath.startsWith(join(fakeHome, '.dsh', 'ide-code', 'worktrees') + sep), JSON.stringify(created))
  check('worktree directory and files exist', existsSync(join(createdPath, 'README.md')))
  check('new worktree is on its own branch', execFileSync('git', ['branch', '--show-current'], { cwd: createdPath, encoding: 'utf8' }).trim() === created.branch)

  writeFileSync(join(createdPath, 'only-here.txt'), 'isolated\n')
  check('edits stay in worktree, main stays clean', existsSync(join(createdPath, 'only-here.txt')) && !existsSync(join(repo, 'only-here.txt')) && execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim() === '')

  await projects.open(createdPath)
  const second = await call(router, 'git.worktreeCreate', { root: createdPath })
  check('creating from a linked worktree makes another distinct worktree', resolve(second.path) !== createdPath && second.branch !== created.branch && existsSync(resolve(second.path)))
  projects.forget(createdPath)

  const listed = await call(router, 'git.worktrees', { root: repo })
  const listedCreated = listed.worktrees.find((item) => resolve(item.path) === createdPath)
  check('list includes managed worktree with branch', listedCreated !== undefined && listedCreated.managed === true && listedCreated.branch === created.branch, JSON.stringify(listed))

  let dirtyRejected = false
  try {
    await call(router, 'git.worktreeRemove', { root: repo, path: createdPath })
  } catch (error) {
    dirtyRejected = error?.code === 'git-failed'
  }
  check('dirty worktree removal is refused without force', dirtyRejected && existsSync(join(createdPath, 'only-here.txt')))

  let mainRejected = false
  try {
    await call(router, 'git.worktreeRemove', { root: repo, path: repo })
  } catch (error) {
    mainRejected = error?.code === 'bad-request'
  }
  check('main or unmanaged worktree cannot be removed', mainRejected && existsSync(join(repo, 'README.md')))

  let outsideRejected = false
  try {
    await call(router, 'git.worktreeRemove', { root: repo, path: join(temp, 'outside') })
  } catch (error) {
    outsideRejected = error?.code === 'bad-request'
  }
  check('path outside managed worktrees rejected', outsideRejected)

  let currentRejected = false
  await projects.open(createdPath)
  try {
    await call(router, 'git.worktreeRemove', { root: createdPath, path: createdPath })
  } catch (error) {
    currentRejected = error?.code === 'bad-request'
  }
  check('current workspace cannot remove itself', currentRejected && existsSync(createdPath))
  /* 本轮新增规则：打开中的隔离工作区不能被另一个项目删除，先忘记再测正常删除。 */
  projects.forget(createdPath)

  rmSync(join(createdPath, 'only-here.txt'))
  const removed = await call(router, 'git.worktreeRemove', { root: repo, path: createdPath })
  check('clean worktree removal succeeds', removed.ok === true && !existsSync(createdPath))
  check('removal keeps branch for merge or recovery', execFileSync('git', ['branch', '--list', created.branch], { cwd: repo, encoding: 'utf8' }).trim() === created.branch)
  check('main checkout unaffected after removal', readFileSync(join(repo, 'README.md'), 'utf8') === 'hello\n' && execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim() === '')

  /* ── 隔离工作区合回主工作区 ── */
  const mergeTree = await call(router, 'git.worktreeCreate', { root: repo })
  const mergePath = resolve(mergeTree.path)
  writeFileSync(join(mergePath, 'merged.txt'), 'from worktree\n')
  let sourceDirty = null
  try {
    await call(router, 'git.worktreeMerge', { root: repo, path: mergePath })
  } catch (error) {
    sourceDirty = error
  }
  check('merge refuses dirty isolated worktree', sourceDirty?.code === 'worktree-dirty' && !existsSync(join(repo, 'merged.txt')))
  execFileSync('git', ['add', 'merged.txt'], { cwd: mergePath })
  execFileSync('git', ['commit', '-q', '-m', 'worktree change'], { cwd: mergePath })

  writeFileSync(join(repo, 'main-local.txt'), 'main dirty\n')
  let mainDirty = null
  try {
    await call(router, 'git.worktreeMerge', { root: repo, path: mergePath })
  } catch (error) {
    mainDirty = error
  }
  check('merge refuses dirty main workspace', mainDirty?.code === 'worktree-dirty' && !existsSync(join(repo, 'merged.txt')))
  rmSync(join(repo, 'main-local.txt'))

  await projects.open(second.path)
  let nonMain = null
  try {
    await call(router, 'git.worktreeMerge', { root: second.path, path: mergePath })
  } catch (error) {
    nonMain = error
  }
  check('merge only runs from the main workspace', nonMain?.code === 'bad-request' && !existsSync(join(repo, 'merged.txt')), `${nonMain?.code}: ${nonMain?.message}`)

  const fastForward = await call(router, 'git.worktreeMerge', { root: repo, path: mergePath })
  check('clean isolated worktree merges into main (fast-forward)', fastForward.ok === true && fastForward.merged === true && fastForward.strategy === 'fast-forward' && readFileSync(join(repo, 'merged.txt'), 'utf8') === 'from worktree\n')
  check('merge keeps worktree and branch, does not push', existsSync(mergePath) && execFileSync('git', ['show-ref', '--verify', '--hash', `refs/heads/${mergeTree.branch}`], { cwd: repo, encoding: 'utf8' }).trim() !== '')

  const upToDate = await call(router, 'git.worktreeMerge', { root: repo, path: mergePath })
  check('merge reports already up-to-date without another commit', upToDate.ok === true && upToDate.merged === false && upToDate.reason === 'already-up-to-date')

  writeFileSync(join(mergePath, 'diverged.txt'), 'from branch\n')
  execFileSync('git', ['add', 'diverged.txt'], { cwd: mergePath })
  execFileSync('git', ['commit', '-q', '-m', 'diverged branch change'], { cwd: mergePath })
  writeFileSync(join(repo, 'main-only.txt'), 'from main\n')
  execFileSync('git', ['add', 'main-only.txt'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'main advance'], { cwd: repo })
  const merged = await call(router, 'git.worktreeMerge', { root: repo, path: mergePath })
  const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim().split(/\s+/u)
  check('diverged clean branch creates a merge commit', merged.ok === true && merged.merged === true && merged.strategy === 'merge' && readFileSync(join(repo, 'diverged.txt'), 'utf8') === 'from branch\n' && readFileSync(join(repo, 'main-only.txt'), 'utf8') === 'from main\n' && parents.length === 3, JSON.stringify({ merged, parents }))

  writeFileSync(join(mergePath, 'conflict.txt'), 'worktree side\n')
  execFileSync('git', ['add', 'conflict.txt'], { cwd: mergePath })
  execFileSync('git', ['commit', '-q', '-m', 'worktree conflict side'], { cwd: mergePath })
  writeFileSync(join(repo, 'conflict.txt'), 'main side\n')
  execFileSync('git', ['add', 'conflict.txt'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'main conflict side'], { cwd: repo })
  let conflict = null
  try {
    await call(router, 'git.worktreeMerge', { root: repo, path: mergePath })
  } catch (error) {
    conflict = error
  }
  const conflictText = readFileSync(join(repo, 'conflict.txt'), 'utf8')
  const gitDir = resolve(repo, execFileSync('git', ['rev-parse', '--git-dir'], { cwd: repo, encoding: 'utf8' }).trim())
  check('merge conflict stops and leaves markers for manual resolution', conflict?.code === 'worktree-conflict' && conflict.message.includes('conflict.txt') && conflictText.includes('<<<<<<<') && existsSync(join(gitDir, 'MERGE_HEAD')))
  check('conflict does not remove isolated worktree or branch', existsSync(mergePath) && execFileSync('git', ['show-ref', '--verify', '--hash', `refs/heads/${mergeTree.branch}`], { cwd: repo, encoding: 'utf8' }).trim() !== '')
  execFileSync('git', ['merge', '--abort'], { cwd: repo })

  /* ── 回归：撤销提交失败不得误删当前分支引用 ── */
  const firstRepo = join(temp, 'first commit repo')
  mkdirSync(firstRepo)
  execFileSync('git', ['init', '-q'], { cwd: firstRepo })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: firstRepo })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: firstRepo })
  writeFileSync(join(firstRepo, 'README.md'), 'first\n')
  execFileSync('git', ['add', 'README.md'], { cwd: firstRepo })
  execFileSync('git', ['commit', '-q', '-m', 'first'], { cwd: firstRepo })
  await projects.open(firstRepo)
  const firstBranch = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: firstRepo, encoding: 'utf8' }).trim()
  const firstUndo = await call(router, 'git.undoLastCommit', { root: firstRepo })
  check('first attached commit undo empties branch but keeps ref', firstUndo.ok === true && execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: firstRepo, encoding: 'utf8' }).trim() === firstBranch && execFileSync('git', ['rev-list', '--count', '--all'], { cwd: firstRepo, encoding: 'utf8' }).trim() === '0')

  const errorRepo = join(temp, 'failed reset repo')
  mkdirSync(errorRepo)
  execFileSync('git', ['init', '-q'], { cwd: errorRepo })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: errorRepo })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: errorRepo })
  writeFileSync(join(errorRepo, 'one.txt'), 'one\n')
  execFileSync('git', ['add', 'one.txt'], { cwd: errorRepo })
  execFileSync('git', ['commit', '-q', '-m', 'one'], { cwd: errorRepo })
  writeFileSync(join(errorRepo, 'two.txt'), 'two\n')
  execFileSync('git', ['add', 'two.txt'], { cwd: errorRepo })
  execFileSync('git', ['commit', '-q', '-m', 'two'], { cwd: errorRepo })
  const beforeError = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: errorRepo, encoding: 'utf8' }).trim()
  const errorBranch = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: errorRepo, encoding: 'utf8' }).trim()
  /* reset --soft 只移动 HEAD 引用、不写 index，index.lock 无法让它失败；锁住分支 ref 才会失败，而 rev-parse HEAD~1 只读对象仍成功 */
  const branchLock = join(errorRepo, '.git', ...errorBranch.split('/')) + '.lock'
  mkdirSync(dirname(branchLock), { recursive: true })
  writeFileSync(branchLock, 'held\n')
  await projects.open(errorRepo)
  let failedUndo = null
  try {
    await call(router, 'git.undoLastCommit', { root: errorRepo })
  } catch (error) {
    failedUndo = error
  }
  check('reset failure with existing parent keeps current branch', failedUndo?.code === 'git-failed' && execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: errorRepo, encoding: 'utf8' }).trim() === errorBranch && execFileSync('git', ['rev-parse', 'HEAD'], { cwd: errorRepo, encoding: 'utf8' }).trim() === beforeError, JSON.stringify(failedUndo))
} finally {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = oldUserProfile
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
