/**
 * 轻量代码辅助：快速修复（code action）与代码折叠区间。
 *
 * 为什么自研：intelephense 的 codeActionProvider / foldingRangeProvider 都在付费墙后
 * （免费档返回 false），Monaco 对 PHP 既没有 code action 也没有语法折叠。这里只做真实项目里
 * 最常咬人的三类修复（未使用的 use、缺失的 use、new 表达式缺括号）和按大括号 / 内嵌块算折叠。
 */
import { open, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { ApiError, missingArgument } from './context.js'
import { detectPhpVersion } from './format.js'
import { mapBounded } from './fs.js'
import { MARKUP_LANGUAGES, segmentsOf } from './segments.js'

const EXCLUDED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', 'vendor', 'target', '.venv', 'venv',
  '__pycache__', '.idea', '.cache', '.turbo', '.nuxt', '.output', 'coverage', '.gradle', 'DerivedData',
])
const MAX_SCANNED_FILES = 4000
const CLASS_INDEX_TEXT_LIMIT = 4000
const CLASS_INDEX_PREFIX_BYTES = 16 * 1024
const CLASS_INDEX_TTL = 60000

/* ── 项目类索引：类名 → { fqcn, namespace } ──
   只读一遍全部 .php 文件头（不解析 body），按 root 缓存 60 秒。PSR-4 只能从「前缀 + 类名」
   推出路径，无法反查 `App\Http\Controller\Apiapp\X` 这种多级命名空间，所以直接扫。 */
const CLASS_INDEX = new Map()

async function walkPhpFiles(root) {
  const out = []
  const queue = ['']
  let head = 0
  while (head < queue.length && out.length < MAX_SCANNED_FILES) {
    const dir = queue[head]
    head += 1
    let entries
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name) && !entry.name.startsWith('.')) queue.push(rel)
        continue
      }
      if (entry.isFile() && entry.name.endsWith('.php')) out.push(rel)
    }
  }
  return out
}

