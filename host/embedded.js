/**
 * 内嵌语言块（`<style>` / `<script>`）的语言服务。
 *
 * 为什么需要：`.php` 模板里 `<style>` 的内层是 CSS、`<script>` 的内层是 JS，但
 * Monaco 的 php 只有「语法高亮内嵌」（tokenizer 的 nextEmbedded），没有对应语言
 * 服务；intelephense 把整篇当 PHP 看，于是在 `<style>` 里给出 HTML 标签补全。
 *
 * 做法：把文件切成 php / html / css / js 段，按光标落在哪一段选服务——
 *   css  → vscode-css-languageservice
 *   js   → TypeScript LanguageService（虚拟文件，只保留 script 段，有缓存）
 *   html → vscode-html-languageservice
 *   php  → 返回 `handled: false`，交给 intelephense（那边是真语言服务）
 *
 * 掩码（maskOf）把不属于当前段的字符替换成空格、保留换行，因此字符偏移与原文
 * 完全一致：返回的 position / 补全 range 可以直接用在编辑器里，不必再做映射。
 *
 * 依赖：vscode-css-languageservice、vscode-html-languageservice、
 * vscode-languageserver-textdocument（都是 CJS，用 createRequire 加载）。
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { inside, safeReal } from './paths.js'

import ts from 'typescript'

import { ApiError, badRequest, missingArgument } from './context.js'
import { kindAt, markupBlocks, maskOf, normalizeScriptLang, segmentsOf } from './segments.js'

/* host/*.js 是带 `?ide-xxx=<mtime>` 动态 import 的，import.meta.url 会带 query。
   createRequire 只接受干净的路径，这里先把 query 去掉。 */
const nativeRequire = createRequire(import.meta.url.replace(/\?.*$/, ''))
const cssLanguageServices = nativeRequire('vscode-css-languageservice')
const htmlLanguageServices = nativeRequire('vscode-html-languageservice')
const { TextDocument } = nativeRequire('vscode-languageserver-textdocument')

/* ── 服务实例（懒建，进程内复用） ─────────────────────────────── */

let cssService = null
let scssService = null
let lessService = null
let htmlService = null

function cssServiceOf(language) {
  if (language === 'scss') {
    if (scssService === null) scssService = cssLanguageServices.getSCSSLanguageService()
    return scssService
  }
  if (language === 'less') {
    if (lessService === null) lessService = cssLanguageServices.getLESSLanguageService()
    return lessService
  }
  if (cssService === null) cssService = cssLanguageServices.getCSSLanguageService()
  return cssService
}

function htmlServiceOf() {
  if (htmlService === null) htmlService = htmlLanguageServices.getLanguageService()
  return htmlService
}

/* ── TypeScript（script 段）：按「项目根 + 文件路径」缓存一个 LanguageService，
      内容变化只改版本号，避免每敲一个字都重建 Program（冷启约 250ms，热查询 0–20ms）。 */
const TS_CACHE_LIMIT = 8
const tsCache = new Map()

function tsOptions() {
  return {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    jsx: ts.JsxEmit.Preserve,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    strict: false,
    noImplicitAny: false,
    types: [],
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    allowNonTsExtensions: true,
  }
}

function createTsEntry(fileName, text, root) {
  const state = { text, version: 1 }
  const options = tsOptions()
  const realRoot = safeReal(root) ?? root
  const libDir = dirname(ts.getDefaultLibFilePath(options))
  /* 内嵌 JS/TS 的宿主只允许读项目真实根内与 TS 自带 lib 目录，项目内软链不得越界。 */
  const allowed = (file) => {
    const target = resolve(file)
    if (inside(libDir, target)) return target
    if (!inside(root, target)) return undefined
    const real = safeReal(target)
    return real !== undefined && inside(realRoot, real) ? target : undefined
  }
  /* Windows 上 useCaseSensitiveFileNames=false：import './Foo' 与磁盘 foo.ts 是同一个文件。
     虚拟 host 的 key 必须和宿主同一口径，否则未保存缓冲与磁盘内容被当成两个 source。 */
  const canonical = (file) => {
    const resolved = resolve(file)
    return ts.sys.useCaseSensitiveFileNames ? resolved : resolved.toLowerCase()
  }
  const key = canonical(fileName)
  const host = {
    getScriptFileNames: () => [fileName],
    /* 非虚拟依赖按磁盘内容算版本：TS LanguageService 只在版本变化时重读，
       固定 '0' 会让 import 的模块改动后补全/悬停一直用旧符号。 */
    getScriptVersion: (file) => {
      if (canonical(file) === key) return String(state.version)
      const target = allowed(file)
      if (target === undefined) return '0'
      const raw = ts.sys.readFile(target)
      return raw === undefined ? '0' : createHash('sha1').update(raw).digest('hex')
    },
    getScriptSnapshot: (file) => {
      if (canonical(file) === key) return ts.ScriptSnapshot.fromString(state.text)
      const target = allowed(file)
      if (target === undefined) return undefined
      const raw = ts.sys.readFile(target)
      return raw === undefined ? undefined : ts.ScriptSnapshot.fromString(raw)
    },
    getCurrentDirectory: () => dirname(fileName),
    getCompilationSettings: () => options,
    getDefaultLibFileName: (compileOptions) => ts.getDefaultLibFilePath(compileOptions),
    fileExists: (file) => {
      if (canonical(file) === key) return true
      const target = allowed(file)
      return target !== undefined && ts.sys.fileExists(target)
    },
    readFile: (file) => {
      if (canonical(file) === key) return state.text
      const target = allowed(file)
      return target === undefined ? undefined : ts.sys.readFile(target)
    },
    readDirectory: (dir, extensions, excludes, includes, depth) => {
      const target = allowed(dir)
      return target === undefined ? [] : ts.sys.readDirectory(target, extensions, excludes, includes, depth)
    },
    directoryExists: (dir) => {
      const target = allowed(dir)
      return target !== undefined && ts.sys.directoryExists(target)
    },
    getDirectories: (dir) => {
      const target = allowed(dir)
      return target === undefined ? [] : ts.sys.getDirectories(target)
    },
    getCanonicalFileName: canonical,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getNewLine: () => '\n',
  }
  return { state, fileName, languageService: ts.createLanguageService(host) }
}

