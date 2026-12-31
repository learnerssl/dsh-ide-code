/**
 * 46-gitgraph：Git Graph 视图（类似 Cursor / Git Graph 扩展的提交图）。
 * 以编辑器标签页的形式打开；纯前端计算泳道布局，Host 只提供 git log 数据。
 */

/** 泳道颜色（跟随强调色，深浅主题都可读）。 */
const IDE_GRAPH_COLORS = ['#e06c75', '#61afef', '#98c379', '#e5c07b', '#c678dd', '#56b6c2', '#d19a66', '#7f9cf5']

/**
 * 计算提交图泳道布局（纯函数，供测试）。
 * @param {Array<{hash:string, parents:string[]}>} commits 新→旧
 * @returns {{rows: Array<object>, laneCount: number, hashRow: Map<string, number>}}
 */
G.gitGraphLayout = function gitGraphLayout(commits) {
  const lanes = []
  const rows = []
  const hashRow = new Map()
  for (const commit of commits) {
    let lane = lanes.indexOf(commit.hash)
    if (lane === -1) {
      const free = lanes.indexOf(null)
      lane = free === -1 ? lanes.length : free
      lanes[lane] = commit.hash
    }
    rows.push({ commit, lane, lanesBefore: lanes.slice() })
    hashRow.set(commit.hash, rows.length - 1)
    const firstParent = commit.parents[0]
    /* 第一父已在其他活跃泳道时不再复制，避免重复挂起和残留竖线 */
    lanes[lane] = firstParent !== undefined && lanes.indexOf(firstParent) === -1 ? firstParent : null
    const extraParents = commit.parents.slice(1).filter((parent) => lanes.indexOf(parent) === -1)
    if (extraParents.length > 0) {
      for (const parent of extraParents) {
        /* 不压缩中间空位：新父优先填首个空泳道（含刚释放的本列），无空位才追加，
           否则其他活跃分支列号漂移并产生假连线 */
        const free = lanes.indexOf(null)
        if (free === -1) lanes.push(parent)
        else lanes[free] = parent
      }
    }
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
  }
  for (let index = 0; index < rows.length; index += 1) {
    rows[index].lanesAfter = index + 1 < rows.length ? rows[index + 1].lanesBefore.slice() : []
  }
  let laneCount = 1
  for (const row of rows) {
    laneCount = Math.max(laneCount, row.lane + 1, row.lanesBefore.length, row.lanesAfter.length)
  }
  return { rows, laneCount, hashRow }
}

/** 提交连到父提交应落到的泳道：优先下一行实际所在泳道，找不到再回退父提交自身所在行的泳道。 */
G.gitGraphParentLane = function gitGraphParentLane(row, parent, rows, hashRow) {
  const afterLane = row.lanesAfter.indexOf(parent)
  if (afterLane !== -1) return afterLane
  const targetRow = hashRow.get(parent)
  return targetRow === undefined ? -1 : rows[targetRow].lane
}

