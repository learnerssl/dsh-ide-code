#!/usr/bin/env node
/**
 * Host 写锁与回合恢复并发缺陷回归：
 * 1) 动态 ?ide 加载的 fs.js 与 turns.js 共用同一份按路径写锁；
 * 2) rename/create/upload/delete/copy/paste 写操作串行且不丢同名文件；
 * 3) pasteClipboard 遇到悬空软链自动改名而不是撞 EEXIST；
 * 4) Windows 恢复替换软链失败时保留原软链，回滚失败显式报错；
 * 5) 非 Git 工作区快照包含叶软链，不递归软链目录；
 * 6) POSIX 合法反斜杠文件名可见；win32 路径错误记录 unsupported 而不是静默跳过。
 * 用法：node scripts/selftest-host-concurrency-fixes.mjs
 */
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

/* 系统剪贴板读取走子进程：用桩喂路径，测试不碰真实剪贴板。必须在 import fs.js 之前替换。 */
const require = createRequire(import.meta.url)
const childProcess = require('node:child_process')
const clipboardSources = { value: [] }
const originalExecFile = childProcess.execFile
const originalCommand = promisify(originalExecFile)
const stubExecFile = (...args) => originalExecFile(...args)
stubExecFile[promisify.custom] = (command, args, options) => {
  if (command === 'osascript' || (command === 'powershell' && Array.isArray(args) && args.some((arg) => String(arg).includes('GetFileDropList')))) {
    return Promise.resolve({ stdout: JSON.stringify(clipboardSources.value), stderr: '' })
  }
  if (command === 'wl-paste' || command === 'xclip') {
    const urls = clipboardSources.value.map((path) => new URL(`file://${path}`).href)
    return Promise.resolve({ stdout: urls.join('\n') + (urls.length === 0 ? '' : '\n'), stderr: '' })
  }
  return originalCommand(command, args, options)
}
childProcess.execFile = stubExecFile

const { ProjectRegistry } = await import('../host/context.js')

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

function deferred() {
  let resolveFn
  let rejectFn
  const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej })
  promise.catch(() => undefined)
  return { promise, resolve: resolveFn, reject: rejectFn }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms))
async function settledWithin(promise, ms) {
  const pending = Symbol('pending')
  const result = await Promise.race([
    promise.then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason })),
    sleep(ms).then(() => pending),
  ])
  return result === pending ? { status: 'pending' } : result
}
function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function lstatSafe(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

function readlinkSafe(path) {
  try {
    return readlinkSync(path)
  } catch {
    return null
  }
}

async function attempt(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error }
  }
}

function withPlatform(platform, task) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
  return Promise.resolve().then(task).finally(() => {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor)
    else delete process.platform
  })
}

/* 注入 node:fs/promises 的 rename 失败；与 selftest-turns-fixes 相同，需要 syncBuiltinESMExports 才能被 host 的静态绑定看到。 */
function armRenameFailure(predicate) {
  const original = fsp.rename
  let fired = false
  fsp.rename = async (...args) => {
    if (!fired && predicate(...args)) {
      fired = true
      const error = new Error('injected rename failure')
      error.code = 'EIO'
      throw error
    }
    return await original(...args)
  }
  syncBuiltinESMExports()
  return {
    get fired() { return fired },
    restore() {
      fsp.rename = original
      syncBuiltinESMExports()
    },
  }
}

function manifestPath(fakeHome, root, turnId, lower = process.platform === 'win32') {
  const normalized = lower ? resolve(root).toLowerCase() : resolve(root)
  const key = createHash('sha256').update(normalized).digest('hex').slice(0, 24)
  return join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', key, `${turnId}.json`)
}

