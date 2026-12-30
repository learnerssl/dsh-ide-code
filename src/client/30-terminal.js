/**
 * 30-terminal：内嵌真实终端面板（xterm + WebSocket 连接 Host PTY）。
 *
 * 能力：
 *   - 离线加载 vendor/xterm（UMD → window.Terminal、addon-fit → window.FitAddon.FitAddon）；
 *     加载失败自动降级为「纯文本输出 + 输入行」，仍然可交互。
 *   - 多标签（新建/切换/关闭）、ResizeObserver + fit() 自适应并上报 resize。
 *   - 键盘输入直接经 WS 发给 PTY；暗/亮主题跟随 props.theme。
 *   - 断线自动重连：用已收字节数（since）请求补发缺失输出，服务端缓冲滑出窗口时先清屏再回放。
 *   - 监听 G.bus 'terminal:send'（SSH 快捷连接）把文本写入当前终端；终端未创建或未连上时排队。
 *
 * props: { root, visible, height, theme, onToggleHeight }（高度由外部拖拽条控制，组件内不改）
 */
/** 客户端诊断日志：写入 Host 侧 /tmp/ide-code-debug.log（排查桌面壳连接问题用）。 */
function ideTermDebug(stage, detail) {
  try {
    const message = `${stage} | ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
    void G.api('dev.log', { message }).catch(() => {})
  } catch {
    /* 诊断失败不影响功能 */
  }
}

/* ── xterm 离线资产加载（模块级、幂等、失败可重试） ─────────────────────── */
const IDE_TERM_CSS_ID = 'ide-code/xterm.css'
const IDE_TERM_XTERM_ID = 'ide-code/xterm.js'
const IDE_TERM_FIT_ID = 'ide-code/xterm-addon-fit.js'
const IDE_TERM_SEARCH_ID = 'ide-code/xterm-addon-search.js'
/** @type {Promise<{ Terminal: Function, FitAddon: Function, SearchAddon: Function }> | null} */
let ideTermAssetsPromise = null

/** 页面里可能被其他插件注入全局 `module` / `exports`，UMD 会误判成 Node 环境而不挂 window。 */
function ideHideNodeGlobals() {
  const g = globalThis
  const hadModule = Object.prototype.hasOwnProperty.call(g, 'module')
  const hadExports = Object.prototype.hasOwnProperty.call(g, 'exports')
  const hadDefine = Object.prototype.hasOwnProperty.call(g, 'define')
  const savedModule = g.module
  const savedExports = g.exports
  const savedDefine = g.define
  try {
    delete g.module
  } catch {
    /* ignore */
  }
  try {
    delete g.exports
  } catch {
    /* ignore */
  }
  try {
    if (typeof g.module !== 'undefined') g.module = undefined
  } catch {
    /* ignore */
  }
  try {
    if (typeof g.exports !== 'undefined') g.exports = undefined
  } catch {
    /* ignore */
  }
  /* 关键：Monaco 的 AMD loader 会挂全局 define，UMD 会优先走 AMD 分支而不挂 window */
  try {
    delete g.define
  } catch {
    /* ignore */
  }
  try {
    if (typeof g.define !== 'undefined') g.define = undefined
  } catch {
    /* ignore */
  }
  /* 只删「仍然为空」的全局：加载期间别的插件若新建了 define/module，恢复时不能把它删掉。 */
  const stillAbsent = (name) => !Object.prototype.hasOwnProperty.call(g, name) || g[name] === undefined
  return () => {
    try {
      if (hadModule) g.module = savedModule
      else if (stillAbsent('module')) delete g.module
    } catch {
      /* ignore */
    }
    try {
      if (hadExports) g.exports = savedExports
      else if (stillAbsent('exports')) delete g.exports
    } catch {
      /* ignore */
    }
    try {
      if (hadDefine) g.define = savedDefine
      else if (stillAbsent('define')) delete g.define
    } catch {
      /* ignore */
    }
  }
}

/** 从可能被污染的全局 module.exports 里抢救 UMD 导出。 */
function ideRecoverUmd(name) {
  try {
    const pollution = globalThis.module
    if (pollution === null || pollution === undefined || typeof pollution !== 'object') return undefined
    const exported = pollution.exports
    if (exported === null || exported === undefined) return undefined
    if (typeof exported === 'object') return exported[name]
    return undefined
  } catch {
    return undefined
  }
}

/** 在「隐藏 module/exports」的环境里注入并执行一个 UMD 脚本。 */
function ideTermLoadUmdScript(id, src) {
  return new Promise((resolve, reject) => {
    const restore = ideHideNodeGlobals()
    ideTermLoadScript(id, src).then(
      () => {
        restore()
        resolve()
      },
      (error) => {
        restore()
        reject(error)
      },
    )
  })
}

/** 注入并等待一个 <script>；已成功加载过的直接复用。 */
function ideTermLoadScript(id, src) {
  /* 资源请求可能永久挂起：等待期隐藏了全局 module/define，必须有上限，超时移除脚本并报失败。 */
  const LOAD_TIMEOUT_MS = 15000
  const withTimeout = (promise, onTimeout) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { onTimeout(); reject(new Error(G.t('terminal.assetLoadFailed', { src }))) }, LOAD_TIMEOUT_MS)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
  const existing = document.querySelector(`script[data-ide="${id}"]`)
  if (existing !== null) {
    if (existing.dataset.loaded === '1') return Promise.resolve()
    return withTimeout(new Promise((resolve, reject) => {
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener('error', () => reject(new Error(G.t('terminal.assetLoadFailed', { src }))), { once: true })
    }), () => existing.remove())
  }
  return withTimeout(new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.dataset.ide = id
    script.addEventListener('load', () => {
      script.dataset.loaded = '1'
      resolve()
    }, { once: true })
    script.addEventListener('error', () => {
      script.remove()
      reject(new Error(G.t('terminal.assetLoadFailed', { src })))
    }, { once: true })
    document.head.append(script)
  }), () => {
    document.querySelector(`script[data-ide="${id}"]`)?.remove()
  })
}

/** 注入 xterm.css 并等待样式加载完成（失败也继续，xterm 仍可用）。 */
function ideTermIncludeCss() {
  const existing = document.querySelector(`link[data-ide="${IDE_TERM_CSS_ID}"]`)
  if (existing !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = G.asset('xterm/xterm.css')
    link.dataset.ide = IDE_TERM_CSS_ID
    link.addEventListener('load', () => resolve(), { once: true })
    link.addEventListener('error', () => resolve(), { once: true })
    document.head.append(link)
  })
}

/** 读取 window.Terminal（含从被污染 module.exports 抢救）。 */
function ideReadTerminalCtor() {
  if (typeof window.Terminal === 'function') return window.Terminal
  const recovered = ideRecoverUmd('Terminal')
  if (typeof recovered === 'function') {
    window.Terminal = recovered
    return recovered
  }
  return undefined
}

/** 读取 window.FitAddon.FitAddon（含抢救）。 */
function ideReadFitCtor() {
  const fit = window.FitAddon
  if (fit !== undefined && fit !== null) {
    if (typeof fit.FitAddon === 'function') return fit.FitAddon
    if (typeof fit === 'function') return fit
  }
  const recovered = ideRecoverUmd('FitAddon')
  if (recovered !== undefined && recovered !== null) {
    if (typeof recovered.FitAddon === 'function') {
      window.FitAddon = recovered
      return recovered.FitAddon
    }
    if (typeof recovered === 'function') {
      window.FitAddon = { FitAddon: recovered }
      return recovered
    }
  }
  return undefined
}

/** 读取 window.SearchAddon.SearchAddon（含抢救）。 */
function ideReadSearchCtor() {
  const mod = window.SearchAddon
  if (mod !== undefined && mod !== null) {
    if (typeof mod.SearchAddon === 'function') return mod.SearchAddon
    if (typeof mod === 'function') return mod
  }
  const recovered = ideRecoverUmd('SearchAddon')
  if (recovered !== undefined && recovered !== null) {
    if (typeof recovered.SearchAddon === 'function') {
      window.SearchAddon = recovered
      return recovered.SearchAddon
    }
    if (typeof recovered === 'function') {
      window.SearchAddon = { SearchAddon: recovered }
      return recovered
    }
  }
  return undefined
}

/** 首次需要时注入 xterm.css / xterm.js / addon-fit.js / addon-search.js。 */
function ideTermLoadAssets() {
  if (ideTermAssetsPromise !== null) return ideTermAssetsPromise
  ideTermAssetsPromise = (async () => {
    await ideTermIncludeCss()
    // 清掉旧实例可能残留/误加载的脚本节点，在隐藏 module/exports 的环境下重新执行一次。
    for (const id of [IDE_TERM_XTERM_ID, IDE_TERM_FIT_ID, IDE_TERM_SEARCH_ID]) {
      for (const node of Array.from(document.querySelectorAll(`script[data-ide="${id}"]`))) node.remove()
    }
    await ideTermLoadUmdScript(IDE_TERM_XTERM_ID, G.asset('xterm/xterm.js'))
    await ideTermLoadUmdScript(IDE_TERM_FIT_ID, G.asset('xterm/addon-fit.js'))
    /* 查找是增强能力：脚本加载失败只禁用查找，不让整个终端降级 */
    try {
      await ideTermLoadUmdScript(IDE_TERM_SEARCH_ID, G.asset('xterm/addon-search.js'))
    } catch {
      /* 继续，下面的 SearchCtor 读取会得到 null */
    }
    let TerminalCtor = ideReadTerminalCtor()
    let FitCtor = ideReadFitCtor()
    let SearchCtor = null
    try {
      SearchCtor = ideReadSearchCtor()
    } catch {
      SearchCtor = null
    }
    if (typeof TerminalCtor !== 'function') {
      // HMR/重复加载时偶发「脚本已执行但全局未挂上」：延迟后重新注入一次
      for (const node of Array.from(document.querySelectorAll(`script[data-ide="${IDE_TERM_XTERM_ID}"]`))) node.remove()
      await ideTermLoadUmdScript(IDE_TERM_XTERM_ID, G.asset('xterm/xterm.js'))
      TerminalCtor = ideReadTerminalCtor()
    }
    if (typeof FitCtor !== 'function') {
      for (const node of Array.from(document.querySelectorAll(`script[data-ide="${IDE_TERM_FIT_ID}"]`))) node.remove()
      await ideTermLoadUmdScript(IDE_TERM_FIT_ID, G.asset('xterm/addon-fit.js'))
      FitCtor = ideReadFitCtor()
    }
    if (typeof SearchCtor !== 'function') {
      try {
        for (const node of Array.from(document.querySelectorAll(`script[data-ide="${IDE_TERM_SEARCH_ID}"]`))) node.remove()
        await ideTermLoadUmdScript(IDE_TERM_SEARCH_ID, G.asset('xterm/addon-search.js'))
        SearchCtor = ideReadSearchCtor()
      } catch {
        SearchCtor = null
      }
    }
    if (typeof TerminalCtor !== 'function') throw new Error(G.t('terminal.ctorMissing'))
    if (typeof FitCtor !== 'function') throw new Error(G.t('terminal.fitMissing'))
    if (typeof SearchCtor !== 'function') SearchCtor = null
    return { Terminal: TerminalCtor, FitAddon: FitCtor, SearchAddon: SearchCtor }
  })().catch((error) => {
    // 失败后允许下次挂载重试（脚本节点已在失败时移除）
    ideTermAssetsPromise = null
    throw error
  })
  return ideTermAssetsPromise
}

/* ── 主题 / 文本工具 ────────────────────────────────────────────────────── */
/** 解析 'rgb(...)' / 'rgba(...)' → [r,g,b,a]。 */
function ideTermParseColor(value) {
  const match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/.exec(String(value ?? '').trim())
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])]
}

function ideTermHex(color) {
  const c = color ?? [0, 0, 0]
  return `#${[c[0], c[1], c[2]].map((part) => Math.max(0, Math.min(255, Math.round(part))).toString(16).padStart(2, '0')).join('')}`
}

function ideTermHexAlpha(color, alpha) {
  const a = Math.max(0, Math.min(1, alpha))
  return `${ideTermHex(color)}${Math.round(a * 255).toString(16).padStart(2, '0')}`
}

/** 可选的皮肤调色板（跟随滑动变祖）。 */
function ideTermPalette(props) {
  const palette = props.palette
  return palette !== null && palette !== undefined && typeof palette === 'object' ? palette : null
}

/**
 * xterm 的暗/亮主题调色板。
 * @param {string} mode 'dark' | 'light'
 * @param {object|null} palette 插件合成的实色调色板（优先于 mode）
 */
/**
 * 终端链接提供器：把输出里的「文件:行[:列]」变成可点击链接。
 * 只做解析与换算（G.ideTermLinksIn / G.ideTermRelativePath），打开动作交回 App 的
 * `editor:open-at` 事件——终端不必知道编辑器怎么工作。
 */
function ideTermLinkProvider(terminal, getRoot) {
  return {
    provideLinks(bufferLineNumber, callback) {
      let text = ''
      try {
        const line = terminal.buffer.active.getLine(bufferLineNumber)
        text = line === null || line === undefined ? '' : line.translateToString(true)
      } catch {
        text = ''
      }
      const found = text === '' ? [] : G.ideTermLinksIn(text)
      if (found.length === 0) {
        callback(undefined)
        return
      }
      callback(found.map((link) => ({
        /* xterm 的 range 用 1 基、闭区间：start.x 是首字符，end.x 是末字符 */
        range: {
          start: { x: link.start + 1, y: bufferLineNumber + 1 },
          end: { x: link.end, y: bufferLineNumber + 1 },
        },
        text: text.slice(link.start, link.end),
        activate() {
          const root = typeof getRoot === 'function' ? getRoot() : ''
          const path = G.ideTermRelativePath(root, link.path)
          /* 项目外 / 盘符 / UNC 绝对路径不能交给 open-at：app 会把开头的 / 剥掉当项目内相对路径。 */
          const external = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) || /^[A-Za-z]:[\\/]/.test(link.path)
          try {
            if (external) {
              void (async () => {
                let ticket = ''
                try {
                  const issued = await G.api('terminal.issueExternalTicket', { root, path })
                  ticket = typeof issued?.ticket === 'string' ? issued.ticket : ''
                } catch {
                  /* 取票失败时仍发出事件，由 Host 拒绝并提示用户重新点击 */
                }
                G.bus.emit('editor:open-external', {
                  root: typeof root === 'string' ? root : '',
                  absolutePath: path,
                  path,
                  line: link.line,
                  column: link.column,
                  source: 'terminal',
                  ticket,
                })
              })()
              return
            }
            G.bus.emit('editor:open-at', { path, line: link.line, column: link.column })
          } catch {
            /* ignore */
          }
        },
      })))
    },
  }
}

