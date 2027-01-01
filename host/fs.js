/**
 * 文件系统能力：列表 / 读取 / 保存 / 新建 / 重命名 / 删除。
 * 所有路径都必须是「已打开项目根」内的相对路径，防止越权访问任意磁盘。
 */
import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { access, chmod, cp, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import trash from 'trash'
import { ApiError, badRequest, mimeOf, missingArgument } from './context.js'
import { dropAllSessions, registerLsp } from './lsp.js'
import { IDE_EXTENSION_LANGUAGE } from '../shared/languages.js'
import { gitEnv } from './git-env.js'
import { canonicalProjectPath } from './path-identity.js'
import { isSensitivePath, safeReal } from './paths.js'
import { consumeExternalTicket } from './terminal.js'
import { withPathLock, withPathLocks, withWriteLock } from './write-lock.js'
import { resolveExecutable, runCommand } from './process-utils.js'
/* 同路径并发保存的用户写登记表（跨热重载共享）：登记只在全部在途写结束且无一成功时回滚，
   避免先失败的写撤掉后成功的写共用的 userPaths；锁序始终 root→路径。 */
const writeTurnNotes = (globalThis.__ideFsWriteTurnNotes ??= new Map())
/* 大小写不敏感卷上 git 索引记录的路径大小写可能与磁盘不一致（外部改名后索引没更新）：
   候选来自 `git ls-files`（索引名），rg 输出的是磁盘真名。两边统一成大小写无关的键再比对，
   否则这些文件会被预筛当成「未命中」而静默漏搜（macOS 默认 APFS / Windows NTFS 均会命中）。 */
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'
function searchPathKey(rel) {
  return CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel
}
/**
 * rg 预筛：只回答「哪些文件可能命中」，命中文件仍由 JS 逐行复核。
 * 窗口、列号、matched、非 UTF-8 跳过与截断语义因此不变；未命中文件不再读盘，
 * 可疑正则也不再跑在整库文本上。rg 不支持的正则（lookaround 等）退出码 2，回退整段 JS 扫描。
 * 只在 Git 项目用：文件清单来自 git ls-files，两者忽略规则一致。
 */
async function rgMatchedFiles(root, query, { caseSensitive, regex }, timeout) {
  /* 不查项目 node_modules/.bin：不可信仓库自带的 rg 不能在搜索时被执行 */
  const rg = resolveExecutable('rg')
  if (rg === '') return null
  /* 末尾显式给 `.`：execFile 的 stdin 是管道，不给路径时 rg 会去搜空的 stdin 而不是项目。
     --follow 与 JS 复核一致（项目内软链按其真实目标读取，越界的由 resolveRealInside 丢掉）；
     --crlf 让 `$` 在 CRLF 换行前匹配，与 JS 行视图一致，否则 CRLF 文件的 `;$` 预筛会漏。
      --text 让含 NUL 的二进制/UTF-16 文件也进 JS 复核，保住 skippedBinary 计数口径。
      已知边界：被 .gitignore/.ignore 强制跟踪的极少数文件 rg 会跳过而漏检；
      不为它加 --no-ignore，否则 node_modules 等忽略目录全上盘会拖爆 12s 预算并造成搜索截断。
      不设 --max-filesize：2 MB 以上候选交给 searchFile 统一跳过并计入 skippedLarge。 */
  const args = ['--files-with-matches', '--null', '--no-config', '--no-messages', '--hidden', '--follow', '--crlf', '--text']
  args.push(caseSensitive === true ? '--case-sensitive' : '--ignore-case')
  if (regex === true) args.push('--max-count', '50', '--regexp', query)
  /* 整词、大小写展开全交给 JS 复核；这里只保证「可能命中」的超集。 */
  else args.push('--fixed-strings', '--regexp', query)
  args.push('.')
  try {
    const { stdout } = await runCommand(rg, args, { cwd: root, maxBuffer: 16 * 1024 * 1024, timeout })
    const matched = new Set()
    for (const raw of stdout.split('\0')) {
      if (raw === '') continue
      const stripped = raw.startsWith('./') ? raw.slice(2) : raw
      const rel = relative(root, resolve(root, stripped))
      matched.add(searchPathKey(rel.split(sep).join('/')))
    }
    return matched
  } catch (error) {
    /* exit 1 = 没有命中（空集）；exit 2 = 正则或 IO 不受支持，回退 JS 扫描。 */
    if (error?.code === 1) return new Set()
    return null
  }
}

const TEXT_LIMIT = 4 * 1024 * 1024
const LIST_LIMIT = 4000
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

/**
 * 有界并发 map。搜索每个候选文件要串做 realpath/stat/readFile，上万文件串行会拖满 12s 预算；
 * 这里只并发磁盘 IO，worker 内的计数与结果按数组下标归位，保持调用顺序与上限语义。
 */
export async function mapBounded(items, limit, worker) {
  const list = Array.isArray(items) ? items : Array.from(items)
  const size = Math.max(1, Math.min(16, Math.floor(Number(limit)) || 1))
  const results = new Array(list.length)
  let cursor = 0
  const runner = async () => {
    while (cursor < list.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(list[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, runner))
  return results
}

/**
 * 严格 UTF-8 校验。客户端保存一律按 UTF-8 回写，GBK/UTF-16 文本在这里解码会抛错；
 * 这类文件必须按只读处理，否则「打开→保存」一次就会把整个文件写成 U+FFFD。
 */
export function isUtf8(bytes) {
  try {
    UTF8_DECODER.decode(bytes)
    return true
  } catch {
    return false
  }
}

/** 读满前缀或到 EOF：单次 FileHandle.read 允许短读，不能假定一次调用拿满。 */
async function readPrefix(handle, length) {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
    if (bytesRead <= 0) break
    offset += bytesRead
  }
  return buffer.subarray(0, offset)
}

/** 把路径移入系统回收站（macOS 废纸篓 / Windows 回收站 / Linux Trash）。 */
export async function moveToTrash(absolute) {
  /* glob: false：按字面路径处理，文件名里的 [ ] * ? 不按通配符展开 */
  await trash(absolute, { glob: false })
}

/** 扩展名 → Monaco language id；单一来源是 shared/languages.js。 */
export const LANG_BY_EXT = IDE_EXTENSION_LANGUAGE

export function languageOf(path) {
  const base = String(path).split(/[\\/]/).pop() ?? ''
  if (/^(?:dockerfile|containerfile)(?:$|[._-])/i.test(base)) return 'dockerfile'
  if (/^makefile$/i.test(base)) return 'makefile'
  if (/^\.?gitignore$/i.test(base) || /^\.env(?:\.|$)/i.test(base)) return 'plaintext'
  if (/\.blade\.php$/i.test(base)) return 'blade'
  if (/\.html\.liquid$/i.test(base)) return 'liquid'
  if (/\.j2\.html$/i.test(base)) return 'jinja'
  /* 以点开头的 JSON/INI/R 配置文件名（Monaco/json 默认支持这些） */
  if (/^\.(?:babelrc|eslintrc|jshintrc|jscsrc|bowerrc)$/i.test(base)) return 'json'
  if (/^\.gitconfig$/i.test(base)) return 'ini'
  if (/^\.rprofile$/i.test(base)) return 'r'
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return 'plaintext'
  const ext = base.slice(dot + 1).toLowerCase()
  return Object.hasOwn(LANG_BY_EXT, ext) ? LANG_BY_EXT[ext] : 'plaintext'
}

/** 项目根内的相对路径解析（拒绝绝对路径、.. 逃逸与符号链接逃逸）。 */
/** 读取系统剪贴板里的文件/文件夹绝对路径（Finder/资源管理器复制的文件）。 */
async function readClipboardFilePaths() {
  try {
    if (process.platform === 'darwin') {
      const script = [
        'ObjC.import("AppKit");',
        'var pb = $.NSPasteboard.generalPasteboard;',
        'var urls = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $({}));',
        'var out = [];',
        'if (urls) { for (var i = 0; i < urls.count; i++) { var u = urls.objectAtIndex(i); if (u && u.fileURL) out.push(ObjC.unwrap(u.path)); } }',
        'JSON.stringify(out);',
      ].join('\n')
      const { stdout } = await runCommand('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: '' }))
      const direct = parseClipboardPaths(stdout)
      if (direct.length > 0) return direct
      /* IDE编程自己拷的文件是 AppleScript alias 列表（不是 Finder 的 file-url 项），
         用 the clipboard as list 再取一次 POSIX 路径。 */
      const listScript = [
        'on run',
        'try',
        'set theList to the clipboard as list',
        'on error',
        'return ""',
        'end try',
        'set out to ""',
        'repeat with f in theList',
        'try',
        'set out to out & POSIX path of f & linefeed',
        'end try',
        'end repeat',
        'return out',
        'end run',
      ].join('\n')
      const fallback = await runCommand('osascript', ['-e', listScript], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: '' }))
      return clipboardFilePaths(fallback.stdout ?? '')
    }
    if (process.platform === 'win32') {
      const script = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$list = [System.Windows.Forms.Clipboard]::GetFileDropList();',
        '$arr = @(); foreach ($item in $list) { $arr += [string]$item };',
        'ConvertTo-Json -InputObject $arr -Compress',
      ].join('\n')
      const { stdout } = await runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script], { timeout: 6000, maxBuffer: 2 * 1024 * 1024 })
      return parseClipboardPaths(stdout)
    }
    for (const candidate of [
      ['wl-paste', ['--no-newline', '--type', 'text/uri-list']],
      ['xclip', ['-selection', 'clipboard', '-t', 'text/uri-list', '-o']],
    ]) {
      try {
        const { stdout } = await runCommand(candidate[0], candidate[1], { timeout: 3000, maxBuffer: 1024 * 1024 })
        const urls = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('file://'))
        if (urls.length > 0) {
          return urls.map((url) => {
            try { return fileURLToPath(url) } catch { return '' }
          }).filter((path) => path !== '')
        }
      } catch {
        /* 尝试下一个剪贴板命令 */
      }
    }
    return []
  } catch {
    return []
  }
}

function parseClipboardPaths(stdout) {
  try {
    const parsed = JSON.parse(String(stdout ?? '').trim() || '[]')
    const rows = Array.isArray(parsed) ? parsed : (typeof parsed === 'string' ? [parsed] : [])
    return rows.filter((item) => typeof item === 'string' && item !== '')
  } catch {
    return []
  }
}

/**
 * 剪贴板逐行 POSIX 路径（AppleScript `POSIX path of f & linefeed`）：只剥行尾 CR。
 * macOS 合法文件名可含首尾空格，trim 会把路径改坏指向不存在的文件。
 */
export function clipboardFilePaths(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line !== '')
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i
/** 上传文件名清洗：去控制字符、取末段，Windows 额外替换非法字符并去尾部空格/点。 */
export function safeUploadName(rawName, platform = process.platform) {
  const leaf = String(rawName ?? '').split(platform === 'win32' ? /[/\\]/ : /\//).filter(Boolean).pop() || ''
  let base = leaf.replace(/[\u0000-\u001f\u007f]/g, '')
  /* Windows 文件名不能以空格/点结尾；POSIX 允许首尾空格，无条件 trim 会把合法文件名改坏。 */
  if (platform === 'win32') base = base.replace(/[<>:"/\\|?*]/g, '_').replace(/[ .]+$/g, '').trim()
  if (platform === 'win32' && WINDOWS_RESERVED_NAME.test(base.split('.')[0].trim())) base = `_${base}`
  return base === '' || base === '.' || base === '..' ? 'file' : base
}

/** Windows 保留设备名在任何路径段都会落进设备命名空间，进系统调用前挡掉。 */
export function assertNoWindowsReservedSegment(raw) {
  if (process.platform !== 'win32') return
  for (const segment of String(raw).split(/[\\/]/)) {
    /* COM1:hidden 这类设备命名空间/ADS 形式不是合法相对路径段，直接拒绝 */
    if (segment.includes(':')) throw new ApiError('path-invalid', '路径包含 Windows 非法字符', 400)
    if (WINDOWS_RESERVED_NAME.test(segment.split('.')[0].trim())) {
      throw new ApiError('path-invalid', '路径包含 Windows 保留设备名', 400)
    }
  }
}

/** 把项目内文件/文件夹路径写进系统剪贴板（file URL），供另一个IDE编程实例/系统粘贴。 */
async function writeClipboardFilePaths(paths) {
  const list = paths.filter((item) => typeof item === 'string' && item !== '')
  if (list.length === 0) return false
  try {
    if (process.platform === 'darwin') {
      /* 用 AppleScript 写 alias 列表：JXA 的 writeObjects 在 osascript 退出后剪贴板会丢，
         AppleScript 的 set the clipboard to {POSIX file ...} 能跨进程保留。 */
      const script = [
        'on run argv',
        'set out to {}',
        'repeat with p in argv',
        'set end of out to POSIX file p',
        'end repeat',
        'set the clipboard to out',
        'end run',
      ].join('\n')
      await runCommand('osascript', ['-e', script, ...list], { timeout: 8000, maxBuffer: 1024 * 1024 })
      return true
    }
    if (process.platform === 'win32') {
      const script = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$paths = ConvertFrom-Json $env:IDE_CLIP_PATHS;',
        '$col = New-Object System.Collections.Specialized.StringCollection;',
        'foreach ($item in @($paths)) { [void]$col.Add([string]$item) }',
        '[System.Windows.Forms.Clipboard]::SetFileDropList($col);',
      ].join('\n')
      await runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script], {
        timeout: 8000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, IDE_CLIP_PATHS: JSON.stringify(list) },
      })
      return true
    }
    /* Linux：xclip 写 text/uri-list；没有 xclip 时返回 false 交给前端提示 */
    const uriList = list.map((path) => pathToFileURL(path).href).join('\n') + '\n'
    await new Promise((resolvePromise, reject) => {
      const child = spawn('xclip', ['-selection', 'clipboard', '-t', 'text/uri-list', '-i'], { stdio: ['pipe', 'ignore', 'ignore'] })
      child.once('error', reject)
      child.once('exit', (code) => (code === 0 ? resolvePromise() : reject(new Error(`xclip exit ${code}`))))
      /* xclip 未安装或提前退出时 stdin 会 EPIPE；不监听会以未捕获 error 崩掉 Host */
      child.stdin.on('error', () => {})
      child.stdin.end(uriList)
    })
    return true
  } catch {
    return false
  }
}


