/**
 * 18-markdown：Markdown 安全渲染（零依赖、纯函数）。
 *
 * 只产出转义后的 HTML：原始 HTML 一律按文本显示，URL 只放行 http/https/mailto
 * 与站内相对路径，避免 README 里的脚本进入 IDE 页面执行。返回值交给预览层
 * 的 dangerouslySetInnerHTML，因此所有文本与属性都必须经过 esc()。
 */
  G.markdown = (() => {
    const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESC[ch])

    function safeUrl(raw, kind) {
      const value = String(raw ?? '').trim()
      if (value === '') return null
      const compact = value.replace(/[\u0000-\u0020\u007f]+/g, '')
      /* 拒绝协议相对地址（//host、\\\\host），避免把站内链接变成外部页面。 */
      if (/^[\\/]{2}/.test(compact)) return null
      const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact)
      if (scheme !== null) {
        const name = scheme[1].toLowerCase()
        if (name === 'http' || name === 'https') return value
        if (name === 'mailto' && kind === 'link') return value
        return null
      }
      return value
    }

    /* 解析 [label](dest "title")；text[i] 必须指向 '['。返回结束位置为 ')' 后一位。 */
    function parseBracket(text, i) {
      let depth = 0
      let j = i
      /* 未闭合的 '[' 必须有上界，否则 O(n²) 全段扫描；句子级链接不可能跨越 4096 字符 */
      const labelEnd = Math.min(text.length, i + 4096)
      for (; j < labelEnd; j++) {
        const ch = text[j]
        if (ch === '\\') { j++; continue }
        if (ch === '[') depth++
        else if (ch === ']') {
          depth--
          if (depth === 0) break
        }
      }
      if (j >= labelEnd || text[j + 1] !== '(') return null
      const label = text.slice(i + 1, j)
      let k = j + 2
      let parens = 0
      let end = -1
      /* 同理，目标地址扫描也要有上界 */
      const destEnd = Math.min(text.length, k + 4096)
      for (; k < destEnd; k++) {
        const ch = text[k]
        if (ch === '\\') { k++; continue }
        if (ch === '(') parens++
        else if (ch === ')') {
          if (parens === 0) { end = k; break }
          parens--
        }
      }
      if (end < 0) return null
      const inner = text.slice(j + 2, end).trim()
      let dest = inner
      let title = ''
      if (inner.startsWith('<')) {
        const close = inner.indexOf('>')
        if (close > 0) {
          dest = inner.slice(1, close)
          title = inner.slice(close + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
        }
      } else {
        const titled = /^(\S+)\s+(["'])(.*)\2$/.exec(inner)
        if (titled !== null) {
          dest = titled[1]
          title = titled[3]
        }
      }
      return { label, dest, title, end: end + 1 }
    }

    function findClose(text, from, marker) {
      for (let j = from; j < text.length; j++) {
        const ch = text[j]
        if (ch === '\\') { j++; continue }
        if (ch === '`') {
          let run = 1
          while (text[j + run] === '`') run++
          const fence = '`'.repeat(run)
          const close = text.indexOf(fence, j + run)
          if (close !== -1) { j = close + run - 1; continue }
        }
        if (text.startsWith(marker, j)) {
          if (marker.length === 1 && text[j + 1] === marker) { j++; continue }
          return j
        }
      }
      return -1
    }

    function inline(text, ctx, depth) {
      if (depth > 8) return esc(text)
      let out = ''
      let i = 0
      while (i < text.length) {
        const ch = text[i]
        if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~>|]/.test(text[i + 1])) {
          out += esc(text[i + 1])
          i += 2
          continue
        }
        if (ch === '`') {
          let run = 1
          while (text[i + run] === '`') run++
          const fence = '`'.repeat(run)
          const close = text.indexOf(fence, i + run)
          if (close !== -1) {
            let code = text.slice(i + run, close)
            if (code.length > 1 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1)
            out += `<code>${esc(code)}</code>`
            i = close + run
            continue
          }
        }
        if ((ch === '!' && text[i + 1] === '[') || ch === '[') {
          const start = ch === '!' ? i + 1 : i
          const link = parseBracket(text, start)
          if (link !== null) {
            if (ch === '!') {
              const src = safeUrl(link.dest, 'image')
              const resolved = src === null ? null : (typeof ctx.resolveImage === 'function' ? ctx.resolveImage(src) : src)
              if (resolved !== null && resolved !== undefined && resolved !== '') {
                out += `<img src="${esc(resolved)}" alt="${esc(link.label)}"${link.title !== '' ? ` title="${esc(link.title)}"` : ''}>`
              } else {
                out += esc(link.label)
              }
            } else {
              const label = inline(link.label, ctx, depth + 1)
              const href = safeUrl(link.dest, 'link')
              const resolved = href === null ? null : (typeof ctx.resolveLink === 'function' ? ctx.resolveLink(href) : href)
              if (resolved !== null && resolved !== undefined && resolved !== '') {
                const anchor = String(resolved).startsWith('#')
                  ? ` href="${esc(resolved)}"`
                  : ` href="${esc(resolved)}" target="_blank" rel="noopener noreferrer"`
                out += `<a${anchor}${link.title !== '' ? ` title="${esc(link.title)}"` : ''}>${label}</a>`
              } else {
                out += label
              }
            }
            i = link.end
            continue
          }
        }
        /* 三重标记先处理：`***foo***` 若先走双标记分支，`**` 会吃到尾部 `***` 的前两个字符，
           输出 `<strong>*foo</strong>**`。 */
        if ((ch === '*' || ch === '_') && text[i + 1] === ch && text[i + 2] === ch
          && !(ch === '_' && /[A-Za-z0-9]/.test(text[i - 1] ?? '') && /[A-Za-z0-9]/.test(text[i + 3] ?? ''))) {
          const marker = ch + ch + ch
          const close = findClose(text, i + 3, marker)
          if (close > i + 3) {
            const inner = text.slice(i + 3, close)
            if (inner.trim() !== '') {
              out += `<strong><em>${inline(inner, ctx, depth + 1)}</em></strong>`
              i = close + 3
              continue
            }
          }
        }
        if (ch === '*' || ch === '_') {
          const double = text[i + 1] === ch
          const marker = double ? ch + ch : ch
          if (ch === '_' && /[A-Za-z0-9]/.test(text[i - 1] ?? '') && /[A-Za-z0-9]/.test(text[i + marker.length] ?? '')) {
            out += esc(ch)
            i++
            continue
          }
          const close = findClose(text, i + marker.length, marker)
          if (close > i + marker.length) {
            const inner = text.slice(i + marker.length, close)
            if (inner.trim() !== '') {
              const tag = double ? 'strong' : 'em'
              out += `<${tag}>${inline(inner, ctx, depth + 1)}</${tag}>`
              i = close + marker.length
              continue
            }
          }
        }
        if (ch === '~' && text[i + 1] === '~') {
          const close = findClose(text, i + 2, '~~')
          if (close > i + 2) {
            const inner = text.slice(i + 2, close)
            if (inner.trim() !== '') {
              out += `<del>${inline(inner, ctx, depth + 1)}</del>`
              i = close + 2
              continue
            }
          }
        }
        if (ch === '\n') {
          out += '<br>'
          i++
          continue
        }
        out += esc(ch)
        i++
      }
      return out
    }

    const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
    const TABLE_DELIM_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/

    function isBlockStart(lines, i) {
      const line = lines[i]
      if (/^ {0,3}(`{3,}|~{3,})/.test(line)) return true
      if (/^ {0,3}#{1,6}\s+/.test(line)) return true
      if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true
      if (/^ {0,3}>/.test(line)) return true
      if (LIST_RE.test(line)) return true
      return i + 1 < lines.length && line.includes('|') && TABLE_DELIM_RE.test(lines[i + 1])
    }

    function splitRow(line) {
      let text = line.trim()
      if (text.startsWith('|')) text = text.slice(1)
      if (text.endsWith('|')) text = text.slice(0, -1)
      /* 转义的 \| 是单元格内的字面竖线，不能当列分隔符；哨兵替换后再拆，最后还原给 inline 去转义 */
      const sentinel = '\u0000'
      return text.replace(/\\\|/g, sentinel).split('|').map((cell) => cell.trim().split(sentinel).join('\\|'))
    }

    /* 标题锚点沿用 GitHub 的 slug 规则（小写、保留中文/字母数字、空格转连字符），重复标题追加 -1、-2。 */
    function headingSlug(text, ctx) {
      const base = text
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[`*_~]/g, '')
        .replace(/<[^>]*>/g, '')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .replace(/\s+/g, '-')
      const counts = ctx._headingIds ?? (ctx._headingIds = new Map())
      const count = counts.get(base) ?? 0
      counts.set(base, count + 1)
      return count === 0 ? base : `${base}-${count}`
    }

    function blocks(lines, ctx) {
      let out = ''
      let i = 0
      while (i < lines.length) {
        const line = lines[i]
        if (/^\s*$/.test(line)) { i++; continue }
        const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
        if (fence !== null) {
          const marker = fence[1]
          const closeRe = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`)
          const lang = fence[2].trim().split(/\s+/)[0].replace(/[^A-Za-z0-9_+-]/g, '')
          const code = []
          i++
          while (i < lines.length && !closeRe.test(lines[i])) { code.push(lines[i]); i++ }
          if (i < lines.length) i++
          out += `<pre><code${lang !== '' ? ` class="language-${esc(lang)}"` : ''}>${esc(code.join('\n'))}</code></pre>\n`
          continue
        }
        const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
        if (heading !== null) {
          const level = heading[1].length
          const id = headingSlug(heading[2], ctx)
          out += `<h${level}${id === '' ? '' : ` id="${esc(id)}"`}>${inline(heading[2], ctx, 0)}</h${level}>\n`
          i++
          continue
        }
        if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { out += '<hr>\n'; i++; continue }
        if (/^ {0,3}>/.test(line)) {
          const quote = []
          while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
            quote.push(lines[i].replace(/^ {0,3}>\s?/, ''))
            i++
          }
          out += `<blockquote>${blocks(quote, ctx)}</blockquote>\n`
          continue
        }
        if (i + 1 < lines.length && line.includes('|') && TABLE_DELIM_RE.test(lines[i + 1])) {
          const header = splitRow(line)
          const aligns = splitRow(lines[i + 1]).map((cell) => {
            const left = cell.startsWith(':')
            const right = cell.endsWith(':')
            return left && right ? 'center' : right ? 'right' : left ? 'left' : ''
          })
          const cellHtml = (tag, cell, col) => {
            const align = aligns[col] ?? ''
            return `<${tag}${align !== '' ? ` style="text-align:${align}"` : ''}>${inline(cell, ctx, 0)}</${tag}>`
          }
          out += `<table><thead><tr>${header.map((cell, col) => cellHtml('th', cell, col)).join('')}</tr></thead><tbody>`
          i += 2
          while (i < lines.length && !/^\s*$/.test(lines[i]) && lines[i].includes('|')) {
            const row = splitRow(lines[i])
            out += `<tr>${header.map((_, col) => cellHtml('td', row[col] ?? '', col)).join('')}</tr>`
            i++
          }
          out += '</tbody></table>\n'
          continue
        }
        const first = LIST_RE.exec(line)
        if (first !== null) {
          const baseIndent = first[1].length
          const ordered = /^\d/.test(first[2])
          const items = []
          let j = i
          while (j < lines.length) {
            const current = lines[j]
            if (/^\s*$/.test(current)) {
              let k = j + 1
              while (k < lines.length && /^\s*$/.test(lines[k])) k++
              if (k < lines.length && /^\s*/.exec(lines[k])[0].length > baseIndent) {
                items[items.length - 1].push('')
                j++
                continue
              }
              break
            }
            const match = LIST_RE.exec(current)
            const indent = /^\s*/.exec(current)[0].length
            if (match !== null && indent === baseIndent) {
              if (/^\d/.test(match[2]) !== ordered && items.length > 0) break
              items.push([match[3]])
              j++
              continue
            }
            if (indent > baseIndent && items.length > 0) {
              items[items.length - 1].push(current.slice(Math.min(indent, baseIndent + 2)))
              j++
              continue
            }
            break
          }
          if (items.length === 0) break
          out += ordered ? '<ol>\n' : '<ul>\n'
          for (const item of items) {
            let task = ''
            const todo = /^\[([ xX])\]\s+(.*)$/.exec(item[0])
            if (todo !== null) {
              /* 禁用复选框不参与焦点，需显式可访问名称；任务文本去内联标记并转义后作名称 */
              const label = todo[2].replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*~]/g, '').trim() || (typeof G.t === 'function' ? G.t('markdown.taskItem') : '任务')
              task = `<input type="checkbox" disabled aria-label="${esc(label)}"${todo[1] !== ' ' ? ' checked' : ''}> `
              item[0] = todo[2]
            }
            out += `<li>${task}${blocks(item, ctx).trim()}</li>\n`
          }
          out += ordered ? '</ol>\n' : '</ul>\n'
          i = j
          continue
        }
        const paragraph = [line]
        i++
        while (i < lines.length && !/^\s*$/.test(lines[i]) && !isBlockStart(lines, i)) {
          paragraph.push(lines[i])
          i++
        }
        out += `<p>${inline(paragraph.join('\n'), ctx, 0)}</p>\n`
      }
      return out
    }

    function render(source, options) {
      const lines = String(source ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').split('\n')
      return blocks(lines, { ...(options !== null && options !== undefined ? options : {}), _headingIds: new Map() })
    }

    function isMarkdownPath(path) {
      return /\.(?:md|markdown|mdx)$/i.test(String(path ?? ''))
    }

    /** 把 Markdown 相对路径按当前文档目录消解成项目相对路径；越出项目根返回 null。 */
    function resolveRelative(mdPath, raw) {
      let clean = raw.split('#')[0].split('?')[0]
      try { clean = decodeURIComponent(clean) } catch { /* 保留原始编码 */ }
      const segments = clean.startsWith('/') ? [] : String(mdPath ?? '').split('/').slice(0, -1)
      for (const part of clean.replace(/^\/+/, '').split('/')) {
        if (part === '' || part === '.') continue
        if (part === '..') {
          if (segments.length === 0) return null
          segments.pop()
        } else {
          segments.push(part)
        }
      }
      return segments.length === 0 ? null : segments.join('/')
    }

    /** 把 Markdown 里的相对图片路径解析到项目资产 URL；越出项目根或危险协议返回 null。 */
    function resolveImage(root, mdPath, src, revision) {
      const raw = String(src ?? '').trim()
      if (raw === '') return null
      if (/^https?:\/\//i.test(raw)) return raw
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null
      const path = resolveRelative(mdPath, raw)
      return path === null ? null : G.projectAssetUrl(root, path, revision)
    }

    /* 预览内相对链接交给 IDE 打开：外链/锚点原样返回，危险协议或越出项目根返回 null。 */
    function resolvePreviewLink(mdPath, href) {
      const raw = String(href ?? '').trim()
      if (raw === '') return null
      if (raw.startsWith('#')) return raw
      const compact = raw.replace(/[\u0000-\u0020\u007f]+/g, '')
      if (/^[\\/]{2}/.test(compact)) return null
      const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact)
      if (scheme !== null) {
        const name = scheme[1].toLowerCase()
        return name === 'http' || name === 'https' || name === 'mailto' ? raw : null
      }
      return resolveRelative(mdPath, raw)
    }

    return { render, isMarkdownPath, resolveImage, resolvePreviewLink, escapeHtml: esc }
  })()
