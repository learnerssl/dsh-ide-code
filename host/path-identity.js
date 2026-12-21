/**
 * 把已存在的项目内路径规范成磁盘上的真实大小写，不解析叶子符号链接。
 * 大小写敏感卷上的错误大小写路径在 realpath 校验阶段已失败；这里只补偿大小写不敏感文件系统。
 */
import { readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

export async function canonicalProjectPath(root, absolute) {
  if (typeof root !== 'string' || root === '' || typeof absolute !== 'string' || absolute === '') return absolute
  const rel = relative(root, absolute)
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return absolute
  const parts = rel.split(sep).filter((part) => part !== '' && part !== '.')
  let current = root
  for (const part of parts) {
    let name = part
    const entries = await readdir(current).catch(() => null)
    if (entries !== null && !entries.includes(name)) {
      const lower = name.toLowerCase()
      const found = entries.find((entry) => entry.toLowerCase() === lower)
      if (found !== undefined) name = found
    }
    current = join(current, name)
  }
  return current
}
