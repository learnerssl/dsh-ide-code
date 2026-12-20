#!/usr/bin/env node
/**
 * Host 运行时缺陷定向回归：
 *   1. 工作区根是 Git 仓库子目录时的路径映射（status/stage/unstage/diff/show/discard/commitFiles/fileVersion/lineHistory）；
 *   2. Windows resolveExecutable 带分隔符的无扩展名命令按 PATHEXT 优先；
 *   3. git.fetch 串行拉取全部 remote；
 *   4. git.commit / git.commitFiles 对普通提交、初始提交、merge 提交。
 * 用法：node scripts/selftest-host-runtime-fixes.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ProjectRegistry } from '../host/context.js'
import * as git from '../host/git.js'
import { resolveExecutable } from '../host/process-utils.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sandbox = mkdtempSync(join(tmpdir(), 'ide-code-runtime-fixes-'))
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
  const router = {
    methods: new Map(),
    streams: new Map(),
    sockets: [],
    assets: [],
    disposers: [],
    method(name, fn) { router.methods.set(name, fn) },
    stream(name, fn) { router.streams.set(name, fn) },
    ws(channel, handler) { router.sockets.push({ channel, handler }) },
    asset(prefix, resolver) { router.assets.push({ prefix, resolver }) },
    onDispose(fn) { router.disposers.push(fn) },
  }
  return router
}

async function call(router, name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  })
}

function initRepo(dir, bare = false) {
  mkdirSync(dir, { recursive: true })
  runGit(dir, ['init', '-q', '-b', 'main', ...(bare ? ['--bare'] : [])])
  if (!bare) {
    runGit(dir, ['config', 'user.email', 'test@example.com'])
    runGit(dir, ['config', 'user.name', 'Test User'])
  }
  return dir
}

function commitAll(dir, message) {
  runGit(dir, ['add', '-A'])
  runGit(dir, ['commit', '-q', '-m', message])
  return runGit(dir, ['rev-parse', 'HEAD']).trim()
}

function read(path) {
  return readFileSync(path, 'utf8')
}

try {
  console.log('1. 工作区根是仓库子目录：API 路径统一为工作区相对，git 操作不越界')
  {
    const repo = initRepo(join(sandbox, 'subdir-repo'))
    const sub = join(repo, 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(repo, 'README.md'), 'root-v1\n')
    writeFileSync(join(sub, 'README.md'), 'sub-v1\n')
    commitAll(repo, 'init')

    const router = makeRouter()
    const env = { projects: new ProjectRegistry(), ctx: {} }
    git.register(router, env)
    const opened = await env.projects.open(sub)
    const root = opened.root
    const baseBody = { root, repo: root }

    writeFileSync(join(repo, 'README.md'), 'root-v2\n')
    writeFileSync(join(sub, 'README.md'), 'sub-v2\n')

    const status = await call(router, 'git.status', baseBody)
    check(
      'status 只返回工作区内的变更，且路径为工作区相对',
      status.isGit === true && status.changes.length === 1 && status.changes[0].path === 'README.md' && status.changes[0].status === 'M' && status.changes[0].staged === false,
      JSON.stringify(status.changes),
    )
    const statusNoRepo = await call(router, 'git.status', { root })
    check(
      '不带 repo 参数时 status 映射一致',
      statusNoRepo.changes.length === 1 && statusNoRepo.changes[0].path === 'README.md',
      JSON.stringify(statusNoRepo.changes),
    )

    const repos = await call(router, 'git.repos', { root })
    check(
      'git.repos 为工作区内的外层仓库提供根条目',
      repos.repos.length === 1 && repos.repos[0].path === root && repos.repos[0].rel === '' && repos.repos[0].isRoot === true,
      JSON.stringify(repos.repos),
    )

    const wholeDiff = await call(router, 'git.diff', baseBody)
    check(
      '无 path 的 diff 只包含工作区内的文件',
      wholeDiff.patch.includes('sub/README.md') && !wholeDiff.patch.includes('a/README.md b/README.md'),
      wholeDiff.patch.slice(0, 300),
    )
    const subDiff = await call(router, 'git.diff', { ...baseBody, path: 'README.md' })
    check(
      '按工作区相对 path 取 diff 命中 sub/README.md',
      subDiff.hunks.length === 1 && subDiff.patch.includes('sub-v1') && subDiff.patch.includes('sub-v2') && !subDiff.patch.includes('root-v1'),
      JSON.stringify(subDiff.hunks),
    )

    const discarded = await call(router, 'git.discard', { ...baseBody, paths: ['README.md'] })
    check(
      'discard 只还原工作区内同名文件，仓库根同名改动保持',
      discarded.ok === true && read(join(sub, 'README.md')) === 'sub-v1\n' && read(join(repo, 'README.md')) === 'root-v2\n',
      JSON.stringify({ sub: read(join(sub, 'README.md')), rootReadme: read(join(repo, 'README.md')) }),
    )

    writeFileSync(join(sub, 'README.md'), 'sub-v2\n')
    await call(router, 'git.stage', { ...baseBody, paths: ['README.md'] })
    const cachedNames = runGit(repo, ['diff', '--cached', '--name-only'])
    const stagedStatus = await call(router, 'git.status', baseBody)
    check(
      'stage 命中 sub/README.md 而不是仓库根 README.md',
      cachedNames === 'sub/README.md\n' && stagedStatus.changes.length === 1 && stagedStatus.changes[0].path === 'README.md' && stagedStatus.changes[0].staged === true && read(join(repo, 'README.md')) === 'root-v2\n',
      JSON.stringify({ cachedNames, changes: stagedStatus.changes }),
    )
    const headShow = await call(router, 'git.show', { ...baseBody, path: 'README.md', rev: 'head' })
    const indexShow = await call(router, 'git.show', { ...baseBody, path: 'README.md', rev: 'index' })
    check(
      'show 的 head/index 均读取工作区内文件',
      headShow.text === 'sub-v1\n' && indexShow.text === 'sub-v2\n',
      JSON.stringify({ head: headShow.text, index: indexShow.text }),
    )
    const stagedDiff = await call(router, 'git.diff', { ...baseBody, path: 'README.md', staged: true })
    check(
      'staged diff 按工作区相对 path 命中 sub/README.md',
      stagedDiff.hunks.length === 1 && stagedDiff.patch.includes('sub-v2') && !stagedDiff.patch.includes('root-v2'),
      JSON.stringify(stagedDiff.hunks),
    )

    await call(router, 'git.unstage', { ...baseBody, paths: ['README.md'] })
    const unstagedStatus = await call(router, 'git.status', baseBody)
    const unstagedCached = runGit(repo, ['diff', '--cached', '--name-only'])
    check(
      'unstage 只取消工作区内文件的暂存',
      unstagedCached === '' && unstagedStatus.changes.length === 1 && unstagedStatus.changes[0].path === 'README.md' && unstagedStatus.changes[0].staged === false,
      JSON.stringify({ unstagedCached, changes: unstagedStatus.changes }),
    )

    await call(router, 'git.stage', { ...baseBody, paths: ['README.md'] })
    const beforeCommit = runGit(repo, ['rev-parse', 'HEAD']).trim()
    const committed = await call(router, 'git.commit', { ...baseBody, message: 'sub only' })
    const afterCommit = runGit(repo, ['rev-parse', 'HEAD']).trim()
    const commitNames = runGit(repo, ['show', '--name-only', '--format=', 'HEAD'])
    check(
      'commit 提交 sub/README.md，仓库根同名改动仍未暂存保留',
      committed.ok === true && afterCommit !== beforeCommit && commitNames === 'sub/README.md\n' && read(join(repo, 'README.md')) === 'root-v2\n',
      JSON.stringify({ committed, commitNames, rootReadme: read(join(repo, 'README.md')) }),
    )
    const afterCommitStatus = await call(router, 'git.status', baseBody)
    check('commit 后工作区状态干净，仓库根改动不外泄', afterCommitStatus.changes.length === 0, JSON.stringify(afterCommitStatus.changes))

    const hash = afterCommit
    const commitFiles = await call(router, 'git.commitFiles', { ...baseBody, hash })
    const version = await call(router, 'git.fileVersion', { ...baseBody, path: 'README.md', hash })
    const parentVersion = await call(router, 'git.fileVersion', { ...baseBody, path: 'README.md', hash, parent: true })
    check(
      'commitFiles/fileVersion 的路径与工作区相对路径一致',
      commitFiles.files.length === 1 && commitFiles.files[0].path === 'README.md' && version.text === 'sub-v2\n' && parentVersion.text === 'sub-v1\n',
      JSON.stringify({ files: commitFiles.files, version: version.text, parent: parentVersion.text }),
    )
    const history = await call(router, 'git.lineHistory', { root, path: 'README.md', start: 1, end: 1 })
    check(
      'lineHistory 返回工作区相对 path 与可再次传入的 repo',
      history.path === 'README.md' && history.repo === root && history.commits.length >= 1,
      JSON.stringify({ path: history.path, repo: history.repo, count: history.commits.length, error: history.error }),
    )

    writeFileSync(join(sub, 'README.md'), 'sub-v3\n')
    writeFileSync(join(repo, 'README.md'), 'root-v3\n')
    await call(router, 'git.stage', { ...baseBody, paths: ['README.md'] })
    runGit(repo, ['add', 'README.md'])
    let outsideCommitError = null
    const beforeOutsideCommit = runGit(repo, ['rev-parse', 'HEAD']).trim()
    try {
      await call(router, 'git.commit', { ...baseBody, message: 'cross boundary' })
    } catch (error) {
      outsideCommitError = error
    }
    check(
      'commit 拒绝提交工作区外的已暂存改动',
      outsideCommitError !== null && runGit(repo, ['rev-parse', 'HEAD']).trim() === beforeOutsideCommit
        && runGit(repo, ['diff', '--cached', '--name-only']) === 'README.md\nsub/README.md\n',
      JSON.stringify({ message: outsideCommitError?.message, staged: runGit(repo, ['diff', '--cached', '--name-only']) }),
    )
    runGit(repo, ['restore', '--staged', '--', 'README.md'])
    const scopedCommit = await call(router, 'git.commit', { ...baseBody, message: 'sub scope only' })
    check(
      '取消工作区外暂存后 commit 只提交子目录文件',
      scopedCommit.ok === true && runGit(repo, ['show', '--name-only', '--format=', 'HEAD']) === 'sub/README.md\n',
      JSON.stringify({ ok: scopedCommit.ok, names: runGit(repo, ['show', '--name-only', '--format=', 'HEAD']) }),
    )

    writeFileSync(join(sub, 'README.md'), 'sub-stash\n')
    writeFileSync(join(repo, 'README.md'), 'root-stash\n')
    const stashPushed = await call(router, 'git.stashPush', { ...baseBody, message: 'sub only stash' })
    check(
      'stashPush 只收工作区内改动，兄弟目录改动留在工作区',
      stashPushed.ok === true && stashPushed.stashed === true && read(join(sub, 'README.md')) === 'sub-v3\n' && read(join(repo, 'README.md')) === 'root-stash\n',
      JSON.stringify({ stashPushed, sub: read(join(sub, 'README.md')), root: read(join(repo, 'README.md')) }),
    )
    const stashList = await call(router, 'git.stashList', baseBody)
    const stashEntry = stashList.stashes[0]
    await call(router, 'git.stashPop', { ...baseBody, ref: stashEntry.ref, hash: stashEntry.hash })
    check(
      'stashPop 恢复工作区内改动且不动兄弟目录',
      read(join(sub, 'README.md')) === 'sub-stash\n' && read(join(repo, 'README.md')) === 'root-stash\n',
      JSON.stringify({ sub: read(join(sub, 'README.md')), root: read(join(repo, 'README.md')) }),
    )

    writeFileSync(join(sub, 'README.md'), 'sub-v4\n')
    writeFileSync(join(repo, 'README.md'), 'root-v4\n')
    writeFileSync(join(sub, 'new.txt'), 'new\n')
    writeFileSync(join(repo, 'outside.txt'), 'outside\n')
    const discardedAll = await call(router, 'git.discardAll', baseBody)
    check(
      'discardAll 只处理工作区内文件，仓库根改动与未跟踪文件保留',
      discardedAll.ok === true && read(join(sub, 'README.md')) === 'sub-v3\n' && !existsSync(join(sub, 'new.txt')) && existsSync(join(repo, 'outside.txt')) && read(join(repo, 'README.md')) === 'root-v4\n',
      JSON.stringify({ discardedAll, subReadme: read(join(sub, 'README.md')), outsideExists: existsSync(join(repo, 'outside.txt')), rootReadme: read(join(repo, 'README.md')) }),
    )
  }

  console.log('2. Windows resolveExecutable：带分隔符的 bare 名称先按 PATHEXT 探测')
  {
    const winDir = join(sandbox, 'exe-win')
    mkdirSync(winDir, { recursive: true })
    writeFileSync(join(winDir, 'git'), 'bare shim')
    writeFileSync(join(winDir, 'git.cmd'), 'cmd shim')
    writeFileSync(join(winDir, 'git.exe'), 'exe')
    /* 测试跑在大小写敏感文件系统上：PATHEXT 用小写以匹配夹具里的 git.exe/git.cmd（真实 Windows 大小写不敏感）。 */
    const winEnv = { PATHEXT: '.exe;.cmd', PATH: '' }
    const winOpts = { platform: 'win32', env: winEnv }
    check(
      'Windows 绝对路径 bare 名称优先 .EXE',
      resolveExecutable(join(winDir, 'git'), '', winOpts) === join(winDir, 'git.exe'),
      resolveExecutable(join(winDir, 'git'), '', winOpts),
    )
    check(
      'Windows 相对路径 ./git 优先 .EXE',
      resolveExecutable('./git', winDir, winOpts) === join(winDir, 'git.exe'),
      resolveExecutable('./git', winDir, winOpts),
    )
    check(
      'Windows 自定义 PATHEXT 顺序生效',
      resolveExecutable(join(winDir, 'git'), '', { platform: 'win32', env: { PATHEXT: '.cmd;.exe', PATH: '' } }) === join(winDir, 'git.cmd'),
      resolveExecutable(join(winDir, 'git'), '', { platform: 'win32', env: { PATHEXT: '.cmd;.exe', PATH: '' } }),
    )
    check(
      'Windows 显式扩展名不再追加 PATHEXT',
      resolveExecutable(join(winDir, 'git.cmd'), '', winOpts) === join(winDir, 'git.cmd'),
      resolveExecutable(join(winDir, 'git.cmd'), '', winOpts),
    )

    const cmdOnly = join(sandbox, 'exe-win-cmd')
    mkdirSync(cmdOnly, { recursive: true })
    writeFileSync(join(cmdOnly, 'git'), 'bare shim')
    writeFileSync(join(cmdOnly, 'git.cmd'), 'cmd shim')
    check(
      'Windows 无 .exe 时 bare 名称回退到 .CMD 而不是无扩展名 shim',
      resolveExecutable(join(cmdOnly, 'git'), '', winOpts) === join(cmdOnly, 'git.cmd'),
      resolveExecutable(join(cmdOnly, 'git'), '', winOpts),
    )

    const bareOnly = join(sandbox, 'exe-win-bare')
    mkdirSync(bareOnly, { recursive: true })
    writeFileSync(join(bareOnly, 'git'), 'bare shim')
    check(
      'Windows 只有无扩展名文件时仍可解析',
      resolveExecutable(join(bareOnly, 'git'), '', winOpts) === join(bareOnly, 'git'),
      resolveExecutable(join(bareOnly, 'git'), '', winOpts),
    )
    check(
      'POSIX 行为不变：带分隔符的 bare 名称仍取原文件',
      resolveExecutable(join(winDir, 'git'), '', { platform: 'linux', env: { PATH: '' } }) === join(winDir, 'git'),
      resolveExecutable(join(winDir, 'git'), '', { platform: 'linux', env: { PATH: '' } }),
    )
  }

  console.log('3. git.fetch 拉取全部 remote')
  {
    const bare1 = initRepo(join(sandbox, 'fetch-bare1'), true)
    const bare2 = initRepo(join(sandbox, 'fetch-bare2'), true)
    const seed = initRepo(join(sandbox, 'fetch-seed'))
    writeFileSync(join(seed, 'base.txt'), 'base\n')
    commitAll(seed, 'init')
    runGit(seed, ['remote', 'add', 'origin', bare1])
    runGit(seed, ['remote', 'add', 'second', bare2])
    runGit(seed, ['push', '-q', '-u', 'origin', 'main'])
    runGit(seed, ['push', '-q', 'second', 'main'])
    runGit(seed, ['fetch', '-q', 'origin'])
    runGit(seed, ['fetch', '-q', 'second'])

    const work2 = join(sandbox, 'fetch-work2')
    execFileSync('git', ['clone', '-q', bare2, work2], { encoding: 'utf8' })
    runGit(work2, ['config', 'user.email', 'test@example.com'])
    runGit(work2, ['config', 'user.name', 'Test User'])
    writeFileSync(join(work2, 'from-second.txt'), 'second commit\n')
    const secondHead = commitAll(work2, 'second remote commit')
    runGit(work2, ['push', '-q', 'origin', 'main'])
    const staleSecond = runGit(seed, ['rev-parse', 'refs/remotes/second/main']).trim()
    check('前置条件：seed 的 second/main 尚停留在旧提交', staleSecond !== secondHead, JSON.stringify({ staleSecond, secondHead }))

    const router = makeRouter()
    const env = { projects: new ProjectRegistry(), ctx: {} }
    git.register(router, env)
    const opened = await env.projects.open(seed)
    const fetched = await call(router, 'git.fetch', { root: opened.root })
    const afterSecond = runGit(seed, ['rev-parse', 'refs/remotes/second/main']).trim()
    const fetchedFile = runGit(seed, ['show', 'second/main:from-second.txt'])
    check(
      '多 remote 串行 fetch：第二个 remote 的新提交被拉取',
      fetched.ok === true && fetched.remote === 'origin' && Array.isArray(fetched.remotes) && fetched.remotes.join(',') === 'origin,second' && afterSecond === secondHead && fetchedFile === 'second commit\n',
      JSON.stringify({ fetched, afterSecond, secondHead, fetchedFile }),
    )

    runGit(seed, ['remote', 'add', 'broken', join(sandbox, 'does-not-exist-repo')])
    const failedFetch = await call(router, 'git.fetch', { root: opened.root })
    check(
      '任一 remote 失败时返回 ok:false + reason',
      failedFetch.ok === false && typeof failedFetch.reason === 'string' && failedFetch.reason.length > 0,
      JSON.stringify(failedFetch),
    )

    const noRemote = initRepo(join(sandbox, 'fetch-no-remote'))
    writeFileSync(join(noRemote, 'a.txt'), 'a\n')
    commitAll(noRemote, 'init')
    const openedNoRemote = await env.projects.open(noRemote)
    const fetchedNoRemote = await call(router, 'git.fetch', { root: openedNoRemote.root })
    check(
      '无 remote 仓库保持原行为 ok:true',
      fetchedNoRemote.ok === true && fetchedNoRemote.remote === '' && Array.isArray(fetchedNoRemote.remotes) && fetchedNoRemote.remotes.length === 0,
      JSON.stringify(fetchedNoRemote),
    )
  }

  console.log('4. git.commit / git.commitFiles：初始提交、普通提交、merge 提交')
  {
    const router = makeRouter()
    const env = { projects: new ProjectRegistry(), ctx: {} }
    git.register(router, env)

    const repo = initRepo(join(sandbox, 'commit-repo'))
    const opened = await env.projects.open(repo)
    const root = opened.root

    writeFileSync(join(repo, 'a.txt'), 'a1\n')
    await call(router, 'git.stage', { root, paths: ['a.txt'] })
    const initialCommit = await call(router, 'git.commit', { root, message: 'init' })
    const initialHash = runGit(repo, ['rev-parse', 'HEAD']).trim()
    const initialFiles = await call(router, 'git.commitFiles', { root, hash: initialHash })
    check(
      '初始提交：git.commit 成功且 commitFiles 列出新增文件',
      initialCommit.ok === true && initialFiles.files.length === 1 && initialFiles.files[0].status === 'A' && initialFiles.files[0].path === 'a.txt',
      JSON.stringify({ initialCommit, files: initialFiles.files }),
    )

    writeFileSync(join(repo, 'a.txt'), 'a2\n')
    await call(router, 'git.stage', { root, paths: ['a.txt'] })
    const normalCommit = await call(router, 'git.commit', { root, message: 'normal' })
    const normalHash = runGit(repo, ['rev-parse', 'HEAD']).trim()
    const normalFiles = await call(router, 'git.commitFiles', { root, hash: normalHash })
    check(
      '普通提交：git.commit 成功且 commitFiles 列出修改文件',
      normalCommit.ok === true && normalFiles.files.length === 1 && normalFiles.files[0].status === 'M' && normalFiles.files[0].path === 'a.txt',
      JSON.stringify({ normalCommit, files: normalFiles.files }),
    )

    let nothingStagedError = ''
    try {
      await call(router, 'git.commit', { root, message: 'empty' })
    } catch (error) {
      nothingStagedError = String(error?.code ?? error?.message ?? error)
    }
    check('无暂存内容且非 merge 时仍报 nothing-staged', nothingStagedError.includes('nothing-staged'), nothingStagedError)

    runGit(repo, ['checkout', '-q', '-b', 'side'])
    writeFileSync(join(repo, 'a.txt'), 'side\n')
    writeFileSync(join(repo, 'side.txt'), 'side only\n')
    commitAll(repo, 'side')
    runGit(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'main\n')
    commitAll(repo, 'main')
    try {
      runGit(repo, ['merge', '--no-edit', 'side'])
    } catch { /* 预期冲突 */ }
    writeFileSync(join(repo, 'a.txt'), 'merged\n')
    await call(router, 'git.stage', { root, paths: ['a.txt'] })
    const mergeCommit = await call(router, 'git.commit', { root, message: 'merge side' })
    const mergeHash = runGit(repo, ['rev-parse', 'HEAD']).trim()
    const parents = runGit(repo, ['rev-list', '--parents', '-n1', mergeHash]).trim().split(' ').slice(1)
    const mergeFiles = await call(router, 'git.commitFiles', { root, hash: mergeHash })
    const mergePaths = mergeFiles.files.map((file) => `${file.status}:${file.path}`).sort()
    check(
      'merge 提交（冲突解决）：commitFiles 相对第一父列出全部改动',
      mergeCommit.ok === true && parents.length === 2 && mergePaths.join(',') === 'A:side.txt,M:a.txt',
      JSON.stringify({ mergeCommit, parents, files: mergeFiles.files }),
    )

    runGit(repo, ['checkout', '-q', '-b', 'side2'])
    writeFileSync(join(repo, 'a.txt'), 'side2\n')
    commitAll(repo, 'side2')
    runGit(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'main2\n')
    commitAll(repo, 'main2')
    try {
      runGit(repo, ['merge', '--no-edit', 'side2'])
    } catch { /* 预期冲突 */ }
    runGit(repo, ['checkout', '--ours', 'a.txt'])
    await call(router, 'git.stage', { root, paths: ['a.txt'] })
    let oursCommit
    let oursError = ''
    try {
      oursCommit = await call(router, 'git.commit', { root, message: 'merge ours' })
    } catch (error) {
      oursError = String(error?.message ?? error)
    }
    const oursParents = runGit(repo, ['rev-list', '--parents', '-n1', 'HEAD']).trim().split(' ').slice(1)
    check(
      'merge 提交（解决为第一父内容，暂存区相对 HEAD 为空）仍可提交',
      oursError === '' && oursCommit?.ok === true && oursParents.length === 2,
      JSON.stringify({ oursCommit, oursError, oursParents }),
    )
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
