/**
 * 50-panels：左侧面板 —— 资源管理器（文件树）、搜索、源代码管理（Git）、SSH 主机、问题。
 * 纯展示 + 直接调用 Host API，状态自持；容器在 90-app.js。
 */

const IDE_EXPLORER_MOVE_TYPE = 'application/x-ide-explorer-move'

/** 合并同一 key 的并发刷新：在途时只记尾随一次并保留最新参数；结束后释放队列，异常不卡死。 */
G.createKeyedRefreshQueue = function createKeyedRefreshQueue(run) {
  const jobs = new Map()
  return function refresh(key, ...args) {
    const existing = jobs.get(key)
    if (existing !== undefined) {
      existing.pending = true
      existing.args = args
      return existing.promise
    }
    const job = { pending: false, args, promise: null }
    job.promise = (async () => {
      try {
        do {
          job.pending = false
          const current = job.args
          await run(key, ...current)
        } while (job.pending)
      } finally {
        if (jobs.get(key) === job) jobs.delete(key)
      }
    })()
    jobs.set(key, job)
    return job.promise
  }
}

/* 搜索结果渲染上限：后端已封顶 200 文件 / 500 匹配（host/fs.js），这里再压一档，
   避免一次输入就在搜索面板里建上千个 DOM 行。只截渲染，不改搜索结果与替换的完整数据。 */
G.limitSearchRender = function limitSearchRender(view, maxFiles, maxMatches) {
  if (view === null || view === undefined) return null
  const fileCap = Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : 100
  const matchCap = Number.isInteger(maxMatches) && maxMatches > 0 ? maxMatches : 300
  const files = []
  let shown = 0
  let hidden = 0
  for (const file of Array.isArray(view.files) ? view.files : []) {
    const matches = Array.isArray(file?.matches) ? file.matches : []
    /* 替换授权绑定 renderedView：半截文件会让确认数与 host 的整文件替换口径不一致。 */
    if (files.length >= fileCap || shown + matches.length > matchCap) {
      hidden += matches.length
      continue
    }
    if (matches.length === 0) continue
    files.push({ ...file, matches })
    shown += matches.length
  }
  return { files, total: shown, renderHidden: hidden }
}

/** 把搜索命中行裁到命中处附近；返回三段文本，命中段由调用方渲染成 mark。 */
G.searchMatchWindow = function searchMatchWindow(match, maxLength) {
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 160
  const text = typeof match?.text === 'string' ? match.text : ''
  const start = Number.isFinite(match?.start) ? match.start : -1
  const end = Number.isFinite(match?.end) ? match.end : -1
  if (start < 0 || end <= start || start >= text.length) return { before: text, hit: '', after: '' }
  const safeEnd = Math.min(end, text.length)
  if (text.length <= limit) return { before: text.slice(0, start), hit: text.slice(start, safeEnd), after: text.slice(safeEnd) }
  const head = 24
  const viewStart = Math.max(0, Math.min(start - head, text.length - limit))
  const viewEnd = Math.min(text.length, viewStart + limit)
  const localStart = Math.max(0, start - viewStart)
  const localEnd = Math.min(safeEnd, viewEnd) - viewStart
  return {
    before: `${viewStart > 0 ? '…' : ''}${text.slice(viewStart, viewStart + localStart)}`,
    hit: localEnd > localStart ? text.slice(viewStart + localStart, viewStart + localEnd) : '',
    after: `${text.slice(viewStart + Math.max(localStart, localEnd), viewEnd)}${viewEnd < text.length ? '…' : ''}`,
  }
}

/* 资源管理器虚拟滚动：行高固定 24px，只渲染视口附近的行，其余用上下占位撑开滚动高度。 */
G.explorerVirtualRange = function explorerVirtualRange(total, scrollTop, viewportHeight, rowHeight, overscan) {
  const count = Math.max(0, Math.floor(Number(total) || 0))
  if (count === 0) return { start: 0, end: 0 }
  const height = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 24
  const over = Number.isFinite(overscan) && overscan >= 0 ? Math.floor(overscan) : 6
  const viewport = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0
  if (viewport === 0) return { start: 0, end: count }
  const top = Math.max(0, Number(scrollTop) || 0)
  const first = Math.floor(top / height)
  const start = Math.max(0, first - over)
  const end = Math.min(count, first + Math.ceil(viewport / height) + 1 + over)
  return { start, end: Math.max(start, end) }
}

/* 把已加载目录按展开状态摊平成可虚拟化的行（entry / hint / loading / error）。 */
G.explorerBuildRows = function explorerBuildRows(dirs, expanded, t) {
  const rows = []
  const walk = (path, depth) => {
    const state = dirs === null || dirs === undefined ? undefined : dirs[path]
    if (state === undefined) {
      rows.push({ key: `${path}:idle`, type: 'hint', text: t('explorer.loading') })
      return
    }
    if (state.status === 'loading') {
      rows.push({ key: `${path}:loading`, type: 'loading' })
      return
    }
    const failed = state.status === 'error'
    if (failed) rows.push({ key: `${path}:error`, type: 'error', text: state.error })
    const entries = Array.isArray(state.entries) ? state.entries : []
    if (entries.length === 0) {
      if (!failed) rows.push({ key: `${path}:empty`, type: 'hint', text: t('explorer.empty') })
      return
    }
    for (const entry of entries) {
      const isDir = entry.kind === 'dir'
      const isExpanded = expanded !== null && expanded !== undefined && expanded[entry.path] === true
      rows.push({ key: entry.path, type: 'entry', entry, depth, isDir, isExpanded })
      if (isDir && isExpanded) walk(entry.path, depth + 1)
    }
    if (state.truncated === true) {
      rows.push({
        key: `${path}:truncated`,
        type: 'hint',
        text: t('explorer.truncated').replace('{count}', String(state.total ?? entries.length)),
      })
    }
  }
  walk('', 0)
  return rows
}

/* ── 资源管理器 ────────────────────────────────────────────────────────── */
/** 菜单项：只返回可操作项；供资源管理器右键菜单的初始聚焦与方向键导航复用。 */
G.explorerMenuItems = function explorerMenuItems(container) {
  if (container === null || container === undefined || typeof container.querySelectorAll !== 'function') return []
  return Array.from(container.querySelectorAll('[role="menuitem"]:not([disabled]),[role="menuitemradio"]:not([disabled]),[role="menuitemcheckbox"]:not([disabled])')).filter((node) => node !== null && node !== undefined && node.hidden !== true)
}

/** 右键菜单方向键/Home/End 导航，循环移动并跳过 disabled 项。 */
G.explorerMenuMove = function explorerMenuMove(container, event) {
  if (event === null || event === undefined) return false
  const items = G.explorerMenuItems(container)
  if (items.length === 0) return false
  const doc = container.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const index = items.indexOf(doc?.activeElement)
  let next = -1
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length
  else if (event.key === 'ArrowUp') next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else return false
  if (typeof event.preventDefault === 'function') event.preventDefault()
  if (typeof event.stopPropagation === 'function') event.stopPropagation()
  if (typeof items[next]?.focus === 'function') items[next].focus()
  return true
}

/** 资源管理器右键菜单：打开聚焦首项，方向键移动，Esc 关闭，关闭后焦点归还触发控件。 */
G.useExplorerMenuFocus = function useExplorerMenuFocus(menu, menuRef, triggerRef, onClose) {
  useEffect(() => {
    if (!menu) return undefined
    const node = menuRef?.current ?? null
    const doc = node?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    const previous = triggerRef?.current ?? doc?.activeElement ?? null
    let timer = null
    if (node !== null) {
      timer = window.setTimeout(() => {
        const items = G.explorerMenuItems(menuRef?.current)
        if (items.length > 0 && typeof items[0].focus === 'function') items[0].focus()
      }, 0)
    }
    const onKey = (event) => {
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        onClose?.()
        return
      }
      G.explorerMenuMove(menuRef?.current, event)
    }
    if (node !== null && typeof node.addEventListener === 'function') node.addEventListener('keydown', onKey)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      if (node !== null && typeof node.removeEventListener === 'function') node.removeEventListener('keydown', onKey)
      /* 因失焦（⌘Tab / 点其他应用）关闭菜单时不要把焦点抢回 IDE；document.hasFocus 缺失的测试环境保持旧行为 */
      if (doc?.hasFocus?.() !== false && previous !== null && previous !== undefined && typeof previous.focus === 'function'
        && (typeof doc?.contains !== 'function' || doc.contains(previous))) previous.focus()
    }
  }, [menu])
}

