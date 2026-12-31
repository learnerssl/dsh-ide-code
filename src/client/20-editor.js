/**
 * 20-editor：「IDE编程」Monaco 多标签编辑器（Cursor / VS Code 风格）。
 *
 * 设计要点：
 * - Monaco 走离线 AMD 资产：注入 /ide-code/asset/monaco/loader.js →
 *   require.config({ paths: { vs: G.asset('monaco') } }) → require(['vs/editor/editor.main'])。
 *   loader Promise 是模块级单例（client factory 只执行一次），组件重挂载直接复用，
 *   不会重复注入 <script>；加载成功后也不 dispose 全局 monaco 实例。
 * - 每个 tab 对应一个 ITextModel（uri = file:///<root>/<path>）：切换 tab 只做
 *   editor.setModel(model) + restoreViewState，因此撤销栈、光标与滚动位置都保留；
 *   tab 关闭（从 props.tabs 消失）时 dispose 对应 model。
 * - 加载失败 / AMD loader 被占用 / 初始化异常时降级为 textarea（保留原占位实现），
 *   顶部显示错误与「重试」按钮，不会白屏。
 * - 语言服务 worker：离线资产没有标准的 `.../vs/` URL 段，Monaco 默认 AMD worker 工厂
 *   反推 baseUrl 会算错，因此显式提供 MonacoEnvironment.getWorker（worker 内先加载
 *   loader.js、配置 paths.vs 再执行 workerMain），保证 JSON/CSS/HTML/TS 语言服务可用。
 * - 只用 factory 内的 React/h/hooks/G 与 window 全局，不 import 任何 Harness Client 包。
 *
 * props: { tabs, activePath, theme, root, onSelectTab, onCloseTab, onChange, onSave, onCursor }
 *   tabs:        [{ path, content, language, revision, dirty, binary, tooLarge }]
 *   onChange(path, content)    内容变化（不落盘；落盘由 App 的 onSave 处理）
 *   onSave(path)               Ctrl/Cmd+S
 *   onCursor({ path, line, column, selectedText, lineCount })
 *   onSelectTab / onCloseTab   由 App 的标签栏使用；编辑器自身不渲染标签栏，接口保留以对齐设计契约。
 */
;(function installIdeEditorPane() {
  'use strict'

  /** 标记 Monaco loader <script>，避免重复注入 / 失败重试时残留。 */
  const LOADER_SCRIPT_ATTR = 'data-ide-monaco-loader'

  /** 模块级单例：加载成功后的 Promise；失败原因单独缓存，避免每次挂载都重新注入脚本。 */
  let ideMonacoPromise = null
  let ideMonacoFailure = null

  function ideMonacoTheme(theme) {
    return theme === 'dark' || theme === 'vs-dark' ? 'vs-dark' : 'vs'
  }

  /* ── 皮肤动态主题：让代码区跟随「滑动变祖」的实时配色（背景/前景/选区/行号/控件） ── */

  /** 解析 'rgb(r, g, b)' / 'rgba(...)' 为 [r,g,b,a]。 */
  function ideParseRgb(value) {
    const match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/.exec(String(value ?? '').trim())
    if (match === null) return null
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])]
  }

  function ideHex(color) {
    const c = color ?? [0, 0, 0]
    return `#${[c[0], c[1], c[2]].map((part) => Math.max(0, Math.min(255, Math.round(part))).toString(16).padStart(2, '0')).join('')}`
  }

  function ideHexAlpha(color, alpha) {
    const a = Math.max(0, Math.min(1, alpha))
    return `${ideHex(color)}${Math.round(a * 255).toString(16).padStart(2, '0')}`
  }

  let ideSkinThemeVersion = 0
  /* Monaco 的主题注册表只增不删：滑动档位每变一次就注册一个新名字，会在会话里永久累积主题数据。
     固定少量槽位循环复用（defineTheme 同名会覆盖旧数据，随后 setTheme 重套当前配色），
     注册数量封在 2×4 个以内。 */
  const IDE_SKIN_THEME_SLOTS = 4

  /**
   * 用插件合成出的实色调色板生成 Monaco 主题（跟随滑动变祖档位实时变化）。
   * @param {{bg?:string, text?:string, textDim?:string, layer?:string, layer2?:string, accent?:string, isDark?:boolean}|null} palette
   * @returns {{name:string, data:object}|null}
   */
  function ideSkinMonacoTheme(palette) {
    if (palette === null || palette === undefined || typeof palette !== 'object') return null
    const bg = ideParseRgb(palette.bg)
    const fg = ideParseRgb(palette.text)
    if (bg === null || fg === null) return null
    const dim = ideParseRgb(palette.textDim) ?? fg
    const layer = ideParseRgb(palette.layer) ?? bg
    const layer2 = ideParseRgb(palette.layer2) ?? layer
    const accent = ideParseRgb(palette.accent) ?? fg
    const dark = palette.isDark !== false
    ideSkinThemeVersion += 1
    const name = `ide-skin-${dark ? 'dark' : 'light'}-${ideSkinThemeVersion % IDE_SKIN_THEME_SLOTS}`
    const rules = [
      { token: '', foreground: ideHex(fg) },
      { token: 'comment', foreground: dark ? '#8d939d' : '#79808a', fontStyle: 'italic' },
      { token: 'keyword', foreground: dark ? '#c792ea' : '#9155c9' },
      { token: 'keyword.control', foreground: dark ? '#c792ea' : '#9155c9' },
      { token: 'string', foreground: dark ? '#a3d18b' : '#3f8f3f' },
      { token: 'number', foreground: dark ? '#dfae7a' : '#a4691b' },
      { token: 'constant', foreground: dark ? '#dfae7a' : '#a4691b' },
      { token: 'regexp', foreground: dark ? '#7fc8d6' : '#0f7f92' },
      { token: 'type', foreground: dark ? '#e6c179' : '#a8781c' },
      { token: 'type.identifier', foreground: dark ? '#e6c179' : '#a8781c' },
      { token: 'function', foreground: dark ? '#82c0f0' : '#2f6fbd' },
      { token: 'variable', foreground: ideHex(fg) },
      { token: 'variable.predefined', foreground: dark ? '#82c0f0' : '#2f6fbd' },
      { token: 'tag', foreground: dark ? '#e58f8f' : '#b03a3a' },
      { token: 'attribute.name', foreground: dark ? '#e6c179' : '#a8781c' },
      { token: 'attribute.value', foreground: dark ? '#a3d18b' : '#3f8f3f' },
      { token: 'delimiter', foreground: ideHex(dim) },
      { token: 'operator', foreground: dark ? '#8d939d' : '#79808a' },
    ]
    const data = {
      base: dark ? 'vs-dark' : 'vs',
      inherit: true,
      rules,
      colors: {
        'editor.background': ideHex(bg),
        'editor.foreground': ideHex(fg),
        'editorLineNumber.foreground': ideHexAlpha(dim, 0.72),
        'editorLineNumber.activeForeground': ideHex(fg),
        'editorCursor.foreground': ideHex(accent),
        'editor.selectionBackground': ideHexAlpha(accent, 0.34),
        'editor.inactiveSelectionBackground': ideHexAlpha(accent, 0.16),
        'editor.selectionHighlightBackground': ideHexAlpha(accent, 0.18),
        'editor.wordHighlightBackground': ideHexAlpha(accent, 0.18),
        'editor.wordHighlightStrongBackground': ideHexAlpha(accent, 0.26),
        'editor.findMatchBackground': ideHexAlpha(accent, 0.34),
        'editor.findMatchHighlightBackground': ideHexAlpha(accent, 0.2),
        'editor.lineHighlightBackground': ideHexAlpha(layer2, 0.42),
        'editor.lineHighlightBorder': '#00000000',
        'editorIndentGuide.background1': ideHexAlpha(dim, 0.18),
        'editorIndentGuide.activeBackground1': ideHexAlpha(dim, 0.4),
        'editorWhitespace.foreground': ideHexAlpha(dim, 0.22),
        'editorGutter.background': ideHex(bg),
        'editorWidget.background': ideHex(layer),
        'editorWidget.border': ideHexAlpha(fg, 0.12),
        'editorSuggestWidget.background': ideHex(layer),
        'editorSuggestWidget.border': ideHexAlpha(fg, 0.12),
        'editorSuggestWidget.selectedBackground': ideHexAlpha(accent, 0.22),
        'editorHoverWidget.background': ideHex(layer),
        'editorHoverWidget.border': ideHexAlpha(fg, 0.12),
        'editorBracketMatch.background': ideHexAlpha(accent, 0.18),
        'editorBracketMatch.border': ideHexAlpha(accent, 0.5),
        'editorLink.activeForeground': ideHex(accent),
        'editorInfo.foreground': ideHex(accent),
        'editorOverviewRuler.border': '#00000000',
        'editorOverviewRuler.findMatchForeground': dark ? '#d7ba7d' : '#b58900',
        'editorOverviewRuler.errorForeground': '#f14c4c',
        'editorOverviewRuler.warningForeground': '#cca700',
        'scrollbarSlider.background': ideHexAlpha(fg, 0.16),
        'scrollbarSlider.hoverBackground': ideHexAlpha(fg, 0.26),
        'scrollbarSlider.activeBackground': ideHexAlpha(fg, 0.34),
        'minimap.background': ideHex(bg),
        'diffEditor.insertedTextBackground': dark ? '#2ea04399' : '#3fb95099',
        'diffEditor.removedTextBackground': dark ? '#f8514999' : '#d1242f99',
        'diffEditor.insertedLineBackground': dark ? '#2ea04373' : '#3fb95073',
        'diffEditor.removedLineBackground': dark ? '#f8514973' : '#d1242f73',
        'diffEditorGutter.insertedLineBackground': dark ? '#3fb950cc' : '#3fb950cc',
        'diffEditorGutter.removedLineBackground': dark ? '#f85149cc' : '#d1242fcc',
        'diffEditor.insertedTextBorder': '#3fb950',
        'diffEditor.removedTextBorder': '#f85149',
        'diffEditor.diagonalFill': dark ? '#333733' : '#e4e4e4',
        'diffEditorOverview.insertedForeground': '#3fb950ee',
        'diffEditorOverview.removedForeground': '#f85149ee',
        'editorGutter.addedBackground': '#2ea043',
        'editorGutter.deletedBackground': '#f85149',
        'editorGutter.modifiedBackground': '#c19a49',
        'editorStickyScroll.background': ideHex(bg),
        'editorStickyScrollHover.background': ideHex(layer2),
      },
    }
    return { name, data }
  }

  /** 已就绪的 monaco 实例：其他插件可能先加载过（AMD 模块与 window.monaco 是页面级全局）。 */
  function ideReadyMonaco() {
    const monaco = window.monaco
    if (monaco === undefined || monaco === null || monaco.editor === undefined) return null
    if (typeof monaco.editor.create !== 'function') return null
    return monaco
  }

  /** 判断 window.require 是否是 Monaco 的 AMD loader（RequireJS 等别的 loader 不能混用）。 */
  function ideIsMonacoLoader(candidate) {
    return (
      typeof candidate === 'function'
      && typeof candidate.config === 'function'
      && typeof candidate.reset === 'function'
      && typeof candidate.getConfig === 'function'
    )
  }

  /**
   * Monaco loader.js 的 Environment._detect 用全局 `module.exports` 判断运行环境：
   * 若页面其他脚本注入了全局 module，会被误判为 Node 环境，导致只写 module.exports
   * 而不挂 window.require。注入期间临时隐藏，onload/onerror 后原样还原。
   */
  function ideHideNodeGlobals() {
    const saved = {
      hasModule: Object.prototype.hasOwnProperty.call(globalThis, 'module'),
      hasExports: Object.prototype.hasOwnProperty.call(globalThis, 'exports'),
      module: globalThis.module,
      exports: globalThis.exports,
    }
    try {
      delete globalThis.module
    } catch (error) {
      /* 只读/不可删除的全局属性：忽略 */
    }
    try {
      delete globalThis.exports
    } catch (error) {
      /* 同上 */
    }
    return saved
  }

  function ideRestoreNodeGlobals(saved) {
    /* 只删「仍然为空」的全局：加载期间别的插件若新建了 module/exports，恢复时不能把它删掉。 */
    const stillAbsent = (name) => !Object.prototype.hasOwnProperty.call(globalThis, name) || globalThis[name] === undefined
    if (saved.hasModule) globalThis.module = saved.module
    else if (stillAbsent('module')) {
      try {
        delete globalThis.module
      } catch (error) {
        /* 忽略 */
      }
    }
    if (saved.hasExports) globalThis.exports = saved.exports
    else if (stillAbsent('exports')) {
      try {
        delete globalThis.exports
      } catch (error) {
        /* 忽略 */
      }
    }
  }

  /**
   * 离线资产布局是 `<assetRoot>/loader.js + <assetRoot>/editor/...`（没有标准的 `.../vs/` URL 段），
   * 而 Monaco 默认 AMD worker 工厂会用 require.toUrl(...) 反推 worker 的 baseUrl，在本布局下
   * 会少算两段路径导致 worker 404（JSON/CSS/HTML/TS 语言服务失效）。
   * 这里显式提供 MonacoEnvironment.getWorker：worker 内先加载 loader.js、配置 paths.vs，
   * 再 importScripts workerMain.js，worker 侧模块解析与主线程完全一致。
   * 已有其他 Monaco 插件配置 getWorker/getWorkerUrl 时保持不变。
   */
  function ideEnsureWorkerEnvironment() {
    const existing = window.MonacoEnvironment
    if (
      existing !== undefined
      && existing !== null
      && (typeof existing.getWorker === 'function' || typeof existing.getWorkerUrl === 'function')
    ) {
      return
    }
    const workerBase = (() => {
      try {
        return new URL(G.asset('monaco'), G.serverBase()).href
      } catch {
        return G.asset('monaco')
      }
    })()
    const getWorker = (moduleId, label) => ideCreateMonacoWorker(workerBase, label)
    if (existing !== undefined && existing !== null && typeof existing === 'object') {
      existing.getWorker = getWorker
      return
    }
    window.MonacoEnvironment = { getWorker }
  }

  /** worker 内启动脚本：先有 AMD loader 与 paths.vs，再执行 workerMain（与默认工厂等价但路径适配本布局）。 */
  function ideWorkerScript(base) {
    return [
      `self.MonacoEnvironment = { baseUrl: ${JSON.stringify(`${base}/`)} };`,
      `importScripts(${JSON.stringify(`${base}/loader.js`)});`,
      `require.config({ paths: { vs: ${JSON.stringify(base)} } });`,
      `importScripts(${JSON.stringify(`${base}/base/worker/workerMain.js`)});`,
    ].join('\n')
  }

  function ideCreateMonacoWorker(base, label) {
    const name = typeof label === 'string' && label !== '' ? label : 'ide-monaco-worker'
    const watch = (worker, sourceUrl) => {
      try {
        worker.addEventListener('error', (event) => {
          void G.api('dev.log', {
            message: `monaco-worker-error src=${sourceUrl} message=${String(event && event.message)} file=${String(event && event.filename)} line=${String(event && event.lineno)}`,
          }).catch(() => {})
        })
        worker.addEventListener('messageerror', () => {
          void G.api('dev.log', { message: `monaco-worker-messageerror src=${sourceUrl}` }).catch(() => {})
        })
        void G.api('dev.log', { message: `monaco-worker-created src=${sourceUrl}` }).catch(() => {})
      } catch {
        /* ignore */
      }
      return worker
    }
    try {
      const url = `${G.asset('monaco')}/worker-bootstrap.js?v=3`
      return watch(new Worker(url, { name }), url)
    } catch (error) {
      const blob = new Blob([ideWorkerScript(base)], { type: 'text/javascript' })
      const url = URL.createObjectURL(blob)
      void G.api('dev.log', { message: `monaco-worker-construct-failed ${String(error && error.message)} fallback=blob` }).catch(() => {})
      try {
        return watch(new Worker(url, { name }), url)
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 10000)
      }
    }
  }

  /** Monaco 内置 UI 的中文语言包名（离线资产：vendor/monaco/vs/nls.messages.zh-cn.js）。 */
  const IDE_MONACO_NLS_LANGUAGE = 'zh-cn'

  /* 语言判定与错误码文案共用 05-i18n.js 的 G.ideUsesChineseUi（单一来源）。 */
  function ideUsesChineseUi() {
    return G.ideUsesChineseUi()
  }

  /**
   * 配置 vs 模块根路径（已有配置时沿用，避免覆盖其他 Monaco 插件正在使用的路径），
   * 同时声明 Monaco 内置 UI 的语言。
   *
   * Monaco 自带的右键菜单 / 命令面板 / 编辑器设置项文案不走插件的 `t()`，而是由
   * `vs/nls.messages-loader` 插件在首次加载时按 `vs/nls.availableLanguages['*']`
   * 去 `require(['vs/nls.messages.<lang>'])`，把翻译写进 `globalThis._VSCODE_NLS_MESSAGES`，
   * 之后 `localize(索引, 英文)` 按索引取中文。离线资产里已带 nls.messages.zh-cn.js（1864 条），
   * 但之前没有声明这个配置，所以整块 UI 一直是英文。这里必须在 require editor.main 之前设置。
   */
  function ideConfigureLoader(loader) {
    let configured = false
    try {
      const config = typeof loader.getConfig === 'function' ? loader.getConfig() : null
      const paths = config !== null && typeof config === 'object' ? config.paths : null
      if (paths !== null && typeof paths === 'object' && typeof paths.vs === 'string' && paths.vs !== '') {
        configured = true
      }
    } catch (error) {
      configured = false
    }
    const options = { 'vs/nls': { availableLanguages: { '*': ideUsesChineseUi() ? IDE_MONACO_NLS_LANGUAGE : 'en' } } }
    if (!configured) options.paths = { vs: G.asset('monaco') }
    loader.config(options)
  }

  /**
   * 加载离线 Monaco（单例）。成功后缓存 Promise；失败后缓存原因，只有显式「重试」
   * （ideResetMonacoFailure）才会再次尝试，因此重复挂载不会反复注入 loader 脚本。
   * @returns {Promise<object>} window.monaco
   */
  function ideLoadMonaco() {
    const ready = ideReadyMonaco()
    if (ready !== null) return Promise.resolve(ready)
    if (ideMonacoPromise !== null) return ideMonacoPromise
    if (ideMonacoFailure !== null) return Promise.reject(ideMonacoFailure)

    ideMonacoPromise = new Promise((resolve, reject) => {
      /* loader.js 或 AMD 模块请求可能永久挂起；等待期隐藏了全局 module/exports，必须有上限。 */
      const LOAD_TIMEOUT_MS = 15000
      let settled = false
      let restoreGlobals = null
      let pendingScript = null
      const restore = () => {
        if (restoreGlobals === null) return
        const fn = restoreGlobals
        restoreGlobals = null
        fn()
      }
      const timer = setTimeout(() => {
        fail(new Error(G.t('monaco.loaderFailed', { hint: ' (timeout)', src: G.asset('monaco/loader.js') })))
      }, LOAD_TIMEOUT_MS)

      const fail = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        restore()
        pendingScript?.remove()
        pendingScript = null
        const failure = error instanceof Error ? error : new Error(String(error))
        ideMonacoPromise = null
        ideMonacoFailure = failure
        reject(failure)
      }

      const succeed = () => {
        clearTimeout(timer)
        restore()
        const monaco = ideReadyMonaco()
        if (monaco === null) {
          fail(new Error(G.t('monaco.initFailed')))
          return
        }
        if (settled) return
        settled = true
        ideMonacoFailure = null
        resolve(monaco)
      }

      const boot = () => {
        try {
          const loader = window.require
          if (!ideIsMonacoLoader(loader)) {
            fail(new Error(G.t('monaco.loaderMissing')))
            return
          }
          ideEnsureWorkerEnvironment()
          ideConfigureLoader(loader)
          loader(['vs/editor/editor.main'], () => succeed(), (error) => {
            fail(new Error(G.t('monaco.moduleFailed', { error: String(error) })))
          })
        } catch (error) {
          fail(error)
        }
      }

      const existingLoader = window.require
      if (typeof existingLoader === 'function' && !ideIsMonacoLoader(existingLoader)) {
        fail(new Error(G.t('monaco.loaderConflict')))
        return
      }
      if (ideIsMonacoLoader(existingLoader)) {
        boot()
        return
      }

      /* 没有 AMD loader：注入离线 loader.js（先清理上次失败留下的标签）。 */
      const stale = document.querySelector(`script[${LOADER_SCRIPT_ATTR}]`)
      if (stale !== null) stale.remove()
      const savedGlobals = ideHideNodeGlobals()
      restoreGlobals = () => ideRestoreNodeGlobals(savedGlobals)
      const script = document.createElement('script')
      script.src = G.asset('monaco/loader.js')
      script.async = true
      script.setAttribute(LOADER_SCRIPT_ATTR, '1')
      script.onload = () => {
        restore()
        boot()
      }
      script.onerror = (event) => {
        const hint = event !== null && event !== undefined && typeof event.type === 'string' ? ` (${event.type})` : ''
        fail(new Error(G.t('monaco.loaderFailed', { hint, src: G.asset('monaco/loader.js') })))
      }
      pendingScript = script
      document.head.append(script)
    })

    return ideMonacoPromise
  }

  /** 失败后允许「重试」：清空失败缓存并重新走加载流程（成功加载过的 monaco 不会被重复注入）。 */
  function ideResetMonacoFailure() {
    ideMonacoFailure = null
    if (ideReadyMonaco() === null) ideMonacoPromise = null
  }

  /**
 * 页面级 provider 登记表。
 *
 * Monaca 实例挂在 `window.monaco` 上，跨模块重建存活；而本模块的 `G` 每次热重载都会重建，
 * 模块级哨兵（`G.__ideDefinitionInfra`）随之归零。若只靠模块级哨兵，每次热重载都会往同一个
 * Monaco 再注册一整套 provider，同一个补全项就会叠成 N 条（现象：`get_val_by_key` 出现 7 次）。
 * 所以登记表必须挂在 window 上，按注册组释放上一代注册。
 */
function ideProviderSlots(monaco) {
  const fallback = { list: [] }
  try {
    if (typeof window === 'undefined' || window === null) return fallback
    let stash = window.__ideMonacoProviders
    if (stash === null || typeof stash !== 'object') {
      stash = { monaco: null, groups: {} }
      window.__ideMonacoProviders = stash
    }
    if (stash.monaco !== monaco) {
      stash.monaco = monaco
      stash.groups = {}
    }
    if (stash.groups === null || typeof stash.groups !== 'object') stash.groups = {}
    return stash.groups
  } catch {
    return { list: fallback.list }
  }
}

/**
 * 释放上一代同名注册组，返回收集器。
 * @param {object} monaco
 * @param {string} group 注册组名（definition / format）
 * @returns {{add: (disposable: any) => any}}
 */
function ideResetProviders(monaco, group) {
  const groups = ideProviderSlots(monaco)
  const previous = Array.isArray(groups[group]) ? groups[group] : []
  for (const disposable of previous) {
    try {
      if (disposable !== null && disposable !== undefined && typeof disposable.dispose === 'function') disposable.dispose()
    } catch {
      /* ignore */
    }
  }
  const current = []
  groups[group] = current
  return {
    add(disposable) {
      if (disposable !== null && disposable !== undefined && typeof disposable.dispose === 'function') current.push(disposable)
      return disposable
    },
  }
}

/* 项目路径归一：root 统一用 `/` 且去尾斜杠；Windows 盘符/大小写不敏感，POSIX 保持大小写敏感。
   Monaco 的 fsPath 在 Windows 上常是小写盘符，不能直接与 projectRoot 做 startsWith。 */
function ideProjectRoot() {
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const raw = typeof G.projectRoot === 'string' ? G.projectRoot : ''
  return (win ? raw.replace(/\\/g, '/') : raw).replace(/\/+$/, '')
}

function ideProjectRelativePath(root, absolute) {
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const normalizedRoot = (win ? String(root ?? '').replace(/\\/g, '/') : String(root ?? '')).replace(/\/+$/, '')
  const normalizedAbsolute = win ? String(absolute ?? '').replace(/\\/g, '/') : String(absolute ?? '')
  if (normalizedRoot === '' || normalizedAbsolute === '') return null
  const rootKey = win ? normalizedRoot.toLowerCase() : normalizedRoot
  const absoluteKey = win ? normalizedAbsolute.toLowerCase() : normalizedAbsolute
  if (!absoluteKey.startsWith(`${rootKey}/`)) return null
  return normalizedAbsolute.slice(normalizedRoot.length + 1)
}

function ideProjectPathOfModel(model) {
  if (model === null || model === undefined) return null
  const root = ideProjectRoot()
  if (root === '') return null
  let absolute = ''
  try {
    absolute = model.uri?.fsPath ?? (typeof model.uri?.path === 'string' ? decodeURIComponent(model.uri.path) : '')
  } catch {
    return null
  }
  const path = ideProjectRelativePath(root, absolute)
  return path === null ? null : { root, path }
}

/** 这些声明类型算「定义级」，多个同名时值得让用户选；普通 const/赋值等弱匹配不轻易弹列表。 */
const IDE_LSP_WARMED = new Set()
const IDE_DEFINITION_STRONG_KINDS = new Set(['function', 'class', 'method', 'def', 'func', 'fn', 'type', 'export', 'lsp'])

/** 决定 Cmd+点击落点：列表只列「自身之外」的声明候选，自身位置不重复列出；
 *  单候选直跳，多候选弹列表。点声明本身时 LSP 会把该位置当结果返回，不过滤掉就等于原地跳。 */
function ideDecideDefinition(result) {
  const matches = result !== null && result !== undefined && Array.isArray(result.matches) ? result.matches : []
  if (matches.length === 0) return { kind: 'none' }
  const currentPath = result.current !== null && result.current !== undefined && typeof result.current.path === 'string' ? result.current.path : null
  const rawLine = result.current !== null && result.current !== undefined ? Number(result.current.line) : NaN
  const currentLine = Number.isFinite(rawLine) ? rawLine : null
  const isSelf = (item) => currentPath !== null && currentLine !== null && item.path === currentPath && Number(item.line) === currentLine
  const isStrong = (item) => IDE_DEFINITION_STRONG_KINDS.has(item.kind)
  const others = matches.filter((item) => !isSelf(item))
  /* 只列定义级候选：普通赋值的弱匹配混进列表会变成噪音；回退搜索的低分命中也不列。 */
  const candidates = others.filter((item) => isStrong(item) && (Number(item.score) || 0) >= 50)
  if (candidates.length === 1) return { kind: 'open', match: candidates[0] }
  if (candidates.length > 1) return { kind: 'pick', matches: candidates.slice(0, 15) }
  const top = matches[0]
  const topScore = Number(top.score) || 0
  if (isSelf(top)) return { kind: 'open', match: top }
  if (topScore < 30) return { kind: 'none' }
  if (!isStrong(top) && topScore < 50) return { kind: 'none' }
  return { kind: 'open', match: top }
}

/* ── 原生 DefinitionProvider + editor opener ─────────────────────────
 *  Cmd+点击 / F12 都交给 Monaco 自己的 `editor.action.revealDefinition`；
 *  定义解析走 Host API（JS/TS 用 code.definition，Python 用 pyright 的 lsp.definition），
 *  打开文件由 registerEditorOpener 转成 App 的 editor:open-at，多个结果交给 Monaco 原生 peek。
 */
/* JS/TS 的 F12 交回 Monaco 原生 TS DefinitionProvider（之前被我们关掉过）；
   Cmd+点击在 click handler 里直接走 Host LanguageService 以拿到最准结果。
   Python 走 pyright、PHP 走 intelephense，两者的定义解析都由 Host 的 lsp.definition 提供。 */
const IDE_DEFINITION_LANGUAGES = IDE_DEFINITION_LANGUAGES_LIST
const IDE_LSP_LANGUAGES = IDE_LSP_LANGUAGE_SET
/** LSP CompletionItemKind → Monaco CompletionItemKind（只在两套编号不一致的项上做映射）。 */
const IDE_COMPLETION_KINDS = ['text', 'method', 'function', 'constructor', 'field', 'variable', 'class', 'interface', 'module', 'property', 'unit', 'value', 'enum', 'keyword', 'snippet', 'color', 'file', 'reference', 'folder', 'enumMember', 'constant', 'struct', 'event', 'operator', 'typeParameter']
function ideCompletionKind(monaco, kind) {
  try {
    const name = IDE_COMPLETION_KINDS[Math.max(0, Math.min(IDE_COMPLETION_KINDS.length - 1, Math.trunc(Number(kind) || 0)))]
    const table = monaco?.languages?.CompletionItemKind
    if (table === null || table === undefined) return 0
    /* 名称一致就直取，不一致退 Text；表里没有的项不猜编号 */
    const value = table[name.charAt(0).toUpperCase() + name.slice(1)]
    return typeof value === 'number' ? value : (table.Text ?? 0)
  } catch {
    return 0
  }
}

