/**
 * 代码导航：Cmd/Ctrl+点击「跳转到定义 / 方法实现」的 Host 侧兜底实现。
 *
 * Monaco 自带的语言服务只覆盖已加载到 Monaco 的 model（以及 TS/JS 打开过的文件），
 * 对未打开的文件、Python/Go/Rust 等没有内置语言服务的语言就找不到定义。这里做一个
 * 项目级的轻量定义搜索：只匹配声明形态（function/class/const/def/func/fn/method/type…），
 * 优先当前文件，其次同类语言文件，返回带行列号的结果供客户端跳转或列表选择。
 */
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ApiError, badRequest, missingArgument } from './context.js'
import { gitEnv } from './git-env.js'
import { runCommand } from './process-utils.js'

const MAX_FILE_SIZE = 512 * 1024
const MAX_SCANNED = 3000
const TIME_BUDGET = 7000
const MAX_MATCHES = 30
const EXCLUDED = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', 'vendor', 'target', '.venv', 'venv',
  '__pycache__', '.idea', '.cache', '.turbo', '.svelte-kit', '.nuxt', '.output', 'coverage',
  '.gradle', 'DerivedData', 'Pods', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.electron-cache', '.npm-cache', '.pip-cache', '.yarn', '.pnpm-store', '.pnpm',
])
const EXCLUDED_PREFIXES = ['.venv', '.npm-cache', '.pip-cache', '.electron-cache', '.pnpm', '.yarn', '.cache']
const SKIP_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'icns', 'bmp', 'tiff', 'pdf', 'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'dmg', 'iso',
  'mp4', 'mp3', 'wav', 'mov', 'avi', 'mkv', 'flac', 'jar', 'class', 'o', 'a', 'so', 'dylib', 'dll', 'exe', 'bin', 'dat',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'wasm', 'pyc', 'node',
])

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extensionOf(rel) {
  const name = String(rel).split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

function isExcludedDir(name) {
  if (EXCLUDED.has(name)) return true
  for (const prefix of EXCLUDED_PREFIXES) if (String(name).startsWith(prefix)) return true
  return false
}

/** 按路径段排除候选目录；文件名本身（如合法文件 vendor/dist）不参与目录排除。 */
function isExcludedCandidate(rel) {
  const segments = String(rel).split('/')
  segments.pop()
  return segments.some((segment) => isExcludedDir(segment))
}

function lineColumnAt(text, index) {
  let line = 1
  let lastNewline = -1
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      lastNewline = i
    }
  }
  return { line, column: index - lastNewline }
}

function extractWord(lineText, column) {
  const text = String(lineText ?? '')
  const position = Math.max(0, Math.min(text.length - 1, column - 1))
  const isWord = (char) => /[A-Za-z0-9_$]/.test(char)
  if (!isWord(text[position] ?? '')) {
    /* 在附近找最近的标识符字符（Cmd 点击可能落在词边上） */
    let left = position
    while (left >= 0 && !isWord(text[left])) left -= 1
    if (left < 0) return ''
    let start = left
    while (start > 0 && isWord(text[start - 1])) start -= 1
    let end = left
    while (end < text.length && isWord(text[end])) end += 1
    return text.slice(start, end)
  }
  let start = position
  while (start > 0 && isWord(text[start - 1])) start -= 1
  let end = position
  while (end < text.length && isWord(text[end])) end += 1
  return text.slice(start, end)
}

