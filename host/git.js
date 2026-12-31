/**
 * Git 能力：状态、暂存/取消暂存、提交、差异、日志。
 * 用系统 git 命令（node:child_process），不需要 node 依赖。
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ApiError, badRequest, missingArgument, invalidArgument } from './context.js'
import { gitEnv } from './git-env.js'
import { isUtf8, moveToTrash } from './fs.js'
import { killProcessTree } from './process-utils.js'

const MAX_BUFFER = 32 * 1024 * 1024

/** 路径是否位于 root 内（Windows 盘符/斜杠/大小写可能不一致，统一 resolve 后比较）。 */
function within(root, target) {
  const rel = relative(root, target)
  return rel === '' || rel === '.' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function samePath(a, b) {
  const left = resolve(a)
  const right = resolve(b)
  if (left === right) return true
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase()
  /* macOS 默认卷大小写不敏感、APFS 也可格式化为敏感卷；realpath 会归一到磁盘实际大小写，
     敏感卷上 Foo/foo 是不同路径则保持不同。路径不存在时抛错→按不同处理（安全侧：拒绝操作）。 */
  try {
    return realpathSync.native(left) === realpathSync.native(right)
  } catch {
    return false
  }
}

/** 解析软链/junction 后的真实路径；路径尚未创建时退回 resolve，供目录比较用。 */
async function canonicalPath(target) {
  const full = resolve(target)
  try {
    return await realpath(full)
  } catch {
    return full
  }
}

/** IDE 自己管理的 worktree 只落在用户目录下的固定根，删除时也必须在这里。 */
async function managedWorktreeRoot() {
  return canonicalPath(join(homedir(), '.dsh', 'ide-code', 'worktrees'))
}

function withinManaged(base, full) {
  return process.platform === 'win32' ? within(base.toLowerCase(), full.toLowerCase()) : within(base, full)
}

async function isManagedWorktreePath(target, base) {
  const root = base ?? await managedWorktreeRoot()
  return withinManaged(root, await canonicalPath(target))
}

/** 解析 git worktree list --porcelain；只有列表第一项是主工作树。 */
async function parseWorktreeList(text) {
  const records = []
  let current = null
  const flush = () => {
    if (current !== null && current.path !== '') records.push(current)
    current = null
  }
  for (const line of String(text).split(/\r?\n/)) {
    if (line === '') { flush(); continue }
    const space = line.indexOf(' ')
    const key = space === -1 ? line : line.slice(0, space)
    const value = space === -1 ? '' : line.slice(space + 1)
    if (key === 'worktree') {
      flush()
      current = { path: value, head: '', branch: '', detached: false, bare: false, locked: false, prunable: false }
    } else if (current !== null) {
      if (key === 'HEAD') current.head = value
      else if (key === 'branch') current.branch = value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value
      else if (key === 'detached') current.detached = true
      else if (key === 'bare') current.bare = true
      else if (key === 'locked') current.locked = true
      else if (key === 'prunable') current.prunable = true
    }
  }
  flush()
  const base = await managedWorktreeRoot()
  return Promise.all(records.map(async (record, index) => {
    const path = await canonicalPath(record.path)
    return {
      ...record,
      path,
      main: index === 0,
      managed: index > 0 && !record.bare && withinManaged(base, path),
    }
  }))
}

/** 仓库相对路径：拒绝绝对路径、驱动器名、Windows 分隔符、空段与 `..` 段；文件名里的 `..` 与 POSIX 字面反斜杠合法。 */
function isGitPath(path) {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) return false
  /* 反斜杠仅在 Windows 是分隔符；POSIX 下是合法文件名字面量，git pathspec 由 literal() 保护。 */
  if (process.platform === 'win32' && path.includes('\\')) return false
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
  return !path.split('/').some((part) => part === '..')
}

/** git pathspec 默认把 [ ] * ? 当通配符；字面文件名必须加 :(literal)，否则会命中错误文件造成误还原/误暂存。 */
function literal(path) {
  return `:(literal)${path}`
}

/** API 路径 → git 仓库根相对路径：工作区是仓库子目录时补上工作区前缀；嵌套仓库前缀为空。 */
function toGitPath(ctx, apiPath) {
  if (!isGitPath(apiPath)) return undefined
  return ctx.prefix === '' ? apiPath : `${ctx.prefix}/${apiPath}`
}

/** 批量路径先完整校验：非数组/空数组报 paths is required，任一项非法整批拒绝。 */
function toGitPaths(ctx, body) {
  if (!Array.isArray(body?.paths)) throw badRequest('paths is required')
  const paths = body.paths.map((item) => toGitPath(ctx, item))
  if (paths.some((item) => item === undefined)) throw invalidArgument('path')
  if (paths.length === 0) throw badRequest('paths is required')
  return paths
}

/** git 仓库根相对路径 → API 路径：工作区外的路径返回 undefined，调用方必须丢弃。 */
function toApiPath(ctx, gitPath) {
  if (ctx.prefix === '') return gitPath
  const head = `${ctx.prefix}/`
  if (!gitPath.startsWith(head)) return undefined
  const apiPath = gitPath.slice(head.length)
  return isGitPath(apiPath) ? apiPath : undefined
}

/** 无 path 的整仓操作限定在工作区内；前缀为空时保持原来的 `.`。 */
function scopePathspec(ctx) {
  return ctx.prefix === '' ? '.' : literal(ctx.prefix)
}

/**
 * 无 stdin 的 git 调用。用 spawn + detached（execFile 在 macOS 上忽略 detached，
 * 超时只杀直接子进程、留下 git 派生的 ssh/凭据 helper 孤儿），超时调 killProcessTree 杀整棵树。
 * 返回 UTF-8 stdout 字符串，错误语义与原 execFile 版保持一致。
 */
async function git(root, args, timeout = 30_000, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['-C', root, ...args], {
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    const out = []
    const err = []
    let bytes = 0
    let settled = false
    const onAbort = () => {
      killProcessTree(child)
      fail('git 操作已取消')
    }
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      if (error) rejectPromise(error)
      else resolvePromise(value)
    }
    const fail = (fallback) => {
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const raw = stderr !== '' ? stderr : stdout !== '' ? stdout : fallback
      // Node 的 "Command failed: git -C ..." 前缀没有信息量，去掉后只留 git 自己的输出
      const message = raw.replace(/^Command failed:[^\n]*\n?/u, '').trim() || raw
      finish(new ApiError('git-failed', message.slice(0, 4000), 400))
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      fail(`Command failed: git -C ${root} ${args.join(' ')}`)
    }, timeout)
    if (signal !== undefined && signal !== null) {
      if (signal.aborted === true) onAbort()
      else signal.addEventListener?.('abort', onAbort, { once: true })
    }
    child.on('error', (error) => {
      fail(String(error?.message ?? error))
    })
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BUFFER) {
        killProcessTree(child)
        fail(`git 输出超过 ${MAX_BUFFER} 字节`)
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BUFFER) {
        killProcessTree(child)
        fail(`git 输出超过 ${MAX_BUFFER} 字节`)
        return
      }
      err.push(chunk)
    })
    child.on('close', (code) => {
      if (code === 0) finish(null, Buffer.concat(out).toString('utf8'))
      else fail(`Command failed: git -C ${root} ${args.join(' ')}`)
    })
  })
}

/** 带 stdin 的 git 调用：保持 Buffer 字节不变（GBK/CRLF 文本的补丁不能被 UTF-8 解码破坏），跨平台不经 shell。 */
function gitSpawn(root, args, input, timeout = 30_000, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['-C', root, ...args], {
      env: gitEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      // detached 让 POSIX 上超时 killProcessTree 能对进程组发信号，连带 git 派生的 ssh/凭据 helper
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    const out = []
    const err = []
    let bytes = 0
    let settled = false
    const onAbort = () => {
      clearTimeout(timer)
      killProcessTree(child)
      finish(new ApiError('git-failed', 'git 操作已取消', 400))
    }
    const finish = (error, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      if (error) rejectPromise(error)
      else resolvePromise(value)
    }
    const timer = setTimeout(() => {
      /* Windows 上 git 会派生 ssh/凭据 helper；只杀直接子进程会留下孤儿。 */
      killProcessTree(child)
      finish(new ApiError('git-failed', 'git 操作超时，请重试', 400))
    }, timeout)
    const tooLarge = () => {
      clearTimeout(timer)
      killProcessTree(child)
      finish(new ApiError('git-failed', `git 输出超过 ${MAX_BUFFER} 字节`, 400))
    }
    if (signal !== undefined && signal !== null) {
      if (signal.aborted === true) onAbort()
      else signal.addEventListener?.('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BUFFER) { tooLarge(); return }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BUFFER) { tooLarge(); return }
      err.push(chunk)
    })
    child.stdin.on('error', () => { /* git 提前退出时忽略 EPIPE，错误以 close 的 stderr 为准 */ })
    child.on('error', (error) => {
      clearTimeout(timer)
      finish(new ApiError('git-failed', String(error?.message ?? error).slice(0, 4000), 400))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        finish(null, Buffer.concat(out))
        return
      }
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const raw = stderr !== '' ? stderr : stdout !== '' ? stdout : `git exited with code ${code}`
      finish(new ApiError('git-failed', raw.replace(/^Command failed:[^\n]*\n?/u, '').trim().slice(0, 4000), 400))
    })
    child.stdin.end(input)
  })
}

/** 只识别 git 明确报告的「版本/对象不存在」，不把超时、32MB 上限、传输或锁错误算作 missing。 */
function isMissingGitRefError(error, rev) {
  if (!(error instanceof ApiError) || error.code !== 'git-failed') return false
  const firstLine = typeof error.message === 'string' ? error.message.split('\n')[0].trim() : ''
  const quoted = `'${rev}'`
  return (
    firstLine === `fatal: ambiguous argument ${quoted}: unknown revision or path not in the working tree.` ||
    firstLine === `fatal: bad revision ${quoted}` ||
    firstLine === `fatal: invalid object name ${quoted}.`
  )
}