function ideTermTheme(mode, palette) {
  const dark = palette !== null && palette !== undefined && typeof palette.isDark === 'boolean' ? palette.isDark : mode === 'dark'
  if (dark) {
    const darkTheme = {
      background: '#1e1e1e',
      foreground: '#d4d4d4',
      cursor: '#d4d4d4',
      cursorAccent: '#1e1e1e',
      selectionBackground: '#264f78',
      black: '#000000',
      red: '#cd3131',
      green: '#0dbc79',
      yellow: '#e5e510',
      blue: '#2472c8',
      magenta: '#bc3fbc',
      cyan: '#11a8cd',
      white: '#e5e5e5',
      brightBlack: '#666666',
      brightRed: '#f14c4c',
      brightGreen: '#23d18b',
      brightYellow: '#f5f543',
      brightBlue: '#3b8eea',
      brightMagenta: '#d670d6',
      brightCyan: '#29b8db',
      brightWhite: '#e5e5e5',
    }
    const themed = ideApplyPaletteToTermTheme(darkTheme, palette)
    /* xterm 自身永远画透明底：背景色由外层容器用 IDE 调色板/透明度变量统一上色 */
    themed.background = 'rgba(0,0,0,0)'
    themed.cursorAccent = 'rgba(0,0,0,0)'
    return themed
  }
  const light = {
    background: '#ffffff',
    foreground: '#333333',
    cursor: '#333333',
    cursorAccent: '#ffffff',
    selectionBackground: '#add6ff',
    black: '#000000',
    red: '#cd3131',
    green: '#00bc00',
    yellow: '#949800',
    blue: '#0451a5',
    magenta: '#bc05bc',
    cyan: '#0598bc',
    white: '#555555',
    brightBlack: '#666666',
    brightRed: '#cd3131',
    brightGreen: '#14ce14',
    brightYellow: '#b5ba00',
    brightBlue: '#0451a5',
    brightMagenta: '#bc05bc',
    brightCyan: '#0598bc',
    brightWhite: '#a5a5a5',
  }
  const themed = ideApplyPaletteToTermTheme(light, palette)
  themed.background = 'rgba(0,0,0,0)'
  themed.cursorAccent = 'rgba(0,0,0,0)'
  return themed
}

/** 把皮肤实色调色板叠加到 xterm 主题（背景/前景/光标/选区跟随滑动变祖）。 */
function ideApplyPaletteToTermTheme(theme, palette) {
  if (palette === null || palette === undefined || typeof palette !== 'object') return theme
  const bg = ideTermParseColor(palette.bg)
  const fg = ideTermParseColor(palette.text)
  const accent = ideTermParseColor(palette.accent !== undefined ? palette.accent : palette.text)
  if (bg !== null) {
    theme.background = ideTermHex(bg)
    theme.cursorAccent = ideTermHex(bg)
  }
  if (fg !== null) {
    theme.foreground = ideTermHex(fg)
    theme.cursor = ideTermHex(fg)
  }
  if (accent !== null) {
    theme.cursor = ideTermHex(accent)
    theme.selectionBackground = ideTermHexAlpha(accent, 0.34)
  }
  return theme
}

/** 降级模式下去掉常见 ANSI 控制序列，保留可读文本。 */
function ideTermStripEscapes(text) {
  return String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

/** 面板未 open 时攒下的输出超上限：退到最近的换行再截，避免保留段从转义序列中间开始
   （按字节盲切会让 xterm 把半截 CSI 和后续文本一起吞掉，表现为花屏/丢 prompt）。
   ponytail: 单行超过 512KB 且窗口内无换行时仍硬切，残段交给 xterm 容错；
   真需要时再按 ESC 语法做精确对齐。 */
function ideTermTrimPendingOutput(text, limit) {
  if (typeof text !== 'string' || text.length <= limit) return text
  let tail = text.slice(-limit)
  const newline = tail.indexOf('\n')
  if (newline >= 0 && newline + 1 < tail.length) tail = tail.slice(newline + 1)
  return tail
}

/** 当前终端选区：xterm 读 model；降级纯文本模式只认 pre 内部的系统选区。 */
function ideTermReadSelection(term, pre) {
  if (term !== null) {
    try {
      return typeof term.getSelection === 'function' ? String(term.getSelection() ?? '') : ''
    } catch {
      return ''
    }
  }
  try {
    const selection = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null
    if (pre === null || pre === undefined || selection === null || selection === undefined || selection.rangeCount === 0) return ''
    const range = selection.getRangeAt(0)
    return pre.contains(range.commonAncestorContainer) ? String(selection.toString()) : ''
  } catch {
    return ''
  }
}

/** 文本的 UTF-8 字节数（用于 since 偏移计数；纯 ASCII 直接取长度，避免频繁分配）。 */
function ideTermByteLength(text) {
  if (!/[^\x00-\x7f]/.test(text)) return text.length
  try {
    return new TextEncoder().encode(text).length
  } catch {
    return text.length
  }
}

/** xterm 在回放历史输出时可能自动应答查询序列；回放窗口内忽略这些应答，避免污染 shell 输入。 */
function ideTermIsProtocolReply(data) {
  return /^\x1b\](?:10|11|12);(?:rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}|#[\da-f]{6})(?:\x07|\x1b\\)$/i.test(data)
    || /^\x1b\]4;\d+;(?:rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}|#[\da-f]{6})(?:\x07|\x1b\\)$/i.test(data)
    /* DA1/DA2/DA3 与 DSR/CPR：前缀分别为 ?、>、=；xterm 只会在收到查询后回这些帧 */
    || /^\x1b\[[>=?]?[\d;]*[cR]$/.test(data)
}