/** 提交行（含泳道 SVG）。 */
function ideGraphRow(props) {
  const t = G.useT()
  const row = props.row
  const laneWidth = 14
  const rowHeight = 26
  const width = Math.max(laneWidth, props.laneCount * laneWidth)
  const cx = (lane) => lane * laneWidth + laneWidth / 2
  const cy = rowHeight / 2
  const color = (lane) => IDE_GRAPH_COLORS[lane % IDE_GRAPH_COLORS.length]
  const elements = []
  // 上方泳道竖线
  for (let lane = 0; lane < row.lanesBefore.length; lane += 1) {
    if (row.lanesBefore[lane] === null || row.lanesBefore[lane] === undefined) continue
    elements.push(h('line', { key: `b:${lane}`, x1: cx(lane), y1: 0, x2: cx(lane), y2: cy, stroke: color(lane), strokeWidth: 1.6, opacity: 0.85 }))
  }
  // 下方泳道竖线
  for (let lane = 0; lane < row.lanesAfter.length; lane += 1) {
    if (row.lanesAfter[lane] === null || row.lanesAfter[lane] === undefined) continue
    elements.push(h('line', { key: `a:${lane}`, x1: cx(lane), y1: cy, x2: cx(lane), y2: rowHeight, stroke: color(lane), strokeWidth: 1.6, opacity: 0.85 }))
  }
  // 提交 → 父提交连线
  const parents = row.commit.parents ?? []
  parents.forEach((parent, index) => {
    let targetLane = -1
    targetLane = G.gitGraphParentLane(row, parent, props.rows, props.hashRow)
    if (targetLane === -1) targetLane = row.lane
    if (targetLane === row.lane) return
    const x1 = cx(row.lane)
    const x2 = cx(targetLane)
    elements.push(
      h('path', {
        key: `p:${index}`,
        d: `M ${x1} ${cy} C ${x1} ${cy + 10}, ${x2} ${cy + 8}, ${x2} ${rowHeight}`,
        fill: 'none',
        stroke: color(targetLane),
        strokeWidth: 1.6,
        opacity: 0.9,
      }),
    )
  })
  // 提交节点
  elements.push(h('circle', { key: 'dot', cx: cx(row.lane), cy, r: 3.6, fill: color(row.lane), stroke: 'var(--ide-bg, #111)', strokeWidth: 1.2 }))
  return h(
    'div',
    {
      className: 'ide-graph-row',
      'data-selected': props.selected === true ? '' : undefined,
      role: 'button',
      tabIndex: 0,
      onClick: () => props.onSelect(row.commit),
      onKeyDown: (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        props.onSelect(row.commit)
      },
      title: row.commit.subject,
    },
    h('span', { className: 'ide-graph-svg', style: { width, minWidth: width } }, h('svg', { width, height: rowHeight }, ...elements)),
    h('span', { className: 'ide-graph-refs' }, ...(row.commit.refs ?? []).slice(0, 3).map((ref) => {
      const current = ref.startsWith('HEAD -> ')
      const clean = current ? ref.slice('HEAD -> '.length) : ref
      return h('span', { key: ref, className: 'ide-graph-ref', 'data-current': current || clean === props.branch ? '' : undefined }, current ? `HEAD -> ${clean}` : clean)
    })),
    h('span', { className: 'ide-graph-subject' }, row.commit.subject),
    h('span', { className: 'ide-graph-meta' }, row.commit.author),
    h('span', { className: 'ide-graph-meta' }, row.commit.when),
  )
}

