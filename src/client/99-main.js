/**
 * 99-main：client 模块装配 —— 注册「IDE编程」侧边栏按钮与 main 面板。
 * 这是 build-client.mjs 拼接的最后一个文件，factory 必须在这里返回插件对象。
 */
/**
 * 把「IDE编程」作为一行注入到工作区行的「...」菜单里（第二个位置）。
 * DSH 的 workspace 菜单没有可用的 slot，只能在菜单弹出后克隆原生菜单项注入。
 * 菜单是复用的 portal 容器，打开时不产生 childList 变化，因此用点击/指针事件 + 轮询兜底触发扫描。
 */
G.installWorkspaceMenuEntry = function installWorkspaceMenuEntry(ctx) {
  if (typeof document === 'undefined') return () => {}
  let lastWorkspaceKey = ''
  let observer = null
  let scanTimer = 0
  let pollTimer = null
  let diagLogged = false

  const log = (message) => {
    try {
      void G.api('dev.log', { message: `menu-entry ${message}` }).catch(() => {})
    } catch {
      /* ignore */
    }
  }

  const removeInjected = () => {
    for (const node of Array.from(document.querySelectorAll('[data-ide-workspace-menu]'))) node.remove()
  }

  const labelOf = () => {
    try {
      return G.t('panel.label')
    } catch {
      return 'IDE编程'
    }
  }

  const isRenameText = (text) => text === '重命名' || /^rename$/i.test(text)
  const isDeleteText = (text) => text.includes('删除工作区') || /delete workspace/i.test(text)

  /** 找文本最深匹配的元素（避免选中包含图标的父容器）。 */
  const deepestByText = (scope, predicate) => {
    let best = null
    for (const element of Array.from(scope.querySelectorAll('*'))) {
      const text = (element.textContent ?? '').trim()
      if (text !== '' && predicate(text)) best = element
    }
    return best
  }

  /** 同时包含「重命名 / 删除工作区」的最小容器。 */
  const findWorkspaceMenu = () => {
    for (const menu of Array.from(document.querySelectorAll('[role="menu"]'))) {
      const text = menu.textContent ?? ''
      if (isDeleteText(text) && /重命名|rename/i.test(text)) return menu
    }
    for (const element of Array.from(document.body.querySelectorAll('div,ul,section'))) {
      const text = element.textContent ?? ''
      if (!isDeleteText(text) || !/重命名|rename/i.test(text)) continue
      let deeper = false
      for (const child of Array.from(element.children)) {
        const childText = child.textContent ?? ''
        if (isDeleteText(childText) && /重命名|rename/i.test(childText)) {
          deeper = true
          break
        }
      }
      if (!deeper) return element
    }
    return null
  }

  const injectInto = (menu) => {
    if (menu.querySelector('[data-ide-workspace-menu]') !== null) return true
    const renameEl = deepestByText(menu, isRenameText)
    const deleteEl = deepestByText(menu, isDeleteText)
    if (renameEl === null || deleteEl === null) return false
    /* 两个菜单项的最近公共父节点 = 菜单列表容器 */
    let list = renameEl.parentElement
    while (list !== null && !list.contains(deleteEl)) list = list.parentElement
    if (list === null) return false
    /* 从列表容器向上找一层得到完整的菜单项（含原生图标与内边距），而不是只克隆文字节点 */
    const liftToItem = (target) => {
      let item = target
      while (item.parentElement !== null && item.parentElement !== list) item = item.parentElement
      return item
    }
    const renameItem = liftToItem(renameEl)
    const deleteItem = liftToItem(deleteEl)
    const row = renameItem.cloneNode(true)
    row.setAttribute('data-ide-workspace-menu', '')
    /* 换标签：只替换最深的纯文本元素，保留原生图标 */
    const label = deepestByText(row, isRenameText)
    if (label !== null && label.children.length === 0) label.textContent = labelOf()
    else row.textContent = labelOf()
    row.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      void enterFromWorkspace(lastWorkspaceKey)
    }, true)
    try {
      list.insertBefore(row, deleteItem)
    } catch {
      return false
    }
    return true
  }

  const enterFromWorkspace = async (workspaceKey) => {
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    } catch {
      /* ignore */
    }
    G.pendingEntryWorkspace = typeof workspaceKey === 'string' && workspaceKey !== '' ? { key: workspaceKey } : null
    window.setTimeout(() => {
      try {
        G.enterIde()
      } catch (error) {
        console.error('[ide-code] 从工作区菜单进入失败', error)
      }
    }, 120)
  }

  const scan = () => {
    try {
      /* IDE 模式下主面板已被接管，工作区菜单根本不可达；而 Monaco 打字会持续改动 DOM，
         每次 mutation 都来扫一遍 body 的 textContent 纯属白烧 CPU。 */
      if (G.mode.get() === true) return
      const menu = findWorkspaceMenu()
      if (menu === null) return
      const injected = injectInto(menu)
      if (!diagLogged) {
        diagLogged = true
        log(`diag roleMenus=${document.querySelectorAll('[role="menu"]').length} injected=${injected}`)
      }
    } catch (error) {
      if (!diagLogged) {
        diagLogged = true
        log(`diag error=${String(error && error.message ? error.message : error)}`)
      }
    }
  }

  const scheduleScan = (delayMs) => {
    if (scanTimer !== 0) return
    /* IDE 模式下工作区菜单不可达，连定时器都不必排：Monaco 每次输入都会触发 mutation。 */
    if (typeof G.mode?.get === 'function' && G.mode.get() === true) return
    scanTimer = window.setTimeout(() => {
      scanTimer = 0
      scan()
    }, typeof delayMs === 'number' ? delayMs : 50)
  }

  const onPointer = (event) => {
    scheduleScan(60)
    scheduleScan(220)
    try {
      const target = event.target
      const row = target !== null && target !== undefined && typeof target.closest === 'function'
        ? target.closest('[data-row-key^="workspace:"]')
        : null
      if (row !== null) lastWorkspaceKey = String(row.getAttribute('data-row-key') ?? '').slice('workspace:'.length)
    } catch {
      /* ignore */
    }
  }

  removeInjected()
  document.addEventListener('click', onPointer, true)
  document.addEventListener('pointerdown', onPointer, true)
  try {
    /* 经典模式长会话流式输出会持续改 DOM：只有工作区菜单（含删除/重命名）出现时排全量扫描，
       其余由指针事件触发，避免每秒十几次遍历整个 body。 */
    observer = new MutationObserver(() => {
      for (const menu of document.querySelectorAll('[role="menu"]')) {
        const text = menu.textContent ?? ''
        if (isDeleteText(text) && /重命名|rename/i.test(text)) {
          scheduleScan(60)
          return
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  } catch {
    observer = null
  }
  pollTimer = G.setVisibleInterval(() => {
    try {
      if (typeof G.mode?.get === 'function' && G.mode.get() === true) return
      if (document.querySelector('[role="menu"]') !== null) scan()
    } catch {
      /* ignore */
    }
  }, 500)
  return () => {
    pollTimer?.()
    pollTimer = null
    if (observer !== null) observer.disconnect()
    observer = null
    if (scanTimer !== 0) window.clearTimeout(scanTimer)
    scanTimer = 0
    document.removeEventListener('click', onPointer, true)
    document.removeEventListener('pointerdown', onPointer, true)
    removeInjected()
  }
}

/** 经典模式聊天标题行的文本入口：和「智能体团队」同款 link 样式，但文案直接叫「IDE编程」。 */
G.IdeHeaderEntry = function IdeHeaderEntry() {
  const ideVisible = G.useMode()
  if (ideVisible === true) return null
  return h(
    'button',
    {
      type: 'button',
      className: 'ide-header-entry',
      title: G.t('app.enterIdeHint'),
      'aria-label': G.t('app.title'),
      onClick: (event) => {
        try {
          event.preventDefault()
          event.stopPropagation()
        } catch {
          /* ignore */
        }
        try {
          G.pendingSessionEntry = true
          G.enterIde()
        } catch (error) {
          console.error('[ide-code] 进入IDE编程失败', error)
        }
      },
    },
    h('span', { className: 'ide-header-entry-label' }, G.t('panel.label')),
  )
}

/** 文件关联打开：订阅 Host 的 open.watch 事件（不再轮询文件），处理成功后 ack。 */
G.installOpenWithHandler = function installOpenWithHandler(ctx) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  let skip = false
  try {
    if (/welcome|update/i.test(String(location.href || ''))) skip = true
  } catch {
    skip = false
  }
  if (skip) return () => {}
  let stopped = false
  let busy = false
  let queuedPending = null
  let lastToken = ''
  let abortStream = null
  let reconnectTimer = 0
  let retryTimer = 0
  let logs = 20
  const log = (message) => {
    if (logs <= 0) return
    logs -= 1
    try { void G.api('dev.log', { message }).catch(() => {}) } catch { /* ignore */ }
  }
  const sleep = (ms) => new Promise((resolve) => { window.setTimeout(resolve, ms) })
  const ideReady = () => {
    try {
      return G.mode.get() === true
        && G.ideBootDone === true
        && typeof G.ideOpenPaths === 'function'
        && document.querySelector('.ide-overlay-root') !== null
    } catch {
      return false
    }
  }
  const waitIdeReady = async (maxAttempts = 100) => {
    for (let attempt = 0; attempt < maxAttempts && stopped !== true; attempt += 1) {
      if (ideReady()) return true
      await sleep(200)
    }
    return false
  }
  const openEntries = async (entries) => {
    if (!ideReady()) {
      log(`open-with enter ide mode=${G.mode.get() === true} hook=${typeof G.ideOpenPaths === 'function'} boot=${G.ideBootDone === true}`)
      try {
        G.pendingOpenEntries = entries
        G.pendingSessionEntry = false
        G.enterIde()
      } catch {
        return false
      }
      /* 必须等 IDE 覆盖层真正挂载 + App 初始 boot 完成，否则旧项目会覆盖刚打开的工作区 */
      if (!(await waitIdeReady())) return false
    }
    const result = await G.ideOpenPaths(entries)
    return result !== false
  }
  const handlePending = async (event) => {
    if (stopped) return
    if (busy) {
      queuedPending = event
      if (retryTimer !== 0) {
        window.clearTimeout(retryTimer)
        retryTimer = 0
      }
      return
    }
    const entries = event !== null && event !== undefined && Array.isArray(event.entries) ? event.entries : []
    const token = event !== null && event !== undefined && typeof event.token === 'string' ? event.token : ''
    if (entries.length === 0 || token === '' || token === lastToken) return
    if (retryTimer !== 0) {
      window.clearTimeout(retryTimer)
      retryTimer = 0
    }
    G.openWithActive = true
    busy = true
    log(`open-with pending token=${token} entries=${entries.length} paths=${entries.map((entry) => entry.path).join('|')}`)
    try {
      const ok = await openEntries(entries)
      if (stopped) return
      if (ok) {
        const ack = await G.api('open.ack', { token }).catch(() => ({ ok: false }))
        /* ack 失败时 Host 保留 pending 并在重连时重发同 token；此时若先写 lastToken，
           296 行的 token===lastToken 会把重发丢弃，文件永远打不开。仅 ack 成功才记账。 */
        if (ack?.ok === true) lastToken = token
        log(`open-with ack token=${token} ok=${ack?.ok === true}`)
        return
      }
      log(`open-with retry token=${token}`)
      if (retryTimer !== 0) window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(() => {
        retryTimer = 0
        void handlePending(event)
      }, 3000)
    } finally {
      /* 失败/异常/stopped 都必须复位，否则后续入口会被永久当作「正在处理」跳过 */
      busy = false
      G.openWithActive = false
      const next = queuedPending
      queuedPending = null
      if (next !== null && next !== undefined && !stopped) void handlePending(next)
    }
  }
  const scheduleReconnect = (delay = 1500) => {
    if (stopped) return
    if (reconnectTimer !== 0) return
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0
      connect()
    }, delay)
  }
  const connect = () => {
    if (stopped) return
    /* 上次失败的流可能还挂着：先断旧引用再建新流，否则每轮重连泄漏一个连接。 */
    if (abortStream !== null) {
      const previous = abortStream
      abortStream = null
      try {
        previous()
      } catch {
        /* 旧流已结束 */
      }
    }
    try {
      abortStream = G.stream('open.watch', {}, (event) => {
        if (event === null || event === undefined) return
        if (event.type === 'pending') void handlePending(event)
        else if (event.type === 'error') scheduleReconnect()
      }, () => scheduleReconnect())
      log('open-with stream connected')
    } catch {
      scheduleReconnect(3000)
    }
  }
  const start = () => {
    if (stopped) return
    void G.api('open.ensure', {}).catch(() => {})
    connect()
  }
  try {
    if (typeof ctx?.inject === 'function') ctx.inject(['layout'], () => start())
    else start()
  } catch {
    start()
  }
  return () => {
    stopped = true
    if (reconnectTimer !== 0) window.clearTimeout(reconnectTimer)
    if (retryTimer !== 0) window.clearTimeout(retryTimer)
    reconnectTimer = 0
    retryTimer = 0
    try { if (typeof abortStream === 'function') abortStream() } catch { /* ignore */ }
    abortStream = null
  }
}

