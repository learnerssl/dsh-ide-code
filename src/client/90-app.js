/**
 * 90-app：IDE编程主界面 —— 标题栏 + 活动栏 + 左侧面板 + 编辑器区 + 终端 + 右侧 AI + 状态栏。
 * 这是 main slot（key = ide-code）渲染的根组件。
 */

const IDE_LS = {
  project: 'ide-code:project',
  ui: 'ide-code:ui:v1',
}

/* 对比 / 历史 / AI 回合标签是只读虚拟文档，没有工作区相对路径可被 AI 解析，
   不能把它们的选区当 @ 引用插入。 */
G.isVirtualEditorPath = function isVirtualEditorPath(path) {
  return typeof path === 'string' && /^(?:ide-diff|ide-commit|ai-turn):/.test(path)
}

G.ideNoLspHint = function ideNoLspHint(t, capability, formatterText) {
  const features = []
  if (capability?.emmet === true) features.push(t('status.cap.emmet'))
  if (capability?.embedded === true) features.push(t('status.cap.embedded'))
  else if (capability?.lint === true) features.push(t('status.cap.lint'))
  if (typeof formatterText === 'string' && formatterText !== '') features.push(t('status.cap.format', { tool: formatterText }))
  const summary = features.length === 0 ? t('status.cap.none') : features.join(t('status.capJoin'))
  return t('status.languageNoLspHint', { features: summary })
}

/* SSH 连接命令：binary 来自 host 探测（Windows 上可能是 System32\OpenSSH\ssh.exe），
   不能写死 ssh——PATH 里没有 ssh 的 Windows 会因字面 ssh 命令连接失败。 */