async function classIndex(root) {
  const cached = CLASS_INDEX.get(root)
  if (cached !== undefined && Date.now() - cached.at < CLASS_INDEX_TTL) return cached.map
  const map = new Map()
  const rels = await walkPhpFiles(root)
  /* 文件头读取可并发；解析仍按 walkPhpFiles 顺序做，保持 first-win 与串行版完全一致。 */
  const texts = await mapBounded(rels, 8, async (rel) => {
    try {
      const handle = await open(join(root, rel), 'r')
      try {
        const buffer = Buffer.alloc(CLASS_INDEX_PREFIX_BYTES)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
        }
        /* 类声明都在文件靠前的位置，只读固定前缀，避免大文件拖慢索引；
           16 KiB 足以覆盖 UTF-8 下 4000 个 UTF-16 code units，再保留原 slice 截断语义。 */
        return buffer.toString('utf8', 0, offset).slice(0, CLASS_INDEX_TEXT_LIMIT)
      } finally {
        await handle.close()
      }
    } catch {
      return ''
    }
  })
  rels.forEach((rel, index) => {
    const text = texts[index]
    /* 先掩码注释/字符串/HTML，否则 `// class OldHandler` 或 'class Foo' 会被当成真声明，
       生成的「导入 X」quickfix 点一下就插错 use。掩码等长，偏移语义不变。 */
    const masked = maskNonCode(text)
    const namespace = /\bnamespace\s+([A-Za-z_][\w\\]*)\s*[;{]/.exec(masked)?.[1] ?? ''
    const re = /\b(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/g
    let match
    while ((match = re.exec(masked)) !== null) {
      const name = match[1]
      if (map.has(name)) continue
      map.set(name, { fqcn: namespace === '' ? name : `${namespace}\\${name}`, namespace, path: rel })
    }
  })
  CLASS_INDEX.set(root, { at: Date.now(), map })
  return map
}

/* ── 文本工具 ── */

function lineStartsOf(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

function lineOfOffset(starts, offset) {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (starts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return low
}

function editOf(content, startOffset, endOffset, text) {
  const starts = lineStartsOf(content)
  const startLine = lineOfOffset(starts, startOffset)
  const endLine = lineOfOffset(starts, endOffset)
  return {
    line: startLine + 1,
    startColumn: startOffset - starts[startLine] + 1,
    endLineNumber: endLine + 1,
    endColumn: endOffset - starts[endLine] + 1,
    text,
  }
}

/** 逐行扫描，标出注释行/块注释行 —— use 语句的判定要排除它们。 */
function commentedLines(text) {
  const flags = []
  let inBlock = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (inBlock) {
      flags.push(true)
      if (trimmed.includes('*/')) inBlock = false
      continue
    }
    if (trimmed.startsWith('/*')) {
      flags.push(true)
      if (!trimmed.includes('*/')) inBlock = true
      continue
    }
    flags.push(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#'))
  }
  return flags
}

/** 当前 PHP 模式区间（只含 PHP 段，不含 HTML/内嵌 JS/CSS）。没有开标签的代码片段按整段 PHP 处理。 */
function phpRangesOf(content) {
  const ranges = segmentsOf(content, 'php')
    .filter((segment) => segment.kind === 'php')
    .map((segment) => [segment.start, segment.end])
  if (ranges.length === 0 && !content.includes('<?')) return [[0, content.length]]
  return ranges
}

/**
 * 找出所有 `class` / `trait` / `interface` / `enum` 的 **类体范围**（字符区间）。
 *
 * 用途：区分「文件顶层的 import」与「类体里的 trait use」。两者写法都是 `use X;`，
 * 但类体里的那个是在组合 trait —— 删掉它会让类的行为直接消失（实测 `class C { use SomeTrait; }`
 * 被误判成未使用 import，一键应用后类体变空）。匿名类也必须识别。
 */
function classBodyRanges(text) {
  const code = maskNonCode(text)
  const ranges = []
  const re = /\b(?:class|trait|interface|enum)\b/gi
  let match
  while ((match = re.exec(code)) !== null) {
    const prefix = code.slice(Math.max(0, match.index - 16), match.index).trimEnd()
    /* `Foo::class` 是类名常量，`$o->class` 是属性访问，都不是类声明 */
    if (prefix.endsWith('::') || prefix.endsWith('->') || prefix.endsWith('$')) continue
    /* 从声明关键字往后找第一个 `{`；匿名类的构造参数也在这里被跳过 */
    let cursor = match.index + match[0].length
    let open = -1
    while (cursor < code.length) {
      const ch = code[cursor]
      if (ch === '{') {
        open = cursor
        break
      }
      if (ch === ';' || ch === '}') break
      cursor += 1
    }
    if (open === -1) continue
    const close = matchingBrace(code, open)
    ranges.push([open, close === -1 ? code.length : close])
  }
  return ranges
}

/** 从引号位置跳到 PHP 字符串结束。合法 PHP 单/双引号字符串可以跨行。 */
function skipPhpString(text, index, limit) {
  const quote = text[index]
  let cursor = index + 1
  while (cursor < limit) {
    const ch = text[cursor]
    if (ch === '\\') {
      cursor += 2
      continue
    }
    if (ch === quote) return cursor + 1
    cursor += 1
  }
  return limit
}

/** 从 `<<<` 跳到 heredoc/nowdoc 的结束标识之后；不是 heredoc 起始返回 -1。 */
function skipHeredoc(text, index, limit) {
  const head = /^<<<[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))[ \t]*\r?\n/.exec(
    text.slice(index, Math.min(limit, index + 256)),
  )
  if (head === null) return -1
  const label = head[1] ?? head[2] ?? head[3]
  const bodyStart = index + head[0].length
  const close = new RegExp(`\\n[ \\t]*${label}(?![A-Za-z0-9_])`, 'g')
  close.lastIndex = bodyStart - 1
  const match = close.exec(text.slice(0, limit))
  return match === null ? limit : match.index + match[0].length
}

/** 在掩码代码上从 `{` 位置找配对 `}`。字符串/注释已被 blank，不会干扰配对。找不到返回 -1。 */
function matchingBrace(code, openIndex) {
  let depth = 0
  let cursor = openIndex
  while (cursor < code.length) {
    const ch = code[cursor]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return cursor
    }
    cursor += 1
  }
  return -1
}

/**
 * 解析 use 语句：行号、起始偏移、别名、完全限定名。
 *
 * 只收**文件级 import**：落在 class/trait/interface/enum 体里的 `use X;` 是 trait 组合，
 * 不是 import，绝不能作为「未使用」的候选。
 */
function skipPhpSpaces(code, index) {
  let cursor = index
  while (cursor < code.length && /\s/.test(code[cursor])) cursor += 1
  return cursor
}

/** 解析从 `use` 之后开始的单条 import 语句，返回全部别名项与分号后的偏移。 */
function parseUseStatementAt(code, from) {
  let cursor = skipPhpSpaces(code, from)
  const isKeyword = (word) => code.startsWith(word, cursor) && !/[\w\\]/.test(code[cursor + word.length] ?? '')
  let kind = 'class'
  if (isKeyword('function')) {
    kind = 'function'
    cursor = skipPhpSpaces(code, cursor + 'function'.length)
  } else if (isKeyword('const')) {
    kind = 'const'
    cursor = skipPhpSpaces(code, cursor + 'const'.length)
  }
  const readName = () => {
    const start = cursor
    if (code[cursor] === '\\') cursor += 1
    const nameStart = cursor
    while (cursor < code.length && /[A-Za-z0-9_\\]/.test(code[cursor])) cursor += 1
    if (cursor === nameStart) return null
    return code.slice(start, cursor)
  }
  const readAlias = () => {
    if (!isKeyword('as')) return undefined
    cursor = skipPhpSpaces(code, cursor + 2)
    const alias = readName()
    return alias === null ? null : alias.replace(/^\\/, '')
  }
  const items = []
  while (cursor < code.length) {
    cursor = skipPhpSpaces(code, cursor)
    let itemKind = kind
    if (isKeyword('function')) {
      itemKind = 'function'
      cursor = skipPhpSpaces(code, cursor + 'function'.length)
    } else if (isKeyword('const')) {
      itemKind = 'const'
      cursor = skipPhpSpaces(code, cursor + 'const'.length)
    }
    const name = readName()
    if (name === null) return null
    cursor = skipPhpSpaces(code, cursor)
    if (code[cursor] === '{' && name.endsWith('\\')) {
      cursor += 1
      for (;;) {
        cursor = skipPhpSpaces(code, cursor)
        if (code[cursor] === '}') {
          cursor += 1
          break
        }
        let groupKind = itemKind
        if (isKeyword('function')) {
          groupKind = 'function'
          cursor = skipPhpSpaces(code, cursor + 'function'.length)
        } else if (isKeyword('const')) {
          groupKind = 'const'
          cursor = skipPhpSpaces(code, cursor + 'const'.length)
        }
        const part = readName()
        if (part === null) return null
        cursor = skipPhpSpaces(code, cursor)
        const alias = readAlias()
        if (alias === null) return null
        items.push({ name: `${name}${part}`, alias, kind: groupKind })
        cursor = skipPhpSpaces(code, cursor)
        if (code[cursor] === ',') {
          cursor += 1
          continue
        }
        if (code[cursor] === '}') {
          cursor += 1
          break
        }
        return null
      }
      cursor = skipPhpSpaces(code, cursor)
      if (code[cursor] !== ';') return null
      const end = cursor + 1
      return { items, end }
    }
    const alias = readAlias()
    if (alias === null) return null
    items.push({ name, alias, kind: itemKind })
    cursor = skipPhpSpaces(code, cursor)
    if (code[cursor] === ',') {
      cursor += 1
      continue
    }
    if (code[cursor] === ';') return { items, end: cursor + 1 }
    return null
  }
  return null
}

function parseUseStatements(text) {
  const code = maskNonCode(text)
  const starts = lineStartsOf(text)
  const bodies = classBodyRanges(text)
  const out = []
  const re = /(?<![\w$\\])use[ \t]+/g
  let match
  while ((match = re.exec(code)) !== null) {
    const statementStart = match.index
    if (bodies.some(([open, close]) => statementStart > open && statementStart < close)) continue
    const statement = parseUseStatementAt(code, match.index + match[0].length)
    if (statement === null) continue
    re.lastIndex = statement.end
    const lineIndex = lineOfOffset(starts, statementStart)
    const lineStart = starts[lineIndex]
    /* 独占一行的 use 连缩进一起删；`<?php use X;` 这种行只删语句本身 */
    const startOffset = text.slice(lineStart, statementStart).trim() === '' ? lineStart : statementStart
    for (const item of statement.items) {
      const segments = item.name.replace(/^\\/, '').split('\\').filter((part) => part !== '')
      if (segments.length === 0) continue
      out.push({
        fqcn: item.name.replace(/^\\/, ''),
        alias: item.alias !== undefined ? item.alias : segments[segments.length - 1],
        kind: item.kind,
        line: lineIndex + 1,
        startOffset,
        endOffset: statement.end,
      })
    }
  }
  return out
}

function wordAt(content, line, column) {
  /* 缺参数时 Number(undefined)=NaN，starts[NaN] 取到 undefined，slice(undefined,…) 会退成
     文件首个词，据此生成「导入 X」的错误快速修复。 */
  if (!Number.isInteger(line) || !Number.isInteger(column)) return ''
  const starts = lineStartsOf(content)
  if (line < 1 || line > starts.length) return ''
  const lineStart = starts[line - 1]
  const lineEnd = line < starts.length ? starts[line] - 1 : content.length
  const lineText = content.slice(lineStart, lineEnd)
  let index = Math.min(Math.max(column - 1, 0), lineText.length)
  const isWord = (ch) => /[A-Za-z0-9_\\]/.test(ch)
  let start = index
  let end = index
  while (start > 0 && isWord(lineText[start - 1])) start -= 1
  while (end < lineText.length && isWord(lineText[end])) end += 1
  return lineText.slice(start, end).replace(/^\\/, '')
}

/* ── 三类快速修复 ── */

/** 只抹掉 PHP 段内代码后的行尾 `//`/`#` 注释；保留字符串、块注释/注解与整行注释作为使用证据。 */
function maskInlineComments(content) {
  const chars = content.split('')
  const blank = (from, to) => {
    for (let index = from; index < to && index < chars.length; index += 1) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' '
    }
  }
  for (const [from, to] of phpRangesOf(content)) {
    let index = from
    while (index < to) {
      const ch = content[index]
      const next = content[index + 1]
      if (ch === '"' || ch === "'") {
        index = skipPhpString(content, index, to)
        continue
      }
      if (ch === '<' && content.startsWith('<<<', index)) {
        const stop = skipHeredoc(content, index, to)
        if (stop !== -1) {
          index = stop
          continue
        }
      }
      if (ch === '/' && next === '*') {
        const end = content.indexOf('*/', index + 2)
        index = end === -1 || end + 2 > to ? to : end + 2
        continue
      }
      if ((ch === '/' && next === '/') || (ch === '#' && next !== '[')) {
        const lineStart = content.lastIndexOf('\n', index - 1) + 1
        const before = content.slice(lineStart, index)
        const end = content.indexOf('\n', index + (ch === '/' ? 2 : 1))
        const stop = end === -1 || end > to ? to : end
        if (before.trim() !== '') blank(index, stop)
        index = stop
        continue
      }
      index += 1
    }
  }
  return chars.join('')
}