G.GitGraphView = function GitGraphView(props) {
  const t = G.useT()
  const root = typeof props.root === 'string' && props.root !== '' ? props.root : null
  const repo = typeof props.repo === 'string' && props.repo !== '' ? props.repo : undefined
  const [state, setState] = useState({ status: 'loading', commits: [], branch: '', error: '', scope: '' })
  const [selected, setSelected] = useState(null)
  const [detail, setDetail] = useState({ status: 'idle', files: [], error: '' })
  const [showAll, setShowAll] = useState(true)
  const [copyTip, setCopyTip] = useState('')
  const copyTipTimerRef = useRef(null)
  useEffect(() => () => {
    if (copyTipTimerRef.current !== null) window.clearTimeout(copyTipTimerRef.current)
  }, [])
  /* 数据归属 root + repo + showAll；切 scope 后旧 state 在 render 阶段也不再展示 */
  const scope = JSON.stringify([root, repo === undefined ? null : repo, showAll])
  const current = state.scope === scope ? state : { status: 'loading', commits: [], branch: '', error: '' }

  useEffect(() => {
    /* 提交列表重载（切仓/刷新/切换 all）后旧 selected 可能已不存在于新图，侧栏详情会停在过期提交上 */
    setSelected(null)
    if (root === null) {
      setState({ status: 'ready', commits: [], branch: '', error: '' })
      return undefined
    }
    let cancelled = false
    setState((previous) => {
      /* 同 scope 手动 refresh 保留旧图；切 scope 立即清空旧提交并进入 loading */
      if (previous.scope !== scope) return { status: 'loading', commits: [], branch: '', error: '', scope }
      return { ...previous, status: previous.commits.length === 0 ? 'loading' : 'refreshing', error: '' }
    })
    void G.api('git.graph', { root, repo, all: showAll })
      .then((value) => {
        if (cancelled) return
        setState({
          status: 'ready',
          commits: Array.isArray(value?.commits) ? value.commits : [],
          branch: typeof value?.branch === 'string' ? value.branch : '',
          error: typeof value?.error === 'string' ? value.error : '',
          scope,
        })
      })
      .catch((error) => {
        if (cancelled) return
        setState({ status: 'error', commits: [], branch: '', error: G.errorText(error), scope })
      })
    return () => {
      cancelled = true
    }
  }, [scope, root, repo, props.refreshToken, showAll])

  /* 选中提交后拉取改动文件列表 */
  useEffect(() => {
    /* 切 scope 瞬间旧 selected 不属于新 scope，绝不能拿旧 hash 向新 root/repo 发请求 */
    if (root === null || selected === null || state.scope !== scope) {
      setDetail({ status: 'idle', files: [], error: '' })
      return undefined
    }
    let cancelled = false
    setDetail({ status: 'loading', files: [], error: '' })
    void G.api('git.commitFiles', { root, repo, hash: selected.hash })
      .then((value) => {
        if (cancelled) return
        setDetail({ status: 'ready', files: Array.isArray(value?.files) ? value.files : [], error: '' })
      })
      .catch((error) => {
        if (cancelled) return
        setDetail({ status: 'error', files: [], error: G.errorText(error) })
      })
    return () => {
      cancelled = true
    }
  }, [root, repo, selected, scope, state.scope])

  const layout = useMemo(() => G.gitGraphLayout(current.commits), [current.commits])

  const copyHash = async (hash) => {
    const clipboard = navigator.clipboard
    /* 非安全上下文/权限被拒时按钮必须给反馈，否则用户以为点击无效反复点 */
    const failTip = () => {
      setCopyTip(t('graph.copyFailed'))
      if (copyTipTimerRef.current !== null) window.clearTimeout(copyTipTimerRef.current)
      copyTipTimerRef.current = window.setTimeout(() => { copyTipTimerRef.current = null; setCopyTip('') }, 1500)
    }
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') { failTip(); return }
    try {
      await clipboard.writeText(hash)
      setCopyTip(t('graph.copied'))
      /* 连续复制时旧计时器会把新提示提前清空；卸载时也必须清掉 */
      if (copyTipTimerRef.current !== null) window.clearTimeout(copyTipTimerRef.current)
      copyTipTimerRef.current = window.setTimeout(() => { copyTipTimerRef.current = null; setCopyTip('') }, 1500)
    } catch {
      failTip()
    }
  }

  const header = h(
    'div',
    { className: 'ide-graph-head' },
    h(G.Icon, { name: 'graph', size: 14 }),
    h('span', { className: 'ide-panel-head-title' }, t('graph.title')),
    current.branch !== '' ? h('span', { className: 'ide-graph-branch' }, h(G.Icon, { name: 'branch', size: 12 }), current.branch) : null,
    h('div', { style: { flex: '1 1 auto' } }),
    copyTip !== '' ? h('span', { className: 'ide-hint' }, copyTip) : null,
    h(G.Button, { icon: 'branch', title: t('graph.toggleAll'), onClick: () => setShowAll((value) => value !== true) }, showAll === true ? t('graph.allBranches') : t('graph.currentBranch')),
    h(G.IconButton, { title: t('graph.refresh'), onClick: () => props.onRefresh?.() }, h(G.Icon, { name: 'refresh', size: 13 })),
  )

  if (root === null) {
    return h('div', { className: 'ide-graph-view' }, header, h(G.Empty, { icon: 'branch', title: t('graph.noProject') }))
  }
  if (current.status === 'loading') {
    return h('div', { className: 'ide-graph-view' }, header, h('div', { className: 'ide-graph-loading' }, h(G.Spinner), t('common.loading')))
  }
  if (current.error !== '') {
    return h('div', { className: 'ide-graph-view' }, header, h('div', { className: 'ide-error-banner', style: { margin: 10 } }, current.error))
  }
  if (current.commits.length === 0) {
    return h('div', { className: 'ide-graph-view' }, header, h(G.Empty, { icon: 'branch', title: t('graph.noCommits') }))
  }

  const aside = selected === null
    ? h('div', { className: 'ide-graph-aside ide-graph-aside-empty' }, t('graph.selectCommitHint'))
    : h(
        'div',
        { className: 'ide-graph-aside' },
        h(
          'div',
          { className: 'ide-graph-commit' },
          h('div', { className: 'ide-graph-commit-subject' }, selected.subject),
          h('div', { className: 'ide-graph-commit-meta' }, h('code', null, selected.short), h('span', null, selected.author), h('span', null, selected.when)),
          h(
            'div',
            { className: 'ide-graph-commit-actions' },
            h(G.Button, { icon: 'files', onClick: () => copyHash(selected.hash) }, t('graph.copyHash')),
            selected.refs !== null && selected.refs !== undefined && selected.refs.length > 0
              ? h('span', { className: 'ide-graph-refs' }, ...selected.refs.slice(0, 4).map((ref) => h('span', { key: ref, className: 'ide-graph-ref' }, ref)))
              : null,
          ),
        ),
        h('div', { className: 'ide-graph-files-head' }, t('graph.changedFiles'), detail.status === 'ready' ? h('span', { className: 'ide-graph-files-count' }, String(detail.files.length)) : null),
        detail.status === 'loading'
          ? h('div', { className: 'ide-graph-loading', style: { height: 80 } }, h(G.Spinner), t('common.loading'))
          : detail.status === 'error'
            ? h('div', { className: 'ide-error-banner', style: { margin: 8 } }, detail.error)
            : detail.files.length === 0
              ? h('div', { className: 'ide-hint', style: { padding: '8px 12px' } }, t('graph.noChangedFiles'))
              : h(
                  'div',
                  { className: 'ide-graph-files' },
                  ...detail.files.map((file) =>
                    h(
                      'button',
                      {
                        key: `${file.status}:${file.path}`,
                        type: 'button',
                        className: 'ide-graph-file',
                        title: t('graph.openFileDiff'),
                        onClick: () => props.onOpenCommitFile?.(selected, file),
                      },
                      h('span', { className: 'ide-graph-file-status', 'data-kind': file.status }, file.status),
                      h('span', { className: 'ide-graph-file-path' }, file.path),
                    ),
                  ),
                ),
      )

  return h(
    'div',
    { className: 'ide-graph-view' },
    header,
    h(
      'div',
      { className: 'ide-graph-split' },
      h(
        'div',
        { className: 'ide-graph-body ide-scroll' },
        ...layout.rows.map((row) =>
          h(ideGraphRow, {
            key: row.commit.hash,
            row,
            rows: layout.rows,
            hashRow: layout.hashRow,
            laneCount: layout.laneCount,
            branch: current.branch,
            selected: selected !== null && selected.hash === row.commit.hash,
            onSelect: (commit) => setSelected(commit),
          }),
        ),
      ),
      aside,
    ),
  )
}