/**
 * 补全候选按 label 去重（保留首条）。
 *
 * intelephense 在短前缀 + 大候选集时会给出同名不同源的两条（例如 `Generator` 类与
 * `Generator` 函数、`GreaterThan` 类型与函数，kind 也相同），Monaco 的 suggest 合并
 * 层不做同标签折叠，用户就看到同一个名字重复出现。这里在进 Monaco 前折一次。
 * @param {Array<{label?: unknown, kind?: unknown}>} list
 */
function ideDedupeSuggestions(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const result = []
  for (const item of list) {
    const label = String(item?.label ?? '')
    /* 同名同 kind 但 detail/insertText/textEdit 不同是不同候选，不能折叠 */
    const textEdit = item?.textEdit === null || typeof item?.textEdit !== 'object' ? '' : JSON.stringify(item.textEdit)
    const key = JSON.stringify([label, item?.kind ?? '', item?.detail ?? '', item?.insertText ?? '', textEdit])
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

/**
 * LSP CompletionItem → Monaco suggestion。
 * - `insertTextFormat === 2` 必须配 insertTextRules=4，否则 `$1` / `${1:name}` 会按字面插入。
 * - `textEdit` 的区间是 LSP 的 0-based（line/character），转成 Monaco 1-based Range；
 *   普通 TextEdit 直接作 range，InsertReplaceEdit 保留 insert/replace 区间。没有 textEdit 时保留
 *   调用方的单词范围（range）作兜底。
 * @param {object} monaco Monaco 命名空间
 * @param {object} item Host/embedded 返回的候选
 * @param {object} fallbackRange 没有 textEdit 时使用的 Monaco Range
 */
function ideCompletionSuggestion(monaco, item, fallbackRange) {
  const label = String(item?.label ?? '')
  const edit = item?.textEdit !== null && typeof item?.textEdit === 'object' ? item.textEdit : null
  const toRange = (value) => {
    if (value === null || value === undefined || typeof value !== 'object') return null
    const start = value.start
    const end = value.end
    if (start === null || start === undefined || end === null || end === undefined) return null
    const startLine = Number(start.line)
    const startCharacter = Number(start.character)
    const endLine = Number(end.line)
    const endCharacter = Number(end.character)
    if (![startLine, startCharacter, endLine, endCharacter].every(Number.isFinite)) return null
    if (startLine < 0 || startCharacter < 0 || endLine < 0 || endCharacter < 0) return null
    if (!(typeof monaco?.Range === 'function')) return null
    try {
      return new monaco.Range(startLine + 1, startCharacter + 1, endLine + 1, endCharacter + 1)
    } catch {
      return null
    }
  }
  let insertText = typeof item?.insertText === 'string' && item.insertText !== '' ? item.insertText : label
  let range = fallbackRange
  if (edit !== null && typeof edit.newText === 'string') {
    insertText = edit.newText
    if (edit.insert !== null && typeof edit.insert === 'object' && edit.replace !== null && typeof edit.replace === 'object') {
      const insertRange = toRange(edit.insert)
      const replaceRange = toRange(edit.replace)
      if (insertRange !== null && replaceRange !== null) range = { insert: insertRange, replace: replaceRange }
    } else {
      const textRange = toRange(edit.range)
      if (textRange !== null) range = textRange
    }
  } else if (typeof item?.textEditText === 'string' && item.textEditText !== '') {
    insertText = item.textEditText
  }
  const suggestion = {
    label,
    kind: ideCompletionKind(monaco, item?.kind),
    detail: typeof item?.detail === 'string' ? item.detail : undefined,
    documentation: typeof item?.documentation === 'string' && item.documentation !== '' ? { value: item.documentation } : undefined,
    insertText,
    range,
    ...(item?.insertTextFormat === 2 ? { insertTextRules: IDE_SNIPPET_RULE } : {}),
    ...(typeof item?.filterText === 'string' && item.filterText !== '' ? { filterText: item.filterText } : {}),
    ...(typeof item?.sortText === 'string' && item.sortText !== '' ? { sortText: item.sortText } : {}),
    ...(item?.preselect === true ? { preselect: true } : {}),
  }
  return suggestion
}

/** LSP SymbolKind 1..26 → Monaco SymbolKind，只做名称直取，取不到退 Variable。 */
const IDE_SYMBOL_KINDS = ['file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enumMember', 'struct', 'event', 'operator', 'typeParameter']
function ideSymbolKind(monaco, kind) {
  try {
    const name = IDE_SYMBOL_KINDS[Math.max(0, Math.min(IDE_SYMBOL_KINDS.length - 1, Math.trunc(Number(kind) || 0)))]
    const table = monaco?.languages?.SymbolKind
    if (table === null || table === undefined) return 0
    const value = table[name.charAt(0).toUpperCase() + name.slice(1)]
    return typeof value === 'number' ? value : (table.Variable ?? 0)
  } catch {
    return 0
  }
}

/** HOST 返回的是摊平后的 depth 列表，Monaco 要树：按 depth 逐个挂到最近的父节点上。 */
function ideNestSymbols(flat) {
  const root = []
  const stack = []
  for (const item of Array.isArray(flat) ? flat : []) {
    const node = { name: item.name, detail: item.detail, kind: item.kind, range: item.range, selectionRange: item.selectionRange, children: [] }
    while (stack.length > 0 && stack[stack.length - 1].depth >= item._depth) stack.pop()
    if (stack.length === 0) root.push(node)
    else stack[stack.length - 1].node.children.push(node)
    stack.push({ depth: item._depth, node })
  }
  const strip = (list) => {
    for (const node of list) {
      if (node.children.length === 0) delete node.children
      else strip(node.children)
    }
    return list
  }
  return strip(root)
}
/** LSP 定义查询：服务缺失/进程退出才回退项目搜索；其它错误原样抛出，避免换语义。 */
async function ideResolveDefinition(body) {
  const info = body !== null && body !== undefined && typeof body === 'object' ? body : {}
  try {
    return await G.api('lsp.definition', {
      root: info.root,
      path: info.path,
      line: info.line,
      column: info.column,
      language: info.language,
      content: info.content,
    })
  } catch (error) {
    const code = error !== null && error !== undefined && typeof error === 'object' ? (error.code ?? error.error?.code ?? error.error) : error
    if (code !== 'lsp-missing' && code !== 'lsp-exited') throw error
    return G.api('code.definition', {
      root: info.root,
      path: info.path,
      line: info.line,
      column: info.column,
      word: info.word,
      content: info.content,
    })
  }
}
function ideRegisterDefinitionInfrastructure(monaco) {
  try {
    if (monaco === null || monaco === undefined) return
    if (monaco.languages === null || monaco.languages === undefined || typeof monaco.languages.registerDefinitionProvider !== 'function') return
    /* 注册组按 window 释放，热重载不会叠加第二套 provider（否则补全项会成倍重复） */
    const slots = ideResetProviders(monaco, 'definition')
    const track = (method) => (language, provider) => slots.add(monaco.languages[method](language, provider))
    G.__ideDefinitionInfra = true
    const pathOfModel = ideProjectPathOfModel
    const locationsOf = (root, matches, word, monacoNs) => {
      const list = Array.isArray(matches) ? matches : []
      const result = []
      const seen = new Set()
      for (const match of list.slice(0, 10)) {
        if (match === null || typeof match !== 'object' || typeof match.path !== 'string') continue
        const line = Math.max(1, Math.trunc(Number(match.line) || 1))
        const column = Math.max(1, Math.trunc(Number(match.column) || 1))
        const isExternal = match.external === true || typeof match.absolutePath === 'string'
        const targetPath = isExternal
          ? (typeof match.absolutePath === 'string' && match.absolutePath !== '' ? match.absolutePath : match.path)
          : match.path
        const key = `${targetPath}:${line}:${column}`
        if (seen.has(key)) continue
        seen.add(key)
        let uri = null
        try {
          if (isExternal) {
            if (typeof monacoNs.Uri?.file === 'function') uri = monacoNs.Uri.file(targetPath)
            else uri = monacoNs.Uri.parse(`file://${targetPath.startsWith('/') ? targetPath : `/${targetPath.replace(/\\/g, '/')}`}`)
          } else {
            uri = ideModelUri(monacoNs, root, match.path)
          }
        } catch {
          continue
        }
        if (uri === null || uri === undefined) continue
        const range = new monacoNs.Range(line, column, line, column + Math.max(1, word.length))
        result.push({ uri, range })
      }
      return result
    }
    for (const language of IDE_DEFINITION_LANGUAGES) {
      try {
        track('registerDefinitionProvider')(language, {
          async provideDefinition(model, position, token) {
            if (token !== null && token !== undefined && token.isCancellationRequested === true) return []
            const info = pathOfModel(model)
            if (info === null) return []
            const wordInfo = typeof model.getWordAtPosition === 'function' ? model.getWordAtPosition(position) : null
            const word = wordInfo !== null && wordInfo !== undefined && typeof wordInfo.word === 'string' ? wordInfo.word : ''
            try {
              let result = null
              if (IDE_LSP_LANGUAGES.has(language)) {
                result = await ideResolveDefinition({
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  language,
                  content: model.getValue(),
                  word,
                })
              } else if (language === 'javascript' || language === 'typescript') {
                /* LanguageService 解析定义（TS 编译器），比正则项目搜索准确；
                   JS/TS 不再回退到 code.definition，避免“宁可跳错也不空着”。 */
                result = await G.api('code.tsDefinition', {
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  content: model.getValue(),
                })
              } else {
                /* PHP 等无内置语言服务的语言：项目级定义搜索（Host code.definition） */
                result = await G.api('code.definition', {
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  word,
                  content: model.getValue(),
                })
              }
              if (token !== null && token !== undefined && token.isCancellationRequested === true) return []
              const locations = locationsOf(info.root, result !== null && result !== undefined ? result.matches : null, word, monaco)
              if (locations.length === 0 && Number(result?.unsupported) > 0) {
                try {
                  if (typeof G.refToast === 'function') G.refToast(G.t('editor.definitionExternalUnsupported'), 'info')
                } catch {
                  /* ignore */
                }
              }
              if (locations.length === 0 && !(Number(result?.unsupported) > 0) && !(token !== null && token !== undefined && token.isCancellationRequested === true)) {
                try {
                  if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function') {
                    G.bus.emit('lsp:definition-missing', { language, root: info.root, path: info.path })
                  }
                } catch {
                  /* ignore */
                }
              }
              return locations
            } catch {
              try {
                if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === 'function' && !(token !== null && token !== undefined && token.isCancellationRequested === true)) {
                  G.bus.emit('lsp:definition-missing', { language, root: info.root, path: info.path, error: true })
                }
              } catch {
                /* ignore */
              }
              return []
            }
          },
        })
      } catch {
        /* 单个语言注册失败不影响其它语言 */
      }
    }
    try {
      if (typeof monaco.editor.registerEditorOpener === 'function') {
        slots.add(monaco.editor.registerEditorOpener({
          openCodeEditor(source, resource, selectionOrPosition) {
            const root = ideProjectRoot()
            if (root === '') return false
            if (resource?.scheme !== undefined && resource.scheme !== 'file') return false
            let absolute = ''
            try {
              absolute = resource?.fsPath ?? (typeof resource?.path === 'string' ? decodeURIComponent(resource.path) : '')
            } catch {
              return false
            }
            /* Windows 下编辑器 URI 的反斜杠是分隔符才归一；POSIX 下反斜杠是合法文件名字面量。 */
            absolute = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() ? String(absolute).replace(/\\/g, '/') : String(absolute)
            const selection = selectionOrPosition !== null && selectionOrPosition !== undefined && selectionOrPosition.selection !== undefined
              ? selectionOrPosition.selection
              : selectionOrPosition
            const line = Math.max(1, Math.trunc(Number(selection?.startLineNumber ?? selection?.lineNumber ?? 1) || 1))
            const column = Math.max(1, Math.trunc(Number(selection?.startColumn ?? selection?.column ?? 1) || 1))
            const relativePath = ideProjectRelativePath(root, absolute)
            if (relativePath !== null) {
              try {
                G.bus.emit('editor:open-at', { path: relativePath, line, column })
              } catch {
                return false
              }
              return true
            }
            /* 系统内置 API 的定义在 TS worker 的 lib 里（parseInt 等）：按 basename 交给只读标签打开 */
            const baseName = absolute.slice(absolute.lastIndexOf('/') + 1)
            if (/^lib\.[A-Za-z0-9._-]+\.d\.ts$/.test(baseName)) {
              try {
                G.bus.emit('editor:open-external', { absolutePath: '', libName: baseName, path: baseName, line, column })
              } catch {
                return false
              }
              return true
            }
            /* 外部 LSP 定义（Python stdlib、JDK、Go module cache、Rust std、系统头文件）是真实绝对路径：
               以只读标签打开，Host 只会读语言服务最近返回过的文件。虚拟 URI（jdt:// 等）不会到这里。 */
            if (!absolute.startsWith('/') && !/^[A-Za-z]:\//.test(absolute)) return false
            try {
              G.bus.emit('editor:open-external', { root, absolutePath: absolute, path: absolute, line, column, source: 'lsp' })
            } catch {
              return false
            }
            return true
          },
        }))
      }
    } catch {
      /* ignore */
    }
    /* ── 其余语义能力（php 走 intelephense，python 走 pyright） ──────────
       只有 Host 真返回了数据才转成 Monaco 类型；接口不支持时静默跳过，
       不能因为某个 provider 注册失败就让定义跳转一起失效。 */
    const lspLanguageOf = (model) => {
      const language = model !== null && model !== undefined && typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
      return IDE_LSP_LANGUAGES.has(language) ? language : ''
    }
    const markdownOf = (contents) => {
      if (typeof contents !== 'string' || contents === '') return null
      return { value: contents }
    }
    /* 内嵌块（`<style>` / `<script>`）优先走对应语言服务；php 段返回 handled:false 时
       再落回 intelephense。请求失败一律返回 null，不能让内嵌服务的异常盖掉 LSP。 */
    const embeddedHover = async (model, position) => {
      const language = model !== null && model !== undefined && typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
      if (!IDE_EMBEDDED_LANGUAGES.has(language)) return null
      const info = pathOfModel(model)
      if (info === null) return null
      try {
        const result = await G.api('embedded.hover', {
          root: info.root,
          path: info.path,
          language,
          content: model.getValue(),
          offset: model.getOffsetAt(position),
        })
        if (result === null || result === undefined || result.handled !== true) return null
        return markdownOf(result.contents)
      } catch {
        return null
      }
    }
    const registerCompletionForLanguage = (language) => {
      try {
        if (typeof monaco.languages.registerCompletionItemProvider === 'function') {
          track('registerCompletionItemProvider')(language, {
            /* `->` / `::` 是 PHP 成员访问的触发字符；`$` 用来补变量名 */
            triggerCharacters: ['.', ':', '>', '$'],
            async provideCompletionItems(model, position, context, token) {
              const modelLanguage = model !== null && model !== undefined && typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
              const canEmbedded = IDE_EMBEDDED_LANGUAGES.has(modelLanguage)
              const lsp = lspLanguageOf(model)
              if (lsp === '' && !canEmbedded) return null
              const info = pathOfModel(model)
              if (info === null) return null
              const sequence = ideCompletionSequence(model)
              const content = model.getValue()
              const wordInfo = typeof model.getWordUntilPosition === 'function' ? model.getWordUntilPosition(position) : null
              const range = wordInfo !== null && wordInfo !== undefined && typeof wordInfo.startColumn === 'number'
                ? new monaco.Range(position.lineNumber, wordInfo.startColumn, position.lineNumber, wordInfo.endColumn)
                : new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
              const toSuggestions = (items) => ideDedupeSuggestions(items).slice(0, 300).map((item) => ideCompletionSuggestion(monaco, item, range))
              /* 内嵌块（<style> 里的 CSS、<script> 里的 JS）用对应语言服务；
                 php 段 handled:false，继续走下面的 intelephense。 */
              if (canEmbedded) {
                try {
                  const embedded = await G.api('embedded.completion', {
                    root: info.root,
                    path: info.path,
                    language: modelLanguage,
                    content,
                    offset: model.getOffsetAt(position),
                  })
                  if (!ideCompletionIsCurrent(model, sequence) || (token !== null && token !== undefined && token.isCancellationRequested === true)) return null
                  if (embedded !== null && embedded !== undefined && embedded.handled === true) {
                    const list = Array.isArray(embedded.items) ? embedded.items : []
                    return list.length === 0 ? null : { suggestions: toSuggestions(list) }
                  }
                } catch {
                  /* 内嵌服务失败不能连累 intelephense：继续往下走 */
                }
                if (lsp === '') return null
              }
              try {
                const result = await G.api('lsp.completion', {
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  language,
                  content,
                })
                if (!ideCompletionIsCurrent(model, sequence) || (token !== null && token !== undefined && token.isCancellationRequested === true)) return null
                const list = Array.isArray(result?.items) ? result.items : []
                if (list.length === 0) return null
                return { suggestions: toSuggestions(list) }
              } catch {
                return null
              }
            },
          })
        }
      } catch {
        /* ignore */
      }
    }
    const registerHoverForLanguage = (language) => {
      try {
        if (typeof monaco.languages.registerHoverProvider === 'function') {
          track('registerHoverProvider')(language, {
            async provideHover(model, position, token) {
              const modelLanguage = model !== null && model !== undefined && typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
              const canEmbedded = IDE_EMBEDDED_LANGUAGES.has(modelLanguage)
              const lsp = lspLanguageOf(model)
              if (lsp === '' && !canEmbedded) return null
              const info = pathOfModel(model)
              if (info === null) return null
              if (canEmbedded) {
                const embedded = await embeddedHover(model, position)
                if (embedded !== null) return { contents: [embedded] }
                if (lsp === '') return null
              }
              try {
                const result = await G.api('lsp.hover', {
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  language,
                  content: model.getValue(),
                })
                if (token !== null && token !== undefined && token.isCancellationRequested === true) return null
                const contents = markdownOf(result?.contents)
                if (contents === null) return null
                const line = Math.max(1, Math.trunc(Number(result?.line) || position.lineNumber))
                const endLine = Math.max(line, Math.trunc(Number(result?.endLine) || line))
                return { contents: [contents], range: new monaco.Range(line, 1, endLine, 1) }
              } catch {
                return null
              }
            },
          })
        }
      } catch {
        /* ignore */
      }
    }
    for (const language of IDE_DEFINITION_LANGUAGES) registerHoverForLanguage(language)
    for (const language of IDE_EMBEDDED_LANGUAGES) {
      if (!IDE_DEFINITION_LANGUAGES.includes(language)) registerHoverForLanguage(language)
    }
    for (const language of IDE_DEFINITION_LANGUAGES) {
      try {
        if (typeof monaco.languages.registerSignatureHelpProvider === 'function') {
          track('registerSignatureHelpProvider')(language, {
            signatureHelpTriggerCharacters: ['(', ','],
            async provideSignatureHelp(model, position, token) {
              if (lspLanguageOf(model) === '') return null
              const info = pathOfModel(model)
              if (info === null) return null
              try {
                const result = await G.api('lsp.signature', {
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  language,
                  content: model.getValue(),
                })
                if (token !== null && token !== undefined && token.isCancellationRequested === true) return null
                const list = Array.isArray(result?.signatures) ? result.signatures : []
                if (list.length === 0) return null
                return {
                  value: {
                    signatures: list.slice(0, 8).map((item) => ({
                      label: String(item?.label ?? ''),
                      documentation: typeof item?.documentation === 'string' && item.documentation !== '' ? { value: item.documentation } : undefined,
                      parameters: Array.isArray(item?.parameters)
                        ? item.parameters.map((param) => ({
                          label: String(param?.label ?? ''),
                          documentation: typeof param?.documentation === 'string' && param.documentation !== '' ? { value: param.documentation } : undefined,
                        }))
                        : [],
                    })),
                    activeSignature: Math.max(0, Math.trunc(Number(result?.activeSignature) || 0)),
                    activeParameter: Math.max(0, Math.trunc(Number(result?.activeParameter) || 0)),
                  },
                  dispose() {},
                }
              } catch {
                return null
              }
            },
          })
        }
      } catch {
        /* ignore */
      }
      registerCompletionForLanguage(language)
      try {
        if (typeof monaco.languages.registerReferenceProvider === 'function') {
          track('registerReferenceProvider')(language, {
            async provideReferences(model, position, context, token) {
              if (lspLanguageOf(model) === '') return null
              const info = pathOfModel(model)
              if (info === null) return null
              try {
                const result = await G.api('lsp.references', {
                  root: info.root,
                  path: info.path,
                  line: position.lineNumber,
                  column: position.column,
                  language,
                  includeDeclaration: context?.includeDeclaration !== false,
                  content: model.getValue(),
                })
                if (token !== null && token !== undefined && token.isCancellationRequested === true) return null
                const list = Array.isArray(result?.matches) ? result.matches : []
                return list.slice(0, 200).map((match) => {
                  const line = Math.max(1, Math.trunc(Number(match?.line) || 1))
                  const column = Math.max(1, Math.trunc(Number(match?.column) || 1))
                  return {
                    uri: ideModelUri(monaco, info.root, String(match?.path ?? '')),
                    range: new monaco.Range(line, column, line, column + 1),
                  }
                })
              } catch {
                return null
              }
            },
          })
        }
      } catch {
        /* ignore */
      }
      try {
        if (typeof monaco.languages.registerDocumentSymbolProvider === 'function') {
          track('registerDocumentSymbolProvider')(language, {
            displayName: language === 'php' ? 'Intelephense' : 'Pyright',
            async provideDocumentSymbols(model, token) {
              if (lspLanguageOf(model) === '') return null
              const info = pathOfModel(model)
              if (info === null) return null
              try {
                const result = await G.api('lsp.symbols', {
                  root: info.root,
                  path: info.path,
                  language,
                  content: model.getValue(),
                })
                if (token !== null && token !== undefined && token.isCancellationRequested === true) return null
                const list = Array.isArray(result?.symbols) ? result.symbols : []
                const flat = list.slice(0, 400).map((item) => {
                  const line = Math.max(1, Math.trunc(Number(item?.line) || 1))
                  const endLine = Math.max(line, Math.trunc(Number(item?.endLine) || line))
                  return {
                    name: String(item?.name ?? ''),
                    detail: typeof item?.detail === 'string' ? item.detail : '',
                    kind: ideSymbolKind(monaco, item?.kind),
                    range: new monaco.Range(line, 1, endLine, 1),
                    selectionRange: new monaco.Range(line, 1, line, 1),
                    /* Monaco 的 DocumentSymbol 用 children 表达层级；这里按扁平的 depth 还原 */
                    _depth: Math.max(0, Math.trunc(Number(item?.depth) || 0)),
                  }
                })
                return ideNestSymbols(flat)
              } catch {
                return null
              }
            },
          })
        }
      } catch {
        /* ignore */
      }
      /* 代码操作：标准 LSP codeAction（Pyright 与用户配置的语言服务）并行带上 Host 的
         文本分析（intelephense 免费档把 codeAction 放在付费墙后，用它补未使用的 use /
         缺失的 use / new 缺括号三类）。两路各自容错，失败一路不影响另一路。
         注意 monaco.languages 没暴露 WorkspaceEdit 类，只能用 `{ edits: [{ resource, textEdit }] }`
         这种字面量形状 —— BulkEditService 的 ResourceTextEdit.lift() 接受该结构。 */
      try {
        if (typeof monaco.languages.registerCodeActionProvider === 'function') {
          track('registerCodeActionProvider')(language, {
            displayName: 'IDE Assist',
            async provideCodeActions(model, range, context, token) {
              if (lspLanguageOf(model) === '') return null
              const info = pathOfModel(model)
              if (info === null) return null
              const position = range.getStartPosition()
              const end = range.getEndPosition()
              const content = model.getValue()
              const versionId = typeof model.getVersionId === 'function' ? model.getVersionId() : null
              const snapshotLines = content.split('\n')
              const snapshotLineLength = (lineNumber) => {
                const line = snapshotLines[lineNumber - 1] ?? ''
                return line.endsWith('\r') ? line.length - 1 : line.length
              }
              const resource = model.uri
              const markers = (Array.isArray(context?.markers) ? context.markers : []).slice(0, 50).map((marker) => ({
                line: Math.max(1, Math.trunc(Number(marker?.startLineNumber) || 1)),
                column: Math.max(1, Math.trunc(Number(marker?.startColumn) || 1)),
                endLine: Math.max(1, Math.trunc(Number(marker?.endLineNumber) || marker?.startLineNumber || 1)),
                endColumn: Math.max(1, Math.trunc(Number(marker?.endColumn) || marker?.startColumn || 1)),
                message: String(marker?.message ?? ''),
                /* Monaco MarkerSeverity: Error=8 Warning=4 Info=2 Hint=1 → LSP 1..4 */
                severity: marker?.severity === 8 ? 1 : (marker?.severity === 4 ? 2 : (marker?.severity === 2 ? 3 : 4)),
                source: String(marker?.source ?? ''),
                code: typeof marker?.code === 'object' && marker.code !== null ? String(marker.code.value ?? '') : String(marker?.code ?? ''),
              }))
              const [assistResult, lspResult] = await Promise.all([
                G.api('assist.actions', {
                  root: info.root,
                  path: info.path,
                  language,
                  content,
                  line: position.lineNumber,
                  column: position.column,
                }).catch(() => null),
                G.api('lsp.codeActions', {
                  root: info.root,
                  path: info.path,
                  language,
                  content,
                  line: position.lineNumber,
                  column: position.column,
                  endLine: end.lineNumber,
                  endColumn: end.column,
                  diagnostics: markers,
                  only: ['quickfix', 'source.organizeImports', 'source.fixAll'],
                }).catch(() => null),
              ])
              if (token !== null && token !== undefined && token.isCancellationRequested === true) return null
              const isStale = () => {
                try {
                  if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return true
                  if (ideProjectRoot() !== info.root) return true
                  if (typeof model.getVersionId === 'function' && model.getVersionId() !== versionId) return true
                  if (model.getValue() !== content) return true
                  const controller = G.__ideEditorController
                  if (controller !== null && controller !== undefined && controller.scope === 'file' && typeof controller.getModel === 'function') {
                    const currentModel = controller.getModel()
                    if (currentModel !== null && currentModel !== undefined && currentModel !== model) return true
                  }
                  return false
                } catch {
                  return true
                }
              }
              if (isStale()) return null
              const quickFixKind = monaco.languages.CodeActionKind !== undefined
                && monaco.languages.CodeActionKind.QuickFix !== undefined
                ? monaco.languages.CodeActionKind.QuickFix
                : 'quickfix'
              const kindOf = (kind) => {
                if (kind.startsWith('source.organizeImports')) {
                  return monaco.languages.CodeActionKind?.SourceOrganizeImports ?? kind
                }
                if (kind.startsWith('source.fixAll')) {
                  return monaco.languages.CodeActionKind?.SourceFixAll ?? kind
                }
                return quickFixKind
              }
              const actions = []
              const seen = new Set()
              const addAction = (title, kind, resourceEdits, isPreferred) => {
                const cleanTitle = typeof title === 'string' ? title.trim() : ''
                if (cleanTitle === '' || resourceEdits.length === 0 || actions.length >= 50) return
                const key = `${kind}\u0000${cleanTitle}`
                if (seen.has(key)) return
                seen.add(key)
                actions.push({ title: cleanTitle, kind, diagnostics: [], edit: { edits: resourceEdits }, isPreferred: isPreferred === true })
              }
              /* 1) Host 文本分析的快速修复（保持原有编辑器内文本编辑语义） */
              const assistList = Array.isArray(assistResult?.actions) ? assistResult.actions : []
              for (const item of assistList.slice(0, 20)) {
                const edits = Array.isArray(item?.edits) ? item.edits : []
                const resourceEdits = []
                for (const edit of edits) {
                  const startLine = Math.max(1, Math.trunc(Number(edit?.line) || 1))
                  const endLine = Math.max(startLine, Math.trunc(Number(edit?.endLineNumber) || startLine))
                  const lineEnd = edit?.insertAtLineEnd === true
                  resourceEdits.push({
                    resource,
                    textEdit: {
                      range: new monaco.Range(
                        startLine,
                        lineEnd ? snapshotLineLength(startLine) + 1 : Math.max(1, Math.trunc(Number(edit?.startColumn) || 1)),
                        endLine,
                        lineEnd ? snapshotLineLength(endLine) + 1 : Math.max(1, Math.trunc(Number(edit?.endColumn) || 1)),
                      ),
                      text: typeof edit?.text === 'string' ? edit.text : '',
                    },
                  })
                }
                addAction(item?.title, quickFixKind, resourceEdits, false)
              }
              /* 2) 标准 LSP 代码操作（只在当前文件内、编辑合法的动作才会回传） */
              const lspList = Array.isArray(lspResult?.actions) ? lspResult.actions : []
              for (const item of lspList.slice(0, 50)) {
                const edits = Array.isArray(item?.edits) ? item.edits : []
                const resourceEdits = []
                for (const edit of edits.slice(0, 200)) {
                  const startLine = Math.max(1, Math.trunc(Number(edit?.line) || 1))
                  const startColumn = Math.max(1, Math.trunc(Number(edit?.column) || 1))
                  const endLine = Math.max(startLine, Math.trunc(Number(edit?.endLine) || startLine))
                  const endColumn = Math.max(1, Math.trunc(Number(edit?.endColumn) || 1))
                  if (endLine < startLine || (endLine === startLine && endColumn < startColumn)) continue
                  resourceEdits.push({
                    resource,
                    textEdit: {
                      range: new monaco.Range(startLine, startColumn, endLine, endColumn),
                      text: typeof edit?.newText === 'string' ? edit.newText : '',
                    },
                  })
                }
                addAction(item?.title, kindOf(typeof item?.kind === 'string' ? item.kind : ''), resourceEdits, item?.isPreferred === true)
              }
              return actions.length === 0 ? null : { actions }
            },
          })
        }
      } catch {
        /* ignore */
      }
      /* 代码折叠：intelephense 的 foldingRangeProvider 同样收费。Host 按大括号与 <?php /
         <style> / <script> 块算区间；Monaco 会把我们给的区间与内置缩进折叠合并，
         所以即使这里返回空也不会破坏原有行为。 */
      try {
        if (typeof monaco.languages.registerFoldingRangeProvider === 'function') {
          track('registerFoldingRangeProvider')(language, {
            async provideFoldingRanges(model, context, token) {
              const info = pathOfModel(model)
              if (info === null) return null
              try {
                const result = await G.api('assist.folding', {
                  root: info.root,
                  path: info.path,
                  language,
                  content: model.getValue(),
                })
                if (token !== null && token !== undefined && token.isCancellationRequested === true) return null
                /* 不要在这里再截：Host 侧已按 MAX_FOLDING_RANGES(2000) 截过一次并回报 truncated。
                   这里再压到 500 会把 1500 个合法区间悄悄吞掉（700 个 if 只显示 500 个折叠点）。 */
                const list = Array.isArray(result?.ranges) ? result.ranges : []
                return list.map((item) => {
                  const start = Math.max(1, Math.trunc(Number(item?.start) || 1))
                  const end = Math.max(start + 1, Math.trunc(Number(item?.end) || start + 1))
                  return { start, end }
                })
              } catch {
                return null
              }
            },
          })
        }
      } catch {
        /* ignore */
      }
    }
    for (const language of IDE_EMBEDDED_LANGUAGES) {
      if (!IDE_DEFINITION_LANGUAGES.includes(language)) registerCompletionForLanguage(language)
    }
  } catch {
    /* ignore */
  }
}

/* Monaco 的 Range 用列号表示行内位置，插入到行尾需要知道该行长度 */
function ideLineLength(model, lineNumber) {
  try {
    const line = model.getLineContent(lineNumber)
    return typeof line === 'string' ? line.length : 0
  } catch {
    return 0
  }
}

/* ── 文档格式化（Host 侧 Prettier） ────────────────────────────────── */
/* Monaco 只在有 DocumentFormattingEditProvider 时才启用 editor.action.formatDocument
   （precondition 含 hasDocumentFormattingProvider），所以 ⇧⌥F 之前一直是死的。
   这里注册 provider 把请求转给 Host 的 format.document，Prettier 在 Node 里跑，
   不必往浏览器塞约 1.1MB 的 standalone 打包产物。
   同理，DocumentRangeFormattingEditProvider 是 editor.action.formatSelection 的前提，
   有选区时只格式化选区，没有选区才是整篇。 */
/* LSP 兜底：没有独立外部格式器的语言（C#/Ruby/Dart/SQL 等）也会注册 provider，
   由 Host 在 format-tool-missing / unsupported-language 时转给语言服务；
   整篇与选区都走同一条兜底，所以两张注册表取同一个并集。 */
const IDE_FORMAT_LANGUAGES = Array.from(new Set([...IDE_FORMAT_LANGUAGES_LIST, ...IDE_LSP_LANGUAGE_SET]))
const IDE_RANGE_FORMAT_LANGUAGES = IDE_FORMAT_LANGUAGES

/* Emmet 按 Tab 展开的语言。与 Host `host/emmet.js` 的 SYNTAX_OF_LANGUAGE 保持一致：
   这里多一门就多一次无效请求，少一门则该语言按 Tab 只会缩进。
   php 也在内：模板文件里只展开 HTML 区的缩写，`<style>` 内按 CSS 展开，
   光标落在 PHP 代码段时 Host 返回「无缩写」，交回原生 Tab 缩进。 */
const IDE_EMMET_LANGUAGES = IDE_EMMET_LANGUAGE_SET

/* 内嵌语言块：`.php` / `.html` 里 `<style>` 的内层走 CSS 语言服务、`<script>` 的内层走 JS。
   Monaco 的 php tokenizer 只做高亮内嵌，没有对应语言服务，所以补全与悬停原先
   一律交给 intelephense —— 在 <style> 里会给出 HTML 标签。这里按光标所在段分发。 */
const IDE_EMBEDDED_LANGUAGES = IDE_EMBEDDED_LANGUAGE_SET
/* 本地语法检查目前只覆盖 JS/TS（Host tsc/eslint）与 PHP（php -l）；其余语言按能力矩阵
   走外部 LSP 语义诊断和/或内嵌块诊断。三路可叠加（PHP 同时走全部三路）。 */
const IDE_LOCAL_LINT_LANGUAGES = new Set(['javascript', 'typescript', 'php'])
function ideLintCapabilities(language) {
  const local = IDE_LOCAL_LINT_LANGUAGES.has(language)
  const lsp = IDE_LSP_LANGUAGES.has(language)
  const embedded = IDE_EMBEDDED_LANGUAGES.has(language)
  return { local, lsp, embedded, any: local || lsp || embedded }
}

/* F2 重命名的黑名单：伪变量与语言关键字。
   这些词没有「可重命名的引用」—— intelephense 对 `$this` 只回光标自己那一处，
   对 `self` 会把结果指回类声明，对关键字回空；照改轻则改坏代码、重则写成语法错误。
   PHP 与 Python 的关键字并在一张表里：命中就是拒绝，多挡几个词的成本可以忽略。 */
const IDE_RENAME_RESERVED = new Set([
  '$this', '$GLOBALS',
  'self', 'parent', 'static',
  'true', 'false', 'null', 'True', 'False', 'None',
  'class', 'function', 'def', 'lambda', 'return', 'yield', 'await', 'async',
  'if', 'elif', 'else', 'elseif', 'endif', 'foreach', 'endforeach', 'for', 'endfor',
  'while', 'endwhile', 'switch', 'case', 'default', 'break', 'continue', 'pass',
  'try', 'except', 'finally', 'raise', 'throw', 'catch', 'new', 'clone',
  'echo', 'print', 'include', 'include_once', 'require', 'require_once',
  'namespace', 'use', 'import', 'from', 'public', 'private', 'protected', 'const', 'var', 'global',
  'abstract', 'interface', 'trait', 'extends', 'implements', 'instanceof',
  'match', 'fn', 'readonly', 'enum', 'as', 'with', 'in', 'is', 'del', 'assert',
  'and', 'or', 'not', 'xor', 'not_in',
])

/* Monaco 的 CompletionItemInsertTextRule.InsertAsSnippet，LSP 那边对应的字段是 insertTextFormat: 2 */
const IDE_SNIPPET_RULE = 4

const IDE_COMPLETION_SEQUENCES = new WeakMap()

function ideCompletionSequence(model) {
  if (model === null || (typeof model !== 'object' && typeof model !== 'function')) return 0
  const next = (IDE_COMPLETION_SEQUENCES.get(model) ?? 0) + 1
  IDE_COMPLETION_SEQUENCES.set(model, next)
  return next
}

function ideCompletionIsCurrent(model, sequence) {
  return sequence === IDE_COMPLETION_SEQUENCES.get(model)
}

function ideFormatRequestIsCurrent(model, version, token) {
  if (token !== null && token !== undefined && token.isCancellationRequested === true) return false
  if (model === null || model === undefined) return false
  try {
    if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return false
    if (typeof model.getVersionId === 'function' && model.getVersionId() !== version) return false
  } catch {
    return false
  }
  return true
}

/** 模型是否仍是当前编辑器/标签上的活动模型（跨 await 写回前必须复核）。 */
function ideModelStillActive(model, editor, version) {
  if (model === null || model === undefined) return false
  try {
    if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return false
    if (editor !== null && editor !== undefined && typeof editor.getModel === 'function' && editor.getModel() !== model) return false
    if (version !== undefined && typeof model.getVersionId === 'function' && model.getVersionId() !== version) return false
    const controller = G.__ideEditorController
    if (controller !== null && controller !== undefined && controller.scope === 'file' && typeof controller.getModel === 'function') {
      const activeModel = controller.getModel()
      if (activeModel !== null && activeModel !== undefined && activeModel !== model) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * TS 依赖预加载刷新已有 model：只刷新预加载自己缓存、且当前未作为标签打开的 model。
 * 已打开的标签可能带未保存草稿，磁盘内容不能覆盖它。
 */
function ideRefreshPreloadModel(existingModel, text, openModels, preloadModels) {
  try {
    if (existingModel === null || existingModel === undefined) return false
    if (openModels !== null && openModels !== undefined && typeof openModels.has === 'function' && openModels.has(existingModel)) return false
    if (preloadModels !== null && preloadModels !== undefined && typeof preloadModels.has === 'function' && !preloadModels.has(existingModel)) return false
    if (typeof existingModel.isDisposed === 'function' && existingModel.isDisposed() === true) return false
    if (existingModel.getValue() === text) return false
    existingModel.setValue(text)
    return true
  } catch {
    return false
  }
}

/**
 * TS/JS 依赖预加载：每个 await 之后都复核项目代次/来源模型有效性，
 * 项目切换或旧模型被回收后立即停手，不再创建、刷新或登记旧 root 的 Monaco model。
 */
async function idePreloadTsDependencies(options) {
  const { monaco, model, path, root, seen, preloadModels, getOpenModels, isCurrent } = options
  const stillCurrent = () => {
    try {
      return typeof isCurrent === 'function' ? isCurrent() === true : true
    } catch {
      return false
    }
  }
  if (!stillCurrent()) return
  const language = typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
  if (language !== 'typescript' && language !== 'javascript') return
  const version = typeof model.getVersionId === 'function' ? model.getVersionId() : 0
  const key = `${root}|${path}|${version}`
  if (seen.has(key) || seen.size > 200) return
  seen.add(key)
  let content = ''
  try {
    content = model.getValue()
  } catch {
    return
  }
  const specs = []
  for (const pattern of [/import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g, /require\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    let match = null
    while ((match = pattern.exec(content)) !== null) {
      if (typeof match[1] === 'string' && match[1].startsWith('.')) specs.push(match[1])
    }
  }
  const baseDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  const candidates = (spec) => {
    const raw = `${baseDir}${baseDir === '' ? '' : '/'}${spec}`
    const parts = []
    for (const part of raw.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    const base = parts.join('/')
    return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}.mjs`, `${base}.cjs`, `${base}.d.ts`, `${base}/index.ts`, `${base}/index.js`, `${base}/index.tsx`]
  }
  const importSpecs = [...new Set(specs)].slice(0, 30)
  const candidateGroups = importSpecs.map((spec) => candidates(spec))
  const allCandidates = [...new Set(candidateGroups.flat())]
  const existing = new Set()
  let probeOkay = false
  try {
    /* 先用一次批量 stat 筛掉不存在的候选：30 spec × 11 候选最多 330 次 fs.read 往返，
       fs.mtimes 每次最多 100 路径，大项目首次切标签收益显著；失败则退回逐个读，行为不变。 */
    for (let offset = 0; offset < allCandidates.length; offset += 100) {
      if (!stillCurrent()) return
      const universe = allCandidates.slice(offset, offset + 100)
      const result = await G.api('fs.mtimes', { root, paths: universe })
      if (!stillCurrent()) return
      for (const path of universe) if (result?.files?.[path]?.missing !== true) existing.add(path)
    }
    probeOkay = true
  } catch {
    /* 批量探测失败：退回逐个 fs.read，保持原有行为 */
  }
  for (let specIndex = 0; specIndex < importSpecs.length; specIndex += 1) {
    for (const rel of candidateGroups[specIndex]) {
      if (!stillCurrent()) return
      if (probeOkay && !existing.has(rel)) continue
      try {
        const doc = await G.api('fs.read', { root, path: rel })
        if (!stillCurrent()) return
        const uri = ideModelUri(monaco, root, rel)
        const text = String(doc.content ?? '')
        const existingModel = monaco.editor.getModel(uri)
        if (existingModel === null) {
          preloadModels.add(monaco.editor.createModel(text, ideResolveLanguage(monaco, doc.language), uri))
        } else {
          /* 依赖文件在磁盘上改过了：只刷新预加载缓存；已打开的标签可能带未保存草稿，不能覆盖 */
          ideRefreshPreloadModel(existingModel, text, getOpenModels(), preloadModels)
        }
        break
      } catch {
        /* 尝试下一个候选 */
      }
    }
  }
}

function ideRegisterFormattingInfrastructure(monaco) {
  try {
    if (monaco === null || monaco === undefined) return
    if (monaco.languages === null || monaco.languages === undefined) return
    if (typeof monaco.languages.registerDocumentFormattingEditProvider !== 'function') return
    /* 同 definition 组：按 window 释放上一代注册，热重载不叠加 */
    const slots = ideResetProviders(monaco, 'format')
    G.__ideFormatInfra = true
    const pathOfModel = ideProjectPathOfModel
    const toastError = (error) => {
      try {
        if (typeof G.refToast === 'function') G.refToast(G.errorText(error), 'err')
      } catch {
        /* ignore */
      }
    }
    for (const language of IDE_FORMAT_LANGUAGES) {
      try {
        slots.add(monaco.languages.registerDocumentFormattingEditProvider(language, {
          displayName: 'Prettier / LSP',
          async provideDocumentFormattingEdits(model, options, token) {
            const info = pathOfModel(model)
            if (info === null) return []
            const before = model.getValue()
            const version = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
            try {
              const result = await G.api('format.document', {
                root: info.root,
                path: info.path,
                content: before,
                tabSize: options?.tabSize,
                insertSpaces: options?.insertSpaces,
              })
              if (!ideFormatRequestIsCurrent(model, version, token)) return []
              const after = result !== null && result !== undefined && typeof result.content === 'string' ? result.content : null
              if (after === null || after === before) return []
              return [{ range: model.getFullModelRange(), text: after }]
            } catch (error) {
              /* 格式化失败（语法错误 / 不支持的类型）只提示，不改文档 */
              toastError(error)
              return []
            }
          },
        }))
      } catch {
        /* 单个语言注册失败不影响其它 */
      }
    }
    /* 选区格式化：Host 端返回的仍是整篇文本，但只有跨过选区的行会变，
       所以这里整篇替换也是安全的 —— 未选中的部分文字完全一致。
       不自己算 text 差分，避免客户端再实现一遍行/字符比对。 */
    for (const language of IDE_RANGE_FORMAT_LANGUAGES) {
      if (typeof monaco.languages.registerDocumentRangeFormattingEditProvider !== 'function') break
      try {
        slots.add(monaco.languages.registerDocumentRangeFormattingEditProvider(language, {
          displayName: 'Prettier / LSP (selection)',
          async provideDocumentRangeFormattingEdits(model, range, options, token) {
            const info = pathOfModel(model)
            if (info === null) return []
            const before = model.getValue()
            const version = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
            const startOffset = model.getOffsetAt(range.getStartPosition())
            const endOffset = model.getOffsetAt(range.getEndPosition())
            if (endOffset <= startOffset) return []
            try {
              const result = await G.api('format.range', { root: info.root, path: info.path, content: before, rangeStart: startOffset, rangeEnd: endOffset, tabSize: options?.tabSize, insertSpaces: options?.insertSpaces })
              if (!ideFormatRequestIsCurrent(model, version, token)) return []
              const after = result !== null && result !== undefined && typeof result.content === 'string' ? result.content : null
              if (after === null || after === before) return []
              return [{ range: model.getFullModelRange(), text: after }]
            } catch (error) {
              toastError(error)
              return []
            }
          },
        }))
      } catch {
        /* 单个语言注册失败不影响其它 */
      }
    }
    /* 冲突选择：Monaco 默认 FormattingConflicts 取列表第一个 provider；当前插件从未启用
       css/html/json 内置格式化（没调 cssDefaults/htmlDefaults），所以这里始终是唯一 provider，
       不需要改选择器（monaco.languages 也没暴露 FormattingConflicts）。 */
  } catch {
    /* ignore */
  }
}

/* ── HTML 标签：自动闭合 + 联动改名 ───────────────────────────────────
 *  Monaco 不带 autoClosingTags（bundle 里 0 次命中），标签数据来自 vscode-html-languageservice，
 *  只能由 Host 提供：`embedded.tagComplete` 给「刚敲完 > 该补什么」，
 *  `embedded.tagRanges` 给「开/闭标签名两段区间」。 */
function ideRegisterHtmlTagInfrastructure(monaco) {
  try {
    if (monaco === null || monaco === undefined) return
    if (monaco.languages === null || monaco.languages === undefined) return
    if (typeof monaco.languages.registerLinkedEditingRangeProvider !== 'function') return
    const slots = ideResetProviders(monaco, 'htmltags')
    G.__ideHtmlTagInfra = true
    const pathOfModel = ideProjectPathOfModel
    for (const language of IDE_EMBEDDED_LANGUAGES) {
      try {
        slots.add(monaco.languages.registerLinkedEditingRangeProvider(language, {
          async provideLinkedEditingRanges(model, position) {
            const info = pathOfModel(model)
            if (info === null) return null
            const content = model.getValue()
            const versionId = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
            let result = null
            try {
              result = await G.api('embedded.tagRanges', {
                root: info.root,
                path: info.path,
                language,
                content,
                offset: model.getOffsetAt(position),
              })
            } catch {
              return null
            }
            /* await 期间模型可能已变：旧偏移不能映射到新内容 */
            if (!ideModelStillActive(model, null, versionId) || model.getValue() !== content) return null
            const list = Array.isArray(result?.ranges) ? result.ranges : []
            /* 只有一处说明没有配对的闭标签，交给编辑器原样插入 */
            if (list.length < 2) return null
            const ranges = []
            for (const item of list) {
              const start = Number(item?.start)
              const end = Number(item?.end)
              if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) continue
              const from = model.getPositionAt(start)
              const to = model.getPositionAt(end)
              ranges.push(new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column))
            }
            if (ranges.length < 2) return null
            return { ranges, wordPattern: /[A-Za-z][A-Za-z0-9_\-:.]*$/ }
          },
        }))
      } catch {
        /* 单个语言注册失败不影响其它 */
      }
    }
    /* 自动闭合标签：Monaco 没有 autoClosingTags（bundle 里 0 次命中），
       用 on-type formatting 在「刚敲完 >」时补 `</div>`，语义与语言服务 doTagComplete 一致。
       `/` 也挂着：敲完 `</` 时 doTagComplete 会补出 `div>` 拼成 `</div>`（实测），
       不给 `/` 就得多打四个字符。PHP 的除法 `$a/$b`、正文字符串里的 `/`、自闭合 `/>`
       都被 doTagComplete 自己挡掉（返回 null），所以多挂一个字符不会误补。 */
    for (const language of IDE_EMBEDDED_LANGUAGES) {
      try {
        if (typeof monaco.languages.registerOnTypeFormattingEditProvider !== 'function') break
        slots.add(monaco.languages.registerOnTypeFormattingEditProvider(language, {
          autoFormatTriggerCharacters: ['>', '/'],
          async provideOnTypeFormattingEdits(model, position) {
            const info = pathOfModel(model)
            if (info === null) return []
            const content = model.getValue()
            const versionId = typeof model.getVersionId === 'function' ? model.getVersionId() : null
            let result = null
            try {
              result = await G.api('embedded.tagComplete', {
                root: info.root,
                path: info.path,
                language,
                content,
                offset: model.getOffsetAt(position),
              })
            } catch {
              return []
            }
            if (!ideModelStillActive(model, null, versionId) || model.getValue() !== content) return []
            const text = result !== null && result !== undefined && typeof result.text === 'string' ? result.text : null
            if (text === null || text === '') return []
            return [{ range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column), text }]
          },
        }))
      } catch {
        /* 单个语言注册失败不影响其它 */
      }
    }
  } catch {
    /* ignore */
  }
}

/* ── model / URI ────────────────────────────────────────────────────── */

  /**
   * tab → Monaco model URI：file:///<root>/<path>（root 为项目绝对路径）。
   * @param {object} monaco Monaco 命名空间
   * @param {string} root 项目绝对路径（例：/Users/me/project）
   * @param {string} path 项目内相对路径（例：src/a.ts）
   */
  function ideModelUri(monaco, root, path) {
    const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
    const normalizedRoot = (win ? String(root ?? '').replace(/\\/g, '/') : String(root ?? '')).replace(/\/+$/, '')
    const relativePath = (win ? String(path ?? '').replace(/\\/g, '/') : String(path ?? '')).replace(/^\/+/, '')
    const absolute = normalizedRoot === '' ? `/${relativePath}` : `${normalizedRoot}/${relativePath}`
    try {
      if (monaco.Uri !== undefined && monaco.Uri !== null && typeof monaco.Uri.file === 'function') {
        return monaco.Uri.file(absolute)
      }
      return monaco.Uri.parse(`file://${absolute.startsWith('/') ? '' : '/'}${absolute}`)
    } catch (error) {
      /* 极端路径（非法字符等）兜底：仍然给出唯一 file:// uri，避免整个编辑器不可用 */
      return monaco.Uri.parse(`file:///${relativePath}`)
    }
  }

  /** 只把 Monaco 已注册的 language id 交给 createModel（Host 的扩展名表里有 makefile/cmake 等 Monaco 没有的 id）。 */
  function ideResolveLanguage(monaco, language) {
    if (typeof language !== 'string' || language === '') return undefined
    try {
      const languages = typeof monaco.languages?.getLanguages === 'function' ? monaco.languages.getLanguages() : null
      if (Array.isArray(languages) && languages.length > 0 && !languages.some((item) => item.id === language)) return undefined
    } catch (error) {
      return language
    }
    return language
  }

  /** 取（或创建）tab 对应的 model。复用已存在的同名 model 前先对齐磁盘内容与语言，避免预加载的旧 model 被当成最新。 */
  function ideCreateModel(monaco, root, tab, content) {
    const uri = ideModelUri(monaco, root, tab.path)
    const language = ideResolveLanguage(monaco, tab.language)
    const existing = typeof monaco.editor.getModel === 'function' ? monaco.editor.getModel(uri) : null
    if (existing !== null && existing !== undefined) {
      try {
        if (typeof existing.getValue === 'function' && existing.getValue() !== content) existing.setValue(content)
        const currentLanguage = typeof existing.getLanguageId === 'function' ? existing.getLanguageId() : language
        if (currentLanguage !== language && typeof monaco.editor.setModelLanguage === 'function') monaco.editor.setModelLanguage(existing, language)
      } catch {
        /* 对齐失败不抛出：下方 openTabModel 以 model.getValue() 登记 lastPropContent，不让旧内容被当成新磁盘内容 */
      }
      return existing
    }
    const model = monaco.editor.createModel(content, language, uri)
    try {
      // 按语言给默认缩进（Go/Java 等 4 空格、Makefile 用 Tab），已有文件由 detectIndentation 自动跟随
      if (typeof G.indentForLanguage === 'function') model.updateOptions(G.indentForLanguage(language))
      /* 用户显式设了 Tab 宽度就压过语言默认：否则设置面板改了也只对下次新建的 model 生效 */
      const forcedTab = G.editorPrefs.read().tabSize
      if (forcedTab !== null) model.updateOptions({ tabSize: forcedTab, insertSpaces: true })
    } catch {
      /* ignore */
    }
    return model
  }

  /**
   * 打开标签时取 model 并把「最近一次同步的内容」登记为 model 的真实内容。
   * 复用预加载 model 时 ideCreateModel 已把内容/语言对齐；这里读回实际值，
   * 保证 lastPropContent 不会比 model 新（否则保存时会把旧 model 当成磁盘内容写回）。
   */
  function ideOpenTabModel(monaco, root, tab, content, models, lastPropContents) {
    const model = ideCreateModel(monaco, root, tab, content)
    models.set(tab.path, model)
    let actual = content
    try {
      if (typeof model.getValue === 'function') actual = model.getValue()
    } catch {
      /* 读不到实际内容时沿用打开内容 */
    }
    lastPropContents.set(tab.path, typeof actual === 'string' ? actual : content)
    return model
  }

  /**
   * 查找框可见时才打开 overview ruler（查找匹配标记），关闭时收起。
   * 常开 ruler 会在每次滚动时额外渲染诊断/查找标记，体感卡。
   */
  function ideInstallFindRuler(instance) {
    try {
      const dom = typeof instance.getDomNode === 'function' ? instance.getDomNode() : null
      if (dom === null || dom === undefined) return null
      let frame = 0
      const apply = () => {
        frame = 0
        let visible = false
        try {
          const widget = dom.querySelector('.find-widget')
          visible = widget !== null && widget !== undefined && widget.classList.contains('visible')
        } catch {
          visible = false
        }
        try {
          instance.updateOptions({ renderOverviewRuler: visible, overviewRulerLanes: visible ? 1 : 0 })
        } catch {
          /* ignore */
        }
      }
      const schedule = () => {
        if (frame !== 0) return
        frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(apply) : window.setTimeout(apply, 16)
      }
      const observer = typeof MutationObserver === 'function' ? new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === 'attributes' && record.target instanceof Element && record.target.classList.contains('find-widget')) {
            schedule()
            return
          }
          if (record.type === 'childList') {
            for (const node of record.addedNodes) {
              if (node instanceof Element && (node.classList.contains('find-widget') || node.querySelector('.find-widget') !== null)) {
                schedule()
                return
              }
            }
          }
        }
      }) : null
      observer?.observe(dom, { subtree: true, attributes: true, attributeFilter: ['class'], childList: true })
      return () => {
        try { observer?.disconnect() } catch { /* ignore */ }
        if (frame !== 0) {
          try {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
            else window.clearTimeout(frame)
          } catch { /* ignore */ }
          frame = 0
        }
      }
    } catch {
      return null
    }
  }

  /* 活着的编辑器实例：显示设置改完要立即套到已经打开的编辑器，不然得重开文件才生效 */
  const ideEditorInstances = new Set()

  /**
   * 写偏好并实时应用：编辑器走 updateOptions，Tab 宽度还要落到 model 上
   * （model 的缩进独立于编辑器实例，只改实例的话当前文件还是旧缩进）。
   */
  function ideApplyEditorPrefs(next) {
    const prefs = G.editorPrefs.write(next)
    const patch = G.editorPrefs.toOptions(prefs)
    for (const instance of ideEditorInstances) {
      try {
        instance.updateOptions(patch)
      } catch {
        /* 已销毁的实例留着也无害 */
      }
    }
    const monaco = ideReadyMonaco()
    if (monaco !== null && typeof monaco.editor?.getModels === 'function') {
      for (const model of monaco.editor.getModels()) {
        try {
          if (prefs.tabSize !== null) model.updateOptions({ tabSize: prefs.tabSize, insertSpaces: true })
          else if (typeof G.indentForLanguage === 'function' && typeof model.detectIndentation === 'function') {
            /* 自动模式：语言默认只是探测兜底，直接用 updateOptions 会撤销 Monaco 已按文件内容探测的缩进 */
            const defaults = G.indentForLanguage(typeof model.getLanguageId === 'function' ? model.getLanguageId() : '')
            model.detectIndentation(defaults.insertSpaces !== false, defaults.tabSize)
          }
        } catch {
          /* 语言未知时保持原缩进 */
        }
      }
    }
    return prefs
  }

  /** Monaco 编辑器选项：关闭 minimap / overview ruler，automaticLayout 跟随容器尺寸。 */
  function ideEditorOptions(theme) {
    return {
      theme: ideMonacoTheme(theme),
      automaticLayout: true,
      minimap: { enabled: false },
      /* 右侧 ruler 常开：查找匹配/诊断标记显示在滚动条旁 */
      renderOverviewRuler: true,
      overviewRulerLanes: 1,
      overviewRulerBorder: false,
      hideCursorInOverviewRuler: true,
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      /* 滚动相关的额外渲染关掉：sticky scroll / 常驻 overview ruler 已单独处理 */
      stickyScroll: { enabled: false },
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      autoIndent: 'full',
      autoClosingBrackets: 'languageDefined',
      autoClosingQuotes: 'languageDefined',
      autoSurround: 'languageDefined',
      detectIndentation: true,
      tabSize: 2,
      insertSpaces: true,
      /* 用户偏好放在最后覆盖上面三个默认值（字号/换行总会带，Tab 宽度只在显式设定时带） */
      ...G.editorPrefs.toOptions(G.editorPrefs.read()),
      renderWhitespace: 'selection',
      fixedOverflowWidgets: true,
      padding: { top: 8, bottom: 8 },
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
      mouseWheelZoom: false,
      contextmenu: true,
      /* 基础代码联想：显式打开自动补全与单词建议，避免依赖 Monaco 版本默认值 */
      quickSuggestions: { other: true, comments: false, strings: false },
      quickSuggestionsDelay: 80,
      suggestOnTriggerCharacters: true,
      wordBasedSuggestions: 'currentDocument',
      acceptSuggestionOnEnter: 'on',
      tabCompletion: 'on',
      /* 联动改名：光标停在 HTML 开标签名上改字，闭标签跟着变（provider 由 htmltags 组提供） */
      linkedEditing: true,
      /* 标签自动闭合走 on-type formatting，而 Monaco 的 OnTypeFormattingContribution
         第一步就是 `getOption(56)=formatOnType`，默认 false 时 provider 根本不会被调用 */
      formatOnType: true,
    }
  }

  /** 文本插入后的光标位置（lineColumn 语义与 Monaco 一致：lineNumber 从 1、column 从 1）。 */
  function ideAdvancePosition(position, text) {
    const lines = String(text ?? '').split('\n')
    if (lines.length <= 1) {
      return { lineNumber: position.lineNumber, column: position.column + (lines[0] ?? '').length }
    }
    return {
      lineNumber: position.lineNumber + lines.length - 1,
      column: (lines[lines.length - 1] ?? '').length + 1,
    }
  }

  /* ── 组件 ───────────────────────────────────────────────────────────── */

  /** 显式绑定 Cmd/Ctrl+Shift+L = 选中当前词在文件里的所有匹配项（VS Code/Cursor 习惯）。 */
  function ideBindSelectAllOccurrences(monacoInstance, editor) {
    try {
      /* addCommand 是底层键位绑定，比 addAction 更可靠（addAction 可能被同名内置 action 覆盖）。 */
      editor.addCommand(
        monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyMod.Shift | monacoInstance.KeyCode.KeyL,
        () => {
          try { editor.trigger('ide-select-occurrences', 'editor.action.selectHighlights', null) } catch { /* ignore */ }
        },
      )
    } catch {
      /* ignore */
    }
  }

  /** 把 model URI 还原成 {root, path}；不在当前项目里返回 null。 */
  function ideFormatTarget(model) {
    return ideProjectPathOfModel(model)
  }

  /** 直接调 Host 格式化并替换文本。
   *  不走 Monaco 的 `editor.action.format`：css/html/json 自带的内置 formatter 与我们的
   *  Prettier provider 分数相同时按「后注册者优先」，FormattingConflicts 又固定取 [0]，
   *  结果内置 formatter 会抢在 Prettier 前面。直接调 Host 保证用的是同一套 Prettier 配置。
   *  有选区时调 format.range（Host 只保留与选区相交的差异块），无选区调 format.document。 */
  async function ideFormatModel(model, selection, token, isCurrent, viewOwner) {
    const info = ideFormatTarget(model)
    if (info === null) {
      try {
        void G.api('dev.log', { message: `format-skip reason=outside-project uri=${String(model.uri?.toString?.() ?? '')} root=${String(G.projectRoot ?? '')}` }).catch(() => {})
      } catch {
        /* ignore */
      }
      return false
    }
    const before = model.getValue()
    const version = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
    const modelOptions = typeof model.getOptions === 'function' ? model.getOptions() : null
    const formatOptions = modelOptions === null
      ? {}
      : { tabSize: modelOptions.tabSize, insertSpaces: modelOptions.insertSpaces }
    const useRange = selection !== null && selection !== undefined && !selection.isEmpty()
    /* 留一条诊断：用户报「按了没反应」时，靠这条区分「快捷键没触发」和「触发了但没改动」 */
    try {
      void G.api('dev.log', { message: `format-start path=${info.path} mode=${useRange ? 'range' : 'document'} chars=${before.length}` }).catch(() => {})
    } catch {
      /* ignore */
    }
    let result = null
    try {
      if (useRange) {
        const startOffset = model.getOffsetAt(selection.getStartPosition())
        const endOffset = model.getOffsetAt(selection.getEndPosition())
        if (endOffset <= startOffset) return false
        result = await G.api('format.range', {
          root: info.root,
          path: info.path,
          content: before,
          rangeStart: startOffset,
          rangeEnd: endOffset,
          ...formatOptions,
        })
      } else {
        result = await G.api('format.document', { root: info.root, path: info.path, content: before, ...formatOptions })
      }
    } catch (error) {
      try {
        if (typeof G.refToast === 'function') G.refToast(G.errorText(error), 'err')
      } catch {
        /* ignore */
      }
      return false
    }
    if (!ideFormatRequestIsCurrent(model, version, token)) return false
    if (typeof isCurrent === 'function') {
      try {
        if (isCurrent() !== model) return false
      } catch {
        return false
      }
    }
    const after = result !== null && result !== undefined && typeof result.content === 'string' ? result.content : null
    if (after === null) return false
    if (after === before) {
      /* 结果是原文：要么本来就合规范，要么 Host 选错了 parser（例如整篇纯 HTML 的 .php）。
       * 以前这里静默 return，用户按 ⇧⌥F 完全没反馈，会以为是快捷键没生效。 */
      try {
        void G.api('dev.log', { message: `format-nochange path=${info.path} chars=${before.length}` }).catch(() => {})
      } catch {
        /* ignore */
      }
      try {
        if (typeof G.refToast === 'function') G.refToast(G.t('editor.formatNoChange'), 'info')
      } catch {
        /* ignore */
      }
      return false
    }
    /* 整篇替换会让光标跳到文末、滚动清零；撤销后也要能回到原位置，所以替换前后存一次 viewState。
       viewOwner 由调用方传入当前编辑器，不在这里直接摸 editorRef（单测会抽函数，闭包变量不存在）。 */
    const editor = viewOwner === undefined ? null : viewOwner
    const viewState = editor !== null && editor !== undefined && typeof editor.getModel === 'function'
      && editor.getModel() === model && typeof editor.saveViewState === 'function'
      ? editor.saveViewState()
      : null
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: after }], () => null)
    if (viewState !== null && viewState !== undefined) {
      try {
        editor.restoreViewState(viewState)
      } catch { /* ignore */ }
    }
    return true
  }

  /** 显式绑定 Shift+Alt+F = 格式化：有选区只格式化选区，没选区才整篇。 */
  function ideBindFormatDocument(monacoInstance, editor) {
    try {
      editor.addCommand(
        monacoInstance.KeyMod.Shift | monacoInstance.KeyMod.Alt | monacoInstance.KeyCode.KeyF,
        () => {
          const model = typeof editor.getModel === 'function' ? editor.getModel() : null
          if (model === null || model === undefined) return
          const selection = typeof editor.getSelection === 'function' ? editor.getSelection() : null
          void ideFormatModel(model, selection, undefined, () => editor.getModel(), editor).catch(() => {})
        },
      )
    } catch {
      /* ignore */
    }
  }

  /** 选区 → 行范围；结束列停在行首时最后一行并未选中，减掉。
   *  空选区返回 null。 */
  function ideLineHistoryRange(selection) {
    if (selection === null || selection === undefined) return null
    if (typeof selection.isEmpty === 'function' && selection.isEmpty() === true) return null
    const startLine = Number(selection.startLineNumber)
    const endLineNumber = Number(selection.endLineNumber)
    if (!Number.isInteger(startLine) || startLine < 1) return null
    if (!Number.isInteger(endLineNumber) || endLineNumber < startLine) return null
    const end = Number(selection.endColumn) === 1 && endLineNumber > startLine ? endLineNumber - 1 : endLineNumber
    return { start: startLine, end }
  }

  /** 右键菜单「查看选中行的 Git 历史」。
   *  这里必须用 addAction：addCommand 只绑键位、不进 Monaco 内置右键菜单；
   *  precondition 让它在没有选区时不出现在菜单里。 */
  function ideBindLineHistory(monacoInstance, editor) {
    try {
      editor.addAction({
        id: 'ide.lineHistory',
        label: G.t('history.menu'),
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 1.5,
        precondition: 'editorHasSelection',
        run: () => {
          const model = typeof editor.getModel === 'function' ? editor.getModel() : null
          if (model === null || model === undefined) return
          const target = ideFormatTarget(model)
          if (target === null) return
          const selection = typeof editor.getSelection === 'function' ? editor.getSelection() : null
          const range = ideLineHistoryRange(selection)
          if (range === null) return
          try {
            G.bus.emit('history:query', { path: target.path, start: range.start, end: range.end })
          } catch {
            /* ignore */
          }
        },
      })
    } catch {
      /* ignore */
    }
  }

  /** 逐行 blame 装饰：只保留有效行号，hover 展示短 hash、作者、日期与提交摘要。 */
  function ideBlameDecorations(monacoInstance, lines, maxLine) {
    const items = Array.isArray(lines) ? lines : []
    const decorations = []
    const escape = (value) => String(value ?? '').replace(/[\\`*_[\]<>]/g, '\\$&')
    for (const item of items) {
      if (item === null || item === undefined) continue
      const line = Number(item.line)
      if (!Number.isInteger(line) || line < 1 || (Number.isFinite(maxLine) && line > maxLine)) continue
      const short = String(item.short ?? '').slice(0, 8)
      const author = String(item.author ?? '')
      const date = String(item.date ?? '')
      const summary = String(item.summary ?? '')
      const first = [short, author, date].filter((part) => part !== '').map(escape).join(' · ')
      const value = summary === '' ? first : `${first}\n\n${escape(summary)}`
      decorations.push({
        range: new monacoInstance.Range(line, 1, line, 1),
        options: {
          after: { content: ` ${short} ${author}`, inlineClassName: 'ide-blame-inline' },
          hoverMessage: { value },
        },
      })
    }
    return decorations
  }

  /** 沿用 20-editor 的 refToast 提示，缺失时 fallback 到 G.toast / bus。 */
  function ideBlameNotice(message) {
    const text = typeof message === 'string' && message !== '' ? message : G.t('git.blameNone')
    if (typeof G.refToast === 'function') G.refToast(text, 'err')
    else if (typeof G.toast === 'function') G.toast(text, 'error')
    else if (typeof G.bus?.emit === 'function') G.bus.emit('ide:blame-error', { message: text })
  }

  /* 每个编辑器实例只保留当前模型的一组 blame 装饰；切换标签、编辑或销毁时清空。 */
  const IDE_BLAME_STATE = new WeakMap()

  function ideBlameClear(editor, state) {
    if (state === null || state === undefined || state.ids.length === 0) return
    const model = state.model
    try {
      if (model !== null && typeof model.deltaDecorations === 'function') model.deltaDecorations(state.ids, [])
      else if (typeof editor.deltaDecorations === 'function') editor.deltaDecorations(state.ids, [])
    } catch {
      /* ignore */
    }
  }

  /** 右键菜单「显示逐行 Git Blame」：再次触发清除，编辑或切换标签自动清除。 */
  function ideBindGitBlame(monacoInstance, editor) {
    const clear = () => {
      const state = IDE_BLAME_STATE.get(editor) ?? null
      if (state === null) return
      ideBlameClear(editor, state)
      IDE_BLAME_STATE.delete(editor)
    }
    try {
      editor.addAction({
        id: 'ide.gitBlame',
        label: G.t('git.blameShow'),
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 1.6,
        run: async () => {
          const model = typeof editor.getModel === 'function' ? editor.getModel() : null
          if (model === null || model === undefined) return
          const info = ideFormatTarget(model)
          if (info === null) return
          const current = IDE_BLAME_STATE.get(editor) ?? null
          if (current !== null && current.model === model && current.path === info.path) {
            clear()
            return
          }
          clear()
          const pending = { model, path: info.path, ids: [] }
          IDE_BLAME_STATE.set(editor, pending)
          let result
          try {
            result = await G.api('git.blame', { root: info.root, path: info.path })
          } catch (error) {
            if (IDE_BLAME_STATE.get(editor) === pending) IDE_BLAME_STATE.delete(editor)
            ideBlameNotice(G.t('git.blameError', { error: G.errorText(error) }))
            return
          }
          if (IDE_BLAME_STATE.get(editor) !== pending || editor.getModel() !== model) return
          const error = typeof result?.error === 'string' ? result.error : ''
          const lines = Array.isArray(result?.lines) ? result.lines : []
          const maxLine = typeof model.getLineCount === 'function' ? model.getLineCount() : Number.POSITIVE_INFINITY
          const decorations = error === '' ? ideBlameDecorations(monacoInstance, lines, maxLine) : []
          if (error !== '' || decorations.length === 0) {
            IDE_BLAME_STATE.delete(editor)
            ideBlameNotice(error !== '' ? G.t('git.blameError', { error }) : G.t('git.blameNone'))
            return
          }
          let ids = []
          try {
            ids = editor.deltaDecorations([], decorations)
          } catch {
            IDE_BLAME_STATE.delete(editor)
            return
          }
          IDE_BLAME_STATE.set(editor, { model, path: info.path, ids })
        },
      })
    } catch {
      /* ignore */
    }
    try {
      editor.onDidChangeModel(clear)
      editor.onDidChangeModelContent(clear)
      editor.onDidDispose(clear)
    } catch {
      /* ignore */
    }
  }

  /** Emmet：把 expanded 的换行缩进对齐到当前行。
   *  emmet 用 tab 表达层级，编辑器可能用空格；baseIndent 是光标所在行的前导空白，
   *  第一行直接接在缩写原位（不重复缩进），后续每行补 baseIndent。 */
  function ideIndentEmmet(expanded, baseIndent, indentUnit) {
    if (typeof expanded !== 'string' || expanded === '') return ''
    const lines = expanded.split('\n')
    const unit = typeof indentUnit === 'string' && indentUnit !== '' ? indentUnit : '\t'
    const convert = (line) => {
      let depth = 0
      while (line[depth] === '\t') depth += 1
      return unit.repeat(depth) + line.slice(depth)
    }
    const out = [convert(lines[0])]
    for (let index = 1; index < lines.length; index += 1) {
      const line = convert(lines[index])
      out.push(line === '' ? '' : baseIndent + line)
    }
    return out.join('\n')
  }

  /** 取光标所在行的前导空白（到光标为止）。 */
  function ideLineIndentAt(model, offset) {
    const total = model.getValueLength ? model.getValueLength() : model.getValue().length
    const safe = Math.max(0, Math.min(offset, total))
    const startOffset = model.getPositionAt(safe)
    const line = model.getLineContent(startOffset.lineNumber)
    const upto = line.slice(0, Math.max(0, startOffset.column - 1))
    const match = /^[ \t]*/.exec(upto)
    return match === null ? '' : match[0]
  }

  /** 比较 Monaco 选区快照：只比较实际存在的字段，兼容测试里的最小 fake。 */
  function ideSameSelection(left, right) {
    if (left === right) return true
    if (left === null || left === undefined || right === null || right === undefined) return false
    const emptyLeft = typeof left.isEmpty === 'function' ? left.isEmpty() : undefined
    const emptyRight = typeof right.isEmpty === 'function' ? right.isEmpty() : undefined
    if (emptyLeft !== emptyRight) return false
    for (const field of [
      'startLineNumber', 'startColumn', 'endLineNumber', 'endColumn',
      'positionLineNumber', 'positionColumn', 'selectionStartLineNumber', 'selectionStartColumn',
      'selectionEndLineNumber', 'selectionEndColumn',
    ]) {
      if (left[field] === undefined && right[field] === undefined) continue
      if (left[field] !== right[field]) return false
    }
    return true
  }

  /**
   * Emmet 展开尝试：返回 'expanded' | 'no-abbreviation' | 'stale'。
   * 请求跨过 await，返回后必须确认编辑器实例、模型版本/内容、光标与选区都没变；
   * 过期响应直接丢弃，调用方不能再把原生 Tab 补到已经变化的编辑状态上。
   */
  async function ideEmmetAttempt(monacoInstance, editor, model) {
    const position = editor.getPosition ? editor.getPosition() : null
    if (position === null || position === undefined) return 'no-abbreviation'
    const offset = model.getOffsetAt(position)
    const content = model.getValue()
    const versionId = typeof model.getVersionId === 'function' ? model.getVersionId() : null
    const selection = typeof editor.getSelection === 'function' ? editor.getSelection() : null
    const stillCurrent = () => {
      try {
        if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return false
        if (typeof editor.getModel === 'function' && editor.getModel() !== model) return false
        if (typeof model.getVersionId === 'function' && model.getVersionId() !== versionId) return false
        if (model.getValue() !== content) return false
        const currentPosition = typeof editor.getPosition === 'function' ? editor.getPosition() : null
        if (currentPosition === null || currentPosition === undefined) return false
        if (currentPosition.lineNumber !== position.lineNumber || currentPosition.column !== position.column) return false
        if (model.getOffsetAt(currentPosition) !== offset) return false
        const currentSelection = typeof editor.getSelection === 'function' ? editor.getSelection() : null
        if (!ideSameSelection(selection, currentSelection)) return false
        const controller = G.__ideEditorController
        if (controller !== null && controller !== undefined && controller.scope === 'file' && typeof controller.getModel === 'function') {
          const activeModel = controller.getModel()
          if (activeModel !== null && activeModel !== undefined && activeModel !== model) return false
        }
        return true
      } catch {
        return false
      }
    }
    let result = null
    try {
      result = await G.api('emmet.expand', {
        language: model.getLanguageId ? model.getLanguageId() : '',
        content,
        offset,
      })
    } catch {
      return stillCurrent() ? 'no-abbreviation' : 'stale'
    }
    if (!stillCurrent()) return 'stale'
    const expanded = result !== null && result !== undefined && typeof result.content === 'string' ? result.content : null
    if (expanded === null) return 'no-abbreviation'
    const start = Number(result.start)
    const end = Number(result.end)
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > content.length) return 'no-abbreviation'
    const options = editor.getOptions ? editor.getOptions() : null
    const insertSpaces = (() => {
      try {
        return Boolean(options?.get?.(monacoInstance.editor.EditorOption.insertSpaces))
      } catch {
        return true
      }
    })()
    const tabSize = (() => {
      try {
        const size = Number(options?.get?.(monacoInstance.editor.EditorOption.tabSize))
        return Number.isFinite(size) && size > 0 ? size : 2
      } catch {
        return 2
      }
    })()
    const indentUnit = insertSpaces ? ' '.repeat(tabSize) : '\t'
    const baseIndent = ideLineIndentAt(model, start)
    const text = ideIndentEmmet(expanded, baseIndent, indentUnit)
    const range = monacoInstance.Range.fromPositions(
      model.getPositionAt(start),
      model.getPositionAt(end),
    )
    model.pushEditOperations([], [{ range, text }], () => null)
    const caret = model.getPositionAt(start + text.length)
    if (typeof editor.setPosition === 'function') editor.setPosition(caret)
    return 'expanded'
  }

  /** Emmet 展开：光标前有可识别缩写就替换掉，返回 true；否则 false（调用方回退 Tab）。 */
  async function ideExpandEmmet(monacoInstance, editor, model) {
    return (await ideEmmetAttempt(monacoInstance, editor, model)) === 'expanded'
  }

  /** 绑定 Tab：html/css 等语言里，光标前有 Emmet 缩写就展开，否则交回原生 Tab 缩进。
   *  两个必须绕开的坑：
   *  1. `addCommand` 的 keybinding 权重是 1000，而补全接受（acceptSelectedSuggestion）
   *     只有 190 —— 不加 when 条件的话，补全列表开着时按 Tab 会被我们吃掉。
   *     所以挂 `!suggestWidgetVisible`。
   *  2. Monaco 核心 `tab` 命令权重更低，被我们盖住，所以「没有缩写」时必须
   *     自己 `trigger('tab')` 转回去，否则整门语言的缩进都会坏掉。 */
  function ideBindEmmet(monacoInstance, editor) {
    try {
      editor.addCommand(monacoInstance.KeyCode.Tab, () => {
        const model = typeof editor.getModel === 'function' ? editor.getModel() : null
        if (model === null || model === undefined) return
        const language = model.getLanguageId ? model.getLanguageId() : ''
        if (!IDE_EMMET_LANGUAGES.has(language)) {
          editor.trigger('ide-emmet', 'tab', null)
          return
        }
        const selection = typeof editor.getSelection === 'function' ? editor.getSelection() : null
        if (selection !== null && selection !== undefined && !selection.isEmpty()) {
          editor.trigger('ide-emmet', 'tab', null)
          return
        }
        void ideEmmetAttempt(monacoInstance, editor, model).then((status) => {
          if (status === 'no-abbreviation') editor.trigger('ide-emmet', 'tab', null)
        }).catch(() => {
          /* 过期/异常路径不把 Tab 落到未知状态 */
        })
      }, '!suggestWidgetVisible')
    } catch {
      /* ignore */
    }
  }

  /* ── 重命名符号 / Emmet 包裹 / ESLint 修复：三条键盘入口 ─────────────
   *  三者都需要一个输入框或确认步骤，而 G.Modal 是本文件里也能渲染的普通组件
   *  （用 G.portal 挂到 #ide-portal-root），所以交互状态留在编辑组件里，
   *  不绕 G.bus 回到 App，少一层往返。 */
  function ideBindEditorExtras(monacoInstance, editor, extrasRef) {
    try {
      /* F2：PHP / Python 自己算（免费档没有 textDocument/rename）；JS/TS 交回 Monaco 内置 tsMode */
      editor.addCommand(monacoInstance.KeyCode.F2, () => {
        const model = typeof editor.getModel === 'function' ? editor.getModel() : null
        if (model === null || model === undefined) return
        const language = model.getLanguageId ? model.getLanguageId() : ''
        if (!IDE_LSP_LANGUAGES.has(language)) {
          try { editor.trigger('ide-rename', 'editor.action.rename', null) } catch { /* ignore */ }
          return
        }
        const position = typeof editor.getPosition === 'function' ? editor.getPosition() : null
        if (position === null || position === undefined) return
        const word = ideWordAtPosition(model, position)
        if (word === '') {
          G.refToast(G.t('problems.renameNone'), 'err')
          return
        }
        /* 伪变量 / 语言关键字不能重命名。intelephense 对 `$this` 只回自己那一处、
           对 `self` 干脆回成类声明的位置 —— 照改会把代码改坏，先在这里挡掉。 */
        if (IDE_RENAME_RESERVED.has(word)) {
          G.refToast(G.t('problems.renameReserved', { word }), 'err')
          return
        }
        extrasRef.current?.rename?.({ language, position, word })
      })

      /* Emmet 包裹：只对有选区的 markup 类语言有意义 */
      const wrapKey = monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyMod.Alt | monacoInstance.KeyCode.KeyG
      editor.addCommand(wrapKey, () => {
        const model = typeof editor.getModel === 'function' ? editor.getModel() : null
        if (model === null || model === undefined) return
        const language = model.getLanguageId ? model.getLanguageId() : ''
        if (!IDE_EMMET_LANGUAGES.has(language)) {
          G.refToast(G.t('emmet.unsupported', { language: language === '' ? G.t('emmet.unknownLanguage') : language }), 'err')
          return
        }
        const selection = typeof editor.getSelection === 'function' ? editor.getSelection() : null
        if (selection === null || selection === undefined || selection.isEmpty()) {
          G.refToast(G.t('emmet.selectFirst'), 'err')
          return
        }
        extrasRef.current?.wrap?.({
          language,
          start: model.getOffsetAt(selection.getStartPosition()),
          end: model.getOffsetAt(selection.getEndPosition()),
        })
      })

      /* ESLint 自动修复（--fix）：修复文本回来后整篇替换，保留撤销栈 */
      const fixKey = monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyMod.Alt | monacoInstance.KeyCode.Period
      editor.addCommand(fixKey, () => {
        const model = typeof editor.getModel === 'function' ? editor.getModel() : null
        if (model === null || model === undefined) return
        const language = model.getLanguageId ? model.getLanguageId() : ''
        /* 只放 javascript：host/lint.js 的 fix 走 ESLint，扩展名只认 js/jsx/mjs/cjs。
           TS/TSX 交给 tsc 诊断（tsc 没有 --fix），放进来只会拿到 unsupported-language 报错。 */
        if (language !== 'javascript') {
          G.refToast(G.t('problems.fixNone'), 'err')
          return
        }
        extrasRef.current?.fix?.({ language })
      })
      /* 问题面板的「修复」按钮走 editor:command('ide.eslintFix')，注册成 action 才能被 trigger */
      try {
        if (typeof editor.addAction === 'function') {
          editor.addAction({
            id: 'ide.eslintFix',
            label: G.t('editorKeys.eslintFix'),
            run: () => {
              const model = typeof editor.getModel === 'function' ? editor.getModel() : null
              if (model === null || model === undefined) return
              const language = model.getLanguageId ? model.getLanguageId() : ''
              if (language !== 'javascript') {
                G.refToast(G.t('problems.fixNone'), 'err')
                return
              }
              extrasRef.current?.fix?.({ language })
            },
          })
        }
      } catch {
        /* ignore */
      }
    } catch {
      /* ignore */
    }
  }

  /** 光标处的整词（getWordAtPosition 在词内、词边界都给完整词；没有则空串）。 */
  function ideWordAtPosition(model, position) {
    try {
      const found = typeof model.getWordAtPosition === 'function' ? model.getWordAtPosition(position) : null
      return found !== null && found !== undefined && typeof found.word === 'string' ? found.word : ''
    } catch {
      return ''
    }
  }

  /**
   * 新名字是否可接受：返回错误文案，空串表示可以改。
   * 关键字当新名字会立成语法错误，所以连「裸名」一起查。
   * `$` 由替换时按原区间决定加不加（变量声明处补 `$`、`$this->value` 处不补），
   * 所以这里对 `$` 宽容：输 `amount` 和 `$amount` 都行，光标在哪个位置结果都一样。
   */
  function ideRenameIssue(word, nextName) {
    const raw = String(nextName ?? '').trim()
    if (raw === '') return G.t('problems.renameEmpty')
    const bare = raw.replace(/^\$/, '')
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bare)) return G.t('problems.renameInvalidChars')
    if (IDE_RENAME_RESERVED.has(bare) || IDE_RENAME_RESERVED.has(raw)) {
      return G.t('problems.renameReservedName', { word: bare })
    }
    void word
    return ''
  }

  /**
   * ESLint 修复结果 → toast 文案。
   * Host 已经算出了 `remaining`（修完后仍报错的条数），丢掉它会让「只修了一半」看起来像全好了。
   * 全部修完时仍用短文案，不拿「还剩 0 处」打扰人。
   */
  function ideFixToast(result) {
    const remaining = Number(result?.remaining)
    if (Number.isFinite(remaining) && remaining > 0) {
      return { text: G.t('problems.fixDonePartial', { remaining }), kind: 'ok' }
    }
    return { text: G.t('problems.fixDone'), kind: 'ok' }
  }

  /** 重命名结果 → toast 文案（跨文件时说明涉及几个文件，否则用户不知道改了别处）。 */
  function ideRenameToast(count, files) {
    const touched = Number(files) || 0
    if (touched > 1) return { text: G.t('problems.renameDoneFiles', { count, files: touched }), kind: 'ok' }
    return { text: G.t('problems.renameDone', { count }), kind: 'ok' }
  }

  /**
   * 计算某文件里每一处引用的替换区间（优先用 LSP 的 endLine/endColumn，缺失时按标识符字符兜底）。
   * LSP 的 endColumn 是 1 起、**不含**的终点，所以取内容时终点要减 1。
   */
  function ideRenameEdits(content, matches, word) {
    const lines = content.split('\n')
    const edits = []
    for (const match of matches ?? []) {
      const line = Math.max(1, Math.trunc(Number(match?.line) || 1))
      const column = Math.max(1, Math.trunc(Number(match?.column) || 1))
      const source = lines[line - 1]
      if (typeof source !== 'string') continue
      let endColumn = Number(match?.endColumn)
      if (!Number.isFinite(endColumn) || endColumn <= column) {
        let cursor = column - 1
        while (cursor < source.length && /[A-Za-z0-9_\\$\u00a0-\uffff]/.test(source[cursor])) cursor += 1
        endColumn = cursor > column - 1 ? cursor + 1 : column + Math.max(1, word.length)
      }
      const text = source.slice(column - 1, Math.max(column, endColumn) - 1)
      /* 只有真的命中旧词才改，避免把注释里的同名列错位替换。
         比较时把两边的 `$` 剥掉：同一个 PHP 属性，intelephense 声明处返回 `$value`、
         `$this->value` 处只返回 `value`，不剥就只改到声明那一处。 */
      if (word !== '' && text.replace(/^\$/, '') !== word.replace(/^\$/, '')) continue
      edits.push({ line, column, endColumn: Math.max(column, endColumn) })
    }
    return edits
  }

  /** 对单个文件应用替换（按行从后往前，避免列位移）。返回 {content, count}。 */
  function ideApplyRenames(content, edits, nextName) {
    const lines = content.split('\n')
    const ordered = edits.slice().sort((a, b) => (b.line - a.line) || (b.column - a.column))
    for (const edit of ordered) {
      const source = lines[edit.line - 1]
      if (typeof source !== 'string') continue
      /* PHP 变量的 `$` 跟着引用本身的写法走：声明处是 `$value`、访问处是 `$this->value`
         （区间不含 `$`）。只按原区间是否含 `$` 决定加不加 sigil，两种写法都落到正确结果；
         反之照搬用户输入会把 `$this->value` 改成 `$this->$bar`（可变属性，语义错了）。 */
      const original = source.slice(edit.column - 1, edit.endColumn - 1)
      const bare = nextName.replace(/^\$/, '')
      const insert = original.startsWith('$') ? `$${bare}` : bare
      lines[edit.line - 1] = source.slice(0, edit.column - 1) + insert + source.slice(edit.endColumn - 1)
    }
    return { content: lines.join('\n'), count: edits.length }
  }

  /**
   * 精确应用标准 LSP WorkspaceEdit（1-based 行列 → 字符偏移）。与旧词替换不同，
   * 多文件重命名时服务端已经算好每个编辑的 newText（含/不含 `$` 等上下文），
   * 客户端只按原位置落字，不再自己拼标识符。越界/重叠的编辑整批拒绝，避免半套改名。
   */
  function ideApplyWorkspaceEdits(content, edits) {
    if (!Array.isArray(edits) || edits.length === 0) return { content, count: 0 }
    const text = String(content ?? '')
    const starts = [0]
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) starts.push(i + 1)
    }
    const offsetAt = (line, column) => {
      if (!Number.isInteger(line) || line < 1 || line > starts.length) return -1
      if (!Number.isInteger(column) || column < 1) return -1
      const lineStart = starts[line - 1]
      let lineEnd = text.length
      if (line < starts.length) {
        lineEnd = starts[line] - 1
        if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1
      }
      return lineStart + Math.min(column - 1, lineEnd - lineStart)
    }
    const ranges = []
    for (const edit of edits) {
      if (edit === null || typeof edit !== 'object' || typeof edit.newText !== 'string') {
        throw new Error(G.t('editor.invalidEdit'))
      }
      const line = Number(edit.line)
      const column = Number(edit.column)
      const endLine = Number(edit.endLine)
      const endColumn = Number(edit.endColumn)
      if (![line, column, endLine, endColumn].every(Number.isInteger)) {
        throw new Error(G.t('editor.invalidEditRange'))
      }
      const start = offsetAt(line, column)
      const end = offsetAt(endLine, endColumn)
      if (start < 0 || end < 0 || end < start) throw new Error(G.t('editor.outOfRangeEdit'))
      ranges.push({ start, end, newText: edit.newText })
    }
    ranges.sort((a, b) => a.start - b.start || a.end - b.end)
    for (let i = 1; i < ranges.length; i += 1) {
      if (ranges[i].start < ranges[i - 1].end) throw new Error(G.t('editor.overlappingEdit'))
    }
    let output = text
    for (let i = ranges.length - 1; i >= 0; i -= 1) {
      const item = ranges[i]
      output = output.slice(0, item.start) + item.newText + output.slice(item.end)
    }
    return { content: output, count: ranges.length }
  }

  /**
   * 把重命名结果写入已打开的 model，并像用户输入一样让 App 标脏/登记缓冲。
   * 只有活动 model 的 pushEditOperations 会触发编辑器 onDidChangeModelContent；
   * 非活动已打开 model 若不通知，关闭标签时会静默丢掉这次改名。
   */
  function ideApplyRenameEditsToModel(item, hooks) {
    const model = item?.openModel
    if (model === null || model === undefined) return
    const options = hooks ?? {}
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: item.applied.content }], () => null)
    if (model === (options.activeModel ?? null)) return
    if (typeof options.onLazyChange === 'function') {
      options.onLazyChange(item.path, () => {
        let value = item.applied.content
        try {
          if (!(typeof model.isDisposed === 'function' && model.isDisposed() === true) && typeof model.getValue === 'function') value = model.getValue()
        } catch {
          /* 读不到实际内容时退回已应用内容 */
        }
        if (options.lastPropContent instanceof Map) options.lastPropContent.set(item.path, value)
        return value
      })
      return
    }
    if (typeof options.onChange === 'function') {
      if (options.lastPropContent instanceof Map) options.lastPropContent.set(item.path, item.applied.content)
      options.onChange(item.path, item.applied.content)
    }
  }

  /** 写未打开文件；任一失败或 checkOpen 抛出时，按写入后的 revision 回滚已落盘内容。
      回滚写不带活性守卫：切工作区后仍须把旧根已落盘的部分改回原文。 */
  async function ideWriteRenameFiles(planned, checkOpen, write, rollbackWrite = write) {
    const written = []
    let failure = null
    try {
      for (const item of planned) {
        if (item.openModel !== null && item.openModel !== undefined) continue
        const saved = await write(item.path, item.applied.content, item.revision)
        written.push({ item, revision: typeof saved?.revision === 'string' ? saved.revision : '' })
      }
      checkOpen()
    } catch (error) {
      failure = error
    }
    if (failure === null) return
    let rollbackFailed = false
    for (const entry of written.reverse()) {
      try {
        await rollbackWrite(entry.item.path, entry.item.original, entry.revision !== '' ? entry.revision : undefined)
      } catch {
        rollbackFailed = true
      }
    }
    if (rollbackFailed) {
      const detail = failure instanceof Error ? failure.message : String(failure)
      throw new Error(`${G.t('problems.renameRollback')}: ${detail}`)
    }
    throw failure
  }

  function IdeEditorPaneComponent(props) {
    const tabs = useMemo(() => (Array.isArray(props.tabs) ? props.tabs : []), [props.tabs])
    const activePath = typeof props.activePath === 'string' ? props.activePath : null
    const root = typeof props.root === 'string' ? props.root : ''
    const theme = ideMonacoTheme(props.theme)
    const palette = props.palette !== null && props.palette !== undefined && typeof props.palette === 'object' ? props.palette : null
    const paletteKey = palette === null
      ? ''
      : [palette.bg, palette.text, palette.textDim, palette.layer, palette.layer2, palette.accent, palette.isDark].join('|')

    const activeTab = useMemo(() => {
      if (activePath === null) return null
      return tabs.find((tab) => tab !== null && typeof tab === 'object' && tab.path === activePath) ?? null
    }, [tabs, activePath])
    const activeIsDiff = activeTab !== null && activeTab.kind === 'diff'
    const activeDiffKey = activeIsDiff ? String(activeTab.diffKey ?? '') : ''
    /* 二进制资源：按扩展名决定是图片、PDF 还是「无法编辑」空状态。
       fs.read 对这类文件只回 binary 标记，正文交给 /ide-code/asset/project 流式读取。 */
    /* 图片/PDF 预览只给真正的二进制文件；文本 SVG 是可编辑源码（fs.read 只按 NUL 判 binary），
       不能因扩展名被图片预览层盖住 */
    const previewKind = activeTab === null || activeIsDiff || activeTab.binary !== true ? null : G.previewKindOf(activeTab.path)
    const previewUrl = previewKind === null ? null : G.projectAssetUrl(root, activeTab.path, activeTab.revision)
    const markdownActive = activeTab !== null && !activeIsDiff && activeTab.binary !== true && G.markdown.isMarkdownPath(activeTab.path)
    const editableActiveTab =
      activeTab !== null && activeTab.kind !== 'diff' && activeTab.binary !== true && activeTab.tooLarge !== true && activeTab.notUtf8 !== true ? activeTab : null

    const rootRef = useRef(null) /* 外层容器（键盘保存监听挂这里） */
    const hostRef = useRef(null) /* Monaco 挂载点 */
    const textareaRef = useRef(null) /* 降级 textarea */
    const editorRef = useRef(null)
    const diffHostRef = useRef(null)
    const diffEditorRef = useRef(null)
    const diffModelsRef = useRef([])
    const diffSignatureRef = useRef(null)
    const diffAnchorsRef = useRef([])
    const diffZoneIdsRef = useRef([])
    const monacoRef = useRef(null)
    const modelsRef = useRef(new Map()) /* path -> ITextModel */
    const viewStatesRef = useRef(new Map()) /* path -> editor view state（滚动/光标） */
    const lastPropContentRef = useRef(new Map()) /* path -> 最近一次同步过的 props content */
    const modelsRootRef = useRef(root) /* model 所属项目根：root 变了必须重建 */
    const tsPreloadRef = useRef(null) /* 后台预加载 import 依赖（JS/TS） */
    /* 预加载出来、但没有对应标签的依赖 model：只在编辑器卸载时统一回收，否则每开一个文件都留一份 */
    const tsPreloadModelsRef = useRef(new Set())
    /* 预加载按项目代次隔离：切 root / 销毁编辑器后，旧的在途请求不得继续写缓存或创建 model */
    const tsPreloadSeenRef = useRef(new Set())
    const tsPreloadGenerationRef = useRef(0)
    const modelPathRef = useRef(null) /* 当前挂在 editor 上的 tab path */
    const suppressChangeRef = useRef(false) /* 程序化 setValue 时抑制 onChange 回环 */
    const propsRef = useRef(props)
    const activePathRef = useRef(activePath)
    const statusRef = useRef('loading')
    const pendingRevealRef = useRef(null)
    /* 打开未加载的文件时，editor 可能还没挂载/模型还没切换；先记住目标位置，
       等编辑器就绪或切到目标文件后再落光标，避免只跳文件、位置不准。 */
    const applyPendingReveal = useCallback((editor) => {
      const pending = pendingRevealRef.current
      if (pending === null || pending === undefined) return false
      if (editor === null || editor === undefined) return false
      /* 待处理跳转带项目根：切工作区后同名路径不能落旧行列。 */
      if (pending.root !== undefined && pending.root !== modelsRootRef.current) {
        pendingRevealRef.current = null
        return false
      }
      if (modelPathRef.current !== pending.path) return false
      pendingRevealRef.current = null
      try {
        editor.setPosition({ lineNumber: pending.line, column: pending.column })
        editor.revealLineInCenter(pending.line)
        if (pending.focus !== false) editor.focus()
      } catch {
        /* ignore */
      }
      return true
    }, [])

    /** idle → loading → ready / error */
    const [status, setStatus] = useState('loading')
    const [monacoError, setMonacoError] = useState('')
    const [attempt, setAttempt] = useState(0)
    /* 重命名 / Emmet 包裹的输入弹窗；三者都由 ideBindEditorExtras 的键盘入口触发 */
    const [extraDialog, setExtraDialog] = useState(null)
    const [extraPending, setExtraPending] = useState(false)
    const [extraError, setExtraError] = useState('')
    /* 图片预览：加载完成后的原始尺寸与「1:1 查看」开关；PDF 不需要。 */
    const [imageMeta, setImageMeta] = useState(null)
    const [imageZoom, setImageZoom] = useState(false)
    /* Markdown 预览：只覆盖显示层，源码与 Monaco 模型保持原样，切回源码不丢编辑状态。 */
    const [markdownPreview, setMarkdownPreview] = useState(false)
    const markdownPreviewEnabled = markdownActive && markdownPreview
    /* 主编辑器在 diff / Markdown 预览时只是 display:none，editorRef 仍非空；快捷键必须按可见视图路由 */
    const editorViewRef = useRef({ diff: false, main: false })
    editorViewRef.current = {
      diff: activeIsDiff,
      main: status !== 'error' && !activeIsDiff && !markdownPreviewEnabled,
      /* diff 标签只有工作树（可编辑）能改右侧；暂存区/对比/合并视图写入会覆盖工作区文件 */
      diffReadOnly: activeIsDiff && (activeTab?.diff?.editable !== true || activeTab.diff?.compare === true || activeTab.diff?.merge === true),
    }
    const markdownHtml = useMemo(() => {
      if (!markdownPreviewEnabled) return ''
      return G.markdown.render(activeTab?.content ?? '', {
        resolveImage: (src) => G.markdown.resolveImage(root, activeTab?.path ?? '', src, activeTab?.revision),
      })
    }, [markdownPreviewEnabled, activeTab?.content, activeTab?.path, activeTab?.revision, root])
    const extrasRef = useRef(null)

    useEffect(() => {
      propsRef.current = props
    }, [props])
    useEffect(() => {
      activePathRef.current = activePath
    }, [activePath])
    const activeTabRef = useRef(null)
    useEffect(() => {
      activeTabRef.current = activeTab
    }, [activeTab])
    useEffect(() => {
      setMarkdownPreview(false)
    }, [activePath])
    useEffect(() => {
      statusRef.current = status
    }, [status])

    const disposeModelAt = useCallback((path) => {
      const model = modelsRef.current.get(path) ?? null
      modelsRef.current.delete(path)
      viewStatesRef.current.delete(path)
      lastPropContentRef.current.delete(path)
      /* 关掉的标签要同时从问题面板消失：Monaco 只在 inMemory/internal 这类内存 scheme 上
         随 model.dispose 清 marker，file:// 的 marker 会留在 MarkerService 里，
         而 publishProblems 只在 onDidChangeMarkers 时跑 —— 那一下不会来。 */
      const store = G.problemsStore
      if (store !== null && store !== undefined && typeof store.set === 'function') {
        const current = store.value ?? {}
        if (Object.prototype.hasOwnProperty.call(current, path)) {
          const next = { ...current }
          delete next[path]
          store.set(next)
        }
      }
      if (model !== null && model !== undefined && typeof model.isDisposed === 'function' && model.isDisposed() !== true) {
        /* file:// model 的 marker 不随 dispose 消失，必须在销毁前显式清掉，否则问题面板残留到下次发布。 */
        const monaco = monacoRef.current
        if (monaco !== null && monaco !== undefined) {
          try {
            monaco.editor.setModelMarkers(model, 'ide-ts', [])
          } catch {
            /* ignore */
          }
        }
        try {
          model.dispose()
        } catch (error) {
          console.error('[ide-code] dispose model failed', error)
        }
      }
    }, [])

    const disposeAllModels = useCallback(() => {
      tsPreloadGenerationRef.current += 1
      tsPreloadSeenRef.current = new Set()
      for (const path of [...modelsRef.current.keys()]) disposeModelAt(path)
      for (const model of [...tsPreloadModelsRef.current]) {
        tsPreloadModelsRef.current.delete(model)
        if (typeof model.isDisposed === 'function' && model.isDisposed() === true) continue
        try {
          model.dispose()
        } catch {
          /* ignore */
        }
      }
    }, [disposeModelAt])

    const reportCursor = useCallback(() => {
      const editor = editorRef.current
      const monaco = monacoRef.current
      const path = modelPathRef.current
      if (editor === null || monaco === null || path === null) return
      const model = editor.getModel()
      if (model === null || model === undefined) return
      const selection = editor.getSelection()
      const position = selection !== null && selection !== undefined ? selection.getPosition() : editor.getPosition()
      if (position === null || position === undefined) return
      const hasSelection = selection !== null && selection !== undefined && !selection.isEmpty()
      const selectedText = hasSelection ? model.getValueInRange(selection) : ''
      const onCursor = propsRef.current.onCursor
      if (typeof onCursor === 'function') {
        onCursor({
          path,
          line: position.lineNumber,
          column: position.column,
          selectedText,
          lineCount: model.getLineCount(),
        })
      }
    }, [])

    /** 降级 textarea 的光标/选区计算（沿用占位实现的口径：line 从 1、column 从 1）。 */
    const reportFallbackCursor = useCallback(() => {
      const node = textareaRef.current
      const path = activePathRef.current
      if (node === null || path === null) return
      const value = typeof node.value === 'string' ? node.value : ''
      const start = typeof node.selectionStart === 'number' ? node.selectionStart : 0
      const end = typeof node.selectionEnd === 'number' ? node.selectionEnd : start
      const before = value.slice(0, start)
      const line = before.split('\n').length
      const column = start - before.lastIndexOf('\n')
      const onCursor = propsRef.current.onCursor
      if (typeof onCursor === 'function') {
        onCursor({
          path,
          line,
          column,
          selectedText: start !== end ? value.slice(start, end) : '',
          lineCount: value.split('\n').length,
        })
      }
    }, [])

    /** 在当前光标/选区插入文本（G.bus 'editor:insert'，AI 生成代码「插入到编辑器」用）。 */
    const insertText = useCallback((rawText) => {
      const text = typeof rawText === 'string' ? rawText : ''
      if (text === '') return
      /* diff 视图下 editorRef 是隐藏的主编辑器，它当前挂的是 diff 标签模型：
         直接写进去会把「暂存区/对比」的内容标脏，自动保存随后用索引文本覆盖工作区文件。 */
      const view = editorViewRef.current
      let editor = null
      if (statusRef.current === 'ready') {
        if (view.diff === true) {
          const diff = diffEditorRef.current
          if (typeof diff?.getModifiedEditor === 'function') {
            if (view.diffReadOnly === true) {
              if (typeof G.refToast === 'function') G.refToast(G.t('editor.insertReadOnlyDiff'), 'err')
              return
            }
            editor = diff.getModifiedEditor()
          }
        } else if (view.main === true) {
          editor = editorRef.current
        }
      }
      const active = activeTabRef.current
      if (active !== null && (active.external === true || active.notUtf8 === true || active.binary === true || active.tooLarge === true)) {
        if (typeof G.refToast === 'function') G.refToast(G.t('editor.insertReadOnly'), 'err')
        return
      }
      const insertInto = (target, requireModel) => {
        const model = target.getModel()
        if (requireModel && (model === null || model === undefined)) return
        const position = target.getPosition() ?? { lineNumber: 1, column: 1 }
        const selection = target.getSelection()
        const range = selection !== null && selection !== undefined
          ? selection
          : new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
        const startPosition = range.getStartPosition()
        target.pushUndoStop()
        target.executeEdits('ide-editor-insert', [{ range, text, forceMoveMarkers: true }])
        target.pushUndoStop()
        target.setPosition(ideAdvancePosition(startPosition, text))
        target.revealPositionInCenterIfOutsideViewport(ideAdvancePosition(startPosition, text))
        target.focus()
      }
      const monaco = monacoRef.current
      if (editor !== null && monaco !== null) {
        try {
          insertInto(editor, true)
        } catch (error) {
          console.error('[ide-code] 插入代码失败', error)
        }
        return
      }
      /* 降级 textarea：按当前 selection 插入，然后调 onChange（等同于用户输入）。 */
      const node = textareaRef.current
      const path = activePathRef.current
      if (node === null || path === null) return
      const value = typeof node.value === 'string' ? node.value : ''
      const start = typeof node.selectionStart === 'number' ? node.selectionStart : value.length
      const end = typeof node.selectionEnd === 'number' ? node.selectionEnd : start
      const next = `${value.slice(0, start)}${text}${value.slice(end)}`
      const onChange = propsRef.current.onChange
      if (typeof onChange === 'function') onChange(path, next)
      const caret = start + text.length
      window.requestAnimationFrame(() => {
        const current = textareaRef.current
        if (current === null) return
        current.focus()
        try {
          current.selectionStart = caret
          current.selectionEnd = caret
        } catch (error) {
          /* 忽略 */
        }
      })
    }, [])

    /** 失败后重试加载 Monaco。 */
    const retryMonaco = useCallback(() => {
      ideResetMonacoFailure()
      setMonacoError('')
      setAttempt((value) => value + 1)
    }, [])

    /* ── 重命名 / Emmet 包裹 / ESLint 修复的实现 ─────────────────────────
     *  重命名优先走标准 LSP WorkspaceEdit（Pyright、用户自备的付费语言服务
     *  都能给出作用域正确的跨文件编辑），原样应用服务端返回的 newText。
     *  只有服务不支持/报错时才回退「引用列表 + 精确 span 文本替换」，
     *  给 intelephense 免费档兜底；该回退是文本级的，同名但不同作用域会一起改。
     *  ponytail: 回退路径没有作用域感知，等所有服务都支持 textDocument/rename 后删掉。 */

    /** 打开的重命名 / 包裹输入框。 */
    const openExtraDialog = useCallback((dialog) => {
      setExtraError('')
      setExtraPending(false)
      setExtraDialog(dialog)
    }, [])

    const closeExtraDialog = useCallback(() => {
      setExtraDialog(null)
      setExtraError('')
      setExtraPending(false)
    }, [])

    const submitRename = useCallback(async (nextName) => {
      const dialog = extraDialog
      if (dialog === null || dialog.type !== 'rename') return
      const name = String(nextName ?? '').trim()
      const issue = ideRenameIssue(dialog.word, name)
      if (issue !== '') {
        setExtraError(issue)
        return
      }
      const monaco = monacoRef.current
      const editor = editorRef.current
      const model = editor === null ? null : editor.getModel()
      const info = model === null ? null : ideFormatTarget(model)
      if (monaco === null || model === null || info === null) {
        setExtraError(G.t('problems.notInProject'))
        return
      }
      setExtraPending(true)
      setExtraError('')
      /* 弹窗打开到提交之间模型可能已变：先锁住版本与内容，请求回来先核对旧行列是否还有效 */
      const renameVersion = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
      const renameContent = model.getValue()
      /* 重命名请求在途时用户可能继续编辑：记录请求前所有已打开文档的版本，
         响应回来只应用到版本未变化的模型，避免按旧行列改坏新内容。 */
      const openVersionsBefore = new Map()
      for (const [path, openModel] of modelsRef.current) {
        if (openModel !== null && openModel !== undefined && typeof openModel.getVersionId === 'function') {
          openVersionsBefore.set(path, { model: openModel, version: openModel.getVersionId() })
        }
      }
      const snapshotOpenVersions = () => {
        const versions = new Map()
        for (const [path, openModel] of modelsRef.current) {
          if (openModel !== null && openModel !== undefined && typeof openModel.getVersionId === 'function') {
            versions.set(path, { model: openModel, version: openModel.getVersionId() })
          }
        }
        return versions
      }
      /* 两分支共用：先算完整个计划并校验到请求前的模型版本，再写盘；写中确认模型已变就显式报 stale。 */
      const applyRenamePlan = async (byPath, versions, compute) => {
        const planned = []
        for (const [path, list] of byPath) {
          const openModel = modelsRef.current.get(path) ?? null
          if (openModel !== null && openModel !== undefined) {
            const before = versions.get(path)
            if (before === undefined || before.model !== openModel
              || !ideFormatRequestIsCurrent(openModel, before.version, null)) {
              throw new Error(G.t('problems.renameStale'))
            }
            const applied = compute(openModel.getValue(), list)
            if (applied.count === 0) continue
            planned.push({ path, openModel, version: before.version, revision: '', applied })
          } else {
            const doc = await G.api('fs.read', { root: info.root, path })
            const content = typeof doc?.content === 'string' ? doc.content : ''
            if (content === '') continue
            const applied = compute(content, list)
            if (applied.count === 0) continue
            planned.push({
              path,
              openModel: null,
              version: undefined,
              revision: typeof doc?.revision === 'string' ? doc.revision : '',
              original: content,
              applied,
            })
          }
        }
        if (planned.length === 0) throw new Error(G.t('problems.renameNone'))
        const checkOpen = () => {
          /* 重命名对话框打开期间切工作区：禁止继续往旧根写盘或改模型 */
          if (ideProjectRoot() !== info.root) throw new Error(G.t('problems.renameStale'))
          for (const item of planned) {
            if (item.openModel === null || item.openModel === undefined) continue
            if (modelsRef.current.get(item.path) !== item.openModel
              || !ideFormatRequestIsCurrent(item.openModel, item.version, null)) {
              throw new Error(G.t('problems.renameStale'))
            }
          }
        }
        checkOpen()
        /* 先写未打开文件（Host 的 expectedRevision 会拒绝并发外部修改）；再同步改打开的模型，
           避免编辑与 await 交错导致前一个文件已改、后一个文件悄悄放弃。 */
        await ideWriteRenameFiles(planned, checkOpen, (path, content, expectedRevision) => {
          if (ideProjectRoot() !== info.root) throw new Error(G.t('problems.renameStale'))
          return G.api('fs.write', {
            root: info.root,
            path,
            content,
            ...(typeof expectedRevision === 'string' && expectedRevision !== '' ? { expectedRevision } : {}),
          })
        }, (path, content, expectedRevision) => G.api('fs.write', {
          root: info.root,
          path,
          content,
          ...(typeof expectedRevision === 'string' && expectedRevision !== '' ? { expectedRevision } : {}),
        }))
        let total = 0
        let touched = 0
        const activeModel = editorRef.current?.getModel?.() ?? null
        for (const item of planned) {
          total += item.applied.count
          touched += 1
          if (item.openModel !== null && item.openModel !== undefined) {
            ideApplyRenameEditsToModel(item, {
              activeModel,
              lastPropContent: lastPropContentRef.current,
              onLazyChange: propsRef.current.onLazyChange,
              onChange: propsRef.current.onChange,
            })
          }
        }
        return { total, touched }
      }
      try {
        let lspResult = null
        let lspError = null
        try {
          lspResult = await G.api('lsp.rename', {
            root: info.root,
            path: info.path,
            line: dialog.position.lineNumber,
            column: dialog.position.column,
            language: dialog.language,
            content: renameContent,
            newName: name,
          })
        } catch (error) {
          lspError = error
        }
        if (!ideFormatRequestIsCurrent(model, renameVersion, null) || model.getValue() !== renameContent) {
          throw new Error(G.t('problems.renameStale'))
        }
        const lspEdits = Array.isArray(lspResult?.edits) ? lspResult.edits : []
        if (lspEdits.length > 0) {
          const byPath = new Map()
          for (const edit of lspEdits) {
            const path = String(edit?.path ?? '')
            if (path === '') continue
            const list = byPath.get(path) ?? []
            list.push(edit)
            byPath.set(path, list)
          }
          const { total, touched } = await applyRenamePlan(byPath, openVersionsBefore, (content, list) => ideApplyWorkspaceEdits(content, list))
          closeExtraDialog()
          const toast = ideRenameToast(total, touched)
          G.refToast(toast.text, toast.kind)
          return
        }
        /* 不支持 rename 的服务（或返回空编辑）才回退到引用替换；像「含文件级操作、
           无法安全应用」或超时这类错误必须让用户看到，不能悄悄换一种语义去改。 */
        if (lspError !== null && lspError.code !== 'lsp-rename-unsupported') throw lspError
        /* ── 回退：LSP 不支持 rename 或没有给出编辑时，用引用位置做文本替换 ── */
        const fallbackVersionsBefore = snapshotOpenVersions()
        const result = await G.api('lsp.references', {
          root: info.root,
          path: info.path,
          line: dialog.position.lineNumber,
          column: dialog.position.column,
          language: dialog.language,
          includeDeclaration: true,
          content: renameContent,
        })
        if (!ideFormatRequestIsCurrent(model, renameVersion, null) || model.getValue() !== renameContent) {
          throw new Error(G.t('problems.renameStale'))
        }
        const matches = Array.isArray(result?.matches) ? result.matches : []
        /* LSP 至少会返回声明本身；只返回 1 条（就是声明）也算成功重命名 */
        if (matches.length === 0) throw new Error(G.t('problems.renameNone'))
        const byPath = new Map()
        for (const match of matches) {
          const path = String(match?.path ?? '')
          if (path === '') continue
          const list = byPath.get(path) ?? []
          list.push(match)
          byPath.set(path, list)
        }
        const { total, touched } = await applyRenamePlan(byPath, fallbackVersionsBefore, (content, list) => {
          const edits = ideRenameEdits(content, list, dialog.word)
          return edits.length === 0 ? { content, count: 0 } : ideApplyRenames(content, edits, name)
        })
        closeExtraDialog()
        const toast = ideRenameToast(total, touched)
        G.refToast(toast.text, toast.kind)
      } catch (error) {
        setExtraError(G.errorText(error))
      } finally {
        setExtraPending(false)
      }
    }, [extraDialog, closeExtraDialog])

    const submitWrap = useCallback(async (abbreviation) => {
      const dialog = extraDialog
      if (dialog === null || dialog.type !== 'wrap') return
      const abbr = String(abbreviation ?? '').trim()
      if (abbr === '') {
        setExtraError(G.t('problems.wrapEmptyAbbr'))
        return
      }
      const monaco = monacoRef.current
      const editor = editorRef.current
      const model = editor === null ? null : editor.getModel()
      const info = model === null ? null : ideFormatTarget(model)
      if (monaco === null || model === null || info === null) {
        setExtraError(G.t('problems.notInProject'))
        return
      }
      setExtraPending(true)
      setExtraError('')
      const version = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
      const wrapContent = model.getValue()
      try {
        const result = await G.api('emmet.wrap', {
          root: info.root,
          path: info.path,
          language: dialog.language,
          content: wrapContent,
          start: dialog.start,
          end: dialog.end,
          abbreviation: abbr,
        })
        if (!ideFormatRequestIsCurrent(model, version, null) || !ideModelStillActive(model, editor, version) || model.getValue() !== wrapContent) return
        const expanded = typeof result?.content === 'string' ? result.content : ''
        if (expanded === '') throw new Error(G.t('problems.wrapEmptyResult'))
        const indent = ideLineIndentAt(model, dialog.start)
        /* 缩进单位跟编辑器设置一致（insertSpaces / tabSize 已在 model 选项里） */
        const unit = monaco.editor.EditorOption !== undefined && typeof model.getOptions === 'function'
          ? (model.getOptions().insertSpaces === true ? ' '.repeat(Math.max(1, Number(model.getOptions().tabSize) || 2)) : '\t')
          : '  '
        const text = ideIndentEmmet(expanded, indent, unit)
        model.pushEditOperations([], [{
          range: monaco.Range.fromPositions(model.getPositionAt(dialog.start), model.getPositionAt(dialog.end)),
          text,
        }], () => null)
        editor.setPosition(model.getPositionAt(dialog.start + text.length))
        closeExtraDialog()
        G.refToast(G.t('problems.wrapDone'), 'ok')
      } catch (error) {
        setExtraError(G.errorText(error))
      } finally {
        setExtraPending(false)
      }
    }, [extraDialog, closeExtraDialog])

    const runEslintFix = useCallback(async () => {
      const monaco = monacoRef.current
      const editor = editorRef.current
      const model = editor === null ? null : editor.getModel()
      const info = model === null ? null : ideFormatTarget(model)
      if (monaco === null || model === null || info === null) return
      const language = model.getLanguageId ? model.getLanguageId() : ''
      if (language !== 'javascript') {
        G.refToast(G.t('problems.fixNone'), 'err')
        return
      }
      const before = model.getValue()
      const version = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
      try {
        const result = await G.api('lint.javascriptFix', {
          root: info.root,
          path: info.path,
          content: before,
        })
        if (!ideFormatRequestIsCurrent(model, version, null)) return
        try {
          const editor = editorRef.current
          if (editor !== null && editor !== undefined && typeof editor.getModel === 'function' && editor.getModel() !== model) return
        } catch {
          return
        }
        if (result === null || result === undefined || result.fixed !== true || typeof result.content !== 'string') {
          G.refToast(G.t('problems.fixNone'), 'err')
          return
        }
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: result.content }], () => null)
        const toast = ideFixToast(result)
        G.refToast(toast.text, toast.kind)
      } catch (error) {
        G.refToast(G.errorText(error), 'err')
      }
    }, [])

    useEffect(() => {
      extrasRef.current = {
        rename: (payload) => openExtraDialog({ type: 'rename', ...payload }),
        wrap: (payload) => openExtraDialog({ type: 'wrap', ...payload }),
        fix: () => void runEslintFix(),
      }
      return () => {
        extrasRef.current = null
      }
    }, [openExtraDialog, runEslintFix])

    /* ── 加载 Monaco 并创建 editor（每个 attempt 一次） ─────────────── */
    useEffect(() => {
      const host = hostRef.current
      if (host === null) return undefined
      let cancelled = false
      let editor = null
      let definitionCleanup = null
      const subscriptions = []
      let publishProblemsTimer = 0

      setStatus('loading')
      setMonacoError('')

      const disposeEditor = () => {
        tsPreloadGenerationRef.current += 1
        tsPreloadRef.current = null
        if (publishProblemsTimer !== 0) {
          window.clearTimeout(publishProblemsTimer)
          publishProblemsTimer = 0
        }
        if (definitionCleanup !== null) {
          try {
            definitionCleanup()
          } catch {
            /* ignore */
          }
          definitionCleanup = null
        }
        for (const subscription of subscriptions.splice(0)) {
          try {
            subscription.dispose()
          } catch (error) {
            /* 忽略 */
          }
        }
        if (editor !== null) {
          const current = editor
          editor = null
          ideEditorInstances.delete(current)
          try {
            current.dispose()
          } catch (error) {
            /* 忽略 */
          }
        }
        editorRef.current = null
        modelPathRef.current = null
        if (G.__ideEditorController !== null && G.__ideEditorController !== undefined && G.__ideEditorController.scope === 'file') {
          G.__ideEditorController = null
        }
      }

      ideLoadMonaco()
        .then((monaco) => {
          if (cancelled) return
          try {
            if (typeof G.registerTemplateLanguages === 'function') G.registerTemplateLanguages(monaco)
          } catch (error) {
            /* 模板语言注册失败不影响编辑器 */
          }
          try {
            ideRegisterDefinitionInfrastructure(monaco)
          } catch {
            /* ignore */
          }
          try {
            ideRegisterFormattingInfrastructure(monaco)
          } catch {
            /* ignore */
          }
          /* HTML 标签自动闭合 + 联动改名（Host 侧 vscode-html-languageservice 提供数据） */
          try {
            ideRegisterHtmlTagInfrastructure(monaco)
          } catch {
            /* ignore */
          }
          /* 诊断统一由 Host 提供：JS 用项目 ESLint（尊重 .eslintrc/globals/rules），
             TS 回落 Host tsc；关掉 Monaco worker 诊断，避免同一个错误画两条线/问题计数翻倍。 */
          try {
            const typescriptLanguages = monaco.languages.typescript
            const diagnosticsOff = { noSemanticValidation: true, noSyntaxValidation: true }
            typescriptLanguages?.typescriptDefaults?.setDiagnosticsOptions(diagnosticsOff)
            typescriptLanguages?.javascriptDefaults?.setDiagnosticsOptions(diagnosticsOff)
          } catch (error) {
            /* ignore */
          }
          try {
            const instance = monaco.editor.create(host, ideEditorOptions(propsRef.current.theme))
            editor = instance
            editorRef.current = instance
            ideEditorInstances.add(instance)
            ideBindSelectAllOccurrences(monaco, instance)
            ideBindFormatDocument(monaco, instance)
            ideBindEmmet(monaco, instance)
            ideBindLineHistory(monaco, instance)
            ideBindGitBlame(monaco, instance)
            ideBindEditorExtras(monaco, instance, extrasRef)
            try {
              try {
              G.__ideEditorController = {
                scope: 'file',
                getModel: () => {
                  try {
                    return instance.getModel()
                  } catch {
                    return null
                  }
                },
                comment: () => {
                  try {
                    instance.trigger('ide-shortcut', 'editor.action.commentLine', null)
                    return true
                  } catch {
                    return false
                  }
                },
                /* 命令面板的「格式化文档」：直接走 Host，不经过 Monaco 的冲突仲裁。 */
                format: () => {
                  try {
                    return ideFormatModel(instance.getModel(), instance.getSelection(), undefined, () => instance.getModel(), instance)
                  } catch {
                    return Promise.resolve(false)
                  }
                },
                /* 当前选区（供「插入选区引用」用）：没有选中文本时返回 null */
                selectionRef: () => {
                  try {
                    const model = instance.getModel()
                    const range = instance.getSelection()
                    if (model === null || range === null || range === undefined) return null
                    if (model.getValueInRange(range) === '') return null
                    return { startLine: range.startLineNumber, endLine: range.endLineNumber, text: model.getValueInRange(range) }
                  } catch {
                    return null
                  }
                },
                hasEditor: true,
              }
              if (typeof instance.onDidFocusEditorText === 'function') instance.onDidFocusEditorText(() => {
                try {
                  G.bus.emit('editor:focus', true)
                } catch {
                  /* ignore */
                }
              })
              if (typeof instance.onDidBlurEditorText === 'function') instance.onDidBlurEditorText(() => {
                try {
                  G.bus.emit('editor:focus', false)
                } catch {
                  /* ignore */
                }
              })
              if (typeof instance.onMouseDown === 'function') instance.onMouseDown(() => {
                try {
                  G.bus.emit('editor:focus', true)
                } catch {
                  /* ignore */
                }
              })

              /* Cmd/Ctrl+点击跳转定义 + Cmd 悬停「可点击」提示：先走 Monaco 语言服务；
                 没有提供者（未打开的文件、非 TS/JS 语言等）时回退到 Host 的项目级定义搜索。 */
              try {
                const editorDom = typeof instance.getDomNode === 'function' ? instance.getDomNode() : null
                if (editorDom !== null && editorDom !== undefined) {
                  const isPrimaryEvent = (event) => {
                    const mac = typeof G.isMacPlatform === 'function' ? G.isMacPlatform() : true
                    return mac ? event.metaKey === true : event.ctrlKey === true
                  }
                  /* JS/TS：把当前文件的 import 依赖按需加载成 Monaco model，让 TS 语言服务
                     能解析跨文件定义；否则 Monaco 只认识已经打开过的标签。 */
                  const preloadTsDependencies = async (model, path, root) => {
                    const generation = tsPreloadGenerationRef.current
                    const isCurrent = () => {
                      try {
                        if (tsPreloadGenerationRef.current !== generation) return false
                        if (modelsRootRef.current !== root) return false
                        if (modelsRef.current.get(path) !== model) return false
                        if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return false
                        return true
                      } catch {
                        return false
                      }
                    }
                    await idePreloadTsDependencies({
                      monaco,
                      model,
                      path,
                      root,
                      seen: tsPreloadSeenRef.current,
                      preloadModels: tsPreloadModelsRef.current,
                      getOpenModels: () => new Set(modelsRef.current.values()),
                      isCurrent,
                    })
                  }
                  tsPreloadRef.current = preloadTsDependencies
                  const queryDefinitions = (position, word, model, path, root) => {
                    const language = typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
                    if (IDE_LSP_LANGUAGES.has(language)) {
                      return ideResolveDefinition({
                        root,
                        path,
                        line: position.lineNumber,
                        column: position.column,
                        language,
                        content: model.getValue(),
                        word,
                      }).then((value) => ({
                        matches: value !== null && value !== undefined && Array.isArray(value.matches) ? value.matches : [],
                        current: value !== null && value !== undefined && value.current !== undefined ? value.current : undefined,
                        unsupported: value !== null && value !== undefined && Number.isFinite(Number(value.unsupported)) ? Number(value.unsupported) : 0,
                        word,
                      }))
                    }
                    return G.api('code.definition', {
                      root,
                      path,
                      line: position.lineNumber,
                      column: position.column,
                      word,
                      content: model.getValue(),
                    })
                  }
                  /* ── Cmd 悬停：可跳转时下划线 + 手型光标 ─────────────── */
                  const hover = { meta: false, timer: 0, seq: 0, decorationIds: [], lastClient: null, lastPosition: null, lastWordInfo: null, lastKey: '' }
                  const clearHoverDecoration = () => {
                    if (hover.decorationIds.length > 0) {
                      try {
                        hover.decorationIds = instance.deltaDecorations(hover.decorationIds, [])
                      } catch {
                        hover.decorationIds = []
                      }
                    }
                    try {
                      editorDom.classList.remove('ide-def-hover')
                    } catch {
                      /* ignore */
                    }
                  }
                  /* Cmd 悬停只给单词换颜色（蓝色），不加下划线、不弹原生 link 提示框。 */
                  const showHoverDecoration = (position, wordInfo) => {
                    if (wordInfo === null || wordInfo === undefined || position === null || position === undefined) return clearHoverDecoration()
                    let range = null
                    try {
                      range = new monaco.Range(position.lineNumber, wordInfo.startColumn, position.lineNumber, wordInfo.endColumn)
                    } catch {
                      return clearHoverDecoration()
                    }
                    try {
                      hover.decorationIds = instance.deltaDecorations(hover.decorationIds, [
                        { range, options: { inlineClassName: 'ide-def-link-color', stickiness: 1 } },
                      ])
                    } catch {
                      /* ignore */
                    }
                  }
                  const evaluateHoverPosition = (position, wordInfo) => {
                    if (!hover.meta) {
                      clearHoverDecoration()
                      return
                    }
                    const word = wordInfo !== null && wordInfo !== undefined && typeof wordInfo.word === 'string' ? wordInfo.word : ''
                    if (position === null || position === undefined || word.length < 2) {
                      clearHoverDecoration()
                      return
                    }
                    /* 不再为了下划线去跑项目级定义搜索：按住 Cmd 立刻标出当前单词，
                       真正解析只发生在点击时。之前 hover 的 host 扫描是「难用/卡」的主要来源。 */
                    const key = `${position.lineNumber}:${wordInfo.startColumn}:${wordInfo.endColumn}`
                    if (hover.lastKey === key && hover.decorationIds.length > 0) return
                    hover.lastKey = key
                    showHoverDecoration(position, wordInfo)
                  }
                  /* 用 Monaco 自己的 onMouseMove（带修饰键状态 + 精确 position），
                     不依赖 DOM mousedown/getTargetAtClientPoint 的坐标系与包含关系。 */
                  const onMonacoMouseMove = (editorEvent) => {
                    if (editorEvent === null || editorEvent === undefined) return
                    const browser = editorEvent.event !== null && editorEvent.event !== undefined ? editorEvent.event.browserEvent : null
                    const mac = typeof G.isMacPlatform === 'function' ? G.isMacPlatform() : true
                    const pressed = browser !== null && browser !== undefined
                      ? (mac ? browser.metaKey === true : browser.ctrlKey === true)
                      : false
                    const target = editorEvent.target !== null && editorEvent.target !== undefined ? editorEvent.target : null
                    const position = target !== null ? target.position : null
                    let wordInfo = null
                    if (position !== null && position !== undefined) {
                      try {
                        const model = instance.getModel()
                        wordInfo = model !== null && model !== undefined ? model.getWordAtPosition(position) : null
                      } catch {
                        wordInfo = null
                      }
                    }
                    /* 未按修饰键时也记录悬停位置：光标停在单词上不动再按 Cmd/Ctrl 时，onMetaDown 才能立即高亮 */
                    hover.lastPosition = position
                    hover.lastWordInfo = wordInfo
                    if (!pressed) {
                      if (hover.meta) {
                        hover.meta = false
                        hover.seq += 1
                        if (hover.timer !== 0) {
                          window.clearTimeout(hover.timer)
                          hover.timer = 0
                        }
                        clearHoverDecoration()
                      }
                      return
                    }
                    hover.meta = true
                    if (position === null || position === undefined) {
                      clearHoverDecoration()
                      return
                    }
                    evaluateHoverPosition(position, wordInfo)
                  }
                  const onMetaDown = (event) => {
                    if (event.key !== 'Meta' && event.key !== 'Control') return
                    if (hover.meta) return
                    hover.meta = true
                    if (hover.lastPosition !== null && hover.lastWordInfo !== null) evaluateHoverPosition(hover.lastPosition, hover.lastWordInfo)
                  }
                  const onMetaUp = (event) => {
                    if (event.key !== 'Meta' && event.key !== 'Control') return
                    hover.meta = false
                    hover.seq += 1
                    if (hover.timer !== 0) {
                      window.clearTimeout(hover.timer)
                      hover.timer = 0
                    }
                    clearHoverDecoration()
                  }
                  const onDefWindowBlur = () => {
                    hover.meta = false
                    clearHoverDecoration()
                  }
                  const hoverSubscriptions = []
                  try {
                    if (typeof instance.onMouseMove === 'function') hoverSubscriptions.push(instance.onMouseMove(onMonacoMouseMove))
                    if (typeof instance.onMouseLeave === 'function') hoverSubscriptions.push(instance.onMouseLeave(() => {
                      hover.meta = false
                      hover.lastPosition = null
                      hover.lastWordInfo = null
                      hover.seq += 1
                      clearHoverDecoration()
                    }))
                    if (typeof instance.onDidChangeModelContent === 'function') hoverSubscriptions.push(instance.onDidChangeModelContent(() => clearHoverDecoration()))
                    if (typeof instance.onDidScrollChange === 'function') hoverSubscriptions.push(instance.onDidScrollChange(() => clearHoverDecoration()))
                  } catch {
                    /* ignore */
                  }
                  for (const subscription of hoverSubscriptions) if (subscription !== null && subscription !== undefined) subscriptions.push(subscription)
                  /* 埋点：wantsPrimary 表示这是一次「主修饰键 + 左键」点击，只有这种点击才应该跳转。
                     用户报「Cmd+点击没反应」时，先看这条日志判断是根本没触发、还是被某道守卫挡掉。 */
                  const logClick = (message) => {
                    if (typeof G.api !== 'function') return
                    try {
                      void G.api('dev.log', { message }).catch(() => {})
                    } catch {
                      /* ignore */
                    }
                  }
                  const onDefinitionClick = async (event) => {
                    const wantsPrimary = isPrimaryEvent(event) && event.altKey !== true && event.shiftKey !== true
                    if (wantsPrimary) {
                      logClick(`def-click button=${String(event.button)} prevented=${String(event.defaultPrevented)} meta=${String(event.metaKey)} ctrl=${String(event.ctrlKey)} mac=${String(G.isMacPlatform())}`)
                    }
                    try {
                      const currentDom = typeof instance.getDomNode === 'function' ? instance.getDomNode() : null
                      if (currentDom === null || currentDom === undefined || !(event.target instanceof Node) || !currentDom.contains(event.target)) {
                        if (wantsPrimary) logClick('def-skip reason=outside-editor')
                        return
                      }
                    } catch {
                      if (wantsPrimary) logClick('def-skip reason=dom-check-threw')
                      return
                    }
                    if (event.button !== 0 || event.defaultPrevented === true) {
                      if (wantsPrimary) logClick(`def-skip reason=button-or-prevented button=${String(event.button)}`)
                      return
                    }
                    if (!isPrimaryEvent(event) || event.altKey === true || event.shiftKey === true) return
                    if (event.target instanceof Element && event.target.closest('a') !== null) {
                      if (wantsPrimary) logClick('def-skip reason=anchor')
                      return
                    }
                    let target = null
                    try {
                      target = typeof instance.getTargetAtClientPoint === 'function' ? instance.getTargetAtClientPoint(event.clientX, event.clientY) : null
                    } catch {
                      target = null
                    }
                    const position = target !== null && target !== undefined ? target.position : null
                    const model = instance.getModel()
                    if (position === null || position === undefined || model === null || model === undefined) {
                      if (wantsPrimary) logClick('def-skip reason=no-target-or-model')
                      return
                    }
                    let wordInfo = null
                    try {
                      wordInfo = typeof model.getWordAtPosition === 'function' ? model.getWordAtPosition(position) : null
                    } catch {
                      wordInfo = null
                    }
                    const word = wordInfo !== null && wordInfo !== undefined && typeof wordInfo.word === 'string' ? wordInfo.word : ''
                    if (word.length < 2) {
                      if (wantsPrimary) logClick(`def-skip reason=short-word word=${word}`)
                      return
                    }
                    const path = modelPathRef.current
                    const root = modelsRootRef.current
                    if (path === null || path === undefined || root === null || root === undefined || root === '') {
                      if (wantsPrimary) logClick(`def-skip reason=no-path path=${String(path)} root=${String(root)}`)
                      return
                    }
                    try {
                      event.preventDefault()
                      event.stopPropagation()
                    } catch {
                      /* ignore */
                    }
                    /* Cmd+点击直接用 Host 的准确解析，避免依赖 Monaco 原生 action/worker：
                       - JS/TS：TypeScript LanguageService（含 parseInt 等系统 lib）；
                       - Python：pyright lsp.definition。 */
                    const clickLanguage = typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
                    const clickVersion = typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
                    const clickContent = typeof model.getValue === 'function' ? model.getValue() : ''
                    const abandonIfStale = () => {
                      const current = ideModelStillActive(model, instance, clickVersion)
                        && modelPathRef.current === path
                        && modelsRootRef.current === root
                        && (typeof model.getValue !== 'function' || model.getValue() === clickContent)
                      if (current) return false
                      clearHoverDecoration()
                      return true
                    }
                    if (clickLanguage === 'javascript' || clickLanguage === 'typescript') {
                      try {
                        const resolved = await G.api('code.tsDefinition', {
                          root,
                          path,
                          line: position.lineNumber,
                          column: position.column,
                          content: model.getValue(),
                        })
                        if (abandonIfStale()) return
                        const matches = resolved !== null && resolved !== undefined && Array.isArray(resolved.matches) ? resolved.matches : []
                        const internal = matches.find((item) => item !== null && item !== undefined && item.external !== true && typeof item.path === 'string' && item.path !== '')
                        if (internal !== undefined) {
                          G.bus.emit('editor:open-at', { path: internal.path, line: internal.line, column: internal.column })
                        } else {
                          const external = matches.find((item) => item !== null && item !== undefined && item.external === true && typeof item.absolutePath === 'string')
                          if (external !== undefined) {
                            G.bus.emit('editor:open-external', {
                              absolutePath: external.absolutePath,
                              path: typeof external.path === 'string' ? external.path : '',
                              line: external.line,
                              column: external.column,
                            })
                          } else if (typeof G.refToast === 'function') G.refToast(G.t('editor.definitionNotFound'), 'info')
                        }
                      } catch {
                        /* 解析失败不跳错，但要给用户反馈 */
                        if (typeof G.refToast === 'function') G.refToast(G.t('editor.definitionFailed'), 'err')
                      }
                      clearHoverDecoration()
                      return
                    }
                    if (clickLanguage === 'python') {
                      try {
                        const resolved = await ideResolveDefinition({
                          root,
                          path,
                          line: position.lineNumber,
                          column: position.column,
                          language: 'python',
                          content: model.getValue(),
                          word,
                        })
                        if (abandonIfStale()) return
                        const matches = resolved !== null && resolved !== undefined && Array.isArray(resolved.matches) ? resolved.matches : []
                        const internal = matches.find((item) => item !== null && item !== undefined && item.external !== true && typeof item.path === 'string' && item.path !== '')
                        if (internal !== undefined) {
                          G.bus.emit('editor:open-at', { path: internal.path, line: internal.line, column: internal.column })
                        } else {
                          const external = matches.find((item) => item !== null && item !== undefined && item.external === true && typeof item.absolutePath === 'string' && item.absolutePath !== '')
                          if (external !== undefined) {
                            G.bus.emit('editor:open-external', {
                              root,
                              absolutePath: external.absolutePath,
                              path: typeof external.path === 'string' ? external.path : external.absolutePath,
                              line: external.line,
                              column: external.column,
                              source: 'lsp',
                            })
                          } else if (Number(resolved?.unsupported) > 0) {
                            try {
                              if (typeof G.refToast === 'function') G.refToast(G.t('editor.definitionExternalUnsupported'), 'info')
                            } catch {
                              /* ignore */
                            }
                          }
                        }
                      } catch {
                        /* ignore */
                      }
                      clearHoverDecoration()
                      return
                    }
                    /* [本地补丁 ide-php-definition] 其它语言（PHP / Go / Java 等）走项目级定义搜索：
                       原版这里直接调 Monaco 原生 revealDefinition，但只有 python 注册了
                       DefinitionProvider，PHP 上 isSupported() 为 false，点击等于空转。
                       queryDefinitions + decideDefinition 作者已写好却从未被调用（死代码），此处接上。 */
                    try {
                      const resolved = await queryDefinitions(position, word, model, path, root)
                      if (abandonIfStale()) return
                      const decision = ideDecideDefinition(resolved)
                      const rawMatches = resolved !== null && resolved !== undefined && Array.isArray(resolved.matches) ? resolved.matches : []
                      /* 埋点：Cmd+点击没反应时，靠这条区分「没解析到」和「解析到了但没跳」。 */
                      try {
                        void G.api('dev.log', {
                          message: `def-resolve lang=${clickLanguage} word=${word} line=${position.lineNumber} col=${position.column} n=${rawMatches.length} kind=${decision.kind} top=${rawMatches.length > 0 ? `${rawMatches[0].path}:${rawMatches[0].line}:${rawMatches[0].score}` : '-'}`,
                        }).catch(() => {})
                      } catch {
                        /* ignore */
                      }
                      if (decision.kind === 'open') {
                        if (decision.match.external === true && typeof decision.match.absolutePath === 'string' && decision.match.absolutePath !== '') {
                          G.bus.emit('editor:open-external', {
                            root,
                            absolutePath: decision.match.absolutePath,
                            path: typeof decision.match.path === 'string' ? decision.match.path : decision.match.absolutePath,
                            line: decision.match.line,
                            column: decision.match.column,
                            source: 'lsp',
                          })
                        } else {
                          G.bus.emit('editor:open-at', { path: decision.match.path, line: decision.match.line, column: decision.match.column })
                        }
                        clearHoverDecoration()
                        return
                      }
                      if (decision.kind === 'pick') {
                        G.bus.emit('definition:pick', {
                          word,
                          matches: decision.matches,
                          x: Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : 240,
                          y: Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : 240,
                        })
                        clearHoverDecoration()
                        return
                      }
                      /* kind === 'none'：Host 没给出可跳转目标。以前直接静默落到原生兜底，
                         而 PHP 没有原生 provider，于是「什么都没发生」。现在明确告诉用户。
                         定义语言已注册 Monaco provider，落到原生 action 会重复发一次同一请求。 */
                       try {
                         /* 非 IDE 定义语言靠 Monaco 原生跳转兜底，没拿到 IDE 结果属正常，
                           先弹「未找到定义」再跳转成功会把用户误导。 */
                         if (IDE_DEFINITION_LANGUAGES.includes(clickLanguage) && typeof G.refToast === 'function') {
                           const behindVirtual = resolved !== null && resolved !== undefined && Number(resolved.unsupported) > 0
                           G.refToast(G.t(behindVirtual ? 'editor.definitionExternalUnsupported' : 'editor.definitionNotFound'), 'info')
                         }
                      } catch {
                        /* ignore */
                      }
                    } catch (error) {
                      /* 解析失败不跳错，但要让用户看见原因（以前是静默 catch） */
                      try {
                        void G.api('dev.log', {
                          message: `def-error lang=${clickLanguage} word=${word} code=${String(error?.code ?? '-')} msg=${String(error?.message ?? error)}`,
                        }).catch(() => {})
                      } catch {
                        /* ignore */
                      }
                      try {
                        if (typeof G.refToast === 'function') G.refToast(G.t('editor.definitionFailed'), 'err')
                      } catch {
                        /* ignore */
                      }
                    }
                    clearHoverDecoration()
                    /* 非 IDE 定义语言（JSON/CSS 等自带 Monaco worker）：保留原生 action 兜底 */
                    if (!IDE_DEFINITION_LANGUAGES.includes(clickLanguage)) {
                      try {
                        instance.focus()
                        instance.setPosition(position)
                      } catch {
                        /* ignore */
                      }
                      try {
                        const action = typeof instance.getAction === 'function' ? instance.getAction('editor.action.revealDefinition') : null
                        if (action !== null && action !== undefined) {
                          const supported = typeof action.isSupported === 'function' ? action.isSupported() : true
                          if (supported !== false) await action.run()
                        }
                      } catch {
                        /* ignore */
                      }
                    }
                    return
                  }
                  document.addEventListener('mousedown', onDefinitionClick, true)
                  document.addEventListener('keydown', onMetaDown, true)
                  document.addEventListener('keyup', onMetaUp, true)
                  window.addEventListener('blur', onDefWindowBlur)
                  definitionCleanup = () => {
                    document.removeEventListener('mousedown', onDefinitionClick, true)
                    document.removeEventListener('keydown', onMetaDown, true)
                    document.removeEventListener('keyup', onMetaUp, true)
                    window.removeEventListener('blur', onDefWindowBlur)
                    if (hover.timer !== 0) {
                      window.clearTimeout(hover.timer)
                      hover.timer = 0
                    }
                    hover.seq += 1
                    hover.meta = false
                    clearHoverDecoration()
                  }
                }
              } catch {
                /* ignore */
              }
            } catch {
              /* ignore */
            }
            /* 外部/AI 修改磁盘后由 App 轮询发现，通过 bus 通知编辑器热替换 model 内容。
               （1.3.117 删 AI Tab 时误删过这一段，1.3.125 恢复） */
            try {
              if (G.bus !== null && G.bus !== undefined && typeof G.bus.on === 'function') {
                const offExternalReload = G.bus.on('editor:external-reload', (detail) => {
                  if (detail === null || detail === undefined || typeof detail.path !== 'string' || typeof detail.content !== 'string') return
                  const target = modelsRef.current.get(detail.path)
                  if (target === null || target === undefined) return
                  let content = ''
                  try {
                    content = target.getValue()
                  } catch {
                    return
                  }
                  if (content === detail.content) return
                  const active = modelPathRef.current === detail.path
                  let position = null
                  let scrollTop = 0
                  if (active) {
                    try {
                      position = instance.getPosition()
                      scrollTop = instance.getScrollTop()
                    } catch {
                      position = null
                    }
                  }
                  suppressChangeRef.current = true
                  try {
                    /* setValue 会走 _setValueFromTextBuffer 清空 undo 栈；整体替换成一次编辑操作，
                       整理后的文本仍可 ⌘Z 撤回 */
                    target.pushEditOperations([], [{ range: target.getFullModelRange(), text: detail.content, forceMoveMarkers: true }], () => null)
                  } finally {
                    suppressChangeRef.current = false
                  }
                  lastPropContentRef.current.set(detail.path, detail.content)
                  if (active && position !== null && position !== undefined) {
                    try {
                      instance.setPosition(position)
                      instance.setScrollTop(scrollTop)
                    } catch {
                      /* ignore */
                    }
                  }
                })
                if (typeof offExternalReload === 'function') subscriptions.push({ dispose: offExternalReload })
              }
            } catch {
              /* ignore */
            }

            /* 拖拽分割条期间暂停 Monaco automaticLayout：
               宽度每帧变化时 Monaco layout() 会跟着重排整块编辑器，是「不跟手」的大头；
               拖拽先只动容器/别的面板，松手后再 layout 一次。 */
            try {
              if (G.bus !== null && G.bus !== undefined && typeof G.bus.on === 'function') {
                const offResizeStart = G.bus.on('layout:resize-start', () => {
                  try {
                    instance.updateOptions({ automaticLayout: false })
                  } catch {
                    /* ignore */
                  }
                })
                const offResizeEnd = G.bus.on('layout:resize-end', () => {
                  const relayout = () => {
                    try {
                      instance.updateOptions({ automaticLayout: true })
                      instance.layout()
                    } catch {
                      /* ignore */
                    }
                  }
                  if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => requestAnimationFrame(relayout))
                  } else {
                    window.setTimeout(relayout, 32)
                  }
                })
                if (typeof offResizeStart === 'function') subscriptions.push({ dispose: offResizeStart })
                if (typeof offResizeEnd === 'function') subscriptions.push({ dispose: offResizeEnd })
              }
            } catch {
              /* ignore */
            }

            G.__ideEditorDebug = {
                focus: () => {
                  try {
                    instance.focus()
                  } catch {
                    /* ignore */
                  }
                },
                hasTextFocus: () => {
                  try {
                    return typeof instance.hasTextFocus === 'function' ? instance.hasTextFocus() === true : false
                  } catch {
                    return false
                  }
                },
                setSelectionAll: () => {
                  try {
                    instance.trigger('ide-debug', 'editor.action.selectAll', null)
                  } catch {
                    /* ignore */
                  }
                },
              }
            } catch {
              /* ignore */
            }
            monacoRef.current = monaco
            /* Alt+↑/↓ 移动行之后，按语言缩进规则重排当前行（移入大括号自动缩进） */
            const reindentCurrent = () => {
              if (instance === null || instance === undefined) return
              try {
                instance.trigger('ide-reindent', 'editor.action.reindentselectedlines', null)
              } catch {
                /* ignore */
              }
            }
            const onReindentKey = (event) => {
              if (event.altKey !== true || event.metaKey === true || event.ctrlKey === true) return
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
              window.setTimeout(reindentCurrent, 0)
            }
            host.addEventListener('keydown', onReindentKey, true)
            subscriptions.push({ dispose: () => host.removeEventListener('keydown', onReindentKey, true) })
            /* 内容变化：普通编辑器只登记「需要取内容」，不在每个按键复制整篇文档；
               等 App 的 flush/保存/备份显式读取时再调用 model.getValue()。diff 或旧调用方仍走 onChange。 */
            subscriptions.push(instance.onDidChangeModelContent(() => {
              if (suppressChangeRef.current) return
              const model = instance.getModel()
              const path = modelPathRef.current
              if (model === null || model === undefined || path === null) return
              const onLazyChange = propsRef.current.onLazyChange
              if (typeof onLazyChange === 'function') {
                onLazyChange(path, () => {
                  if (typeof model.isDisposed === 'function' && model.isDisposed() === true) {
                    return lastPropContentRef.current.get(path) ?? ''
                  }
                  const value = model.getValue()
                  /* 回读时同步「上次 props 内容」：App flush 后把同一份文本回传时不会触发 setValue/跳光标。 */
                  lastPropContentRef.current.set(path, value)
                  return value
                })
                return
              }
              const value = model.getValue()
              lastPropContentRef.current.set(path, value)
              const onChange = propsRef.current.onChange
              if (typeof onChange === 'function') onChange(path, value)
            }))
            /* 光标 / 选区变化上报（状态栏行号列、AI 上下文选区）。 */
            subscriptions.push(instance.onDidChangeCursorSelection(() => reportCursor()))
            /* ── JS/TS 诊断（Host 侧 tsc）：语法错误 / 未定义变量 / 类型错误 ── */
            const lintTimers = new Map()
            const clearLintTimers = () => {
              for (const timer of lintTimers.values()) window.clearTimeout(timer)
              lintTimers.clear()
            }
            const runLint = async (model, path) => {
              if (model === null || model === undefined || typeof path !== 'string' || path === '') return
              /* 防抖定时器可能持有已释放的旧 model（关闭/切根后），跨 await 统一守卫 */
              if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return
              const language = typeof model.getLanguageId === 'function' ? model.getLanguageId() : ''
              /* 三路按 shared/languages.js 能力矩阵分发：本地语法（JS/TS/PHP）、外部 LSP
                 （Python/Go/Java/Rust 等）与内嵌块（html/vue/svelte/astro/php）。
                 没有任何诊断能力的语言才直接返回，避免每个键都发一轮无效请求。 */
              const lintCaps = ideLintCapabilities(language)
              if (!lintCaps.any) return
              const root = modelsRootRef.current
              if (root === null || root === undefined || root === '') return
              const version = typeof model.getVersionId === 'function' ? model.getVersionId() : 0
              /* 三路检查共用一次取内容：PHP 原本 lint/lsp/embedded 各 getValue 一次，
                 大文件下等于整篇文档复制三遍并跨 IPC 传三份。末尾的 versionId 校验仍会让
                 编辑期间的旧结果作废，复用同一份内容不改变行为。 */
              const content = model.getValue()
              let result = { diagnostics: [] }
              let localOk = lintCaps.local !== true
              if (lintCaps.local) {
                try {
                  result = await G.api('lint.javascript', { root, path, language, content })
                  /* PHP 的 php -l 没跑完时返回空诊断，不能据此把 intelephense 语法错当噪声 */
                  localOk = language === 'php' ? result?.complete === true : true
                } catch {
                  result = { diagnostics: [] }
                }
              }
              /* PHP 再叠一层语义诊断（intelephense）：php -l 只查语法，
                 写错方法名 / 类名 / 参数个数它一律放行。Python/Go/Java/Rust 等
                 没有本地检查，语义诊断就是唯一来源。语义层失败不能影响语法诊断。 */
              let semantic = []
              if (lintCaps.lsp) {
                try {
                  const extra = await G.api('lsp.diagnostics', { root, path, language, content })
                  let list = Array.isArray(extra?.diagnostics) ? extra.diagnostics : []
                  if (language === 'php' && localOk) {
                    const syntaxNoise = G.savePipeline?.internals?.syntaxNoise
                    if (syntaxNoise !== null && syntaxNoise !== undefined && typeof syntaxNoise.test === 'function') {
                      list = list.filter((item) => syntaxNoise.test(String(item?.message ?? '')) !== true)
                    }
                  }
                  semantic = list
                } catch {
                  semantic = []
                }
              }
              /* 内嵌块诊断：intelephense 只看 PHP 段，<style> 里的 CSS 拼错、HTML 标签没闭合它不报。
                 失败一律吞掉，不能连累已有诊断。 */
              if (lintCaps.embedded) {
                try {
                  const extra = await G.api('embedded.diagnostics', { root, path, language, content })
                  const list = Array.isArray(extra?.diagnostics) ? extra.diagnostics : []
                  semantic = [...semantic, ...list]
                } catch {
                  /* ignore */
                }
              }
              try {
                if (typeof model.isDisposed === 'function' && model.isDisposed() === true) return
                if (typeof model.getVersionId === 'function' && model.getVersionId() !== version) return
                const list = result !== null && result !== undefined && Array.isArray(result.diagnostics) ? result.diagnostics : []
                const markerList = []
                for (const item of [...list, ...semantic].slice(0, 200)) {
                  if (item === null || typeof item !== 'object') continue
                  const severity = Number(item.severity)
                  markerList.push({
                    severity: severity === 1 ? monaco.MarkerSeverity.Error : (severity === 0 ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info),
                    message: String(item.message ?? ''),
                    startLineNumber: Number(item.line) || 1,
                    startColumn: Number(item.column) || 1,
                    endLineNumber: Number(item.endLine ?? item.line) || 1,
                    endColumn: Number(item.endColumn ?? item.column) || 1,
                    source: 'ide-ts',
                    code: String(item.code ?? ''),
                  })
                }
                monaco.editor.setModelMarkers(model, 'ide-ts', markerList)
              } catch {
                /* ignore */
              }
            }
            const scheduleLint = (model, path) => {
              if (model === null || model === undefined || typeof path !== 'string' || path === '') return
              const previous = lintTimers.get(path)
              if (previous !== undefined) window.clearTimeout(previous)
              const timer = window.setTimeout(() => {
                lintTimers.delete(path)
                void runLint(model, path)
              }, 650)
              lintTimers.set(path, timer)
            }
            subscriptions.push({ dispose: clearLintTimers })
            try {
              subscriptions.push(instance.onDidChangeModel(() => {
                const model = instance.getModel()
                const path = modelPathRef.current
                if (model !== null && model !== undefined && path !== null && path !== undefined) scheduleLint(model, path)
              }))
            } catch {
              /* ignore */
            }
            subscriptions.push(instance.onDidChangeModelContent(() => {
              const model = instance.getModel()
              const path = modelPathRef.current
              if (model !== null && model !== undefined && path !== null && path !== undefined) scheduleLint(model, path)
            }))
            try {
              const initialModel = instance.getModel()
              const initialPath = modelPathRef.current
              if (initialModel !== null && initialModel !== undefined && initialPath !== null && initialPath !== undefined) {
                window.setTimeout(() => { scheduleLint(initialModel, initialPath) }, 0)
              }
            } catch {
              /* ignore */
            }

            /* 语言服务（JS/TS/JSON/CSS/HTML）诊断 → 资源管理器 / 标签页 / 状态栏 */
            const publishProblems = () => {
              if (typeof G.problemsStore?.set !== 'function') return
              const next = {}
              try {
                for (const [path, model] of modelsRef.current) {
                  if (model === null || model === undefined) continue
                  let markers = []
                  try {
                    markers = monaco.editor.getModelMarkers({ resource: model.uri })
                  } catch {
                    continue
                  }
                  let errors = 0
                  let warnings = 0
                  const items = []
                  const errorLevel = monaco.MarkerSeverity?.Error ?? 8
                  const warningLevel = monaco.MarkerSeverity?.Warning ?? 4
                  for (const marker of markers) {
                    if (marker.severity === errorLevel) errors += 1
                    else if (marker.severity === warningLevel) warnings += 1
                    /* 问题面板要「文件 + 行 + 消息」，这里顺手带上；errors/warnings 计数保持不变以兼容旧消费者。
                       info/hint 也要进明细：PHP 等语言把「未使用导入」放在 hint 级，只留 error/warning 会静默丢掉。 */
                    items.push({
                      line: Number(marker.startLineNumber) || 1,
                      column: Number(marker.startColumn) || 1,
                      severity: marker.severity === errorLevel ? 1 : (marker.severity === warningLevel ? 0 : 2),
                      message: String(marker.message ?? ''),
                      source: String(marker.source ?? ''),
                    })
                  }
                  if (items.length > 0) {
                    next[path] = { errors, warnings, items: items.slice(0, 200), itemsTruncated: items.length > 200 }
                  }
                }
              } catch {
                /* ignore */
              }
              G.problemsStore.set(next)
            }
            try {
              /* 补全/诊断/保存会连续触发 marker 变更，合并到 150ms 一次发布，避免每次敲字整树重渲染问题面板 */
              subscriptions.push(monaco.editor.onDidChangeMarkers(() => {
                if (publishProblemsTimer !== 0) window.clearTimeout(publishProblemsTimer)
                publishProblemsTimer = window.setTimeout(() => {
                  publishProblemsTimer = 0
                  publishProblems()
                }, 150)
              }))
            } catch {
              /* ignore */
            }
            publishProblems()
            setStatus('ready')
          } catch (error) {
            disposeEditor()
            if (cancelled) return
            setStatus('error')
            setMonacoError(G.errorText(error))
          }
        })
        .catch((error) => {
          if (cancelled) return
          setStatus('error')
          setMonacoError(G.errorText(error))
        })

      return () => {
        cancelled = true
        disposeEditor()
        /* 组件卸载：释放本组件创建的全部 model（Monaco 全局实例保留，供其他面板复用）。 */
        disposeAllModels()
      }
    }, [attempt, reportCursor, disposeAllModels])

    /* TS 内置 lib（parseInt 等）标签是只读预览 */
    const activeExternal = activeTab !== null && activeTab.external === true
    useEffect(() => {
      if (status !== 'ready') return undefined
      const instance = editorRef.current
      if (instance === null || instance === undefined) return undefined
      try {
        instance.updateOptions({ readOnly: activeExternal })
      } catch {
        /* ignore */
      }
      return undefined
    }, [activeExternal, status])

    /* ── 同步 tabs ↔ models，并切换当前 model ──────────────────────── */
    useEffect(() => {
      if (status !== 'ready') return
      const editor = editorRef.current
      const monaco = monacoRef.current
      if (editor === null || monaco === null) return

      const editableTabs = []
      for (const tab of tabs) {
        if (tab === null || typeof tab !== 'object' || typeof tab.path !== 'string') continue
        if (tab.binary === true || tab.tooLarge === true || tab.notUtf8 === true) continue
        editableTabs.push(tab)
      }
      const editablePaths = new Set(editableTabs.map((tab) => tab.path))

      /* 项目根变了：旧 model 的 file:// uri 失效，全部重建。 */
      if (modelsRootRef.current !== root) {
        try {
          editor.setModel(null)
        } catch (error) {
          /* 忽略 */
        }
        modelPathRef.current = null
        disposeAllModels()
        /* viewState 只以 path 为键：切根后同名文件会恢复到上一个根的光标位置 */
        viewStatesRef.current.clear()
        modelsRootRef.current = root
      }

      /* 1) 已关闭的 tab：先 detach 再 dispose model（撤销栈随 model 释放）。 */
      for (const path of [...modelsRef.current.keys()]) {
        if (editablePaths.has(path)) continue
        const model = modelsRef.current.get(path) ?? null
        if (editor.getModel() === model) {
          try {
            editor.setModel(null)
          } catch (error) {
            /* 忽略 */
          }
          modelPathRef.current = null
        }
        disposeModelAt(path)
      }

      /* 2) 新建 / 同步 model（内容被外部修改时兜底 setValue，正常输入不会走到这里）。 */
      for (const tab of editableTabs) {
        const content = typeof tab.content === 'string' ? tab.content : ''
        let model = modelsRef.current.get(tab.path) ?? null
        if (model !== null && typeof model.isDisposed === 'function' && model.isDisposed()) model = null
        if (model === null) {
          try {
            model = ideOpenTabModel(monaco, root, tab, content, modelsRef.current, lastPropContentRef.current)
          } catch (error) {
            setStatus('error')
            setMonacoError(G.errorText(error))
            return
          }
          continue
        }
        const knownContent = lastPropContentRef.current.get(tab.path)
        if (knownContent !== content) {
          if (model.getValue() !== content) {
            /* 用户在编辑器里持续输入时，App 的 tabs 状态可能落后（内容缓冲/React 批处理）。
               如果当前 model 正好还是上次上报的内容，说明这是「状态落后」而不是外部修改，
               绝不能 setValue 回灌旧内容——否则光标会跳回开头、刚输入的字符也会被覆盖。
               外部修改（如切回文件、外部刷新）通常发生在编辑器没有焦点时，仍然照常同步。 */
            const modelValue = model.getValue()
            const modelMatchesKnown = knownContent === undefined || knownContent === null || knownContent === modelValue
            const focused = typeof editor.hasTextFocus === 'function' ? editor.hasTextFocus() : false
            if (focused !== true || modelMatchesKnown) {
              suppressChangeRef.current = true
              try {
                model.setValue(content)
              } finally {
                suppressChangeRef.current = false
              }
              lastPropContentRef.current.set(tab.path, content)
            }
          } else {
            lastPropContentRef.current.set(tab.path, content)
          }
        }
      }

      /* 3) 当前 tab → 同一个 editor 实例换 model：撤销栈在 model 上，滚动/光标用 viewState 恢复。 */
      const targetTab = editablePaths.has(activePath)
        ? editableTabs.find((tab) => tab.path === activePath) ?? null
        : null
      const targetModel = targetTab === null ? null : modelsRef.current.get(targetTab.path) ?? null
      if (editor.getModel() !== targetModel) {
        const previousPath = modelPathRef.current
        const previousModel = editor.getModel()
        if (previousPath !== null && previousModel !== null && previousModel !== undefined) {
          try {
            const viewState = editor.saveViewState()
            if (viewState !== null && viewState !== undefined) viewStatesRef.current.set(previousPath, viewState)
          } catch (error) {
            /* 忽略 */
          }
        }
        modelPathRef.current = targetTab === null ? null : targetTab.path
        editor.setModel(targetModel)
        if (targetModel !== null && targetTab !== null) {
          const viewState = viewStatesRef.current.get(targetTab.path)
          if (viewState !== null && viewState !== undefined) {
            try {
              editor.restoreViewState(viewState)
            } catch (error) {
              /* 忽略 */
            }
          }
          reportCursor()
          const pending = pendingRevealRef.current
          if (pending !== null && pending !== undefined && pending.root !== undefined && pending.root !== modelsRootRef.current) {
            pendingRevealRef.current = null
          }
          if (pending !== null && pending !== undefined && pending.path === targetTab.path && pending.root === modelsRootRef.current) {
            pendingRevealRef.current = null
            try {
              editor.setPosition({ lineNumber: pending.line, column: pending.column })
              editor.revealLineInCenter(pending.line)
              if (pending.focus !== false) editor.focus()
            } catch {
              /* ignore */
            }
          }
          /* 打开带语义层的语言时预热对应语言服务，避免第一次 Cmd+点击现启动进程。
             php 走 intelephense，首建索引可达数秒，不预热就会让第一次点击「像没反应」。 */
          if (IDE_LSP_LANGUAGES.has(targetTab.language)) {
            /* 按语言预热：不带 language 时宿主会把所有服务都拉起来（含 158MB 的 intelephense） */
            const warmKey = `${root}\n${targetTab.language}`
            if (!IDE_LSP_WARMED.has(warmKey)) {
              IDE_LSP_WARMED.add(warmKey)
              void G.api('lsp.warm', { root, language: targetTab.language }).catch(() => { IDE_LSP_WARMED.delete(warmKey) })
            }
          }
          /* JS/TS：切到文件后后台预加载 import 依赖，点 Cmd+点击时 Monaco 已有跨文件 model，少等网络 */
          if (targetTab.language === 'typescript' || targetTab.language === 'javascript') {
            const modelForPreload = targetModel
            const pathForPreload = targetTab.path
            const preloadGeneration = tsPreloadGenerationRef.current
            window.setTimeout(() => {
              try {
                if (tsPreloadGenerationRef.current !== preloadGeneration) return
                if (modelsRootRef.current !== root) return
                if (tsPreloadRef.current !== null) void tsPreloadRef.current(modelForPreload, pathForPreload, root)
              } catch {
                /* ignore */
              }
            }, 200)
          }
          /* 打开/切换文件不抢焦点：只有用户点击编辑区时才进入键盘编辑 */
        }
      } else if (targetTab !== null) {
        modelPathRef.current = targetTab.path
      }
    }, [status, tabs, activePath, root, reportCursor, applyPendingReveal, disposeAllModels, disposeModelAt])

    /* 编辑器挂载完成/模型已就绪时，把还没落地的定义跳转位置补上 */
    useEffect(() => {
      applyPendingReveal(editorRef.current)
    }, [status, tabs, activePath, applyPendingReveal])

    /* 搜索面板点击结果 → 打开文件并跳到对应行列（由 App 通过 bus 发来） */
    useEffect(() => {
      if (G.bus === null || G.bus === undefined || typeof G.bus.on !== 'function') return undefined
      return G.bus.on('editor:reveal', (detail) => {
        const editor = editorRef.current
        const rawLine = Number(detail?.line)
        const rawColumn = Number(detail?.column)
        const line = Number.isFinite(rawLine) ? Math.max(1, Math.trunc(rawLine)) : 1
        const column = Number.isFinite(rawColumn) ? Math.max(1, Math.trunc(rawColumn)) : 1
        const path = typeof detail?.path === 'string' && detail.path !== '' ? detail.path : null
        const focus = detail?.focus !== false
        if (editor === null || editor === undefined) {
          /* 编辑器还没挂载（首次打开文件）：先记下位置，挂载/切模型后的 effect 会补上 */
          if (path !== null) pendingRevealRef.current = { path, line, column, focus, root: modelsRootRef.current }
          return
        }
        if (path !== null && modelPathRef.current !== path) {
          pendingRevealRef.current = { path, line, column, focus, root: modelsRootRef.current }
          return
        }
        try {
          editor.setPosition({ lineNumber: line, column })
          editor.revealLineInCenter(line)
          /* 工作区恢复光标时不抢焦点，避免启动后把用户后续输入吸进编辑器 */
          if (focus) editor.focus()
        } catch (error) {
          /* ignore */
        }
      })
    }, [])

    /* ── Git diff 视图：Monaco DiffEditor（未暂存的一侧可编辑并保存） ── */
    useEffect(() => {
      const disposeDiff = () => {
        if (diffEditorRef.current !== null) {
          ideEditorInstances.delete(diffEditorRef.current)
          try {
            diffEditorRef.current.dispose()
          } catch {
            /* ignore */
          }
          diffEditorRef.current = null
        }
        for (const model of diffModelsRef.current) {
          try {
            model.dispose()
          } catch {
            /* ignore */
          }
        }
        for (const anchor of diffAnchorsRef.current) {
          try {
            anchor.editor.removeContentWidget(anchor.widget)
          } catch {
            /* ignore */
          }
        }
        diffModelsRef.current = []
        diffSignatureRef.current = null
        diffAnchorsRef.current = []
        diffZoneIdsRef.current = []
      }
      if (status !== 'ready' || activeIsDiff !== true) {
        disposeDiff()
        return undefined
      }
      const monaco = monacoRef.current
      const host = diffHostRef.current
      const tab = activeTab
      if (monaco === null || host === null || tab === null || tab.diff === null || tab.diff === undefined) return undefined
      monacoRef.current = monaco
      /* 配色变化由下方 setTheme effect 即时生效，不进签名：否则拖背景浓度会重建 DiffEditor、滚动跳回第一处 */
      const signature = `${tab.path}|${tab.diff.staged === true ? 'staged' : 'work'}|${activeDiffKey}|${String(tab.diff.left ?? '').length}`
      if (diffSignatureRef.current === signature && diffEditorRef.current !== null) return undefined
      disposeDiff()
      let skin = null
      try {
        skin = ideSkinMonacoTheme(palette)
        if (skin !== null) monaco.editor.defineTheme(skin.name, skin.data)
      } catch {
        skin = null
      }
      const language = typeof tab.language === 'string' && tab.language !== '' ? tab.language : 'plaintext'
      const key = encodeURIComponent(String(tab.path))
      const suffix = String(Date.now())
      const leftText = tab.diff.compare === true && typeof tab.compareLeft === 'string' ? tab.compareLeft : String(tab.diff.left ?? '')
      const originalModel = monaco.editor.createModel(String(leftText ?? ''), language, monaco.Uri.parse(`ide-diff://original/${key}/${suffix}`))
      const modifiedModel = monaco.editor.createModel(String(tab.content ?? ''), language, monaco.Uri.parse(`ide-diff://modified/${key}/${suffix}`))
      let instance
      try {
        instance = monaco.editor.createDiffEditor(host, {
          theme: skin === null ? ideMonacoTheme(props.theme) : skin.name,
          readOnly: tab.diff.editable !== true,
          originalEditable: tab.diff.compare === true,
          automaticLayout: true,
          renderSideBySide: true,
          renderIndicators: true,
          renderMarginRevertIcon: true,
          useInlineViewWhenSpaceIsLimited: true,
          ignoreTrimWhitespace: false,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          lineNumbers: 'on',
          /* diff 编辑器也显示右侧 overview ruler：新增/删除改动在滚动条旁有红绿标记 */
          renderOverviewRuler: true,
          overviewRulerLanes: 1,
          overviewRulerBorder: false,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
          /* diff 视图跟随同一份显示偏好，改字号后左右两栏不会跟主编辑器不一致 */
          ...G.editorPrefs.toOptions(G.editorPrefs.read()),
          scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
        })
        instance.setModel({ original: originalModel, modified: modifiedModel })
        ideEditorInstances.add(instance)
        try { ideBindSelectAllOccurrences(monaco, instance.getModifiedEditor()) } catch { /* ignore */ }
      } catch (error) {
        try {
          originalModel.dispose()
          modifiedModel.dispose()
        } catch {
          /* ignore */
        }
        return undefined
      }
      diffEditorRef.current = instance
      diffModelsRef.current = [originalModel, modifiedModel]
      diffSignatureRef.current = signature
      /* 按 git 自己切好的 hunk 放「暂存此块」按钮：不用 Monaco 的 getLineChanges，
         两者合并相邻改动的粒度可能不同，按 Monaco 索引暂存会错行。 */
      const hunkWidgets = []
      const hunks = tab.diff.compare === true ? [] : (Array.isArray(tab.diff.hunks) ? tab.diff.hunks : [])
      const preferAbove = monaco.editor.ContentWidgetPositionPreference !== undefined && monaco.editor.ContentWidgetPositionPreference !== null
        ? [monaco.editor.ContentWidgetPositionPreference.ABOVE]
        : []
      if (
        hunks.length > 0 && preferAbove.length > 0
        && (typeof propsRef.current.onDiffStageHunk === 'function' || typeof propsRef.current.onDiffDiscardHunk === 'function' || typeof propsRef.current.onDiffRevertTurnHunk === 'function')
      ) {
        const modifiedEditor = instance.getModifiedEditor()
        const stagedView = tab.diff.staged === true
        for (const hunk of hunks) {
          if (hunk === null || typeof hunk !== 'object' || !Number.isInteger(hunk.index)) continue
          const row = Math.min(Math.max(1, Number(hunk.newStart) || 1), Math.max(1, modifiedModel.getLineCount()))
          const dom = document.createElement('div')
          dom.className = 'ide-hunk-action'
          const addButton = (action, label, discard) => {
            const button = document.createElement('button')
            button.type = 'button'
            button.className = discard ? 'ide-hunk-btn ide-hunk-discard' : 'ide-hunk-btn'
            button.textContent = label
            button.setAttribute('data-hunk-index', String(hunk.index))
            button.setAttribute('data-hunk-action', action)
            button.addEventListener('click', (event) => {
              event.preventDefault()
              event.stopPropagation()
              try {
                const hunkRef = { index: hunk.index, header: hunk.header, id: hunk.id }
                if (action === 'discard') propsRef.current.onDiffDiscardHunk?.(tab.path, hunkRef)
                else if (action === 'revert') propsRef.current.onDiffRevertTurnHunk?.(tab.path, { ...hunkRef, turnId: tab.diff.aiTurn?.turnId, aiPath: tab.diff.aiTurn?.path })
                else propsRef.current.onDiffStageHunk?.(tab.path, hunkRef)
              } catch {
                /* ignore */
              }
            })
            dom.appendChild(button)
          }
          if (typeof propsRef.current.onDiffStageHunk === 'function' && (tab.diff.editable === true || stagedView)) {
            addButton('stage', G.t(stagedView ? 'diff.unstageHunk' : 'diff.stageHunk'), false)
          }
          /* 暂存区视图的「放弃」就是取消暂存，已有前一个按钮；只在工作树视图提供真正丢弃 */
          /* AI 回合只读 diff 没有 gitPath，discardDiffHunk 会静默 return；别渲染一颗点了没反应的按钮 */
          if (!stagedView && tab.diff.aiTurn === undefined && typeof tab.diff.gitPath === 'string' && typeof propsRef.current.onDiffDiscardHunk === 'function') {
            addButton('discard', G.t('diff.discardHunk'), true)
          }
          if (tab.diff.aiTurn !== undefined && typeof propsRef.current.onDiffRevertTurnHunk === 'function') {
            addButton('revert', G.t('diff.revertTurnHunk'), true)
          }
          const widget = {
            getId: () => `ide-hunk-${stagedView ? 'staged' : 'work'}-${hunk.index}-${hunk.id}`,
            getDomNode: () => dom,
            getPosition: () => ({ position: { lineNumber: row, column: 1 }, preference: preferAbove }),
          }
          try {
            modifiedEditor.addContentWidget(widget)
            hunkWidgets.push({ editor: modifiedEditor, widget })
          } catch {
            /* ignore */
          }
        }
      }
      diffAnchorsRef.current = hunkWidgets
      // 自动把视图滚到第一处差异，避免「看起来没对比出来」
      const revealFirstDiff = () => {
        try {
          if (typeof instance.getLineChanges !== 'function') return
          const changes = instance.getLineChanges()
          if (changes !== null && changes !== undefined && changes.length > 0) instance.getModifiedEditor().revealLineInCenter(changes[0].modifiedStartLineNumber)
        } catch {
          /* ignore */
        }
      }
      try {
        if (typeof instance.onDidUpdateDiff === 'function') instance.onDidUpdateDiff(revealFirstDiff)
      } catch {
        /* ignore */
      }
      revealFirstDiff()
      const subOriginal = originalModel.onDidChangeContent(() => {
        if (tab.diff.compare !== true) return
        if (suppressChangeRef.current) return
        try {
          props.onDiffChange?.(tab.path, 'left', originalModel.getValue())
        } catch {
          /* ignore */
        }
      })
      const sub = modifiedModel.onDidChangeContent(() => {
        if (suppressChangeRef.current) return
        if (tab.diff.editable !== true) return
        try {
          if (tab.diff.compare === true || tab.diff.merge === true) props.onDiffChange?.(tab.path, 'right', modifiedModel.getValue())
          else props.onChange?.(tab.path, modifiedModel.getValue())
        } catch {
          /* ignore */
        }
      })
      /* 退出 diff 后主编辑器 effect 不会重跑：暂存它设置的 file controller，cleanup 时恢复，
         否则「插入选区引用」会拿不到 controller。 */
      const previousController = G.__ideEditorController
      const diffController = {
        scope: 'diff',
        comment: () => {
          try {
            instance.getModifiedEditor().trigger('ide-shortcut', 'editor.action.commentLine', null)
            return true
          } catch {
            return false
          }
        },
        /* diff 视图里「选区」指工作区一侧（右侧），与「可编辑并自动保存」保持一致 */
        selectionRef: () => {
          try {
            const editor = instance.getModifiedEditor()
            const model = editor.getModel()
            const range = editor.getSelection()
            if (model === null || range === null || range === undefined) return null
            if (model.getValueInRange(range) === '') return null
            return { startLine: range.startLineNumber, endLine: range.endLineNumber, text: model.getValueInRange(range) }
          } catch {
            return null
          }
        },
        hasEditor: true,
      }
      try {
        G.__ideEditorController = diffController
      } catch {
        /* ignore */
      }
      return () => {
        try {
          sub.dispose()
        } catch {
          /* ignore */
        }
        try {
          subOriginal.dispose()
        } catch {
          /* ignore */
        }
        disposeDiff()
        /* 仅当 controller 仍是我们写入的 diff controller、且主编辑器仍存活时恢复；
           否则说明主编辑器已重建/清理或组件正在卸载，复活旧对象会指向已释放的 editor。 */
        if (G.__ideEditorController === diffController && editorRef.current !== null) {
          G.__ideEditorController = previousController
        }
      }
      /* theme 不进依赖：主题由下面的 setTheme effect 即时套到所有编辑器，
         放进依赖会让切换明暗主题时销毁重建 diff 编辑器，撤销栈/光标/滚动全部丢失。 */
    }, [status, activeIsDiff, activePath, activeDiffKey])

    /* ── 主题跟随 App / 滑动变祖配色（即时切换，不需要重建 editor） ──── */
    useEffect(() => {
      if (status !== 'ready') return
      const monaco = monacoRef.current
      if (monaco === null || monaco.editor === undefined) return
      try {
        const skin = ideSkinMonacoTheme(palette)
        if (skin !== null) {
          monaco.editor.defineTheme(skin.name, skin.data)
          monaco.editor.setTheme(skin.name)
        } else {
          monaco.editor.setTheme(theme)
        }
      } catch (error) {
        /* 主题失败不阻塞编辑 */
      }
    }, [status, theme, paletteKey])

    /* ── 外部触发的编辑器命令（快捷键层：注释、多光标等） ─────────────── */
    useEffect(() => {
      if (G.bus === null || G.bus === undefined) return undefined
      const off = G.bus.on('editor:command', (commandId) => {
        if (typeof commandId !== 'string' || commandId === '') return
        try {
          if (window.__ideEditorCmdLogs === undefined) window.__ideEditorCmdLogs = 20
          if (window.__ideEditorCmdLogs > 0) {
            window.__ideEditorCmdLogs -= 1
            void G.api('dev.log', { message: `editor-command-received ${commandId} hasEditor=${editorRef.current !== null}` }).catch(() => {})
          }
          const editor = editorRef.current
          const monaco = monacoRef.current
          const view = editorViewRef.current
          if (view.diff === true) {
            /* 只读 diff（暂存区/提交对比）不接收格式化类命令：改了 modifiedModel 显示文本但不会写盘，
               用户会误判暂存内容已被格式化。 */
            if (view.diffReadOnly === true && commandId.includes('format')) {
              if (typeof G.refToast === 'function') G.refToast(G.t('editor.formatReadOnlyDiff'), 'info')
              return
            }
            try {
              const diffEditor = diffEditorRef.current
              if (diffEditor !== null && diffEditor !== undefined) diffEditor.getModifiedEditor().trigger('ide-shortcut', commandId, null)
            } catch { /* ignore */ }
            return
          }
          if (view.main === true && editor !== null && monaco !== null) {
            editor.trigger('ide-shortcut', commandId, null)
            if (commandId.includes('moveLines')) {
              window.setTimeout(() => {
                try {
                  editor.trigger('ide-reindent', 'editor.action.reindentselectedlines', null)
                } catch {
                  /* ignore */
                }
              }, 0)
            }
            return
          }
          const textarea = textareaRef.current
          if (textarea !== null) textarea.focus()
        } catch (error) {
          void G.api('dev.log', { message: `editor-command-failed ${String(error)}` }).catch(() => {})
        }
      })
      return () => {
        try {
          off()
        } catch {
          /* ignore */
        }
      }
    }, [])

    /* ── Ctrl/Cmd+S 保存 ───────────────────────────────────────────────
     * 监听挂在编辑区根容器的捕获阶段：App 还有一个 window 级 Ctrl/Cmd+S
     * 监听（90-app.js），它先于这里执行并通过 preventDefault 发起保存；
     * 用 defaultPrevented 判断「已被上层处理」，避免同一次按键触发两次
     * fs.write（会因 expectedRevision 竞态误报保存冲突）。单测/独立挂载
     * 没有上层监听时，这里负责调用 onSave。 */
    useEffect(() => {
      const node = rootRef.current
      if (node === null) return undefined
      const onKeyDown = (event) => {
        /* 非拉丁布局 event.key 不是 s/S，物理键位仍稳定 */
        if (event.key !== 's' && event.key !== 'S' && event.code !== 'KeyS') return
        /* Shift+Cmd/Ctrl+S 是「另存为」语义，不该触发普通保存 */
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
        const handledByOuterListener = event.defaultPrevented
        event.preventDefault()
        if (handledByOuterListener || event.repeat) return
        const path = activePathRef.current
        if (path === null) return
        const onSave = propsRef.current.onSave
        if (typeof onSave === 'function') onSave(path)
      }
      node.addEventListener('keydown', onKeyDown, true)
      return () => node.removeEventListener('keydown', onKeyDown, true)
    }, [])

    /* ── AI 代码插入：G.bus 'editor:insert' ───────────────────────────── */
    useEffect(() => {
      if (G.bus === undefined || G.bus === null || typeof G.bus.on !== 'function') return undefined
      return G.bus.on('editor:insert', (detail) => {
        if (detail === null || detail === undefined || typeof detail !== 'object') return
        if (typeof detail.text !== 'string' || detail.text === '') return
        insertText(detail.text)
      })
    }, [insertText])

    /* ── 降级 textarea：出现/切换 tab 时上报初始光标（不自动抢焦点） ── */
    useEffect(() => {
      if (status !== 'error') return
      reportFallbackCursor()
    }, [status, activePath, reportFallbackCursor])

    /* 切到另一个文件时清掉上一张图的尺寸与缩放状态，避免闪一下旧数字 */
    useEffect(() => {
      setImageMeta(null)
      setImageZoom(false)
    }, [activePath])

    /* ── Diff 工具条动作 ─────────────────────────────────────────────── */
    const diffNavigate = (direction) => {
      const instance = diffEditorRef.current
      if (instance === null) return
      try {
        const changes = typeof instance.getLineChanges === 'function' ? instance.getLineChanges() : null
        if (changes === null || changes === undefined || changes.length === 0) return
        const editor = instance.getModifiedEditor()
        const position = editor.getPosition()
        const line = position === null ? 0 : position.lineNumber
        let target = direction > 0 ? changes.find((item) => item.modifiedStartLineNumber > line) : [...changes].reverse().find((item) => item.modifiedEndLineNumber < line)
        if (target === undefined) target = direction > 0 ? changes[0] : changes[changes.length - 1]
        if (target === undefined) return
        editor.revealLineInCenter(target.modifiedStartLineNumber)
        editor.setPosition({ lineNumber: target.modifiedStartLineNumber, column: 1 })
      } catch {
        /* ignore */
      }
    }

    /* ── 渲染 ───────────────────────────────────────────────────────── */
    let emptyState = null
    if (activeTab === null) {
      emptyState = h(G.Empty, { icon: 'seal', title: G.t('editor.noFile'), hint: G.t('editor.noFileHint') })
    } else if (activeTab.notUtf8 === true) {
      emptyState = h(G.Empty, { icon: 'file', title: G.t('editor.notUtf8'), hint: G.t('editor.notUtf8Hint') })
    } else if (activeTab.binary === true) {
      /* 图片 / PDF 有预览，就不再盖「无法编辑」空状态 */
      emptyState = previewKind === null ? h(G.Empty, { icon: 'file', title: G.t('editor.binary') }) : null
    } else if (activeTab.tooLarge === true) {
      emptyState = h(G.Empty, { icon: 'file', title: G.t('editor.tooLarge') })
    }

    /* ── 图片 / PDF 预览：覆盖层，不清空底下 Monaco 的 DOM ─────────────
       图片默认等比缩放到容器内，点击切到 1:1（放进可滚动容器）；
       尺寸与字节数来自 img 的 naturalWidth 和 fs.read 返回的 size。 */
    let previewPane = null
    if (previewKind !== null) {
      const byteText = (bytes) => {
        const value = Number(bytes)
        if (!Number.isFinite(value) || value <= 0) return ''
        if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
        if (value >= 1024) return `${Math.round(value / 1024)} KB`
        return `${value} B`
      }
      const failed = imageMeta !== null && imageMeta !== undefined && imageMeta.failed === true
      const hintText = previewKind === 'pdf'
        ? G.t('editor.previewPdf')
        : failed
          ? G.t('editor.previewUnavailable')
          : imageMeta === null || imageMeta === undefined
            ? byteText(activeTab.size)
            : G.t('editor.previewHint', {
                width: imageMeta.width,
                height: imageMeta.height,
                size: byteText(activeTab.size),
              })
      const surface = previewKind === 'pdf'
        ? h('iframe', {
            className: 'ide-preview-pdf',
            title: activeTab.path,
            src: previewUrl,
            style: { border: 0, width: '100%', height: '100%', background: 'var(--ide-bg)' },
          })
        : h(
            'div',
            {
              className: 'ide-preview-stage ide-scroll',
              style: {
                flex: '1 1 auto',
                minHeight: 0,
                display: 'flex',
                alignItems: imageZoom === true ? 'flex-start' : 'center',
                justifyContent: imageZoom === true ? 'flex-start' : 'center',
                overflow: 'auto',
                background: props.backdropMode === true ? 'transparent' : 'var(--ide-bg)',
              },
            },
            h('img', {
              className: 'ide-preview-image',
              src: previewUrl,
              alt: activeTab.path,
              draggable: false,
              onLoad: (event) => {
                const image = event?.target
                if (image === null || image === undefined) return
                setImageMeta({ width: image.naturalWidth, height: image.naturalHeight })
              },
              onError: () => setImageMeta({ failed: true }),
              onClick: () => setImageZoom((current) => current !== true),
              title: G.t('editor.previewHint', { width: '—', height: '—', size: byteText(activeTab.size) }),
              style: imageZoom === true
                ? { display: 'block', maxWidth: 'none', maxHeight: 'none' }
                : { display: 'block', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', cursor: 'zoom-in' },
            }),
          )
      previewPane = h(
        'div',
        {
          style: {
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            minWidth: 0,
            minHeight: 0,
            background: props.backdropMode === true ? 'transparent' : 'var(--ide-bg)',
          },
        },
        surface,
        h(
          'div',
          {
            className: 'ide-preview-hint',
            style: {
              flex: '0 0 auto',
              padding: '6px 10px',
              fontSize: 12,
              color: 'var(--ide-text-dim)',
              borderTop: '1px solid var(--ide-border)',
              background: 'var(--ide-bg)',
            },
          },
          `${activeTab.path} · ${hintText}`,
        ),
      )
    }
    if (markdownPreviewEnabled && status !== 'error') {
      previewPane = h(
        'div',
        {
          className: 'ide-markdown-preview ide-scroll',
          style: { background: props.backdropMode === true ? 'transparent' : 'var(--ide-bg)' },
        },
        h('div', {
          className: 'ide-markdown-body',
          dangerouslySetInnerHTML: { __html: markdownHtml },
          /* 预览里的站内相对链接交给 IDE 打开；# 锚点与 http(s)/mailto 外链保持浏览器默认行为。 */
          onClick: (event) => {
            const anchor = event.target?.closest?.('a')
            if (anchor === null || anchor === undefined) return
            const href = anchor.getAttribute('href') ?? ''
            if (href === '' || href.startsWith('#')) return
            const path = G.markdown.resolvePreviewLink(activeTab?.path ?? '', href)
            if (path === null || /^https?:\/\//i.test(path) || /^mailto:/i.test(path)) return
            event.preventDefault()
            G.bus.emit('editor:open-at', { path, line: 1, column: 1 })
          },
        }),
      )
    }

    return h(
      'div',
      {
        ref: rootRef,
        className: 'ide-editor-pane',
        style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 },
      },
      extraDialog === null
        ? null
        : G.portal(
            h(G.Modal, {
              title: extraDialog.type === 'rename' ? G.t('problems.renameTitle') : G.t('problems.wrapTitle'),
              description: extraDialog.type === 'rename'
                ? G.t('problems.renameDescription', { word: extraDialog.word })
                : G.t('problems.wrapDescription'),
              initialValue: extraDialog.type === 'rename' ? extraDialog.word : '',
              placeholder: extraDialog.type === 'rename' ? G.t('problems.renamePlaceholder') : 'div / ul>li / section.card',
              submitLabel: G.t('common.confirm'),
              pending: extraPending,
              error: extraError,
              onCancel: closeExtraDialog,
              onSubmit: (value) => void (extraDialog.type === 'rename' ? submitRename(value) : submitWrap(value)),
            }),
          ),
      status === 'error'
        ? h(
            'div',
            { className: 'ide-error-banner', style: { margin: '8px 10px 0', flex: '0 0 auto' } },
            h(G.Icon, { name: 'warn', size: 13 }),
            h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, `${G.t('app.error')} · ${monacoError}`),
            h(G.IconButton, { title: G.t('common.retry'), onClick: retryMonaco }, h(G.Icon, { name: 'refresh', size: 13 })),
          )
        : null,
      h(
        'div',
        { style: { position: 'relative', flex: '1 1 auto', minWidth: 0, minHeight: 0 } },
        /* Monaco 挂载点：始终保留 DOM（卸载会破坏 editor 实例），用 display 控制可见性。 */
        h('div', {
          ref: hostRef,
          className: 'ide-monaco-host',
          style: { position: 'absolute', inset: 0, display: status === 'error' || activeIsDiff || markdownPreviewEnabled ? 'none' : 'block' },
        }),
        activeIsDiff && status !== 'error'
          ? h(
              'div',
              { className: 'ide-diff-toolbar' },
              h(G.IconButton, { title: G.t('diff.prev'), onClick: () => diffNavigate(-1) }, h(G.Icon, { name: 'chevron-up', size: 13 })),
              h(G.IconButton, { title: G.t('diff.next'), onClick: () => diffNavigate(1) }, h(G.Icon, { name: 'chevron-down', size: 13 })),
              h('span', { style: { flex: '1 1 auto' } }),
              activeTab.diff !== null && activeTab.diff !== undefined && activeTab.diff.merge === true
                ? h(G.Button, { icon: 'check', title: G.t('editor.saveMergeHint'), onClick: () => props.onDiffMerge?.(activeTab.path) }, G.t('editor.saveMerge'))
                : null,
              activeTab.diff !== null && activeTab.diff !== undefined && activeTab.diff.compare !== true && activeTab.diff.merge !== true && activeTab.diff.editable === true
                ? h(G.Button, { icon: 'undo', title: G.t('diff.revertFile'), onClick: () => props.onDiffRevert?.(activeTab.path) }, G.t('diff.revertFile'))
                : null,
              activeTab.diff !== null && activeTab.diff !== undefined && activeTab.diff.compare !== true && activeTab.diff.merge !== true && activeTab.diff.editable === true
                ? h(G.Button, { icon: 'plus', title: G.t('diff.stageFile'), onClick: () => props.onDiffStage?.(activeTab.path) }, G.t('diff.stageFile'))
                : null,
            )
          : null,
        h('div', {
          ref: diffHostRef,
          className: 'ide-diff-host',
          style: { position: 'absolute', inset: 0, top: activeIsDiff && status !== 'error' ? 30 : 0, display: activeIsDiff && status !== 'error' ? 'block' : 'none' },
        }),
        /* 加载失败：复用原占位实现的 textarea 降级（仍可编辑、保存、上报光标）。 */
        status === 'error' && editableActiveTab !== null
          ? h('textarea', {
              ref: textareaRef,
              className: 'ide-editor-fallback ide-scroll',
              spellCheck: false,
              value: editableActiveTab.content ?? '',
              onChange: (event) => props.onChange?.(editableActiveTab.path, event.target.value),
              onKeyUp: reportFallbackCursor,
              onClick: reportFallbackCursor,
              onSelect: reportFallbackCursor,
              style: {
                border: 0,
                resize: 'none',
                outline: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-primary)',
              },
            })
          : null,
        /* 无文件 / 二进制 / 过大：空状态覆盖在 editor 之上（不清空 editor DOM）。 */
        emptyState !== null
          ? h('div', { style: { position: 'absolute', inset: 0, background: props.backdropMode === true ? 'transparent' : 'var(--ide-bg)' } }, emptyState)
          : null,
        previewPane,
        /* 首次加载 Monaco 的占位（覆盖在最上层，避免白屏）。 */
        status === 'loading'
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  color: 'var(--ide-text-dim)',
                  background: props.backdropMode === true ? 'transparent' : 'var(--ide-bg)',
                },
              },
              h(G.Spinner),
              h('span', null, G.t('editor.loading')),
            )
          : null,
        markdownActive && status !== 'error'
          ? h('button', {
              type: 'button',
              className: 'ide-markdown-toggle',
              title: markdownPreview ? G.t('editor.markdownSource') : G.t('editor.markdownPreview'),
              'aria-pressed': markdownPreview,
              onClick: () => setMarkdownPreview((current) => !current),
            }, markdownPreview ? G.t('editor.markdownSource') : G.t('editor.markdownPreview'))
          : null,
      ),
    )
  }

  /* 光标事件外部 store：App 不再为每次光标移动重渲染整个 IDE，状态栏订阅即可。 */
  G.cursorStore = (() => {
    const listeners = new Set()
    let value = null
    return {
      get: () => value,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      set: (next) => {
        if (value === next) return
        if (value !== null && next !== null &&
            value.path === next.path && value.line === next.line && value.column === next.column &&
            value.lineCount === next.lineCount && value.selectedText === next.selectedText) return
        value = next
        for (const listener of [...listeners]) {
          try {
            listener(next)
          } catch {
            /* 订阅者异常不影响编辑器 */
          }
        }
      },
    }
  })()
  G.useCursorStore = function useCursorStore() {
    const [snapshot, setSnapshot] = React.useState(G.cursorStore.get())
    React.useEffect(() => {
      setSnapshot(G.cursorStore.get())
      return G.cursorStore.subscribe(setSnapshot)
    }, [])
    return snapshot
  }
  /* 状态栏行数/光标：只订阅 cursorStore，光标移动不会触发 App 根组件重渲染。 */
  G.StatusCursor = function StatusCursor(props) {
    const activePath = props !== null && props !== undefined ? props.activePath : null
    const fallbackLineCount = props !== null && props !== undefined && Number.isFinite(props.fallbackLineCount) ? props.fallbackLineCount : 0
    const cursor = G.useCursorStore()
    const matched = cursor !== null && cursor.path === activePath
    const lineCount = matched && Number.isFinite(cursor.lineCount) ? cursor.lineCount : fallbackLineCount
    const cursorText = matched ? `${G.t('status.ln')} ${cursor.line}，${G.t('status.col')} ${cursor.column}` : ''
    return React.createElement(React.Fragment, null,
      activePath !== null ? React.createElement('span', { className: 'ide-status-item' }, `${lineCount} ${G.t('status.lines')}`) : null,
      cursorText !== '' ? React.createElement('span', { className: 'ide-status-item' }, cursorText) : null,
    )
  }
  /* EditorPane 只在 props 真正变化时重渲染（光标移动不再穿透到 Monaco 外层）。 */
  G.applyEditorPrefs = ideApplyEditorPrefs
  G.EditorPane = typeof React.memo === 'function' ? React.memo(IdeEditorPaneComponent) : IdeEditorPaneComponent

  /* 纯函数/加载状态测试钩子：供 scripts/test-editor.mjs 在无浏览器环境下校验
   * URI、光标推进、主题映射与 loader 失败降级 / 重试 / 单例注入。 */
  G.EditorPane.internals = Object.freeze({
    modelUri: ideModelUri,
    advancePosition: ideAdvancePosition,
    editorOptions: ideEditorOptions,
    monacoTheme: ideMonacoTheme,
    skinMonacoTheme: ideSkinMonacoTheme,
    workerScript: ideWorkerScript,
    resolveLanguage: ideResolveLanguage,
    loadMonaco: ideLoadMonaco,
    resetMonacoFailure: ideResetMonacoFailure,
    usesChineseUi: ideUsesChineseUi,
    monacoNlsLanguage: IDE_MONACO_NLS_LANGUAGE,
    nestSymbols: ideNestSymbols,
    completionKind: ideCompletionKind,
    completionSuggestion: ideCompletionSuggestion,
    dedupeSuggestions: ideDedupeSuggestions,
    registerDefinitionInfrastructure: ideRegisterDefinitionInfrastructure,
    resolveDefinition: ideResolveDefinition,
    symbolKind: ideSymbolKind,
    lspLanguages: IDE_LSP_LANGUAGES,
    formatTarget: ideFormatTarget,
    formatRequestIsCurrent: ideFormatRequestIsCurrent,
    modelStillActive: ideModelStillActive,
    refreshPreloadModel: ideRefreshPreloadModel,
    openTabModel: ideOpenTabModel,
    applyRenameEditsToModel: ideApplyRenameEditsToModel,
    preloadTsDependencies: idePreloadTsDependencies,
    registerFormattingInfrastructure: ideRegisterFormattingInfrastructure,
    lineHistoryRange: ideLineHistoryRange,
    blameDecorations: ideBlameDecorations,
    bindGitBlame: ideBindGitBlame,
    formatModel: ideFormatModel,
    formatLanguages: IDE_FORMAT_LANGUAGES,
    emmetLanguages: IDE_EMMET_LANGUAGES,
    indentEmmet: ideIndentEmmet,
    lineIndentAt: ideLineIndentAt,
    expandEmmet: ideExpandEmmet,
    bindEmmet: ideBindEmmet,
    resetProviders: ideResetProviders,
    providerSlots: ideProviderSlots,
    embeddedLanguages: IDE_EMBEDDED_LANGUAGES,
    lintCapabilities: ideLintCapabilities,
    snippetRule: IDE_SNIPPET_RULE,
    lineLength: ideLineLength,
    renameEdits: ideRenameEdits,
    applyRenames: ideApplyRenames,
    applyWorkspaceEdits: ideApplyWorkspaceEdits,
    renameReserved: IDE_RENAME_RESERVED,
    renameIssue: ideRenameIssue,
    renameToast: ideRenameToast,
    fixToast: ideFixToast,
    writeRenameFiles: ideWriteRenameFiles,
  })
})()
