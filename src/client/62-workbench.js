/**
 * 62-workbench：通用弹出选择器（⌘P 快速打开 / ⌘⇧P 命令面板 / 任务运行器共用），
 * 以及冲突文本合并、任务清单解析这类「无 UI 的纯函数」。
 *
 * 三层选择器只差数据来源与选中后的动作，所以 UI 与键盘行为共用一份；
 * 数据加载留给 App（它知道项目根与权限），这里只负责过滤与呈现。
 */

/**
 * 模糊打分：query 的字符必须在 text 里按顺序出现（子序列匹配），
 * 连续命中、词首命中加分，跳过字符扣分。返回 0 表示不匹配。
 *
 * 不做 fzf 那套排名算法——文件路径的匹配信号已经够用，复杂度不值得。
 */
G.fuzzyScore = function fuzzyScore(query, text) {
  const needle = String(query ?? '').toLowerCase()
  const haystack = String(text ?? '').toLowerCase()
  if (needle === '') return 1
  if (haystack === '') return 0
  let score = 0
  let from = 0
  let lastMatch = -2
  for (const character of needle) {
    const found = haystack.indexOf(character, from)
    if (found === -1) return 0
    score += 1
    if (found === lastMatch + 1) score += 4
    const previous = found === 0 ? '' : haystack[found - 1]
    if (found === 0 || previous === '/' || previous === '.' || previous === '-' || previous === '_') score += 6
    score -= Math.min(found - from, 4)
    lastMatch = found
    from = found + 1
  }
  return Math.max(1, score)
}

/** 按模式过滤候选项：fuzzy 看 label 与 detail，text 只做包含匹配。 */
G.pickerFilter = function pickerFilter(items, query, mode) {
  const list = Array.isArray(items) ? items : []
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return list.slice(0, 300)
  const scored = []
  for (const item of list) {
    if (item === null || item === undefined) continue
    const label = String(item.label ?? '')
    const detail = String(item.detail ?? '')
    const keywords = Array.isArray(item.keywords) ? item.keywords.join(' ') : String(item.keywords ?? '')
    let score = 0
    if (mode === 'fuzzy') {
      score = Math.max(G.fuzzyScore(needle, label), G.fuzzyScore(needle, detail) * 0.9)
      /* 输入带路径片段（src/main.js、views/home）时，整条相对路径比 basename 更可信 */
      const full = String(item.id ?? '').toLowerCase()
      if (full !== '' && needle.includes('/')) {
        if (full.includes(needle)) score = Math.max(score, 40 + (full.startsWith(needle) ? 10 : 0))
        else {
          let cursor = 0
          let ordered = true
          for (const part of needle.split('/').filter((piece) => piece !== '')) {
            const at = full.indexOf(part, cursor)
            if (at < 0) {
              ordered = false
              break
            }
            cursor = at + part.length
          }
          if (ordered) score = Math.max(score, 25)
        }
      }
    } else if (label.toLowerCase().includes(needle)) {
      score = 10
    } else if (keywords.toLowerCase().includes(needle)) {
      score = 8
    } else if (detail.toLowerCase().includes(needle)) {
      score = 5
    }
    if (score > 0) scored.push({ item, score })
  }
  scored.sort((left, right) => right.score - left.score)
  return scored.slice(0, 300).map((entry) => entry.item)
}

/**
 * 合并一段带冲突标记的文本。
 * choice: 'ours' | 'theirs' | 'both'（both = 先我的后对方的）。
 * 没有冲突标记时返回 null（调用方据此提示「没有冲突」）；
 * 标记不完整（例如文件被截断）也返回 null，绝不写回半截内容。
 */