/** xterm addon-search 的选项：高亮全部匹配与当前匹配（颜色必须是 #RRGGBB）。 */
function ideTermSearchOptions(caseSensitive, incremental) {
  return {
    caseSensitive: caseSensitive === true,
    incremental: incremental === true,
    decorations: {
      matchBackground: '#6b5615',
      matchBorder: '#d29922',
      matchOverviewRuler: '#d29922',
      activeMatchBackground: '#d29922',
      activeMatchBorder: '#f2cc60',
      activeMatchColorOverviewRuler: '#f2cc60',
    },
  }
}

/** 根据容器像素尺寸估算初始 cols/rows（xterm 挂载前的创建请求用）。 */
function ideTermEstimateSize(width, height) {
  const cols = Math.floor((Math.max(0, width) - 12) / 7.5)
  const rows = Math.floor((Math.max(0, height) - 12) / 17)
  return {
    cols: Math.max(20, Math.min(300, cols)),
    rows: Math.max(5, Math.min(120, rows)),
  }
}

/** 终端标签页。 */
function IdeTerminalTab(props) {
  const session = props.session
  return h(
    'div',
    {
      role: 'tab',
      'aria-controls': 'ide-termbody',
      'aria-selected': props.active ? 'true' : 'false',
      className: 'ide-tab',
      'data-active': props.active ? 'true' : undefined,
      'data-term-tab': session.id,
      /* 与编辑器标签同款漫游 tabindex：只有活动标签进 Tab 序列。 */
      tabIndex: props.active ? 0 : -1,
      title: session.title,
      /* 传 session.id，不能把 React 事件对象当 id：否则 activeId 变事件、所有会话都不 active，终端整块消失 */
      onClick: () => props.onSelect(session.id),
      onKeyDown: (event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault()
          if (props.sessions.length < 2) return
          const index = props.sessions.findIndex((item) => item.id === session.id)
          if (index < 0) return
          const step = event.key === 'ArrowRight' ? 1 : -1
          props.onSelect(props.sessions[(index + step + props.sessions.length) % props.sessions.length].id)
          const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame.bind(window)
            : null
          const focusActive = () => props.stripRef?.current?.querySelector?.('[data-term-tab][data-active]')?.focus?.()
          if (raf === null) focusActive()
          else raf(focusActive)
          return
        }
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        props.onSelect()
      },
      style: { flex: '0 0 auto', height: 30, maxWidth: 190, opacity: session.exited ? 0.62 : 1 },
    },
    h(G.Icon, { name: 'terminal', size: 12 }),
    h('span', { className: 'ide-tab-name', style: { fontSize: 11.5 } }, session.title || G.translate('terminal.session')),
    h(
      'button',
      {
        type: 'button',
        className: 'ide-tab-close',
        title: G.translate('terminal.close'),
        'aria-label': G.translate('terminal.close'),
        onClick: (event) => {
          event.stopPropagation()
          props.onClose()
        },
      },
      h(G.Icon, { name: 'close', size: 10 }),
    ),
  )
}

/**
 * 单个终端视图：xterm 或降级纯文本；每个视图自己持有 xterm 实例与 WS 连接。
 * 父组件始终渲染所有标签，非活动标签 display:none，以保留各自滚动位置与状态。
 */