/* 补全/悬停传整篇掩码，诊断传单个 JS 段文本：坐标系不同，缓存键必须分开，否则互相覆盖快照导致偏移错位。 */
function tsEntryOf(fileName, text, root, scope) {
  const key = `${root}\0${scope}\0${fileName}`
  const existing = tsCache.get(key)
  if (existing !== undefined) {
    if (existing.state.text !== text) {
      existing.state.text = text
      existing.state.version += 1
    }
    return existing
  }
  const entry = createTsEntry(fileName, text, root)
  tsCache.set(key, entry)
  while (tsCache.size > TS_CACHE_LIMIT) {
    const oldest = tsCache.keys().next().value
    if (oldest === undefined) break
    tsCache.delete(oldest)
  }
  return entry
}

/* ── 结果映射（转成客户端 lsp.completion 用的同一种形状） ───────── */

function markdownOf(contents) {
  if (typeof contents === 'string') return contents
  if (Array.isArray(contents)) {
    const parts = contents.map((item) => markdownOf(item)).filter((item) => typeof item === 'string' && item !== '')
    return parts.join('\n\n---\n\n')
  }
  if (contents !== null && typeof contents === 'object' && typeof contents.value === 'string') return contents.value
  return ''
}

function documentationOf(value) {
  const text = markdownOf(value)
  return text === '' ? null : { value: text }
}

/** vscode CompletionItemKind（1 起）→ 客户端 IDE_COMPLETION_KINDS 的下标（0 起）。 */
function kindIndexOf(value) {
  const kind = Number(value)
  if (!Number.isInteger(kind) || kind <= 0) return 0
  return Math.max(0, Math.min(24, kind - 1))
}

const TS_KIND_INDEX = {
  function: 2,
  method: 2,
  property: 9,
  getter: 9,
  setter: 9,
  'local var': 5,
  variable: 5,
  let: 5,
  const: 5,
  parameter: 5,
  alias: 5,
  class: 6,
  interface: 7,
  enum: 12,
  module: 8,
  keyword: 13,
  constructor: 3,
  type: 6,
  'type parameter': 24,
  primitive: 0,
  label: 0,
  script: 8,
}

function tsKindIndex(kind) {
  const name = typeof kind === 'string' ? kind.toLowerCase() : ''
  const index = TS_KIND_INDEX[name]
  return typeof index === 'number' ? index : 0
}

/** LSP 的 insertTextFormat：1 = 纯文本，2 = snippet。
 *  CSS/SCSS 的属性补全带 `${1:}` / `$0` 占位符，必须标成 snippet，否则 Monaco 会把
 *  `margin: $0;` 原样敲进文件（用户报的「补全插进来一堆美元符号」就是这条）。 */
const INSERT_TEXT_FORMAT_SNIPPET = 2

function rangeOf(value) {
  if (value === null || typeof value !== 'object') return null
  const { start, end } = value
  if (start === null || end === null || typeof start !== 'object' || typeof end !== 'object') return null
  const fields = [start.line, start.character, end.line, end.character]
  if (!fields.every((field) => Number.isFinite(field) && field >= 0)) return null
  return {
    start: { line: start.line, character: start.character },
    end: { line: end.line, character: end.character },
  }
}

/** 保留语言服务给出的替换区间；客户端兜底词边界会在 CSS 连字符处截错。 */
function textEditOf(edit) {
  if (edit === null || typeof edit !== 'object' || typeof edit.newText !== 'string') return undefined
  const insert = rangeOf(edit.insert)
  const replace = rangeOf(edit.replace)
  if (insert !== null && replace !== null) return { insert, replace, newText: edit.newText }
  const range = rangeOf(edit.range)
  return range === null ? undefined : { range, newText: edit.newText }
}