G.resolveConflictText = function resolveConflictText(text, choice) {
  const raw = String(text ?? '')
  /* Windows 带 BOM 的冲突文件：^\uFEFF 会挡住 ^<{7}，导致整块被判为无冲突、原样 stage 未合并内容 */
  const bom = raw.charCodeAt(0) === 0xFEFF ? '\uFEFF' : ''
  const source = bom === '' ? raw : raw.slice(1)
  if (!/^<{7}( |$)/mu.test(source)) return null
  const out = []
  let ours = []
  let theirs = []
  let mode = 'text'
  for (const line of source.split('\n')) {
    if (/^<{7}( |$)/u.test(line)) {
      /* 新冲突块只能出现在普通文本里：嵌套/上一个块未收尾时直接判坏，避免重置状态后拼出半截内容 */
      if (mode !== 'text') return null
      mode = 'ours'
      ours = []
      theirs = []
      continue
    }
    if (/^\|{7}( |$)/u.test(line)) {
      if (mode !== 'ours') return null
      mode = 'base'
      continue
    }
    /* 分隔线与 `<<<<<<<`/`=======` 配对：diff3 里 `|||||||` 之后也有 `=======`，
       所以从 ours 或 base 任一状态都要切到 theirs（只认 ours 会把对方的整段丢掉）。
       theirs 段内再出现分隔线即块内标记重复，仍判坏；普通文本里的同形行（setext 标题、
       分隔线）是正文，按内容保留——判成坏标记会让整次合并在该文件上永久失败。 */
    if (/^={7}\s*$/u.test(line)) {
      if (mode === 'theirs') return null
      if (mode === 'ours' || mode === 'base') {
        mode = 'theirs'
        continue
      }
    }
    /* diff3 的基线段只用来展示，合并时一律丢弃 */
    if (/^>{7}( |$)/u.test(line)) {
      /* 必须已经经过 `=======` 进入 theirs，否则 ours 中直接出现结束标记会当成空 theirs 写回 */
      if (mode !== 'theirs') return null
      /* 展开成参数会超 V8 参数上限（单侧十几万行就 RangeError），逐行 push 才与行数无关 */
      if (choice === 'theirs') for (const line of theirs) out.push(line)
      else if (choice === 'ours') for (const line of ours) out.push(line)
      else {
        for (const line of ours) out.push(line)
        for (const line of theirs) out.push(line)
      }
      mode = 'text'
      continue
    }
    if (mode === 'ours') ours.push(line)
    else if (mode === 'theirs') theirs.push(line)
    else if (mode !== 'base') out.push(line)
  }
  if (mode !== 'text') return null
  return bom + out.join('\n')
}

/**
 * 从 package.json / composer.json 的文本里收集可运行脚本。
 * 只列已有脚本、不猜命令：npm 走 `npm run x`（pnpm / yarn 项目同样可跑），
 * composer 走 `composer run-script x`（script 为数组时也由 composer 自己展开）。
 */
