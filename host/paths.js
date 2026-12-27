import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

/**
 * 目标路径是否在根目录内（含根自身）。只做词法比较，不做大小写折叠：
 * macOS 也可以是大小写敏感卷，折叠会把根外另一种大小写的真实文件当成根内；
 * 边界检查宁可拒绝再由调用方按 realpath 复核，也不能凭平台直接放行。
 */
export function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/* 目录不存在/不可读时返回 undefined：调用方自己决定回退（通常是按词法路径继续）。 */
export function safeReal(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}
