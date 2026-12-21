#!/usr/bin/env node
/**
 * 审计落地回归：git 超时杀整棵进程树（git()/gitSpawn）、samePath 用 realpath 区分大小写卷。
 * 用法：node scripts/selftest-audit-landing.mjs
 */
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { git, gitSpawn, samePath } from '../host/git.js'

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

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const temp = mkdtempSync(join(tmpdir(), 'dsh-audit-landing-'))
const oldPath = process.env.PATH
/* 超时杀进程树依赖 POSIX 进程组 + /bin/sh 假 git；Windows 上 detached 与 kill 语义不同，跳过。 */
const canKillTree = process.platform !== 'win32' && existsSync('/bin/sh')
try {
  /* ── 1. git() 超时：杀掉 git 派生的孙进程（ssh/凭据 helper 同类） ── */
  if (canKillTree) {
    console.log('git() 超时杀进程树')
    const bin = join(temp, 'bin')
    mkdirSync(bin)
    const gcFile = join(temp, 'git-grandchild.pid')
    writeFileSync(join(bin, 'git'), `#!/bin/sh
sleep 30 &
echo $! > "${gcFile}"
sleep 30
`, { mode: 0o755 })
    process.env.PATH = `${bin}:${oldPath}`

    let timeoutErr = null
    const started = Date.now()
    try {
      await git(temp, ['status'], 1000)
    } catch (error) {
      timeoutErr = error
    }
    const elapsed = Date.now() - started
    process.env.PATH = oldPath
    let gcPid = NaN
    for (let i = 0; i < 20 && Number.isNaN(gcPid); i += 1) {
      try {
        gcPid = Number(readFileSync(gcFile, 'utf8').trim())
      } catch {
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    await new Promise((r) => setTimeout(r, 150))
    check('git() 超时以 git-failed 快速返回', timeoutErr?.code === 'git-failed' && elapsed < 3000, `code=${timeoutErr?.code} elapsed=${elapsed}`)
    check('git() 超时杀掉 git 派生的孙进程', Number.isInteger(gcPid) && !alive(gcPid), `grandchild=${gcPid} alive=${alive(gcPid)}`)

  /* ── 2. gitSpawn() 超时：同样杀掉孙进程 ── */
    console.log('gitSpawn() 超时杀进程树')
    const gcFile2 = join(temp, 'gitspawn-grandchild.pid')
    writeFileSync(join(bin, 'git'), `#!/bin/sh
sleep 30 &
echo $! > "${gcFile2}"
sleep 30
`, { mode: 0o755 })
    process.env.PATH = `${bin}:${oldPath}`
    let spawnErr = null
    try {
      await gitSpawn(temp, ['status'], Buffer.alloc(0), 1000)
    } catch (error) {
      spawnErr = error
    }
    process.env.PATH = oldPath
    let gcPid2 = NaN
    for (let i = 0; i < 20 && Number.isNaN(gcPid2); i += 1) {
      try {
        gcPid2 = Number(readFileSync(gcFile2, 'utf8').trim())
      } catch {
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    await new Promise((r) => setTimeout(r, 150))
    check('gitSpawn() 超时以 git-failed 返回', spawnErr?.code === 'git-failed', `code=${spawnErr?.code}`)
    check('gitSpawn() 超时杀掉孙进程', Number.isInteger(gcPid2) && !alive(gcPid2), `grandchild=${gcPid2} alive=${alive(gcPid2)}`)
  }

  /* ── 3. samePath 用 realpath：默认卷大小写差异仍判同一，不同路径仍判不同 ── */
  console.log('samePath 大小写与路径区分')
  const d = join(temp, 'CaseDir')
  mkdirSync(d)
  writeFileSync(join(d, 'File.TXT'), 'x')
  const mixed = join(d, 'File.TXT')
  const folded = join(d, 'file.txt')
  const caseInsensitiveFs = existsSync(folded)
  check('samePath 同一路径不同大小写按文件系统判定', caseInsensitiveFs ? samePath(mixed, folded) : !samePath(mixed, folded), `${mixed} vs ${folded}`)
  check('samePath 不同路径判不同', !samePath(mixed, join(temp, 'Other')))
  check('samePath 相同字符串判同一', samePath(mixed, mixed))
  check('samePath 不存在的不同路径判不同', !samePath(join(temp, 'missing1'), join(temp, 'missing2')))
} finally {
  if (oldPath === undefined) delete process.env.PATH
  else process.env.PATH = oldPath
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
