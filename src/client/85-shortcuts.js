/* ══════════════════════════════════════════════════════════════════════════
 * IDE编程模式专属快捷键（参考 VS Code）。
 *
 * 只在 IDE 覆盖层挂载期间生效（IdeApp 内部调用 `G.useIdeShortcuts`），
 * 经典模式完全不受影响；命中时在 window 捕获阶段 preventDefault + 停止传播，
 * 把按键从 DSH/Monaco 的默认处理里截走。
 *
 * 主修饰键：macOS 用 ⌘，其他平台用 Ctrl。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 是否 macOS（决定主修饰键与展示文案）。 */
G.isMacPlatform = function isMacPlatform() {
  try {
    if (typeof navigator === 'undefined' || navigator === null) return false
    const platform = typeof navigator.platform === 'string' ? navigator.platform : ''
    if (platform !== '') return /Mac|iPhone|iPad|iPod/.test(platform)
    return /Mac OS X|Macintosh/.test(typeof navigator.userAgent === 'string' ? navigator.userAgent : '')
  } catch {
    return false
  }
}

/** 是否 Windows（DSH 快捷键目录在 Windows 用 '+' 分隔按键文案，Linux/macOS 直接拼接）。 */
G.isWindowsPlatform = function isWindowsPlatform() {
  try {
    const desktop = typeof document !== 'undefined' && document.documentElement ? document.documentElement.dataset?.platform : undefined
    const device = typeof desktop === 'string' && desktop !== ''
      ? desktop
      : (typeof navigator !== 'undefined' && navigator !== null && typeof navigator.platform === 'string' ? navigator.platform : '')
    return /^(?:win32|windows)$/i.test(device)
  } catch {
    return false
  }
}

/** Git 提交信息框是否持有焦点：提交快捷键只在真正输入提交信息时生效。 */
G.isGitCommitInputFocused = function isGitCommitInputFocused() {
  try {
    const active = document.activeElement
    return active !== null && active !== undefined && typeof active.closest === 'function'
      && active.closest('[data-ide-commit-message]') !== null
  } catch {
    return false
  }
}

/** 主修饰键是否按下。 */
function ideShortcutModifier(event) {
  return G.isMacPlatform() ? event.metaKey === true : event.ctrlKey === true
}

/**
 * 把键盘事件映射成快捷键动作 id（未命中返回 null）。
 * @param {KeyboardEvent|{key?:string, code?:string, metaKey?:boolean, ctrlKey?:boolean, shiftKey?:boolean, altKey?:boolean}} event
 * @returns {string|null}
 */
G.shortcutAction = function shortcutAction(event) {
  if (event === null || event === undefined) return null
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
  const code = typeof event.code === 'string' ? event.code : ''
  /* 非拉丁布局（俄/希腊/阿拉伯）event.key 是当地字符，event.code 仍是物理 KeyS：
     字母快捷键必须按 code 匹配，否则 ⌘S/⌘P 在那些布局下整体失效。 */
  const physicalKey = /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase() : ''
  const letter = (ch) => key === ch || physicalKey === ch
  /* F8 / ⇧F8 走「问题面板」跳转：必须在 altKey 早退之前判，功能键本身不带修饰键判断的问题 */
  if (key === 'f8' || code === 'F8') {
    if (event.metaKey === true || event.ctrlKey === true || event.altKey === true) return null
    return event.shiftKey === true ? 'prevProblem' : 'nextProblem'
  }
  /* ⌥⌘↵ / Ctrl+Alt+Enter：选中代码直接作为 @引用插入右侧会话（altKey 早退之前判） */
  if (event.altKey === true && (event.metaKey === true || event.ctrlKey === true)
    && (key === 'enter' || code === 'Enter' || code === 'NumpadEnter')) {
    return 'insertSelectionRef'
  }
  /* ⌥⇧T / Ctrl+Shift+T：任务运行器（同样在 altKey 早退之前判）。
     macOS 按 ⌥ 后 event.key 会变成 '†'，只认 key 会失灵，code 才是稳定的键位来源 */
  const taskKey = code === 'KeyT' || key === 't'
  if (event.altKey === true && event.shiftKey === true && taskKey) return 'runTask'
  if (event.altKey === true && event.shiftKey !== true && taskKey
    && (event.metaKey === true || event.ctrlKey === true)) return 'rerunTask'
  /* Windows/Linux 没有 ⌥：任务运行器也走 Alt+Shift+T；Ctrl+Shift+T 留给「重开刚关闭的标签」 */
  if (event.altKey === false && event.ctrlKey === true && event.shiftKey === true && taskKey) {
    return G.isMacPlatform() === true ? null : 'reopenClosedTab'
  }
  /* 导航历史：Windows/Linux 用 Alt+←/→；macOS 用 Ctrl+- / Ctrl+Shift+-（⌘[-] 留给 DSH 经典界面） */
  const arrowLeft = key === 'arrowleft' || code === 'ArrowLeft'
  const arrowRight = key === 'arrowright' || code === 'ArrowRight'
  if (taskKey === false && event.altKey === true && event.ctrlKey !== true && event.metaKey !== true && (arrowLeft || arrowRight)) {
    return G.isMacPlatform() === true ? null : (arrowLeft ? 'navBack' : 'navForward')
  }
  if (arrowLeft === false && arrowRight === false) {
    const minusKey = key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract'
    if (G.isMacPlatform() === true && event.ctrlKey === true && event.metaKey !== true && event.altKey !== true && minusKey) {
      return event.shiftKey === true ? 'navForward' : 'navBack'
    }
  }
  if (event.altKey === true) return null
  const isBackquote = code === 'Backquote' || key === '`' || key === '~'
  const mac = G.isMacPlatform()
  if (ideShortcutModifier(event) !== true) {
    // macOS 上 ⌘` 是系统「切换窗口」，终端开关按 VS Code 惯例用 Ctrl+`。
    if (mac === true && event.ctrlKey === true && isBackquote === true) {
      return event.shiftKey === true ? 'newTerminal' : 'toggleTerminal'
    }
    return null
  }
  if (event.shiftKey === true) {
    if (taskKey === true) return 'reopenClosedTab'
    const slashKey = key === '/' || key === '?' || code === 'Slash'
    if (letter('k')) return 'deleteLine'
    if (letter('e')) return 'panelExplorer'
    if (letter('f')) return 'panelSearch'
    if (letter('g')) return 'panelGit'
    if (letter('h') || letter('u')) return 'panelSsh'
    if (letter('o')) return 'quickOutline'
    if (letter('p')) return 'commands'
    if (letter('m')) return 'panelProblems'
    if (letter('b')) return 'toggleSidebar'
    if (letter('w')) return 'closeTab'
    if (letter('l')) return 'selectAllOccurrences'
    /* macOS 上 ⌘⇧` 属系统「反向切换窗口」，IDE 不能抢占；新终端按文档用 ⌃⇧`。 */
    if (isBackquote) return mac === true ? null : 'newTerminal'
    if (slashKey) return 'shortcuts'
    if (key === 'enter' || code === 'Enter' || code === 'NumpadEnter') return 'commit'
    return null
  }
  if (letter('s')) return 'save'
  if (letter('t') || code === 'KeyT') return 'workspaceSymbol'
  if (letter('k')) return 'clearTerminal'
  if (letter('p')) return 'quickOpen'
  if (letter('j') || isBackquote) return 'toggleTerminal'
  if (letter('b')) return 'toggleSidebar'
  if (letter('w')) return 'closeTab'
  if (letter('e') || letter('g') || letter('u')) return null
  if (key === '/' || code === 'Slash') return 'commentLine'
  if (key === '?') return 'shortcuts'
  return null
}