G.Explorer = function Explorer(props) {
  const t = G.useT()
  const root = props.root
  const [dirs, setDirs] = useState({})
  const [expanded, setExpanded] = useState({})
  const [selected, setSelected] = useState(() => (props.activePath ? { path: props.activePath, kind: 'file' } : null))
  const [multi, setMulti] = useState([])
  const [clipboard, setClipboard] = useState(null)
  const [dragTarget, setDragTarget] = useState(null)
  const internalDragRef = useRef(null)
  const [menu, setMenu] = useState(null)
  const [menuError, setMenuError] = useState('')
  const [notice, setNotice] = useState('')
  const containerRef = useRef(null)
  const bodyRef = useRef(null)
  const menuRef = useRef(null)
  const menuTriggerRef = useRef(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(560)
  /* 切工作区时旧请求可能后到：只认发起请求那一刻的 root，否则会把旧项目文件回填成「幽灵条目」 */
  const rootRef = useRef(root)
  const rootGenerationRef = useRef(0)
  if (rootRef.current !== root) {
    rootRef.current = root
    rootGenerationRef.current += 1
  }
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const selectionRootRef = useRef(root)
  const flatRows = useMemo(() => G.explorerBuildRows(dirs, expanded, t), [dirs, expanded, t])
  const entryRows = useMemo(() => flatRows.filter((row) => row.type === 'entry'), [flatRows])
  const kindByPathRef = useRef(new Map())
  const problems = G.useProblems()
  /* 目录里含改动的文件 → 目录也给个提示点 */
  const changedDirs = useMemo(() => {
    const set = new Set()
    const statuses = props.gitStatuses
    if (statuses !== null && typeof statuses === 'object') {
      for (const path of Object.keys(statuses)) {
        const parts = path.split('/')
        parts.pop()
        let dir = ''
        for (const part of parts) {
          if (part === '') continue
          dir = dir === '' ? part : `${dir}/${part}`
          set.add(dir)
        }
      }
    }
    return set
  }, [props.gitStatuses])

  const refreshQueueRef = useRef(null)
  const fetchDir = useCallback(async (key, requestedRoot, generation, path) => {
    const isCurrent = () => rootRef.current === requestedRoot && rootGenerationRef.current === generation
    if (!isCurrent()) return
    // 已有内容时后台静默刷新：不要把整棵树换成 loading（否则每次保存都会闪一下）
    setDirs((current) => {
      const existing = current[path]
      if (existing !== undefined && Array.isArray(existing.entries)) {
        return { ...current, [path]: { ...existing, refreshing: true } }
      }
      return { ...current, [path]: { status: 'loading', entries: [] } }
    })
    try {
      const value = await G.api('fs.list', { root: requestedRoot, path })
      if (!isCurrent()) return
      setDirs((current) => ({ ...current, [path]: { status: 'ready', entries: value.entries, truncated: value.truncated === true, total: value.total } }))
    } catch (error) {
      if (!isCurrent()) return
      setDirs((current) => {
        const existing = current[path]
        return { ...current, [path]: { ...(existing ?? {}), status: 'error', entries: Array.isArray(existing?.entries) ? existing.entries : [], error: G.errorText(error) } }
      })
    }
  }, [])

  const loadDir = useCallback((path) => {
    const generation = rootGenerationRef.current
    if (root !== rootRef.current) return Promise.resolve()
    if (refreshQueueRef.current === null || refreshQueueRef.current.generation !== generation) {
      refreshQueueRef.current = { generation, run: G.createKeyedRefreshQueue(fetchDir) }
    }
    return refreshQueueRef.current.run(path, root, generation, path)
  }, [root, fetchDir])

  useEffect(() => {
    setDirs({})
    setExpanded({})
    setSelected(null)
    setMulti([])
    setClipboard(null)
    selectionRootRef.current = root
    kindByPathRef.current.clear()
    if (root) void loadDir('')
  }, [root, loadDir])

  /* 刷新已加载过的所有目录（根 + 展开过的子目录），而不是只刷根目录：
     用户在系统 Finder 里新建/改名/删除文件后，点刷新也能看到子目录里的变化。 */
  const refreshAll = useCallback(() => {
    const paths = Object.keys(dirsRef.current)
    if (paths.length === 0) return
    for (const path of paths) void loadDir(path)
  }, [loadDir])

  /* 从别的 App（Finder/终端）切回IDE编程时，自动刷新已加载目录，不需要手动点刷新。 */
  useEffect(() => {
    if (!root) return undefined
    let timer = null
    const scheduleRefresh = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        refreshAll()
      }, 180)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') scheduleRefresh()
    }
    window.addEventListener('focus', scheduleRefresh)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      window.removeEventListener('focus', scheduleRefresh)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [root, refreshAll])

  // 刷新令牌：重新读取已展开过的目录，保留展开状态
  const dirsRef = useRef(dirs)
  dirsRef.current = dirs
  useEffect(() => {
    if (!root || props.refreshToken === undefined) return
    if (Object.keys(dirsRef.current).length === 0) return
    for (const path of Object.keys(dirsRef.current)) void loadDir(path)
  }, [props.refreshToken, root, loadDir])

  useEffect(() => {
    if (props.activePath) setSelected({ path: props.activePath, kind: 'file' })
  }, [props.activePath])

  useEffect(() => {
    if (menu === null) return undefined
    const close = () => setMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [menu])

  G.useExplorerMenuFocus(menu, menuRef, menuTriggerRef, () => setMenu(null))

  const toggleDir = (path) => {
    setSelected({ path, kind: 'dir' })
    setExpanded((current) => {
      const next = { ...current, [path]: !current[path] }
      return next
    })
    if (dirs[path] === undefined || dirs[path].status === 'error') void loadDir(path)
  }

  const selectedDir = () => {
    if (selected === null) return ''
    return selected.kind === 'dir' ? selected.path : projectDirOf(selected.path)
  }

  const selectedPaths = () => (multi.length > 0 ? multi.slice() : selected === null ? [] : [selected.path])

  const copySelection = (paths) => {
    if (!Array.isArray(paths) || paths.length === 0) return
    const entries = paths.filter((path) => typeof path === 'string' && path !== '')
    if (entries.length === 0) return
    setClipboard({ entries })
    setMenuError('')
    /* 同时写入系统剪贴板（file URL / alias 列表）：另一个IDE编程实例或 Finder 可以直接粘贴 */
    void G.api('fs.copyToSystemClipboard', { root, from: entries }).catch((copyError) => {
      /* 内置剪贴板照旧可用，但系统剪贴板没写进去时要说一声：否则去 Finder 粘贴什么也没有。 */
      setMenuError(G.errorText(copyError))
    })
  }

  /* 内置剪贴板（IDE 内复制/剪切）优先；没有时读系统剪贴板里的文件/文件夹路径（Finder/资源管理器复制）。 */
  const pasteInto = async (dir) => {
    const target = typeof dir === 'string' ? dir : ''
    if (clipboard !== null && clipboard.entries.length > 0) {
      try {
        const result = await G.api('fs.copy', { root, from: clipboard.entries, to: target })
        const failed = Array.isArray(result?.failed) ? result.failed : []
        setMenuError(failed.length > 0 ? String(failed[0]?.error ?? '') : '')
        await loadDir(target)
        await loadDir('')
        props.onChanged?.()
      } catch (error) {
        setMenuError(G.errorText(error))
      }
      return
    }
    try {
      const result = await G.api('fs.pasteClipboard', { root, to: target })
      const copied = Array.isArray(result?.copied) ? result.copied : []
      const failed = Array.isArray(result?.failed) ? result.failed : []
      if (copied.length > 0) {
        setMenuError('')
        await loadDir(target)
        await loadDir('')
        props.onChanged?.()
        showNotice(t('explorer.pasteDone').replace('{count}', String(copied.length)))
      } else {
        setMenuError(String(failed[0]?.error ?? t('explorer.pasteEmpty')))
      }
    } catch (error) {
      if (error?.code === 'clipboard-empty') showNotice(t('explorer.pasteEmpty'))
      else setMenuError(G.errorText(error))
    }
  }

  /* 切到 Finder/资源管理器复制文件时 IDE 会失焦：清掉内置剪贴板，避免 Cmd+V 粘到旧的 IDE 内复制内容 */
  useEffect(() => {
    const clear = () => setClipboard(null)
    window.addEventListener('blur', clear)
    return () => window.removeEventListener('blur', clear)
  }, [])

  const selectRoot = () => {
    containerRef.current?.focus?.()
    setMulti([])
    setSelected({ path: '', kind: 'dir' })
  }

  /** 内部拖拽目标目录：拖到文件行 = 其父目录；拖到文件夹/空白 = 文件夹/根目录。 */
  const internalDropTargetDir = (target) => {
    const row = target instanceof Element ? target.closest('[data-edrv-path]') : null
    if (row === null) return ''
    const path = row.getAttribute('data-edrv-path') ?? ''
    const kind = row.getAttribute('data-kind')
    return kind === 'dir' ? path : projectDirOf(path)
  }

  /** 把资源管理器里拖拽的条目移动到目标目录（根目录传 ''）。 */
  const moveEntries = async (paths, targetDir) => {
    const requestedRoot = root
    const generation = rootGenerationRef.current
    const isCurrent = () => mountedRef.current && rootRef.current === requestedRoot && rootGenerationRef.current === generation
    const list = (Array.isArray(paths) ? paths : []).filter((path) => typeof path === 'string' && path !== '')
    const movable = list.filter((path) => {
      if (path === targetDir) return false
      if (targetDir !== '' && targetDir.startsWith(`${path}/`)) return false
      return true
    })
    if (movable.length === 0) return
    showNotice(G.t('files.moving', { n: movable.length }))
    const failed = []
    let moved = 0
    let last = null
    for (const path of movable) {
      const base = path.split('/').filter(Boolean).pop() ?? path
      const nextPath = targetDir === '' ? base : `${targetDir}/${base}`
      if (nextPath === path) continue
      try {
        await G.api('fs.rename', { root: requestedRoot, path, nextPath })
        if (!isCurrent()) return
        moved += 1
        last = { path: nextPath, kind: kindByPathRef.current.get(path) ?? 'file' }
        /* [本地补丁] 上游没回传移动前的路径，App 侧的标签/编辑缓冲是按 path 索引的，
           不通知就会留下一堆指向旧路径的死标签。 */
        props.onMoved?.(path, nextPath)
      } catch (error) {
        if (!isCurrent()) return
        failed.push(`${path}：${G.errorText(error)}`)
      }
    }
    const dirsToRefresh = new Set(['', targetDir])
    for (const path of movable) dirsToRefresh.add(projectDirOf(path))
    for (const dir of dirsToRefresh) void loadDir(dir)
    props.onChanged?.()
    if (last !== null) {
      setMulti([])
      setSelected(last)
      if (last.kind === 'dir') setExpanded((current) => ({ ...current, [last.path]: true }))
    }
    if (moved > 0) showNotice(failed.length > 0 ? G.t('files.movedWithFailures', { n: moved, f: failed.length }) : G.t('files.moved', { n: moved }))
    else if (failed.length > 0) showNotice(G.t('files.moveFailed', { name: failed[0] }))
  }

  const noticeRef = useRef(0)
  const showNotice = (text) => {
    setNotice(text)
    noticeRef.current += 1
    const token = noticeRef.current
    window.setTimeout(() => {
      if (noticeRef.current === token) setNotice('')
    }, 3200)
  }

  const readFileBase64 = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result ?? '')
      const comma = text.indexOf(',')
      resolve(comma >= 0 ? text.slice(comma + 1) : '')
    }
    reader.onerror = () => reject(reader.error ?? new Error(t('files.readFailed')))
    reader.readAsDataURL(file)
  })

  /** 把系统剪贴板 / Finder 拖入的文件写入目标目录。@returns 是否接管了这次事件 */
  const uploadFiles = async (fileList, dir) => {
    const requestedRoot = root
    const generation = rootGenerationRef.current
    const isCurrent = () => mountedRef.current && rootRef.current === requestedRoot && rootGenerationRef.current === generation
    const files = Array.from(fileList ?? []).filter((file) => file !== null && typeof file === 'object' && typeof file.size === 'number')
    if (files.length === 0) return false
    const total = files.reduce((sum, file) => sum + (file.size || 0), 0)
    /* 上限与 Host 一致：单个文件 40MB；请求体 64MB 按 base64 后大小预检，免得白读一遍 */
    const oversized = files.find((file) => file.size > 40 * 1024 * 1024)
    if (oversized !== undefined) {
      showNotice(G.t('files.tooLarge', { mb: Math.round(oversized.size / 1024 / 1024), name: oversized.name || 'file' }))
      return true
    }
    const encoded = Math.ceil(total / 3) * 4 + files.reduce((sum, file) => sum + (typeof file.name === 'string' ? file.name.length * 6 : 0) + 64, 0) + 256
    if (encoded > 64 * 1024 * 1024) {
      showNotice(G.t('files.batchTooLarge', { mb: Math.ceil(encoded / 1024 / 1024) }))
      return true
    }
    const targetDir = typeof dir === 'string' ? dir : ''
    showNotice(G.t('files.writing', { n: files.length }))
    try {
      const payload = []
      for (const file of files) {
        payload.push({ name: file.name !== '' ? file.name : 'file', data: await readFileBase64(file) })
        if (!isCurrent()) return true
      }
      if (!isCurrent()) return true
      const result = await G.api('fs.upload', { root: requestedRoot, dir: targetDir, files: payload })
      if (!isCurrent()) return true
      const written = Array.isArray(result?.written) ? result.written : []
      const failed = Array.isArray(result?.failed) ? result.failed : []
      await loadDir(targetDir)
      await loadDir('')
      props.onChanged?.()
      /* 批量里个别文件失败（超大/写入失败）时 Host 返回部分成功，必须把原因给用户看，
         否则拖进去 5 个只出现 4 个，没有任何提示。 */
      if (failed.length > 0) showNotice(G.t('files.pasteFailed', { error: String(failed[0]?.error ?? failed[0]?.name ?? '') }))
    } catch (error) {
      showNotice(G.t('files.pasteFailed', { error: G.errorText(error) }))
    }
    return true
  }

  /** 拖放目标所在的目录（拖到文件行 → 其父目录；拖到文件夹行 → 该文件夹）。 */
  const dropTargetDir = (target) => {
    const element = target instanceof Element ? target.closest('[data-edrv-path]') : null
    if (element === null) return selectedDir()
    const path = element.getAttribute('data-edrv-path') ?? ''
    if (path === '') return ''
    const kind = element.getAttribute('data-kind')
    return kind === 'dir' ? path : projectDirOf(path)
  }

  const revealPath = (path) => {
    void G.api('fs.reveal', { root, path }).catch((error) => setMenuError(G.errorText(error)))
  }

  const rememberKind = (entry) => {
    try {
      kindByPathRef.current.set(entry.path, entry.kind)
    } catch {
      /* ignore */
    }
  }

  const toggleMulti = (entry) => {
    rememberKind(entry)
    // ⌘/Ctrl+点击：把「当前单选的文件」也并入多选，再切换本次点击项
    setMulti((current) => {
      const base = current.length > 0
        ? current
        : selected !== null && selected.path !== entry.path && selected.path !== undefined
          ? [selected.path]
          : []
      return base.includes(entry.path) ? base.filter((item) => item !== entry.path) : [...base, entry.path]
    })
    setSelected({ path: entry.path, kind: entry.kind })
  }

  const selectRangeTo = (entry) => {
    for (const row of entryRows) kindByPathRef.current.set(row.entry.path, row.entry.kind)
    if (selected === null) {
      setMulti([entry.path])
      return
    }
    const from = entryRows.findIndex((row) => row.entry.path === selected.path)
    const to = entryRows.findIndex((row) => row.entry.path === entry.path)
    if (from === -1 || to === -1) {
      setMulti([entry.path])
      return
    }
    const [start, end] = from <= to ? [from, to] : [to, from]
    setMulti(entryRows.slice(start, end + 1).map((row) => row.entry.path))
  }

  const openContextMenu = (event, entry) => {
    event.preventDefault()
    event.stopPropagation()
    const inside = multi.includes(entry.path)
    const paths = inside && multi.length > 0 ? multi.slice() : [entry.path]
    if (!(inside && multi.length > 1)) setMulti([entry.path])
    setSelected({ path: entry.path, kind: entry.kind })
    const entries = paths.map((path) => {
      const remembered = kindByPathRef.current.get(path)
      const row = entryRows.find((item) => item.entry.path === path)
      return { path, kind: remembered ?? (row === undefined ? 'file' : row.entry.kind) }
    })
    kindByPathRef.current.set(entry.path, entry.kind)
    const pos = clampMenuPosition(event.clientX, event.clientY, 240, 320)
    menuTriggerRef.current = event.currentTarget ?? null
    setMenu({ x: pos.x, y: pos.y, path: entry.path, kind: entry.kind, entries })
  }

  const renderEntryRow = (row) => {
    const entry = row.entry
    const depth = row.depth
    const isDir = row.isDir
    const isExpanded = row.isExpanded
    const status = props.gitStatuses?.[entry.path]
    return h(
      'button',
      {
        key: entry.path,
        type: 'button',
        className: 'ide-tree-row',
        'data-selected': multi.length > 0 ? (multi.includes(entry.path) ? '' : undefined) : selected !== null && selected.path === entry.path ? '' : undefined,
        'data-kind': entry.kind,
        'data-git-status': status !== undefined ? status : undefined,
        /* 给 dsh-drag-ref 用：把资源管理器行变成可拖拽的 @ 引用来源 */
        'data-edrv-path': entry.path,
        'data-drop': isDir && dragTarget === entry.path ? '' : undefined,
        'aria-expanded': isDir ? (isExpanded ? 'true' : 'false') : undefined,
        draggable: true,
        style: { paddingLeft: 8 + depth * 14 },
        title: entry.path,
        onClick: (event) => {
          containerRef.current?.focus?.()
          rememberKind(entry)
          if (event.metaKey || event.ctrlKey) {
            event.preventDefault()
            toggleMulti(entry)
            return
          }
          if (event.shiftKey) {
            event.preventDefault()
            selectRangeTo(entry)
            return
          }
          setMulti([])
          setSelected({ path: entry.path, kind: entry.kind })
          if (isDir) toggleDir(entry.path)
          else props.onOpenFile?.(entry.path, { preview: true })
        },
        onDoubleClick: () => {
          if (!isDir) props.onOpenFile?.(entry.path, { preview: false })
        },
        onDragStart: (event) => {
          rememberKind(entry)
          const dragPaths = multi.length > 0 && multi.includes(entry.path) ? multi.slice() : [entry.path]
          internalDragRef.current = dragPaths
          try {
            if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
              event.dataTransfer.effectAllowed = 'copyMove'
              event.dataTransfer.setData(IDE_EXPLORER_MOVE_TYPE, JSON.stringify({ paths: dragPaths }))
            }
          } catch {
            /* ignore */
          }
        },
        onDragEnd: () => {
          internalDragRef.current = null
          setDragTarget(null)
        },
        onContextMenu: (event) => openContextMenu(event, entry),
      },
      h(
        'span',
        { className: 'ide-tree-chevron' },
        isDir ? h(G.Icon, { name: isExpanded ? 'chevron-down' : 'chevron-right', size: 12 }) : null,
      ),
      /* dsh-drag-ref 用非空的 .edrv-tree-chev 文本判断「这是文件夹」 */
      isDir ? h('span', { className: 'edrv-tree-chev', style: { display: 'none' } }, '▸') : null,
      h('span', { className: 'ide-tree-icon' }, h(G.Icon, { name: isDir ? (isExpanded ? 'folder-open' : 'folder') : 'file', size: 14 })),
      h('span', { className: 'ide-tree-name' }, entry.name),
      isDir && changedDirs.has(entry.path) ? h('span', { className: 'ide-tree-problem', 'data-level': 'dir', title: t('explorer.changedDir') }) : null,
      !isDir && problems[entry.path] !== undefined
        ? h('span', {
            className: 'ide-tree-problem',
            'data-level': problems[entry.path].errors > 0 ? undefined : 'warning',
            title: `${problems[entry.path].errors} error(s), ${problems[entry.path].warnings} warning(s)`,
          })
        : null,
      status ? h('span', { className: 'ide-tree-badge', title: status }, status) : null,
    )
  }

  const renderRow = (row) => {
    if (row.type === 'entry') return renderEntryRow(row)
    if (row.type === 'loading') {
      return h('div', { key: row.key, className: 'ide-hint', style: { padding: '4px 12px', display: 'flex', gap: 8, alignItems: 'center', height: 24, boxSizing: 'border-box' } }, h(G.Spinner), t('explorer.loading'))
    }
    if (row.type === 'error') return h('div', { key: row.key, className: 'ide-error-banner' }, row.text)
    return h('div', { key: row.key, className: 'ide-hint', style: { padding: '4px 12px', height: 24, boxSizing: 'border-box' } }, row.text)
  }

  const measureViewport = useCallback(() => {
    const body = bodyRef.current
    if (body === null || body === undefined) return
    const height = Number(body.clientHeight) || 0
    if (height > 0) setViewportH((previous) => (Math.abs(previous - height) < 1 ? previous : height))
    const next = Math.max(0, Number(body.scrollTop) || 0)
    setScrollTop((previous) => (Math.abs(previous - next) < 1 ? previous : next))
  }, [])

  useEffect(() => {
    const body = bodyRef.current
    if (body !== null && body !== undefined) body.scrollTop = 0
    setScrollTop(0)
    measureViewport()
  }, [measureViewport, root])

  useEffect(() => {
    measureViewport()
  }, [measureViewport, dirs, expanded])

  useEffect(() => {
    const body = bodyRef.current
    if (body === null || body === undefined) return undefined
    const onResize = () => measureViewport()
    window.addEventListener('resize', onResize)
    let observer = null
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(onResize)
      observer.observe(body)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      if (observer !== null) observer.disconnect()
    }
  }, [measureViewport, root])

  const virtual = G.explorerVirtualRange(flatRows.length, scrollTop, viewportH, 24, 6)
  const visibleRows = flatRows.slice(virtual.start, virtual.end)
  const topPad = virtual.start * 24
  const bottomPad = Math.max(0, (flatRows.length - virtual.end) * 24)

  const deleteSelected = () => {
    if (selectionRootRef.current !== root) return
    for (const path of selectedPaths()) {
      if (typeof path === 'string' && path !== '') props.onDelete?.(path)
    }
  }

  return h(
    'div',
    {
      ref: containerRef,
      style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, outline: 'none' },
      tabIndex: 0,
      onPaste: (event) => {
        const files = event.clipboardData?.files
        if (files !== undefined && files !== null && files.length > 0) {
          event.preventDefault()
          event.stopPropagation()
          void uploadFiles(files, selectedDir())
          return
        }
        /* 系统剪贴板里复制的是文件/文件夹时，Chromium 的 paste 事件拿不到 files，走 Host 读剪贴板路径 */
        const types = event.clipboardData?.types
        if (types !== undefined && types !== null && (Array.from(types).includes('Files') || Array.from(types).includes('text/uri-list'))) {
          event.preventDefault()
          event.stopPropagation()
          void pasteInto(selectedDir())
        }
      },
      onDragOver: (event) => {
        const types = event.dataTransfer?.types
        if (types === undefined || types === null) return
        const list = Array.from(types)
        if (list.includes(IDE_EXPLORER_MOVE_TYPE)) {
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'move'
          setDragTarget(internalDropTargetDir(event.target))
          return
        }
        if (!list.includes('Files')) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'copy'
      },
      onDragLeave: (event) => {
        if (event.currentTarget instanceof Node && event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        setDragTarget(null)
      },
      onDrop: (event) => {
        const types = event.dataTransfer?.types
        if (types !== undefined && types !== null && Array.from(types).includes(IDE_EXPLORER_MOVE_TYPE)) {
          event.preventDefault()
          event.stopPropagation()
          const paths = internalDragRef.current
          internalDragRef.current = null
          const targetDir = internalDropTargetDir(event.target)
          setDragTarget(null)
          void moveEntries(paths, targetDir)
          return
        }
        const files = event.dataTransfer?.files
        if (files === undefined || files === null || files.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        void uploadFiles(files, dropTargetDir(event.target))
      },
      onClick: (event) => {
        /* 点击资源管理器空白处：选中根目录，而不是保留上一次选中的文件/文件夹 */
        if (!(event.target instanceof Element)) return
        if (event.target.closest('[data-edrv-path]') !== null) return
        if (event.target.closest('.ide-panel-head, button, input, textarea, [role="menu"]') !== null) return
        selectRoot()
      },
      onKeyDown: (event) => {
        const target = event.target
        if (target !== null && target !== undefined && target !== event.currentTarget && typeof target.closest === 'function') {
          if (target.closest('.ide-tree-row') === null && target.closest('button, input, textarea, select, [role="menu"], [role="menuitem"], [contenteditable="true"], .ide-menu, .ide-panel-head') !== null) return
        }
        const currentSelection = selectionRootRef.current === root ? selected : null
        const deletable = selectionRootRef.current === root && (multi.length > 0 || (currentSelection !== null && currentSelection.path !== ''))
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
          if (entryRows.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          containerRef.current?.focus?.()
          /* 行对象是 explorerBuildRows 的行：路径/类型挂在 row.entry 上，读 row.path 永远是 undefined。 */
          const currentIndex = currentSelection === null ? -1 : entryRows.findIndex((row) => row.entry.path === currentSelection.path)
          const step = event.key === 'ArrowDown' ? 1 : -1
          const nextIndex = event.key === 'Home' ? 0
            : event.key === 'End' ? entryRows.length - 1
            : Math.max(0, Math.min(entryRows.length - 1, (currentIndex < 0 ? (step > 0 ? -1 : entryRows.length) : currentIndex) + step))
          const nextRow = entryRows[nextIndex]
          setMulti([])
          setSelected({ path: nextRow.entry.path, kind: nextRow.entry.kind })
          const body = bodyRef.current
          if (body !== null && body !== undefined) {
            const flatIndex = flatRows.findIndex((row) => row.type === 'entry' && row.entry.path === nextRow.entry.path)
            const top = Math.max(0, flatIndex) * 24
            const viewTop = Number(body.scrollTop) || 0
            const viewH = Number(body.clientHeight) || 0
            if (top < viewTop) body.scrollTop = top
            else if (top + 24 > viewTop + viewH) body.scrollTop = top + 24 - viewH
            measureViewport()
          }
          return
        }
        if (event.key === 'Enter') {
          if (G.isImeEnter(event) || currentSelection === null || currentSelection.path === '') return
          event.preventDefault()
          /* Enter 在资源管理器里是打开/展开；重命名交给 F2。 */
          if (currentSelection.kind === 'dir') toggleDir(currentSelection.path)
          else props.onOpenFile?.(currentSelection.path)
          return
        }
        if (event.key === 'F2' && currentSelection !== null && currentSelection.path !== '') {
          event.preventDefault()
          if (multi.length > 1) showNotice(G.t('files.f2Multi', { path: currentSelection.path }))
          props.onRename?.(currentSelection.path)
          return
        }
        const mod = event.metaKey || event.ctrlKey
        if (!mod || event.altKey) {
          if (event.key === 'Delete' && deletable) {
            event.preventDefault()
            deleteSelected()
          }
          return
        }
        const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
        if (key === 'c') {
          event.preventDefault()
          copySelection(selectedPaths())
        } else if (key === 'v') {
          event.preventDefault()
          void pasteInto(selectedDir())
        } else if (key === 'backspace' || event.key === 'Delete') {
          event.preventDefault()
          if (deletable) deleteSelected()
        }
      },
    },
    h(
      'div',
      { className: 'ide-panel-head' },
      h('span', { className: 'ide-panel-head-title' }, t('activity.explorer')),
      multi.length > 1 ? h('span', { className: 'ide-badge' }, String(multi.length)) : null,
      h(G.IconButton, { title: t('explorer.newFile'), onClick: () => props.onNewFile?.(selectedDir()) }, h(G.Icon, { name: 'plus', size: 14 })),
      h(G.IconButton, { title: t('explorer.newFolder'), onClick: () => props.onNewFolder?.(selectedDir()) }, h(G.Icon, { name: 'folder', size: 14 })),
      h(G.IconButton, { title: t('explorer.refresh'), onClick: () => refreshAll() }, h(G.Icon, { name: 'refresh', size: 13 })),
    ),
    notice !== ''
      ? h('div', { className: 'ide-explorer-notice', title: notice }, notice)
      : null,
    h(
      'div',
      {
        ref: bodyRef,
        className: 'ide-panel-body ide-scroll',
        'data-drop-root': dragTarget === '' ? '' : undefined,
        /* 58b-drag-ref 用这个属性判断「拖动发生在资源管理器内」，别当放错位置报错 */
        'data-ide-explorer': '',
        onScroll: measureViewport,
        onContextMenu: (event) => {
          try {
            if (event.target !== null && event.target !== undefined && typeof event.target.closest === 'function' && event.target.closest('.ide-tree-row') !== null) return
          } catch {
            /* ignore */
          }
          if (!root) return
          event.preventDefault()
          event.stopPropagation()
          setMulti([])
          setSelected(null)
          menuTriggerRef.current = containerRef.current
          const pos = clampMenuPosition(event.clientX, event.clientY, 180, 200)
          setMenu({ x: pos.x, y: pos.y, path: '', kind: 'dir', entries: [], blank: true })
        },
      },
      menuError !== ''
        ? h('div', { className: 'ide-error-banner' }, h(G.Icon, { name: 'warn', size: 13 }), h('span', { style: { flex: '1 1 auto' } }, menuError), h(G.IconButton, { title: t('common.close'), onClick: () => setMenuError('') }, h(G.Icon, { name: 'close', size: 11 })))
        : null,
      root
        ? h(
            'div',
            { className: 'ide-tree' },
            topPad > 0 ? h('div', { key: '__top', style: { height: topPad, flex: '0 0 auto' }, 'aria-hidden': 'true' }) : null,
            visibleRows.map(renderRow),
            bottomPad > 0 ? h('div', { key: '__bottom', style: { height: bottomPad, flex: '0 0 auto' }, 'aria-hidden': 'true' }) : null,
          )
        : h(G.Empty, { icon: 'folder', title: t('explorer.openProjectFirst') }),
    ),
    menu === null
      ? null
      : (() => {
          if (menu.blank === true) {
            const closeBlank = (fn) => () => {
              setMenu(null)
              fn()
            }
            return G.portal(h(
              'div',
              {
                ref: menuRef,
                className: 'ide-menu',
                role: 'menu',
                tabIndex: -1,
                style: { left: menu.x, top: menu.y, position: 'fixed', minWidth: 180 },
                onMouseDown: (event) => event.stopPropagation(),
              },
              h(G.MenuItem, { icon: 'plus', label: t('explorer.newFile'), onClick: closeBlank(() => props.onNewFile?.('')) }),
              h(G.MenuItem, { icon: 'folder', label: t('explorer.newFolder'), onClick: closeBlank(() => props.onNewFolder?.('')) }),
              h(G.MenuItem, { icon: 'folder-open', label: t('explorer.paste'), onClick: closeBlank(() => void pasteInto('')) }),
              h(G.MenuItem, { icon: 'refresh', label: t('explorer.refresh'), onClick: closeBlank(() => refreshAll()) }),
              h(G.MenuItem, { icon: 'files', label: t('explorer.collapseAll'), onClick: closeBlank(() => setExpanded({})) }),
              h(G.MenuItem, { icon: 'folder-open', label: t('explorer.revealInFinder'), onClick: closeBlank(() => revealPath('')) }),
            ))
          }
          const entries = Array.isArray(menu.entries) && menu.entries.length > 0 ? menu.entries : [{ path: menu.path, kind: menu.kind }]
          const files = entries.filter((item) => item.kind === 'file')
          const single = entries.length === 1
          const targetDir = entries.length === 1 && menu.kind === 'dir' ? menu.path : projectDirOf(menu.path)
          const closeAnd = (fn) => () => {
            setMenu(null)
            fn()
          }
          return G.portal(h(
            'div',
            {
              ref: menuRef,
              className: 'ide-menu',
              role: 'menu',
              tabIndex: -1,
              style: { left: menu.x, top: menu.y, position: 'fixed' },
              onMouseDown: (event) => event.stopPropagation(),
            },
            single && menu.kind === 'dir'
              ? h(G.MenuItem, { icon: 'plus', label: t('explorer.newFile'), onClick: closeAnd(() => props.onNewFile?.(menu.path)) })
              : null,
            single && menu.kind === 'dir'
              ? h(G.MenuItem, { icon: 'folder', label: t('explorer.newFolder'), onClick: closeAnd(() => props.onNewFolder?.(menu.path)) })
              : null,
            entries.length === 2 && files.length === 2 && files.every((item) => item.kind === 'file')
              ? h(G.MenuItem, {
                  icon: 'code',
                  label: t('explorer.compareSelected'),
                  onClick: closeAnd(() => props.onCompareFiles?.(files[0].path, files[1].path)),
                })
              : null,
            h(G.MenuItem, { icon: 'files', label: t('explorer.copy'), onClick: closeAnd(() => copySelection(entries.map((item) => item.path))) }),
            h(G.MenuItem, { icon: 'folder-open', label: t('explorer.paste'), onClick: closeAnd(() => void pasteInto(targetDir)) }),
            single
              ? h(G.MenuItem, { icon: 'folder-open', label: t('explorer.revealInFinder'), onClick: closeAnd(() => revealPath(menu.path)) })
              : null,
            single && menu.path !== ''
              ? h(G.MenuItem, { icon: 'pencil', label: t('explorer.rename'), onClick: closeAnd(() => props.onRename?.(menu.path)) })
              : null,
            single
              ? h(G.MenuItem, { icon: 'trash', label: t('explorer.delete'), danger: true, onClick: closeAnd(() => props.onDelete?.(menu.path)) })
              : null,
          ))
        })(),
  )
}

