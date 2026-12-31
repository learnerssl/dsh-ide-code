/**
 * Emmet 缩写展开（HTML / CSS / SCSS / Less / JSX / TSX / Vue / Svelte）。
 *
 * 纯函数，不碰文件系统：客户端把「光标位置 + 整篇文本 + 语言」传进来，
 * 这里只回答「缩写在哪儿、展开成什么」。把 emmet 放 Host 侧是因为它 173 KB，
 * 塞进浏览器 bundle 会让 client.js 再涨一大截，而客户端只需要一行替换结果。
 */
import { extract, markup, resolveConfig, stylesheet } from 'emmet'
import ts from 'typescript'
import { getDefaultCSSDataProvider } from 'vscode-css-languageservice'
import { ApiError } from './context.js'
import { kindAt, segmentsOf } from './segments.js'

/** 语法名 → emmet 的 syntax。不在表里的语言一律不支持。 */
/* 模板语言（php / html / vue / svelte）不进这张表：它们的 `<style>` / `<script>` 里要按段
   换成 css / jsx，整篇直接定死成 html 会让 `.html` 文件的 `<style>` 里 `df` 展开成
   标签而不是 `display: flex;`（实测）。其余语言整篇只有一种语法。 */
const SYNTAX_OF_LANGUAGE = {
  css: 'css',
  scss: 'scss',
  less: 'less',
  javascript: 'jsx',
  javascriptreact: 'jsx',
  typescript: 'tsx',
  typescriptreact: 'tsx',
}

/** 样式表语法走 stylesheet 解析，其余走 markup。 */
const STYLESHEET_SYNTAXES = new Set(['css', 'scss', 'less', 'sass', 'stylus'])

/** 这些语言默认按 markup 解析（jsx/tsx 里也可能写 CSS，但默认给标签更常用）。 */
function typeOfSyntax(syntax) {
  return STYLESHEET_SYNTAXES.has(syntax) ? 'stylesheet' : 'markup'
}

/** JSX/TSX 专属语法节点：只有光标落在这些节点覆盖的位置里，才允许按 JSX 展开/包裹。 */
const JSX_CONTEXT_KINDS = new Set([
  ts.SyntaxKind.JsxText,
  ts.SyntaxKind.JsxTextAllWhiteSpaces,
  ts.SyntaxKind.JsxAttribute,
  ts.SyntaxKind.JsxAttributes,
  ts.SyntaxKind.JsxOpeningElement,
  ts.SyntaxKind.JsxSelfClosingElement,
  ts.SyntaxKind.JsxClosingElement,
  ts.SyntaxKind.JsxOpeningFragment,
  ts.SyntaxKind.JsxClosingFragment,
  ts.SyntaxKind.JsxSpreadAttribute,
  ts.SyntaxKind.JsxNamespacedName,
  ts.SyntaxKind.JsxElement,
  ts.SyntaxKind.JsxFragment,
])

/**
 * 当前 offset 是否落在确定的 JSX/TSX 标记位置（标签子节点 / 属性 / 标签本身）。
 * 普通 JS/TS 的 `console.log`、`foo.bar` 会被 emmet 的 jsx 解析器当成带 class 的标签，
 * 所以不能在非 JSX 上下文里展开；`{foo}` 这种 JSX 表达式内部仍按 JS 处理，不算确定位置。
 */
function isInJsxContext(content, language, offset, syntax) {
  let localContent = content
  let localOffset = offset
  try {
    const segments = segmentsOf(content, language)
    const segment = segments.find((item) => item.kind === 'js' && offset >= item.start && offset <= item.end)
    if (segment !== undefined) {
      localContent = content.slice(segment.start, segment.end)
      localOffset = offset - segment.start
    }
  } catch {
    /* 切段失败时按整篇内容判断，宁可保守拒绝 */
  }
  let sourceFile
  try {
    const tsx = syntax === 'tsx'
    sourceFile = ts.createSourceFile(
      tsx ? 'emmet.tsx' : 'emmet.jsx',
      localContent,
      ts.ScriptTarget.Latest,
      true,
      tsx ? ts.ScriptKind.TSX : ts.ScriptKind.JSX,
    )
  } catch {
    return false
  }
  let tightest = null
  const visit = (node) => {
    const start = node.getStart(sourceFile)
    if (localOffset < start || localOffset > node.end) return
    if (tightest === null || node.end - start <= tightest.end - tightest.getStart(sourceFile)) tightest = node
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  let node = tightest
  while (node !== null && node !== undefined) {
    if (node.kind === ts.SyntaxKind.JsxExpression) return false
    if (JSX_CONTEXT_KINDS.has(node.kind)) return true
    node = node.parent
  }
  return false
}

/** HTML 已知标签 + 常见 Emmet 缩写前缀。
 *  用途：Emmet 会把任何单词都当标签展开（`hello` → `<hello></hello>`），
 *  所以「纯字母且不带任何操作符」的缩写在表内才展开，否则交回原生 Tab。 */
const KNOWN_TAGS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
  'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup',
  'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label',
  'legend', 'li', 'link', 'main', 'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript',
  'object', 'ol', 'optgroup', 'option', 'output', 'p', 'picture', 'pre', 'progress', 'q', 'rp',
  'rt', 'ruby', 's', 'samp', 'script', 'section', 'select', 'slot', 'small', 'source', 'span',
  'strong', 'style', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'template', 'textarea',
  'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
  'svg', 'path', 'g', 'use', 'defs', 'circle', 'rect', 'line', 'polygon',
])

