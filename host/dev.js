/**
 * 开发/诊断信息：供客户端在启动时探测「Host 半是否为最新代码」。
 * 旧版本 Host（没有本方法）会让 api('dev.version') 返回 not-found，客户端据此提示重启 Harness。
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

/** 追加一条客户端诊断日志（排查桌面壳/终端连接问题用）。 */
export function debugLog(message) {
  try {
    appendFileSync(DEBUG_LOG_PATH, `[${new Date().toISOString()}] client: ${String(message).slice(0, 4000)}\n`, { mode: 0o600 })
  } catch {
    /* 调试日志失败不影响功能 */
  }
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
