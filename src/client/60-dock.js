/**
 * 60-dock：把官方 DSH 会话面板「停靠」进IDE编程右侧的 AI 栏。
 *
 * 背景：右侧 AI 必须是真正的 DSH 会话本体（带工具调用 / 自动改文件 / 审批 / 差异审查），
 * 而不是插件自造的轻量对话。官方会话渲染在 AppFrame 的 main 槽里，IDE编程以
 * `shell.overlay` 覆盖全屏后它仍挂载在页面中（只是被盖住）。本模块找到它的 DOM 根
 * （ConversationRoot，`[data-phase]` + 内部 `[data-conversation-scroll]`），用
 * `position:fixed` 把它浮到右侧停靠区，并随停靠区尺寸/会话切换持续校准；退出时还原。
 *
 * 要点：
 * - 不改动官方组件树、不 reparent（避免 React 卸载/重排风险），只改根节点 inline style；
 * - 会话切换 / 重渲染替换 DOM 根时自动重新停靠（MutationObserver + 250ms 轮询兜底）；
 * - 停靠区的坐标来自真实占位元素 getBoundingClientRect，支持窗口缩放与左右拖拽；
 * - 找不到会话（例如没有选中会话）时降级为内置轻量对话，并给出明确提示与恢复入口。
 */

/** 官方会话滚动容器（ConversationRoot 独有）。 */
const IDE_CONVERSATION_SCROLL_SELECTOR = '[data-conversation-scroll]'

/** 找到官方会话的 DOM 根（ConversationRoot）。 */
function ideFindConversationRoot() {
  if (typeof document === 'undefined') return null
  const scroller = document.querySelector(IDE_CONVERSATION_SCROLL_SELECTOR)
  if (scroller !== null && scroller !== undefined && typeof scroller.closest === 'function') {
    const root = scroller.closest('[data-phase]')
    if (root !== null && root !== undefined && typeof root.getAttribute === 'function') return root
  }
  // 回退启发：带 data-phase 且内部有 conversation.* 插槽的节点
  const candidates = typeof document.querySelectorAll === 'function' ? Array.from(document.querySelectorAll('[data-phase]')) : []
  for (const node of candidates) {
    if (node === null || node === undefined || typeof node.querySelector !== 'function') continue
    if (node.querySelector('[data-slot^="conversation"]') !== null) return node
  }
  return null
}

/** 记录根节点原始 inline 状态，便于退出时逐字节还原。 */
function ideSnapshotDockTarget(node) {
  return { style: node.getAttribute('style'), dock: node.getAttribute('data-ide-dock') }
}

/** 还原根节点 inline 状态。 */
function ideRestoreDockTarget(node, saved) {
  try {
    if (saved === null || saved === undefined) return
    if (saved.style === null) node.removeAttribute('style')
    else node.setAttribute('style', saved.style)
    if (saved.dock === null) node.removeAttribute('data-ide-dock')
    else node.setAttribute('data-ide-dock', saved.dock)
  } catch {
    /* 节点可能已被 React 移除，忽略 */
  }
}

G.findConversationRoot = ideFindConversationRoot

/**
 * 把会话根浮到停靠区的位置与尺寸；返回是否成功。
 *
 * 窄栏适配：主视图会话的内容宽度默认 `clamp(680px, 列宽*0.64, 920px)`，直接在 360px 栏里
 * 会横向溢出，因此覆盖 `--dsh-chat-user-width` / `--dsh-conversation-column-width`，
 * 让消息与 composer 按栏宽排版。
 *
 * 若祖先存在 transform/contain 导致 position:fixed 相对于祖先而非视口，
 * 用「测实际位置 → 补偿差值」迭代 2 次把会话对齐到停靠区。
 */
function idePlaceDockedConversation(root, host, options) {
  try { root.removeAttribute('data-ide-hide') } catch { /* ignore */ }
  const rect = host.getBoundingClientRect()
  if (!(rect.width >= 80 && rect.height >= 80)) return false
  const target = { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
  root.style.position = 'fixed'
  root.style.left = `${target.left}px`
  root.style.top = `${target.top}px`
  root.style.width = `${target.width}px`
  root.style.height = `${target.height}px`
  root.style.margin = '0'
  root.style.maxWidth = 'none'
  root.style.zIndex = '2147483040'
  let dockBackground = ''
  try {
    const hostStyle = window.getComputedStyle(host)
    // 背景模式下停靠区容器是透明的，实色底色从覆盖层变量里取（--ide-solid-bg）。
    const solid = G.parseCssColor((hostStyle.getPropertyValue('--ide-solid-bg') || '').trim())
    const candidate = solid !== null && solid[3] >= 0.999 ? solid : G.parseCssColor(hostStyle.backgroundColor)
    if (candidate !== null && candidate[3] >= 0.999) dockBackground = `rgb(${candidate[0]}, ${candidate[1]}, ${candidate[2]})`
  } catch {
    /* ignore */
  }
  const backdropMode = options !== null && options !== undefined && options.translucent === true
  if (backdropMode) {
    /* 背景模式下必须半透明：解析不到实色时也用 color-mix + 变量兜底，
       不能掉进不透明实色分支（之前右侧对话背景变实色就是这个原因）。 */
    root.style.background = dockBackground === ''
      ? 'color-mix(in srgb, var(--ide-solid-bg, #1a1b1f) 34%, transparent)'
      : `color-mix(in srgb, ${dockBackground} 34%, transparent)`
  }
  else root.style.background = dockBackground === '' ? 'var(--ide-solid-bg, #1a1b1f)' : dockBackground
  root.style.borderLeft = '1px solid var(--dsw-alias-border-l1)'
  root.style.boxSizing = 'border-box'
  /* 注意：不要给会话根加 will-change/contain——实测会增加每次滚动时的样式/布局成本 */
  root.style.contain = ''
  root.style.setProperty('--dsh-chat-user-width', 'calc(100% - 24px)')
  root.style.setProperty('--dsh-conversation-column-width', `${target.width}px`)
  root.setAttribute('data-ide-dock', '1')
  // 容器变换修正（最多 2 次）
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const actual = root.getBoundingClientRect()
    const dx = Math.round(target.left - actual.left)
    const dy = Math.round(target.top - actual.top)
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) break
    root.style.left = `${Math.round(parseFloat(root.style.left || '0') + dx)}px`
    root.style.top = `${Math.round(parseFloat(root.style.top || '0') + dy)}px`
  }
  return true
}