/** Emmet 缩写里出现这些字符，就说明用户明确在写缩写，不必查表。 */
/* 裸 `:` 不算缩写提示：`note:` 这类正文（含 YAML/JSON 键、Markdown 行尾冒号）会被当成
    缩写，Tab 直接把它改写成 `<note:></note:>`。冒号后还有字符（`input:checkbox`）才算缩写。 */
const ABBREVIATION_HINTS = /[>+^*)][\s\S]*|[*.#$\[\]{}|@]|:\S|\d/

/** markup 缩写是否值得展开。syntax 用来区分 html 文本与 jsx 组件名。 */
function plausibleMarkup(abbreviation, syntax) {
  /* 以 `>` 结尾说明光标停在「已经是标签」的文本末尾：`<!DOCTYPE html>` 的 `html>`、
     `<div>` 的 `div>` 都会被 extract 当成「父元素 + 子元素」的缩写，展开成
     `<!DOCTYPE <html></html>` 这种垃圾。没人会以 `div>` 的形式主动写缩写。 */
  if (abbreviation.endsWith('>')) return false
  /* 以数字开头不是缩写：`ABBREVIATION_HINTS` 里的 `\d` 是为了 `div*3` / `h2` / `w100`
     这类带数字的构造，但裸 `1`、`1.5` 也命中，实测 `const a = 1` 在末尾按 Tab 会展开成
     `<1></1>`、html 里的 `1.5` 变成 `<1 class="5">`。合法的 markup 缩写都以字母或 `!` 开头。 */
  if (/^\d/.test(abbreviation)) return false
  /* `Hello.` / `Text.` 是正文句尾，不是缩写：Emmet 会给它补 class=""。
     PascalCase 在 jsx/tsx 里是组件（必须展开），在 html 正文里只是大写单词。 */
  if (abbreviation.endsWith('.')) return false
  if (syntax === 'html' && /^[A-Z]/.test(abbreviation)) return false
  if (ABBREVIATION_HINTS.test(abbreviation)) return true
  /* PascalCase 当组件名（Vue / Svelte / React 习惯） */
  if (/^[A-Z][A-Za-z0-9]*$/.test(abbreviation)) return true
  return KNOWN_TAGS.has(abbreviation.toLowerCase())
}

/** 光标是否落在「已经是标签的文本」里。
 *  Emmet 的 extract 只在光标前找缩写、完全不看上下文，实测把光标放到
 *  `<!DOCTYPE html>` 的 `html>` 后面按 Tab 会把它改成 `<!DOCTYPE <html></html>`；
 *  同理 `</div>`、`<img src="x">` 这类已闭合的标签行也可能被误认成缩写。
 *  所以只要光标紧挨着还在一个 `<...>` 标签内部，就一律不展开。 */
function insideOpenTag(content, offset) {
  const before = content.slice(0, Math.max(0, Math.min(offset, content.length)))
  const lastOpen = before.lastIndexOf('<')
  if (lastOpen === -1) return false
  const lastClose = before.lastIndexOf('>')
  return lastOpen > lastClose
}

/** CSS 属性名白名单：来自 CSS 语言服务的属性数据，懒加载一次。
 *  Emmet 对不认识的属性名和「合法但没默认值」的缩写（bdrs → border-radius: ;）
 *  都产出空值，只有属性名白名单能把两者分开。 */
let cssPropertyNames = null
function knownCssProperty(rawName) {
  if (cssPropertyNames === null) {
    cssPropertyNames = new Set()
    try {
      const provider = getDefaultCSSDataProvider()
      for (const property of provider.provideProperties()) {
        if (typeof property?.name === 'string' && property.name !== '') cssPropertyNames.add(property.name.toLowerCase())
      }
    } catch {
      /* 数据源异常时退化为只放行带默认值的展开，宁可少展开也不乱展开 */
    }
  }
  return rawName.startsWith('-') || cssPropertyNames.has(rawName.toLowerCase())
}

/** stylesheet 缩写是否值得展开。
 *  Emmet 对不认识的属性名会产出 `hello: ;`（值为空）；合法但无默认值的缩写
 *  （bdrs / bdsp / animn）同样产出空值，用属性名白名单区分，不能一律拒绝。 */
function plausibleStylesheet(abbreviation, expanded) {
  if (typeof expanded !== 'string' || expanded === '') return false
  /* 行尾就是冒号（`foo:`）时用户在写声明，不是缩写：Emmet 模糊匹配会把拼错的属性名
     换成别的属性（`foo:` → `font: optional;`），静默写入错误声明比不展开更糟。 */
  if (abbreviation.endsWith(':')) return false
  const emptyValue = /^([^:]*):\s*;\s*$/.exec(expanded)
  if (emptyValue === null) return true
  return knownCssProperty(emptyValue[1].trim())
}

function syntaxOf(language) {
  return typeof language === 'string' && Object.hasOwn(SYNTAX_OF_LANGUAGE, language)
    ? SYNTAX_OF_LANGUAGE[language]
    : null
}

/** 内嵌块（`.php` 里的 `<style>` / `<script>`）→ 段类型对应的 emmet 语法。
 *  php 段不展开：PHP 里按 Tab 应该缩进，不能被当成 HTML 缩写。 */
const SYNTAX_OF_SEGMENT = { html: 'html', css: 'css', js: 'jsx' }

/**
 * 选语法：整篇就是该语言的直接用；模板语言则按光标所在内嵌块决定。
 * 返回 `{ syntax, segment }`，不支持的组合返回 syntax = null。
 */
function resolveSyntax(language, content, offset) {
  const direct = syntaxOf(language)
  if (direct !== null) return { syntax: direct, segment: null }
  const segments = segmentsOf(content, language)
  if (segments.length === 0) return { syntax: null, segment: null }
  const segment = kindAt(segments, offset)
  return { syntax: SYNTAX_OF_SEGMENT[segment] ?? null, segment }
}

/**
 * 展开缩写。返回 `{ content, start, end, abbreviation, expanded }`：
 * - start/end 是相对于整篇文本「被替换区间」的偏移（end 不含）
 * - 没有可展开的缩写时返回 `{ content: null, abbreviation: null }`，不算错误
 */
export function expand(body) {
  const language = typeof body?.language === 'string' ? body.language : ''
  const content = typeof body?.content === 'string' ? body.content : ''
  const offset = Number(body?.offset)
  if (!Number.isInteger(offset) || offset < 0 || offset > content.length) {
    throw new ApiError('bad-offset', '光标位置无效', 400)
  }
  /* 空文档要放在「语言是否支持」之前判断：模板语言（html/php/vue/svelte）的语法由
     内嵌段决定，空内容切不出任何段，`resolveSyntax` 只能返回 null。若先判语言，
     新建空 HTML 文件按 Tab 会弹「不支持 Emmet 缩写的语言：html」（实测）。
     空白内容（`'   '`）会切出 html 段，自然走到 no-abbreviation，两者口径一致。 */
  if (content === '') {
    return { content: null, abbreviation: null, start: offset, end: offset, segment: null, reason: 'empty-document' }
  }
  if (syntaxOf(language) === null && segmentsOf(content, language).length === 0) {
    throw new ApiError('unsupported-language', `不支持 Emmet 缩写的语言：${language === '' ? '(空)' : language}`, 400)
  }
  const { syntax, segment } = resolveSyntax(language, content, offset)
  if (syntax === null) {
    /* 模板语言但光标在 PHP 段里：不是错误，交回原生 Tab */
    return { content: null, abbreviation: null, start: offset, end: offset, segment, reason: 'php-block' }
  }
  if (typeOfSyntax(syntax) === 'markup' && insideOpenTag(content, offset)) {
    /* 光标还在一个没闭合的标签里（`<div class="x"` 的中间、`<img src="a"` 的属性值），
       此时按 Tab 的本意是缩进或接受补全，不是写缩写 */
    return { content: null, abbreviation: null, start: offset, end: offset, segment, reason: 'inside-open-tag' }
  }
  if ((syntax === 'jsx' || syntax === 'tsx') && !isInJsxContext(content, language, offset, syntax)) {
    /* 普通 JS/TS 代码里的点式成员访问（console.log / foo.bar）不是 JSX 缩写 */
    return { content: null, abbreviation: null, start: offset, end: offset, segment, skipped: true, reason: 'not-jsx-context' }
  }

  const type = typeOfSyntax(syntax)
  let found
  try {
    found = extract(content, offset, { type, syntax })
  } catch (error) {
    throw new ApiError('emmet-failed', `Emmet 解析失败：${String(error?.message ?? error).split('\n')[0]}`, 422)
  }
  if (!found || typeof found.abbreviation !== 'string' || found.abbreviation === '') {
    return { content: null, abbreviation: null, start: offset, end: offset, segment, reason: 'no-abbreviation' }
  }

  let expanded
  try {
    /* 必须显式给 type：不给的话 resolveConfig 会把 css 当成 markup 解析，
       展开时在 `compat[content='${1:ie=edge}']` 这段 snippet 上抛 ScannerError。 */
    const config = resolveConfig({ syntax, type })
    expanded = type === 'stylesheet'
      ? stylesheet(found.abbreviation, config)
      : markup(found.abbreviation, config)
  } catch (error) {
    throw new ApiError('emmet-failed', `Emmet 展开失败：${String(error?.message ?? error).split('\n')[0]}`, 422)
  }
  if (typeof expanded !== 'string' || expanded === '') {
    return { content: null, abbreviation: found.abbreviation, start: found.start, end: found.end, segment, reason: 'empty-expansion' }
  }
  /* Emmet 会把任意单词当标签/属性展开，这里过滤掉「用户其实只想打这个单词」的情况 */
  const plausible = type === 'stylesheet'
    ? plausibleStylesheet(found.abbreviation, expanded)
    : plausibleMarkup(found.abbreviation, syntax)
  if (!plausible) {
    return { content: null, abbreviation: found.abbreviation, start: found.start, end: found.end, segment, skipped: true, reason: 'not-plausible' }
  }

  return {
    content: expanded,
    abbreviation: found.abbreviation,
    start: found.start,
    end: found.end,
  }
}

/** 选区塞进缩写的占位符。必须是不可能出现在源码里的串，否则替换会误伤正文。 */
const WRAP_TOKEN = '@@IDE_WRAP@@'

/**
 * 用缩写包裹选区：`div` + 选区 `hello` → `<div>hello</div>`。
 *
 * emmet 没有 `wrapWithAbbreviation`（那是 vscode-emmet-helper 的封装），等价做法是把
 * 选区当成 `{文本}` 内容节点塞进缩写里再展开：`div{@@IDE_WRAP@@}`。
 * 多副本缩写（`ul>li*3`）只认第一处占位，其余副本只有标签、没有内容，这是可接受的语义。
 * 样式表不支持包裹（`{...}` 在 CSS 语法里是非法字符，emmet 直接抛 ScannerError）。
 */
export function wrap(body) {
  const language = typeof body?.language === 'string' ? body.language : ''
  const content = typeof body?.content === 'string' ? body.content : ''
  const start = Number(body?.start)
  const end = Number(body?.end)
  const abbreviation = typeof body?.abbreviation === 'string' ? body.abbreviation.trim() : ''
  if (abbreviation === '') throw new ApiError('no-abbreviation', '缩写不能为空', 400)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > content.length) {
    throw new ApiError('bad-range', '选区范围无效', 400)
  }
  const selected = content.slice(start, end)
  const { syntax, segment } = resolveSyntax(language, content, start)
  if (syntax === null) throw new ApiError('unsupported-language', `不支持 Emmet 包裹的语言：${language}`, 400)
  if (typeOfSyntax(syntax) !== 'markup') {
    throw new ApiError('unsupported-syntax', 'Emmet 包裹只支持 HTML / JSX 类语言', 400)
  }
  if ((syntax === 'jsx' || syntax === 'tsx') && !isInJsxContext(content, language, start, syntax)) {
    throw new ApiError('not-jsx-context', '当前位置不是 JSX/TSX 标记区域，不能按 Emmet 包裹', 400)
  }
  /* 缩写里已经带 `{...}` 内容节点时再拼一个会变成兄弟节点，用户写错就该报错而不是静默 */
  if (/[{}]/.test(abbreviation)) throw new ApiError('bad-abbreviation', '缩写里不能再包含内容节点 {}', 400)
  let expanded
  try {
    expanded = markup(`${abbreviation}{${WRAP_TOKEN}}`, resolveConfig({ syntax, type: 'markup' }))
  } catch (error) {
    throw new ApiError('emmet-failed', `Emmet 包裹失败：${String(error?.message ?? error).split('\n')[0]}`, 422)
  }
  if (typeof expanded !== 'string' || expanded === '') {
    throw new ApiError('emmet-failed', 'Emmet 展开结果为空', 422)
  }
  const count = expanded.split(WRAP_TOKEN).length - 1
  if (count < 1) throw new ApiError('emmet-failed', '缩写没有可包裹的位置', 422)
  /* 只保留第一处承载选区，其余占位删掉（`li*3` 的另外两个 li 保持空） */
  let first = true
  const output = expanded.split(WRAP_TOKEN).map((piece) => {
    if (first) {
      first = false
      return piece + selected
    }
    return piece
  }).join('')
  return { content: output, abbreviation, segment, copies: count }
}
