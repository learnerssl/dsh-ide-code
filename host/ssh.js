/**
 * SSH：读取 ~/.ssh/config 主机列表，供左侧 SSH 面板一键连接（连接在终端里执行 ssh <alias>）。
 */
import { glob, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import { runCommand as run } from './process-utils.js'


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

/**
 * 解析 ssh_config 的 Host 块（忽略通配 Host *）。
 * `Host a b` 的每个别名各出一条目；同名别名的多段配置按 OpenSSH「每个键取首个出现值」合并：
 * 已有 hostname/user/port 不覆盖，只补缺。别名去重大小写不敏感，展示保留首次出现的写法。
 */
export function parseSshConfig(text) {
  const entries = new Map() // 小写别名 -> { alias, host, user, port }
  const filled = { host: new Map(), user: new Map(), port: new Map() } // 小写别名 -> 该字段是否已取到首值
  let aliases = []
  let current = null
  const flush = () => {
    if (current === null) return
    for (const alias of aliases) {
      const key = alias.toLowerCase()
      const entry = entries.get(key) ?? { alias, host: alias, user: '', port: '' }
      for (const field of ['host', 'user', 'port']) {
        if (current[field] !== '' && filled[field].get(key) !== true) {
          filled[field].set(key, true)
          entry[field] = current[field]
        }
      }
      entries.set(key, entry)
    }
  }
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(\w+)\s*[ \t=]\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1].toLowerCase()
    const value = match[2].split('#')[0].trim()
    if (key === 'host') {
      flush()
      /* 别名会作为终端命令参数：过滤通配/否定模式及 shell 元字符，避免从 ssh_config 注入命令 */
      aliases = value.split(/\s+/).filter((item) => /^[A-Za-z0-9_][A-Za-z0-9_.@:+-]*$/.test(item))
      current = aliases.length === 0 ? null : { host: '', user: '', port: '' }
      continue
    }
    if (key === 'match') {
      flush()
      aliases = []
      current = null
      continue
    }
    if (current === null) continue
    if (key === 'hostname') {
      if (current.host === '') current.host = value
    } else if (key === 'user') {
      if (current.user === '') current.user = value
    } else if (key === 'port') {
      if (current.port === '') current.port = value
    }
  }
  flush()
  return [...entries.values()]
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
    const patterns = (line.replace(/^\s*Include\s*(?:=\s*)?/i, '').split('#')[0].trim().match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [])
      .map((pattern) => pattern.replace(/^(["'])(.*)\1$/, '$2'))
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