function isMissingShowError(error, ref, gitPath) {
  if (!(error instanceof ApiError) || error.code !== 'git-failed') return false
  const firstLine = typeof error.message === 'string' ? error.message.split('\n')[0].trim() : ''
  /* 按第一个冒号切：路径本身可以含冒号（12:30.log），lastIndexOf 会把版本标签算成 HEAD:12。 */
  const colon = ref.indexOf(':')
  const rev = colon >= 0 ? ref.slice(0, colon) : ref
  const labels = rev === '' ? ['index'] : [rev]
  const missingPath = labels.some((label) => (
    firstLine === `fatal: path '${gitPath}' does not exist in '${label}'` ||
    firstLine === `fatal: path '${gitPath}' exists on disk, but not in '${label}'` ||
    /* 索引不是版本名：git 对 `show :path` 的同类报错不带引号（新版 git 的实际措辞）。
       缺这条时，未跟踪文件在工作树 diff 上一律 400，面板永远打不开。 */
    firstLine === `fatal: path '${gitPath}' exists on disk, but not in the index` ||
    /* 暂存删除（索引里已无该路径）走这句，没有版本标签，必须单独匹配，否则暂存删除的 diff 会变成 500 */
    firstLine === `fatal: path '${gitPath}' does not exist (neither on disk nor in the index)`
  ))
  return missingPath || isMissingGitRefError(error, ref) || isMissingGitRefError(error, rev)
}

/** git 明确报「HEAD 里没有这个路径」或「仓库还没有 HEAD」；其它失败（超时/锁/权限）不能当成不存在。 */
function isMissingInHeadError(error, gitPath) {
  if (!(error instanceof ApiError) || error.code !== 'git-failed') return false
  const firstLine = typeof error.message === 'string' ? error.message.split('\n')[0].trim() : ''
  return (
    firstLine === `fatal: path '${gitPath}' does not exist in 'HEAD'` ||
    firstLine === `fatal: path '${gitPath}' exists on disk, but not in 'HEAD'` ||
    firstLine === "fatal: invalid object name 'HEAD'."
  )
}

/** 空仓库（还没有任何提交）时 `rev-parse --verify HEAD` 的报错；空仓库不能用 restore --staged。 */
function isNoHeadRevisionError(error) {
  if (!(error instanceof ApiError) || error.code !== 'git-failed') return false
  const firstLine = typeof error.message === 'string' ? error.message.split('\n')[0].trim() : ''
  return firstLine === 'fatal: Needed a single revision'
}

/**
 * 把单文件 git diff 切成前导区 + 各 hunk。按字节切片，应用时原样回放；
 * id 是 hunk 原文的 sha1，用来发现按钮显示后文件又被改动的情况。
 */
export function parseGitPatchHunks(patch) {
  const buffer = Buffer.isBuffer(patch) ? patch : Buffer.from(String(patch ?? ''), 'utf8')
  const lines = []
  let start = 0
  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start)
    const end = newline === -1 ? buffer.length : newline + 1
    lines.push({ start, end })
    if (newline === -1) break
    start = end
  }
  const hunkStarts = []
  for (const line of lines) {
    const raw = buffer.subarray(line.start, line.end).toString('latin1')
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(raw)) hunkStarts.push(line.start)
  }
  const preambleEnd = hunkStarts.length > 0 ? hunkStarts[0] : buffer.length
  const hunks = hunkStarts.map((hunkStart, index) => {
    const hunkEnd = index + 1 < hunkStarts.length ? hunkStarts[index + 1] : buffer.length
    const patchBytes = buffer.subarray(hunkStart, hunkEnd)
    const headerText = patchBytes.toString('latin1').split('\n')[0].replace(/\r$/, '')
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(headerText)
    const numberOrOne = (value) => (value === undefined || value === '' ? 1 : Number(value))
    return {
      index,
      header: headerText,
      oldStart: Number(match?.[1] ?? 0),
      oldLines: numberOrOne(match?.[2]),
      newStart: Number(match?.[3] ?? 0),
      newLines: numberOrOne(match?.[4]),
      id: createHash('sha1').update(patchBytes).digest('hex'),
      patch: patchBytes,
    }
  })
  return { preamble: buffer.subarray(0, preambleEnd), hunks }
}

async function projectOf(env, body) {
  return env.projects.ensure(body.root)
}

/** Git 冲突判定：porcelain 的 XY 里任一侧是 U，或两边都新增/都删除。未跟踪不算冲突。 */
export function isConflictStatus(x, y, untracked) {
  if (untracked === true) return false
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
}

/** 解析 porcelain=v1 -z 输出（NUL 分隔、路径不转义，正确处理空格/中文/重命名）。 */
function parseStatusZ(text) {
  const parts = text.split('\u0000')
  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  const changes = []
  for (let index = 0; index < parts.length; index += 1) {
    const line = parts[index]
    if (line === '') continue
    if (line.startsWith('## ')) {
      let head = line.slice(3)
      if (head.startsWith('No commits yet on ')) head = head.slice('No commits yet on '.length)
      const bracketIndex = head.indexOf(' [')
      const core = bracketIndex === -1 ? head : head.slice(0, bracketIndex)
      const dots = core.indexOf('...')
      if (dots === -1) {
        branch = core.trim()
        upstream = ''
      } else {
        branch = core.slice(0, dots).trim()
        upstream = core.slice(dots + 3).trim()
      }
      const aheadMatch = /ahead (\d+)/.exec(head)
      const behindMatch = /behind (\d+)/.exec(head)
      if (aheadMatch !== null) ahead = Number(aheadMatch[1])
      if (behindMatch !== null) behind = Number(behindMatch[1])
      continue
    }
    if (line.length < 4) continue
    const x = line[0]
    const y = line[1]
    const path = line.slice(3)
    /* rename/copy 追加一个 NUL 项的旧路径：保留 oldPath 供取消暂存一并处理，避免留下已暂存的旧路径删除。 */
    let oldPath
    if (x === 'R' || x === 'C') {
      oldPath = parts[index + 1]
      index += 1
    }
    const staged = x !== ' ' && x !== '?'
    const untracked = x === '?' && y === '?'
    let status = 'M'
    if (untracked) status = '??'
    else if (x === 'A') status = 'A'
    else if (x === 'D' || y === 'D') status = 'D'
    else if (x === 'R') status = 'R'
    else if (x === 'U' || y === 'U') status = 'U'
    const conflict = isConflictStatus(x, y, untracked)
    /* Y 列（工作树相对索引）：半暂存文件（MM/AM 等）staged 与 unstaged 同时为 true，
       客户端才能把「已暂存」和「未暂存」各显示一项；untracked/conflict 已各有分组，不算未暂存改动。 */
    const entry = {
      path,
      status,
      staged: staged && !untracked && !conflict,
      untracked,
      conflict,
      worktreeStatus: y,
      unstaged: !untracked && !conflict && y !== ' ',
    }
    if (oldPath !== undefined) entry.oldPath = oldPath
    changes.push(entry)
  }
  return { branch, upstream, hasUpstream: upstream !== '', ahead, behind, changes }
}

/** 解析 porcelain=v1 输出（旧接口，保留兜底）。 */
function parseStatus(text) {
  const lines = text.split('\n')
  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  const changes = []
  for (const line of lines) {
    if (line.startsWith('## ')) {
      let head = line.slice(3)
      if (head.startsWith('No commits yet on ')) head = head.slice('No commits yet on '.length)
      const bracketIndex = head.indexOf(' [')
      const core = bracketIndex === -1 ? head : head.slice(0, bracketIndex)
      const dots = core.indexOf('...')
      if (dots === -1) {
        branch = core.trim()
        upstream = ''
      } else {
        branch = core.slice(0, dots).trim()
        upstream = core.slice(dots + 3).trim()
      }
      const aheadMatch = /ahead (\d+)/.exec(head)
      const behindMatch = /behind (\d+)/.exec(head)
      if (aheadMatch !== null) ahead = Number(aheadMatch[1])
      if (behindMatch !== null) behind = Number(behindMatch[1])
      continue
    }
    if (line.length < 4) continue
    const x = line[0]
    const y = line[1]
    const path = line.slice(3).trim()
    const staged = x !== ' ' && x !== '?'
    const untracked = x === '?' && y === '?'
    let status = 'M'
    if (untracked) status = '??'
    else if (x === 'A') status = 'A'
    else if (x === 'D' || y === 'D') status = 'D'
    else if (x === 'R') status = 'R'
    else if (x === 'U' || y === 'U') status = 'U'
    const conflict = isConflictStatus(x, y, untracked)
    changes.push({
      path,
      status,
      staged: staged && !untracked && !conflict,
      untracked,
      conflict,
      worktreeStatus: y,
      unstaged: !untracked && !conflict && y !== ' ',
    })
  }
  return { branch, upstream, hasUpstream: upstream !== '', ahead, behind, changes }
}

/** 解析 `git log -L ... --patch` 的输出：按 @@C@@ 切成「提交元信息 + 该行范围的 patch」。 */
function parseLineHistory(text) {
  const commits = []
  let current = null
  let patch = []
  const flush = () => {
    if (current === null) return
    commits.push({ ...current, patch: patch.join('\n').trim() })
    current = null
    patch = []
  }
  for (const line of text.split('\n')) {
    if (line.startsWith('@@C@@')) {
      flush()
      const [hash = '', short = '', author = '', when = '', ...rest] = line.slice(5).split('\u001f')
      current = { hash, short, author, when, subject: rest.join('\u001f') }
      continue
    }
    if (current !== null) patch.push(line)
  }
  flush()
  return commits
}

