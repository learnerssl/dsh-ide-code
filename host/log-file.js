/**
 * 追加式诊断日志的唯一实现。
 *
 * 为什么收在一处：早先三个模块各写一份，其中两份用 appendFileSync 直写固定路径，
 * 既不拒软链也不限大小——同机其他进程可先把日志名做成软链，把内容追加进任意可写文件
 * （含 ~/.ssh/authorized_keys）。这里统一做目录/文件软链拒绝、O_NOFOLLOW、0600 权限与轮转。
 */
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

/** 单文件上限：超过后轮转成 `<path>.1`，只保留一份备份。 */
export const MAX_LOG_BYTES = 5 * 1024 * 1024

/** 日志目录必须是真目录（不是软链）；不存在时按 0700 建出来。 */
function ensureLogDir(dir) {
  try {
    const info = lstatSync(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) return false
    return true
  } catch (error) {
    if (error?.code !== 'ENOENT') return false
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    return !info.isSymbolicLink() && info.isDirectory()
  } catch {
    return false
  }
}

/** 超过上限时轮转；rename 前先删旧备份，保证只有一份 `.1`。 */
function rotateIfLarge(path) {
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile() || info.size < MAX_LOG_BYTES) return
  } catch {
    return
  }
  try {
    rmSync(`${path}.1`, { force: true })
    renameSync(path, `${path}.1`)
  } catch {
    /* 轮转失败就让本次写入继续，日志不是功能路径 */
  }
}

/**
 * 追加一行日志。任何失败都吞掉（日志不能影响功能），返回是否写入成功便于测试。
 * @param {string} path 绝对路径
 * @param {string} line 已带换行的整行
 * @returns {boolean}
 */
export function appendLogLine(path, line) {
  if (typeof path !== 'string' || path === '' || typeof line !== 'string' || line === '') return false
  if (ensureLogDir(dirname(path)) !== true) return false
  rotateIfLarge(path)
  let fd
  try {
    /* O_NONBLOCK：/tmp 等共享目录里别人先建了同名 FIFO 时，open 不会阻塞主线程（会阻塞的是 write）。
       O_NOFOLLOW 只挡软链，挡不住 FIFO；下面再校验确实是普通文件。 */
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600)
  } catch {
    return false
  }
  try {
    if (!fstatSync(fd).isFile()) return false
    fchmodSync(fd, 0o600)
    writeSync(fd, line)
    return true
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}