/**
 * 停靠后的官方会话「贴底跟随」守护。
 *
 * 官方会话自己有一套 follow 策略（ChatView root 上的 `data-chat-following-tail` 属性），
 * 但在 fixed 停靠 + 频繁重排/ResizeObserver 的容器里，偶发出现「发起聊天后滚动条不在最下面」。
 * 这里只在官方自己认为处于「跟随尾部」时补一次贴底（以及刚发送消息后的 2.5s 内），
 * 用户主动滚动/官方取消跟随时绝不抢滚动条。
 */
function ideCreateChatFollowKeeper() {
  let scroller = null
  let observer = null
  let resizeObserver = null
  let stopFollow = null
  let frame = 0
  let retryTimer = 0
  let forceUntil = 0
  let diagnosticsLeft = 24
  const diag = (message) => {
    if (diagnosticsLeft <= 0) return
    diagnosticsLeft -= 1
    try {
      void G.api('dev.log', { message: `chat-follow ${message}` }).catch(() => {})
    } catch {
      /* ignore */
    }
  }

  const hasFollowAttr = () => {
    try {
      return scroller !== null && scroller.isConnected && scroller.querySelector('[data-chat-following-tail]') !== null
    } catch {
      return false
    }
  }
  const shouldFollow = () => hasFollowAttr() || Date.now() < forceUntil
  const toBottom = () => {
    if (scroller === null || !scroller.isConnected) return
    try {
      const max = scroller.scrollHeight - scroller.clientHeight
      if (max <= 0) return
      if (scroller.scrollTop < max - 2) scroller.scrollTop = max
    } catch {
      /* ignore */
    }
  }
  const hasRoom = () => {
    if (scroller === null || !scroller.isConnected) return false
    return scroller.scrollHeight - scroller.clientHeight > 1
  }
  const pump = () => {
    frame = 0
    if (document.visibilityState !== 'visible') return
    if (!shouldFollow()) return
    const before = Math.round(scroller.scrollTop)
    const max = Math.round(scroller.scrollHeight - scroller.clientHeight)
    if (scroller.scrollTop < max - 2) diag(`pump top=${before} max=${max} follow=${hasFollowAttr()} force=${Date.now() < forceUntil}`)
    toBottom()
    /* 流式内容/折叠动画/图片加载会分几帧改变高度：短时间重试几次 */
    if (retryTimer !== 0) window.clearTimeout(retryTimer)
    retryTimer = window.setTimeout(() => {
      retryTimer = 0
      if (shouldFollow() && hasRoom()) toBottom()
    }, 120)
  }
  const schedule = () => {
    if (frame !== 0) return
    frame = window.requestAnimationFrame(pump)
  }
  const onWheel = () => { forceUntil = 0 }
  const onKeyDown = (event) => {
    if (event.key !== 'Enter' || event.shiftKey === true || event.isComposing === true) return
    try {
      if (event.target instanceof Element && event.target.closest('[data-composer-input], [data-composer-seat]') !== null) {
        forceUntil = Date.now() + 2500
        schedule()
      }
    } catch {
      /* ignore */
    }
  }
  const onPointerDown = (event) => {
    try {
      if (event.target instanceof Element && event.target.closest('[data-composer-seat]') !== null) {
        forceUntil = Date.now() + 2500
        schedule()
      }
    } catch {
      /* ignore */
    }
  }
  const attach = (next) => {
    if (next === null || next === undefined || next === scroller) return
    detach()
    scroller = next
    try {
      observer = new MutationObserver(() => schedule())
      observer.observe(next, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['data-chat-following-tail'],
      })
    } catch {
      observer = null
    }
    try {
      if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => schedule())
        resizeObserver.observe(next)
        const content = next.firstElementChild
        if (content !== null && content !== undefined) resizeObserver.observe(content)
      }
    } catch {
      resizeObserver = null
    }
    /* 兜底：即使没有 DOM 变更事件，跟随期间也低频检查一次（异步高度变化） */
    stopFollow = G.setVisibleInterval(() => {
      if (shouldFollow()) schedule()
    }, 700)
    next.addEventListener('wheel', onWheel, { passive: true })
    next.addEventListener('touchstart', onWheel, { passive: true })
    next.addEventListener('keydown', onKeyDown, true)
    next.addEventListener('pointerdown', onPointerDown, true)
    diag(`attach top=${Math.round(next.scrollTop)} max=${Math.round(next.scrollHeight - next.clientHeight)} follow=${hasFollowAttr()}`)
    schedule()
  }
  const detach = () => {
    if (frame !== 0) {
      window.cancelAnimationFrame(frame)
      frame = 0
    }
    if (retryTimer !== 0) {
      window.clearTimeout(retryTimer)
      retryTimer = 0
    }
    if (stopFollow !== null) {
      stopFollow()
      stopFollow = null
    }
    observer?.disconnect()
    observer = null
    resizeObserver?.disconnect()
    resizeObserver = null
    if (scroller !== null) {
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('touchstart', onWheel)
      scroller.removeEventListener('keydown', onKeyDown, true)
      scroller.removeEventListener('pointerdown', onPointerDown, true)
    }
    scroller = null
    forceUntil = 0
  }
  return { attach, detach }
}

/** 毫秒时间戳 → 简短相对时间（会话下拉用）。 */
function ideRelativeTime(timestamp) {
  const delta = Date.now() - timestamp
  if (!Number.isFinite(delta) || delta < 0) return ''
  const minute = 60_000
  if (delta < minute) return G.t('session.relative.justNow')
  if (delta < 60 * minute) return G.t('session.relative.minutes', { n: Math.floor(delta / minute) })
  if (delta < 24 * 60 * minute) return G.t('session.relative.hours', { n: Math.floor(delta / (60 * minute)) })
  if (delta < 30 * 24 * 60 * minute) return G.t('session.relative.days', { n: Math.floor(delta / (24 * 60 * minute)) })
  return ''
}

G.relativeTime = ideRelativeTime