/* ── 行历史视图（选中区块的 Git 历史） ───────────────────────────────── */
/** 把 `git log -L --patch` 的补丁拆成带类型的行，供前端上色。
 *  meta 行（diff --git / index / --- / +++ / 模式行）是纯噪声，渲染时丢掉。 */
G.historyPatchRows = function historyPatchRows(patch) {
  if (typeof patch !== 'string' || patch === '') return []
  const rows = []
  /* hunk 内的增删行内容本身可以以 '-- ' / '++ ' 开头（SQL/Lua 注释），拼上前缀就成了
     '--- ' / '+++ '。只有 hunk 外的这些前缀才是文件头噪声，hunk 内按 +/- 判增删。 */
  let inHunk = false
  for (const line of patch.split('\n')) {
    let kind = 'context'
    if (line.startsWith('diff --git ')) { kind = 'meta'; inHunk = false }
    else if (line.startsWith('@@')) { kind = 'hunk'; inHunk = true }
    else if (
      line.startsWith('\\') || (!inHunk && (
        line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')
        || line.startsWith('new file mode') || line.startsWith('deleted file mode')
        || line.startsWith('old mode') || line.startsWith('new mode') || line.startsWith('Binary files'))
      )
    ) kind = 'meta'
    else if (line.startsWith('+')) kind = 'add'
    else if (line.startsWith('-')) kind = 'del'
    rows.push({ kind, text: line })
  }
  return rows
}

/**
 * 46-gitgraph：选中代码块的按行历史。
 * Host 用 `git log -L<start>,<end>` 取每个触及该行的提交和该行范围的补丁；
 * 点提交 → 走 App 的 openCommitFile，复用现成的整文件 diff 视图。
 */