/** 定义形态：返回 [{kind, weight, regex}]，regex 需含一个捕获组交出定义词位置。 */
function definitionPatterns(word) {
  const escaped = escapeRegExp(word)
  return [
    { kind: 'function', weight: 22, regex: new RegExp(`\\bfunction\\s+(${escaped})\\b`) },
    { kind: 'class', weight: 22, regex: new RegExp(`\\bclass\\s+(${escaped})\\b`) },
    { kind: 'def', weight: 22, regex: new RegExp(`\\bdef\\s+(${escaped})\\b`) },
    { kind: 'func', weight: 22, regex: new RegExp(`\\bfunc\\s+(?:\\([^)]*\\)\\s*)?(${escaped})\\s*\\(`) },
    { kind: 'fn', weight: 22, regex: new RegExp(`\\bfn\\s+(${escaped})\\s*\\(`) },
    { kind: 'type', weight: 20, regex: new RegExp(`\\b(?:interface|type|enum|struct|trait|module|namespace|protocol)\\s+(${escaped})\\b`) },
    { kind: 'const', weight: 16, regex: new RegExp(`\\b(?:const|let|var|val)\\s+(${escaped})\\b`) },
    { kind: 'assign', weight: 14, regex: new RegExp(`\\b(${escaped})\\s*=\\s*(?:async\\s+)?(?:function|\\()`) },
    { kind: 'method', weight: 18, regex: new RegExp(`^\\s*(?:(?:public|private|protected|static|final|abstract|async|synchronized|override|virtual|export|default|get|set)\\s+)*[\\w<>\\[\\],\\s.?:*&]+\\s+(${escaped})\\s*\\(`) },
    { kind: 'export', weight: 18, regex: new RegExp(`\\bexport\\s+(?:default\\s+)?(?:const|let|var|function|class|async)\\s+(${escaped})\\b`) },
  ]
}

function pathSegments(relPath) {
  if (relPath === '') return []
  const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : ''
  return dir === '' ? [] : dir.split('/')
}

function scoreMatch(match, current) {
  let score = match.weight
  if (match.path === current.path) score += 120
  if (extensionOf(match.path) === extensionOf(current.path)) score += 6
  if (current.dir !== '' && match.path.startsWith(`${current.dir}/`)) score += 8
  /* 目录距离：同目录 > 子目录 > 兄弟目录 > 远处目录（项目根是 home 时尤其重要） */
  const currentSegments = pathSegments(current.path)
  const matchSegments = pathSegments(match.path)
  let common = 0
  while (common < currentSegments.length && common < matchSegments.length && currentSegments[common] === matchSegments[common]) common += 1
  const gap = currentSegments.length + matchSegments.length - common * 2
  score += Math.max(0, 20 - gap * 4)
  if (match.kind === 'method' || match.kind === 'function' || match.kind === 'def' || match.kind === 'func' || match.kind === 'fn') score += 4
  if (match.importBoost === true) score += 220
  return score
}

/** 压缩/生成的单行超长文件：定义搜索里排除，避免点到包产物里的同名变量。 */
function isMinifiedText(text) {
  const value = String(text)
  if (value.length < 2000) return false
  const lines = value.split('\n')
  if (lines.length < 12) return true
  let longLines = 0
  const sample = Math.min(lines.length, 200)
  for (let index = 0; index < sample; index += 1) {
    if (lines[index].length > 1200) longLines += 1
  }
  if (longLines >= 1) return true
  return value.length / lines.length > 240
}

/** 解析当前文件的 import/require，得到 标识符 → 模块 spec 的映射。 */
function parseImportMap(text) {
  const map = new Map()
  const source = String(text)
  try {
    let match
    const es = /import\s+([^'"]+?)\s+from\s+['"]([^'"]+)['"]/g
    while ((match = es.exec(source)) !== null) {
      const clause = match[1]
      const spec = match[2]
      const named = /\{([^}]*)\}/.exec(clause)
      if (named !== null) {
        for (const part of named[1].split(',')) {
          const raw = part.trim()
          if (raw === '') continue
          const alias = raw.split(/\s+as\s+/).pop().trim()
          if (/^[A-Za-z_$][\w$]*$/.test(alias)) map.set(alias, spec)
        }
      }
      const def = clause.replace(/\{[^}]*\}/g, '').replace(/,/g, ' ').trim().split(/\s+/)[0]
      if (def !== undefined && /^[A-Za-z_$][\w$]*$/.test(def)) map.set(def, spec)
    }
    const cjs = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((match = cjs.exec(source)) !== null) map.set(match[1], match[2])
    const cjsNamed = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((match = cjsNamed.exec(source)) !== null) {
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s*:\s*/).pop()
        if (/^[A-Za-z_$][\w$]*$/.test(name)) map.set(name, match[2])
      }
    }
  } catch {
    /* ignore */
  }
  return map
}