function itemOf(label, kind, detail, documentation, insertText, insertTextFormat, textEdit) {
  /* 客户端只认字符串（src/client/20-editor.js 的 typeof === 'string'）；host/lsp.js 也先拍平，
     内嵌补全此前把 {value} 对象原样下发，文档在 UI 里永远不显示。 */
  const docText = typeof documentation === 'string'
    ? documentation
    : (documentation !== null && typeof documentation === 'object' ? String(documentation.value ?? '') : '')
  const item = {
    label,
    kind,
    detail: typeof detail === 'string' ? detail : '',
    documentation: docText,
    insertText: typeof insertText === 'string' && insertText !== '' ? insertText : label,
    insertTextFormat: insertTextFormat === INSERT_TEXT_FORMAT_SNIPPET ? INSERT_TEXT_FORMAT_SNIPPET : 1,
  }
  const normalized = textEditOf(textEdit)
  if (normalized !== undefined) item.textEdit = normalized
  return item
}

/* ── 参数校验 ─────────────────────────────────────────────────── */

function prepare(body, env, needsOffset = true) {
  if (typeof body?.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body?.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  if (rawPath.includes('\0')) throw missingArgument('path')
  if (isAbsolute(rawPath)) throw new ApiError('path-invalid', '内嵌语言路径必须是相对路径', 400)
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const realRoot = safeReal(root) ?? root
  const realAbsolute = safeReal(absolute)
  if (realAbsolute !== undefined && !inside(realRoot, realAbsolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const content = typeof body?.content === 'string' ? body.content : ''
  /* 诊断看整篇，不需要光标位置；补全/悬停必须给 */
  const offset = needsOffset ? Number(body?.offset) : 0
  if (needsOffset && (!Number.isInteger(offset) || offset < 0 || offset > content.length)) throw badRequest('offset is invalid')
  const language = typeof body?.language === 'string' ? body.language : ''
  return { absolute, root, content, offset, language, path: rawPath }
}

/**
 * 切段与掩码都按内容做缓存。
 *
 * `segmentsOf` / `maskOf` 是纯字符串运算，但它们对**整篇**内容跑：1MB 模板实测
 * segmentsOf 1–4ms、maskOf 4–6ms，而补全在打每个字符时都会调用一次。
 * 内容没变（只移动光标、或同一份内容被补全与诊断各算一次）时直接复用。
 */
const segmentCache = new Map()
const SEGMENT_CACHE_LIMIT = 50

function segmentsCached(content, language) {
  const key = `${language}\u0000${createHash('sha1').update(content).digest('hex')}`
  const cached = segmentCache.get(key)
  if (cached !== undefined) return cached
  const segments = segmentsOf(content, language)
  if (segmentCache.size >= SEGMENT_CACHE_LIMIT) {
    const oldest = segmentCache.keys().next()
    if (oldest.done !== true) segmentCache.delete(oldest.value)
  }
  segmentCache.set(key, segments)
  return segments
}

function contextOf(body, env) {
  const prepared = prepare(body, env)
  const segments = segmentsCached(prepared.content, prepared.language)
  const kind = kindAt(segments, prepared.offset)
  /* 段区间左闭右开，与 kindAt 的归属口径保持一致：先按 [start,end) 找，
     落空（光标正好在段尾）再按段尾匹配，避免取到 lang 错误的另一段。 */
  const segment = segments.find((item) => item.kind === kind && prepared.offset >= item.start && prepared.offset < item.end)
    ?? segments.find((item) => item.kind === kind && prepared.offset === item.end)
  return { ...prepared, segments, kind, lang: typeof segment?.lang === 'string' ? segment.lang : '' }
}

/* ── 各段的服务调用 ───────────────────────────────────────────── */

function cssCompletion(content, segments, offset, lang) {
  const languageId = lang === 'scss' || lang === 'less' ? lang : 'css'
  const masked = maskOf(content, segments, 'css')
  const service = cssServiceOf(languageId)
  const document = TextDocument.create(`inmemory://ide-embedded/style.${languageId}`, languageId, 1, masked)
  const position = document.positionAt(offset)
  const result = service.doComplete(document, position, service.parseStylesheet(document))
  const items = Array.isArray(result?.items) ? result.items : []
  return items.map((item) => {
    const editText = item.textEdit !== undefined && item.textEdit !== null && typeof item.textEdit.newText === 'string'
      ? item.textEdit.newText
      : null
    return itemOf(
      String(item.label ?? ''),
      kindIndexOf(item.kind),
      item.detail,
      documentationOf(item.documentation),
      editText,
      item.insertTextFormat,
      item.textEdit,
    )
  })
}

/* 属性值补全只做「文档里已经出现过的值」，覆盖 class / id 这两类最常见、语义最确定的属性。
   其它属性（href/src/style/…)没有可靠来源，宁可不给，也不猜。 */
const VALUE_ATTRIBUTES = new Set(['class', 'id'])

function htmlValueItems(content, attribute, prefix) {
  const escaped = attribute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi')
  const seen = new Set()
  let match = re.exec(content)
  while (match !== null) {
    const raw = match[1] ?? match[2] ?? ''
    for (const part of raw.split(/\s+/)) {
      if (part === '' || seen.has(part)) continue
      if (prefix !== '' && !part.toLowerCase().startsWith(prefix.toLowerCase())) continue
      seen.add(part)
    }
    match = re.exec(content)
  }
  return [...seen].sort((left, right) => left.localeCompare(right)).slice(0, 50).map((value) => itemOf(value, 12))
}

/** 光标在某个属性值里时返回 `{attribute, prefix}`，否则 null。 */
function attributeValueContext(service, document, position) {
  let captured = null
  try {
    service.setCompletionParticipants([{
      onHtmlAttributeValue(context) { captured = context },
      onHtmlContent() {},
      onHtmlTagName() {},
      onHtmlAttributeName() {},
    }])
    service.doComplete2(document, position, service.parseHTMLDocument(document))
  } catch {
    captured = null
  } finally {
    try {
      service.setCompletionParticipants([])
    } catch {
      /* ignore */
    }
  }
  if (captured === null || captured === undefined) return null
  const attribute = typeof captured.attribute === 'string' ? captured.attribute.toLowerCase() : ''
  if (!VALUE_ATTRIBUTES.has(attribute)) return null
  const raw = typeof captured.value === 'string' ? captured.value : ''
  /* 多 token 属性值（`class="wapper w"`）只按最后一个空白分隔词补全；尾部空白视为空串。 */
  const prefix = /(\S*)$/.exec(raw)?.[1] ?? ''
  return { attribute, prefix }
}

/**
 * 裸标签名（行首只有缩进 + 一个词，没有 `<`）时，HTML 语言服务按「文本内容」处理、一条候选都没有。
 * 把 `<` 补回词前再问一次，就能拿到正常的标签补全。只在「整行只有缩进和这个词」时这样做，
 * 避免 `<p>hello` 这种正文里的普通单词也被当成标签展开。
 */
function bareTagOffset(document, position, masked) {
  const line = document.getText({
    start: { line: position.line, character: 0 },
    end: position,
  })
  /* 要求有前导缩进：正文里顶格的一个普通单词（如 `<p>` 下的 `hello`）不该被当成标签。 */
  const match = /^(\s+)([A-Za-z][\w-]*)$/.exec(line)
  if (match === null) return null
  const wordStartCharacter = match[1].length
  const insertAt = document.offsetAt({ line: position.line, character: wordStartCharacter })
  if (insertAt <= 0) return null
  if (masked[insertAt - 1] === '<') return null
  /* 合成文本在词前插了一个 `<`，光标要跟着后移一位，补全才按这个词当前缀过滤 */
  return { insertAt, offset: document.offsetAt(position) + 1, prefix: match[2] }
}

function htmlCompletion(content, segments, offset) {
  const masked = maskOf(content, segments, 'html')
  const service = htmlServiceOf()
  const document = TextDocument.create('inmemory://ide-embedded/page.html', 'html', 1, masked)
  const position = document.positionAt(offset)
  const result = service.doComplete(document, position, service.parseHTMLDocument(document))
  const direct = Array.isArray(result?.items) ? result.items : []
  if (direct.length > 0) return direct.map((item) => {
    const editText = item.textEdit !== undefined && item.textEdit !== null && typeof item.textEdit.newText === 'string'
      ? item.textEdit.newText
      : null
    return itemOf(
      String(item.label ?? ''),
      kindIndexOf(item.kind),
      item.detail,
      documentationOf(item.documentation),
      editText,
      item.insertTextFormat,
      item.textEdit,
    )
  })

  /* 属性值：语言服务本身不给候选，用文档里已有的值兜底 */
  const attr = attributeValueContext(service, document, position)
  if (attr !== null) return htmlValueItems(masked, attr.attribute, attr.prefix)

  /* 裸标签名：补一个 `<` 再问一次 */
  const bare = bareTagOffset(document, position, masked)
  if (bare === null) return []
  const synthetic = `${masked.slice(0, bare.insertAt)}<${masked.slice(bare.insertAt)}`
  const syntheticDocument = TextDocument.create('inmemory://ide-embedded/page.html', 'html', 1, synthetic)
  const syntheticPosition = syntheticDocument.positionAt(bare.offset)
  const syntheticResult = service.doComplete(syntheticDocument, syntheticPosition, service.parseHTMLDocument(syntheticDocument))
  const items = Array.isArray(syntheticResult?.items) ? syntheticResult.items : []
  /* 合成文里已经带了 `<`，语言服务会把整张标签表都吐出来（116 条）；这里按用户实际
     敲的前缀过滤，否则 `hello` 也会弹出 `html`。 */
  const prefix = bare.prefix.toLowerCase()
  return items
    /* 裸词场景只接受开标签：闭标签（`/div`）在行首没有意义 */
    .filter((item) => !String(item.label ?? '').startsWith('/'))
    .filter((item) => String(item.label ?? '').replace(/^</, '').toLowerCase().startsWith(prefix))
    .map((item) => {
      const label = String(item.label ?? '').replace(/^</, '')
      /* 用户只敲了 `di`，要变成 `<div`：补上语言服务在合成文里已经消费掉的那个 `<` */
      const editText = item.textEdit !== undefined && item.textEdit !== null && typeof item.textEdit.newText === 'string'
        ? `<${String(item.textEdit.newText).replace(/^</, '')}`
        : `<${label}`
      return itemOf(label, kindIndexOf(item.kind), item.detail, documentationOf(item.documentation), editText, item.insertTextFormat)
    })
}

/* TS 靠文件名后缀判断脚本种类：ts/tsx/jsx 用 .ts/.tsx/.jsx（typescript 归一到 ts），其余用 .js。
   内容与光标偏移都基于原文掩码，换后缀不影响位置。 */
function tsFileNameOf(absolute, lang) {
  const value = normalizeScriptLang(lang)
  if (value === 'ts') return `${absolute}.ts`
  if (value === 'tsx') return `${absolute}.tsx`
  if (value === 'jsx') return `${absolute}.jsx`
  return `${absolute}.js`
}

function tsCompletion(content, segments, offset, fileName, root) {
  const masked = maskOf(content, segments, 'js')
  const entry = tsEntryOf(fileName, masked, root, 'mask')
  let result = null
  try {
    result = entry.languageService.getCompletionsAtPosition(fileName, offset, {})
  } catch {
    return []
  }
  const entries = Array.isArray(result?.entries) ? result.entries : []
  return entries.map((item) => itemOf(
    String(item.name ?? ''),
    tsKindIndex(item.kind),
    typeof item.kind === 'string' ? item.kind : '',
    null,
    null,
  ))
}

function tsHover(offset, fileName, content, segments, root) {
  const masked = maskOf(content, segments, 'js')
  const entry = tsEntryOf(fileName, masked, root, 'mask')
  let info = null
  try {
    info = entry.languageService.getQuickInfoAtPosition(fileName, offset)
  } catch {
    return ''
  }
  if (info === null || info === undefined) return ''
  const display = Array.isArray(info.displayParts) ? info.displayParts.map((part) => part.text).join('') : ''
  const docs = Array.isArray(info.documentation) ? info.documentation.map((part) => part.text).join('') : ''
  const tags = Array.isArray(info.tags)
    ? info.tags.map((tag) => `@${tag.name} ${Array.isArray(tag.text) ? tag.text.map((part) => part.text).join('') : ''}`).join('\n')
    : ''
  const head = display === '' ? '' : `\`\`\`typescript\n${display}\n\`\`\``
  return [head, docs, tags].filter((part) => part !== '').join('\n\n')
}

/* ── 路由处理 ─────────────────────────────────────────────────── */

/** 光标所在内嵌块的类型：`{kind, language}`，kind ∈ php|html|css|js|text。 */
export function context(body, env) {
  const info = contextOf(body, env)
  return { kind: info.kind, language: info.language, lang: info.lang }
}

export function completion(body, env) {
  const info = contextOf(body, env)
  if (info.kind === 'php' || info.kind === 'text') return { handled: false, kind: info.kind, items: [] }
  let items = []
  try {
    if (info.kind === 'css') items = cssCompletion(info.content, info.segments, info.offset, info.lang)
    else if (info.kind === 'html') items = htmlCompletion(info.content, info.segments, info.offset)
    else if (info.kind === 'js') items = tsCompletion(info.content, info.segments, info.offset, tsFileNameOf(info.absolute, info.lang), info.root)
  } catch (error) {
    throw new ApiError('embedded-failed', `内嵌语言服务失败：${String(error?.message ?? error)}`, 500)
  }
  return { handled: true, kind: info.kind, language: info.language, lang: info.lang, items: items.slice(0, 300) }
}

export function hover(body, env) {
  const info = contextOf(body, env)
  if (info.kind === 'php' || info.kind === 'text') return { handled: false, kind: info.kind, contents: '' }
  let contents = ''
  try {
    if (info.kind === 'css') {
      const languageId = info.lang === 'scss' || info.lang === 'less' ? info.lang : 'css'
      const masked = maskOf(info.content, info.segments, 'css')
      const service = cssServiceOf(languageId)
      const document = TextDocument.create(`inmemory://ide-embedded/style.${languageId}`, languageId, 1, masked)
      const result = service.doHover(document, document.positionAt(info.offset), service.parseStylesheet(document))
      contents = result === null || result === undefined ? '' : markdownOf(result.contents)
    } else if (info.kind === 'html') {
      const masked = maskOf(info.content, info.segments, 'html')
      const service = htmlServiceOf()
      const document = TextDocument.create('inmemory://ide-embedded/page.html', 'html', 1, masked)
      const result = service.doHover(document, document.positionAt(info.offset), service.parseHTMLDocument(document))
      contents = result === null || result === undefined ? '' : markdownOf(result.contents)
    } else if (info.kind === 'js') {
      contents = tsHover(info.offset, tsFileNameOf(info.absolute, info.lang), info.content, info.segments, info.root)
    }
  } catch (error) {
    throw new ApiError('embedded-failed', `内嵌语言服务失败：${String(error?.message ?? error)}`, 500)
  }
  return { handled: true, kind: info.kind, language: info.language, lang: info.lang, contents }
}

/* ── 内嵌块诊断 ─────────────────────────────────────────────────
   intelephense 只看 PHP 段，`<style>` 里的 CSS 拼错属性、HTML 标签没闭合它一句话都不说。
   CSS 用语言服务自己的 doValidation；HTML 服务没有 doValidation，用它的扫描器自己配平标签。 */

/** 未识别属性 / 语法错误之类的「真问题」；忽略 VS Code 特有的 css.lint.* 提示（版本前缀之类噪声太大）。 */
const CSS_SEVERITY_TO_LINT = { 1: 1, 2: 0, 3: 2, 4: 2 }

/* HTML 里这些标签天生可以不闭合 */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr', '!doctype',
])

/* HTML 允许省略结束标签的标签：遇到祖先闭合时它们跟着结束是合法的，不该报错 */
const IMPLIED_END_TAGS = new Set([
  'p', 'li', 'dt', 'dd', 'td', 'th', 'tr', 'thead', 'tbody', 'tfoot', 'option',
  'optgroup', 'rt', 'rp', 'colgroup', 'caption',
])

/**
 * `script` 段的语法诊断（只用 TypeScript 编译器，不跑 ESLint：模板里的 JS 常常是片段，
 * ESLint 的项目配置对片段误报太多）。
 *
 * 只对**不含 PHP** 的 script 段跑：含 PHP 的段在掩码后是一堆空格与残片，
 * 拿它跑编译只会产生「语法错误」的假阳性（实测 `var u = "<?php … ?>";` 掩码后
 * 只剩 `var u = "`）。这类块的 JS 诊断本来也该由 PHP 段之外的整段判断来兜底。
 */
/* 段内文本的起始行列。等价于 maskOf(content,[segment],kind) 里唯一保留的那一段内容：
   段内字符原样不变，段外是等长空白，所以只把服务报的相对位置按 base 平移就能还原。
   为什么不再逐段 maskOf：1MB 模板 800 段时每次都要 new Array(content.length) 逐字符再 join，
   实测 816ms（见 embeddedCache 注释）。 */
function lineStartsOf(content) {
  const starts = [0]
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function positionOf(lineStarts, offset) {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return { line: low + 1, column: offset - lineStarts[low] + 1 }
}

function tsDiagnostics(fileName, masked, base, root) {
  if (masked.trim() === '') return []
  const entry = tsEntryOf(fileName, masked, root, 'segment')
  let raw = []
  try {
    raw = entry.languageService.getSyntacticDiagnostics(fileName) ?? []
  } catch {
    return []
  }
  const out = []
  for (const item of raw.slice(0, 100)) {
    const start = item.start ?? 0
    const before = masked.slice(0, start)
    const relative = before.split('\n').length
    const line = relative + base.line - 1
    const column = start - before.lastIndexOf('\n') + (relative === 1 ? base.column - 1 : 0)
    out.push({
      kind: 'js',
      severity: 1,
      message: ts.flattenDiagnosticMessageText(item.messageText, '\n'),
      line,
      column,
      endLine: line,
      endColumn: column + 1,
      code: `ts${item.code}`,
    })
  }
  return out
}

/**
/**
 * 找出「块内混了 PHP」的内嵌块区间，返回 `[start, end]` 列表。
 *
 * 为什么要跳过：切段把含 PHP 的内嵌块拆成 `css@7-20` + `php@20-37` + `css@37-41`，
 * 被挖空的 CSS 段会剩下孤立的 `{` / `}`（实测 `<style><?php if ($a) { ?>…<?php } ?></style>`
 * 掩码后只剩空行），CSS 校验会报 `css-lcurlyexpected` / `css-selectorexpected` 假阳性；
 * JS 段同理，掩码后剩 `var u = "` 会报「Unterminated string literal」。
 *
 * 判法：用 `markupBlocks`（与格式化同一口径）拿到块的整段区间，两个标签之间只要落进过
 * php 段就算混了 PHP。
 */
function phpMixedBlocks(content, language, segments) {
  const blocks = []
  let list = []
  try {
    list = markupBlocks(content, language)
  } catch {
    return blocks
  }
  const phpSegments = segments.filter((item) => item.kind === 'php')
  for (const block of list) {
    if (phpSegments.some((item) => item.start >= block.start && item.end <= block.end)) blocks.push([block.start, block.end])
  }
  return blocks
}

/** 段是不是落在某个「混了 PHP」的块里。 */
function insideBlocks(blocks, segment) {
  return blocks.some((block) => segment.start >= block[0] && segment.end <= block[1])
}

function cssDiagnostics(masked, lang, base) {
  const languageId = lang === 'scss' || lang === 'less' ? lang : 'css'
  if (masked.trim() === '') return []
  const service = cssServiceOf(languageId)
  const document = TextDocument.create(`inmemory://ide-embedded/style.${languageId}`, languageId, 1, masked)
  let raw = []
  try {
    raw = service.doValidation(document, service.parseStylesheet(document)) ?? []
  } catch {
    return []
  }
  return raw.map((item) => {
    const startLine = item.range?.start?.line ?? 0
    const endLine = item.range?.end?.line ?? startLine
    return {
      kind: 'css',
      severity: CSS_SEVERITY_TO_LINT[item.severity] ?? 2,
      message: String(item.message ?? ''),
      line: startLine + base.line,
      column: (item.range?.start?.character ?? 0) + 1 + (startLine === 0 ? base.column - 1 : 0),
      endLine: endLine + base.line,
      endColumn: (item.range?.end?.character ?? item.range?.start?.character ?? 0) + 1 + (endLine === 0 ? base.column - 1 : 0),
      code: typeof item.code === 'string' || typeof item.code === 'number' ? String(item.code) : '',
    }
  })
}

/**
 * 标签配平。只看 HTML 段，用语言服务自己的扫描器（它认得且只认标签语法），
 * 每条起止标签各自记账；扫完仍留在栈里的就是没闭合的。
 */
function htmlDiagnostics(content, segments, service) {
  const masked = maskOf(content, segments, 'html')
  if (masked.trim() === '') return []
  const scanner = service.createScanner(masked)
  const stack = []
  const out = []
  let token = scanner.scan()
  let pendingName = ''
  let pendingStart = 0
  let guard = 0
  while (token !== 21 /* EOS */ && guard < 200000) {
    guard += 1
    if (token === 3 /* StartTagOpen */) {
      pendingStart = scanner.getTokenOffset()
      pendingName = ''
    } else if (token === 6 /* StartTag */ && pendingName === '') {
      pendingName = scanner.getTokenText().toLowerCase()
    } else if (token === 4 /* StartTagClose */ || token === 5 /* StartTagSelfClose */) {
      const name = pendingName
      pendingName = ''
      if (name !== '' && token !== 5 && !VOID_TAGS.has(name)) {
        stack.push({ name, offset: pendingStart })
      }
    } else if (token === 7 /* EndTagOpen */) {
      pendingName = ''
    } else if (token === 9 /* EndTag */) {
      const name = scanner.getTokenText().toLowerCase()
      const index = stack.map((item) => item.name).lastIndexOf(name)
      if (index === -1) {
        out.push({ name, offset: scanner.getTokenOffset(), kind: 'html', unmatched: true, orphanClose: true })
      } else {
        /* 祖先闭合时，夹在中间没闭合的子标签也要报出来 —— 否则 `<div><span>x</div>`
           里那个 <span> 会被静默丢掉，用户看到的是一条诊断都没有。 */
        for (const item of stack.slice(index + 1)) {
          if (!IMPLIED_END_TAGS.has(item.name)) out.push({ name: item.name, offset: item.offset, kind: 'html', unmatched: true })
        }
        stack.length = index
      }
      pendingName = ''
    }
    token = scanner.scan()
  }
  for (const item of stack) {
    if (!IMPLIED_END_TAGS.has(item.name)) out.push({ name: item.name, offset: item.offset, kind: 'html', unmatched: true })
  }
  return out.map((item) => {
    const position = {
      line: masked.slice(0, item.offset).split('\n').length,
      column: item.offset - masked.lastIndexOf('\n', item.offset - 1),
    }
    return {
      kind: 'html',
      severity: 1,
      message: item.orphanClose === true ? `</${item.name}> 没有对应开标签` : `<${item.name}> 没有闭合`,
      line: position.line,
      column: position.column,
      endLine: position.line,
      endColumn: position.column + item.name.length + 1,
      code: 'unclosedTag',
    }
  })
}

/**
 * 内嵌块诊断缓存：键是「内容哈希 + 语言」，值是诊断数组。
 * 为什么不缓存整个文件的路径：同一个文件在编辑器里每次敲字内容都变，
 * 用内容哈希才能既命中「反复请求同一份内容」（runLint 的 650ms 防抖会连续发同样内容）
 * 又不会串味。局限：大模板（800 个内嵌块）实测 816ms，不缓存时每次防抖都跑满。
 */
const EMBEDDED_CACHE_LIMIT = 100
const embeddedCache = new Map()

function rememberEmbedded(key, diagnostics) {
  /* 淘汰最旧一条而不是全清：全清会瞬间掉到零命中（理由同 host/lint.js 的 phpCache）。 */
  if (embeddedCache.size >= EMBEDDED_CACHE_LIMIT) {
    const oldest = embeddedCache.keys().next()
    if (oldest.done !== true) embeddedCache.delete(oldest.value)
  }
  embeddedCache.set(key, diagnostics)
}

export function diagnostics(body, env) {
  const prepared = prepare(body, env, false)
  /* 键里带 path：诊断结果目前只由内容决定，但将来任何按文件解析的东西（composer、tsconfig）
     一旦接进来，纯内容键就会把 A 文件的结论套到 B 文件上。带上 path 只损失「同内容不同文件」的复用，
     这是刻意选的安全侧。 */
  const cacheKey = `${prepared.language}\u0000${prepared.path}\u0000${createHash('sha1').update(prepared.content).digest('hex')}`
  const cached = embeddedCache.get(cacheKey)
  if (cached !== undefined) return { diagnostics: cached, cached: true }
  const segments = segmentsCached(prepared.content, prepared.language)
  const info = { ...prepared, segments }
  const list = []
  try {
    /* HTML 段必须整体看：`<div>` 在 `<?php ?>` 之前、`</div>` 在它之后是常态（default.php 格式化后
       就切成两段），只拿单段去配平会把每个跨 PHP 块的标签都判成没闭合。CSS 段各自独立，逐段跑。 */
    const htmlSegments = info.segments.filter((item) => item.kind === 'html')
    if (htmlSegments.length > 0) list.push(...htmlDiagnostics(info.content, htmlSegments, htmlServiceOf()))
    const mixed = phpMixedBlocks(info.content, info.language, info.segments)
    const lineStarts = lineStartsOf(info.content)
    for (const segment of info.segments) {
      if (segment.kind !== 'css' && segment.kind !== 'js') continue
      /* 块内混了 PHP 就跳过：掩码后的残片会让校验报 `{` 缺左花括号、字符串未终止之类的假阳性 */
      if (insideBlocks(mixed, segment)) continue
      /* 只把本段文本交给服务，位置按段首平移：段外内容本来就该是空白，没必要为每段重建整篇掩码。 */
      const text = info.content.slice(segment.start, segment.end)
      const base = positionOf(lineStarts, segment.start)
      if (segment.kind === 'css') list.push(...cssDiagnostics(text, segment.lang, base))
      else list.push(...tsDiagnostics(tsFileNameOf(info.absolute, segment.lang), text, base, info.root))
    }
  } catch (error) {
    throw new ApiError('embedded-failed', `内嵌语言服务失败：${String(error?.message ?? error)}`, 500)
  }
  list.sort((left, right) => left.line - right.line || left.column - right.column)
  const diagnostics = list.slice(0, 200)
  rememberEmbedded(cacheKey, diagnostics)
  return { diagnostics, cached: false }
}

/** HTML 段按掩码交给语言服务；掩码保持长度，偏移不用 remap。 */
function htmlDocumentOf(content, segments) {
  const masked = maskOf(content, segments, 'html')
  const service = htmlServiceOf()
  const document = TextDocument.create('inmemory://ide-embedded/page.html', 'html', 1, masked)
  return { service, document, tree: service.parseHTMLDocument(document) }
}

/**
 * 刚敲完 `>` 时该补的闭合标签（`<div>` → 光标后插 `</div>`）。
 * doTagComplete 只在「刚敲完 `>`」这一刻给结果，其余位置返回 null。
 * 返回串里带 Monaco 的 `$0` 光标标记，必须剥掉再当纯文本插入。
 */
export function tagComplete(body, env) {
  const prepared = prepare(body, env)
  const segments = segmentsCached(prepared.content, prepared.language)
  const { service, document, tree } = htmlDocumentOf(prepared.content, segments)
  let text = null
  try {
    text = service.doTagComplete(document, document.positionAt(prepared.offset), tree)
  } catch {
    text = null
  }
  if (typeof text !== 'string') return { text: null }
  const cleaned = text.replace('$0', '')
  return { text: cleaned === '' ? null : cleaned }
}

/**
 * 联动改名的区间：光标落在开标签名上时返回开/闭两段标签名（闭标签可能不存在）。
 * 客户端配合 Monaco 的 `linkedEditing: true`，改名时两处同步。
 */
export function tagRanges(body, env) {
  const prepared = prepare(body, env)
  const segments = segmentsCached(prepared.content, prepared.language)
  const { service, document, tree } = htmlDocumentOf(prepared.content, segments)
  let result = null
  try {
    result = service.findLinkedEditingRanges(document, document.positionAt(prepared.offset), tree)
  } catch {
    result = null
  }
  /* 语言服务直接返回数组（不是 `{ranges}`），老版本才包 `ranges`，两种都收 */
  const ranges = Array.isArray(result) ? result : (Array.isArray(result?.ranges) ? result.ranges : [])
  return {
    ranges: ranges
      .map((range) => ({ start: document.offsetAt(range.start), end: document.offsetAt(range.end) }))
      .filter((range) => Number.isInteger(range.start) && Number.isInteger(range.end) && range.end > range.start),
  }
}

/** 测试钩子：`phpMixedBlocks` 的判定逻辑靠它锁住（跨 PHP 段的 `<style>/<script>` 必须算混块）。 */
export const internals = {
  phpMixedBlocks,
  insideBlocks,
  tsFileNameOf,
}