/** 「更多」菜单里的入口行：点击进入IDE编程（从当前工作区进入）。 */
G.MoreMenuEntry = function MoreMenuEntry(props) {
  return h(
    'button',
    {
      type: 'button',
      className: 'ide-more-entry',
      role: 'menuitem',
      onClick: () => {
        try {
          props.onDismiss?.()
        } catch {
          /* ignore */
        }
        G.enterIde()
      },
    },
    h(G.Icon, { name: 'seal', size: 16 }),
    h('span', { className: 'ide-more-entry-label' }, G.t('panel.label')),
  )
}

const IDE_PLUGIN = {
  /* DSH 0.2.2-rc.2 起 ctx.uiSession.sessionStatus 变成需注入的独立服务，
     漏注入会在读取时抛 cannot get property "uiSession.sessionStatus" without inject */
  inject: ['uiSession', 'uiSession.sessionStatus'],
  apply(ctx) {
    G.ctx = ctx

    /* HMR 重载时如果仍处于 IDE 模式，重新打上标记（卸载清理会移除它） */
    try {
      if (typeof G.mode?.get === 'function' && G.mode.get() === true) document.documentElement.setAttribute('data-ide', '')
    } catch {
      /* ignore */
    }

    /* ── 清理「每会话右侧面板布局」里由 dsh-vscode-mode 留下的『文件编辑』标签 ──
     * 官方右侧栏会把每个会话的布局持久化到 localStorage（键 dsh.sidebar-right.v1.<sessionId>），
     * 切换会话时恢复该布局 → 历史上被 vscode-mode 写过标签的会话会「自动展开右侧栏」。
     * 这里在页面加载后清理这些残留键，让会话恢复成默认（收起）状态。 */
    const cleanStaleSidebarLayouts = () => {
      try {
        const keys = []
        for (let index = 0; index < window.localStorage.length; index += 1) {
          const key = window.localStorage.key(index)
          if (key !== null && key.startsWith('dsh.sidebar-right.v1.')) keys.push(key)
        }
        let removed = 0
        for (const key of keys) {
          const raw = window.localStorage.getItem(key)
          if (raw === null) continue
          if (raw.includes('edrvEditor') || raw.includes('vscode-mode')) {
            window.localStorage.removeItem(key)
            removed += 1
          }
        }
        if (removed > 0) {
          void G.api('dev.log', { message: `sidebar-layout-cleanup removed=${removed}/${keys.length}` }).catch(() => {})
        }
      } catch {
        /* localStorage 不可用时忽略 */
      }
    }
    cleanStaleSidebarLayouts()
    window.setTimeout(cleanStaleSidebarLayouts, 1500)
    window.setTimeout(cleanStaleSidebarLayouts, 5000)

    // 外部弹窗（设置等）打开时降低停靠层，避免遮挡弹窗导致关不掉
    try {
      if (typeof G.installDialogLayerWatch === 'function') {
        const disposeDialogWatch = G.installDialogLayerWatch(ctx)
        if (typeof disposeDialogWatch === 'function') ctx.effect(() => disposeDialogWatch, 'ide-code: dialog layer watch')
      }
    } catch (error) {
      console.error('[ide-code] 安装外部弹窗层级监听失败', error)
    }

    // 聊天框：粘贴系统文件 → 自动插入 @文件引用（内容匹配项目内文件后插入）
    try {
      if (typeof G.installChatFilePaste === 'function') {
        const disposeChatPaste = G.installChatFilePaste(ctx)
        if (typeof disposeChatPaste === 'function') ctx.effect(() => disposeChatPaste, 'ide-code: chat file paste')
      }
    } catch (error) {
      console.error('[ide-code] 安装聊天框文件粘贴失败', error)
    }

    // 文件拖拽 → @引用 / 代码选区复制 → 代码引用 / 引用 chip 点击跳回（原 dsh-drag-ref 能力）
    try {
      if (typeof G.installIdeRefBridge === 'function') {
        const disposeRefBridge = G.installIdeRefBridge(ctx)
        if (typeof disposeRefBridge === 'function') ctx.effect(() => disposeRefBridge, 'ide-code: explorer + code reference bridge')
      }
    } catch (error) {
      console.error('[ide-code] 安装引用桥失败', error)
    }

    // 样式（随插件 context 卸载自动移除）
    ctx.effect(() => G.injectStyles(), 'ide-code: styles')
    // 图标/按钮悬浮提示（自定义快速提示，替代慢速原生 title；随插件卸载移除）
    if (typeof G.installHoverTips === 'function') ctx.effect(() => G.installHoverTips(), 'ide-code: hover tips')

    // 文案：注册进 Client locale 服务；缺服务时保持内置中文
    const locale = ctx.get('locale')
    if (locale !== undefined && locale !== null) {
      try {
        ctx.effect(() => locale.register(IDE_NS, { zh: DICT_ZH, en: DICT_EN }), 'ide-code: locale')
        const bound = locale.bind(IDE_NS)
        G.t = (key, params) => bound(key, params)
        G.translate = G.t
      } catch (error) {
        console.error('[ide-code] 注册文案失败，使用内置中文', error)
      }
    }

    // 启动诊断：记录页面地址、真实 Host 基址与传输信息（排查桌面壳 dsh-app:// 连接问题）。
    try {
      const transport = typeof globalThis.__DSH_TRANSPORT__ === 'object' && globalThis.__DSH_TRANSPORT__ !== null ? globalThis.__DSH_TRANSPORT__ : null
      void G.api('dev.log', {
        message: `boot build=${G.BUILD || '?'} href=${location.href} base=${G.serverBase()} transport=${transport === null ? 'none' : JSON.stringify(transport)}`,
      }).catch(() => {})
    } catch {
      /* 诊断失败不影响启动 */
    }

    // 全局错误捕获：渲染/事件/异步异常都写入诊断日志（排查「切不进去」）。
    try {
      if (window.__ideErrorHooks !== true) {
        window.__ideErrorHooks = true
        let errorLogs = 30
        const logError = (kind, detail) => {
          if (errorLogs <= 0) return
          errorLogs -= 1
          try {
            void G.api('dev.log', { message: `${kind} ${String(detail).slice(0, 2000)}` }).catch(() => {})
          } catch {
            /* ignore */
          }
        }
        window.addEventListener('error', (event) => {
          const error = event && event.error
          logError('window-error', `${event && event.message ? event.message : ''} | ${error && error.stack ? error.stack : ''}`)
        })
        window.addEventListener('unhandledrejection', (event) => {
          const reason = event && event.reason
          logError('unhandled-rejection', reason && reason.stack ? reason.stack : String(reason))
        })
      }
    } catch {
      /* ignore */
    }

    // IDE 快捷键：接入 DSH 原生快捷键派发（只做命令改派，不修改其定义/配置），
    // 另外安装 DOM 兜底桥（给未被原生拦截的组合用）。
    try {
      if (typeof G.installShortcutIntegration === 'function' && typeof ctx.inject === 'function') {
        ctx.inject(['shortcuts'], (scope) => {
          try {
            let service
            try {
              service = typeof scope.get === 'function' ? scope.get('shortcuts') : scope.shortcuts
            } catch {
              service = undefined
            }
            if (service !== undefined && service !== null) {
              const disposeShortcuts = G.installShortcutIntegration(service)
              if (typeof disposeShortcuts === 'function') ctx.effect(() => disposeShortcuts, 'ide-code: shortcuts')
            }
          } catch (error) {
            console.error('[ide-code] 安装原生快捷键集成失败', error)
          }
        })
      }
    } catch (error) {
      console.error('[ide-code] 快捷键服务不可用', error)
    }

    // 编辑器焦点/命令通道自检（每个页面会话一次，只读安全：只做聚焦 + 全选）
    try {
      if (window.sessionStorage.getItem('ide-editor-focus-selftest-v2') !== '1') {
        window.sessionStorage.setItem('ide-editor-focus-selftest-v2', '1')
        let attempts = 0
        const runSelfTest = () => {
          attempts += 1
          try {
            const debug = G.__ideEditorDebug
            if (debug === undefined || debug === null) {
              if (attempts < 40) {
                window.setTimeout(runSelfTest, 500)
                return
              }
              void G.api('dev.log', { message: 'editor-focus-selftest no-editor-open' }).catch(() => {})
              return
            }
            debug.focus()
            window.setTimeout(() => {
              try {
                const active = document.activeElement
                const focused = typeof G.isEditorFocused === 'function' ? G.isEditorFocused() : '?'
                const hasText = typeof debug.hasTextFocus === 'function' ? debug.hasTextFocus() : '?'
                G.bus.emit('editor:command', 'editor.action.selectAll')
                void G.api('dev.log', {
                  message: `editor-focus-selftest isEditorFocused=${focused} hasTextFocus=${hasText} controller=${G.__ideEditorController !== null && G.__ideEditorController !== undefined} active=${active === null || active === undefined ? 'null' : `${String(active.tagName ?? '?')}.${String(active.className ?? '').slice(0, 60)}`}`,
                }).catch(() => {})
              } catch (error) {
                void G.api('dev.log', { message: `editor-focus-selftest-error ${String(error)}` }).catch(() => {})
              }
            }, 200)
          } catch (error) {
            void G.api('dev.log', { message: `editor-focus-selftest-error ${String(error)}` }).catch(() => {})
          }
        }
        window.setTimeout(runSelfTest, 2000)
      }
    } catch {
      /* 自检失败不影响启动 */
    }

    // 终端 PTY 自检（每个页面会话一次）：确认 Live Host 的 spawnTerminal 能出数据。
    try {
      if (window.sessionStorage.getItem('ide-code-probe') !== '1') {
        window.sessionStorage.setItem('ide-code-probe', '1')
        window.setTimeout(() => {
          void G.api('terminal.probe', {})
            .then((value) => G.api('dev.log', { message: `terminal-probe ${JSON.stringify(value).slice(0, 3000)}` }))
            .catch((error) => G.api('dev.log', { message: `terminal-probe-failed ${G.errorText(error)}` }))
            .catch(() => {})
        }, 800)
      }
    } catch {
      /* 自检失败不影响启动 */
    }

    // Host 半版本探针：新 Host 有 dev.version；旧 Host 返回 not-found。
    // 注册一个空的 overlay 条目（id 带版本状态），便于通过 Client Inspect 验证当前 Host 代际。
    void G.api('dev.version', {})
      .then(() => 'ok')
      .catch(() => 'stale')
      .then((hostState) => {
        try {
          ctx.inject(['slots'], (scope) => {
            scope.slots.inject('shell.overlay', () => scope.slots.register({
              name: 'shell.overlay',
              id: `ide-code-host-${hostState}`,
              order: 999,
            }, () => null))
          })
        } catch (error) {
          console.error('[ide-code] 注册 Host 探针失败', error)
        }
      })

    // 开启滑动变祖的「31 档细分」：让外观滑块/背景停在松手位置，只有思考等级提交最近档位。
    try {
      const fineResult = typeof G.ensureSkinFineStops === 'function' ? G.ensureSkinFineStops() : { applied: false }
      if (fineResult.applied === true) console.info('[ide-code] 已开启滑动变祖「31 档细分」（思考等级仍按最近真实档位提交）')
    } catch (error) {
      console.error('[ide-code] 开启「31 档细分」失败', error)
    }

    // 梁圣皮肤背景诊断探针：延迟读取一次皮肤背景状态，注册空 overlay 条目便于 Inspect 验证。
    window.setTimeout(() => {
      try {
        const meta = typeof G.readSkinBackdropMeta === 'function' ? G.readSkinBackdropMeta() : { available: false }
        const probeId = meta.available === true
          ? (meta.portraitSrc ? 'ide-code-backdrop-portrait' : 'ide-code-backdrop-color')
          : 'ide-code-backdrop-missing'
        ctx.inject(['slots'], (scope) => {
          scope.slots.inject('shell.overlay', () => scope.slots.register({
            name: 'shell.overlay',
            id: probeId,
            order: 998,
          }, () => null))
          const fine = typeof G.readSkinFineStops === 'function' && G.readSkinFineStops() === true
          scope.slots.inject('shell.overlay', () => scope.slots.register({
            name: 'shell.overlay',
            id: `ide-code-skin-fine-${fine ? 'on' : 'off'}`,
            order: 997,
          }, () => null))
        })
      } catch (error) {
        console.error('[ide-code] 注册背景探针失败', error)
      }
    }, 2500)

    // 系统文件「打开方式」：自动安装打开器并轮询 pending 文件请求。
    try {
      const disposeOpenWith = G.installOpenWithHandler(ctx)
      if (typeof disposeOpenWith === 'function') ctx.effect(() => disposeOpenWith, 'ide-code: open-with handler')
    } catch (error) {
      console.error('[ide-code] 文件关联打开器安装失败', error)
    }

    // 入口：工作区行的「...」菜单里注入「IDE编程」一行。
    try {
      const disposeMenuEntry = G.installWorkspaceMenuEntry(ctx)
      if (typeof disposeMenuEntry === 'function') ctx.effect(() => disposeMenuEntry, 'ide-code: workspace menu entry')
    } catch (error) {
      console.error('[ide-code] 安装工作区菜单入口失败', error)
    }

    // 经典模式聊天右上角工具区：在头像菜单左侧的空位放「IDE编程」文本入口。
    try {
      ctx.inject(['slots'], (scope) => {
        scope.slots.inject('conversation.session.header.utilities', () => scope.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'ide-code-entry',
          order: -100,
        }, G.IdeHeaderEntry))
      })
    } catch (error) {
      console.error('[ide-code] 聊天头部入口注册失败', error)
    }

    // 面板注册：入口注入到工作区行的「...」菜单里（DSH 未提供该菜单的 slot）。
    ctx.inject(['slots'], (scope) => {
      // main key 仅作安全网：若侧边栏把主面板切到 ide-code（点击拦截失效时），
      // MainRedirect 会立刻进入覆盖层并把主视图还原成官方会话。
      scope.slots.inject('main', () => scope.slots.register({
        name: 'main',
        key: G.PANEL_ID,
      }, G.MainRedirect))
      // 全屏 IDE 覆盖层：官方会话面板在底下保持挂载，右侧 AI 栏由 60-dock 停靠复用。
      scope.slots.inject('shell.overlay', () => scope.slots.register({
        name: 'shell.overlay',
        id: 'ide-code-overlay',
        order: 100,
      }, G.OverlayHost))
    })
  },
}

// 浏览器控制台调试句柄（不影响注册；页面刷新后重建）
try {
  if (typeof window !== 'undefined') window.__IDE_CODE__ = { version: G.BUILD !== undefined ? G.BUILD : 'dev', G, plugin: IDE_PLUGIN }
} catch {
  /* 忽略只读 window */
}

/* 插件热重载/升级后，清掉上一代遗留在 window 上的快捷键桥，避免经典模式被旧监听器拦截 */
try {
  if (typeof window !== 'undefined' && window !== null && typeof window.__ideShortcutBridgeDispose === 'function') {
    window.__ideShortcutBridgeDispose()
    window.__ideShortcutBridgeDispose = null
    window.__ideShortcutBridge = false
  }
} catch {
  /* ignore */
}

return IDE_PLUGIN