/** 把相对 import 解析成候选文件路径（不含存在性检查）。 */
function importTargetPaths(currentPath, spec) {
  if (!spec.startsWith('.')) return []
  const baseDir = currentPath.includes('/') ? currentPath.slice(0, currentPath.lastIndexOf('/')) : ''
  const raw = `${baseDir}${baseDir === '' ? '' : '/'}${spec}`
  const parts = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  const base = parts.join('/')
  return [
    base,
    `${base}.js`, `${base}.ts`, `${base}.jsx`, `${base}.tsx`, `${base}.mjs`, `${base}.cjs`,
    `${base}/index.js`, `${base}/index.ts`, `${base}/index.jsx`, `${base}/index.tsx`,
  ]
}

/** 解析 PHP 的 use 语句：短类名 → 完全限定类名（支持 as 别名 / use function / use const）。 */
function parsePhpImports(text) {
  const map = new Map()
  const useRe = /^[ \t]*use[ \t]+(?:function[ \t]+|const[ \t]+)?([A-Za-z_][\w\\]*)(?:[ \t]+as[ \t]+([A-Za-z_]\w*))?[ \t]*;/gm
  let match
  while ((match = useRe.exec(String(text))) !== null) {
    const fqcn = match[1]
    const segments = fqcn.split('\\').filter((part) => part !== '')
    if (segments.length === 0) continue
    const alias = match[2] !== undefined ? match[2] : segments[segments.length - 1]
    if (/^[A-Za-z_]\w*$/.test(alias)) map.set(alias, fqcn)
  }
  return map
}

/** 读 composer.json 的 PSR-4 映射，按 mtime 缓存。 */
const PSR4_CACHE = new Map()
async function psr4Map(root) {
  let stamp = 'none'
  try {
    stamp = String((await stat(join(root, 'composer.json'))).mtimeMs)
  } catch {
    stamp = 'none'
  }
  const cached = PSR4_CACHE.get(root)
  if (cached !== undefined && cached.stamp === stamp) return cached.map
  let map = {}
  try {
    const parsed = JSON.parse(await readFile(join(root, 'composer.json'), 'utf8'))
    const autoload = parsed !== null && typeof parsed === 'object' ? parsed.autoload : null
    const psr4 = autoload !== null && typeof autoload === 'object' ? autoload['psr-4'] : null
    if (psr4 !== null && typeof psr4 === 'object') {
      for (const [prefix, target] of Object.entries(psr4)) {
        const value = Array.isArray(target) ? target[0] : target
        if (typeof value !== 'string') continue
        map[String(prefix).replace(/\\+$/, '')] = value.replace(/\/+$/, '').replace(/^\.\//, '')
      }
    }
  } catch {
    map = {}
  }
  PSR4_CACHE.set(root, { stamp, map })
  return map
}

/** 完全限定 PHP 类名 → 项目内相对路径候选（PSR-4）。 */
async function phpClassPaths(root, fqcn) {
  const name = String(fqcn).replace(/^\\/, '')
  const psr4 = await psr4Map(root)
  const paths = []
  for (const [prefix, dir] of Object.entries(psr4)) {
    /* 空前缀是 PSR-4 的根映射（"": "src/"），匹配所有 FQCN，不能当「不匹配」跳过。 */
    if (prefix !== '' && name !== prefix && !name.startsWith(`${prefix}\\`)) continue
    const rest = name.slice(prefix.length).replace(/^\\/, '').replace(/\\/g, '/')
    if (rest === '') continue
    const base = dir === '' ? rest : `${dir}/${rest}`
    paths.push(`${base}.php`, `${base}/index.php`)
  }
  return paths
}

/** 解析当前文件的 import/require，得到 标识符 → 模块 spec 的映射。 */
async function listCandidates(root, textBudgets) {
  /* Git 项目用 git ls-files（尊重 .gitignore、含未跟踪文件），否则 BFS 遍历。 */
  let isGit = false
  try {
    const dotGit = await stat(join(root, '.git'))
    isGit = dotGit.isDirectory() || dotGit.isFile()
  } catch {
    isGit = false
  }
  const files = []
  if (isGit) {
    try {
      const { stdout } = await runCommand('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
        cwd: root,
        env: gitEnv(),
        maxBuffer: 64 * 1024 * 1024,
        timeout: 12000,
      })
      for (const rel of stdout.split('\0')) {
        if (rel === '' || isExcludedCandidate(rel)) continue
        if (SKIP_EXT.has(extensionOf(rel))) continue
        files.push(rel)
        if (files.length >= MAX_SCANNED) break
      }
      files.sort((a, b) => a.localeCompare(b))
      return files
    } catch {
      /* 回退目录遍历 */
    }
  }
  const queue = ['']
  let head = 0
  while (head < queue.length && files.length < MAX_SCANNED) {
    const dirRel = queue[head]
    head += 1
    let entries
    try {
      entries = await readdir(join(root, dirRel), { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!isExcludedDir(entry.name)) queue.push(dirRel === '' ? entry.name : `${dirRel}/${entry.name}`)
        continue
      }
      if (!entry.isFile()) continue
      const rel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
      if (SKIP_EXT.has(extensionOf(rel))) continue
      files.push(rel)
      if (files.length >= MAX_SCANNED) break
    }
  }
  void textBudgets
  return files
}

