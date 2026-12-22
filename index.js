/**
 * dsh-ide-code「IDE编程」Host 半入口。
 *
 * 能力：项目 / 文件 / Git / SSH / 终端 / AI 聊天 / 静态资产，统一走 host/context.js 的
 * router（鉴权、项目白名单、WebSocket、SSE）。
 *
 * Host 入口按「代（generation）」动态 import：每次请求前只比较 MODULE_FILES 中 10 个入口文件的 mtime，
 * 变化时用 ?ide=<generation> 重新 import 这些入口并整体替换旧 scope；入口的静态依赖不参与重载，
 * 因此修改入口文件后无需重启，修改静态依赖（如 host/context.js、host/write-lock.js）后仍需重启 Harness。
 */
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRouter, ProjectRegistry } from './host/context.js'

const HOST_DIR = join(dirname(fileURLToPath(import.meta.url)), 'host')
const MODULE_FILES = ['assets.js', 'dev.js', 'project.js', 'fs.js', 'git.js', 'turns.js', 'ssh.js', 'terminal.js', 'chat.js', 'open-with.js']

/** 一次 stat 拿到「存在的入口文件 + mtime」。每个请求都会算签名，别为此 stat 两遍。 */
function moduleStats() {
  const stats = []
  for (const name of MODULE_FILES) {
    try {
      stats.push({ name, mtimeMs: statSync(join(HOST_DIR, name)).mtimeMs })
    } catch {
      /* 文件不存在：不参与签名 */
    }
  }
  return stats
}

function existingModuleFiles() {
  return moduleStats().map((item) => item.name)
}

/** MODULE_FILES 入口文件签名：入口 mtimeMs 变化才触发重载（静态依赖不在此签名内）。 */
function hostSignature() {
  const stats = moduleStats()
  return stats.length === 0 ? 'unknown' : stats.map((item) => `${item.name}:${item.mtimeMs}`).join('|')
}

export const name = 'dsh-ide-code'
export const inject = ['webServer', 'connection']

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const router = createRouter(ctx)
  const env = { ctx, projects: new ProjectRegistry() }
  let generation = 0

  const load = async () => {
    const current = ++generation
    const { scope, registrar } = router.createScope()
    for (const file of existingModuleFiles()) {
      const url = new URL(`./host/${file}`, import.meta.url)
      url.searchParams.set('ide', String(current))
      const module = await import(url.href)
      if (typeof module.register === 'function') module.register(registrar, env)
    }
    router.installScope(scope)
  }

  router.setReloader(load, hostSignature)
  router.mount()
}