/* 当前 IDE 的快捷键处理表：由 IdeApp 挂载时发布、卸载时清空。 */
let ideShortcutHandlers = null
/** 原生快捷键服务的注册结果（null 表示尚未注册）。 */
G.shortcutServiceActive = null
let ideShortcutBridgeInstalled = false

/**
 * IDE 快捷键是否应被弹窗拦截：IDE 内三类弹窗遮罩，或官方弹窗层写入的
 * html[data-ide-external-modal]（59-dialog-layer.js）。仅快捷键帮助本身例外。
 * DOM 桥、原生改派、registry.dispatch 补丁与 App dispatch 必须共用这一判断。
 */
G.ideShortcutsBlocked = function ideShortcutsBlocked(action) {
  if (action === 'shortcuts') return false
  try {
    if (typeof document === 'undefined' || document === null) return false
    const html = document.documentElement
    if (html !== null && html !== undefined) {
      if (typeof html.hasAttribute === 'function' && html.hasAttribute('data-ide-external-modal')) return true
      if (html.dataset && html.dataset.ideExternalModal !== undefined && html.dataset.ideExternalModal !== null) return true
    }
    if (typeof document.querySelector === 'function'
      && document.querySelector('html[data-ide-external-modal]') !== null) return true
    return document.querySelector('.ide-modal-backdrop, .ide-session-backdrop, .ide-branch-dialog-backdrop') !== null
  } catch {
    return false
  }
}

/** 在插件启动时安装一次全局捕获监听（早于任何 React 组件，稳定可复用）。 */
G.installShortcutBridge = function installShortcutBridge() {
  if (typeof window === 'undefined' || window === null || typeof window.addEventListener !== 'function') return
  // 插件热重载会重新执行本模块：先移除上一代留下的监听器，避免多个桥重复拦截同一按键
  try {
    if (typeof window.__ideShortcutBridgeDispose === 'function') window.__ideShortcutBridgeDispose()
  } catch {
    /* ignore */
  }
  window.__ideShortcutBridgeDispose = null
  ideShortcutBridgeInstalled = true
  try {
    window.__ideShortcutBridge = true
  } catch {
    /* ignore */
  }
  const onKeyDown = (event) => {
    if (event === null || event === undefined) return
    try {
      if (ideKeyDiagnosticsLeft > 0 && (event.metaKey === true || event.ctrlKey === true)) {
        ideKeyDiagnosticsLeft -= 1
        const target = event.target
        void G.api('dev.log', {
          message: `key key=${String(event.key)} code=${String(event.code)} meta=${event.metaKey === true} ctrl=${event.ctrlKey === true} shift=${event.shiftKey === true} alt=${event.altKey === true} prevented=${event.defaultPrevented === true} target=${target === null || target === undefined ? '?' : String(target.tagName ?? '?')} platform=${typeof navigator === 'undefined' ? '?' : String(navigator.platform ?? '?')} bridge=1`,
        }).catch(() => {})
      }
    } catch {
      /* 诊断失败不影响快捷键 */
    }
    if (event.defaultPrevented === true) return
    /* 系统按键重复不能反复触发关标签/清终端/删行等破坏性 handler */
    if (event.repeat === true) return
    const handlers = ideShortcutHandlers
    if (handlers === null) return
    let action = null
    try {
      action = G.shortcutAction(event)
    } catch {
      return
    }
    if (action === null) return
    if (G.shortcutServiceActive !== null && G.shortcutServiceActive !== undefined && G.shortcutServiceActive.runtime === 'web' && G.shortcutServiceActive.actions.has(action)) return
    /* 焦点在终端时只放行命令表 regions 里声明了 terminal 的动作：
       Ctrl+W/Ctrl+B/Ctrl+T 等必须留给 shell 的 readline，否则 delete-word-backward、
       backward-char、transpose 全被吞掉，Ctrl+W 还会顺带关掉编辑器标签。 */
    if (ideFocusRegion() === 'terminal' && ideShortcutRegionsAllow(action, 'terminal') !== true) return
    /* ⌘⇧K 删除行、⌘/ 注释行只属于编辑器；焦点在终端/聊天时不能拦截，否则会吞掉按键 */
    if (action === 'deleteLine' || action === 'commentLine') {
      const active = document.activeElement
      if (active === null || active === undefined || typeof active.closest !== 'function' || active.closest('.monaco-editor') === null) return
    }
    /* ⌘K 是 Monaco 组合键前缀（如 ⌘K ⌘C 注释行）；编辑器聚焦时放行给 Monaco，不能吞成清终端。 */
    if (action === 'clearTerminal') {
      const active = document.activeElement
      if (active !== null && active !== undefined && typeof active.closest === 'function' && active.closest('.monaco-editor') !== null) return
    }
    if (action === 'commit' && G.isGitCommitInputFocused() !== true) return
    const handler = handlers[action]
    if (typeof handler !== 'function') return
    if (G.ideShortcutsBlocked(action) === true) return
    event.preventDefault()
    event.stopPropagation()
    try {
      handler()
      if (ideShortcutFiredLogsLeft > 0) {
        ideShortcutFiredLogsLeft -= 1
        void G.api('dev.log', { message: `shortcut-fired ${action} key=${String(event.key)}` }).catch(() => {})
      }
    } catch (error) {
      console.error('[ide-code] shortcut handler failed', error)
    }
  }
  window.addEventListener('keydown', onKeyDown, true)
  window.__ideShortcutBridgeDispose = () => {
    try {
      window.removeEventListener('keydown', onKeyDown, true)
    } catch {
      /* ignore */
    }
  }
}

/** 剩余按键诊断次数（排查用，命中后清零；无按键则自然闲置）。 */
let ideKeyDiagnosticsLeft = 80
/** 剩余「快捷键命中」日志次数。 */
let ideShortcutFiredLogsLeft = 40

/* ── IDE 快捷键命令表与原生快捷键占用表 ────────────────────────────────
 * 桌面端配置型快捷键由 main 进程的 before-input-event 拦截后通过 IPC 回送，
 * 页面里根本收不到 keydown。这里只保留物理键位用于识别 DSH 已占用的命令并改派，
 * 绝不把 IDE 命令注册进原生快捷键表：默认键位冲突会让 DSH 内置插件启动失败。 */