/** 项目内相对路径解析（只读场景：拒绝绝对路径与 .. 逃逸）。 */
async function resolveInsideProject(root, raw) {
  if (typeof raw !== 'string') throw badRequest('path must be a string')
  if (isAbsolute(raw)) throw new ApiError('path-invalid', '不允许绝对路径', 400)
  const absolute = resolve(root, raw === '' ? '.' : raw)
  const rel = relative(root, absolute)
  if (rel !== '' && (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel))) {
    throw new ApiError('path-outside', '路径超出项目范围', 403)
  }
  return absolute
}

/** 在一段文本里找 word 的所有声明位置。 */
function findDefinitionsInText(text, relPath, word, patterns, results, current) {
  if (results.length >= MAX_MATCHES) return true
  const lines = String(text).split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.includes(word)) continue
    for (const pattern of patterns) {
      const match = pattern.regex.exec(line)
      if (match === null) continue
      /* method 模式的修饰符段会把调用语句当成定义（`throw new X(...)` 的 `throw new ` 也符合），
         导致跳到调用行自身；按前缀关键字排除。 */
      if (pattern.kind === 'method') {
        const wordIndex = match[0].indexOf(match[1])
        const prefix = wordIndex >= 0 ? match[0].slice(0, wordIndex) : ''
        if (/(?:^|\s)(?:new|throw|return|echo|print|yield|await|instanceof|elseif|else|while|for|foreach|switch|case|catch|if|require|include)\s*$/.test(prefix)) continue
      }
      const column = (match.index ?? 0) + match[0].indexOf(match[1]) + 1
      results.push({
        path: relPath,
        line: index + 1,
        column: Math.max(1, column),
        kind: pattern.kind,
        weight: pattern.weight,
        preview: line.trim().slice(0, 160),
        score: 0,
      })
      break
    }
    if (results.length >= MAX_MATCHES) return true
  }
  void current
  return false
}

