/**
 * 89-app-helpers：90-app 主界面之外的自包含顶层助手（API 封装、缓存、hook 工厂、
 * 工作区会话序列化、历史与弹窗焦点）。按文件名顺序在 90-app 之前执行，G.* 与函数声明提升可用。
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
      /* 弹窗关闭时本窗口已不是焦点（用户 ⌘Tab 切走）就不要抢回来 */
      if (restore !== null && restore !== undefined && typeof restore.focus === 'function'
        && (typeof doc?.contains !== 'function' || doc.contains(restore))
        && (typeof doc?.hasFocus !== 'function' || doc.hasFocus())) restore.focus()
    }
  }, [active, containerRef, options?.selector])
}