/** 本插件的 IDE 命令表：action ↔ 默认绑定。 */
const IDE_SHORTCUT_COMMANDS = [
  { action: 'save', id: 'ide.ide.save', labelKey: 'shortcuts.save', code: 'KeyS', modifiers: ['primary'], regions: ['page', 'editable', 'terminal'] },
  { action: 'clearTerminal', id: 'ide.ide.clearTerminal', labelKey: 'shortcuts.clearTerminal', code: 'KeyK', modifiers: ['primary'], regions: ['page', 'terminal'] },
  { action: 'commentLine', id: 'ide.ide.commentLine', labelKey: 'shortcuts.commentLine', code: 'Slash', modifiers: ['primary'], regions: ['editable'] },
  { action: 'toggleTerminal', id: 'ide.ide.toggleTerminal', labelKey: 'shortcuts.toggleTerminal', code: 'KeyJ', modifiers: ['primary'], regions: ['page', 'editable', 'terminal'] },
  { action: 'toggleSidebar', id: 'ide.ide.toggleSidebar', labelKey: 'shortcuts.toggleSidebar', code: 'KeyB', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'closeTab', id: 'ide.ide.closeTab', labelKey: 'shortcuts.closeTab', code: 'KeyW', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'panelExplorer', id: 'ide.ide.panelExplorer', labelKey: 'shortcuts.explorer', code: 'KeyE', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'panelSearch', id: 'ide.ide.panelSearch', labelKey: 'shortcuts.search', code: 'KeyF', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'panelGit', id: 'ide.ide.panelGit', labelKey: 'shortcuts.git', code: 'KeyG', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'panelSsh', id: 'ide.ide.panelSsh', labelKey: 'shortcuts.ssh', code: 'KeyU', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'newTerminal', id: 'ide.ide.newTerminal', labelKey: 'shortcuts.newTerminal', code: 'Backquote', modifiers: ['control', 'shift'], regions: ['page', 'editable', 'terminal'] },
  { action: 'shortcuts', id: 'ide.ide.shortcuts', labelKey: 'shortcuts.help', code: 'Slash', modifiers: ['primary', 'shift'], regions: ['page', 'editable', 'terminal'] },
  /* 以下键位用于识别桌面端被原生快捷键占用的命令（见 commandActions 与 catalog 改派） */
  { action: 'quickOpen', id: 'ide.ide.quickOpen', labelKey: 'palette.quickOpen', code: 'KeyP', modifiers: ['primary'], regions: ['page', 'editable', 'terminal'] },
  { action: 'commands', id: 'ide.ide.commands', labelKey: 'palette.palette', code: 'KeyP', modifiers: ['primary', 'shift'], regions: ['page', 'editable', 'terminal'] },
  { action: 'quickOutline', id: 'ide.ide.quickOutline', labelKey: 'palette.quickOutline', code: 'KeyO', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'workspaceSymbol', id: 'ide.ide.workspaceSymbol', labelKey: 'palette.workspaceSymbol', code: 'KeyT', modifiers: ['primary'], regions: ['page', 'editable'] },
  { action: 'reopenClosedTab', id: 'ide.ide.reopenClosedTab', labelKey: 'shortcuts.reopenClosedTab', code: 'KeyT', modifiers: ['primary', 'shift'], regions: ['page', 'editable'] },
  { action: 'runTask', id: 'ide.ide.runTask', labelKey: 'palette.runTask', code: 'KeyT', modifiers: ['alt', 'shift'], regions: ['page', 'editable', 'terminal'] },
  { action: 'rerunTask', id: 'ide.ide.rerunTask', labelKey: 'tasks.rerunLast', code: 'KeyT', modifiers: ['primary', 'alt'], regions: ['page', 'editable', 'terminal'] },
  { action: 'insertSelectionRef', id: 'ide.ide.insertSelectionRef', labelKey: 'palette.insertSelectionRef', code: 'Enter', modifiers: ['primary', 'alt'], regions: ['page', 'editable'] },
]

/** 当前焦点的区域：terminal / editable / page。 */
function ideFocusRegion() {
  try {
    const active = document.activeElement
    if (active === null || active === undefined || typeof active.closest !== 'function') return 'page'
    if (active.closest('.xterm') !== null) return 'terminal'
    if (active.closest('.monaco-editor') !== null) return 'editable'
    /* 普通输入框/文本域/可编辑区也算 editable：此前算 page，导致 ⌘K 在聊天框、搜索框里
       被当成「清空终端」并吞掉原生按键。 */
    if (active.closest('input, textarea, [contenteditable="true"]') !== null) return 'editable'
    return 'page'
  } catch {
    return 'page'
  }
}

/** 动作在命令表里声明的可用区域；表外动作（导航、问题跳转等）不受区域限制。 */
let ideShortcutRegionMap = null
function ideShortcutRegionsAllow(action, region) {
  if (ideShortcutRegionMap === null) {
    ideShortcutRegionMap = new Map()
    for (const cmd of IDE_SHORTCUT_COMMANDS) ideShortcutRegionMap.set(cmd.action, cmd.regions)
  }
  const regions = ideShortcutRegionMap.get(action)
  if (regions === undefined || regions.length === 0) return true
  return regions.includes(region)
}

/** 把 IDE 命令的物理键位渲染成 DSH 快捷键目录的 keys 文案，用于识别原生已占用的命令。 */
function ideShortcutDisplay(cmd) {
  const mac = G.isMacPlatform()
  const has = (name) => cmd.modifiers.includes(name)
  const parts = []
  if (mac === true) {
    if (has('control')) parts.push('⌃')
    if (has('alt')) parts.push('⌥')
    if (has('shift')) parts.push('⇧')
    if (has('primary') || has('meta')) parts.push('⌘')
  } else {
    if (has('primary') || has('control')) parts.push('Ctrl')
    if (has('alt')) parts.push('Alt')
    if (has('shift')) parts.push('Shift')
    if (has('meta')) parts.push('Meta')
  }
  let key = cmd.code
  if (/^Key[A-Z]$/.test(key)) key = key.slice(3)
  else if (/^Digit[0-9]$/.test(key)) key = key.slice(5)
  else if (key === 'Backquote') key = '`'
  else if (key === 'Slash') key = '/'
  return mac !== true && G.isWindowsPlatform() === true ? [...parts, key].join('+') : parts.join('') + key
}

/**
 * 与 DSH 原生快捷键系统集成（不修改它的配置，经典模式保持原生行为）。
 *
 * 桌面端 Electron main 会在按键到达页面前拦截「已配置」的快捷键并回送 IPC，
 * 页面里的 keydown 收不到这些字母键。这里不新增原生快捷键注册：DSH 的注册表按
 * 所有 runtime/platform 检查默认键位冲突并抛错，IDE 与内置组合重叠会拖垮内置插件启动。
 * 改为做三件事：
 *   1. 撤销旧版本可能残留的 registry.dispatch 补丁，并释放 1.14.0 遗留的原生注册；
 *   2. 清扫上一轮命令包装，经典模式保持 DSH 原生行为；
 *   3. 在 IDE 模式下，把被经典模式/其它插件占用的命令（⌘K/⌘P/⌘T/⌘⇧U/⌥⌘↵…）
 *      在 resolve 处改派为 IDE 动作（经典模式下原样执行）；未被内置占用的键位由页面 keydown 桥处理。
 * 不写 keybindings 配置，也不调用 service.register。
 */