export async function definition(body, env) {
    const project = env.projects.ensure(typeof body.root === 'string' ? body.root : '')
    const root = project.root
    const realRoot = await realpath(root).catch(() => root)
    const rawPath = typeof body.path === 'string' ? body.path : ''
    if (rawPath === '') throw missingArgument('path')
    const line = Number(body.line)
    const column = Number(body.column)
    if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 1) throw badRequest('line/column is invalid')
    const absolute = await resolveInsideProject(root, rawPath)
    /* 直接路径也要解软链：项目内指向根外的 symlink 不能把正文读进来 */
    const real = await realpath(absolute).catch(() => undefined)
    if (real !== undefined && !insideProject(realRoot, real)) throw new ApiError('path-outside', '路径超出项目范围', 403)
    const relPath = relative(root, absolute).split(sep).join('/')
    let text = ''
    if (typeof body.content === 'string' && Buffer.byteLength(body.content, 'utf8') <= 4 * 1024 * 1024) {
      text = body.content
    } else if (real !== undefined) {
      try {
        const info = await stat(real)
        if (info.size <= 4 * 1024 * 1024) text = await readFile(real, 'utf8')
      } catch {
        text = ''
      }
    }
    const lines = text.split(/\r?\n/)
    const lineText = lines[line - 1] ?? ''
    let word = typeof body.word === 'string' ? body.word.trim() : ''
    if (word === '') word = extractWord(lineText, column)
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(word) || word.length > 80) {
      return { word, matches: [], current: { path: relPath, line, column } }
    }
    const patterns = definitionPatterns(word)
    const startedAt = Date.now()
    const current = { path: relPath, dir: relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '' }
    /* import 解析：命中导入来源的文件给高权重，避免在 home 根目录这种大项目里点到同名变量 */
    const importMap = parseImportMap(text)
    const importedSpec = importMap.get(word)
    const importTargets = new Set(importedSpec === undefined ? [] : importTargetPaths(relPath, importedSpec))
    /* PHP：use 导入 + composer.json PSR-4；静态调用 ItemLogic::getItemData 点到方法名时按限定符反查 */
    try {
      const phpImports = parsePhpImports(text)
      if (phpImports.size > 0) {
        const owners = []
        if (phpImports.has(word)) owners.push(word)
        const prefix = lineText.slice(0, Math.max(column, 1))
        const qualified = /([A-Za-z_]\w*)::\s*[\A-Za-z_0-9]*$/.exec(prefix)
        if (qualified !== null && phpImports.has(qualified[1]) && !owners.includes(qualified[1])) owners.push(qualified[1])
        for (const owner of owners) {
          for (const target of await phpClassPaths(root, phpImports.get(owner))) importTargets.add(target)
        }
      }
    } catch {
      /* PHP 解析失败不影响其它语言 */
    }
    const results = []
    /* 命中上限/时间预算提前退出时 truncated 也必须为真，否则前端分不清「没找到」与「没扫完」 */
    let scanTruncated = false
    /* 1) 当前文件（用编辑器传来的内容，能命中未保存的改动） */
    if (findDefinitionsInText(text, relPath, word, patterns, results, current) === true) scanTruncated = true
    /* 2) 项目其它文件 */
    const candidates = await listCandidates(root, null)
    if (candidates.length >= MAX_SCANNED) scanTruncated = true
    for (const candidate of candidates) {
      if (candidate === relPath) continue
      if (results.length >= MAX_MATCHES) { scanTruncated = true; break }
      if (Date.now() - startedAt > TIME_BUDGET) { scanTruncated = true; break }
      const candidateAbs = join(root, candidate)
      /* git 跟踪的 symlink 可能是根外文件：候选读取同样按 realpath 围栏过滤 */
      const actual = await realpath(candidateAbs).catch(() => undefined)
      if (actual === undefined || !insideProject(realRoot, actual)) continue
      const info = await stat(actual).catch(() => undefined)
      if (info === undefined || !info.isFile() || info.size > MAX_FILE_SIZE) continue
      let buffer
      try {
        buffer = await readFile(actual)
      } catch {
        continue
      }
      if (buffer.includes(0)) continue
      const candidateText = buffer.toString('utf8')
      if (!candidateText.includes(word)) continue
      if (isMinifiedText(candidateText)) continue
      if (findDefinitionsInText(candidateText, candidate, word, patterns, results, current) === true) scanTruncated = true
    }
    /* 去重 + 打分 + 排序 */
    const seen = new Set()
    const matches = []
    for (const item of results) {
      const key = `${item.path}:${item.line}:${item.column}`
      if (seen.has(key)) continue
      seen.add(key)
      const candidate = { ...item, importBoost: importTargets.has(item.path) }
      matches.push({
        path: item.path,
        line: item.line,
        column: item.column,
        kind: item.kind,
        preview: item.preview,
        score: scoreMatch(candidate, current),
      })
    }
    matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line)
    return {
      word,
      matches: matches.slice(0, MAX_MATCHES),
      current: { path: relPath, line, column },
      truncated: scanTruncated || matches.length > MAX_MATCHES,
    }
}