/** 菜单定位：保证不超出视口（右下角靠近边缘时向内收）。 */
function clampMenuPosition(x, y, width, height) {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900
  return {
    x: Math.max(8, Math.min(x, vw - width - 8)),
    y: Math.max(8, Math.min(y, vh - height - 8)),
  }
}

/** 选中路径所在目录（目录本身返回自身）。 */
function projectDirOf(path) {
  if (!path) return ''
  const parts = path.split('/')
  return parts.length > 1 ? parts.slice(0, -1).join('/') : ''
}

G.MenuItem = function MenuItem(props) {
  return h(
    'button',
    {
      type: 'button',
      className: 'ide-menu-item',
      role: props.role ?? 'menuitem',
      'aria-checked': props.checked === true ? 'true' : props.checked === false ? 'false' : undefined,
      tabIndex: -1,
      'data-active': props.active === true ? '' : undefined,
      'data-danger': props.danger ? '' : undefined,
      disabled: props.disabled === true,
      onMouseDown: (event) => event.stopPropagation(),
      onClick: props.onClick,
    },
    props.icon ? h(G.Icon, { name: props.icon, size: 14 }) : null,
    props.label,
  )
}

/* ── 全局搜索（左侧「搜索」面板） ──────────────────────────────────────── */
G.SearchPanel = function SearchPanel(props) {
  const t = G.useT()
  const root = props.root
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [regex, setRegex] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [preserveCase, setPreserveCase] = useState(false)
  const [includeText, setIncludeText] = useState('')
  const [excludeText, setExcludeText] = useState('')
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [status, setStatus] = useState('idle')
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [collapsed, setCollapsed] = useState({})
  const [ignored, setIgnored] = useState(() => new Set())
  const [confirming, setConfirming] = useState(null)
  const [replacing, setReplacing] = useState(false)
  const [replaceError, setReplaceError] = useState('')
  const inputRef = useRef(null)
  const requestRef = useRef(0)
  /* 与当前 render 条件一一对应的结果键：输入/选项/include/exclude 一改，旧结果立即失效 */
  const [resultKey, setResultKey] = useState(null)
  const rootRef = useRef(root)
  rootRef.current = root
  const queryRef = useRef(query)
  queryRef.current = query
  const searchKey = JSON.stringify([root, query.trim(), caseSensitive, regex, wholeWord, includeText, excludeText])

  const focusInput = useCallback(() => {
    const node = inputRef.current
    if (node === null || node === undefined) return
    try {
      node.focus()
      if (typeof node.select === 'function') node.select()
    } catch {
      /* ignore */
    }
  }, [])

  const runSearch = useCallback(async (value) => {
    const text = String(value ?? '').trim()
    if (text === '' || typeof root !== 'string' || root === '') {
      requestRef.current += 1
      setResult(null)
      setResultKey(null)
      setStatus('idle')
      setError('')
      return
    }
    const seq = requestRef.current + 1
    requestRef.current = seq
    const searchRoot = root
    const key = JSON.stringify([searchRoot, text, caseSensitive, regex, wholeWord, includeText, excludeText])
    /* 新搜索开始即作废旧结果：loading 期间不能展示或替换上一轮结果 */
    setResult(null)
    setResultKey(null)
    setStatus('loading')
    setError('')
    try {
      const found = await G.api('fs.search', {
        root: searchRoot,
        query: text,
        options: {
          caseSensitive,
          regex,
          wholeWord,
          include: includeText,
          exclude: excludeText,
          maxFiles: 200,
          maxMatches: 500,
        },
      })
      if (seq !== requestRef.current || rootRef.current !== searchRoot) return
      setResult(found)
      setResultKey(key)
      setStatus('ready')
    } catch (err) {
      if (seq !== requestRef.current || rootRef.current !== searchRoot) return
      setResult(null)
      setResultKey(null)
      setError(G.errorText(err))
      setStatus('error')
    }
  }, [root, caseSensitive, regex, wholeWord, includeText, excludeText])
  const runSearchRef = useRef(runSearch)
  runSearchRef.current = runSearch

  /* 输入防抖搜索（回车立即搜索） */
  useEffect(() => {
    if (typeof root !== 'string' || root === '') return undefined
    const text = query.trim()
    if (text === '') {
      requestRef.current += 1
      setResult(null)
      setResultKey(null)
      setStatus('idle')
      setError('')
      return undefined
    }
    /* 查询条件一旦变化，旧结果立刻作废；320ms 防抖窗口内也不允许按旧结果替换 */
    requestRef.current += 1
    setResult(null)
    setResultKey(null)
    setStatus('loading')
    setError('')
    const timer = window.setTimeout(() => { void runSearch(text) }, 320)
    return () => window.clearTimeout(timer)
  }, [query, runSearch, root])

  /* 搜索条件变化后，之前「忽略的匹配」不再适用 */
  useEffect(() => {
    setIgnored(new Set())
  }, [query, caseSensitive, regex, wholeWord, includeText, excludeText])

  /* 换工作区：旧结果、错误和待确认的替换全部作废，不能把旧项目的查询带到新项目 */
  useEffect(() => {
    requestRef.current += 1
    /* 清掉输入里的旧 query，避免切换 root 后防抖 effect 自动在新 root 上重搜旧词 */
    setQuery('')
    setResult(null)
    setResultKey(null)
    setStatus('idle')
    setError('')
    setReplaceError('')
    setConfirming(null)
    setIgnored(new Set())
  }, [root])

  /* 搜索条件或替换词变了：旧确认摘要已不代表当前请求 */
  useEffect(() => {
    setConfirming(null)
  }, [query, replacement, caseSensitive, regex, wholeWord, preserveCase, includeText, excludeText])

  /* 快捷键/按钮打开搜索面板时聚焦输入框 */
  useEffect(() => {
    if (G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function') return undefined
    return G.bus.on('search:focus', focusInput)
  }, [focusInput])

  useEffect(() => {
    if (props.active === true) focusInput()
  }, [props.active, focusInput])

  const matchKey = useCallback((path, match) => `${path}:${match.line}:${match.column}`, [])

  /* 过滤掉用户手动「忽略」的匹配，并重新汇总数量 */
  const view = useMemo(() => {
    if (result === null || resultKey !== searchKey) return null
    const files = []
    let total = 0
    for (const file of result.files) {
      const matches = file.matches.filter((match) => !ignored.has(matchKey(file.path, match)))
      if (matches.length === 0) continue
      files.push({ path: file.path, matches })
      total += matches.length
    }
    return { ...result, files, total }
  }, [result, resultKey, searchKey, ignored, matchKey])

  const renderedView = G.limitSearchRender(view, 100, 300)
  /* 只有 ready 且结果确实对应当前条件时才允许替换 */
  const resultCurrent = status === 'ready' && result !== null && resultKey === searchKey
  const canReplace = !replacing && resultCurrent && view !== null && view.total > 0
  /* 结果行/文件头内嵌按钮嵌在父级 role=button 内，键盘事件必须停在自身，避免触发父级折叠或打开文件 */
  const innerActionKeyDown = (run) => (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.stopPropagation()
    event.preventDefault()
    run()
  }

  const summary = (() => {
    if (status === 'loading') return t('search.searching')
    if (status === 'error' || view === null) return ''
    if (view.total === 0) return view.truncated === true ? t('search.truncated') : t('search.noResult')
    const base = t('search.summary', { count: view.total, files: view.files.length })
    const skipped = Number(view.skippedLarge ?? 0) + Number(view.skippedBinary ?? 0)
    const hidden = renderedView === null ? 0 : Number(renderedView.renderHidden ?? 0)
    const notes = [
      view.truncated === true ? t('search.truncated') : '',
      skipped > 0 ? t('search.skipped', { count: skipped }) : '',
      hidden > 0 ? t('search.renderLimit', { count: hidden }) : '',
    ].filter(Boolean)
    return notes.length > 0 ? `${base} · ${notes.join(' · ')}` : base
  })()

  const highlight = (match) => {
    const view = G.searchMatchWindow(match)
    if (view.hit === '') return [view.before + view.after]
    return [view.before, h('mark', { key: 'hit', className: 'ide-search-hit' }, view.hit), view.after]
  }

  const applyReplace = useCallback(async (payload) => {
    const targetRoot = payload?.root
    if (typeof targetRoot !== 'string' || targetRoot === '' || replacing || rootRef.current !== targetRoot) return
    setReplacing(true)
    setReplaceError('')
    try {
      const before = await props.onBeforeReplace?.(payload)
      if (rootRef.current !== targetRoot) return
      if (before === false) {
        setReplaceError(t('search.saveBeforeReplaceFailed'))
        return
      }
      const value = await G.api('fs.replace', payload)
      if (rootRef.current !== targetRoot) return
      if (value?.truncated === true) {
        /* 截断前已有文件写盘；先同步打开中的标签，否则它们停留在旧内容并触发保存冲突。 */
        const written = Array.isArray(value?.replacedFiles) ? value.replacedFiles : []
        if (written.length > 0) {
          await props.onFilesChanged?.(written)
          if (rootRef.current !== targetRoot) return
        }
        setReplaceError(t('search.truncated'))
        setIgnored(new Set())
        await runSearchRef.current?.(queryRef.current)
        return
      }
      if (value?.stale === true) {
        /* stale 文件被跳过、其余已写盘：先同步打开中的标签再重搜，避免标签停留在旧内容 */
        const writtenOnStale = Array.isArray(value?.replacedFiles) ? value.replacedFiles : []
        if (writtenOnStale.length > 0) await props.onFilesChanged?.(writtenOnStale)
        if (rootRef.current !== targetRoot) return
        setReplaceError(t('search.stale'))
        setIgnored(new Set())
        await runSearchRef.current?.(queryRef.current)
        return
      }
      const files = Array.isArray(value?.replacedFiles) ? value.replacedFiles : []
      await props.onFilesChanged?.(files)
      if (rootRef.current !== targetRoot) return
      /* 部分文件写失败（二进制/超限/权限/并发改）不能当成功静默收尾，否则确认了全部替换却少改一部分 */
      if (Array.isArray(value?.failed) && value.failed.length > 0) setReplaceError(t('search.replaceFailed'))
      setIgnored(new Set())
      await runSearchRef.current?.(queryRef.current)
    } catch (err) {
      if (rootRef.current === targetRoot) setReplaceError(G.errorText(err))
    } finally {
      setReplacing(false)
    }
  }, [replacing, props.onBeforeReplace, props.onFilesChanged, t])

  const requestReplaceAll = () => {
    if (!canReplace || view === null) return
    setReplaceError('')
    /* 确认框必须绑定发起时的完整请求：工作区/查询/替换词在确认前变化都不能改用它 */
    /* 确认与替换都取完整 view，不取 renderedView：渲染上限只截 DOM，断言「全部替换仍作用于所有结果」必须兑现。
       host 已封顶 200 文件 / 500 匹配，超限的批次会被 search.truncated 单独提示。 */
    setConfirming({
      count: view.total,
      files: view.files.length,
      payload: {
        root,
        query: query.trim(),
        replacement,
        options: { caseSensitive, regex, wholeWord, preserveCase, include: includeText, exclude: excludeText },
        paths: view.files.map((file) => file.path),
        /* 搜索时的内容指纹：确认期间文件被外部改过就跳过该文件，不按漂移的行列硬改 */
        revisions: Object.fromEntries(view.files
          .filter((file) => typeof file.revision === 'string' && file.revision !== '')
          .map((file) => [file.path, file.revision])),
        maxReplacements: view.total,
        /* 面板上被「忽略」的匹配不能被替换，否则确认数 ≠ 实际改动数 */
        dismissed: [...ignored],
      },
    })
  }
  const doReplaceAll = () => {
    const pending = confirming
    setConfirming(null)
    if (pending === null || pending.payload === null || pending.payload === undefined) return
    const payload = pending.payload
    const changed = payload.root !== root
      || payload.query !== query.trim()
      || payload.replacement !== replacement
      || payload.options.caseSensitive !== caseSensitive
      || payload.options.regex !== regex
      || payload.options.wholeWord !== wholeWord
      || payload.options.preserveCase !== preserveCase
      || payload.options.include !== includeText
      || payload.options.exclude !== excludeText
      || payload.dismissed.length !== ignored.size
      || !payload.dismissed.every((key) => ignored.has(key))
    if (changed) return
    /* 确认框停留期间结果被新搜索/条件变化作废，或结果数量已变：不能沿用旧确认数。
       count/files 与载荷同源 view（完整结果集），不能用 renderedView 比较，否则渲染上限必然不等。 */
    if (!canReplace || view === null || view.total !== pending.count || view.files.length !== pending.files) return
    void applyReplace(payload)
  }
  const replaceFile = (file) => {
    if (!canReplace || view === null) return
    if (!view.files.some((item) => item.path === file.path)) return
    void applyReplace({
      root,
      query: query.trim(),
      replacement,
      options: { caseSensitive, regex, wholeWord, preserveCase },
      paths: [file.path],
      dismissed: [...ignored],
    })
  }
  const replaceOne = (path, match) => {
    if (!canReplace || view === null) return
    const file = view.files.find((item) => item.path === path)
    if (file === undefined || !file.matches.some((item) => item.line === match.line && item.column === match.column)) return
    void applyReplace({
      root,
      query: query.trim(),
      replacement,
      options: { caseSensitive, regex, wholeWord, preserveCase },
      /* Host 校验的是实际命中串；match.text 是整行上下文窗口，拿它比较会让单条替换恒判 stale。 */
      target: { path, line: match.line, column: match.column, text: typeof match.matched === 'string' ? match.matched : undefined },
      dismissed: [...ignored],
    })
  }
  const dismiss = (path, match) => {
    setIgnored((current) => {
      const next = new Set(current)
      next.add(matchKey(path, match))
      return next
    })
  }
  const dismissFile = (file) => {
    setIgnored((current) => {
      const source = view?.files.find((item) => item.path === file.path)
      const next = new Set(current)
      for (const match of source?.matches ?? []) next.add(matchKey(file.path, match))
      return next
    })
  }
  const openFirst = () => {
    const file = view?.files?.[0]
    const match = file?.matches?.[0]
    if (file !== undefined && file !== null && match !== undefined && match !== null) {
      props.onOpenFile?.(file.path, match.line, match.column)
    }
  }

  const body = (() => {
    if (typeof root !== 'string' || root === '') {
      return h('div', { className: 'ide-hint', style: { padding: '10px 12px' } }, t('explorer.openProjectFirst'))
    }
    if (error !== '') {
      return h('div', { className: 'ide-error-banner', style: { margin: '8px' } }, h(G.Icon, { name: 'warn', size: 12 }), h('span', null, `${t('search.error')}：${error}`))
    }
    if (status === 'idle') return h('div', { className: 'ide-hint', style: { padding: '10px 12px' } }, t('search.idle'))
    if (status === 'loading') return h('div', { className: 'ide-hint', style: { padding: '10px 12px', display: 'flex', gap: 8, alignItems: 'center' } }, h(G.Spinner), t('search.searching'))
    if (view === null || view.total === 0) {
      const emptyText = view !== null && view.truncated === true ? t('search.truncated') : t('search.noResult')
      return h('div', { className: 'ide-hint', style: { padding: '10px 12px' } }, emptyText)
    }
    return h(
      'div',
      { className: 'ide-search-results' },
      ...(renderedView === null ? [] : renderedView.files).map((file) => {
        const isCollapsed = collapsed[file.path] === true
        const matchesId = `ide-search-file-matches-${encodeURIComponent(file.path)}`
        return h(
          'div',
          { key: file.path, className: 'ide-search-file' },
          h(
            'div',
            {
              className: 'ide-search-file-head',
              /* 保持非按钮容器，避免与内嵌操作按钮形成嵌套 button；折叠开关由内部真实按钮承担键盘与播报 */
              role: 'group',
              'aria-label': file.path,
              onClick: () => setCollapsed((current) => ({ ...current, [file.path]: !isCollapsed })),
            },
            h(
              'button',
              {
                type: 'button',
                className: 'ide-search-file-toggle',
                title: file.path,
                'aria-expanded': isCollapsed ? 'false' : 'true',
                'aria-controls': isCollapsed ? undefined : matchesId,
                onClick: (event) => {
                  event.stopPropagation()
                  setCollapsed((current) => ({ ...current, [file.path]: !isCollapsed }))
                },
              },
              h(G.Icon, { name: isCollapsed ? 'chevron-right' : 'chevron-down', size: 11 }),
              h('span', { className: 'ide-search-file-name' }, G.basename(file.path)),
              h('span', { className: 'ide-search-file-dir' }, G.dirname(file.path)),
              h('span', { className: 'ide-search-file-count' }, String(file.matches.length)),
            ),
            replaceOpen
              ? h(
                  'span',
                  {
                    className: 'ide-search-file-replace',
                    title: t('search.replaceThisFile'),
                    role: 'button',
                    tabIndex: 0,
                    'aria-disabled': canReplace ? undefined : true,
                    onClick: (event) => {
                      event.stopPropagation()
                      event.preventDefault()
                      replaceFile(file)
                    },
                    onKeyDown: innerActionKeyDown(() => replaceFile(file)),
                  },
                  h(G.Icon, { name: 'replace', size: 12 }),
                )
              : null,
            h(
              'span',
              {
                className: 'ide-search-file-dismiss',
                title: t('search.dismissFile'),
                role: 'button',
                tabIndex: 0,
                onClick: (event) => {
                  event.stopPropagation()
                  event.preventDefault()
                  dismissFile(file)
                },
                onKeyDown: innerActionKeyDown(() => dismissFile(file)),
              },
              h(G.Icon, { name: 'close', size: 11 }),
            ),
          ),
          isCollapsed
            ? null
            : h('div', { id: matchesId }, file.matches.map((match, index) =>
                h(
                  'div',
                  {
                    key: `${file.path}:${match.line}:${match.column}:${index}`,
                    className: 'ide-search-match',
                    /* 整行可激活：role=button 才能被读屏识别，空格与 Enter 都要能打开 */
                    role: 'button',
                    tabIndex: 0,
                    title: `${file.path}:${match.line}:${match.column}`,
                    'aria-label': `${file.path}:${match.line}:${match.column}`,
                    onClick: () => props.onOpenFile?.(file.path, match.line, match.column),
                    onKeyDown: (event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      props.onOpenFile?.(file.path, match.line, match.column)
                    },
                  },
                  h('span', { className: 'ide-search-line' }, String(match.line)),
                  h('span', { className: 'ide-search-text' }, ...highlight(match)),
                  h(
                    'span',
                    { className: 'ide-search-match-actions' },
                    replaceOpen
                      ? h(
                          'span',
                          {
                            className: 'ide-search-row-action',
                            title: t('search.replaceOne'),
                            role: 'button',
                            tabIndex: 0,
                            'aria-disabled': canReplace ? undefined : true,
                            onClick: (event) => {
                              event.stopPropagation()
                              event.preventDefault()
                              replaceOne(file.path, match)
                            },
                            onKeyDown: innerActionKeyDown(() => replaceOne(file.path, match)),
                          },
                          h(G.Icon, { name: 'replace', size: 12 }),
                        )
                      : null,
                    h(
                      'span',
                      {
                        className: 'ide-search-row-action',
                        title: t('search.dismiss'),
                        role: 'button',
                        tabIndex: 0,
                        onClick: (event) => {
                          event.stopPropagation()
                          event.preventDefault()
                          dismiss(file.path, match)
                        },
                        onKeyDown: innerActionKeyDown(() => dismiss(file.path, match)),
                      },
                      h(G.Icon, { name: 'close', size: 11 }),
                    ),
                  ),
                ),
              )),
        )
      }),
    )
  })()

  return h(
    'div',
    { className: 'ide-search-panel', style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } },
    h('div', { className: 'ide-panel-head' }, h('span', { className: 'ide-panel-head-title' }, t('activity.search'))),
    h(
      'div',
      { className: 'ide-search-bar' },
      h(
        'div',
        { className: 'ide-search-input-wrap' },
        h(G.Icon, { name: 'search', size: 13 }),
        h('input', {
          ref: inputRef,
          className: 'ide-search-input',
          type: 'text',
          value: query,
          placeholder: t('search.placeholder'),
          spellCheck: false,
          onChange: (event) => setQuery(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              if (G.isImeEnter(event)) return
              event.preventDefault()
              void runSearch(query)
            } else if (event.key === 'Escape') {
              /* 输入法合成中的 Esc 是取消候选词，不是「清空并失焦」：吞掉会毁掉用户正在打的词。 */
              if (G.isImeEnter(event)) return
              event.preventDefault()
              setQuery('')
              inputRef.current?.blur?.()
            }
          },
        }),
        query === ''
          ? null
          : h(G.IconButton, { title: t('search.clear'), onClick: () => { setQuery(''); focusInput() } }, h(G.Icon, { name: 'close', size: 11 })),
        h(
          'span',
          { style: { display: 'inline-flex' } },
          h(G.IconButton, { title: t('search.replaceToggle'), onClick: () => setReplaceOpen((value) => !value) }, h(G.Icon, { name: replaceOpen ? 'chevron-up' : 'chevron-down', size: 12 })),
        ),
      ),
      h(
        'div',
        { className: 'ide-search-toggles' },
        h('button', {
          type: 'button',
          className: 'ide-search-toggle',
          'data-active': caseSensitive ? '' : undefined,
          'aria-pressed': caseSensitive ? 'true' : 'false',
          'aria-label': t('search.caseSensitive'),
          title: t('search.caseSensitive'),
          onClick: () => setCaseSensitive((value) => !value),
        }, 'Aa'),
        h('button', {
          type: 'button',
          className: 'ide-search-toggle',
          'data-active': wholeWord ? '' : undefined,
          'aria-pressed': wholeWord ? 'true' : 'false',
          'aria-label': t('search.wholeWord'),
          title: t('search.wholeWord'),
          onClick: () => setWholeWord((value) => !value),
        }, 'ab'),
        h('button', {
          type: 'button',
          className: 'ide-search-toggle',
          'data-active': regex ? '' : undefined,
          'aria-pressed': regex ? 'true' : 'false',
          'aria-label': t('search.regex'),
          title: t('search.regex'),
          onClick: () => setRegex((value) => !value),
        }, '.*'),
      ),
      replaceOpen
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'ide-search-input-wrap ide-search-replace-row' },
              h(G.Icon, { name: 'pencil', size: 12 }),
              h('input', {
                className: 'ide-search-input',
                type: 'text',
                value: replacement,
                placeholder: t('search.replacePlaceholder'),
                spellCheck: false,
                onChange: (event) => setReplacement(event.target.value),
                onKeyDown: (event) => {
                  if (event.key !== 'Enter') return
                  if (G.isImeEnter(event)) return
                  event.preventDefault()
                  requestReplaceAll()
                },
              }),
              h('button', {
                type: 'button',
                className: 'ide-search-toggle',
                'data-active': preserveCase ? '' : undefined,
                title: t('search.preserveCase'),
                onClick: () => setPreserveCase((value) => !value),
              }, 'AB'),
            ),
            h(
              'div',
              { className: 'ide-search-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'ide-search-action',
                  'data-primary': '',
                  disabled: !canReplace,
                  onClick: requestReplaceAll,
                },
                replacing ? t('search.replacing') : t('search.replaceAll'),
              ),
            ),
          )
        : null,
      h(
        'label',
        { className: 'ide-search-filter' },
        h('span', { className: 'ide-search-filter-label' }, t('search.include')),
        h('input', {
          className: 'ide-search-filter-input',
          type: 'text',
          value: includeText,
          placeholder: t('search.includePlaceholder'),
          spellCheck: false,
          onChange: (event) => setIncludeText(event.target.value),
        }),
      ),
      h(
        'label',
        { className: 'ide-search-filter' },
        h('span', { className: 'ide-search-filter-label' }, t('search.exclude')),
        h('input', {
          className: 'ide-search-filter-input',
          type: 'text',
          value: excludeText,
          placeholder: t('search.excludePlaceholder'),
          spellCheck: false,
          onChange: (event) => setExcludeText(event.target.value),
        }),
      ),
      h(
        'div',
        { className: 'ide-search-summarybar' },
        h('span', { className: 'ide-search-summary', title: summary }, summary),
        view !== null && view.total > 0
          ? h('button', { type: 'button', className: 'ide-search-link', onClick: openFirst }, t('search.openInEditor'))
          : null,
      ),
      confirming !== null
        ? h(
            'div',
            { className: 'ide-search-confirm' },
            h('div', null, t('search.confirmReplace', { count: confirming.count, files: confirming.files })),
            h(
              'div',
              { className: 'ide-search-confirm-actions' },
              h('button', { type: 'button', className: 'ide-search-action', onClick: () => setConfirming(null) }, t('search.confirmNo')),
              h('button', { type: 'button', className: 'ide-search-action', 'data-primary': '', onClick: doReplaceAll }, t('search.confirmYes')),
            ),
          )
        : null,
      replaceError !== '' ? h('div', { className: 'ide-search-error' }, `${t('search.replaceError')}：${replaceError}`) : null,
    ),
    h('div', { className: 'ide-panel-body ide-scroll' }, body),
  )
}