/**
 * 全局弹层（MenuSurface）配色修正。
 *
 * 官方弹层背景来自 `--dsw-menu-surface-fill`（浅色 #f8f9fa94 + blur(40px) saturate(150%)），
 * 滑动变祖皮肤并**不覆盖**这两个 token；当皮肤处于暗色调、而 DSH 基础主题标记仍是浅色时，
 * 弹层会出现「浅色半透明底 + 皮肤浅色文字」→ 完全看不清。
 *
 * IDE 模式下把这两个 token 覆盖成我们合成的实色（跟随滑动变祖当前配色），退出 IDE 时还原。
 * 只覆盖这一个表面 token + 关闭 blur，避免影响其他布局。
 */
const IDE_POPUP_TOKENS = [
  '--dsw-menu-surface-fill',
  '--dsw-menu-backdrop-filter',
  '--dsw-specific-menu',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-bg-module-platform',
]
let idePopupSaved = null
let ideBodyDarkSaved = null
let idePopupProbe = null
let idePopupProbeFiber = null
let idePopupProbeColor = Symbol('unset')

/** 各元素上被覆盖 token 的原始值（html 与 body 各存一份，皮肤在 body 上用了 !important）。 */
function idePopupTargets() {
  const targets = []
  if (typeof document !== 'undefined' && document.documentElement !== undefined) targets.push(document.documentElement)
  if (typeof document !== 'undefined' && document.body !== null && document.body !== undefined) targets.push(document.body)
  return targets
}

/** rgb(...) → #rrggbb（诊断探针 id 用）。 */
function ideRgbToHex(value) {
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(String(value ?? ''))
  if (match === null) return 'unknown'
  return `#${[match[1], match[2], match[3]].map((part) => Number(part).toString(16).padStart(2, '0')).join('')}`
}

function ideDisposePopupProbe() {
  const dispose = idePopupProbe
  const fiber = idePopupProbeFiber
  idePopupProbe = null
  idePopupProbeFiber = null
  idePopupProbeColor = Symbol('unset')
  if (typeof dispose === 'function') {
    try {
      dispose()
    } catch {
      /* ignore */
    }
  }
  try {
    if (fiber !== null && fiber !== undefined) {
      if (typeof fiber.dispose === 'function') {
        const result = fiber.dispose()
        if (result !== null && result !== undefined && typeof result.catch === 'function') result.catch(() => {})
      } else if (typeof fiber === 'function') {
        fiber()
      }
    }
  } catch {
    /* ignore */
  }
}

function ideRestorePopupBodyDark() {
  try {
    if (ideBodyDarkSaved === null) return
    if (ideBodyDarkSaved.had) document.body.setAttribute('data-ds-dark-theme', ideBodyDarkSaved.value ?? '')
    else document.body.removeAttribute('data-ds-dark-theme')
  } catch {
    /* ignore */
  } finally {
    ideBodyDarkSaved = null
  }
}

function ideRegisterPopupProbe(color) {
  try {
    if (idePopupProbeColor === color) return
    if (typeof G.ctx?.inject !== 'function') return
    ideDisposePopupProbe()
    const fiber = G.ctx.inject(['slots'], (scope) => {
      try {
        const dispose = scope.slots.register({ name: 'shell.overlay', id: `ide-code-popup-theme-${ideRgbToHex(color)}`, order: 995 }, () => null)
        if (typeof dispose === 'function') idePopupProbe = dispose
      } catch {
        /* ignore */
      }
    })
    idePopupProbeFiber = fiber
    idePopupProbeColor = color
  } catch {
    /* ignore */
  }
}

G.applyPopupTheme = function applyPopupTheme(palette) {
  try {
    const targets = idePopupTargets()
    if (targets.length === 0) return
    if (idePopupSaved === null) idePopupSaved = new Map()
    const values = {
      '--dsw-menu-surface-fill': palette.overlay,
      '--dsw-menu-backdrop-filter': 'none',
      '--dsw-specific-menu': palette.overlay,
      '--dsw-alias-bg-overlay': palette.overlay,
      '--dsw-alias-bg-module-platform': palette.layer2,
    }
    for (const element of targets) {
      if (!idePopupSaved.has(element)) idePopupSaved.set(element, new Map())
      const saved = idePopupSaved.get(element)
      for (const name of IDE_POPUP_TOKENS) {
        if (!saved.has(name)) saved.set(name, { value: element.style.getPropertyValue(name), priority: element.style.getPropertyPriority(name) })
      }
      for (const [name, value] of Object.entries(values)) element.style.setProperty(name, value, 'important')
    }
    document.documentElement.setAttribute('data-ide', '')
    /* 深色皮肤下 DSH 自带组件（交付卡片等）依赖 body[data-ds-dark-theme] 切深色主题 */
    try {
      if (palette.isDark === true) {
        if (ideBodyDarkSaved === null) {
          ideBodyDarkSaved = { had: document.body.hasAttribute('data-ds-dark-theme'), value: document.body.getAttribute('data-ds-dark-theme') }
        }
        if (!document.body.hasAttribute('data-ds-dark-theme')) document.body.setAttribute('data-ds-dark-theme', '')
      } else {
        ideRestorePopupBodyDark()
      }
    } catch {
      /* ignore */
    }
    ideRegisterPopupProbe(palette.overlay)
  } catch (error) {
    console.error('[ide-code] 修正弹层配色失败', error)
  }
}

G.restorePopupTheme = function restorePopupTheme() {
  try {
    if (typeof document === 'undefined' || document.documentElement === undefined) return
    document.documentElement.removeAttribute('data-ide')
    ideRestorePopupBodyDark()
    ideDisposePopupProbe()
    if (idePopupSaved === null) return
    for (const [element, saved] of idePopupSaved) {
      for (const [name, original] of saved) {
        if (original.value === '') element.style.removeProperty(name)
        else element.style.setProperty(name, original.value, original.priority)
      }
    }
    idePopupSaved = null
  } catch (error) {
    console.error('[ide-code] 还原弹层配色失败', error)
  }
}

/** 纯函数暴露：供自测脚本与浏览器控制台排查使用（不属于稳定 API）。 */
G.__dock = {
  findConversationRoot: ideFindConversationRoot,
  placeDockedConversation: idePlaceDockedConversation,
  snapshot: ideSnapshotDockTarget,
  restore: ideRestoreDockTarget,
}

