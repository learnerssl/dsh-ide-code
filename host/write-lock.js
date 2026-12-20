/**
 * 项目写入的共享串行队列（文件保存、重命名、新建、删除、复制、粘贴、上传、回收站与回合撤销）。
 * 必须放在不带 ?ide= 查询串的独立模块里：index.js 用查询串热加载 host 入口，而静态依赖不参与重载；
 * 若锁仍留在 fs.js，动态加载的入口与静态加载的 turns.js 会各自拿到一份队列，保存与撤销不再互斥。
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const writeQueues = new Map()
const queueWrite = (key, task) => {
  const previous = writeQueues.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  writeQueues.set(key, tail)
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  })
  return run
}
/* 多键按字典序获取，避免两个方向相反的 rename 互相等待；重复键只锁一次。 */
const queueWriteMany = (keys, task) => {
  const ordered = [...new Set(keys)].sort()
  const acquire = (index) => (index === ordered.length ? task() : queueWrite(ordered[index], () => acquire(index + 1)))
  return acquire(0)
}
/* 锁键按平台大小写规则归并：Darwin/Windows 默认大小写不敏感，POSIX 保留原样。 */
function normalizeLockKey(key) {
  if (process.platform === 'win32') return key.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase()
  if (process.platform === 'darwin') return key.replace(/\/+$/u, '').toLowerCase()
  return key
}
/* 已存在路径用 realpath；尚不存在的目标用 realpath(父目录)+叶子，与后续创建的路径对齐。 */
async function canonicalLockKeyOf(absolute) {
  const resolved = await realpath(absolute).catch(async () => {
    const parent = await realpath(dirname(absolute)).catch(() => undefined)
    return parent === undefined ? absolute : join(parent, basename(absolute))
  })
  return normalizeLockKey(resolved)
}

/* 与 fs.js 的 resolveProjectPath 口径一致，但不反向依赖会被热加载的 fs.js：
   已存在路径走真实路径；POSIX 上字面反斜杠文件优先按字面解析；其余退回词法路径。 */
async function canonicalWriteKey(root, rawPath) {
  const normalized = process.platform === 'win32' ? rawPath.replace(/\\/g, '/') : rawPath
  const legacy = process.platform === 'win32' || !rawPath.includes('\\') ? null : rawPath.replace(/\\/g, '/')
  const existingKey = async (value) => {
    const absolute = resolve(root, value === '' ? '.' : value)
    const actual = await realpath(absolute).catch(() => undefined)
    return actual === undefined ? undefined : canonicalLockKeyOf(actual)
  }
  if (isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) return canonicalLockKeyOf(resolve(root, rawPath))
  if (normalized !== rawPath || legacy !== null) {
    const hasParent = rawPath.split(/[\\/]/).some((part) => part === '..')
    if (!hasParent) {
      const literal = await existingKey(rawPath)
      if (literal !== undefined) return literal
    }
    if (legacy !== null) {
      const legacyKey = await existingKey(legacy)
      if (legacyKey !== undefined) return legacyKey
    }
    return canonicalLockKeyOf(resolve(root, rawPath))
  }
  const resolvedKey = await existingKey(normalized)
  return resolvedKey ?? canonicalLockKeyOf(resolve(root, rawPath))
}

export async function withWriteLock(root, rawPath, task) {
  /* 撤销/恢复会操作已删除或不存在的目标：解析不到真实路径时退回词法路径作队列键。 */
  const key = await canonicalWriteKey(root, rawPath).catch(() => canonicalLockKeyOf(resolve(root, rawPath)))
  return queueWrite(key, task)
}

/* fs.js 的写路由已把路径解析成项目内绝对路径，直接按真实路径加锁。 */
export async function withPathLock(absolute, task) {
  return queueWrite(await canonicalLockKeyOf(absolute), task)
}

/* 多路径操作（rename 的源与目标、复制/粘贴的源与目标）按稳定顺序一次持锁。 */
export async function withPathLocks(absolutes, task) {
  const keys = await Promise.all(absolutes.map((absolute) => canonicalLockKeyOf(absolute)))
  return queueWriteMany(keys, task)
}