/** 已 resolve 的路径是否位于 root 内，按路径段判断。 */
function withinRoot(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Windows 客户端传入的相对路径才把反斜杠当分隔符；POSIX 反斜杠是合法文件名字符。 */
function normalizePathInput(raw, platform = process.platform) {
  return platform === 'win32' ? raw.replace(/\\/g, '/') : raw
}

export async function resolveProjectPath(root, raw, { create = false, canonical = true } = {}) {
  if (typeof raw !== 'string') throw badRequest('path must be a string')
  const normalized = normalizePathInput(raw)
  for (const candidate of raw === normalized ? [raw] : [raw, normalized]) {
    /* 盘符只有 Windows 才有路径语义；POSIX 上 "C:\x" 是合法文件名，不能按绝对路径拒绝。 */
    const windowsDrive = process.platform === 'win32' && /^[A-Za-z]:/.test(candidate)
    if (isAbsolute(candidate) || windowsDrive) throw new ApiError('path-invalid', '不允许绝对路径', 400)
  }
  const resolveWithin = async (value) => {
    const absolute = resolve(root, value === '' ? '.' : value)
    if (!withinRoot(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
    if (create) {
      const parent = await realpath(dirname(absolute)).catch(() => {
        throw new ApiError('parent-missing', '父目录不存在', 404)
      })
      if (!withinRoot(root, parent)) throw new ApiError('path-outside', '父目录超出项目范围', 403)
      return absolute
    }
    const actual = await realpath(absolute).catch(() => undefined)
    if (actual === undefined) return undefined
    if (!withinRoot(root, actual)) throw new ApiError('path-outside', '路径超出项目范围', 403)
    /* canonical=false：只要 stat 结果的调用方（如 fs.mtimes）不需要大小写身份，跳过逐段 readdir 还原。 */
    if (!canonical) return absolute
    /* 大小写不敏感文件系统上按请求大小写返回会让同一文件得到不同 tab 身份；统一回磁盘真实大小写。 */
    return canonicalProjectPath(root, absolute)
  }
  /* POSIX 兼容既有 Windows 风格调用：字面路径不存在（或新建时斜杠父目录已存在）才回退按 / 解释。 */
  const legacy = process.platform !== 'win32' && raw.includes('\\') ? raw.replace(/\\/g, '/') : null
  if (create) {
    if (legacy !== null) {
      const legacyParent = dirname(resolve(root, legacy))
      if (await realpath(legacyParent).then(() => true, () => false)) return resolveWithin(legacy)
    }
    return resolveWithin(normalized)
  }
  /* macOS/Linux 允许文件名含反斜杠：原始路径安全且真实存在时优先按字面解析。 */
  if (!raw.split(/[\\/]/).includes('..') && (raw !== normalized || legacy !== null)) {
    const literal = await resolveWithin(raw)
    if (literal !== undefined) return literal
  }
  const resolved = await resolveWithin(normalized)
  if (resolved !== undefined) return resolved
  if (legacy !== null && legacy !== normalized) {
    const resolvedLegacy = await resolveWithin(legacy)
    if (resolvedLegacy !== undefined) return resolvedLegacy
  }
  throw new ApiError('not-found', `路径不存在：${raw}`, 404)
}

/** 解析全部软链后的真实路径；解析失败或落在项目外时返回 undefined（搜索/替换跳过该候选）。 */
async function resolveRealInside(root, absolute) {
  const actual = await realpath(absolute).catch(() => undefined)
  if (actual === undefined || !withinRoot(root, actual)) return undefined
  return actual
}

function relativePath(root, absolute) {
  return relative(root, absolute).split(sep).join('/')
}

function revisionOf(content, mtimeMs) {
  return createHash('sha256').update(content).update(String(mtimeMs)).digest('hex')
}

async function projectOf(env, body) {
  const project = env.projects.ensure(body.root)
  return project.root
}

/**
 * 记录「用户在 AI 回合进行中亲自做的文件操作」，让整轮撤销跳过这些路径。
 * 只调 env.turns（跨模块唯一入口）；turns 内部只取 root 锁，调用点必须已释放路径锁，
 * 否则构成 root→path 的锁序反转。新建/重命名/复制/粘贴/上传/删除都走这里，
 * 只记 fs.write 会让用户在这些操作产生的文件被「撤销整轮」静默删掉。
 */
async function recordUserWrites(env, root, paths) {
  const turns = env.turns
  if (turns === null || typeof turns !== 'object' || typeof turns.noteUserWrite !== 'function') return
  const list = (Array.isArray(paths) ? paths : [paths]).filter((item) => typeof item === 'string' && item !== '')
  if (list.length === 0) return
  try {
    await turns.noteUserWrite(root, await expandTreePaths(root, list))
  } catch {
    /* 操作已落盘但没登记进 userPaths，回合撤销会按 AI 改动删掉用户文件；必须报错而非静默放过 */
    throw new ApiError('turn-register-failed', '无法登记本次用户改动，请稍后重试后再撤销 AI 回合', 409)
  }
}

/**
 * 用户手动的复制/粘贴/上传可能是整个目录。撤销按精确路径匹配，只记目录本身等于没记：
 * 目录下的文件仍会被当成 AI 改动删掉。这里把目录展开成逐个文件路径再登记。
 * 非目录（含悬空软链或已删除路径）保持原样；上限防止超大目录拖死一次请求。
 */
async function expandTreePaths(root, rels) {
  const MAX_ENTRIES = 20000
  const out = []
  const walk = async (rel) => {
    if (out.length >= MAX_ENTRIES) return
    const absolute = join(root, rel)
    let info
    try {
      info = await lstat(absolute)
    } catch {
      out.push(rel)
      return
    }
    if (info.isDirectory() !== true) {
      out.push(rel)
      return
    }
    let entries
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch {
      /* 目录登记失败就静默放过，撤销会按 AI 改动删掉这些用户文件；上抛走 turn-register-failed */
      throw new ApiError('turn-register-failed', '无法读取用户改动的目录，请稍后重试后再撤销 AI 回合', 409)
    }
    if (entries.length === 0) {
      out.push(rel)
      return
    }
    for (const entry of entries) await walk(`${rel}/${entry.name}`)
  }
  for (const rel of rels) {
    if (typeof rel !== 'string' || rel === '') continue
    await walk(rel)
  }
  return out
}

/* ── 未保存草稿：按项目根隔离，存在用户主目录的独立目录，重启后仍可恢复 ── */
const DRAFT_MAX_BYTES = 512 * 1024
function draftDirectory(env) {
  return typeof env.draftDir === 'string' && env.draftDir !== ''
    ? env.draftDir
    : join(homedir(), '.dsh', 'ide-code', 'drafts')
}
function draftRecordPath(env, root, path) {
  const key = createHash('sha256').update(root).update('\0').update(path).digest('hex')
  return join(draftDirectory(env), `${key}.json`)
}
function draftPathOf(root, raw) {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) return null
  let normalized = normalizePathInput(raw)
  if (process.platform !== 'win32' && raw.includes('\\')) {
    /* 既有 Windows 风格草稿（win\dir\draft.txt）在斜杠目录已存在时继续按旧键存取；
       其余保留反斜杠字面路径，避免与 a/b.txt 的草稿互相覆盖 */
    const literalExists = (() => { try { statSync(resolve(root, raw)); return true } catch { return false } })()
    const legacy = raw.replace(/\\/g, '/')
    const legacyParentExists = (() => { try { return statSync(dirname(resolve(root, legacy))).isDirectory() } catch { return false } })()
    if (!literalExists && legacyParentExists) normalized = legacy
  }
  const windowsDrive = process.platform === 'win32' && /^[A-Za-z]:/.test(normalized)
  if (isAbsolute(normalized) || windowsDrive) return null
  const absolute = resolve(root, normalized)
  if (!withinRoot(root, absolute) || absolute === root) return null
  const rel = relative(root, absolute).split(sep).join('/')
  if (rel === '' || rel.split('/').some((seg) => seg === '..' || seg === '.')) return null
  return rel
}
async function writeDraftRecord(file, record) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}
async function readDraftRecord(file) {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) return null
    if (typeof parsed.root !== 'string' || typeof parsed.path !== 'string' || typeof parsed.content !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

/* ── 全项目搜索/替换共用的目录与文件枚举 ───────────────────────────────── */
const SEARCH_EXCLUDED = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', 'vendor', 'target', '.venv', 'venv',
  '__pycache__', '.idea', '.cache', '.turbo', '.parcel-cache', '.svelte-kit', '.nuxt', '.output',
  'coverage', '.gradle', 'DerivedData', 'Pods', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.electron-cache', '.npm-cache', '.pip-cache', '.yarn', '.pnpm-store', '.pnpm',
])
/* 明显是二进制的扩展名：不读文件，避免把大量图片/压缩包计入扫描数 */
const SEARCH_SKIP_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'icns', 'bmp', 'tiff', 'pdf', 'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'dmg', 'iso',
  'mp4', 'mp3', 'wav', 'mov', 'avi', 'mkv', 'flac', 'jar', 'class', 'o', 'a', 'so', 'dylib', 'dll', 'exe', 'bin', 'dat',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'wasm', 'pyc', 'node',
])
/* 这些二进制扩展名在编辑器里能直接预览（1.9.0 起），⌘P 快速打开不该把它们滤掉 */
const SEARCH_KEEP_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'pdf'])

/**
 * 就地替换正文用原子写：临时文件 + rename，避免进程崩溃或并发写留下半截文件。
 * revision 校验留给调用方（replace 是「读-改-写」，这里只保证写入不撕裂）。
 */