/** 从 DSH 会话里的文件引用按钮提取路径/行号，然后在IDE编辑器里打开。 */
function ideParseMentionButton(button) {
  if (button === null || button === undefined || typeof button.closest !== 'function') return null
  const className = typeof button.className === 'string' ? button.className : ''
  const dataRef = typeof button.getAttribute === 'function' ? (button.getAttribute('data-ref-chip') ?? '') : ''
  const isMention = className.includes('fileMention') || className.includes('fileLink') || dataRef !== ''
  if (!isMention) return null
  const title = typeof button.getAttribute === 'function' ? (button.getAttribute('title') ?? '').trim() : ''
  const text = String(button.textContent ?? '').replace(/\s+/g, ' ').trim()
  const parseRef = (value) => {
    const source = String(value ?? '').trim()
    if (source === '') return null
    const match = /^(.*?)(?::(\d+)(?:\s*[-,]\s*\d+)*|#L(\d+)(?:-L?\d+)?)$/.exec(source)
    if (match === null) return { path: source, line: 0 }
    return { path: match[1].trim(), line: Number(match[2] ?? match[3]) || 0 }
  }
  const titleLooksPath = /[\\/]/.test(title) || /\.[A-Za-z0-9]{1,8}$/.test(title)
  const fromTitle = titleLooksPath ? parseRef(title) : null
  const fromText = parseRef(text)
  /* 关键：title 通常只有完整路径（无行号），行号在按钮文本 `xxx.js:165` 里；
     两者要合并，不能 title 命中就忽略文本的行号。 */
  let path = fromTitle !== null && fromTitle.path !== '' ? fromTitle.path : (fromText !== null ? fromText.path : '')
  let line = (fromTitle !== null ? fromTitle.line : 0) || (fromText !== null ? fromText.line : 0)
  if (path === '') return null
  if (dataRef !== '') {
    let dataPath = ''
    let dataLine = 0
    if (dataRef.trim().startsWith('{')) {
      try {
        const parsedData = JSON.parse(dataRef)
        dataPath = typeof parsedData?.path === 'string' ? parsedData.path : ''
        dataLine = Number(parsedData?.line) || 0
      } catch {
        /* ignore */
      }
    }
    if (dataPath !== '') {
      path = dataPath
      if (dataLine > 0) line = dataLine
    }
  }
  return { path: path.replace(/^\.\//, ''), line }
}

async function ideOpenMention(mention) {
  if (mention === null || mention === undefined || typeof mention.path !== 'string' || mention.path.trim() === '') return
  /* 必须原样传 Host 登记的 project.root：Windows 上 Host 用反斜杠规范化过，
     ProjectRegistry.ensure 是精确字符串匹配；改成 / 会被拒绝（project-not-open），
     表现就是 Windows 上引用点不开。 */
  const root = typeof G.projectRoot === 'string' ? G.projectRoot.replace(/[\\/]+$/, '') : ''
  if (root === '') return
  /* Windows 的会话引用可能带 file:///C:/ 前缀、%20 编码或反斜杠；先归一化再让 Host 解析 */
  let rawPath = String(mention.path ?? '')
  if (/^file:\/\//i.test(rawPath)) {
    rawPath = rawPath.replace(/^file:\/\//i, '')
    try { rawPath = decodeURIComponent(rawPath) } catch { /* ignore */ }
  }
  const mentionWin = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  rawPath = (mentionWin ? rawPath.replace(/\\/g, '/') : rawPath).replace(/^\/[A-Za-z]:\//, (m) => m.slice(1))
  let resolved = null
  try {
    resolved = await G.api('code.resolvePath', { root, path: rawPath })
    /* 只有无目录路径才按 basename 重试，避免把 src/a/index.ts 错配到 src/b/index.ts */
    if ((resolved === null || resolved === undefined || typeof resolved.path !== 'string' || resolved.path === '') && !rawPath.includes('/')) {
      const base = rawPath.split('/').filter((part) => part !== '').pop() ?? ''
      if (base !== '') resolved = await G.api('code.resolvePath', { root, path: base })
    }
  } catch {
    G.refToast(G.t('ref.openFailed'), 'err')
    return
  }
  if (resolved === null || resolved === undefined || typeof resolved.path !== 'string' || resolved.path === '') {
    G.refToast(G.t('ref.openFailed'), 'err')
    return
  }
  const currentRoot = typeof G.projectRoot === 'string' ? G.projectRoot.replace(/[\\/]+$/, '') : ''
  if (currentRoot !== root) {
    G.refToast(G.t('ref.openFailed'), 'err')
    return
  }
  try {
    G.bus.emit('editor:open-at', { path: resolved.path, line: Math.max(1, Number(mention.line) || 1), column: 1 })
  } catch {
    /* ignore */
  }
}

/**
 * 停靠栏：官方会话本体（浮动） + 顶部工具条（新建会话 / 打开完整对话 / 收起）。
 * props = { project, activeFile, selection, theme, width, onInsertCode, onQuickPrompt, backdrop, active, sessionTitle, sessions, onOpenSession }
 */
G.ChatDock = function ChatDock(props) {
  const t = G.useT()
  const theme = props.theme === 'light' ? 'light' : 'dark'
  const hostRef = useRef(null)
  /* 渲染时同步，点击处理函数读实时值：mismatchRef 不依赖 root 变更时重建 handler */
  const mismatchRef = useRef(false)
  mismatchRef.current = props.workspaceMismatch === true
  const dockRef = useRef({ root: null, saved: null })
  const followRef = useRef(null)
  if (followRef.current === null) followRef.current = ideCreateChatFollowKeeper()
  const tickRef = useRef(null)
  const startedRef = useRef(0)
  const mentionRootRef = useRef(null)
  const mentionHandlerRef = useRef(null)
  const detachMentionRef = useRef(null)
  const [quickMenuOpen, setQuickMenuOpen] = useState(false)
  const [quickMenuPos, setQuickMenuPos] = useState({ top: 0, right: 0 })
  const quickMenuWrapRef = useRef(null)
  const quickMenuBtnRef = useRef(null)
  const quickMenuRef = useRef(null)
  const [phase, setPhase] = useState('searching')
  const [error, setError] = useState('')
  const active = props.active !== false && props.paused !== true

  const detachMention = useCallback(() => {
    const root = mentionRootRef.current
    const handler = mentionHandlerRef.current
    if (root !== null && handler !== null) {
      try { root.removeEventListener('click', handler, true) } catch { /* ignore */ }
    }
    mentionRootRef.current = null
    mentionHandlerRef.current = null
  }, [])
  detachMentionRef.current = detachMention

  const ensureMentionHandler = useCallback((root) => {
    if (root === null) {
      detachMention()
      return
    }
    if (mentionRootRef.current === root && mentionHandlerRef.current !== null) return
    detachMention()
    const handler = (event) => {
      try {
        if (event.button !== 0 || event.defaultPrevented === true) return
        const target = event.target instanceof Element ? event.target.closest('button, [data-ref-chip]') : null
        if (target === null) return
        const mention = ideParseMentionButton(target)
        if (mention === null) return
        event.preventDefault()
        event.stopPropagation()
        if (mismatchRef.current) {
          G.refToast(t('ref.workspaceMismatch'), 'err')
          return
        }
        void ideOpenMention(mention)
      } catch {
        /* ignore */
      }
    }
    try {
      root.addEventListener('click', handler, true)
      mentionRootRef.current = root
      mentionHandlerRef.current = handler
    } catch {
      /* ignore */
    }
  }, [detachMention])

  const undock = useCallback(() => {
    detachMentionRef.current?.()
    const current = dockRef.current
    if (current.root !== null) ideRestoreDockTarget(current.root, current.saved)
    dockRef.current = { root: null, saved: null }
  }, [])

  const tick = useCallback(() => {
    if (!active) return
    const host = hostRef.current
    if (host === null) return
    const root = ideFindConversationRoot()
    if (root === null) {
      followRef.current?.detach()
      if (dockRef.current.root !== null) undock()
      setPhase((previous) => {
        if (previous === 'docked') return 'searching'
        if (startedRef.current !== 0 && Date.now() - startedRef.current > 5000) return 'missing'
        return previous
      })
      return
    }
    if (dockRef.current.root !== root) {
      undock()
      dockRef.current = { root, saved: ideSnapshotDockTarget(root) }
    }
    if (idePlaceDockedConversation(root, host, { translucent: props.backdrop === true })) {
      ensureMentionHandler(root)
      try {
        const scroller = root.querySelector(IDE_CONVERSATION_SCROLL_SELECTOR)
        if (scroller !== null && scroller !== undefined) followRef.current?.attach(scroller)
      } catch {
        /* ignore */
      }
      setPhase((previous) => (previous === 'docked' ? previous : 'docked'))
    }
  }, [active, undock, props.backdrop, ensureMentionHandler])

  /* 拖拽分割条时的轻量重定位：只改宿主几何，不 getComputedStyle、不读自身 rect、不 setState。
     完整 tick 每次都会 getComputedStyle + 最多两次 getBoundingClientRect，按帧跑会把拖拽拖卡。 */
  const lightTickRef = useRef(null)
  const lightTick = useCallback(() => {
    const host = hostRef.current
    if (host === null) return
    const root = dockRef.current.root
    if (root === null) return
    try {
      const rect = host.getBoundingClientRect()
      if (!(rect.width >= 80 && rect.height >= 80)) return
      root.style.position = 'fixed'
      root.style.left = `${Math.round(rect.left)}px`
      root.style.top = `${Math.round(rect.top)}px`
      root.style.width = `${Math.round(rect.width)}px`
      root.style.height = `${Math.round(rect.height)}px`
      root.style.setProperty('--dsh-conversation-column-width', `${Math.round(rect.width)}px`)
    } catch {
      /* ignore */
    }
  }, [])
  useEffect(() => {
    lightTickRef.current = lightTick
  }, [lightTick])

  useEffect(() => {
    tickRef.current = tick
  }, [tick])

  // 生命周期：进入时轮询 + MutationObserver；退出时还原官方会话节点
  useEffect(() => {
    if (!active) {
      undock()
      return undefined
    }
    startedRef.current = Date.now()
    setPhase((previous) => (previous === 'docked' ? previous : 'searching'))
    let disposed = false
    /* dock 住之后彻底断开 body MutationObserver：Monaco 滚动会不断增删行 DOM，
       observer 即使不跑 tick，浏览器也要为整棵 body 维护/遍历 mutation record，依然拖慢滚动。
       发现/替换会话根交给 300ms 轮询（未 dock 时才观察）。 */
    let observer = typeof MutationObserver === 'function' ? new MutationObserver(() => { run() }) : null
    let observing = false
    const setObserving = (next) => {
      if (observer === null || observing === next) return
      observing = next
      try {
        if (next) observer.observe(document.body, { childList: true, subtree: true })
        else observer.disconnect()
      } catch {
        /* ignore */
      }
    }
    const run = () => {
      if (disposed) return
      tickRef.current?.()
      const current = dockRef.current.root
      setObserving(!(current !== null && current.isConnected === true))
    }
    setObserving(true)
    run()
    /* 300ms 一次 getComputedStyle+两次 getBoundingClientRect 是持续强制布局；宿主尺寸变化
       主要由 ResizeObserver / 拖拽事件驱动，轮询只兜「布局无事件地变化」的漏网情况，700ms 够用 */
    const stop = G.setVisibleInterval(run, 700)
    let resizeObserver = null
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(run)
      const host = hostRef.current
      if (host !== null) resizeObserver.observe(host)
    }
    const onWindowResize = () => run()
    window.addEventListener('resize', onWindowResize)
    return () => {
      disposed = true
      stop()
      observer?.disconnect()
      resizeObserver?.disconnect()
      window.removeEventListener('resize', onWindowResize)
      followRef.current?.detach()
      undock()
    }
  }, [active, undock])

  // 拖拽分割条改变宽度时立即重定位（轮询之外）
  useEffect(() => {
    tickRef.current?.()
  }, [props.width, props.backdrop, props.workspaceMismatch])

  // 拖拽过程中宽高每帧变化（App 不重渲染），DSH 浮层需要跟着宿主矩形逐帧重定位
  useEffect(() => {
    if (G.bus === undefined || G.bus === null || typeof G.bus.on !== 'function') return undefined
    let frame = 0
    let lastTickAt = 0
    const off = G.bus.on('layout:resize', (detail) => {
      /* 只有横向聊天栏/宽度变化才需要动 DSH 浮层；终端高度拖拽不用每帧重定位 */
      const varName = detail !== null && detail !== undefined && typeof detail.varName === 'string' ? detail.varName : ''
      if (varName !== '' && varName !== '--ide-w-chat') return
      /* 拖拽中 20fps 足够跟上视觉；每帧 getBoundingClientRect 会强制布局，反而拖慢分割条 */
      const now = Date.now()
      if (now - lastTickAt < 45) return
      lastTickAt = now
      if (frame !== 0) return
      frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => {
        frame = 0
        lightTickRef.current?.()
      }) : window.setTimeout(() => { frame = 0; lightTickRef.current?.() }, 16)
    })
    return () => {
      try { off?.() } catch { /* ignore */ }
      if (frame !== 0) {
        try {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
          else window.clearTimeout(frame)
        } catch { /* ignore */ }
      }
    }
  }, [])

  useEffect(() => {
    if (!quickMenuOpen) return undefined
    const onDown = (event) => {
      if (!quickMenuWrapRef.current?.contains?.(event.target) && !quickMenuRef.current?.contains?.(event.target)) setQuickMenuOpen(false)
    }
    const onKey = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setQuickMenuOpen(false)
    }
    const onBlur = () => setQuickMenuOpen(false)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [quickMenuOpen])

  G.useExplorerMenuFocus(quickMenuOpen, quickMenuRef, quickMenuBtnRef, () => setQuickMenuOpen(false))

  const newSession = useCallback(() => {
    /* 交给 App 按 IDE 当前项目解析工作区：直接 startSession() 会落到主视图所在工作区，
       项目与会话工作区不一致时新建到别处。 */
    if (typeof props.onNewSession === 'function') {
      try {
        props.onNewSession()
        setError('')
        startedRef.current = Date.now()
        setPhase('searching')
      } catch (failure) {
        setError(G.errorText(failure))
      }
      return
    }
    const ui = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiWorkspace')
    if (ui === undefined || ui === null || typeof ui.startSession !== 'function') {
      setError(G.t('session.uiNoNewSession'))
      return
    }
    try {
      ui.startSession()
      setError('')
      startedRef.current = Date.now()
      setPhase('searching')
    } catch (failure) {
      setError(G.errorText(failure))
    }
  }, [props.onNewSession])

  const retry = useCallback(() => {
    startedRef.current = Date.now()
    setError('')
    setPhase('searching')
    tickRef.current?.()
  }, [])

  const missing = phase === 'missing'

  const quickDisabled = typeof props.onQuickPrompt !== 'function' || props.workspaceMismatch === true || props.activeFile == null
  const quickDisabledHint = typeof props.onQuickPrompt !== 'function'
    ? t('dock.quickDisabled.noComposer')
    : props.workspaceMismatch === true ? t('dock.quickDisabled.mismatch') : t('dock.quickDisabled.noFile')

  return h(
    'div',
    { className: 'ide-chatdock' },
    h(
      'div',
      { className: 'ide-dock-toolbar' },
      h('span', { className: 'ide-dock-sub' }, phase === 'docked' && typeof props.sessionTitle === 'string' && props.sessionTitle !== '' ? props.sessionTitle : t('dock.sub')),
      phase === 'docked' ? h('span', { className: 'ide-dock-live', title: t('dock.live') }) : null,
      h('div', { className: 'ide-dock-fill' }),
      phase === 'docked'
        ? h(
            'div',
            { className: 'ide-dock-quick', ref: quickMenuWrapRef },
            h(
              'button',
              {
                type: 'button',
                ref: quickMenuBtnRef,
                className: 'ide-iconbtn',
                title: quickDisabled ? quickDisabledHint : t('dock.quickActions'),
                'aria-label': quickDisabled ? quickDisabledHint : t('dock.quickActions'),
                'aria-haspopup': 'menu',
                'aria-expanded': quickMenuOpen ? 'true' : 'false',
                'aria-disabled': quickDisabled ? 'true' : undefined,
                'data-active': quickMenuOpen ? '' : undefined,
                onClick: (event) => {
                  if (quickDisabled) return
                  const rect = event.currentTarget.getBoundingClientRect()
                  setQuickMenuPos({ top: rect.bottom + 6, right: Math.max(8, (window.innerWidth || rect.right) - rect.right) })
                  setQuickMenuOpen((open) => !open)
                },
              },
              h(G.Icon, { name: 'sparkles', size: 14 }),
            ),
            quickMenuOpen
              ? G.portal(h(
                  'div',
                  {
                    ref: quickMenuRef,
                    className: 'ide-menu ide-dock-quickmenu',
                    style: { position: 'fixed', top: quickMenuPos.top, right: quickMenuPos.right },
                    role: 'menu',
                    'aria-label': t('dock.quickActions'),
                    tabIndex: -1,
                    onMouseDown: (event) => event.stopPropagation(),
                  },
                  h('div', { className: 'ide-menu-section' }, t('dock.quickActions')),
                  ...(G.IDE_CHAT_QUICK_PROMPTS ?? []).map((action) => h(
                    G.MenuItem,
                    {
                      key: action.key,
                      icon: { explain: 'sparkles', bug: 'warn', comment: 'pencil', refactor: 'code', test: 'check' }[action.key] ?? 'sparkles',
                      label: t(action.labelKey),
                      disabled: quickDisabled,
                      onClick: () => {
                        setQuickMenuOpen(false)
                        props.onQuickPrompt?.(action.prompt)
                      },
                    },
                  )),
                ))
              : null,
          )
        : null,
      h(G.IconButton, { title: t('dock.sessions'), onClick: () => props.onOpenSessions?.() }, h(G.Icon, { name: 'history', size: 14 })),
      h(G.IconButton, { title: t('dock.newSession'), onClick: newSession }, h(G.Icon, { name: 'plus', size: 14 })),
    ),
    props.workspaceMismatch === true
      ? h(
          'div',
          { className: 'ide-dock-mismatch', title: typeof props.sessionCwd === 'string' ? props.sessionCwd : '' },
          h(G.Icon, { name: 'warn', size: 12 }),
          h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t('dock.workspaceMismatch')),
          h(G.Button, { onClick: () => props.onSwitchSessionToProject?.() }, t('dock.switchSession')),
        )
      : null,
    h(
      'div',
      { className: 'ide-dock-host', ref: hostRef },
      error !== '' ? h('div', { className: 'ide-error-banner', style: { margin: '6px 8px' } }, h(G.Icon, { name: 'warn', size: 12 }), h('span', { style: { flex: '1 1 auto' } }, error), h(G.IconButton, { title: t('common.close'), onClick: () => setError('') }, h(G.Icon, { name: 'close', size: 11 }))) : null,
      missing
        ? h(
            'div',
            { className: 'ide-dock-notice' },
            h(G.Icon, { name: 'warn', size: 12 }),
            h('span', { style: { flex: '1 1 auto' } }, t('dock.missingNotice')),
            h(G.IconButton, { title: t('dock.retry'), onClick: retry }, h(G.Icon, { name: 'refresh', size: 12 })),
          )
        : null,
      missing
        ? h(
            'div',
            { className: 'ide-dock-fallback', style: { flex: '0 0 auto', padding: '4px 8px' } },
            h(G.Button, { primary: true, icon: 'plus', onClick: newSession }, t('dock.newSession')),
          )
        : phase === 'searching'
          ? h(
              'div',
              { style: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: 'var(--ide-text-dim)', fontSize: 12, textAlign: 'center', padding: 18 } },
              h(G.Spinner),
              h('div', null, t('dock.missingHint')),
              h(G.Button, { primary: true, icon: 'plus', onClick: newSession }, t('dock.newSession')),
            )
          : null,
    ),
  )
}

/**
 * 把 DSH 侧栏底部整块 footer（含「今日消费」卡片 + 账号行 + 设置按钮 + 版本行）
 * 停靠到IDE编程左下角。
 *
 * 做法与官方会话停靠一致：不搬 DOM、不改插件 React 树，只给
 * `[data-pane="sidebar"] / [class*="sidebarCol"]` 里的 `[class*="footArea"]`
 * 加 position:fixed + 高于覆盖层的层级；位置取我们左侧面板的矩形，
 * 并用实色背景补齐（footer 本身是透明的），退出 IDE 时逐字节还原。
 * 找不到 footArea 时退化为只停靠用量卡片（[data-dsh-usage-foot-card]）。
 */
G.UsageDock = function UsageDock(props) {
  const active = props.active !== false
  useEffect(() => {
    if (!active) return undefined
    let disposed = false
    const state = { el: null, saved: null }

    /** 优先整块 sidebar footArea；退化到用量卡片。 */
    const findTarget = () => {
      const pane = document.querySelector('[data-pane="sidebar"], [class*="sidebarCol"]')
      if (pane !== null && pane !== undefined) {
        const foot = pane.querySelector('[class*="footArea"]')
        if (foot !== null && foot !== undefined) return foot
      }
      return document.querySelector('[data-dsh-usage-foot-card]')
    }

    /** 取覆盖层实色底（左面板配色），让 footer 不透明、盖住底下列表。 */
    const solidBackground = () => {
      const overlayRoot = document.querySelector('.ide-overlay-root')
      if (overlayRoot !== null && overlayRoot !== undefined) {
        const inline = overlayRoot.style.getPropertyValue('--ide-solid-bg').trim()
        if (/^(#|rgb|hsl|color)/i.test(inline)) return inline
      }
      try {
        const bodyColor = window.getComputedStyle(document.body).backgroundColor
        if (bodyColor !== '' && bodyColor !== 'rgba(0, 0, 0, 0)' && bodyColor !== 'transparent') return bodyColor
      } catch {
        /* ignore */
      }
      return ''
    }

    const restore = () => {
      document.documentElement.removeAttribute('data-ide-usage')
      document.documentElement.style.removeProperty('--ide-usage-height')
      const el = state.el
      const saved = state.saved
      state.el = null
      state.saved = null
      if (el === null || saved === null) return
      try {
        if (saved.style === null) el.removeAttribute('style')
        else el.setAttribute('style', saved.style)
        el.removeAttribute('data-ide-foot-dock')
      } catch {
        /* 元素可能已被插件移除 */
      }
    }

    const apply = () => {
      if (disposed) return
      const el = findTarget()
      if (el === null || el === undefined) {
        if (state.el !== null) restore()
        return
      }
      if (state.el !== el) {
        restore()
        state.el = el
        state.saved = { style: el.getAttribute('style') }
      }
      const sidepanel = document.querySelector('.ide-sidepanel')
      const statusbar = document.querySelector('.ide-statusbar')
      /* 左面板收起时 .ide-sidepanel 会被整块卸载；此时必须还原，否则 footer 以旧的 fixed
         坐标和高 z-index 停在编辑器上，挡住点击（等面板重开后的下一拍再重新停靠）。 */
      if (sidepanel === null || sidepanel === undefined) {
        if (state.el !== null) restore()
        return
      }
      const sideRect = sidepanel.getBoundingClientRect()
      if (!(sideRect.width >= 80)) return
      const statusHeight = statusbar === null || statusbar === undefined ? 24 : statusbar.getBoundingClientRect().height
      const background = solidBackground()
      try {
        el.style.setProperty('position', 'fixed', 'important')
        el.style.setProperty('left', `${Math.round(sideRect.left)}px`, 'important')
        el.style.setProperty('width', `${Math.round(sideRect.width)}px`, 'important')
        el.style.setProperty('bottom', `${Math.round(statusHeight)}px`, 'important')
        el.style.setProperty('z-index', '2147483050', 'important')
        el.style.setProperty('margin', '0', 'important')
        el.style.setProperty('pointer-events', 'auto', 'important')
        el.style.setProperty('box-sizing', 'border-box', 'important')
        if (background !== '') el.style.setProperty('background', background, 'important')
        el.setAttribute('data-ide-foot-dock', '1')
        document.documentElement.setAttribute('data-ide-usage', '')
        const height = Math.round(el.getBoundingClientRect().height)
        document.documentElement.style.setProperty('--ide-usage-height', `${height > 0 ? height + 6 : 0}px`)
      } catch (error) {
        console.error('[ide-code] 停靠侧栏底部失败', error)
      }
    }

    apply()
    const stop = G.setVisibleInterval(apply, 500)
    const onResize = () => apply()
    window.addEventListener('resize', onResize)
    return () => {
      disposed = true
      stop()
      window.removeEventListener('resize', onResize)
      restore()
    }
  }, [active])
  return null
}

/**
 * 覆盖层宿主：模式打开时渲染完整 IDE（IdeApp）；关闭时不渲染任何东西，
 * 停靠栏的清理 effect 会把官方会话节点还原。
 *
 * 皮肤（如 liang-intensity-skin）会把 `--dsw-alias-bg-*` 改成半透明/透明以露出壁纸，
 * 直接使用会变成「透明覆盖层 + 下面原始界面」的双层穿帮。这里把皮肤 token 与页面底色
 * 合成成一套不透明实色，挂到覆盖层根节点上（--ide-solid-*），子组件全部使用这套实色。
 */
G.OverlayHost = function OverlayHost(props) {
  const visible = G.useMode()
  const theme = G.useTheme()
  const rootRef = useRef(null)

  useLayoutEffect(() => {
    if (!visible) return undefined
    /* 进入 IDE：无论是否有弹层，都标记 html[data-ide]，编辑器透明/皮肤背景适配都依赖它 */
    try {
      document.documentElement.setAttribute('data-ide', '')
    } catch {
      /* ignore */
    }
    let applying = false
    const apply = () => {
      if (applying) return
      const root = rootRef.current
      if (root === null) return
      applying = true
      try {
        applyPalette(root)
      } finally {
        applying = false
      }
    }
    /* 800ms 定时器每拍都重算配色并写 7+7 个 CSS 变量；配色没变时直接跳过 DOM 写入与订阅通知。
       ponytail: 只按解析出的颜色值判等，root 上的变量被外部清掉时不会自愈，等下次配色真的变化。 */
    let lastPaletteKey = ''
    const applyPalette = (root) => {
      const palette = G.resolveSolidPalette(root)
      const paletteKey = `${palette.bg}\u0000${palette.layer}\u0000${palette.layer2}\u0000${palette.overlay}\u0000${palette.sidebar}\u0000${palette.text}\u0000${palette.textDim}\u0000${palette.isDark === true}`
      if (paletteKey === lastPaletteKey) return
      lastPaletteKey = paletteKey
      root.style.backgroundColor = palette.bg
      root.style.setProperty('--ide-solid-bg', palette.bg)
      root.style.setProperty('--ide-solid-layer', palette.layer)
      root.style.setProperty('--ide-solid-layer2', palette.layer2)
      root.style.setProperty('--ide-solid-overlay', palette.overlay)
      root.style.setProperty('--ide-solid-sidebar', palette.sidebar)
      root.style.setProperty('--ide-solid-text', palette.text)
      root.style.setProperty('--ide-solid-text-dim', palette.textDim)
      /* 弹窗 portal 挂在 body 上，拿不到 root 上的 inline 变量，这里同步一份 */
      try {
        const portalHost = document.getElementById('ide-portal-root')
        if (portalHost !== null) {
          portalHost.style.setProperty('--ide-solid-bg', palette.bg)
          portalHost.style.setProperty('--ide-solid-layer', palette.layer)
          portalHost.style.setProperty('--ide-solid-layer2', palette.layer2)
          portalHost.style.setProperty('--ide-solid-overlay', palette.overlay)
          portalHost.style.setProperty('--ide-solid-sidebar', palette.sidebar)
          portalHost.style.setProperty('--ide-solid-text', palette.text)
          portalHost.style.setProperty('--ide-solid-text-dim', palette.textDim)
        }
      } catch {
        /* ignore */
      }
      if (typeof G.applyPopupTheme === 'function') G.applyPopupTheme(palette)
      try {
        if (window.__ideApplyLogs === undefined) window.__ideApplyLogs = 10
        if (window.__ideApplyLogs > 0) {
          window.__ideApplyLogs -= 1
          void G.api('dev.log', { message: `overlay-palette-apply bg=${String(palette.bg)} isDark=${palette.isDark === true} store=${G.paletteStore !== null && G.paletteStore !== undefined}` }).catch(() => {})
        }
      } catch {
        /* ignore */
      }
      if (G.paletteStore !== null && G.paletteStore !== undefined) G.paletteStore.set(palette)
      /* 皮肤背景层是否真的挂进了覆盖层根：是→隐藏我们自己的复刻背景层，否→保留（避免全黑） */
      /* 一次性几何诊断：找出聊天面板/主行与窗口右边缘的差距 */
      try {
        if (window.__ideGeomLogged !== true) {
          window.__ideGeomLogged = true
          const rect = (sel) => {
            const node = document.querySelector(sel)
            if (node === null) return 'none'
            const r = node.getBoundingClientRect()
            return `${sel}=[${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}]`
          }
          void G.api('dev.log', {
            message: `geom inner=${innerWidth}x${innerHeight} body=${document.body.clientWidth} ${rect('.ide-overlay-root')} ${rect('.ide-root')} ${rect('.ide-shell')} ${rect('.ide-main-row')} ${rect('.ide-chatpane')} ${rect('.ide-chatdock')} ${rect('.ide-editor-area')}`,
          }).catch(() => {})
        }
      } catch {
        /* ignore */
      }
      try {
        const skinRoot = document.querySelector('.ide-overlay-root > .liang-skin-backdrop')
        if (skinRoot !== null) document.documentElement.setAttribute('data-ide-skin-live', '1')
        else document.documentElement.removeAttribute('data-ide-skin-live')
      } catch {
        /* ignore */
      }
    }
    apply()
    const stop = G.setVisibleInterval(apply, 800)
    let observer = null
    if (typeof MutationObserver === 'function') {
      /* 只监听语义属性；绝对不能监听 body 的 style/class ——
         滑动变祖皮肤在动画帧里持续写 body.style，会把这里变成 60Hz 回调风暴（进 IDE 即卡死）。 */
      observer = new MutationObserver(apply)
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-liang-skin', 'data-liang-stage', 'data-ds-dark-theme'] })
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-platform'] })
    }
    return () => {
      stop()
      observer?.disconnect()
      try {
        document.documentElement.removeAttribute('data-ide')
        document.documentElement.removeAttribute('data-ide-skin-live')
      } catch {
        /* ignore */
      }
      if (typeof G.restorePopupTheme === 'function') G.restorePopupTheme()
    }
  }, [visible, theme])

  if (!visible) return null
  return h('div', { className: 'ide-overlay-root', ref: rootRef }, h(G.IdeErrorBoundary, null, h(G.IdeApp, props)))
}

/**
 * main key 安全网：若侧边栏仍然把主面板切到了 `ide-code`（例如我们的点击拦截失效），
 * 立刻进入覆盖层并切回会话主视图，避免官方会话被卸载。
 */
G.MainRedirect = function MainRedirect() {
  useEffect(() => {
    G.enterIde()
    const layout = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('layout')
    const timer = window.setTimeout(() => {
      try {
        layout?.selectPanel?.(null)
      } catch (error) {
        console.error('[ide-code] 还原会话主视图失败', error)
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])
  return null
}