const BLAME_MAX_LINES = 10000

/** 解析 `git blame --line-porcelain`：按最终行号顺序产出每行归属，超限返回 truncated。 */
export function parseGitBlamePorcelain(text, { maxLines = BLAME_MAX_LINES } = {}) {
  const lines = []
  let current = null
  let offset = 0
  for (const raw of String(text).split('\n')) {
    if (raw.startsWith('\t')) {
      if (current === null) continue
      if (lines.length >= maxLines) return { lines, truncated: true }
      lines.push({
        line: current.finalLine + offset,
        hash: current.hash,
        short: current.hash.slice(0, 8),
        author: current.author,
        date: current.date,
        summary: current.summary,
      })
      offset += 1
      continue
    }
    const header = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: (\d+))?$/.exec(raw)
    if (header) {
      current = { hash: header[1], finalLine: Number(header[3]), author: '', date: '', summary: '' }
      offset = 0
      continue
    }
    if (current === null) continue
    const sep = raw.indexOf(' ')
    if (sep < 0) continue
    const key = raw.slice(0, sep)
    const value = raw.slice(sep + 1)
    if (key === 'author') current.author = value
    else if (key === 'author-time') {
      const seconds = Number(value)
      current.date = Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : ''
    } else if (key === 'summary') current.summary = value
  }
  return { lines, truncated: false }
}

/** 查找工作区内所有 Git 仓库（不只看根目录）。跳过依赖/构建目录，限制深度与数量。 */
const REPO_SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', '.next', '.turbo', '.cache', 'coverage',
  '.venv', 'venv', '__pycache__', 'Pods', 'DerivedData', '.gradle', '.mvn', 'vendor',
  '.idea', '.vscode', '.git',
])

async function findGitRepos(root) {
  const repos = []
  const queue = [{ dir: root, rel: '', depth: 0 }]
  let visited = 0
  while (queue.length > 0 && visited < 4000 && repos.length < 100) {
    const current = queue.shift()
    visited += 1
    let entries = []
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    const hasGit = entries.some((entry) => entry.name === '.git')
    if (hasGit) {
      repos.push({
        path: current.dir,
        rel: current.rel,
        name: current.rel === '' ? basename(root) : basename(current.dir),
        isRoot: current.rel === '',
      })
    }
    /* 只扫工作区根目录 + 直接子目录：用户通常把 Git 项目直接放在工作区下面，
       不再往深处递归，避免大目录扫描变慢。 */
    if (current.depth >= 1) continue
    for (const entry of entries) {
      if (entry.isDirectory() !== true) continue
      if (entry.name.startsWith('.') || REPO_SKIP_DIRS.has(entry.name)) continue
      queue.push({
        dir: join(current.dir, entry.name),
        rel: current.rel === '' ? entry.name : `${current.rel}/${entry.name}`,
        depth: current.depth + 1,
      })
    }
  }
  repos.sort((a, b) => (a.isRoot === b.isRoot ? a.rel.localeCompare(b.rel) : a.isRoot ? -1 : 1))
  return repos
}

/** 解析请求要操作的仓库：默认工作区根目录；body.repo 指向工作区内某个仓库（嵌套仓库）。 */
/* 每个 git 路由都要跑一次 rev-parse --show-toplevel：按候选目录缓存 5 秒，状态轮询期间不必每次 fork。
   ponytail: 5 秒内新建/删除 .git 不会被立刻看见，下一拍自愈。 */
const toplevelCache = new Map()

async function toplevelOf(candidate) {
  const hit = toplevelCache.get(candidate)
  const now = Date.now()
  if (hit !== undefined && now - hit.at < 5000) return hit.value
  const value = (await git(candidate, ['rev-parse', '--show-toplevel']).catch(() => '')).trim()
  if (toplevelCache.size > 64) toplevelCache.clear()
  toplevelCache.set(candidate, { at: now, value })
  return value
}

async function repoContext(env, body) {
  const project = await projectOf(env, body)
  const base = project.root
  const requested = typeof body?.repo === 'string' ? body.repo.trim() : ''
  let candidate = base
  if (requested !== '') {
    candidate = resolve(isAbsolute(requested) ? requested : join(base, requested))
    if (!within(base, candidate)) throw badRequest('repo 不在当前工作区内')
  }
  const toplevel = await toplevelOf(candidate)
  const root = toplevel !== '' ? resolve(toplevel) : candidate
  /* --show-toplevel 只在工作树内成功；bare 仓库或非仓库已返回空，无需再跑一次 --is-inside-work-tree。 */
  const inside = toplevel !== ''
  let apiBase = candidate
  let prefix = ''
  if (inside) {
    if (within(base, root)) {
      /* 仓库根在工作区内（工作区根仓库或嵌套仓库）：对外仍是仓库根相对路径。 */
      apiBase = root
    } else if (within(root, base)) {
      /* 工作区只是仓库子目录：对外统一为工作区根相对路径，git 命令内部用仓库根相对路径。 */
      apiBase = base
      prefix = relative(root, base).split(sep).join('/')
      if (!isGitPath(prefix)) throw badRequest('repo 不在当前工作区内')
    } else {
      throw badRequest('repo 不在当前工作区内')
    }
  } else {
    /* rev-parse 失败（超时/权限/负缓存）时不能直接把候选目录当仓库根：
       软链目录可能指向工作区外的仓库，add/discard 会在外部仓库写 index 或删文件。 */
    const realBase = await realpath(base).catch(() => base)
    const realCandidate = await realpath(candidate).catch(() => candidate)
    if (!within(realBase, realCandidate)) throw badRequest('repo 不在当前工作区内')
  }
  if (inside && apiBase === base) project.isGit = true
  return { project, root, apiBase, prefix, isGit: inside }
}

/* 改工作树的 Git 操作（还原/切分支/暂存/拉取/合回/弹 stash）与 AI 回合互斥：回合快照会把用户操作
   记成 AI 改动，事后「撤销回合」就把工作树写回旧基线。清单按项目根存放，嵌套仓库必须传 project.root。 */
async function assertNoActiveTurn(env, root, action) {
  const turns = env !== null && typeof env === 'object' ? env.turns : undefined
  if (turns === null || typeof turns !== 'object' || typeof turns.hasActiveTurn !== 'function') return
  if (await turns.hasActiveTurn(root)) throw new ApiError('turn-active', `AI 回合进行中，暂不能${action}`, 409)
}