/** 原子写/rename 的底层操作表：仅自测替换以注入失败；生产保持默认实现。 */
export const fsOps = {
  writeFile: (...args) => writeFile(...args),
  chmod: (...args) => chmod(...args),
  rename: (...args) => rename(...args),
}
async function writeTextAtomic(root, target, text) {
  /* 写到真实目标而不是软链本身：rename 到软链路径会把链接换成普通文件；
     临时文件与目标同目录、沿用原权限位，保持原子替换且不丢可执行位 */
  const actual = await realpath(target).catch(() => undefined)
  if (actual === undefined || !withinRoot(root, actual)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const existing = await stat(actual)
  /* 只读目标在 Windows 上 rename 报 EPERM（MoveFileEx 不能覆盖只读文件），macOS 却会用
     原子替换默默改掉只读文件；两端统一在这里拒绝，给出人话而不是裸 errno */
  if ((existing.mode & 0o200) === 0) throw new ApiError('path-readonly', '目标文件是只读的，请先解除只读属性后再修改', 409)
  const temp = join(dirname(actual), `.${randomUUID()}.ide.tmp`)
  const mode = existing.mode & 0o7777
  let created = false
  try {
    await fsOps.writeFile(temp, text, { encoding: 'utf8', flag: 'wx', mode })
    created = true
    await fsOps.chmod(temp, mode)
    await fsOps.rename(temp, actual)
  } catch (error) {
    /* 路径一旦确定，writeFile 也可能已建出半截 temp：非 EEXIST 一律清理，清理失败不掩盖原错误 */
    if (created || error?.code !== 'EEXIST') await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** 两条路径是否指向同一个目录项（大小写不敏感文件系统上 foo.txt 与 Foo.txt）。 */
async function sameDirectoryEntry(left, right) {
  const [a, b] = await Promise.all([lstat(left).catch(() => undefined), lstat(right).catch(() => undefined)])
  if (a === undefined || b === undefined) return false
  /* 软链不参与比较，避免把「链接 + 被指向文件」误判成同一目录项而让 rename 覆盖真身 */
  if (a.isSymbolicLink() || b.isSymbolicLink()) return false
  const sameInode = a.ino !== 0 && a.ino === b.ino && a.dev === b.dev
  const [realLeft, realRight] = await Promise.all([realpath(left).catch(() => undefined), realpath(right).catch(() => undefined)])
  /* 仅大小写不同的改名在 APFS/NTFS 上 inode 相同；大小写不敏感比较 realpath 才能放行。
     同一 inode 但名字不同的硬链接 realpath 不同，不能当同一目录项（POSIX rename 会 no-op，旧名残留）。 */
  const fold = (value) => process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value
  if (sameInode) return realLeft !== undefined && realRight !== undefined && fold(realLeft.trimEnd()) === fold(realRight.trimEnd())
  return realLeft !== undefined && realLeft === realRight
}
const SEARCH_EXCLUDE_PREFIXES = ['.venv', '.npm-cache', '.pip-cache', '.electron-cache', '.pnpm', '.yarn', '.cache', '.next-cache']
function searchDirExcluded(name) {
  if (SEARCH_EXCLUDED.has(name)) return true
  for (const prefix of SEARCH_EXCLUDE_PREFIXES) {
    if (name.startsWith(prefix)) return true
  }
  return false
}
function searchExtensionOf(rel) {
  const base = String(rel).split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}
/** ⌘P 快速打开用的文件清单缓存：按项目根缓存 30 秒，热键连按不重复扫盘。 */
const quickFilesCache = new Map()
/** 写盘类操作后作废 ⌘P 清单缓存：否则新建/删除的文件要等 30 秒 TTL 才出现在快速打开里。 */
function dropQuickFiles(root) {
  quickFilesCache.delete(root)
}
const QUICK_FILES_TTL = 30_000
const QUICK_FILES_LIMIT = 20_000

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
/** 解析「包含/排除的文件」：数组或逗号/换行分隔字符串。 */
function readPatternList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
  if (typeof value === 'string') return value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean)
  return []
}
/** 把 VS Code 风格 glob 编译成正则（支持 **、*、?；无 / 的模式匹配任意层级 basename）。 */
function globToRegExp(pattern) {
  let text = String(pattern).replace(/\\/g, '/').trim()
  if (text === '') return null
  if (text.startsWith('./')) text = text.slice(2)
  /* 前导 / 表示从项目根锚定；body 从去掉前导 / 的相对路径开始，避免拼出 ^// */
  const rooted = text.startsWith('/')
  if (rooted) text = text.slice(1)
  if (text === '') return null
  let body = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '*') {
      if (text[index + 1] === '*') {
        index += 1
        if (text[index + 1] === '/') {
          index += 1
          body += '(?:.*/)?'
        } else {
          body += '.*'
        }
      } else {
        body += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      body += '[^/]'
      continue
    }
    body += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  const hasSlash = text.includes('/')
  const anchored = rooted || hasSlash ? `^${body}$` : `(?:^|/)${body}$`
  try {
    /* Windows 文件系统不区分大小写；POSIX 按字面匹配，避免 include/exclude 误伤 .JS/Build。 */
    return new RegExp(anchored, process.platform === 'win32' ? 'i' : '')
  } catch {
    return null
  }
}
/** 构造路径过滤器：include 任一命中 + 不被 exclude 命中。 */
function buildPathFilter(options) {
  const include = readPatternList(options.include).map(globToRegExp).filter(Boolean)
  const exclude = readPatternList(options.exclude).map(globToRegExp).filter(Boolean)
  return (rel) => {
    if (include.length > 0 && !include.some((regex) => regex.test(rel))) return false
    if (exclude.length > 0 && exclude.some((regex) => regex.test(rel))) return false
    return true
  }
}
const WORD_CHAR = /[\p{L}\p{N}_]/u
function hasWordBefore(text, index) {
  if (index <= 0) return false
  let code = text.codePointAt(index - 1)
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) code = text.codePointAt(index - 2)
  return WORD_CHAR.test(String.fromCodePoint(code))
}
function hasWordAfter(text, index) {
  if (index >= text.length) return false
  return WORD_CHAR.test(String.fromCodePoint(text.codePointAt(index)))
}
/**
 * 搜索与替换共用的匹配器。返回 null 表示走「纯字面量 indexOf」快路径。
 * 整词用 Unicode 字母/数字判边界：`\b` 只认 ASCII 的 \w，中文词会被当成非词字符。
 * 用户正则在整词模式下优先用 u（支持 `\p{L}` 等 Unicode 属性），
 * 遇到 `\-` 等只在 non-u 合法的转义时再回落，边界由命中后逐条校验；
 * 零宽候选统一在此跳过并推进 lastIndex，避免插入文本或死循环。
 */
function buildSearchRegex(query, options) {
  const caseSensitive = options.caseSensitive === true
  const useRegex = options.regex === true
  const wholeWord = options.wholeWord === true
  if (!useRegex && !wholeWord) return null
  const body = useRegex ? `(?:${query})` : escapeRegExp(query)
  const flags = caseSensitive ? 'g' : 'gi'
  if (!useRegex) {
    return new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, `${flags}u`)
  }
  let regex
  try {
    regex = new RegExp(body, wholeWord ? `${flags}u` : flags)
  } catch (error) {
    if (wholeWord !== true) throw error
    regex = new RegExp(body, flags)
  }
  if (wholeWord) regex.wholeWordBoundary = true
  return regex
}
function nextSearchMatch(regex, text) {
  for (;;) {
    const match = regex.exec(text)
    if (match === null) return null
    if (match[0].length === 0) {
      const index = regex.lastIndex
      const code = regex.unicode === true ? text.codePointAt(index) : undefined
      regex.lastIndex = index + (code !== undefined && code > 0xffff ? 2 : 1)
      continue
    }
    if (regex.wholeWordBoundary === true) {
      if (hasWordBefore(text, match.index) || hasWordAfter(text, match.index + match[0].length)) continue
    }
    return match
  }
}
/** 搜索按行匹配；替换复用同一行视图，使 ^/$、CRLF 与搜索语义一致并原样保留行分隔符。 */
function linesWithEol(text) {
  const lines = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue
    let contentEnd = index
    if (contentEnd > start && text[contentEnd - 1] === '\r') contentEnd -= 1
    lines.push({ start, contentEnd, content: text.slice(start, contentEnd), eol: text.slice(contentEnd, index + 1) })
    start = index + 1
  }
  lines.push({ start, contentEnd: text.length, content: text.slice(start), eol: '' })
  return lines
}
/** VS Code 式「保留大小写」：全大写/全小写/首字母大写分别跟随匹配项。 */
function applyPreserveCase(matched, replacement) {
  const text = String(matched ?? '')
  if (text === '' || replacement === '') return replacement
  const upper = text === text.toUpperCase() && text !== text.toLowerCase()
  const lower = text === text.toLowerCase() && text !== text.toUpperCase()
  if (upper) return replacement.toUpperCase()
  if (lower) return replacement.toLowerCase()
  if (/^[A-Z]/.test(text)) return replacement.charAt(0).toUpperCase() + replacement.slice(1)
  return replacement
}

async function isGitProject(root, project) {
  if (project !== null && project !== undefined && project.isGit === true) return true
  /* 项目根可能只是 git 仓库的子目录：stat(root/.git) 会漏判并退回不读 .gitignore 的目录遍历。 */
  try {
    const { stdout } = await runCommand('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: root,
      env: gitEnv(),
      maxBuffer: 1024 * 1024,
      timeout: 5000,
    })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}
/** 枚举项目内可搜索文件：Git 项目用 git ls-files，否则 BFS 遍历并跳过依赖/缓存目录。 */
async function listProjectCandidates(root, project, maxScanned, keepPreview = false) {
  if (await isGitProject(root, project)) {
    try {
      const { stdout } = await runCommand('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
        cwd: root,
        env: gitEnv(),
        maxBuffer: 64 * 1024 * 1024,
        timeout: 15000,
      })
      const files = stdout.split('\0').filter((item) => item !== '')
      files.sort((a, b) => a.localeCompare(b))
      /* 与目录遍历同口径截断：git 仓库也会到 10 万文件，替换/搜索按 candidates 全量跑会拖死请求；
         截断标记要如实回传，客户端才能提示“结果可能不全”。 */
      const truncated = files.length > maxScanned
      return { files: truncated ? files.slice(0, maxScanned) : files, truncated, viaGit: true }
    } catch {
      /* 回退到目录遍历 */
    }
  }
  const queue = ['']
  const files = []
  let head = 0
  let scanned = 0
  let truncated = false
  while (head < queue.length) {
    if (files.length >= maxScanned) {
      truncated = true
      break
    }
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
        if (!searchDirExcluded(entry.name)) queue.push(dirRel === '' ? entry.name : `${dirRel}/${entry.name}`)
        continue
      }
      if (!entry.isFile() || searchDirExcluded(entry.name)) continue
      const rel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
      /* keepPreview：⌘P 清单要保留可预览的图片/PDF（全文本搜索仍然跳过二进制） */
      const ext = searchExtensionOf(rel)
      if (SEARCH_SKIP_EXT.has(ext) && !(keepPreview && SEARCH_KEEP_EXT.has(ext))) continue
      files.push(rel)
      scanned += 1
      if (files.length >= maxScanned) {
        truncated = true
        break
      }
    }
  }
  return { files, truncated, viaGit: false, scanned }
}

/* 写锁实现位于不带查询串的 write-lock.js：动态 ?ide 加载的入口与静态加载的 turns.js 共用同一队列。
   fs.js 继续转出 withWriteLock，兼容既有调用方与测试。 */
export { withWriteLock }

