/**
 * AI 回合快照：按官方会话的运行状态给工作区拍基线/结束快照，支持列出本轮文件并撤销。
 * 快照是插件自己的，内容按 SHA-256 存在 ~/.dsh/ide-code/turns/blobs，不写进项目，不依赖 Git 或平台命令。
 * 恢复前逐文件核对当前内容仍等于回合结束快照，回合结束后用户又改过的文件绝不覆盖。
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { applyPatch, formatPatch, structuredPatch } from 'diff'
import { ApiError, badRequest, invalidArgument } from './context.js'
import { gitEnv } from './git-env.js'
import { withWriteLock } from './write-lock.js'
import { runCommand as run } from './process-utils.js'

const MAX_BUFFER = 32 * 1024 * 1024
const MAX_DIFF_BYTES = 512 * 1024
const MAX_TURNS = 10
/* active 回合超过该时长视为崩溃残留（正常回合远短于此），12h 后允许新回合覆盖。 */
const STALE_ACTIVE_MS = 12 * 60 * 60 * 1000
/* 快照上限：更大的文件不读盘、不落 blob。整读超大文件会撑爆宿主内存，还会在 10 份
   manifest 生命周期内把内容重复写到磁盘；oversize 条目让 diff 明确「太大无法预览」，
   撤销走 baselineUnsupportedEntry 的保守拒绝。 */
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024
const HISTORY_FILE = 'history.json'
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.turbo', '.cache', 'coverage',
  '.venv', 'venv', '__pycache__', 'Pods', 'DerivedData', '.gradle', '.mvn', 'vendor', '.idea', '.vscode',
])
/* 热重载会重新 import turns.js：锁与快照缓存挂 globalThis，避免新旧代对同一工作区各持一把锁 */
const turnsState = (globalThis.__ideTurnsState ??= {
  locks: new Map(),
  /* 快照写块、撤销读块与跨根 GC 共享这一把全局锁：只锁单个根挡不住别的根触发 GC。 */
  blobLock: Promise.resolve(),
  snapshotMeta: new Map(),
})
const { locks, snapshotMeta } = turnsState

/* 快照复用缓存：按根记「上一次快照的 (mtimeMs,size,mode) → hash」。
   同一回合里基线快照与终局快照之间有大量文件没动，命中就跳过整文件读盘与 SHA-256。
   ponytail: 只信任 2 秒以上未变的 mtime（mtime 粒度约 1 秒，刚写过的文件仍按老路全文重读），
   根数上限 8，超出按插入顺序淘汰。 */
const SNAPSHOT_META_ROOTS = 8
const SNAPSHOT_META_STABLE_MS = 2000

function withBlobLock(fn) {
  const result = turnsState.blobLock.catch(() => undefined).then(fn)
  turnsState.blobLock = result.catch(() => undefined)
  return result
}

function turnsRoot() {
  return resolve(join(homedir(), '.dsh', 'ide-code', 'turns'))
}

function blobsDir() {
  return join(turnsRoot(), 'blobs')
}

function rootKey(root) {
  const normalized = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 24)
}

function rootDir(root) {
  return join(turnsRoot(), 'roots', rootKey(root))
}

