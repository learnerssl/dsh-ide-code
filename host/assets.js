/**
 * 静态资产：Monaco AMD 版（vendor/monaco/vs/**）与 xterm（vendor/xterm/**）。
 * 均为 MIT 许可的离线资产，随插件目录分发；Host 按前缀原样提供。
 */
import { dirname, resolve } from 'node:path'
import { inside, safeReal } from './paths.js'
import { fileURLToPath } from 'node:url'
import { mimeOf } from './context.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** vendor 目录里若有软链指向包外，词法 inside 拦不住；按 realpath 复核一次。 */
function assetResolver(baseDir) {
  return async (raw) => {
    const target = resolve(baseDir, raw)
    if (!inside(baseDir, target)) return undefined
    const real = safeReal(target)
    if (real === undefined || !inside(safeReal(baseDir) ?? baseDir, real)) return undefined
    return { path: real, type: mimeOf(real) }
  }
}

export function register(router) {
  router.asset('monaco', assetResolver(resolve(packageRoot, 'vendor', 'monaco', 'vs')))
  router.asset('xterm', assetResolver(resolve(packageRoot, 'vendor', 'xterm')))
  router.asset('icon', async (raw) => {
    if (raw !== 'icon.svg') return undefined
    return { path: resolve(packageRoot, 'icon.svg'), type: 'image/svg+xml', cache: 'public, max-age=3600' }
  })
}