export function register(router, env) {
  /* Python 语言服务（LSP/pyright）：/lsp/definition API；Cmd+点击与悬停由客户端调用 */
  registerLsp(router, env)
  /* 只在插件真卸载/宿主重启时收掉语言服务：router.onDispose 每次热重载也会跑，
     不该把用户正在用的 Pyright/Intelephense 进程全杀掉并触发全量重建索引。 */
  const lspTeardown = (globalThis.__ideLspTeardown ??= {})
  if (typeof env.ctx?.effect === 'function') {
    if (lspTeardown.registered !== true) {
      lspTeardown.registered = true
      env.ctx.effect(() => () => {
        lspTeardown.registered = false
        dropAllSessions()
      }, 'dsh-ide-code: lsp teardown')
    }
  } else {
    router.onDispose(() => { dropAllSessions() })
  }

  /* 懒加载 host 子模块：Host 热重载只按 host/*.js 的 mtime 触发，子模块改动靠 query 里的
     mtime 版本号生效。每个请求都 stat 一次没必要（连续请求的模块文件秒级内不会变），
     这里按路径缓存 1 秒；改动仍在 1 秒内生效。 */
  const moduleStampAt = new Map()
  const loadFresh = (file, queryKey) => {
    const absolute = new URL(file, import.meta.url)
    const hit = moduleStampAt.get(absolute.href)
    const now = Date.now()
    let stamp = '0'
    if (hit !== undefined && now - hit.at < 1000) stamp = hit.stamp
    else {
      try {
        stamp = String(statSync(absolute).mtimeMs)
      } catch {
        stamp = '0'
      }
      moduleStampAt.set(absolute.href, { at: now, stamp })
    }
    return import(new URL(`${file}?${queryKey}=${stamp}`, import.meta.url).href)
  }

  /* JS/TS 定义解析（Monaco DefinitionProvider 用）：LanguageService 比正则项目搜索准确 */
  router.method('code.tsDefinition', async (body) => {
    const module = await loadFresh('./ts-definition.js', 'ide-tsdef')
    return module.tsDefinition(body, env)
  })

  /* 只读读取 TypeScript 内置 lib（parseInt/Promise 等系统 API 定义） */
  router.method('code.readTsLib', async (body) => {
    const module = await loadFresh('./ts-definition.js', 'ide-tsdef')
    return module.readTsLib(body)
  })

  /* JS/TS 诊断：TypeScript 编译器在 Host 侧跑，返回 Monaco marker 需要的位置 */
  router.method('lint.javascript', async (body) => {
    const module = await loadFresh('./lint.js', 'ide-lint')
    return module.diagnose(body, env)
  })

  /* ESLint 自动修复（--fix）：返回修复后的整篇文本，不落盘（保留编辑器撤销栈） */
  router.method('lint.javascriptFix', async (body) => {
    const module = await loadFresh('./lint.js', 'ide-lint')
    return module.fix(body, env)
  })

  /* 格式化：Prettier 在 Host 侧跑（Node ESM 直接 import，不必往浏览器塞 1.1MB 打包产物）。
     同样用带 mtime 的 query 动态 import，改 format.js 不必重启 Host。 */
  const loadFormat = () => loadFresh('./format.js', 'ide-fmt')
  router.method('format.document', async (body) => {
    const module = await loadFormat()
    return module.formatDocument(body, env)
  })
  router.method('format.range', async (body) => {
    const module = await loadFormat()
    return module.formatRange(body, env)
  })

  /* 内嵌语言块（.php/.html 里的 <style>/<script>）：CSS/HTML 语言服务 + TS 补全与悬停。
     懒加载，CSS 数据表与 TypeScript 都在首次调用时才载入。 */
  const loadEmbedded = () => loadFresh('./embedded.js', 'ide-emb')
  router.method('embedded.context', async (body) => {
    const module = await loadEmbedded()
    return module.context(body, env)
  })
  router.method('embedded.completion', async (body) => {
    const module = await loadEmbedded()
    return module.completion(body, env)
  })
  router.method('embedded.hover', async (body) => {
    const module = await loadEmbedded()
    return module.hover(body, env)
  })
  router.method('embedded.diagnostics', async (body) => {
    const module = await loadEmbedded()
    return module.diagnostics(body, env)
  })
  /* 刚敲完 `>` 时补闭合标签；以及开/闭标签名的联动改名区间 */
  router.method('embedded.tagComplete', async (body) => {
    const module = await loadEmbedded()
    return module.tagComplete(body, env)
  })
  router.method('embedded.tagRanges', async (body) => {
    const module = await loadEmbedded()
    return module.tagRanges(body, env)
  })

  /* 快速修复 / 代码折叠：纯文本分析，不依赖语言服务（intelephense 的这两项都在付费墙后） */
  const loadAssist = () => loadFresh('./assist.js', 'ide-assist')
  router.method('assist.actions', async (body) => {
    const module = await loadAssist()
    return module.actions(body, env)
  })
  router.method('assist.folding', async (body) => {
    const module = await loadAssist()
    return module.folding(body, env)
  })

  /* Emmet 缩写展开：emmet 包 173 KB，同样懒加载，不在 Host 启动时 import。 */
  const loadEmmet = () => loadFresh('./emmet.js', 'ide-emmet')
  router.method('emmet.expand', async (body) => {
    const module = await loadEmmet()
    return module.expand(body)
  })
  router.method('emmet.wrap', async (body) => {
    const module = await loadEmmet()
    return module.wrap(body)
  })

  /* 代码导航（Cmd+点击跳定义）：实现放在 code.js，但 Host 热重载只按 host/*.js 的 mtime
     触发，因此这里用带 mtime 的 query 动态 import，code.js 改动后下一次请求就能热生效。 */
  router.method('code.resolvePath', async (body) => {
    const module = await loadFresh('./code.js', 'ide-code-resolve')
    return module.resolvePath(body, env)
  })

  router.method('code.definition', async (body) => {
    const module = await loadFresh('./code.js', 'ide-code-def')
    return module.definition(body, env)
  })

  router.method('fs.list', async (body) => {
    const root = await projectOf(env, body)
    const absolute = await resolveProjectPath(root, typeof body.path === 'string' ? body.path : '')
    /* 传入文件路径时 readdir 抛 ENOTDIR → 500 裸文案；先判目录，与 copy/upload 同口径。 */
    const listInfo = await stat(absolute).catch(() => undefined)
    if (listInfo === undefined) throw new ApiError('not-found', '目录不存在', 404)
    if (!listInfo.isDirectory()) throw new ApiError('not-dir', '不是目录', 400)
    const values = (await readdir(absolute, { withFileTypes: true })).filter((item) => item.name !== '.git')
    /* 先排序再截断：readdir 顺序不可靠，先 slice 会把排序靠后的子目录整批截掉，树看起来缺一块。 */
    values.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true })
    })
    const rows = await mapBounded(values.slice(0, LIST_LIMIT), 16, async (item) => {
      const full = join(absolute, item.name)
      /* Dirent 对软链 isDirectory() 恒为 false；指向目录的软链要按目标判定，否则单击当文件打开报 not-file */
      let kind = item.isDirectory() ? 'dir' : 'file'
      if (item.isSymbolicLink?.() === true) {
        const target = await stat(full).catch(() => undefined)
        if (target?.isDirectory() === true) kind = 'dir'
      }
      const entry = { name: item.name, path: relativePath(root, full), kind }
      try {
        const info = await lstat(full)
        entry.size = info.size
        entry.mtimeMs = info.mtimeMs
      } catch {
        /* 权限/竞态：忽略详情 */
      }
      return entry
    })
    rows.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true })
    })
    /* 超出上限时明确告诉客户端被截断了，不要静默少一半条目 */
    return { path: relativePath(root, absolute), entries: rows, truncated: values.length > LIST_LIMIT, total: values.length }
  })

  /* 批量取 mtime/size：客户端轮询已打开文件是否被 AI/外部修改，避免每个文件都 fs.read 全文 */
  router.method('fs.mtimes', async (body) => {
    const root = await projectOf(env, body)
    const paths = Array.isArray(body.paths) ? body.paths.filter((value) => typeof value === 'string' && value !== '').slice(0, 100) : []
    const results = await mapBounded(paths, 8, async (path) => {
      try {
        const absolute = await resolveProjectPath(root, path, { canonical: false })
        const info = await stat(absolute)
        return { mtimeMs: info.mtimeMs, size: info.size, missing: false }
      } catch {
        return { missing: true }
      }
    })
    const files = {}
    for (let index = 0; index < paths.length; index += 1) files[paths[index]] = results[index]
    return { files }
  })

  /* 项目内二进制资源（图片 / PDF）预览：GET /ide-code/asset/project/<path>?root=<项目根>。
     只服务已登记的项目根，路径校验复用 resolveProjectPath（含软链逃逸检查），
     不允许用 query 换任意目录。缓存交给 no-cache + 客户端 ?v=<revision> 控制。 */
  router.asset('project', async (raw, url) => {
    const root = url?.searchParams?.get('root') ?? ''
    if (root === '') throw badRequest('root 参数缺失')
    const project = env.projects.ensure(root)
    const absolute = await resolveProjectPath(project.root, raw)
    return { path: absolute, type: mimeOf(absolute), cache: 'no-cache' }
  })

  router.method('fs.read', async (body) => {
    const root = await projectOf(env, body)
    const absolute = await resolveProjectPath(root, body.path)
    const info = await stat(absolute)
    if (!info.isFile()) throw new ApiError('not-file', '不是文件', 400)
    const tooLarge = info.size > TEXT_LIMIT
    const handle = await open(absolute, 'r')
    try {
      const bytes = await readPrefix(handle, Math.min(info.size, tooLarge ? 4096 : TEXT_LIMIT))
      const binary = bytes.includes(0)
      const notUtf8 = binary !== true && tooLarge !== true && isUtf8(bytes) !== true
      return {
        path: relativePath(root, absolute),
        content: binary || tooLarge || notUtf8 ? '' : bytes.toString('utf8'),
        revision: revisionOf(bytes, info.mtimeMs),
        size: info.size,
        mtimeMs: info.mtimeMs,
        binary,
        notUtf8,
        tooLarge,
        language: languageOf(body.path),
      }
    } finally {
      await handle.close()
    }
  })

  /** 只读打开用户在终端里明确点击的项目外绝对路径：只认终端点击签发的短期单次票据。 */
  router.method('fs.readExternal', async (body) => {
    const rawPath = typeof body.path === 'string' ? body.path : ''
    if (rawPath === '' || rawPath.includes('\u0000')) throw missingArgument('path')
    if (!isAbsolute(rawPath)) throw new ApiError('path-invalid', '外部文件路径必须是绝对路径', 400)
    if (!consumeExternalTicket(body, env)) {
      throw new ApiError('external-not-allowed', '该外部文件未被终端点击授权，或授权已过期。请重新点击终端中的路径。', 403)
    }
    const target = resolve(rawPath)
    /* 票据签发后到读取之间软链可能被换向：按真实目标再拒一次凭据目录 */
    const realTarget = safeReal(target)
    if (realTarget !== undefined && realTarget !== target && isSensitivePath(realTarget)) {
      throw new ApiError('external-not-allowed', '该路径属于凭据或密钥目录，不提供只读查看', 403)
    }
    let info
    try {
      info = await stat(target)
    } catch {
      throw new ApiError('not-found', `外部文件不存在：${basename(target)}`, 404)
    }
    if (!info.isFile()) throw new ApiError('not-a-file', '外部路径不是普通文件', 400)
    if (info.size > 2 * 1024 * 1024) throw new ApiError('external-too-large', '外部文件超过 2 MB，无法以只读标签打开', 400)
    let buffer
    try {
      buffer = await readFile(target)
    } catch (error) {
      throw new ApiError('read-failed', `读取外部文件失败：${String(error?.message ?? error).slice(0, 200)}`, 500)
    }
    if (buffer.includes(0)) throw new ApiError('external-binary', '外部文件是二进制文件，无法以只读标签打开', 400)
    const notUtf8 = isUtf8(buffer) !== true
    return {
      content: notUtf8 ? '' : buffer.toString('utf8'),
      absolutePath: target,
      name: basename(target),
      size: buffer.length,
      notUtf8,
    }
  })

  async function writeProjectFile(root, body) {
    dropQuickFiles(root)
    if (typeof body.content !== 'string') throw badRequest('content must be a string')
    const absolute = await resolveProjectPath(root, body.path)
    const current = await stat(absolute).catch(() => undefined)
    if (current === undefined) throw new ApiError('not-found', '文件不存在', 404)
    /* FIFO/设备节点在 open('r') 会永久阻塞请求，与 fs.read 一致只接受普通文件。 */
    if (!current.isFile()) throw new ApiError('not-a-file', '不是普通文件', 400)
    const tooLarge = current.size > TEXT_LIMIT
    const handle = await open(absolute, 'r')
    let buffer
    try {
      /* revision 必须与 fs.read 同源：超限文件只读 4096 前缀，否则期望 revision 永远不匹配 */
      buffer = await readPrefix(handle, Math.min(current.size, tooLarge ? 4096 : TEXT_LIMIT))
    } finally {
      await handle.close()
    }
    const revision = revisionOf(buffer, current.mtimeMs)
    if (typeof body.expectedRevision === 'string' && body.expectedRevision !== revision) {
      throw new ApiError('revision-conflict', '文件已在磁盘上被修改，请重新打开后再保存', 409)
    }
    /* 超限文件按前缀展示，整文件写入会把原文截断成前缀，必须先拒绝 */
    if (tooLarge) throw new ApiError('too-large', `文件过大（文本保存上限 ${TEXT_LIMIT} 字节）`, 409)
    /* 源文件不是 UTF-8（GBK/UTF-16/二进制）时拒绝写入：放行等于用一堆 U+FFFD 覆盖原文 */
    if (buffer.length > 0 && (buffer.includes(0) || isUtf8(buffer) !== true)) {
      throw new ApiError('not-utf8', '源文件不是 UTF-8 编码，保存会损坏内容，已阻止写入', 409)
    }
    /* 新内容同样受上限约束：写进 >4MB 后 fs.read 只返回前缀，再保存先报 revision-conflict 再 tooLarge，文件不可编辑 */
    if (Buffer.byteLength(body.content, 'utf8') > TEXT_LIMIT) {
      throw new ApiError('too-large', `文件过大（文本保存上限 ${TEXT_LIMIT} 字节）`, 409)
    }
    /* 软链写穿到真实目标（保留链接本身），并沿用原文件权限位：直接 rename 临时文件
       会把软链换成普通文件、把 755 的可执行脚本降级成 644 */
    const target = await realpath(absolute).catch(() => absolute)
    const existing = await stat(target).catch(() => undefined)
    /* 只读文件在 Windows 上 rename 覆盖会报 ACCESS_DENIED，macOS 会静默写入成功；
       统一提前拒绝，见 writeTextAtomic 处的同一判断 */
    if (existing !== undefined && (existing.mode & 0o200) === 0) throw new ApiError('path-readonly', '文件是只读的，请先解除只读属性后再保存', 409)
    const temp = join(dirname(target), `.${randomUUID()}.ide.tmp`)
    /* 临时文件从创建瞬间就沿用原权限位，避免先默认权限写再 chmod 的敏感窗口 */
    const mode = existing === undefined ? 0o600 : existing.mode & 0o7777
    let created = false
    try {
      await fsOps.writeFile(temp, body.content, { encoding: 'utf8', flag: 'wx', mode })
      created = true
      if (existing !== undefined) await fsOps.chmod(temp, mode)
      await fsOps.rename(temp, target)
    } catch (error) {
      if (created || error?.code !== 'EEXIST') await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
    const saved = await stat(target)
    return { revision: revisionOf(Buffer.from(body.content, 'utf8'), saved.mtimeMs), size: saved.size, mtimeMs: saved.mtimeMs }
  }

  router.method('fs.write', async (body) => {
    /* 先校验再进写锁：body.path 缺失时 withWriteLock 内部对 undefined 做字符串操作，
     * 抛 TypeError 后落到 500 的 Node 参数报错文案，客户端也拿不到 missing-argument。 */
    if (typeof body?.path !== 'string' || body.path === '') throw missingArgument('path')
    const root = await projectOf(env, body)
    /* 回合进行中用户亲自保存：让 turns 记进 userPaths，撤销该回合时不覆盖这次编辑。
       必须在路径写锁之前调用：turns 取 root 锁，撤销是 root 锁→路径写锁；先记再写保持同序，且回合收尾
       立刻看到该路径。若放在写锁之后（旧实现），持路径锁再取 root 锁即为锁序反转。 */
    if (env.turns !== null && typeof env.turns === 'object' && typeof env.turns.noteUserWrite === 'function') {
      /* 必须传规范相对路径：body.path 可能带 ./ 或 Win 反斜杠，noteUserWrite 会静默拒绝。 */
      const canonical = await resolveProjectPath(root, body.path).catch(async (error) => {
        /* 新建文件在写入前还不存在：canonical=true 会报 not-found，按 create 解析其规范绝对路径。 */
        return error?.code === 'not-found' ? await resolveProjectPath(root, body.path, { create: true }).catch(() => null) : null
      })
      if (canonical !== null) {
        const noted = relativePath(root, canonical)
        /* 快照记录的是软链的真实目标（link 条目单独存在）；只登记链接路径的话，用户经软链保存的内容
           在撤销时不受 userPaths 保护。目标在项目内时一并登记。 */
        const real = await realpath(canonical).catch(() => undefined)
        const notes = [noted]
        if (real !== undefined && real !== canonical && withinRoot(root, real)) notes.push(relativePath(root, real))
        /* 并发分组键按真实目标归并，和 canonicalLockKeyOf 一致：经软链与直接写同一目标
           共用状态，先失败的一路不能撤掉另一路成功保存的 userPaths 保护。 */
        const noteKey = `${root}\0${real !== undefined && withinRoot(root, real) ? real : canonical}`
        const state = writeTurnNotes.get(noteKey) ?? { active: 0, added: [], succeeded: false }
        state.active += 1
        writeTurnNotes.set(noteKey, state)
        try {
          let added = []
          try {
            added = await env.turns.noteUserWrite(root, notes)
          } catch {
            /* 登记失败必须中止保存：否则 AI 回合撤销会把刚写进去的用户内容当 AI 改动覆盖回去 */
            throw new ApiError('turn-register-failed', '无法登记本次用户改动，保存已中止，请稍后重试', 409)
          }
          state.added.push(...added)
          const saved = await withWriteLock(root, body.path, () => writeProjectFile(root, body))
          state.succeeded = true
          return saved
        } finally {
          /* 只在全部在途写结束且无一成功时回滚登记：任一写成功就必须保留 userPaths，
             不能让先失败的写撤掉它；dropUserWrite 只取 root 锁，仍在路径写锁外。 */
          state.active -= 1
          if (state.active === 0) {
            writeTurnNotes.delete(noteKey)
            if (!state.succeeded && state.added.length > 0) {
              await env.turns?.dropUserWrite?.(root, state.added).catch(() => undefined)
            }
          }
        }
      }
    }
    return await withWriteLock(root, body.path, () => writeProjectFile(root, body))
  })

  router.method('fs.create', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    assertNoWindowsReservedSegment(body.path)
    const absolute = await resolveProjectPath(root, body.path, { create: true })
    /* 新建与保存/重命名/上传共用目标路径锁：否则 open wx 可抢在 rename 的 lstat 判空与 rename 之间写入。 */
    const created = await withPathLock(absolute, async () => {
      if (body.kind === 'dir') {
        await mkdir(absolute).catch((error) => {
          if (error !== null && typeof error === 'object' && error.code === 'EEXIST') throw new ApiError('exists', '同名目录已存在', 409)
          throw error
        })
        return { path: relativePath(root, absolute), kind: 'dir' }
      }
      const handle = await open(absolute, 'wx').catch((error) => {
        if (error !== null && typeof error === 'object' && error.code === 'EEXIST') throw new ApiError('exists', '同名文件已存在', 409)
        throw error
      })
      await handle.close()
      return { path: relativePath(root, absolute), kind: 'file' }
    })
    await recordUserWrites(env, root, created.path)
    return created
  })

  router.method('fs.rename', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    assertNoWindowsReservedSegment(body.path)
    assertNoWindowsReservedSegment(body.nextPath)
    const source = await resolveProjectPath(root, body.path)
    const target = await resolveProjectPath(root, body.nextPath, { create: true })
    /* 源与目标一起按规范键加锁：与 write/replace/create/upload/copy 等串行，避免旧路径被并发保存复活或目标被抢占。 */
    const renamed = await withPathLocks([source, target], async () => {
      /* lstat：悬空软链也占着目标名，access 会误判未占用并把它悄悄覆盖成普通文件 */
      const occupied = await lstat(target).then(() => true, (error) => {
        if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return false
        throw error
      })
      /* 大小写不敏感文件系统（APFS / NTFS）上仅改大小写时 target 能访问到同一目录项，必须放行；
         真正不同的已存在文件仍拒绝覆盖 */
      if (occupied && !(await sameDirectoryEntry(source, target))) throw new ApiError('target-exists', '目标已存在', 409)
      await fsOps.rename(source, target)
      return { path: relativePath(root, target) }
    })
    /* 旧路径也要记：撤销整轮时若只认新路径，旧路径会被当成基线缺失而删掉/恢复错位。 */
    await recordUserWrites(env, root, [relativePath(root, source), renamed.path])
    return renamed
  })

  router.method('fs.delete', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    const absolute = await resolveProjectPath(root, body.path)
    if (absolute === root) throw new ApiError('refuse', '不能删除项目根目录', 400)
    const result = await withPathLock(absolute, async () => {
      await rm(absolute, { recursive: true, force: false })
      return { ok: true }
    })
    /* 用户在回合中亲手删掉：记录后整轮撤销会跳过它，不会把用户删的文件又恢复回来。 */
    await recordUserWrites(env, root, relativePath(root, absolute))
    return result
  })

  /**
   * 复制/粘贴：把 from（项目内相对路径数组）复制到目录 to 下（同名冲突自动加序号）。
   * 用于资源管理器的多选复制、Cmd+C / Cmd+V。
   */
  router.method('fs.copy', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    if (!Array.isArray(body.from) || body.from.length === 0) throw badRequest('from is required')
    const targetDir = await resolveProjectPath(root, typeof body.to === 'string' && body.to !== '' ? body.to : '')
    const info = await stat(targetDir)
    if (!info.isDirectory()) throw new ApiError('not-dir', '目标不是目录', 400)
    const copied = []
    const failed = []
    for (const raw of body.from) {
      if (typeof raw !== 'string' || raw === '') continue
      /* 单个来源不存在/越界只记失败并继续：多选复制时一个失效路径不该丢掉其余副本。
         “复制到自身内部”仍整批拒绝，那属于用户选错目标、没有一部分可安全完成。 */
      let source
      try {
        source = await resolveProjectPath(root, raw)
      } catch (error) {
        failed.push({ from: raw, error: String(error instanceof Error ? error.message : error).slice(0, 200) })
        continue
      }
      if (source === root) throw new ApiError('refuse', '不能复制项目根目录', 400)
      const sourceInfo = await stat(source).catch(() => null)
      if (sourceInfo === null) {
        failed.push({ from: raw, error: '文件不存在' })
        continue
      }
      /* 目标目录是源自身或其子孙时，cp -r 会不断把新生成的副本再复制一遍，必须拒绝 */
      const [realSource, realTargetDir] = await Promise.all([
        realpath(source).catch(() => source),
        realpath(targetDir).catch(() => targetDir),
      ])
      if (sourceInfo.isDirectory() && (realTargetDir === realSource || realTargetDir.startsWith(realSource + sep))) {
        throw new ApiError('refuse', '不能把文件夹复制到自身内部', 400)
      }
      const base = basename(source)
      const dot = base.lastIndexOf('.')
      const stem = dot > 0 ? base.slice(0, dot) : base
      const ext = dot > 0 ? base.slice(dot) : ''
      let suffix = 1
      try {
        for (;;) {
          const target = join(targetDir, suffix === 1 ? base : `${stem} 副本${suffix > 2 ? ` ${suffix - 1}` : ''}${ext}`)
          /* 选名到 cp 结束整段持锁（源、目标目录与候选目标一起），并发复制/粘贴/新建/上传不会抢到同一个名字；
             lstat：同名悬空软链也视为已占用，否则 cp 会撞 EEXIST 中断整批复制 */
          const outcome = await withPathLocks([source, targetDir, target], async () => {
            if (await lstat(target).then(() => true, () => false)) return { occupied: true }
            try {
              await cp(source, target, { recursive: true, errorOnExist: true, force: false })
            } catch (error) {
              /* cp 失败可能留半成品目标：不清理会让下次重试撞名变「副本2」，且不在 userPaths。 */
              await rm(target, { recursive: true, force: true }).catch(() => undefined)
              throw error
            }
            return { occupied: false, target }
          })
          if (outcome.occupied) {
            if (suffix >= 200) throw new ApiError('copy-name-failed', '无法生成目标文件名', 500)
            suffix += 1
            continue
          }
          const rel = relativePath(root, outcome.target)
          copied.push({ from: raw, to: rel })
          /* 逐个创建即逐个登记，别等整批结束：finalize 竞态会让已完成的 manifest 漏掉 userPaths。 */
          await recordUserWrites(env, root, rel)
          break
        }
      } catch (error) {
        failed.push({ from: raw, error: String(error instanceof Error ? error.message : error).slice(0, 200) })
      }
    }
    return { copied, failed }
  })

  /** 把系统剪贴板里复制的文件/文件夹粘贴进项目目录（Finder/资源管理器复制，支持多选和文件夹）。 */
  router.method('fs.pasteClipboard', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    const targetDir = await resolveProjectPath(root, typeof body.to === 'string' && body.to !== '' ? body.to : '')
    const targetInfo = await stat(targetDir)
    if (!targetInfo.isDirectory()) throw new ApiError('not-dir', '目标不是目录', 400)
    const sources = await readClipboardFilePaths()
    const copied = []
    const failed = []
    for (const raw of sources) {
      if (typeof raw !== 'string' || raw === '') continue
      const source = resolve(raw)
      const sourceInfo = await stat(source).catch(() => null)
      if (sourceInfo === null) {
        failed.push({ from: raw, error: '文件不存在' })
        continue
      }
      /* 大小写别名/软链会让字面路径比较失效，按真实路径从两端判包含 */
      const normalizeReal = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
      const [realSource, realTargetDir] = await Promise.all([
        realpath(source).catch(() => source),
        realpath(targetDir).catch(() => targetDir),
      ])
      const sourceKey = normalizeReal(realSource)
      const targetKey = normalizeReal(realTargetDir)
      if (sourceInfo.isDirectory() && (targetKey === sourceKey || targetKey.startsWith(`${sourceKey}${sep}`))) {
        failed.push({ from: raw, error: '不能把文件夹复制到自身内部' })
        continue
      }
      const base = basename(source) || 'item'
      /* 副本名保留扩展名（`a.png 副本` 会让 mime/language 识别不到 .png，图片预览与按文本打开都错）；
         与 fs.copy 同一拆法：点号在首位（`.bashrc`）时不算扩展名。 */
      const dot = base.lastIndexOf('.')
      const stem = dot > 0 ? base.slice(0, dot) : base
      const ext = dot > 0 ? base.slice(dot) : ''
      let suffix = 1
      try {
        for (;;) {
          const target = join(targetDir, suffix === 1 ? base : `${stem} 副本${suffix > 2 ? ` ${suffix - 1}` : ''}${ext}`)
          /* 与 fs.copy 相同的锁内选名 + lstat：悬空软链占名也不能让 cp 报 EEXIST，并发粘贴不能互相覆盖 */
          const outcome = await withPathLocks([source, targetDir, target], async () => {
            if (await lstat(target).then(() => true, () => false)) return { occupied: true }
            try {
              await cp(source, target, { recursive: true, errorOnExist: true, force: false })
            } catch (error) {
              /* cp 失败可能留半成品目标：不清理会让下次重试撞名变「副本2」，且不在 userPaths。 */
              await rm(target, { recursive: true, force: true }).catch(() => undefined)
              throw error
            }
            return { occupied: false, target }
          })
          if (outcome.occupied) {
            if (suffix >= 200) throw new ApiError('copy-name-failed', '无法生成目标文件名', 500)
            suffix += 1
            continue
          }
          const rel = relativePath(root, outcome.target)
          copied.push({ from: raw, to: rel })
          await recordUserWrites(env, root, rel)
          break
        }
      } catch (error) {
        if (error instanceof ApiError) throw error
        failed.push({ from: raw, error: String(error instanceof Error ? error.message : error).slice(0, 200) })
      }
    }
    if (copied.length === 0 && failed.length === 0) {
      throw new ApiError('clipboard-empty', '系统剪贴板里没有文件或文件夹', 400)
    }
    return { copied, failed }
  })

  /** 把资源管理器选中的文件/文件夹写入系统剪贴板（跨IDE编程实例复制粘贴）。 */
  router.method('fs.copyToSystemClipboard', async (body) => {
    const root = await projectOf(env, body)
    const list = Array.isArray(body.from) ? body.from.filter((item) => typeof item === 'string' && item !== '') : []
    if (list.length === 0) throw badRequest('from is required')
    const absolute = []
    const failed = []
    for (const raw of list) {
      let source
      try {
        source = await resolveProjectPath(root, raw)
      } catch (error) {
        /* 多选里可能有刚被删/改名的项：逐条报告失败，余下照常复制，不能整批中断 */
        failed.push({ from: raw, error: String(error instanceof Error ? error.message : error).slice(0, 200) })
        continue
      }
      if (source === root) throw new ApiError('refuse', '不能复制项目根目录', 400)
      try {
        await stat(source)
      } catch (error) {
        failed.push({ from: raw, error: String(error instanceof Error ? error.message : error).slice(0, 200) })
        continue
      }
      absolute.push(source)
    }
    if (absolute.length === 0) throw new ApiError('not-found', '选中的文件不存在', 404)
    if (!(await writeClipboardFilePaths(absolute))) {
      throw new ApiError(
        'clipboard-failed',
        process.platform === 'linux' ? '写入系统剪贴板失败（Linux 需要安装 xclip）' : '写入系统剪贴板失败',
        500,
      )
    }
    return { ok: true, count: absolute.length, failed }
  })

  /** 把系统剪贴板里的文件匹配回项目内已有文件（供聊天框「粘贴文件→@引用」使用）。 */
  /** 全项目文本搜索（左侧「搜索」面板用）。返回按文件分组、带上行列号的匹配。 */
  router.method('fs.search', async (body) => {
    const project = env.projects.ensure(typeof body.root === 'string' ? body.root : '')
    const root = project.root
    const rawQuery = typeof body.query === 'string' ? body.query : ''
    const query = rawQuery.slice(0, 200)
    if (query === '') return { query: '', files: [], total: 0, truncated: false, scanned: 0, viaGit: false }
    const options = body.options !== null && typeof body.options === 'object' ? body.options : {}
    const caseSensitive = options.caseSensitive === true
    const useRegex = options.regex === true
    const wholeWord = options.wholeWord === true
    const pathFilter = buildPathFilter(options)
    const clampInt = (value, fallback, min, max) => {
      const number = Number(value)
      if (!Number.isFinite(number)) return fallback
      return Math.min(Math.max(Math.trunc(number), min), max)
    }
    const maxFiles = clampInt(options.maxFiles, 200, 1, 500)
    const maxMatches = clampInt(options.maxMatches, 500, 1, 2000)
    const maxScanned = clampInt(options.maxScanned, 20000, 1, 100000)
    const fileSizeLimit = 2 * 1024 * 1024
    const timeBudget = 12000
    const startedAt = Date.now()
    let regex = null
    let needle = ''
    try {
      regex = buildSearchRegex(query, options)
    } catch (error) {
      throw new ApiError('bad-regex', `正则表达式无效：${error.message}`, 400)
    }
    if (regex === null) {
      /* 大小写不敏感匹配回到原文上做：toLowerCase() 会扩张（İ → i̇）导致命中索引与原文列号错位 */
      if (caseSensitive) needle = query
      else regex = new RegExp(escapeRegExp(query), 'gi')
    }
    const files = []
    let total = 0
    let scanned = 0
    let truncated = false
    /* 被跳过的文件必须计数并回报：否则「搜不到」和「没搜」长得一样，
       而 2–4 MB 的文件明明能在编辑器里打开 */
    let skippedLarge = 0
    let skippedBinary = 0
    const readMatches = (line) => {
      const raw = []
      if (regex !== null) {
        regex.lastIndex = 0
        let match
        while ((match = nextSearchMatch(regex, line)) !== null) {
          raw.push([match.index, match.index + match[0].length])
          if (raw.length >= 50) break
        }
        return raw
      }
      let from = 0
      while (raw.length < 50) {
        const index = line.indexOf(needle, from)
        if (index === -1) break
        raw.push([index, index + needle.length])
        from = index + Math.max(needle.length, 1)
      }
      return raw
    }
    const searchFile = async (rel) => {
      const actual = await resolveRealInside(root, join(root, rel))
      if (actual === undefined) return { matches: [], skippedLarge: 0, skippedBinary: 0, real: '', revision: '', capped: false }
      const info = await stat(actual).catch(() => undefined)
      if (info === undefined || !info.isFile()) return { matches: [], skippedLarge: 0, skippedBinary: 0, real: '', revision: '', capped: false }
      if (info.size > fileSizeLimit) {
        return { matches: [], skippedLarge: 1, skippedBinary: 0, real: actual, revision: '', capped: false }
      }
      let buffer
      try {
        buffer = await readFile(actual)
      } catch {
        return { matches: [], skippedLarge: 0, skippedBinary: 0, real: actual, revision: '', capped: false }
      }
      /* GBK/UTF-16 等非 UTF-8 文本按 UTF-8 解码会既搜不到中文、又把 ASCII 预览成乱码；与 fs.read 口径一致跳过 */
      if (buffer.includes(0) || isUtf8(buffer) !== true) {
        return { matches: [], skippedLarge: 0, skippedBinary: 1, real: actual, revision: '', capped: false }
      }
      const lines = buffer.toString('utf8').split(/\r?\n/)
      const matches = []
      for (let index = 0; index < lines.length && matches.length < 50; index += 1) {
        const line = lines[index]
        for (const range of readMatches(line)) {
          if (matches.length >= 50) break
          const WINDOW = 300
          const windowStart = line.length > WINDOW ? Math.max(0, Math.min(line.length - WINDOW, range[0] - 80)) : 0
          matches.push({
            line: index + 1,
            column: range[0] + 1,
            start: range[0] - windowStart,
            end: range[1] - windowStart,
            /* text 是整行上下文供高亮；matched 是实际命中串，客户端单条替换要拿它做 stale 校验。 */
            matched: line.slice(range[0], range[1]),
            text: line.slice(windowStart, windowStart + WINDOW),
          })
        }
      }
      /* revision 让「批量替换」能确认文件在确认前没被外部改过；capped 让每文件 50 条上限
         如实回报，否则面板会声称结果完整。 */
      return { matches, skippedLarge: 0, skippedBinary: 0, real: actual, revision: revisionOf(buffer, info.mtimeMs), capped: matches.length >= 50 }
    }
    /* 并发只做磁盘 IO；计数、上限与入选顺序回到原序消费，避免完成先后改变搜索结果。 */
    const acceptResults = (rels, results) => {
      for (let index = 0; index < results.length; index += 1) {
        if (results[index] === null) {
          truncated = true
          break
        }
        if (files.length >= maxFiles || total >= maxMatches || scanned >= maxScanned || Date.now() - startedAt > timeBudget) {
          truncated = true
          break
        }
        const rel = rels[index]
        /* rg 预筛未命中的候选没读盘，不占 maxScanned 配额：否则大仓库按索引序扫满后，
           后面 rg 已命中的文件一个都读不到，搜索漏报。 */
        if (results[index].prefiltered !== true) scanned += 1
        skippedLarge += results[index].skippedLarge
        skippedBinary += results[index].skippedBinary
        if (!pathFilter(rel) || results[index].matches.length === 0) continue
        const room = maxMatches - total
        if (room <= 0) {
          truncated = true
          break
        }
        const matches = room < results[index].matches.length ? results[index].matches.slice(0, room) : results[index].matches
        if (results[index].capped === true || matches.length < results[index].matches.length) truncated = true
        files.push({ path: rel, matches, ...(typeof results[index].revision === 'string' && results[index].revision !== '' ? { revision: results[index].revision } : {}) })
        total += matches.length
        if (files.length >= maxFiles) {
          truncated = true
          break
        }
      }
    }
    /* Git 项目用 git ls-files 拿文件清单（快、尊重 .gitignore、包含未跟踪文件）；
       非 Git 项目才走目录遍历。 */
    const isGitRepo = await isGitProject(root, project)
    /* Git 项目先用 rg 预筛候选：命中文件才进入 JS 复核，未命中不再逐文件读盘。 */
    const rgMatched = isGitRepo
      ? await rgMatchedFiles(root, query, { caseSensitive, regex: useRegex }, Math.max(1000, timeBudget - (Date.now() - startedAt)))
      : null
    let candidates = null
    if (isGitRepo) {
      try {
        const { stdout } = await runCommand('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
          cwd: root,
          env: gitEnv(),
          maxBuffer: 64 * 1024 * 1024,
          timeout: 15000,
        })
        candidates = stdout.split('\0').filter((item) => item !== '')
        candidates.sort((a, b) => a.localeCompare(b))
      } catch {
        candidates = null
      }
    }
    const searchLimitReached = () => files.length >= maxFiles || total >= maxMatches || scanned >= maxScanned || Date.now() - startedAt > timeBudget
    if (candidates !== null) {
      /* 每批只并发读 8 个候选，批后立刻按原序消费并更新计数；限额触达后不再发起下一批读取 */
      const SEARCH_BATCH = 8
      for (let offset = 0; offset < candidates.length; offset += SEARCH_BATCH) {
        const batch = candidates.slice(offset, offset + SEARCH_BATCH)
        const results = await mapBounded(batch, 8, (rel) => (
          SEARCH_SKIP_EXT.has(searchExtensionOf(rel)) || (rgMatched !== null && !rgMatched.has(searchPathKey(rel)))
            ? { matches: [], skippedLarge: 0, skippedBinary: 0, real: '', revision: '', capped: false, prefiltered: true }
            : searchFile(rel)
        ))
        acceptResults(batch, results)
        if (truncated || searchLimitReached()) {
          truncated = true
          break
        }
      }
    } else {
      const queue = ['']
      let head = 0
      while (head < queue.length) {
        if (files.length >= maxFiles || total >= maxMatches || scanned >= maxScanned || Date.now() - startedAt > timeBudget) {
          truncated = true
          break
        }
        const dirRel = queue[head]
        head += 1
        let entries
        try {
          entries = await readdir(join(root, dirRel), { withFileTypes: true })
        } catch {
          continue
        }
        entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
        const batch = []
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (!searchDirExcluded(entry.name)) queue.push(dirRel === '' ? entry.name : `${dirRel}/${entry.name}`)
            continue
          }
          if (!entry.isFile() || searchDirExcluded(entry.name)) continue
          const rel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
          if (SEARCH_SKIP_EXT.has(searchExtensionOf(rel))) continue
          batch.push(rel)
        }
        const SEARCH_BATCH = 8
        for (let offset = 0; offset < batch.length; offset += SEARCH_BATCH) {
          const slice = batch.slice(offset, offset + SEARCH_BATCH)
          const results = await mapBounded(slice, 8, (rel) => searchFile(rel))
          acceptResults(slice, results)
          if (truncated || searchLimitReached()) {
            truncated = true
            break
          }
        }
        if (truncated) break
      }
    }
    files.sort((a, b) => a.path.localeCompare(b.path))
    return { query, files, total, truncated, scanned, skippedLarge, skippedBinary, viaGit: candidates !== null }
  })

  /** 全项目批量替换（左侧「搜索」面板的替换功能）。只写内容确实变化的文件。 */
  router.method('fs.replace', async (body) => {
    const project = env.projects.ensure(typeof body.root === 'string' ? body.root : '')
    const root = project.root
    const query = typeof body.query === 'string' ? body.query.slice(0, 200) : ''
    const replacement = typeof body.replacement === 'string' ? body.replacement : ''
    if (query === '') return { replacedFiles: [], replacedCount: 0, failed: [], scanned: 0, truncated: false, stale: false }
    const options = body.options !== null && typeof body.options === 'object' ? body.options : {}
    const caseSensitive = options.caseSensitive === true
    const useRegex = options.regex === true
    const preserveCase = options.preserveCase === true
    const clampInt = (value, fallback, min, max) => {
      const number = Number(value)
      if (!Number.isFinite(number)) return fallback
      return Math.min(Math.max(Math.trunc(number), min), max)
    }
    const maxReplacements = clampInt(body.maxReplacements, 5000, 1, 50000)
    const flags = caseSensitive ? 'g' : 'gi'
    let regex = null
    try {
      regex = buildSearchRegex(query, options) ?? new RegExp(escapeRegExp(query), flags)
    } catch (error) {
      throw new ApiError('bad-regex', `正则表达式无效：${error.message}`, 400)
    }
    if (useRegex && new RegExp(query, caseSensitive ? '' : 'i').test('')) {
      throw new ApiError('bad-regex', '正则表达式不能匹配空字符串', 400)
    }
    const fileSizeLimit = 2 * 1024 * 1024
    const pathFilter = buildPathFilter(options)
    /* 替换文本里的 $$ / $& / $N / ${N} 只在正则模式展开（与编辑器一致），字面模式原样写入。
       对原始模板单次扫描：$& 插入的匹配内容里即使含 $1 也不会被二次展开 */
    const expandReplacement = (matched, groups) => {
      let output = replacement
      if (useRegex) {
        output = output.replace(/\$(\$|&|\d{1,2}|\{\d{1,2}\})/g, (piece, token) => {
          if (token === '$') return '$'
          if (token === '&') return matched
          const index = Number(token.startsWith('{') ? token.slice(1, -1) : token)
          const group = groups[index - 1]
          return group === undefined ? piece : group
        })
      }
      if (preserveCase) output = applyPreserveCase(matched, output)
      return output
    }
    /* 用户在面板上「忽略」的匹配不能被替换，否则确认数量与实际改动不一致 */
    const dismissed = new Set(
      Array.isArray(body.dismissed)
        ? body.dismissed.filter((item) => typeof item === 'string' && item !== '').slice(0, 5000)
        : [],
    )
    /* 搜索结果路径来自 Git 索引：在大小写不敏感文件系统上其大小写可能与磁盘不同。
       把忽略键按真实路径再登记一次，否则「忽略」的匹配会被替换。 */
    const realRootForDismiss = await realpath(root).catch(() => root)
    for (const key of Array.from(dismissed)) {
      const match = /^(.*):(\d+):(\d+)$/.exec(key)
      if (match === null) continue
      try {
        const realPath = await realpath(resolve(root, match[1]))
        const canonical = relativePath(realRootForDismiss, realPath)
        if (canonical !== match[1]) dismissed.add(`${canonical}:${match[2]}:${match[3]}`)
      } catch { /* 路径已不存在：保留原键，由后续 stale 分支处理 */ }
    }

    /* 模式 A：只替换某一个匹配（搜索结果行上的替换按钮），用行/列定位。 */
    const target = body.target !== null && typeof body.target === 'object' ? body.target : null
    if (target !== null) {
      const rawPath = typeof target.path === 'string' ? target.path : ''
      /* 客户端搜索时看到的匹配原文；锁内重读后若该位置已不是这段文本，说明结果过期，
         不能按行/列盲替换，否则会改掉同位置上的另一处命中。 */
      const targetText = typeof target.text === 'string' ? target.text : null
      const targetLine = Number(target.line)
      const targetColumn = Number(target.column)
      if (rawPath === '' || !Number.isInteger(targetLine) || targetLine < 1 || !Number.isInteger(targetColumn) || targetColumn < 1) {
        throw badRequest('target.line / target.column is required')
      }
      let absolute
      try {
        absolute = await resolveProjectPath(root, rawPath)
      } catch {
        return { replacedFiles: [], replacedCount: 0, failed: [rawPath], scanned: 1, truncated: false, stale: true }
      }
      /* 读-改-写整个落在同一规范路径写锁内：等待期间文件可能被并发 write/replace 改过，必须锁内重读 */
      const single = await withPathLock(absolute, async () => {
        const info = await stat(absolute).catch(() => undefined)
        if (info === undefined || !info.isFile() || info.size > fileSizeLimit) {
          return { replacedFiles: [], replacedCount: 0, failed: [rawPath], scanned: 1, truncated: false, stale: true }
        }
        let buffer
        try {
          buffer = await readFile(absolute)
        } catch {
          return { replacedFiles: [], replacedCount: 0, failed: [rawPath], scanned: 1, truncated: false, stale: false }
        }
        /* 二进制与「不是 UTF-8」的文件一律不替换：按 utf8 解码再写回会把 GBK/UTF-16 原文改成乱码 */
        if (buffer.includes(0) || isUtf8(buffer) !== true) {
          return { replacedFiles: [], replacedCount: 0, failed: [rawPath], scanned: 1, truncated: false, stale: false }
        }
        const text = buffer.toString('utf8')
        const lineInfo = linesWithEol(text)[targetLine - 1]
        let found = null
        if (lineInfo !== undefined) {
          regex.lastIndex = 0
          let match
          while ((match = nextSearchMatch(regex, lineInfo.content)) !== null) {
            const column = match.index + 1
            if (column > targetColumn) break
            if (column !== targetColumn) continue
            const rel = relativePath(root, absolute)
            if (dismissed.has(`${rel}:${targetLine}:${column}`)) {
              return { replacedFiles: [], replacedCount: 0, failed: [], scanned: 1, truncated: false, stale: true }
            }
            found = { index: match.index, value: match[0], groups: match.slice(1) }
            break
          }
        }
        if (found === null || (targetText !== null && found.value !== targetText)) {
          return { replacedFiles: [], replacedCount: 0, failed: [], scanned: 1, truncated: false, stale: true }
        }
        const replacedValue = expandReplacement(found.value, found.groups)
        const updated = `${text.slice(0, lineInfo.start)}${lineInfo.content.slice(0, found.index)}${replacedValue}${lineInfo.content.slice(found.index + found.value.length)}${text.slice(lineInfo.contentEnd)}`
        try {
          await writeTextAtomic(root, absolute, updated)
        } catch {
          return { replacedFiles: [], replacedCount: 0, failed: [rawPath], scanned: 1, truncated: false, stale: false }
        }
        /* 与 fs.write / 批量替换同口径：经软链写入时同时登记真实目标，撤销回合才不会覆盖用户替换 */
        const files = [relativePath(root, absolute)]
        const real = await realpath(absolute).catch(() => undefined)
        if (real !== undefined && real !== absolute && withinRoot(root, real)) files.push(relativePath(root, real))
        return { replacedFiles: files, replacedCount: 1, failed: [], scanned: 1, truncated: false, stale: false }
      })
      /* 与批量分支同口径：单点替换也是用户亲自改文件，路径锁已释放后再登记，避免撤销覆盖 */
      await recordUserWrites(env, root, single.replacedFiles)
      return single
    }

    /* 模式 B：批量替换（全部替换 / 单个文件替换）。 */
    /* 确认框里的匹配来自搜索那一刻；文件在确认前后被外部工具改过，行列会漂移、甚至改到别的词。
       revisions 是搜索时按内容+ mtime 算的指纹，对不上就整文件跳过，宁可少改不可错改。 */
    const revisions = body.revisions !== null && typeof body.revisions === 'object' && !Array.isArray(body.revisions)
      ? { ...body.revisions } : null
    /* revisions 同样按真实大小写建键：Git 索引大小写与磁盘不一致时，批量分支会把路径
       归一成真实大小写，若指纹还挂在索引大小写上，stale 校验会被静默跳过。 */
    if (revisions !== null) {
      for (const [key, value] of Object.entries(revisions)) {
        if (typeof value !== 'string' || value === '') continue
        try {
          const canonical = relativePath(realRootForDismiss, await realpath(resolve(root, key)))
          if (canonical !== key) revisions[canonical] = value
        } catch { /* 路径已不存在：保留原键，由后续 stale 分支处理 */ }
      }
    }
    const pathsFilter = Array.isArray(body.paths)
      ? body.paths.filter((item) => typeof item === 'string' && item !== '').slice(0, 200)
      : null
    let candidates = []
    let listedTruncated = false
    if (pathsFilter !== null) {
      for (const raw of pathsFilter) {
        try {
          const absolute = await resolveProjectPath(root, raw)
          const rel = relativePath(root, absolute)
          if (pathFilter(rel)) candidates.push(rel)
        } catch {
          /* 路径非法/已删除：跳过 */
        }
      }
    } else {
      const listed = await listProjectCandidates(root, project, 20000)
      candidates = listed.files.filter((rel) => pathFilter(rel))
      /* 候选清单本身被截断时，匹配可能落在未扫描的文件里；不往下传就等于静默漏改。 */
      listedTruncated = listed.truncated === true
    }
    const replacedFiles = []
    const failed = []
    const staleFiles = []
    let replacedCount = 0
    let truncated = listedTruncated
    /* 搜索结果每文件只给 50 个匹配；超过这个数替换掉用户看不见的匹配，确认数就没意义了。 */
    const maxPerFile = 50
    for (const rel of candidates) {
      if (replacedCount >= maxReplacements) {
        truncated = true
        break
      }
      const absolute = join(root, rel)
      const actual = await resolveRealInside(root, absolute)
      if (actual === undefined) continue
      /* 批量分支与单点分支共用同一把按 realpath 建的写锁：读取、替换、写回必须整体原子，
         否则并发 write/replace 会在 await 间隙互相覆盖或绕过 revision 校验 */
      const outcome = await withPathLock(actual, async () => {
        const info = await stat(actual).catch(() => undefined)
        if (info === undefined || !info.isFile() || info.size > fileSizeLimit) return { kind: 'skip' }
        let buffer
        try {
          buffer = await readFile(actual)
        } catch {
          return { kind: 'failed' }
        }
        if (buffer.includes(0) || isUtf8(buffer) !== true) return { kind: 'skip' }
        if (revisions !== null && typeof revisions[rel] === 'string' && revisions[rel] !== '') {
          if (revisionOf(buffer, info.mtimeMs) !== revisions[rel]) return { kind: 'stale' }
        }
        const text = buffer.toString('utf8')
        const lines = linesWithEol(text)
        const parts = []
        let replacedInFile = 0
        let matchesSeen = 0
        let cappedInFile = false
        try {
          /* 按行替换并原样拼回分隔符：^/$ 与搜索一致；零宽候选由 nextSearchMatch 跳过 */
          for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
            const lineInfo = lines[lineIndex]
            regex.lastIndex = 0
            let lineLast = 0
            let match
            while ((match = nextSearchMatch(regex, lineInfo.content)) !== null) {
              /* 与 fs.search 同口径：按原始匹配数封顶，忽略项只跳过替换、仍占配额，
                 否则配额被腾出后会改到搜索结果第 50 个之后、用户没看见的匹配。 */
              if (matchesSeen >= maxPerFile) { cappedInFile = true; break }
              matchesSeen += 1
              const index = match.index
              if (dismissed.has(`${rel}:${lineIndex + 1}:${index + 1}`)) continue
              parts.push(lineInfo.content.slice(lineLast, index), expandReplacement(match[0], match.slice(1)))
              lineLast = index + match[0].length
              replacedInFile += 1
            }
            parts.push(lineInfo.content.slice(lineLast), lineInfo.eol)
          }
        } catch (error) {
          return { kind: 'failed' }
        }
        if (replacedInFile === 0) return { kind: 'skip' }
        if (replacedCount + replacedInFile > maxReplacements) return { kind: 'truncated' }
        const updated = parts.join('')
        if (updated === text) return { kind: 'skip' }
        try {
          await writeTextAtomic(root, absolute, updated)
          return { kind: 'replaced', count: replacedInFile, capped: cappedInFile, path: relativePath(root, actual) }
        } catch {
          return { kind: 'failed' }
        }
      })
      if (outcome.kind === 'truncated') {
        truncated = true
        break
      }
      if (outcome.kind === 'failed') failed.push(rel)
      if (outcome.kind === 'stale') staleFiles.push(rel)
      if (outcome.kind === 'replaced') {
        if (outcome.capped === true) truncated = true
        replacedFiles.push(outcome.path)
        replacedCount += outcome.count
        /* 每写成功一个立刻登记：整批结束再一次性登记，会和回合 finalize 竞态，已完成的 manifest 收不到 userPaths。 */
        await recordUserWrites(env, root, outcome.path)
      }
    }
    return { replacedFiles, replacedCount, failed, scanned: candidates.length, truncated, stale: staleFiles.length > 0 }
  })

  /**
   * ⌘P 快速打开的文件清单：只返回路径、不读内容。
   * 枚举规则复用搜索面板的 `listProjectCandidates`（Git 项目走 `git ls-files`，否则目录遍历），
   * 再按同一套二进制/依赖扩展名过滤；清单按项目根缓存 30 秒。
   */
  router.method('fs.files', async (body) => {
    const project = env.projects.ensure(typeof body.root === 'string' ? body.root : '')
    const root = project.root
    const cached = quickFilesCache.get(root)
    if (cached !== undefined && Date.now() - cached.at < QUICK_FILES_TTL) return cached.payload
    const candidates = await listProjectCandidates(root, project, QUICK_FILES_LIMIT, true)
    let truncated = candidates.truncated === true
    const files = []
    for (const rel of candidates.files) {
      /* 可预览的图片/PDF 保留：1.9.0 起它们能在编辑器里打开，⌘P 搜不到就成了两套行为 */
      const ext = searchExtensionOf(rel)
      if (SEARCH_SKIP_EXT.has(ext) && !SEARCH_KEEP_EXT.has(ext)) continue
      if (files.length >= QUICK_FILES_LIMIT) {
        truncated = true
        break
      }
      files.push(rel)
    }
    files.sort((left, right) => left.localeCompare(right))
    const payload = { root, files, total: files.length, truncated, viaGit: candidates.viaGit === true }
    if (quickFilesCache.size >= 8 && !quickFilesCache.has(root)) {
      const oldest = quickFilesCache.keys().next()
      if (oldest.done !== true) quickFilesCache.delete(oldest.value)
    }
    quickFilesCache.set(root, { at: Date.now(), payload })
    return payload
  })

  router.method('fs.matchFiles', async (body) => {
    const root = await projectOf(env, body)
    const wanted = Array.isArray(body.files)
      ? body.files.filter((file) => file !== null && typeof file === 'object'
        && typeof file.name === 'string' && file.name !== ''
        && Number.isFinite(file.size) && typeof file.sha256 === 'string' && file.sha256 !== '')
      : []
    if (wanted.length === 0) return { matches: [] }
    const EXCLUDED = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'vendor', 'target', '.venv', 'venv', '__pycache__', '.idea', '.cache'])
    const byName = new Map()
    const stack = ['']
    let scanned = 0
    while (stack.length > 0 && scanned < 40000) {
      const dirRel = stack.pop()
      let entries
      try {
        entries = await readdir(join(root, dirRel), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const childRel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
        if (entry.isDirectory()) {
          if (!EXCLUDED.has(entry.name)) stack.push(childRel)
          continue
        }
        if (!entry.isFile()) continue
        scanned += 1
        const list = byName.get(entry.name) ?? []
        /* 不再按同名候选截断 200：目标文件排在同名候选之后时会被判「项目里没有」，
           客户端据此引导重复上传。哈希前会先按 size 过滤，成本可控。 */
        list.push(childRel)
        byName.set(entry.name, list)
      }
    }
    const hashFile = (absolute) => new Promise((resolve) => {
      try {
        const hash = createHash('sha256')
        const stream = createReadStream(absolute)
        stream.on('data', (chunk) => hash.update(chunk))
        stream.on('error', () => resolve(''))
        stream.on('end', () => resolve(hash.digest('hex')))
      } catch {
        resolve('')
      }
    })
    const matches = []
    for (const want of wanted) {
      let hit = null
      for (const rel of byName.get(want.name) ?? []) {
        const absolute = join(root, rel)
        const info = await stat(absolute).catch(() => undefined)
        if (info === undefined || !info.isFile() || info.size !== want.size) continue
        const digest = await hashFile(absolute)
        if (digest === want.sha256) {
          hit = rel
          break
        }
      }
      matches.push({ name: want.name, path: hit })
    }
    return { matches }
  })

  /** 上传文件到项目目录（系统剪贴板粘贴 / 从 Finder 拖入资源管理器）。 */
  router.method('fs.upload', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    const dirRel = typeof body.dir === 'string' ? body.dir : ''
    const dir = await resolveProjectPath(root, dirRel)
    const dirInfo = await stat(dir).catch(() => undefined)
    if (dirInfo === undefined || !dirInfo.isDirectory()) throw new ApiError('not-dir', '目标不是目录', 400)
    if (!Array.isArray(body.files) || body.files.length === 0) throw badRequest('files is required')
    const written = []
    const failed = []
    /* 先整体预检（40MB/文件：base64 后约 53MB，连同 JSON 外壳仍能塞进 64MB 请求体，
       旧的 300MB 声明在 8MB 默认 body 上限下必然 413），再逐文件写：
       单个文件失败只记 failed，不中断整批，已落盘的副本仍随 written 返回。 */
    const prepared = []
    for (const file of body.files) {
      if (file === null || typeof file !== 'object') continue
      const rawName = typeof file.name === 'string' ? file.name : ''
      const safeBase = safeUploadName(rawName)
      const data = Buffer.from(typeof file.data === 'string' ? file.data : '', 'base64')
      if (data.length > 40 * 1024 * 1024) {
        failed.push({ name: safeBase, error: `文件过大（单个文件上限 40MB）：${safeBase}` })
        continue
      }
      prepared.push({ safeBase, data })
    }
    for (const { safeBase, data } of prepared) {
      /* 先整块写进同目录临时文件，再 link 到最终名：link 原子且不覆盖已存在的目标。
         直接 wx 写最终名时，磁盘满/中断会留下「文件名正常但内容截断」的半截文件，
         它不在 written 里却立刻出现在资源树里，用户会当成拷贝成功。 */
      const temp = join(dir, `.${randomUUID()}.upload.tmp`)
      try {
        try {
          await writeFile(temp, data, { flag: 'wx', mode: 0o666 })
        } catch (error) {
          throw new ApiError('upload-failed', `写入失败：${String(error instanceof Error ? error.message : error).slice(0, 200)}`, 409)
        }
        let target = join(dir, safeBase)
        let suffix = 1
        for (;;) {
          try {
            await withPathLock(target, () => link(temp, target))
            break
          } catch (error) {
            if (error !== null && typeof error === 'object' && error.code === 'EEXIST') {
              if (suffix >= 500) throw new ApiError('upload-name-failed', '无法生成目标文件名', 409)
              const dot = safeBase.lastIndexOf('.')
              const stem = dot > 0 ? safeBase.slice(0, dot) : safeBase
              const ext = dot > 0 ? safeBase.slice(dot) : ''
              target = join(dir, `${stem} 副本${suffix > 1 ? ` ${suffix}` : ''}${ext}`)
              suffix += 1
              continue
            }
            /* 文件系统不支持硬链接（少数网络盘/FUSE）：退回到「锁内判空 + rename」，
               仍有原子替换但不保证判空与落位之间不被外部进程抢占。 */
            if (error !== null && typeof error === 'object' && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(error.code)) {
              await withPathLock(target, async () => {
                const existing = await lstat(target).catch(() => undefined)
                if (existing !== undefined) throw new ApiError('upload-name-race', '目标同名文件刚刚出现，请重试', 409)
                await rename(temp, target)
              })
              break
            }
            throw new ApiError('upload-failed', `写入失败：${String(error instanceof Error ? error.message : error).slice(0, 200)}`, 409)
          }
        }
        const writtenPath = relativePath(root, target)
        written.push({ path: writtenPath, size: data.length })
        /* 逐个落盘即逐个登记，缩小 finalize 竞态窗口。 */
        await recordUserWrites(env, root, writtenPath)
      } catch (error) {
        failed.push({ name: safeBase, error: String(error instanceof Error ? error.message : error).slice(0, 200) })
      } finally {
        await rm(temp, { force: true }).catch(() => undefined)
      }
    }
    return { written, failed }
  })

  /** 删除：移入系统回收站（资源管理器删除与 Git 还原未跟踪文件共用）。 */
  router.method('fs.trash', async (body) => {
    const root = await projectOf(env, body)
    dropQuickFiles(root)
    const absolute = await resolveProjectPath(root, body.path)
    if (absolute === root) throw new ApiError('refuse', '不能删除项目根目录', 400)
    const trashed = await withPathLock(absolute, async () => {
      const info = await lstat(absolute)
      await moveToTrash(absolute)
      return { path: relativePath(root, absolute), kind: info.isDirectory() ? 'dir' : 'file' }
    })
    await recordUserWrites(env, root, trashed.path)
    return trashed
  })

  /** 在系统文件管理器里显示（macOS Finder / Windows 资源管理器 / Linux 文件管理器）。 */
  router.method('fs.reveal', async (body) => {
    const root = await projectOf(env, body)
    const absolute = await resolveProjectPath(root, typeof body.path === 'string' ? body.path : '')
    const info = await stat(absolute)
    const target = info.isDirectory() ? absolute : dirname(absolute)
    try {
      if (process.platform === 'darwin') {
        await runCommand('open', [target], { timeout: 10_000 })
      } else if (process.platform === 'win32') {
        await runCommand('explorer.exe', [target], { timeout: 10_000 }).catch(() => undefined)
      } else {
        await runCommand('xdg-open', [target], { timeout: 10_000 })
      }
    } catch (error) {
      throw new ApiError('reveal-failed', `无法打开文件管理器：${error instanceof Error ? error.message : String(error)}`, 500)
    }
    return { ok: true }
  })

  router.method('fs.stat', async (body) => {
    const root = await projectOf(env, body)
    const absolute = await resolveProjectPath(root, body.path)
    const info = await stat(absolute)
    return { kind: info.isDirectory() ? 'dir' : 'file', size: info.size, mtimeMs: info.mtimeMs }
  })

  /** 存放未保存草稿（仅当前项目内路径；客户端负责节流与清理）。 */
  router.method('fs.draftSave', async (body) => {
    const root = await projectOf(env, body)
    const path = draftPathOf(root, body.path)
    if (path === null) throw new ApiError('path-invalid', '草稿路径非法', 400)
    if (typeof body.content !== 'string') throw badRequest('content must be a string')
    if (Buffer.byteLength(body.content, 'utf8') > DRAFT_MAX_BYTES) return { ok: false, skipped: 'too-large' }
    await writeDraftRecord(draftRecordPath(env, root, path), {
      version: 1,
      root,
      path,
      content: body.content,
      revision: typeof body.revision === 'string' && body.revision !== '' ? body.revision : null,
      savedAt: Date.now(),
    })
    return { ok: true }
  })

  router.method('fs.draftList', async (body) => {
    const root = await projectOf(env, body)
    let names = []
    try {
      names = await readdir(draftDirectory(env))
    } catch {
      return { drafts: [] }
    }
    const drafts = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = await readDraftRecord(join(draftDirectory(env), name))
      if (record === null || record.root !== root) continue
      drafts.push({
        path: record.path,
        revision: typeof record.revision === 'string' ? record.revision : null,
        savedAt: Number.isFinite(record.savedAt) ? record.savedAt : 0,
        size: Buffer.byteLength(record.content, 'utf8'),
      })
    }
    drafts.sort((a, b) => b.savedAt - a.savedAt)
    return { drafts }
  })

  router.method('fs.draftRead', async (body) => {
    const root = await projectOf(env, body)
    const path = draftPathOf(root, body.path)
    if (path === null) throw new ApiError('path-invalid', '草稿路径非法', 400)
    const record = await readDraftRecord(draftRecordPath(env, root, path))
    if (record === null || record.root !== root || record.path !== path) return { draft: null }
    return { draft: record }
  })

  router.method('fs.draftRemove', async (body) => {
    const root = await projectOf(env, body)
    const path = draftPathOf(root, body.path)
    if (path === null) throw new ApiError('path-invalid', '草稿路径非法', 400)
    await rm(draftRecordPath(env, root, path), { force: true })
    return { ok: true }
  })

  /** 供 Host 内部使用（例如 git 忽略列表），导出以便其他模块复用。 */
  router.fs = { resolveProjectPath, languageOf, relativePath }
}
