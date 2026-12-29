import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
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

/* 根外只读打开的拒绝名单：凭据目录与系统密钥文件。终端输出提到路径只证明「打印过」，
   不证明用户想看——npm postinstall、构建日志都能打印任意路径并诱导一次点击。 */
const SECRET_DIRECTORIES = [
  '.ssh', '.aws', '.gnupg', '.kube', '.dsh', '.password-store',
  'library/keychains', '.local/share/keyrings', '.config/gh', '.config/gcloud', '.config/op',
]
const SECRET_FILES = ['.netrc', '.git-credentials', '.npmrc', '.pypirc']
const SYSTEM_SECRET_FILES = ['/etc/shadow', '/etc/sudoers']

export function isSensitivePath(path) {
  if (typeof path !== 'string' || path === '') return false
  const normalized = path.replace(/\\/g, '/').toLowerCase()
  const home = homedir().replace(/\\/g, '/').toLowerCase()
  if (home !== '') {
    /* 只认目录本身与目录下：`~/.dshrc`、`~/.config/ghost/x` 与凭据目录共享前缀，不能被判敏感。 */
    if (SECRET_DIRECTORIES.some((dir) => normalized === `${home}/${dir}` || normalized.startsWith(`${home}/${dir}/`))) return true
    if (SECRET_FILES.some((file) => normalized === `${home}/${file}`)) return true
  }
  return SYSTEM_SECRET_FILES.some((file) => normalized === file)
}
