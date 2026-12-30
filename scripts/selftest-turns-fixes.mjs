#!/usr/bin/env node
/**
 * 回合快照/恢复缺陷回归：
 * 1) 工作区存在不可读或非常规文件时，begin/end 不失败，快照记录 unsupported 且不误判为新增、
 *    不把无法还原的基线文件静默删除；
 * 2) 写回失败或 manifest 写入失败后目标仍保持可重试状态，重试可完成恢复。
 * 用法：node scripts/selftest-turns-fixes.mjs
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { ProjectRegistry } from '../host/context.js'
import * as turns from '../host/turns.js'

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

function manifestPath(fakeHome, root, turnId) {
  const normalized = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const key = createHash('sha256').update(normalized).digest('hex').slice(0, 24)
  return join(fakeHome, '.dsh', 'ide-code', 'turns', 'roots', key, `${turnId}.json`)
}

function armFs(name, predicate, message) {
  const original = fsp[name]
  let injected = false
  fsp[name] = async (...args) => {
    if (!injected && predicate(...args)) {
      injected = true
      const error = new Error(message)
      error.code = 'EIO'
      throw error
    }
    return await original(...args)
  }
  syncBuiltinESMExports()
  return () => {
    fsp[name] = original
    syncBuiltinESMExports()
  }
}

function errorDetail(error) {
  return error === null || error === undefined ? 'no error' : `${error.code ?? ''}: ${error.message}`
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: dir })
}

async function main() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-turns-fixes-')))
  const fakeHome = join(temp, 'home')
  mkdirSync(fakeHome)
  const oldHome = process.env.HOME
  const oldUserProfile = process.env.USERPROFILE
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  const projects = new ProjectRegistry()
  const router = makeRouter()
  turns.register(router, { projects })

  try {
    /* ── 0. 崩溃/关页遗留的回合按 abandon 收尾：不生成 AI 改动，撤销被拒 ── */
    const abandonRepo = join(temp, 'abandoned turn')
    mkdirSync(abandonRepo)
    writeFileSync(join(abandonRepo, 'note.txt'), 'base\n')
    await projects.open(abandonRepo)
    const abandonBegin = await call(router, 'ai.turnBegin', { root: abandonRepo, sessionId: 'session-abandon' })
    check('abandon: turn begins', abandonBegin?.active === true, JSON.stringify(abandonBegin))
    writeFileSync(join(abandonRepo, 'note.txt'), 'user edit after restart\n')
    const abandonResult = await call(router, 'ai.turnAbandon', { root: abandonRepo, sessionId: 'session-abandon', turnId: abandonBegin.turn.turnId })
    check('abandon: active pointer released', abandonResult?.active === false, JSON.stringify(abandonResult))
    const abandonState = await call(router, 'ai.turnState', { root: abandonRepo })
    check('abandon: no active turn remains', Array.isArray(abandonState?.active) && abandonState.active.length === 0, JSON.stringify(abandonState?.active))
    /* 收尾写完非 active 清单后进程被杀：active 指针指向一个已完成回合，sweep 必须清掉它 */
    const ghostActiveDir = join(dirname(manifestPath(fakeHome, abandonRepo, abandonBegin.turn.turnId)), 'active')
    mkdirSync(ghostActiveDir, { recursive: true })
    const ghostPointer = join(ghostActiveDir, `${createHash('sha256').update('session-abandon').digest('hex').slice(0, 24)}.json`)
    writeFileSync(ghostPointer, JSON.stringify({ turnId: abandonBegin.turn.turnId, sessionId: 'session-abandon', startedAt: Date.now(), at: Date.now() }))
    const ghostState = await call(router, 'ai.turnState', { root: abandonRepo })
    check('ghost pointer to finished turn is swept', Array.isArray(ghostState?.active) && ghostState.active.length === 0 && !existsSync(ghostPointer), JSON.stringify({ active: ghostState?.active, pointerExists: existsSync(ghostPointer) }))
    const abandonRestore = await call(router, 'ai.turnRestore', { root: abandonRepo, turnId: abandonBegin.turn.turnId }).then(() => null, (error) => error)
    check('abandon: restore refused with turn-abandoned', abandonRestore?.code === 'turn-abandoned', errorDetail(abandonRestore))
    check('abandon: user content untouched', readFileSync(join(abandonRepo, 'note.txt'), 'utf8') === 'user edit after restart\n', readFileSync(join(abandonRepo, 'note.txt'), 'utf8'))

    /* ── 1. 不可读文件不阻断快照；未变化时不误报，其他文件可正常撤销 ── */
    const unreadableRepo = join(temp, 'unreadable unchanged')
    mkdirSync(unreadableRepo)
    writeFileSync(join(unreadableRepo, 'good.txt'), 'good-base\n')
    writeFileSync(join(unreadableRepo, 'locked.txt'), 'locked-base\n')
    chmodSync(join(unreadableRepo, 'locked.txt'), 0o000)
    let lockedUnreadable = false
    try {
      readFileSync(join(unreadableRepo, 'locked.txt'))
    } catch (error) {
      lockedUnreadable = error?.code === 'EACCES' || error?.code === 'EPERM'
    }
    await projects.open(unreadableRepo)
    let unreadableBegin = null
    let unreadableBeginError = null
    try {
      unreadableBegin = await call(router, 'ai.turnBegin', { root: unreadableRepo, sessionId: 'session-unreadable' })
    } catch (error) {
      unreadableBeginError = error
    }
    check('unreadable file: turn begin still succeeds', unreadableBeginError === null && unreadableBegin?.active === true, errorDetail(unreadableBeginError) + (unreadableBeginError === null ? JSON.stringify(unreadableBegin) : ''))
    if (lockedUnreadable) {
      if (unreadableBegin !== null) {
        const manifest = JSON.parse(readFileSync(manifestPath(fakeHome, unreadableRepo, unreadableBegin.turn.turnId), 'utf8'))
        const entry = manifest.baseline?.['locked.txt']
        check('unreadable baseline recorded as unsupported with error code', entry?.unsupported === 'unreadable' && entry?.code === 'EACCES', JSON.stringify(entry))
      } else {
        check('unreadable baseline recorded as unsupported with error code', false, 'begin failed')
      }
    } else {
      console.log('  skip unreadable baseline marker (platform/uid cannot enforce chmod 000)')
    }
    if (unreadableBegin !== null) {
      writeFileSync(join(unreadableRepo, 'good.txt'), 'good-ai\n')
      let unreadableEnd = null
      let unreadableEndError = null
      try {
        unreadableEnd = await call(router, 'ai.turnEnd', { root: unreadableRepo, sessionId: 'session-unreadable' })
      } catch (error) {
        unreadableEndError = error
      }
      const unreadableFiles = unreadableEnd?.turn?.files ?? []
      check('unchanged unreadable file does not fail turn end or appear changed', unreadableEndError === null && unreadableFiles.length === 1 && unreadableFiles[0].path === 'good.txt' && unreadableFiles[0].status === 'M', errorDetail(unreadableEndError) + JSON.stringify(unreadableFiles))
      if (unreadableEnd !== null) {
        let unreadableRestore = null
        let unreadableRestoreError = null
        try {
          unreadableRestore = await call(router, 'ai.turnRestore', { root: unreadableRepo, turnId: unreadableEnd.turn.turnId })
        } catch (error) {
          unreadableRestoreError = error
        }
        check('restore succeeds beside unchanged unreadable file and preserves it', unreadableRestoreError === null && unreadableRestore?.ok === true && readFileSync(join(unreadableRepo, 'good.txt'), 'utf8') === 'good-base\n' && existsSync(join(unreadableRepo, 'locked.txt')), errorDetail(unreadableRestoreError) + JSON.stringify(unreadableRestore))
      } else {
        check('restore succeeds beside unchanged unreadable file and preserves it', false, 'turn end failed')
      }
    } else {
      check('unchanged unreadable file does not fail turn end or appear changed', false, 'begin failed')
      check('restore succeeds beside unchanged unreadable file and preserves it', false, 'begin failed')
    }
    chmodSync(join(unreadableRepo, 'locked.txt'), 0o644)

    /* ── 2. 不可读基线后来可读并被改动：状态 M 而非 A，撤销拒绝且不删除 ── */
    const changedRepo = join(temp, 'unreadable changed')
    mkdirSync(changedRepo)
    writeFileSync(join(changedRepo, 'good.txt'), 'good-base\n')
    writeFileSync(join(changedRepo, 'locked.txt'), 'locked-base\n')
    chmodSync(join(changedRepo, 'locked.txt'), 0o000)
    await projects.open(changedRepo)
    let changedBegin = null
    let changedBeginError = null
    try {
      changedBegin = await call(router, 'ai.turnBegin', { root: changedRepo, sessionId: 'session-changed' })
    } catch (error) {
      changedBeginError = error
    }
    check('unreadable baseline later changed: turn begin succeeds', changedBeginError === null && changedBegin?.active === true, errorDetail(changedBeginError))
    if (changedBegin !== null) {
      chmodSync(join(changedRepo, 'locked.txt'), 0o644)
      writeFileSync(join(changedRepo, 'locked.txt'), 'locked-ai\n')
      writeFileSync(join(changedRepo, 'good.txt'), 'good-ai\n')
      let changedEnd = null
      let changedEndError = null
      try {
        changedEnd = await call(router, 'ai.turnEnd', { root: changedRepo, sessionId: 'session-changed' })
      } catch (error) {
        changedEndError = error
      }
      const changedFiles = changedEnd?.turn?.files ?? []
      const lockedChange = changedFiles.find((item) => item.path === 'locked.txt')
      check('readable-after-unreadable baseline is modified, not added', changedEndError === null && lockedChange?.status === 'M' && lockedChange?.unsupported === 'unreadable' && lockedChange?.code === 'EACCES', errorDetail(changedEndError) + JSON.stringify(changedFiles))
      if (changedEnd !== null) {
        let changedRestoreError = null
        try {
          await call(router, 'ai.turnRestore', { root: changedRepo, turnId: changedEnd.turn.turnId })
        } catch (error) {
          changedRestoreError = error
        }
        check('restore refuses unknown unreadable baseline without deleting or partially mutating files', changedRestoreError?.code === 'turn-restore-failed' && String(changedRestoreError.message).includes('不可读') && readFileSync(join(changedRepo, 'locked.txt'), 'utf8') === 'locked-ai\n' && readFileSync(join(changedRepo, 'good.txt'), 'utf8') === 'good-ai\n', errorDetail(changedRestoreError))
      } else {
        check('restore refuses unknown unreadable baseline without deleting or partially mutating files', false, 'turn end failed')
      }
    } else {
      check('readable-after-unreadable baseline is modified, not added', false, 'begin failed')
      check('restore refuses unknown unreadable baseline without deleting or partially mutating files', false, 'begin failed')
    }

    /* ── 3. 基线普通文件、AI 改成软链：写回失败保留软链，重试恢复文件与权限 ── */
    const fileRepo = join(temp, 'restore retry file')
    mkdirSync(fileRepo)
    const fileTarget = join(fileRepo, 'target.txt')
    const fileLinkDest = join(fileRepo, 'link-dest.txt')
    writeFileSync(fileTarget, 'file-base\n')
    chmodSync(fileTarget, 0o600)
    writeFileSync(fileLinkDest, 'link dest stays\n')
    initGitRepo(fileRepo)
    execFileSync('git', ['add', 'target.txt', 'link-dest.txt'], { cwd: fileRepo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: fileRepo })
    await projects.open(fileRepo)
    await call(router, 'ai.turnBegin', { root: fileRepo, sessionId: 'session-file' })
    rmSync(fileTarget)
    symlinkSync('link-dest.txt', fileTarget)
    const fileEnd = await call(router, 'ai.turnEnd', { root: fileRepo, sessionId: 'session-file' })
    const fileTurnId = fileEnd.turn.turnId
    let disarmWrite = armFs(
      'writeFile',
      (file) => typeof file === 'string' && file.includes('.ide-ai-restore-'),
      'injected restore write failure',
    )
    let fileRestoreError = null
    try {
      await call(router, 'ai.turnRestore', { root: fileRepo, turnId: fileTurnId })
    } catch (error) {
      fileRestoreError = error
    } finally {
      disarmWrite()
    }
    check('failed write-back reports turn-restore-failed', fileRestoreError?.code === 'turn-restore-failed' && String(fileRestoreError.message).includes('injected restore write failure'), errorDetail(fileRestoreError))
    let fileStillLink = false
    try {
      fileStillLink = lstatSync(fileTarget).isSymbolicLink() && readlinkSync(fileTarget) === 'link-dest.txt'
    } catch (error) {
      fileStillLink = false
    }
    check('failed write-back keeps original symlink in place', fileStillLink)
    let fileRetry = null
    let fileRetryError = null
    try {
      fileRetry = await call(router, 'ai.turnRestore', { root: fileRepo, turnId: fileTurnId })
    } catch (error) {
      fileRetryError = error
    }
    let fileRetryIsFile = false
    let fileRetryContent = null
    let fileModeOk = false
    try {
      fileRetryIsFile = lstatSync(fileTarget).isFile()
      fileRetryContent = readFileSync(fileTarget, 'utf8')
      fileModeOk = process.platform === 'win32' || (statSync(fileTarget).mode & 0o777) === 0o600
    } catch {}
    check('retry after failed write-back restores baseline file content and mode', fileRetryError === null && fileRetry?.ok === true && fileRetry?.status === 'restored' && fileRetryIsFile && fileRetryContent === 'file-base\n' && fileModeOk && readFileSync(fileLinkDest, 'utf8') === 'link dest stays\n', errorDetail(fileRetryError) + JSON.stringify(fileRetry))
    check('no restore temp files remain after file retry', readdirSync(fileRepo).every((name) => !name.startsWith('.ide-ai-restore-')), JSON.stringify(readdirSync(fileRepo)))

    /* ── 4. 基线软链、AI 改成普通文件：建链失败保留原文件，重试恢复软链 ── */
    const linkRepo = join(temp, 'restore retry link')
    mkdirSync(linkRepo)
    const linkTarget = join(linkRepo, 'link-path')
    const linkDest = join(linkRepo, 'link-dest.txt')
    writeFileSync(linkDest, 'dest stays\n')
    symlinkSync('link-dest.txt', linkTarget)
    initGitRepo(linkRepo)
    execFileSync('git', ['add', 'link-path', 'link-dest.txt'], { cwd: linkRepo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: linkRepo })
    await projects.open(linkRepo)
    await call(router, 'ai.turnBegin', { root: linkRepo, sessionId: 'session-link' })
    rmSync(linkTarget)
    writeFileSync(linkTarget, 'ai file\n')
    const linkEnd = await call(router, 'ai.turnEnd', { root: linkRepo, sessionId: 'session-link' })
    const linkTurnId = linkEnd.turn.turnId
    let disarmSymlink = armFs(
      'symlink',
      (target, path) => String(path).includes('link-path') || String(path).includes('.ide-ai-restore-'),
      'injected restore symlink failure',
    )
    let linkRestoreError = null
    try {
      await call(router, 'ai.turnRestore', { root: linkRepo, turnId: linkTurnId })
    } catch (error) {
      linkRestoreError = error
    } finally {
      disarmSymlink()
    }
    check('failed link recreation reports turn-restore-failed', linkRestoreError?.code === 'turn-restore-failed' && String(linkRestoreError.message).includes('injected restore symlink failure'), errorDetail(linkRestoreError))
    let linkFileKept = false
    try {
      linkFileKept = lstatSync(linkTarget).isFile() && readFileSync(linkTarget, 'utf8') === 'ai file\n'
    } catch (error) {
      linkFileKept = false
    }
    check('failed link recreation keeps original regular file in place', linkFileKept)
    let linkRetry = null
    let linkRetryError = null
    try {
      linkRetry = await call(router, 'ai.turnRestore', { root: linkRepo, turnId: linkTurnId })
    } catch (error) {
      linkRetryError = error
    }
    let linkRestored = false
    try {
      linkRestored = lstatSync(linkTarget).isSymbolicLink() && readlinkSync(linkTarget) === 'link-dest.txt'
    } catch (error) {
      linkRestored = false
    }
    check('retry after failed link recreation restores baseline symlink', linkRetryError === null && linkRetry?.ok === true && linkRetry?.status === 'restored' && linkRestored && readFileSync(linkDest, 'utf8') === 'dest stays\n', errorDetail(linkRetryError) + JSON.stringify(linkRetry))
    check('no restore temp files remain after link retry', readdirSync(linkRepo).every((name) => !name.startsWith('.ide-ai-restore-')), JSON.stringify(readdirSync(linkRepo)))

    /* ── 5. 文件已落盘但 manifest 保存失败：重试按幂等识别为已恢复 ── */
    const manifestRepo = join(temp, 'restore retry manifest')
    mkdirSync(manifestRepo)
    const manifestTarget = join(manifestRepo, 'a.txt')
    writeFileSync(manifestTarget, 'manifest-base\n')
    await projects.open(manifestRepo)
    await call(router, 'ai.turnBegin', { root: manifestRepo, sessionId: 'session-manifest' })
    writeFileSync(manifestTarget, 'manifest-ai\n')
    const manifestEnd = await call(router, 'ai.turnEnd', { root: manifestRepo, sessionId: 'session-manifest' })
    const manifestTurnId = manifestEnd.turn.turnId
    const disarmManifest = armFs(
      'rename',
      (source, dest) => typeof dest === 'string' && dest.endsWith(`${manifestTurnId}.json`),
      'injected manifest rename failure',
    )
    let manifestRestoreError = null
    try {
      await call(router, 'ai.turnRestore', { root: manifestRepo, turnId: manifestTurnId })
    } catch (error) {
      manifestRestoreError = error
    } finally {
      disarmManifest()
    }
    let manifestAfterFailure = null
    try {
      manifestAfterFailure = JSON.parse(readFileSync(manifestPath(fakeHome, manifestRepo, manifestTurnId), 'utf8'))
    } catch {
      manifestAfterFailure = null
    }
    check('manifest write failure happens after baseline file is written', manifestRestoreError !== null && readFileSync(manifestTarget, 'utf8') === 'manifest-base\n' && Array.isArray(manifestAfterFailure?.restoredPaths) && manifestAfterFailure.restoredPaths.length === 0, errorDetail(manifestRestoreError) + JSON.stringify(manifestAfterFailure?.restoredPaths))
    let manifestRetry = null
    let manifestRetryError = null
    try {
      manifestRetry = await call(router, 'ai.turnRestore', { root: manifestRepo, turnId: manifestTurnId })
    } catch (error) {
      manifestRetryError = error
    }
    const manifestState = await call(router, 'ai.turnState', { root: manifestRepo })
    check('retry reconciles already-restored file and marks turn restored', manifestRetryError === null && manifestRetry?.ok === true && manifestRetry?.status === 'restored' && readFileSync(manifestTarget, 'utf8') === 'manifest-base\n' && manifestState.last?.status === 'restored' && manifestState.last?.files?.find((item) => item.path === 'a.txt')?.restored === true, errorDetail(manifestRetryError) + JSON.stringify(manifestRetry))

    /* ── 6. 不可读目录：记录子树不可确认，目录恢复可读后不把其中文件当新增删除 ── */
    const dirRepo = join(temp, 'unreadable dir workspace')
    mkdirSync(dirRepo)
    mkdirSync(join(dirRepo, 'locked-dir'))
    writeFileSync(join(dirRepo, 'locked-dir', 'hidden.txt'), 'hidden-base\n')
    writeFileSync(join(dirRepo, 'good.txt'), 'good-base\n')
    chmodSync(join(dirRepo, 'locked-dir'), 0o000)
    await projects.open(dirRepo)
    let dirBegin = null
    let dirBeginError = null
    try {
      dirBegin = await call(router, 'ai.turnBegin', { root: dirRepo, sessionId: 'session-dir' })
    } catch (error) {
      dirBeginError = error
    }
    check('unreadable directory: turn begin still succeeds', dirBeginError === null && dirBegin?.active === true, errorDetail(dirBeginError))
    if (dirBegin !== null) {
      const dirBaseline = JSON.parse(readFileSync(manifestPath(fakeHome, dirRepo, dirBegin.turn.turnId), 'utf8')).baseline
      check('unreadable directory recorded as unsupported dir marker', dirBaseline?.['locked-dir']?.unsupported === 'unreadable-dir' && dirBaseline?.['locked-dir']?.code === 'EACCES', JSON.stringify(dirBaseline?.['locked-dir']))
      chmodSync(join(dirRepo, 'locked-dir'), 0o755)
      writeFileSync(join(dirRepo, 'locked-dir', 'hidden.txt'), 'hidden-ai\n')
      writeFileSync(join(dirRepo, 'locked-dir', 'new-ai.txt'), 'new-ai\n')
      writeFileSync(join(dirRepo, 'good.txt'), 'good-ai\n')
      const dirEnd = await call(router, 'ai.turnEnd', { root: dirRepo, sessionId: 'session-dir' })
      const dirFiles = dirEnd.turn?.files ?? []
      const dirByPath = Object.fromEntries(dirFiles.map((item) => [item.path, item]))
      check('descendants of previously unreadable directory are conservative modified entries', dirByPath['locked-dir/hidden.txt']?.status === 'M' && dirByPath['locked-dir/hidden.txt']?.unsupported === 'unreadable-dir' && dirByPath['locked-dir/new-ai.txt']?.status === 'M' && dirByPath['locked-dir'] === undefined, JSON.stringify(dirFiles))
      let dirRestoreError = null
      try {
        await call(router, 'ai.turnRestore', { root: dirRepo, turnId: dirEnd.turn.turnId })
      } catch (error) {
        dirRestoreError = error
      }
      check('restore refuses unreadable baseline directory without deleting its files or mutating siblings', dirRestoreError?.code === 'turn-restore-failed' && readFileSync(join(dirRepo, 'locked-dir', 'hidden.txt'), 'utf8') === 'hidden-ai\n' && readFileSync(join(dirRepo, 'locked-dir', 'new-ai.txt'), 'utf8') === 'new-ai\n' && readFileSync(join(dirRepo, 'good.txt'), 'utf8') === 'good-ai\n', errorDetail(dirRestoreError))
    } else {
      check('unreadable directory recorded as unsupported dir marker', false, 'begin failed')
      check('descendants of previously unreadable directory are conservative modified entries', false, 'begin failed')
      check('restore refuses unreadable baseline directory without deleting its files or mutating siblings', false, 'begin failed')
    }

    /* ── 7. 非常规文件（gitlink 指向目录）记录为 unsupported，不参与改动/撤销 ── */
    const specialRepo = join(temp, 'special workspace')
    mkdirSync(specialRepo)
    initGitRepo(specialRepo)
    mkdirSync(join(specialRepo, 'sub'))
    execFileSync('git', ['update-index', '--add', '--cacheinfo', '160000,1111111111111111111111111111111111111111,sub'], { cwd: specialRepo })
    await projects.open(specialRepo)
    const specialBegin = await call(router, 'ai.turnBegin', { root: specialRepo, sessionId: 'session-special' })
    const specialManifest = JSON.parse(readFileSync(manifestPath(fakeHome, specialRepo, specialBegin.turn.turnId), 'utf8'))
    check('non-regular tracked path recorded as unsupported special entry', specialManifest.baseline?.sub?.unsupported === 'special', JSON.stringify(specialManifest.baseline?.sub))
    const specialEnd = await call(router, 'ai.turnEnd', { root: specialRepo, sessionId: 'session-special' })
    check('unchanged special path is not listed as changed', specialEnd.turn?.files?.length === 0, JSON.stringify(specialEnd.turn?.files))

    /* ── 8. git 忽略目录即使不可读也不进入快照标记，ignore 规则不退化 ── */
    const ignoredRepo = join(temp, 'ignored unreadable dir')
    mkdirSync(ignoredRepo)
    initGitRepo(ignoredRepo)
    writeFileSync(join(ignoredRepo, '.gitignore'), 'ignored-dir/\n')
    writeFileSync(join(ignoredRepo, 'tracked.txt'), 'tracked\n')
    mkdirSync(join(ignoredRepo, 'ignored-dir'))
    writeFileSync(join(ignoredRepo, 'ignored-dir', 'secret.txt'), 'ignored secret\n')
    execFileSync('git', ['add', '.gitignore', 'tracked.txt'], { cwd: ignoredRepo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: ignoredRepo })
    chmodSync(join(ignoredRepo, 'ignored-dir'), 0o000)
    await projects.open(ignoredRepo)
    const ignoredBegin = await call(router, 'ai.turnBegin', { root: ignoredRepo, sessionId: 'session-ignored' })
    const ignoredManifest = JSON.parse(readFileSync(manifestPath(fakeHome, ignoredRepo, ignoredBegin.turn.turnId), 'utf8'))
    check('ignored unreadable directory is not recorded as an unsupported snapshot entry', ignoredManifest.baseline?.['ignored-dir'] === undefined && ignoredManifest.baseline?.['tracked.txt']?.hash !== undefined, JSON.stringify(ignoredManifest.baseline?.['ignored-dir']))
    const ignoredEnd = await call(router, 'ai.turnEnd', { root: ignoredRepo, sessionId: 'session-ignored' })
    check('ignored unreadable directory does not produce changed files', ignoredEnd.turn?.files?.length === 0, JSON.stringify(ignoredEnd.turn?.files))
    /* ── 9. 超过 2MB 的文件记 oversize：不整读、不落 blob、不参与撤销 ── */
    const bigRepo = join(temp, 'oversize workspace')
    mkdirSync(bigRepo)
    initGitRepo(bigRepo)
    writeFileSync(join(bigRepo, 'small.txt'), 'small-base\n')
    /* 2MB + 1：越过快照上限一点点，整读即失败点所在 */
    writeFileSync(join(bigRepo, 'big.txt'), 'A'.repeat(2 * 1024 * 1024 + 1))
    execFileSync('git', ['add', 'small.txt', 'big.txt'], { cwd: bigRepo })
    execFileSync('git', ['commit', '-q', '-m', 'big'], { cwd: bigRepo })
    const blobsBefore = existsSync(join(fakeHome, '.dsh', 'ide-code', 'turns', 'blobs'))
      ? readdirSync(join(fakeHome, '.dsh', 'ide-code', 'turns', 'blobs')).length
      : 0
    await projects.open(bigRepo)
    const bigBegin = await call(router, 'ai.turnBegin', { root: bigRepo, sessionId: 'session-big' })
    const bigManifest = JSON.parse(readFileSync(manifestPath(fakeHome, bigRepo, bigBegin.turn.turnId), 'utf8'))
    check('oversize file recorded as unsupported: oversize', bigManifest.baseline?.['big.txt']?.unsupported === 'oversize', JSON.stringify(bigManifest.baseline?.['big.txt']))
    const blobsAfter = existsSync(join(fakeHome, '.dsh', 'ide-code', 'turns', 'blobs'))
      ? readdirSync(join(fakeHome, '.dsh', 'ide-code', 'turns', 'blobs')).length
      : 0
    /* 只应新增 small.txt 一份内容块；big.txt 一个字节都不进 blob */
    check('oversize file writes no blob', blobsAfter - blobsBefore === 1, `before=${blobsBefore} after=${blobsAfter}`)
    const bigEnd = await call(router, 'ai.turnEnd', { root: bigRepo, sessionId: 'session-big' })
    check('unchanged oversize file is not listed as changed', bigEnd.turn?.files?.length === 0, JSON.stringify(bigEnd.turn?.files))
    const bigRestore = await call(router, 'ai.turnRestore', { root: bigRepo, turnId: bigBegin.turn.turnId }).then(() => null, (error) => error)
    check('restore of a turn with only unchanged oversize file either no-ops or refuses',
      bigRestore === null || bigRestore.code === 'turn-restore-failed', errorDetail(bigRestore))
    check('oversize file content untouched by restore attempt',
      statSync(join(bigRepo, 'big.txt')).size === 2 * 1024 * 1024 + 1, 'size changed')
  } finally {
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldUserProfile
    try {
      chmodSync(join(temp, 'unreadable unchanged', 'locked.txt'), 0o644)
    } catch {}
    try {
      chmodSync(join(temp, 'unreadable changed', 'locked.txt'), 0o644)
    } catch {}
    try {
      chmodSync(join(temp, 'unreadable dir workspace', 'locked-dir'), 0o755)
    } catch {}
    try {
      chmodSync(join(temp, 'ignored unreadable dir', 'ignored-dir'), 0o755)
    } catch {}
    syncBuiltinESMExports()
    rmSync(temp, { recursive: true, force: true })
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

await main()