function IdeTerminalView(props) {
  const t = G.useT()
  const session = props.session
  const hostRef = useRef(null)
  const preRef = useRef(null)
  const inputRef = useRef(null)
  const termRef = useRef(null)
  const fitRef = useRef(null)
  const searchAddonRef = useRef(null)
  const searchInputRef = useRef(null)
  const openerRef = useRef(null)
  const channelRef = useRef(null)
  const ticketRef = useRef(null)
  const activeRef = useRef(props.active === true)
  const themeRef = useRef(props.theme)
  const palette = ideTermPalette(props)
  const paletteRef = useRef(palette)
  paletteRef.current = palette
  const paletteKey = palette === null
    ? ''
    : [palette.bg, palette.text, palette.layer, palette.accent, palette.isDark].join('|')
  const [fallback, setFallback] = useState(false)
  const [output, setOutput] = useState('')
  const [notice, setNotice] = useState('')
  const [connected, setConnected] = useState(false)
  const [exited, setExited] = useState(session.exited === true)
  const [inputValue, setInputValue] = useState('')
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCase, setFindCase] = useState(false)
  const [findResult, setFindResult] = useState({ index: -1, count: 0 })

  useEffect(() => {
    themeRef.current = props.theme
    const term = termRef.current
    if (term === null) return
    const theme = ideTermTheme(props.theme, palette)
    ideTermDebug('terminal-theme', `apply palette=${palette !== null} bg=${String(theme.background)}`)
    try {
      term.options.theme = theme
    } catch {
      try {
        if (typeof term.setOption === 'function') term.setOption('theme', theme)
      } catch {
        /* 老版本 xterm 不支持即时换主题时忽略 */
      }
    }
  }, [props.theme, paletteKey])

  useEffect(() => {
    if (props.assets.status === 'loading') return undefined
    const fallbackMode = props.assets.status !== 'ready'
    setFallback(fallbackMode)
    const root = props.root
    const terminalId = session.id
    let disposed = false
    /** 'xterm' | 'fallback'：运行期若 xterm 创建失败会切到 fallback。 */
    let mode = fallbackMode ? 'fallback' : 'xterm'
    let term = null
    let fit = null
    let streamAbort = null
    let streamToken = 0
    let streamEnded = false
    let inputChain = Promise.resolve()
    let retryTimer = null
    let openFrame = 0
    let openRetries = 0
    let fitFrame = 0
    let observer = null
    let offSearchResults = null
    let offSelection = null
    /* 指针焦点监听挂在宿主机上，重建（assets/root/session.id 变化）时必须解绑，
       否则旧闭包持有已 dispose 的 term，每点一次就多跑一串旧逻辑。 */
    let focusHost = null
    let focusHandler = null
    let replayTimer = null
    let replaying = false
    let attempts = 0
    let settled = false
    let fatal = false
    let receivedBytes = 0
    let pendingOutput = ''
    let postedCols = -1
    let postedRows = -1
    let loggedFirstOutput = false
    let loggedFirstInput = false
    let loggedFirstMessage = false
    let loggedRawMessages = 0
    const setNoticeSafe = (message) => {
      if (!disposed) setNotice(message)
    }
    const abortStream = () => {
      if (streamAbort === null) return
      const abort = streamAbort
      streamAbort = null
      try {
        abort()
      } catch {
        /* ignore */
      }
    }

    /* Host 单帧上限 1MB，超限整帧丢弃。粘贴的大段文本按 64KiB 切片串行发送，
       顺序由 inputChain 保证；只有某一帧被拒时才提示（前面已送达的不会丢）。 */
    const postInput = (data) => {
      if (typeof data !== 'string' || data === '') return
      const body = { root: root === null ? '' : root, id: terminalId, data }
      inputChain = inputChain
        .then(async () => {
          for (let offset = 0; offset < data.length; offset += 64 * 1024) {
            let end = Math.min(offset + 64 * 1024, data.length)
            /* 不拆代理对：边界落在 emoji/扩展区汉字中间时，两帧各是一个孤立 UTF-16 码元 */
            if (end < data.length) {
              const code = data.charCodeAt(end)
              if (code >= 0xdc00 && code <= 0xdfff) end -= 1
            }
            const result = await G.api('terminal.input', { ...body, data: data.slice(offset, end) })
            if (result !== null && typeof result === 'object' && result.ok === false) {
              setNoticeSafe(t('terminal.inputTooLarge'))
              return
            }
          }
        })

        .catch((error) => {
          ideTermDebug('terminal-io', `input-failed ${G.errorText(error)}`)
          /* 失败输入不重发：Host 可能已收到只是响应丢失，重发会重复；且后续按键可能已成功，
             重发会打乱同一 shell 的字符顺序。明确提示用户重新输入。 */
          setNoticeSafe(t('terminal.inputUndelivered'))
          scheduleReconnect()
        })
    }

    const postResize = (cols, rows) => {
      if (typeof cols !== 'number' || typeof rows !== 'number') return
      /* fit() 的 onResize 与调用点的 sendCurrentSize 会报同一尺寸；客户端先按会话去重，失败再允许重发。 */
      if (cols === postedCols && rows === postedRows) return
      postedCols = cols
      postedRows = rows
      const body = { root: root === null ? '' : root, id: terminalId, cols, rows }
      inputChain = inputChain.then(() => G.api('terminal.resize', body)).catch(() => {
        if (postedCols === cols && postedRows === rows) {
          postedCols = -1
          postedRows = -1
        }
      })
    }

    const writeTerm = (data) => {
      if (term !== null) {
        try {
          term.write(data)
        } catch {
          /* xterm 可能正在销毁 */
        }
        return
      }
      pendingOutput += data
      if (pendingOutput.length > 512 * 1024) pendingOutput = ideTermTrimPendingOutput(pendingOutput, 512 * 1024)
    }

    const appendFallback = (data) => {
      const text = ideTermStripEscapes(data)
      if (text === '') return
      setOutput((current) => {
        const next = current + text
        return next.length > 200 * 1024 ? next.slice(-200 * 1024) : next
      })
    }

    const writeOutput = (data) => {
      if (mode === 'xterm') writeTerm(data)
      else appendFallback(data)
    }

    const writeNoticeLine = (message) => {
      setNoticeSafe(message)
      const line = `\r\n\x1b[31m${message}\x1b[0m\r\n`
      if (mode === 'xterm') writeTerm(line)
      else appendFallback(line)
    }

    const fitNow = () => {
      if (fit === null || term === null || disposed) return
      /* 拖分割条时尺寸每帧都在变，xterm.fit() 很重；等 layout:resize-end 一次算到位 */
      if (G.__ideSplitterDragging === true) return
      const host = hostRef.current
      if (host === null || host.clientWidth <= 0 || host.clientHeight <= 0) return
      try {
        fit.fit()
      } catch {
        /* 布局切换的中间帧可能失败，等下一次 ResizeObserver */
      }
    }

    const sendCurrentSize = () => {
      if (term !== null) postResize(term.cols, term.rows)
    }

    const handleValue = (value) => {
      if (disposed) return
      if (value === null || typeof value !== 'object') return
      if (!loggedFirstMessage) {
        loggedFirstMessage = true
        ideTermDebug('terminal-io', `first-message type=${value.type}`)
      }
      if (value.type === 'output') {
        if (!loggedFirstOutput) {
          loggedFirstOutput = true
          ideTermDebug('terminal-io', `first-output len=${typeof value.data === 'string' ? value.data.length : 0}`)
        }
        if (typeof value.data !== 'string' || value.data === '') return
        const bytes = ideTermByteLength(value.data)
        if (typeof value.offset === 'number' && Number.isFinite(value.offset)) receivedBytes = value.offset + bytes
        else receivedBytes += bytes
        if (value.replay === true) {
          replaying = true
          if (replayTimer !== null) clearTimeout(replayTimer)
          replayTimer = window.setTimeout(() => {
            replayTimer = null
            replaying = false
            /* replay 期间 onResize 被丢弃，结束时补发当前尺寸 */
            sendCurrentSize()
          }, 600)
        } else if (replaying === true) {
          /* 回放是单帧，但慢链路/分帧下间隔可能超过 600ms；一旦来的是实时输出就此结束窗口，
             按「计时器到点」判断会在两帧之间把 onData 应答放给 shell。 */
          if (replayTimer !== null) {
            clearTimeout(replayTimer)
            replayTimer = null
          }
          replaying = false
          sendCurrentSize()
        }
        writeOutput(value.data)
        return
      }
      if (value.type === 'reset') {
        receivedBytes = 0
        pendingOutput = ''
        if (term !== null) {
          try {
            term.reset()
          } catch {
            /* ignore */
          }
        } else {
          setOutput('')
        }
        return
      }
      if (value.type === 'dropped') {
        setNoticeSafe(t('terminal.inputTooLarge'))
        return
      }
      if (value.type === 'hello' || value.type === 'hello2' || value.type === 'pong' || value.type === 'ready') {
        return
      }
      if (value.type === 'exit') {
        settled = true
        const code = typeof value.code === 'number' ? value.code : null
        const label = code === null ? t('terminal.exited') : `${t('terminal.exited')} (${code})`
        writeOutput(`\r\n\x1b[2m[${label}]\x1b[0m\r\n`)
        setExited(true)
        if (term !== null) {
          try {
            term.options.disableStdin = true
          } catch {
            /* ignore */
          }
        }
        props.onExit(terminalId, code)
        abortStream()
        return
      }
      if (value.type === 'error') {
        ideTermDebug('terminal-ws', `server-error ${typeof value.message === 'string' ? value.message : 'unknown'}`)
        fatal = true
        settled = true
        writeNoticeLine(typeof value.message === 'string' && value.message !== '' ? value.message : t('common.error'))
        setExited(true)
        if (term !== null) {
          try {
            term.options.disableStdin = true
          } catch {
            /* ignore */
          }
        }
        props.onExit(terminalId, null)
      }
    }

    const scheduleReconnect = () => {
      if (disposed || settled || fatal || streamEnded) return
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      attempts += 1
      /* 不再硬停摆：Host/SSE 短暂故障恢复后原实现永久不再重试、输入一直失败。
         延迟封顶 5s 持续重试；ready 时 attempts 会清零。 */
      const delay = Math.min(5000, 400 * Math.min(attempts, 13))
      retryTimer = window.setTimeout(() => {
        retryTimer = null
        if (disposed || settled || fatal || streamEnded) return
        startStream()
      }, delay)
    }

    /* ── 传输：直连真实 Host 端口的 SSE（带票据）──────────────────────────
     * 桌面壳页面源是 dsh-app://app：
     *  - 相对路径 fetch 会走自定义协议，响应只能整体缓冲 → 不适合流；
     *  - 直连 ws:// 时 Chromium 上行可发、下行帧不达；
     * 于是输出用「真实 Host 基址 + 票据」的 SSE，输入/尺寸仍走相对路径 POST。 */
    const handleStreamEvent = (event) => {
      if (disposed) return
      if (event === null || typeof event !== 'object') return
      if (loggedRawMessages < 6) {
        loggedRawMessages += 1
        ideTermDebug('terminal-io', `event#${loggedRawMessages} type=${event.type}`)
      }
      handleValue(event)
      if (event.type === 'ready') {
        attempts = 0
        setConnected(true)
        /* ready 后由父级 drainPending 补发尚未创建成功终端的任务命令 */
        if (typeof props.onReady === 'function') props.onReady()
        fitNow()
        if (term !== null) postResize(term.cols, term.rows)
        /* 重连 ready 不抢焦点：active 只代表当前标签，焦点可能正在聊天框/查找框；
           只有焦点本来就在这个终端里时才恢复。 */
        const focusHost = hostRef.current
        const focusInside = typeof document !== 'undefined' && focusHost !== null && typeof focusHost.contains === 'function'
          && document.activeElement !== null && focusHost.contains(document.activeElement)
        if (activeRef.current === true && term !== null && focusInside) {
          try {
            term.focus()
          } catch {
            /* ignore */
          }
        }
      }
    }

    const openStream = (ticket, since, token) => {
      if (disposed || token !== streamToken) return
      abortStream()
      let base = location.href
      try {
        base = typeof G.serverBase === 'function' ? G.serverBase() : location.href
        const url = new URL('ide-code/terminal-stream', base)
        url.searchParams.set('ticket', ticket)
        url.searchParams.set('root', root === null ? '' : root)
        url.searchParams.set('id', terminalId)
        if (since !== undefined) url.searchParams.set('since', String(since))
        const controller = new AbortController()
        streamAbort = () => controller.abort()
        const isCurrent = () => !disposed && token === streamToken && !controller.signal.aborted
        ideTermDebug('terminal-stream', `open ${url.origin} since=${since === undefined ? 'none' : since}`)
        void (async () => {
          try {
            const response = await fetch(url.href, { method: 'GET', mode: 'cors', signal: controller.signal })
            if (!isCurrent()) return
            if (!response.ok || response.body === null) {
              ideTermDebug('terminal-stream', `http ${response.status}`)
              setConnected(false)
              scheduleReconnect()
              return
            }
            const reader = response.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            let pendingCR = ''
            /* 只追加已归一化文本、每轮最多一次 slice：长会话下避免整段 buffer 的反复替换与拷贝。 */
            const append = (text) => {
              const combined = pendingCR + text
              pendingCR = ''
              if (combined.endsWith('\r')) {
                pendingCR = '\r'
                buffer += combined.slice(0, -1).replace(/\r\n/g, '\n')
                return
              }
              buffer += combined.replace(/\r\n/g, '\n')
            }
            for (;;) {
              const { value, done } = await reader.read()
              if (!isCurrent()) return
              if (done) break
              append(decoder.decode(value, { stream: true }))
              let consumed = 0
              let index
              while ((index = buffer.indexOf('\n\n', consumed)) >= 0) {
                const chunk = buffer.slice(consumed, index)
                consumed = index + 2
                for (const line of chunk.split('\n')) {
                  if (!line.startsWith('data: ')) continue
                  let event
                  try {
                    event = JSON.parse(line.slice(6))
                  } catch {
                    continue
                  }
                  if (!isCurrent()) return
                  handleStreamEvent(event)
                }
              }
              if (consumed > 0) buffer = buffer.slice(consumed)
            }
            if (isCurrent()) {
              setConnected(false)
              scheduleReconnect()
            }
          } catch (error) {
            if (!isCurrent()) return
            ideTermDebug('terminal-stream', `failed ${G.errorText(error)}`)
            setConnected(false)
            scheduleReconnect()
          }
        })()
      } catch (error) {
        ideTermDebug('terminal-stream', `url-failed ${G.errorText(error)}`)
        if (!disposed && token === streamToken) scheduleReconnect()
      }
    }

    const startStream = () => {
      if (disposed) return
      const token = ++streamToken
      abortStream()
      streamEnded = false
      const since = receivedBytes > 0 ? receivedBytes : undefined
      G.api('terminal.wsTicket', { root: root === null ? '' : root, id: terminalId })
        .then((value) => {
          if (disposed || token !== streamToken) return
          const ticket = value !== null && value !== undefined && typeof value.ticket === 'string' ? value.ticket : ''
          if (ticket === '') {
            scheduleReconnect()
            return
          }
          openStream(ticket, since, token)
        })
        .catch((error) => {
          if (disposed || token !== streamToken) return
          ideTermDebug('terminal-stream', `ticket-failed ${G.errorText(error)}`)
          scheduleReconnect()
        })
    }

    /* xterm 容器可能因为父面板隐藏而暂时 0 尺寸：等布局可用后再 open。 */
    const tryOpen = () => {
      openFrame = 0
      if (disposed || mode !== 'xterm' || term !== null) return
      const host = hostRef.current
      if (host === null) return
      if (host.clientWidth <= 0 || host.clientHeight <= 0) {
        if (openRetries < 600) {
          openRetries += 1
          openFrame = window.requestAnimationFrame(tryOpen)
        }
        return
      }
      ideTermDebug('terminal-xterm', `open host=${host.clientWidth}x${host.clientHeight} palette=${palette !== null} isDark=${palette === null ? '?' : palette.isDark === true}`)
      try {
        const terminal = new props.assets.Terminal({
          allowProposedApi: false,
          allowTransparency: true,
          convertEol: false,
          cursorBlink: true,
          cursorStyle: 'bar',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
          fontSize: 12.5,
          lineHeight: 1.15,
          scrollback: 5000,
          theme: ideTermTheme(themeRef.current, paletteRef.current),
        })
        term = terminal
        termRef.current = terminal
        try {
          fit = new props.assets.FitAddon()
          term.loadAddon(fit)
          fitRef.current = fit
        } catch {
          fit = null
          fitRef.current = null
        }
        term.open(host)
        try {
          if (typeof props.assets.SearchAddon === 'function') {
            const searchAddon = new props.assets.SearchAddon()
            terminal.loadAddon(searchAddon)
            searchAddonRef.current = searchAddon
            offSearchResults = searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
              if (!disposed) setFindResult({ index: resultIndex, count: resultCount })
            })
          }
        } catch (error) {
          ideTermDebug('terminal-xterm', `search-addon-failed ${G.errorText(error)}`)
          searchAddonRef.current = null
        }
        /* 输出里的「文件:行[:列]」可点击 → 在 IDE 里打开（@引用/测试输出/编译报错都受益） */
        try {
          if (typeof terminal.registerLinkProvider === 'function') {
            terminal.registerLinkProvider(ideTermLinkProvider(terminal, () => props.root))
          }
        } catch {
          /* 链接只是增强，注册失败不影响终端本身 */
        }
        if (pendingOutput !== '') {
          const data = pendingOutput
          pendingOutput = ''
          terminal.write(data)
        }
        terminal.onData((data) => {
          if (replaying && ideTermIsProtocolReply(data)) return
          if (!loggedFirstInput) {
            loggedFirstInput = true
            ideTermDebug('terminal-io', `first-key len=${data.length}`)
          }
          const channel = channelRef.current
          if (channel !== null) channel.send(data)
        })
        terminal.onResize(({ cols, rows }) => {
          if (replaying) return
          postResize(cols, rows)
        })
        try {
          if (typeof terminal.onSelectionChange === 'function') {
            offSelection = terminal.onSelectionChange(() => {
              if (disposed) return
              props.onSelectionChange?.(terminalId, ideTermReadSelection(term, preRef.current).trim() !== '')
            })
          }
        } catch {
          /* 选区只是发送上下文入口，监听失败不影响终端 */
        }
        try {
          if (typeof terminal.onTitleChange === 'function') {
            terminal.onTitleChange((title) => {
              if (typeof title === 'string' && title.trim() !== '') props.onTitle(terminalId, title.trim())
            })
          }
        } catch {
          /* 标题同步失败不影响使用 */
        }
        const onPointerDown = () => {
          try {
            terminal.focus()
          } catch {
            /* ignore */
          }
          ideTermDebug('terminal-focus', `pointerdown active=${document.activeElement === null ? 'null' : (document.activeElement.tagName ?? '?')}`)
        }
        focusHost = host
        focusHandler = onPointerDown
        focusHost.addEventListener('pointerdown', onPointerDown, true)
        try {
          terminal.focus()
        } catch {
          /* ignore */
        }
        ideTermDebug('terminal-focus', `focused active=${document.activeElement === null ? 'null' : (document.activeElement.tagName ?? '?')}`)
        observer = new ResizeObserver(() => {
          if (fitFrame !== 0) return
          fitFrame = window.requestAnimationFrame(() => {
            fitFrame = 0
            fitNow()
          })
        })
        observer.observe(host)
        fitNow()
        sendCurrentSize()
      } catch (error) {
        ideTermDebug('terminal-xterm', `open-failed ${G.errorText(error)}`)
        mode = 'fallback'
        if (term !== null) {
          try {
            term.dispose()
          } catch {
            /* ignore */
          }
          term = null
          termRef.current = null
          fit = null
          fitRef.current = null
          searchAddonRef.current = null
          if (offSearchResults !== null) {
            try { offSearchResults.dispose() } catch { /* ignore */ }
            offSearchResults = null
          }
          if (offSelection !== null) {
            try { offSelection.dispose() } catch { /* ignore */ }
            offSelection = null
          }
        }
        if (observer !== null) {
          try {
            observer.disconnect()
          } catch {
            /* ignore */
          }
          observer = null
        }
        setFallback(true)
        /* open 失败时 mode 已切 fallback：此前攒在 pendingOutput 的输出要灌进降级视图，避免丢输出 */
        appendFallback(pendingOutput)
        pendingOutput = ''
        setNoticeSafe(G.errorText(error))
      }
    }

    const offClearRequest = G.bus === null || G.bus === undefined ? () => {} : G.bus.on(`terminal:clear:${terminalId}`, () => {
      pendingOutput = ''
      if (term !== null) {
        try {
          term.clear()
        } catch {
          try {
            term.reset()
          } catch {
            /* ignore */
          }
        }
        if (activeRef.current === true) {
          try {
            term.focus()
          } catch {
            /* ignore */
          }
        }
      }
      setOutput('')
    })

    const channel = {
      /** 写入当前终端（WS 未连接时先排队）。 */
      send(data) {
        postInput(data)
      },
      fit() {
        fitNow()
        sendCurrentSize()
      },
      focus() {
        if (term !== null) {
          try {
            term.focus()
          } catch {
            /* ignore */
          }
        } else if (inputRef.current !== null) {
          inputRef.current.focus()
        }
      },
      getSelection() {
        return ideTermReadSelection(term, preRef.current)
      },
      /** 当前终端缓冲区末尾若干行（xterm 纯文本或降级 pre），供最近任务输出发给 AI。 */
      getOutput(maxLines = 200) {
        try {
          const terminal = termRef.current
          if (terminal !== null) {
            const buffer = terminal.buffer.active
            const take = Math.max(1, maxLines)
            const start = Math.max(0, buffer.length - take)
            const lines = []
            for (let index = start; index < buffer.length; index += 1) {
              const line = buffer.getLine(index)
              lines.push(line === null || line === undefined ? '' : line.translateToString(true))
            }
            while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
            return lines.join('\n')
          }
          if (preRef.current !== null) return String(preRef.current.textContent ?? '')
        } catch {
          /* ignore */
        }
        return ''
      },
    }
    channelRef.current = channel
    /** 隐藏标签首次挂载时容器为 0 尺寸，切为活动标签后由这里补一次 open 尝试。 */
    openerRef.current = () => {
      if (term !== null || mode !== 'xterm' || disposed) return
      if (openFrame !== 0) return
      openRetries = 0
      openFrame = window.requestAnimationFrame(tryOpen)
    }
    props.register(terminalId, channel)
    const offLayoutEnd = G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function'
      ? () => {}
      : G.bus.on('layout:resize-end', () => {
        fitNow()
        sendCurrentSize()
      })

    startStream()
    if (mode === 'xterm') tryOpen()

    return () => {
      disposed = true
      streamToken += 1
      try { offLayoutEnd() } catch { /* ignore */ }
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      if (replayTimer !== null) {
        clearTimeout(replayTimer)
        replayTimer = null
      }
      if (openFrame !== 0) window.cancelAnimationFrame(openFrame)
      if (fitFrame !== 0) window.cancelAnimationFrame(fitFrame)
      if (observer !== null) {
        try {
          observer.disconnect()
        } catch {
          /* ignore */
        }
      }
      if (focusHost !== null && focusHandler !== null) {
        try {
          focusHost.removeEventListener('pointerdown', focusHandler, true)
        } catch {
          /* ignore */
        }
      }
      focusHost = null
      focusHandler = null
      abortStream()
      try {
        offClearRequest()
      } catch {
        /* ignore */
      }
      channelRef.current = null
      openerRef.current = null
      props.unregister(terminalId)
      if (term !== null) {
        try {
          term.dispose()
        } catch {
          /* ignore */
        }
      }
      term = null
      termRef.current = null
      fit = null
      fitRef.current = null
      searchAddonRef.current = null
      if (offSearchResults !== null) {
        try { offSearchResults.dispose() } catch { /* ignore */ }
        offSearchResults = null
      }
      if (offSelection !== null) {
        try { offSelection.dispose() } catch { /* ignore */ }
        offSelection = null
      }
      try {
        props.onSelectionChange?.(terminalId, false)
      } catch {
        /* 卸载时父组件可能已经不存在 */
      }
    }
    // assets/root/session.id 变化时重建连接与终端；回调由父组件保证稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.assets.status, props.root, session.id])

  /* 切到活动标签：重新 fit（父容器此时可见）并聚焦；隐藏时不打扰。 */
  useEffect(() => {
    activeRef.current = props.active === true
    if (props.active !== true || props.visible === false) return undefined
    if (fallback) {
      if (inputRef.current !== null) inputRef.current.focus()
      return undefined
    }
    const frame = window.requestAnimationFrame(() => {
      if (openerRef.current !== null) openerRef.current()
      const fit = fitRef.current
      if (fit !== null) {
        try {
          fit.fit()
        } catch {
          /* ignore */
        }
      }
      const term = termRef.current
      if (term !== null) {
        try {
          term.focus()
        } catch {
          /* ignore */
        }
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [props.active, props.visible, fallback, props.assets.status])

  /* 降级模式输出自动滚到底部（用户向上翻阅时不打扰）。 */
  useEffect(() => {
    const node = preRef.current
    if (node === null) return
    const pinned = node.scrollTop + node.clientHeight >= node.scrollHeight - 48
    if (pinned) node.scrollTop = node.scrollHeight
  }, [output])

  /* 终端内查找：只在当前 xterm 缓冲区里查找，不抢 Monaco 的 ⌘F。 */
  const runFind = useCallback((direction, incremental) => {
    const addon = searchAddonRef.current
    if (addon === null) return
    try {
      if (findQuery === '') {
        addon.clearDecorations()
        setFindResult({ index: -1, count: 0 })
        return
      }
      const options = ideTermSearchOptions(findCase, incremental === true)
      if (direction === 'prev') addon.findPrevious(findQuery, options)
      else addon.findNext(findQuery, options)
    } catch (error) {
      ideTermDebug('terminal-find', `failed ${G.errorText(error)}`)
    }
  }, [findQuery, findCase])

  useEffect(() => {
    if (!findOpen) return
    runFind('next', true)
  }, [findOpen, findQuery, findCase, fallback, props.assets.status, runFind])

  useEffect(() => {
    if (!findOpen) return
    const input = searchInputRef.current
    if (input !== null) {
      input.focus()
      input.select()
    }
  }, [findOpen])

  const closeFind = () => {
    setFindOpen(false)
    setFindResult({ index: -1, count: 0 })
    const addon = searchAddonRef.current
    if (addon !== null) {
      try {
        addon.clearDecorations()
      } catch {
        /* ignore */
      }
    }
    const term = termRef.current
    if (term !== null) {
      try {
        term.focus()
      } catch {
        /* ignore */
      }
    }
  }

  const monoFont = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'
  const fallbackTheme = ideTermTheme(props.theme, palette)
  /* 终端背景由外层 .ide-termpane 统一提供（和编辑器区域同一套透明度规则） */
  const shellBackground = 'transparent'
  const background = 'transparent'
  const foreground = fallbackTheme.foreground

  const body = fallback
    ? h(
        React.Fragment,
        null,
        h(
          'pre',
          {
            ref: preRef,
            className: 'ide-scroll',
            onMouseUp: () => props.onSelectionChange?.(session.id, ideTermReadSelection(null, preRef.current).trim() !== ''),
            onKeyUp: () => props.onSelectionChange?.(session.id, ideTermReadSelection(null, preRef.current).trim() !== ''),
            style: {
              flex: '1 1 auto',
              minHeight: 0,
              margin: 0,
              padding: '8px 10px',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: monoFont,
              fontSize: 12.5,
              lineHeight: 1.5,
              color: foreground,
              background,
            },
          },
          output,
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', borderTop: '1px solid var(--ide-border)', background } },
          h('span', { style: { color: foreground, opacity: 0.6, fontFamily: monoFont, fontSize: 12 } }, '$'),
          h('input', {
            ref: inputRef,
            className: 'ide-input',
            value: inputValue,
            spellCheck: false,
            autoComplete: 'off',
            autoCapitalize: 'off',
            placeholder: t('terminal.session'),
            onChange: (event) => setInputValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              if (G.isImeEnter(event)) return
              event.preventDefault()
              const value = inputValue
              setInputValue('')
              const channel = channelRef.current
              if (channel !== null) channel.send(value === '' ? '\r' : `${value}\r`)
            },
            style: { flex: '1 1 auto', fontFamily: monoFont, fontSize: 12, height: 26 },
          }),
          h(
            G.IconButton,
            {
              title: t('chat.send'),
              onClick: () => {
                const value = inputValue
                setInputValue('')
                const channel = channelRef.current
                if (channel !== null) channel.send(value === '' ? '\r' : `${value}\r`)
              },
            },
            h(G.Icon, { name: 'arrow-right', size: 13 }),
          ),
        ),
      )
    : h('div', { ref: hostRef, style: { position: 'absolute', top: 4, right: 2, bottom: 2, left: 6 } })

  return h(
    'div',
    {
      className: 'ide-termview',
      onKeyDownCapture: (event) => {
        if (event.altKey || fallback || props.assets.status !== 'ready') return
        if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'f' && typeof props.assets.SearchAddon === 'function') {
          event.preventDefault()
          event.stopPropagation()
          setFindOpen(true)
          const input = searchInputRef.current
          if (input !== null) {
            input.focus()
            input.select()
          }
        }
      },
      style: {
        display: props.active === true ? 'flex' : 'none',
        flexDirection: 'column',
        flex: '1 1 auto',
        minHeight: 0,
        minWidth: 0,
        position: 'relative',
      },
    },
    body,
    findOpen && !fallback && props.assets.status === 'ready' && typeof props.assets.SearchAddon === 'function'
      ? h(
          'div',
          {
            className: 'ide-term-find',
            role: 'search',
            onMouseDown: (event) => event.stopPropagation(),
            style: {
              position: 'absolute',
              top: 6,
              right: 14,
              zIndex: 3,
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              padding: '4px 6px',
              borderRadius: 8,
              border: '1px solid var(--ide-border-strong, rgba(128,128,128,.4))',
              background: 'var(--ide-solid-overlay-bg, #1f1f1f)',
              boxShadow: '0 6px 20px rgba(0,0,0,.28)',
            },
          },
          h('input', {
            ref: searchInputRef,
            className: 'ide-input',
            value: findQuery,
            placeholder: t('terminal.findPlaceholder'),
            spellCheck: false,
            autoComplete: 'off',
            'aria-label': t('terminal.findPlaceholder'),
            onChange: (event) => setFindQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                if (event.isComposing === true || G.isImeEnter(event)) return
                event.preventDefault()
                event.stopPropagation()
                closeFind()
                return
              }
              if (event.key !== 'Enter') return
              if (G.isImeEnter(event)) return
              event.preventDefault()
              runFind(event.shiftKey ? 'prev' : 'next', false)
            },
            style: { width: 168, height: 24, fontSize: 12, minWidth: 0 },
          }),
          h(
            'span',
            {
              style: { minWidth: 46, textAlign: 'center', fontSize: 11, color: 'var(--ide-text-dim)', whiteSpace: 'nowrap' },
              'aria-live': 'polite',
            },
            findQuery === ''
              ? ''
              : findResult.count === 0
                ? t('terminal.findNoResult')
                : findResult.index >= 0
                  ? `${findResult.index + 1}/${findResult.count}`
                  : String(findResult.count),
          ),
          h(
            'button',
            {
              type: 'button',
              title: t('terminal.findCase'),
              'aria-label': t('terminal.findCase'),
              'aria-pressed': findCase ? 'true' : 'false',
              onClick: () => setFindCase((value) => !value),
              style: {
                height: 22,
                minWidth: 24,
                padding: '0 5px',
                borderRadius: 5,
                border: 0,
                cursor: 'pointer',
                fontSize: 11,
                fontWeight: 600,
                color: findCase ? 'var(--ide-accent)' : 'var(--ide-text-dim)',
                background: findCase ? 'color-mix(in srgb, var(--ide-accent) 18%, transparent)' : 'transparent',
              },
            },
            'Aa',
          ),
          h(G.IconButton, { title: t('terminal.findPrev'), onClick: () => runFind('prev', false), style: { width: 22, height: 22 } }, h(G.Icon, { name: 'arrow-up', size: 12 })),
          h(G.IconButton, { title: t('terminal.findNext'), onClick: () => runFind('next', false), style: { width: 22, height: 22 } }, h(G.Icon, { name: 'arrow-down', size: 12 })),
          h(G.IconButton, { title: t('terminal.findClose'), onClick: closeFind, style: { width: 22, height: 22 } }, h(G.Icon, { name: 'close', size: 12 })),
        )
      : null,
    notice !== ''
      ? h(
          'div',
          {
            style: {
              position: 'absolute',
              top: 6,
              left: 8,
              right: 8,
              zIndex: 2,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 8px',
              borderRadius: 6,
              fontSize: 11.5,
              color: 'var(--dsw-alias-state-error-primary)',
              background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, var(--dsw-alias-bg-overlay, #fff))',
              border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, transparent)',
            },
          },
          h(G.Icon, { name: 'warn', size: 12 }),
          h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, notice),
          h(
            G.IconButton,
            { title: t('common.close'), onClick: () => setNotice(''), style: { width: 20, height: 20 } },
            h(G.Icon, { name: 'close', size: 11 }),
          ),
        )
      : null,
    !connected && !fallback && !exited && notice === ''
      ? h(
          'div',
          { style: { position: 'absolute', right: 10, bottom: 8, display: 'flex', alignItems: 'center', gap: 6, color: foreground, opacity: 0.55, fontSize: 11, pointerEvents: 'none' } },
          h(G.Spinner),
          t('common.loading'),
        )
      : null,
  )
}

