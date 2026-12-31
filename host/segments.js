/**
 * 内嵌语言块的切段工具（纯字符串处理，不依赖任何语言服务）。
 *
 * `.php` / `.html` 模板里 `<style>` 的内层是 CSS、`<script>` 的内层是 JS。
 * emmet 展开与内嵌补全都要先回答「光标落在哪一段」，但两者都不想为此外负担
 * TypeScript / CSS 服务的加载成本，所以切段逻辑单独放这里。
 */

/** 会做内嵌切段的语言（Monaco languageId）。 */
export const MARKUP_LANGUAGES = new Set(['php', 'phtml', 'ctp', 'html', 'htm', 'vue', 'svelte', 'astro'])

/** 这些语言的文件整篇就是对应语言，没有内嵌块可找。 */
export const WHOLE_FILE_KIND = {
  css: 'css',
  scss: 'css',
  less: 'css',
  javascript: 'js',
  javascriptreact: 'js',
  typescript: 'js',
  typescriptreact: 'js',
}

function pushSegment(list, kind, start, end, lang = '') {
  if (end > start) list.push({ kind, start, end, lang })
}

/** 从开标签里读 `lang="scss"` / `type="text/typescript"` 之类的方言标记。 */
function langOfOpenTag(openTag) {
  const attr = /\blang\s*=\s*["']?([\w-]+)/i.exec(openTag)
  if (attr !== null) return normalizeScriptLang(attr[1])
  const type = /\btype\s*=\s*["']?([\w/+.-]+)/i.exec(openTag)
  if (type !== null) {
    const value = type[1].toLowerCase()
    if (value.includes('typescript')) return 'ts'
  }
  return ''
}

/**
 * Astro 文件的 frontmatter 边界：开头 `---` 行与下一行 `---`/`...` 之间是 TS。
 * 返回 `{ bodyStart, bodyEnd, restStart }`；没有 frontmatter 返回 null。
 *
 * 只认整行分隔符，避免把 frontmatter 里字符串的 `---` 当成结束。
 * ponytail: 多行模板字符串里独占一行的 `---` 仍会误判；需要时再上 JS 词法状态机。
 */
function astroFrontmatter(content) {
  if (content.slice(0, 3) !== '---') return null
  const firstLineEnd = content.indexOf('\n')
  if (firstLineEnd === -1) return null
  if (content.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return null
  let lineStart = firstLineEnd + 1
  while (lineStart <= content.length) {
    let lineEnd = content.indexOf('\n', lineStart)
    if (lineEnd === -1) lineEnd = content.length
    const line = content.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---' || line === '...') {
      return {
        bodyStart: firstLineEnd + 1,
        bodyEnd: lineStart,
        restStart: lineEnd < content.length ? lineEnd + 1 : content.length,
      }
    }
    lineStart = lineEnd + 1
  }
  return null
}

/** 模板 `<script lang>` 的别名归一：typescript→ts，tsx/jsx 保留给 TS 文件名后缀。 */
export function normalizeScriptLang(lang) {
  const value = String(lang ?? '').toLowerCase()
  if (value === 'typescript') return 'ts'
  return value
}

/**
 * 从 index 起跳过一段 JS/CSS 字符串或注释，返回跳过之后的位置（没跳过任何东西返回 -1）。
 *
 * 为什么要跳：`</script>` 只在内层不是字符串/注释时才是真闭合。
 * 实测 ``const s = `</script>`;`` 这种模板字符串，正则 `/<script[\s\S]*?<\/script>/`
 * 会把闭合提前到字面量处，写回时把字符串拦腰截断，直接产出非法 JS。
 */
function skipQuotedOrComment(content, index, lang) {
  const ch = content[index]
  /* 普通 HTML `<style>` 是 CSS，`url(http://x)` 里的 `//` 不是注释；
     只有 JS 与确实支持行注释的 SCSS/LESS 才把 `//` 跳到行尾。 */
  const lineComment = lang === 'script' || lang === 'scss' || lang === 'less'
  if (lineComment && ch === '/' && content[index + 1] === '/') {
    const end = content.indexOf('\n', index + 2)
    return end === -1 ? content.length : end
  }
  if (ch === '/' && content[index + 1] === '*') {
    const end = content.indexOf('*/', index + 2)
    return end === -1 ? content.length : end + 2
  }
  const isJs = lang === 'script'
  if (ch === '"' || ch === "'" || (isJs && ch === '`')) {
    const quote = ch
    let cursor = index + 1
    while (cursor < content.length) {
      const current = content[cursor]
      if (current === '\\') {
        cursor += 2
        continue
      }
      if (current === quote) return cursor + 1
      /* 普通引号不跨行：遇到换行说明引号其实没闭合（比如 PHP 段里的 `'`），别一路吃掉整个文件 */
      if (current === '\n' && quote !== '`') return cursor
      cursor += 1
    }
    return content.length
  }
  return -1
}

/** 内嵌块用于跳过字符串/注释的方言标记：script 一律按 JS，style 仅 SCSS/LESS 认 `//`。 */
function commentLangOf(tagName, lang) {
  if (tagName === 'script') return 'script'
  return lang === 'scss' || lang === 'less' ? lang : 'style'
}

/**
 * 从 `<?` 开始找 PHP 段的结束位置（返回 `?>` 之后的位置；没有结束标记返回 limit）。
 *
 * 为什么不能用 `indexOf('?>')`：PHP 字符串、块注释、heredoc 里的 `?>` **不会**结束 PHP 模式，
 * 只有行注释（`//` `#`）里的会（PHP 的真实语义，用 php:7.4-cli 实测确认：
 * 行注释里的 `?>` 直接结束 PHP 模式（`// c ?> X<?php echo "A"; ?>` 输出 ` XA`），
 * 而块注释里的 `?>` 不结束、字符串里的 `?>` 也不结束。
 *
 * 切段用它而不是朴素正则，才能让 `$q = '?>'` 这种写法不把后面的 HTML 误划进 PHP 段。
 */
function scanPhpEnd(content, start, limit) {
  let cursor = start + 2
  while (cursor < limit) {
    const ch = content[cursor]
    if (ch === "'" || ch === '"') {
      const quote = ch
      cursor += 1
      while (cursor < limit) {
        const current = content[cursor]
        if (current === '\\') {
          cursor += 2
          continue
        }
        if (current === quote) {
          cursor += 1
          break
        }
        cursor += 1
      }
      continue
    }
    if (ch === '<' && content.startsWith('<<<', cursor)) {
      /* heredoc / nowdoc：`<<<EOT` / `<<<'EOT'`，到行首的结束标识为止 */
      const head = /^<<<[ \t]*(?:'([\w]+)'|"([\w]+)"|([\w]+))\r?\n/.exec(content.slice(cursor, cursor + 64))
      if (head !== null) {
        const label = head[1] ?? head[2] ?? head[3] ?? ''
        if (label !== '') {
          const body = cursor + head[0].length
          /* PHP 7.3+ 允许 `LABEL);` / `LABEL, 1)` 这类结束式：标识符后可以是任意非单词字符，
             只认 `;` `,` 或换行会漏配，heredoc 里的引号与 ?> 就被错当成代码。 */
          /* `^` 让空 heredoc/nowdoc 也能命中：`<<<EOT\nEOT;` 的正文起点就是结束标识本身，
             只认「换行 + 标识」会漏配，PHP 段会一路吞到文件尾，后面所有 <style>/<script> 全被当 PHP。 */
          const tail = new RegExp(`(?:\\n|^)[ \\t]*${label}(?=[^\\w]|$)`)
          const match = tail.exec(content.slice(body, limit))
          cursor = match === null ? limit : body + match.index + match[0].length
          continue
        }
      }
      cursor += 1
      continue
    }
    if (ch === '/' && content[cursor + 1] === '*') {
      const end = content.indexOf('*/', cursor + 2)
      cursor = end === -1 || end + 2 > limit ? limit : end + 2
      continue
    }
    if ((ch === '/' && content[cursor + 1] === '/') || (ch === '#' && content[cursor + 1] !== '[')) {
      /* 行注释里的 `?>` 真的会结束 PHP 模式，所以先找 `?>` 与行尾，取靠前的那个 */
      const lineEnd = content.indexOf('\n', cursor + 1)
      const stop = lineEnd === -1 || lineEnd > limit ? limit : lineEnd
      const close = content.indexOf('?>', cursor + 1)
      if (close !== -1 && close < stop) return close + 2
      cursor = stop
      continue
    }
    if (ch === '?' && content[cursor + 1] === '>') return cursor + 2
    cursor += 1
  }
  return limit
}

/** `<?php ?>` 段列表（按 start 升序、互不重叠）；`<?xml` 不算。 */
function phpRangesOf(content) {
  const ranges = []
  let cursor = 0
  while (cursor < content.length) {
    const open = content.indexOf('<?', cursor)
    if (open === -1) break
    if (/^<\?xml/i.test(content.slice(open, open + 6))) {
      cursor = open + 2
      continue
    }
    const end = scanPhpEnd(content, open, content.length)
    ranges.push([open, Math.max(open + 2, end)])
    cursor = Math.max(open + 2, end)
  }
  return ranges
}

/** offset 是否落在 [from,to) 里的任意一段。 */
function inRanges(ranges, offset) {
  for (const [from, to] of ranges) {
    if (offset >= from && offset < to) return true
    if (from > offset) break
  }
  return false
}

/** 找真正的闭合标签位置；字符串/注释里的 `</script>` 不算。 */
function findCloseTag(content, innerStart, tagName, lang, limit) {
  let cursor = innerStart
  const closePattern = `</${tagName.toLowerCase()}`
  while (cursor < limit) {
    const skipped = skipQuotedOrComment(content, cursor, lang)
    if (skipped !== -1) {
      cursor = skipped
      continue
    }
    /* PHP 段整段跳过：段里的引号/反斜杠对 JS 字符串扫描是噪声，
       `"<?php echo \"a\"; ?>"` 这种写法会把字符串状态搅乱，从而错认 `</script>`。 */
    if (content[cursor] === '<' && content[cursor + 1] === '?' && !/^<\?xml/i.test(content.slice(cursor, cursor + 6))) {
      const phpEnd = scanPhpEnd(content, cursor, limit)
      cursor = Math.max(cursor + 2, phpEnd)
      continue
    }
    if (content[cursor] === '<' && content.slice(cursor, cursor + closePattern.length).toLowerCase() === closePattern) {
      const rest = content.slice(cursor + closePattern.length, cursor + closePattern.length + 64)
      const tail = /^\s*>/.exec(rest)
      if (tail !== null) {
        const closeStart = cursor
        const closeEnd = cursor + closePattern.length + tail[0].length
        return { closeStart: Math.min(closeStart, limit), closeEnd: Math.min(closeEnd, limit) }
      }
    }
    cursor += 1
  }
  return null
}

/**
 * 从 `<` 开始找开标签真正的结束位置（返回 `>` 之后的位置，不含 `>` 则 -1）。
 *
 * 常规写法是 `/<(style|script)\b[^>]*>/`，但 `[^>]*` 碰上开标签属性里的 PHP
 * （`<script src="<?php echo $x; ?>">`）会停在 `?>` 的 `>` 上，`innerStart` 直接
 * 落进 PHP 段、甚至越过闭标签起点。内层 `slice` 于是得到空串，
 * 拼回原文时把那段 `<?php … ?>` 多复制一份，且每格式化一次再多一份（不幂等）。
 */
function scanOpenTagEnd(content, lt, limit) {
  let cursor = lt + 1
  let quote = ''
  while (cursor < limit) {
    const ch = content[cursor]
    if (quote !== '') {
      /* 属性值里的 `>` 不是开标签结尾（`<script data-x="a>b">`）；
         引号内整段跳过，包括其中可能夹的 PHP 片段。 */
      if (ch === quote) quote = ''
      cursor += 1
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cursor += 1; continue }
    if (ch === '<' && content[cursor + 1] === '?') {
      /* `<?xml` 是声明不是 PHP 代码，照常当作标签正文跳过 */
      if (/^<\?xml/i.test(content.slice(cursor, cursor + 6))) {
        cursor += 1
        continue
      }
      const close = scanPhpEnd(content, cursor, limit)
      if (close === -1 || close > limit) return -1
      cursor = close
      continue
    }
    if (ch === '>') return cursor + 1
    /* 开标签还没收尾又冒出新的 `<`：这段 HTML 本身不完整，别硬拼 */
    if (ch === '<') return -1
    cursor += 1
  }
  return -1
}

/**
 * 扫出内嵌的 `<style>` / `<script>` 块（跳过 HTML 注释、跳过 JS/CSS 字符串与注释）。
 * 返回 `[{ tag, start, end, innerStart, innerEnd, openTag }]`，`start` 含开标签、`end` 含闭标签。
 */
export function embeddedBlocks(content, from = 0, to = content.length) {
  const blocks = []
  if (typeof content !== 'string' || content === '') return blocks
  const openRe = /<(style|script)\b/iy
  let cursor = from
  while (cursor < to) {
    const lt = content.indexOf('<', cursor)
    if (lt === -1 || lt >= to) break
    /* HTML 注释：里面的 `<style>` 是死的，不能当真段（否则注释里的假 CSS 会去跑 CSS 服务） */
    if (content.startsWith('<!--', lt)) {
      const end = content.indexOf('-->', lt + 4)
      cursor = end === -1 || end + 3 > to ? to : end + 3
      continue
    }
    openRe.lastIndex = lt
    const match = openRe.exec(content)
    if (match === null || match.index >= to) {
      cursor = lt + 1
      continue
    }
    const tagName = match[1].toLowerCase()
    /* 开标签的 `>` 边界不能用 `[^>]*>` 算：`<script src="<?php echo $x ?>">`
       里的 `?>` 会被当成开标签结束，innerStart 落到 PHP 段里甚至越过闭标签，
       格式化时 `slice(innerStart, innerEnd)` 得到空串，拼回就把 `<?php ?>` 复制多份。
       改成字符级扫描，遇到 `<? … ?>` 整段跳过。 */
    const openEnd = scanOpenTagEnd(content, match.index, to)
    if (openEnd === -1) {
      cursor = lt + 1
      continue
    }
    const openTag = content.slice(match.index, openEnd)
    const lang = langOfOpenTag(openTag)
    const innerStart = openEnd
    const close = findCloseTag(content, innerStart, tagName, commentLangOf(tagName, lang), to)
    const innerEnd = close === null ? to : close.closeStart
    blocks.push({
      tag: tagName,
      start: match.index,
      end: close === null ? to : close.closeEnd,
      innerStart,
      innerEnd,
      openTag,
      lang,
    })
    cursor = close === null ? to : close.closeEnd
  }
  return blocks
}

/** 把 `[from,to]` 按 `holes` 挖空，返回剩下的子区间（挖空了返回空数组）。 */
function subtractRanges(from, to, holes) {
  const pieces = []
  let cursor = from
  for (const [holeStart, holeEnd] of holes) {
    if (holeEnd <= cursor) continue
    if (holeStart >= to) break
    if (holeStart > cursor) pieces.push([cursor, Math.min(holeStart, to)])
    cursor = Math.max(cursor, holeEnd)
    if (cursor >= to) return pieces
  }
  if (cursor < to) pieces.push([cursor, to])
  return pieces
}

/**
 * 扫出内嵌块，但**跳过 PHP 段**：`<?php ?>` 里的 `<style>` / `<script>` 是字符串字面量，
 * 不是真的内嵌块（实测 `$h = '<style>.x{color:red}</style>';` 会被拆成多行写坏 PHP 字符串）。
 *
 * 与 `embeddedBlocks(content, from, to)` 的关键区别：limit 是**整篇长度**，而不是单个 HTML 区间
 * 的末端。模板里很常见的写法是开标签跨过 PHP 段（`<script>… <?php … ?> … </script>`），
 * 只有扫整篇才能找到真正的闭标签；按单个 HTML 区间扫出来的块会被截在第一个 `?>` 上，
 * 内层 `slice` 因此漏掉后半截（诊断会把 `$('<a>')` 这类 JS 内容当标签解析，报假 `unclosedTag`）。
 */
function embeddedBlocksOutsidePhp(content, phpRanges) {
  const blocks = []
  const openRe = /<(style|script)\b/iy
  let cursor = 0
  while (cursor < content.length) {
    const lt = content.indexOf('<', cursor)
    if (lt === -1) break
    if (inRanges(phpRanges, lt)) {
      cursor = lt + 1
      continue
    }
    if (content.startsWith('<!--', lt)) {
      const end = content.indexOf('-->', lt + 4)
      cursor = end === -1 ? content.length : end + 3
      continue
    }
    openRe.lastIndex = lt
    const match = openRe.exec(content)
    if (match === null) {
      cursor = lt + 1
      continue
    }
    const tagName = match[1].toLowerCase()
    const openEnd = scanOpenTagEnd(content, match.index, content.length)
    if (openEnd === -1) {
      cursor = lt + 1
      continue
    }
    const openTag = content.slice(match.index, openEnd)
    const lang = langOfOpenTag(openTag)
    const close = findCloseTag(content, openEnd, tagName, commentLangOf(tagName, lang), content.length)
    if (close === null) {
      /* 没有闭合标签的块不算块：整篇扫的时候，截到文件尾会把后面的内容全划成 JS/CSS，
         诊断与格式化都会因此跑偏。真·未闭合的 `<script>` 由 HTML 诊断自己报。 */
      cursor = lt + 1
      continue
    }
    blocks.push({
      tag: tagName,
      start: match.index,
      end: close.closeEnd,
      innerStart: openEnd,
      innerEnd: close.closeStart,
      openTag,
      lang,
    })
    cursor = close.closeEnd
  }
  return blocks
}

/**
 * 扫出 `<?php ?>` 块，返回 `{php: [[from,to]…], html: [[from,to]…]}` 两组区间（按 start 升序、不重叠）。
 *
 * `<?php ?>` 里的 `<style>` / `<script>` 是**字符串字面量**，不是真的内嵌块。
 * 实测 `$h = '<style>.x{color:red}</style>';` 会被当成内嵌块拆成多行，直接写坏 PHP 字符串；
 * 所以底下所有扫描都必须先按 PHP 块把内容切开，只扫 PHP 之外的部分。
 */
function markupRangesOf(content, language) {
  const allowPhp = language === 'php' || language === 'phtml' || language === 'ctp'
  const php = allowPhp ? phpRangesOf(content) : []
  const html = subtractRanges(0, content.length, php)
  return { php, html }
}

/**
 * 切段。返回按 start 升序、互不重叠的 `{kind, start, end}` 列表。
 * kind ∈ php | html | css | js。
 * @param {string} content
 * @param {string} language Monaco languageId
 */
export function segmentsOf(content, language) {
  const segments = []
  if (typeof content !== 'string' || content === '') return segments
  if (language === 'astro') {
    const frontmatter = astroFrontmatter(content)
    if (frontmatter !== null) {
      pushSegment(segments, 'js', frontmatter.bodyStart, frontmatter.bodyEnd, 'ts')
      for (const segment of segmentsOf(content.slice(frontmatter.restStart), language)) {
        pushSegment(segments, segment.kind, segment.start + frontmatter.restStart, segment.end + frontmatter.restStart, segment.lang)
      }
      segments.sort((left, right) => left.start - right.start)
      return segments
    }
  }
  const whole = WHOLE_FILE_KIND[language]
  if (whole !== undefined) {
    pushSegment(segments, whole, 0, content.length)
    return segments
  }
  if (!MARKUP_LANGUAGES.has(language)) return segments
  const ranges = markupRangesOf(content, language)
  const blocks = embeddedBlocksOutsidePhp(content, ranges.php)
  /* 块可以跨 PHP 段（`<script>…<?php … ?>…</script>`），所以先按块把整篇切成
     「块内 / 块外」，块内再按 PHP 段拆成 js|css 与 php。 */
  let cursor = 0
  for (const block of blocks) {
    for (const [holeStart, holeEnd] of subtractRanges(cursor, block.start, ranges.php)) {
      pushSegment(segments, 'html', holeStart, holeEnd)
    }
    const kind = block.tag === 'style' ? 'css' : 'js'
    for (const [pieceStart, pieceEnd] of subtractRanges(block.start, block.end, ranges.php)) {
      /* 开/闭标签本身算 html，只有内层算 js|css */
      const innerFrom = Math.max(pieceStart, block.innerStart)
      const innerTo = Math.min(pieceEnd, block.innerEnd)
      if (pieceStart < innerFrom) pushSegment(segments, 'html', pieceStart, innerFrom)
      if (innerTo > innerFrom) pushSegment(segments, kind, innerFrom, innerTo, block.lang)
      if (pieceEnd > innerTo) pushSegment(segments, 'html', innerTo, pieceEnd)
    }
    cursor = block.end
  }
  for (const [from, to] of subtractRanges(cursor, content.length, ranges.php)) {
    pushSegment(segments, 'html', from, to)
  }
  for (const [from, to] of ranges.php) pushSegment(segments, 'php', from, to)
  segments.sort((left, right) => left.start - right.start)
  return segments
}

/**
 * 只扫 PHP 段**之外**的内嵌 `<style>` / `<script>` 块。
 *
 * 格式化必须用这个而不是 `embeddedBlocks(content)`：后者会把 PHP 字符串里的
 * `'<style>…</style>'` 当成真的内嵌块展开，把 PHP 字符串拆成多行（实测会写坏代码）。
 *
 * @param {string} content
 * @param {string} language Monaco languageId（决定要不要先切 PHP 段）
 */
export function markupBlocks(content, language) {
  const blocks = []
  if (typeof content !== 'string' || content === '') return blocks
  if (!MARKUP_LANGUAGES.has(language)) return embeddedBlocks(content)
  const ranges = markupRangesOf(content, language)
  /* 与 segmentsOf 同一口径（整篇扫、跳过 PHP 段），否则格式化看到的块边界
     与补全/诊断看到的段边界会不一致：`<script>…<?php … ?>…</script>` 一边只整理前半截。 */
  return embeddedBlocksOutsidePhp(content, ranges.php)
}

/** 光标（字符偏移）落在哪一段。越界时取最近的段。
 *
 * 段区间是**左闭右开**（`[start, end)`，见 pushSegment），但光标位置在边界上时
 * 两侧都说得通，所以按「谁更有用」定归属：
 * - 边界之后是内嵌段（html → css/js/php）：光标刚敲完 `<style>`，接下来写的是 CSS；
 * - 边界之后是 html（css/js/php → html）：光标紧贴闭合标签，`df|</style>` 里的 `df` 仍是 CSS。
 * 只把 `<=` 改成 `<` 会让第二种情况退化（`<style>df</style>` 在 offset 9 不再按 CSS 展开），
 * 保持 `<=` 则第一种情况错（实测 offset 7 返回 html，进 `<style>` 后补全不出 CSS 属性）。
 */
export function kindAt(segments, offset) {
  let last = 'text'
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment.start > offset) break
    if (offset < segment.end) return segment.kind
    if (offset === segment.end) {
      /* 段尾即下一段段首。下一段仍是 html 说明是收尾标签，留在当前段。 */
      const next = segments[index + 1]
      if (next === undefined || next.kind === 'html') return segment.kind
      return next.kind
    }
    last = segment.kind
  }
  return last
}

/** 只保留 kinds 里的段，其余字符替换成空格（换行保留），长度不变。 */
export function maskOf(content, segments, kinds) {
  const keep = new Set(Array.isArray(kinds) ? kinds : [kinds])
  const chars = new Array(content.length)
  for (let index = 0; index < content.length; index += 1) {
    chars[index] = content[index] === '\n' ? '\n' : ' '
  }
  for (const segment of segments) {
    if (!keep.has(segment.kind)) continue
    for (let index = segment.start; index < segment.end; index += 1) chars[index] = content[index]
  }
  return chars.join('')
}
