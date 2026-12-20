#!/usr/bin/env node
/**
 * 隔离工作区（git worktree）Host 行为自测：用真实临时仓库验证创建、隔离、列出、拒绝越界与删除。
 * 用法：node scripts/selftest-worktree.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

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
  try {
    await call(router, 'git.worktreeRemove', { root: createdPath, path: createdPath })
  } catch (error) {
    currentRejected = error?.code === 'bad-request'
  }
  check('current workspace cannot remove itself', currentRejected && existsSync(createdPath))

  rmSync(join(createdPath, 'only-here.txt'))
  const removed = await call(router, 'git.worktreeRemove', { root: repo, path: createdPath })
  check('clean worktree removal succeeds', removed.ok === true && !existsSync(createdPath))
  check('removal keeps branch for merge or recovery', execFileSync('git', ['branch', '--list', created.branch], { cwd: repo, encoding: 'utf8' }).trim() === created.branch)
  check('main checkout unaffected after removal', readFileSync(join(repo, 'README.md'), 'utf8') === 'hello\n' && execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim() === '')
} finally {
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = oldUserProfile
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