function within(root, target) {
  const rel = relative(root, target)
  return rel === '' || rel === '.' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function safeJoin(root, rel) {
  /* 反斜杠只在 Windows 是分隔符；POSIX 允许文件名里出现字面反斜杠，不能一概拒绝。 */
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0') || (process.platform === 'win32' && rel.includes('\\'))) throw invalidArgument('path')
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw invalidArgument('path')
  if (rel.split('/').some((part) => part === '' || part === '.' || part === '..')) throw invalidArgument('path')
  const absolute = resolve(root, ...rel.split('/'))
  if (!within(root, absolute)) throw badRequest('path is outside workspace')
  return absolute
}

function isMissingPathError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

function unsupportedSnapshotEntry(kind, error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  return code === '' ? { unsupported: kind } : { unsupported: kind, code }
}

function isUnsupportedSnapshotEntry(entry) {
  return entry !== null && typeof entry === 'object' && typeof entry.unsupported === 'string'
}

function isUnreadableDirEntry(entry) {
  return isUnsupportedSnapshotEntry(entry) && entry.unsupported === 'unreadable-dir'
}

function baselineUnsupportedEntry(baseline, path) {
  const exact = baseline?.[path]
  if (isUnsupportedSnapshotEntry(exact)) return exact
  let slash = path.lastIndexOf('/')
  while (slash > 0) {
    const ancestor = baseline?.[path.slice(0, slash)]
    if (isUnreadableDirEntry(ancestor)) return ancestor
    slash = path.lastIndexOf('/', slash - 1)
  }
  return null
}

async function assertRestorePath(abs, realRoot) {
  let parent = dirname(abs)
  let info = await lstat(parent).catch((error) => {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  })
  while (info === null) {
    const up = dirname(parent)
    if (up === parent) break
    parent = up
    info = await lstat(parent).catch((error) => {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
      throw error
    })
  }
  const realParent = await realpath(parent)
  const parentInfo = await stat(realParent)
  if (!parentInfo.isDirectory() || !within(realRoot, realParent)) {
    throw new ApiError('turn-restore-failed', `目标父目录不在真实工作区内：${abs}`, 500)
  }
  const targetInfo = await lstat(abs).catch((error) => {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  })
  if (targetInfo !== null && !targetInfo.isFile() && !targetInfo.isSymbolicLink()) {
    throw new ApiError('turn-restore-failed', `目标不是普通文件或符号链接：${abs}`, 500)
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function withLock(root, fn) {
  const key = rootKey(root)
  const previous = locks.get(key) ?? Promise.resolve()
  const result = previous.catch(() => undefined).then(fn)
  const tail = result.catch(() => undefined)
  locks.set(key, tail)
  void tail.finally(() => { if (locks.get(key) === tail) locks.delete(key) })
  return result
}

async function gitOut(root, args) {
  /* 与 git.js 共用 gitEnv：宿主从带 GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE 的 git 上下文启动时，
     若不剔除，快照会指向另一个仓库或外部 index，撤销时写错目标。 */
  const { stdout } = await run('git', ['-C', root, ...args], {
    maxBuffer: MAX_BUFFER,
    timeout: 30_000,
    encoding: 'utf8',
    env: gitEnv(),
  })
  return stdout
}

async function walkWorkspace(root, includeFiles) {
  const files = []
  const blocked = []
  const queue = ['']
  /* 用游标而不是 shift()：shift 每次搬移整个队列，目录一多就是 O(n²) */
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const relDir = queue[cursor]
    let entries = []
    try {
      entries = await readdir(relDir === '' ? root : safeJoin(root, relDir), { withFileTypes: true })
    } catch (error) {
      /* 目录不可读时整个子树都无法确认基线；记录标记，后续 diff/restore 必须保守拒绝而不是当成新增删除。 */
      if (relDir !== '' && !isMissingPathError(error)) blocked.push({ rel: relDir, error })
      continue
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      /* 非 Git 工作区也要让软链本身成为可见的叶条目，否则新建/替换/删除软链在快照里完全消失；
         只记录链接路径，不递归进入软链目录。Git 分支传 includeFiles=false，行为保持不变。 */
      if (entry.isSymbolicLink()) {
        if (includeFiles) files.push(rel)
        continue
      }
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(rel)
      } else if (includeFiles && entry.isFile()) {
        files.push(rel)
      }
    }
  }
  return { paths: files, blocked }
}

async function listFiles(root) {
  const inside = await gitOut(root, ['rev-parse', '--is-inside-work-tree']).catch(() => '')
  if (inside.trim() === 'true') {
    /* ls-files 在子目录运行输出相对当前目录的路径；-z 保留空格/中文且不做转义。 */
    const out = await gitOut(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    const paths = out.split('\0').filter((item) => item !== '')
    const { blocked } = await walkWorkspace(root, false)
    const kept = []
    for (const item of blocked) {
      let ignored = false
      try {
        await gitOut(root, ['check-ignore', '-q', '--', item.rel])
        ignored = true
      } catch {}
      if (!ignored) kept.push(item)
    }
    return { paths, blocked: kept }
  }
  return await walkWorkspace(root, true)
}

async function ensureBlob(hash, buffer) {
  const dir = blobsDir()
  const target = join(dir, hash)
  try {
    await stat(target)
    /* 复用旧块也要刷新 mtime，否则它在 24h GC 眼里仍是「无人引用的旧块」 */
    await utimes(target, new Date(), new Date()).catch(() => {})
    return
  } catch {
    /* 首次写入 */
  }
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `.${hash}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  await writeFile(temp, buffer)
  try {
    await rename(temp, target)
  } catch (error) {
    await unlink(temp).catch(() => {})
    try {
      await stat(target)
    } catch {
      throw error
    }
  }
}

async function snapshotWorkspace(root) {
  return withBlobLock(() => snapshotWorkspaceLocked(root))
}

async function snapshotWorkspaceLocked(root) {
  const { paths, blocked } = await listFiles(root)
  const cached = snapshotMeta.get(root)
  const reusable = cached === undefined || Date.now() - cached.at < SNAPSHOT_META_STABLE_MS ? null : cached.entries
  const meta = new Map()
  /* null 原型：根级 __proto__ 文件不能触发原型赋值而丢出快照。 */
  const entries = Object.create(null)
  for (const item of blocked) entries[item.rel] = unsupportedSnapshotEntry('unreadable-dir', item.error)
  let cursor = 0
  const worker = async () => {
    while (cursor < paths.length) {
      const index = cursor
      cursor += 1
      const rel = paths[index]
      let abs
      try {
        abs = safeJoin(root, rel)
      } catch (error) {
        /* 路径非法（例如 Windows 下含反斜杠/盘符的列目录结果）不能静默当成不存在：记录 unsupported，
           让 diff/restore 保守拒绝该路径，而不是把本来存在的文件当作可覆盖的新增/删除。 */
        entries[rel] = unsupportedSnapshotEntry('invalid-path', error)
        continue
      }
      let info
      try {
        info = await lstat(abs)
      } catch (error) {
        if (!isMissingPathError(error)) entries[rel] = unsupportedSnapshotEntry('unreadable', error)
        continue
      }
      if (info.isSymbolicLink()) {
        let link
        try {
          link = await readlink(abs)
        } catch (error) {
          if (!isMissingPathError(error)) entries[rel] = unsupportedSnapshotEntry('unreadable', error)
          continue
        }
        const targetInfo = await stat(abs).catch(() => null)
        entries[rel] = { link, linkType: targetInfo?.isDirectory() ? 'dir' : 'file', mode: info.mode & 0o777 }
        continue
      }
      if (!info.isFile()) {
        entries[rel] = unsupportedSnapshotEntry('special')
        continue
      }
      if (info.size > MAX_SNAPSHOT_FILE_BYTES) {
        entries[rel] = unsupportedSnapshotEntry('oversize')
        continue
      }
      const prior = reusable === null ? undefined : reusable.get(rel)
      if (prior !== undefined && prior.size === info.size && prior.mtimeMs === info.mtimeMs && prior.mode === (info.mode & 0o777)) {
        /* 内容按 (size,mtime) 判定未变：hash 直接沿用，不必重写 blob。
           前提是上一次快照属于上一回合的 manifest（保留 MAX_TURNS 份），blob 才不会被 GC 清掉。 */
        meta.set(rel, { mtimeMs: info.mtimeMs, size: info.size, mode: prior.mode, hash: prior.hash })
        entries[rel] = { hash: prior.hash, size: prior.size, mode: prior.mode }
        continue
      }
      let buffer
      try {
        buffer = await readFile(abs)
      } catch (error) {
        if (!isMissingPathError(error)) entries[rel] = unsupportedSnapshotEntry('unreadable', error)
        continue
      }
      const hash = sha256(buffer)
      await ensureBlob(hash, buffer)
      meta.set(rel, { mtimeMs: info.mtimeMs, size: buffer.length, mode: info.mode & 0o777, hash })
      entries[rel] = { hash, size: buffer.length, mode: info.mode & 0o777 }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, Math.max(1, paths.length)) }, () => worker()))
  /* ponytail: 超大工作区不存复用表，避免为省一次读盘多占几十 MB 常驻内存。 */
  if (meta.size <= 50000) {
    snapshotMeta.delete(root)
    snapshotMeta.set(root, { at: Date.now(), entries: meta })
    if (snapshotMeta.size > SNAPSHOT_META_ROOTS) {
      const oldest = snapshotMeta.keys().next()
      if (oldest.done !== true && oldest.value !== root) snapshotMeta.delete(oldest.value)
    }
  }
  return entries
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, JSON.stringify(value), 'utf8')
  try {
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

function validTurnId(value) {
  return typeof value === 'string' && /^[a-z0-9-]{8,80}$/i.test(value)
}

function manifestPath(root, turnId) {
  if (!validTurnId(turnId)) throw badRequest('turnId is invalid')
  return join(rootDir(root), `${turnId}.json`)
}

async function readManifest(root, turnId) {
  return normalizeManifestSides(await readJson(manifestPath(root, turnId)))
}

/* 快照侧是「路径 → 条目」的字典：JSON.parse 回来是普通对象，根目录下名为 __proto__/constructor
   的文件会被当成原型成员读到（diff 误判 M、撤销报快照损坏）。读取时统一换成空原型对象。 */
function normalizeManifestSides(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return manifest
  const normalize = (side) => (side !== null && typeof side === 'object' && !Array.isArray(side) ? Object.assign(Object.create(null), side) : side)
  return { ...manifest, baseline: normalize(manifest.baseline), final: normalize(manifest.final), hunkAdjusted: normalize(manifest.hunkAdjusted) }
}

async function writeManifest(root, manifest) {
  await writeJsonAtomic(manifestPath(root, manifest.turnId), manifest)
}

function activeDir(root) {
  return join(rootDir(root), 'active')
}

function activePointer(root, sessionId) {
  const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
  return join(activeDir(root), `${key}.json`)
}

async function setActive(root, manifest) {
  await writeJsonAtomic(activePointer(root, manifest.sessionId), {
    turnId: manifest.turnId,
    sessionId: manifest.sessionId,
    startedAt: manifest.startedAt,
    at: Date.now(),
  })
}

async function clearActive(root, sessionId) {
  await rm(activePointer(root, sessionId), { force: true })
}

async function readActive(root, sessionId) {
  const active = await readJson(activePointer(root, sessionId))
  if (active === null || !validTurnId(active.turnId)) return null
  const manifest = await readManifest(root, active.turnId).catch(() => null)
  return manifest !== null && manifest.status === 'active' && manifest.sessionId === sessionId ? manifest : null
}

/** 轮询只读这里的小指针，不解析每个回合的大 manifest；活跃回合的真实收尾仍以 manifest 为准。 */
async function readActivePointers(root) {
  let names = []
  try {
    names = await readdir(activeDir(root))
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const active = await readJson(join(activeDir(root), name))
    if (active === null || !validTurnId(active.turnId)) continue
    out.push({
      turnId: active.turnId,
      sessionId: typeof active.sessionId === 'string' ? active.sessionId : '',
      status: 'active',
      startedAt: active.startedAt ?? 0,
      finishedAt: null,
      restoredAt: null,
      files: [],
    })
  }
  out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  return out
}

async function readHistory(root) {
  const value = await readJson(join(rootDir(root), HISTORY_FILE))
  return Array.isArray(value) ? value.filter((item) => item !== null && typeof item === 'object' && Array.isArray(item.files)) : []
}

async function writeHistoryEntry(root, manifest) {
  const summary = publicSummary(manifest, false)
  const history = [summary, ...(await readHistory(root)).filter((item) => item.turnId !== summary.turnId)]
  await writeJsonAtomic(join(rootDir(root), HISTORY_FILE), history.slice(0, MAX_TURNS))
}

async function listManifests(root) {
  let names = []
  try {
    names = await readdir(rootDir(root))
  } catch {
    return []
  }
  const manifests = []
  for (const name of names) {
    if (!name.endsWith('.json') || name === HISTORY_FILE) continue
    const turnId = name.slice(0, -'.json'.length)
    if (!validTurnId(turnId)) continue
    const manifest = normalizeManifestSides(await readJson(manifestPath(root, turnId)))
    if (manifest !== null && typeof manifest === 'object' && Array.isArray(manifest.changed)) manifests.push(manifest)
  }
  return manifests
}

/**
 * 崩溃窗口会留下 active manifest 却没有指针（writeManifest 与 setActive 之间被杀/写盘失败），
 * 也会留下超过 STALE_ACTIVE_MS 仍没被结束的回合。前者会让之后每个回合都被判时间重叠、
 * 撤销永久 409；后者只会挡住其它会话。这里在根锁内回收这两类孤儿。
 */
async function sweepOrphanActiveManifests(root) {
  const pointers = await readActivePointers(root)
  const pointed = new Set(pointers.map((item) => item.turnId))
  const manifests = await listManifests(root)
  const byId = new Map(manifests.map((item) => [item.turnId, item]))
  /* 崩溃窗口：finalize 写完 done 清单、还没清指针就被杀。指针指向的清单已非 active，
     只按 active 清单扫永远扫不到，ai.turnState 会永久显示回合进行中。 */
  for (const pointer of pointers) {
    const manifest = byId.get(pointer.turnId)
    if (manifest !== undefined && manifest.status === 'active') continue
    if (pointer.sessionId !== '') await clearActive(root, pointer.sessionId)
  }
  const staleBefore = Date.now() - STALE_ACTIVE_MS
  for (const manifest of manifests) {
    if (manifest.status !== 'active') continue
    if (pointed.has(manifest.turnId) && (Number(manifest.startedAt) || 0) > staleBefore) continue
    await rm(manifestPath(root, manifest.turnId), { force: true })
    /* 只清指向这个回合的指针；同会话可能已开了新回合，别误删它的指针 */
    if (pointed.has(manifest.turnId) && typeof manifest.sessionId === 'string' && manifest.sessionId !== '') {
      await clearActive(root, manifest.sessionId)
    }
  }
}

function publicSummary(manifest, active = false) {
  const restored = new Set(Array.isArray(manifest.restoredPaths) ? manifest.restoredPaths : [])
  return {
    turnId: manifest.turnId,
    sessionId: manifest.sessionId,
    status: active ? 'active' : manifest.status,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt ?? null,
    restoredAt: manifest.restoredAt ?? null,
    overlap: manifest.overlap === true,
    files: active
      ? []
      : (Array.isArray(manifest.changed) ? manifest.changed : []).map((item) => ({ ...item, restored: restored.has(item.path) })),
  }
}

/**
 * 这个回合的时间段是否与同工作区其它回合重叠。
 * 快照按整个工作区做差，重叠期间的文件变化无法归到具体会话；
 * 一旦重叠，撤销就可能连带撤掉另一个会话的成果，因此必须标记为不可安全撤销。
 */
async function overlapsOtherTurn(root, manifest, finishedAt) {
  const start = Number(manifest.startedAt) || 0
  await sweepOrphanActiveManifests(root)
  for (const other of await listManifests(root)) {
    if (other.turnId === manifest.turnId) continue
    const otherStart = Number(other.startedAt) || 0
    const otherEnd = Number(other.finishedAt) || Number.MAX_SAFE_INTEGER
    if (otherStart < finishedAt && otherEnd > start) return true
  }
  return false
}

function diffSnapshots(baseline, final, restoredPaths) {
  const restored = new Set(restoredPaths)
  const keys = new Set([...Object.keys(baseline), ...Object.keys(final)])
  const changed = []
  for (const path of keys) {
    const before = baseline[path]
    const after = final[path]
    /* unreadable-dir 是目录快照标记，不是真实文件路径：只增删标记不产生文件改动。 */
    if (isUnreadableDirEntry(before) && after === undefined) continue
    if (isUnreadableDirEntry(after) && before === undefined) continue
    if (sameSnapshotEntry(before, after)) continue
    const covering = baselineUnsupportedEntry(baseline, path)
    const status = before === undefined ? (covering === null ? 'A' : 'M') : after === undefined ? 'D' : 'M'
    const entry = { path, status }
    const unsupported = isUnsupportedSnapshotEntry(before) ? before : isUnsupportedSnapshotEntry(after) ? after : covering
    if (unsupported !== null) {
      entry.unsupported = unsupported.unsupported
      if (typeof unsupported.code === 'string') entry.code = unsupported.code
    }
    if (restored.has(path)) entry.restored = true
    changed.push(entry)
  }
  changed.sort((a, b) => a.path.localeCompare(b.path))
  return changed
}

/** 回合快照只用于只读 diff；按块撤销时用同一份原文重新切块，绝不信任客户端传来的行号。 */
function turnHunks(left, right) {
  let patch
  try {
    patch = structuredPatch('a', 'b', left, right, '', '', { context: 3 })
  } catch {
    return []
  }
  return (patch.hunks ?? []).map((hunk, index) => {
    const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
    const id = sha256(Buffer.from(`${header}\n${hunk.lines.join('\n')}`)).slice(0, 16)
    return {
      index,
      header,
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      id,
      lines: hunk.lines,
    }
  })
}

/** 把选中的块反向应用：只回退这一块，其余 AI 改动保留。 */
function reverseHunkContent(left, right, current, index) {
  const hunks = turnHunks(left, right)
  const hunk = hunks[index]
  if (hunk === undefined) return { text: null, remaining: 0 }
  const invert = (line) => {
    if (line.startsWith('+')) return `-${line.slice(1)}`
    if (line.startsWith('-')) return `+${line.slice(1)}`
    return line
  }
  const reversed = formatPatch({
    oldFileName: 'a',
    newFileName: 'b',
    oldHeader: '',
    newHeader: '',
    hunks: [{
      oldStart: hunk.newStart,
      oldLines: hunk.newLines,
      newStart: hunk.oldStart,
      newLines: hunk.oldLines,
      lines: hunk.lines.map(invert),
    }],
  })
  const text = applyPatch(current, reversed, { fuzzFactor: 0 })
  return { text: typeof text === 'string' ? text : null, remaining: hunks.length - 1 }
}

async function finalizeLocked(root, manifest) {
  const final = await snapshotWorkspace(root)
  const restoredPaths = Array.isArray(manifest.restoredPaths) ? manifest.restoredPaths : []
  const finishedAt = Date.now()
  const finished = {
    ...manifest,
    status: 'done',
    finishedAt,
    overlap: await overlapsOtherTurn(root, manifest, finishedAt),
    final,
    changed: diffSnapshots(manifest.baseline ?? {}, final, restoredPaths),
  }
  await writeManifest(root, finished)
  await clearActive(root, manifest.sessionId)
  await writeHistoryEntry(root, finished)
  await prune(root)
  return finished
}

async function prune(root) {
  await sweepOrphanActiveManifests(root)
  const manifests = await listManifests(root)
  const activeIds = new Set(manifests.filter((item) => item.status === 'active').map((item) => item.turnId))
  const finished = manifests.filter((item) => item.status !== 'active')
  finished.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  const kept = finished.slice(0, MAX_TURNS)
  for (const manifest of finished.slice(MAX_TURNS)) {
    await rm(manifestPath(root, manifest.turnId), { force: true })
  }
  const keptIds = new Set([...activeIds, ...kept.map((item) => item.turnId)])
  const history = (await readHistory(root)).filter((item) => keptIds.has(item.turnId)).slice(0, MAX_TURNS)
  await writeJsonAtomic(join(rootDir(root), HISTORY_FILE), history)
}

/** 只在回合结束后清理超过 24 小时且没被任何保留回合引用的内容块；刚写入的块留给在途快照。 */
function sameSnapshotEntry(left, right) {
  if (left === undefined || left === null || right === undefined || right === null) {
    return (left === undefined || left === null) && (right === undefined || right === null)
  }
  if (isUnsupportedSnapshotEntry(left) || isUnsupportedSnapshotEntry(right)) {
    return isUnsupportedSnapshotEntry(left) && isUnsupportedSnapshotEntry(right) && left.unsupported === right.unsupported
  }
  if (left.link !== undefined || right.link !== undefined) {
    return left.link !== undefined && right.link !== undefined && left.link === right.link && left.linkType === right.linkType
  }
  if (left.hash !== right.hash) return false
  if (process.platform !== 'win32' && typeof left.mode === 'number' && typeof right.mode === 'number') {
    return left.mode === right.mode
  }
  return true
}

async function garbageCollectOldBlobs() {
  return withBlobLock(() => garbageCollectOldBlobsLocked())
}

async function garbageCollectOldBlobsLocked() {
  const dir = blobsDir()
  const roots = join(turnsRoot(), 'roots')
  let rootNames = []
  let names = []
  try {
    rootNames = await readdir(roots)
    names = await readdir(dir)
  } catch {
    return
  }
  const referenced = new Set()
  for (const rootName of rootNames) {
    for (const manifest of await listManifestsByDir(join(roots, rootName))) {
      for (const side of [manifest.baseline, manifest.final, manifest.hunkAdjusted]) {
        if (side === null || typeof side !== 'object') continue
        for (const entry of Object.values(side)) if (typeof entry?.hash === 'string') referenced.add(entry.hash)
      }
    }
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  for (const name of names) {
    if (referenced.has(name) || (name.startsWith('.') && !name.endsWith('.tmp'))) continue
    const file = join(dir, name)
    const info = await stat(file).catch(() => null)
    if (info !== null && info.mtimeMs < cutoff) await unlink(file).catch(() => {})
  }
}

async function listManifestsByDir(dir) {
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json') || name === HISTORY_FILE) continue
    const manifest = normalizeManifestSides(await readJson(join(dir, name)))
    if (manifest !== null && typeof manifest === 'object') out.push(manifest)
  }
  return out
}

function newTurnId() {
  return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

async function beginLocked(root, sessionId) {
  await sweepOrphanActiveManifests(root)
  const active = await readActive(root, sessionId)
  if (active !== null) {
    /* 进程崩溃/被强杀时收尾代码不会执行，active 清单会永久残留，之后每次 begin 都直接复用同一个
       回合、changed 永远算不出、撤销永远 busy。超过 12h 视为死回合：它的快照已无意义，丢弃后开新回合。 */
    if (Date.now() - (Number(active.startedAt) || 0) > STALE_ACTIVE_MS) {
      await rm(manifestPath(root, active.turnId), { force: true })
      await clearActive(root, sessionId)
    } else {
      return { active: true, turn: publicSummary(active, true) }
    }
  }
  const baseline = await snapshotWorkspace(root)
  const manifest = {
    turnId: newTurnId(),
    root,
    sessionId,
    status: 'active',
    startedAt: Date.now(),
    finishedAt: null,
    baseline,
    final: null,
    changed: [],
    restoredPaths: [],
    /* 回合进行中用户亲自保存过的相对路径：这些改动不能算 AI 改动，撤销时绝不覆盖。 */
    userPaths: [],
  }
  await writeManifest(root, manifest)
  await setActive(root, manifest)
  return { active: true, turn: publicSummary(manifest, true) }
}

/* 崩溃/关页遗留的回合不能按正常收尾：final 快照取「现在」，会把重开 IDE 前的用户改动算成 AI 改动并允许撤销。
   abandon 只释放 active 指针、标记不可撤销，不生成 final/changed。 */
async function abandonLocked(root, sessionId, expectedTurnId = '') {
  const active = await readActive(root, sessionId)
  if (active === null) {
    await clearActive(root, sessionId)
    return { active: false, turn: null }
  }
  if (expectedTurnId !== '' && active.turnId !== expectedTurnId) {
    return { active: true, turn: null, skipped: true }
  }
  const abandoned = { ...active, status: 'abandoned', finishedAt: Date.now(), final: null, changed: [] }
  await writeManifest(root, abandoned)
  await clearActive(root, sessionId)
  await prune(root)
  return { active: false, turn: null }
}

async function endLocked(root, sessionId, expectedTurnId = '') {
  const active = await readActive(root, sessionId)
  if (active === null) {
    await clearActive(root, sessionId)
    return { active: false, turn: null }
  }
  /* 崩溃清理可能拿着旧回合 ID 迟到；同会话若已开了新回合，不能按 sessionId 误结束新回合。 */
  if (expectedTurnId !== '' && active.turnId !== expectedTurnId) {
    return { active: true, turn: null, skipped: true }
  }
  const finished = await finalizeLocked(root, active)
  return { active: false, turn: publicSummary(finished, false) }
}

async function currentSnapshotEntry(abs) {
  let info
  try {
    info = await lstat(abs)
  } catch (error) {
    if (isMissingPathError(error)) return null
    return unsupportedSnapshotEntry('unreadable', error)
  }
  if (info.isSymbolicLink()) {
    let link
    try {
      link = await readlink(abs)
    } catch (error) {
      if (isMissingPathError(error)) return null
      return unsupportedSnapshotEntry('unreadable', error)
    }
    const targetInfo = await stat(abs).catch(() => null)
    return { link, linkType: targetInfo?.isDirectory() ? 'dir' : 'file', mode: info.mode & 0o777 }
  }
  if (!info.isFile()) return unsupportedSnapshotEntry('special')
  if (info.size > MAX_SNAPSHOT_FILE_BYTES) return unsupportedSnapshotEntry('oversize')
  let buffer
  try {
    buffer = await readFile(abs)
  } catch (error) {
    if (isMissingPathError(error)) return null
    return unsupportedSnapshotEntry('unreadable', error)
  }
  return { hash: sha256(buffer), mode: info.mode & 0o777 }
}

/* Windows 的 rename 不能覆盖已有软链：先把当前目标改名为同目录唯一备份，再安装 temp。
   安装失败时必须把备份改名回原路径（失败要显式报错并保留备份）；全部成功后才删除备份。
   POSIX 不调用此函数，继续走原子替换的普通 rename。 */
async function installRestoreTempOnWindows(abs, temp, cleanupTemp) {
  const backup = join(dirname(abs), `.ide-ai-restore-backup-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  try {
    await rename(abs, backup)
  } catch (error) {
    await cleanupTemp()
    throw error
  }
  try {
    await rename(temp, abs)
  } catch (installError) {
    let rollbackError = null
    try {
      await rename(backup, abs)
    } catch (error) {
      rollbackError = error
    }
    await cleanupTemp()
    if (rollbackError !== null) {
      const detail = (value) => (value instanceof Error ? value.message : String(value))
      throw new ApiError('turn-restore-failed', `恢复失败且原文件回滚失败（备份保留在 ${backup}）：${detail(installError)}；回滚错误：${detail(rollbackError)}`, 500)
    }
    throw installError
  }
  try {
    await rm(backup)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ApiError('turn-restore-failed', `恢复成功但清理原文件备份失败（备份保留在 ${backup}）：${detail}`, 500)
  }
}

/** 整文件恢复与按块撤销共用：其它会话仍在改这个工作区时一律拒绝撤销，不覆盖并行成果。 */
async function assertNoActiveTurn(root) {
  for (const item of await readActivePointers(root)) {
    if (await readActive(root, item.sessionId) !== null) {
      throw new ApiError('turn-active', '有 AI 会话仍在修改这个工作区，等结束后再撤销', 409)
    }
    await clearActive(root, item.sessionId)
  }
}

async function restoreLocked(root, turnId, rawPath) {
  const manifest = await readManifest(root, turnId)
  if (manifest === null) throw new ApiError('turn-not-found', '找不到这个 AI 回合的快照', 404)
  if (manifest.status === 'active') throw new ApiError('turn-active', 'AI 仍在修改，等本轮结束后再撤销', 409)
  if (manifest.status === 'abandoned') throw new ApiError('turn-abandoned', '这个回合在重开前已中断，不能撤销', 409)
  /* 与其它会话并行时，整工作区快照的 changed 不能代表本会话的改动；
     撤销会把另一个会话的成果一并撤掉，宁可拒绝也不假装可精确回退。 */
  await assertNoActiveTurn(root)
  /* 先报「还有会话在改」，再报重叠归属：并行期间用户最该看到的是等待，而不是历史重叠。 */
  if (manifest.overlap === true) throw new ApiError('turn-overlap', '这个 AI 回合与另一个会话在时间上重叠，改动无法归属，已禁止撤销；请按文件手工核对后再处理', 409)
  /* 兼容旧 manifest：收尾时没写过 overlap 的历史回合，按当时的其它回合时间段重新判断。 */
  if (manifest.overlap === undefined && await overlapsOtherTurn(root, manifest, Number(manifest.finishedAt) || Date.now())) {
    throw new ApiError('turn-overlap', '这个 AI 回合与另一个会话在时间上重叠，改动无法归属，已禁止撤销；请按文件手工核对后再处理', 409)
  }
  const changed = Array.isArray(manifest.changed) ? manifest.changed : []
  const restoredPaths = new Set(Array.isArray(manifest.restoredPaths) ? manifest.restoredPaths : [])
  const requested = typeof rawPath === 'string' && rawPath !== '' ? rawPath : null
  /* 用户在 AI 回合进行中亲自保存过这个文件：它的当前内容含用户改动，撤销会静默覆盖。
     单文件恢复直接拒绝；整轮恢复跳过它们并在结果里列出。 */
  const userEdited = Array.isArray(manifest.userPaths) ? manifest.userPaths : []
  if (requested !== null && manifestPathCovers(userEdited, requested)) {
    throw new ApiError('turn-user-edited', '这个文件在本轮期间被你保存过，撤销会覆盖你自己的修改；请先自行处理该文件', 409)
  }
  if (requested !== null && !changed.some((item) => item.path === requested)) {
    if (restoredPaths.has(requested)) return { ok: true, restored: [], alreadyRestored: true, status: manifest.status }
    throw new ApiError('turn-path-not-found', '该文件不在本回合改动清单中', 404)
  }
  const skippedUserEdited = changed
    .map((item) => item.path)
    .filter((path) => manifestPathCovers(userEdited, path) && !restoredPaths.has(path) && (requested === null || path === requested))
  const targets = changed
    .map((item) => item.path)
    .filter((path) => (requested === null || path === requested) && !restoredPaths.has(path) && !manifestPathCovers(userEdited, path))
  if (targets.length === 0) return { ok: true, restored: [], alreadyRestored: skippedUserEdited.length === 0, userEdited: skippedUserEdited, status: manifest.status }

  /* 先整批核对，再动手：只要有一个目标在回合结束后被用户改过，整批拒绝，不留下半套撤销。 */
  const realRoot = await realpath(root)
  const conflicts = []
  for (const path of targets) {
    const abs = safeJoin(root, path)
    await assertRestorePath(abs, realRoot)
    const base = manifest.baseline?.[path]
    if (baselineUnsupportedEntry(manifest.baseline, path) !== null) {
      throw new ApiError('turn-restore-failed', `该文件在回合开始时不可读或不是常规文件，无法安全恢复：${path}`, 500)
    }
    const current = await currentSnapshotEntry(abs)
    const adjusted = manifest.hunkAdjusted !== null && typeof manifest.hunkAdjusted === 'object' ? manifest.hunkAdjusted[path] : undefined
    const expected = adjusted ?? manifest.final?.[path]
    const currentEntry = current ?? undefined
    /* oversize/unreadable 只比较标记不比较内容：回合后用户把大文件改回同样大小也无法发现。
       宁可拒绝整文件恢复，也不能拿 baseline 覆盖用户内容。 */
    if (isUnsupportedSnapshotEntry(currentEntry) || isUnsupportedSnapshotEntry(expected)) {
      conflicts.push(path)
      continue
    }
    if (sameSnapshotEntry(currentEntry, expected ?? undefined)) continue
    /* 内容已写回但 manifest 还没落盘（崩溃/写失败）时，磁盘已是基线；重试按已恢复处理，不能判冲突。 */
    if (sameSnapshotEntry(currentEntry, base ?? undefined)) continue
    conflicts.push(path)
  }
  if (conflicts.length > 0) {
    throw new ApiError('turn-conflict', `这些文件在回合结束后又被修改，未撤销：${conflicts.join('、')}`, 409)
  }

  const restored = []
  try {
    for (const path of targets) {
      const abs = safeJoin(root, path)
      /* 与 fs.write 共用按路径队列，且拿到锁后重新核对：预检到落盘之间用户新保存的内容绝不能被覆盖。 */
      await withWriteLock(root, path, async () => {
        await assertRestorePath(abs, realRoot)
        const current = await currentSnapshotEntry(abs)
        const currentEntry = current ?? undefined
        const adjusted = manifest.hunkAdjusted !== null && typeof manifest.hunkAdjusted === 'object' ? manifest.hunkAdjusted[path] : undefined
        const expected = adjusted ?? manifest.final?.[path]
        const base = manifest.baseline?.[path]
        if (isUnsupportedSnapshotEntry(currentEntry) || isUnsupportedSnapshotEntry(expected)) {
          throw new ApiError('turn-conflict', `该文件超过快照上限或不可读，无法核对是否被改动，未覆盖：${path}`, 409)
        }
        const matchesBaseline = sameSnapshotEntry(currentEntry, base ?? undefined)
        if (!sameSnapshotEntry(currentEntry, expected ?? undefined)) {
          if (matchesBaseline) return
          throw new ApiError('turn-conflict', `该文件在撤销过程中被修改，未覆盖：${path}`, 409)
        }
        if (baselineUnsupportedEntry(manifest.baseline, path) !== null) {
          throw new ApiError('turn-restore-failed', `该文件在回合开始时不可读或不是常规文件，无法安全恢复：${path}`, 500)
        }
        if (base === undefined) {
          await unlink(abs).catch((error) => { if (error?.code !== 'ENOENT') throw error })
          return
        }
        const dir = dirname(abs)
        if (base.link !== undefined) {
          if (typeof base.link !== 'string') throw new ApiError('turn-restore-failed', 'snapshot link is invalid', 500)
          await mkdir(dir, { recursive: true })
          const temp = join(dir, `.ide-ai-restore-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
          const linkType = process.platform === 'win32' && base.linkType === 'dir' ? 'junction' : undefined
          let tempLink = false
          try {
            /* 先建临时软链并 rename 原子替换；Windows 撤销旧软链前先备份，安装失败可回滚，重试可继续。 */
            await symlink(base.link, temp, linkType)
            tempLink = true
            if (process.platform === 'win32' && current?.link !== undefined) {
              await installRestoreTempOnWindows(abs, temp, async () => { await unlink(temp).catch(() => {}) })
            } else {
              await rename(temp, abs)
            }
            tempLink = false
          } catch (error) {
            if (tempLink) await unlink(temp).catch(() => {})
            throw error
          }
          return
        }
        if (typeof base.hash !== 'string' || !/^[a-f0-9]{64}$/.test(base.hash)) throw new ApiError('turn-restore-failed', 'snapshot hash is invalid', 500)
        const buffer = await readFile(join(blobsDir(), base.hash))
        await mkdir(dir, { recursive: true })
        const temp = join(dir, `.ide-ai-restore-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
        let tempReady = false
        try {
          /* 先写临时文件再 rename 原子替换；POSIX 的 rename 会替换软链本身，不需要预先删除目标。 */
          await writeFile(temp, buffer)
          tempReady = true
          /* rename 在 Windows 上不能覆盖符号链接；用同目录备份替换，安装失败回滚原软链（不跟随目标）。 */
          if (process.platform === 'win32' && current?.link !== undefined) {
            await installRestoreTempOnWindows(abs, temp, async () => { await unlink(temp).catch(() => {}) })
          } else {
            await rename(temp, abs)
          }
          tempReady = false
        } catch (error) {
          if (tempReady) await unlink(temp).catch(() => {})
          throw error
        }
        /* 撤销 = 回到回合开始前：内容用 baseline blob，权限也必须恢复 baseline 的 mode（不是 AI 改后的 final）。 */
        const mode = base.mode
        if (process.platform !== 'win32' && typeof mode === 'number') await chmod(abs, mode).catch(() => {})
      })
      restored.push(path)
    }
  } catch (error) {
    /* 已恢复的文件已经落盘，必须写回 manifest，否则重试时会被当成「回合后又被修改」永久拒绝。 */
    if (restored.length > 0) {
      const nextRestored = [...restoredPaths, ...restored]
      manifest.restoredPaths = nextRestored
      manifest.restoredAt = Date.now()
      manifest.status = nextRestored.length >= changed.length ? 'restored' : 'done'
      await writeManifest(root, manifest)
      await writeHistoryEntry(root, manifest)
    }
    const partial = restored.length > 0 ? `已恢复：${restored.join('、')}；` : ''
    if (error instanceof ApiError && error.code === 'turn-conflict') {
      throw new ApiError('turn-conflict', `${partial}${error.message}`, 409)
    }
    throw new ApiError('turn-restore-failed', `${partial}${error instanceof Error ? error.message : String(error)}`, 500)
  }

  const nextRestored = [...restoredPaths, ...restored]
  manifest.restoredPaths = nextRestored
  manifest.restoredAt = Date.now()
  manifest.status = nextRestored.length >= changed.length ? 'restored' : 'done'
  await writeManifest(root, manifest)
  await writeHistoryEntry(root, manifest)
  return { ok: true, restored, status: manifest.status, userEdited: skippedUserEdited }
}

function toManifestPath(rel) {
  const normalized = process.platform === 'win32' ? String(rel).replace(/\\/g, '/') : String(rel)
  return normalized.replace(/^\.\//, '').replace(/\/+$/, '')
}

/* 用户删除/回收站/重命名整个目录时登记的是目录本身（expandTreePaths 在目录已不存在时只记一层），
   目录下的文件同样算用户碰过：按精确匹配会漏掉「目录被删、AI 改动清单里却有目录内文件」的情形，
   撤销就会把用户删掉的文件复活。 */
function manifestPathCovers(list, path) {
  const target = toManifestPath(path)
  return list.some((item) => {
    if (typeof item !== 'string') return false
    const kept = toManifestPath(item)
    return kept === target || target.startsWith(`${kept}/`)
  })
}

/**
 * 用户（编辑器保存）在某个 roots 的 AI 回合进行中亲自写了文件：记进所有 active manifest 的 userPaths，
 * 让 turnRestore/turnRestoreHunk 拒绝覆盖。调用点必须已经释放路径写锁——这里只取 root 锁，
 * 而撤销的顺序是 root 锁 → 路径写锁，持路径锁再取 root 锁会形成锁顺序反转。
 */
export async function noteUserWrite(root, path) {
  if (typeof root !== 'string' || root === '') return []
  /* 允许一次记一批：复制/粘贴/上传一批文件时逐个调用会反复抢 root 锁。
     任何一个路径非法都只跳过它，不影响其余路径。 */
  const paths = Array.isArray(path) ? path : [path]
  const valid = []
  for (const item of paths) {
    if (typeof item !== 'string' || item === '') continue
    try {
      safeJoin(root, item)
    } catch {
      continue
    }
    valid.push(item)
  }
  if (valid.length === 0) return []
  /* 返回「本次真正新增」的 (回合, 路径) 对：保存失败时只能撤掉这些，不能按路径把早先
     成功登记的条目也删掉（那会让撤销覆盖用户已经保存的内容）。 */
  const added = []
  await withLock(root, async () => {
    const active = (await listManifests(root)).filter((manifest) => manifest.status === 'active')
    for (const manifest of active) {
      const userPaths = Array.isArray(manifest.userPaths) ? manifest.userPaths : []
      const canonical = valid.map((item) => toManifestPath(item))
      /* 统一路径形态（./、Win 反斜杠）后再比对，避免 noteUserWrite 记为另一个 key 导致撤销覆盖用户保存。 */
      if (canonical.every((item) => userPaths.some((kept) => typeof kept === 'string' && toManifestPath(kept) === item))) continue
      const fresh = canonical.filter((item) => !userPaths.some((kept) => typeof kept === 'string' && toManifestPath(kept) === item))
      manifest.userPaths = [...userPaths, ...fresh]
      for (const item of fresh) added.push({ turnId: manifest.turnId, path: item })
      await writeManifest(root, manifest)
    }
  })
  return added
}

/** 该仓库是否有进行中的 AI 回合；改工作树前的 Git 操作据此拒绝，避免把用户操作记成 AI 改动后被撤销覆盖。 */
export async function hasActiveTurn(root) {
  if (typeof root !== 'string' || root === '') return false
  let active = false
  await withLock(root, async () => {
    /* 崩溃残留的 active 清单没有指针也会让本函数持续返回 true，挡住所有 Git 工作树操作 */
    await sweepOrphanActiveManifests(root)
    const manifests = await listManifests(root)
    active = manifests.some((manifest) => manifest.status === 'active')
  })
  return active
}

/**
 * noteUserWrite 必须在路径写锁之前登记（锁序：root 锁 → 路径锁），保存本身失败时这里把路径撤出登记，
 * 否则撤销会因为一条并不存在的「用户改动」错误拒绝。只删精确路径，目录级登记不动。
 */
export async function dropUserWrite(root, path) {
  if (typeof root !== 'string' || root === '') return
  /* 兼容两种调用：单个路径（旧调用方语义：删所有回合里的该路径），
     以及 noteUserWrite 返回的 { turnId, path } 条目（只删该回合里本次新增的登记）。 */
  const entries = (Array.isArray(path) ? path : [path])
    .map((item) => (typeof item === 'string' ? { turnId: null, path: item } : item))
    .filter((item) => item !== null && typeof item === 'object' && typeof item.path === 'string' && item.path !== '')
  if (entries.length === 0) return
  await withLock(root, async () => {
    const active = (await listManifests(root)).filter((manifest) => manifest.status === 'active')
    for (const manifest of active) {
      const scoped = entries.filter((item) => item.turnId === null || item.turnId === manifest.turnId)
      const canonical = new Set(scoped.map((item) => toManifestPath(item.path)))
      if (canonical.size === 0) continue
      const userPaths = Array.isArray(manifest.userPaths) ? manifest.userPaths : []
      const next = userPaths.filter((kept) => typeof kept === 'string' && !canonical.has(toManifestPath(kept)))
      if (next.length === userPaths.length) continue
      manifest.userPaths = next
      await writeManifest(root, manifest)
    }
  })
}

export function register(router, env) {
  const projectRoot = (body) => env.projects.ensure(body?.root).root

  /* fs.write 在用户保存成功后回调这里；env 是跨模块唯一入口，避免 fs.js 静态 import 出第二份模块状态。 */
  env.turns = { noteUserWrite, dropUserWrite, hasActiveTurn }

  router.method('ai.turnBegin', async (body) => {
    const root = projectRoot(body)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    return await withLock(root, () => beginLocked(root, sessionId))
  })

  router.method('ai.turnEnd', async (body) => {
    const root = projectRoot(body)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const turnId = typeof body.turnId === 'string' ? body.turnId : ''
    if (turnId !== '' && !validTurnId(turnId)) throw badRequest('turnId is invalid')
    const result = await withLock(root, () => endLocked(root, sessionId, turnId))
    void garbageCollectOldBlobs().catch(() => {})
    return result
  })

  router.method('ai.turnAbandon', async (body) => {
    const root = projectRoot(body)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const turnId = typeof body.turnId === 'string' ? body.turnId : ''
    if (turnId !== '' && !validTurnId(turnId)) throw badRequest('turnId is invalid')
    return await withLock(root, () => abandonLocked(root, sessionId, turnId))
  })

  router.method('ai.turnState', async (body) => {
    const root = projectRoot(body)
    /* 状态轮询就是清理点：指针指向非 active 清单时（收尾后崩溃），这里扫掉才不会永久显示进行中 */
    await withLock(root, () => sweepOrphanActiveManifests(root))
    const active = await readActivePointers(root)
    const history = await readHistory(root)
    return {
      active,
      last: history[0] ?? null,
      history,
    }
  })

  router.method('ai.turnDiff', async (body) => {
    const root = projectRoot(body)
    const turnId = typeof body.turnId === 'string' ? body.turnId : ''
    const path = typeof body.path === 'string' ? body.path : ''
    if (!validTurnId(turnId)) throw badRequest('turnId is invalid')
    safeJoin(root, path)
    const manifest = await readManifest(root, turnId)
    if (manifest === null) throw new ApiError('turn-not-found', '找不到这个 AI 回合', 404)
    if (manifest.status === 'abandoned') throw new ApiError('turn-abandoned', '这个回合在重开前已中断，不能撤销', 409)
    const entry = Array.isArray(manifest.changed) ? manifest.changed.find((item) => item.path === path) : null
    if (entry === undefined || entry === null) throw new ApiError('turn-path-not-found', '这个文件不在该回合的改动里', 404)
    const readSide = async (side) => {
      if (side === undefined || side === null) return ''
      if (isUnsupportedSnapshotEntry(side)) throw new ApiError('turn-diff-unavailable', `该文件在快照时不可读或不是常规文件，无法预览：${side.unsupported}`, 422)
      /* 软链快照只存 {link, linkType}，没有 hash；不能落到「快照已损坏」的误导文案 */
      if (side.link !== undefined) throw new ApiError('turn-diff-unavailable', '该文件是软链接，无法预览内容差异', 422)
      if (typeof side.hash !== 'string' || !/^[a-f0-9]{64}$/.test(side.hash)) throw new ApiError('turn-diff-unavailable', 'AI 改动快照已损坏，无法预览', 422)
      let buffer
      try {
        buffer = await readFile(join(blobsDir(), side.hash))
      } catch {
        throw new ApiError('turn-diff-unavailable', 'AI 改动快照已损坏，无法预览', 422)
      }
      if (buffer.length > MAX_DIFF_BYTES || buffer.includes(0)) throw new ApiError('turn-diff-unavailable', '该文件是二进制或超过 512KB，无法在编辑器中预览', 422)
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      } catch {
        throw new ApiError('turn-diff-unavailable', '该文件是二进制或无法按 UTF-8 解码，不能在编辑器中预览', 422)
      }
    }
    const baseline = manifest.baseline !== null && typeof manifest.baseline === 'object' ? manifest.baseline[path] : undefined
    const final = manifest.final !== null && typeof manifest.final === 'object' ? manifest.final[path] : undefined
    /* 已按块撤销的文件以 hunkAdjusted 快照为准；整文件已恢复的显示为空 diff。 */
    const restoredPaths = new Set(Array.isArray(manifest.restoredPaths) ? manifest.restoredPaths : [])
    const adjusted = manifest.hunkAdjusted !== null && typeof manifest.hunkAdjusted === 'object' ? manifest.hunkAdjusted[path] : undefined
    /* 整文件已恢复时右栏取 baseline：内容已回到起点，diff 自然为空，
    不能传 undefined——那会让 readSide 返回空串，整份基线显示成「全删」。 */
    const effectiveRight = restoredPaths.has(path) ? baseline : adjusted ?? final
    const [left, right] = await Promise.all([readSide(baseline), readSide(effectiveRight)])
    /* 文件在回合结束时已被删除、或快照不是文本时，没有可反向应用的块。 */
    const hunks = effectiveRight === undefined || effectiveRight === null ? [] : turnHunks(left, right)
    return { ok: true, path, status: entry.status, left, right, hunks, hunkRestorable: effectiveRight !== undefined && effectiveRight !== null && hunks.length > 0 }
  })

  /**
   * 回退回合 diff 中的单块：文件当前内容必须仍等于回合结束快照（或上一次按块撤销后的内容），
   * 只把这一块反向应用，其余 AI 改动不动。块头与 id 由服务端重新计算后比对。
   */
  router.method('ai.turnRestoreHunk', async (body) => {
    const root = projectRoot(body)
    const turnId = typeof body.turnId === 'string' ? body.turnId : ''
    const path = typeof body.path === 'string' ? body.path : ''
    const index = body.index
    if (!validTurnId(turnId)) throw badRequest('turnId is invalid')
    if (!Number.isInteger(index) || index < 0) throw badRequest('index is invalid')
    safeJoin(root, path)
    /* 按块撤销会改写 manifest 的 hunkAdjusted，必须与 begin/end/整文件恢复共用根锁，
       否则两个文件同时撤块会互相覆盖对方的快照记录。 */
    return await withLock(root, async () => {
    const manifest = await readManifest(root, turnId)
    if (manifest === null) throw new ApiError('turn-not-found', '找不到这个 AI 回合的快照', 404)
    if (manifest.status === 'active') throw new ApiError('turn-active', 'AI 仍在修改，等本轮结束后再撤销', 409)
  if (manifest.status === 'abandoned') throw new ApiError('turn-abandoned', '这个回合在重开前已中断，不能撤销', 409)
    await assertNoActiveTurn(root)
    if (manifest.overlap === true) throw new ApiError('turn-overlap', '这个 AI 回合与另一个会话在时间上重叠，改动无法归属，已禁止撤销；请按文件手工核对后再处理', 409)
    if (manifest.overlap === undefined && await overlapsOtherTurn(root, manifest, Number(manifest.finishedAt) || Date.now())) {
      throw new ApiError('turn-overlap', '这个 AI 回合与另一个会话在时间上重叠，改动无法归属，已禁止撤销；请按文件手工核对后再处理', 409)
    }
    const entry = Array.isArray(manifest.changed) ? manifest.changed.find((item) => item.path === path) : null
    if (entry === undefined || entry === null) throw new ApiError('turn-path-not-found', '这个文件不在该回合的改动里', 404)
    const restoredPaths = new Set(Array.isArray(manifest.restoredPaths) ? manifest.restoredPaths : [])
    if (restoredPaths.has(path)) throw new ApiError('turn-path-restored', '这个文件已整文件撤销，没有可回退的块', 409)
    if (Array.isArray(manifest.userPaths) && manifestPathCovers(manifest.userPaths, path)) {
      throw new ApiError('turn-user-edited', '这个文件在本轮期间被你保存过，按块撤销会覆盖你的修改；请先自行处理该文件', 409)
    }
    const readSide = async (side) => {
      if (side === undefined || side === null) return ''
      if (side.link !== undefined) throw new ApiError('turn-diff-unavailable', '该文件是软链接，无法按块撤销', 422)
      if (typeof side.hash !== 'string' || !/^[a-f0-9]{64}$/.test(side.hash)) throw new ApiError('turn-diff-unavailable', 'AI 改动快照已损坏，无法按块撤销', 422)
      let buffer
      try {
        buffer = await readFile(join(blobsDir(), side.hash))
      } catch {
        throw new ApiError('turn-diff-unavailable', 'AI 改动快照已损坏，无法按块撤销', 422)
      }
      if (buffer.length > MAX_DIFF_BYTES || buffer.includes(0)) throw new ApiError('turn-diff-unavailable', '该文件是二进制或超过 512KB，无法按块撤销', 422)
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      } catch {
        throw new ApiError('turn-diff-unavailable', '该文件无法按 UTF-8 解码，不能按块撤销', 422)
      }
    }
    const baseline = manifest.baseline?.[path]
    const finalEntry = manifest.final?.[path]
    if (finalEntry === undefined || finalEntry === null) throw new ApiError('turn-diff-unavailable', '该文件在回合结束时不存在，无法按块撤销', 422)
    const adjusted = manifest.hunkAdjusted !== null && typeof manifest.hunkAdjusted === 'object' ? manifest.hunkAdjusted[path] : undefined
    const expected = adjusted ?? finalEntry
    const [left, right] = await Promise.all([readSide(baseline), readSide(expected)])
    const hunks = turnHunks(left, right)
    const hunk = hunks[index]
    if (hunk === undefined) throw new ApiError('hunk-not-found', '该块已不存在，请刷新 diff 后重试', 404)
    if (typeof body.header !== 'string' || typeof body.id !== 'string' || body.header !== hunk.header || body.id !== hunk.id) {
      throw new ApiError('hunk-stale', '改动已变化，请刷新 diff 后重试', 409)
    }
    const abs = safeJoin(root, path)
    const realRoot = await realpath(root)
    const remaining = await withWriteLock(root, path, async () => {
      await assertRestorePath(abs, realRoot)
      const currentEntry = await currentSnapshotEntry(abs)
      if (isUnsupportedSnapshotEntry(currentEntry) || isUnsupportedSnapshotEntry(expected)) {
        throw new ApiError('turn-conflict', `该文件超过快照上限或不可读，无法核对是否被改动，未按块撤销：${path}`, 409)
      }
      /* 回合结束后又被用户（或另一个回合）改过：不猜、不覆盖，整块拒绝。
         已按块撤销的文件与 adjusted 快照比对，从而允许同一文件连续撤多块。 */
      if (!sameSnapshotEntry(currentEntry ?? undefined, expected)) {
        throw new ApiError('turn-conflict', `该文件在回合结束后又被修改，未按块撤销：${path}`, 409)
      }
      if (currentEntry === null || currentEntry.link !== undefined) throw new ApiError('turn-restore-failed', '该文件不是常规文件，无法按块撤销', 500)
      /* 快照侧用 TextDecoder 解码（UTF-8 BOM 会被丢掉），而 readFile('utf8') 会保留 BOM：
         两边首行差一个 \uFEFF，applyPatch 便永远对不上，带 BOM 的文件按块撤销一律 409。
         这里按快照同口径去 BOM，写回时再补上。 */
      const currentRaw = await readFile(abs, 'utf8')
      const hasBom = currentRaw.startsWith('\uFEFF')
      const current = hasBom ? currentRaw.slice(1) : currentRaw
      const applied = reverseHunkContent(left, right, current, index)
      if (applied.text === null) throw new ApiError('hunk-stale', '这一块已无法精确应用，请刷新 diff 后重试', 409)
      const nextText = hasBom && applied.text !== '' ? `\uFEFF${applied.text}` : applied.text
      /* AI 新建的文件把最后一块新增行全部撤掉后应回到「不存在」：写 0 字节文件会留下空文件，
         下一回合还会被当成新文件再收进来。 */
      if ((baseline === undefined || baseline === null) && applied.text === '') {
        await unlink(abs).catch((error) => { if (error?.code !== 'ENOENT') throw error })
        const empty = Buffer.alloc(0)
        const hash = sha256(empty)
        await withBlobLock(() => ensureBlob(hash, empty))
        const hunkAdjusted = manifest.hunkAdjusted !== null && typeof manifest.hunkAdjusted === 'object' ? manifest.hunkAdjusted : Object.create(null)
        hunkAdjusted[path] = { hash, size: 0, mode: currentEntry.mode }
        manifest.hunkAdjusted = hunkAdjusted
        await writeManifest(root, manifest)
        return 0
      }
      const dir = dirname(abs)
      const temp = join(dir, `.ide-ai-hunk-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
      let tempReady = false
      try {
        await writeFile(temp, nextText)
        /* 按块撤销保留当前文件的权限（例如可执行脚本的 +x），不因临时文件默认 mode 而丢失。 */
        if (process.platform !== 'win32' && typeof currentEntry.mode === 'number') await chmod(temp, currentEntry.mode).catch(() => {})
        tempReady = true
        await rename(temp, abs)
        tempReady = false
      } finally {
        if (tempReady) await unlink(temp).catch(() => {})
      }
      /* 把撤销后的内容存为 hunkAdjusted 快照：后续 diff 与再次撤块都按它计算，
         不再要求整个文件等于回合结束快照。 */
      const bytes = await readFile(abs)
      const hash = sha256(bytes)
      await withBlobLock(() => ensureBlob(hash, bytes))
      const adjustedEntry = { hash, size: bytes.length, mode: currentEntry.mode }
      const hunkAdjusted = manifest.hunkAdjusted !== null && typeof manifest.hunkAdjusted === 'object' ? manifest.hunkAdjusted : Object.create(null)
      hunkAdjusted[path] = adjustedEntry
      manifest.hunkAdjusted = hunkAdjusted
      await writeManifest(root, manifest)
      const remainingHunks = turnHunks(left, applied.text)
      return Math.max(0, remainingHunks.length)
    })
    return { ok: true, path, index, remaining }
    })
  })

  router.method('ai.turnRestore', async (body) => {
    const root = projectRoot(body)
    const turnId = typeof body.turnId === 'string' ? body.turnId : ''
    if (!validTurnId(turnId)) throw badRequest('turnId is invalid')
    /* path 省略才代表恢复整轮；字段存在但非字符串/空串时拒绝，否则会被 restoreLocked 当成「未指定」而撤销全部文件。 */
    let path = ''
    if (Object.prototype.hasOwnProperty.call(body, 'path')) {
      if (typeof body.path !== 'string' || body.path === '') throw invalidArgument('path')
      path = body.path
    }
    return await withLock(root, () => restoreLocked(root, turnId, path))
  })
}