async function main() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-host-concurrency-fixes-')))
  const fakeHome = join(temp, 'home')
  mkdirSync(fakeHome)
  const oldHome = process.env.HOME
  const oldUserProfile = process.env.USERPROFILE
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome

  /* 与 index.js 一致：入口以 ?ide=N 动态加载；旧实现下 fs?ide=N 与 turns 静态引入的 ./fs.js 各自持有写队列。 */
  const fsURL = new URL('../host/fs.js', import.meta.url)
  fsURL.searchParams.set('ide', `selftest-${process.pid}-${Date.now()}`)
  const turnsURL = new URL('../host/turns.js', import.meta.url)
  turnsURL.searchParams.set('ide', fsURL.searchParams.get('ide'))
  const fs = await import(fsURL.href)
  const turns = await import(turnsURL.href)

  const projects = new ProjectRegistry()
  const router = makeRouter()
  const env = { ctx: { get: () => undefined }, projects, draftDir: join(temp, 'drafts') }
  fs.register(router, env)
  turns.register(router, env)

  const repoDir = (name) => {
    const dir = join(temp, name)
    mkdirSync(dir, { recursive: true })
    return realpathSync(dir)
  }

  try {
    /* ── 1. 动态模块实例共享写锁：fs.write 持锁期间 turnRestore 必须等待并复核 ── */
    console.log('1. 动态 ?ide 加载的 fs/turns 共享写锁')
    {
      const repo = repoDir('lock-split')
      const target = join(repo, 'lock-split.txt')
      writeFileSync(target, 'base\n')
      await projects.open(repo)
      const sessionId = 'session-lock-split'
      const begin = await call(router, 'ai.turnBegin', { root: repo, sessionId })
      check('turnBegin 成功', begin?.active === true, JSON.stringify(begin))
      /* AI 由 DSH 直接写盘，不走 fs.write；fs.write 现在代表用户保存并记入 userPaths，
         这里改用磁盘写入模拟 AI 改动，锁测试（第 220 行用户 fs.write）不受影响。 */
      writeFileSync(target, 'ai\n')
      const end = await call(router, 'ai.turnEnd', { root: repo, sessionId })
      const turnId = end?.turn?.turnId
      check('turnEnd 记录 AI 修改', typeof turnId === 'string' && end.turn.files.some((item) => item.path === 'lock-split.txt' && item.status === 'M'), JSON.stringify(end?.turn))

      const originalRename = fs.fsOps.rename
      const entered = deferred()
      const release = deferred()
      let paused = false
      fs.fsOps.rename = async (source, destination, ...rest) => {
        if (!paused && basename(source).endsWith('.ide.tmp') && resolve(destination) === resolve(target)) {
          paused = true
          entered.resolve()
          await release.promise
        }
        return await originalRename(source, destination, ...rest)
      }
      let writePromise = null
      let restorePromise = null
      try {
        writePromise = call(router, 'fs.write', { root: repo, path: 'lock-split.txt', content: 'user-new\n' })
        await entered.promise
        restorePromise = call(router, 'ai.turnRestore', { root: repo, turnId })
        const during = await settledWithin(restorePromise, 180)
        check('fs.write 持锁期间 turnRestore 等待', during.status === 'pending', JSON.stringify(during.status === 'rejected' ? { code: during.reason?.code, message: during.reason?.message } : during.status))
        check('等待期间文件仍是 AI 内容', readFileSync(target, 'utf8') === 'ai\n')
      } finally {
        release.resolve()
        fs.fsOps.rename = originalRename
      }
      const [writeResult, restoreResult] = await Promise.allSettled([writePromise, restorePromise])
      check('写锁释放后撤销重新核对并报 turn-conflict', writeResult.status === 'fulfilled' && restoreResult.status === 'rejected' && restoreResult.reason?.code === 'turn-conflict' && readFileSync(target, 'utf8') === 'user-new\n', JSON.stringify({ write: writeResult.status, code: restoreResult.reason?.code, content: readFileSync(target, 'utf8') }))
    }

    /* ── 2. rename/upload/create/delete 写操作按目标路径入锁 ── */
    console.log('2. 写操作入锁：rename/upload/create/delete')
    {
      const repo = repoDir('mutator-locks')
      writeFileSync(join(repo, 'up-src.txt'), 'src\n')
      writeFileSync(join(repo, 'create-src.txt'), 'src2\n')
      writeFileSync(join(repo, 'del.txt'), 'old\n')
      await projects.open(repo)

      const originalRename = fs.fsOps.rename
      const arm = (predicate) => {
        const entered = deferred()
        const release = deferred()
        let paused = false
        fs.fsOps.rename = async (source, destination, ...rest) => {
          if (!paused && predicate(source, destination)) {
            paused = true
            entered.resolve()
            await release.promise
          }
          return await originalRename(source, destination, ...rest)
        }
        return { entered: entered.promise, release: release.resolve }
      }

      /* rename → upload 同名目标 */
      const upTarget = join(repo, 'up-target.txt')
      let hook = arm((source, destination) => basename(source) === 'up-src.txt' && resolve(destination) === resolve(upTarget))
      let renamePromise = call(router, 'fs.rename', { root: repo, path: 'up-src.txt', nextPath: 'up-target.txt' })
      await hook.entered
      let uploadPromise = call(router, 'fs.upload', { root: repo, dir: '', files: [{ name: 'up-target.txt', data: Buffer.from('upload\n').toString('base64') }] })
      let during = await settledWithin(uploadPromise, 180)
      check('rename 持锁期间 upload 等待且未抢写同名目标', during.status === 'pending' && !existsSync(upTarget), JSON.stringify({ status: during.status, targetExists: existsSync(upTarget) }))
      hook.release()
      let results = await Promise.allSettled([renamePromise, uploadPromise])
      fs.fsOps.rename = originalRename
      check('rename 完成后 upload 自动改名保留双方内容', results[0].status === 'fulfilled' && results[1].status === 'fulfilled' && readFileSync(upTarget, 'utf8') === 'src\n' && readText(join(repo, 'up-target 副本.txt')) === 'upload\n', JSON.stringify({ rename: results[0].status, upload: results[1].status, files: readdirSync(repo) }))

      /* rename → create 同名目标 */
      const createTarget = join(repo, 'create-target.txt')
      hook = arm((source, destination) => basename(source) === 'create-src.txt' && resolve(destination) === resolve(createTarget))
      renamePromise = call(router, 'fs.rename', { root: repo, path: 'create-src.txt', nextPath: 'create-target.txt' })
      await hook.entered
      const createPromise = call(router, 'fs.create', { root: repo, path: 'create-target.txt', kind: 'file' })
      during = await settledWithin(createPromise, 180)
      check('rename 持锁期间 fs.create 等待', during.status === 'pending' && !existsSync(createTarget), JSON.stringify({ status: during.status, targetExists: existsSync(createTarget) }))
      hook.release()
      results = await Promise.allSettled([renamePromise, createPromise])
      fs.fsOps.rename = originalRename
      check('rename 完成后 create 返回 exists 不覆盖文件', results[0].status === 'fulfilled' && results[1].status === 'rejected' && results[1].reason?.code === 'exists' && readFileSync(createTarget, 'utf8') === 'src2\n', JSON.stringify({ rename: results[0].status, create: results[1].status, code: results[1].reason?.code, content: readFileSync(createTarget, 'utf8') }))

      /* write → delete 同名目标 */
      const delTarget = join(repo, 'del.txt')
      hook = arm((source, destination) => basename(source).endsWith('.ide.tmp') && resolve(destination) === resolve(delTarget))
      const writePromise = call(router, 'fs.write', { root: repo, path: 'del.txt', content: 'new\n' })
      await hook.entered
      const deletePromise = call(router, 'fs.delete', { root: repo, path: 'del.txt' })
      during = await settledWithin(deletePromise, 180)
      check('fs.write 持锁期间 delete 等待', during.status === 'pending' && existsSync(delTarget), JSON.stringify({ status: during.status, exists: existsSync(delTarget) }))
      hook.release()
      results = await Promise.allSettled([writePromise, deletePromise])
      fs.fsOps.rename = originalRename
      check('write 完成后 delete 再执行，最终为删除状态', results[0].status === 'fulfilled' && results[1].status === 'fulfilled' && !existsSync(delTarget), JSON.stringify({ write: results[0].status, delete: results[1].status, exists: existsSync(delTarget) }))
    }

    /* ── 3. copy/paste 持锁选名；pasteClipboard 悬空软链按占用处理 ── */
    console.log('3. copy/paste 串行选名与悬空软链')
    {
      const repo = repoDir('copy-paste')
      mkdirSync(join(repo, 'copy-src'))
      writeFileSync(join(repo, 'copy-src', 'a.txt'), 'copy\n')
      mkdirSync(join(repo, 'copy-dest'))
      writeFileSync(join(repo, 'paste-source.txt'), 'paste\n')
      mkdirSync(join(repo, 'paste-dest'))
      await projects.open(repo)

      const [copyA, copyB] = await Promise.all([
        call(router, 'fs.copy', { root: repo, from: ['copy-src/a.txt'], to: 'copy-dest' }),
        call(router, 'fs.copy', { root: repo, from: ['copy-src/a.txt'], to: 'copy-dest' }),
      ])
      check('并发 fs.copy 同名自动区分且都成功', copyA.copied.length === 1 && copyA.failed.length === 0 && copyB.copied.length === 1 && copyB.failed.length === 0 && readText(join(repo, 'copy-dest', 'a.txt')) === 'copy\n' && readText(join(repo, 'copy-dest', 'a 副本.txt')) === 'copy\n', JSON.stringify({ copyA, copyB, files: readdirSync(join(repo, 'copy-dest')) }))

      /* copy 到含悬空软链的目录：lstat 视作已占用 */
      mkdirSync(join(repo, 'copy-dangling'))
      symlinkSync('missing-target.txt', join(repo, 'copy-dangling', 'a.txt'))
      const copyDangling = await call(router, 'fs.copy', { root: repo, from: ['copy-src/a.txt'], to: 'copy-dangling' })
      check('fs.copy 遇到同名悬空软链改名为副本', copyDangling.copied.length === 1 && copyDangling.failed.length === 0 && copyDangling.copied[0].to === 'copy-dangling/a 副本.txt' && lstatSync(join(repo, 'copy-dangling', 'a.txt')).isSymbolicLink(), JSON.stringify(copyDangling))

      /* pasteClipboard 到含悬空软链的目录：旧实现 stat ENOENT 后 cp EEXIST */
      mkdirSync(join(repo, 'paste-dangling'))
      symlinkSync('missing-target.txt', join(repo, 'paste-dangling', 'paste-source.txt'))
      clipboardSources.value = [join(repo, 'paste-source.txt')]
      const pasteDangling = await call(router, 'fs.pasteClipboard', { root: repo, to: 'paste-dangling' })
      check('pasteClipboard 遇到同名悬空软链改名为副本', pasteDangling.copied.length === 1 && pasteDangling.failed.length === 0 && pasteDangling.copied[0].to === 'paste-dangling/paste-source 副本.txt' && readText(join(repo, 'paste-dangling', 'paste-source 副本.txt')) === 'paste\n' && lstatSync(join(repo, 'paste-dangling', 'paste-source.txt')).isSymbolicLink(), JSON.stringify(pasteDangling))

      /* 并发 pasteClipboard 也串行选名 */
      const [pasteA, pasteB] = await Promise.all([
        call(router, 'fs.pasteClipboard', { root: repo, to: 'paste-dest' }),
        call(router, 'fs.pasteClipboard', { root: repo, to: 'paste-dest' }),
      ])
      check('并发 pasteClipboard 同名自动区分且都成功', pasteA.copied.length === 1 && pasteA.failed.length === 0 && pasteB.copied.length === 1 && pasteB.failed.length === 0 && readText(join(repo, 'paste-dest', 'paste-source.txt')) === 'paste\n' && readText(join(repo, 'paste-dest', 'paste-source 副本.txt')) === 'paste\n', JSON.stringify({ pasteA, pasteB, files: readdirSync(join(repo, 'paste-dest')) }))
    }

    /* ── 4. 非 Git 工作区：叶软链参与快照、可撤销；不递归软链目录 ── */
    console.log('4. 非 Git 工作区软链快照与恢复')
    {
      const repo = repoDir('symlink-workspace')
      const outside = repoDir('symlink-outside')
      writeFileSync(join(repo, 'a.txt'), 'A\n')
      writeFileSync(join(repo, 'b.txt'), 'B\n')
      writeFileSync(join(outside, 'secret.txt'), 'outside-base\n')
      symlinkSync('a.txt', join(repo, 'base-link.txt'))
      symlinkSync('a.txt', join(repo, 'replace-link.txt'))
      symlinkSync('a.txt', join(repo, 'delete-link.txt'))
      symlinkSync(outside, join(repo, 'dir-link'), 'dir')
      await projects.open(repo)
      const sessionId = 'session-symlinks'
      const begin = await call(router, 'ai.turnBegin', { root: repo, sessionId })
      check('非 Git turnBegin 成功', begin?.active === true, JSON.stringify(begin))
      symlinkSync('a.txt', join(repo, 'new-link.txt'))
      unlinkSync(join(repo, 'replace-link.txt'))
      symlinkSync('b.txt', join(repo, 'replace-link.txt'))
      unlinkSync(join(repo, 'delete-link.txt'))
      writeFileSync(join(outside, 'secret.txt'), 'outside-ai\n')
      const end = await call(router, 'ai.turnEnd', { root: repo, sessionId })
      const files = new Map((end?.turn?.files ?? []).map((item) => [item.path, item.status]))
      check('新建/替换/删除软链均出现在回合改动中', files.get('new-link.txt') === 'A' && files.get('replace-link.txt') === 'M' && files.get('delete-link.txt') === 'D', JSON.stringify(end?.turn?.files))
      check('不递归进入软链目录，外部文件不进入快照', !files.has('dir-link/secret.txt') && !files.has('dir-link'), JSON.stringify(end?.turn?.files))
      const restore = await call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId })
      const linkTarget = (name) => {
        try { return readlinkSync(join(repo, name)) } catch { return null }
      }
      check('撤销软链改动后恢复基线状态', restore?.ok === true && !existsSync(join(repo, 'new-link.txt')) && linkTarget('replace-link.txt') === 'a.txt' && linkTarget('delete-link.txt') === 'a.txt' && linkTarget('base-link.txt') === 'a.txt' && readFileSync(join(outside, 'secret.txt'), 'utf8') === 'outside-ai\n', JSON.stringify({ restore, replace: linkTarget('replace-link.txt'), deleted: linkTarget('delete-link.txt'), newExists: existsSync(join(repo, 'new-link.txt')) }))
    }

    /* ── 5. POSIX 字面反斜杠文件名；win32 下路径错误记为 unsupported ── */
    console.log('5. safeJoin 平台规则与 snapshot 错误记录')
    if (process.platform !== 'win32') {
      const repo = repoDir('posix-backslash')
      const literal = 'lit\\slash.txt'
      writeFileSync(join(repo, literal), 'base\n')
      await projects.open(repo)
      const sessionId = 'session-backslash'
      await call(router, 'ai.turnBegin', { root: repo, sessionId })
      writeFileSync(join(repo, literal), 'ai\n')
      const end = await call(router, 'ai.turnEnd', { root: repo, sessionId })
      const changed = (end?.turn?.files ?? []).find((item) => item.path === literal)
      check('POSIX 字面反斜杠文件可进入快照与改动清单', changed?.status === 'M', JSON.stringify(end?.turn?.files))
      if (changed !== undefined) {
        const restore = await call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId })
        check('POSIX 字面反斜杠文件可恢复到基线', restore?.ok === true && readFileSync(join(repo, literal), 'utf8') === 'base\n', JSON.stringify(restore))
      } else {
        check('POSIX 字面反斜杠文件可恢复到基线', false, '未进入改动清单')
      }

      /* 用 Git 分支让 ls-files 在模拟 win32 下返回含反斜杠的路径，验证记录 unsupported 而非静默跳过。 */
      const winRepo = repoDir('win32-invalid-path')
      writeFileSync(join(winRepo, 'bad\\name.txt'), 'bad\n')
      const { execFileSync } = await import('node:child_process')
      execFileSync('git', ['init', '-q'], { cwd: winRepo })
      execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: winRepo })
      execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: winRepo })
      execFileSync('git', ['add', '-A'], { cwd: winRepo })
      await projects.open(winRepo)
      let winManifest = null
      await withPlatform('win32', async () => {
        const begin = await call(router, 'ai.turnBegin', { root: winRepo, sessionId: 'session-win-invalid' })
        winManifest = JSON.parse(readFileSync(manifestPath(fakeHome, winRepo, begin.turn.turnId, true), 'utf8'))
      })
      const entry = winManifest?.baseline?.['bad\\name.txt']
      check('win32 快照中不可用路径记录 unsupported 而不是静默跳过', entry?.unsupported === 'invalid-path' && entry?.code === 'invalid-argument', JSON.stringify(entry))
    } else {
      console.log('  skip POSIX 反斜杠文件名（当前为 win32）')
    }

    /* ── 6. Windows 恢复：先备份当前目标，安装失败回滚；回滚失败显式报错 ── */
    console.log('6. Windows 恢复软链备份与回滚')
    if (process.platform !== 'win32') {
      const repo = repoDir('win-restore-file')
      writeFileSync(join(repo, 'restore-file.txt'), 'base\n')
      writeFileSync(join(repo, 'link-target.txt'), 'target\n')
      await projects.open(repo)
      await withPlatform('win32', async () => {
        await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-win-file' })
        unlinkSync(join(repo, 'restore-file.txt'))
        symlinkSync('link-target.txt', join(repo, 'restore-file.txt'))
        const end = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-win-file' })
        const abs = join(repo, 'restore-file.txt')
        /* 只让「安装 temp → 原路径」失败；新实现的备份/回滚 rename 不匹配该断言。 */
        let arm = armRenameFailure((source, target) => resolve(target) === resolve(abs) && basename(source).startsWith('.ide-ai-restore-') && !basename(source).includes('backup'))
        let error = null
        try {
          await call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId })
        } catch (caught) {
          error = caught
        }
        arm.restore()
        let linkAfterFailure = null
        try { linkAfterFailure = readlinkSync(abs) } catch {}
        const leftovers = readdirSync(repo).filter((name) => name.startsWith('.ide-ai-restore-'))
        check('基线为文件时：替换 AI 软链失败仍保留原软链且清理临时/备份', error?.code === 'turn-restore-failed' && arm.fired && linkAfterFailure === 'link-target.txt' && leftovers.length === 0, JSON.stringify({ code: error?.code, fired: arm.fired, linkAfterFailure, leftovers }))
        const retry = await attempt(call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId }))
        check('回滚后重试恢复基线文件成功', retry.ok && retry.value?.ok === true && lstatSafe(abs)?.isFile() === true && readText(abs) === 'base\n' && readdirSync(repo).filter((name) => name.startsWith('.ide-ai-restore-')).length === 0, JSON.stringify(retry.ok ? retry.value : { code: retry.error?.code, message: retry.error?.message }))
      })
    } else {
      console.log('  skip win32 软链恢复模拟（当前为 win32 实机，由存量 turns 测试覆盖）')
    }

    if (process.platform !== 'win32') {
      const repo = repoDir('win-restore-link')
      writeFileSync(join(repo, 'b1.txt'), 'b1\n')
      writeFileSync(join(repo, 'b2.txt'), 'b2\n')
      symlinkSync('b1.txt', join(repo, 'restore-link.txt'))
      await projects.open(repo)
      await withPlatform('win32', async () => {
        await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-win-link' })
        unlinkSync(join(repo, 'restore-link.txt'))
        symlinkSync('b2.txt', join(repo, 'restore-link.txt'))
        const end = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-win-link' })
        const abs = join(repo, 'restore-link.txt')
        let arm = armRenameFailure((source, target) => resolve(target) === resolve(abs) && basename(source).startsWith('.ide-ai-restore-') && !basename(source).includes('backup'))
        let error = null
        try {
          await call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId })
        } catch (caught) {
          error = caught
        }
        arm.restore()
        let linkAfterFailure = null
        try { linkAfterFailure = readlinkSync(abs) } catch {}
        const leftovers = readdirSync(repo).filter((name) => name.startsWith('.ide-ai-restore-'))
        check('基线为软链时：替换 AI 软链失败仍保留原软链且清理临时/备份', error?.code === 'turn-restore-failed' && arm.fired && linkAfterFailure === 'b2.txt' && leftovers.length === 0, JSON.stringify({ code: error?.code, fired: arm.fired, linkAfterFailure, leftovers }))
        const retry = await attempt(call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId }))
        check('回滚后重试恢复基线软链成功', retry.ok && retry.value?.ok === true && lstatSafe(abs)?.isSymbolicLink() === true && readlinkSafe(abs) === 'b1.txt' && readdirSync(repo).filter((name) => name.startsWith('.ide-ai-restore-')).length === 0, JSON.stringify(retry.ok ? retry.value : { code: retry.error?.code, message: retry.error?.message }))
      })
    }

    if (process.platform !== 'win32') {
      const repo = repoDir('win-restore-rollback-fail')
      writeFileSync(join(repo, 'b1.txt'), 'b1\n')
      writeFileSync(join(repo, 'b2.txt'), 'b2\n')
      symlinkSync('b1.txt', join(repo, 'restore-link.txt'))
      await projects.open(repo)
      await withPlatform('win32', async () => {
        await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-win-rollback' })
        unlinkSync(join(repo, 'restore-link.txt'))
        symlinkSync('b2.txt', join(repo, 'restore-link.txt'))
        const end = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-win-rollback' })
        const abs = join(repo, 'restore-link.txt')
        const installSource = join(repo, '.ide-ai-restore-rollback-test.tmp')
        /* 第一次（安装 temp）失败；第二次（备份 → 原路径回滚）再失败。 */
        const original = fsp.rename
        let installFailed = false
        let rollbackFailed = false
        fsp.rename = async (source, target, ...rest) => {
          if (resolve(target) === resolve(abs) && basename(source).startsWith('.ide-ai-restore-') && !basename(source).includes('backup') && !installFailed) {
            installFailed = true
            const error = new Error('injected install failure')
            error.code = 'EIO'
            throw error
          }
          if (resolve(target) === resolve(abs) && basename(source).startsWith('.ide-ai-restore-backup-') && !rollbackFailed) {
            rollbackFailed = true
            const error = new Error('injected rollback failure')
            error.code = 'EIO'
            throw error
          }
          return await original(source, target, ...rest)
        }
        syncBuiltinESMExports()
        let error = null
        try {
          await call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId })
        } catch (caught) {
          error = caught
        } finally {
          fsp.rename = original
          syncBuiltinESMExports()
        }
        const backups = readdirSync(repo).filter((name) => name.startsWith('.ide-ai-restore-backup-'))
        let backupLink = null
        try { backupLink = readlinkSync(join(repo, backups[0])) } catch {}
        check('回滚失败必须显式报错并保留备份', error !== null && error.code === 'turn-restore-failed' && installFailed && rollbackFailed && error.message.includes('回滚') && !existsSync(abs) && backups.length === 1 && backupLink === 'b2.txt' && !existsSync(installSource), JSON.stringify({ code: error?.code, message: error?.message, installFailed, rollbackFailed, backups, backupLink }))
      })
    }

    if (process.platform !== 'win32') {
      const repo = repoDir('posix-restore-rename')
      writeFileSync(join(repo, 'plain.txt'), 'base\n')
      await projects.open(repo)
      await call(router, 'ai.turnBegin', { root: repo, sessionId: 'session-posix-normal' })
      writeFileSync(join(repo, 'plain.txt'), 'ai\n')
      const end = await call(router, 'ai.turnEnd', { root: repo, sessionId: 'session-posix-normal' })
      const calls = []
      const original = fsp.rename
      fsp.rename = async (source, target, ...rest) => {
        calls.push(basename(source))
        return await original(source, target, ...rest)
      }
      syncBuiltinESMExports()
      let restore = null
      try {
        restore = await call(router, 'ai.turnRestore', { root: repo, turnId: end.turn.turnId })
      } finally {
        fsp.rename = original
        syncBuiltinESMExports()
      }
      const restoreCalls = calls.filter((name) => name.startsWith('.ide-ai-restore-'))
      check('POSIX 恢复普通文件仍走正常 rename，不创建备份', restore?.ok === true && readFileSync(join(repo, 'plain.txt'), 'utf8') === 'base\n' && restoreCalls.length === 1 && !restoreCalls[0].includes('backup'), JSON.stringify({ restore, restoreCalls }))
    }
  } finally {
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldUserProfile
    rmSync(temp, { recursive: true, force: true })
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

await main()