/* 任务 id 会原样写进工作区终端执行；脚本名与子包目录来自项目文件，必须按平台引用防 shell 注入。 */
function ideTaskArg(value, forceQuote) {
  const text = String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  if (text === '') return null
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  /* cmd.exe 双引号内仍展开 %VAR% / !VAR!，且引号无法可靠转义，只放行安全字符 */
  if (win) {
    if (!/^[A-Za-z0-9_./:@+ -]+$/.test(text)) return null
    return forceQuote === true || text.includes(' ') ? `"${text}"` : text
  }
  if (/^[A-Za-z0-9_./:@+ -]+$/.test(text)) return forceQuote === true ? `"${text}"` : text
  return `'${text.replace(/'/g, `'\\''`)}'`
}

G.taskItemsFromManifests = function taskItemsFromManifests(packageText, composerText) {
  const items = []
  const pushScripts = (scripts, prefix) => {
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return
    for (const name of Object.keys(scripts).sort()) {
      const value = scripts[name]
      const runnable = typeof value === 'string' || Array.isArray(value)
      if (!runnable) continue
      const arg = ideTaskArg(name, false)
      if (arg === null) continue
      items.push({ id: `${prefix} ${arg}`, label: `${prefix === 'npm run' ? 'npm' : 'composer'} · ${name}`, detail: Array.isArray(value) ? value.join(' && ') : String(value) })
    }
  }
  try {
    const pkg = String(packageText ?? '').trim() === '' ? null : JSON.parse(packageText)
    if (pkg !== null && typeof pkg === 'object') pushScripts(pkg.scripts, 'npm run')
  } catch {
    /* 包描述文件损坏时跳过，不影响 composer 那一半 */
  }
  try {
    const composer = String(composerText ?? '').trim() === '' ? null : JSON.parse(composerText)
    if (composer !== null && typeof composer === 'object') pushScripts(composer.scripts, 'composer run-script')
  } catch {
    /* 同上 */
  }
  return items
}

/** Makefile 目标清单：只收列首的普通目标（不缩进、非变量赋值、非模式规则）。 */
G.makeTaskTargets = function makeTaskTargets(text) {
  const targets = []
  const seen = new Set()
  for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const match = /^([A-Za-z0-9][A-Za-z0-9_-]*)\s*:(?!=)/.exec(line)
    if (match === null) continue
    const target = match[1]
    if (seen.has(target)) continue
    seen.add(target)
    targets.push(target)
    if (targets.length >= 80) break
  }
  return targets
}

/**
 * 项目可运行任务：根 package/composer 脚本 + 工作区 package.json 脚本 +
 * 根 Makefile 目标 + 常见生态的测试入口（pytest / go / cargo）。
 * 只从真实文件内容/文件清单推导，不猜依赖；所有命令都保留在工作区根终端里执行，
 * 子包用 `npm --prefix "<dir>"`，路径统一 `/` 且双引号包裹，兼容 macOS/Linux 与 Windows。
 */
G.taskItemsFromProject = function taskItemsFromProject(input) {
  const options = input !== null && typeof input === 'object' ? input : {}
  const items = []
  const seen = new Set()
  const add = (item) => {
    const id = typeof item?.id === 'string' ? item.id.replace(/[\r\n]+/g, ' ').trim() : ''
    if (id === '' || seen.has(id) || items.length >= 400) return
    seen.add(id)
    items.push({
      id,
      label: typeof item.label === 'string' && item.label !== '' ? item.label : id,
      detail: typeof item.detail === 'string' ? item.detail : '',
    })
  }
  for (const item of G.taskItemsFromManifests(options.packageText, options.composerText)) add(item)

  const makefileName = typeof options.makefileName === 'string' && options.makefileName !== '' ? options.makefileName : 'Makefile'
  for (const target of G.makeTaskTargets(options.makefileText)) {
    add({ id: `make ${target}`, label: `make · ${target}`, detail: makefileName })
  }

  const fsWin = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const manifests = Array.isArray(options.manifests) ? options.manifests : []
  for (const manifest of manifests) {
    const relPath = typeof manifest?.path === 'string' ? (fsWin ? manifest.path.replace(/\\/g, '/') : manifest.path) : ''
    if (relPath === '' || relPath === 'package.json' || !/(^|\/)package\.json$/.test(relPath)) continue
    if (relPath.split('/').includes('node_modules')) continue
    let pkg = null
    try {
      pkg = String(manifest.text ?? '').trim() === '' ? null : JSON.parse(manifest.text)
    } catch {
      continue
    }
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) continue
    const scripts = pkg.scripts
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) continue
    const dir = relPath.slice(0, relPath.lastIndexOf('/'))
    const pkgName = typeof pkg.name === 'string' && pkg.name.trim() !== '' ? pkg.name.trim() : dir
    for (const name of Object.keys(scripts).sort()) {
      const value = scripts[name]
      if (typeof value !== 'string' && !Array.isArray(value)) continue
      const detail = Array.isArray(value) ? value.join(' && ') : String(value)
      const dirArg = ideTaskArg(dir, true)
      const nameArg = ideTaskArg(name, true)
      if (dirArg === null || nameArg === null) continue
      add({
        id: `npm --prefix ${dirArg} run ${nameArg}`,
        label: `${pkgName} · ${name}`,
        detail: detail === '' ? dir : `${dir} · ${detail}`,
      })
    }
  }

  const files = Array.isArray(options.files)
    ? options.files.filter((path) => typeof path === 'string' && path !== '').map((path) => fsWin ? path.replace(/\\/g, '/') : path)
    : []
  const hasRoot = (name) => files.includes(name)
  const hasPython = files.some((path) => path.endsWith('.py'))
    || ['pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg', 'setup.py'].some(hasRoot)
  if (hasPython) {
    /* Windows 的官方安装器只提供 python（也有 py 启动器）；macOS 与多数 Linux 发行版只提供 python3 */
    const python = fsWin ? 'python' : 'python3'
    add({ id: `${python} -m pytest`, label: 'pytest', detail: G.t('tasks.pythonTest') })
  }
  if (hasRoot('go.mod')) add({ id: 'go test ./...', label: 'go test', detail: G.t('tasks.goTest') })
  if (hasRoot('Cargo.toml')) add({ id: 'cargo test', label: 'cargo test', detail: G.t('tasks.rustTest') })
  return items
}

/**
 * 终端一行文本里可点击的「文件:行[:列]」。
 * 只认带扩展名的路径（排除 12:30 这类时间戳），URL 一律跳过。
 */
G.ideTermLinksIn = function ideTermLinksIn(text) {
  const original = String(text ?? '')
  /* 先把 URL 等长替换成空格：去掉 `://` 后它的 host/path 与真实路径无法区分 */
  const source = original.replace(/[a-z][\w+.-]*:\/\/\S+/giu, (value) => ' '.repeat(value.length))
  const word = '[\\p{L}\\p{N}_@+.~-]'
  const firstSegment = '[^\\s\\r\\n\\\\/:*?"<>|]'
  const segment = '[^\\r\\n\\\\/:*?"<>|]'
  const extension = '\\.[A-Za-z][A-Za-z0-9_]{0,11}'
  const location = ':(\\d{1,6})(?::(\\d{1,4}))?'
  /* 路径段允许点号，否则 src/foo.test.js:3、views/home.blade.php:12 只会截到最后一个点后。
     分隔符同时认 `/` 与 `\`，并允许 `C:\` / `C:/` 这样的盘符前缀：Windows 上多数工具打印
     反斜杠绝对路径，只认 `/` 会把整行漏成不可点。 */
  const patterns = [
    /* 绝对路径、盘符与 UNC：空格和中文都在路径内 */
    new RegExp(`((?:[A-Za-z]:[\\\\/]|[\\\\/]{2}|[\\\\/])(?=${firstSegment})(?:${segment}+[\\\\/])*${segment}*${extension})${location}`, 'gu'),
    /* 引号包裹的路径：明确边界，相对路径含空格也不会吞前后正文 */
    new RegExp(`"((?:[^"\\r\\n]+?)${extension})${location}"`, 'gu'),
    new RegExp(`'((?:[^'\\r\\n]+?)${extension})${location}'`, 'gu'),
    /* 未加引号的相对路径：目录段不含空格，文件名段允许空格/中文，如 src/测试 文件.js:4 */
    new RegExp(`((?:${word}+[\\\\/])+${segment}*${extension})${location}`, 'gu'),
    /* 原有规则：无空格相对路径与裸文件名 */
    new RegExp(`((?:[A-Za-z]:[\\\\/]|[\\\\/]{2}|[\\\\/])?(?:${word}+[\\\\/])*${word}+${extension})${location}`, 'gu'),
  ]
  const candidates = []
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(source)) !== null) {
      const quoted = match[0][0] === '"' || match[0][0] === "'"
      candidates.push({
        start: match.index + (quoted ? 1 : 0),
        end: quoted ? match.index + match[0].length - 1 : match.index + match[0].length,
        path: match[1],
        line: Number(match[2]),
        column: match[3] === undefined ? 1 : Number(match[3]),
      })
    }
  }
  /* 绝对路径会包含后面的相对路径片段，按起点靠前优先去重，避免同一片段生成两个链接 */
  candidates.sort((a, b) => a.start - b.start || b.end - a.end)
  const out = []
  for (const link of candidates) {
    if (out.some((kept) => link.start < kept.end && link.end > kept.start)) continue
    out.push(link)
  }
  return out.sort((a, b) => a.start - b.start)
}