G.installShortcutIntegration = function installShortcutIntegration(service) {
  try {
    const registry = service === null || service === undefined ? undefined : service.registry
    if (registry === null || registry === undefined) return false
    /* 统一 disposer：热重载时由 ctx.effect 调用，退订/清定时器/还原补丁，避免 service 单例上泄漏。
       闭包只读 service 当前状态，因此多次 install 复用同一个即可。 */
    if (typeof service.__ideShortcutDispose !== 'function') {
      service.__ideShortcutDispose = () => {
        for (const key of ['__ideModeOff', '__ideConfigOff', '__ideCatalogOff']) {
          const off = service[key]
          if (typeof off === 'function') { try { off() } catch { /* ignore */ } }
          service[key] = null
        }
        for (const key of ['__ideIntegrationTimer', '__ideHealthTimer']) {
          const id = service[key]
          if (id !== undefined && id !== null) { try { window.clearInterval(id) } catch { /* ignore */ } }
          service[key] = null
        }
        const reg = service.registry
        if (reg !== null && reg !== undefined) {
          if (reg.__ideDispatchPatched === true && typeof reg.__ideOriginalDispatch === 'function') {
            reg.dispatch = reg.__ideOriginalDispatch
            delete reg.__ideOriginalDispatch
            delete reg.__ideDispatchPatched
          }
          const commandMap = reg.commands
          if (commandMap !== null && commandMap !== undefined && commandMap.__ideSetPatched === true && typeof commandMap.__ideOriginalSet === 'function') {
            commandMap.set = commandMap.__ideOriginalSet
            delete commandMap.__ideOriginalSet
            delete commandMap.__ideSetPatched
          }
        }
        const patched = Array.isArray(service.__idePatchedCommands) ? service.__idePatchedCommands : []
        for (const item of patched) {
          if (item !== null && item !== undefined && item.command !== null && item.command !== undefined) item.command.resolve = item.originalResolve
        }
        service.__idePatchedCommands = []
        service.__ideModeSubscribed = false
        service.__ideIntegrationSubscribed = false
        service.__ideCatalogSubscribed = false
      }
    }
    const disposeShortcuts = service.__ideShortcutDispose
    /* 1.14.0 曾把 IDE 命令注册进原生快捷键表，与内置默认键冲突导致 web boot 失败；
       热更新到修复版时，如果同一个 service 上还留着那一代注册，先全部释放。 */
    try {
      const staleNativeDisposers = Array.isArray(service.__ideNativeShortcutDisposers) ? service.__ideNativeShortcutDisposers : []
      for (const dispose of staleNativeDisposers) {
        try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
      }
      if (staleNativeDisposers.length > 0) service.__ideNativeShortcutDisposers = []
    } catch { /* ignore */ }

    // 1) 撤销旧版本（如果有）对 dispatch 的补丁
    if (registry.__idePatched === true) {
      if (typeof registry.__ideOriginalDispatch === 'function') registry.dispatch = registry.__ideOriginalDispatch
      delete registry.__idePatched
      delete registry.__ideHandle
      delete registry.__ideOriginalDispatch
    }

    // 2) 全局清扫历史遗留的命令包装（插件热重载后 service 单例仍在，
    //    旧模块的 __idePatchedCommands 记录可能已经丢失，只靠记录还原不干净）。
    try {
      const commandMap = registry.commands
      if (commandMap !== null && commandMap !== undefined && typeof commandMap.values === 'function') {
        for (const command of commandMap.values()) {
          try {
            if (command !== null && command !== undefined && command.__ideWrapped === true && typeof command.__ideOriginalResolve === 'function') {
              command.resolve = command.__ideOriginalResolve
              try { delete command.__ideWrapped } catch { /* ignore */ }
              try { delete command.__ideOriginalResolve } catch { /* ignore */ }
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }

    // 3) 撤销上一轮命令包装：经典模式必须保持 DSH 原生行为，不能带着我们的
    //    resolve 包装运行（这是 Cmd+/ 呼不出快捷键面板的根因）。
    const restoreWrappedCommands = () => {
      const patched = Array.isArray(service.__idePatchedCommands) ? service.__idePatchedCommands : []
      for (const item of patched) {
        try {
          if (item !== null && item !== undefined && item.command !== null && item.command !== undefined) {
            item.command.resolve = item.originalResolve
            try { delete item.command.__ideWrapped } catch { /* ignore */ }
          }
        } catch {
          /* ignore */
        }
      }
      service.__idePatchedCommands = []
    }
    restoreWrappedCommands()

    // 模式切换时重新评估：进 IDE 才包装，退出立刻还原
    if (service.__ideModeSubscribed !== true && G.mode !== null && G.mode !== undefined && typeof G.mode.subscribe === 'function') {
      service.__ideModeSubscribed = true
      try {
        service.__ideModeOff = G.mode.subscribe(() => {
          try { G.installShortcutIntegration(service) } catch { /* ignore */ }
        })
      } catch {
        /* ignore */
      }
    }

    // 经典模式：不碰任何 DSH 原生命令
    if (G.mode.get() !== true) {
      /* IDE 模式退出时把 dispatch 补丁还原，经典模式继续走 DSH 原生派发 */
      if (registry.__ideDispatchPatched === true && typeof registry.__ideOriginalDispatch === 'function') {
        registry.dispatch = registry.__ideOriginalDispatch
        delete registry.__ideOriginalDispatch
        delete registry.__ideDispatchPatched
      }
      try {
        if (window !== undefined && window !== null) {
          if (window.__ideClassicShortcutLogs === undefined) window.__ideClassicShortcutLogs = 3
          if (window.__ideClassicShortcutLogs > 0) {
            window.__ideClassicShortcutLogs -= 1
            void G.api('dev.log', { message: 'shortcut-integration skipped: classic mode (native untouched)' }).catch(() => {})
          }
        }
      } catch { /* ignore */ }
      return disposeShortcuts
    }

    // 3) IDE 模式内的命令改派表（被原生占用的组合 → IDE 动作）
    const commandActions = {
      /* 以下五个是 DSH 内置默认快捷键与 IDE 组合重叠的命令（2026-12-18 对照 0.3.0-rc.4 源码）：
         session.search/primary+K、workspace.files/primary+P、browser.new/primary+T、
         session.toggleRead/primary+Shift+U、pane.fullscreen.toggle/primary+Alt+Enter。
         不能在原生层新增同名默认绑定；IDE 模式下改派这些内置命令的 resolve。 */
      'session.search': 'clearTerminal',
      'workspace.files': 'quickOpen',
      'browser.new': 'workspaceSymbol',
      'session.toggleRead': 'panelSsh',
      'pane.fullscreen.toggle': 'insertSelectionRef',
      'sidebar.left.toggle': 'toggleSidebar',
      'edrv.save': 'save',
      'edrv.closeTab': 'closeTab',
      /* pet-chat 插件占用了 Cmd/Ctrl+Shift+L（它用它切换宠物对话悬浮窗），
         IDE 编辑器里必须抢回来做「选中所有匹配项」。 */
      'pet-chat.float': 'selectAllOccurrences',
      /* DSH 桌面端把 Ctrl+W/Cmd+W 默认绑给右侧页面关闭（page.close），
         它在 main 进程就被截走，浏览器里的 keydown 收不到；IDE 里要改派成关标签页。 */
      'page.close': 'closeTab',
      'edrv.reloadWindow': 'refresh',
      'edrv.toggleSidebar': 'toggleSidebar',
      /* 原生「快捷键」与「切换注释」都可能占用主修饰键+/：IDE 里统一按行注释处理，
         快捷键帮助只走主修饰键+Shift+/ 或状态栏按钮，不再和注释共用动作。 */
      'shortcuts.open': 'commentLine',
      'edrv.toggleComment': 'commentLine',
      /* 桌面端 ⌘⇧P 被 main 进程截给「命令面板」，IDE 里直接接到我们自己的命令面板。 */
      'edrv.showCommands': 'commands',
      'edrv.searchInFiles': 'panelSearch',
      'terminal.new': 'toggleTerminal',
      // 编辑器动作：edrv.* 抢占的 VS Code 键位，改派给 Monaco
      'edrv.addSelectionRef': 'editor:cursorUndo',
      'edrv.goToLine': 'editor:editor.action.gotoLine',
      'edrv.prevEditorRow': 'editor:editor.action.moveLinesUpAction',
      'edrv.nextEditorRow': 'editor:editor.action.moveLinesDownAction',
      'edrv.prevTab': 'prevTab',
      'edrv.nextTab': 'nextTab',
    }
    /* DSH 升级/用户自定义可能把 IDE 键位改绑到别的命令 id：以当前快捷键目录为准，
       把实际占用这些物理组合的命令也改派成对应 IDE 动作；未被占用的键位由页面 keydown 桥处理。 */
    try {
      const rows = registry.catalog !== null && registry.catalog !== undefined && typeof registry.catalog.getSnapshot === 'function'
        ? registry.catalog.getSnapshot()
        : []
      /* 目录里的 keys 在 Windows 是 `Ctrl+Shift+P` 形式（含 +），mac 是字形直拼；
         比对前两侧都去掉分隔符，免得 Windows 上改写/被插件抢占时永远匹配不上 */
      const foldedKeys = (text) => text.replace(/\+/g, '')
      const wantedByKeys = new Map([[foldedKeys(ideShortcutDisplay({ modifiers: ['primary'], code: 'KeyK' })), 'clearTerminal']])
      for (const cmd of IDE_SHORTCUT_COMMANDS) wantedByKeys.set(foldedKeys(ideShortcutDisplay(cmd)), cmd.action)
      for (const row of Array.isArray(rows) ? rows : []) {
        const keys = Array.isArray(row?.keys) ? row.keys : []
        const action = wantedByKeys.get(foldedKeys(keys.join('')))
        if (action === undefined) continue
        if (typeof row?.id !== 'string' || row.id === '') continue
        if (typeof commandActions[row.id] !== 'string') commandActions[row.id] = action
      }
    } catch {
      /* ignore */
    }
    service.__ideCommandActions = commandActions
    const wrapped = []
    const commands = registry.commands
    const makeResolve = (id, originalResolve) => function ideIdeResolve(context) {
      try {
        let overlayMounted = false
        try { overlayMounted = typeof document !== 'undefined' && document.querySelector('.ide-overlay-root') !== null } catch { overlayMounted = false }
        const ideActive = G.mode.get() === true && overlayMounted === true && typeof window.__ideIdeShortcutDispatch === 'function'
        if (ideActive) {
          const actions = service.__ideCommandActions
          const mapped = actions === null || actions === undefined ? undefined : actions[id]
          if (typeof mapped === 'string' && G.ideShortcutsBlocked(mapped) !== true) {
            /* 与 DOM 桥同口径：终端读线输入交给 xterm，编辑动作只认 Monaco，避免改派吞键或误关标签 */
            const region = ideFocusRegion()
            if (ideShortcutRegionsAllow(mapped, region) !== true) return originalResolve.call(this, context)
            if (mapped === 'deleteLine' || mapped === 'commentLine') {
              const active = document.activeElement
              const inMonaco = active !== null && active !== undefined && typeof active.closest === 'function'
                && active.closest('.monaco-editor') !== null
              if (!inMonaco) return originalResolve.call(this, context)
            }
            return {
              status: 'handled',
              run: () => {
                try {
                  if ((window.__ideCommandRemapLogs ?? 0) < 20) {
                    window.__ideCommandRemapLogs = (window.__ideCommandRemapLogs ?? 0) + 1
                    void G.api('dev.log', { message: `command-remap ${id} -> ${mapped}` }).catch(() => {})
                  }
                  if (mapped.startsWith('editor:')) {
                    if (G.bus !== null && G.bus !== undefined) G.bus.emit('editor:command', mapped.slice('editor:'.length))
                    return
                  }
                  if (typeof window.__ideIdeShortcutDispatch === 'function') window.__ideIdeShortcutDispatch(mapped)
                } catch (error) {
                  console.error('[ide-code] IDE shortcut dispatch failed', error)
                }
              },
            }
          }
        }
      } catch {
        /* 改派失败则退回原命令 */
      }
      return originalResolve.call(this, context)
    }
    if (commands !== null && commands !== undefined && typeof commands.get === 'function') {
      for (const [id, action] of Object.entries(commandActions)) {
        const command = commands.get(id)
        if (command === null || command === undefined) continue
        const originalResolve = command.__ideWrapped === true && typeof command.__ideOriginalResolve === 'function'
          ? command.__ideOriginalResolve
          : command.resolve
        if (typeof originalResolve !== 'function') continue
        try {
          Object.defineProperty(command, '__ideOriginalResolve', { value: originalResolve, configurable: true })
        } catch {
          /* ignore */
        }
        command.resolve = makeResolve(id, originalResolve)
        try {
          Object.defineProperty(command, '__ideWrapped', { value: true, configurable: true })
        } catch {
          /* ignore */
        }
        if (Array.isArray(service.__idePatchedCommands) !== true) service.__idePatchedCommands = []
        service.__idePatchedCommands.push({ command, originalResolve })
        wrapped.push(id)
      }
      /* 懒加载的命令（例如 workspace 的 session.search 可能晚于插件初始化才注册）：
         包一次 commands.set，注册时立即补上 resolve 改派，避免 Cmd+K 又退回原生搜索。 */
      try {
        if (typeof commands.set === 'function' && commands.__ideSetPatched !== true) {
          const originalSet = commands.set
          commands.__ideOriginalSet = originalSet
          commands.set = function ideShortcutCommandsSet(id, command) {
            const result = originalSet.call(this, id, command)
            try {
              const mapped = service.__ideCommandActions === null || service.__ideCommandActions === undefined
                ? undefined
                : service.__ideCommandActions[id]
              if (typeof mapped === 'string' && command !== null && command !== undefined
                && typeof command.resolve === 'function' && command.__ideWrapped !== true) {
                const originalResolve = command.resolve
                try {
                  Object.defineProperty(command, '__ideOriginalResolve', { value: originalResolve, configurable: true })
                } catch {
                  /* ignore */
                }
                command.resolve = makeResolve(id, originalResolve)
                try {
                  Object.defineProperty(command, '__ideWrapped', { value: true, configurable: true })
                } catch {
                  /* ignore */
                }
                if (Array.isArray(service.__idePatchedCommands) !== true) service.__idePatchedCommands = []
                service.__idePatchedCommands.push({ command, originalResolve })
              }
            } catch {
              /* ignore */
            }
            return result
          }
          commands.__ideSetPatched = true
        }
      } catch {
        /* ignore */
      }
    }
    /* 兜底：如果 Cmd+K 在 DSH 里存在快捷键冲突，dispatch 会在调用 command.resolve 之前就
       把按键 consume 掉（表现为快捷键完全没反应）。IDE 模式下直接在 dispatch 最前面接管
       主修饰键+K → 清空终端，不依赖具体 command id 是否被包到。 */
    try {
      if (typeof registry.dispatch === 'function' && registry.__ideDispatchPatched !== true) {
        const originalDispatch = registry.dispatch
        registry.dispatch = function ideIdeDispatch(gesture, context, consume) {
          try {
            if (gesture?.defaultPrevented === true || gesture?.composing === true) {
              return originalDispatch.call(this, gesture, context, consume)
            }
            if (G.mode.get() === true
              && typeof document !== 'undefined'
              && document.querySelector('.ide-overlay-root') !== null
              && typeof window.__ideIdeShortcutDispatch === 'function') {
              const mac = G.isMacPlatform()
              const primary = mac ? gesture?.meta === true && gesture?.control !== true : gesture?.control === true && gesture?.meta !== true
              const plainPrimary = primary && gesture?.shift !== true && gesture?.alt !== true
              const shiftedPrimary = primary && gesture?.shift === true && gesture?.alt !== true
              if (shiftedPrimary && gesture?.code === 'KeyK') {
                const active = document.activeElement
                const inEditor = active !== null && active !== undefined && typeof active.closest === 'function' && active.closest('.monaco-editor') !== null
                if (inEditor && G.ideShortcutsBlocked('deleteLine') !== true) {
                  if (typeof consume === 'function') consume()
                  if (gesture?.repeat !== true) {
                    try { window.__ideIdeShortcutDispatch('deleteLine') } catch { /* ignore */ }
                  }
                  if ((window.__ideDispatchRemapLogs = window.__ideDispatchRemapLogs ?? 0) < 20) {
                    window.__ideDispatchRemapLogs += 1
                    void G.api('dev.log', { message: 'command-remap-dispatch KeyK+Shift -> deleteLine' }).catch(() => {})
                  }
                  return { status: 'handled', commandId: 'ide.ide.deleteLine' }
                }
              }
              if (plainPrimary && gesture?.code === 'KeyK' && G.ideShortcutsBlocked('clearTerminal') !== true) {
                if (ideFocusRegion() === 'editable') {
                  return { status: 'pass' }
                }
                try {
                  if ((window.__ideDispatchRemapLogs ?? 0) < 20) {
                    window.__ideDispatchRemapLogs = (window.__ideDispatchRemapLogs ?? 0) + 1
                    void G.api('dev.log', { message: 'command-remap-dispatch KeyK -> clearTerminal' }).catch(() => {})
                  }
                } catch {
                  /* ignore */
                }
                if (typeof consume === 'function') consume()
                if (gesture?.repeat !== true) {
                  try { window.__ideIdeShortcutDispatch('clearTerminal') } catch { /* ignore */ }
                }
                return { status: 'handled', commandId: 'ide.ide.clearTerminal' }
              }
            }
          } catch {
            /* ignore */
          }
          return originalDispatch.call(this, gesture, context, consume)
        }
        registry.__ideOriginalDispatch = originalDispatch
        registry.__ideDispatchPatched = true
      }
    } catch {
      /* ignore */
    }

    // ── 命令表/配置尚未就绪时重试（插件加载可能早于 ui-layout 注册命令）──
    const expected = Object.keys(commandActions).length
    try {
      if (typeof window !== 'undefined' && window !== null) {
        if (wrapped.length < expected) {
          /* 累计尝试次数上限：配置变更会反复触发安装，不能每次都重新开 40 次重试（之前会变成常驻 2Hz 循环） */
          if ((service.__ideIntegrationAttempts ?? 0) < 40) {
            if (service.__ideIntegrationTimer === undefined || service.__ideIntegrationTimer === null) {
              service.__ideIntegrationTimer = window.setInterval(() => {
                service.__ideIntegrationAttempts = (service.__ideIntegrationAttempts ?? 0) + 1
                if (service.__ideIntegrationAttempts > 40) {
                  window.clearInterval(service.__ideIntegrationTimer)
                  service.__ideIntegrationTimer = null
                  return
                }
                try {
                  G.installShortcutIntegration(service)
                } catch {
                  /* ignore */
                }
              }, 500)
            }
          }
        } else {
          if (service.__ideIntegrationTimer !== undefined && service.__ideIntegrationTimer !== null) {
            window.clearInterval(service.__ideIntegrationTimer)
            service.__ideIntegrationTimer = null
          }
          if (service.__ideIntegrationSubscribed !== true && service.config !== null && service.config !== undefined && typeof service.config.subscribe === 'function') {
            service.__ideIntegrationSubscribed = true
            try {
              service.__ideConfigOff = service.config.subscribe(() => {
                try {
                  if (service.__ideIntegrationTimer === undefined || service.__ideIntegrationTimer === null) G.installShortcutIntegration(service)
                } catch {
                  /* ignore */
                }
              })
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      /* 重试安装失败不影响主流程 */
    }

    /* ── 自愈：DSH 重连/切换会话/热重载可能重建命令表或丢掉 dispatch 补丁，
       表现为「一开始 Cmd+K 好用，操作一阵后失效、重启客户端才恢复」。
       每 1.5s 检查一次，发现补丁丢失就在 IDE 模式下自动重装。 ── */
    try {
      if (typeof window !== 'undefined' && window !== null) {
        if (service.__ideHealthTimer === undefined || service.__ideHealthTimer === null) {
          service.__ideHealthTimer = window.setInterval(() => {
            try {
              if (G.mode.get() !== true) return
              const registryNow = service.registry
              if (registryNow === null || registryNow === undefined) return
              const dispatchOk = registryNow.__ideDispatchPatched === true
              let wrapMissing = false
              const commandsNow = registryNow.commands
              if (commandsNow !== null && commandsNow !== undefined && typeof commandsNow.get === 'function') {
                for (const id of Object.keys(service.__ideCommandActions ?? {})) {
                  const command = commandsNow.get(id)
                  if (command !== null && command !== undefined && command.__ideWrapped !== true) {
                    wrapMissing = true
                    break
                  }
                }
              }
              if (dispatchOk && !wrapMissing) return
              if ((service.__ideHealthLogs ?? 0) < 20) {
                service.__ideHealthLogs = (service.__ideHealthLogs ?? 0) + 1
                void G.api('dev.log', {
                  message: `shortcut-health-heal dispatch=${dispatchOk} wrapMissing=${wrapMissing} mode=${G.mode.get() === true}`,
                }).catch(() => {})
              }
              try {
                G.installShortcutIntegration(service)
              } catch {
                /* ignore */
              }
            } catch {
              /* ignore */
            }
          }, 1500)
        }
        if (service.__ideCatalogSubscribed !== true && service.catalog !== null && service.catalog !== undefined && typeof service.catalog.subscribe === 'function') {
          service.__ideCatalogSubscribed = true
          try {
            service.__ideCatalogOff = service.catalog.subscribe(() => {
              try {
                if (G.mode.get() === true) G.installShortcutIntegration(service)
              } catch {
                /* ignore */
              }
            })
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }

    // ── 一次性自检：确认改派在 IDE 模式下真的会执行（不会影响经典模式）──
    try {
      if (typeof window !== 'undefined' && window !== null && window.sessionStorage !== undefined) {
        if (window.sessionStorage.getItem('ide-shortcut-selftest-v2') !== '1' && wrapped.length > 0) {
          window.sessionStorage.setItem('ide-shortcut-selftest-v2', '1')
          window.setTimeout(() => {
            try {
              /* 定时器触发时可能已退出 IDE：别执行原生 session.search。 */
              if (G.mode.get() !== true) return
              const command = commands !== null && commands !== undefined && typeof commands.get === 'function' ? commands.get('session.search') : undefined
              if (command === undefined || command === null) return
              const result = command.resolve({ region: 'page', modal: null, target: null })
              const status = result !== null && result !== undefined ? String(result.status) : 'null'
              const runnable = typeof result?.run === 'function'
              /* 自检只验证改派能路由到 action，不能真跑 handler：clearTerminal 会打开终端。 */
              const saved = window.__ideIdeShortcutDispatch
              const fired = []
              window.__ideIdeShortcutDispatch = (action) => {
                fired.push(action)
              }
              try {
                if (runnable && command.__ideWrapped === true && G.ideShortcutsBlocked('clearTerminal') !== true) {
                  try {
                    result.run()
                  } catch {
                    /* ignore */
                  }
                }
              } finally {
                window.__ideIdeShortcutDispatch = saved
              }
              void G.api('dev.log', { message: `shortcut-remap-selftest ide=${G.mode.get() === true} status=${status} runnable=${runnable} fired=${JSON.stringify(fired)}` }).catch(() => {})
            } catch (error) {
              void G.api('dev.log', { message: `shortcut-remap-selftest-error ${String(error)}` }).catch(() => {})
            }
          }, 2500)
        }
      }
    } catch {
      /* 自检失败不影响快捷键 */
    }

    // ── ⌘/ 链路自检（替换 dispatch 回调，验证路由但不弹窗）──
    try {
      if (typeof window !== 'undefined' && window !== null && window.sessionStorage !== undefined) {
        if (window.sessionStorage.getItem('ide-shortcut-selftest-v3') !== '1' && wrapped.length > 0) {
          window.sessionStorage.setItem('ide-shortcut-selftest-v3', '1')
          window.setTimeout(() => {
            try {
              /* 定时器触发时可能已退出 IDE：别把 ⌘/ 派发给经典模式原生 resolve。 */
              if (G.mode.get() !== true) return
              const mac = G.isMacPlatform()
              const gesture = { code: 'Slash', meta: mac, control: mac === false, shift: false, alt: false, repeat: false }
              const saved = window.__ideIdeShortcutDispatch
              const fired = []
              window.__ideIdeShortcutDispatch = (action) => {
                fired.push(action)
              }
              let result
              try {
                result = service.registry.dispatch(gesture, { region: 'page', modal: null, target: null }, () => {})
              } finally {
                window.__ideIdeShortcutDispatch = saved
              }
              void G.api('dev.log', {
                message: `shortcut-cmd-slash-selftest ide=${G.mode.get() === true} editorFocused=${typeof G.isEditorFocused === 'function' ? G.isEditorFocused() === true : '?'} fired=${JSON.stringify(fired)} result=${JSON.stringify(result).slice(0, 200)}`,
              }).catch(() => {})
            } catch (error) {
              void G.api('dev.log', { message: `shortcut-cmd-slash-selftest-error ${String(error)}` }).catch(() => {})
            }
          }, 2500)
        }
      }
    } catch {
      /* 自检失败不影响快捷键 */
    }

    try {
      let configStatus = '?'
      try {
        const snapshot = service.config !== null && service.config !== undefined && typeof service.config.getSnapshot === 'function' ? service.config.getSnapshot() : null
        configStatus = snapshot === null ? '?' : String(snapshot.status)
      } catch {
        configStatus = '?'
      }
      const totalCommands = commands !== null && commands !== undefined && typeof commands.size === 'number' ? commands.size : '?'
      let edrvBindings = []
      try {
        const bindingsMap = registry.bindings
        if (bindingsMap !== null && bindingsMap !== undefined && typeof bindingsMap.forEach === 'function') {
          bindingsMap.forEach((command, bindingKeyValue) => {
            try {
              if (command !== null && command !== undefined && typeof command.id === 'string' && command.id.startsWith('edrv.')) {
                edrvBindings.push(`${bindingKeyValue}>${command.id}`)
              }
            } catch {
              /* ignore */
            }
          })
        }
      } catch {
        edrvBindings = []
      }
      let edrvIds = []
      try {
        if (commands !== null && commands !== undefined && typeof commands.keys === 'function') edrvIds = [...commands.keys()].filter((id) => typeof id === 'string' && id.startsWith('edrv.'))
      } catch {
        edrvIds = []
      }
      const signature = `${JSON.stringify(wrapped)}|${totalCommands}|${configStatus}|${edrvIds.length}|${edrvBindings.length}`
      if (service.__ideLastIntegrationSignature !== signature) {
        service.__ideLastIntegrationSignature = signature
        void G.api('dev.log', { message: `shortcut-integration wrapped=${JSON.stringify(wrapped)} total=${totalCommands} configStatus=${configStatus} edrv=${JSON.stringify(edrvIds).slice(0, 1500)} edrvBindings=${JSON.stringify(edrvBindings).slice(0, 2500)}` }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
      return disposeShortcuts
    } catch (error) {
      console.error('[ide-code] install shortcut integration failed', error)
      return false
  }
}

/** 编辑器（Monaco，默认键位与 VS Code 一致）快捷键说明表。 */
G.EDITOR_SHORTCUTS = [
  { labelKey: 'editorKeys.comment', mac: '⌘/', other: 'Ctrl+/' },
  { labelKey: 'editorKeys.blockComment', mac: '⇧⌥A', other: 'Shift+Alt+A' },
  { labelKey: 'editorKeys.nextOccurrence', mac: '⌘D', other: 'Ctrl+D' },
  { labelKey: 'editorKeys.allOccurrences', mac: '⌘⇧L', other: 'Ctrl+Shift+L' },
  { labelKey: 'editorKeys.cursorAboveBelow', mac: '⌘⌥↑ / ⌘⌥↓', other: 'Ctrl+Alt+↑/↓' },
  { labelKey: 'editorKeys.undoCursor', mac: '⌘U', other: 'Ctrl+U' },
  { labelKey: 'editorKeys.moveLine', mac: '⌥↑ / ⌥↓', other: 'Alt+↑/↓' },
  { labelKey: 'editorKeys.copyLine', mac: '⇧⌥↑ / ⇧⌥↓', other: 'Shift+Alt+↑/↓' },
  { labelKey: 'editorKeys.deleteLine', mac: '⌘⇧K', other: 'Ctrl+Shift+K' },
  { labelKey: 'editorKeys.insertLine', mac: '⌘↵ / ⇧⌘↵', other: 'Ctrl+Enter / Shift+Ctrl+Enter' },
  { labelKey: 'editorKeys.indent', mac: '⌘] / ⌘[', other: 'Ctrl+] / Ctrl+[' },
  { labelKey: 'editorKeys.columnSelect', mac: '⇧⌥ + drag', other: 'Shift+Alt + drag' },
  { labelKey: 'editorKeys.find', mac: '⌘F / ⌥⌘F', other: 'Ctrl+F / Ctrl+H' },
  { labelKey: 'editorKeys.goToLine', mac: '⌘G', other: 'Ctrl+G' },
  { labelKey: 'editorKeys.format', mac: '⇧⌥F', other: 'Shift+Alt+F' },
  { labelKey: 'editorKeys.rename', mac: 'F2', other: 'F2' },
  { labelKey: 'editorKeys.nextProblem', mac: 'F8', other: 'F8' },
  { labelKey: 'editorKeys.prevProblem', mac: '⇧F8', other: 'Shift+F8' },
  { labelKey: 'editorKeys.emmetWrap', mac: '⌥⌘G', other: 'Ctrl+Alt+G' },
  { labelKey: 'editorKeys.eslintFix', mac: '⌥⌘.', other: 'Ctrl+Alt+.' },
]

/** 快捷键说明表（渲染用）。keys 只写字母/符号，修饰键由平台决定。 */
G.SHORTCUTS = [
  { action: 'save', labelKey: 'shortcuts.save', keys: ['S'], shift: false },
  { action: 'commit', labelKey: 'shortcuts.commit', scopeKey: 'shortcuts.scope.commitInput', keys: ['Enter'], shift: true, macText: '⌘⇧↵', otherText: 'Ctrl+Shift+Enter' },
  { action: 'clearTerminal', labelKey: 'shortcuts.clearTerminal', scopeKey: 'shortcuts.scope.clearTerminal', keys: ['K'], shift: false },
  { action: 'commentLine', labelKey: 'shortcuts.commentLine', keys: ['/'], shift: false },
  { action: 'toggleTerminal', labelKey: 'shortcuts.toggleTerminal', scopeKey: 'shortcuts.scope.toggleTerminal', keys: ['J'], shift: false, macText: '⌘J / ⌃`', otherText: 'Ctrl+J / Ctrl+`' },
  /* 这些动作真实绑定都是 primary+shift（避免与 DSH 经典界面的 ⌘B/⌘W 等冲突），
     说明表以前写成不带 shift，和绑定表漂移了；⌘/ 已改为行注释 */
  { action: 'toggleSidebar', labelKey: 'shortcuts.toggleSidebar', keys: ['B'], shift: true },
  { action: 'closeTab', labelKey: 'shortcuts.closeTab', keys: ['W'], shift: true },
  { action: 'panelExplorer', labelKey: 'shortcuts.explorer', keys: ['E'], shift: true },
  { action: 'panelSearch', labelKey: 'shortcuts.search', keys: ['F'], shift: true },
  { action: 'panelGit', labelKey: 'shortcuts.git', keys: ['G'], shift: true },
  { action: 'panelSsh', labelKey: 'shortcuts.ssh', keys: ['U'], shift: true },
  { action: 'panelProblems', labelKey: 'shortcuts.problems', keys: ['M'], shift: true },
  { action: 'newTerminal', labelKey: 'shortcuts.newTerminal', keys: ['`'], shift: true, macText: '⌃⇧`', otherText: 'Ctrl+Shift+`' },
  { action: 'shortcuts', labelKey: 'shortcuts.help', keys: ['/'], shift: true, macText: '⌘⇧/', otherText: 'Ctrl+Shift+/' },
  { action: 'quickOpen', labelKey: 'palette.quickOpen', keys: ['P'], shift: false },
  { action: 'commands', labelKey: 'palette.palette', keys: ['P'], shift: true },
  { action: 'quickOutline', labelKey: 'palette.quickOutline', keys: ['O'], shift: true },
  { action: 'workspaceSymbol', labelKey: 'palette.workspaceSymbol', keys: ['T'], shift: false },
  { action: 'navBack', labelKey: 'shortcuts.navBack', keys: [], shift: false, macText: '⌃-', otherText: 'Alt+←' },
  { action: 'navForward', labelKey: 'shortcuts.navForward', keys: [], shift: false, macText: '⌃⇧-', otherText: 'Alt+→' },
  { action: 'reopenClosedTab', labelKey: 'shortcuts.reopenClosedTab', keys: ['T'], shift: true, macText: '⌘⇧T', otherText: 'Ctrl+Shift+T' },
  { action: 'runTask', labelKey: 'palette.runTask', keys: [], shift: false, macText: '⌥⇧T', otherText: 'Alt+Shift+T' },
  { action: 'rerunTask', labelKey: 'tasks.rerunLast', keys: [], shift: false, macText: '⌥⌘T', otherText: 'Ctrl+Alt+T' },
  { action: 'insertSelectionRef', labelKey: 'palette.insertSelectionRef', keys: [], shift: false, macText: '⌥⌘↵', otherText: 'Ctrl+Alt+Enter' },
]

/**
 * 命令面板条目：[动作名, 文案键, 分组, 中文别名]。
 * 动作名与 IdeApp 的 handlers 一一对应，新增动作时两边一起加。
 */
G.COMMAND_ENTRIES = [
  ['quickOpen', 'palette.quickOpen', 'common', ['打开文件', '打开', '搜索文件']],
  ['commands', 'palette.palette', 'common', ['命令', '指令', '命令面板']],
  ['save', 'shortcuts.save', 'common', ['保存', '保存文件', '存盘']],
  ['refresh', 'palette.refresh', 'common', ['刷新', '刷新文件', '重新加载文件树']],
  ['shortcuts', 'palette.shortcuts', 'common', ['快捷键', '帮助', '上手指南', '键盘快捷键']],
  ['reopenOnboarding', 'palette.reopenOnboarding', 'common', ['上手引导', '新手引导', '重新引导', '欢迎']],
  ['formatDocument', 'palette.formatDocument', 'edit', ['格式化', '整理', '格式化文档', 'format']],
  ['insertSelectionRef', 'palette.insertSelectionRef', 'edit', ['插入选区', '发给 AI', '发给ai', '引用选区', '选中代码']],
  ['deleteLine', 'palette.deleteLine', 'edit', ['删除行', '删行', '删除当前行']],
  ['selectAllOccurrences', 'palette.selectAllOccurrences', 'edit', ['选中所有匹配', '全选匹配', '选中相同项']],
  ['closeTab', 'shortcuts.closeTab', 'edit', ['关闭标签', '关闭文件', '关闭当前标签']],
  ['reopenClosedTab', 'shortcuts.reopenClosedTab', 'edit', ['重开标签', '恢复标签', '撤销关闭标签']],
  ['quickOutline', 'palette.quickOutline', 'navigate', ['文件内符号', '函数列表', '大纲', '符号']],
  ['workspaceSymbol', 'palette.workspaceSymbol', 'navigate', ['工作区符号', '全局符号', '查找符号']],
  ['navBack', 'shortcuts.navBack', 'navigate', ['后退', '返回', '上一位置']],
  ['navForward', 'shortcuts.navForward', 'navigate', ['前进', '下一位置']],
  ['nextTab', 'palette.nextTab', 'navigate', ['下一个标签', '下一标签', '切到下一文件']],
  ['prevTab', 'palette.prevTab', 'navigate', ['上一个标签', '上一标签', '切到上一文件']],
  ['nextProblem', 'palette.nextProblem', 'navigate', ['下一个问题', '下一错误', '下一个诊断']],
  ['prevProblem', 'palette.prevProblem', 'navigate', ['上一个问题', '上一错误', '上一个诊断']],
  ['toggleSidebar', 'shortcuts.toggleSidebar', 'view', ['侧栏', '隐藏侧栏', '显示侧栏']],
  ['panelExplorer', 'shortcuts.explorer', 'view', ['资源管理器', '文件树', '文件列表']],
  ['panelSearch', 'shortcuts.search', 'view', ['搜索', '全局搜索', '查找']],
  ['panelGit', 'shortcuts.git', 'git', ['源代码管理', 'Git 面板', 'git']],
  ['panelSsh', 'shortcuts.ssh', 'view', ['SSH', 'ssh', '远程', 'SSH 主机']],
  ['panelProblems', 'shortcuts.problems', 'view', ['问题', '报错', '诊断', '问题面板']],
  ['languageStatus', 'palette.languageStatus', 'view', ['语言状态', '语言服务', '语言能力', 'LSP']],
  ['runTask', 'palette.runTask', 'terminal', ['运行任务', '任务', '构建', '测试']],
  ['rerunTask', 'tasks.rerunLast', 'terminal', ['重跑任务', '重新运行', '再次运行']],
  ['toggleTerminal', 'shortcuts.toggleTerminal', 'terminal', ['终端', '显示终端', '隐藏终端']],
  ['newTerminal', 'shortcuts.newTerminal', 'terminal', ['新终端', '新建终端']],
  ['clearTerminal', 'shortcuts.clearTerminal', 'terminal', ['清屏', '清除终端', '清空终端']],
  ['commit', 'palette.commit', 'git', ['提交', 'Git 提交', '提交改动', '提交暂存区']],
]

/** 按动作名取展示键位；未绑定返回空串。供按钮 tooltip / 快捷键帮助共用。 */
G.shortcutKeyOf = function shortcutKeyOf(action) {
  const entry = (G.SHORTCUTS ?? []).find((item) => item.action === action)
  return entry === undefined ? '' : G.shortcutKeyText(entry)
}

/** 渲染一个组合键文案，例如 macOS: ⌘⇧E / 其他: Ctrl+Shift+E。 */
G.shortcutKeyText = function shortcutKeyText(entry) {
  if (entry === null || entry === undefined) return ''
  const mac = G.isMacPlatform()
  if (mac === true) {
    if (typeof entry.macText === 'string') return entry.macText
  } else if (typeof entry.otherText === 'string') {
    return entry.otherText
  }
  const keys = Array.isArray(entry.keys) ? entry.keys : []
  const key = keys.length === 0 ? '' : keys[0]
  const shown = key === '`' ? '`' : key.toUpperCase()
  if (mac === true) return `⌘${entry.shift === true ? '⇧' : ''}${shown}`
  return `Ctrl+${entry.shift === true ? 'Shift+' : ''}${shown}`
}

/**
 * 安装 IDE 快捷键层：handlers[action] 为对应动作。
 * @param {Record<string, () => void>} handlers
 */
G.useIdeShortcuts = function useIdeShortcuts(handlers) {
  useEffect(() => {
    ideShortcutHandlers = handlers
    try {
      window.__ideShortcutHandlers = true
    } catch {
      /* ignore */
    }
    return () => {
      if (ideShortcutHandlers === handlers) ideShortcutHandlers = null
    }
  }, [handlers])
  /* 键盘桥只在 IDE 覆盖层挂载期间存在，经典模式完全不装监听器 */
  useEffect(() => {
    if (typeof G.installShortcutBridge === 'function') G.installShortcutBridge()
    return () => {
      try {
        if (typeof window.__ideShortcutBridgeDispose === 'function') window.__ideShortcutBridgeDispose()
      } catch {
        /* ignore */
      }
      try { window.__ideShortcutBridgeDispose = null } catch { /* ignore */ }
      try { window.__ideShortcutBridge = false } catch { /* ignore */ }
    }
  }, [])
}