function insideProject(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** 会话中的路径提示归一：只有 Windows 把反斜杠/`/C:/` 当分隔符，POSIX 反斜杠是合法文件名字符。 */
export function normalizeReferencePath(value, isWindows = process.platform === 'win32') {
  let hint = String(value ?? '')
  if (isWindows) {
    hint = hint.replace(/\\/g, '/')
    if (/^\/[A-Za-z]:\//.test(hint)) hint = hint.slice(1)
  }
  return hint
}

/**
 * 会话里的文件引用（`tasks.js:165`、`engine/x/service.js`）解析成项目内相对路径。
 * 支持完整相对路径、以 / 结尾的部分路径、纯 basename；多个同名时优先当前文件同目录、层级更浅的。
 */
export async function resolvePath(body, env) {
  const project = env.projects.ensure(typeof body.root === 'string' ? body.root : '')
  const root = project.root
  const realRoot = await realpath(root).catch(() => root)
  const isWindows = process.platform === 'win32'
  let hint = String(body.path ?? '')
  if (hint.trim() === '') return { path: null, matches: [] }
  /* 会话里的文件引用在 Windows 上可能是 file:///C:/... 或反斜杠绝对路径；
     统一转成 node 能识别的路径，并去掉 file:// 前导和驱动器前的多余斜杠。 */
  if (/^file:\/\//i.test(hint)) {
    hint = hint.replace(/^file:\/\//i, '')
    try { hint = decodeURIComponent(hint) } catch { /* ignore */ }
  }
  /* 反斜杠只在 Windows 当分隔符；POSIX 下它是合法文件名字符，与 fs.normalizePathInput 一致。 */
  hint = normalizeReferencePath(hint, isWindows)
  if (hint.startsWith('./')) hint = hint.slice(2)
  if (hint === '') return { path: null, matches: [] }
  if (isAbsolute(hint)) {
    const absolute = resolve(hint)
    if (!insideProject(root, absolute)) return { path: null, matches: [] }
    hint = relative(root, absolute).split(sep).join('/')
  }
  hint = hint.replace(/^\/+/, '')
  if (hint === '' || hint.split('/').some((segment) => segment === '..')) return { path: null, matches: [] }
  /* 显式路径先直接探测：不受 gitignore、排除目录、扩展名过滤与扫描上限影响。 */
  const direct = resolve(root, hint)
  if (insideProject(root, direct)) {
    const actual = await realpath(direct).catch(() => undefined)
    const info = actual === undefined ? undefined : await stat(actual).catch(() => undefined)
    if (actual !== undefined && insideProject(realRoot, actual) && info !== undefined && info.isFile()) {
      const rel = relative(root, direct).split(sep).join('/')
      if (rel !== '') return { path: rel, matches: [rel] }
    }
  }
  const listedCandidates = await listCandidates(root, null)
  /* 只保留解析后仍在根内的真实文件；根外 symlink 不作为可跳转/引用路径返回 */
  const hintMatches = (candidate) => candidate === hint || candidate.endsWith(`/${hint}`) || candidate.split('/').pop() === hint
  const candidates = []
  for (const candidate of listedCandidates) {
    /* 先用 hint 预筛，避免对最多 3000 个候选逐个 realpath；pool 的优先级与排序不变 */
    if (!hintMatches(candidate)) continue
    const actual = await realpath(join(root, candidate)).catch(() => undefined)
    if (actual !== undefined && insideProject(realRoot, actual)) candidates.push(candidate)
  }
  const activePath = normalizeReferencePath(body.activePath, isWindows).replace(/^\/+/, '')
  const activeDir = activePath.includes('/') ? activePath.slice(0, activePath.lastIndexOf('/')) : ''
  let pool = candidates.filter((candidate) => candidate === hint)
  if (pool.length === 0) pool = candidates.filter((candidate) => candidate.endsWith(`/${hint}`) || candidate.split('/').pop() === hint)
  pool = [...new Set(pool)]
  pool.sort((a, b) => {
    const aNear = activeDir !== '' && a.startsWith(`${activeDir}/`) ? 0 : 1
    const bNear = activeDir !== '' && b.startsWith(`${activeDir}/`) ? 0 : 1
    if (aNear !== bNear) return aNear - bNear
    const depthDiff = a.split('/').length - b.split('/').length
    if (depthDiff !== 0) return depthDiff
    return a.localeCompare(b)
  })
  if (pool.length === 0) return { path: null, matches: [] }
  return { path: pool[0], matches: pool.slice(0, 10) }
}

/** 故意不注册路由：code.definition/code.resolvePath 由 host/fs.js 统一注册（热重载入口）。 */
export function register() {}
