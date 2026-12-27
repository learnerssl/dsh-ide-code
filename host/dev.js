/**
 * 开发/诊断信息：供客户端在启动时探测「Host 半是否为最新代码」。
 * 旧版本 Host（没有本方法）会让 api('dev.version') 返回 not-found，客户端据此提示重启 Harness。
 */
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendLogLine } from './log-file.js'

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEBUG_LOG_PATH = join(tmpdir(), 'ide-code-debug.log')
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : 'dev'
  } catch {
    return 'dev'
  }
})()

/** 追加一条客户端诊断日志（排查桌面壳/终端连接问题用）。
 *  默认关闭：客户端在启动/格式化/快捷键等路径上无条件调用，常开会把绝对路径持续写进
 *  $TMPDIR。README 承诺「请求日志默认关闭」，这里用同一个开关。 */
export function debugLog(message) {
  if (process.env.IDE_CODE_DEBUG !== '1') return
  /* 和 hostLog 共用一份硬化实现（拒软链 + 轮转），避免调试日志成为追加写任意文件的跳板。 */
  appendLogLine(DEBUG_LOG_PATH, `[${new Date().toISOString()}] client: ${String(message).slice(0, 4000)}\n`)
}

export function register(router, env) {
  const startedAt = new Date().toISOString()
  const ctx = env?.ctx ?? router.ctx

  /* 客户端诊断日志（曾经被误删导致所有 client:* 日志丢失） */
  router.method('dev.log', async (body) => {
    const message = body !== null && typeof body === 'object' && typeof body.message === 'string' ? body.message : ''
    if (message !== '') debugLog(message)
    return { ok: true }
  })

  router.method('dev.version', async () => ({
    name: 'dsh-ide-code',
    version: PLUGIN_VERSION,
    host: 'v2-terminal-ws',
    node: process.version,
    platform: process.platform,
    pid: process.pid,
    startedAt,
  }))
}