function unusedUseStatements(content) {
  const statements = parseUseStatements(content)
  if (statements.length === 0) return []
  const evidence = maskInlineComments(content).split('')
  for (const statement of statements) {
    for (let index = statement.startOffset; index < statement.endOffset; index += 1) {
      if (evidence[index] !== '\n' && evidence[index] !== '\r') evidence[index] = ' '
    }
  }
  const usage = evidence.join('')
  const groups = new Map()
  for (const statement of statements) {
    const alias = statement.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const flags = statement.kind === 'const' ? '' : 'i'
    const used = new RegExp(`(?<![\\w\\\\])${alias}(?![\\w])`, flags).test(usage)
    const key = `${statement.startOffset}:${statement.endOffset}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { statement, count: 0, unused: 0 }
      groups.set(key, group)
    }
    group.count += 1
    if (!used) group.unused += 1
  }
  const unused = []
  for (const group of groups.values()) {
    if (group.unused > 0 && group.unused === group.count) unused.push(group.statement)
  }
  return unused
}

/**
 * 未使用的 use 一次性给出**一个**操作（不是一个 use 一个操作）。
 *
 * 为什么合并：一个真实文件里常有十几个未使用的 use，逐个点要连点十几次，
 * 而且删到一半时行号已经变了，后面的操作容易错位。合并成一个操作由 Monaco
 * 一次性应用（多个 textEdit 内部按位置从后往前改），既快又不会串行错位。
 */
function removeUnusedUseActions(content) {
  const unused = unusedUseStatements(content)
  if (unused.length === 0) return []
  /* 同一行可能同时有多个（极少见），按起始位置倒序删，避免前面的编辑影响后面的位置 */
  const ordered = [...unused].sort((left, right) => right.startOffset - left.startOffset)
  const names = unused.map((item) => item.alias)
  const title = unused.length === 1
    ? `删除未使用的 use：${names[0]}`
    : `删除 ${unused.length} 个未使用的 use：${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}`
  return [
    {
      id: 'remove-unused-use',
      title,
      kind: 'quickfix',
      /* detail 让用户在灯泡菜单里一眼看到完整清单，不必先应用再后悔 */
      detail: names.join(', '),
      edits: ordered.map((item) => editOf(content, item.startOffset, item.endOffset, '')),
    },
  ]
}

async function addMissingUseActions(body, content) {
  const word = wordAt(content, Number(body?.line), Number(body?.column))
  if (word === '' || !/^[A-Z][A-Za-z0-9_]*$/.test(word)) return []
  const project = body.__project
  const imported = parseUseStatements(content).some((item) => item.kind === 'class' && item.alias.toLowerCase() === word.toLowerCase())
  if (imported) return []
  const index = await classIndex(project.root)
  const found = index.get(word)
  if (found === undefined) return []
  /* 同命名空间不需要 use（只在 PHP 代码里找 namespace，字符串/注释不算） */
  const code = maskNonCode(content)
  const namespaceMatch = /\bnamespace\s+([A-Za-z_][\w\\]*)\s*[;{]/.exec(code)
  const namespace = namespaceMatch?.[1] ?? ''
  if (found.namespace === namespace) return []
  const starts = lineStartsOf(content)
  const uses = parseUseStatements(content)
  const lineEnd = (lineIndex) => lineIndex + 1 < starts.length ? starts[lineIndex + 1] - 1 : content.length
  const phpRanges = phpRangesOf(content)
  const inPhp = (offset) => phpRanges.some(([from, to]) => from <= offset && (offset < to || (offset === content.length && offset === to)))
  const candidates = []
  /* 分组 use（`use Vendor\{A, B};`）的每行别名都记在同一行，最后一个 use 的
     endOffset 才是整条语句结束处；按 line 插会插进分组内部，语法直接坏掉。 */
  if (uses.length > 0) candidates.push(Math.max(0, lineOfOffset(starts, uses[uses.length - 1].endOffset - 1)))
  if (namespaceMatch !== null) candidates.push(lineOfOffset(starts, namespaceMatch.index + namespaceMatch[0].length - 1))
  /* `declare(strict_types=1);` 必须是文件里的第一条语句：没有 namespace 时若把 use
     插在 `<?php` 之后，就会落在 declare 前面，PHP 直接报 strict_types 位置错误。 */
  const declareMatch = /\bdeclare\s*\(\s*strict_types\s*=\s*1\s*\)\s*;/.exec(code)
  if (declareMatch !== null) candidates.push(lineOfOffset(starts, declareMatch.index + declareMatch[0].length - 1))
  if (phpRanges.length > 0) candidates.push(lineOfOffset(starts, phpRanges[0][0]))
  const lineIndex = candidates.find((value) => inPhp(lineEnd(value)))
  if (lineIndex === undefined) return []
  const insertAfter = lineIndex + 1
  return [{
    id: 'add-missing-use',
    title: `导入 ${found.fqcn}`,
    kind: 'quickfix',
    detail: found.path,
    /* insertAtLineEnd 让客户端把插入点算在行尾：这里不填列号，避免 Infinity 被 JSON 序列化成 null */
    edits: [{ line: insertAfter, endLineNumber: insertAfter, text: `\nuse ${found.fqcn};`, insertAtLineEnd: true }],
  }]
}

/**
 * 只保留 PHP 模式内的可执行代码，其余字符替换成空格（换行保留，长度不变）。
 *
 * 用途：拿正则扫代码时先扫掩码，命中的 offset 再回原文切片。裸正则会命中
 * `"call new Foo()->bar()"`、`// new Foo()->bar()`、heredoc/nowdoc 里的假表达式，
 * 把 quickfix 提供到字符串/注释上，用户一点就改坏内容。HTML 模板部分不算 PHP 代码。
 */
export function maskNonCode(content) {
  /* split('') 而不是 [...content]：必须按 UTF-16 码元切开，才能和原文偏移一一对应
     （展开运算符按码点切，emoji 等代理对会让掩码与原文错位）。 */
  const chars = content.split('')
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' '
  }
  for (const [from, to] of phpRangesOf(content)) {
    let index = from
    while (index < to) {
      const ch = content[index]
      const next = content[index + 1]
      if (ch === '/' && next === '/') {
        const end = content.indexOf('\n', index + 2)
        index = end === -1 || end > to ? to : end
        continue
      }
      /* `#[...]` 是 PHP 8 属性，不是行注释 */
      if (ch === '#' && next !== '[') {
        const end = content.indexOf('\n', index + 1)
        index = end === -1 || end > to ? to : end
        continue
      }
      if (ch === '/' && next === '*') {
        const end = content.indexOf('*/', index + 2)
        index = end === -1 || end + 2 > to ? to : end + 2
        continue
      }
      if (ch === '"' || ch === "'") {
        index = skipPhpString(content, index, to)
        continue
      }
      if (ch === '<' && content.startsWith('<<<', index)) {
        const stop = skipHeredoc(content, index, to)
        if (stop !== -1) {
          index = stop
          continue
        }
      }
      chars[index] = ch
      index += 1
    }
  }
  return chars.join('')
}

function wrapNewParensActions(absolute, content, root) {
  const version = detectPhpVersion(absolute, root)
  const major = Number(version.split('.')[0])
  const minor = Number(version.split('.')[1])
  /* 8.4 起 `new X()->m()` 合法，更低版本必须写成 `(new X())->m()` */
  if (major > 8 || (major === 8 && minor >= 4)) return []
  const actions = []
  /* 先扫掩码：字符串与注释里的 `new Foo()->bar()` 不是可执行表达式，给出 quickfix
     等于引导用户改坏内容（实测字符串和行注释都会命中）。offset 与原文一一对应。 */
  const code = maskNonCode(content)
  const re = /(?<!\()\bnew\s+([A-Za-z_\\][\w\\]*)\s*(\([^()]*\))?\s*->/g
  let match
  while ((match = re.exec(code)) !== null) {
    /* 掩码与原文等长同偏移，命中位置在原文里就是真实表达式 */
    const head = content.slice(match.index, match.index + match[0].length)
    const callable = head.replace(/\s*->$/, '')
    /* 已经有括号包住就不重复包（前面是 `(` 的情况已被负向前瞻挡掉） */
    const start = match.index
    const end = match.index + callable.length
    actions.push({
      id: 'wrap-new-parens',
      title: `给 new 表达式加括号：(${callable.trim()})`,
      kind: 'quickfix',
      edits: [editOf(content, start, end, `(${callable.trim()})`)],
    })
    if (actions.length >= 20) break
  }
  return actions
}

/**
 * @returns {Promise<{actions: Array<{id: string, title: string, kind: string, edits: object[]}>}>}
 */
export async function actions(body, env) {
  if (typeof body?.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  if (typeof body?.path !== 'string' || body.path === '') throw missingArgument('path')
  const absolute = resolve(project.root, body.path)
  const rel = relative(project.root, absolute)
  if (rel !== '' && (isAbsolute(rel) || rel.startsWith(`..${sep}`) || rel === '..')) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const content = typeof body?.content === 'string' ? body.content : ''
  const language = typeof body?.language === 'string' ? body.language : ''
  if (!['php', 'phtml', 'ctp'].includes(String(body.path).split('.').pop()?.toLowerCase() ?? '')) {
    return { actions: [] }
  }
  void language
  const list = [
    ...removeUnusedUseActions(content),
    ...(await addMissingUseActions({ ...body, __project: project }, content)),
    ...wrapNewParensActions(absolute, content, project.root),
  ]
  return { actions: list }
}

/* ── 代码折叠 ── */

const BRACKETS = new Map([['{', '}'], ['[', ']'], ['(', ')']])

/** `//` 是行注释的语言。CSS 的 `url(//x)`、HTML 正文、模板文本里的 `//` 不是注释，
   一律当注释会把整行的括号都吞掉。 */
const SLASH_LINE_COMMENT_LANGUAGES = new Set([
  'javascript', 'typescript', 'javascriptreact', 'typescriptreact', 'jsx', 'tsx',
  'php', 'phtml', 'ctp', 'java', 'csharp', 'cpp', 'javascript', 'go', 'rust', 'swift',
  'kotlin', 'dart', 'scala', 'objective-c', 'groovy', 'scss', 'less',
])

const REGEX_KEYWORDS = new Set(['return', 'case', 'typeof', 'delete', 'instanceof', 'in', 'of', 'void', 'yield', 'await', 'do', 'else'])

/** 以 `#` 作行注释的语言（Monaco languageId，词表见 shared/languages.js）。
    PHP 虽支持 # 注释，但模板里 `#id` 选择器更常见，折叠时不吞它的开括号。 */
const HASH_COMMENT_LANGUAGES = new Set([
  'shell', 'powershell', 'python', 'ruby', 'yaml', 'toml', 'ini',
  'makefile', 'cmake', 'dockerfile', 'perl', 'r', 'julia', 'elixir',
  'coffeescript', 'hcl', 'tcl', 'redis', 'sparql', 'graphql', 'mips',
])

/**
 * 扫描大括号/方括号/圆括号配对，返回 [{ start, end }]（1 起行号，start 是开括号所在行）。
 * 跳过字符串与注释，否则 `{` 出现在字符串里会算出离谱区间。
 */
function bracketRanges(content, language) {
  const stack = []
  const ranges = []
  const starts = lineStartsOf(content)
  let index = 0
  let state = 'code'
  const length = content.length
  /* `/` 既可能是除号也可能是正则字面量开头：按前一个有效字符做语法级判定。
     不处理的话 `/["']/` 里的引号会被当成字符串起点，后面整篇括号都被吞掉。 */
  const regexAllowedAfter = /[=(:,;!&|?{}[\]<>+\-*%^~]/
  const regexAllowed = () => {
    let cursor = index - 1
    while (cursor >= 0 && (content[cursor] === ' ' || content[cursor] === '\t' || content[cursor] === '\n' || content[cursor] === '\r')) cursor -= 1
    if (cursor < 0) return true
    if (regexAllowedAfter.test(content[cursor])) return true
    /* `return /re/`、`case /re/:` 这类关键字后面也是正则，不是除号。 */
    if (/[A-Za-z_]/.test(content[cursor])) {
      let wordStart = cursor
      while (wordStart >= 0 && /[A-Za-z_]/.test(content[wordStart])) wordStart -= 1
      const word = content.slice(wordStart + 1, cursor + 1)
      return REGEX_KEYWORDS.has(word)
    }
    return false
  }
  while (index < length) {
    const ch = content[index]
    const next = content[index + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/' && SLASH_LINE_COMMENT_LANGUAGES.has(language)) { state = 'line-comment'; index += 2; continue }
      if (HASH_COMMENT_LANGUAGES.has(language) && ch === '#') { state = 'line-comment'; index += 1; continue }
      if (ch === '/' && next === '*') { state = 'block-comment'; index += 2; continue }
      if (ch === '/' && regexAllowed()) { state = 'regex'; index += 1; continue }
      if (ch === "'") { state = 'single'; index += 1; continue }
      if (ch === '"') { state = 'double'; index += 1; continue }
      if (ch === '`') { state = 'template'; index += 1; continue }
      if (BRACKETS.has(ch)) {
        stack.push({ ch, offset: index })
      } else if (ch === '}' || ch === ']' || ch === ')') {
        for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
          const open = stack[depth]
          if (BRACKETS.get(open.ch) !== ch) continue
          const startLine = lineOfOffset(starts, open.offset) + 1
          const endLine = lineOfOffset(starts, index) + 1
          /* 只折叠跨行的；开括号独占一行时起点用它的下一行更贴合编辑器习惯，
             但与 VS Code 一致按括号所在行算即可（客户端会再收一层）。 */
          if (endLine > startLine) ranges.push({ start: startLine, end: endLine })
          stack.length = depth
          break
        }
      }
      index += 1
      continue
    }
    if (state === 'line-comment') {
      if (ch === '\n') state = 'code'
      index += 1
      continue
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { state = 'code'; index += 2; continue }
      index += 1
      continue
    }
    if (state === 'single' || state === 'double') {
      if (ch === '\\') { index += 2; continue }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"')) state = 'code'
      index += 1
      continue
    }
    if (state === 'template') {
      /* 模板串按整体字符串跳过（`${…}` 里的括号不配对，但计入折叠只会得到错误区间，
         少折一段比折错一段好）。 */
      if (ch === '\\') { index += 2; continue }
      if (ch === '`') state = 'code'
      index += 1
      continue
    }
    if (state === 'regex') {
      /* `/` 内允许 `[` 类里的 `]`，也允许 `\/`；遇到未转义 `/` 收尾。 */
      if (ch === '\\') { index += 2; continue }
      if (ch === '[') state = 'regex-class'
      if (ch === '/') state = 'code'
      index += 1
      continue
    }
    if (state === 'regex-class') {
      if (ch === '\\') { index += 2; continue }
      if (ch === ']') state = 'regex'
      index += 1
      continue
    }
    index += 1
  }
  return ranges
}

/** 模板文件里的成对标签块：`<style>`/`<script>`/`<div>` 等，用标签栈配平。 */
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', '!doctype'])

function blockRanges(content, language) {
  const ranges = []
  if (!MARKUP_LANGUAGES.has(language) && language !== 'css') return ranges
  const starts = lineStartsOf(content)
  const stack = []
  const re = /<(\/?)([A-Za-z][\w:-]*)([^>]*)>/g
  let match
  while ((match = re.exec(content)) !== null) {
    const closing = match[1] === '/'
    const tag = match[2].toLowerCase()
    if (VOID_TAGS.has(tag)) continue
    const selfClosing = /\/\s*$/.test(match[3])
    if (!closing && !selfClosing) {
      stack.push({ tag, offset: match.index })
      continue
    }
    if (!closing) continue
    for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
      if (stack[depth].tag !== tag) continue
      const startLine = lineOfOffset(starts, stack[depth].offset) + 1
      const endLine = lineOfOffset(starts, match.index + match[0].length) + 1
      if (endLine > startLine) ranges.push({ start: startLine, end: endLine })
      stack.length = depth
      break
    }
  }
  return ranges
}

/** `<?php … ?>` 块本身也可以折。 */
function phpBlockRanges(content) {
  const ranges = []
  const starts = lineStartsOf(content)
  const re = /<\?(?!xml)[\s\S]*?\?>/gi
  let match
  while ((match = re.exec(content)) !== null) {
    const startLine = lineOfOffset(starts, match.index) + 1
    const endLine = lineOfOffset(starts, match.index + match[0].length) + 1
    if (endLine > startLine) ranges.push({ start: startLine, end: endLine })
  }
  return ranges
}

/**
 * 折叠区间上限。Monaco 自己的缩进折叠也在跑，这里只补充语法结构区间；
 * 500 是因为早期实现会静默截断（700 个 if 的文件只回 500 个，用户折叠不到最后几个），
 * 放宽到 2000 后普通文件不会触发，超大文件也不会把响应撑爆。
 */
const MAX_FOLDING_RANGES = 2000

/**
 * @returns {Promise<{ranges: Array<{start: number, end: number}>, truncated: boolean}>}
 */
export async function folding(body, env) {
  if (typeof body?.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  if (typeof body?.path !== 'string' || body.path === '') throw missingArgument('path')
  const absolute = resolve(project.root, body.path)
  const rel = relative(project.root, absolute)
  if (rel !== '' && (isAbsolute(rel) || rel.startsWith(`..${sep}`) || rel === '..')) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const content = typeof body?.content === 'string' ? body.content : ''
  const language = typeof body?.language === 'string' ? body.language : ''
  const ranges = [...bracketRanges(content, language)]
  if (MARKUP_LANGUAGES.has(language)) {
    ranges.push(...blockRanges(content, language), ...phpBlockRanges(content))
    /* 模板里的 CSS/JS 段也按各自的大括号算一遍（`<style>` 里的大括号已在 bracketRanges 覆盖，
       这里只是保证段边界正确，不重复产出） */
    void segmentsOf
  }
  /* 去重 + 按起点排序，起点相同的只留跨度最大的那个 */
  const byStart = new Map()
  for (const range of ranges) {
    const existing = byStart.get(range.start)
    if (existing === undefined || range.end > existing.end) byStart.set(range.start, range)
  }
  const list = [...byStart.values()].sort((a, b) => a.start - b.start || a.end - b.end)
  return {
    ranges: list.slice(0, MAX_FOLDING_RANGES),
    /* 截断时告诉客户端，别让用户以为文件只有这么多可折叠结构 */
    truncated: list.length > MAX_FOLDING_RANGES,
    total: list.length,
  }
}