/* ── 终端面板 ───────────────────────────────────────────────────────────── */
G.TerminalPane = function TerminalPane(props) {
  const t = G.useT()
  const root = typeof props.root === 'string' && props.root !== '' ? props.root : null
  const theme = props.theme === 'light' ? 'light' : 'dark'
  const visible = props.visible !== false
  const [assets, setAssets] = useState({ status: 'loading', Terminal: null, FitAddon: null, error: '' })
  /* 未显式传 palette 时（例如IDE编程主模式），从 IDE 主题 token 算一份实色调色板，
     让 xterm 的文字/选区颜色与周围面板一致，而不是永远用浅色主题 */
  const [computedPalette, setComputedPalette] = useState(null)
  const [sessions, setSessions] = useState([])
  const [activeId, setActiveId] = useState(null)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  /* terminal.list 恢复期间阻止任何入口新建终端，避免列表返回时覆盖新建会话或留下孤儿 PTY */
  const [restoring, setRestoring] = useState(true)
  const [hasSelection, setHasSelection] = useState(false)
  const [lastTask, setLastTask] = useState(null)
  const taskTargetRef = useRef(null)
  const selectionTabsRef = useRef(new Set())
  const rootRef = useRef(root)
  const sizeRef = useRef(null)
  const tabStripRef = useRef(null)
  const channelsRef = useRef(new Map())
  const pendingInputRef = useRef([])
  const sessionsRef = useRef(sessions)
  const activeRef = useRef(activeId)
  /* 正在创建终端的占位按 root + 代次隔离，避免旧项目的迟到请求挡住新项目补建 */
  const creatingRef = useRef(null)
  const restoringRef = useRef(true)
  const bootRef = useRef(0)
  const aliveRef = useRef(true)
  const hasSelectionActiveRef = useRef(activeId)
  rootRef.current = root
  hasSelectionActiveRef.current = activeId

  useEffect(() => {
    sessionsRef.current = sessions
  }, [sessions])
  useEffect(() => {
    if (props.palette !== null && props.palette !== undefined) return undefined
    let cancelled = false
    const compute = () => {
      try {
        const el = sizeRef.current
        const value = typeof G.resolveSolidPalette === 'function' ? G.resolveSolidPalette(el) : null
        if (!cancelled && value !== null && value !== undefined) setComputedPalette(value)
      } catch {
        /* ignore */
      }
    }
    compute()
    const timer = window.setTimeout(compute, 400)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [props.palette])
  useEffect(() => {
    activeRef.current = activeId
  }, [activeId])
  useEffect(() => () => {
    aliveRef.current = false
  }, [])

  /* xterm 资产：首次挂载按需加载，失败降级。 */
  useEffect(() => {
    let cancelled = false
    ideTermLoadAssets()
      .then((value) => {
        if (cancelled) return
        setAssets({ status: 'ready', Terminal: value.Terminal, FitAddon: value.FitAddon, SearchAddon: value.SearchAddon, error: '' })
      })
      .catch((loadError) => {
        ideTermDebug('terminal-assets', `failed ${G.errorText(loadError)}`)
        if (cancelled) return
        setAssets({ status: 'failed', Terminal: null, FitAddon: null, error: G.errorText(loadError) })
      })
    return () => {
      cancelled = true
    }
  }, [])

  /** 把队列里的输入写入存活终端（活动端已退出时改投其它存活端）；旧 root / 旧代次的项直接丢弃。 */
  const drainPending = () => {
    const queue = pendingInputRef.current
    if (queue.length === 0) return
    const currentRoot = rootRef.current
    const generation = bootRef.current
    pendingInputRef.current = queue.filter((item) => item.root === currentRoot && item.generation === generation)
    const live = pendingInputRef.current
    if (live.length === 0) return
    const sessions = sessionsRef.current ?? []
    const isLive = (id, entry) => entry !== undefined && entry.root === currentRoot && entry.generation === generation
      && sessions.some((session) => session.id === id && session.exited !== true)
    const activeId = activeRef.current
    const activeEntry = activeId === null ? undefined : channelsRef.current.get(activeId)
    let target = isLive(activeId, activeEntry) ? { id: activeId, entry: activeEntry } : null
    if (target === null) {
      for (const [id, entry] of channelsRef.current) {
        if (isLive(id, entry)) { target = { id, entry }; break }
      }
    }
    /* 没有存活端时保留队列：新会话注册 channel 后会再次 drain */
    if (target === null) return
    if (taskTargetRef.current !== null && taskTargetRef.current.channelId === null) {
      taskTargetRef.current = { ...taskTargetRef.current, channelId: target.id }
    }
    pendingInputRef.current = []
    for (const item of live) target.entry.channel.send(item.text)
  }

  const createSession = useCallback(async (generation = bootRef.current) => {
    const targetRoot = rootRef.current
    const activeCreation = creatingRef.current
    if (targetRoot === null || restoringRef.current || (activeCreation !== null && activeCreation.root === targetRoot && activeCreation.generation === generation)) return null
    const token = { root: targetRoot, generation }
    creatingRef.current = token
    setCreating(true)
    try {
      const box = sizeRef.current
      const dims = ideTermEstimateSize(box === null ? 0 : box.clientWidth, box === null ? 0 : box.clientHeight)
      const value = await G.api('terminal.create', { root: targetRoot, cols: dims.cols, rows: dims.rows })
      // 组件已卸载 / 创建期间项目或挂载代次已变：回收这个孤儿终端
      if (!aliveRef.current || bootRef.current !== generation || rootRef.current !== targetRoot) {
        void G.api('terminal.close', { root: targetRoot, id: value.id }).catch(() => {})
        return null
      }
      const created = {
        id: value.id,
        title: typeof value.title === 'string' && value.title !== '' ? value.title : G.translate('terminal.session'),
        exited: false,
        exitCode: null,
      }
      setSessions((current) => (current.some((item) => item.id === created.id) ? current : [...current, created]))
      setActiveId((current) => current ?? created.id)
      setError('')
      return created
    } catch (createError) {
      if (creatingRef.current !== token) return null
      if (!aliveRef.current || bootRef.current !== generation || rootRef.current !== targetRoot) return null
      ideTermDebug('terminal-create', `failed ${G.errorText(createError)}`)
      /* 自动创建失败：为这次创建排队的输入已过期，手动新建会话后不能补发旧命令。 */
      pendingInputRef.current = pendingInputRef.current.filter((item) => item.root !== targetRoot || item.generation !== generation)
      setError(G.errorText(createError))
      return null
    } finally {
      if (creatingRef.current === token) {
        creatingRef.current = null
        if (aliveRef.current && bootRef.current === generation && rootRef.current === targetRoot) setCreating(false)
      }
    }
  }, [])

  /* 根目录变化：恢复该项目的终端列表，没有则建第一个。 */
  useEffect(() => {
    const generation = ++bootRef.current
    const stale = () => !aliveRef.current || bootRef.current !== generation || rootRef.current !== root
    creatingRef.current = null
    setCreating(false)
    restoringRef.current = root !== null
    setRestoring(root !== null)
    setError('')
    taskTargetRef.current = null
    pendingInputRef.current = []
    setLastTask(root !== null && typeof G.readLastTask === 'function' ? G.readLastTask(root) : null)
    if (root === null) {
      setSessions([])
      setActiveId(null)
      return undefined
    }
    setSessions([])
    setActiveId(null)
    ;(async () => {
      try {
        const value = await G.api('terminal.list', { root })
        if (stale()) return
        const list = Array.isArray(value?.terminals) ? value.terminals : []
        if (list.length === 0) {
          restoringRef.current = false
          setRestoring(false)
          await createSession(generation)
          return
        }
        const restored = []
        for (const item of list) {
          if (item === null || typeof item !== 'object' || typeof item.id !== 'string') continue
          restored.push({
            id: item.id,
            title: typeof item.title === 'string' && item.title !== '' ? item.title : G.translate('terminal.session'),
            exited: item.alive !== true,
            exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
          })
        }
        setSessions(restored)
        if (restored.length > 0) setActiveId(restored[0].id)
        restoringRef.current = false
        setRestoring(false)
        /* 恢复列表全是已退出会话时，排队任务没有可写目标；补建一个存活终端补发。 */
        if (pendingInputRef.current.length > 0 && restored.every((item) => item.exited === true)) await createSession(generation)
      } catch (listError) {
        if (stale()) return
        restoringRef.current = false
        setRestoring(false)
        setError(G.errorText(listError))
        /* 列表失败后没有存活 channel，队列里的命令会一直滞留；补建一个终端让它 drain。 */
        if (pendingInputRef.current.length > 0) void createSession(generation)
      }
    })()
    return undefined
  }, [root, createSession])

  /* 快捷键：清除当前终端内容 / 新建终端。 */
  useEffect(() => {
    if (G.bus === null || G.bus === undefined) return undefined
    const offClear = G.bus.on('terminal:clear', () => {
      const id = activeRef.current
      if (id === null) return
      G.bus.emit(`terminal:clear:${id}`)
    })
    const offNew = G.bus.on('terminal:new', () => {
      void createSession()
    })
    return () => {
      try {
        offClear()
      } catch {
        /* ignore */
      }
      try {
        offNew()
      } catch {
        /* ignore */
      }
    }
  }, [createSession])

  /* G.bus 'terminal:send'（SSH 快捷连接等）：写入当前终端；没有终端时先建一个。 */
  useEffect(() => {
    return G.bus.on('terminal:send', (detail) => {
      const text = detail !== null && typeof detail === 'object' && typeof detail.text === 'string' ? detail.text : ''
      if (text === '') return
      const task = detail !== null && typeof detail === 'object' && detail.task !== null && typeof detail.task === 'object' && typeof detail.task.id === 'string' && detail.task.id.trim() !== ''
        ? { id: detail.task.id, label: typeof detail.task.label === 'string' && detail.task.label !== '' ? detail.task.label : detail.task.id }
        : null
      /* 命令携带发起工作区 root 时用它标记，切换工作区后 drainPending 会丢弃不属于自己的命令。 */
      const originRoot = detail !== null && typeof detail === 'object' && typeof detail.root === 'string' && detail.root !== ''
        ? detail.root : rootRef.current
      if (task !== null && rootRef.current === originRoot) {
        setLastTask(task)
        const activeId = activeRef.current
        const activeSession = activeId === null ? undefined : sessionsRef.current.find((item) => item.id === activeId)
        const activeAlive = activeSession !== undefined && activeSession.exited !== true
        taskTargetRef.current = { task, channelId: activeAlive ? activeId : null, exited: false, exitCode: null }
      }
      pendingInputRef.current.push({ text, root: originRoot, generation: bootRef.current })
      drainPending()
      const activeCreation = creatingRef.current
      const busy = activeCreation !== null && activeCreation.root === rootRef.current && activeCreation.generation === bootRef.current
      const liveCount = sessionsRef.current.filter((item) => item.exited !== true).length
      if (rootRef.current !== null && liveCount === 0 && !busy && !restoringRef.current) void createSession()
    })
    // drainPending 只依赖 ref，无需列为依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createSession])

  /* 标签过多时把活动标签滚入可视区。 */
  useEffect(() => {
    const node = tabStripRef.current
    if (node === null || typeof node.querySelector !== 'function') return
    const activeTab = node.querySelector('[data-active="true"]')
    if (activeTab !== null && typeof activeTab.scrollIntoView === 'function') {
      try {
        activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } catch {
        /* 老浏览器忽略 */
      }
    }
  }, [activeId, sessions.length])

  /* 活动终端变化后补发排队输入。 */
  useEffect(() => {
    activeRef.current = activeId
    hasSelectionActiveRef.current = activeId
    setHasSelection(activeId !== null && selectionTabsRef.current.has(activeId))
    drainPending()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, sessions.length])

  const registerChannel = useCallback((id, channel) => {
    channelsRef.current.set(id, { channel, root: rootRef.current, generation: bootRef.current })
    if (activeRef.current === null || activeRef.current === id) drainPending()
  }, [])
  const unregisterChannel = useCallback((id) => {
    channelsRef.current.delete(id)
  }, [])

  const closeSession = useCallback((id) => {
    const targetRoot = rootRef.current
    const target = taskTargetRef.current
    const generation = bootRef.current
    /* 先删 UI 再关 Host：Host 关闭失败时标签已消失、shell 还在，重开工作区又冒出来。
       先等关闭成功再移除；Host 说会话不存在（已退出/已被回收）时同样移除。 */
    const removeFromUi = () => {
      if (!aliveRef.current || rootRef.current !== targetRoot || bootRef.current !== generation) return
      selectionTabsRef.current.delete(id)
      if (target !== null && target.channelId === id) {
        taskTargetRef.current = null
        setLastTask(null)
      }
      const remaining = sessionsRef.current.filter((item) => item.id !== id)
      setSessions(remaining)
      setActiveId((current) => {
        if (current !== id) return current
        return remaining.length === 0 ? null : remaining[remaining.length - 1].id
      })
    }
    if (targetRoot === null) {
      removeFromUi()
      return
    }
    void G.api('terminal.close', { root: targetRoot, id })
      .then(removeFromUi)
      .catch((closeError) => {
        if (closeError?.code === 'not-found') {
          removeFromUi()
          return
        }
        if (aliveRef.current && rootRef.current === targetRoot && bootRef.current === generation) setError(G.errorText(closeError))
      })
  }, [])

  const handleExit = useCallback((id, code) => {
    setSessions((current) => current.map((item) => (item.id === id ? { ...item, exited: true, exitCode: typeof code === 'number' ? code : null } : item)))
    const target = taskTargetRef.current
    if (target !== null && target.channelId === id) {
      taskTargetRef.current = { ...target, exited: true, exitCode: typeof code === 'number' ? code : null }
    }
  }, [])

  const handleTitle = useCallback((id, title) => {
    setSessions((current) => {
      let changed = false
      const next = current.map((item) => {
        if (item.id !== id) return item
        if (item.title === title) return item
        changed = true
        return { ...item, title }
      })
      return changed ? next : current
    })
  }, [])

  const handleSelectionChange = useCallback((id, selected) => {
    if (selected === true) selectionTabsRef.current.add(id)
    else selectionTabsRef.current.delete(id)
    if (hasSelectionActiveRef.current === id || hasSelectionActiveRef.current === null) setHasSelection(selected === true)
  }, [])

  const sendSelectionToChat = useCallback(() => {
    const id = activeRef.current
    if (id === null) return
    const entry = channelsRef.current.get(id)
    const channel = entry === undefined ? undefined : entry.channel
    const text = channel !== null && channel !== undefined && typeof channel.getSelection === 'function' ? channel.getSelection() : ''
    const context = G.terminalContextText(text)
    if (context === '') {
      if (typeof G.refToast === 'function') G.refToast(t('terminal.noSelection'), 'err')
      return
    }
    if (typeof props.onContext === 'function') {
      props.onContext(context)
      return
    }
    if (typeof G.insertIntoComposer === 'function' && G.insertIntoComposer(context) === true) {
      if (typeof G.focusComposer === 'function') G.focusComposer()
    }
  }, [props, t])

  const sendTaskOutputToChat = useCallback(() => {
    if (lastTask === null) {
      if (typeof G.refToast === 'function') G.refToast(t('tasks.outputEmpty'), 'err')
      return
    }
    const targetState = taskTargetRef.current
    const targetId = targetState === null ? null : targetState.channelId
    const currentRoot = rootRef.current
    const generation = bootRef.current
    const liveEntry = (candidate) => candidate !== undefined && candidate !== null && candidate.root === currentRoot && candidate.generation === generation ? candidate : undefined
    /* 只认任务绑定的存活 channel；项目重载后 taskTargetRef 为空时绝不回退活动终端冒充任务输出 */
    const entry = typeof targetId === 'string' && targetId !== '' && targetState.task?.id === lastTask.id
      ? liveEntry(channelsRef.current.get(targetId)) : undefined
    if (entry === undefined) {
      if (typeof G.refToast === 'function') G.refToast(t('tasks.outputEmpty'), 'err')
      return
    }
    const channel = entry.channel
    const output = channel !== null && channel !== undefined && typeof channel.getOutput === 'function' ? channel.getOutput() : ''
    const status = { started: true, exited: targetState.exited === true, exitCode: targetState.exitCode }
    const context = typeof G.terminalTaskOutputContext === 'function' ? G.terminalTaskOutputContext(lastTask, output, status) : ''
    if (context === '') {
      if (typeof G.refToast === 'function') G.refToast(t('tasks.outputEmpty'), 'err')
      return
    }
    if (typeof props.onContext === 'function') {
      props.onContext(context)
      if (typeof G.focusComposer === 'function') G.focusComposer()
      if (typeof G.refToast === 'function') G.refToast(t('tasks.outputSent'), 'ok')
      return
    }
    if (typeof G.insertIntoComposer !== 'function' || G.insertIntoComposer(context) !== true) {
      if (typeof G.refToast === 'function') G.refToast(t('tasks.outputInsertFailed'), 'err')
      return
    }
    if (typeof G.focusComposer === 'function') G.focusComposer()
    if (typeof G.refToast === 'function') G.refToast(t('tasks.outputSent'), 'ok')
  }, [lastTask, props, t])

  const height = typeof props.height === 'number' && props.height > 0 ? props.height : 230
  const tabStrip = []
  for (const session of sessions) {
    tabStrip.push(
      h(IdeTerminalTab, {
        key: session.id,
        session,
        active: session.id === activeId,
        sessions,
        stripRef: tabStripRef,
        onSelect: (nextId) => setActiveId(nextId ?? session.id),
        onClose: () => closeSession(session.id),
      }),
    )
  }

  const body = (() => {
    if (root === null) {
      return h(G.Empty, { icon: 'terminal', title: t('explorer.openProjectFirst'), hint: t('app.noProjectHint') })
    }
    if (assets.status === 'loading') {
      return h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, height: '100%', color: 'var(--ide-text-dim)', fontSize: 12 } }, h(G.Spinner), t('common.loading'))
    }
    if (sessions.length === 0) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, height: '100%' } },
        h(G.Button, { icon: 'plus', disabled: creating || restoring, onClick: () => void createSession() }, t('terminal.new')),
      )
    }
    const views = []
    for (const session of sessions) {
      views.push(
        h(IdeTerminalView, {
          key: session.id,
          session,
          root,
          active: session.id === activeId,
          visible,
          theme,
          palette: props.palette !== null && props.palette !== undefined ? props.palette : computedPalette,
          assets,
          register: registerChannel,
          unregister: unregisterChannel,
          onExit: handleExit,
          onTitle: handleTitle,
          onSelectionChange: handleSelectionChange,
          onReady: drainPending,
        }),
      )
    }
    return views
  })()

  const canCreate = root !== null && assets.status !== 'loading' && sessions.filter((item) => item.exited !== true).length < 8 && creating !== true && restoring !== true

  return h(
    'div',
    {
      className: 'ide-termpane',
      style: {
        height: `var(--ide-h-terminal, ${height}px)`,
        flex: '0 0 auto',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        minWidth: 0,
        borderTop: '1px solid var(--ide-border)',
      },
    },
    h(
      'div',
      {
        className: 'ide-termhead',
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          height: 32,
          padding: '0 6px 0 8px',
          flex: '0 0 auto',
          borderBottom: '1px solid var(--ide-border)',
          minWidth: 0,
        },
      },
      h(G.Icon, { name: 'terminal', size: 13 }),
      h('span', { style: { fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', color: 'var(--ide-text-dim)', whiteSpace: 'nowrap', marginRight: 2 } }, t('terminal.title')),
      h('div', { ref: tabStripRef, role: 'tablist', 'aria-label': t('terminal.title'), style: { display: 'flex', alignItems: 'stretch', gap: 2, flex: '1 1 auto', minWidth: 0, overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none' } }, tabStrip),
      h(
        G.IconButton,
        { title: t('terminal.sendSelection'), disabled: hasSelection !== true, onClick: sendSelectionToChat },
        h(G.Icon, { name: 'send', size: 13 }),
      ),
      h(
        G.IconButton,
        { title: lastTask === null ? t('tasks.outputSendNone') : t('tasks.outputSend'), disabled: lastTask === null || sessions.length === 0, onClick: sendTaskOutputToChat },
        h(G.Icon, { name: 'sparkles', size: 13 }),
      ),
      h(
        G.IconButton,
        { title: t('terminal.new'), disabled: canCreate !== true, onClick: () => void createSession() },
        h(G.Icon, { name: 'plus', size: 13 }),
      ),
      h(
        G.IconButton,
        { title: t('common.close'), onClick: () => props.onToggleHeight?.() },
        h(G.Icon, { name: 'chevron-down', size: 12 }),
      ),
    ),
    error !== ''
      ? h(
          'div',
          { className: 'ide-error-banner', style: { margin: '4px 8px', flex: '0 0 auto' } },
          h(G.Icon, { name: 'warn', size: 12 }),
          h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, error),
          h(G.IconButton, { title: t('common.close'), onClick: () => setError('') }, h(G.Icon, { name: 'close', size: 11 })),
        )
      : null,
    assets.status === 'failed'
      ? h(
          'div',
          { className: 'ide-error-banner', style: { margin: '4px 8px', flex: '0 0 auto' } },
          h(G.Icon, { name: 'warn', size: 12 }),
          h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, `${t('common.error')}: ${assets.error}`),
        )
      : null,
    h(
      'div',
      { ref: sizeRef, id: 'ide-termbody', role: 'tabpanel', className: 'ide-termbody', style: { position: 'relative', flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 } },
      body,
    ),
  )
}