G.sshTerminalCommand = function sshTerminalCommand(binary, alias) {
  const client = typeof binary === 'string' && binary !== '' ? binary : 'ssh'
  const name = typeof alias === 'string' ? alias : ''
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@:+-]*$/.test(name)) return ''
  const quote = (value) => {
    if (/^[\w./\\:+-]+$/.test(value)) return value
    if (typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true) return `"${value.replace(/"/g, '""')}"`
    return `'${value.replace(/'/g, `'\\''`)}'`
  }
  return `${quote(client)} ${quote(name)}`.trim()
}

const gitStatusApiRaw = G.api
G.gitStatusCache = (function createGitStatusCache() {
  const ttl = 2000
  const values = new Map()
  const pending = new Map()
  let generation = 0
  return {
    ttl,
    key(root, repo, gen = generation) {
      return JSON.stringify([gen, String(root ?? ''), String(repo ?? '')])
    },
    value(key, now) {
      const entry = values.get(key)
      if (entry === undefined) return undefined
      if (now - entry.at >= ttl) {
        values.delete(key)
        return undefined
      }
      return entry.value
    },
    store(key, value, now) {
      values.set(key, { at: now, value })
      return value
    },
    pending(key) {
      return pending.get(key)
    },
    track(key, promise) {
      pending.set(key, promise)
      const release = () => pending.delete(key)
      promise.then(release, release)
      return promise
    },
    setGeneration(next) {
      /* generation 只增不减：clear() 已推进过代次，后续渲染用旧 token 回调不得倒退，
         否则在途请求拿到的旧 key 会重新对准新请求。 */
      const advanced = Math.max(generation, next)
      if (advanced === generation) return false
      generation = advanced
      values.clear()
      pending.clear()
      return true
    },
    clear() {
      generation += 1
      values.clear()
      pending.clear()
    },
  }
})()
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('click', () => G.gitStatusCache.clear(), true)
}
G.api = async function api(method, body, signal) {
  if (method !== 'git.status' || (signal !== undefined && signal !== null)) {
    /* git 写操作后 2s 内的 status 必须重取，否则键盘提交等无点击路径会显示提交前状态 */
    if (typeof method === 'string' && method.startsWith('git.') && method !== 'git.status') G.gitStatusCache.clear()
    return gitStatusApiRaw(method, body, signal)
  }
  const root = typeof body?.root === 'string' ? body.root : ''
  const repo = typeof body?.repo === 'string' && body.repo !== '' ? body.repo : root
  const key = G.gitStatusCache.key(root, repo)
  const cached = G.gitStatusCache.value(key, Date.now())
  if (cached !== undefined) return cached
  const inFlight = G.gitStatusCache.pending(key)
  if (inFlight !== undefined) return inFlight
  const promise = gitStatusApiRaw(method, body, signal).then((value) => {
    G.gitStatusCache.store(key, value, Date.now())
    return value
  })
  return G.gitStatusCache.track(key, promise)
}

function readJson(key) {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? null : JSON.parse(raw)
  } catch {
    return null
  }
}

function writeJson(key, value) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* 隐私模式：忽略持久化失败 */
  }
}

/** 每个工作区只记「上一次运行的任务」；不存输出、不跨项目串台。 */
const IDE_LAST_TASK_KEY_PREFIX = 'ide-code:last-task:v1:'

function ideLastTaskKey(root) {
  return `${IDE_LAST_TASK_KEY_PREFIX}${String(root ?? '')}`
}

G.readLastTask = function readLastTask(root) {
  const value = root === '' || root === null || root === undefined ? null : readJson(ideLastTaskKey(root))
  if (value === null || typeof value !== 'object' || typeof value.id !== 'string' || value.id.trim() === '') return null
  return { id: value.id, label: typeof value.label === 'string' && value.label !== '' ? value.label : value.id }
}

/** 当前文件若映射到外部 LSP，就把它作为工作区符号的首选语言；内置 TS/JS 与纯文本返回空，交给 Host 按项目标记探测。 */
G.ideWorkspaceSymbolLanguage = function ideWorkspaceSymbolLanguage(tab) {
  if (tab === null || tab === undefined || typeof tab !== 'object') return ''
  const language = typeof tab.language === 'string' && tab.language !== ''
    ? tab.language
    : (typeof tab.path === 'string' && typeof G.languageOfPath === 'function' ? G.languageOfPath(tab.path) : '')
  if (language === '') return ''
  const capability = typeof IDE_LANGUAGE_CAPABILITIES !== 'undefined' ? IDE_LANGUAGE_CAPABILITIES[language] : null
  const server = typeof capability?.lsp === 'string' ? capability.lsp : ''
  return server !== '' && server !== 'ts' ? language : ''
}

/** Host workspaceSymbols 返回的符号转成选择器条目；过滤缺路径/名称的坏项，行列至少为 1。 */
G.workspaceSymbolItems = function workspaceSymbolItems(value) {
  const symbols = Array.isArray(value?.symbols) ? value.symbols : []
  const items = []
  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index]
    if (symbol === null || symbol === undefined || typeof symbol !== 'object') continue
    const path = typeof symbol.path === 'string' ? symbol.path : ''
    const name = typeof symbol.name === 'string' ? symbol.name : ''
    if (path === '' || name === '') continue
    const line = Number.isFinite(Number(symbol.line)) ? Math.max(1, Math.trunc(Number(symbol.line))) : 1
    const column = Number.isFinite(Number(symbol.column)) ? Math.max(1, Math.trunc(Number(symbol.column))) : 1
    const container = typeof symbol.container === 'string' ? symbol.container : ''
    items.push({
      id: `${path}:${line}:${column}:${name}:${index}`,
      label: name,
      detail: [container, path].filter((part) => part !== '').join(' · '),
      hint: `${line}:${column}`,
      path,
      line,
      column,
    })
  }
  return items
}

/** 草稿恢复只针对真实可写文件（含工作树 diff / 合并视图）；对比、图、外部只读标签不存。 */
G.ideDraftEligible = function ideDraftEligible(tab) {
  if (tab === null || tab === undefined || typeof tab !== 'object') return false
  if (typeof tab.path !== 'string' || tab.path === '' || typeof tab.content !== 'string') return false
  if (tab.external === true || tab.binary === true || tab.tooLarge === true) return false
  if (tab.path.startsWith('~typescript/')) return false
  if (tab.kind === 'graph' || tab.kind === 'history') return false
  if (tab.kind === 'diff') {
    const diff = tab.diff ?? {}
    return diff.compare !== true && diff.editable === true
  }
  return tab.kind === undefined || tab.kind === null || tab.kind === 'file'
}

/** 最近关闭的标签（按项目隔离，栈顶是最后关闭的）。只记位置，不记内容。 */
G.createReopenHistory = function createReopenHistory(limit) {
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : 20
  const buckets = new Map()
  const bucketOf = (root) => {
    const key = typeof root === 'string' ? root : ''
    if (key === '') return null
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = []
      buckets.set(key, bucket)
    }
    return bucket
  }
  const clean = (entry) => {
    if (entry === null || entry === undefined || typeof entry !== 'object') return null
    const path = typeof entry.path === 'string' ? entry.path.trim() : ''
    if (path === '') return null
    const line = Number.isFinite(Number(entry.line)) ? Math.max(1, Math.trunc(Number(entry.line))) : 1
    const column = Number.isFinite(Number(entry.column)) ? Math.max(1, Math.trunc(Number(entry.column))) : 1
    return { path, line, column }
  }
  return Object.freeze({
    record(root, entry) {
      const bucket = bucketOf(root)
      const value = clean(entry)
      if (bucket === null || value === null) return false
      bucket.push(value)
      if (bucket.length > cap) bucket.splice(0, bucket.length - cap)
      return true
    },
    pop(root) {
      const bucket = bucketOf(root)
      if (bucket === null || bucket.length === 0) return null
      return bucket.pop() ?? null
    },
    peek(root) {
      const bucket = bucketOf(root)
      return bucket === null || bucket.length === 0 ? null : { ...bucket[bucket.length - 1] }
    },
    size(root) {
      const bucket = bucketOf(root)
      return bucket === null ? 0 : bucket.length
    },
    clear(root) {
      buckets.delete(typeof root === 'string' ? root : '')
    },
  })
}

/** 最近会话列表（JSON 字符串，避免 selector 每次返回新数组导致频繁重渲染）。 */
function selectRecentSessionsJson(state) {
  const sessions = state === null || state === undefined ? [] : Object.values(state.byId ?? {})
  const rows = sessions
    .filter((session) => session !== null && typeof session === 'object' && typeof session.id === 'string' && session.archived !== true)
    .map((session) => ({
      id: session.id,
      title: typeof session.title === 'string' && session.title !== '' ? session.title : String(session.id).slice(0, 12),
      when: typeof session.updatedAt === 'number' ? session.updatedAt : 0,
      cwd: typeof session.projectionValues?.workingDirectory === 'string'
        ? session.projectionValues.workingDirectory
        : typeof session.cwd === 'string' ? session.cwd : '',
      workspaceId: typeof session.workspaceId === 'string'
        ? session.workspaceId
        : typeof session.projectionValues?.workspaceId === 'string' ? session.projectionValues.workspaceId : '',
      archived: session.archived === true || session.projectionValues?.archived === true || typeof session.archivedAt === 'number' || typeof session.archivedAt === 'string',
      blank: session.blank === true || session.projectionValues?.blank === true,
    }))
    .sort((a, b) => b.when - a.when)
    .slice(0, 15)
  try {
    return JSON.stringify(rows)
  } catch {
    return '[]'
  }
}

/** 当前主视图会话 id（切换会话弹窗的高亮）。 */
function selectMainSessionId(state) {
  const sessions = state === null || state === undefined ? [] : Object.values(state.byId ?? {})
  if (sessions.length === 0) return null
  const main = sessions.find((session) => (session.retainedBy?.mainView ?? 0) > 0)
  return (main ?? sessions[sessions.length - 1])?.id ?? null
}

/** 当前主视图会话的标题（显示在 AI 停靠栏工具条）。 */
function selectSessionTitle(state) {
  const sessions = state === null || state === undefined ? [] : Object.values(state.byId ?? {})
  if (sessions.length === 0) return null
  const main = sessions.find((session) => (session.retainedBy?.mainView ?? 0) > 0)
  const picked = main ?? sessions[sessions.length - 1]
  const title = picked?.title ?? picked?.projectionValues?.title
  return typeof title === 'string' && title !== '' ? title : null
}

/** 当前主视图会话的工作目录（用于默认打开项目）。 */
function selectSessionCwd(state) {
  const sessions = state === null || state === undefined ? [] : Object.values(state.byId ?? {})
  if (sessions.length === 0) return null
  const main = sessions.find((session) => (session.retainedBy?.mainView ?? 0) > 0)
  const picked = main ?? sessions[sessions.length - 1]
  return picked?.projectionValues?.workingDirectory ?? picked?.cwd ?? null
}

/** 可拖拽尺寸 hook：返回 [size, onMouseDown, setSize]。
 *  拖拽过程只改目标元素自身尺寸（rAF 合帧）并发 layout:resize 事件，不触发 IdeApp 整棵树重渲染；
 *  松手时才 setSize 一次，避免拖边框卡顿。 */
G.useSplitter = function useSplitter(options) {
  const { initial, min, max, axis = 'x', invert = false, storageKey, cssVar, targetSelector } = options
  const [size, setSize] = useState(() => {
    let stored = null
    if (storageKey !== undefined) {
      /* 隐私模式下 localStorage 读写会抛，别让一次读取把整个界面挂掉 */
      try { stored = Number(localStorage.getItem(storageKey)) } catch { stored = null }
    }
    return Number.isFinite(stored) && stored > 0 ? Math.min(max, Math.max(min, stored)) : initial
  })
  const dragCleanupRef = useRef(null)
  const findTarget = () => {
    if (typeof targetSelector !== 'string' || targetSelector === '') return null
    try {
      return typeof document !== 'undefined' ? document.querySelector(targetSelector) : null
    } catch {
      return null
    }
  }
  const applyToTarget = (target, value) => {
    if (target === null || target === undefined) return false
    try {
      if (axis === 'x') target.style.width = `${value}px`
      else target.style.height = `${value}px`
      return true
    } catch {
      return false
    }
  }
  /* 初始/恢复持久化尺寸：直接写目标元素，不往 documentElement 挂 CSS 变量
     （根节点自定义属性变化会让整棵文档（含 Monaco/DSH）样式重算，拖拽时非常伤） */
  React.useLayoutEffect(() => {
    const target = findTarget()
    applyToTarget(target, size)
    return undefined
  }, [size, targetSelector])
  /* 拖拽中卸载时没有 mouseup：必须主动收掉全局监听，否则旧闭包会继续 setSize */
  useEffect(() => () => {
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
  }, [])
  const onMouseDown = useCallback((event) => {
    if (event.button !== 0) return
    event.preventDefault()
    const splitter = event.currentTarget
    const target = findTarget()
    const startPosition = axis === 'x' ? event.clientX : event.clientY
    const startSize = size
    let latest = size
    let frame = 0
    let pendingPosition = null
    const applySize = () => {
      frame = 0
      if (pendingPosition === null) return
      const delta = (pendingPosition - startPosition) * (invert ? -1 : 1)
      latest = Math.min(max, Math.max(min, startSize + delta))
      pendingPosition = null
      /* 只改目标元素自身的 width/height：不发散到整个 root 的 CSS 变量 */
      applyToTarget(target, latest)
      /* 聊天栏是 DSH 原生浮层，需要跟着宿主矩形重新定位；终端/Monaco 各自有 ResizeObserver */
      try {
        G.bus.emit('layout:resize', { varName: cssVar ?? '', size: latest })
      } catch {
        /* ignore */
      }
    }
    const onMove = (moveEvent) => {
      pendingPosition = axis === 'x' ? moveEvent.clientX : moveEvent.clientY
      if (frame === 0) {
        frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(applySize) : window.setTimeout(applySize, 16)
      }
    }
    const cleanupDrag = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
      if (frame !== 0) {
        try {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
          else window.clearTimeout(frame)
        } catch {
          /* ignore */
        }
        frame = 0
      }
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      try {
        if (splitter !== null && splitter !== undefined && typeof splitter.removeAttribute === 'function') splitter.removeAttribute('data-dragging')
      } catch {
        /* ignore */
      }
      G.__ideSplitterDragging = false
    }
    dragCleanupRef.current = cleanupDrag
    const onUp = () => {
      cleanupDrag()
      if (pendingPosition !== null) applySize()
      setSize(latest)
      if (storageKey !== undefined) {
        try {
          localStorage.setItem(storageKey, String(latest))
        } catch {
          /* ignore */
        }
      }
      try {
        G.bus.emit('layout:resize-end', { varName: cssVar ?? '', size: latest })
      } catch {
        /* ignore */
      }
    }
    try {
      if (splitter !== null && splitter !== undefined && typeof splitter.setAttribute === 'function') splitter.setAttribute('data-dragging', '')
    } catch {
      /* ignore */
    }
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'
    G.__ideSplitterDragging = true
    try {
      G.bus.emit('layout:resize-start', { varName: cssVar ?? '' })
    } catch {
      /* ignore */
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
  }, [axis, cssVar, invert, max, min, size, storageKey])
  return [size, onMouseDown, setSize]
}



/** 项目相对路径统一成 POSIX 风格：Windows Host/会话引用可能带反斜杠或前导 ./ */
function ideNormalizeProjectPath(value) {
  const raw = String(value ?? '')
  /* 只有 Windows 才把反斜杠当分隔符；macOS/Linux 文件名可含字面反斜杠，不能改。 */
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  return (win ? raw.replace(/\\/g, '/') : raw).replace(/^\.\//, '').replace(/^\/+/, '')
}

G.ideOpenRelativePath = function ideOpenRelativePath(root, absolute) {
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const base = (win ? String(root ?? '').replace(/\\/g, '/') : String(root ?? '')).replace(/\/+$/u, '')
  const file = (win ? String(absolute ?? '').replace(/\\/g, '/') : String(absolute ?? '')).replace(/\/+$/u, '')
  if (file.startsWith(`${base}/`)) return file.slice(base.length + 1)
  if (win && file.length > base.length && file[base.length] === '/'
      && G.sameWorkspacePath(base, file.slice(0, base.length))) {
    return file.slice(base.length + 1)
  }
  return file.split('/').pop()
}

/* 按工作区保存可恢复的普通文件标签：不存 diff/历史/Graph 等虚拟标签，不存文件内容（未保存内容绝不跨会话）。
   localStorage key 用工作区根路径原文（Windows 盘符/反斜杠也只是字符串），失效或解析失败一律当无记录。 */
const IDE_WORKSPACE_SESSION_PREFIX = 'ide-code:tabs:v1:'
const IDE_SESSION_MAX_TABS = 40

function ideWorkspaceSessionKey(root) {
  return `${IDE_WORKSPACE_SESSION_PREFIX}${String(root ?? '')}`
}

/* 懒内容缓冲：待读取 reader 与已读取文本统一由这里管理。
   按键只登记 reader；flush/保存/切标签/备份通过 read 或 capture 取真实文档内容，
   任何删除/写入都必须同时清掉待读取项，避免旧 reader 稍后把新内容覆盖。 */
G.createEditorBufferOps = function createEditorBufferOps(pendingReaders, buffers) {
  const take = (path, reader) => {
    pendingReaders.delete(path)
    let value
    try { value = reader() } catch { value = undefined }
    if (typeof value === 'string') {
      buffers.set(path, value)
      return value
    }
    return undefined
  }
  return {
    drop(path) {
      pendingReaders.delete(path)
      buffers.delete(path)
    },
    clear() {
      pendingReaders.clear()
      buffers.clear()
    },
    has(path) {
      return pendingReaders.has(path) || buffers.has(path)
    },
    set(path, content) {
      pendingReaders.delete(path)
      if (typeof content === 'string') buffers.set(path, content)
      else buffers.delete(path)
    },
    read(path, fallback) {
      const reader = pendingReaders.get(path)
      if (reader !== undefined) {
        const value = take(path, reader)
        if (value !== undefined) return value
      }
      if (buffers.has(path)) return buffers.get(path)
      return fallback
    },
    capture() {
      if (pendingReaders.size === 0) return
      for (const [path, reader] of [...pendingReaders]) take(path, reader)
    },
  }
}

function buildWorkspaceSession(tabs, activePath, cursor) {
  const seen = new Set()
  const list = []
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (tab === null || typeof tab !== 'object') continue
    const kind = tab.kind
    if (kind !== undefined && kind !== null && kind !== 'file') continue
    if (typeof tab.path !== 'string' || tab.path === '') continue
    const path = ideNormalizeProjectPath(tab.path)
    if (path === '' || path.split('/').some((part) => part === '..') || seen.has(path)) continue
    seen.add(path)
    list.push({ path })
    if (list.length >= IDE_SESSION_MAX_TABS) break
  }
  if (list.length === 0) return { version: 1, tabs: [], activePath: null, cursor: null }
  const wantedActive = ideNormalizeProjectPath(activePath ?? '')
  const active = seen.has(wantedActive) ? wantedActive : list[list.length - 1].path
  let savedCursor = null
  if (cursor !== null && typeof cursor === 'object' && ideNormalizeProjectPath(cursor.path ?? '') === active) {
    const line = Number(cursor.line)
    const column = Number(cursor.column)
    if (Number.isFinite(line) && line >= 1 && Number.isFinite(column) && column >= 1) {
      savedCursor = { path: active, line: Math.trunc(line), column: Math.trunc(column) }
    }
  }
  return { version: 1, tabs: list, activePath: active, cursor: savedCursor }
}

function parseWorkspaceSession(raw) {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { return null }
  }
  if (value === null || typeof value !== 'object' || value.version !== 1 || !Array.isArray(value.tabs)) return null
  const pseudoTabs = value.tabs.map((entry) => ({ path: entry !== null && typeof entry === 'object' ? entry.path : '', kind: 'file' }))
  const normalized = buildWorkspaceSession(pseudoTabs, value.activePath, value.cursor)
  return normalized.tabs.length === 0 ? null : normalized
}

G.workspaceSession = Object.freeze({
  key: ideWorkspaceSessionKey,
  build: buildWorkspaceSession,
  parse: parseWorkspaceSession,
})

/**
 * 跳转历史（按工作区隔离，只活在本次插件运行内）。
 * back / forward 都用栈顶存最近一条；当前光标位置由调用方实时采集，不重复存一份。
 */
G.createNavigationHistory = function createNavigationHistory(limit) {
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 50
  const buckets = new Map()
  const clean = (value) => {
    if (value === null || value === undefined || typeof value.path !== 'string' || value.path === '') return null
    const line = Number(value.line)
    const column = Number(value.column)
    return {
      path: value.path,
      line: Number.isFinite(line) && line >= 1 ? Math.trunc(line) : 1,
      column: Number.isFinite(column) && column >= 1 ? Math.trunc(column) : 1,
    }
  }
  const same = (a, b) => a.path === b.path && a.line === b.line && a.column === b.column
  const bucket = (root) => {
    const key = typeof root === 'string' ? root : ''
    if (!buckets.has(key)) buckets.set(key, { back: [], forward: [] })
    return buckets.get(key)
  }
  const pushUnique = (list, entry) => {
    const last = list[list.length - 1]
    if (last !== undefined && same(last, entry)) return
    list.push(entry)
    if (list.length > cap) list.splice(0, list.length - cap)
  }
  return {
    record(root, from, to) {
      const source = clean(from)
      const target = clean(to)
      if (typeof root !== 'string' || root === '' || source === null) return false
      if (target !== null && same(source, target)) return false
      const state = bucket(root)
      pushUnique(state.back, source)
      state.forward.length = 0
      return true
    },
    peekBack(root) {
      const state = buckets.get(root)
      return state === undefined || state.back.length === 0 ? null : state.back[state.back.length - 1]
    },
    peekForward(root) {
      const state = buckets.get(root)
      return state === undefined || state.forward.length === 0 ? null : state.forward[state.forward.length - 1]
    },
    commitBack(root, current) {
      const state = buckets.get(root)
      if (state === undefined || state.back.length === 0) return null
      const target = state.back.pop()
      const here = clean(current)
      if (here !== null && !same(here, target)) pushUnique(state.forward, here)
      return target
    },
    commitForward(root, current) {
      const state = buckets.get(root)
      if (state === undefined || state.forward.length === 0) return null
      const target = state.forward.pop()
      const here = clean(current)
      if (here !== null && !same(here, target)) pushUnique(state.back, here)
      return target
    },
    availability(root) {
      const state = buckets.get(root)
      return state === undefined ? { back: false, forward: false } : { back: state.back.length > 0, forward: state.forward.length > 0 }
    },
  }
}

/* 弹窗焦点：打开时移入对话框、Tab 循环（复用 core 的 helper），关闭时还给触发控件。
   通用 G.Modal 自带初始输入框聚焦，这里若发现焦点已在 dialog 内就不抢走。 */
G.useModalFocus = function useModalFocus(active, containerRef, options) {
  const restoreFocusRef = useRef(null)
  const triggerFocusRef = useRef(null)
  const activeRef = useRef(false)
  /* 子组件（如 G.Modal）的 useLayoutEffect 会先于本 hook 的 passive effect 聚焦输入框，
     等 effect 执行时 activeElement 已被改成弹窗控件；必须在渲染阶段提前记录触发控件。 */
  if (active === true && activeRef.current !== true) {
    const doc = containerRef?.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    triggerFocusRef.current = doc?.activeElement ?? null
  }
  activeRef.current = active === true
  useEffect(() => {
    if (active !== true) return undefined
    const selector = options?.selector ?? ''
    const root = containerRef?.current ?? null
    const dialog = root === null
      ? null
      : selector === ''
        ? root
        : (typeof root.querySelector === 'function' ? root.querySelector(selector) : null)
    const doc = dialog?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    restoreFocusRef.current = triggerFocusRef.current ?? doc?.activeElement ?? null
    triggerFocusRef.current = null
    let timer = null
    const onKey = (event) => { G.trapModalTab(dialog, event) }
    if (dialog !== null && typeof dialog.addEventListener === 'function') dialog.addEventListener('keydown', onKey)
    if (dialog !== null) {
      timer = window.setTimeout(() => {
        const nodes = G.modalFocusableElements(dialog)
        const current = doc?.activeElement ?? null
        const inside = current !== null && typeof dialog.contains === 'function' && dialog.contains(current)
        if (nodes.length > 0 && !inside && typeof nodes[0].focus === 'function') nodes[0].focus()
      }, 0)
    }
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      if (dialog !== null && typeof dialog.removeEventListener === 'function') dialog.removeEventListener('keydown', onKey)
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      if (restore !== null && restore !== undefined && typeof restore.focus === 'function'
        && (typeof doc?.contains !== 'function' || doc.contains(restore))) restore.focus()
    }
  }, [active, containerRef, options?.selector])
}

G.IdeApp = function IdeApp(props) {
  const t = G.useT()
  const theme = G.useTheme()
  const problems = G.useProblems()
  const skinBackdrop = typeof G.useSkinBackdrop === 'function' ? G.useSkinBackdrop() : { available: false }
  const solidPalette = typeof G.usePalette === 'function' ? G.usePalette() : null
  useEffect(() => {
    try {
      if (window.__idePaletteLogs === undefined) window.__idePaletteLogs = 20
      if (window.__idePaletteLogs > 0) {
        window.__idePaletteLogs -= 1
        void G.api('dev.log', {
          message: `app-palette null=${solidPalette === null || solidPalette === undefined} isDark=${solidPalette === null || solidPalette === undefined ? '?' : solidPalette.isDark === true} bg=${solidPalette === null || solidPalette === undefined ? '?' : String(solidPalette.bg)}`,
        }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
  }, [solidPalette])
  const [backdropOn, setBackdropOn] = useState(() => G.backdropPref.get())
  const [backdropStrength, setBackdropStrength] = useState(() => (
    G.backdropStrengthPref !== null && G.backdropStrengthPref !== undefined && typeof G.backdropStrengthPref.get === 'function'
      ? G.backdropStrengthPref.get()
      : null
  ))
  const backdropActive = backdropOn && skinBackdrop.available === true

  // slot 标准 props（main keyed slot 始终提供 useSessions）
  const useSessions = props.useSessions
  const sessionCwd = useSessions !== undefined ? useSessions(selectSessionCwd) : null
  /* boot 只在挂载时跑一次；会话目录变化由下面的跟随 effect 处理，不能重跑/取消 boot */
  const sessionCwdRef = useRef(sessionCwd)
  sessionCwdRef.current = sessionCwd
  const sessionTitle = useSessions !== undefined ? useSessions(selectSessionTitle) : null
  const currentSessionId = useSessions !== undefined ? useSessions(selectMainSessionId) : null
  const [sessionsOpen, setSessionsOpen] = useState(false)
  /* 会话弹窗里选中的工作区（null = 跟随当前 IDE 项目） */
  const [sessionWorkspacePath, setSessionWorkspacePath] = useState(null)
  const [sessionWorkspacePicker, setSessionWorkspacePicker] = useState(false)
  const recentSessionsJson = useSessions !== undefined ? useSessions(selectRecentSessionsJson) : '[]'
  const recentSessionsRaw = useMemo(() => {
    let parsed
    try {
      parsed = JSON.parse(recentSessionsJson)
    } catch {
      return []
    }
    return Array.isArray(parsed) ? parsed : []
  }, [recentSessionsJson])

  const [ui, setUi] = useState(() => {
    const saved = readJson(IDE_LS.ui) ?? {}
    return {
      view: typeof saved.view === 'string' ? saved.view : 'explorer',
      chatOpen: saved.chatOpen !== false,
      terminalOpen: saved.terminalOpen === true,
      sidebarOpen: saved.sidebarOpen !== false,
    }
  })
  const [project, setProject] = useState(null)
  const sessionWorkspaceMismatch = useMemo(() => {
    const root = typeof project?.root === 'string' ? project.root : ''
    const cwd = typeof sessionCwd === 'string' ? sessionCwd : ''
    return root !== '' && cwd !== '' && G.sameWorkspacePath(root, cwd) !== true
  }, [project?.root, sessionCwd])
  const sessionWorkspaceMismatchRef = useRef(sessionWorkspaceMismatch)
  sessionWorkspaceMismatchRef.current = sessionWorkspaceMismatch
  /* 拖拽/粘贴模块没有 React 状态可读，用单向只读桥接同一判定，避免绕过 workspaceMismatch 守卫 */
  G.ideRefWorkspaceMismatch = sessionWorkspaceMismatch === true
  /* IDE 卸载后经典模式仍在用这个全局；不复位会让引用插入一直被误判为跨工作区。 */
  useEffect(() => () => { G.ideRefWorkspaceMismatch = false }, [])
  /* 只列出「当前工作区」的会话：经典模式里会话归属工作区，切换工作区后历史应隔离 */
  const recentSessions = useMemo(() => {
    const root = typeof project?.root === 'string' ? project.root : ''
    if (root === '') return recentSessionsRaw
    return recentSessionsRaw.filter((row) => row !== null && typeof row === 'object' && (G.sameWorkspacePath(row.cwd, root) || row.cwd === ''))
  }, [recentSessionsRaw, project?.root])
  const [bootError, setBootError] = useState('')
  const [hostStale, setHostStale] = useState(false)
  const [banner, setBanner] = useState('')
  /* 横幅上的可选动作（例如被自检拦下时的「仍然保存」）：与 banner 同行渲染。
     单独一份 state 而不是塞进 banner 字符串，是因为要挂 onClick。 */
  const [bannerAction, setBannerAction] = useState(null)
  /* 被拦文件的错误列表 + 当前显示到第几条：横幅上的「下一条」用它推进 */
  const pipelineErrorCursorRef = useRef(new Map())
  const [tabs, setTabs] = useState([])
  const [activePath, setActivePath] = useState(null)
  const activePathRef = useRef(activePath)
  activePathRef.current = activePath
  const pendingOpenAtRef = useRef(null)
  const restoringRootRef = useRef(null)
  const restoreTaskRef = useRef(null)
  const sessionGenerationRef = useRef(0)
  const sessionSaveTimerRef = useRef(null)
  /* 标签身份与最新一次「打开文件」请求：异步读盘/写盘返回后据此丢弃过期响应，不能按相对路径误伤同名新标签 */
  const tabIdentityRef = useRef(0)
  const openSeqRef = useRef(0)
  const recentlyClosedRef = useRef(null)
  if (recentlyClosedRef.current === null) recentlyClosedRef.current = G.createReopenHistory(20)
  /* 未保存草稿：按文件串行写入/删除，防止防抖备份与保存后的清理乱序，旧草稿把新内容又写回来 */
  const draftTimersRef = useRef(new Map())
  const draftChainsRef = useRef(new Map())
  const draftPromptRef = useRef(null)
  const advanceDraftPromptRef = useRef(null)
  const backupDraftNowRef = useRef(null)
  const flushDraftBackupsRef = useRef(null)
  const saveMergeTabRef = useRef(null)
  /* 选区（给右侧 AI 用）单独更新；光标位置/行数走 G.cursorStore，避免每次按键重渲染整个 IDE。 */
  const [selection, setSelection] = useState(null)
  /* 编辑器内容缓冲：Monaco 每次按键只写这里，300ms 停顿后才同步进 tabs（保存/自动保存直接读缓冲）。 */
  const editorBuffersRef = useRef(new Map())
  const tabsRef = useRef([])
  const reloadTabFromDiskRef = useRef(null)
  const flushTimerRef = useRef(null)
  const selectionTimerRef = useRef(null)
  const pendingSelectionRef = useRef(null)
  const flushBuffersRef = useRef(null)
  /* 懒内容缓冲：按键时只登记「该路径有未同步内容 + 读取器」，真正 getValue/setTabs
     留到 300ms flush、保存、切标签或草稿备份时。Map 的值是 () => 最新文本。 */
  const editorPendingReadersRef = useRef(new Map())
  const editorBufferOpsRef = useRef(null)
  if (editorBufferOpsRef.current === null) editorBufferOpsRef.current = G.createEditorBufferOps(editorPendingReadersRef.current, editorBuffersRef.current)
  const {
    drop: dropEditorBuffer,
    clear: clearEditorBuffers,
    has: hasEditorBuffer,
    set: setEditorBuffer,
    read: readEditorBuffer,
    capture: capturePendingEditorBuffers,
  } = editorBufferOpsRef.current
  /* ── 跳转历史（⌘/Ctrl 快捷键与标签栏前进后退按钮共用） ───────────── */
  const navHistoryRef = useRef(null)
  if (navHistoryRef.current === null) navHistoryRef.current = G.createNavigationHistory(50)
  const navBusyRef = useRef(false)
  /* 连续按后退时编辑器 reveal 有 ~80ms 延迟：这期间把「上一次跳转目标」当作当前位置，
     否则第二次后退采集到的还是旧光标，会把中转位置从前进栈里漏掉。 */
  const navPendingRef = useRef(null)
  const [navAvailability, setNavAvailability] = useState({ back: false, forward: false })
  const syncNavAvailability = useCallback(() => {
    const next = navHistoryRef.current.availability(G.projectRoot)
    setNavAvailability((prev) => (prev.back === next.back && prev.forward === next.forward ? prev : next))
  }, [])
  const captureNavLocation = useCallback(() => {
    const root = G.projectRoot
    if (typeof root !== 'string' || root === '') return null
    const pending = navPendingRef.current
    if (pending !== null) {
      const cursor = G.cursorStore?.get?.() ?? null
      const cursorLine = cursor === null ? -1 : Number(cursor.line)
      const cursorColumn = cursor === null ? -1 : Number(cursor.column)
      const cursorPath = cursor === null ? '' : ideNormalizeProjectPath(cursor.path ?? '')
      if (pending.root !== root || Date.now() > pending.expiresAt) {
        navPendingRef.current = null
      } else if (cursorPath === pending.location.path && Math.trunc(cursorLine) === pending.location.line && Math.trunc(cursorColumn) === pending.location.column) {
        navPendingRef.current = null
      } else {
        return pending.location
      }
    }
    const currentActive = activePathRef.current
    if (typeof currentActive !== 'string' || currentActive === '') return null
    const path = ideNormalizeProjectPath(currentActive)
    if (path === '') return null
    const tab = (tabsRef.current ?? []).find((item) => ideNormalizeProjectPath(item.path) === path)
    if (tab === undefined || tab.kind === 'graph' || tab.kind === 'history' || tab.kind === 'diff') return null
    const cursor = G.cursorStore?.get?.() ?? null
    const same = cursor !== null && ideNormalizeProjectPath(cursor.path ?? '') === path
    const line = same ? Number(cursor.line) : 1
    const column = same ? Number(cursor.column) : 1
    return {
      path,
      line: Number.isFinite(line) && line >= 1 ? Math.trunc(line) : 1,
      column: Number.isFinite(column) && column >= 1 ? Math.trunc(column) : 1,
    }
  }, [])
  const recordNav = useCallback((from, to) => {
    const root = G.projectRoot
    if (typeof root !== 'string' || root === '') return
    if (navHistoryRef.current.record(root, from, to)) syncNavAvailability()
  }, [syncNavAvailability])
  /** 切换普通标签：先采集出发位置，再切 activePath。项目恢复/关闭标签不经过这里。 */
  const activateTab = useCallback((rawPath) => {
    if (typeof rawPath !== 'string' || rawPath === '') return
    const path = ideNormalizeProjectPath(rawPath)
    const current = activePathRef.current === null ? '' : ideNormalizeProjectPath(activePathRef.current)
    if (path === '' || path === current) return
    const from = captureNavLocation()
    flushBuffersRef.current?.()
    activePathRef.current = path
    setActivePath(path)
    recordNav(from, { path, line: 1, column: 1 })
  }, [captureNavLocation, recordNav])
  /* 被自检拦下的文件：自动保存必须跳过它们，否则 700ms 后照样把有错误的草稿写进磁盘，
     拦不拦等于没拦。只有用户再次显式 ⌘S（重新自检）或标签关掉才解除。 */
  const pipelineBlockedRef = useRef(new Set())
  /* Docker 缺镜像的提示每会话只说一次：它挂在每次保存上会变成噪声 */
  const pipelineDockerHintedRef = useRef(false)
  const [refreshToken, setRefreshToken] = useState(0)
  const [gitRefreshToken, setGitRefreshToken] = useState(0)
  G.gitStatusCache?.setGeneration?.(gitRefreshToken)
  const [sshRefreshToken, setSshRefreshToken] = useState(0)
  const [gitStatus, setGitStatus] = useState(null)
  const gitSignatureRef = useRef('')
  /* 发起 git.status 时的根与代次；根切换后旧请求不得清掉新根的 owner/状态。 */
  const gitInFlightRef = useRef(null)
  /* refreshGit 自己推进 gitRefreshToken 时置位，让下面的 effect 跳过一次重取，避免同一次状态变化双发 git.status。 */
  const gitSelfTokenRef = useRef(false)
  const uiRef = useRef(ui)
  uiRef.current = ui
  const gitFetchRef = useRef({ root: '', at: 0 })
  const [modal, setModal] = useState(null)
  const [tabMenu, setTabMenu] = useState(null)
  const tabMenuRef = useRef(null)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [shortcutsTab, setShortcutsTab] = useState('keys')
  const shortcutsDialogRef = useRef(null)
  const shortcutsReturnFocusRef = useRef(null)
  const modalHostRef = useRef(null)
  const workspaceDialogRef = useRef(null)
  const sessionsDialogRef = useRef(null)
  const aiTurnsDialogRef = useRef(null)
  const branchDialogRef = useRef(null)
  const lspGuideRef = useRef(null)
  const [aiTurnsOpen, setAiTurnsOpen] = useState(false)
  const [lspGuide, setLspGuide] = useState(null)
  /* 更上层弹窗的 Esc 监听常驻在 App 挂载时注册，用 ref 读最新打开状态，避免重新注册落到 G.Modal 之后 */
  const shellOverlayStateRef = useRef({ shortcutsOpen: false, aiTurnsOpen: false, lspGuide: null })
  shellOverlayStateRef.current = { shortcutsOpen, aiTurnsOpen, lspGuide }
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => (typeof G.onboarding?.dismissed === 'function' ? G.onboarding.dismissed() : false))
  /* 保存流水线两个开关（整理 / 自检）：状态栏可点，偏好存 localStorage */
  const [pipelinePrefs, setPipelinePrefs] = useState(() => (typeof G.savePipeline?.read === 'function' ? G.savePipeline.read() : { format: true, lint: true }))
  /* 当前工作区的语言服务状态：状态栏据此提示「仅高亮 / 缺哪个服务」，不静默降级 */
  const [languageStatus, setLanguageStatus] = useState(null)
  /* 上次保存自检没有拿到语义结论的文件路径：状态栏据此标「未检查」，空列表不能当干净 */
  const [uncheckedPath, setUncheckedPath] = useState(null)
  /* 编辑器显示偏好（字号 / 自动换行 / Tab 宽度）：状态栏点开弹层修改，存 localStorage */
  const [editorPrefs, setEditorPrefs] = useState(() => (typeof G.editorPrefs?.read === 'function' ? G.editorPrefs.read() : { fontSize: 13, wordWrap: false, tabSize: null }))
  const [definitionPicker, setDefinitionPicker] = useState(null)
  /* ⌘P / ⌘⇧P / ⌥⇧T 共用的选择器状态：{ kind, items, loading } */
  const [picker, setPicker] = useState(null)
  const taskPickerSeqRef = useRef(0)
  const pickerFilesSeqRef = useRef(0)
  const pickerFilesRef = useRef({ at: 0, root: '', files: null })
  /* ⌘T 工作区符号：输入时防抖重新查询；用 ref 维护序号/定时器，旧请求晚到不能覆盖新查询结果。 */
  const symbolSearchRef = useRef(null)
  const cancelSymbolSearch = useCallback(() => {
    const state = symbolSearchRef.current
    if (state === null) return
    if (state.timer !== null && state.timer !== undefined) window.clearTimeout(state.timer)
    state.timer = null
    state.seq += 1
    symbolSearchRef.current = null
  }, [])
  const [branchMenu, setBranchMenu] = useState(null)
  const branchMenuSeqRef = useRef(0)
  const [workspaceDialog, setWorkspaceDialog] = useState(null)
  const [worktreeState, setWorktreeState] = useState({ loading: false, items: [], root: '' })
  const [worktreeBusy, setWorktreeBusy] = useState(false)
  const [workspaceSessions, setWorkspaceSessions] = useState({ status: 'idle', sessions: [], groups: [], sessionIds: [], archivedSessionIds: [] })
  const [workspaceIndex, setWorkspaceIndex] = useState([])
  const [recentCurrentIds, setRecentCurrentIds] = useState([])
  const [bootStage, setBootStage] = useState('idle')
  useLayoutEffect(() => {
    /* App 挂载是新实例：先清掉上一实例的 boot 完成标记，避免 open-with 看到陈旧 true */
    G.ideBootDone = false
  }, [])
  useEffect(() => {
    if (bootStage === 'done') {
      G.ideBootDone = true
      void G.api('dev.log', { message: 'boot-stage done' }).catch(() => {})
    } else if (bootStage === 'loading') {
      G.ideBootDone = false
    }
    return () => { if (bootStage === 'done') G.ideBootDone = false }
  }, [bootStage])
  /* 会话运行状态（与经典侧边栏同源：uiSession.sessionStatus，含 running/pendingInteraction/completionUnread） */
  const [sessionStatuses, setSessionStatuses] = useState(() => new Map())
  const [sessionStatusReady, setSessionStatusReady] = useState(false)
  const aiTurnWatchRef = useRef({ chain: Promise.resolve(), sessions: new Map(), settled: new Set() })
  const sessionStatusesRef = useRef(new Map())
  sessionStatusesRef.current = sessionStatuses
  useEffect(() => {
    const ui = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiSession')
    const source = ui?.sessionStatus
    if (source === undefined || source === null || typeof source.getSnapshot !== 'function') return undefined
    setSessionStatusReady(true)
    const sync = () => {
      try {
        const snapshot = source.getSnapshot()
        if (snapshot instanceof Map) setSessionStatuses(new Map(snapshot))
      } catch {
        /* ignore */
      }
    }
    sync()
    if (typeof source.subscribe !== 'function') return undefined
    const dispose = source.subscribe(sync)
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  }, [])
  /* 每个工作区里的每个会话独立记 AI 回合：切走会话不提前收尾，只有该会话自身停止才结束。 */
  useEffect(() => {
    const root = typeof project?.root === 'string' ? project.root : ''
    const cwd = typeof sessionCwd === 'string' ? sessionCwd : ''
    /* 会话属于别的工作区（会话弹窗里跨项目选中的会话）时不能按 IDE 项目根拍回合快照：
       会漏记 AI 在会话目录里的改动，还把本项目的用户保存误当 AI 改动。宁缺卡不错记。 */
    const trackedRoot = root === '' || cwd === '' || G.sameWorkspacePath(cwd, root) === true ? root : ''
    const sessionId = typeof currentSessionId === 'string' ? currentSessionId : ''
    const watch = aiTurnWatchRef.current
    const sessions = new Map(watch.sessions)
    const settled = new Set(watch.settled)
    const tasks = []
    for (const [key, entry] of sessions) {
      const status = sessionStatuses instanceof Map ? sessionStatuses.get(entry.sessionId) : undefined
      /* status 缺失可能只是会话列表尚未同步，不能当成停止；明确不在 running 才收尾。 */
      if (status !== undefined && status.running !== true) {
        sessions.delete(key)
        settled.add(key)
        tasks.push(() => G.api('ai.turnEnd', { root: entry.root, sessionId: entry.sessionId }).catch(() => undefined))
      }
    }
    if (trackedRoot !== '' && sessionId !== '') {
      const status = sessionStatuses instanceof Map ? sessionStatuses.get(sessionId) : undefined
      const key = `${trackedRoot}\u0000${sessionId}`
      if (status?.running === true && !sessions.has(key)) {
        sessions.set(key, { root: trackedRoot, sessionId })
        settled.delete(key)
        tasks.push(() => G.api('ai.turnBegin', { root: trackedRoot, sessionId }).catch(() => undefined))
      } else if (status !== undefined && status.running !== true && !sessions.has(key) && !settled.has(key)) {
        /* 空闲会话补一次收尾：清理上次页面关闭/崩溃时遗留的 active 指针。 */
        settled.add(key)
        tasks.push(() => G.api('ai.turnEnd', { root: trackedRoot, sessionId }).catch(() => undefined))
      }
    }
    if (tasks.length === 0) return
    watch.sessions = sessions
    watch.settled = settled
    watch.chain = watch.chain.then(async () => {
      for (const task of tasks) await task()
      setGitRefreshToken((token) => token + 1)
    })
  }, [sessionStatuses, currentSessionId, project?.root, sessionCwd])
  /* 清理崩溃/关页遗留且已不在活跃会话列表中的 AI 回合，避免永久阻断该工作区的撤销。 */
  useEffect(() => {
    const root = typeof project?.root === 'string' ? project.root : ''
    if (sessionStatusReady !== true || root === '') return undefined
    const watch = aiTurnWatchRef.current
    let cancelled = false
    watch.chain = watch.chain.then(async () => {
      if (cancelled) return
      let state = null
      try { state = await G.api('ai.turnState', { root }) } catch { return }
      const active = Array.isArray(state?.active) ? state.active : []
      const statuses = sessionStatusesRef.current instanceof Map ? sessionStatusesRef.current : new Map()
      const pending = active.filter((item) => item !== null && typeof item?.sessionId === 'string' && item.sessionId !== '' && statuses.get(item.sessionId)?.running !== true)
      if (pending.length === 0) return
      let list = null
      try { list = await G.api('workspaces.sessions', { path: root, currentSessionId: '' }) } catch { list = null }
      if (list === null || list?.error) return
      const known = new Set()
      const remember = (value) => { if (typeof value === 'string' && value !== '') known.add(value) }
      for (const id of Array.isArray(list.sessionIds) ? list.sessionIds : []) remember(id)
      for (const item of Array.isArray(list.sessions) ? list.sessions : []) remember(item?.id)
      for (const group of Array.isArray(list.groups) ? list.groups : []) {
        for (const item of Array.isArray(group?.sessions) ? group.sessions : []) remember(item?.id)
      }
      let ended = false
      for (const item of pending) {
        const status = statuses.get(item.sessionId)
        const knownIdle = status !== undefined && status.running !== true
        const missing = status === undefined && item.sessionId !== currentSessionId && !known.has(item.sessionId)
        if (!knownIdle && !missing) continue
        const result = await G.api('ai.turnEnd', { root, sessionId: item.sessionId, turnId: item.turnId }).catch(() => undefined)
        if (result?.skipped !== true) ended = true
      }
      if (ended) setGitRefreshToken((token) => token + 1)
    })
    return () => { cancelled = true }
  }, [sessionStatusReady, sessionStatuses, project?.root, currentSessionId, setGitRefreshToken])
  const [sessionGroupOpen, setSessionGroupOpen] = useState({})
  const [workspaceBusy, setWorkspaceBusy] = useState(false)
  const [branchInput, setBranchInput] = useState('')
  const [branchRename, setBranchRename] = useState(null)
  const [modalPending, setModalPending] = useState(false)
  const [modalError, setModalError] = useState('')
  const bootedRef = useRef(false)
  const [explorerWidth, explorerDrag] = G.useSplitter({ initial: 260, min: 190, max: 520, storageKey: 'ide-code:w:explorer', cssVar: '--ide-w-explorer', targetSelector: '.ide-sidepanel' })
  const [chatWidth, chatDrag] = G.useSplitter({ initial: 430, min: 320, max: 780, axis: 'x', invert: true, storageKey: 'ide-code:w:chat', cssVar: '--ide-w-chat', targetSelector: '.ide-chatpane' })
  const [terminalHeight, terminalDrag] = G.useSplitter({ initial: 230, min: 120, max: 560, axis: 'y', invert: true, storageKey: 'ide-code:h:terminal', cssVar: '--ide-h-terminal', targetSelector: '.ide-termpane' })
  useEffect(() => {
    tabsRef.current = tabs
  }, [tabs])

  const patchUi = useCallback((patch) => {
    setUi((current) => {
      const next = { ...current, ...patch }
      writeJson(IDE_LS.ui, next)
      return next
    })
  }, [])

  /* ── 未保存草稿的本地备份：先落盘再允许保存/切换/关闭，重启后可恢复 ── */
  const cancelDraftTimer = useCallback((path) => {
    const timer = draftTimersRef.current.get(path)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      draftTimersRef.current.delete(path)
    }
  }, [])
  const enqueueDraftTask = useCallback((key, task) => {
    const previous = draftChainsRef.current.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task).catch(() => undefined)
    draftChainsRef.current.set(key, next)
    void next.then(() => {
      if (draftChainsRef.current.get(key) === next) draftChainsRef.current.delete(key)
    })
    return next
  }, [])
  const removeDraft = useCallback((root, path) => {
    cancelDraftTimer(path)
    if (typeof root !== 'string' || root === '' || typeof path !== 'string' || path === '') return Promise.resolve()
    const key = `${root}\0${path}`
    return enqueueDraftTask(key, async () => {
      try { await G.api('fs.draftRemove', { root, path }) } catch { /* 草稿清理失败不影响保存/关闭 */ }
    })
  }, [cancelDraftTimer, enqueueDraftTask])
  const backupDraftNow = useCallback(async (path, options) => {
    const root = options?.root ?? G.projectRoot ?? project?.root ?? ''
    if (typeof root !== 'string' || root === '' || G.projectRoot !== root) return
    const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (tab === undefined || !G.ideDraftEligible(tab)) return
    const content = typeof options?.content === 'string'
      ? options.content
      : (tab.kind === 'diff'
          ? tab.content
          : readEditorBuffer(path, tab.content))
    if (typeof content !== 'string' || content === tab.savedContent) return
    let bytes = content.length
    try {
      if (typeof TextEncoder !== 'undefined') bytes = new TextEncoder().encode(content).length
    } catch {
      /* 回退字符数估算 */
    }
    if (bytes > 512 * 1024) return
    const revision = typeof options?.revision === 'string' ? options.revision : tab.revision
    const key = `${root}\0${path}`
    await enqueueDraftTask(key, async () => {
      try { await G.api('fs.draftSave', { root, path, content, revision }) } catch { /* 静默：备份失败不打扰输入 */ }
    })
  }, [project, enqueueDraftTask, readEditorBuffer])
  backupDraftNowRef.current = backupDraftNow
  const scheduleDraftBackup = useCallback((path) => {
    const root = G.projectRoot ?? project?.root ?? ''
    if (typeof root !== 'string' || root === '') return
    if (draftTimersRef.current.has(path)) return
    const timer = window.setTimeout(() => {
      draftTimersRef.current.delete(path)
      void backupDraftNowRef.current?.(path)
    }, 400)
    draftTimersRef.current.set(path, timer)
  }, [project])
  const flushDraftBackups = useCallback(() => {
    for (const [path, timer] of [...draftTimersRef.current]) {
      window.clearTimeout(timer)
      draftTimersRef.current.delete(path)
    }
    capturePendingEditorBuffers()
    for (const tab of tabsRef.current ?? []) {
      if (tab === null || tab === undefined) continue
      if (!G.ideDraftEligible(tab)) continue
      /* 按键后到 tabs 落脏之间最多有 300ms 窗口：缓冲已经新于 savedContent 也要备份。 */
      const buffered = editorBuffersRef.current.get(tab.path)
      if (tab.dirty !== true && (buffered === undefined || buffered === tab.savedContent)) continue
      void backupDraftNowRef.current?.(tab.path)
    }
  }, [capturePendingEditorBuffers])
  flushDraftBackupsRef.current = flushDraftBackups

  /* ── 项目打开 ──────────────────────────────────────────────────────── */
  const applyProject = useCallback(async (value) => {
    flushDraftBackupsRef.current?.()
    /* 换项目会清空缓冲与标签：先把仍脏的文件写盘；有任何一个写盘失败就中止切换，保住未保存内容 */
    /* project 是 useCallback 首屏捕获的闭包值，切项目时已过期；projectRef 才是当前项目 */
    if (projectRef.current !== null && projectRef.current !== undefined) {
      for (const tab of tabsRef.current ?? []) {
        if (tab === null || tab === undefined || tab.dirty !== true) continue
        /* 合并标签不自动写盘：草稿已备份，等用户回来确认合并结果 */
        if (tab.kind === 'diff' && tab.diff?.merge === true) continue
        const isCompare = tab.kind === 'diff' && tab.diff?.compare === true
        try {
          const ok = isCompare ? await saveCompareRef.current?.(tab.path) : await saveFileRef.current?.(tab.path)
          if (ok !== true) return false
        } catch {
          return false
        }
      }
    }
    draftPromptRef.current = null
    setModal(null)
    setModalError('')
    setModalPending(false)
    setBanner('')
    setBannerAction(null)
    const previousRoot = G.projectRoot
    if (sessionSaveTimerRef.current !== null) {
      window.clearTimeout(sessionSaveTimerRef.current)
      sessionSaveTimerRef.current = null
    }
    if (typeof previousRoot === 'string' && previousRoot !== '') {
      writeJson(ideWorkspaceSessionKey(previousRoot), buildWorkspaceSession(tabsRef.current, activePathRef.current, G.cursorStore?.get?.() ?? null))
    }
    const nextRoot = typeof value?.root === 'string' && value.root !== '' ? value.root : null
    /* 新工作区的标签与光标等 project 切换提交后再从本机存储恢复；恢复期间暂停自动写回，避免空标签覆盖旧记录 */
    sessionGenerationRef.current += 1
    restoringRootRef.current = nextRoot
    restoreTaskRef.current = null
    navPendingRef.current = null
    G.projectRoot = nextRoot
    syncNavAvailability()
    setProject(value)
    writeJson(IDE_LS.project, nextRoot)
    try {
      if ((window.__ideProjectApplyLogs ?? 20) > 0) {
        window.__ideProjectApplyLogs = (window.__ideProjectApplyLogs ?? 20) - 1
        void G.api('dev.log', { message: `project-apply root=${String(value?.root ?? '')}` }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    setTabs([])
    setActivePath(null)
    setSelection(null)
    if (selectionTimerRef.current !== null) { window.clearTimeout(selectionTimerRef.current); selectionTimerRef.current = null }
    pendingSelectionRef.current = null
    clearEditorBuffers()
    if (flushTimerRef.current !== null) { window.clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
    G.cursorStore.set(null)
    setGitStatus(null)
    cancelSymbolSearch()
    /* 旧项目的 fs.files 晚到不能把列表重新弹出来 */
    pickerFilesSeqRef.current += 1
    setPicker(null)
    setRefreshToken((token) => token + 1)
    setGitRefreshToken((token) => token + 1)
    setSshRefreshToken((token) => token + 1)
    return true
  }, [syncNavAvailability, cancelSymbolSearch, clearEditorBuffers])

  const openProjectPath = useCallback(async (path) => {
    setBootError('')
    const value = await G.api('project.open', { path })
    if ((await applyProject(value)) === false) throw new Error(t('app.switchProjectUnsaved'))
    return value
  }, [applyProject, t])

  // 启动：恢复上次项目 → 当前会话工作目录 → 空状态
  useEffect(() => {
    if (bootedRef.current) return
    bootedRef.current = true
    let cancelled = false
    setBootStage('idle')
    void (async () => {
      /* 从工作区菜单点进来的：跳过「恢复上次项目」，直接按入口工作区打开 */
      /* 系统「打开方式」：优先直接打开文件所在目录，绝不先恢复上次项目，避免随后覆盖 */
      const pendingOpenEntries = Array.isArray(G.pendingOpenEntries) ? G.pendingOpenEntries : null
      if (pendingOpenEntries !== null && pendingOpenEntries.length > 0) {
        const firstOpen = pendingOpenEntries.find((entry) => entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && entry.path !== '')
        if (firstOpen !== undefined) {
          const openPath = String(firstOpen.path)
          /* 只有 Windows 需要把反斜杠归一为分隔符；POSIX 文件名中的 '\' 是合法字符，
             用归一串的索引去切原串会算错目录。归一与切片必须用同一套字符串。 */
          const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
          const openDir = firstOpen.kind === 'dir'
            ? openPath
            : G.parentDirOf(openPath, win)
          try {
            const value = await G.api('project.open', { path: openDir })
            if (!cancelled) applyProject(value)
            void G.api('dev.log', { message: `open-with boot workspace=${value.root}` }).catch(() => {})
            return
          } catch (error) {
            if (!cancelled) setBootError(G.errorText(error))
          }
        }
      }
      const preferSessionWorkspace = G.pendingSessionEntry === true
      if (preferSessionWorkspace) G.pendingSessionEntry = false
      const pendingEntry = G.pendingEntryWorkspace
      if (pendingEntry !== null && pendingEntry !== undefined && typeof pendingEntry.key === 'string') {
        try {
          const listValue = await G.api('workspaces.list', {})
          const list = Array.isArray(listValue?.workspaces) ? listValue.workspaces : []
          const matched = list.find((item) => item !== null && item.id === pendingEntry.key)
          if (matched !== undefined && typeof matched.path === 'string' && matched.path !== '') {
            const value = await G.api('project.open', { path: matched.path })
            /* entry-sync 可能已经先一步消费了入口：谁先打开谁负责 apply，避免同一 root 二次清空标签并覆盖记录 */
            if (!cancelled && G.pendingEntryWorkspace === pendingEntry) {
              G.pendingEntryWorkspace = null
              applyProject(value)
            }
            return
          }
        } catch {
          /* 回落到恢复上次项目 */
        }
      }
      if (preferSessionWorkspace && typeof sessionCwdRef.current === 'string' && sessionCwdRef.current !== '') {
        try {
          const value = await G.api('project.open', { path: sessionCwdRef.current })
          if (!cancelled) applyProject(value)
          return
        } catch {
          /* 会话工作区打不开就继续回落到上次项目，别停在错误页 */
        }
      }
      const saved = readJson(IDE_LS.project)
      if (typeof saved === 'string' && saved !== '') {
        try {
          const value = await G.api('project.open', { path: saved })
          if (!cancelled) applyProject(value)
          return
        } catch {
          writeJson(IDE_LS.project, null)
        }
      }
      if (typeof sessionCwdRef.current === 'string' && sessionCwdRef.current !== '') {
        try {
          const value = await G.api('project.open', { path: sessionCwdRef.current })
          if (!cancelled) applyProject(value)
        } catch (error) {
          if (!cancelled) setBootError(G.errorText(error))
        }
      }
    })().catch((error) => {
      /* 启动链路里意料之外的异常不能吞掉：吞掉就是白屏且没有任何重试线索 */
      if (!cancelled) setBootError(G.errorText(error))
    }).finally(() => {
      /* 依赖变化触发的 cleanup 不代表组件卸载；这里必须无条件发出 boot 完成信号 */
      setBootStage('done')
    })
    return () => {
      cancelled = true
    }
  }, [applyProject])

  // 探测 Host 半版本：插件升级后若 Host 仍是旧代码（未重启 Harness），给出明确提示
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        await G.api('dev.version', {})
        if (!cancelled) setHostStale(false)
      } catch (error) {
        if (!cancelled && error !== null && typeof error === 'object' && error.code === 'not-found') setHostStale(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  /* ── Git 状态（状态栏 / 资源管理器徽标） ────────────────────────────── */
  const refreshGit = useCallback(async () => {
    if (project === null || project.isGit !== true) {
      if (project === null || G.projectRoot === project.root) {
        gitInFlightRef.current = null
        setGitStatus(null)
        gitSignatureRef.current = ''
      }
      return
    }
    const root = project.root
    if (G.projectRoot !== root) return
    const generation = sessionGenerationRef.current
    if (gitInFlightRef.current !== null
      && gitInFlightRef.current.root === root
      && gitInFlightRef.current.generation === generation) return
    const owner = { root, generation }
    gitInFlightRef.current = owner
    try {
      const value = await G.api('git.status', { root })
      /* 在途期间切了项目就丢弃：否则状态栏会显示上一个仓库的分支与改动 */
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation || gitInFlightRef.current !== owner) return
      /* Git 面板打开时它是状态源（子仓状态由 onStatus 写入，路径带子仓前缀），轮询不要再覆盖，
         否则状态栏/徽标会在根仓与子仓之间跳变。签名变化仍会推进 token 让面板自行重取。 */
      const gitPanelActive = (uiRef.current?.sidebarOpen === true && uiRef.current?.view === 'git')
      if (!gitPanelActive) setGitStatus(value)
      /* 轮询时如果发现工作区状态变化（AI/外部修改了文件），顺带刷新资源管理器与 Git 面板 */
      const signature = JSON.stringify({
        branch: value?.branch ?? '',
        changes: (Array.isArray(value?.changes) ? value.changes : [])
          .map((change) => `${String(change?.path ?? '')}:${String(change?.status ?? '')}`)
          .sort(),
      })
      const previous = gitSignatureRef.current
      gitSignatureRef.current = signature
      if (previous !== '' && previous !== signature) {
        gitSelfTokenRef.current = true
        setRefreshToken((token) => token + 1)
        setGitRefreshToken((token) => token + 1)
      }
    } catch {
      if (G.projectRoot === root && sessionGenerationRef.current === generation && gitInFlightRef.current === owner) setGitStatus(null)
    } finally {
      if (gitInFlightRef.current === owner) gitInFlightRef.current = null
    }
  }, [project])

  useEffect(() => {
    if (gitSelfTokenRef.current) {
      gitSelfTokenRef.current = false
      return
    }
    void refreshGit()
  }, [refreshGit, gitRefreshToken])

  /* AI/外部进程改了文件时，Git 面板与资源管理器要能自动出现标识，不需要手动点 Git 按钮。
     - Git 状态按使用状态自适应：Git 面板打开 3s，交互中 4s，空闲降到 20s；签名变化才刷新面板/资源管理器
     - 非 Git 项目：只在资源管理器可见时每 6s 重读已加载目录，隐藏时停刷 */
  useEffect(() => {
    if (project === null) return undefined
    let lastActivity = Date.now()
    let gitElapsed = 0
    let treeElapsed = 0
    const markActivity = () => { lastActivity = Date.now() }
    const tick = () => {
      if (document.visibilityState !== 'visible') return
      gitElapsed += 1000
      treeElapsed += 1000
      const currentUi = uiRef.current ?? {}
      const active = typeof document.hasFocus === 'function' ? document.hasFocus() : true
      const idle = Date.now() - lastActivity >= 60000
      const gitPanelOpen = currentUi.sidebarOpen === true && currentUi.view === 'git'
      const explorerOpen = currentUi.sidebarOpen === true && currentUi.view === 'explorer'
      const gitEvery = gitPanelOpen ? 3000 : active && !idle ? 4000 : 20000
      if (gitElapsed >= gitEvery) {
        gitElapsed = 0
        void refreshGit()
      }
      if (project.isGit !== true && explorerOpen) {
        if (treeElapsed >= 6000) {
          treeElapsed = 0
          setRefreshToken((token) => token + 1)
        }
      }
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        lastActivity = Date.now()
        gitElapsed = 0
        void refreshGit()
      }
    }
    window.addEventListener('pointerdown', markActivity, true)
    window.addEventListener('keydown', markActivity, true)
    window.addEventListener('wheel', markActivity, { capture: true, passive: true })
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    const stop = G.setVisibleInterval(tick, 1000)
    return () => {
      stop()
      window.removeEventListener('pointerdown', markActivity, true)
      window.removeEventListener('keydown', markActivity, true)
      window.removeEventListener('wheel', markActivity, true)
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [project, refreshGit])

  /* 进入 Git 面板时主动 fetch 一次（限流 15s）：否则 behind 只看本地 remote-tracking ref，
     远端新提交在 fetch 之前永远显示 0。 */
  useEffect(() => {
    if (project === null || project.isGit !== true) return undefined
    if (ui.sidebarOpen !== true || ui.view !== 'git') return undefined
    const now = Date.now()
    const last = gitFetchRef.current
    if (last.root === project.root && now - last.at < 15000) return undefined
    gitFetchRef.current = { root: project.root, at: now }
    let cancelled = false
    void G.api('git.fetch', { root: project.root }).then((value) => {
      if (cancelled || value?.ok !== true) return
      setGitRefreshToken((token) => token + 1)
      setRefreshToken((token) => token + 1)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [project, ui.sidebarOpen, ui.view])

  const gitStatuses = useMemo(() => {
    const map = {}
    for (const change of gitStatus?.changes ?? []) map[change.path] = change.status
    return map
  }, [gitStatus])

  /* 暂存/取消暂存/提交后，已失效的 diff 标签自动关闭：
     工作树 diff 只在文件仍有未暂存改动时有效，暂存区 diff 只在文件仍在暂存区时有效。 */
  useEffect(() => {
    if (project === null || project.isGit !== true || gitStatus === null) return
    const changes = Array.isArray(gitStatus.changes) ? gitStatus.changes : []
    const stagedPaths = new Set(changes.filter((item) => item?.staged === true).map((item) => item.path))
    const unstagedPaths = new Set(changes.filter((item) => item?.staged !== true).map((item) => item.path))
    const current = tabsRef.current ?? []
    const kept = current.filter((tab) => {
      if (tab === null || tab === undefined || tab.kind !== 'diff') return true
      if (tab.diff === null || tab.diff === undefined || tab.diff.compare === true) return true
      if (tab.diff.staged === true) return stagedPaths.has(tab.path)
      return unstagedPaths.has(tab.path)
    })
    if (kept.length === current.length) return
    setTabs(kept)
    setActivePath((active) => (active !== null && kept.some((tab) => tab.path === active) ? active : (kept.length > 0 ? kept[kept.length - 1].path : null)))
  }, [gitStatus, project])

  /* ── 文件打开 / 保存 / 关闭 ─────────────────────────────────────────── */
  /**
   * 打开文件。preview=true 为「临时打开」（VS Code 预览标签，斜体）：
   * 单点文件树只产生一个预览标签，再点其他文件会原地替换它；
   * 双击文件/标签或编辑内容后由调用方/changeFile 固定成普通标签。
   */
  const openFile = useCallback(async (rawPath, options) => {
    if (project === null) return
    const path = ideNormalizeProjectPath(rawPath)
    if (path === '') return
    const root = project.root
    const generation = sessionGenerationRef.current
    const openSeq = ++openSeqRef.current
    const preview = options !== null && options !== undefined && options.preview === true
    const navFrom = options?.history === false || options?.silent === true ? null : captureNavLocation()
    flushBuffersRef.current?.()
    /* 工作树/暂存 diff 与真实文件共用同一 path，但 diff 标签不是文件标签：
       打开文件前先把它收掉，否则会按 diff 标签重载（reloadTabFromDisk 对非 merge diff 直接返回）
       或让新文件标签与 diff 重复。 */
    const isSamePathDiff = (tab, target) => tab !== null && tab !== undefined && tab.kind === 'diff'
      && tab.diff?.merge !== true && ideNormalizeProjectPath(tab.path) === target
    const diffTab = tabs.find((tab) => isSamePathDiff(tab, path))
    if (diffTab !== undefined) {
      /* diff 右侧可能还有未落盘的输入：先落盘，失败（冲突等）就中止打开，保住内容 */
      if (diffTab.dirty === true) {
        try {
          const saved = await saveFileRef.current?.(diffTab.path)
          if (saved === false) return false
        } catch {
          return false
        }
      }
      dropEditorBuffer(diffTab.path)
    }
    const existing = tabs.find((tab) => ideNormalizeProjectPath(tab.path) === path && !isSamePathDiff(tab, path))
    if (existing !== undefined) {
      if (preview !== true && existing.preview === true) {
        setTabs((current) => current.map((tab) => (tab.path === existing.path ? { ...tab, preview: false } : tab)))
      }
      if (diffTab !== undefined) setTabs((current) => current.filter((tab) => !isSamePathDiff(tab, path)))
      /* 已经打开的文件再次点击：先对齐磁盘最新版本（AI/外部修改后不用关掉重开） */
      try {
        await reloadTabFromDiskRef.current?.(existing.path)
      } catch {
        /* ignore */
      }
      if (openSeq !== openSeqRef.current || G.projectRoot !== root || sessionGenerationRef.current !== generation) return false
      const existingPath = ideNormalizeProjectPath(existing.path)
      if (navFrom !== null && navFrom.path !== existingPath) recordNav(navFrom, { path: existingPath, line: 1, column: 1 })
      activePathRef.current = existingPath
      setActivePath(existing.path)
      return true
    }
    try {
      const doc = await G.api('fs.read', { root, path })
      /* 读盘期间切了项目、或又点了别的文件：旧响应不能写进新标签区或抢走焦点 */
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation || openSeq !== openSeqRef.current) return false
      const nextTab = { ...doc, identity: ++tabIdentityRef.current, savedContent: doc.content, dirty: false, savedRevision: doc.revision }
      const targetPath = ideNormalizeProjectPath(doc.path ?? path)
      if (preview === true) {
        /* 读盘期间标签可能已被编辑、固定或关闭：预览替换与 buffer 清理都以 setTabs 的当前态为准。
           目标已存在则不动；干净且无未同步缓冲的预览才原地替换；已变脏/固定/关闭的路径绝不 drop 或复活。 */
        setTabs((current) => {
          const base = current.filter((tab) => !isSamePathDiff(tab, targetPath))
          if (base.some((tab) => ideNormalizeProjectPath(tab.path) === targetPath)) return base
          const previewTab = base.find((tab) => tab.preview === true && tab.dirty !== true && tab.kind !== 'diff' && tab.kind !== 'history' && hasEditorBuffer(tab.path) !== true)
          if (previewTab === undefined) return [...base, { ...nextTab, preview: true }]
          dropEditorBuffer(previewTab.path)
          return base.map((tab) => (
            tab === previewTab || tab.path === previewTab.path ? { ...nextTab, preview: true } : tab
          ))
        })
      } else {
        /* 用函数式更新去重：并发/恢复场景下闭包里的 tabs 可能还没刷新，直接追加会产生重复标签 */
        setTabs((current) => {
          const base = current.filter((tab) => !isSamePathDiff(tab, ideNormalizeProjectPath(doc.path ?? path)))
          return base.some((tab) => ideNormalizeProjectPath(tab.path) === ideNormalizeProjectPath(doc.path ?? path))
            ? base
            : [...base, nextTab]
        })
      }
      recordNav(navFrom, { path: targetPath, line: 1, column: 1 })
      activePathRef.current = targetPath
      setActivePath(targetPath)
      return true
    } catch (error) {
      /* 读盘失败也要守过期：慢盘期间切了项目/又点了别的文件，错误横幅不能落到新项目上并常驻 */
      if (G.projectRoot === root && sessionGenerationRef.current === generation && openSeq === openSeqRef.current
        && options?.silent !== true) setBanner(G.errorText(error))
      return false
    }
  }, [project, tabs, captureNavLocation, recordNav])

  /** 双击标签/文件：把预览标签固定成普通标签。 */
  const pinTab = useCallback((rawPath) => {
    const path = ideNormalizeProjectPath(rawPath)
    setTabs((current) => current.map((tab) => (tab.path === path && tab.preview === true ? { ...tab, preview: false } : tab)))
  }, [])

  /* 从搜索/定位结果打开文件并跳到指定行列（等 tab 切换完成后再触发编辑器 reveal） */
  const openFileAt = useCallback(async (rawPath, line, column, options) => {
    if (typeof rawPath !== 'string' || rawPath === '') return false
    const path = ideNormalizeProjectPath(rawPath)
    const record = options?.history !== false
    const navFrom = record ? captureNavLocation() : null
    const previousActive = activePathRef.current === null ? null : ideNormalizeProjectPath(activePathRef.current)
    const opened = await openFile(path, { ...(options ?? {}), history: false })
    if (opened === false) return false
    const targetLine = Number.isFinite(Number(line)) ? Math.max(1, Math.trunc(Number(line))) : 1
    const targetColumn = Number.isFinite(Number(column)) ? Math.max(1, Math.trunc(Number(column))) : 1
    /* openFile 可能把大小写别名规范成磁盘真实路径；跳转目标必须用同一个身份，否则编辑器找不到 model。 */
    const actualPath = activePathRef.current === null ? path : ideNormalizeProjectPath(activePathRef.current)
    const target = { path: actualPath, line: targetLine, column: targetColumn }
    if (record) recordNav(navFrom, target)
    if (previousActive === actualPath) {
      /* 文件本来就打开着：编辑器/model 已就绪，延迟一帧即可 */
      window.setTimeout(() => {
        try { G.bus.emit('editor:reveal', target) } catch { /* ignore */ }
      }, 80)
      return true
    }
    /* 文件未打开：交给 activePath effect，在 tab 真正切过去之后再 reveal（避免固定 120ms 的竞态） */
    pendingOpenAtRef.current = target
    return true
  }, [openFile, captureNavLocation, recordNav])

  /** 重新打开刚关闭的标签：按项目栈顶依次尝试，文件已删除则继续往前找。 */
  const reopenClosedTab = useCallback(async () => {
    const root = G.projectRoot
    if (typeof root !== 'string' || root === '') return false
    const history = recentlyClosedRef.current
    while (history !== null && history.size(root) > 0) {
      const entry = history.pop(root)
      if (entry === null) break
      try {
        /* 已删除的文件要静默跳过，不能把「读取失败」横幅留在最后成功打开的标签上。 */
        const opened = await openFileAt(entry.path, entry.line, entry.column, { silent: true })
        if (opened !== false) return true
      } catch {
        /* 文件已删除/无权限：继续尝试更早关闭的标签 */
      }
    }
    return false
  }, [openFileAt])

  /** 后退（-1）/ 前进（+1）：重放历史位置时不记录新历史，失败则保持两个栈原样。 */
  const navigateHistory = useCallback(async (direction) => {
    const root = G.projectRoot
    if (typeof root !== 'string' || root === '') return
    if (navBusyRef.current === true) return
    const nav = navHistoryRef.current
    const target = direction < 0 ? nav.peekBack(root) : nav.peekForward(root)
    if (target === null) return
    const current = captureNavLocation()
    navBusyRef.current = true
    try {
      const opened = await openFileAt(target.path, target.line, target.column, { history: false })
      if (opened === false) return
      if (direction < 0) nav.commitBack(root, current)
      else nav.commitForward(root, current)
      navPendingRef.current = { root, location: target, expiresAt: Date.now() + 500 }
      syncNavAvailability()
    } finally {
      navBusyRef.current = false
    }
  }, [openFileAt, captureNavLocation, syncNavAvailability])

  /* 恢复某工作区的普通标签与当前标签光标：只打开仍在磁盘上的文件；缺失/目录静默跳过 */
  const restoreWorkspaceSession = useCallback(async (root, session, generation) => {
    const stillCurrent = () => G.projectRoot === root && sessionGenerationRef.current === generation
    const saved = parseWorkspaceSession(session)
    if (saved === null) return
    const available = []
    for (const entry of saved.tabs) {
      if (!stillCurrent()) return
      try {
        const info = await G.api('fs.stat', { root, path: entry.path })
        if (info?.kind === 'file') available.push(entry.path)
      } catch {
        /* 文件已删除/无权限：不恢复这一项，也不弹横幅打扰 */
      }
    }
    let lastOpened = null
    for (const path of available) {
      if (!stillCurrent()) return
      try {
        const ok = await openFile(path, { silent: true })
        if (ok !== false) lastOpened = path
      } catch {
        /* 单个文件读取失败不阻断其余标签 */
      }
    }
    if (lastOpened === null || !stillCurrent()) return
    const target = available.includes(saved.activePath) ? saved.activePath : lastOpened
    setActivePath(target)
    const cursor = saved.cursor !== null && saved.cursor.path === target ? saved.cursor : null
    const position = { path: target, line: cursor?.line ?? 1, column: cursor?.column ?? 1, focus: false }
    /* 等标签切换后的 Monaco model 挂上，再由编辑器 effect 落光标（编辑器没就绪时会进 pendingReveal）；恢复不抢焦点 */
    window.setTimeout(() => {
      if (!stillCurrent()) return
      try { G.bus.emit('editor:reveal', position) } catch { /* ignore */ }
    }, 100)
  }, [openFile])

  const patchTab = useCallback((path, patch) => {
    setTabs((current) => {
      const next = current.map((tab) => (tab.path === path ? { ...tab, ...patch } : tab))
      tabsRef.current = next
      return next
    })
  }, [])

  /* ── 重启/重载后的未保存草稿恢复：逐个提示，恢复后保存仍会走 revision 冲突对比合并 ── */
  const advanceDraftPrompt = useCallback(async () => {
    const queue = draftPromptRef.current
    if (queue === null || queue === undefined) return
    const stillCurrent = () => G.projectRoot === queue.root && sessionGenerationRef.current === queue.generation
    const tick = () => new Promise((resolve) => { window.setTimeout(resolve, 0) })
    while (queue.index < queue.entries.length) {
      if (!stillCurrent()) {
        draftPromptRef.current = null
        return
      }
      const entry = queue.entries[queue.index]
      queue.index += 1
      let draft = null
      try {
        const value = await G.api('fs.draftRead', { root: queue.root, path: entry.path })
        draft = value?.draft ?? null
      } catch {
        continue
      }
      if (!stillCurrent()) {
        draftPromptRef.current = null
        return
      }
      if (draft === null || typeof draft.content !== 'string' || typeof draft.path !== 'string') continue
      const draftPath = ideNormalizeProjectPath(draft.path)
      let opened = (tabsRef.current ?? []).find((tab) => tab !== null && tab !== undefined && ideNormalizeProjectPath(tab.path) === draftPath)
      if (opened !== undefined && (opened.dirty === true || hasEditorBuffer(opened.path))) continue
      if (opened === undefined) {
        try {
          const ok = await openFile(draftPath, { silent: true, history: false })
          if (!stillCurrent()) {
            draftPromptRef.current = null
            return
          }
          if (ok === false) continue
          await tick()
          opened = (tabsRef.current ?? []).find((tab) => tab !== null && tab !== undefined && ideNormalizeProjectPath(tab.path) === draftPath)
        } catch {
          continue
        }
      }
      if (opened === undefined || !G.ideDraftEligible(opened)) continue
      if (opened.dirty === true || hasEditorBuffer(opened.path)) continue
      if (draft.content === opened.savedContent) {
        void removeDraft(queue.root, draftPath)
        continue
      }
      const root = queue.root
      const generation = queue.generation
      const tabPath = opened.path
      const identity = opened.identity
      const changed = typeof draft.revision === 'string' && draft.revision !== opened.revision
      setBanner(t(changed ? 'editor.draftPromptChanged' : 'editor.draftPrompt', { path: draftPath }))
      setBannerAction({
        label: t('editor.draftRestore'),
        title: t('editor.draftRestore'),
        run: () => {
          void (async () => {
            if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
            const target = (tabsRef.current ?? []).find((tab) => tab !== null && tab !== undefined && tab.path === tabPath && tab.identity === identity)
            if (target === undefined || target.dirty === true || hasEditorBuffer(tabPath) || !G.ideDraftEligible(target)) {
              setBanner('')
              setBannerAction(null)
              void advanceDraftPromptRef.current?.()
              return
            }
            setEditorBuffer(tabPath, draft.content)
            patchTab(tabPath, {
              content: draft.content,
              revision: typeof draft.revision === 'string' && draft.revision !== '' ? draft.revision : target.revision,
              savedContent: target.savedContent,
              savedRevision: target.revision,
              dirty: true,
              preview: false,
            })
            activePathRef.current = tabPath
            setActivePath(tabPath)
            try { G.bus.emit('editor:external-reload', { path: tabPath, content: draft.content }) } catch { /* ignore */ }
            setBanner('')
            setBannerAction(null)
            void advanceDraftPromptRef.current?.()
          })()
        },
        next: {
          label: t('editor.draftDiscard'),
          title: t('editor.draftDiscard'),
          run: () => {
            if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
            void removeDraft(root, tabPath)
            setBanner('')
            setBannerAction(null)
            void advanceDraftPromptRef.current?.()
          },
        },
      })
      return
    }
    draftPromptRef.current = null
  }, [openFile, patchTab, removeDraft, t])
  advanceDraftPromptRef.current = advanceDraftPrompt

  const recoverDrafts = useCallback(async (root, generation) => {
    const stillCurrent = () => G.projectRoot === root && sessionGenerationRef.current === generation
    if (!stillCurrent()) return
    let drafts = []
    try {
      const value = await G.api('fs.draftList', { root })
      drafts = Array.isArray(value?.drafts) ? value.drafts : []
    } catch {
      return
    }
    if (!stillCurrent() || drafts.length === 0) return
    draftPromptRef.current = { root, generation, entries: drafts, index: 0 }
    await advanceDraftPromptRef.current?.()
  }, [])

  /* project 提交后再恢复，保证 openFile 用的是新工作区 */
  useEffect(() => {
    const root = project?.root
    if (typeof root !== 'string' || root === '') return undefined
    if (restoringRootRef.current !== root) return undefined
    const running = restoreTaskRef.current
    if (running !== null && running !== undefined && running.root === root) return undefined
    const generation = sessionGenerationRef.current
    const task = { root, generation }
    restoreTaskRef.current = task
    const session = readJson(ideWorkspaceSessionKey(root))
    void (async () => {
      let restored = false
      try {
        if (session !== null) await restoreWorkspaceSession(root, session, generation)
        if (G.projectRoot === root && sessionGenerationRef.current === generation) await recoverDrafts(root, generation)
        restored = true
      } catch (error) {
        console.error('[ide-code] 恢复工作区会话失败', error)
      } finally {
        if (restoreTaskRef.current === task) restoreTaskRef.current = null
        if (G.projectRoot === root && restoringRootRef.current === root && sessionGenerationRef.current === generation) {
          restoringRootRef.current = null
          /* 只在恢复成功时写回：失败时用当前（可能为空）的标签集合覆写会把上次保存的结构抹掉 */
          if (restored) {
            try {
              const activeTabPath = activePathRef.current
              writeJson(ideWorkspaceSessionKey(root), buildWorkspaceSession(tabsRef.current, activeTabPath, G.cursorStore?.get?.() ?? null))
            } catch (error) {
              console.error('[ide-code] 保存工作区会话失败', error)
            }
          }
        }
      }
    })()
    return undefined
  }, [project?.root, restoreWorkspaceSession, recoverDrafts])

  /* 标签/当前标签变化即保存结构；光标移动不触发 React 渲染，由 handleEditorCursor 的防抖定时器保存 */
  useEffect(() => {
    const root = project?.root
    if (typeof root !== 'string' || root === '' || G.projectRoot !== root) return
    if (restoringRootRef.current === root) return
    writeJson(ideWorkspaceSessionKey(root), buildWorkspaceSession(tabs, activePath, G.cursorStore?.get?.() ?? null))
  }, [tabs, activePath, project?.root])

  /* 系统文件「打开方式」：暴露入口给 99-main 的 pending 轮询（打开指定绝对路径文件）。 */
  const projectRef = useRef(project)
  projectRef.current = project
  const applyProjectRef = useRef(applyProject)
  applyProjectRef.current = applyProject
  const openFileAtRef = useRef(openFileAt)
  openFileAtRef.current = openFileAt
  const openFileRef = useRef(openFile)
  openFileRef.current = openFile
  useEffect(() => {
    const sleep = (ms) => new Promise((resolve) => { window.setTimeout(resolve, ms) })
    const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
    const slash = (value) => win ? String(value ?? '').replace(/\\/g, '/') : String(value ?? '')
    const normalize = (value) => slash(value).replace(/\/+$/, '')
    const dirOf = (value) => G.parentDirOf(value, win)
    const handler = async (entries) => {
      const list = Array.isArray(entries)
        ? entries.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && entry.path !== '')
        : []
      if (list.length === 0) return false
      const first = list[0]
      const targetDir = first.kind === 'dir' ? first.path : dirOf(first.path)
      const targetRoot = normalize(targetDir)
      /* 统一用 sameWorkspacePath：Windows 盘符大小写不算差异，尾斜杠不算差异。 */
      if (!G.sameWorkspacePath(projectRef.current?.root, targetRoot)) {
        try {
          const value = await G.api('project.open', { path: targetDir })
          applyProjectRef.current(value)
          /* 等 React 把项目状态提交；如果 boot 恢复旧项目还在覆盖，继续等目标根稳定 */
          for (let attempt = 0; attempt < 10; attempt += 1) {
            await sleep(150)
            if (G.sameWorkspacePath(projectRef.current?.root, targetRoot)) break
          }
          if (!G.sameWorkspacePath(projectRef.current?.root, targetRoot)) {
            console.error('[ide-code] 目标工作区未稳定', targetRoot, projectRef.current?.root)
            return false
          }
        } catch (error) {
          console.error('[ide-code] 打开文件所在工作区失败', error)
          return false
        }
      }
      const root = normalize(projectRef.current?.root ?? targetRoot)
      void G.api('dev.log', { message: `open-with apply dir=${targetDir} root=${root}` }).catch(() => {})
      const files = list.filter((entry) => entry.kind !== 'dir')
      for (let index = 0; index < files.length; index += 1) {
        const absolute = normalize(files[index].path)
        const rel = G.ideOpenRelativePath(root, absolute)
        if (typeof rel !== 'string' || rel === '' || rel.includes('..')) continue
        void G.api('dev.log', { message: `open-with open rel=${rel}` }).catch(() => {})
        const opened = index === 0
          ? await openFileAtRef.current(rel, 1, 1)
          : await openFileRef.current(rel)
        if (opened === false) {
          void G.api('dev.log', { message: `open-with open-failed rel=${rel}` }).catch(() => {})
          return false
        }
      }
      G.pendingOpenEntries = null
      return true
    }
    G.ideOpenPaths = handler
    return () => {
      if (G.ideOpenPaths === handler) G.ideOpenPaths = null
    }
  }, [])


  /* 未打开文件跳转：activePath 切到目标文件后（子组件编辑器 effect 已先行）再发 reveal */
  useEffect(() => {
    const pending = pendingOpenAtRef.current
    if (pending === null || pending === undefined) return undefined
    if (activePath === null || ideNormalizeProjectPath(activePath) !== ideNormalizeProjectPath(pending.path)) return undefined
    pendingOpenAtRef.current = null
    const timer = window.setTimeout(() => {
      try { G.bus.emit('editor:reveal', pending) } catch { /* ignore */ }
    }, 40)
    return () => window.clearTimeout(timer)
  }, [activePath])

  /* Cmd/Ctrl+点击定义：编辑器 → App 跳转 / 多结果选择（兜底搜索在 host/code.js） */
  useEffect(() => {
    if (G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function') return undefined
    const offOpen = G.bus.on('editor:open-at', (detail) => {
      if (detail === null || detail === undefined || typeof detail.path !== 'string') return
      void openFileAt(detail.path, detail.line, detail.column)
    })
    const offPick = G.bus.on('definition:pick', (detail) => {
      if (detail === null || detail === undefined || !Array.isArray(detail.matches) || detail.matches.length === 0) return
      setDefinitionPicker({
        word: typeof detail.word === 'string' ? detail.word : '',
        matches: detail.matches,
        x: Number.isFinite(Number(detail.x)) ? Number(detail.x) : 240,
        y: Number.isFinite(Number(detail.y)) ? Number(detail.y) : 200,
      })
    })
    return () => {
      offOpen?.()
      offPick?.()
    }
  }, [openFileAt])

  /* 原子恢复标签集合：按快照顺序、去重、最后激活指定文件（避免 openFile 并发产生重复标签） */
  const applyTabs = useCallback(async (paths, active) => {
    if (project === null || !Array.isArray(paths)) return
    const root = project.root
    const generation = sessionGenerationRef.current
    flushBuffersRef.current?.()
    const docs = []
    const seen = new Set()
    for (const path of paths.slice(0, 12)) {
      if (typeof path !== 'string' || path === '' || seen.has(path)) continue
      seen.add(path)
      try {
        const doc = await G.api('fs.read', { root, path })
        if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
        docs.push({ ...doc, identity: ++tabIdentityRef.current, savedContent: doc.content, dirty: false, savedRevision: doc.revision })
      } catch {
        /* 快照里的文件可能已被删除：忽略 */
      }
    }
    if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
    clearEditorBuffers()
    setTabs(docs)
    const wanted = typeof active === 'string' && docs.some((doc) => doc.path === active) ? active : (docs.length > 0 ? docs[docs.length - 1].path : null)
    setActivePath(wanted)
  }, [project])

  const activeTab = useMemo(() => tabs.find((tab) => tab.path === activePath) ?? null, [tabs, activePath])

  /** 当前文件的语言能力说明：状态栏与命令面板共用，避免一处显示「仅高亮」另一处说已就绪。 */
  const languagePresentation = useCallback((status) => {
    const tab = activeTab
    if (tab === null || tab.kind === 'graph' || tab.kind === 'history' || tab.kind === 'diff') return null
    const language = typeof tab.language === 'string' && tab.language !== '' ? tab.language : G.languageOfPath(tab.path)
    if (language === '') return null
    /* 未进能力矩阵的 Monaco 语言（shell / powershell / 各种小语言）按「未接语义 LSP」明确提示，而不是什么都不显示。 */
    const capability = status?.capabilities?.[language] ?? IDE_LANGUAGE_CAPABILITIES[language] ?? { label: language, lsp: '', format: '' }
    const label = capability.label ?? language
    const lspEntry = (status?.servers ?? []).find((item) => item.language === language) ?? null
    const formatterId = capability.format ?? ''
    let formatterText = t('status.languageNoFormat')
    let formatterMissing = false
    if (formatterId === 'prettier') {
      formatterText = 'Prettier'
    } else if (formatterId !== '') {
      const info = status?.formatters?.[formatterId] ?? null
      formatterMissing = info !== null && info.available !== true
      formatterText = info === null ? formatterId : (formatterMissing ? `${info.label}（${t('status.formatterMissing')}）` : info.label)
    }
    const formatterLine = t('status.languageFormatter', { tool: formatterText })
    let text = `${label} · ${t('status.languageHighlightOnly')}`
    let semanticLine = capability.lsp === ''
      ? G.ideNoLspHint(t, capability, formatterId === '' || formatterMissing ? '' : formatterText)
      : t('status.languageHighlightOnlyHint')
    let tone = 'warn'
    if (capability.lsp === 'ts' || IDE_LSP_SERVERS[capability.lsp]?.builtin === true) {
      text = `${label} · ${t('status.languageBuiltin')}`
      semanticLine = t('status.languageBuiltinHint')
      tone = 'ok'
    } else if (capability.lsp !== '') {
      if (status !== null && lspEntry !== null && lspEntry.available !== true) {
        text = `${label} · ${t('status.languageMissing')}`
        semanticLine = lspEntry.hint || t('status.languageMissingHint')
        tone = 'warn'
      } else if (lspEntry !== null && lspEntry.available === true) {
        text = `${label} · ${lspEntry.server}`
        semanticLine = t('status.languageReadyHint', { language, server: lspEntry.server })
        tone = 'ok'
      }
    }
    if (formatterMissing) {
      tone = 'warn'
      text = `${text} · ${t('status.languageFormatter', { tool: formatterText })}`
    }
    if (uncheckedPath !== null && uncheckedPath === tab.path) {
      text = `${text} · ${t('status.languageUnchecked')}`
      semanticLine = `${semanticLine} ${t('status.languageUncheckedHint')}`
      tone = 'warn'
    }
    return { text, detail: `${semanticLine} ${formatterLine}`, tone, language }
  }, [activeTab, t, uncheckedPath])

  /** 语言服务状态栏 / 跳转失败共用入口：已就绪只给提示，缺失或未接入时打开安装引导。 */
  const openLspGuide = useCallback(async (languageArg, silentReady = false) => {
    const root = typeof project?.root === 'string' ? project.root : ''
    if (root === '') {
      G.refToast(t('app.noProject'), 'err')
      return
    }
    const tabLanguage = activeTab !== null && activeTab.kind !== 'graph' && activeTab.kind !== 'history' && activeTab.kind !== 'diff'
      ? (typeof activeTab.language === 'string' && activeTab.language !== '' ? activeTab.language : G.languageOfPath(activeTab.path))
      : ''
    const language = typeof languageArg === 'string' && languageArg !== '' ? languageArg : tabLanguage
    if (language === '') {
      G.refToast(t('status.languageNoFile'), 'err')
      return
    }
    let status = null
    try {
      status = await G.api('lsp.status', { root })
      /* 响应晚到时项目已切走：旧项目的语言状态不能写进新项目状态栏 */
      const liveRoot = typeof projectRef.current?.root === 'string' ? projectRef.current.root : ''
      if (!G.sameWorkspacePath(liveRoot, root)) return
      setLanguageStatus(status ?? null)
    } catch (error) {
      G.refToast(G.errorText(error), 'err')
      return
    }
    const capability = status?.capabilities?.[language] ?? IDE_LANGUAGE_CAPABILITIES[language] ?? { label: language, lsp: '', format: '' }
    const server = (status?.servers ?? []).find((item) => item.language === language) ?? null
    const builtin = capability.lsp === 'ts' || IDE_LSP_SERVERS[capability.lsp]?.builtin === true
    if (builtin || (server !== null && server.available === true)) {
      if (silentReady === true) return
      const hint = languagePresentation(status)
      G.refToast(hint === null ? t('status.languageReadyHint', { language, server: server?.server ?? capability.lsp ?? '' }) : hint.detail, 'info')
      return
    }
    setLspGuide({
      language,
      label: server?.label ?? capability.label ?? language,
      server: server?.server ?? capability.lsp ?? '',
      command: server?.command ?? '',
      kind: server?.kind ?? 'system',
      configPath: status?.configPath ?? '',
      unsupported: capability.lsp === '',
      missing: server !== null && server.available !== true,
    })
  }, [project, activeTab, t, languagePresentation])

  useEffect(() => {
    if (G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function') return undefined
    const off = G.bus.on('lsp:definition-missing', (detail) => {
      void openLspGuide(detail !== null && typeof detail === 'object' ? detail.language : undefined, true)
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [openLspGuide])

  useEffect(() => {
    const root = typeof project?.root === 'string' ? project.root : ''
    if (root === '') {
      setLanguageStatus(null)
      return undefined
    }
    let cancelled = false
    G.api('lsp.status', { root }).then((value) => {
      if (!cancelled) setLanguageStatus(value ?? null)
    }).catch(() => {
      if (!cancelled) setLanguageStatus(null)
    })
    return () => { cancelled = true }
  }, [project?.root, activeTab?.language, activeTab?.path])

  /* 把某个已打开标签重新对齐磁盘内容（AI/外部修改检测、点击文件树时使用）。
     有未保存修改（dirty）时绝不覆盖用户内容。 */
  const reloadTabFromDisk = useCallback(async (path, options) => {
    if (project === null) return false
    const root = project.root
    const generation = sessionGenerationRef.current
    const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (tab === undefined || tab.kind === 'graph' || tab.kind === 'history') return false
    const mergeTab = tab.kind === 'diff' && tab.diff?.merge === true
    if (tab.kind === 'diff' && !mergeTab) return false
    const force = options?.force === true
    const identity = tab.identity
    try {
      const doc = await G.api('fs.read', { root, path })
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return false
      const latest = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path && item.identity === identity)
      if (latest === undefined) return false
      if (latest.dirty === true) {
        if (!force) return false
      } else if (hasEditorBuffer(path)) {
        /* 撤销回已保存内容后 buffer 仍存在（内容等于 savedContent）：外部磁盘变更仍应同步，
           不能只按 hasEditorBuffer 直接忽略，否则标签会一直停在旧内容。 */
        if (readEditorBuffer(path, latest.content) !== latest.savedContent && !force) return false
      }
      const latestMerge = latest.kind === 'diff' && latest.diff?.merge === true
      if (!latestMerge && latest.revision === doc.revision && latest.content === doc.content) {
        /* 内容没变但 stat 元数据变了：只补丁元数据，避免每 1.6s 轮询重复读全文 */
        if (Number(latest.mtimeMs) !== Number(doc.mtimeMs) || Number(latest.size) !== Number(doc.size)) {
          patchTab(path, { size: doc.size, mtimeMs: doc.mtimeMs })
        }
        return false
      }
      dropEditorBuffer(path)
      const patch = {
        content: doc.content,
        revision: doc.revision,
        savedRevision: doc.revision,
        savedContent: doc.content,
        dirty: false,
        size: doc.size,
        mtimeMs: doc.mtimeMs,
      }
      if (latestMerge) {
        /* 合并标签选「使用磁盘版本」：退回普通文件标签，清掉 merge diff 元数据 */
        patch.kind = undefined
        patch.diff = undefined
        patch.compareLeft = undefined
        patch.compareSavedLeft = undefined
        patch.leftRevision = undefined
        patch.rightRevision = undefined
      }
      patchTab(path, patch)
      cancelDraftTimer(path)
      void removeDraft(root, path)
      try {
        G.bus.emit('editor:external-reload', { path, content: doc.content })
      } catch {
        /* ignore */
      }
      return true
    } catch (error) {
      if (force) setBanner(G.errorText(error))
      return false
    }
  }, [project, patchTab, cancelDraftTimer, removeDraft, readEditorBuffer])
  reloadTabFromDiskRef.current = reloadTabFromDisk

  /* AI/外部进程修改磁盘文件：轮询已打开且未修改的标签，自动同步编辑器和标签内容。
     1.6s 一次 fs.mtimes（只 stat），发现 mtime/size 变化才 fs.read 全文。 */
  useEffect(() => {
    if (project === null) return undefined
    let cancelled = false
    let busy = false
    const sync = async () => {
      if (busy || cancelled || document.visibilityState !== 'visible') return
      busy = true
      try {
        const open = (tabsRef.current ?? []).filter((tab) => tab !== null && tab !== undefined
          && typeof tab.path === 'string' && tab.kind !== 'diff' && tab.kind !== 'graph' && tab.kind !== 'history')
        const clean = open.filter((tab) => tab.dirty !== true).slice(0, 24)
        if (clean.length === 0) return
        let result = null
        try {
          result = await G.api('fs.mtimes', { root: project.root, paths: clean.map((tab) => tab.path) })
        } catch {
          return
        }
        const files = result !== null && result !== undefined && result.files !== null && result.files !== undefined ? result.files : {}
        for (const tab of clean) {
          if (cancelled) break
          const info = files[tab.path]
          if (info === null || info === undefined || info.missing === true) continue
          if (Number(info.mtimeMs) === Number(tab.mtimeMs) && Number(info.size) === Number(tab.size)) continue
          await reloadTabFromDisk(tab.path)
        }
      } finally {
        busy = false
      }
    }
    const stop = G.setVisibleInterval(() => { void sync() }, 1600)
    const onVisible = () => { if (document.visibilityState === 'visible') void sync() }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    void sync()
    return () => {
      cancelled = true
      stop()
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [project, reloadTabFromDisk])

  /* 把缓冲内容写回 tabs（停顿 / 保存 / 切换标签时调用），不会在每次按键触发渲染。 */
  const flushEditorBuffers = useCallback(() => {
    capturePendingEditorBuffers()
    const buffers = editorBuffersRef.current
    if (buffers.size === 0) return
    setTabs((current) => {
      let changed = false
      const next = current.map((tab) => {
        if (tab === null || !buffers.has(tab.path)) return tab
        const content = buffers.get(tab.path)
        const dirty = content !== tab.savedContent
        const preview = dirty ? false : tab.preview
        if (tab.content === content && tab.dirty === dirty && tab.preview === preview) return tab
        changed = true
        return { ...tab, content, dirty, preview }
      })
      if (!changed) return current
      tabsRef.current = next
      return next
    })
  }, [capturePendingEditorBuffers])

  flushBuffersRef.current = flushEditorBuffers

  const scheduleEditorFlush = useCallback(() => {
    if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current)
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null
      flushEditorBuffers()
    }, 300)
  }, [flushEditorBuffers])

  /* 普通 Monaco 编辑：每个按键只登记，不调用 model.getValue()；View 等真正需要内容时再取。 */
  const markEditorDirty = useCallback((path, readContent) => {
    if (typeof readContent === 'function') editorPendingReadersRef.current.set(path, readContent)
    const tab = tabsRef.current.find((item) => item !== null && item.path === path)
    if (tab !== undefined && (tab.dirty !== true || tab.preview === true)) {
      setTabs((current) => {
        let changed = false
        const next = current.map((item) => {
          if (item === null || item.path !== path) return item
          if (item.dirty === true && item.preview !== true) return item
          changed = true
          return { ...item, dirty: true, preview: false }
        })
        if (!changed) return current
        tabsRef.current = next
        return next
      })
    }
    scheduleEditorFlush()
    scheduleDraftBackup(path)
  }, [scheduleEditorFlush, scheduleDraftBackup])

  const changeFile = useCallback((path, content) => {
    setEditorBuffer(path, content)
    const tab = tabsRef.current.find((item) => item !== null && item.path === path)
    if (tab !== undefined && tab.dirty !== (content !== tab.savedContent)) {
      /* 只在「干净 ↔ 脏」变化时立刻更新标签圆点，避免每个按键重渲染整棵 IDE 树。 */
      setTabs((current) => {
        let changed = false
        const next = current.map((item) => {
          if (item === null || item.path !== path) return item
          /* 用缓冲里的最新内容而不是本次按键的内容：避免 React 批处理时把「第一次按键」的旧内容回灌给编辑器。 */
          const latest = editorBuffersRef.current.has(path) ? editorBuffersRef.current.get(path) : content
          const dirty = latest !== item.savedContent
          const preview = dirty ? false : item.preview
          if (item.dirty === dirty && item.preview === preview) return item
          changed = true
          return { ...item, content: latest, dirty, preview }
        })
        if (!changed) return current
        tabsRef.current = next
        return next
      })
    }
    scheduleEditorFlush()
    scheduleDraftBackup(path)
  }, [scheduleEditorFlush, scheduleDraftBackup, setEditorBuffer])

  /** 合并视图的保存：把右侧合并结果写到最新磁盘版本之上；磁盘再次变化则刷新左侧但保留右侧。 */
  const saveMergeTab = useCallback(async (path) => {
    if (project === null) return false
    const root = project.root
    const generation = sessionGenerationRef.current
    if (G.projectRoot !== root) return false
    const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (tab === undefined || tab.kind !== 'diff' || tab.diff?.merge !== true) return false
    const identity = tab.identity
    const sameTab = () => G.projectRoot === root
      && sessionGenerationRef.current === generation
      && (tabsRef.current ?? []).some((item) => item !== null && item !== undefined && item.path === path && item.identity === identity && item.kind === 'diff' && item.diff?.merge === true)
    const content = typeof tab.content === 'string' ? tab.content : ''
    try {
      const result = await G.api('fs.write', {
        root,
        path,
        content,
        expectedRevision: tab.diff?.mergeBaseRevision ?? tab.revision,
      })
      if (!sameTab()) return false
      const current = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path && item.identity === identity && item.kind === 'diff' && item.diff?.merge === true)
      const latestContent = current !== undefined && typeof current.content === 'string' ? current.content : content
      if (latestContent !== content) {
        /* 写盘期间用户又改了合并结果：这次只落了旧快照，保留最新输入与合并视图，不删草稿、不回灌旧内容 */
        patchTab(path, {
          content: latestContent,
          revision: result.revision,
          savedRevision: result.revision,
          savedContent: content,
          dirty: true,
          size: result.size,
          mtimeMs: result.mtimeMs,
          diff: {
            ...((current?.diff ?? tab.diff) ?? {}),
            left: content,
            mergeBaseRevision: result.revision,
          },
          diffKey: Date.now(),
        })
        setGitRefreshToken((token) => token + 1)
        void refreshGit()
        return true
      }
      patchTab(path, {
        kind: undefined,
        diff: undefined,
        compareLeft: undefined,
        compareSavedLeft: undefined,
        leftRevision: undefined,
        rightRevision: undefined,
        content,
        revision: result.revision,
        savedRevision: result.revision,
        savedContent: content,
        dirty: false,
        size: result.size,
        mtimeMs: result.mtimeMs,
      })
      cancelDraftTimer(path)
      void removeDraft(root, path)
      try { G.bus.emit('editor:external-reload', { path, content }) } catch { /* ignore */ }
      setBanner('')
      setBannerAction(null)
      setGitRefreshToken((token) => token + 1)
      void refreshGit()
      return true
    } catch (error) {
      if (!sameTab()) return false
      if (error.code === 'revision-conflict') {
        let latest = null
        try { latest = await G.api('fs.read', { root, path }) } catch { latest = null }
        if (!sameTab()) return false
        if (latest !== null && typeof latest.content === 'string') {
          const current = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path && item.identity === identity)
          const draft = typeof current?.content === 'string' ? current.content : content
          patchTab(path, {
            savedContent: latest.content,
            savedRevision: latest.revision,
            revision: latest.revision,
            diff: {
              ...((current?.diff ?? tab.diff) ?? {}),
              left: latest.content,
              mergeBaseRevision: latest.revision,
            },
            diffKey: Date.now(),
            dirty: draft !== latest.content,
          })
          void backupDraftNowRef.current?.(path, { content: draft, revision: latest.revision, root })
          setBanner(t('editor.mergeChangedAgain'))
          setBannerAction({
            label: t('editor.saveMerge'),
            title: t('editor.saveMergeHint'),
            run: () => { void saveMergeTabRef.current?.(path) },
            next: {
              label: t('editor.reloadFromDisk'),
              title: t('editor.reloadFromDiskHint'),
              run: () => { void reloadTabFromDiskRef.current?.(path, { force: true }) },
            },
          })
          return false
        }
      }
      setBanner(G.errorText(error))
      return false
    }
  }, [project, patchTab, refreshGit, cancelDraftTimer, removeDraft, t])
  saveMergeTabRef.current = saveMergeTab

  /**
   * 只负责写盘（自动保存、批量替换前刷盘、流水线通过后都走这里）。
   * options.content 给了就用它（流水线整理后的文本），否则取编辑器缓冲。
   * 流水线本身不在这里：自动保存仅在用户开启「自动保存时整理/自检」后才走 saveFileWithPipeline。
   */
  const saveFile = useCallback(async (path, options) => {
    if (project === null) return false
    const root = project.root
    const generation = sessionGenerationRef.current
    if (G.projectRoot !== root) return false
    const tab = tabsRef.current.find((item) => item !== null && item.path === path)
    if (tab === undefined) return false
    if (tab.external === true) return false
    /* 合并视图只能通过 saveMergeTab 显式确认写盘，自动保存/切项目都不能替用户合并 */
    if (tab.kind === 'diff' && tab.diff?.merge === true) return false
    const identity = tab.identity
    const sameTab = () => G.projectRoot === root
      && sessionGenerationRef.current === generation
      && (tabsRef.current ?? []).some((item) => item !== null && item !== undefined && item.path === path && item.identity === identity)
    /* 缓冲里可能有比 tabs 更新的内容（按键后 300ms 内保存/自动保存） */
    const source = typeof options?.sourceContent === 'string' ? options.sourceContent : undefined
    const content = typeof options?.content === 'string'
      ? options.content
      : readEditorBuffer(path, tab.content)
    if (content === tab.savedContent) {
      const newer = typeof options?.content === 'string' ? readEditorBuffer(path, undefined) : undefined
      if (newer !== undefined && newer !== content && newer !== source) {
        /* 显式保存的是旧快照（如整理结果恰好等于已保存文本），期间的新输入不能被当干净缓冲丢掉 */
        patchTab(path, { content: newer, dirty: true })
        return true
      }
      if (newer === source && source !== content && typeof setEditorBuffer === 'function') setEditorBuffer(path, content)
      else dropEditorBuffer(path)
      if (tab.dirty === true) patchTab(path, { content, dirty: false })
      cancelDraftTimer(path)
      void removeDraft(root, path)
      return true
    }
    try {
      const result = await G.api('fs.write', {
        root,
        path: tab.path,
        content,
        expectedRevision: tab.revision,
      })
      /* 写盘期间关了标签或换了项目：旧响应不能按相对路径覆盖当前同名新标签，也不能清掉它的缓冲 */
      if (!sameTab()) return false
      const pending = readEditorBuffer(path, undefined)
      if (pending === undefined || pending === content || (source !== undefined && pending === source)) {
        /* 缓冲仍等于生成 options.content 时的来源快照：写盘结果就是这份输入的新形态，同步缓冲/标签并清脏；
           只有相对来源快照又敲了新字才保留用户输入 */
        if (pending === source && source !== content && typeof setEditorBuffer === 'function') setEditorBuffer(path, content)
        else dropEditorBuffer(path)
        patchTab(path, { content, revision: result.revision, savedRevision: result.revision, savedContent: content, dirty: false, size: result.size, mtimeMs: result.mtimeMs })
        cancelDraftTimer(path)
        void removeDraft(root, path)
      } else {
        /* 写盘往返期间用户又敲了字：磁盘上是这次写的旧内容，新输入必须仍是脏的，
           否则下一次保存会拿「已保存」当基线，把这段输入当成无改动吞掉 */
        patchTab(path, { content: pending, revision: result.revision, savedRevision: result.revision, savedContent: content, dirty: true, size: result.size, mtimeMs: result.mtimeMs })
      }
      setBanner('')
      // 内容保存不改变目录结构：只刷新 Git 状态，不重载文件树（避免整页闪烁）
      setGitRefreshToken((token) => token + 1)
      void refreshGit()
      return true
    } catch (error) {
      if (!sameTab()) return false
      if (error.code === 'revision-conflict') {
        /* 磁盘被外部/AI 改过：先立即备份本地草稿，再进入左只读磁盘 / 右可编辑草稿的对比合并 */
        const localDraft = readEditorBuffer(path, content)
        const originalRevision = tab.revision
        void backupDraftNowRef.current?.(path, { content: localDraft, revision: originalRevision, root })
        let latest = null
        try { latest = await G.api('fs.read', { root, path }) } catch { latest = null }
        if (!sameTab()) return false
        /* 等磁盘回包期间可能又敲了字：旧备份不是最新输入，先重新备份最新输入，
           确认缓冲没有再次变化后才动编辑器缓冲/进入合并；旧快照绝不回灌 */
        let draft = localDraft
        const currentDraft = readEditorBuffer(path, draft)
        if (currentDraft !== draft) {
          draft = currentDraft
          void backupDraftNowRef.current?.(path, { content: draft, revision: originalRevision, root })
          if (readEditorBuffer(path, draft) !== draft) {
            patchTab(path, { content: draft, dirty: draft !== tab.savedContent })
            return false
          }
        }
        if (latest !== null && latest !== undefined && typeof latest.content === 'string') {
          if (draft === latest.content) {
            dropEditorBuffer(path)
            patchTab(path, { content: draft, revision: latest.revision, savedRevision: latest.revision, savedContent: draft, dirty: false, size: latest.size, mtimeMs: latest.mtimeMs })
            cancelDraftTimer(path)
            void removeDraft(root, path)
            setBanner('')
            setBannerAction(null)
            return true
          }
          dropEditorBuffer(path)
          patchTab(path, {
            kind: 'diff',
            diff: { left: latest.content, staged: false, editable: true, compare: false, merge: true, mergeBaseRevision: latest.revision },
            diffKey: Date.now(),
            content: draft,
            savedContent: latest.content,
            savedRevision: latest.revision,
            revision: latest.revision,
            dirty: draft !== latest.content,
          })
          setBanner(t('editor.mergeHint'))
          setBannerAction({
            label: t('editor.saveMerge'),
            title: t('editor.saveMergeHint'),
            run: () => { void saveMergeTabRef.current?.(path) },
            next: {
              label: t('editor.reloadFromDisk'),
              title: t('editor.reloadFromDiskHint'),
              run: () => { void reloadTabFromDiskRef.current?.(path, { force: true }) },
            },
          })
          return false
        }
        if (draft !== localDraft) patchTab(path, { content: draft, dirty: draft !== tab.savedContent })
        setBanner(t('editor.saveConflict'))
        setBannerAction({
          label: t('editor.reloadFromDisk'),
          title: t('editor.reloadFromDiskHint'),
          run: () => { void reloadTabFromDiskRef.current?.(path, { force: true }) },
        })
      } else setBanner(G.errorText(error))
      return false
    }
  }, [project, patchTab, refreshGit, t, cancelDraftTimer, removeDraft, readEditorBuffer, dropEditorBuffer])

  /**
   * 被自检拦下时的出口：仍然保存。
   * 只跳过「这次的自检」，整理照旧（用户已经点过一次保存，期待的就是整理后的文本落盘），
   * 也不改变流水线开关状态 —— 下一个文件照样被检查。
   */
  const saveRegardless = useCallback(async (path) => {
    if (project === null) return
    const tab = tabsRef.current.find((item) => item !== null && item.path === path)
    if (tab === undefined || tab === null) return
    pipelineBlockedRef.current.delete(path)
    const pendingTimer = autoSaveTimersRef.current.get(path)
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer)
      autoSaveTimersRef.current.delete(path)
    }
    const content = readEditorBuffer(path, tab.content)
    const language = typeof tab.language === 'string' && tab.language !== '' ? tab.language : G.languageOfPath(path)
    let prepared = null
    try {
      if (typeof G.savePipeline?.prepare === 'function' && G.savePipeline.enabled() === true) {
        prepared = await G.savePipeline.prepare({ root: project.root, path, language, content, baseline: tab.savedContent, skipLint: true })
      }
    } catch {
      prepared = null
    }
    setBannerAction(null)
    const next = prepared === null ? content : prepared.content
    const ok = await saveFile(path, { content: next, sourceContent: content })
    const pending = readEditorBuffer(path, undefined)
    if (ok === true && next !== content && (pending === undefined || pending === next) && G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') {
      G.bus.emit('editor:external-reload', { path, content: next })
    }
  }, [project, saveFile])

  /**
   * 显式 ⌘S 与开启 opt-in 后的 700ms 自动保存入口：整理 → 自检 → 通过才写盘（见 00-core.js 的 G.savePipeline）。
   * 默认只有这里会跑流水线；批量替换前刷盘、AI 外部刷新都直接调 saveFile。
   */
  const saveFileWithPipeline = useCallback(async (path) => {
    if (project === null) return
    const tab = tabsRef.current.find((item) => item !== null && item.path === path)
    if (tab === undefined || tab === null) return
    /* 保存冲突产生的合并视图：只走显式合并保存，不跑整理/自检，也不让自动保存替用户写盘 */
    if (tab.kind === 'diff' && tab.diff?.merge === true) {
      void saveMergeTab(path)
      return
    }
    /* 对比标签、外部只读标签、Graph 标签都不进流水线：它们没有「磁盘文件」这一侧 */
    if (tab.external === true || tab.kind === 'diff' || tab.kind === 'graph' || tab.kind === 'history') {
      void saveFile(path)
      return
    }
    if (typeof G.savePipeline?.prepare !== 'function' || G.savePipeline.enabled() !== true) {
      void saveFile(path)
      return
    }
    /* 显式重试：先解除上一轮的拦截，这一轮重新自检决定结果 */
    pipelineBlockedRef.current.delete(path)
    /* 撤掉这个文件待触发的自动保存：流水线中会先整理再写盘，若 700ms 计时器中途触发，
       会把未整理的原文先落一次盘，白写一遍还可能让用户看到两次改动 */
    const pendingTimer = autoSaveTimersRef.current.get(path)
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer)
      autoSaveTimersRef.current.delete(path)
    }
    const content = readEditorBuffer(path, tab.content)
    const language = typeof tab.language === 'string' && tab.language !== '' ? tab.language : G.languageOfPath(path)
    let prepared = null
    try {
      /* baseline 传上次落盘的文本：缓冲里已经包含这次改动，用缓冲当基线等于自己跟自己比 */
      prepared = await G.savePipeline.prepare({ root: project.root, path, language, content, baseline: tab.savedContent })
    } catch (error) {
      /* 流水线自身出错绝不拦保存：宁可漏检，也不能让用户的 ⌘S 失效 */
      setBanner(G.errorText(error))
      void saveFile(path)
      return
    }
    if (prepared === null) {
      void saveFile(path)
      return
    }
    /* Docker 镜像缺失时 php -l 会静默返回空诊断；提示一次，避免用户以为自己在被保护。
       注意顺序：saveFile 成功后会 setBanner('')，提示必须在写盘之后再挂，否则当场被清掉。 */
    let dockerHint = null
    if (language === 'php' && G.savePipeline.lintEnabled() && pipelineDockerHintedRef.current !== true) {
      try {
        const missing = await G.savePipeline.dockerHint()
        if (missing !== null && missing !== '') dockerHint = G.translate('editor.pipelineDockerHint', { image: missing })
      } catch {
        /* ignore */
      }
    }
    if (prepared.errors.length > 0) {
      const first = prepared.errors[0]
      /* 一次报错往往不止一条（实测 `resource/Channels/index.php` 有 15 条同类），
         只显示第一条用户就没法逐个看。另一个按钮点到下一条，游标存在 ref 里。 */
      pipelineBlockedRef.current.add(path)
      /* prepare 可能超过自动保存的 700ms；期间继续输入会重排计时器，拦截后再撤一次。 */
      const lateTimer = autoSaveTimersRef.current.get(path)
      if (lateTimer !== undefined) {
        window.clearTimeout(lateTimer)
        autoSaveTimersRef.current.delete(path)
      }
      pipelineErrorCursorRef.current.set(path, { errors: prepared.errors, index: 0 })
      setBanner(G.translate('editor.pipelineBlocked', {
        count: prepared.errors.length,
        line: first.line,
        message: first.message,
      }))
      /* 给出口：真实项目里有会长期报错的文件（分支里成对的标签、注解、魔术属性），
         被拦一次就永远存不下是灾难。点这里 = 本次跳过自检、其余照旧。 */
      setBannerAction({
        label: G.translate('editor.pipelineSaveAnyway'),
        title: G.translate('editor.pipelineSaveAnywayHint'),
        run: () => { void saveRegardless(path) },
        next: prepared.errors.length > 1
          ? {
              label: G.translate('editor.pipelineNextError'),
              title: G.translate('editor.pipelineNextErrorHint'),
              run: () => {
                const state = pipelineErrorCursorRef.current.get(path)
                if (state === undefined || state.errors.length <= 1) return
                state.index = (state.index + 1) % state.errors.length
                const target = state.errors[state.index]
                setBanner(G.translate('editor.pipelineBlocked', {
                  count: state.errors.length,
                  line: target.line,
                  message: target.message,
                }))
                if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') {
                  G.bus.emit('editor:reveal', { path, line: target.line, column: target.column })
                }
              },
            }
          : undefined,
      })
      if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') {
        G.bus.emit('editor:reveal', { path, line: first.line, column: first.column })
      }
      /* 不写盘也不动编辑器内容：整理结果留到下一次 ⌘S 重新计算，
         否则缓冲与 model 会各存一份不同文本，两边互相覆盖 */
      return
    }
    if (prepared.preview !== null) {
      setModal({ type: 'pipelinePreview', path, source: content, content: prepared.content, changed: prepared.preview.changedLines, total: prepared.preview.total })
      return
    }
    /* prepare 期间用户继续输入：旧快照整理结果已过期，不能拿它写盘/盖掉新输入 */
    if (readEditorBuffer(path, content) !== content) return
    const ok = await saveFile(path, { content: prepared.content, sourceContent: content })
    if (ok === true) setBannerAction(null)
    /* 整理改了文本：磁盘写成功后再把同一份文本回灌编辑器，否则 model 与 tabs 不一致，
       下一次按键会把未整理的旧文本又写回去。
       但 prepare 期间用户可能又敲了字（缓冲已不同于快照）：这时回灌会用旧文本盖掉
       新输入，必须跳过——缓冲为准，下一次保存自然把新文本写盘 */
    const afterSave = readEditorBuffer(path, undefined)
    const stillSnapshot = afterSave === undefined || afterSave === content || afterSave === prepared.content
    if (ok === true && stillSnapshot && prepared.content !== content && G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') {
      G.bus.emit('editor:external-reload', { path, content: prepared.content })
    }
    if (dockerHint !== null) {
      pipelineDockerHintedRef.current = true
      setBanner(dockerHint)
    } else if (prepared.existing > 0) {
      setBanner(G.translate('editor.pipelineExisting', { count: prepared.existing }))
    } else if (prepared.unchecked === true) {
      setBanner(G.translate('editor.pipelineUnchecked'))
    }
    setUncheckedPath(prepared.unchecked === true ? path : null)
  }, [project, saveFile, saveMergeTab, setModal, setBanner, saveRegardless])

  /* 流水线预览确认：记下这个文件已看过，之后直接按流水线保存 */
  const confirmPipelinePreview = useCallback(async () => {
    const pending = modal
    setModal(null)
    setModalError('')
    if (pending === null || pending === undefined || pending.type !== 'pipelinePreview') return
    const tab = tabsRef.current.find((item) => item !== null && item.path === pending.path)
    if (tab === undefined || tab === null) return
    if (project === null || G.projectRoot !== project.root) return
    const before = readEditorBuffer(pending.path, typeof tab.content === 'string' ? tab.content : '')
    if (typeof pending.source === 'string' && before !== pending.source) return
    pipelineBlockedRef.current.delete(pending.path)
    const ok = await saveFile(pending.path, { content: pending.content, sourceContent: pending.source })
    /* 写盘成功后才标记已看过：失败时下次保存仍需重新预览，不能跳过直接写大 diff。 */
    if (ok === true) G.savePipeline.markPreviewed(project.root, pending.path)
    const buffer = readEditorBuffer(pending.path, undefined)
    if (ok === true && (buffer === undefined || buffer === pending.content) && pending.content !== (typeof tab.content === 'string' ? tab.content : '') && G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') {
      G.bus.emit('editor:external-reload', { path: pending.path, content: pending.content })
    }
  }, [modal, project, saveFile, readEditorBuffer])

  /* 搜索面板批量替换前：先把所有未落盘的编辑器缓冲保存掉，避免磁盘旧内容覆盖用户输入 */
  const beforeSearchReplace = useCallback(async () => {
    flushBuffersRef.current?.()
    const pending = new Set(editorBuffersRef.current.keys())
    for (const tab of tabsRef.current ?? []) {
      if (tab !== null && tab !== undefined && tab.dirty === true) pending.add(tab.path)
    }
    for (const path of pending) {
      const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
      const isCompare = tab !== null && tab !== undefined && tab.kind === 'diff' && tab.diff?.compare === true
      try {
        /* 保存失败（冲突/写盘错误）必须中止替换，否则后面会拿磁盘旧内容覆盖未保存输入 */
        const ok = isCompare ? await saveCompareRef.current?.(path) : await saveFile(path)
        if (ok !== true) return false
      } catch {
        return false
      }
    }
    return true
  }, [saveFile])

  /* 搜索面板替换完成后：刷新目录/Git，并把已打开标签同步成磁盘最新内容 */
  const moveOpenPaths = useCallback((from, to) => {
    capturePendingEditorBuffers()
    const buffers = editorBuffersRef.current
    const remapped = []
    for (const key of Array.from(buffers.keys())) {
      if (key === from) {
        const value = buffers.get(key)
        buffers.delete(key)
        buffers.set(to, value)
        remapped.push([key, to])
      } else if (key.startsWith(`${from}/`)) {
        const value = buffers.get(key)
        buffers.delete(key)
        const next = to + key.slice(from.length)
        buffers.set(next, value)
        remapped.push([key, next])
      }
    }
    /* 自检拦截状态与待触发的自动保存也要跟随路径迁移，否则移动后旧 key 失效会绕过拦截。 */
    const remapPath = (path) => path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : null
    for (const store of [pipelineBlockedRef.current, pipelineErrorCursorRef.current, autoSaveTimersRef.current]) {
      for (const key of Array.from(store.keys())) {
        const next = remapPath(key)
        if (next === null || next === key) continue
        const value = store.get(key)
        store.delete(key)
        store.set(next, value)
      }
    }
    const draftRoot = project?.root ?? ''
    if (typeof draftRoot === 'string' && draftRoot !== '') {
      for (const [oldPath, newPath] of remapped) {
        const content = buffers.get(newPath)
        if (typeof content !== 'string') continue
        cancelDraftTimer(oldPath)
        void enqueueDraftTask(`${draftRoot}\0${newPath}`, async () => {
          try { await G.api('fs.draftSave', { root: draftRoot, path: newPath, content }) } catch { /* 草稿迁移失败不阻塞移动 */ }
          try { await G.api('fs.draftRemove', { root: draftRoot, path: oldPath }) } catch { /* 旧草稿清理失败不阻塞移动 */ }
        })
      }
    }
    setTabs((current) => current.map((tab) => {
      if (tab === null || typeof tab.path !== 'string') return tab
      if (tab.path === from) return { ...tab, path: to }
      if (tab.path.startsWith(`${from}/`)) return { ...tab, path: to + tab.path.slice(from.length) }
      return tab
    }))
    setActivePath((currentPath) => {
      if (currentPath === null) return currentPath
      if (currentPath === from) return to
      if (currentPath.startsWith(`${from}/`)) return to + currentPath.slice(from.length)
      return currentPath
    })
  }, [capturePendingEditorBuffers, project, cancelDraftTimer, enqueueDraftTask])

  const onSearchFilesChanged = useCallback(async (paths) => {
    const root = project?.root ?? null
    const generation = sessionGenerationRef.current
    if (project !== null && Array.isArray(paths) && paths.length > 0) {
      for (const path of paths) {
        const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
        if (tab === undefined) continue
        const identity = tab.identity
        /* 仍有未保存编辑的标签不能被替换结果覆盖（例如保存失败后未中止的场景）。 */
        if (hasEditorBuffer(path) || tab.dirty === true) continue
        try {
          const doc = await G.api('fs.read', { root, path })
          if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
          /* 回读期间用户又开始输入、关了标签或切了项目：替换结果过期，不能覆盖当前缓冲 */
          const latest = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path && item.identity === identity)
          if (latest === undefined || latest.dirty === true || hasEditorBuffer(path)) continue
          dropEditorBuffer(path)
          patchTab(path, {
            content: doc.content,
            revision: doc.revision,
            savedRevision: doc.revision,
            savedContent: doc.content,
            dirty: false,
            size: doc.size,
          })
        } catch {
          /* 文件已被删除：忽略 */
        }
      }
    }
    if (root !== null && (G.projectRoot !== root || sessionGenerationRef.current !== generation)) return
    setRefreshToken((token) => token + 1)
    setGitRefreshToken((token) => token + 1)
    void refreshGit()
  }, [project, patchTab, refreshGit, hasEditorBuffer, dropEditorBuffer])

  /** 顶栏提示：只显示错误/需要用户处理的提示；成功类操作直接看界面结果，不再弹 toast。 */
  const bannerClearTimerRef = useRef(null)
  const clearBannerAfter = useCallback((text) => {
    if (bannerClearTimerRef.current !== null) window.clearTimeout(bannerClearTimerRef.current)
    bannerClearTimerRef.current = window.setTimeout(() => {
      bannerClearTimerRef.current = null
      setBanner((current) => (current === text ? '' : current))
    }, 2400)
  }, [])
  useEffect(() => () => {
    if (bannerClearTimerRef.current !== null) window.clearTimeout(bannerClearTimerRef.current)
  }, [])
  const showBanner = useCallback((text, tone) => {
    if (tone === 'success') return
    setBanner(text)
  }, [])

  /* 关闭标签时记下位置（供重开）并清理该文件的本地草稿；只记真实文件标签。 */
  const rememberClosedTab = useCallback((tab) => {
    if (tab === null || tab === undefined) return
    if (tab.external === true || tab.kind === 'diff' || tab.kind === 'graph' || tab.kind === 'history') return
    const path = ideNormalizeProjectPath(tab.path)
    if (path === '' || path.startsWith('~')) return
    const root = G.projectRoot
    if (typeof root !== 'string' || root === '') return
    const cursor = G.cursorStore?.get?.() ?? null
    let line = 1
    let column = 1
    if (cursor !== null && cursor !== undefined && ideNormalizeProjectPath(cursor.path) === path) {
      line = Number.isFinite(Number(cursor.line)) ? Math.max(1, Math.trunc(Number(cursor.line))) : 1
      column = Number.isFinite(Number(cursor.column)) ? Math.max(1, Math.trunc(Number(cursor.column))) : 1
    }
    recentlyClosedRef.current?.record(root, { path, line, column })
  }, [])

  const closeTab = useCallback((path) => {
    const closing = (tabsRef.current ?? []).find((tab) => tab !== null && tab !== undefined && tab.path === path)
    if (closing !== undefined) {
      rememberClosedTab(closing)
    }
    dropEditorBuffer(path)
    flushBuffersRef.current?.()
    setTabs((current) => {
      const next = current.filter((tab) => tab.path !== path)
      if (activePath === path) {
        const index = current.findIndex((tab) => tab.path === path)
        const fallback = next[Math.min(index, next.length - 1)]
        setActivePath(fallback?.path ?? null)
      }
      return next
    })
  }, [activePath, rememberClosedTab, dropEditorBuffer])

  const closeTabWithConfirm = useCallback((path) => {
    const tab = tabs.find((item) => item.path === path)
    if (tab !== undefined && tab.dirty === true) {
      setModal({ type: 'closeTab', path })
      return
    }
    closeTab(path)
  }, [tabs, closeTab])

  /** 关闭当前标签外的其他标签；有未保存改动时先确认。 */
  const closeOtherTabs = useCallback((path) => {
    const others = tabs.filter((tab) => tab.path !== path)
    if (others.length === 0) return
    if (others.some((tab) => tab.dirty === true) && window.confirm(t('editor.closeOthersConfirm')) !== true) return
    for (const tab of others) {
      /* 丢弃缓冲前先把最新内容备份成草稿：与「不保存关闭」保持同一恢复路径。 */
      if (tab.dirty === true) void backupDraftNowRef.current?.(tab.path)
      rememberClosedTab(tab)
      dropEditorBuffer(tab.path)
    }
    setTabs((current) => current.filter((tab) => tab.path === path))
    setActivePath(path)
  }, [tabs, rememberClosedTab, dropEditorBuffer])

  /** 关闭全部标签；有未保存改动时先确认。 */
  const closeAllTabs = useCallback(() => {
    if (tabs.length === 0) return
    if (tabs.some((tab) => tab.dirty === true) && window.confirm(t('editor.closeAllConfirm')) !== true) return
    for (const tab of tabs) {
      /* 同上：关闭全部也不能把未保存内容直接丢掉。 */
      if (tab.dirty === true) void backupDraftNowRef.current?.(tab.path)
      rememberClosedTab(tab)
    }
    clearEditorBuffers()
    setTabs([])
    setActivePath(null)
  }, [tabs, rememberClosedTab, clearEditorBuffers])

  /** 标签右键菜单用：绝对路径 / 相对路径复制。 */
  const tabAbsolutePath = useCallback((path) => {
    const root = project !== null && typeof project.root === 'string' ? project.root.replace(/[\\/]+$/, '') : ''
    if (root === '') return path
    /* 分隔符按平台定，不靠 root 里是否出现反斜杠猜测：POSIX 文件名可含字面反斜杠。 */
    const isWin = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform()
    const sep = isWin ? '\\' : '/'
    return `${root}${sep}${String(path).split('/').join(sep)}`
  }, [project])

  const copyText = useCallback((text) => {
    try { void navigator.clipboard?.writeText(String(text)) } catch { /* ignore */ }
  }, [])

  /* ── Git Graph（提交图标签页） ─────────────────────────────────────── */
  const openGitGraph = useCallback((repo) => {
    if (project === null) return
    const repoPath = repo !== null && repo !== undefined && typeof repo.path === 'string' ? repo.path : null
    const repoRel = repo !== null && repo !== undefined && typeof repo.rel === 'string' ? repo.rel : ''
    const path = repoPath !== null && repoRel !== '' ? `ide-graph:${repoRel}` : 'ide-graph'
    setTabs((current) => {
      const existing = current.find((tab) => tab !== null && tab.path === path)
      if (existing !== undefined) return current.map((tab) => (tab !== null && tab.path === path ? { ...tab, gitRepo: repoPath, gitRepoRel: repoRel } : tab))
      return [...current, { path, title: G.t('graph.title'), kind: 'graph', gitRepo: repoPath, gitRepoRel: repoRel }]
    })
    setActivePath(path)
  }, [project])

  /* Git Graph：点开某次提交里的文件 → 提交版本 diff（父提交 vs 该提交） */
  const openCommitFile = useCallback(async (commit, file, repoCtx) => {
    if (project === null || commit === null || commit === undefined || file === null || file === undefined) return
    if (typeof file.path !== 'string' || file.path === '' || typeof commit.hash !== 'string') return
    const root = project.root
    const generation = sessionGenerationRef.current
    const repoRoot = repoCtx !== null && repoCtx !== undefined && typeof repoCtx.path === 'string' ? repoCtx.path : undefined
    const repoRel = repoCtx !== null && repoCtx !== undefined && typeof repoCtx.rel === 'string' ? repoCtx.rel : ''
    try {
      const [leftResult, rightResult] = await Promise.all([
        G.api('git.fileVersion', { root: project.root, repo: repoRoot, path: file.path, hash: commit.hash, parent: true }),
        G.api('git.fileVersion', { root: project.root, repo: repoRoot, path: file.path, hash: commit.hash }),
      ])
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
      for (const side of [leftResult, rightResult]) {
        if (side?.binary === true || side?.tooLarge === true) {
          setBanner(G.translate(side.tooLarge === true ? 'graph.fileVersionTooLarge' : 'graph.fileVersionBinary'))
          return
        }
      }
      const leftMissing = leftResult?.missing === true
      const rightMissing = rightResult?.missing === true
      if ((leftMissing && file.status !== 'A') || (rightMissing && file.status !== 'D')) {
        setBanner(G.translate('graph.fileVersionMissing'))
        return
      }
      const path = `ide-commit:${repoRel !== '' ? `${repoRel}:` : ''}${commit.hash.slice(0, 10)}:${file.path}`
      const leftText = typeof leftResult?.text === 'string' ? leftResult.text : ''
      const rightText = typeof rightResult?.text === 'string' ? rightResult.text : ''
      const tab = {
        path,
        identity: ++tabIdentityRef.current,
        title: `${G.basename(file.path)}（${commit.short ?? commit.hash.slice(0, 7)}）`,
        kind: 'diff',
        content: rightText,
        savedContent: rightText,
        dirty: false,
        language: G.languageOfPath(file.path),
        compareLeft: leftText,
        diff: { left: leftText, staged: false, editable: false },
        diffKey: Date.now(),
      }
      setTabs((current) => {
        const exists = current.some((item) => item !== null && item.path === path)
        if (exists) return current.map((item) => (item !== null && item.path === path ? { ...item, ...tab } : item))
        return [...current, tab]
      })
      setActivePath(path)
      setBanner('')
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [project])

  /* ── 行历史（选中区块 → 每次提交 + 该行的补丁） ────────────────────── */
  const openLineHistory = useCallback(async (detail) => {
    if (project === null || detail === null || detail === undefined || typeof detail.path !== 'string' || detail.path === '') return
    const start = Number.isInteger(detail.start) && detail.start > 0 ? detail.start : 1
    const end = Number.isInteger(detail.end) && detail.end >= start ? detail.end : start
    /* 同一文件同一区间只开一个标签；区间变了就换新的，标题里带行号便于区分 */
    const path = `ide-lines:${detail.path}:${start}-${end}`
    const tab = {
      path,
      title: `${G.basename(detail.path)}:${start}-${end}`,
      kind: 'history',
      historyPath: detail.path,
      historyStart: start,
      historyEnd: end,
    }
    setTabs((current) => {
      const exists = current.some((item) => item !== null && item.path === path)
      if (exists) return current
      return [...current, tab]
    })
    setActivePath(path)
  }, [project])


  /* 编辑器右键「查看选中行的 Git 历史」→ 打开行历史标签页 */
  useEffect(() => {
    if (G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function') return undefined
    const off = G.bus.on('history:query', (detail) => {
      if (detail === null || detail === undefined || typeof detail.path !== 'string' || detail.path === '') return
      void openLineHistory(detail)
    })
    return () => { off?.() }
  }, [openLineHistory])

  /* 分支切换 / 新建 ──────────────────────────────────────────────── */
  const openBranchMenu = useCallback((event, repo) => {
    if (project === null) return
    const repoPath = repo !== null && repo !== undefined && typeof repo.path === 'string' ? repo.path : undefined
    /* 工作区根目录不是 Git 仓库时，仍允许对子目录仓库切换分支 */
    if (repoPath === undefined && project.isGit !== true) return
    let placement = { x: 12, top: 40 }
    try {
      const rect = event !== null && event !== undefined && event.currentTarget !== null
        ? event.currentTarget.getBoundingClientRect()
        : null
      if (rect !== null) {
        const x = Math.max(8, Math.min(rect.left, window.innerWidth - 280))
        // 锚点在屏幕下半部（例如底部状态栏）时向上弹出，避免被视口裁掉
        if (rect.top > window.innerHeight * 0.55) placement = { x, bottom: Math.max(8, window.innerHeight - rect.top + 6) }
        else placement = { x, top: rect.bottom + 6 }
      }
    } catch {
      /* ignore */
    }
    const root = project.root
    const generation = sessionGenerationRef.current
    const requestId = ++branchMenuSeqRef.current
    const stillCurrent = () => G.projectRoot === root && sessionGenerationRef.current === generation && branchMenuSeqRef.current === requestId
    const menuMatches = (current) => current !== null && current !== undefined
      && current.root === root && current.repo === repoPath && current.generation === generation && current.requestId === requestId
    setBranchInput('')
    setBranchRename(null)
    setBranchMenu({ ...placement, root, repo: repoPath, generation, requestId, loading: true, branches: [], error: '' })
    const loadBranches = () => {
      if (!stillCurrent()) return Promise.resolve()
      return G.api('git.branches', { root, repo: repoPath })
        .then((value) => {
          if (!stillCurrent()) return
          setBranchMenu((current) => (!menuMatches(current)
            ? current
            : {
                ...current,
                loading: false,
                branches: Array.isArray(value?.branches) ? value.branches : [],
                remotes: Array.isArray(value?.remotes) ? value.remotes : [],
              }))
        })
        .catch((error) => {
          if (!stillCurrent()) return
          setBranchMenu((current) => (!menuMatches(current) ? current : { ...current, loading: false, error: G.errorText(error) }))
        })
    }
    void loadBranches()
    /* 远端分支可能只在远端、本地还没 fetch：打开弹窗时后台 fetch 一次再刷新列表 */
    void G.api('git.fetch', { root, repo: repoPath })
      .catch(() => {})
      .then(() => loadBranches())
  }, [project])

  useEffect(() => {
    branchMenuSeqRef.current += 1
    setBranchMenu((current) => (current === null || (current.root === project?.root && current.generation === sessionGenerationRef.current && G.projectRoot === project?.root) ? current : null))
    setBranchInput('')
    setBranchRename(null)
  }, [project])

  const closeBranchMenu = useCallback(() => {
    branchMenuSeqRef.current += 1
    setBranchMenu(null)
    setBranchInput('')
    setBranchRename(null)
  }, [])

  const currentBranchTarget = useCallback(() => {
    if (project === null || project === undefined || branchMenu === null || branchMenu === undefined) return null
    if (G.projectRoot !== project.root || branchMenu.root !== project.root || branchMenu.generation !== sessionGenerationRef.current || branchMenu.requestId !== branchMenuSeqRef.current) return null
    return { root: branchMenu.root, repo: branchMenu.repo }
  }, [project, branchMenu])

  /* 点其它地方 / Esc 关闭分支弹层 */
  useEffect(() => {
    if (branchMenu === null) return undefined
    const onPointerDown = () => {
      setBranchRename(null)
      closeBranchMenu()
    }
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      /* 重命名输入框自己的 onKeyDown 负责取消；外层先吞掉会让它永远收不到 Escape */
      if (branchRename !== null) return
      event.preventDefault()
      event.stopPropagation()
      closeBranchMenu()
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [branchMenu, branchRename, closeBranchMenu])

  const checkoutBranch = useCallback(async (name, remote) => {
    const target = currentBranchTarget()
    if (target === null || typeof name !== 'string' || name === '') return
    try {
      await G.api('git.checkout', { root: target.root, repo: target.repo, branch: name, remote: remote === true })
      if (currentBranchTarget() === null) return
      closeBranchMenu()
      setGitRefreshToken((token) => token + 1)
      setRefreshToken((token) => token + 1)
      void refreshGit()
    } catch (error) {
      if (currentBranchTarget() === null) return
      setBranchMenu((current) => (current === null ? current : { ...current, error: G.errorText(error) }))
    }
  }, [currentBranchTarget, closeBranchMenu, refreshGit])

  const createBranch = useCallback(async () => {
    const target = currentBranchTarget()
    if (target === null) return
    const name = branchInput.trim()
    if (name === '') return
    try {
      await G.api('git.createBranch', { root: target.root, repo: target.repo, name })
      if (currentBranchTarget() === null) return
      closeBranchMenu()
      setGitRefreshToken((token) => token + 1)
      setRefreshToken((token) => token + 1)
      void refreshGit()
    } catch (error) {
      if (currentBranchTarget() === null) return
      setBranchMenu((current) => (current === null ? current : { ...current, error: G.errorText(error) }))
    }
  }, [currentBranchTarget, branchInput, closeBranchMenu, refreshGit])

  const confirmRenameBranch = useCallback(async () => {
    const target = currentBranchTarget()
    if (target === null || branchRename === null) return
    const oldName = branchRename.from
    const newName = branchRename.value.trim()
    if (newName === '' || newName === oldName) {
      setBranchRename(null)
      return
    }
    try {
      await G.api('git.renameBranch', { root: target.root, repo: target.repo, oldName, newName })
      if (currentBranchTarget() === null) return
      closeBranchMenu()
      setGitRefreshToken((token) => token + 1)
      setRefreshToken((token) => token + 1)
      void refreshGit()
    } catch (error) {
      if (currentBranchTarget() === null) return
      setBranchMenu((current) => (current === null ? current : { ...current, error: G.errorText(error) }))
    }
  }, [currentBranchTarget, branchRename, closeBranchMenu, refreshGit])

  const deleteBranch = useCallback(async (name, force) => {
    const target = currentBranchTarget()
    if (target === null || typeof name !== 'string' || name === '') return
    try {
      await G.api('git.deleteBranch', { root: target.root, repo: target.repo, name, force: force === true })
      if (currentBranchTarget() === null) return
      closeBranchMenu()
      setGitRefreshToken((token) => token + 1)
      setRefreshToken((token) => token + 1)
      void refreshGit()
    } catch (error) {
      if (currentBranchTarget() === null) return
      const message = G.errorText(error)
      /* 未合并分支：git branch -d 拒绝，确认后显式走 -D；其余错误直接显示 */
      if (force !== true && /not fully merged/i.test(message)) {
        if (window.confirm(t('git.branchDeleteUnmergedConfirm').replace('{name}', name)) === true) {
          await deleteBranch(name, true)
        }
        return
      }
      setBranchMenu((current) => (current === null ? current : { ...current, error: message }))
    }
  }, [currentBranchTarget, closeBranchMenu, refreshGit, t])

  /* ── 删除（无确认弹窗，移入系统回收站，从系统回收站恢复） ────────────── */
  const deleteEntry = useCallback(async (path) => {
    if (project === null || typeof path !== 'string' || path === '') return
    const requestedRoot = project.root
    const generation = sessionGenerationRef.current
    const isCurrent = () => G.projectRoot === requestedRoot && sessionGenerationRef.current === generation
    try {
      const result = await G.api('fs.trash', { root: requestedRoot, path })
      if (!isCurrent()) return
      setBanner('')
      // 文件/目录已删除：关闭对应编辑标签（目录则关闭其下所有文件）
      const removedPath = typeof result?.path === 'string' ? result.path : path
      /* 缓冲区必须一并丢掉：同路径文件稍后重新出现时，旧 buffer 会被 flush 贴进新标签 */
      for (const bufferPath of G.bufferPathsToDrop(tabsRef.current, removedPath)) dropEditorBuffer(bufferPath)
      setTabs((current) => current.filter((tab) => tab !== null && tab.path !== removedPath && !tab.path.startsWith(`${removedPath}/`)))
      setActivePath((current) => {
        if (current === null) return current
        if (current === removedPath || current.startsWith(`${removedPath}/`)) return null
        return current
      })
      setRefreshToken((token) => token + 1)
      setGitRefreshToken((token) => token + 1)
      void refreshGit()
      props?.onChanged?.()
    } catch (error) {
      if (!isCurrent()) return
      setBanner(G.errorText(error))
    }
  }, [project, refreshGit])

  /* ── Git diff / 两文件对比（Monaco DiffEditor） ────────────────────── */
  const openDiffForChange = useCallback(async (change, options) => {
    if (project === null || change === null || typeof change !== 'object' || typeof change.path !== 'string') return
    const root = project.root
    const generation = sessionGenerationRef.current
    /* 嵌套仓库：diff 的路径是仓库内相对路径，编辑器/文件读写的 path 需要补上仓库相对工作区的前缀 */
    const repoRoot = typeof change.repo === 'string' && change.repo !== '' ? change.repo : null
    const repoRel = typeof change.repoRel === 'string' ? change.repoRel : ''
    const wsPath = repoRel !== '' ? `${repoRel}/${change.path}` : change.path
    const gitBody = repoRoot !== null ? { root: project.root, repo: repoRoot } : { root: project.root }
    const existing = (tabsRef.current ?? tabs ?? []).find((item) => item !== null && item !== undefined && item.path === wsPath)
    if (existing !== undefined && existing !== null && existing.dirty === true) {
      setBanner(G.t('diff.unsavedFirst'))
      return
    }
    try {
      /* 文件可能已删除（工作树删掉/暂存区删除）：读不到就按空处理，仍然展示差异 */
      let file = null
      try {
        file = await G.api('fs.read', { root: project.root, path: wsPath })
      } catch (error) {
        /* 只有「文件不存在」（已删除的新增/删除条目）才算空内容；
           其它错误（未授权、超限、宿主故障）不能伪装成整篇删除，否则用户会误判改动 */
        if (error?.code !== 'not-found') {
          setBanner(G.errorText(error))
          return
        }
        file = null
      }
      /* 暂存 diff 右侧取索引内容（indexDoc），工作树文件不参与渲染；此时不能用它的编码拒绝打开 */
      if (change.staged !== true && file?.notUtf8 === true) {
        setBanner(G.t('diff.notUtf8'))
        return
      }
      let left = ''
      try {
        const shown = await G.api('git.show', {
          ...gitBody,
          path: change.path,
          rev: change.staged === true ? 'head' : 'index',
        })
        /* 非 UTF-8 文件按 UTF-8 强解会一侧乱码/空白，diff 被误判为整篇改动；拒绝打开并提示 */
        if (shown.notUtf8 === true) {
          setBanner(G.t('diff.notUtf8'))
          return
        }
        left = typeof shown.text === 'string' ? shown.text : ''
      } catch (error) {
        /* git.show 自己会吞掉「该版本没有这个文件」，走到这里是传输/权限失败 */
        setBanner(G.errorText(error))
        return
      }
      let rightContent = typeof file?.content === 'string' ? file.content : ''
      if (change.staged === true) {
        /* 暂存区 diff = HEAD ↔ 索引；右侧必须用索引内容，而不是工作树（工作树可能还有未暂存改动） */
        try {
          const indexDoc = await G.api('git.show', { ...gitBody, path: change.path, rev: 'index' })
          if (indexDoc.notUtf8 === true) {
            setBanner(G.t('diff.notUtf8'))
            return
          }
          rightContent = typeof indexDoc.text === 'string' ? indexDoc.text : ''
        } catch (error) {
          setBanner(G.errorText(error))
          return
        }
      }
      /* hunk 元数据由 git 自己的 diff 切块给出，与 stageHunk 的索引/指纹一致；取不到只影响按钮，不影响查看 diff */
      let hunks = []
      let diffMetaOk = false
      try {
        const meta = await G.api('git.diff', { ...gitBody, path: change.path, staged: change.staged === true })
        hunks = Array.isArray(meta?.hunks) ? meta.hunks : []
        diffMetaOk = true
      } catch {
        hunks = []
      }
      /* 读取期间切了工作区：旧项目的 diff 不能写进新项目 */
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
      /* 读取期间用户开始编辑（含合并视图）：不能用旧的磁盘快照盖掉未保存内容 */
      const latestExisting = (tabsRef.current ?? tabs ?? []).find((item) => item !== null && item !== undefined && item.path === wsPath)
      if (latestExisting !== undefined && latestExisting !== null && latestExisting.dirty === true) {
        setBanner(G.t('diff.unsavedFirst'))
        return
      }
      if (options?.closeIfUnchanged === true && diffMetaOk && hunks.length === 0) {
        dropEditorBuffer(wsPath)
        setTabs((current) => current.filter((item) => item.path !== wsPath))
        setActivePath((current) => (current === wsPath ? null : current))
        return
      }
      const tab = {
        path: wsPath,
        title: G.t(change.staged === true ? 'diff.tabTitle.staged' : 'diff.tabTitle.worktree', { name: G.basename(change.path) }),
        kind: 'diff',
        content: rightContent,
        savedContent: rightContent,
        revision: file?.revision,
        dirty: false,
        language: file?.language ?? 'plaintext',
        size: file?.size,
        diff: {
          left,
          staged: change.staged === true,
          editable: change.staged !== true,
          gitRepo: repoRoot,
          gitRepoRel: repoRel,
          gitPath: change.path,
          hunks,
        },
        diffKey: Date.now(),
      }
      dropEditorBuffer(wsPath)
      setTabs((current) => {
        const index = current.findIndex((item) => item.path === wsPath)
        if (index === -1) return [...current, tab]
        if (current[index].kind !== 'diff') {
          /* 普通文件标签不与 diff 共用 path 原位改写：收起文件标签，diff 作为新标签打开；
             真实文件仍可从文件树/搜索重新打开（openFile 会先收掉同 path 的 diff）。 */
          return [...current.filter((item) => item.path !== wsPath), tab]
        }
        const next = current.slice()
        next[index] = { ...next[index], ...tab }
        return next
      })
      setActivePath(wsPath)
      setBanner('')
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [project, tabs])

  /* AI 回合改动：Host 快照里的「回合前 ↔ 回合后」只读 diff，不经过 Git 暂存/还原流程 */
  const openAiTurnDiff = useCallback(async (turn, file) => {
    if (project === null || turn === null || typeof turn !== 'object' || typeof turn.turnId !== 'string' || file === null || typeof file !== 'object' || typeof file.path !== 'string') return
    const root = project.root
    const generation = sessionGenerationRef.current
    try {
      const value = await G.api('ai.turnDiff', { root: project.root, turnId: turn.turnId, path: file.path })
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
      const left = typeof value?.left === 'string' ? value.left : ''
      const right = typeof value?.right === 'string' ? value.right : ''
      const path = `ai-turn:${turn.turnId}:${file.path}`
      const hunks = Array.isArray(value?.hunks) ? value.hunks.map((hunk) => ({ index: hunk.index, header: hunk.header, id: hunk.id, oldStart: hunk.oldStart, oldLines: hunk.oldLines, newStart: hunk.newStart, newLines: hunk.newLines })) : []
      const tab = {
        path,
        title: G.t('diff.tabTitle.ai', { name: G.basename(file.path) }),
        kind: 'diff',
        content: right,
        savedContent: right,
        dirty: false,
        language: typeof G.languageOfPath === 'function' ? G.languageOfPath(file.path) : 'plaintext',
        size: right.length,
        diff: { left, staged: false, editable: false, hunks, aiTurn: { turnId: turn.turnId, path: file.path } },
        diffKey: Date.now(),
      }
      setTabs((current) => {
        const exists = current.some((item) => item.path === path)
        return exists ? current.map((item) => (item.path === path ? { ...item, ...tab } : item)) : [...current, tab]
      })
      setActivePath(path)
      setBanner('')
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [project])

  /* AI 回合 diff 的单块回退：服务端按快照重新切块并校验 header/id，客户端只负责确认与刷新 */
  const revertTurnHunk = useCallback(async (path, hunk) => {
    if (project === null || hunk === null || typeof hunk !== 'object') return
    if (typeof hunk.turnId !== 'string' || typeof hunk.aiPath !== 'string' || !Number.isInteger(hunk.index)) return
    if (typeof window.confirm === 'function' && !window.confirm(G.t('diff.revertTurnHunkConfirm'))) return
    const root = project.root
    try {
      const value = await G.api('ai.turnRestoreHunk', {
        root,
        turnId: hunk.turnId,
        path: hunk.aiPath,
        index: hunk.index,
        header: hunk.header,
        id: hunk.id,
      })
      if (G.projectRoot !== root) return
      setBanner(G.t('diff.revertTurnHunkDone', { remaining: Number(value?.remaining) || 0 }))
      await openAiTurnDiff({ turnId: hunk.turnId }, { path: hunk.aiPath })
      setGitRefreshToken((token) => token + 1)
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [project, openAiTurnDiff])

  /* 按块暂存 / 取消暂存：成功后重读 diff（最后一块处理完就关闭该 diff 标签），并刷新 Git 面板 */
  const stageDiffHunk = useCallback(async (path, hunk) => {
    if (project === null || hunk === null || typeof hunk !== 'object') return
    const tab = (tabsRef.current ?? []).find((item) => item.path === path)
    const diff = tab?.diff
    if (diff === null || diff === undefined || typeof diff.gitPath !== 'string' || typeof diff.gitRepoRel !== 'string') return
    const repoRoot = typeof diff.gitRepo === 'string' && diff.gitRepo !== '' ? diff.gitRepo : undefined
    const change = { path: diff.gitPath, staged: diff.staged === true, repo: repoRoot, repoRel: diff.gitRepoRel }
    const gitBody = repoRoot !== undefined ? { root: project.root, repo: repoRoot } : { root: project.root }
    /* 工作树一侧可能还有刚输入、未到自动保存时点的内容：先落盘再用 git 自己的 diff 校验 hunk，避免刷新时丢字 */
    if (diff.editable === true && hasEditorBuffer(path)) {
      try {
        const saved = await saveFileRef.current?.(path)
        if (saved === false) return
      } catch {
        return
      }
    }
    let message = ''
    try {
      await G.api('git.stageHunk', {
        ...gitBody,
        path: diff.gitPath,
        staged: diff.staged === true,
        index: hunk.index,
        header: hunk.header,
        id: hunk.id,
      })
    } catch (error) {
      message = G.errorText(error)
    }
    setGitRefreshToken((token) => token + 1)
    void refreshGit()
    try {
      await openDiffForChange(change, { closeIfUnchanged: true })
    } catch {
      /* openDiffForChange 自己会显示读取失败 */
    }
    if (message !== '') setBanner(message)
  }, [project, openDiffForChange, refreshGit])

  /* 放弃工作树里的一块改动：只改工作树，不动已暂存内容；先确认，再用与暂存相同的指纹校验防错位 */
  const discardDiffHunk = useCallback(async (path, hunk) => {
    if (project === null || hunk === null || typeof hunk !== 'object') return
    const tab = (tabsRef.current ?? []).find((item) => item.path === path)
    const diff = tab?.diff
    if (diff === null || diff === undefined || typeof diff.gitPath !== 'string' || typeof diff.gitRepoRel !== 'string') return
    if (window.confirm(G.t('diff.discardHunkConfirm')) !== true) return
    const repoRoot = typeof diff.gitRepo === 'string' && diff.gitRepo !== '' ? diff.gitRepo : undefined
    const change = { path: diff.gitPath, staged: diff.staged === true, repo: repoRoot, repoRel: diff.gitRepoRel }
    const gitBody = repoRoot !== undefined ? { root: project.root, repo: repoRoot } : { root: project.root }
    /* 尚未落盘的输入必须先写盘，后续 git diff 才能拿到与按钮一致的 hunk；保存失败就不丢弃 */
    if (diff.editable === true && hasEditorBuffer(path)) {
      try {
        const saved = await saveFileRef.current?.(path)
        if (saved === false) return
      } catch {
        return
      }
    }
    let message = ''
    try {
      await G.api('git.discardHunk', {
        ...gitBody,
        path: diff.gitPath,
        index: hunk.index,
        header: hunk.header,
        id: hunk.id,
      })
    } catch (error) {
      message = G.errorText(error)
    }
    if (message === '') dropEditorBuffer(path)
    setGitRefreshToken((token) => token + 1)
    void refreshGit()
    try {
      await openDiffForChange(change, { closeIfUnchanged: true })
    } catch {
      /* openDiffForChange 自己会显示读取失败 */
    }
    if (message !== '') setBanner(message)
  }, [project, openDiffForChange, refreshGit])

  const compareFiles = useCallback(async (leftPath, rightPath) => {
    if (project === null || leftPath === rightPath) return
    const root = project.root
    const generation = sessionGenerationRef.current
    const path = `ide-diff:${leftPath}::${rightPath}`
    const existingDirty = () => (tabsRef.current ?? tabs ?? []).some((item) => item !== null && item !== undefined && item.path === path && item.dirty === true)
    if (existingDirty()) {
      setActivePath(path)
      return
    }
    try {
      const [leftFile, rightFile] = await Promise.all([
        G.api('fs.read', { root: project.root, path: leftPath }),
        G.api('fs.read', { root: project.root, path: rightPath }),
      ])
      if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
      if (existingDirty()) {
        setActivePath(path)
        return
      }
      /* fs.read 对二进制/超限/非 UTF-8 只回空 content；对比必须拒绝，不能显示成两个空文件。 */
      const unreadable = [
        [leftPath, leftFile],
        [rightPath, rightFile],
      ].find(([, file]) => file.binary === true || file.tooLarge === true || file.notUtf8 === true)
      if (unreadable !== undefined) {
        const [badPath, file] = unreadable
        const reason = file.binary === true ? 'editor.binary' : file.tooLarge === true ? 'editor.tooLarge' : 'editor.notUtf8'
        setBanner(`${G.basename(badPath)}：${G.t(reason)}`)
        return
      }
      const tab = {
        path,
        identity: ++tabIdentityRef.current,
        title: `${G.basename(leftPath)} ↔ ${G.basename(rightPath)}`,
        kind: 'diff',
        content: rightFile.content ?? '',
        savedContent: rightFile.content ?? '',
        dirty: false,
        language: rightFile.language ?? 'plaintext',
        size: rightFile.size,
        compareLeft: leftFile.content ?? '',
        compareSavedLeft: leftFile.content ?? '',
        leftRevision: leftFile.revision,
        rightRevision: rightFile.revision,
        diff: { left: leftFile.content ?? '', leftPath, rightPath, staged: false, editable: true, compare: true },
        diffKey: Date.now(),
      }
      setTabs((current) => {
        const exists = current.find((item) => item.path === path)
        if (exists !== undefined) return exists.dirty === true ? current : current.map((item) => (item.path === path ? { ...item, ...tab } : item))
        return [...current, tab]
      })
      setActivePath(path)
      setBanner('')
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [project])

  /* Diff 工具条：还原当前文件改动 / 暂存当前文件 */
  const revertDiffFile = useCallback(async (path) => {
    if (project === null) return
    const root = project.root
    const generation = sessionGenerationRef.current
    if (G.projectRoot !== root) return
    const initial = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (initial === undefined || initial.kind !== 'diff' || initial.diff?.compare === true || initial.diff?.merge === true || initial.diff?.editable !== true) return
    const diff = initial.diff
    const gitPath = typeof diff.gitPath === 'string' ? diff.gitPath : ''
    if (gitPath === '') return
    const repo = typeof diff.gitRepo === 'string' && diff.gitRepo !== '' ? diff.gitRepo : undefined
    const identity = initial.identity
    const diffKey = initial.diffKey
    const sameTab = () => G.projectRoot === root && sessionGenerationRef.current === generation
      && (tabsRef.current ?? []).some((item) => item !== null && item !== undefined && item.path === path && item.identity === identity && item.diffKey === diffKey && item.kind === 'diff' && item.diff?.editable === true && item.diff?.compare !== true && item.diff?.merge !== true && item.diff?.gitPath === gitPath)
    try {
      const body = { root, paths: [gitPath] }
      if (repo !== undefined) body.repo = repo
      await G.api('git.discard', body)
      if (!sameTab()) return
      // 改动已还原：关掉该 diff 标签（内容已与暂存区一致）
      dropEditorBuffer(path)
      setTabs((current) => current.filter((tab) => !(tab.path === path && tab.kind === 'diff' && tab.identity === identity && tab.diffKey === diffKey)))
      setActivePath((current) => (current === path ? null : current))
      setGitRefreshToken((token) => token + 1)
      setRefreshToken((token) => token + 1)
      void refreshGit()
    } catch (error) {
      if (!sameTab()) return
      setBanner(G.errorText(error))
    }
  }, [project, refreshGit])

  const stageDiffFile = useCallback(async (path) => {
    if (project === null) return
    const root = project.root
    const generation = sessionGenerationRef.current
    if (G.projectRoot !== root) return
    const initial = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (initial === undefined || initial.kind !== 'diff' || initial.diff?.staged === true || initial.diff?.compare === true || initial.diff?.merge === true || initial.diff?.editable !== true) return
    const diff = initial.diff
    const gitPath = typeof diff.gitPath === 'string' ? diff.gitPath : ''
    if (gitPath === '') return
    const repo = typeof diff.gitRepo === 'string' && diff.gitRepo !== '' ? diff.gitRepo : undefined
    const identity = initial.identity
    const diffKey = initial.diffKey
    const sameTab = () => G.projectRoot === root && sessionGenerationRef.current === generation
      && (tabsRef.current ?? []).some((item) => item !== null && item !== undefined && item.path === path && item.identity === identity && item.diffKey === diffKey && item.kind === 'diff' && item.diff?.editable === true && item.diff?.compare !== true && item.diff?.merge !== true && item.diff?.gitPath === gitPath)
    try {
      /* 工作树 diff 右侧可能刚输入、未到 700ms 自动保存：先落盘再暂存，
         否则暂存的是旧磁盘内容，标签关闭后自动保存定时器被清，用户改动丢失。 */
      if (diff.editable === true && hasEditorBuffer(path)) {
        const saved = await saveFileRef.current?.(path)
        if (saved !== true) return
        /* saveFile 在写盘往返期间若用户又敲了字会保留新缓冲并标脏；这里不能 drop，
           否则那段输入随标签关闭一起丢失，暂存后下面按缓冲状态决定是否关标签。 */
      }
      const body = { root, paths: [gitPath] }
      if (repo !== undefined) body.repo = repo
      await G.api('git.stage', body)
      if (!sameTab()) return
      /* 暂存后这个文件通常已无「工作树 vs 索引」差异；但若写盘往返期间又有新输入（缓冲仍脏），
         保留标签让用户能继续保存，绝不关标签丢字。 */
      if (!hasEditorBuffer(path)) {
        setTabs((current) => current.filter((tab) => !(tab.path === path && tab.kind === 'diff' && tab.identity === identity && tab.diffKey === diffKey)))
        setActivePath((active) => (active === path ? null : active))
      }
      setGitRefreshToken((token) => token + 1)
      void refreshGit()
    } catch (error) {
      if (!sameTab()) return
      setBanner(G.errorText(error))
    }
  }, [project, refreshGit, hasEditorBuffer])

  /* 两文件对比：左右两侧都可编辑，⌘S / 自动保存时写回两个文件 */
  const saveCompareTab = useCallback(async (path) => {
    if (project === null) return false
    const root = project.root
    const generation = sessionGenerationRef.current
    if (G.projectRoot !== root) return false
    const findTab = () => (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path && item.kind === 'diff' && item.diff?.compare === true)
    const initial = findTab()
    if (initial === undefined) return false
    const identity = initial.identity
    const sameTab = () => G.projectRoot === root && sessionGenerationRef.current === generation
      && (tabsRef.current ?? []).some((item) => item !== null && item !== undefined && item.path === path && item.identity === identity && item.kind === 'diff' && item.diff?.compare === true)
    const leftChanged = String(initial.compareLeft ?? '') !== String(initial.compareSavedLeft ?? '')
    const rightChanged = String(initial.content ?? '') !== String(initial.savedContent ?? '')
    if (!leftChanged && !rightChanged) return true
    try {
      if (leftChanged && typeof initial.diff.leftPath === 'string') {
        const content = String(initial.compareLeft ?? '')
        const result = await G.api('fs.write', { root, path: initial.diff.leftPath, content, expectedRevision: initial.leftRevision })
        if (!sameTab()) return false
        const latest = findTab()
        if (latest === undefined) return false
        patchTab(path, {
          leftRevision: result.revision,
          compareSavedLeft: content,
          dirty: String(latest.compareLeft ?? '') !== content || String(latest.content ?? '') !== String(latest.savedContent ?? ''),
        })
      }
      if (rightChanged && typeof initial.diff.rightPath === 'string') {
        const before = findTab()
        if (before === undefined || !sameTab()) return false
        const content = String(before.content ?? '')
        const result = await G.api('fs.write', { root, path: initial.diff.rightPath, content, expectedRevision: before.rightRevision })
        if (!sameTab()) return false
        const latest = findTab()
        if (latest === undefined) return false
        patchTab(path, {
          rightRevision: result.revision,
          revision: result.revision,
          savedContent: content,
          size: result.size,
          mtimeMs: result.mtimeMs,
          dirty: String(latest.compareLeft ?? '') !== String(latest.compareSavedLeft ?? '') || String(latest.content ?? '') !== content,
        })
      }
      setBanner('')
      setGitRefreshToken((token) => token + 1)
      void refreshGit()
      return true
    } catch (error) {
      if (!sameTab()) return false
      setBanner(error.code === 'revision-conflict' ? t('editor.saveConflict') : G.errorText(error))
      return false
    }
  }, [project, patchTab, refreshGit, t])

  /* 关闭脏标签的“保存并关闭”：合并/对比/普通文件各走自己的写盘路径，返回是否成功 */
  const saveTabForClose = useCallback(async (path) => {
    const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (tab === undefined) return false
    if (tab.kind === 'diff' && tab.diff?.merge === true) return (await saveMergeTab(path)) === true
    if (tab.kind === 'diff' && tab.diff?.compare === true) return (await saveCompareTab(path)) === true
    return (await saveFile(path)) === true
  }, [saveFile, saveMergeTab, saveCompareTab])

  /* 项目外定义以只读标签打开：TS 内置 lib 走 code.readTsLib，外部 LSP 定义（Python stdlib、JDK、
     Go module cache、系统头等）走 lsp.readExternal；两者都不落盘，也不会覆盖项目内文件。 */
  const openExternalTab = useCallback(async (detail) => {
    if (detail === null || detail === undefined) return
    const absolutePath = typeof detail.absolutePath === 'string' ? detail.absolutePath : ''
    const libName = typeof detail.libName === 'string' ? detail.libName : ''
    if (absolutePath === '' && libName === '') return
    const root = typeof detail.root === 'string' && detail.root !== '' ? detail.root : (typeof G.projectRoot === 'string' ? G.projectRoot : '')
    const generation = sessionGenerationRef.current
    const isLspExternal = detail.source === 'lsp' && absolutePath !== ''
    const isTerminalExternal = detail.source === 'terminal' && absolutePath !== ''
    const isExternal = isLspExternal || isTerminalExternal
    let pseudoPath = ''
    if (isExternal) {
      /* 仅 Windows 归一反斜杠；POSIX 文件名中的 '\' 合法，归一会让两个不同文件映射到同一 pseudoPath 身份 */
      const fsWin = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
      const normalized = fsWin ? absolutePath.replace(/\\/g, '/') : absolutePath
      pseudoPath = `~external/${normalized.replace(/^\/+/, '')}`
    } else {
      const relative = libName !== ''
        ? libName
        : (typeof detail.path === 'string' && detail.path !== '' ? detail.path.replace(/^\/+/, '') : 'lib.d.ts')
      pseudoPath = `~typescript/${relative}`
    }
    flushBuffersRef.current?.()
    const existing = (tabsRef.current ?? []).find((tab) => tab !== null && tab !== undefined && tab.path === pseudoPath)
    if (existing !== undefined) {
      setActivePath(pseudoPath)
      window.setTimeout(() => {
        try {
          G.bus.emit('editor:reveal', { path: pseudoPath, line: Number(detail.line) || 1, column: Number(detail.column) || 1 })
        } catch {
          /* ignore */
        }
      }, 120)
      return
    }
    let doc
    if (isTerminalExternal) {
      doc = await G.api('fs.readExternal', { root, path: absolutePath, ticket: typeof detail.ticket === 'string' ? detail.ticket : '' })
    } else if (isLspExternal) {
      doc = await G.api('lsp.readExternal', { root, path: absolutePath })
    } else {
      doc = await G.api('code.readTsLib', libName !== '' ? { libName } : { absolutePath })
    }
    if (G.projectRoot !== root || sessionGenerationRef.current !== generation) return
    const content = doc !== null && doc !== undefined && typeof doc.content === 'string' ? doc.content : ''
    const externalLanguage = isExternal
      ? (doc?.language === 'string' && doc.language !== '' ? doc.language : (typeof G.languageOfPath === 'function' ? G.languageOfPath(absolutePath) : 'plaintext'))
      : (doc?.language === 'string' && doc.language !== '' ? doc.language : 'typescript')
    const tab = {
      path: pseudoPath,
      identity: ++tabIdentityRef.current,
      content,
      savedContent: content,
      revision: 'external',
      savedRevision: 'external',
      dirty: false,
      size: content.length,
      language: externalLanguage,
      external: true,
      notUtf8: doc?.notUtf8 === true,
      absolutePath,
      name: doc?.name === 'string' && doc.name !== '' ? doc.name : pseudoPath,
    }
    setTabs((current) => (current.some((item) => item !== null && item !== undefined && item.path === pseudoPath) ? current : [...current, tab]))
    setActivePath(pseudoPath)
    window.setTimeout(() => {
      try {
        G.bus.emit('editor:reveal', { path: pseudoPath, line: Number(detail.line) || 1, column: Number(detail.column) || 1 })
      } catch {
        /* ignore */
      }
    }, 120)
  }, [])

  useEffect(() => {
    if (G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function') return undefined
    const offExternal = G.bus.on('editor:open-external', (detail) => {
      void openExternalTab(detail).catch((error) => setBanner(G.errorText(error)))
    })
    return () => {
      offExternal?.()
    }
  }, [openExternalTab])

  /* 自动保存：dirty 后 700ms 静默保存（普通文件 / 工作树 diff / 两文件对比） */
  const saveFileRef = useRef(null)
  const saveFileWithPipelineRef = useRef(null)
  const saveCompareRef = useRef(null)
  saveFileRef.current = saveFile
  saveFileWithPipelineRef.current = saveFileWithPipeline
  saveCompareRef.current = saveCompareTab
  const autoSaveTimersRef = useRef(new Map())
  useEffect(() => {
    const timers = autoSaveTimersRef.current
    for (const tab of tabs) {
      if (tab === null || tab.dirty !== true) continue
      if (timers.has(tab.path)) continue
      if (tab.kind === 'diff' && tab.diff?.merge === true) continue
      /* 自检拦下的文件不自动落盘：用户修完再按 ⌘S 重新过一遍流水线。
         流水线整段关掉后拦截失效（否则关掉开关也再也自动保存不了）。 */
      if (pipelineBlockedRef.current.has(tab.path) && G.savePipeline?.enabled?.() === true) continue
      const timer = window.setTimeout(() => {
        timers.delete(tab.path)
        const isCompare = tab.kind === 'diff' && tab.diff !== null && tab.diff !== undefined && tab.diff.compare === true
        if (isCompare) void saveCompareRef.current?.(tab.path)
        else if (G.savePipeline?.autoEnabled?.() === true && G.savePipeline?.enabled?.() === true) void saveFileWithPipelineRef.current?.(tab.path)
        else void saveFileRef.current?.(tab.path)
      }, 700)
      timers.set(tab.path, timer)
    }
    for (const [path, timer] of [...timers]) {
      const tab = tabs.find((item) => item.path === path)
      if (tab === undefined || tab.dirty !== true) {
        window.clearTimeout(timer)
        timers.delete(path)
      }
    }
    for (const path of [...pipelineBlockedRef.current]) {
      if (tabs.every((item) => item === null || item === undefined || item.path !== path)) pipelineBlockedRef.current.delete(path)
    }
    /* 标签关掉后错误游标也要释放，否则按文件累积在 Map 里永不回收 */
    for (const path of [...pipelineErrorCursorRef.current.keys()]) {
      if (tabs.every((item) => item === null || item === undefined || item.path !== path)) pipelineErrorCursorRef.current.delete(path)
    }
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [tabs, pipelinePrefs.format, pipelinePrefs.lint, pipelinePrefs.auto])

  /* 关窗/刷新前的最后一道保险：把仍脏的缓冲尽力写盘。
     pagehide 只给一次同步机会，异步请求可能被浏览器掐断——真正靠得住的是上面的 700ms 自动保存。 */
  useEffect(() => {
    const flushPending = () => {
      if (project === null) return
      flushDraftBackupsRef.current?.()
      for (const tab of tabsRef.current ?? []) {
        if (tab === null || tab.dirty !== true) continue
        if (tab.kind === 'diff' && tab.diff?.merge === true) continue
        if (pipelineBlockedRef.current.has(tab.path)) continue
        const isCompare = tab.kind === 'diff' && tab.diff !== null && tab.diff !== undefined && tab.diff.compare === true
        if (isCompare) void saveCompareRef.current?.(tab.path)
        else void saveFileRef.current?.(tab.path)
      }
    }
    window.addEventListener('pagehide', flushPending)
    window.addEventListener('beforeunload', flushPending)
    return () => {
      window.removeEventListener('pagehide', flushPending)
      window.removeEventListener('beforeunload', flushPending)
    }
  }, [project])

  /* 两文件对比：左右两侧都可编辑（本地草稿，不写回磁盘） */
  const changeDiffSide = useCallback((path, side, value) => {
    let mergeDraft = false
    setTabs((current) => {
      const next = current.map((tab) => {
        if (tab === null || tab.path !== path || tab.kind !== 'diff') return tab
        if (tab.diff?.merge === true) mergeDraft = true
        if (side === 'left') return { ...tab, compareLeft: value, dirty: true }
        return { ...tab, content: value, dirty: true }
      })
      tabsRef.current = next
      return next
    })
    const tab = (tabsRef.current ?? []).find((item) => item !== null && item !== undefined && item.path === path)
    if (mergeDraft || (tab !== undefined && tab.kind === 'diff' && tab.diff?.merge === true)) scheduleDraftBackup(path)
  }, [scheduleDraftBackup])

  /* 会话弹窗里选了别的工作区的会话：右侧会话保持不动，不再自动把 IDE 项目切过去 */
  const sessionPinnedRef = useRef(false)
  const dockSyncRef = useRef('')
  const switchSessionToProject = useCallback(async () => {
    const root = typeof project?.root === 'string' ? project.root : ''
    if (root === '') return false
    try {
      const ui = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiWorkspace')
      if (ui === undefined || ui === null) return false
      const listValue = await G.api('workspaces.list', {})
      const list = Array.isArray(listValue?.workspaces) ? listValue.workspaces : []
      const matched = list.find((item) => item !== null && G.sameWorkspacePath(item.path, root))
      if (matched === undefined || typeof matched.id !== 'string') return false
      let sessions = []
      try {
        const value = await G.api('workspaces.sessions', { path: root, currentSessionId: '' })
        sessions = Array.isArray(value?.sessions) ? value.sessions : []
      } catch {
        sessions = []
      }
      /* 异步期间项目已切走：旧工作区的会话/工作区不能再落到新主视图 */
      const liveRoot = typeof projectRef.current?.root === 'string' ? projectRef.current.root : ''
      if (!G.sameWorkspacePath(liveRoot, root)) return false
      if (sessions.length > 0 && typeof sessions[0].id === 'string' && typeof ui.openSession === 'function') {
        ui.openSession(sessions[0].id)
      } else if (typeof ui.openWorkspace === 'function') {
        await ui.openWorkspace(matched.id)
      } else {
        return false
      }
      sessionPinnedRef.current = false
      dockSyncRef.current = root
      return true
    } catch {
      return false
    }
  }, [project?.root])

  /* ── 右侧 AI 面板与当前工作区保持一致 ─────────────────────────────────
   * ChatDock 停靠的是 DSH「主视图会话」，但主视图会话可能属于别的工作区
   * （重启恢复、手动切换会话后常见）。项目根变化时自动切到当前工作区的会话。 */
  useEffect(() => {
    if (sessionPinnedRef.current === true) return undefined
    if (project === null || typeof project.root !== 'string' || project.root === '') return undefined
    if (dockSyncRef.current === project.root) return undefined
    if (typeof sessionCwd === 'string' && sessionCwd !== '' && G.sameWorkspacePath(sessionCwd, project.root) === true) {
      dockSyncRef.current = project.root
      return undefined
    }
    const timer = window.setTimeout(() => {
      void switchSessionToProject()
    }, 400)
    return () => window.clearTimeout(timer)
  }, [project?.root, sessionCwd, switchSessionToProject])

  /* ── 进入 IDE 时以「点进来的那个工作区」为准 ─────────────────────────
   * 经典模式下从工作区节点/菜单点「IDE编程」时，入口会把目标工作区写进
   * G.pendingEntryWorkspace。这里消费它：
   * - 经典模式当前会话就在这个工作区 → 直接打开该会话（不切换、不打断）；
   * - 否则切到该工作区最近的会话，再把 IDE 项目根切过去。 */
  const entryWorkspaceSyncedRef = useRef(false)
  useEffect(() => {
    if (entryWorkspaceSyncedRef.current) return
    /* 系统「打开方式」正在处理：工作区由 open-with 决定，入口同步不得改回会话 cwd */
    if (G.openWithActive === true) {
      entryWorkspaceSyncedRef.current = true
      return
    }
    const pending = G.pendingEntryWorkspace
    if (pending === null || pending === undefined || typeof pending.key !== 'string') {
      /* 没有显式入口（例如重启 DSH 自动恢复 IDE）：保留 boot 已恢复的「上次工作区」，
         不要改回当前会话 cwd —— 否则 open-with 打开的工作区永远不会被记住。 */
      entryWorkspaceSyncedRef.current = true
      void G.api('dev.log', { message: `entry-sync keep-saved project=${project !== null && typeof project.root === 'string' ? project.root : 'null'} sessionCwd=${typeof sessionCwd === 'string' ? sessionCwd : ''}` }).catch(() => {})
      return
    }
    entryWorkspaceSyncedRef.current = true
    const currentRoot = project !== null && typeof project.root === 'string' ? project.root : ''
    void G.api('dev.log', { message: `entry-sync pending=${String(pending.key)} project=${currentRoot === '' ? 'null' : currentRoot} sessionCwd=${typeof sessionCwd === 'string' ? sessionCwd : ''}` }).catch(() => {})
    void (async () => {
      try {
        let targetPath = ''
        try {
          const listValue = await G.api('workspaces.list', {})
          const list = Array.isArray(listValue?.workspaces) ? listValue.workspaces : []
          const matched = list.find((item) => item !== null && item.id === pending.key)
          targetPath = typeof matched?.path === 'string' ? matched.path : ''
        } catch {
          targetPath = ''
        }
        /* boot 已经按入口打开并消费了 pending：不要再用挂载时捕获的旧 root 二次 apply */
        if (G.pendingEntryWorkspace === null) return
        G.pendingEntryWorkspace = null
        const liveRoot = projectRef.current !== null && typeof projectRef.current?.root === 'string' ? projectRef.current.root : ''
        const sameWorkspace = typeof sessionCwd === 'string' && sessionCwd !== '' && targetPath !== '' && G.sameWorkspacePath(sessionCwd, targetPath)
        if (sameWorkspace) {
          /* 当前正在聊的会话就在这个工作区：直接用它，只把项目根对齐 */
          if (!G.sameWorkspacePath(liveRoot, targetPath)) await openProjectPath(targetPath)
          return
        }
        /* 会话属于别的工作区：先对齐项目根（脏文件保存失败会中止），再切右侧 AI 会话，避免左右错乱 */
        if (targetPath !== '') await openProjectPath(targetPath)
        try {
          const ui = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiWorkspace')
          const value = await G.api('workspaces.sessions', { path: targetPath, currentSessionId: '' })
          const rows = Array.isArray(value?.sessions) ? value.sessions : []
          if (rows.length > 0 && typeof rows[0].id === 'string' && ui !== undefined && ui !== null && typeof ui.openSession === 'function') ui.openSession(rows[0].id)
          else if (ui !== undefined && ui !== null && typeof ui.openWorkspace === 'function') await ui.openWorkspace(pending.key)
        } catch {
          /* ignore */
        }
      } catch (error) {
        setBanner(G.errorText(error))
      }
    })()
  }, [project, sessionCwd, openProjectPath, setBanner, ideModeVisible])

  /* ── 已删除文件的标签自动关闭 ──────────────────────────────────────── */
  const pruneMissingTabs = useCallback(async () => {
    if (project === null || typeof project.root !== 'string') return
    const requestedRoot = project.root
    const generation = sessionGenerationRef.current
    const candidates = tabs.filter((tab) => tab !== null && typeof tab.path === 'string'
      && tab.external !== true
      /* 脏标签的外部文件即使被删也要留着：直接 dropEditorBuffer 会静默销毁未保存内容 */
      && tab.dirty !== true
      && !tab.path.startsWith('~')
      && tab.kind !== 'graph'
      && tab.kind !== 'history'
      && tab.kind !== 'diff'
      && !tab.path.startsWith('ide-diff:')
      && !tab.path.startsWith('ide-commit:')
      && !tab.path.startsWith('ai-turn:'))
    if (candidates.length === 0) return
    const missing = []
    await Promise.all(candidates.map(async (tab) => {
      try {
        await G.api('fs.stat', { root: requestedRoot, path: tab.path })
      } catch (error) {
        const code = error !== null && typeof error === 'object' ? error.code ?? error.status : undefined
        const message = error !== null && typeof error === 'object' ? String(error.message ?? '') : ''
        if (code === 'not-found' || code === 404 || /not-found|不存在|ENOENT/.test(message)) missing.push({ path: tab.path, identity: tab.identity })
      }
    }))
    if (G.projectRoot !== requestedRoot || sessionGenerationRef.current !== generation) return
    if (missing.length === 0) return
    const isMissingTab = (tab) => tab !== null && tab !== undefined && missing.some((item) => item.path === tab.path && item.identity === tab.identity)
    setTabs((current) => {
      const next = current.filter((tab) => !isMissingTab(tab))
      tabsRef.current = next
      const remainingPaths = new Set(next.map((tab) => tab.path))
      /* 文件消失时缓冲区一起作废；按最新状态里的标签 identity 判断，别伤到同路径新标签。 */
      for (const item of missing) {
        if (!remainingPaths.has(item.path)) dropEditorBuffer(item.path)
      }
      return next
    })
    setActivePath((current) => {
      if (current === null || current === undefined) return current
      return (tabsRef.current ?? []).some((tab) => tab.path === current) ? current : null
    })
  }, [project, tabs, showBanner])
  const pruneMissingTabsRef = useRef(null)
  pruneMissingTabsRef.current = pruneMissingTabs

  /* 文件树刷新后 / 窗口重新聚焦时检查一次（文件可能在外部被删除） */
  useEffect(() => {
    if (refreshToken === 0) return
    void pruneMissingTabsRef.current?.()
  }, [refreshToken])
  useEffect(() => {
    const onFocus = () => { void pruneMissingTabsRef.current?.() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  /* ── 文件操作（新建 / 重命名 / 删除） ──────────────────────────────── */
  const afterTreeChange = useCallback(() => {
    setRefreshToken((token) => token + 1)
    setGitRefreshToken((token) => token + 1)
    void refreshGit()
  }, [refreshGit])

  const submitModal = useCallback(async (value) => {
    if (modal === null) return
    const requestRoot = project?.root ?? null
    const requestGeneration = sessionGenerationRef.current
    const isStale = () => G.projectRoot !== requestRoot || sessionGenerationRef.current !== requestGeneration
    setModalPending(true)
    setModalError('')
    try {
      if (modal.type === 'openPath') {
        if (value.trim() === '') throw new Error(t('app.pathRequired'))
        await openProjectPath(value.trim())
      } else if (modal.type === 'newProject') {
        const name = modal.name ?? ''
        if (name.trim() === '') throw new Error(t('app.projectName'))
        const parent = modal.parent ?? ''
        if (parent.trim() === '') throw new Error(t('app.parentFolder'))
        if (project !== null) {
          /* 保持当前项目不变，只新建 */
        }
        const created = await G.api('project.create', { parent: parent.trim(), name: name.trim() })
        if ((await applyProject(created)) === false) throw new Error(t('app.switchProjectUnsaved'))
      } else if (modal.type === 'newFile' || modal.type === 'newFolder') {
        if (project === null) throw new Error(t('explorer.openProjectFirst'))
        if (value.trim() === '') throw new Error(t('explorer.fileName'))
        const target = G.joinPath(modal.dir ?? '', value.trim())
        await G.api('fs.create', { root: requestRoot, path: target, kind: modal.type === 'newFolder' ? 'dir' : 'file' })
        if (isStale()) return
        afterTreeChange()
        if (modal.type === 'newFile') void openFile(target)
      } else if (modal.type === 'rename') {
        if (project === null) throw new Error(t('explorer.openProjectFirst'))
        if (value.trim() === '') throw new Error(t('explorer.rename'))
        const target = G.joinPath(G.dirname(modal.path), value.trim())
        await G.api('fs.rename', { root: requestRoot, path: modal.path, nextPath: target })
        if (isStale()) return
        afterTreeChange()
        moveOpenPaths(modal.path, target)
      } else if (modal.type === 'delete') {
        if (project === null) throw new Error(t('explorer.openProjectFirst'))
        await G.api('fs.delete', { root: requestRoot, path: modal.path })
        if (isStale()) return
        /* 目录删除：连带清掉子孙标签、缓冲与 activePath，避免标签指向不存在路径。 */
        for (const bufferPath of G.bufferPathsToDrop(tabsRef.current, modal.path)) dropEditorBuffer(bufferPath)
        setTabs((current) => current.filter((tab) => tab !== null && tab.path !== modal.path && !tab.path.startsWith(`${modal.path}/`)))
        setActivePath((current) => current === null || !(current === modal.path || current.startsWith(`${modal.path}/`)) ? current : null)
        afterTreeChange()
      } else if (modal.type === 'closeTab') {
        if ((await saveTabForClose(modal.path)) !== true) throw new Error(t('editor.saveFailed'))
        closeTab(modal.path)
      } else if (modal.type === 'pipelineLimits') {
        const lines = Number(modal.lines)
        const ratio = Number(modal.ratio)
        if (!Number.isFinite(lines) || lines < 0 || !Number.isFinite(ratio) || ratio < 0 || ratio > 100) {
          throw new Error(t('editor.pipelineLimitsInvalid'))
        }
        G.savePipeline.writePreviewPrefs({ lines: Math.round(lines), ratio: ratio / 100 })
      } else if (modal.type === 'editorSettings') {
        const fontSize = Number(modal.fontSize)
        if (!Number.isInteger(fontSize) || fontSize < 10 || fontSize > 24) throw new Error(t('editor.settingsFontInvalid'))
        const next = G.applyEditorPrefs({
          fontSize,
          wordWrap: modal.wordWrap === true,
          tabSize: modal.tabSize === 'auto' ? null : Number(modal.tabSize),
        })
        setEditorPrefs(next)
      }
      setModal(null)
    } catch (error) {
      setModalError(G.errorText(error))
    } finally {
      setModalPending(false)
    }
  }, [modal, project, activePath, applyProject, afterTreeChange, closeTab, openFile, openProjectPath, saveTabForClose, t])

  /* ── 目录选择（复用 Harness 原生选择器，失败回落到手输路径） ────────── */
  const pickDirectory = useCallback(async () => {
    const workspace = G.ctx === null ? undefined : G.ctx.get('uiWorkspace')
    if (workspace !== undefined && workspace !== null && typeof workspace.pickDirectory === 'function') {
      try {
        return await workspace.pickDirectory()
      } catch {
        return null
      }
    }
    return null
  }, [])

  const chooseAndOpenProject = useCallback(async () => {
    const picked = await pickDirectory()
    if (typeof picked === 'string' && picked !== '') {
      try {
        await openProjectPath(picked)
        setBanner('')
      } catch (error) {
        setBanner(G.errorText(error))
      }
      return
    }
    setModal({ type: 'openPath' })
  }, [openProjectPath, pickDirectory])

  const chooseParentForNewProject = useCallback(async () => {
    const picked = await pickDirectory()
    if (typeof picked === 'string' && picked !== '') setModal((current) => ({ ...current, parent: picked }))
  }, [pickDirectory])

  /* ── 工作区（与经典模式共用 DSH workspaceRegistry / uiWorkspace） ───── */
  const workspaceService = () => {
    try {
      return G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiWorkspace')
    } catch {
      return undefined
    }
  }
  const workspacesService = () => {
    try {
      return G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('workspaces')
    } catch {
      return undefined
    }
  }

  const workspaceDialogSeqRef = useRef(0)
  const openWorkspaceDialog = useCallback(async () => {
    const seq = ++workspaceDialogSeqRef.current
    setWorkspaceDialog({ loading: true, available: true, workspaces: [], error: '' })
    try {
      const value = await G.api('workspaces.list', {})
      if (seq !== workspaceDialogSeqRef.current) return
      setWorkspaceDialog({
        loading: false,
        available: value?.available !== false,
        workspaces: Array.isArray(value?.workspaces) ? value.workspaces : [],
        error: '',
      })
    } catch (error) {
      if (seq !== workspaceDialogSeqRef.current) return
      setWorkspaceDialog({ loading: false, available: false, workspaces: [], error: G.errorText(error) })
    }
  }, [])

  const closeWorkspaceDialog = useCallback(() => {
    workspaceDialogSeqRef.current += 1
    setWorkspaceDialog(null)
  }, [])

  const refreshWorktrees = useCallback(async () => {
    const root = project?.root
    if (typeof root !== 'string' || root === '' || project?.isGit !== true) {
      setWorktreeState({ loading: false, items: [], root: '' })
      return
    }
    setWorktreeState({ loading: true, items: [], root })
    try {
      const value = await G.api('git.worktrees', { root })
      const items = Array.isArray(value?.worktrees) ? value.worktrees : []
      setWorktreeState((current) => (current.root === root ? { loading: false, items, root } : current))
    } catch {
      setWorktreeState((current) => (current.root === root ? { loading: false, items: [], root } : current))
    }
  }, [project])

  useEffect(() => {
    if (workspaceDialog !== null) void refreshWorktrees()
    else setWorktreeState({ loading: false, items: [], root: '' })
  }, [workspaceDialog !== null, refreshWorktrees])

  /* 隔离工作区：从当前仓库 HEAD 建独立分支与目录，再登记成普通工作区并开会话。 */
  const createWorktree = useCallback(async () => {
    if (project === null || project.isGit !== true || typeof project.root !== 'string' || project.root === '') {
      G.refToast(t('worktree.unavailable'), 'err')
      return
    }
    const ui = workspaceService()
    const registry = workspacesService()
    if (ui === undefined || ui === null || registry === undefined || registry === null || typeof registry.create !== 'function') {
      G.refToast(t('worktree.noService'), 'err')
      return
    }
    setWorktreeBusy(true)
    let created = null
    try {
      created = await G.api('git.worktreeCreate', { root: project.root })
      let view
      try {
        view = await registry.create({ path: created.path })
      } catch (error) {
        /* 登记失败时撤销刚建的干净 worktree，避免留下看不见的目录；分支保留。 */
        try { await G.api('git.worktreeRemove', { root: project.root, path: created.path }) } catch { /* 留给隔离工作区列表清理 */ }
        throw error
      }
      const id = typeof view?.id === 'string' ? view.id : typeof view?.workspace?.id === 'string' ? view.workspace.id : ''
      if (id !== '' && typeof ui.openWorkspace === 'function') await ui.openWorkspace(id)
      if (id !== '' && typeof ui.startSession === 'function') {
        try {
          ui.startSession(id)
        } catch {
          /* 新会话失败不影响工作区创建 */
        }
      }
      await openProjectPath(created.path)
      closeWorkspaceDialog()
      G.refToast(t('worktree.created', { path: created.path }), 'ok')
    } catch (error) {
      setBanner(G.errorText(error))
      if (created !== null) void refreshWorktrees()
    } finally {
      setWorktreeBusy(false)
    }
  }, [project, openProjectPath, closeWorkspaceDialog, refreshWorktrees, t])

  const removeWorktree = useCallback(async (entry) => {
    if (project === null || project.isGit !== true) return
    const label = entry.branch !== '' ? entry.branch : G.basename(entry.path)
    if (typeof window.confirm === 'function' && !window.confirm(t('worktree.removeConfirm', { branch: label, path: entry.path }))) return
    setWorktreeBusy(true)
    try {
      await G.api('git.worktreeRemove', { root: project.root, path: entry.path })
      await refreshWorktrees()
      setWorkspaceDialog((current) => (current === null ? current : { ...current, workspaces: Array.isArray(current.workspaces) ? current.workspaces.filter((workspace) => !G.sameWorkspacePath(workspace.path, entry.path)) : [] }))
    } catch (error) {
      setBanner(G.errorText(error))
    } finally {
      setWorktreeBusy(false)
    }
  }, [project, refreshWorktrees, t])

  /* 隔离工作区合回主工作区：只走 Host 的受控 merge，不自动解决冲突、不推送、不删 worktree。 */
  const mergeWorktree = useCallback(async (entry) => {
    if (project === null || project.isGit !== true) return
    const label = entry.branch !== '' ? entry.branch : G.basename(entry.path)
    if (typeof window.confirm === 'function' && !window.confirm(t('worktree.mergeConfirm', { branch: label }))) return
    setWorktreeBusy(true)
    try {
      const result = await G.api('git.worktreeMerge', { root: project.root, path: entry.path })
      if (result?.merged === true) {
        setGitRefreshToken((token) => token + 1)
        G.refToast(t('worktree.merged', { branch: label }), 'ok')
      } else {
        G.refToast(t('worktree.mergeUpToDate', { branch: label }), 'ok')
      }
      await refreshWorktrees()
    } catch (error) {
      setBanner(G.errorText(error))
      setGitRefreshToken((token) => token + 1)
    } finally {
      setWorktreeBusy(false)
    }
  }, [project, refreshWorktrees, setGitRefreshToken, t])

  /* 点击左侧工作区名 → 切换已有工作区（与经典模式同一份 workspace 列表） */
  const switchWorkspace = useCallback(async (workspace) => {
    if (workspace === null || workspace === undefined) return
    sessionPinnedRef.current = false
    const service = workspaceService()
    try {
      /* 先对齐项目根：脏文件保存失败会中止，此时右侧 AI 会话必须留在原工作区 */
      if (service !== undefined && service !== null && typeof workspace.path === 'string' && workspace.path !== '') {
        await openProjectPath(workspace.path)
      }
      if (service !== undefined && service !== null && typeof service.openWorkspace === 'function' && typeof workspace.id === 'string') {
        await service.openWorkspace(workspace.id)
      }
      /* 右侧 AI 要切到新工作区：打开该工作区最近的一个会话；没有会话就开一个新的空会话 */
      if (service !== undefined && service !== null && typeof workspace.path === 'string' && workspace.path !== '') {
        let sessions = []
        try {
          const value = await G.api('workspaces.sessions', { path: workspace.path, currentSessionId: '' })
          sessions = Array.isArray(value?.sessions) ? value.sessions : []
        } catch {
          sessions = []
        }
        try {
          if (sessions.length > 0 && typeof sessions[0].id === 'string' && typeof service.openSession === 'function') {
            service.openSession(sessions[0].id)
          } else if (typeof workspace.id === 'string' && typeof service.startSession === 'function') {
            service.startSession(workspace.id)
          }
        } catch {
          /* 会话切换失败不阻塞工作区切换 */
        }
      }
      closeWorkspaceDialog()
    } catch (error) {
      setWorkspaceDialog((current) => (current === null ? current : { ...current, error: G.errorText(error) }))
    }
  }, [openProjectPath, closeWorkspaceDialog, showBanner])

  /* 新建工作区：走经典模式同样的「选目录 → 创建 workspace → 打开并新建会话」 */
  const createWorkspace = useCallback(async () => {
    const ui = workspaceService()
    const registry = workspacesService()
    if (ui === undefined || ui === null || typeof ui.pickDirectory !== 'function' || registry === undefined || registry === null || typeof registry.create !== 'function') {
      setWorkspaceDialog(null)
      setModal({ type: 'newProject', parent: '', name: '' })
      return
    }
    setWorkspaceBusy(true)
    try {
      const directory = await ui.pickDirectory()
      if (typeof directory !== 'string' || directory === '') return
      const view = await registry.create({ path: directory })
      const id = typeof view?.id === 'string' ? view.id : typeof view?.workspace?.id === 'string' ? view.workspace.id : ''
      if (id !== '' && typeof ui.openWorkspace === 'function') await ui.openWorkspace(id)
      if (id !== '' && typeof ui.startSession === 'function') {
        try {
          ui.startSession(id)
        } catch {
          /* 新会话失败不影响工作区创建 */
        }
      }
      await openProjectPath(directory)
      closeWorkspaceDialog()
    } catch (error) {
      setBanner(G.errorText(error))
    } finally {
      setWorkspaceBusy(false)
    }
  }, [openProjectPath, closeWorkspaceDialog, showBanner])

  /* ── Esc 关闭基础弹窗（优先级：模态 > 工作区 > 分支 > 会话切换）；更上层弹窗见下方独立监听 ── */
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      if (shortcutsOpen === true || aiTurnsOpen === true || lspGuide !== null) return
      const close = () => {
        event.preventDefault()
        event.stopPropagation()
      }
      if (modal !== null) {
        close()
        setModal(null)
        setModalError('')
        return
      }
      if (workspaceDialog !== null) {
        close()
        closeWorkspaceDialog()
        return
      }
      if (branchMenu !== null) {
        if (branchRename !== null) return
        close()
        closeBranchMenu()
        return
      }
      if (sessionsOpen === true) {
        close()
        setSessionsOpen(false)
        return
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [modal, workspaceDialog, branchMenu, branchRename, sessionsOpen, shortcutsOpen, aiTurnsOpen, lspGuide, closeWorkspaceDialog, closeBranchMenu])

  /* 经典界面里切换工作区时：当前主视图会话的 cwd 变化 → 跟随打开对应项目 */
  const lastSessionCwdRef = useRef(null)
  useEffect(() => {
    if (sessionPinnedRef.current === true) return
    if (typeof sessionCwd !== 'string' || sessionCwd === '') return
    const previous = lastSessionCwdRef.current
    lastSessionCwdRef.current = sessionCwd
    if (previous === null || G.sameWorkspacePath(previous, sessionCwd)) return
    if (project !== null && G.sameWorkspacePath(project.root, sessionCwd)) return
    void openProjectPath(sessionCwd).catch((error) => setBanner(G.errorText(error)))
  }, [sessionCwd, project, openProjectPath])

  /* 记录最近成为「当前会话」的 id：新建空白会话后，列表也要保留上一个对话 */
  useEffect(() => {
    if (typeof currentSessionId !== 'string' || currentSessionId === '') return
    setRecentCurrentIds((current) => (current.includes(currentSessionId) ? current : [currentSessionId, ...current].slice(0, 12)))
  }, [currentSessionId])

  useEffect(() => {
    if (sessionsOpen === true) return undefined
    setSessionWorkspacePath(null)
    setSessionWorkspacePicker(false)
    return undefined
  }, [sessionsOpen])

  /* 切换会话弹窗：打开时向 Host 拉取「弹窗里选中工作区的会话」（经典侧边栏同源数据） */
  useEffect(() => {
    if (sessionsOpen !== true) return undefined
    if (project === null || typeof project.root !== 'string' || project.root === '') {
      setWorkspaceSessions({ status: 'ready', sessions: [] })
      return undefined
    }
    let cancelled = false
    const dialogPath = sessionWorkspacePath !== null && sessionWorkspacePath !== '' ? sessionWorkspacePath : project.root
    setWorkspaceSessions({ status: 'loading', sessions: [], groups: [] })
    void Promise.all([
      G.api('workspaces.list', {}).catch(() => ({ workspaces: [] })),
      G.api('workspaces.sessions', { path: dialogPath, currentSessionId: currentSessionId ?? '' }).catch(() => ({ groups: [] })),
    ])
      .then(([listValue, sessionsValue]) => {
        if (cancelled) return
        setWorkspaceIndex(Array.isArray(listValue?.workspaces) ? listValue.workspaces : [])
        const groups = Array.isArray(sessionsValue?.groups) ? sessionsValue.groups : []
        try {
          if (window.__ideSessionsApiLog === undefined || window.__ideSessionsApiLog > 0) {
            window.__ideSessionsApiLog = (window.__ideSessionsApiLog ?? 3) - 1
            void G.api('dev.log', { message: `sessions-api source=${sessionsValue?.source ?? '?'} error=${sessionsValue?.error ?? ''} sessions=${Array.isArray(sessionsValue?.sessions) ? sessionsValue.sessions.length : '?'} list=${JSON.stringify(sessionsValue?.debug?.list ?? {})} roots=${sessionsValue?.debug?.roots ?? '?'} stats=${JSON.stringify(sessionsValue?.debug?.stats ?? {})} cwds=${(sessionsValue?.debug?.sampleCwds ?? []).map((item) => String(item).slice(-28)).join('|')}` }).catch(() => {})
          }
        } catch {
          /* ignore */
        }
        const firstGroup = groups.find((group) => G.sameWorkspacePath(group.path, dialogPath)) ?? groups[0]
        setWorkspaceSessions((previous) => {
          const nextSessions = Array.isArray(sessionsValue?.sessions)
            ? sessionsValue.sessions
            : firstGroup !== undefined && Array.isArray(firstGroup.sessions) ? firstGroup.sessions : []
          const nextWorkspaceId = typeof sessionsValue?.workspaceId === 'string' ? sessionsValue.workspaceId : ''
          const sameWorkspace = previous !== null && previous !== undefined && previous.workspaceId !== undefined && previous.workspaceId === nextWorkspaceId
          const previousSessions = sameWorkspace && Array.isArray(previous?.sessions) ? previous.sessions : []
          // 某次刷新拿到空列表（服务抖动/标题服务失败）时保留上一次成功结果；切换工作区则不沿用
          const sessions = nextSessions.length > 0 ? nextSessions : previousSessions
          const groupsNext = nextSessions.length > 0 ? groups : Array.isArray(previous?.groups) ? previous.groups : []
          return {
            status: 'ready',
            groups: groupsNext,
            sessions,
            sessionIds: Array.isArray(sessionsValue?.sessionIds) ? sessionsValue.sessionIds : Array.isArray(previous?.sessionIds) ? previous.sessionIds : [],
            archivedSessionIds: Array.isArray(sessionsValue?.archivedSessionIds) ? sessionsValue.archivedSessionIds : Array.isArray(previous?.archivedSessionIds) ? previous.archivedSessionIds : [],
            workspaceId: typeof sessionsValue?.workspaceId === 'string' ? sessionsValue.workspaceId : previous?.workspaceId ?? '',
          }
        })
      })
      .catch(() => {
        if (!cancelled) setWorkspaceSessions({ status: 'error', sessions: [], groups: [] })
      })
    return () => {
      cancelled = true
    }
  }, [sessionsOpen, project?.root, currentSessionId, sessionWorkspacePath])

  /* ── 退出（关闭覆盖层，回到 DSH 界面） ─────────────────────────────── */
  const exitMode = useCallback(() => {
    G.mode.set(false)
  }, [])

  // 进入/刷新时确保主视图是 DSH 会话：官方会话必须挂载，才能停靠进右侧 AI 栏
  useEffect(() => {
    const layout = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('layout')
    try {
      layout?.selectPanel?.(null)
    } catch (error) {
      console.error('[ide-code] 确保会话主视图失败', error)
    }
  }, [])

  /* ── 终端 / SSH 协作 ───────────────────────────────────────────────── */
  const openTerminal = useCallback(() => {
    patchUi({ terminalOpen: true, view: 'terminal' })
  }, [patchUi])

  const connectSsh = useCallback((alias, binary) => {
    /* 发起时锁定工作区：400ms 后若已切到别的项目，这条命令不得落到新工作区的终端。 */
    const root = projectRef.current?.root ?? ''
    patchUi({ terminalOpen: true })
    window.setTimeout(() => G.bus.emit('terminal:send', { text: `${G.sshTerminalCommand(binary, alias)}\r`, root }), 400)
  }, [patchUi])

  /* ── 插入 AI 生成代码 ──────────────────────────────────────────────── */
  const insertCode = useCallback((code) => {
    G.bus.emit('editor:insert', { text: code })
  }, [])

  const startNewSession = useCallback(() => {
    const workspace = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiWorkspace')
    if (workspace === undefined || workspace === null || typeof workspace.startSession !== 'function') {
      setBanner(G.t('session.uiNoNewSession'))
      return
    }
    void (async () => {
      let workspaceId = null
      try {
        if (project !== null && typeof project.root === 'string') {
          const value = await G.api('workspaces.list', {})
          const list = Array.isArray(value?.workspaces) ? value.workspaces : []
          const matched = list.find((item) => item !== null && G.sameWorkspacePath(item.path, project.root))
          if (matched !== undefined && typeof matched.id === 'string') workspaceId = matched.id
        }
      } catch {
        workspaceId = null
      }
      /* 列表返回前项目已切走：不要把新会话建到旧工作区 */
      const root = typeof project?.root === 'string' ? project.root : ''
      const liveRoot = typeof projectRef.current?.root === 'string' ? projectRef.current.root : ''
      if (root !== '' && !G.sameWorkspacePath(liveRoot, root)) return
      try {
        if (workspaceId !== null) workspace.startSession(workspaceId)
        else workspace.startSession()
        setBanner('')
      } catch (error) {
        setBanner(G.errorText(error))
      }
    })()
  }, [project])

  const openSession = useCallback((sessionId) => {
    const workspace = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('uiWorkspace')
    if (workspace === undefined || workspace === null || typeof workspace.openSession !== 'function') {
      setBanner(G.t('session.uiNoSwitchSession'))
      return
    }
    try {
      workspace.openSession(sessionId)
      setBanner('')
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [])

  /* 从会话弹窗打开会话：可同时切换到该会话所属工作区的项目 */
  const openSessionInWorkspace = useCallback((sessionId, workspacePath) => {
    const service = workspaceService()
    const path = typeof workspacePath === 'string' ? workspacePath : ''
    lastSessionCwdRef.current = null
    try {
      if (service !== undefined && service !== null && typeof service.openSession === 'function') {
        service.openSession(sessionId)
        /* 只切右侧会话：选了别的工作区的会话时，左侧项目/工作区保持不动 */
        sessionPinnedRef.current = path !== '' && project !== null && !G.sameWorkspacePath(path, project.root)
        setBanner('')
      } else {
        setBanner(G.t('session.uiNoSwitchSession'))
      }
    } catch (error) {
      setBanner(G.errorText(error))
    }
  }, [project])

  /* 从会话弹窗新建会话：在弹窗选中的工作区里新建，并切换 IDE 项目 */
  const startNewSessionInWorkspace = useCallback((workspacePath) => {
    const service = workspaceService()
    const path = typeof workspacePath === 'string' ? workspacePath : ''
    /* 点击时的项目；await 返回后要和它比对，避免把会话落回已经不在前台的工作区 */
    const projectAtStart = typeof projectRef.current?.root === 'string' ? projectRef.current.root : ''
    void (async () => {
      let workspaceId = null
      try {
        const value = await G.api('workspaces.list', {})
        const list = Array.isArray(value?.workspaces) ? value.workspaces : []
        const matched = list.find((item) => item !== null && G.sameWorkspacePath(item.path, path))
        if (matched !== undefined && typeof matched.id === 'string') workspaceId = matched.id
      } catch {
        workspaceId = null
      }
      /* 列表返回前项目已切走：放弃这次新建（弹窗选中的工作区已和当前项目脱节） */
      const liveRoot = typeof projectRef.current?.root === 'string' ? projectRef.current.root : ''
      if (projectAtStart !== '' && liveRoot !== '' && !G.sameWorkspacePath(liveRoot, projectAtStart)) {
        setBanner('')
        return
      }
      try {
        if (service !== undefined && service !== null && typeof service.startSession === 'function') {
          /* 只新建会话，不切左侧项目；跨工作区时 pin 住避免自动同步 */
          /* pin 以 await 之后的项目为准，不用点击时的闭包快照 */
          sessionPinnedRef.current = path !== '' && liveRoot !== '' && !G.sameWorkspacePath(path, liveRoot)
          if (workspaceId !== null) service.startSession(workspaceId)
          else service.startSession()
          setBanner('')
        } else {
          setBanner(G.t('session.uiNoNewSession'))
        }
      } catch (error) {
        setBanner(G.errorText(error))
      }
    })()
  }, [project])

  const activeFileForChat = useMemo(() => {
    if (activeTab === null || activeTab.kind === 'diff' || activeTab.kind === 'graph' || activeTab.kind === 'history') return null
    return { path: activeTab.path, content: activeTab.content ?? '', language: activeTab.language }
  }, [activeTab])

  const selectionForChat = useMemo(() => (
    activeFileForChat !== null && selection !== null && selection.path === activeFileForChat.path ? selection : null
  ), [activeFileForChat, selection])

  /* ── IDE 专属快捷键（参考 VS Code；经典模式下不生效） ──────────────── */
  const editorFocusedRef = useRef(false)
  useEffect(() => {
    if (G.bus === null || G.bus === undefined) return undefined
    const off = G.bus.on('editor:focus', (focused) => {
      editorFocusedRef.current = focused === true
    })
    return () => {
      try {
        off()
      } catch {
        /* ignore */
      }
    }
  }, [])

  /**
   * F8 / ⇧F8：在所有已诊断的问题里按「路径 → 行 → 列」排序，找当前光标之后 / 之前的一条。
   * 数据来自 G.problemsStore（编辑器 publishProblems 写入，含 items 明细）。
   * 没有「当前光标在哪个文件」也能用：按 activePath 定位，找不到就从排序表头/尾开始。
   */
  const jumpProblem = useCallback((direction) => {
    const problems = G.problemsStore?.value ?? G.problemsStore?.get?.() ?? {}
    const list = []
    for (const [path, entry] of Object.entries(problems)) {
      const items = Array.isArray(entry?.items) ? entry.items : []
      for (const item of items) {
        list.push({
          path,
          line: Math.max(1, Number(item?.line) || 1),
          column: Math.max(1, Number(item?.column) || 1),
        })
      }
    }
    if (list.length === 0) {
      G.refToast(G.t('problems.empty'), 'err')
      return
    }
    list.sort((a, b) => a.path.localeCompare(b.path) || (a.line - b.line) || (a.column - b.column))
    const cursor = G.cursorStore?.get?.() ?? null
    const anchorPath = cursor !== null && typeof cursor.path === 'string' ? cursor.path : (activePath ?? null)
    const anchorLine = cursor !== null && anchorPath === activePath ? (Number(cursor.line) || 0) : 0
    const anchorColumn = cursor !== null && anchorPath === activePath ? (Number(cursor.column) || 0) : 0
    /* 排序用的是 localeCompare，定位也必须用同一个口径：
       混用 `<` / `>` 会在 `a_b.php` vs `a-b.php` 这类路径上给出不同的相邻顺序，
       F8 就会跳错或原地打转。compare(item) 返回 item 相对锚点的位置。
       同一行要按列比，否则同行多条诊断被当成同一个位置，F8 会跳过光标后的那条。 */
    const compare = (item) => {
      const byPath = item.path.localeCompare(anchorPath ?? '')
      if (byPath !== 0) return byPath
      const byLine = anchorLine === 0 ? 1 : item.line - anchorLine
      if (byLine !== 0 || anchorLine === 0) return byLine
      return item.column - anchorColumn
    }
    let index
    if (direction > 0) {
      index = list.findIndex((item) => compare(item) > 0)
      if (index === -1) index = 0
    } else {
      index = -1
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (compare(list[i]) < 0) {
          index = i
          break
        }
      }
      if (index === -1) index = list.length - 1
    }
    const target = list[index]
    patchUi({ view: 'problems', sidebarOpen: true })
    void openFileAt(target.path, target.line, target.column)
  }, [activePath, openFileAt, patchUi])

  /** ⌘P：文件清单（Host 侧 30 秒缓存；这里再缓存一层，连按不重复请求）。 */
  const openPickerFiles = useCallback(async () => {
    cancelSymbolSearch()
    const seq = pickerFilesSeqRef.current + 1
    pickerFilesSeqRef.current = seq
    const root = project === null ? '' : project.root
    if (root === '') {
      setBanner(t('app.noProject'))
      return
    }
    const cached = pickerFilesRef.current
    if (cached.files !== null && cached.root === root && Date.now() - cached.at < 30_000) {
      setPicker({ kind: 'files', items: cached.files, loading: false })
      return
    }
    setPicker({ kind: 'files', items: [], loading: true })
    try {
      const value = await G.api('fs.files', { root })
      const files = Array.isArray(value?.files) ? value.files : []
      const items = files.map((path) => ({
        id: path,
        label: G.basename(path),
        detail: G.dirname(path) === '.' ? '' : G.dirname(path),
      }))
      pickerFilesRef.current = { at: Date.now(), root, files: items }
      if (pickerFilesSeqRef.current !== seq) return
      setPicker({ kind: 'files', seq, items, loading: false })
    } catch (error) {
      if (pickerFilesSeqRef.current !== seq) return
      setPicker(null)
      setBanner(G.errorText(error))
    }
  }, [project, t, cancelSymbolSearch])

  /** ⌘⇧P：命令面板（条目来自 G.COMMAND_ENTRIES，与快捷键表同源）。 */
  const openCommandPalette = useCallback(() => {
    cancelSymbolSearch()
    pickerFilesSeqRef.current += 1
    const entries = Array.isArray(G.COMMAND_ENTRIES) ? G.COMMAND_ENTRIES : []
    const shortcuts = Array.isArray(G.SHORTCUTS) ? G.SHORTCUTS : []
    const hintOf = (action) => {
      const entry = shortcuts.find((item) => item.action === action)
      return entry === undefined ? '' : G.shortcutKeyText(entry)
    }
    setPicker({
      kind: 'commands',
      items: entries.map((entry) => {
        const [action, labelKey, group, aliases] = Array.isArray(entry) ? entry : [entry?.action, entry?.labelKey, entry?.group, entry?.aliases]
        return {
          id: action,
          label: t(labelKey),
          hint: hintOf(action),
          group: t(`commands.group.${group ?? 'common'}`),
          keywords: Array.isArray(aliases) ? aliases : [],
        }
      }),
      loading: false,
    })
  }, [t, cancelSymbolSearch])

  /** 把一条任务命令送进工作区终端，并记下它作为该项目的「上次任务」。 */
  const runTerminalTask = useCallback((item) => {
    const root = project === null ? '' : project.root
    if (root === '' || item === null || item === undefined) return
    const id = typeof item.id === 'string' ? item.id.replace(/[\r\n]+/g, ' ').trim() : ''
    if (id === '' || id === '__rerun__') return
    const task = {
      id,
      label: typeof item.label === 'string' && item.label !== '' ? item.label : id,
    }
    writeJson(ideLastTaskKey(root), task)
    patchUi({ terminalOpen: true })
    /* 等终端面板挂载（首次打开时才创建会话）再投递命令 */
    window.setTimeout(() => {
      try {
        /* CR 而非 LF：Windows ConPTY/cmd 与 POSIX PTY 都以 CR 提交一行；LF 在 cmd 下不会执行。
           携带发起时的 root：切换工作区后终端据此丢弃不属于自己的命令。 */
        G.bus.emit('terminal:send', { text: `${task.id}\r`, task, root })
      } catch {
        /* ignore */
      }
    }, 180)
  }, [project, patchUi])

  /** 重新运行当前工作区的上一条任务；没跑过就明确提示，不猜一条来跑。 */
  const rerunTask = useCallback(() => {
    const root = project === null ? '' : project.root
    const last = root === '' ? null : readJson(ideLastTaskKey(root))
    if (last === null || typeof last !== 'object' || typeof last.id !== 'string' || last.id.trim() === '') {
      setBanner(t('tasks.rerunNone'))
      return
    }
    runTerminalTask(last)
  }, [project, runTerminalTask, t])

  /**
   * ⌥⇧T：任务运行器。根 package/composer/Makefile 之外，还会收集工作区各
   * package.json 的 scripts 以及常见生态测试入口；具体解析规则在 G.taskItemsFromProject。
   */
  const openTaskPicker = useCallback(async () => {
    cancelSymbolSearch()
    const root = project === null ? '' : project.root
    if (root === '') {
      setBanner(t('app.noProject'))
      return
    }
    const seq = ++taskPickerSeqRef.current
    const generation = sessionGenerationRef.current
    pickerFilesSeqRef.current += 1
    setPicker({ kind: 'tasks', seq, items: [], loading: true })
    const alive = () => G.projectRoot === root && sessionGenerationRef.current === generation
    const setTaskPicker = (next) => {
      if (!alive()) return
      setPicker((current) => (current !== null && current !== undefined && current.kind === 'tasks' && current.seq === seq ? next : current))
    }
    const readText = async (path) => {
      try {
        const value = await G.api('fs.read', { root, path })
        return value !== null && value !== undefined && typeof value.content === 'string' ? value.content : ''
      } catch (error) {
        if (error?.code === 'not-found') return ''
        throw error
      }
    }
    try {
      let files = []
      const value = await G.api('fs.files', { root })
      files = Array.isArray(value?.files) ? value.files.filter((path) => typeof path === 'string') : []
      /* fs.files 已返回 '/' 分隔的相对路径；POSIX 文件名中的 '\' 合法，不能被改写成目录分隔符 */
      const filesWin = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
      const manifestPaths = files
        .map((path) => filesWin ? path.replace(/\\/g, '/') : path)
        .filter((path) => /(^|\/)package\.json$/.test(path)
          && path !== 'package.json'
          && !path.split('/').some((part) => part === 'node_modules' || part === '.git' || part === 'vendor'))
        .sort((a, b) => a.split('/').length - b.split('/').length)
        .slice(0, 100)
      const failures = []
      const [packageText, composerText, makefileText] = await Promise.all([
        readText('package.json'),
        readText('composer.json'),
        readText('Makefile'),
      ])
      const manifests = await Promise.all(manifestPaths.map(async (path) => {
        try {
          return { path, text: await readText(path) }
        } catch (error) {
          failures.push(`${path}: ${G.errorText(error)}`)
          return { path, text: '' }
        }
      }))
      const items = G.taskItemsFromProject({
        packageText,
        composerText,
        makefileText,
        files,
        manifests,
      })
      const last = readJson(ideLastTaskKey(root))
      const rerun = last !== null && typeof last === 'object' && typeof last.id === 'string' && last.id.trim() !== ''
        ? [{
            key: '__rerun__',
            id: '__rerun__',
            label: t('tasks.rerunLast'),
            detail: `${t('tasks.lastDetail')} · ${typeof last.label === 'string' && last.label !== '' ? last.label : last.id}`,
          }]
        : []
      const retry = failures.length > 0
        ? [{ key: '__retry__', id: '__retry__', label: t('tasks.retry'), detail: t('tasks.retryDetail') }]
        : []
      setTaskPicker({
        kind: 'tasks',
        seq,
        items: [...retry, ...rerun, ...items],
        loading: false,
        noticeText: failures.length > 0 ? t('tasks.partialFailed', { error: failures[0] }) : undefined,
      })
    } catch (error) {
      setTaskPicker({
        kind: 'tasks',
        seq,
        items: [{ key: '__retry__', id: '__retry__', label: t('tasks.retry'), detail: t('tasks.retryDetail') }],
        loading: false,
        noticeText: t('tasks.loadFailed', { error: G.errorText(error) }),
      })
    }
  }, [project, t, cancelSymbolSearch])

  /**
   * 发起一次工作区符号查询。state 是本次 ⌘T 弹层的会话；await 回来时若会话已关闭、
   * 项目已切换或输入已产生更新的请求，就丢弃旧结果，避免慢请求覆盖新列表。
   */
  const runWorkspaceSymbolSearch = useCallback(async (query, state, token) => {
    if (symbolSearchRef.current !== state || state.seq !== token) return
    let value
    try {
      const body = state.language === ''
        ? { root: state.root, query }
        : { root: state.root, query, language: state.language }
      value = await G.api('lsp.workspaceSymbols', body)
    } catch (error) {
      if (symbolSearchRef.current !== state || state.seq !== token) return
      cancelSymbolSearch()
      setPicker((current) => (current !== null && current !== undefined && current.kind === 'symbols' ? null : current))
      setBanner(G.errorText(error))
      return
    }
    if (symbolSearchRef.current !== state || state.seq !== token) return
    const items = G.workspaceSymbolItems(value)
    const truncated = value !== null && value !== undefined && value.truncated === true
    setPicker((current) => {
      if (current === null || current === undefined || current.kind !== 'symbols') return current
      /* 服务缺失时宿主回 hint：空列表要说明「需装语言服务」，别让用户以为项目没符号。 */
      const hint = items.length === 0 && typeof value?.hint === 'string' && value.hint !== '' ? value.hint : undefined
      return { ...current, items, loading: false, truncated, noticeText: hint }
    })
  }, [cancelSymbolSearch])

  /** 工作区符号输入变化：180ms 防抖后带 query 重新请求，旧输入/旧请求的结果一律作废。 */
  const handleSymbolQuery = useCallback((rawQuery) => {
    const state = symbolSearchRef.current
    if (state === null) return
    const query = typeof rawQuery === 'string' ? rawQuery : ''
    if (state.timer !== null && state.timer !== undefined) {
      window.clearTimeout(state.timer)
      state.timer = null
    }
    state.seq += 1
    const token = state.seq
    state.query = query
    setPicker((current) => (current !== null && current !== undefined && current.kind === 'symbols'
      ? { ...current, items: [], loading: true, truncated: false, noticeText: undefined }
      : current))
    state.timer = window.setTimeout(() => {
      state.timer = null
      if (symbolSearchRef.current !== state || state.seq !== token) return
      void runWorkspaceSymbolSearch(query, state, token)
    }, 180)
  }, [runWorkspaceSymbolSearch])

  /** ⌘T：工作区符号。Host 优先问语言服务（带 query 与服务端过滤），不支持时退回本地声明扫描。 */
  const openWorkspaceSymbols = useCallback(() => {
    const root = project === null ? '' : project.root
    if (root === '') {
      setBanner(t('app.noProject'))
      return
    }
    cancelSymbolSearch()
    const language = typeof G.ideWorkspaceSymbolLanguage === 'function' ? G.ideWorkspaceSymbolLanguage(activeTab) : ''
    const state = { root, language, seq: 1, timer: null, query: '' }
    symbolSearchRef.current = state
    pickerFilesSeqRef.current += 1
    setPicker({ kind: 'symbols', items: [], loading: true })
    void runWorkspaceSymbolSearch('', state, state.seq)
  }, [project, activeTab, t, cancelSymbolSearch, runWorkspaceSymbolSearch])

  const ideShortcutHandlers = useMemo(() => ({
    commit: () => {
      patchUi({ view: 'git' })
      if (G.bus !== undefined && G.bus !== null && typeof G.bus.emit === 'function') G.bus.emit('git:commit')
    },
    save: () => {
      const tab = tabs.find((item) => item.path === activePath)
      if (tab !== undefined && tab !== null && (tab.kind === 'graph' || tab.kind === 'history')) return
      if (tab !== undefined && tab !== null && tab.kind === 'diff') {
        if (tab.diff !== null && tab.diff !== undefined && tab.diff.compare === true) {
          if (activePath !== null) void saveCompareTab(activePath)
          return
        }
        if (tab.diff === null || tab.diff === undefined || tab.diff.editable !== true) return
      }
      if (activePath !== null) void saveFileWithPipeline(activePath)
    },
    formatDocument: () => {
      const controller = G.__ideEditorController
      if (controller !== null && controller !== undefined && controller.scope === 'file' && typeof controller.format === 'function') {
        void controller.format()
        return
      }
      G.bus.emit('editor:command', 'editor.action.formatDocument')
    },
    clearTerminal: () => {
      if (ui.terminalOpen !== true) {
        patchUi({ terminalOpen: true })
        return
      }
      G.bus.emit('terminal:clear')
    },
    deleteLine: () => {
      G.bus.emit('editor:command', 'editor.action.deleteLines')
    },
    selectAllOccurrences: () => {
      if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') G.bus.emit('editor:command', 'editor.action.selectHighlights')
    },
    toggleTerminal: () => patchUi({ terminalOpen: ui.terminalOpen !== true }),
    toggleSidebar: () => patchUi({ sidebarOpen: ui.sidebarOpen === false }),
    closeTab: () => {
      if (activePath !== null) closeTabWithConfirm(activePath)
    },
    reopenClosedTab: () => { void reopenClosedTab() },
    panelExplorer: () => patchUi({ view: 'explorer', sidebarOpen: true }),
    panelSearch: () => {
      patchUi({ view: 'search', sidebarOpen: true })
      window.setTimeout(() => { G.bus.emit('search:focus') }, 0)
    },
    panelGit: () => {
      patchUi({ view: 'git', sidebarOpen: true })
      setGitRefreshToken((token) => token + 1)
    },
    panelSsh: () => {
      patchUi({ view: 'ssh', sidebarOpen: true })
      setSshRefreshToken((token) => token + 1)
    },
    panelProblems: () => patchUi({ view: 'problems', sidebarOpen: true }),
    /* F8 / ⇧F8：在全部已诊断文件里按「路径 → 行 → 列」排序，找当前光标之后 / 之前的一条。
       只跳转，不弹提示：没有问题时给一句 toast 比静默好排查。 */
    nextProblem: () => jumpProblem(1),
    prevProblem: () => jumpProblem(-1),
    newTerminal: () => {
      if (ui.terminalOpen !== true) {
        patchUi({ terminalOpen: true })
        return
      }
      G.bus.emit('terminal:new')
    },
    refresh: () => {
      setRefreshToken((token) => token + 1)
      setGitRefreshToken((token) => token + 1)
      setSshRefreshToken((token) => token + 1)
    },
    nextTab: () => {
      if (tabs.length < 2) return
      const index = tabs.findIndex((tab) => tab.path === activePath)
      const next = tabs[(index + 1 + tabs.length) % tabs.length]
      if (next !== undefined) activateTab(next.path)
    },
    prevTab: () => {
      if (tabs.length < 2) return
      const index = tabs.findIndex((tab) => tab.path === activePath)
      const next = tabs[(index - 1 + tabs.length) % tabs.length]
      if (next !== undefined) activateTab(next.path)
    },
    shortcuts: () => setShortcutsOpen((open) => open === false),
    commentLine: () => {
      // 主修饰键+/ 只切换行注释；不在编辑器内时不拦截其他界面行为。
      const editorFocused = editorFocusedRef.current || (typeof G.isEditorFocused === 'function' && G.isEditorFocused())
      if (editorFocused !== true) return
      try {
        const controller = G.__ideEditorController
        if (controller !== null && controller !== undefined && typeof controller.comment === 'function') {
          controller.comment()
          return
        }
      } catch {
        /* 退回 bus 通道 */
      }
      G.bus.emit('editor:command', 'editor.action.commentLine')
    },
    /* ── 第一/二梯队新增动作 ─────────────────────────────────────────── */
    quickOpen: () => { void openPickerFiles() },
    commands: () => openCommandPalette(),
    quickOutline: () => {
      if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') G.bus.emit('editor:command', 'editor.action.quickOutline')
    },
    workspaceSymbol: () => { void openWorkspaceSymbols() },
    navBack: () => { void navigateHistory(-1) },
    navForward: () => { void navigateHistory(1) },
    runTask: () => { void openTaskPicker() },
    rerunTask: () => { rerunTask() },
    languageStatus: () => {
      void openLspGuide()
    },
    insertSelectionRef: () => {
      if (sessionWorkspaceMismatch) {
        setBanner(t('ref.workspaceMismatch'))
        return
      }
      if (G.isVirtualEditorPath(activePath)) {
        setBanner(t('ref.virtualTab'))
        return
      }
      const controller = G.__ideEditorController
      const range = controller !== null && controller !== undefined && typeof controller.selectionRef === 'function'
        ? controller.selectionRef()
        : null
      if (range === null || range === undefined || activePath === null) {
        setBanner(t('ref.noSelection'))
        return
      }
      const start = Math.min(range.startLine, range.endLine)
      const end = Math.max(range.startLine, range.endLine)
      const suffix = start === end ? ` L${start}` : ` L${start}-${end}`
      const reference = `${G.mentionOfPath(activePath)}${suffix} `
      const payload = G.selectionContextText(reference, range.text)
      const inserted = G.insertIntoComposer(payload)
      /* 输入框不在场（例如会话面板被收起）时退回剪贴板，别让快捷键看起来没反应 */
      if (inserted !== true) {
        try {
          if (navigator.clipboard === undefined || typeof navigator.clipboard.writeText !== 'function') {
            setBanner(t('ref.copyFailed'))
            return
          }
          navigator.clipboard.writeText(payload).then(
            () => { setBanner(t('ref.copied')); clearBannerAfter(t('ref.copied')) },
            () => { setBanner(t('ref.copyFailed')); clearBannerAfter(t('ref.copyFailed')) },
          )
          return
        } catch {
          setBanner(t('ref.copyFailed'))
          return
        }
      }
      setBanner(t('ref.inserted'))
      clearBannerAfter(t('ref.inserted'))
      if (typeof G.focusComposer === 'function') G.focusComposer()
    },
  }), [activePath, tabs, ui.terminalOpen, ui.sidebarOpen, saveFileWithPipeline, saveCompareTab, patchUi, closeTabWithConfirm, reopenClosedTab, jumpProblem, openPickerFiles, openCommandPalette, openTaskPicker, openWorkspaceSymbols, rerunTask, languagePresentation, openLspGuide, project, t, activateTab, navigateHistory, sessionWorkspaceMismatch, clearBannerAfter])

  /** 选择器选中后的分派：文件 → 打开；命令 → 跑对应 handler；任务 → 丢进终端。 */
  const onPickerPick = useCallback((item) => {
    const kind = picker === null ? '' : picker.kind
    cancelSymbolSearch()
    setPicker(null)
    if (item === null || item === undefined) return
    if (kind === 'files') {
      void openFileAt(item.id, 1, 1)
      return
    }
    if (kind === 'commands') {
      const handler = ideShortcutHandlers[item.id]
      if (typeof handler === 'function') handler()
      return
    }
    if (kind === 'symbols') {
      void openFileAt(item.path, item.line, item.column)
      return
    }
    if (kind === 'tasks') {
      if (item.key === '__retry__' || item.id === '__retry__') void openTaskPicker()
      else if (item.key === '__rerun__' || item.id === '__rerun__') rerunTask()
      else runTerminalTask(item)
    }
  }, [picker, openFileAt, ideShortcutHandlers, rerunTask, runTerminalTask, openTaskPicker, cancelSymbolSearch])
  G.useIdeShortcuts(ideShortcutHandlers)

  /* 原生快捷键服务派发到当前 App 的动作表（IDE 模式内有效）。 */
  useEffect(() => {
    const dispatch = (action) => {
      if (G.ideShortcutsBlocked(action) === true) return
      const handler = ideShortcutHandlers[action]
      if (typeof handler !== 'function') return
      handler()
      try {
        if (window.__ideIdeFiredLogs === undefined) window.__ideIdeFiredLogs = 30
        if (window.__ideIdeFiredLogs > 0) {
          window.__ideIdeFiredLogs -= 1
          void G.api('dev.log', { message: `ide-shortcut-fired ${action}` }).catch(() => {})
        }
      } catch {
        /* ignore */
      }
    }
    G.__ideShortcutDispatch = dispatch
    window.__ideIdeShortcutDispatch = dispatch
    return () => {
      if (G.__ideShortcutDispatch === dispatch) G.__ideShortcutDispatch = null
      if (window.__ideIdeShortcutDispatch === dispatch) window.__ideIdeShortcutDispatch = null
    }
  }, [ideShortcutHandlers])

  /* 更上层弹窗（快捷键说明 / AI 轮次 / LSP 指南）：Esc 只关最上面一层。
     监听器常驻在 App 挂载时注册，捕获阶段早于后来挂载的 G.Modal 内层监听，
     stopImmediatePropagation 阻止同一次 Esc 连带关闭下层弹窗。 */
  useEffect(() => {
    const onKey = (event) => {
      if (event.key !== 'Escape') return
      const open = shellOverlayStateRef.current
      let closeLayer = null
      if (open.lspGuide !== null) closeLayer = () => setLspGuide(null)
      else if (open.aiTurnsOpen === true) closeLayer = () => setAiTurnsOpen(false)
      else if (open.shortcutsOpen === true) closeLayer = () => setShortcutsOpen(false)
      if (closeLayer === null) return
      event.preventDefault()
      event.stopPropagation()
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
      closeLayer()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  /* 快捷键弹窗焦点：打开时移入弹窗并循环 Tab，关闭时还给原来的控件。 */
  useEffect(() => {
    if (shortcutsOpen !== true) return undefined
    const dialog = shortcutsDialogRef.current
    const previous = document.activeElement
    shortcutsReturnFocusRef.current = previous
    const timer = window.setTimeout(() => {
      const nodes = G.modalFocusableElements(dialog)
      if (nodes.length > 0 && typeof nodes[0].focus === 'function') nodes[0].focus()
    }, 0)
    const onKey = (event) => { G.trapModalTab(dialog, event) }
    if (dialog !== null && typeof dialog.addEventListener === 'function') dialog.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(timer)
      if (dialog !== null && typeof dialog.removeEventListener === 'function') dialog.removeEventListener('keydown', onKey)
      const restore = shortcutsReturnFocusRef.current
      shortcutsReturnFocusRef.current = null
      if (restore !== null && restore !== undefined && typeof restore.focus === 'function'
        && (typeof document.contains !== 'function' || document.contains(restore))) {
        restore.focus()
      }
    }
  }, [shortcutsOpen])

  G.useModalFocus(modal !== null, modalHostRef, { selector: '.ide-modal' })
  G.useModalFocus(workspaceDialog !== null, workspaceDialogRef)
  G.useModalFocus(sessionsOpen === true, sessionsDialogRef)
  G.useModalFocus(aiTurnsOpen === true, aiTurnsDialogRef)
  G.useModalFocus(branchMenu !== null, branchDialogRef)
  G.useModalFocus(lspGuide !== null, lspGuideRef, { selector: '.ide-lsp-guide' })

  useEffect(() => {
    if (tabMenu === null) return undefined
    const close = () => setTabMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [tabMenu])
  G.useExplorerMenuFocus(tabMenu, tabMenuRef, null, () => setTabMenu(null))

  useEffect(() => {
    const raw = G.insertIntoComposer
    if (typeof raw !== 'function') return undefined
    const guarded = (text) => {
      if (sessionWorkspaceMismatchRef.current === true) {
        setBanner(t('ref.workspaceMismatch'))
        return false
      }
      return raw(text)
    }
    G.insertIntoComposer = guarded
    return () => {
      if (G.insertIntoComposer === guarded) G.insertIntoComposer = raw
    }
  }, [t])

  const insertComposerContext = useCallback((text) => {
    if (sessionWorkspaceMismatch) {
      setBanner(t('ref.workspaceMismatch'))
      return
    }
    const inserted = typeof G.insertIntoComposer === 'function' ? G.insertIntoComposer(text) : false
    if (inserted !== true) {
      G.refToast(t('context.insertFailed'), 'err')
      return
    }
    if (typeof G.focusComposer === 'function') G.focusComposer()
    G.refToast(t('context.inserted'), 'ok')
  }, [t, sessionWorkspaceMismatch])

  /* 停靠会话快捷提问：只把「当前文件引用 + 选区 + 提问模板」注入输入框，不自动发送。 */
  const insertQuickPrompt = useCallback((prompt) => {
    const activePath = activeFileForChat?.path ?? null
    if (activePath === null) {
      insertComposerContext(prompt)
      return
    }
    const reference = `${G.mentionOfPath(activePath)} `
    const text = selectionForChat?.text ? G.selectionContextText(reference, selectionForChat.text) : reference
    insertComposerContext(`${text}${prompt}`)
  }, [activeFileForChat, selectionForChat, insertComposerContext])

  /* ── 渲染 ─────────────────────────────────────────────────────────── */
  const shortcutKeyOf = (action) => {
    const entry = Array.isArray(G.SHORTCUTS) ? G.SHORTCUTS.find((item) => item.action === action) : null
    return entry === undefined || entry === null ? '' : G.shortcutKeyText(entry)
  }
  /** 活动栏按钮的悬浮提示：名称 + 绑定键位 + 徽章数量。键位读 G.SHORTCUTS，与快捷键清单同源，不会漂移。 */
  const activityTip = (item) => {
    const key = item.action === undefined ? '' : shortcutKeyOf(item.action)
    const label = key === '' ? item.label : `${item.label} ${key}`
    if (typeof item.badge !== 'number' || item.badge <= 0) return label
    return `${label} · ${t(item.badgeKey ?? 'activity.badgeChanges', { n: item.badge })}`
  }
  const activityItems = [
    { id: 'explorer', icon: 'files', action: 'panelExplorer', label: t('activity.explorer'), onClick: () => patchUi({ view: 'explorer', sidebarOpen: true }) },
    { id: 'search', icon: 'search', action: 'panelSearch', label: t('activity.search'), onClick: () => { patchUi({ view: 'search', sidebarOpen: true }); G.bus.emit('search:focus') } },
    { id: 'git', icon: 'git', action: 'panelGit', label: t('activity.git'), badge: gitStatus?.changes?.length ?? 0, badgeKey: 'activity.badgeChanges', onClick: () => { patchUi({ view: 'git', sidebarOpen: true }); setGitRefreshToken((token) => token + 1) } },
    { id: 'aiTurns', icon: 'sparkles', label: t('ai.turnsTitle'), onClick: () => { setAiTurnsOpen(true); setGitRefreshToken((token) => token + 1) } },
    { id: 'ssh', icon: 'server', action: 'panelSsh', label: t('activity.ssh'), onClick: () => { patchUi({ view: 'ssh', sidebarOpen: true }); setSshRefreshToken((token) => token + 1) } },
    {
      id: 'problems',
      icon: 'warn',
      action: 'panelProblems',
      label: t('activity.problems'),
      badge: Object.values(problems ?? {}).reduce((sum, entry) => sum + (Number(entry?.errors) || 0), 0),
      badgeKey: 'activity.badgeProblems',
      onClick: () => patchUi({ view: 'problems', sidebarOpen: true }),
    },
    { id: 'terminal', icon: 'terminal', action: 'toggleTerminal', label: t('activity.terminal'), active: ui.terminalOpen, onClick: () => patchUi({ terminalOpen: !ui.terminalOpen }) },
  ]

  const leftPanel = h(
    'div',
    { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } },
    h('div', { key: 'explorer', style: { display: ui.view === 'explorer' ? 'flex' : 'none', flex: '1 1 auto', minHeight: 0, flexDirection: 'column' } },
      h(G.Explorer, {
        root: project?.root ?? null,
        activePath,
        refreshToken,
        gitStatuses,
        onOpenFile: (path, options) => void openFile(path, options),
        onChanged: () => {
          setRefreshToken((token) => token + 1)
          setGitRefreshToken((token) => token + 1)
          void refreshGit()
        },
        onCompareFiles: (left, right) => void compareFiles(left, right),
        onNewFile: (dir) => setModal({ type: 'newFile', dir: dir ?? '' }),
        onNewFolder: (dir) => setModal({ type: 'newFolder', dir: dir ?? '' }),
        onRename: (path) => setModal({ type: 'rename', path }),
        onDelete: (path) => void deleteEntry(path),
        onMoved: moveOpenPaths,
      })),
    h('div', { key: 'search', style: { display: ui.view === 'search' ? 'flex' : 'none', flex: '1 1 auto', minHeight: 0, flexDirection: 'column' } },
      h(G.SearchPanel, {
        root: project?.root ?? null,
        active: ui.view === 'search',
        onOpenFile: (path, line, column) => void openFileAt(path, line, column),
        onBeforeReplace: beforeSearchReplace,
        onFilesChanged: onSearchFilesChanged,
      })),
    h('div', { key: 'git', style: { display: ui.view === 'git' ? 'flex' : 'none', flex: '1 1 auto', minHeight: 0, flexDirection: 'column' } },
      h(G.GitPanel, {
        root: project?.root ?? null,
        active: ui.sidebarOpen === true && ui.view === 'git',
        refreshToken: gitRefreshToken,
        onStatus: setGitStatus,
        onOpenFile: (path) => void openFile(path),
        onOpenDiff: (change) => void openDiffForChange(change),
        onOpenTurnDiff: (turn, item) => void openAiTurnDiff(turn, item),
        onOpenBranches: (event, repo) => openBranchMenu(event, repo),
        onOpenGraph: (repo) => openGitGraph(repo),
        onChanged: () => { setRefreshToken((token) => token + 1) },
      })),
    h('div', { key: 'ssh', style: { display: ui.view === 'ssh' ? 'flex' : 'none', flex: '1 1 auto', minHeight: 0, flexDirection: 'column' } },
      h(G.SshPanel, { refreshToken: sshRefreshToken, onConnect: connectSsh })),
    h('div', { key: 'problems', style: { display: ui.view === 'problems' ? 'flex' : 'none', flex: '1 1 auto', minHeight: 0, flexDirection: 'column' } },
      h(G.ProblemsPanel, {
        activePath,
        onOpenFile: (path, line, column) => void openFileAt(path, line, column),
        onFixAll: () => G.bus.emit('editor:command', 'ide.eslintFix'),
        onReference: insertComposerContext,
      })),
  )

  const shortcutText = (action) => {
    const entry = (G.SHORTCUTS ?? []).find((item) => item.action === action)
    return entry === undefined ? '' : G.shortcutKeyText(entry)
  }
  const navButtons =
    tabs.length === 0
      ? null
      : h(
          'div',
          { className: 'ide-nav-btns' },
          h(
            G.IconButton,
            {
              className: 'ide-nav-btn',
              title: `${t('nav.back')}${shortcutText('navBack') === '' ? '' : ` (${shortcutText('navBack')})`}`,
              disabled: navAvailability.back !== true,
              onClick: () => { void navigateHistory(-1) },
            },
            h(G.Icon, { name: 'arrow-left', size: 14 }),
          ),
          h(
            G.IconButton,
            {
              className: 'ide-nav-btn',
              title: `${t('nav.forward')}${shortcutText('navForward') === '' ? '' : ` (${shortcutText('navForward')})`}`,
              disabled: navAvailability.forward !== true,
              onClick: () => { void navigateHistory(1) },
            },
            h(G.Icon, { name: 'arrow-right', size: 14 }),
          ),
        )

  const editorTabs =
    tabs.length === 0
      ? null
      : h(
          'div',
          { className: 'ide-tabs', role: 'tablist' },
          navButtons,
          ...tabs.map((tab) =>
            h(
              'div',
              {
                key: tab.path,
                className: 'ide-tab',
                'data-active': activePath === tab.path ? '' : undefined,
                role: 'tab',
                'aria-controls': 'ide-editor-host',
                tabIndex: 0,
                'aria-selected': activePath === tab.path ? 'true' : 'false',
                title: tab.title !== undefined && tab.title !== null ? tab.title : tab.path,
                'data-preview': tab.preview === true ? '' : undefined,
                onClick: () => handleSelectTab(tab.path),
                onKeyDown: (event) => {
                  if (event.target !== event.currentTarget) return
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  handleSelectTab(tab.path)
                },
                onDoubleClick: () => pinTab(tab.path),
                onContextMenu: (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setTabMenu({ x: event.clientX, y: event.clientY, path: tab.path })
                },
                onAuxClick: (event) => { if (event.button === 1) closeTabWithConfirm(tab.path) },
              },
              h(G.Icon, { name: 'file', size: 13 }),
              h('span', { className: 'ide-tab-name' }, tab.title !== undefined && tab.title !== null ? tab.title : G.basename(tab.path)),
              problems[tab.path] !== undefined
                ? h('span', { className: 'ide-tab-problem', 'data-level': problems[tab.path].errors > 0 ? undefined : 'warning' })
                : null,
              tab.dirty === true ? h('span', { className: 'ide-tab-dot', title: t('status.dirty') }) : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'ide-tab-close',
                  title: t('editor.close'),
                  onClick: (event) => { event.stopPropagation(); closeTabWithConfirm(tab.path) },
                },
                h(G.Icon, { name: 'close', size: 11 }),
              ),
            ),
          ),
        )

  const breadcrumb =
    activeTab === null
      ? null
      : h(
          'div',
          { className: 'ide-breadcrumb' },
          ...String(activeTab.path).split('/').map((part, index) =>
            h('span', { key: `${part}:${index}`, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
              index > 0 ? h(G.Icon, { name: 'chevron-right', size: 10 }) : null,
              index === String(activeTab.path).split('/').length - 1 ? h('b', null, part) : part,
            ),
          ),
        )

  const welcome =
    project === null
      ? h(
          'div',
          { className: 'ide-empty' },
          h(G.Seal, { size: 64 }),
          h('div', { className: 'ide-empty-title' }, t('app.noProject')),
          /* 不再放「选择工作区 / 新建工作区」按钮：顶部已有同一套入口，避免两套逻辑 */
          h('div', { className: 'ide-empty-hint' }, t('app.noProjectHintTop')),
          bootError !== '' ? h('div', { className: 'ide-error-banner', style: { margin: 0 } }, bootError) : null,
        )
      : null

  /** 首次引导「选中代码发给 AI」卡片：没有文件/选区就说明下一步，不偷偷失败。 */
  const onboardingAi = () => {
    const key = shortcutKeyOf('insertSelectionRef')
    if (sessionWorkspaceMismatch) {
      setBanner(t('ref.workspaceMismatch'))
      return
    }
    if (typeof activePath !== 'string' || activePath === '') {
      setBanner(t('onboarding.aiNeedFile', { key }))
      void openPickerFiles()
      return
    }
    if (G.isVirtualEditorPath(activePath)) {
      setBanner(t('ref.virtualTab'))
      return
    }
    const controller = G.__ideEditorController
    const range = controller !== null && controller !== undefined && typeof controller.selectionRef === 'function' ? controller.selectionRef() : null
    if (range === null || range === undefined) {
      setBanner(t('onboarding.aiNeedSelection', { key }))
      return
    }
    const start = Math.min(range.startLine, range.endLine)
    const end = Math.max(range.startLine, range.endLine)
    const suffix = start === end ? ` L${start}` : ` L${start}-${end}`
    if (G.insertIntoComposer(G.selectionContextText(`${G.mentionOfPath(activePath)}${suffix} `, range.text)) !== true) {
      setBanner(t('context.insertFailed'))
      return
    }
    if (typeof G.focusComposer === 'function') G.focusComposer()
    setBanner(t('ref.inserted'))
    clearBannerAfter(t('ref.inserted'))
  }

  const scheduleSessionSave = useCallback(() => {
    if (sessionSaveTimerRef.current !== null) window.clearTimeout(sessionSaveTimerRef.current)
    sessionSaveTimerRef.current = window.setTimeout(() => {
      sessionSaveTimerRef.current = null
      const root = G.projectRoot
      if (typeof root !== 'string' || root === '') return
      if (restoringRootRef.current === root) return
      writeJson(ideWorkspaceSessionKey(root), buildWorkspaceSession(tabsRef.current, activePathRef.current, G.cursorStore?.get?.() ?? null))
    }, 400)
  }, [])
  const flushWorkspaceSession = useCallback(() => {
    if (sessionSaveTimerRef.current !== null) {
      window.clearTimeout(sessionSaveTimerRef.current)
      sessionSaveTimerRef.current = null
    }
    const root = G.projectRoot
    if (typeof root !== 'string' || root === '') return
    if (restoringRootRef.current === root) return
    writeJson(ideWorkspaceSessionKey(root), buildWorkspaceSession(tabsRef.current, activePathRef.current, G.cursorStore?.get?.() ?? null))
  }, [])
  useEffect(() => {
    window.addEventListener('pagehide', flushWorkspaceSession)
    window.addEventListener('beforeunload', flushWorkspaceSession)
    return () => {
      window.removeEventListener('pagehide', flushWorkspaceSession)
      window.removeEventListener('beforeunload', flushWorkspaceSession)
      flushWorkspaceSession()
    }
  }, [flushWorkspaceSession])

  const handleEditorCursor = useCallback((value) => {
    if (value === null || value === undefined) return
    /* 状态栏订阅 cursorStore，不再触发 App 根组件渲染 */
    G.cursorStore.set(value)
    scheduleSessionSave()
    const selectedText = typeof value.selectedText === 'string' ? value.selectedText : ''
    if (selectedText === '') {
      if (selectionTimerRef.current !== null) { window.clearTimeout(selectionTimerRef.current); selectionTimerRef.current = null }
      pendingSelectionRef.current = null
      setSelection((current) => (current === null ? current : null))
      return
    }
    pendingSelectionRef.current = { text: selectedText, path: value.path, line: value.line, column: value.column }
    if (selectionTimerRef.current !== null) return
    selectionTimerRef.current = window.setTimeout(() => {
      selectionTimerRef.current = null
      const latest = pendingSelectionRef.current
      if (latest === null) return
      setSelection((current) => {
        if (current !== null && current.text === latest.text && current.path === latest.path &&
            current.line === latest.line && current.column === latest.column) return current
        return latest
      })
    }, 180)
  }, [scheduleSessionSave])
  const handleEditorSave = useCallback((path) => { void saveFileWithPipeline(path) }, [saveFileWithPipeline])
  const handleSelectTab = useCallback((path) => {
    activateTab(path)
  }, [activateTab])
  useEffect(() => () => {
    if (flushTimerRef.current !== null) { window.clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
    if (selectionTimerRef.current !== null) { window.clearTimeout(selectionTimerRef.current); selectionTimerRef.current = null }
    flushDraftBackupsRef.current?.()
  }, [])

  const uiTheme = theme
  const managedWorktrees = worktreeState.items.filter((entry) => entry !== null && typeof entry === 'object' && entry.managed === true)
  const statusBranch = project?.isGit === true && gitStatus?.branch ? gitStatus.branch : null
  /* 状态栏行号：整文件渲染期高频计算，只数 \n，避免 split 生成整份行数组 */
  const lineCount = useMemo(() => {
    if (activeTab === null || activeTab.kind === 'graph' || activeTab.kind === 'history') return 0
    const content = String(activeTab.content ?? '')
    let count = 1
    for (let i = 0; i < content.length; i += 1) if (content.charCodeAt(i) === 10) count += 1
    return count
  }, [activeTab?.content, activeTab?.kind])
  const languageHint = languagePresentation(languageStatus)

  return h(
    'div',
    {
      className: 'ide-root',
      'data-backdrop': backdropActive ? 'on' : undefined,
      style: { '--ide-dock-width': ui.chatOpen ? `var(--ide-w-chat, ${Math.round(chatWidth)}px)` : '0px' },
    },
    backdropActive ? h(G.SkinBackdrop, { meta: skinBackdrop, enabled: true, strength: backdropStrength }) : null,
    h(
      'div',
      { className: 'ide-shell' },
    /* 标题栏 */
    h(
      'div',
      { className: 'ide-titlebar' },
      h(
        'div',
        { className: 'ide-brand' },
        h(G.Seal, { size: 24, className: 'ide-brand-logo' }),
        h('span', { className: 'ide-brand-name' }, t('app.title')),
        h('span', { className: 'ide-brand-sub' }, t('app.subtitle')),
        h('span', { className: 'ide-build-tag', title: G.t('app.buildTagTitle') }, G.BUILD !== undefined ? G.BUILD : ''),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'ide-project',
          title: project !== null ? `${project.root} · ${t('app.switchWorkspace')}` : t('app.switchWorkspace'),
          onClick: () => void openWorkspaceDialog(),
        },
        h(G.Icon, { name: 'folder-open', size: 13 }),
        h('span', { className: 'ide-project-name' }, project !== null ? project.name : t('app.noWorkspace')),
        project !== null && project.isGit === true ? h(G.Icon, { name: 'branch', size: 12 }) : null,
        h(G.Icon, { name: 'chevron-down', size: 11 }),
      ),
      h('div', { className: 'ide-titlebar-spacer' }),
      h(
        'div',
        { className: 'ide-titlebar-actions' },
        h(G.Button, { icon: 'plus', title: t('app.newWorkspace'), disabled: workspaceBusy, onClick: () => void createWorkspace() }, t('app.newWorkspace')),
        skinBackdrop.available === true && backdropActive
          ? h(G.BackdropStrengthSlider, {
              value: backdropStrength === null || backdropStrength === undefined ? Math.round((skinBackdrop.portraitOpacity ?? 1) * 100) : backdropStrength,
              onChange: (value) => {
                setBackdropStrength(value)
                G.backdropStrengthPref.set(value)
              },
              onReset: () => {
                setBackdropStrength(null)
                G.backdropStrengthPref.set(null)
              },
            })
          : null,
        skinBackdrop.available === true
          ? h(G.IconButton, {
              title: backdropActive ? t('app.backdropOff') : t('app.backdropOn'),
              'data-active': backdropActive ? '' : undefined,
              onClick: () => setBackdropOn((value) => {
                const next = !value
                G.backdropPref.set(next)
                return next
              }),
            }, h(G.Icon, { name: 'image', size: 16 }))
          : null,
        h(G.IconButton, { title: t('app.refresh'), onClick: () => { setRefreshToken((token) => token + 1); setGitRefreshToken((token) => token + 1); setSshRefreshToken((token) => token + 1) } }, h(G.Icon, { name: 'refresh', size: 15 })),
        h(G.IconButton, {
          title: ui.chatOpen ? t('activity.collapseChat') : t('activity.expandChat'),
          'data-active': ui.chatOpen ? '' : undefined,
          onClick: () => patchUi({ chatOpen: !ui.chatOpen }),
        }, h(G.Icon, { name: 'panel-right', size: 16 })),
        h(G.Button, { icon: 'arrow-left', title: t('app.exitHint'), onClick: exitMode }, t('app.exit')),
      ),
    ),
    /* 主体 */
    h(
      'div',
      { className: 'ide-body' },
      h(
        'div',
        { className: 'ide-activity' },
        ...activityItems.map((item) =>
          h(
            'button',
            {
              key: item.id,
              type: 'button',
              className: 'ide-activity-btn',
              'data-active': (item.active ?? (ui.view === item.id && item.id !== 'terminal' && item.id !== 'chat')) ? '' : undefined,
              title: activityTip(item),
              'aria-label': item.label,
              onClick: item.onClick,
              style: { position: 'relative' },
            },
            h(G.Icon, { name: item.icon, size: 19 }),
            item.badge > 0 ? h('span', { className: 'ide-badge', style: { position: 'absolute', top: 2, right: 2, fontSize: 9, minWidth: 14, height: 14 } }, String(item.badge)) : null,
          ),
        ),
        h('div', { className: 'ide-activity-fill' }),
      ),
      /* 左面板（⌘B 可收起） */
      ui.sidebarOpen === false
        ? null
        : h(
            'div',
            { className: 'ide-sidepanel', style: { width: `var(--ide-w-explorer, ${explorerWidth}px)` } },
            h('div', { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } }, leftPanel),
          ),
      ui.sidebarOpen === false ? null : h('div', { className: 'ide-splitter', onMouseDown: explorerDrag, title: '' }),
      /* 主列：编辑器 + 终端 */
      h(
        'div',
        { className: 'ide-main' },
        h(
          'div',
          { className: 'ide-main-row' },
          h(
            'div',
            { className: 'ide-editor-area' },
            banner !== ''
              ? h(
                  'div',
                  { className: 'ide-error-banner', role: 'alert', 'aria-live': 'assertive' },
                  h(G.Icon, { name: 'warn', size: 13 }),
                  h('span', { style: { flex: '1 1 auto' } }, banner),
                  bannerAction !== null && bannerAction !== undefined && bannerAction.next !== undefined
                    ? h(G.Button, {
                        title: bannerAction.next.title,
                        style: { flex: '0 0 auto' },
                        /* 跳下一条不清 banner：错误文字还在，只是换成另一条 */
                        onClick: () => bannerAction.next.run(),
                      }, bannerAction.next.label)
                    : null,
                  bannerAction !== null && bannerAction !== undefined
                    ? h(G.Button, {
                        title: bannerAction.title,
                        style: { flex: '0 0 auto' },
                        onClick: () => {
                          const action = bannerAction
                          setBannerAction(null)
                          setBanner('')
                          action.run()
                        },
                      }, bannerAction.label)
                    : null,
                  h(G.IconButton, { title: t('common.close'), onClick: () => { setBanner(''); setBannerAction(null) } }, h(G.Icon, { name: 'close', size: 12 })),
                )
              : null,
            hostStale ? h('div', { className: 'ide-error-banner', role: 'status', 'aria-live': 'polite', style: { borderColor: 'var(--dsw-alias-state-warn-primary)', color: 'var(--dsw-alias-state-warn-primary)', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent)' } }, h(G.Icon, { name: 'warn', size: 13 }), h('span', { style: { flex: '1 1 auto' } }, t('app.hostStale')), h(G.IconButton, { title: t('common.close'), onClick: () => setHostStale(false) }, h(G.Icon, { name: 'close', size: 12 }))) : null,
            welcome ?? h(
              React.Fragment,
              null,
              editorTabs,
              breadcrumb,
              h(
                'div',
                { className: 'ide-editor-host', id: 'ide-editor-host' },
                activeTab === null
                  ? (onboardingDismissed
                      ? h(G.Empty, { icon: 'seal', title: t('editor.noFile'), hint: t('editor.noFileHint') })
                      : h(
                          'div',
                          { style: { height: '100%', overflow: 'auto', display: 'flex', flexDirection: 'column' } },
                          h(G.Empty, { className: 'ide-empty-with-guide', icon: 'seal', title: t('editor.noFile'), hint: t('editor.noFileHint') }),
                          h(G.FirstRunGuide, {
                            onOpenFile: () => { void openPickerFiles() },
                            onAi: onboardingAi,
                            onShortcuts: () => { setShortcutsTab('keys'); setShortcutsOpen(true) },
                            onDismiss: () => {
                              if (typeof G.onboarding?.dismiss === 'function') G.onboarding.dismiss()
                              setOnboardingDismissed(true)
                            },
                          }),
                        ))
                  : activeTab.kind === 'graph'
                    ? h(G.GitGraphView, {
                        root: project?.root ?? null,
                        repo: activeTab.gitRepo ?? null,
                        refreshToken: gitRefreshToken,
                        onRefresh: () => setGitRefreshToken((token) => token + 1),
                        onOpenCommitFile: (commit, file) => void openCommitFile(commit, file, { path: activeTab.gitRepo, rel: activeTab.gitRepoRel }),
                      })
                  : activeTab.kind === 'history'
                    ? h(G.LineHistoryView, {
                        root: project?.root ?? null,
                        path: activeTab.historyPath ?? '',
                        start: activeTab.historyStart ?? 1,
                        end: activeTab.historyEnd ?? 1,
                        onOpenCommitFile: (commit, file, repo) => void openCommitFile(commit, file, repo === null || repo === undefined ? undefined : { path: repo, rel: '' }),
                      })
                  : h(G.EditorPane, {
                      tabs,
                      activePath,
                      theme: uiTheme,
                      palette: solidPalette,
                      root: project?.root ?? '',
                      onSelectTab: handleSelectTab,
                      onCloseTab: closeTabWithConfirm,
                      onChange: changeFile,
                      onLazyChange: markEditorDirty,
                      onSave: handleEditorSave,
                      onDiffChange: changeDiffSide,
                      onDiffMerge: saveMergeTab,
                      onDiffRevert: revertDiffFile,
                      onDiffStage: stageDiffFile,
                      onDiffStageHunk: stageDiffHunk,
                      onDiffDiscardHunk: discardDiffHunk,
                      onDiffRevertTurnHunk: revertTurnHunk,
                      backdropMode: backdropActive,
                      onCursor: handleEditorCursor,
                    }),
              ),
            ),
          ),
        ),
        ui.terminalOpen
          ? h(
              React.Fragment,
              null,
              h('div', { className: 'ide-hsplitter', onMouseDown: terminalDrag }),
              h(G.TerminalPane, {
                root: project?.root ?? null,
                visible: true,
                height: terminalHeight,
                theme: uiTheme,
                palette: solidPalette,
                onContext: insertComposerContext,
                onToggleHeight: () => patchUi({ terminalOpen: false }),
              }),
            )
          : null,
      ),
      /* 右侧 AI 对话 */
      ui.chatOpen
        ? h(
            React.Fragment,
            null,
            h('div', { className: 'ide-splitter', onMouseDown: chatDrag }),
            h(
              'div',
              { className: 'ide-chatpane', style: { width: `var(--ide-w-chat, ${chatWidth}px)` } },
              h(G.ChatDock, {
                project,
                activeFile: activeFileForChat,
                selection: selectionForChat,
                theme: uiTheme,
                width: chatWidth,
                active: true,
                paused: sessionsOpen,
                backdrop: backdropActive,
                theme: uiTheme,
                sessionTitle,
                sessionCwd,
                workspaceMismatch: sessionWorkspaceMismatch,
                onSwitchSessionToProject: () => { void switchSessionToProject() },
                onOpenSessions: () => setSessionsOpen(true),
                onNewSession: startNewSession,
                onInsertCode: insertCode,
                onQuickPrompt: insertQuickPrompt,
              }),
            ),
          )
        : null,
    ),
    /* 状态栏 */
    h(
      'div',
      { className: 'ide-statusbar' },
      h(G.Icon, { name: 'code', size: 12 }),
      h('span', { className: 'ide-status-item' }, project?.name ?? t('app.noProject')),
      statusBranch !== null
        ? h(
            'button',
            {
              type: 'button',
              className: 'ide-status-item',
              title: t('git.branchSwitchHint'),
              style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 4px' },
              onClick: (event) => openBranchMenu(event),
            },
            h(G.Icon, { name: 'branch', size: 12 }),
            statusBranch,
            gitStatus?.ahead > 0 ? ` ↑${gitStatus.ahead}` : '',
            gitStatus?.behind > 0 ? ` ↓${gitStatus.behind}` : '',
            gitStatus?.changes?.length > 0 ? ` · ${gitStatus.changes.length}` : '',
          )
        : h('span', { className: 'ide-status-item' }, t('status.noGit')),
      h('div', { className: 'ide-status-fill' }),
      activeTab !== null ? h('span', { className: 'ide-status-item' }, activeTab.title !== undefined && activeTab.title !== null ? activeTab.title : G.shortPath(activeTab.path, 56)) : null,
      activeTab !== null && problems[activeTab.path] !== undefined
        ? h('button', {
            type: 'button',
            className: 'ide-status-item',
            title: t('status.problemsHint', { key: shortcutKeyOf('panelProblems') }),
            'aria-label': t('status.problemsHint', { key: shortcutKeyOf('panelProblems') }),
            style: { border: 0, background: 'transparent', color: problems[activeTab.path].errors > 0 ? '#f85149' : '#e5c07b', cursor: 'pointer', font: 'inherit', padding: '0 4px' },
            onClick: () => patchUi({ view: 'problems', sidebarOpen: true }),
          }, `${problems[activeTab.path].errors} ✕ ${problems[activeTab.path].warnings} ⚠`)
        : null,
      languageHint !== null
        ? h('button', {
            type: 'button',
            className: 'ide-status-item',
            title: languageHint.detail,
            style: { border: 0, background: 'transparent', color: languageHint.tone === 'warn' ? '#e5c07b' : 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 4px', opacity: languageHint.tone === 'warn' ? 1 : 0.85 },
            onClick: () => { void openLspGuide(languageHint.language) },
          }, languageHint.text)
        : null,
      h('button', {
        type: 'button',
        className: 'ide-status-item',
        title: t('ai.turnsTitle'),
        style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 4px', opacity: 0.85 },
        onClick: () => { setAiTurnsOpen(true); setGitRefreshToken((token) => token + 1) },
      }, t('ai.turnsTitle')),
      /* 保存流水线开关：点一下切「整理 / 自检」，两个都关就退回原来的纯写盘 */
      typeof G.savePipeline?.read === 'function'
        ? h('span', { className: 'ide-status-item', title: t('editor.pipelineLabel') }, G.Icon ? h(G.Icon, { name: 'sparkles', size: 11 }) : null,
            h('button', {
              type: 'button',
              className: 'ide-status-item',
              'data-on': pipelinePrefs.format === true ? '' : undefined,
              style: { border: 0, background: 'transparent', color: pipelinePrefs.format === true ? 'var(--ide-accent)' : 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 3px', opacity: pipelinePrefs.format === true ? 1 : 0.5 },
              title: `${t('editor.pipelineStatFormat')}：${t('editor.pipelineLabel')}`,
              onClick: () => {
                const next = { ...pipelinePrefs, format: pipelinePrefs.format !== true }
                G.savePipeline.write(next)
                setPipelinePrefs(next)
              },
            }, t('editor.pipelineStatFormat')),
            h('button', {
              type: 'button',
              className: 'ide-status-item',
              'data-on': pipelinePrefs.lint === true ? '' : undefined,
              style: { border: 0, background: 'transparent', color: pipelinePrefs.lint === true ? 'var(--ide-accent)' : 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 3px', opacity: pipelinePrefs.lint === true ? 1 : 0.5 },
              title: `${t('editor.pipelineStatLint')}：${t('editor.pipelineLabel')}`,
              onClick: () => {
                const next = { ...pipelinePrefs, lint: pipelinePrefs.lint !== true }
                G.savePipeline.write(next)
                setPipelinePrefs(next)
              },
            }, t('editor.pipelineStatLint')),
            h('button', {
              type: 'button',
              className: 'ide-status-item',
              'data-on': pipelinePrefs.auto === true ? '' : undefined,
              style: { border: 0, background: 'transparent', color: pipelinePrefs.auto === true ? 'var(--ide-accent)' : 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 3px', opacity: pipelinePrefs.auto === true ? 1 : 0.5 },
              title: t('editor.autoPipeline'),
              onClick: () => {
                const next = { ...pipelinePrefs, auto: pipelinePrefs.auto !== true }
                G.savePipeline.write(next)
                setPipelinePrefs(next)
              },
            }, t('editor.autoPipeline')),
            /* 阈值入口：以前只能手抠 localStorage，界面上完全看不出能配。
               放一个显示当前阈值的按钮，点了在弹窗里改。 */
            h('button', {
              type: 'button',
              className: 'ide-status-item',
              style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 3px', opacity: 0.6 },
              title: t('editor.pipelinePreviewHint', {
                lines: G.savePipeline.previewLines(),
                ratio: Math.round(G.savePipeline.previewRatio() * 100),
              }),
              onClick: () => {
                setModal({
                  type: 'pipelineLimits',
                  lines: String(G.savePipeline.previewLines()),
                  ratio: String(Math.round(G.savePipeline.previewRatio() * 100)),
                })
              },
            }, `${G.savePipeline.previewLines()}/${Math.round(G.savePipeline.previewRatio() * 100)}%`),
          )
        : null,
      h(G.StatusCursor, { activePath, fallbackLineCount: lineCount }),
      /* 显示设置入口：字号一眼可见，点开改字号/换行/Tab 宽度 */
      h('button', {
        type: 'button',
        className: 'ide-status-item',
        title: t('editor.settingsLabel'),
        style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 4px' },
        onClick: () => {
          const prefs = typeof G.editorPrefs?.read === 'function' ? G.editorPrefs.read() : editorPrefs
          setEditorPrefs(prefs)
          setModal({
            type: 'editorSettings',
            fontSize: String(prefs.fontSize),
            wordWrap: prefs.wordWrap === true,
            tabSize: prefs.tabSize === null ? 'auto' : String(prefs.tabSize),
          })
        },
      }, `Aa ${editorPrefs.fontSize}`),
      activeTab !== null && activeTab.dirty === true ? h('span', { className: 'ide-status-item', style: { color: 'var(--ide-accent)' } }, t('status.dirty')) : null,
      activeTab !== null && activeTab.dirty !== true ? h('span', { className: 'ide-status-item' }, G.Icon ? h(G.Icon, { name: 'check', size: 11 }) : null, t('status.saved')) : null,
      h('button', {
        type: 'button',
        className: 'ide-status-item',
        title: t('shortcuts.title'),
        style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', padding: '0 4px' },
        onClick: () => setShortcutsOpen(true),
      }, G.isMacPlatform() ? '⌘⇧/' : 'Ctrl+Shift+/'),
      h('span', { className: 'ide-status-item' }, t('status.encoding')),
    ),
    ),
    typeof G.UsageDock === 'function' ? h(G.UsageDock, { active: true }) : null,
    /* ⌘P / ⌘⇧P / ⌥⇧T / ⌘T 的共用弹层 */
    G.portal(picker === null
      ? null
      : h(G.PickerOverlay, {
          title: picker.kind === 'files'
            ? t('quickOpen.title')
            : picker.kind === 'commands'
              ? t('commands.title')
              : picker.kind === 'symbols'
                ? t('symbols.title')
                : t('tasks.title'),
          placeholder: picker.kind === 'files'
            ? t('quickOpen.placeholder')
            : picker.kind === 'commands'
              ? t('commands.placeholder')
              : picker.kind === 'symbols'
                ? t('symbols.placeholder')
                : t('tasks.placeholder'),
          emptyText: picker.kind === 'files'
            ? t('quickOpen.empty')
            : picker.kind === 'commands'
              ? t('commands.empty')
              : picker.kind === 'symbols'
                ? (picker.loading === true ? '' : t('symbols.empty'))
                : (picker.loading === true ? '' : t('tasks.none')),
          mode: picker.kind === 'files' ? 'fuzzy' : 'text',
          filterLocally: picker.kind === 'symbols' ? false : undefined,
          loadingText: picker.kind === 'symbols' ? t('symbols.loading') : undefined,
          noticeText: picker.noticeText ?? (picker.kind === 'symbols' && picker.truncated === true ? t('symbols.truncated') : undefined),
          onQueryChange: picker.kind === 'symbols' ? handleSymbolQuery : undefined,
          items: picker.items ?? [],
          loading: picker.loading === true,
          onClose: () => {
            cancelSymbolSearch()
            pickerFilesSeqRef.current += 1
            setPicker(null)
          },
          onPick: onPickerPick,
        })),
    G.portal(definitionPicker === null
      ? null
      : h(
          'div',
          { style: { position: 'fixed', inset: 0, zIndex: 2147483120 }, onMouseDown: () => setDefinitionPicker(null) },
          h(
            'div',
            {
              className: 'ide-menu',
              style: {
                position: 'fixed',
                left: `${Math.max(8, Math.min(definitionPicker.x, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 380))}px`,
                top: `${Math.max(8, Math.min(definitionPicker.y, (typeof window !== 'undefined' ? window.innerHeight : 800) - 60))}px`,
                minWidth: '340px',
                maxWidth: '520px',
                maxHeight: '420px',
                overflowY: 'auto',
              },
              onMouseDown: (event) => event.stopPropagation(),
            },
            h(
              'div',
              { style: { padding: '4px 9px 6px', fontSize: '11px', color: 'var(--ide-text-dim)' } },
              `${t('editor.gotoDefinition')}：${definitionPicker.word}`,
            ),
            ...definitionPicker.matches.slice(0, 15).map((item, index) =>
              h(G.MenuItem, {
                key: `${item.path}:${item.line}:${item.column}:${index}`,
                icon: 'code',
                label: `${G.basename(item.path)}  ·  ${G.dirname(item.path) === '' ? '.' : G.dirname(item.path)}  :${item.line}`,
                onClick: () => {
                  setDefinitionPicker(null)
                  if (item.external === true && typeof item.absolutePath === 'string' && item.absolutePath !== '') {
                    void openExternalTab({
                      root: project?.root,
                      absolutePath: item.absolutePath,
                      path: typeof item.path === 'string' ? item.path : item.absolutePath,
                      line: item.line,
                      column: item.column,
                      source: 'lsp',
                    }).catch((error) => setBanner(G.errorText(error)))
                  } else {
                    void openFileAt(item.path, item.line, item.column)
                  }
                },
              }),
            ),
          ),
        ),
    ),
    G.portal(workspaceDialog === null
      ? null
      : h(
          'div',
          {
            className: 'ide-branch-dialog-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) closeWorkspaceDialog()
            },
          },
          h(
            'div',
            {
              ref: workspaceDialogRef,
              className: 'ide-branch-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('workspace.title'),
              onMouseDown: (event) => event.stopPropagation(),
            },
            h(
              'div',
              { className: 'ide-branch-dialog-head' },
              h(G.Icon, { name: 'folder-open', size: 14 }),
              h('span', { className: 'ide-panel-head-title' }, t('workspace.title')),
              h('div', { style: { flex: '1 1 auto' } }),
              h(G.IconButton, { title: t('common.close'), onClick: closeWorkspaceDialog }, h(G.Icon, { name: 'close', size: 12 })),
            ),
            workspaceDialog.error !== ''
              ? h('div', { className: 'ide-error-banner', style: { margin: '6px 10px' } }, workspaceDialog.error)
              : null,
            workspaceDialog.loading === true
              ? h('div', { className: 'ide-graph-loading', style: { height: 90 } }, h(G.Spinner), t('common.loading'))
              : h(
                  'div',
                  { className: 'ide-branch-dialog-list ide-scroll' },
                  workspaceDialog.available !== true
                    ? h('div', { className: 'ide-hint', style: { padding: '10px 8px' } }, t('workspace.unavailable'))
                    : workspaceDialog.workspaces.length === 0
                      ? h('div', { className: 'ide-hint', style: { padding: '10px 8px' } }, t('workspace.empty'))
                      : workspaceDialog.workspaces.map((workspace) =>
                          h(
                            'button',
                            {
                              key: workspace.id,
                              type: 'button',
                              className: 'ide-branch-row ide-workspace-row',
                              'data-current': project !== null && G.sameWorkspacePath(project.root, workspace.path) ? '' : undefined,
                              title: workspace.path,
                              onClick: () => void switchWorkspace(workspace),
                            },
                            h(G.Icon, { name: 'folder-open', size: 13 }),
                            h(
                              'span',
                              { className: 'ide-branch-name' },
                              h('span', { className: 'ide-workspace-title' }, workspace.title !== '' ? workspace.title : G.basename(workspace.path)),
                              h('span', { className: 'ide-workspace-path' }, workspace.path),
                            ),
                            project !== null && G.sameWorkspacePath(project.root, workspace.path)
                              ? h('span', { className: 'ide-branch-tag' }, t('workspace.current'))
                              : null,
                          ),
                        ),
                ),
            project !== null && project.isGit === true
              ? h(
                  'div',
                  { style: { borderTop: '1px solid var(--ide-border)', padding: '8px 12px 4px', maxHeight: 180, overflow: 'auto', flex: '0 0 auto' } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4, fontSize: 11, fontWeight: 600, color: 'var(--ide-text-dim)' } },
                    h(G.Icon, { name: 'branch', size: 12 }),
                    h('span', { style: { flex: '1 1 auto' } }, t('worktree.title')),
                    worktreeState.loading === true ? h(G.Spinner) : null,
                  ),
                  managedWorktrees.length === 0
                    ? h('div', { className: 'ide-hint', style: { padding: '2px 0' } }, t('worktree.empty'))
                    : managedWorktrees.map((entry) =>
                        h(
                          'div',
                          { key: entry.path, style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', minWidth: 0 } },
                          h(
                            'span',
                            { title: entry.path, style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 } },
                            entry.branch !== '' ? entry.branch : G.basename(entry.path),
                            ' · ',
                            G.basename(entry.path),
                          ),
                          G.sameWorkspacePath(project.root, entry.path) ? h('span', { className: 'ide-branch-tag' }, t('worktree.current')) : null,
                          h(
                            G.IconButton,
                            { title: t('worktree.merge'), disabled: worktreeBusy || G.sameWorkspacePath(project.root, entry.path), onClick: () => void mergeWorktree(entry) },
                            h(G.Icon, { name: 'arrow-down', size: 12 }),
                          ),
                          h(
                            G.IconButton,
                            { title: t('worktree.remove'), disabled: worktreeBusy || G.sameWorkspacePath(project.root, entry.path), onClick: () => void removeWorktree(entry) },
                            h(G.Icon, { name: 'trash', size: 12 }),
                          ),
                        ),
                      ),
                )
              : null,
            h(
              'div',
              { className: 'ide-branch-dialog-new' },
              h(G.Button, { icon: 'plus', primary: true, disabled: workspaceBusy || worktreeBusy, onClick: () => void createWorkspace() }, workspaceBusy ? t('common.loading') : t('workspace.create')),
              project !== null && project.isGit === true
                ? h(G.Button, { icon: 'branch', disabled: workspaceBusy || worktreeBusy, onClick: () => void createWorktree() }, worktreeBusy ? t('common.loading') : t('worktree.create'))
                : null,
            ),
          ),
        ),
    ),
    G.portal(branchMenu === null
      ? null
      : h(
          'div',
          {
            className: 'ide-branch-dialog-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) closeBranchMenu()
            },
          },
          h(
            'div',
            {
              className: 'ide-branch-dialog',
              ref: branchDialogRef,
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('git.branchesTitle'),
              onMouseDown: (event) => event.stopPropagation(),
            },
            h(
              'div',
              { className: 'ide-branch-dialog-head' },
              h(G.Icon, { name: 'branch', size: 14 }),
              h('span', { className: 'ide-panel-head-title' }, t('git.branchesTitle')),
              h('span', { className: 'ide-branch-dialog-current' }, gitStatus?.branch ? t('git.currentBranchLabel', { branch: gitStatus.branch }) : ''),
              h('div', { style: { flex: '1 1 auto' } }),
              h(G.IconButton, { title: t('common.close'), onClick: closeBranchMenu }, h(G.Icon, { name: 'close', size: 12 })),
            ),
            branchMenu.loading === true
              ? h('div', { className: 'ide-graph-loading', style: { height: 80 } }, h(G.Spinner), t('common.loading'))
              : null,
            branchMenu.error !== ''
              ? h('div', { className: 'ide-error-banner', style: { margin: '6px 10px' } }, branchMenu.error)
              : null,
            h(
              'div',
              { className: 'ide-branch-dialog-list ide-scroll' },
              ...(branchMenu.loading === true
                ? []
                : [
                    branchMenu.branches.length > 0
                      ? h('div', { className: 'ide-branch-group' }, t('git.branchesLocal'))
                      : null,
                    ...branchMenu.branches.map((branch) => {
                      const renaming = branchRename !== null && branchRename.from === branch.name
                      return h(
                        'div',
                        { key: `l:${branch.name}`, className: 'ide-branch-item' },
                        renaming
                          ? h(
                              React.Fragment,
                              null,
                              h(G.Icon, { name: branch.current === true ? 'check' : 'branch', size: 13 }),
                              h('input', {
                                className: 'ide-input',
                                autoFocus: true,
                                value: branchRename.value,
                                placeholder: t('git.branchRenamePlaceholder'),
                                spellCheck: false,
                                'aria-label': t('git.branchRename'),
                                onChange: (event) => setBranchRename({ from: branch.name, value: event.target.value }),
                                onKeyDown: (event) => {
                                  if (event.key === 'Escape') {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    setBranchRename(null)
                                    return
                                  }
                                  if (event.key !== 'Enter') return
                                  if (G.isImeEnter(event)) return
                                  event.preventDefault()
                                  void confirmRenameBranch()
                                },
                                style: { flex: '1 1 auto', minWidth: 0, height: 26, fontSize: 12 },
                              }),
                              h(G.IconButton, { title: t('git.branchRename'), onClick: () => void confirmRenameBranch(), style: { width: 22, height: 22 } }, h(G.Icon, { name: 'check', size: 12 })),
                              h(G.IconButton, { title: t('common.cancel'), onClick: () => setBranchRename(null), style: { width: 22, height: 22 } }, h(G.Icon, { name: 'close', size: 12 })),
                            )
                          : h(
                              React.Fragment,
                              null,
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'ide-branch-row',
                                  'data-current': branch.current === true ? '' : undefined,
                                  onClick: () => void checkoutBranch(branch.name),
                                },
                                h(G.Icon, { name: branch.current === true ? 'check' : 'branch', size: 13 }),
                                h('span', { className: 'ide-branch-name' }, branch.name),
                                branch.current === true ? h('span', { className: 'ide-branch-tag' }, t('git.branchCurrent')) : null,
                              ),
                              h(
                                'span',
                                { className: 'ide-branch-actions' },
                                h(G.IconButton, {
                                  title: t('git.branchRename'),
                                  'aria-label': `${t('git.branchRename')}: ${branch.name}`,
                                  onClick: () => setBranchRename({ from: branch.name, value: branch.name }),
                                  style: { width: 22, height: 22 },
                                }, h(G.Icon, { name: 'pencil', size: 11 })),
                                branch.current === true
                                  ? null
                                  : h(G.IconButton, {
                                      title: t('git.branchDelete'),
                                      'aria-label': `${t('git.branchDelete')}: ${branch.name}`,
                                      onClick: () => void deleteBranch(branch.name, false),
                                      style: { width: 22, height: 22 },
                                    }, h(G.Icon, { name: 'trash', size: 11 })),
                              ),
                            ),
                      )
                    }),
                    Array.isArray(branchMenu.remotes) && branchMenu.remotes.length > 0
                      ? h('div', { className: 'ide-branch-group' }, t('git.branchesRemote'))
                      : null,
                    ...(Array.isArray(branchMenu.remotes) ? branchMenu.remotes : []).map((branch) =>
                      h(
                        'button',
                        {
                          key: `r:${branch.name}`,
                          type: 'button',
                          className: 'ide-branch-row',
                          'data-remote': '',
                          title: G.t('branch.createTrackingTitle', { name: branch.name, short: branch.short }),
                          onClick: () => void checkoutBranch(branch.name, true),
                        },
                        h(G.Icon, { name: 'cloud', size: 13 }),
                        h('span', { className: 'ide-branch-name' }, branch.name),
                        h('span', { className: 'ide-branch-tag', 'data-kind': 'remote' }, t('git.branchRemoteTag')),
                      ),
                    ),
                  ]),
            ),
            h(
              'div',
              { className: 'ide-branch-dialog-new' },
              h('input', {
                className: 'ide-input',
                value: branchInput,
                placeholder: t('git.branchNamePlaceholder'),
                spellCheck: false,
                onChange: (event) => setBranchInput(event.target.value),
                onKeyDown: (event) => {
                  if (event.key !== 'Enter') return
                  if (G.isImeEnter(event)) return
                  event.preventDefault()
                  void createBranch()
                },
                style: { flex: '1 1 auto', height: 28, fontSize: 12 },
              }),
              h(G.Button, { disabled: branchInput.trim() === '', primary: true, onClick: () => void createBranch() }, t('git.branchCreate')),
            ),
          ),
        ),
    ),
    /* 标签页右键菜单 */
    tabMenu === null
      ? null
      : G.portal(h(
          'div',
          {
            className: 'ide-menu',
            ref: tabMenuRef,
            role: 'menu',
            tabIndex: -1,
            style: { left: tabMenu.x, top: tabMenu.y, position: 'fixed', minWidth: 190, zIndex: 2147483050 },
            onMouseDown: (event) => event.stopPropagation(),
          },
          h(G.MenuItem, { icon: 'close', label: t('editor.close'), onClick: () => { setTabMenu(null); closeTabWithConfirm(tabMenu.path) } }),
          h(G.MenuItem, { icon: 'files', label: t('editor.closeOthers'), onClick: () => { setTabMenu(null); closeOtherTabs(tabMenu.path) } }),
          h(G.MenuItem, { icon: 'trash', label: t('editor.closeAll'), onClick: () => { setTabMenu(null); closeAllTabs() } }),
          h(G.MenuItem, { icon: 'file', label: t('editor.copyPath'), onClick: () => { setTabMenu(null); copyText(tabAbsolutePath(tabMenu.path)) } }),
          h(G.MenuItem, { icon: 'code', label: t('editor.copyRelativePath'), onClick: () => { setTabMenu(null); copyText(tabMenu.path) } }),
          tabMenu.path === activePath && activeTab !== null && activeTab.preview === true
            ? h(G.MenuItem, { icon: 'check', label: t('editor.pinTab'), onClick: () => { setTabMenu(null); pinTab(tabMenu.path) } })
            : null,
        )),
    /* 弹窗 */
    G.portal(modal === null ? null : h('div', { ref: modalHostRef, style: { display: 'contents' } }, renderModal())),
    G.portal(sessionsOpen ? renderSessionsDialog() : null),
    G.portal(shortcutsOpen ? renderShortcutsDialog() : null),
    G.portal(aiTurnsOpen ? renderAiTurnsDialog() : null),
    G.portal(lspGuide === null ? null : h('div', { ref: lspGuideRef, style: { display: 'contents' } }, h(G.LspGuideDialog, { info: lspGuide, onClose: () => setLspGuide(null) }))),
  )

  function renderShortcutsDialog() {
    const close = () => setShortcutsOpen(false)
    const tab = shortcutsTab === 'guide' ? 'guide' : 'keys'
    const step = (key, num, title, desc, keys) =>
      h(
        'div',
        { key, className: 'ide-guide-step' },
        h('span', { className: 'ide-guide-num' }, String(num)),
        h(
          'div',
          { style: { flex: '1 1 auto', minWidth: 0 } },
          h('div', { className: 'ide-guide-step-title' }, title, ...(keys ?? []).filter((item) => item !== '').map((item, index) => h('kbd', { key: `${key}-k${index}`, className: 'ide-kbd' }, item))),
          h('div', { className: 'ide-guide-step-desc' }, desc),
        ),
      )
    return h(
      'div',
      { className: 'ide-modal-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) close() } },
      h(
        'div',
        { ref: shortcutsDialogRef, className: 'ide-modal ide-shortcuts-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('shortcuts.title') },
        h(
          'div',
          { className: 'ide-modal-head' },
          h(G.Icon, { name: 'keyboard', size: 14 }),
          h('span', { style: { flex: '1 1 auto' } }, t('shortcuts.title')),
          h(G.IconButton, { className: 'ide-modal-close', title: t('common.close'), onClick: close }, h(G.Icon, { name: 'close', size: 14 })),
        ),
        h(
          'div',
          { className: 'ide-modal-tabs', role: 'tablist' },
          h('button', { type: 'button', role: 'tab', className: 'ide-modal-tab', 'data-active': tab === 'keys' ? '' : undefined, 'aria-selected': tab === 'keys', onClick: () => setShortcutsTab('keys') }, t('shortcuts.tabKeys')),
          h('button', { type: 'button', role: 'tab', className: 'ide-modal-tab', 'data-active': tab === 'guide' ? '' : undefined, 'aria-selected': tab === 'guide', onClick: () => setShortcutsTab('guide') }, t('shortcuts.tabGuide')),
        ),
        h(
          'div',
          { className: 'ide-modal-body', style: { gap: 0 } },
          tab === 'guide'
            ? [
                h('div', { key: 'guide-title', style: { fontSize: 13, fontWeight: 600, padding: '4px 2px 0' } }, t('shortcuts.guide.title')),
                step('open', 1, t('shortcuts.guide.open.title'), t('shortcuts.guide.open.desc'), [shortcutKeyOf('quickOpen')]),
                step('ai', 2, t('shortcuts.guide.ai.title'), t('shortcuts.guide.ai.desc', { key: shortcutKeyOf('insertSelectionRef') }), [shortcutKeyOf('insertSelectionRef')]),
                step('changes', 3, t('shortcuts.guide.changes.title'), t('shortcuts.guide.changes.desc'), []),
                step('commit', 4, t('shortcuts.guide.commit.title'), t('shortcuts.guide.commit.desc', { save: shortcutKeyOf('save') }), [shortcutKeyOf('save'), shortcutKeyOf('commands')]),
              ]
            : [
                ...G.SHORTCUTS.map((entry) =>
            h(
              'div',
              { key: entry.action, style: { display: 'flex', alignItems: 'center', gap: 12, padding: '7px 2px', borderBottom: '0.5px solid var(--ide-border)' } },
              h(
                'span',
                { style: { flex: '1 1 auto', fontSize: 12.5, minWidth: 0 } },
                h('span', {}, t(entry.labelKey)),
                entry.scopeKey === undefined ? null : h('span', { className: 'ide-hint', style: { display: 'block', fontSize: 10.5, marginTop: 1 } }, t(entry.scopeKey)),
              ),
              h('kbd', { className: 'ide-kbd' }, G.shortcutKeyText(entry)),
            ),
                ),
                h('div', { key: 'editor-title', style: { padding: '12px 2px 4px', fontSize: 11, opacity: 0.7, letterSpacing: 0.4 } }, t('shortcuts.editorTitle')),
                ...G.EDITOR_SHORTCUTS.map((entry) =>
            h(
              'div',
              { key: entry.labelKey, style: { display: 'flex', alignItems: 'center', gap: 12, padding: '6px 2px', borderBottom: '0.5px solid var(--ide-border)' } },
              h('span', { style: { flex: '1 1 auto', fontSize: 12 } }, t(entry.labelKey)),
              h('kbd', { className: 'ide-kbd' }, G.isMacPlatform() ? entry.mac : entry.other),
            ),
                ),
              ],
        ),
        h(
          'div',
          { className: 'ide-modal-foot' },
          h(G.Button, { onClick: close }, t('common.close')),
        ),
      ),
    )
  }

  function renderAiTurnsDialog() {
    const close = () => setAiTurnsOpen(false)
    return h(
      'div',
      { className: 'ide-modal-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) close() } },
      h(
        'div',
        { ref: aiTurnsDialogRef, className: 'ide-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('ai.turnsTitle'), style: { width: 'min(560px, 92vw)' } },
        h(
          'div',
          { className: 'ide-modal-head' },
          h(G.Icon, { name: 'sparkles', size: 14 }),
          h('span', { style: { flex: '1 1 auto' } }, t('ai.turnsTitle')),
          h(G.IconButton, { className: 'ide-modal-close', title: t('common.close'), onClick: close }, h(G.Icon, { name: 'close', size: 14 })),
        ),
        h(
          'div',
          { className: 'ide-modal-body', style: { gap: 8 } },
          h(G.AiTurnsPanel, {
            root: typeof project?.root === 'string' ? project.root : '',
            refreshToken: gitRefreshToken,
            showHint: true,
            showEmpty: true,
            showRefresh: true,
            onRestored: () => setGitRefreshToken((token) => token + 1),
            onOpenTurnDiff: (turn, item) => void openAiTurnDiff(turn, item),
          }),
        ),
        h(
          'div',
          { className: 'ide-modal-foot' },
          h(G.Button, { onClick: close }, t('common.close')),
        ),
      ),
    )
  }

  function renderSessionsDialog() {
    const close = () => setSessionsOpen(false)
    /* 只展示「当前工作区」的会话：以 Host 的工作区会话索引为准（与经典侧边栏同一份数据），
       客户端会话状态只用来补标题；Host 不可用时才回退到本地状态。 */
    const hostGroups = Array.isArray(workspaceSessions.groups) ? workspaceSessions.groups : []
    const currentRoot = project !== null && typeof project.root === 'string' ? project.root : ''
    const currentWorkspace = workspaceIndex.find((item) => item !== null && item.path === currentRoot)
    const currentWorkspaceId = currentWorkspace !== undefined && typeof currentWorkspace.id === 'string' ? currentWorkspace.id : ''
    const dialogPath = sessionWorkspacePath !== null && sessionWorkspacePath !== '' ? sessionWorkspacePath : currentRoot
    const dialogWorkspace = workspaceIndex.find((item) => item !== null && item.path === dialogPath)
    const dialogWorkspaceId = dialogWorkspace !== undefined && typeof dialogWorkspace.id === 'string' ? dialogWorkspace.id : ''
    const dialogWorkspaceTitle = dialogWorkspace !== undefined && typeof dialogWorkspace.title === 'string' && dialogWorkspace.title !== ''
      ? dialogWorkspace.title
      : dialogPath !== '' ? G.basename(dialogPath) : ''
    const hostGroup = hostGroups.find((group) => (dialogWorkspaceId !== '' ? group.workspaceId === dialogWorkspaceId : group.path === dialogPath))
    const localTitleById = new Map(
      recentSessionsRaw.filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string').map((row) => [row.id, row.title]),
    )
    const localWhenById = new Map(
      recentSessionsRaw.filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string').map((row) => [row.id, row.when]),
    )
    const membershipIds = Array.isArray(workspaceSessions.sessionIds) ? workspaceSessions.sessionIds : []
    const archivedSet = new Set(Array.isArray(workspaceSessions.archivedSessionIds) ? workspaceSessions.archivedSessionIds : [])
    const storeById = new Map(
      recentSessionsRaw.filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string').map((row) => [row.id, row]),
    )
    /* Host 已经按经典侧边栏的可见性规则算好（成员/归档/subagent/blank/标题/排序），直接展示 */
    /* 经典侧边栏的手动排序保存在 dsh.workspace.view.v5 里，这里直接复用，保证顺序也一致 */
    let manualOrder = null
    try {
      const raw = window.localStorage.getItem('dsh.workspace.view.v5')
      if (raw !== null) {
        const view = JSON.parse(raw)
        if (view !== null && typeof view === 'object' && view.orderBy === 'manual' && view.sessionOrderByAccount !== null && typeof view.sessionOrderByAccount === 'object') {
          const key = workspaceSessions.workspaceId !== undefined && workspaceSessions.workspaceId !== '' ? workspaceSessions.workspaceId : ''
          const order = view.sessionOrderByAccount[key]
          if (Array.isArray(order)) manualOrder = order
        }
      }
    } catch {
      manualOrder = null
    }
    const hostRows = Array.isArray(workspaceSessions.sessions) ? workspaceSessions.sessions : []
    const mappedRows = hostRows.map((row) => ({
      id: row.id,
      title: typeof row.title === 'string' && row.title !== '' ? row.title : localTitleById.get(row.id) ?? `session-${String(row.id).slice(0, 4)}`,
      when: typeof row.updatedAt === 'number' && row.updatedAt > 0 ? row.updatedAt : localWhenById.get(row.id) ?? 0,
    }))
    const orderedRows = manualOrder !== null
      ? [
          ...manualOrder.map((id) => mappedRows.find((row) => row.id === id)).filter((row) => row !== undefined),
          ...mappedRows.filter((row) => !manualOrder.includes(row.id)),
        ]
      : mappedRows
    const sessionRows = hostRows.length > 0
      ? orderedRows
      : hostGroup !== undefined && Array.isArray(hostGroup.sessions)
        ? hostGroup.sessions.map((row) => ({
            id: row.id,
            title: typeof row.title === 'string' && row.title !== ''
            ? row.title
            : row.id === currentSessionId && (storeById.get(row.id)?.blank === true || localTitleById.get(row.id) === undefined)
              ? t('dock.newSession')
              : localTitleById.get(row.id) ?? `session-${String(row.id).slice(0, 4)}`,
            when: typeof row.updatedAt === 'number' && row.updatedAt > 0 ? row.updatedAt : localWhenById.get(row.id) ?? 0,
          }))
        : []
    // 保留最近作为「当前会话」出现过的会话（新建空白会话后 Host 列表可能暂时不包含上一个对话）
    const retained = []
    for (const id of recentCurrentIds) {
      if (sessionRows.some((row) => row.id === id) || retained.some((row) => row.id === id)) continue
      const fromStore = storeById.get(id)
      // 新建后没说过话的 blank 会话切走后不保留（经典模式同样是隐藏的）
      if (fromStore !== undefined && fromStore.blank === true) continue
      // 只保留属于当前工作区的会话（切换工作区后不要带出旧工作区的会话）
      if (fromStore !== undefined && typeof fromStore.workspaceId === 'string' && fromStore.workspaceId !== '' && workspaceSessions.workspaceId !== undefined && workspaceSessions.workspaceId !== '' && fromStore.workspaceId !== workspaceSessions.workspaceId) continue
      if (fromStore !== undefined && typeof fromStore.cwd === 'string' && fromStore.cwd !== '' && dialogPath !== '' && fromStore.cwd !== dialogPath) continue
      const title = localTitleById.get(id) ?? (fromStore !== undefined ? fromStore.title : '')
      if (typeof title !== 'string' || title === '') continue
      retained.push({ id, title, when: localWhenById.get(id) ?? (fromStore !== undefined ? fromStore.when : Date.now()) })
    }
    const rowsWithRetained = retained.length > 0 ? [...retained, ...sessionRows] : sessionRows
    // 当前会话在同一工作区的列表里保留（Host 偶发缺失时用本地摘要补上）；
    // 切到别的工作区时不能注入，否则会显示并打开属于另一个工作区的当前会话。
    const dialogIsCurrentWorkspace = dialogPath === '' || currentRoot === '' || G.sameWorkspacePath(dialogPath, currentRoot)
    const hostSessions = dialogIsCurrentWorkspace && currentSessionId !== null && currentSessionId !== undefined && typeof currentSessionId === 'string' && currentSessionId !== '' && !rowsWithRetained.some((row) => row.id === currentSessionId)
      ? [{ id: currentSessionId, title: localTitleById.get(currentSessionId) ?? `session-${String(currentSessionId).slice(8, 12)}`, when: localWhenById.get(currentSessionId) ?? Date.now() }, ...rowsWithRetained]
      : rowsWithRetained
    /* 回退列表必须按弹窗选中的工作区过滤；用 currentRoot 会把当前工作区的会话带进别的工作区列表 */
    const scopeRoot = dialogPath !== '' ? dialogPath : currentRoot
    const visibleSessions = hostSessions.length > 0
      ? hostSessions
      : recentSessionsRaw
          .filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.archived !== true)
          .filter((row) => {
            const root = typeof row.cwd === 'string' ? row.cwd : ''
            if (scopeRoot !== '' && root !== '' && !G.sameWorkspacePath(root, scopeRoot)) return false
            return true
          })
          .map((row) => ({ id: row.id, title: row.title, when: row.when }))
    /* 会话状态：与经典侧边栏同款（16px 状态点 / 运行中 spinner / 待办用紧凑文案替换时间） */
    const sessionStatusOf = (id) => {
      if (sessionStatusReady !== true) return { state: 'idle', label: t('session.status.idle') }
      const status = sessionStatuses instanceof Map ? sessionStatuses.get(id) : undefined
      const pending = status?.pendingInteraction?.kind
      if (pending === 'approval') return { state: 'warning', label: t('session.status.approval'), trailing: t('session.status.compact.approval') }
      if (pending === 'plan-review') return { state: 'warning', label: t('session.status.planReview'), trailing: t('session.status.compact.planReview') }
      if (pending === 'question') return { state: 'warning', label: t('session.status.question'), trailing: t('session.status.compact.question') }
      if (status?.running === true) return { state: 'ongoing', label: t('session.status.running') }
      if (status?.completionUnread === true) return { state: 'done', label: t('session.status.done') }
      return { state: 'idle', label: t('session.status.idle') }
    }
    const renderSessionRow = (session, extraKey) => {
      const view = sessionStatusOf(session.id)
      const trailing = view?.trailing
      return h(
        'button',
        {
          key: extraKey,
          type: 'button',
          className: 'ide-session-row',
          'data-current': session.id === currentSessionId ? '' : undefined,
          title: session.title,
          onClick: () => {
            close()
            openSessionInWorkspace(session.id, dialogPath)
          },
        },
        h(
          'span',
          { className: 'ide-session-row-status' },
          view !== null && view.state !== 'idle'
            ? h('span', {
                className: view.state === 'ongoing' ? 'ide-session-state-spinner' : 'ide-session-state-dot',
                'data-state': view.state,
                title: view.label,
                role: 'img',
                'aria-label': view.label,
              })
            : null,
        ),
        h('span', { className: 'ide-session-row-title' }, session.title),
        trailing !== undefined
          ? h('span', { className: 'ide-session-row-when' }, trailing)
          : typeof session.when === 'number' && session.when > 0 && typeof G.relativeTime === 'function'
            ? h('span', { className: 'ide-session-row-when' }, G.relativeTime(session.when))
            : null,
      )
    }
    try {
      if (window.__ideSessionsDiag === undefined || window.__ideSessionsDiag > 0) {
        window.__ideSessionsDiag = (window.__ideSessionsDiag ?? 3) - 1
        void G.api('dev.log', {
          message: `sessions-dialog root=${currentRoot} ws=${currentWorkspaceId} hostGroups=${hostGroups.length} hostGroupPath=${hostGroup?.path ?? ''} hostSessions=${hostSessions.length} store=${recentSessionsRaw.length} visible=${visibleSessions.length} titles=${visibleSessions.slice(0, 12).map((row) => String(row.title).slice(0, 16)).join(' / ')}`,
        }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    return h(
      'div',
      { className: 'ide-session-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) close() } },
      h(
        'div',
        { ref: sessionsDialogRef, className: 'ide-modal ide-session-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('dock.sessionsTitle') },
        h(
          'div',
          { className: 'ide-modal-head' },
          h(G.Icon, { name: 'history', size: 14 }),
          h('span', { style: { flex: '1 1 auto' } }, t('dock.sessionsTitle')),
          project !== null
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'ide-session-workspace ide-session-workspace-btn',
                  title: G.t('session.pickWorkspaceTitle'),
                  onClick: () => setSessionWorkspacePicker((value) => !value),
                },
                h(G.Icon, { name: 'folder-open', size: 12 }),
                h('span', null, dialogWorkspaceTitle !== '' ? dialogWorkspaceTitle : project.name),
                h(G.Icon, { name: sessionWorkspacePicker ? 'chevron-up' : 'chevron-down', size: 12 }),
              )
            : null,
          h(G.IconButton, { className: 'ide-modal-close', title: t('common.close'), onClick: close }, h(G.Icon, { name: 'close', size: 14 })),
        ),
        sessionWorkspacePicker
          ? h(
              'div',
              { className: 'ide-session-workspace-picker ide-scroll' },
              workspaceIndex.length === 0
                ? h('div', { className: 'ide-hint', style: { padding: '8px 12px' } }, t('workspace.empty'))
                : workspaceIndex.map((workspace) =>
                    h(
                      'button',
                      {
                        key: workspace.id,
                        type: 'button',
                        className: 'ide-session-workspace-option',
                        'data-current': dialogPath === workspace.path ? '' : undefined,
                        title: workspace.path,
                        onClick: () => {
                          setSessionWorkspacePath(workspace.path)
                          setSessionWorkspacePicker(false)
                        },
                      },
                      h(G.Icon, { name: 'folder-open', size: 13 }),
                      h('span', { className: 'ide-session-workspace-option-title' }, workspace.title !== '' ? workspace.title : G.basename(workspace.path)),
                      h('span', { className: 'ide-session-workspace-option-path' }, workspace.path),
                    ),
                  ),
            )
          : null,
        h(
          'div',
          { className: 'ide-modal-body' },
          workspaceSessions.status === 'loading'
            ? h('div', { className: 'ide-graph-loading', style: { height: 70 } }, h(G.Spinner), t('common.loading'))
            : visibleSessions.length === 0
            ? h('div', { className: 'ide-hint' }, project !== null ? t('chat.noWorkspaceHistory') : t('chat.noHistory'))
            : visibleSessions.map((session) => renderSessionRow(session, session.id)),
        ),
        h(
          'div',
          { className: 'ide-modal-foot' },
          h(G.Button, { icon: 'plus', onClick: () => { close(); startNewSessionInWorkspace(dialogPath) } }, t('dock.newSession')),
          h(G.Button, { onClick: close }, t('common.close')),
        ),
      ),
    )
  }

  function renderModal() {
    const cancel = () => { setModal(null); setModalError('') }
    if (modal.type === 'newProject') {
      return h(
        G.Modal,
        {
          title: t('app.newProject'),
          submitLabel: t('app.create'),
          onCancel: cancel,
          pending: modalPending,
          error: modalError,
          onSubmit: () => void submitModal(),
        },
        () =>
          h(
            React.Fragment,
            null,
            h('label', { className: 'ide-hint' }, t('app.parentFolder')),
            h(
              'div',
              { className: 'ide-row' },
              h('input', {
                className: 'ide-input',
                value: modal.parent ?? '',
                placeholder: '/Users/me/projects',
                onChange: (event) => setModal((current) => ({ ...current, parent: event.target.value })),
              }),
              h(G.Button, { onClick: () => void chooseParentForNewProject() }, t('app.chooseFolder')),
            ),
            h('label', { className: 'ide-hint' }, t('app.projectName')),
            h('input', {
              className: 'ide-input',
              autoFocus: true,
              value: modal.name ?? '',
              placeholder: 'my-project',
              onChange: (event) => setModal((current) => ({ ...current, name: event.target.value })),
              onKeyDown: (event) => { if (event.key === 'Enter') { if (G.isImeEnter(event)) return; event.preventDefault(); void submitModal() } },
            }),
          ),
      )
    }
    if (modal.type === 'openPath') {
      return h(G.Modal, {
        title: t('app.openProject'),
        description: t('app.manualPath'),
        placeholder: t(typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true ? 'app.pathPlaceholderWin' : 'app.pathPlaceholder'),
        submitLabel: t('app.openFolder'),
        onCancel: cancel,
        onSubmit: (value) => void submitModal(value),
        pending: modalPending,
        error: modalError,
      })
    }
    if (modal.type === 'newFile' || modal.type === 'newFolder') {
      const isFile = modal.type === 'newFile'
      return h(G.Modal, {
        title: isFile ? t('explorer.newFile') : t('explorer.newFolder'),
        description: modal.dir ? `${t('app.parentFolder')}：${modal.dir}` : undefined,
        placeholder: isFile ? t('explorer.fileName') : t('explorer.folderName'),
        submitLabel: t('app.create'),
        onCancel: cancel,
        onSubmit: (value) => void submitModal(value),
        pending: modalPending,
        error: modalError,
      })
    }
    if (modal.type === 'pipelinePreview') {
      return h(G.Modal, {
        title: t('editor.pipelinePreviewTitle'),
        description: modal.path,
        submitLabel: t('editor.pipelinePreviewSubmit'),
        onCancel: () => {
          /* 取消 = 这次不做整理、按原文落盘。不能顺手 markPreviewed：用户想的是"别动我的文件"，
             不是"以后每次都动"。也不弹二次确认——按过一次 ⌘S 就是要保存。 */
          const path = modal?.path
          cancel()
          setBanner(t('editor.pipelinePreviewCancel'))
          if (typeof path === 'string' && path !== '') void saveFile(path)
        },
        onSubmit: () => void confirmPipelinePreview(),
        pending: modalPending,
        error: modalError,
        children: () => h('div', { className: 'ide-hint', style: { whiteSpace: 'pre-wrap', lineHeight: 1.6 } },
          G.translate('editor.pipelinePreviewBody', { changed: modal.changed, total: modal.total })),
      })
    }
    if (modal.type === 'pipelineLimits') {
      /* 两个数字要一起改，所以不用通用 G.Modal 的单值输入框，自己搭两个 input */
      return h(G.Modal, {
        title: t('editor.pipelineLimitsTitle'),
        description: t('editor.pipelineLimitsBody'),
        initialValue: '',
        submitLabel: t('common.confirm'),
        onCancel: cancel,
        onSubmit: () => void submitModal(''),
        pending: modalPending,
        error: modalError,
        children: () => h('div', { style: { display: 'grid', gap: '6px' } },
          h('div', { className: 'ide-hint' }, t('editor.pipelineLimitsLines')),
          h('input', {
            className: 'ide-input',
            type: 'number',
            min: 0,
            value: modal.lines,
            onChange: (event) => setModal({ ...modal, lines: event.target.value }),
          }),
          h('div', { className: 'ide-hint' }, t('editor.pipelineLimitsRatio')),
          h('input', {
            className: 'ide-input',
            type: 'number',
            min: 0,
            max: 100,
            value: modal.ratio,
            onChange: (event) => setModal({ ...modal, ratio: event.target.value }),
          }),
          h(G.Button, {
            style: { justifySelf: 'start' },
            onClick: () => {
              G.savePipeline.writePreviewPrefs({ lines: 200, ratio: 0.3 })
              cancel()
            },
          }, t('editor.pipelineLimitsReset')),
        ),
      })
    }
    if (modal.type === 'editorSettings') {
      /* 三个值要一起改，复用 pipelineLimits 的自搭表单写法 */
      return h(G.Modal, {
        title: t('editor.settingsTitle'),
        description: t('editor.settingsBody'),
        initialValue: '',
        submitLabel: t('common.confirm'),
        onCancel: cancel,
        onSubmit: () => void submitModal(''),
        pending: modalPending,
        error: modalError,
        children: () => h('div', { style: { display: 'grid', gap: '6px' } },
          h('div', { className: 'ide-hint' }, t('editor.settingsFontSize')),
          h('input', {
            className: 'ide-input',
            type: 'number',
            min: 10,
            max: 24,
            value: modal.fontSize,
            onChange: (event) => setModal({ ...modal, fontSize: event.target.value }),
          }),
          h('div', { className: 'ide-hint' }, t('editor.settingsWordWrap')),
          h('select', {
            className: 'ide-input',
            value: modal.wordWrap === true ? 'on' : 'off',
            onChange: (event) => setModal({ ...modal, wordWrap: event.target.value === 'on' }),
          },
          h('option', { value: 'off' }, t('editor.settingsWrapOff')),
          h('option', { value: 'on' }, t('editor.settingsWrapOn'))),
          h('div', { className: 'ide-hint' }, t('editor.settingsTabSize')),
          h('select', {
            className: 'ide-input',
            value: modal.tabSize,
            onChange: (event) => setModal({ ...modal, tabSize: event.target.value }),
          },
          h('option', { value: 'auto' }, t('editor.settingsTabAuto')),
          h('option', { value: '2' }, '2'),
          h('option', { value: '4' }, '4'),
          h('option', { value: '8' }, '8')),
        ),
      })
    }
    if (modal.type === 'rename') {
      return h(G.Modal, {
        title: t('explorer.rename'),
        description: modal.path,
        initialValue: G.basename(modal.path),
        submitLabel: t('common.rename'),
        onCancel: cancel,
        onSubmit: (value) => void submitModal(value),
        pending: modalPending,
        error: modalError,
      })
    }
    if (modal.type === 'delete') {
      return h(G.Modal, {
        title: t('explorer.delete'),
        description: t('explorer.deleteConfirm', { name: modal.path }),
        submitLabel: t('common.delete'),
        onCancel: cancel,
        onSubmit: () => void submitModal(''),
        pending: modalPending,
        error: modalError,
        children: () => h('div', { className: 'ide-hint' }, modal.path),
      })
    }
    if (modal.type === 'closeTab') {
      return h(G.Modal, {
        title: t('editor.close'),
        description: modal.path,
        submitLabel: t('editor.saveAndClose'),
        onCancel: cancel,
        onSubmit: () => void submitModal(''),
        /* 不保存关闭保留草稿，之后重新打开仍可恢复；保存并关闭成功后 saveXxx 会删草稿 */
        secondary: {
          label: t('editor.closeWithoutSave'),
          onClick: () => {
            const path = modal.path
            /* 关前把最新缓冲备份成草稿，之后重新打开仍可恢复 */
            void backupDraftNowRef.current?.(path)
            setModal(null)
            closeTab(path)
          },
        },
        pending: modalPending,
        error: modalError,
        children: () => h('div', { className: 'ide-hint' }, t('status.dirty')),
      })
    }
    return null
  }
}