G.LineHistoryView = function LineHistoryView(props) {
  const t = G.useT()
  const root = typeof props.root === 'string' && props.root !== '' ? props.root : null
  const path = typeof props.path === 'string' ? props.path : ''
  const start = Number.isInteger(props.start) && props.start > 0 ? props.start : 1
  const end = Number.isInteger(props.end) && props.end >= start ? props.end : start
  const [state, setState] = useState({ status: 'loading', commits: [], error: '', repo: null, gitPath: path, scope: '' })
  const [tick, setTick] = useState(0)
  /* 数据归属 root + path + start + end；切 scope 后旧 commits 在 render 阶段立即失效 */
  const scope = JSON.stringify([root, path, start, end])
  const current = state.scope === scope
    ? state
    : { status: 'loading', commits: [], error: '', repo: null, gitPath: path }

  useEffect(() => {
    if (root === null || path === '') {
      setState({ status: 'ready', commits: [], error: '', repo: null, gitPath: path, scope })
      return undefined
    }
    let alive = true
    setState((previous) => ({ ...previous, status: 'loading', error: '', scope }))
    G.api('git.lineHistory', { root, path, start, end })
      .then((value) => {
        if (!alive) return
        /* Host 对越界/未知路径不抛错，返回 error 文本 */
        setState({
          status: 'ready',
          commits: Array.isArray(value?.commits) ? value.commits : [],
          error: typeof value?.error === 'string' ? value.error : '',
          repo: typeof value?.repo === 'string' ? value.repo : null,
          gitPath: typeof value?.path === 'string' && value.path !== '' ? value.path : path,
          scope,
        })
      })
      .catch((error) => {
        if (!alive) return
        setState({ status: 'ready', commits: [], error: G.errorText(error), repo: null, gitPath: path, scope })
      })
    return () => { alive = false }
  }, [root, path, start, end, tick])

  const header = h(
    'div',
    { className: 'ide-history-head' },
    h(G.Icon, { name: 'graph', size: 14 }),
    h('span', { className: 'ide-panel-head-title' }, t('history.title')),
    h('span', { className: 'ide-history-path', title: path }, t('history.range', { path: G.basename(path), start, end })),
    h('div', { style: { flex: '1 1 auto' } }),
    h(G.IconButton, { title: t('common.refresh'), onClick: () => setTick((value) => value + 1) }, h(G.Icon, { name: 'refresh', size: 13 })),
  )

  if (root === null) {
    return h('div', { className: 'ide-history-view' }, header, h(G.Empty, { icon: 'seal', title: t('history.noProject') }))
  }
  if (current.status === 'loading') {
    return h('div', { className: 'ide-history-view' }, header, h('div', { className: 'ide-history-loading' }, h(G.Spinner), t('history.loading')))
  }
  if (current.error !== '') {
    return h('div', { className: 'ide-history-view' }, header, h('div', { className: 'ide-error-banner', style: { margin: 10 } }, current.error))
  }
  if (current.commits.length === 0) {
    return h('div', { className: 'ide-history-view' }, header, h(G.Empty, { icon: 'branch', title: t('history.noCommits') }))
  }

  return h(
    'div',
    { className: 'ide-history-view' },
    header,
    h(
      'div',
      { className: 'ide-history-body ide-scroll' },
      ...current.commits.map((commit) =>
        h(
          'button',
          {
            key: commit.hash,
            type: 'button',
            className: 'ide-history-item',
            title: t('history.openCommitDiff'),
            /* gitPath 是仓库内相对路径（嵌套仓库已换算），openCommitFile 需要它 + 仓库根 */
            onClick: () => props.onOpenCommitFile?.(commit, { path: current.gitPath }, current.repo),
          },
          h(
            'div',
            { className: 'ide-history-item-head' },
            h('code', null, commit.short),
            h('span', { className: 'ide-history-item-subject' }, commit.subject),
          ),
          h('div', { className: 'ide-history-item-meta' }, h('span', null, commit.author), h('span', null, commit.when)),
          commit.patch === ''
            ? null
            : h(
                'pre',
                { className: 'ide-history-patch' },
                ...G.historyPatchRows(commit.patch)
                  .filter((row) => row.kind !== 'meta')
                  .map((row, index) => h('span', { key: index, className: 'ide-history-line', 'data-kind': row.kind }, row.text)),
              ),
        ),
      ),
      h('div', { className: 'ide-history-note' }, t('history.lineNote')),
    ),
  )
}
