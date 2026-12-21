/**
 * SSH：读取 ~/.ssh/config 主机列表，供左侧 SSH 面板一键连接（连接在终端里执行 ssh <alias>）。
 */
import { execFile } from 'node:child_process'
import { glob, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Windows 的 OpenSSH 是可选功能，装在 System32\OpenSSH 但未必进 PATH；系统根目录可能被重定向。 */
function windowsSshFallback() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return win32.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe')
}

/**
 * 找到可用的 ssh 客户端；找不到返回空串。
 * 连接靠终端里执行 `ssh <alias>`，所以这里只做存在性探测，给客户端提示用。
 */
export async function findSshBinary(options = {}) {
  const {
    platform = process.platform,
    candidates = platform === 'win32' ? ['ssh', windowsSshFallback()] : ['ssh'],
    exec = (file) => run(file, ['-V'], { timeout: 5000, maxBuffer: 1024 * 1024 }),
  } = options
  for (const candidate of candidates) {
    try {
      await exec(candidate)
      return candidate
    } catch (error) {
      /* ENOENT = 该路径没有；EACCES/超时说明不可用，也继续探测。非零退出码仍算文件存在。 */
      if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.killed === true) continue
      return candidate
    }
  }
  return ''
}

/** 解析 ssh_config 的 Host 块（忽略通配 Host *）。 */
export function parseSshConfig(text) {
  const hosts = []
  let current = null
  let inBlock = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(\w+)\s*[ \t=]\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1].toLowerCase()
    const value = match[2].split('#')[0].trim()
    if (key === 'host') {
      if (current !== null) hosts.push(current)
      /* 别名会作为终端命令参数：过滤通配/否定模式及 shell 元字符，避免从 ssh_config 注入命令 */
      const aliases = value.split(/\s+/).filter((item) => /^[A-Za-z0-9_][A-Za-z0-9_.@:+-]*$/.test(item))
      current = aliases.length === 0
        ? null
        : { alias: aliases[0], aliases, host: aliases[0], user: '', port: '' }
      inBlock = current !== null
      continue
    }
    if (key === 'match') {
      if (current !== null) hosts.push(current)
      current = null
      inBlock = false
      continue
    }
    if (!inBlock || current === null) continue
    if (key === 'hostname') current.host = value
    else if (key === 'user') current.user = value
    else if (key === 'port') current.port = value
  }
  if (current !== null) hosts.push(current)
  const seen = new Set()
  return hosts.filter((host) => {
    if (seen.has(host.alias)) return false
    seen.add(host.alias)
    return true
  })
}

/**
 * 展开 ssh_config 的 Include：相对路径按 ~/.ssh 解析，支持 glob，限制递归深度并跳过重复文件。
 * 放在解析前拼接，保证 Include 分片里的 Host 也能进入面板。
 */
export async function expandSshConfig(text, baseDir, depth = 0, seen = new Set()) {
  if (depth > 8) return text
  const out = []
  for (const line of String(text).split('\n')) {
    const match = /^\s*Include\s*(?:=\s*)?([^\s#]+)/i.exec(line)
    if (match === null) {
      out.push(line)
      continue
    }
    const patterns = line.replace(/^\s*Include\s*(?:=\s*)?/i, '').split('#')[0].trim().split(/\s+/)
    for (const pattern of patterns) {
      if (pattern === '') continue
      const expanded = pattern.startsWith('~')
        ? join(homedir(), pattern.slice(1))
        : isAbsolute(pattern) ? pattern : join(baseDir, pattern)
      try {
        /* fs.promises.glob 的 pattern 只接受正斜杠；Windows join() 产出的 \ 会被当转义符。 */
        for await (const file of glob(process.platform === 'win32' ? expanded.replace(/\\/g, '/') : expanded)) {
          if (seen.has(file)) continue
          seen.add(file)
          const included = await readFile(file, 'utf8').catch(() => null)
          if (included !== null) out.push(await expandSshConfig(included, dirname(file), depth + 1, seen))
        }
      } catch {
        continue
      }
    }
  }
  return out.join('\n')
}

export function register(router) {
  router.method('ssh.hosts', async () => {
    const configPath = join(homedir(), '.ssh', 'config')
    let text = ''
    try {
      text = await readFile(configPath, 'utf8')
    } catch {
      text = ''
    }
    text = await expandSshConfig(text, join(homedir(), '.ssh'))
    const binary = await findSshBinary()
    return { hosts: parseSshConfig(text), configPath, available: binary !== '', binary }
  })
}