/** 终端路径换算的平台差异：Windows 归一分隔符并忽略大小写；macOS APFS 可区分大小写，宿主已规范化项目根。 */
function ideTermPathPlatform() {
  try {
    const nav = typeof navigator !== 'undefined' && navigator !== null ? navigator : null
    const hint = nav === null ? '' : `${typeof nav.platform === 'string' ? nav.platform : ''} ${typeof nav.userAgent === 'string' ? nav.userAgent : ''}`
    const windows = typeof G.isWindowsPlatform === 'function' ? G.isWindowsPlatform() === true : /win/i.test(hint)
    return { windows, foldCase: windows }
  } catch {
    return { windows: false, foldCase: false }
  }
}

/** 把终端/日志里的路径换算成项目内相对路径（绝对路径在项目内时也换算）。 */
G.ideTermRelativePath = function ideTermRelativePath(root, raw) {
  const platform = ideTermPathPlatform()
  const path = platform.windows ? String(raw ?? '').replace(/\\/g, '/') : String(raw ?? '')
  if (typeof root !== 'string' || root === '') return path.replace(/^\.\//, '')
  const normalizedRoot = platform.windows ? root.replace(/\\/g, '/') : root
  const base = normalizedRoot.replace(/\/+$/u, '')
  const fold = (value) => (platform.foldCase ? value.toLowerCase() : value)
  if (fold(path) === fold(base)) return '.'
  if (fold(path).startsWith(`${fold(base)}/`)) return path.slice(base.length + 1)
  return path.replace(/^\.\//, '')
}

/**
 * 通用选择器：遮罩 + 输入框 + 键盘可导航的候选列表。
 * items 由调用方准备好，选中后回调 onPick(item)，关闭回调 onClose()。
 */
G.PickerOverlay = function PickerOverlay(props) {
  const t = G.useT()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listRef = useRef(null)
  const dialogRef = useRef(null)
  G.useModalFocus(true, dialogRef)
  const items = Array.isArray(props.items) ? props.items : []
  const mode = props.mode === 'fuzzy' ? 'fuzzy' : 'text'
  /* 工作区符号已在 Host 按 query 过滤（LSP 可能有模糊/缩写匹配），客户端不再二次过滤，
     否则服务端返回的合法结果会被「必须包含完整输入」筛掉；普通文件/任务列表仍走本地过滤。 */
  const filterLocally = props.filterLocally !== false
  const filtered = useMemo(() => (filterLocally ? G.pickerFilter(items, query, mode) : items.slice(0, 300)), [items, query, mode, filterLocally])
  const active = filtered.length === 0 ? -1 : Math.min(Math.max(index, 0), filtered.length - 1)

  useEffect(() => {
    setIndex(0)
  }, [query])

  useEffect(() => {
    const host = listRef.current
    if (host === null || active < 0) return
    const row = typeof host.querySelector === 'function' ? host.querySelector(`[data-index="${active}"]`) : null
    if (row !== null && typeof row.scrollIntoView === 'function') {
      try {
        row.scrollIntoView({ block: 'nearest' })
      } catch {
        /* ignore */
      }
    }
  }, [active])

  const pick = (item) => {
    if (item === undefined || item === null) return
    if (props.loading === true) return
    props.onPick?.(item)
  }

  const onKeyDown = (event) => {
    /* 输入法候选窗里的方向键/Esc 属于候选操作，不能改选中项或关弹层 */
    if (G.isImeEnter(event)) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex(filtered.length === 0 ? 0 : (active + 1) % filtered.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex(filtered.length === 0 ? 0 : (active - 1 + filtered.length) % filtered.length)
      return
    }
    if (event.key === 'Enter') {
      if (G.isImeEnter(event)) return
      event.preventDefault()
      pick(filtered[active])
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      props.onClose?.()
    }
  }

  return h(
    'div',
    {
      className: 'ide-branch-dialog-backdrop',
      style: { alignItems: 'flex-start', paddingTop: '12vh' },
      onMouseDown: (event) => {
        if (event.target === event.currentTarget) props.onClose?.()
      },
    },
    h(
      'div',
      {
        ref: dialogRef,
        className: 'ide-branch-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': props.title ?? '',
        style: { width: 'min(640px, 92vw)', maxHeight: '64vh', display: 'flex', flexDirection: 'column' },
        onMouseDown: (event) => event.stopPropagation(),
      },
      h(
        'div',
        { className: 'ide-branch-dialog-head' },
        h('span', { className: 'ide-panel-head-title' }, props.title ?? ''),
        h('div', { style: { flex: '1 1 auto' } }),
        h(
          'span',
          { className: 'ide-hint' },
          filtered.length === 0 ? '' : `${active + 1}/${filtered.length}`,
        ),
      ),
      h('input', {
        className: 'ide-input',
        autoFocus: true,
        spellCheck: false,
        placeholder: props.placeholder ?? '',
        role: 'combobox',
        'aria-expanded': 'true',
        'aria-controls': 'ide-picker-list',
        'aria-activedescendant': active >= 0 ? `ide-picker-opt-${active}` : undefined,
        value: query,
        onInput: (event) => {
          const next = event.target.value
          setQuery(next)
          if (typeof props.onQueryChange === 'function') props.onQueryChange(next)
        },
        onKeyDown,
        style: { margin: '8px 12px 6px' },
      }),
      props.noticeText === undefined || props.noticeText === ''
        ? null
        : h('div', { className: 'ide-hint', style: { padding: '0 14px 6px' } }, props.noticeText),
      props.loading === true
        ? h('div', { className: 'ide-hint', style: { padding: '10px 14px' } }, props.loadingText ?? t('quickOpen.loading'))
        : null,
      filtered.length === 0 && props.loading !== true
        ? h('div', { className: 'ide-hint', style: { padding: '10px 14px' } }, props.emptyText ?? '')
        : null,
      h(
        'div',
        { id: 'ide-picker-list', ref: listRef, role: 'listbox', style: { overflowY: 'auto', padding: '0 6px 8px' } },
        ...filtered.flatMap((item, itemIndex) => {
          const rows = []
          const group = typeof item.group === 'string' ? item.group : ''
          const previousGroup = itemIndex > 0 && typeof filtered[itemIndex - 1].group === 'string' ? filtered[itemIndex - 1].group : ''
          if (group !== '' && group !== previousGroup) {
            rows.push(h('div', { key: `group-${group}-${itemIndex}`, className: 'ide-picker-group' }, group))
          }
          rows.push(h(
            'div',
            {
              key: item.key ?? item.id ?? `${itemIndex}`,
              id: `ide-picker-opt-${itemIndex}`,
              role: 'option',
              'aria-selected': itemIndex === active ? 'true' : 'false',
              'data-index': itemIndex,
              'data-active': itemIndex === active ? 'true' : undefined,
              onClick: () => pick(item),
              onMouseEnter: () => setIndex(itemIndex),
              style: {
                display: 'flex',
                alignItems: 'baseline',
                gap: 10,
                padding: '5px 9px',
                borderRadius: 5,
                cursor: 'pointer',
                background: itemIndex === active ? 'var(--ide-row-active, rgba(120,140,255,.16))' : 'transparent',
              },
            },
            h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.label),
            item.detail === undefined || item.detail === ''
              ? null
              : h('span', { className: 'ide-hint', style: { flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(item.detail)),
            item.hint === undefined || item.hint === ''
              ? null
              : h('span', { className: 'ide-hint', style: { flex: '0 0 auto' } }, String(item.hint)),
          ))
          return rows
        }),
      ),
    ),
  )
}