export function register(router, env) {
  /* 列出工作区内所有 Git 仓库（含子目录里的仓库），供左侧面板逐个操作。 */
  router.method('git.repos', async (body) => {
    const ctx = await repoContext(env, body)
    const repos = await findGitRepos(ctx.apiBase)
    if (ctx.isGit && !repos.some((item) => item.isRoot)) {
      repos.unshift({ path: ctx.apiBase, rel: '', name: basename(ctx.apiBase), isRoot: true })
    }
    return { root: ctx.root, repos }
  })

  router.method('git.status', async (body) => {
    const ctx = await repoContext(env, body)
    if (!ctx.isGit) return { isGit: false, branch: '', changes: [], ahead: 0, behind: 0 }
    const scope = ctx.prefix === '' ? [] : ['--', literal(ctx.prefix)]
    const mapParsed = (parsed) => ({
      ...parsed,
      changes: parsed.changes.flatMap((change) => {
        const path = toApiPath(ctx, change.path)
        if (path === undefined) return []
        const mapped = { ...change, path }
        if (change.oldPath !== undefined) {
          const oldPath = toApiPath(ctx, change.oldPath)
          if (oldPath === undefined) delete mapped.oldPath
          else mapped.oldPath = oldPath
        }
        return [mapped]
      }),
    })
    const raw = await git(ctx.root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', ...scope])
    const parsed = mapParsed(parseStatusZ(raw))
    if (parsed.changes.length > 0 || parsed.branch !== '') return { isGit: true, ...parsed }
    return { isGit: true, ...mapParsed(parseStatus(await git(ctx.root, ['status', '--porcelain=v1', '--branch', '--untracked-files=all', ...scope]))) }
  })

  /* 主动 fetch：git.status 的 behind 只反映本地已知的 remote-tracking ref，
     远端有新提交但没 fetch 时箭头永远是 0。进 Git 面板/点刷新时先 fetch。 */
  router.method('git.fetch', async (body, context = {}) => {
    const ctx = await repoContext(env, body)
    if (!ctx.isGit) return { ok: false, reason: 'not-git' }
    try {
      const remotes = (await git(ctx.root, ['remote']).catch(() => '')).trim()
        .split('\n').map((line) => line.trim()).filter(Boolean)
      if (remotes.length === 0) {
        await git(ctx.root, ['fetch', '--prune', '--quiet'], 60_000, context.signal)
      } else {
        /* 每个 remote 串行拉取，任一失败立即以 {ok:false, reason} 返回；remote 字段保留首项兼容旧前端。 */
        for (const remote of remotes) await git(ctx.root, ['fetch', '--prune', '--quiet', remote], 60_000, context.signal)
      }
      return { ok: true, remote: remotes[0] ?? '', remotes }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error).slice(0, 800) }
    }
  })

  router.method('git.stage', async (body) => {
    const ctx = await repoContext(env, body)
    const paths = toGitPaths(ctx, body)
    await assertNoActiveTurn(env, ctx.project.root, '暂存')
    for (const gitPath of paths) await assertNoEmbeddedRepo(ctx.root, gitPath)
    /* 大仓库/慢盘 add 可能超过默认 30s；SIGKILL 会留下 index.lock 卡住后续写操作，写操作给更宽时限。 */
    await git(ctx.root, ['add', '--', ...paths.map(literal)], 120_000)
    return { ok: true }
  })

  router.method('git.unstage', async (body) => {
    const ctx = await repoContext(env, body)
    const paths = toGitPaths(ctx, body)
    await assertNoActiveTurn(env, ctx.project.root, '取消暂存')
    /* 只把 git 明确报「还没有 HEAD」当成空仓库：超时/索引锁/权限这类失败被当成空仓库时，
       会改用 `rm --cached` 把文件整个移出索引（下一次提交就变成「删除」）。 */
    const hasHead = await git(ctx.root, ['rev-parse', '--verify', 'HEAD']).then(
      () => true,
      (error) => {
        if (isNoHeadRevisionError(error) || isMissingGitRefError(error, 'HEAD')) return false
        throw error
      },
    )
    if (!hasHead) {
      /* 空仓库还没有 HEAD：restore --staged / reset HEAD 都不可用，改为从索引移除 */
      await git(ctx.root, ['rm', '--cached', '--', ...paths.map(literal)])
      return { ok: true }
    }
    const status = parseStatusZ(await git(ctx.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))
    const unstage = new Set(paths)
    for (const change of status.changes) {
      if (change.staged && change.oldPath !== undefined && unstage.has(change.path)) {
        /* 工作区是仓库子目录时，改名源可能在当前工作区之外；直接加进去会把外部索引改动一起撤销 */
        if (toApiPath(ctx, change.oldPath) === undefined) {
          throw badRequest(`「${change.path}」是来自当前工作区之外的重命名，无法在 IDE 内取消暂存`)
        }
        unstage.add(change.oldPath)
      }
    }
    await git(ctx.root, ['restore', '--staged', '--', ...[...unstage].map(literal)])
    return { ok: true }
  })

  /** 当前工作区可见的暂存路径；工作区是仓库子目录时拒绝越界暂存，避免提交混入外部改动。 */
  async function stagedPathsInScope(ctx) {
    const stagedRaw = await git(ctx.root, ['diff', '--cached', '--name-only', '--no-renames', '-z'])
    const stagedPaths = stagedRaw.split('\0').filter((item) => item !== '')
    if (ctx.prefix !== '') {
      const outside = stagedPaths.filter((gitPath) => toApiPath(ctx, gitPath) === undefined)
      if (outside.length > 0) throw badRequest('暂存区包含当前工作区之外的改动，请先取消暂存后再提交')
    }
    return stagedPaths
  }

  /** 冲突标记兜底：暂存区新增行里出现开头标记，且同时出现分隔/结尾标记之一，即视为未解决（
      单个 `=======` 或 `>>>>>>>` 可能只是正文，不拦）；完整三段也拦（分隔+结尾会命中）。 */
  async function assertNoConflictMarkers(ctx) {
    const patch = await git(ctx.root, ['diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'])
    let opener = false
    let separator = false
    let closer = false
    for (const line of patch.split('\n')) {
      if (line === '' || line[0] !== '+') continue
      const content = line.slice(1).replace(/\r$/u, '')
      if (/^<{7}(?: |$)/u.test(content)) opener = true
      else if (/^={7}$/u.test(content)) separator = true
      else if (/^>{7}(?: |$)/u.test(content)) closer = true
    }
    if ((opener && (separator || closer)) || (separator && closer)) {
      throw new ApiError('unresolved-conflicts', '暂存区包含未解决的冲突标记（<<<<<<< / ======= / >>>>>>>），请先解决冲突并重新暂存后再提交', 409)
    }
  }

  /** 未跟踪的内嵌仓库目录会被 git add 记成 160000 gitlink；已跟踪的子模块路径允许更新指针。 */
  async function assertNoEmbeddedRepo(root, gitPath) {
    let info
    try {
      info = await lstat(join(root, gitPath))
    } catch {
      return
    }
    if (!info.isDirectory()) return
    try {
      await lstat(join(root, gitPath, '.git'))
    } catch {
      return
    }
    const tracked = await git(root, ['ls-files', '-z', '--', literal(gitPath)])
    if (tracked !== '') return
    throw new ApiError('embedded-repository', `不能把内嵌仓库目录 ${gitPath} 暂存为子模块指针：请在其内部单独提交，或先移出该目录`, 409)
  }

  /** 未跟踪路径是内嵌仓库目录（含 .git）时整目录移入回收站会丢掉独立工作副本，拒绝；普通目录仍按旧行为。 */
  async function assertNotUntrackedDirectory(target, label) {
    let info
    try {
      info = await lstat(target)
    } catch {
      return
    }
    if (!info.isDirectory()) return
    try {
      await lstat(join(target, '.git'))
    } catch {
      return
    }
    throw new ApiError('untracked-directory', `未跟踪的内嵌仓库 ${label} 不会被整体移入回收站：请手动处理`, 409)
  }

  router.method('git.commit', async (body) => {
    const ctx = await repoContext(env, body)
    if (typeof body.message !== 'string' || body.message.trim() === '') throw badRequest('提交信息不能为空')
    // 先检查暂存区：git commit 在没有暂存内容时只会把提示写到 stdout，直接透传会变成无意义的 "Command failed"
    const stagedPaths = await stagedPathsInScope(ctx)
    if (stagedPaths.length === 0) {
      /* merge 进行中允许解决冲突后工作树/索引与第一父完全一致（暂存区 diff 为空）时完成 merge commit。 */
      const mergeHead = (await git(ctx.root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '')).trim()
      if (mergeHead === '') throw new ApiError('nothing-staged', '没有已暂存的改动：请先在「未暂存」里点 + 暂存，或点击「全部暂存」后再提交', 400)
    }
    await assertNoConflictMarkers(ctx)
    const stdout = await git(ctx.root, ['commit', '-m', body.message], 120_000)
    return { ok: true, output: stdout.trim().slice(0, 4000) }
  })

  /** 修改上一次提交：message 为空时沿用原提交信息，已有暂存改动会一并进入该提交。 */
  router.method('git.amendCommit', async (body) => {
    const ctx = await repoContext(env, body)
    const hasHead = await git(ctx.root, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
    if (!hasHead) throw new ApiError('no-commit', '当前分支还没有提交，无法修改上一次提交', 400)
    await stagedPathsInScope(ctx)
    await assertNoConflictMarkers(ctx)
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    const args = message === '' ? ['commit', '--amend', '--no-edit'] : ['commit', '--amend', '-m', message]
    const stdout = await git(ctx.root, args, 120_000)
    return { ok: true, output: stdout.trim().slice(0, 4000) }
  })

  /** 当前分支名。 */
  async function currentBranch(root) {
    const name = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    if (name === '' || name === 'HEAD') throw new ApiError('detached-head', '当前处于 detached HEAD 状态，无法推送/拉取', 400)
    return name
  }

  /** 检查远端与上游配置；返回 { upstream, remote }。 */
  async function upstreamOf(root) {
    const remotes = (await git(root, ['remote']).catch(() => '')).trim()
    if (remotes === '') throw new ApiError('no-remote', '仓库没有配置远端（git remote），无法推送/拉取', 400)
    const remote = remotes.split('\n').map((line) => line.trim()).filter(Boolean)[0]
    const upstream = (await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => '')).trim()
    return { upstream, remote }
  }

  /** 无上游分支时按 Git 的 push 远端优先级解析：branch.<name>.pushRemote → remote.pushDefault → branch.<name>.remote → origin。 */
  async function pushRemoteOf(root, branch) {
    for (const key of [`branch.${branch}.pushRemote`, 'remote.pushDefault', `branch.${branch}.remote`]) {
      const value = (await git(root, ['config', '--get', key]).catch(() => '')).trim()
      if (value !== '') return value
    }
    return 'origin'
  }

  router.method('git.push', async (body, context = {}) => {
    const { root } = await repoContext(env, body)
    const { upstream } = await upstreamOf(root)
    let args = ['push']
    if (upstream === '') {
      const branch = await currentBranch(root)
      args = ['push', '-u', await pushRemoteOf(root, branch), branch]
    }
    const stdout = await git(root, args, 120_000, context.signal)
    return { ok: true, output: stdout.trim().slice(0, 4000) }
  })

  router.method('git.pull', async (body, context = {}) => {
    const { root, apiBase, project } = await repoContext(env, body)
    await assertNoActiveTurn(env, project.root, '拉取')
    const { upstream } = await upstreamOf(root)
    if (upstream === '') throw new ApiError('no-upstream', '当前分支没有上游分支，请先推送一次建立上游', 400)
    const stdout = await git(root, ['pull', '--ff-only'], 120_000, context.signal)
    return { ok: true, output: stdout.trim().slice(0, 4000) }
  })

  /** 读取某文件在指定版本下的文本内容（供编辑器 diff 使用）。 */
  router.method('git.show', async (body, context = {}) => {
    const ctx = await repoContext(env, body)
    const path = typeof body.path === 'string' ? body.path : ''
    const gitPath = toGitPath(ctx, path)
    if (gitPath === undefined) throw invalidArgument('path')
    const rev = body.rev === 'head' ? 'HEAD:' : ':'
    let bytes = null
    let missing = false
    try {
      /* 取原始字节再判 UTF-8：git() 直接 toString('utf8') 会把 GBK 文件解成乱码，diff 一侧整篇误判为改动 */
      bytes = await gitSpawn(ctx.root, ['show', `${rev}${gitPath}`], Buffer.alloc(0), 30_000)
    } catch (error) {
      if (!isMissingShowError(error, `${rev}${gitPath}`, gitPath)) throw error
      missing = true
    }
    if (bytes === null) {
      return { text: '', missing: true, binary: false, tooLarge: false, notUtf8: false }
    }
    if (bytes.length > 2 * 1024 * 1024) {
      return { text: '', missing: false, binary: true, tooLarge: true, notUtf8: false }
    }
    const binary = bytes.includes(0)
    const notUtf8 = !binary && isUtf8(bytes) !== true
    const text = binary || notUtf8 ? '' : bytes.toString('utf8')
    return { text, missing, binary, tooLarge: false, notUtf8 }
  })

  /** 撤销指定文件的未暂存改动；未跟踪的新文件没有 HEAD 版本，直接删除文件。 */
  router.method('git.discard', async (body) => {
    const ctx = await repoContext(env, body)
    await assertNoActiveTurn(env, ctx.project.root, '还原文件')
    /* 整批先校验：不能先回收前面的文件再在后面的路径上抛错。 */
    const gitPaths = toGitPaths(ctx, body)
    const requested = gitPaths.map((gitPath, index) => ({ gitPath, path: body.paths[index] }))
    const removed = []
    const tracked = []
    const stagedDeleted = []
    const toTrash = []
    const skipped = []
    const realRoot = await realpath(ctx.apiBase).catch(() => ctx.apiBase)
    const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
    for (const { gitPath, path } of requested) {
      /* 用不带 --error-unmatch 的陈列：未跟踪路径只返回空输出（成功），
         而索引损坏、超时等真实 git 失败会抛出，不能把它们都当成「未跟踪」移进回收站。 */
      const listed = await git(ctx.root, ['ls-files', '-z', '--', literal(gitPath)])
      /* 同一路径同时带未跟踪内容：`git rm` 后又重建时 ls-files 为空但 --others 有它，
         此时 restore 会用 HEAD 覆盖新建内容。先识别出来，走未跟踪回收站。 */
      const untracked = await git(ctx.root, ['ls-files', '--others', '--exclude-standard', '-z', '--', literal(gitPath)])
      /* intent-to-add（git add -N）：索引里是空 blob、HEAD 没有该对象；
         按 tracked 走 restore --worktree 会把文件清成 0 字节。清掉索引后按未跟踪回收。 */
      const intentToAdd = listed !== '' && await (async () => {
        /* 探测失败不能 fail-open：把 intent-to-add 文件按已跟踪还原会清成 0 字节；
           把 HEAD 里存在的文件误判成新增，则 reset 后被移进回收站。两种都只认 git 明确的「不存在」。 */
        const staged = await git(ctx.root, ['ls-files', '-s', '-z', '--', literal(gitPath)])
        const entry = staged.split('\0').find((item) => item !== '')
        if (typeof entry !== 'string' || !entry.includes(EMPTY_BLOB)) return false
        let inHead = false
        try {
          await git(ctx.root, ['cat-file', '-e', `HEAD:${gitPath}`])
          inHead = true
        } catch (error) {
          if (!isMissingInHeadError(error, gitPath)) throw error
        }
        return inHead === false
      })()
      if (intentToAdd === true) await git(ctx.root, ['reset', '-q', '--', literal(gitPath)]).catch(() => undefined)
      const isTracked = listed !== '' && intentToAdd !== true
      if (isTracked) {
        tracked.push(gitPath)
        continue
      }
      /* 已暂存的删除（git rm）：文件已从索引移除，ls-files 同样返回空。它不是「未跟踪新文件」，
         别移进回收站（realpath 已失败会直接 400），要把索引和工作区一起恢复。 */
      if (untracked === '' && await git(ctx.root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=D', '--', literal(gitPath)]) !== '') {
        stagedDeleted.push(gitPath)
        continue
      }
      /* 已暂存删除 + 原位又出现未跟踪内容：两种「还原」语义都会覆盖或丢弃其中之一，
         直接跳过并上报，交了给用户自行决定。 */
      if (untracked !== '' && await git(ctx.root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=D', '--', literal(gitPath)]) !== '') {
        skipped.push(path)
        continue
      }
      /* 未跟踪文件：git restore/checkout 都会报 pathspec did not match，移进系统回收站而不是直接删除，
         误点「还原」以后还能从系统回收站找回 */
      const target = resolve(ctx.apiBase, path)
      if (target === ctx.apiBase || !within(ctx.apiBase, target)) {
        skipped.push(path)
        continue
      }
      /* 纯词法检查拦不住「项目内指向项目外的目录软链」：移入回收站前校验解析软链后的真实目标，
         外部真实文件绝不能被移走 */
      const realTarget = await realpath(target).catch(() => undefined)
      /* 悬空软链/指向项目外：跳过并上报，不能整批 400 让其它文件也没被还原成 */
      if (realTarget === undefined || realTarget === realRoot || !within(realRoot, realTarget)) {
        skipped.push(path)
        continue
      }
      await assertNotUntrackedDirectory(target, path)
      toTrash.push({ target, path })
    }
    /* 所有路径校验通过后才动磁盘。先还原已跟踪文件：还原失败时未跟踪文件还在原地，
       错误不会被「文件已进回收站」的副作用掩盖。 */
    if (tracked.length > 0) {
      try {
        await git(ctx.root, ['restore', '--worktree', '--', ...tracked.map(literal)], 60_000)
      } catch {
        await git(ctx.root, ['checkout', '--', ...tracked.map(literal)], 60_000)
      }
    }
    if (stagedDeleted.length > 0) {
      await git(ctx.root, ['restore', '--staged', '--worktree', '--', ...stagedDeleted.map(literal)], 60_000)
    }
    for (const { target, path } of toTrash) {
      await moveToTrash(target)
      removed.push(path)
    }
    return { ok: true, removed, skipped }
  })

  /** 撤回上一次提交，改动保留在暂存区（等价 git reset --soft HEAD~1；首个提交用 update-ref）。 */
  router.method('git.undoLastCommit', async (body) => {
    const { root } = await repoContext(env, body)
    const headBefore = (await git(root, ['rev-parse', 'HEAD'], 60_000).catch(() => '')).trim()
    const branchBefore = (await git(root, ['symbolic-ref', '-q', 'HEAD'], 60_000).catch(() => '')).trim()
    try {
      await git(root, ['reset', '--soft', 'HEAD~1'], 60_000)
    } catch (error) {
      /* 仅原始失败明确是 HEAD~1 不存在、单提交、attached HEAD 且 HEAD 未变时才能删分支引用；
         锁/超时/传输等失败下删 HEAD 会让提交从分支消失。 */
      if (!isMissingGitRefError(error, 'HEAD~1') || branchBefore === '' || headBefore === '') throw error
      const commitCount = (await git(root, ['rev-list', '--count', 'HEAD'], 60_000).catch(() => '')).trim()
      const branchAfter = (await git(root, ['symbolic-ref', '-q', 'HEAD'], 60_000).catch(() => '')).trim()
      const headAfter = (await git(root, ['rev-parse', 'HEAD'], 60_000).catch(() => '')).trim()
      if (commitCount !== '1' || branchAfter !== branchBefore || headAfter !== headBefore) throw error
      try {
        await git(root, ['update-ref', '-d', 'HEAD'], 60_000)
      } catch {
        throw error
      }
    }
    return { ok: true }
  })

  /** 撤销所有改动：先取消暂存，再删除未跟踪的新文件（含刚取消暂存的新文件），有 HEAD 时还原已跟踪文件。
      未跟踪的目录项（内嵌仓库）不进回收站，记入 skipped 由用户手动处理。 */
  router.method('git.discardAll', async (body) => {
    const ctx = await repoContext(env, body)
    await assertNoActiveTurn(env, ctx.project.root, '还原全部改动')
    const scope = scopePathspec(ctx)
    const hasHead = (await git(ctx.root, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => '')).trim() !== ''
    /* 探测失败（index.lock/超时/权限）时必须中止：当成「没有暂存」继续执行会直接丢改动 */
    const staged = await git(ctx.root, ['diff', '--cached', '--name-only', '--', scope])
    if (staged.trim() !== '') {
      if (hasHead) {
        try {
          await git(ctx.root, ['restore', '--staged', '--', scope], 60_000)
        } catch {
          await git(ctx.root, ['reset', '-q', 'HEAD', '--', scope], 60_000)
        }
      } else {
        /* 尚无 HEAD 的新仓库没有可对比树，改用从索引移除（文件保留在工作区） */
        await git(ctx.root, ['rm', '--cached', '-r', '-q', '--', scope], 60_000)
      }
    }
    const removed = []
    const skipped = []
    const toTrash = []
    /* 同上：清单读不到就不能删文件，否则「没有未跟踪文件」的假象会掩盖真实失败 */
    const untracked = (await git(ctx.root, ['ls-files', '--others', '--exclude-standard', '-z', '--', scope])).split('\u0000')
    const realRoot = await realpath(ctx.apiBase).catch(() => ctx.apiBase)
    for (const gitPath of untracked) {
      const path = toApiPath(ctx, gitPath)
      if (path === undefined) continue
      const target = resolve(ctx.apiBase, path)
      if (target === ctx.apiBase || !within(ctx.apiBase, target)) continue
      /* 与 git.discard 同一道软链检查：项目内指向外部目录的软链不能被移进回收站 */
      const realTarget = await realpath(target).catch(() => undefined)
      if (realTarget === undefined || realTarget === realRoot || !within(realRoot, realTarget)) {
        skipped.push(path)
        continue
      }
      /* 目录项（内嵌仓库）不进回收站：整目录 trash 会连同其 .git 一起移走，留给用户手动处理并上报。 */
      let info
      try {
        info = await lstat(target)
      } catch {
        info = undefined
      }
      if (info?.isDirectory() === true) {
        /* 只跳过内嵌仓库；普通未跟踪目录仍按「撤销全部」的旧语义移入回收站。 */
        let embedded = false
        try {
          await lstat(join(target, '.git'))
          embedded = true
        } catch { /* 普通目录 */ }
        if (embedded) {
          skipped.push(path)
          continue
        }
      }
      toTrash.push({ target, path })
    }
    /* 先还原已跟踪文件再移未跟踪文件：还原失败时未跟踪文件仍是可见的，不会静默消失 */
    if (hasHead) {
      await git(ctx.root, ['restore', '--worktree', '--', scope], 60_000).catch(async () => {
        await git(ctx.root, ['checkout', '--', scope], 60_000)
      })
    }
    for (const { target, path } of toTrash) {
      await moveToTrash(target)
      removed.push(path)
    }
    return { ok: true, removed, skipped }
  })

  const diffArgs = (staged) => {
    const args = ['diff', '--no-color', '--unified=3', '--no-ext-diff', '--no-textconv', '--no-renames']
    if (staged) args.push('--cached')
    return args
  }

  router.method('git.diff', async (body) => {
    const ctx = await repoContext(env, body)
    const args = diffArgs(body.staged === true)
    if (isGitPath(body.path)) {
      const gitPath = toGitPath(ctx, body.path)
      if (gitPath === undefined) throw invalidArgument('path')
      args.push('--', literal(gitPath))
    } else if (ctx.prefix !== '') {
      args.push('--', literal(ctx.prefix))
    }
    const bytes = await gitSpawn(ctx.root, args, Buffer.alloc(0))
    const parsed = parseGitPatchHunks(bytes)
    return {
      patch: bytes.toString('utf8'),
      hunks: parsed.hunks.map(({ index, header, oldStart, oldLines, newStart, newLines, id }) => ({ index, header, oldStart, oldLines, newStart, newLines, id })),
    }
  })

  /** 按 hunk 暂存（staged=false，索引←工作树）或取消暂存（staged=true，索引←HEAD 方向反向应用）。 */
  router.method('git.stageHunk', async (body) => {
    const ctx = await repoContext(env, body)
    const path = typeof body.path === 'string' ? body.path : ''
    const gitPath = toGitPath(ctx, path)
    if (gitPath === undefined) throw invalidArgument('path')
    await assertNoActiveTurn(env, ctx.project.root, '按块暂存')
    const index = body.index
    if (!Number.isInteger(index) || index < 0) throw badRequest('index is invalid')
    const staged = body.staged === true
    const args = [...diffArgs(staged), '--', literal(gitPath)]
    const bytes = await gitSpawn(ctx.root, args, Buffer.alloc(0))
    const parsed = parseGitPatchHunks(bytes)
    const hunk = parsed.hunks[index]
    /* 两个指纹字段都必须由调用方带回；缺一个也按陈旧处理，避免旧客户端绕过校验 */
    if (hunk === undefined || typeof body.header !== 'string' || typeof body.id !== 'string' || body.header !== hunk.header || body.id !== hunk.id) {
      throw new ApiError('hunk-stale', '改动已变化，请刷新 diff 后重试', 409)
    }
    if (hunk.patch.length === 0) throw badRequest('hunk is invalid')
    const patch = Buffer.concat([parsed.preamble, hunk.patch])
    await gitSpawn(ctx.root, ['apply', '--cached', ...(staged ? ['--reverse'] : []), '--whitespace=nowarn', '-'], patch, 120_000)
    return { ok: true, staged, path, index, remaining: parsed.hunks.length - 1 }
  })

  /**
   * 放弃工作树里选中的 hunk：以暂存区为基线反向应用，只改工作树，不动索引。
   * 已暂存的内容只能走 stageHunk(staged=true) 撤回索引，不会被这里连带撤销。
   */
  router.method('git.discardHunk', async (body) => {
    const ctx = await repoContext(env, body)
    await assertNoActiveTurn(env, ctx.project.root, '放弃改动块')
    const path = typeof body.path === 'string' ? body.path : ''
    const gitPath = toGitPath(ctx, path)
    if (gitPath === undefined) throw invalidArgument('path')
    const index = body.index
    if (!Number.isInteger(index) || index < 0) throw badRequest('index is invalid')
    const bytes = await gitSpawn(ctx.root, [...diffArgs(false), '--', literal(gitPath)], Buffer.alloc(0))
    const parsed = parseGitPatchHunks(bytes)
    const hunk = parsed.hunks[index]
    /* 与 stageHunk 同源的陈旧校验：按钮出现后文件又被改动，绝不按旧行号改工作树 */
    if (hunk === undefined || typeof body.header !== 'string' || typeof body.id !== 'string' || body.header !== hunk.header || body.id !== hunk.id) {
      throw new ApiError('hunk-stale', '改动已变化，请刷新 diff 后重试', 409)
    }
    if (hunk.patch.length === 0) throw badRequest('hunk is invalid')
    const patch = Buffer.concat([parsed.preamble, hunk.patch])
    await gitSpawn(ctx.root, ['apply', '--reverse', '--whitespace=nowarn', '-'], patch, 120_000)
    return { ok: true, path, index, remaining: parsed.hunks.length - 1 }
  })

  /** 某次提交的详情：提交信息 + 改动文件列表（name-status）。 */
  router.method('git.commitFiles', async (body) => {
    const ctx = await repoContext(env, body)
    const hash = typeof body.hash === 'string' ? body.hash.trim() : ''
    if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw badRequest('hash is invalid')
    const metaText = await git(ctx.root, ['show', '-s', '--format=%H%x1f%h%x1f%an%x1f%ar%x1f%P%x1f%s', hash], 60_000)
    const meta = metaText.trim().split('\u001f')
    /* -z 输出不转义非 ASCII 路径：每项 `status\0path\0`（--no-renames 保证固定两项）。
       --first-parent 让 merge commit 相对第一父列改动；普通/根提交加该选项也输出同样结果。 */
    const filesText = await git(ctx.root, ['show', '--name-status', '-z', '--format=', '--no-renames', '--first-parent', hash], 60_000)
    const parts = filesText.split('\u0000')
    const files = []
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const status = parts[index]
      const gitPath = parts[index + 1]
      if (!status || !gitPath) continue
      const path = toApiPath(ctx, gitPath)
      if (path === undefined) continue
      files.push({ status: status[0] ?? 'M', path })
    }
    return {
      files,
      commit: {
        hash: meta[0] ?? hash,
        short: meta[1] ?? hash.slice(0, 7),
        author: meta[2] ?? '',
        when: meta[3] ?? '',
        parents: meta[4] !== undefined && meta[4] !== '' ? meta[4].split(' ').filter(Boolean) : [],
        subject: meta[5] ?? '',
      },
    }
  })

  /** 读取某文件在指定提交（或其父提交）中的文本内容，供提交 diff 使用。 */
  router.method('git.fileVersion', async (body) => {
    const ctx = await repoContext(env, body)
    const path = typeof body.path === 'string' ? body.path : ''
    const hash = typeof body.hash === 'string' ? body.hash.trim() : ''
    const gitPath = toGitPath(ctx, path)
    if (gitPath === undefined) throw invalidArgument('path')
    if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw badRequest('hash is invalid')
    const ref = `${hash}${body.parent === true ? '^' : ''}:${gitPath}`
    let missing = false
    let bytes = null
    try {
      bytes = await gitSpawn(ctx.root, ['show', ref], Buffer.alloc(0), 60_000)
    } catch (error) {
      if (!isMissingShowError(error, ref, gitPath)) throw error
      missing = true
    }
    if (bytes !== null && bytes.length > 2 * 1024 * 1024) {
      return { text: '', missing: false, binary: true, tooLarge: true }
    }
    const binary = bytes !== null && bytes.includes(0)
    const notUtf8 = bytes !== null && !binary && isUtf8(bytes) !== true
    return {
      text: bytes === null || binary || notUtf8 ? '' : bytes.toString('utf8'),
      missing,
      binary,
      tooLarge: false,
      notUtf8,
    }
  })

  /** 提交图数据：hash / 父提交 / 作者 / 相对时间 / 引用装饰 / 标题。 */
  router.method('git.graph', async (body) => {
    const { root } = await repoContext(env, body)
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, 300) : 120
    const args = ['log', `-n${limit}`, '--date=relative', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ar%x1f%D%x1f%s', '--decorate=short']
    if (body.all !== false) args.push('--all')
    let text = ''
    try {
      text = await git(root, args, 60_000)
    } catch (error) {
      return { commits: [], branch: '', error: error instanceof Error ? error.message : String(error) }
    }
    const commits = text.split('\n').filter((line) => line.trim() !== '').map((line) => {
      const [hash = '', short = '', parentsRaw = '', author = '', when = '', refsRaw = '', ...rest] = line.split('\u001f')
      return {
        hash,
        short,
        parents: parentsRaw.trim() === '' ? [] : parentsRaw.trim().split(' ').filter(Boolean),
        author,
        when,
        refs: refsRaw.trim() === '' ? [] : refsRaw.split(',').map((item) => item.trim()).filter(Boolean),
        subject: rest.join('\u001f'),
      }
    })
    const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
    return { commits, branch, error: '' }
  })

  /* 按行范围追历史：git log -L 由 Git 自己跨过 rename/移动，返回每个触及该行的提交及其补丁。
     哨兵 @@C@@ 避开补丁自身的 @@ hunk 头（实测 hunk 头形如 `@@ -2,1 +2,1 @@`）。
     行号按最新提交的文件计算，编辑器有未保存改动时可能错位。 */
  const resolveLineHistoryRepo = async (body) => {
    const project = await projectOf(env, body)
    /* 前端传工作区相对路径；仓库根由文件所在目录自己推导，嵌套仓库不需要前端再传 repo */
    /* 首尾空格在 POSIX 是合法文件名字符，trim 会把路径改成另一个文件；仅按是否全空白判空 */
    const wsPath = typeof body.path === 'string' ? body.path : ''
    if (wsPath.trim() === '') throw missingArgument('path')
    const abs = resolve(join(project.root, wsPath))
    if (abs === project.root || !within(project.root, abs)) throw badRequest('path 不在当前工作区内')
    const toplevelText = (await git(dirname(abs), ['rev-parse', '--show-toplevel']).catch(() => '')).trim()
    const toplevel = toplevelText !== '' ? resolve(toplevelText) : ''
    let root = project.root
    let repo = project.root
    let apiPath = relative(project.root, abs).split(sep).join('/')
    if (toplevel !== '' && within(project.root, toplevel)) {
      /* 仓库根在工作区内（工作区根仓库或嵌套仓库）：对外 path/repo 仍是仓库根相对。 */
      root = toplevel
      repo = toplevel
      apiPath = relative(toplevel, abs).split(sep).join('/')
    } else if (toplevel !== '' && within(toplevel, project.root)) {
      /* 工作区是仓库子目录：git log 用仓库根相对路径，对外返回工作区相对 path + 工作区根 repo。 */
      root = toplevel
      repo = project.root
    }
    const gitPath = relative(root, abs).split(sep).join('/')
    const error = gitPath === '' || gitPath.startsWith('../') || isAbsolute(gitPath) ? 'path 不在该仓库内' : ''
    return { root, repo, apiPath, gitPath, error }
  }
  router.method('git.lineHistory', async (body) => {
    const resolved = await resolveLineHistoryRepo(body)
    if (resolved.error !== '') return { commits: [], error: resolved.error }
    const { root, gitPath, apiPath, repo } = resolved
    const start = Number.isInteger(body.start) && body.start > 0 ? body.start : 1
    const end = Number.isInteger(body.end) && body.end >= start ? body.end : start
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, 100) : 30
    const format = '@@C@@%H%x1f%h%x1f%an%x1f%ar%x1f%s'
    let text = ''
    try {
      text = await git(root, [
        'log', `-n${limit}`, `-L${start},${end}:${gitPath}`,
        /* 不能传 --no-renames：文件被重命名过的提交会被当成新文件，重命名前的行历史永久查不到 */
        `--format=${format}`, '--patch', '--unified=3', '--no-color', '-M',
      ], 60_000)
    } catch (error) {
      return { commits: [], error: error instanceof Error ? error.message : String(error) }
    }
    return { commits: parseLineHistory(text), path: apiPath, repo }
  })

  /* 逐行 blame：porcelain 每行完整带 author/author-time/summary，超长文件截断返回已解析部分。 */
  router.method('git.blame', async (body) => {
    const resolved = await resolveLineHistoryRepo(body)
    const { apiPath: path, repo } = resolved
    if (resolved.error !== '') return { lines: [], path, repo, error: resolved.error }
    let text
    try {
      /* git 2.55 的 --no-color 在 blame 里与 --no-color-lines/--no-color-by-age 歧义；porcelain 走管道本身无颜色 */
      text = await git(resolved.root, ['blame', '--line-porcelain', '--', resolved.gitPath], 60_000)
    } catch (error) {
      return { lines: [], path, repo, error: error instanceof Error ? error.message : String(error) }
    }
    const { lines, truncated } = parseGitBlamePorcelain(text)
    return { lines, path, repo, error: truncated ? `blame 超过 ${BLAME_MAX_LINES} 行，已截断` : '' }
  })

  router.method('git.branches', async (body) => {
    const { root } = await repoContext(env, body)
    // 注意：%x1f 是 git log 的转义，ref-filter（branch/for-each-ref 的 --format）不支持，
    // 因此这里用 for-each-ref 拿名字 + rev-parse 判断当前分支，不要拼接格式转义。
    const stdout = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    const current = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
    const branches = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((name) => name !== '')
      .map((name) => ({ name, current: name === current }))
    /* 远端分支：refs/remotes/<remote>/<branch>；排除 origin/HEAD 这类符号引用。
       用于分支弹窗展示与从远端分支创建本地跟踪分支。 */
    const remotes = (await git(root, ['remote']).catch(() => '')).trim()
      .split('\n').map((line) => line.trim()).filter(Boolean)
    const remoteRefs = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']).catch(() => '')
    const remoteBranches = remoteRefs
      .split('\n')
      .map((line) => line.trim())
      .filter((name) => name !== '' && !name.endsWith('/HEAD'))
      .map((name) => {
        const remote = remotes.find((item) => name.startsWith(`${item}/`)) ?? name.split('/')[0]
        return {
          name,
          short: name.slice(remote.length + 1),
          remote,
          current: false,
        }
      })
      .filter((branch) => branch.short !== '')
    return { branches, remotes: remoteBranches }
  })

  /** 新建并切换到新分支。 */
  router.method('git.createBranch', async (body) => {
    const { root } = await repoContext(env, body)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (name === '') throw badRequest('分支名不能为空')
    await git(root, ['check-ref-format', '--branch', name]).catch(() => {
      throw new ApiError('branch-invalid', `分支名不合法：${name}`, 400)
    })
    const exists = (await git(root, ['branch', '--list', '--format=%(refname:short)', name]).catch(() => '')).trim()
    if (exists !== '') throw new ApiError('branch-exists', `分支已存在：${name}`, 409)
    try {
      await git(root, ['switch', '-c', name], 60_000)
    } catch (error) {
      /* 只有老 git（没有 switch 子命令）才回落 checkout，见 git.checkout 同口径注释。 */
      const message = error instanceof Error ? error.message : ''
      if (!message.includes("'switch' is not a git command")) throw error
      await git(root, ['checkout', '-b', name], 60_000)
    }
    return { ok: true, branch: name }
  })

  router.method('git.checkout', async (body) => {
    const { root, apiBase, project } = await repoContext(env, body)
    await assertNoActiveTurn(env, project.root, '切换分支')
    if (typeof body.branch !== 'string' || body.branch === '') throw badRequest('branch is required')
    if (body.remote === true) {
      /* 从远端分支切出本地跟踪分支：origin/feat → feat。
         若本地已有同名分支则直接切本地分支，不覆盖。 */
      const remoteRef = body.branch
      const remotes = (await git(root, ['remote']).catch(() => '')).trim()
        .split('\n').map((line) => line.trim()).filter(Boolean)
      const remote = remotes.find((item) => remoteRef.startsWith(`${item}/`))
      if (remote === undefined) throw badRequest(`无效的远端分支：${remoteRef}`)
      const short = remoteRef.slice(remote.length + 1)
      if (short === '') throw badRequest(`无效的远端分支：${remoteRef}`)
      const localExists = (await git(root, ['branch', '--list', '--format=%(refname:short)', short]).catch(() => '')).trim() !== ''
      if (localExists) {
        await git(root, ['checkout', short])
        return { ok: true, branch: short, tracking: false }
      }
      try {
        await git(root, ['switch', '--track', '-c', short, remoteRef], 60_000)
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (!message.includes("'switch' is not a git command")) throw error
        await git(root, ['checkout', '-b', short, '--track', remoteRef], 60_000)
      }
      return { ok: true, branch: short, tracking: true }
    }
    /* 分支名先过 check-ref-format：否则以 "-" 开头的伪造值会被 git 当选项吃掉。 */
    await git(root, ['check-ref-format', '--branch', body.branch]).catch(() => {
      throw new ApiError('branch-invalid', `分支名不合法：${body.branch}`, 400)
    })
    /* check-ref-format 会展开 @{-1} 简写后放行；再确认它是真实存在的本地分支名。 */
    await existingLocalBranch(root, body.branch)
    try {
      await git(root, ['switch', body.branch], 60_000)
    } catch (error) {
      /* 只有老 git（没有 switch 子命令）才回落 checkout；脏工作区等真实失败直接抛，
         否则第二条命令的错误会盖掉真正的根因。 */
      const message = error instanceof Error ? error.message : ''
      if (!message.includes("'switch' is not a git command")) throw error
      await git(root, ['checkout', body.branch], 60_000)
    }
    return { ok: true, branch: body.branch }
  })

  /** 读取本地分支名，并确认它确实存在（避免把 @{-1} 这类 git 简写当成分支名传入）。 */
  const existingLocalBranch = async (root, name) => {
    if (name === '') throw badRequest('分支名不能为空')
    const list = (await git(root, ['branch', '--list', '--format=%(refname:short)', name]).catch(() => ''))
      .split('\n').map((line) => line.trim()).filter(Boolean)
    if (!list.includes(name)) throw new ApiError('branch-missing', `分支不存在：${name}`, 404)
  }

  /** 重命名本地分支（当前分支也可以改名）。 */
  router.method('git.renameBranch', async (body) => {
    const { root } = await repoContext(env, body)
    const oldName = typeof body.oldName === 'string' ? body.oldName.trim() : ''
    const newName = typeof body.newName === 'string' ? body.newName.trim() : ''
    await existingLocalBranch(root, oldName)
    if (newName === '') throw badRequest('分支名不能为空')
    await git(root, ['check-ref-format', '--branch', newName]).catch(() => {
      throw new ApiError('branch-invalid', `分支名不合法：${newName}`, 400)
    })
    if (newName === oldName) return { ok: true, branch: newName }
    const exists = (await git(root, ['branch', '--list', '--format=%(refname:short)', newName]).catch(() => '')).trim()
    if (exists !== '') throw new ApiError('branch-exists', `分支已存在：${newName}`, 409)
    await git(root, ['branch', '-m', oldName, newName], 60_000)
    return { ok: true, branch: newName }
  })

  /** 删除本地分支：当前分支拒绝删除；未合并分支必须显式 force=true 才会 -D。 */
  router.method('git.deleteBranch', async (body) => {
    const { root } = await repoContext(env, body)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    await existingLocalBranch(root, name)
    const current = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
    if (name === current) throw new ApiError('branch-current', `不能删除当前分支：${name}`, 409)
    await git(root, ['branch', body.force === true ? '-D' : '-d', name], 60_000)
    return { ok: true }
  })

  /* ── stash：暂存当前已跟踪改动、查看列表、弹出、丢弃 ─────────────────── */
  const stashRef = (value) => {
    if (typeof value !== 'string' || !/^stash@\{\d+\}$/.test(value)) throw badRequest('无效的 stash 引用')
    return value
  }
  const verifiedStashRef = async (root, body) => {
    const ref = stashRef(body.ref)
    const expected = typeof body.hash === 'string' ? body.hash : ''
    if (!/^[a-f0-9]{40,64}$/i.test(expected)) throw badRequest('缺少 stash 哈希校验')
    const actual = (await git(root, ['rev-parse', '--verify', ref])).trim()
    if (actual !== expected) throw new ApiError('stash-stale', '暂存列表已变化，请刷新后再操作', 409)
    return ref
  }

  router.method('git.stashList', async (body) => {
    const { root } = await repoContext(env, body)
    const raw = await git(root, ['stash', 'list', '--format=%gd%x1f%H%x1f%gs'])
    const stashes = raw.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [ref = '', hash = '', message = ''] = line.split('\x1f')
      return { ref, hash, message }
    }).filter((item) => item.ref !== '')
    return { stashes }
  })

  router.method('git.stashPush', async (body) => {
    const ctx = await repoContext(env, body)
    await assertNoActiveTurn(env, ctx.project.root, '暂存改动')
    /* 与 git stash 默认一致：只收已跟踪文件，未跟踪文件留在工作区；子目录工作区只收前缀内改动。 */
    const dirtyArgs = ['status', '--porcelain', '--untracked-files=no']
    const scoped = ctx.prefix !== ''
    if (scoped) dirtyArgs.push('--', literal(ctx.prefix))
    const dirty = (await git(ctx.root, dirtyArgs)).trim()
    if (dirty === '') return { ok: true, stashed: false }
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    const args = ['stash', 'push']
    if (message !== '') args.push('-m', message)
    if (scoped) args.push('--', literal(ctx.prefix))
    await git(ctx.root, args, 60_000)
    return { ok: true, stashed: true }
  })

  router.method('git.stashPop', async (body) => {
    const { root, apiBase, project } = await repoContext(env, body)
    await assertNoActiveTurn(env, project.root, '弹出暂存')
    const ref = await verifiedStashRef(root, body)
    await git(root, ['stash', 'pop', ref], 60_000)
    return { ok: true }
  })

  router.method('git.stashDrop', async (body) => {
    const { root } = await repoContext(env, body)
    const ref = await verifiedStashRef(root, body)
    await git(root, ['stash', 'drop', ref], 60_000)
    return { ok: true }
  })

  /** 列出仓库的全部工作树；只把 IDE 根目录下的非主工作树标记为可清理。 */
  router.method('git.worktrees', async (body) => {
    const { root, isGit } = await repoContext(env, body)
    if (!isGit) return { root, isGit: false, worktrees: [] }
    const worktrees = await parseWorktreeList(await git(root, ['worktree', 'list', '--porcelain']))
    return { root, isGit: true, worktrees }
  })

  /** 从当前 HEAD 新建分支和受管 worktree，返回路径给客户端打开为独立工作区。 */
  router.method('git.worktreeCreate', async (body) => {
    const { root, isGit } = await repoContext(env, body)
    if (!isGit) throw badRequest('当前工作区不是 Git 仓库')
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/u, 'Z')
    const suffix = `${stamp}-${randomBytes(3).toString('hex')}`
    const safeName = basename(resolve(root)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'repo'
    const base = await managedWorktreeRoot()
    await mkdir(base, { recursive: true })
    const path = join(await canonicalPath(base), `${safeName}-${suffix}`)
    const branch = `dsh/${suffix}`
    await git(root, ['worktree', 'add', '-b', branch, path, 'HEAD'], 120_000)
    return { ok: true, path, branch, root: resolve(root) }
  })

  /** 只删 IDE 创建的干净 worktree，不删主工作树、不强制、不删分支。 */
  router.method('git.worktreeRemove', async (body) => {
    const { root, isGit } = await repoContext(env, body)
    if (!isGit) throw badRequest('当前工作区不是 Git 仓库')
    const raw = typeof body.path === 'string' ? body.path.trim() : ''
    if (raw === '') throw badRequest('缺少要删除的 worktree 路径')
    const target = await canonicalPath(raw)
    if (!(await isManagedWorktreePath(target))) throw badRequest('只能删除由 IDE 创建的隔离工作区')
    const currentTop = await canonicalPath((await git(root, ['rev-parse', '--show-toplevel']).catch(() => '')).trim() || root)
    /* 当前项目可能位于该 worktree 的子目录：删除目标若包含当前 worktree 顶层，就必须拒绝。 */
    if (within(target, currentTop) || samePath(target, currentTop)) throw badRequest('不能删除当前正在使用的工作区')
    /* 打开为独立项目的 worktree 不能被删掉（会留下失效根与孤儿 PTY/LSP）；
       排除当前请求所在项目，它已由上面的 currentTop 守卫覆盖。 */
    const currentRoot = await canonicalPath(root)
    const opened = env.projects.list().find((item) => !samePath(item.root, currentRoot) &&
      (samePath(target, item.root) || within(item.root, target) || within(target, item.root)))
    if (opened !== undefined) throw new ApiError('worktree-in-use', '该隔离工作区已作为项目打开，请先忘记项目后再删除', 409)
    const records = await parseWorktreeList(await git(root, ['worktree', 'list', '--porcelain']))
    const record = records.find((item) => samePath(item.path, target))
    if (record === undefined) throw badRequest('隔离工作区不存在')
    if (!record.managed || record.main || record.bare) throw badRequest('只能删除由 IDE 创建的隔离工作区')
    if (record.locked) throw badRequest('隔离工作区已锁定，无法删除')
    const ignored = (await git(target, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']))
      .split('\u0000')
      .filter((item) => item !== '')
    if (ignored.length > 0) {
      throw new ApiError('worktree-ignored', `隔离工作区包含被忽略的文件，请先清理后再删除：${ignored.slice(0, 20).join('、')}`, 409)
    }
    await git(root, ['worktree', 'remove', record.path], 120_000)
    return { ok: true, path: target }
  })

  /**
   * 把受管 worktree 分支合回当前主工作区：要求当前在主工作区且两边都干净；
   * 能快进则快进，否则普通合并；冲突停下保留现场给 Git 面板处理，不自动提交、不推送、不删 worktree。
   */
  router.method('git.worktreeMerge', async (body) => {
    const { root, apiBase, isGit, project } = await repoContext(env, body)
    if (!isGit) throw badRequest('当前工作区不是 Git 仓库')
    await assertNoActiveTurn(env, project.root, '合回隔离工作区')
    const raw = typeof body.path === 'string' ? body.path.trim() : ''
    if (raw === '') throw badRequest('缺少要合回的 worktree 路径')
    const target = await canonicalPath(raw)
    if (!(await isManagedWorktreePath(target))) throw badRequest('只能合回由 IDE 创建的隔离工作区')
    if (samePath(target, root)) throw badRequest('不能把工作区合回自己')
    const records = await parseWorktreeList(await git(root, ['worktree', 'list', '--porcelain']))
    const main = records.find((record) => record.main === true)
    const currentTop = await canonicalPath((await git(root, ['rev-parse', '--show-toplevel']).catch(() => '')).trim() || root)
    if (main === undefined || !samePath(main.path, currentTop)) throw badRequest('请先切回主工作区，再合回隔离工作区')
    const record = records.find((item) => samePath(item.path, target))
    if (record === undefined) throw new ApiError('worktree-not-found', '隔离工作区不存在', 404)
    if (!record.managed || record.main || record.bare) throw badRequest('只能合回由 IDE 创建的隔离工作区')
    if (record.detached || record.branch === '') throw new ApiError('worktree-detached', '隔离工作区处于 detached HEAD，无法确定要合回的分支', 400)
    const sourceDirty = await git(target, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (sourceDirty !== '') throw new ApiError('worktree-dirty', '隔离工作区还有未提交改动，请先提交后再合回', 409)
    const mainDirty = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (mainDirty !== '') throw new ApiError('worktree-dirty', '主工作区还有未提交改动，请先提交后再合回', 409)
    const ref = `refs/heads/${record.branch}`
    const counts = (await git(root, ['rev-list', '--left-right', '--count', `HEAD...${ref}`])).trim().split(/\s+/u)
    const mainOnly = Number(counts[0]) || 0
    const branchOnly = Number(counts[1]) || 0
    if (branchOnly === 0) return { ok: true, merged: false, reason: 'already-up-to-date', branch: record.branch }
    try {
      await git(root, ['merge', '--no-overwrite-ignore', '--no-edit', '--', ref], 120_000)
    } catch (error) {
      const unmerged = await git(root, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '')
      const files = unmerged.split('\u0000').filter((item) => item !== '')
      if (files.length > 0) {
        throw new ApiError('worktree-conflict', `合并发生冲突，已停止；请在源代码管理面板解决：${files.join('、')}`, 409)
      }
      const mergeHead = await git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '')
      if (mergeHead.trim() !== '') await git(root, ['merge', '--abort'], 120_000).catch(() => {})
      throw error
    }
    return { ok: true, merged: true, branch: record.branch, strategy: mainOnly === 0 ? 'fast-forward' : 'merge' }
  })

  router.method('git.isRepo', async (body) => {
    const project = env.projects.ensure(body.root)
    const text = await git(project.root, ['rev-parse', '--is-inside-work-tree']).catch(() => '')
    return { isGit: text.trim() === 'true' }
  })
}

/* 供 selftest 直接驱动内部实现（超时杀树、大小写卷判定），不影响正常注册路径。 */
export { git, gitSpawn, samePath }