/**
 * AI 回合改动卡：Git 面板与非 Git 工作区的「AI 改动」弹窗共用。
 * 自己读取 ai.turnState（非 Git 目录也由 Host 建快照），撤销后通知父级刷新。
 */
G.AiTurnsPanel = function AiTurnsPanel(props) {
  const t = G.useT()
  const root = typeof props.root === 'string' ? props.root : ''
  const [state, setState] = useState(null)
  const [selectedId, setSelectedId] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const seqRef = useRef(0)
  const rootRef = useRef(root)
  rootRef.current = root
  const lastRootRef = useRef(root)
  const rootVersionRef = useRef(0)
  if (lastRootRef.current !== root) {
    lastRootRef.current = root
    rootVersionRef.current += 1
  }
  const refresh = useCallback(async () => {
    if (root === '') {
      setState(null)
      return
    }
    const seq = seqRef.current + 1
    seqRef.current = seq
    try {
      const value = await G.api('ai.turnState', { root })
      if (seq !== seqRef.current || rootRef.current !== root) return
      setState(value ?? null)
      setError('')
    } catch (err) {
      if (seq === seqRef.current && rootRef.current === root) setError(G.errorText(err))
    }
  }, [root])
  useEffect(() => {
    seqRef.current += 1
    setState(null)
    setSelectedId('')
    setError('')
    setPending(false)
    void refresh()
  }, [refresh])
  useEffect(() => {
    if (props.refreshToken === undefined) return
    void refresh()
  }, [props.refreshToken, refresh])
  const active = state !== null && typeof state === 'object' && Array.isArray(state.active) && state.active.length > 0
  const history = state !== null && typeof state === 'object' && Array.isArray(state.history)
    ? state.history.filter((item) => item !== null && typeof item === 'object' && Array.isArray(item.files))
    : []
  const last = !active ? (history.find((item) => item.turnId === selectedId) ?? history[0] ?? null) : null
  const overlap = last !== null && last.overlap === true
  const restore = async (turn, path) => {
    if (turn === null || turn === undefined || typeof turn.turnId !== 'string') return
    if (turn.overlap === true) return
    const requestedRoot = root
    const version = rootVersionRef.current
    const isCurrent = () => rootRef.current === requestedRoot && rootVersionRef.current === version
    const files = Array.isArray(turn.files) ? turn.files : []
    const pendingFiles = files.filter((item) => item.restored !== true)
    if (pendingFiles.length === 0) return
    const message = typeof path === 'string' && path !== ''
      ? t('ai.restoreFileConfirm', { path })
      : t('ai.restoreAllConfirm', { count: pendingFiles.length })
    if (typeof window.confirm === 'function' && !window.confirm(message)) return
    setPending(true)
    setError('')
    try {
      const result = await G.api('ai.turnRestore', { root: requestedRoot, turnId: turn.turnId, ...(typeof path === 'string' && path !== '' ? { path } : {}) })
      if (!isCurrent()) return
      const edited = Array.isArray(result?.userEdited) ? result.userEdited.filter((item) => typeof item === 'string' && item !== '') : []
      await refresh()
      if (!isCurrent()) return
      /* 用户回合后改过的文件 Host 会整轮跳过；不提示会让用户以为撤销成功却什么都没变 */
      if (edited.length > 0) setError(t('ai.restoreUserEdited', { paths: edited.join(', ') }))
      props.onRestored?.()
    } catch (err) {
      if (!isCurrent()) return
      /* 部分恢复失败时 Host 可能已回滚/更新了 manifest：先记下原错误，再刷新列表与通知父级，
         刷新自身失败也不能吞掉原始恢复错误 */
      const original = G.errorText(err)
      try {
        await refresh()
        if (!isCurrent()) return
        props.onRestored?.()
      } catch {
        /* 保留 original 覆盖刷新错误 */
      }
      if (isCurrent()) setError(original)
    } finally {
      if (isCurrent()) setPending(false)
    }
  }
  const hint = active
    ? h('div', { className: 'ide-hint' }, t('ai.changesRunning'))
    : last === null
      ? (props.showEmpty === true && error === '' ? h('div', { className: 'ide-hint' }, t('ai.turnsEmpty')) : null)
      : h(
          'div',
          { style: { border: '1px solid var(--ide-border)', borderRadius: 6, padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: 4 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 600, color: 'var(--ide-text-dim)' } },
            h(G.Icon, { name: 'sparkles', size: 12 }),
            h('span', { style: { flex: '1 1 auto' } }, t('ai.changesTitle', { count: last.files.length })),
            last.status === 'restored' ? h('span', { className: 'ide-branch-tag' }, t('ai.restoredAll')) : null,
          ),
          history.length > 1
            ? h(
                'select',
                {
                  className: 'ide-select',
                  'aria-label': t('ai.recentTurns'),
                  title: t('ai.recentTurns'),
                  value: last.turnId,
                  disabled: pending,
                  onChange: (event) => setSelectedId(event.target.value),
                  style: { width: '100%', height: 24, fontSize: 12 },
                },
                ...history.map((item, index) => {
                  const time = new Date(item.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                  return h('option', { key: item.turnId, value: item.turnId }, index === 0 ? t('ai.turnOptionLatest', { count: item.files.length }) : t('ai.turnOption', { time, count: item.files.length }))
                }),
              )
            : null,
          overlap ? h('div', { className: 'ide-hint', style: { color: 'var(--ide-warn, #d29922)' } }, t('ai.overlapWarning')) : null,
          !overlap ? h('div', { className: 'ide-hint', style: { fontSize: 11 } }, t('ai.restoreScope')) : null,
          ...last.files.map((item) =>
            h(
              'div',
              { key: item.path, style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h('span', { className: 'ide-branch-tag' }, item.status === 'A' ? 'A' : item.status === 'D' ? 'D' : 'M'),
              h('span', { title: item.path, style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 } }, item.path),
              typeof props.onOpenTurnDiff === 'function'
                ? h(G.IconButton, {
                    title: t('ai.viewDiff'),
                    disabled: pending,
                    onClick: () => props.onOpenTurnDiff(last, item),
                  }, h(G.Icon, { name: 'code', size: 12 }))
                : null,
              item.restored === true
                ? h('span', { className: 'ide-hint' }, t('ai.restored'))
                : overlap ? null : h(G.IconButton, {
                    title: t('ai.restoreFile'),
                    disabled: pending,
                    onClick: () => void restore(last, item.path),
                  }, h(G.Icon, { name: 'undo', size: 12 })),
            ),
          ),
          !overlap && last.status !== 'restored' && last.files.some((item) => item.restored !== true)
            ? h(
                'div',
                { className: 'ide-row', style: { justifyContent: 'flex-end' } },
                h(G.Button, { disabled: pending, onClick: () => void restore(last) }, t('ai.restoreAll')),
              )
            : null,
        )
  if (hint === null && error === '') return null
  return h(
    'div',
    { className: 'ide-ai-turns', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
    props.showHint === true ? h('div', { className: 'ide-hint' }, t('ai.turnsHint')) : null,
    hint,
    error === '' ? null : h('div', { className: 'ide-search-error' }, error),
    props.showRefresh === true
      ? h('div', { className: 'ide-row', style: { justifyContent: 'flex-end' } },
          h(G.IconButton, { title: t('ai.refresh'), disabled: pending, onClick: () => void refresh() }, h(G.Icon, { name: 'refresh', size: 12 })))
      : null,
  )
}

/* ── 源代码管理（Git） ─────────────────────────────────────────────────── */
G.GitRepoDetail = function GitRepoDetail(props) {
  const t = G.useT()
  const root = props.root
  const repo = props.repo !== null && props.repo !== undefined ? props.repo : null
  const repoParam = repo !== null && typeof repo.path === 'string' && repo.path !== '' ? repo.path : undefined
  const changeWithRepo = (change) => (repoParam !== undefined && change !== null && typeof change === 'object' ? { ...change, repo: repoParam, repoRel: repo.rel ?? '' } : change)
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  pendingRef.current = pending
  const [message, setMessage] = useState('')
  const [amendMode, setAmendMode] = useState(false)
  const [discardArmed, setDiscardArmed] = useState(false)
  const [headMenu, setHeadMenu] = useState(null)
  const [rowMenu, setRowMenu] = useState(null)
  const headMenuRef = useRef(null)
  const rowMenuRef = useRef(null)
  const [conflict, setConflict] = useState(null)
  const [conflictNotice, setConflictNotice] = useState('')
  const conflictNoticeTimerRef = useRef(0)
  const [stashOpen, setStashOpen] = useState(false)
  const [stashes, setStashes] = useState([])
  const [stashLoading, setStashLoading] = useState(false)
  const [stashBusy, setStashBusy] = useState(false)
  const [stashError, setStashError] = useState('')
  const conflictDialogRef = useRef(null)
  const stashDialogRef = useRef(null)

  /* 回调放 ref：避免父级每次重渲染都换 refresh 身份，导致刷新 effect 无限重置 → 一直「加载中」 */
  const onStatusRef = useRef(props.onStatus)
  onStatusRef.current = props.onStatus
  const rootRef = useRef(root)
  rootRef.current = root
  const repoRef = useRef(repoParam)
  repoRef.current = repoParam
  const statusSeqRef = useRef(0)

  const refresh = useCallback(async () => {
    const target = rootRef.current
    if (!target) {
      statusSeqRef.current += 1
      setStatus(null)
      return
    }
    const seq = statusSeqRef.current + 1
    statusSeqRef.current = seq
    setError('')
    try {
      const value = await G.api('git.status', { root: target, repo: repoParam })
      /* 项目或仓库已切换：旧仓库的状态不能显示到新面板，也不能回传给父级 */
      if (seq !== statusSeqRef.current || rootRef.current !== target || repoRef.current !== repoParam) return
      setStatus(value)
      try {
        onStatusRef.current?.(repoParam !== undefined ? { ...value, repo: repoParam } : value)
      } catch {
        /* 通知失败不影响面板 */
      }
    } catch (err) {
      if (seq !== statusSeqRef.current || rootRef.current !== target || repoRef.current !== repoParam) return
      setError(G.errorText(err))
      // 失败也不要停在「加载中」：给一个空状态让错误可见
      setStatus((current) => current ?? { isGit: true, branch: '', ahead: 0, behind: 0, changes: [] })
    }
  }, [repoParam])

  /* 手动刷新：先 fetch 远端，再读 status（否则 behind 可能是 0） */
  const refreshRemote = useCallback(async () => {
    const target = rootRef.current
    if (target) {
      try { await G.api('git.fetch', { root: target, repo: repoParam }) } catch { /* 离线等失败不打扰 */ }
    }
    await refresh()
  }, [refresh])

  /* 项目变化：清空并重新拉取。待确认撤销与 stash 弹窗也必须复位，
     否则切仓后在新项目里再点一次会直接命中旧仓库的确认，跳过二次确认直接丢弃改动。 */
  useEffect(() => {
    setStatus(null)
    setMessage('')
    setDiscardArmed(false)
    setStashOpen(false)
    setStashes([])
    setStashError('')
    void refresh()
  }, [root, repoParam, refresh])

  /* 外部刷新由父级仓库摘要统一发起，详情直接复用结果，避免同一令牌再发一次 git.status。 */
  useEffect(() => {
    /* 自身操作进行中时，迟到的父级摘要不能覆盖详情刚刷新的状态 */
    if (pendingRef.current) return
    if (props.summaryStatus !== undefined && props.summaryStatus !== null) setStatus(props.summaryStatus)
  }, [props.summaryStatus])

  const act = async (fn) => {
    setPending(true)
    setError('')
    try {
      await fn()
      await refresh()
      props.onChanged?.()
    } catch (err) {
      /* 失败后仍要重读磁盘状态，否则界面停留在过期状态 */
      const message = G.errorText(err)
      await refresh().catch(() => undefined)
      setError(message)
    } finally {
      setPending(false)
    }
  }

  /* ── stash：列表打开时读取；弹出/丢弃后刷新 stash 列表与工作区状态 ── */
  const loadStashes = async () => {
    const target = rootRef.current
    const targetRepo = repoRef.current
    setStashLoading(true)
    setStashError('')
    try {
      const value = await G.api('git.stashList', { root: target, repo: targetRepo })
      /* 项目已切换：旧仓库的 stash 不能显示到新面板，点弹/丢弃会指向错误仓库 */
      if (rootRef.current !== target || repoRef.current !== targetRepo) return
      setStashes(Array.isArray(value?.stashes) ? value.stashes : [])
    } catch (err) {
      if (rootRef.current !== target || repoRef.current !== targetRepo) return
      setStashError(G.errorText(err))
    } finally {
      if (rootRef.current === target && repoRef.current === targetRepo) setStashLoading(false)
    }
  }

  const runStashAction = async (method, extra) => {
    setStashBusy(true)
    setStashError('')
    try {
      await G.api(method, { root, repo: repoParam, ...extra })
      await loadStashes()
      await refresh()
      props.onChanged?.()
    } catch (err) {
      setStashError(G.errorText(err))
    } finally {
      setStashBusy(false)
    }
  }

  /* 暂存当前已跟踪改动：只收 tracked，未跟踪文件留在工作区（与 git stash 默认一致） */
  const stashCurrent = () => void act(async () => {
    const value = await G.api('git.stashPush', { root, repo: repoParam })
    if (value?.stashed === false) throw new Error(t('git.stashNone'))
  })

  useEffect(() => {
    if (conflict === null || conflict === undefined) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      if (event.isComposing === true || G.isImeEnter(event)) return
      event.preventDefault()
      event.stopPropagation()
      setConflict(null)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [conflict])

  useEffect(() => {
    if (!stashOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || stashBusy) return
      if (event.isComposing === true || G.isImeEnter(event)) return
      event.preventDefault()
      event.stopPropagation()
      setStashOpen(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [stashOpen, stashBusy])

  G.useModalFocus(conflict !== null && conflict !== undefined, conflictDialogRef)
  G.useModalFocus(stashOpen, stashDialogRef)

  /* 推送 / 拉取：点 ↑/↓ 直接执行 */
  const push = () => void act(async () => {
    await G.api('git.push', { root, repo: repoParam })
  })
  const pull = () => void act(async () => {
    await G.api('git.pull', { root, repo: repoParam })
  })

  /* 推送 / 拉取（新建分支还没有上游时也能直接发布：Host 会自动 -u <remote> <branch>） */
  const pushBranch = () => void act(async () => {
    await G.api('git.push', { root, repo: repoParam })
  })
  const pullBranch = () => void act(async () => {
    await G.api('git.pull', { root, repo: repoParam })
  })

  /* 一键撤销所有未暂存改动：第一次点击进入「再点确认」，3 秒后自动取消 */
  const discardAll = () => {
    if (discardArmed !== true) {
      setDiscardArmed(true)
      window.setTimeout(() => setDiscardArmed(false), 3000)
      return
    }
    setDiscardArmed(false)
    void act(async () => {
      const result = await G.api('git.discardAll', { root, repo: repoParam })
      const skipped = Array.isArray(result?.skipped) ? result.skipped : []
      if (skipped.length > 0) setError(t('git.discardSkipped', { paths: skipped.join(', ') }))
    })
  }

  const commitRef = useRef(null)
  const messageRef = useRef(null)
  const commit = () => {
    if (root === null || pending) return
    const amending = amendMode === true
    const text = typeof message === 'string' ? message.trim() : ''
    if (text === '' && !amending) {
      setError(t('git.commitNeedsMessage'))
      try {
        messageRef.current?.focus()
      } catch {
        /* ignore */
      }
      return
    }
    if (changes.length === 0 && !amending) {
      setError(t('git.noChanges'))
      return
    }
    void act(async () => {
      if (amending) {
        /* amend 只重写 HEAD；message 留空表示沿用原信息，不自动把未暂存改动塞进旧提交。 */
        await G.api('git.amendCommit', { root, repo: repoParam, message: text })
        setAmendMode(false)
        setMessage('')
        return
      }
      /* 有已暂存改动时只提交暂存内容；一个都没暂存时才自动全部暂存再提交（快捷模式） */
      if (staged.length === 0) {
        const toStage = changes.filter((item) => item.staged !== true && item.conflict !== true).map((item) => item.path)
        if (toStage.length > 0) await G.api('git.stage', { root, repo: repoParam, paths: toStage })
      }
      await G.api('git.commit', { root, repo: repoParam, message: text })
      setMessage('')
    })
  }
  commitRef.current = commit

  /* 快捷键 ⌘⇧↵ 触发提交（App 通过总线转发；面板保持挂载，隐藏时也能用） */
  useEffect(() => {
    if (G.bus === undefined || G.bus === null || typeof G.bus.on !== 'function') return undefined
    return G.bus.on('git:commit', () => {
      commitRef.current?.()
    })
  }, [])

  /* 点击其它位置关闭菜单 */
  useEffect(() => {
    if (headMenu === null && rowMenu === null) return undefined
    const close = () => {
      setHeadMenu(null)
      setRowMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [headMenu, rowMenu])
  G.useExplorerMenuFocus(headMenu, headMenuRef, null, () => setHeadMenu(null))
  G.useExplorerMenuFocus(rowMenu, rowMenuRef, null, () => setRowMenu(null))

  /** 菜单项公共动作：执行后关闭菜单。 */
  const menuAction = (fn) => () => {
    setHeadMenu(null)
    setRowMenu(null)
    fn()
  }

  /**
   * 解决冲突：把带冲突标记的文件按选择合并，写盘后自动暂存。
   * 用 expectedRevision 走「读改写」的冲突检测，期间被 AI 或外部改过就报错而不是整篇覆盖。
   */
  const resolveConflict = (choice) => {
    const target = conflict
    if (target === null || target === undefined) return
    void act(async () => {
      /* git 给出的路径相对仓库根；工作区根下有多个仓库时要先拼回工作区相对路径，
         否则多仓场景会读错文件（或直接读不到） */
      /* 反斜杠只在 Windows 是分隔符；POSIX 下是合法文件名字面量，不能归一。 */
      const isWin = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform()
      const norm = (s) => isWin ? s.replace(/\\/g, '/') : s
      const repoPath = typeof target.repo === 'string' ? norm(target.repo).replace(/\/+$/u, '') : ''
      const basePath = typeof root === 'string' ? norm(root).replace(/\/+$/u, '') : ''
      const filePath = repoPath !== '' && basePath !== '' && repoPath !== basePath && repoPath.startsWith(`${basePath}/`)
        ? `${repoPath.slice(basePath.length + 1)}/${target.path}`
        : target.path
      const read = await G.api('fs.read', { root, path: filePath })
      if (read.binary === true || read.tooLarge === true || read.notUtf8 === true) {
        throw new Error(t('git.conflictNone'))
      }
      const merged = G.resolveConflictText(read.content, choice)
      if (merged === null) {
        /* 写盘成功但 stage 失败后的重试：文件已无冲突标记，直接暂存当前确认的冲突路径；
           标记残缺（被截断）仍拒绝暂存 */
        /* BOM 与 resolveConflictText 同口径去掉后再检测，否则 BOM 挡住行首、残缺标记会被误放行暂存。
           四种标记任一残留都拒绝：只查 <<<<<<< 时，删掉起始行但仍留 =======/>>>>>>>/||||||| 的文件会被直接暂存。 */
        if (/^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/mu.test(String(read.content ?? '').replace(/^\uFEFF/, ''))) throw new Error(t('git.conflictNone'))
      } else {
        await G.api('fs.write', { root, path: filePath, content: merged, expectedRevision: read.revision })
      }
      await G.api('git.stage', { root, repo: repoParam, paths: [target.path] })
      /* 落盘与暂存都成功才关弹层：中途失败时让用户看清是哪个文件、能重试 */
      setConflict(null)
      setConflictNotice(t('git.conflictDone'))
      window.clearTimeout(conflictNoticeTimerRef.current)
      conflictNoticeTimerRef.current = window.setTimeout(() => setConflictNotice(''), 3200)
    })
  }

  const copyText = (text) => {
    const failed = () => setError(t('git.copyFailed'))
    try {
      if (navigator.clipboard === undefined || typeof navigator.clipboard.writeText !== 'function') {
        failed()
        return
      }
      navigator.clipboard.writeText(text).catch(failed)
    } catch {
      failed()
    }
  }

  const changes = status?.changes ?? []
  const staged = changes.filter((item) => item.staged)
  /* 半暂存（MM/AM/RM）两边都要出现：index 一份、工作树一份；只看 staged 会漏掉工作树改动 */
  const unstaged = changes.filter((item) => !item.staged || item.unstaged === true)
  /* 冲突文件必须先解决再暂存；host 也会拒绝，但按钮不应把它当普通改动提交 */
  const stageable = unstaged.filter((item) => item.conflict !== true)
  const askAiAboutStaged = (kind) => {
    if (staged.length === 0) {
      setError(t('git.aiNeedsStaged'))
      return
    }
    if (typeof G.aiCommitPrompt !== 'function' || typeof G.insertIntoComposer !== 'function') {
      setError(t('git.aiInsertFailed'))
      return
    }
    const prompt = G.aiCommitPrompt(kind, repoParam ?? root ?? '', staged.map((item) => item.path))
    if (prompt === '' || G.insertIntoComposer(prompt) !== true) {
      setError(t('git.aiInsertFailed'))
      return
    }
    if (typeof G.focusComposer === 'function') G.focusComposer()
    if (typeof G.refToast === 'function') G.refToast(t('ai.promptInserted'), 'ok')
  }
  const askAiResolveConflict = () => {
    if (conflict === null || conflict === undefined || typeof conflict.path !== 'string' || conflict.path === '') return
    if (typeof G.aiConflictPrompt !== 'function' || typeof G.insertIntoComposer !== 'function') {
      setError(t('git.aiInsertFailed'))
      return
    }
    const prompt = G.aiConflictPrompt(repoParam ?? root ?? '', conflict.path)
    if (prompt === '' || G.insertIntoComposer(prompt) !== true) {
      setError(t('git.aiInsertFailed'))
      return
    }
    if (typeof G.focusComposer === 'function') G.focusComposer()
    if (typeof G.refToast === 'function') G.refToast(t('ai.promptInserted'), 'ok')
    setConflict(null)
  }

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    h(
      'div',
      { className: 'ide-panel-head' },
      h('span', { className: 'ide-panel-head-title' }, repo !== null && repo.rel ? repo.rel : t('activity.git')),
      changes.length > 0 ? h('span', { className: 'ide-badge' }, String(changes.length)) : null,
      stageable.length > 0
        ? h(G.IconButton, {
            title: t('git.stageAll'),
            disabled: pending,
            onClick: () => void act(async () => { await G.api('git.stage', { root, repo: repoParam, paths: stageable.map((item) => item.path) }) }),
          }, h(G.Icon, { name: 'plus', size: 13 }))
        : null,
      staged.length > 0
        ? h(G.IconButton, {
            title: t('git.unstageAll'),
            disabled: pending,
            onClick: () => void act(async () => { await G.api('git.unstage', { root, repo: repoParam, paths: staged.map((item) => item.path) }) }),
          }, h(G.Icon, { name: 'minus', size: 13 }))
        : null,
      unstaged.length > 0
        ? h(G.IconButton, {
            title: discardArmed === true ? t('git.discardConfirm') : t('git.discardAll'),
            disabled: pending,
            onClick: discardAll,
            style: { color: 'var(--dsw-alias-state-error-primary, #f85149)' },
          }, h(G.Icon, { name: 'trash', size: 13 }))
        : null,
      h(
        'button',
        {
          type: 'button',
          className: 'ide-git-sync',
          'data-active': (status?.ahead ?? 0) > 0 || status?.hasUpstream !== true ? '' : undefined,
          disabled: pending,
          title: status?.hasUpstream !== true
            ? t('git.pushNoUpstream')
            : `${t('git.push')} · ${t('git.aheadCount')} ${status?.ahead ?? 0} · ${t('git.behindCount')} ${status?.behind ?? 0}`,
          onClick: pushBranch,
        },
        h(G.Icon, { name: 'arrow-up', size: 13 }),
        /* 无上游时只留图标：同位置再写一个 ↑ 会渲染成「↑↑」，看着像坏图标 */
        status?.hasUpstream === true
          ? h('span', { className: 'ide-git-sync-count' }, String(status?.ahead ?? 0))
          : null,
      ),
      status?.hasUpstream === true
        ? h(
            'button',
            {
              type: 'button',
              className: 'ide-git-sync',
              'data-active': (status?.behind ?? 0) > 0 ? '' : undefined,
              disabled: pending,
              title: `${t('git.pull')} · ${t('git.behindCount')} ${status?.behind ?? 0}`,
              onClick: pullBranch,
            },
            h(G.Icon, { name: 'arrow-down', size: 13 }),
            h('span', { className: 'ide-git-sync-count' }, String(status?.behind ?? 0)),
          )
        : null,
      h(G.IconButton, { title: t('graph.open'), onClick: () => props.onOpenGraph?.(repo) }, h(G.Icon, { name: 'graph', size: 13 })),
      h(G.IconButton, { title: t('git.refresh'), disabled: pending, onClick: () => void refreshRemote() }, h(G.Icon, { name: 'refresh', size: 13 })),
      h(G.IconButton, {
        title: t('git.more'),
        onClick: (event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          setRowMenu(null)
          setHeadMenu({ x: rect.right - 200, y: rect.bottom + 4 })
          void loadStashes()
        },
      }, h('span', { style: { fontSize: 14, lineHeight: 1 } }, '⋯')),
    ),
    h(
      'div',
      { className: 'ide-panel-body ide-scroll', style: { display: 'flex', flexDirection: 'column' } },
      error !== '' ? h('div', { className: 'ide-error-banner' }, G.Icon ? h(G.Icon, { name: 'warn', size: 13 }) : null, error) : null,
      conflictNotice !== '' ? h('div', { className: 'ide-hint', style: { padding: '4px 10px 0' } }, conflictNotice) : null,
      !root
        ? h(G.Empty, { icon: 'git', title: t('explorer.openProjectFirst') })
        : status === null
          ? h(G.Empty, { title: t('common.loading') })
          : status.isGit === false
            ? h(G.Empty, { icon: 'git', title: t('git.noRepo'), hint: t('git.noRepoHint') })
            : h(
                'div',
                { style: { padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 } },
                h(
                  'div',
                  {
                    className: 'ide-row',
                    style: { color: 'var(--ide-text-dim)', fontSize: 11.5, cursor: 'pointer' },
                    title: t('git.branchSwitchHint'),
                    onClick: (event) => props.onOpenBranches?.(event, repo),
                  },
                  h(G.Icon, { name: 'branch', size: 13 }),
                  h('span', { style: { color: 'var(--ide-text)', fontWeight: 600 } }, status.branch || '—'),
                  status.ahead > 0
                    ? h('button', {
                        type: 'button',
                        className: 'ide-sync',
                        title: t('git.pushHint'),
                        disabled: pending,
                        onClick: (event) => { event.stopPropagation(); push() },
                      }, `↑${status.ahead}`)
                    : null,
                  status.behind > 0
                    ? h('button', {
                        type: 'button',
                        className: 'ide-sync',
                        title: t('git.pullHint'),
                        disabled: pending,
                        onClick: (event) => { event.stopPropagation(); pull() },
                      }, `↓${status.behind}`)
                    : null,
                ),
                status?.hasUpstream !== true && status?.branch
                  ? h('div', { className: 'ide-hint', style: { marginTop: 2 } }, t('git.noUpstreamHint'))
                  : null,
                changes.length === 0
                  ? h(G.Empty, { icon: 'check', title: t('git.noChanges'), hint: '' })
                  : null,
                changes.length > 0 || amendMode
                  ? h(
                      'textarea',
                      {
                        ref: messageRef,
                        className: 'ide-textarea',
                        'data-ide-commit-message': '',
                        placeholder: amendMode ? t('git.amendPlaceholder') : t(typeof G.isMacPlatform === 'function' && G.isMacPlatform() === true ? 'git.commitPlaceholderMac' : 'git.commitPlaceholder'),
                        value: message,
                        rows: 2,
                        onChange: (event) => setMessage(event.target.value),
                        onKeyDown: (event) => {
                          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                            event.preventDefault()
                            commit()
                          }
                        },
                      },
                    )
                  : null,
                h(G.AiTurnsPanel, {
                  root,
                  refreshToken: props.refreshToken,
                  onRestored: () => { void refresh(); props.onChanged?.() },
                  onOpenTurnDiff: props.onOpenTurnDiff,
                }),
                changes.length > 0 && (staged.length === 0 || unstaged.length > 0)
                  ? h('div', { className: 'ide-hint' }, staged.length === 0 ? t('git.autoStageHint') : t('git.commitStagedOnlyHint'))
                  : null,
                changes.length > 0 || amendMode
                  ? h(
                      'div',
                      { className: 'ide-row', style: { justifyContent: 'flex-end', alignItems: 'center', gap: 8 } },
                      staged.length > 0 ? h('span', { className: 'ide-hint' }, `${t('git.staged')} (${staged.length})`) : null,
                      status?.branch
                        ? h(G.Button, {
                            disabled: pending,
                            title: amendMode ? t('git.amendCancelHint') : t('git.amendHint'),
                            onClick: () => setAmendMode((value) => value !== true),
                          }, amendMode ? t('git.amendCancel') : t('git.amend'))
                        : null,
                      h(G.Button, {
                        disabled: pending || (amendMode !== true && changes.length === 0),
                        primary: true,
                        title: `${t(amendMode ? 'git.amendCommit' : 'git.commit')}${G.shortcutKeyOf?.('commit') ? ` (${G.shortcutKeyOf('commit')})` : ''}`,
                        onClick: commit,
                      }, pending ? h(G.Spinner) : null, t(amendMode ? 'git.amendCommit' : 'git.commit')),
                    )
                  : null,
                changes.length > 0
                  ? h(
                      'div',
                      { className: 'ide-row', style: { alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                      h(G.Button, { disabled: pending || staged.length === 0, title: t('git.aiStagedOnlyHint'), onClick: () => askAiAboutStaged('review') }, t('git.aiReview')),
                      h(G.Button, { disabled: pending || staged.length === 0, title: t('git.aiStagedOnlyHint'), onClick: () => askAiAboutStaged('commit-message') }, t('git.aiCommitMessage')),
                    )
                  : null,
                staged.length > 0 ? h('div', { className: 'ide-hint' }, `${t('git.staged')} (${staged.length})`) : null,
                ...staged.map((change) =>
                  h(G.GitChangeRow, {
                    key: `s:${change.path}`,
                    change,
                    pending,
                    staged: true,
                    onResolve: change.conflict === true ? () => setConflict(changeWithRepo(change)) : undefined,
                    onOpen: () => props.onOpenDiff?.(changeWithRepo(change)),
                    /* stagedSide 记录菜单来自哪一列：部分暂存的文件同一 change 会同时进两列，只看 change.staged 会给「未暂存」那一行出「取消暂存」。 */
                    onContextMenu: (event, rowChange) => setRowMenu({ ...clampMenuPosition(event.clientX, event.clientY, 200, 200), change: rowChange, stagedSide: true }),
                    onAction: change.conflict === true ? undefined : () => void act(async () => G.api('git.unstage', { root, repo: repoParam, paths: [change.path] })),
                    actionLabel: t('git.unstage'),
                    actionIcon: 'minus',
                  }),
                ),
                unstaged.length > 0 ? h('div', { className: 'ide-hint' }, `${t('git.unstaged')} (${unstaged.length})`) : null,
                ...unstaged.map((change) =>
                  h(G.GitChangeRow, {
                    key: `u:${change.path}`,
                    change,
                    pending,
                    onResolve: change.conflict === true ? () => setConflict(changeWithRepo(change)) : undefined,
                    onOpen: () => props.onOpenDiff?.(changeWithRepo(change)),
                    onContextMenu: (event, rowChange) => setRowMenu({ ...clampMenuPosition(event.clientX, event.clientY, 200, 200), change: rowChange, stagedSide: false }),
                    /* 冲突条目是 unmerged pathspec：git restore/checkout 都会拒绝，只留冲突解决入口。 */
                    onRevert: change.conflict === true ? undefined : () => {
                      /* 已跟踪文件也是 restore --worktree 一键抹掉全部未提交改动，与行菜单、diff 工具栏同口径确认 */
                      const text = change.untracked === true ? t('git.deleteUntrackedConfirm') : t('git.discardFileConfirm')
                      if (window.confirm(text.replace('{path}', change.path)) !== true) return
                      void act(async () => {
                        const result = await G.api('git.discard', { root, repo: repoParam, paths: [change.path] })
                        const skipped = Array.isArray(result?.skipped) ? result.skipped : []
                        if (skipped.length > 0) setError(t('git.discardSkipped', { paths: skipped.join(', ') }))
                      })
                    },
                    revertLabel: change.untracked === true ? t('git.deleteUntrackedFile') : t('git.discardFile'),
                    onAction: change.conflict === true ? undefined : () => void act(async () => G.api('git.stage', { root, repo: repoParam, paths: [change.path] })),
                    actionLabel: t('git.stage'),
                    actionIcon: 'plus',
                  }),
                ),
              ),
    ),
    conflict === null || conflict === undefined
      ? null
      : G.portal(h(
          'div',
          {
            className: 'ide-branch-dialog-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) setConflict(null)
            },
          },
          h(
            'div',
            { ref: conflictDialogRef, className: 'ide-branch-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('git.conflictTitle').replace('{path}', conflict.path), style: { width: 'min(560px, 92vw)' }, onMouseDown: (event) => event.stopPropagation() },
            h(
              'div',
              { className: 'ide-branch-dialog-head' },
              h(G.Icon, { name: 'branch', size: 14 }),
              h('span', { className: 'ide-panel-head-title' }, t('git.conflictTitle').replace('{path}', conflict.path)),
            ),
            h('div', { className: 'ide-hint', style: { padding: '4px 14px 10px' } }, t('git.conflictHint')),
            h(
              'div',
              { className: 'ide-row', style: { gap: 8, padding: '0 14px 14px', justifyContent: 'flex-end', flexWrap: 'wrap' } },
              h(G.Button, { disabled: pending, onClick: askAiResolveConflict, title: t('git.aiConflictHint') }, t('git.aiResolveConflict')),
              h(G.Button, { disabled: pending, onClick: () => resolveConflict('ours') }, t('git.conflictUseOurs')),
              h(G.Button, { disabled: pending, onClick: () => resolveConflict('theirs') }, t('git.conflictUseTheirs')),
              h(G.Button, { disabled: pending, primary: true, onClick: () => resolveConflict('both') }, t('git.conflictUseBoth')),
            ),
          ),
        )),
    headMenu === null
      ? null
      : G.portal(h(
          'div',
          {
            className: 'ide-menu',
            ref: headMenuRef,
            role: 'menu',
            tabIndex: -1,
            style: { left: headMenu.x, top: headMenu.y, position: 'fixed', minWidth: 210 },
            onMouseDown: (event) => event.stopPropagation(),
          },
          /* 冲突文件必须走解决弹窗：直接 git.stage 会用带标记内容清掉 unmerged 状态 */
          unstaged.some((item) => item.conflict !== true)
            ? h(G.MenuItem, {
                icon: 'plus',
                label: t('git.stageAll'),
                onClick: menuAction(() => void act(async () => { await G.api('git.stage', { root, repo: repoParam, paths: unstaged.filter((item) => item.conflict !== true).map((item) => item.path) }) })),
              })
            : null,
          staged.length > 0
            ? h(G.MenuItem, {
                icon: 'minus',
                label: t('git.unstageAll'),
                onClick: menuAction(() => void act(async () => { await G.api('git.unstage', { root, repo: repoParam, paths: staged.map((item) => item.path) }) })),
              })
            : null,
          unstaged.length > 0
            ? h(G.MenuItem, {
                icon: 'undo',
                label: t('git.discardAll'),
                danger: true,
                onClick: menuAction(() => {
                  if (window.confirm(t('git.discardAllConfirm')) !== true) return
                  void act(async () => {
                    const result = await G.api('git.discardAll', { root, repo: repoParam })
                    const skipped = Array.isArray(result?.skipped) ? result.skipped : []
                    if (skipped.length > 0) setError(t('git.discardSkipped', { paths: skipped.join(', ') }))
                  })
                }),
              })
            : null,
          changes.length > 0
            ? h(G.MenuItem, {
                icon: 'save',
                label: t('git.stashPush'),
                onClick: menuAction(stashCurrent),
              })
            : null,
          stashes.length > 0
            ? h(G.MenuItem, {
                icon: 'history',
                label: t('git.stashPop'),
                onClick: menuAction(() => void act(async () => { await G.api('git.stashPop', { root, repo: repoParam, ref: stashes[0].ref, hash: stashes[0].hash }) })),
              })
            : null,
          h(G.MenuItem, {
            icon: 'history',
            label: t('git.stashList'),
            onClick: menuAction(() => {
              setStashOpen(true)
              void loadStashes()
            }),
          }),
          h(G.MenuItem, {
            icon: 'arrow-left',
            label: t('git.undoLastCommit'),
            onClick: menuAction(() => void act(async () => { await G.api('git.undoLastCommit', { root, repo: repoParam }) })),
          }),
          h(G.MenuItem, {
            icon: 'graph',
            label: t('graph.open'),
            onClick: menuAction(() => props.onOpenGraph?.(repo)),
          }),
        )),
    rowMenu === null
      ? null
      : G.portal(h(
          'div',
          {
            className: 'ide-menu',
            ref: rowMenuRef,
            role: 'menu',
            tabIndex: -1,
            style: { left: rowMenu.x, top: rowMenu.y, position: 'fixed', minWidth: 190 },
            onMouseDown: (event) => event.stopPropagation(),
          },
          h(G.MenuItem, { icon: 'code', label: t('git.viewDiff'), onClick: menuAction(() => props.onOpenDiff?.(changeWithRepo(rowMenu.change))) }),
          rowMenu.stagedSide === true
            ? h(G.MenuItem, {
                icon: 'minus',
                label: t('git.unstage'),
                onClick: menuAction(() => void act(async () => { await G.api('git.unstage', { root, repo: repoParam, paths: [rowMenu.change.path] }) })),
              })
            : rowMenu.change.conflict === true
              ? h(G.MenuItem, {
                icon: 'warn',
                  label: t('git.resolveConflict'),
                  onClick: menuAction(() => setConflict(changeWithRepo(rowMenu.change))),
                })
            : h(G.MenuItem, {
                icon: 'plus',
                label: t('git.stage'),
                onClick: menuAction(() => void act(async () => { await G.api('git.stage', { root, repo: repoParam, paths: [rowMenu.change.path] }) })),
              }),
          rowMenu.stagedSide !== true && rowMenu.change.conflict !== true
            ? h(G.MenuItem, {
                icon: 'undo',
                label: rowMenu.change.untracked === true ? t('git.deleteUntrackedFile') : t('git.discardFile'),
                danger: true,
                onClick: menuAction(() => {
                  const change = rowMenu.change
                  /* 已跟踪文件也是 restore --worktree 一键抹掉全部未提交改动，必须与 diff 工具栏的「还原」同样确认 */
                  const text = change.untracked === true ? t('git.deleteUntrackedConfirm') : t('git.discardFileConfirm')
                  if (window.confirm(text.replace('{path}', change.path)) !== true) return
                  void act(async () => {
                    const result = await G.api('git.discard', { root, repo: repoParam, paths: [change.path] })
                    const skipped = Array.isArray(result?.skipped) ? result.skipped : []
                    if (skipped.length > 0) setError(t('git.discardSkipped', { paths: skipped.join(', ') }))
                  })
                }),
              })
            : null,
          h(G.MenuItem, { icon: 'files', label: t('git.copyPath'), onClick: menuAction(() => copyText(rowMenu.change.path)) }),
        )),
    stashOpen
      ? G.portal(h(
          'div',
          {
            className: 'ide-branch-dialog-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget && !stashBusy) setStashOpen(false)
            },
          },
          h(
            'div',
            { ref: stashDialogRef, className: 'ide-branch-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('git.stashListTitle'), style: { width: 'min(520px,94vw)' }, onMouseDown: (event) => event.stopPropagation() },
            h(
              'div',
              { className: 'ide-branch-dialog-head' },
              h(G.Icon, { name: 'history', size: 14 }),
              h('span', { className: 'ide-panel-head-title' }, t('git.stashListTitle')),
              h('div', { style: { flex: '1 1 auto' } }),
              h(G.IconButton, { title: t('common.close'), disabled: stashBusy, onClick: () => setStashOpen(false) }, h(G.Icon, { name: 'close', size: 12 })),
            ),
            stashError !== ''
              ? h('div', { className: 'ide-error-banner', style: { margin: '6px 10px' } }, stashError)
              : null,
            h(
              'div',
              { className: 'ide-branch-dialog-list ide-scroll' },
              stashLoading && stashes.length === 0
                ? h('div', { className: 'ide-graph-loading', style: { height: 80 } }, h(G.Spinner), t('common.loading'))
                : stashes.length === 0
                  ? h('div', { className: 'ide-hint', style: { padding: '14px 10px', textAlign: 'center' } }, t('git.stashEmpty'))
                  : stashes.map((stash) =>
                      h(
                        'div',
                        { key: `${stash.ref}:${stash.hash}`, className: 'ide-branch-row', style: { cursor: 'default', gap: 6 } },
                        h(G.Icon, { name: 'history', size: 13 }),
                        h('span', { className: 'ide-branch-name', title: stash.message }, stash.message),
                        h('span', { className: 'ide-branch-tag' }, stash.ref),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'ide-hunk-btn',
                            disabled: stashBusy,
                            onClick: () => void runStashAction('git.stashPop', { ref: stash.ref, hash: stash.hash }),
                          },
                          t('git.stashPopItem'),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'ide-hunk-btn ide-hunk-discard',
                            disabled: stashBusy,
                            onClick: () => {
                              if (window.confirm(t('git.stashDropConfirm').replace('{message}', stash.message)) !== true) return
                              void runStashAction('git.stashDrop', { ref: stash.ref, hash: stash.hash })
                            },
                          },
                          t('git.stashDrop'),
                        ),
                      ),
                    ),
            ),
          ),
        ))
      : null,
  )
}

/* ── 源代码管理：工作区内所有 Git 仓库列表（根仓库 + 子目录仓库），逐仓库操作 ── */
G.GitPanel = function GitPanel(props) {
  const t = G.useT()
  const workspaceRoot = props.root
  const active = props.active !== false
  const [repos, setRepos] = useState(null)
  const [activePath, setActivePath] = useState(null)
  const [summaries, setSummaries] = useState({})
  const [repoError, setRepoError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
  const [summaryTick, setSummaryTick] = useState(0)
  const loadedRootRef = useRef(null)
  const activePathRef = useRef(null)
  activePathRef.current = activePath
  /* 轮询请求代次：新轮询开始或详情回传新状态都会递增，过期轮询结果整体丢弃 */
  const summarySeqRef = useRef(0)
  const onStatusRef = useRef(props.onStatus)
  onStatusRef.current = props.onStatus

  useEffect(() => {
    let cancelled = false
    if (!workspaceRoot) {
      loadedRootRef.current = ''
      setRepoError('')
      setRepos([])
      setActivePath(null)
      return () => { cancelled = true }
    }
    /* 只有切换工作区才清空列表；全局刷新时静默更新，避免把正在写的提交说明顶掉。 */
    if (loadedRootRef.current !== workspaceRoot) {
      loadedRootRef.current = workspaceRoot
      setRepos(null)
      setActivePath(null)
      setRepoError('')
    }
    void G.api('git.repos', { root: workspaceRoot })
      .then((value) => {
        if (cancelled) return
        const list = Array.isArray(value?.repos) ? value.repos : []
        setRepoError('')
        setRepos(list)
        setActivePath((current) => (list.some((item) => item.path === current) ? current : (list[0]?.path ?? null)))
      })
      .catch((error) => {
        if (cancelled) return
        /* 只有「未知的接口方法」才说明是旧 Host：其余（未授权/项目未打开/宿主报错）
           要显示出来，不能悄悄退化成单仓库模式让人以为工作区只有一个仓库 */
        if (!String(error?.message ?? '').includes('未知的接口方法')) {
          setRepoError(G.errorText(error))
          setRepos((current) => (current === null ? [] : current))
          return
        }
        setRepoError('')
        const fallback = [{ path: workspaceRoot, rel: '', name: G.basename(workspaceRoot), isRoot: true }]
        setRepos(fallback)
        setActivePath(workspaceRoot)
      })
    return () => { cancelled = true }
  }, [workspaceRoot, reloadToken, props.refreshToken])

  useEffect(() => {
    if (!active || !workspaceRoot || repos === null || repos.length === 0) return undefined
    let cancelled = false
    const seq = summarySeqRef.current + 1
    summarySeqRef.current = seq
    const stale = () => cancelled || seq !== summarySeqRef.current
    setRepoError('')
    void Promise.all(repos.map(async (repo) => {
      try {
        const status = await G.api('git.status', { root: workspaceRoot, repo: repo.path })
        return [repo.path, status]
      } catch (error) {
        /* 失败不能记成 null 后显示 0 处改动：保留上一次的摘要，并提示原因 */
        if (!stale()) setRepoError(G.errorText(error))
        return null
      }
    })).then((entries) => {
      /* 详情已回传更新状态（或已有更新一轮轮询）：旧轮询整体作废，不覆盖摘要也不回传上层 */
      if (stale()) return
      const ok = entries.filter((entry) => entry !== null)
      setSummaries((current) => ({ ...current, ...Object.fromEntries(ok) }))
      /* 当前仓库详情直接复用这份摘要；同时把状态回传给上层标题栏/角标，令牌刷新不再让详情重发一次。 */
      const active = ok.find(([repoPath]) => repoPath === activePathRef.current)
      if (active !== undefined) {
        const repo = repos.find((item) => item.path === active[0])
        let forwarded = { ...active[1], repo: active[0] }
        if (repo !== undefined && repo.rel !== '' && Array.isArray(forwarded.changes)) {
          forwarded = { ...forwarded, changes: forwarded.changes.map((change) => ({ ...change, path: `${repo.rel}/${change.path}` })) }
        }
        try { onStatusRef.current?.(forwarded) } catch { /* 通知失败不影响面板 */ }
      }
    })
    return () => { cancelled = true }
  }, [workspaceRoot, repos, summaryTick, active])

  /* 子目录仓库的变化不会被工作区根目录的轮询发现，面板打开时每 5s 刷新一次各仓库摘要；
     页面隐藏时不发请求，重新可见后等下一拍自然恢复。 */
  useEffect(() => {
    if (!workspaceRoot || !active) return undefined
    const stop = G.setVisibleInterval(() => setSummaryTick((tick) => tick + 1), 5000)
    return stop
  }, [workspaceRoot, active])

  const handleStatus = (value) => {
    /* 详情刚刷新出的状态优先于在途轮询：递增代次让旧 git.status 结果失效 */
    summarySeqRef.current += 1
    const repoPath = typeof value?.repo === 'string' ? value.repo : null
    if (repoPath !== null) setSummaries((current) => ({ ...current, [repoPath]: value }))
    let forwarded = value
    if (repoPath !== null && Array.isArray(value?.changes)) {
      const repo = repos?.find((item) => item.path === repoPath)
      if (repo !== undefined && repo.rel !== '') {
        forwarded = { ...value, changes: value.changes.map((change) => ({ ...change, path: `${repo.rel}/${change.path}` })) }
      }
    }
    props.onStatus?.(forwarded)
  }

  const activeRepo = repos !== null && activePath !== null
    ? repos.find((item) => item.path === activePath) ?? null
    : null
  const showList = repos !== null && repos.length > 1
  const repoErrorBanner = repoError === ''
    ? null
    : h(
        'div',
        { className: 'ide-error-banner', style: { margin: '6px 8px' } },
        h(G.Icon, { name: 'warn', size: 12 }),
        h('span', { style: { flex: '1 1 auto' } }, repoError),
        h(G.IconButton, { title: t('common.close'), onClick: () => setRepoError('') }, h(G.Icon, { name: 'close', size: 11 })),
      )
  const detailProps = {
    root: workspaceRoot,
    refreshToken: props.refreshToken,
    summaryStatus: activePath !== null ? summaries[activePath] : undefined,
    onStatus: handleStatus,
    onOpenFile: props.onOpenFile,
    onOpenDiff: props.onOpenDiff,
    onOpenTurnDiff: props.onOpenTurnDiff,
    onOpenBranches: props.onOpenBranches,
    onOpenGraph: props.onOpenGraph,
    onChanged: props.onChanged,
  }

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    repoErrorBanner,
    showList
      ? h(
          'div',
          { className: 'ide-git-repos' },
          h(
            'div',
            { className: 'ide-git-repos-head' },
            h('span', null, `${t('git.repos')} (${repos.length})`),
            h(G.IconButton, {
              title: t('git.refresh'),
              onClick: () => setReloadToken((token) => token + 1),
            }, h(G.Icon, { name: 'refresh', size: 12 })),
          ),
          h(
            'div',
            { className: 'ide-git-repos-list ide-scroll' },
            ...repos.map((repo) => {
              const summary = summaries[repo.path]
              const changeCount = Array.isArray(summary?.changes) ? summary.changes.length : 0
              const ahead = Number(summary?.ahead ?? 0)
              const behind = Number(summary?.behind ?? 0)
              return h(
                'button',
                {
                  key: repo.path,
                  type: 'button',
                  className: 'ide-git-repo-row',
                  'data-active': repo.path === activePath ? '' : undefined,
                  title: repo.path,
                  onClick: () => setActivePath(repo.path),
                },
                h(G.Icon, { name: 'git', size: 13 }),
                h(
                  'span',
                  { className: 'ide-git-repo-meta' },
                  h('span', { className: 'ide-git-repo-name' }, repo.rel === '' ? t('git.workspaceRoot') : repo.rel),
                  h('span', { className: 'ide-git-repo-branch' }, summary?.branch || '—'),
                ),
                changeCount > 0 ? h('span', { className: 'ide-badge' }, String(changeCount)) : null,
                ahead > 0 ? h('span', { className: 'ide-git-repo-sync' }, `↑${ahead}`) : null,
                behind > 0 ? h('span', { className: 'ide-git-repo-sync' }, `↓${behind}`) : null,
              )
            }),
          ),
        )
      : null,
    h(
      'div',
      { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } },
      repos === null
        ? h('div', { className: 'ide-panel-body' }, h(G.Empty, { title: t('common.loading') }))
      : h(G.GitRepoDetail, {
            key: activeRepo !== null ? activeRepo.path : 'root',
            ...detailProps,
            repo: activeRepo,
          }),
    ),
  )
}

G.GitChangeRow = function GitChangeRow(props) {
  const t = G.useT()
  const change = props.change
  /* 未跟踪文件在 git porcelain 里是 ??，面板里显示成更直观的 U（Untracked）；
     冲突单独显示 C（Conflict），比 M/A/D 更能说明「这里需要人处理」 */
  const rawStatus = typeof change.status === 'string' ? change.status : ''
  /* XY 两列：已暂存行显示 X，工作树行显示 Y；半暂存 MM 不会两边都写成 MM */
  const worktreeStatus = typeof change.worktreeStatus === 'string' && change.worktreeStatus !== ' ' ? change.worktreeStatus : ''
  const displayStatus = change.conflict === true
    ? 'C'
    : change.untracked === true || rawStatus === '??'
      ? 'U'
      : props.staged === true
        ? (rawStatus[0] ?? '')
        : (worktreeStatus || rawStatus.slice(1) || rawStatus[0] || '')
  return h(
    'div',
    {
      className: 'ide-git-change',
    },
    /* 打开 diff 的命中区做成真 button：键盘聚焦后 Enter/Space 即开，右键菜单仍挂在这里。
       行容器不能是 button（里面还有暂存/还原/解决冲突的按钮），所以只让这条路径可聚焦。 */
    h(
      'button',
      {
        type: 'button',
        className: 'ide-git-open',
        title: G.t('git.changeTitle', { path: change.path }),
        onClick: () => props.onOpen?.(),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          props.onContextMenu?.(event, change)
        },
      },
      h('span', { className: 'ide-git-status', 'data-kind': displayStatus }, displayStatus),
      h('span', { className: 'ide-git-path' }, change.path),
    ),
    typeof props.onResolve === 'function'
      ? h(
          'button',
          {
            type: 'button',
            className: 'ide-iconbtn',
            title: `${t('git.resolveConflict')}${change.path === undefined ? '' : `: ${change.path}`}`,
            disabled: props.pending,
            onClick: (event) => {
              event.stopPropagation()
              props.onResolve?.()
            },
          },
          h(G.Icon, { name: 'branch', size: 13 }),
        )
      : null,
    props.staged !== true && typeof props.onRevert === 'function'
      ? h(
          'button',
          {
            type: 'button',
            className: 'ide-iconbtn',
            title: props.revertLabel ?? t('git.discardFile'),
            disabled: props.pending,
            onClick: (event) => {
              event.stopPropagation()
              props.onRevert?.()
            },
          },
          h(G.Icon, { name: 'undo', size: 13 }),
        )
      : null,
    typeof props.onAction === 'function'
      ? h(
          'button',
          {
            type: 'button',
            className: 'ide-iconbtn',
            title: props.actionLabel,
            disabled: props.pending,
            onClick: (event) => {
              event.stopPropagation()
              props.onAction?.()
            },
          },
          h(G.Icon, { name: props.actionIcon, size: 13 }),
        )
      : null,
  )
}

/* ── SSH 主机 ──────────────────────────────────────────────────────────── */
G.SshPanel = function SshPanel(props) {
  const t = G.useT()
  const [state, setState] = useState({ status: 'loading', hosts: [], error: '', configPath: '', available: true, binary: '' })
  const seqRef = useRef(0)

  const refresh = useCallback(async () => {
    const seq = seqRef.current + 1
    seqRef.current = seq
    setState((current) => ({ ...current, status: 'loading', error: '' }))
    try {
      const value = await G.api('ssh.hosts', {})
      if (seq !== seqRef.current) return
      setState({ status: 'ready', hosts: value.hosts ?? [], error: '', configPath: value.configPath ?? '', available: value.available !== false, binary: value.binary ?? '' })
    } catch (error) {
      if (seq !== seqRef.current) return
      setState({ status: 'error', hosts: [], error: G.errorText(error), configPath: '', available: true, binary: '' })
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh, props.refreshToken])

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    h(
      'div',
      { className: 'ide-panel-head' },
      h('span', { className: 'ide-panel-head-title' }, t('ssh.hosts')),
      h(G.IconButton, { title: t('ssh.refresh'), onClick: () => void refresh() }, h(G.Icon, { name: 'refresh', size: 13 })),
    ),
    h(
      'div',
      { className: 'ide-panel-body ide-scroll' },
      state.error !== '' ? h('div', { className: 'ide-error-banner' }, state.error) : null,
      state.status === 'ready' && state.available === false ? h('div', { className: 'ide-error-banner' }, t('ssh.notAvailable')) : null,
      state.status === 'loading'
        ? h(G.Empty, { title: t('common.loading') })
        : state.hosts.length === 0
          ? h(G.Empty, { icon: 'server', title: t('ssh.noHosts'), hint: t('ssh.configHint') })
          : h(
              'div',
              { style: { padding: '6px 6px', display: 'flex', flexDirection: 'column', gap: 1 } },
              ...state.hosts.map((host) =>
                h(
                  'div',
                  {
                    key: host.alias,
                    className: 'ide-ssh-host',
                    title: t('ssh.connectHint'),
                    role: 'button',
                    tabIndex: 0,
                    onClick: () => props.onConnect?.(host.alias, state.binary),
                    onKeyDown: (event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      props.onConnect?.(host.alias, state.binary)
                    },
                  },
                  h(G.Icon, { name: 'server', size: 14 }),
                  h('span', { className: 'ide-ssh-alias' }, host.alias),
                  h('span', { className: 'ide-ssh-hostname' }, [host.user ? `${host.user}@` : '', host.host !== host.alias ? host.host : '', host.port ? `:${host.port}` : ''].join('')),
                  h(G.Icon, { name: 'arrow-right', size: 13 }),
                ),
              ),
            ),
      state.configPath ? h('div', { className: 'ide-hint', style: { padding: '8px 10px' } }, state.configPath) : null,
    ),
  )
}

/* ── 问题面板 ──────────────────────────────────────────────────────────── */
/* 数据源是编辑器侧 publishProblems 写入的 G.problemsStore（按 path 分组，
   带 items 明细）。面板只读，不自己跑诊断——诊断流水在 20-editor.js。 */
G.ProblemsPanel = function ProblemsPanel(props) {
  const t = G.useT()
  const problems = G.useProblems()
  const onOpenFile = props?.onOpenFile
  const [menu, setMenu] = useState(null)
  const menuRef = useRef(null)
  const menuTriggerRef = useRef(null)

  const groups = useMemo(() => {
    const list = []
    for (const [path, entry] of Object.entries(problems ?? {})) {
      if (entry === null || entry === undefined) continue
      const items = Array.isArray(entry.items) ? entry.items : []
      if (items.length === 0 && (entry.errors ?? 0) + (entry.warnings ?? 0) === 0) continue
      list.push({
        path,
        errors: Math.max(0, Number(entry.errors) || 0),
        warnings: Math.max(0, Number(entry.warnings) || 0),
        /* 明细本身有 200 条上限，被截断要说出来，否则计数与可见行数对不上 */
        itemsTruncated: entry.itemsTruncated === true,
        items: items.slice().sort((a, b) => (a.line - b.line) || (a.column - b.column)),
      })
    }
    /* 先按错误数、再按路径排序：有错的文件永远在最上面 */
    list.sort((a, b) => (b.errors - a.errors) || (b.warnings - a.warnings) || a.path.localeCompare(b.path))
    return list
  }, [problems])

  const totals = useMemo(() => {
    let errors = 0
    let warnings = 0
    for (const group of groups) {
      errors += group.errors
      warnings += group.warnings
    }
    return { errors, warnings }
  }, [groups])

  const currentGroup = groups.find((group) => group.path === props?.activePath)

  const openAt = (path, item) => {
    try {
      onOpenFile?.(path, Number(item?.line) || 1, Number(item?.column) || 1)
    } catch {
      /* 面板跳转失败不该炸整个左栏 */
    }
  }

  G.useExplorerMenuFocus(menu, menuRef, menuTriggerRef, () => setMenu(null))

  const menuElement = menu === null ? null : G.portal(h(
    'div',
    { style: { position: 'fixed', inset: 0, zIndex: 2147483000 }, onMouseDown: () => setMenu(null) },
    h(
      'div',
      { ref: menuRef, className: 'ide-menu', role: 'menu', style: { position: 'fixed', left: menu.x, top: menu.y, width: 200 }, onMouseDown: (event) => event.stopPropagation() },
      h(G.MenuItem, {
        icon: 'file',
        label: t('problems.sendCurrent'),
        disabled: currentGroup === undefined,
        onClick: () => {
          setMenu(null)
          if (currentGroup !== undefined) props.onReference(G.problemsContextText(problems, currentGroup.path))
        },
      }),
      h(G.MenuItem, {
        icon: 'files',
        label: t('problems.sendAll', { count: groups.reduce((sum, group) => sum + group.items.length, 0) }),
        disabled: groups.length === 0,
        onClick: () => {
          setMenu(null)
          props.onReference(G.problemsContextText(problems))
        },
      }),
    ),
  ))

  return h(
    React.Fragment,
    null,
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
      h(
        'div',
        { className: 'ide-panel-head' },
        h('span', { className: 'ide-panel-head-title' }, t('problems.title')),
        totals.errors > 0 ? h('span', { className: 'ide-problems-count', style: { color: '#e5534b' } }, String(totals.errors)) : null,
        totals.warnings > 0 ? h('span', { className: 'ide-problems-count', style: { color: '#d29922' } }, String(totals.warnings)) : null,
        props?.onReference !== undefined
          ? h(G.IconButton, {
              title: t('problems.send'),
              disabled: groups.length === 0,
              onClick: (event) => {
                const rect = event?.currentTarget?.getBoundingClientRect?.()
                if (rect === undefined) return
                menuTriggerRef.current = event.currentTarget ?? null
                const width = window.innerWidth || 0
                const height = window.innerHeight || 0
                setMenu({ x: Math.max(8, Math.min(rect.right - 200, width - 208)), y: Math.max(8, Math.min(rect.bottom + 4, height - 100)) })
              },
            }, h(G.Icon, { name: 'send', size: 13 }))
          : null,
        props?.onFixAll !== undefined
          ? h(G.IconButton, { title: t('problems.fix'), onClick: () => props.onFixAll() }, h(G.Icon, { name: 'sparkles', size: 13 }))
          : null,
      ),
      h(
        'div',
        { className: 'ide-panel-body ide-scroll', style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' } },
        groups.length === 0
          ? h(G.Empty, { icon: 'check', title: t('problems.empty'), hint: t('problems.emptyHint') })
          : groups.map((group) =>
              h(
                'div',
                { key: group.path, className: 'ide-problems-file' },
                h(
                  'div',
                  {
                    className: 'ide-problems-file-head',
                    title: group.path,
                  },
                  h(G.Icon, { name: 'file', size: 12 }),
                  h('span', { className: 'ide-problems-file-name' }, G.basename(group.path)),
                  h('span', { className: 'ide-problems-file-dir' }, G.dirname(group.path)),
                ),
                group.itemsTruncated === true
                  ? h('div', { key: `${group.path}:truncated`, className: 'ide-problems-item' }, h('span', { className: 'ide-problems-message' }, t('problems.truncated')))
                  : null,
                group.items.map((item, index) =>
                  h(
                    'div',
                    {
                      key: `${group.path}:${item.line}:${item.column}:${index}`,
                      className: 'ide-problems-item',
                      role: 'button',
                      tabIndex: 0,
                      title: `${group.path}:${item.line}:${item.column}`,
                      onClick: () => openAt(group.path, item),
                      onKeyDown: (event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        openAt(group.path, item)
                      },
                    },
                    h(G.Icon, { name: item.severity === 1 ? 'warn' : (item.severity === 0 ? 'warn' : 'info'), size: 12 }),
                    h('span', { className: 'ide-problems-line' }, String(item.line)),
                    h('span', { className: 'ide-problems-message' }, String(item.message ?? '')),
                  ),
                ),
              ),
            ),
      ),
    ),
    menuElement,
  )
}
