/**
 * 00-core：G 命名空间、网络请求、i18n、主题、样式、基础控件。
 * 构建时本文件最先拼进 client.js 的 factory 内。
 */
const IDE_NS = 'ide-code'

/** 全局命名空间：所有零件通过 G.xxx 共享能力与组件。 */
const G = {}
G.NS = IDE_NS
/** 客户端构建标记（排查页面是否加载了新代码时看标题栏） */
G.BUILD = 'dev'
G.PANEL_ID = 'ide-code'
/** 快捷提问文案：停靠会话的快捷按钮共用同一来源，保证同一按钮生成同一 prompt。 */
G.IDE_CHAT_QUICK_PROMPTS = [
  { key: 'explain', labelKey: 'chat.quickExplain', get prompt() { return G.t('chat.quickExplainPrompt') } },
  { key: 'bug', labelKey: 'chat.quickBug', get prompt() { return G.t('chat.quickBugPrompt') } },
  { key: 'comment', labelKey: 'chat.quickComment', get prompt() { return G.t('chat.quickCommentPrompt') } },
  { key: 'refactor', labelKey: 'chat.quickRefactor', get prompt() { return G.t('chat.quickRefactorPrompt') } },
  { key: 'test', labelKey: 'chat.quickTest', get prompt() { return G.t('chat.quickTestPrompt') } },
]
/** 从哪个工作区点进来的（工作区菜单/节点按钮写入，App 启动时消费）。 */
G.pendingEntryWorkspace = null
/** 经典模式悬浮入口：优先打开当前聊天所在工作区（而不是上次保存的项目）。 */
G.pendingSessionEntry = false
/** 由 App 暴露给文件打开器使用的编辑器入口（打开指定绝对路径文件）。 */
G.ideOpenPaths = null
/** 系统「打开方式」请求的目标条目：App boot 时优先打开该工作区，避免先恢复旧项目再被覆盖。 */
G.pendingOpenEntries = null
/** 正在处理系统「打开方式」请求：期间入口工作区同步不得把项目改回当前会话 cwd。 */
G.openWithActive = false
/** App 初始 boot（恢复项目/会话）是否完成；open-with 必须等它结束再切目标工作区。 */
G.ideBootDone = false
/** 输入法组合态（中文/日文候选窗）里按 Enter 是确认候选，不是提交；Enter 热键先过这一关，
 *  否则中文用户输入「搜索关键词」回车会被当成打开首项/提交。 */
G.isImeEnter = (event) => {
  const native = event?.nativeEvent ?? event
  return native?.isComposing === true || native?.keyCode === 229
}
G.ctx = null
G.h = h
G.React = React
/** 官方同款 portal：把弹窗渲染到 body（与 DSH 自己的设置/会话弹窗同一层级机制），
 *  避免被右侧停靠会话（body 级 fixed z-index 2147483040）盖住。 */
G.portal = (function createPortalHelper() {
  let ReactDOM = null
  try {
    ReactDOM = require('react-dom')
  } catch {
    ReactDOM = null
  }
  const ensureHost = () => {
    let host = document.getElementById('ide-portal-root')
    if (host === null) {
      host = document.createElement('div')
      host.id = 'ide-portal-root'
      document.body.appendChild(host)
    }
    return host
  }
  return function portal(content) {
    if (ReactDOM === null || typeof ReactDOM.createPortal !== 'function' || typeof document === 'undefined') return content
    return ReactDOM.createPortal(content, ensureHost())
  }
})()

/** 弹窗内可聚焦控件，按 DOM 顺序返回；用于 Tab 焦点循环。 */
G.modalFocusableElements = function modalFocusableElements(container) {
  if (container === null || container === undefined || typeof container.querySelectorAll !== 'function') return []
  return Array.from(container.querySelectorAll(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((node) => node !== null && node !== undefined && node.hidden !== true)
}

/** 把 Tab / Shift+Tab 限制在弹窗内；焦点在弹窗外时从首项或末项重新进入。 */
G.trapModalTab = function trapModalTab(container, event) {
  if (event === null || event === undefined || event.key !== 'Tab') return false
  const nodes = G.modalFocusableElements(container)
  if (nodes.length === 0) {
    event.preventDefault()
    return true
  }
  const doc = container.ownerDocument ?? document
  const index = nodes.indexOf(doc?.activeElement)
  const backwards = event.shiftKey === true
  const next = backwards
    ? (index <= 0 ? nodes.length - 1 : index - 1)
    : (index === -1 || index === nodes.length - 1 ? 0 : index + 1)
  event.preventDefault()
  if (typeof nodes[next].focus === 'function') nodes[next].focus()
  return true
}
G.hooks = { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect }


/* ── 事件总线（零件之间解耦：SSH → 终端 发送命令等） ───────────────────── */
G.bus = (function createBus() {
  const listeners = new Map()
  return {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
      return () => listeners.get(type)?.delete(fn)
    },
    emit(type, detail) {
      for (const fn of listeners.get(type) ?? []) {
        try {
          fn(detail)
        } catch (error) {
          console.error('[ide-code] bus listener failed', error)
        }
      }
    },
  }
})()

/**
 * 周期任务：页面隐藏时暂停，重新可见时恢复。返回停止函数（幂等）。
 * 浏览器对后台标签页的 interval 本来就会节流，但暂停能省掉整段工作（API 轮询、布局测量）。
 */
G.setVisibleInterval = function setVisibleInterval(fn, ms) {
  let timer = null
  const doc = typeof document === 'undefined' ? null : document
  const start = () => {
    if (timer === null) timer = window.setInterval(fn, ms)
  }
  const stop = () => {
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
  }
  const onVisibility = () => {
    if (doc !== null && doc.visibilityState === 'hidden') stop()
    else start()
  }
  if (doc !== null && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility)
  if (doc === null || doc.visibilityState !== 'hidden') start()
  return () => {
    stop()
    if (doc !== null && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility)
  }
}

/** 订阅 locale 变化并重新渲染，返回翻译函数。 */
G.useT = function useT() {
  const [, setRevision] = useState(0)
  useEffect(() => {
    const locale = G.ctx === null ? undefined : G.ctx.get('locale')
    if (locale === undefined || locale === null || typeof locale.subscribe !== 'function') return undefined
    return locale.subscribe(() => setRevision((value) => value + 1))
  }, [])
  return G.translate
}

/* ── IDE编程模式开关（全局：覆盖层显示 / 隐藏） ───────────────────────── */
const MODE_KEY = 'ide-code:mode:v1'
function readModePreference() {
  try {
    return localStorage.getItem(MODE_KEY) === '1'
  } catch {
    return false
  }
}
let ideModeVisible = readModePreference()
const ideModeListeners = new Set()

G.mode = {
  get() {
    return ideModeVisible
  },
  set(value) {
    const next = value === true
    if (next === ideModeVisible) return
    ideModeVisible = next
    try {
      if (window.__ideModeLogs === undefined) window.__ideModeLogs = 20
      if (window.__ideModeLogs > 0) {
        window.__ideModeLogs -= 1
        void G.api('dev.log', { message: `mode-set ${next}` }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    try {
      localStorage.setItem(MODE_KEY, next ? '1' : '0')
    } catch {
      /* 隐私模式忽略 */
    }
    for (const listener of [...ideModeListeners]) {
      try {
        listener(next)
      } catch (error) {
        console.error('[ide-code] mode listener failed', error)
      }
    }
    /* 皮肤粒子/动效在覆盖层下空跑 rAF：进入 IDE 暂停、退出恢复原设置。 */
    try {
      if (next) G.suspendSkinEffects?.()
      else G.resumeSkinEffects?.()
    } catch (error) {
      console.error('[ide-code] toggle skin effects failed', error)
    }
  },
  toggle() {
    G.mode.set(!ideModeVisible)
  },
  subscribe(listener) {
    ideModeListeners.add(listener)
    return () => ideModeListeners.delete(listener)
  },
}

/** 进入IDE编程：显示覆盖层，并确保主视图是 DSH 会话（这样官方对话已挂载，可停靠进右侧）。 */
G.enterIde = function enterIde() {
  G.mode.set(true)
  const layout = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('layout')
  try {
    layout?.selectPanel?.(null)
  } catch (error) {
    console.error('[ide-code] 切换到会话主视图失败', error)
  }
}

/** 订阅模式开关的 hook。 */
G.useMode = function useMode() {
  const [visible, setVisible] = useState(G.mode.get)
  useEffect(() => G.mode.subscribe(setVisible), [])
  return visible
}

/* ── 网络 ─────────────────────────────────────────────────────────────── */
/* 请求兜底超时：Host 的外部命令各有超时，但进程卡死、socket 挂起、网络盘不响应时
   也没有响应；此时 UI 会永久转圈。显式传入的 signal 仍可提前取消，超时只做兜底。
   少见的旧 WebView 没有 AbortSignal.timeout/any 时退回原行为（不引入 polyfill）。 */
const API_TIMEOUT_MS = 120 * 1000

G.api = async function api(method, body, signal) {
  const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(API_TIMEOUT_MS) : undefined
  const combined = timeout !== undefined && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal ?? new AbortController().signal, timeout])
    : signal
  let response
  try {
    response = await fetch(`/ide-code/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: combined,
    })
  } catch (error) {
    /* AbortSignal.any 透传第一个被取消的信号原因：超时是 TimeoutError，调用方取消是 AbortError */
    if (error?.name === 'TimeoutError') throw new Error(G.t('api.timeout'))
    throw error
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(G.t('api.requestFailed', { status: response.status }))
  }
  if (!response.ok || payload.ok !== true) {
    const code = payload?.error?.code
    const fallback = payload?.error?.message ?? G.t('api.requestFailed', { status: response.status })
    const params = payload?.error?.params
    const error = new Error(typeof G.apiErrorMessage === 'function' ? G.apiErrorMessage(code, fallback, params) : fallback)
    error.code = code
    error.detail = payload?.error?.message
    if (params !== null && typeof params === 'object') error.params = params
    throw error
  }
  return payload.value
}

/** SSE 流式请求：onEvent 收到服务端事件对象，返回 abort 函数。 */
G.stream = function stream(method, body, onEvent, onEnd) {
  const controller = new AbortController()
  let completed = false
  const finish = () => {
    if (completed) return
    completed = true
    if (typeof onEnd === 'function') {
      try {
        onEnd()
      } catch (error) {
        console.error('[ide-code] stream onEnd failed', error)
      }
    }
  }
  void (async () => {
    try {
      const response = await fetch(`/ide-code/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      })
      if (!response.ok || response.body === null) {
        let message = G.t('api.requestFailed', { status: response.status })
        try {
          const payload = await response.json()
          message = payload?.error?.message ?? message
        } catch {
          /* 保留默认信息 */
        }
        onEvent({ type: 'error', message })
        /* onEnd 是调用方的重连契约（open.watch 只在 onEnd 里排下一轮）：
           失败分支也必须 finish()，并把无人消费的 body 取消、断掉请求。 */
        finish()
        try {
          response.body?.cancel?.()
        } catch {
          /* body 已结束或已锁 */
        }
        controller.abort()
        return
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue
            try {
              onEvent(JSON.parse(line.slice(6)))
            } catch {
              /* 忽略坏帧 */
            }
          }
        }
      }
      finish()
    } catch (error) {
      if (controller.signal.aborted) return
      onEvent({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      finish()
    }
  })()
  return () => controller.abort()
}

G.asset = (path) => `/ide-code/asset/${path}`
/** 二进制资源预览的分类：图片走 <img>，PDF 走 <iframe>，其余返回 null（仍显示「无法编辑」空状态）。 */
G.previewKindOf = function previewKindOf(path) {
  const name = String(path ?? '').toLowerCase()
  const dot = name.lastIndexOf('.')
  const ext = dot <= 0 ? '' : name.slice(dot + 1)
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp' || ext === 'avif' || ext === 'bmp' || ext === 'ico' || ext === 'svg') return 'image'
  if (ext === 'pdf') return 'pdf'
  return null
}
/** 项目内资源的站内相对 URL（含项目根与版本号，避免同一路径改了内容还命中旧缓存）。
 *  不能拼成 G.serverBase() 的绝对地址：桌面壳页在 dsh-app://，http://127.0.0.1 的直连
 *  请求不带桌面私有 cookie 会 401；相对地址才走主进程的 dsh-app 协议转发。 */
G.projectAssetUrl = function projectAssetUrl(root, path, revision) {
  const params = new URLSearchParams({ root: String(root ?? '') })
  if (typeof revision === 'string' && revision !== '') params.set('v', revision.slice(0, 8))
  return `${G.asset('project')}/${String(path ?? '').split('/').map(encodeURIComponent).join('/')}?${params.toString()}`
}
/** 解析真实 Host 的 HTTP 基址：桌面壳页面在 dsh-app://，需用 __DSH_TRANSPORT__.streamBaseUrl。 */
G.serverBase = function serverBase() {
  try {
    const transport = globalThis.__DSH_TRANSPORT__
    if (transport !== null && transport !== undefined && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl !== '') {
      return transport.streamBaseUrl
    }
  } catch {
    /* ignore */
  }
  return typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : location.href
}

/** 终端 WS 地址（桌面壳下用真实 Host 基址解析，浏览器下与 document.baseURI 一致）。 */
G.wsUrl = function wsUrl(query, path) {
  const target = typeof path === 'string' && path !== '' ? path : '/ide-code/ws'
  let url
  try {
    const base = G.serverBase()
    url = target.startsWith('/') ? new URL(target, base) : new URL(target.slice(0), base)
  } catch {
    url = new URL(`${location.origin}${target}`)
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = query
  return url.href
}

/* ── 主题 ─────────────────────────────────────────────────────────────── */
G.theme = function theme() {
  return document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
}

G.useTheme = function useTheme() {
  const [value, setValue] = useState(G.theme)
  useEffect(() => {
    const observer = new MutationObserver(() => setValue(G.theme()))
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])
  return value
}

/* ── 不透明配色（皮肤可能把主题 token 改成半透明/透明，IDE 需要实底） ─────── */

/** 解析 CSS 颜色为 [r,g,b,a]；无法解析返回 null。 */
G.parseCssColor = function parseCssColor(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (text === '') return null
  if (text === 'transparent') return [0, 0, 0, 0]
  const hex = /^#([0-9a-f]{3,8})$/.exec(text)
  if (hex !== null) {
    const raw = hex[1]
    if (raw.length === 3) return [Number.parseInt(raw[0] + raw[0], 16), Number.parseInt(raw[1] + raw[1], 16), Number.parseInt(raw[2] + raw[2], 16), 1]
    if (raw.length === 6) return [Number.parseInt(raw.slice(0, 2), 16), Number.parseInt(raw.slice(2, 4), 16), Number.parseInt(raw.slice(4, 6), 16), 1]
    if (raw.length === 8) return [Number.parseInt(raw.slice(0, 2), 16), Number.parseInt(raw.slice(2, 4), 16), Number.parseInt(raw.slice(4, 6), 16), Number.parseInt(raw.slice(6, 8), 16) / 255]
    return null
  }
  const channel = (raw) => (raw.endsWith('%') ? Math.round((Number.parseFloat(raw) / 100) * 255) : Math.round(Number.parseFloat(raw)))
  const rgb = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(text)
  if (rgb !== null) {
    const alphaRaw = rgb[4]
    const alpha = alphaRaw === undefined ? 1 : alphaRaw.endsWith('%') ? Number.parseFloat(alphaRaw) / 100 : Number.parseFloat(alphaRaw)
    return [channel(rgb[1]), channel(rgb[2]), channel(rgb[3]), Math.max(0, Math.min(1, alpha))]
  }
  const srgb = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(text)
  if (srgb !== null) {
    return [Math.round(Number.parseFloat(srgb[1]) * 255), Math.round(Number.parseFloat(srgb[2]) * 255), Math.round(Number.parseFloat(srgb[3]) * 255), srgb[4] === undefined ? 1 : Number.parseFloat(srgb[4])]
  }
  return null
}

/** 相对亮度（0–1，用于判断背景深浅）。 */
G.luminance = function luminance(color) {
  const c = color ?? [0, 0, 0]
  const channel = (value) => {
    const v = Math.max(0, Math.min(255, value)) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2])
}

/** 把半透明前景色合成到不透明背景色上，返回 [r,g,b,a=1]。 */
G.compositeColor = function compositeColor(foreground, background) {
  const fg = foreground ?? [0, 0, 0, 0]
  const bg = background ?? [0, 0, 0, 1]
  const alpha = fg[3] ?? 1
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
    1,
  ]
}

/**
 * 计算 IDE 用的不透明配色：
 * 皮肤（例如 liang-intensity-skin）会把 --dsw-alias-bg-* 改成半透明/透明以透出壁纸，
 * 这里把主题 token 依次合成到不透明页面底色上，得到 bg/layer/layer2/overlay/sidebar 实色。
 * @param {HTMLElement|null} container 用于探测计算样式的挂载点（须在文档内）
 * @returns {{bg:string, layer:string, layer2:string, overlay:string, sidebar:string}}
 */
G.resolveSolidPalette = function resolveSolidPalette(container) {
  const dark = G.theme() === 'dark'
  const fallbackPage = dark ? [26, 27, 31, 1] : [250, 250, 252, 1]
  const fallbackSurface = dark ? [45, 46, 51, 1] : [255, 255, 255, 1]
  const toRgb = (color) => `rgb(${color[0]}, ${color[1]}, ${color[2]})`
  const usable = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && container !== null && container !== undefined
  if (!usable) {
    const bg = fallbackPage
    const layer = G.compositeColor(fallbackSurface, bg)
    const layer2 = G.compositeColor(fallbackSurface, layer)
    return { bg: toRgb(bg), layer: toRgb(layer), layer2: toRgb(layer2), overlay: toRgb(layer2), sidebar: toRgb(layer), text: toRgb(dark ? [236, 238, 241, 1] : [24, 26, 30, 1]), textDim: toRgb(dark ? [166, 170, 176, 1] : [92, 98, 106, 1]), accent: toRgb(dark ? [65, 118, 230, 1] : [181, 43, 36, 1]), isDark: dark }
  }
  let page = fallbackPage
  const probe = document.createElement('div')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;pointer-events:none;opacity:0'
  let palette = null
  try {
    container.appendChild(probe)
    const read = (token) => {
      probe.style.backgroundColor = ''
      probe.style.backgroundColor = `var(${token})`
      return window.getComputedStyle(probe).backgroundColor
    }
    const bodyColor = G.parseCssColor(window.getComputedStyle(document.body).backgroundColor)
    if (bodyColor !== null && bodyColor[3] >= 0.999) page = bodyColor
    const token = (name, fallback) => {
      const parsed = G.parseCssColor(read(name))
      return parsed === null ? fallback : parsed
    }
    const bg = G.compositeColor(token('--dsw-alias-bg-base', page), page)
    const layer = G.compositeColor(token('--dsw-alias-bg-layer-1', fallbackSurface), bg)
    const layer2 = G.compositeColor(token('--dsw-alias-bg-layer-2', fallbackSurface), layer)
    const overlayShade = dark ? [255, 255, 255, 0.08] : [0, 0, 0, 0.05]
    const overlay = G.compositeColor(overlayShade, layer2)
    const sidebar = G.compositeColor(token('--dsw-specific-sidebar-fill', [0, 0, 0, 0]), bg)
    const text = G.compositeColor(token('--dsw-alias-label-primary', dark ? [236, 238, 241, 1] : [24, 26, 30, 1]), layer2)
    const textDim = G.compositeColor(token('--dsw-alias-label-secondary', dark ? [166, 170, 176, 1] : [92, 98, 106, 1]), layer2)
    const accentToken = token('--dsw-alias-state-business-primary', token('--dsw-alias-brand-primary', dark ? [65, 118, 230, 1] : [181, 43, 36, 1]))
    const accent = G.compositeColor(accentToken, bg)
    const isDark = G.luminance(bg) < 0.5
    palette = { bg: toRgb(bg), layer: toRgb(layer), layer2: toRgb(layer2), overlay: toRgb(overlay), sidebar: toRgb(sidebar), text: toRgb(text), textDim: toRgb(textDim), accent: toRgb(accent), isDark }
  } catch {
    palette = null
  } finally {
    try {
      probe.remove()
    } catch {
      /* ignore */
    }
  }
  if (palette !== null) return palette
  const bg = fallbackPage
  const layer = G.compositeColor(fallbackSurface, bg)
  const layer2 = G.compositeColor(fallbackSurface, layer)
  return { bg: toRgb(bg), layer: toRgb(layer), layer2: toRgb(layer2), overlay: toRgb(layer2), sidebar: toRgb(layer), text: toRgb(dark ? [236, 238, 241, 1] : [24, 26, 30, 1]), textDim: toRgb(dark ? [166, 170, 176, 1] : [92, 98, 106, 1]), accent: toRgb(dark ? [65, 118, 230, 1] : [181, 43, 36, 1]), isDark: dark }
}

/** IDE 根错误边界：渲染异常时显示可读错误并允许退回经典模式（同时写入诊断日志）。 */
const IDE_COMPONENT_BASE = typeof React !== 'undefined' && React !== null && typeof React.Component === 'function' ? React.Component : class {}
G.IdeErrorBoundary = class IdeErrorBoundary extends IDE_COMPONENT_BASE {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    try {
      const detail = `${String(error && error.stack ? error.stack : error).slice(0, 1500)} | componentStack=${String(info && info.componentStack ? info.componentStack : '').slice(0, 600)}`
      void G.api('dev.log', { message: `ide-app-error ${detail}` }).catch(() => {})
    } catch {
      /* ignore */
    }
  }

  render() {
    const error = this.state.error
    if (error === null || error === undefined) return this.props.children
    return React.createElement(
      'div',
      { className: 'ide-error-fallback' },
      React.createElement('div', { className: 'ide-error-fallback-title' }, G.t('error.renderFailed')),
      React.createElement('pre', { className: 'ide-error-fallback-detail' }, String(error && error.message ? error.message : error).slice(0, 1200)),
      React.createElement('div', { className: 'ide-error-fallback-actions' },
        React.createElement(G.Button, { onClick: () => { try { G.mode.set(false) } catch { /* ignore */ } } }, G.t('app.exit')),
        React.createElement(G.Button, { onClick: () => { this.setState({ error: null }) } }, G.t('common.retry')),
      ),
    )
  }
}

/* ── 调色板 store（供 Monaco 等需要实时配色的组件订阅） ───────────────── */
const idePaletteListeners = new Set()
G.paletteStore = {
  value: null,
  set(next) {
    if (this.value === next) return
    try {
      if (this.value !== null && JSON.stringify(this.value) === JSON.stringify(next)) return
    } catch {
      /* 比较失败则照常发布 */
    }
    this.value = next
    try {
      if (window.__ideStoreLogs === undefined) window.__ideStoreLogs = 20
      if (window.__ideStoreLogs > 0) {
        window.__ideStoreLogs -= 1
        void G.api('dev.log', { message: `palette-store set listeners=${idePaletteListeners.size} isDark=${next !== null && next !== undefined && next.isDark === true} bg=${next !== null && next !== undefined ? String(next.bg) : '?'}` }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    for (const listener of [...idePaletteListeners]) {
      try {
        listener(next)
      } catch (error) {
        console.error('[ide-code] palette listener failed', error)
      }
    }
  },
  subscribe(listener) {
    idePaletteListeners.add(listener)
    // 迟到的订阅者（组件挂载顺序晚于首次发布）立即拿到当前配色，否则会一直停留在 null
    if (this.value !== null && this.value !== undefined) {
      try {
        listener(this.value)
      } catch (error) {
        console.error('[ide-code] palette subscriber failed', error)
      }
    }
    return () => idePaletteListeners.delete(listener)
  },
}

/** 按扩展名推断 Monaco language（Git Graph 打开提交内文件时用，覆盖常用类型）。 */
G.languageOfPath = function languageOfPath(path) {
  const name = String(path ?? '').split(/[\\/]/).pop() ?? ''
  const lower = name.toLowerCase()
  if (/^(?:dockerfile|containerfile)(?:$|[._-])/.test(lower)) return 'dockerfile'
  if (lower === 'makefile') return 'makefile'
  if (lower.endsWith('.blade.php')) return 'blade'
  if (lower.endsWith('.html.liquid')) return 'liquid'
  if (lower.endsWith('.j2.html')) return 'jinja'
  if (/^\.?gitignore$/i.test(lower) || /^\.env(?:\.|$)/i.test(lower)) return 'plaintext'
  /* 以点开头的 JSON/INI/R 配置文件名（Monaco/json 默认支持这些） */
  if (/^\.(?:babelrc|eslintrc|jshintrc|jscsrc|bowerrc)$/i.test(lower)) return 'json'
  if (/^\.gitconfig$/i.test(lower)) return 'ini'
  if (/^\.rprofile$/i.test(lower)) return 'r'
  const dot = lower.lastIndexOf('.')
  if (dot <= 0) return 'plaintext'
  /* 复用 shared/languages.js 的单一来源（构建时内联进客户端），不再每次调用重建 233 键映射 */
  return IDE_EXTENSION_LANGUAGE[lower.slice(dot + 1)] ?? 'plaintext'
}

/* ── 编辑器问题标记（语法错误/警告），供资源管理器 / 标签页 / 状态栏显示 ── */
const ideProblemListeners = new Set()
G.problemsStore = {
  value: {},
  set(next) {
    const value = next !== null && typeof next === 'object' ? next : {}
    try {
      if (JSON.stringify(this.value) === JSON.stringify(value)) return
    } catch {
      /* 比较失败照常发布 */
    }
    this.value = value
    for (const listener of [...ideProblemListeners]) {
      try {
        listener(value)
      } catch (error) {
        console.error('[ide-code] problems listener failed', error)
      }
    }
  },
  subscribe(listener) {
    ideProblemListeners.add(listener)
    if (this.value !== null && this.value !== undefined) {
      try {
        listener(this.value)
      } catch (error) {
        console.error('[ide-code] problems subscriber failed', error)
      }
    }
    return () => ideProblemListeners.delete(listener)
  },
}

/** 订阅当前编辑器的问题集合：{ [相对路径]: { errors, warnings } }。 */
G.useProblems = function useProblems() {
  const [problems, setProblems] = useState(() => G.problemsStore.value)
  useEffect(() => G.problemsStore.subscribe(setProblems), [])
  return problems
}

/* ── 保存流水线（本地热补丁，见 docs/KNOWN-PITFALLS.md 0.24） ──────────────
   显式 ⌘S 时依次「整理 → 自检」，任一 error 就短路写盘（不落盘、跳到第一处）。
   自动保存（700ms）与 AI/外部刷新**永不**经过这里：否则 AI 写进来的半成品会被
   整篇重排甚至被拦下，两边互相打架。
   三段各自独立开关，默认「整理开 / 自检开 / 快修关（尚未实现）」。 */
const IDE_PIPELINE_KEY = 'ide-code:save-pipeline:v1'
const IDE_PIPELINE_PREVIEW_KEY = 'ide-code:save-pipeline:previewed:v1'
const IDE_EDITOR_PREFS_KEY = 'ide-code:editor-prefs:v1'

/**
 * 编辑器显示偏好：字号 / 自动换行 / Tab 宽度。
 * tabSize 为 null 表示「自动」——沿用原来的行为（按语言默认 + 文件内容探测）；
 * 显式给了 2/4/8 才强制，探测随之关掉。
 */
G.editorPrefs = {
  normalize(raw) {
    const sizeRaw = raw?.fontSize
    const size = sizeRaw === undefined || sizeRaw === null || sizeRaw === '' ? NaN : Number(sizeRaw)
    const tabRaw = raw?.tabSize
    return {
      fontSize: Number.isFinite(size) ? Math.min(24, Math.max(10, Math.round(size))) : 13,
      wordWrap: raw?.wordWrap === true,
      tabSize: tabRaw === 2 || tabRaw === 4 || tabRaw === 8 ? tabRaw : null,
    }
  },
  read() {
    try {
      const raw = localStorage.getItem(IDE_EDITOR_PREFS_KEY)
      return G.editorPrefs.normalize(raw === null || raw === '' ? null : JSON.parse(raw))
    } catch {
      return G.editorPrefs.normalize(null)
    }
  },
  write(next) {
    const prefs = G.editorPrefs.normalize(next)
    try {
      localStorage.setItem(IDE_EDITOR_PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* 隐私模式忽略 */
    }
    return prefs
  },
  /** 换算成 Monaco updateOptions 片段：字号变了要同步 lineHeight，否则行距不跟。 */
  toOptions(prefs) {
    const p = G.editorPrefs.normalize(prefs)
    const options = {
      fontSize: p.fontSize,
      lineHeight: Math.round(p.fontSize * 1.55),
      wordWrap: p.wordWrap === true ? 'on' : 'off',
    }
    if (p.tabSize !== null) {
      options.tabSize = p.tabSize
      options.insertSpaces = true
      options.detectIndentation = false
    } else options.detectIndentation = true
    return options
  },
}
const IDE_PIPELINE_PREVIEW_LIMITS_KEY = 'ide-code:save-pipeline:limits:v1'
/* 整理会改动这么多行以上的文件，第一次先让用户看一眼再落盘：
   老项目没按 Prettier 排过，首次保存能把整篇重排成上千行 diff，淹掉真实改动。
   实测 161 个真实 PHP 文件：只按「改动 ≥40 行」判定会命中 111 个（69%），等于每次保存都弹窗；
   改成「改动 ≥200 行且 ≥全文 30%」后是 32 个（20%），首次重排照样弹，日常小改不再打扰。 */
const IDE_PIPELINE_PREVIEW_LINES = 200
const IDE_PIPELINE_PREVIEW_RATIO = 0.3
/* 自检不拦的文件：IDE 元数据文件（本来就不是可执行代码，实测 48 条全是
   `Undefined function 'PHPSTORM_META\override'` 这类噪声）、依赖目录、测试夹具。
   拦截的目的是「别把坏代码写进磁盘」，这些文件写进去也不会伤到运行中的站点。 */
const IDE_PIPELINE_SKIP_PATTERNS = [
  /\.phpstorm\.meta\.php$/i,
  /* IDE 元数据与桩文件：不是可执行代码，静态分析必然报「未定义函数/类型」，
     拦进来只会逼用户关掉整个自检。 */
  /\.meta\.php$/i,
  /_ide_helper\w*\.php$/i,
  /\.stub\.php$/i,
  /^vendor\//,
  /^node_modules\//,
  /^test\//,
  /^tests\//,
  /\/vendor\//,
  /\/node_modules\//,
  /\/test\//,
  /\/tests\//,
]
/* 保存流水线与编辑器共用 shared/languages.js 的能力矩阵（构建时已内联到同一作用域）。 */
const IDE_PIPELINE_FORMAT_LANGUAGES = IDE_FORMAT_LANGUAGE_SET
const IDE_PIPELINE_LINT_LANGUAGES = IDE_LINT_LANGUAGE_SET
const IDE_PIPELINE_EMBEDDED_LANGUAGES = IDE_EMBEDDED_LANGUAGE_SET
const IDE_PIPELINE_LSP_LANGUAGES = IDE_LSP_LANGUAGE_SET

/** 行级粗比对：行数差 + 同行内容不同。不是 LCS，只用于「改动量够不够大」的判定。 */
function ideChangedLineCount(before, after) {
  if (before === after) return 0
  const a = before.split('\n')
  const b = after.split('\n')
  let changed = Math.abs(a.length - b.length)
  const common = Math.min(a.length, b.length)
  for (let index = 0; index < common; index += 1) {
    if (a[index] !== b[index]) changed += 1
  }
  return changed
}

let ideDockerHintPromise = null

/** 相对路径是否在「自检不拦」名单里。 */
function idePipelineSkips(path) {
  return IDE_PIPELINE_SKIP_PATTERNS.some((pattern) => pattern.test(path))
}

/**
 * 错误指纹：**只用 message，不带行号**。
 *
 * 带行号看起来更精确，实测在真实项目里根本行不通：整理会把整篇重排，一条本来就有的
 * `Undefined property '$params'.` 从第 120 行挪到 137 行，行号一变就被判成「本次引入」。
 * 全项目 162 个文件里仍会拦掉 8 个，全是这种行号漂移造成的假阳性。
 *
 * 同一条消息出现多次（`resource/Channels/index.php` 有 15 条 `':' expected.`）按**条数**比：
 * 原文有几条就放行几条，多出来的才算新引入 —— 既不怕行号漂移，也不会因为「这个文件以前
 * 就有一条同类错误」而漏掉真正新增的那些。
 */
function ideErrorKey(error) {
  return String(error.message)
}

/* intelephense 在内嵌 JS/CSS 里的解析噪声：php -l 已经确认语法没问题时这类消息不可信。 */
/* `expected\b` 而不是 `expected[.,]`：intelephense 的纯语法错常常就收在消息末尾（`` `{ expected` ``、
   `':' expected` 不带句点），只认标点会漏掉一半。`Unexpected` / `unexpected token` 单独列，是因为
   case-insensitive 的 `expected\b` 匹配不到 `unexpected`（前面没有词边界）。 */
const IDE_PIPELINE_SYNTAX_NOISE = /expected\b|Unexpected|unexpected token|Parse error|syntax error|Declaration or statement|Unterminated/i

/** 用「计数差集」算出真正新增的错误：baseline 里出现过 N 次的消息，前 N 条都放行。 */
function ideFreshErrors(current, baseline) {
  const budget = new Map()
  for (const item of baseline) {
    const key = ideErrorKey(item)
    budget.set(key, (budget.get(key) ?? 0) + 1)
  }
  const fresh = []
  for (const item of current) {
    const key = ideErrorKey(item)
    const left = budget.get(key) ?? 0
    if (left > 0) budget.set(key, left - 1)
    else fresh.push(item)
  }
  return fresh
}

/**
 * 基线诊断缓存：`磁盘原文 → 整套自检结果`。
 *
 * 每次保存都要对磁盘原文跑一遍基线（用来算「本次引入」），而磁盘原文在连续保存之间
 * 通常**一个字都没变** —— 实测连按三次 ⌘S，`lsp.diagnostics` 对基线各花 1100/1093/1098ms，
 * 三次都在重复分析同一份文本（intelephense 只保留每个文档「最后一次」推送，
 * 正文与基线交替调用会互相顶掉，所以命中不了它自己的缓存）。
 * 客户端自己记住就够，键里带上路径、语言与 Docker 可用性，避免跨项目串味。
 */
const IDE_BASELINE_CACHE_LIMIT = 40
const ideBaselineCache = new Map()

/* 缓存键里塞整份原文会让每条约 PDF 大小；用长度 + 前 64 字符 + 后 32 字符做指纹，
   真撞了也只是把基线算成「上次那份文件的结果」，命中率与正确性都够用。 */
function createHashHint(text) {
  if (typeof text !== 'string') return '0'
  return `${text.length}:${text.slice(0, 64)}:${text.slice(-32)}`
}

function ideBaselineKey(root, path, language, text, lintOn, dockerOn) {
  return `${root}\u0000${path}\u0000${language}\u0000${lintOn === true ? 1 : 0}${dockerOn === true ? 1 : 0}\u0000${createHashHint(text)}`
}

function ideBaselineGet(key) {
  return ideBaselineCache.get(key)
}

function ideBaselineSet(key, errors) {
  if (ideBaselineCache.size >= IDE_BASELINE_CACHE_LIMIT) {
    /* 淘汰最旧一条而不是全清：全清会让「刚好都写满」的瞬间掉到零命中 */
    const oldest = ideBaselineCache.keys().next()
    if (oldest.done !== true) ideBaselineCache.delete(oldest.value)
  }
  ideBaselineCache.set(key, errors)
}

G.savePipeline = {
  read() {
    try {
      const raw = localStorage.getItem(IDE_PIPELINE_KEY)
      if (raw === null || raw === '') return { format: true, lint: true, auto: false }
      const parsed = JSON.parse(raw)
      return {
        format: parsed?.format !== false,
        lint: parsed?.lint !== false,
        auto: parsed?.auto === true,
      }
    } catch {
      return { format: true, lint: true, auto: false }
    }
  },
  write(next) {
    try {
      localStorage.setItem(IDE_PIPELINE_KEY, JSON.stringify({ format: next?.format !== false, lint: next?.lint !== false, auto: next?.auto === true }))
      /* 自检开关变了，缓存里的基线结果就不再代表当前口径 */
      ideBaselineCache.clear()
    } catch {
      /* 隐私模式忽略 */
    }
  },
  autoEnabled() {
    return this.read().auto === true
  },
  formatEnabled() {
    return this.read().format === true
  },
  lintEnabled() {
    return this.read().lint === true
  },
  enabled() {
    const prefs = this.read()
    return prefs.format === true || prefs.lint === true
  },
  previewKey(root, path) {
    return path === undefined ? String(root ?? '') : `${String(root ?? '')}\u0000${String(path ?? '')}`
  },
  /** 本会话是否已为「整理将产生大改动」的文件展示过预览（按工作区根 + 相对路径隔离）。 */
  previewed(root, path) {
    try {
      const legacy = path === undefined
      const target = legacy ? String(root ?? '') : String(path ?? '')
      const legacyRoot = legacy && typeof G.projectRoot === 'string' && G.projectRoot !== '' ? G.projectRoot : undefined
      const key = legacyRoot === undefined ? this.previewKey(root, path) : this.previewKey(legacyRoot, target)
      const raw = localStorage.getItem(IDE_PIPELINE_PREVIEW_KEY)
      if (raw === null || raw === '') return false
      const list = JSON.parse(raw)
      return Array.isArray(list) && (list.includes(key) || (legacy && list.includes(target)))
    } catch {
      return false
    }
  },
  markPreviewed(root, path) {
    try {
      const legacy = path === undefined
      const target = legacy ? String(root ?? '') : String(path ?? '')
      const legacyRoot = legacy && typeof G.projectRoot === 'string' && G.projectRoot !== '' ? G.projectRoot : undefined
      const key = legacyRoot === undefined ? this.previewKey(root, path) : this.previewKey(legacyRoot, target)
      const raw = localStorage.getItem(IDE_PIPELINE_PREVIEW_KEY)
      const list = raw === null || raw === '' ? [] : JSON.parse(raw)
      const next = Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item !== key && item !== target) : []
      next.push(key)
      /* 只留最近 300 个，避免 localStorage 无限增长 */
      localStorage.setItem(IDE_PIPELINE_PREVIEW_KEY, JSON.stringify(next.slice(-300)))
    } catch {
      /* ignore */
    }
  },
  /** PHP 语法检查靠 Docker 里的 `php -l`；镜像缺失时 Host 会静默返回空诊断，
     保存拦截就形同虚设。这里每会话最多探测一次 `lsp.status` 并在缺镜像时提示。 */
  async dockerHint() {
    if (ideDockerHintPromise === null) {
      ideDockerHintPromise = (async () => {
        try {
          const status = await G.api('lsp.status', {})
          const image = typeof status?.docker?.image === 'string' ? status.docker.image : ''
          /* checkedAt=0 表示本会话还没真探测过：那时 available 默认 false，不能据此断言缺镜像 */
          if (Number(status?.docker?.checkedAt) > 0 && status.docker.available === false) return image === '' ? 'php:8.1-cli' : image
          return null
        } catch {
          return null
        }
      })()
    }
    return ideDockerHintPromise
  },
  /**
   * 显式保存前的「整理 + 自检」。
   * 返回 { content, original, errors: [{line,column,message}], changedLines, preview }。
   * preview 非 null 表示改动过大且这个文件还没预览过，调用方应先弹预览、不要落盘。
   * 格式化本身失败（缺 parser 等）只跳过整理，不拦写盘；只有诊断 error 才拦。
   *
   * 拦截口径是「**本次引入**的 error」，不是「这个文件有任何 error」：
   * 实测真实项目 162 个 PHP 文件，按「有 severity=1 就拦」会拦掉 24 个（14.8%），
   * 其中绝大多数是文件本来就有的 —— `.phpstorm.meta.php` 的 `PHPSTORM_META\override()`
   * 未定义（48 条）、模板里由 `include` 注入的变量（`P1008 Undefined variable`）、
   * Swoft 的注解与魔术属性。拦这些等于逼用户关掉整个功能。
   * 所以对磁盘原文也跑一遍同一套诊断，两边都有的错误不拦。
   */
  async prepare(input) {
    const root = typeof input?.root === 'string' ? input.root : ''
    const path = typeof input?.path === 'string' ? input.path : ''
    const language = typeof input?.language === 'string' ? input.language : ''
    const original = typeof input?.content === 'string' ? input.content : ''
    /* 基线 = **磁盘上的原文**，不是编辑器缓冲。
       缓冲里已经包含用户刚敲的改动，拿它当基线等于拿自己跟自己比：
       手打一个语法错、整理又失败回落原文时，`content` 与 `original` 完全相同，
       差集把「本次引入」的错全当成既有错误放行 —— 流水线在该拦的时候反而不拦。
       调用方传 `tab.savedContent`（上次落盘内容）；取不到时退回缓冲（至少不比以前差）。 */
    const baseline = typeof input?.baseline === 'string' ? input.baseline : original
    if (root === '' || path === '') return null
    let content = original
    if (this.formatEnabled() && IDE_PIPELINE_FORMAT_LANGUAGES.has(language)) {
      try {
        const result = await G.api('format.document', { root, path, content: original })
        if (typeof result?.content === 'string' && result.content !== '') content = result.content
      } catch (error) {
        /* 该扩展名没有 parser / 语法错误：本次不整理，但不影响保存 */
        try {
          void G.api('dev.log', { message: `pipeline-format-skip path=${path} reason=${String(error?.message ?? error)}` }).catch(() => {})
        } catch {
          /* ignore */
        }
      }
    }
    /* 跑一遍三路自检，返回 [{line,column,message}]（只收 severity === 1）。 */
    /* 语义通道没给出可信结论（超时 / 索引中 / 缺服务）时置位：空列表不能当「干净」上报。 */
    let unchecked = false
    const collect = async (text) => {
      const found = []
      /* 每次 collect 自己记录通道是否不可信；只有「当前内容」那次结果影响保存提示，
         拿磁盘基线做对比那次失败不能把当前内容的结论改成未检查。 */
      let channelUnchecked = false
      const severityErrors = (list, source) => {
        if (!Array.isArray(list)) return
        for (const item of list) {
          if (item === null || typeof item !== 'object') continue
          if (Number(item.severity) !== 1) continue
          found.push({
            line: Number(item.line) || 1,
            column: Number(item.column) || 1,
            message: String(item.message ?? ''),
            code: String(item.code ?? ''),
            source,
          })
        }
      }
      /* php -l 是否跑成功、跑成功时有没有错：用来判断 intelephense 的纯语法错可不可信 */
      let phpLintOk = false
      let phpLintErrors = 0
      if (language === 'php' || language === 'javascript' || language === 'typescript') {
        try {
          const result = await G.api('lint.javascript', { root, path, language, content: text })
          if (language === 'php') {
            /* Docker 不可用或 php -l 没跑完时 `lint.javascript` 会静默返回空诊断，看起来和「php -l 通过」
               一模一样。只认宿主回报的 complete：它直接证明本次 php -l 跑成功，
               而会话级 dockerHint 缓存会漏掉中途启动 Docker 的情况。 */
            phpLintOk = result?.complete === true
            phpLintErrors = Array.isArray(result?.diagnostics) ? result.diagnostics.filter((item) => Number(item?.severity) === 1).length : 0
          }
          severityErrors(result?.diagnostics, 'php-lint')
        } catch {
          /* 诊断通道不可用不拦保存 */
        }
      }
      if (IDE_PIPELINE_LSP_LANGUAGES.has(language)) {
        try {
          const result = await G.api('lsp.diagnostics', { root, path, language, content: text })
          if (result?.checked === false) channelUnchecked = true
          const list = Array.isArray(result?.diagnostics) ? result.diagnostics : []
          /* php -l 通过时，intelephense 的「纯语法错」一律不可信：它解析整篇时会把
             `<script>` 里的 JS 一起读，遇到 `{list:"<?php … ?>"}` 这种对象字面量就报
             `':' expected.`（实测格式化把 PHP 调用拆成多行后必现，php -l 却是干净的）。
             语义错（Undefined variable/property、未知类型）照收，那些是真信号。 */
          const usable = language === 'php' && phpLintOk === true && phpLintErrors === 0
            ? list.filter((item) => IDE_PIPELINE_SYNTAX_NOISE.test(String(item?.message ?? '')) !== true)
            : list
          severityErrors(usable, 'lsp')
        } catch {
          /* 通道不可用（缺服务 / 索引中 503）：没有结论，标未检查 */
          channelUnchecked = true
        }
      }
      if (IDE_PIPELINE_EMBEDDED_LANGUAGES.has(language)) {
        try {
          const result = await G.api('embedded.diagnostics', { root, path, language, content: text })
          severityErrors(result?.diagnostics, 'embedded')
        } catch {
          /* ignore */
        }
      }
      return { found, unchecked: channelUnchecked }
    }
    let errors = []
    let existing = 0
    /* skipLint 只给「用户点了仍然保存」用：这一次不要因为自检再拦一遍 */
    if (input?.skipLint !== true && this.lintEnabled() && IDE_PIPELINE_LINT_LANGUAGES.has(language) && idePipelineSkips(path) !== true) {
      const currentResult = await collect(content)
      const current = currentResult.found
      unchecked = currentResult.unchecked
      if (current.length > 0) {
        /* 只有真的查出东西才多跑一遍基线：干净文件不该为了对比白付一次 intelephense */
        const dockerOn = (await this.dockerHint()) === null
        const cacheKey = ideBaselineKey(root, path, language, baseline, true, dockerOn)
        let baselineErrors = ideBaselineGet(cacheKey)
        if (baselineErrors === undefined) {
          const baseResult = await collect(baseline)
          baselineErrors = baseResult.found
          /* 通道不可信时这次基线只是「查到的部分」，写进缓存会让下次同一份磁盘内容命中它，
             文件里原有的错误被当成新错反复拦保存；不缓存，下次自愈。 */
          if (baseResult.unchecked !== true) ideBaselineSet(cacheKey, baselineErrors)
        }
        errors = ideFreshErrors(current, baselineErrors)
        existing = current.length - errors.length
      }
    }
    /* 改动量按「磁盘 → 将写入」算：预览要提示的是这次落盘会让文件变多少，
       不是「整理把用户刚敲的几行重排了多少」。 */
    const changedLines = ideChangedLineCount(baseline, content)
    const total = baseline.split('\n').length
    /* 界面写明「行数填 0 表示永不预览」；0 不能再当作「任意改动都预览」。 */
    const preview = this.previewLines() > 0
      && changedLines >= this.previewLines()
      && changedLines >= Math.ceil(total * this.previewRatio())
      && this.previewed(root, path) !== true
      ? { changedLines, total }
      : null
    return { content, original, errors, existing, changedLines, preview, unchecked }
  },
  /** 预览阈值：行数绝对量与占全文比例，都可在 localStorage 里覆盖（0 表示关掉预览）。 */
  previewLines() {
    return this.previewPrefs().lines
  },
  previewRatio() {
    return this.previewPrefs().ratio
  },
  previewPrefs() {
    try {
      const raw = localStorage.getItem(IDE_PIPELINE_PREVIEW_LIMITS_KEY)
      if (raw === null || raw === '') return { lines: IDE_PIPELINE_PREVIEW_LINES, ratio: IDE_PIPELINE_PREVIEW_RATIO }
      const parsed = JSON.parse(raw)
      const lines = Number(parsed?.lines)
      const ratio = Number(parsed?.ratio)
      return {
        lines: Number.isFinite(lines) && lines >= 0 ? lines : IDE_PIPELINE_PREVIEW_LINES,
        ratio: Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : IDE_PIPELINE_PREVIEW_RATIO,
      }
    } catch {
      return { lines: IDE_PIPELINE_PREVIEW_LINES, ratio: IDE_PIPELINE_PREVIEW_RATIO }
    }
  },
  writePreviewPrefs(next) {
    try {
      const lines = Number(next?.lines)
      const ratio = Number(next?.ratio)
      const value = {
        lines: Number.isFinite(lines) && lines >= 0 ? lines : IDE_PIPELINE_PREVIEW_LINES,
        ratio: Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : IDE_PIPELINE_PREVIEW_RATIO,
      }
      localStorage.setItem(IDE_PIPELINE_PREVIEW_LIMITS_KEY, JSON.stringify(value))
      return value
    } catch {
      return { lines: IDE_PIPELINE_PREVIEW_LINES, ratio: IDE_PIPELINE_PREVIEW_RATIO }
    }
  },
}
/* 测试入口：只暴露纯函数与常量，不暴露网络调用。 */
G.savePipeline.internals = Object.freeze({
  changedLineCount: ideChangedLineCount,
  errorKey: ideErrorKey,
  freshErrors: ideFreshErrors,
  syntaxNoise: IDE_PIPELINE_SYNTAX_NOISE,
  baselineCache: ideBaselineCache,
  baselineLimit: IDE_BASELINE_CACHE_LIMIT,
  resetBaselineCache: () => ideBaselineCache.clear(),
  baselineKey: ideBaselineKey,
  skips: idePipelineSkips,
  previewLines: IDE_PIPELINE_PREVIEW_LINES,
  previewRatio: IDE_PIPELINE_PREVIEW_RATIO,
  skipPatterns: IDE_PIPELINE_SKIP_PATTERNS,
  formatLanguages: IDE_PIPELINE_FORMAT_LANGUAGES,
  lintLanguages: IDE_PIPELINE_LINT_LANGUAGES,
  embeddedLanguages: IDE_PIPELINE_EMBEDDED_LANGUAGES,
})

/** 按语言给默认缩进（detectIndentation 会优先跟随文件内容）。 */
G.indentForLanguage = function indentForLanguage(language) {
  const id = typeof language === 'string' ? language.toLowerCase() : ''
  if (id === 'makefile') return { tabSize: 4, insertSpaces: false }
  if (id === 'go' || id === 'rust' || id === 'c' || id === 'cpp' || id === 'csharp' || id === 'java' || id === 'kotlin' || id === 'swift' || id === 'scala' || id === 'php' || id === 'python') {
    return { tabSize: 4, insertSpaces: true }
  }
  if (id === 'ruby' || id === 'lua' || id === 'shell') return { tabSize: 2, insertSpaces: true }
  return { tabSize: 2, insertSpaces: true }
}

/** 订阅当前实色调色板（随滑动变祖档位 / 明暗切换实时更新）。 */
G.usePalette = function usePalette() {
  const [palette, setPalette] = useState(() => G.paletteStore.value)
  useEffect(() => G.paletteStore.subscribe(setPalette), [])
  return palette
}

/** 纯函数暴露（测试/控制台排查）。 */
G.__palette = { parseCssColor: G.parseCssColor, compositeColor: G.compositeColor, resolveSolidPalette: G.resolveSolidPalette, luminance: G.luminance, store: G.paletteStore }

/* ── 小工具 ───────────────────────────────────────────────────────────── */
G.cls = (...values) => values.filter(Boolean).join(' ')
G.basename = (path) => String(path ?? '').split(/[\\/]/).filter(Boolean).at(-1) ?? ''
G.dirname = (path) => {
  const parts = String(path ?? '').split('/')
  parts.pop()
  return parts.join('/')
}
/**
 * 文件路径的父目录，保留盘符根与 POSIX 根。
 * 不能直接用 lastIndexOf('/')：`D:\notes.txt` 会切成 `D:`（Windows 上不是绝对路径），
 * `/notes.txt` 的斜杠在索引 0，旧写法会把文件本身当目录。
 */
G.parentDirOf = (value, win = false) => {
  const text = String(value ?? '')
  const normalized = win ? text.replace(/\\/g, '/') : text
  const index = normalized.lastIndexOf('/')
  if (index < 0) return text
  if (index === 0) return normalized.slice(0, 1)
  if (win && index === 2 && /^[A-Za-z]:\//.test(normalized)) return text.slice(0, 3)
  return text.slice(0, index)
}
G.joinPath = (base, name) => {
  if (!base) return name
  if (!name) return base
  return `${base.replace(/\/+$/, '')}/${name.replace(/^\/+/, '')}`
}
/** 标签被移出（删文件 / 还原改动 / 文件消失）时该丢哪些缓冲区：目标路径本身 + 目录下已打开的标签。 */
G.bufferPathsToDrop = (tabs, removedPath) => {
  const dropped = []
  for (const tab of tabs ?? []) {
    if (tab === null || typeof tab !== 'object' || typeof tab.path !== 'string') continue
    if (tab.path === removedPath || tab.path.startsWith(`${removedPath}/`)) dropped.push(tab.path)
  }
  return dropped
}
G.shortPath = (path, max = 42) => {
  const value = String(path ?? '')
  return value.length > max ? `…${value.slice(-(max - 1))}` : value
}
/** 尝试从错误里取出人类可读信息。 */
G.errorText = (error) => {
  if (error === null || error === undefined) return ''
  if (typeof error === 'string') return error
  if (typeof error.message === 'string') return error.message
  return String(error)
}

/* ── 样式 ─────────────────────────────────────────────────────────────── */
G.CSS = `
.ide-overlay-root{position:fixed;inset:0;z-index:1;display:flex;box-sizing:border-box;background:var(--ide-solid-bg, var(--dsw-alias-bg-base));pointer-events:auto;overflow:hidden}
.ide-backdrop{position:absolute;inset:0;z-index:0;overflow:hidden;pointer-events:none}

/* 终端面板：IDE编程（带皮肤背景）时和编辑器区域一样透出背景 */
.ide-termpane{background:var(--ide-bg)}
.ide-termhead{background:var(--ide-layer)}
.ide-termbody,
.ide-termview{background:transparent!important}
.ide-root[data-backdrop="on"] .ide-termpane{background:color-mix(in srgb, var(--ide-bg) 46%, transparent)}
.ide-root[data-backdrop="on"] .ide-termhead{background:color-mix(in srgb, var(--ide-layer) 64%, transparent)}
/* xterm 自带的黑色底（xterm.css 默认 .xterm-viewport{background:#000}）必须清掉，
   否则IDE编程里的终端内容区永远是黑的（外层透明也没用） */
.ide-termview .xterm,
.ide-termview .xterm .xterm-viewport,
.ide-termview .xterm .xterm-screen{background-color:transparent!important;background-image:none!important}
/* 桌宠提到覆盖层之上：同时兼容 @linxin666/dsh-pet（data-dsh-pet-root）与官方 dsh-pet（.dsh-pet-root） */
/* IDE覆盖层打开时，DSH 右侧栏被覆盖却仍参与 layout/paint；
   myrta 这类会话会给右侧栏渲染 7000+ 节点，导致编辑器滚动每帧 style/layout 50ms。 */
html[data-ide] [class*="rightbarCol"]{display:none!important}
/* 官方左侧栏折叠后仍会露出底部「更多/设置」条（class 名带构建哈希，按后缀匹配） */
html[data-ide] div[class*="_footArea"]{display:none!important}

html[data-ide] .dsh-pet-root{z-index:2147483050!important}
/* 聊天栏收起时，把覆盖层下面的官方会话（可能几千个 DOM 节点）真正隐藏，
   避免编辑器滚动时整页 layout/paint 把它一起算进去。 */
/* IDE模式下皮肤自身的粒子 canvas 不参与绘制（防止 WebGL/rAF 在覆盖层下面持续跑） */
html[data-ide] .liang-ambient{display:none!important}
/* 外部弹窗（DSH 设置等）打开时：停靠会话、IDE portal、桌宠全部降到官方弹窗之下 */
html[data-ide-external-modal] [data-ide-dock]{z-index:2!important}
html[data-ide-external-modal] #ide-portal-root{z-index:1!important}
html[data-ide-external-modal] .dsh-pet-root{z-index:2!important}
html[data-ide-external-modal] div[data-dsh-pet-root]{z-index:2!important}
/* 桌宠（@linxin666/dsh-pet）在 IDE 模式提到覆盖层之上，避免被IDE编程面板遮住 */
html[data-ide] div[data-dsh-pet-root]{position:fixed;inset:0;z-index:2147483050;pointer-events:none}
html[data-ide] div[data-dsh-pet-root] *{pointer-events:auto}
.ide-backdrop-page{position:absolute;inset:0;transition:background-color 200ms linear}
.ide-backdrop-glow{position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(ellipse 58% 72% at 78% 44%, rgba(205,142,82,0.32), rgba(120,72,42,0.12) 55%, transparent 76%),
    radial-gradient(ellipse 60% 50% at 92% 88%, rgba(150,88,52,0.22), transparent 70%),
    linear-gradient(90deg, transparent 52%, rgba(70,44,28,0.28) 100%)}
.ide-backdrop-particles{position:absolute;inset:0;pointer-events:none;width:100%;height:100%}
.ide-backdrop-portrait{position:absolute;top:50%;right:0;display:block;height:100%;width:auto;max-width:none;object-fit:contain;object-position:right center;
  transform-origin:100% 50%;pointer-events:none;transition:opacity 180ms linear;
  -webkit-mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.18) 7%, rgba(0,0,0,.6) 18%, #000 34%, #000 100%);
  mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.18) 7%, rgba(0,0,0,.6) 18%, #000 34%, #000 100%)}
.ide-backdrop-fade{position:absolute;inset:0;pointer-events:none;
  background:linear-gradient(90deg,
    var(--ide-solid-bg, #17191e) 0%,
    color-mix(in srgb, var(--ide-solid-bg, #17191e) 88%, transparent) 24%,
    color-mix(in srgb, var(--ide-solid-bg, #17191e) 46%, transparent) 48%,
    color-mix(in srgb, var(--ide-solid-bg, #17191e) 12%, transparent) 72%,
    transparent 100%)}
.ide-backdrop-portrait[data-leaving]{transition:opacity 520ms ease}
.ide-strength{display:flex;align-items:center;gap:6px;height:26px;padding:0 8px;border-radius:7px;border:1px solid var(--ide-border);
  background:var(--ide-layer2);color:var(--ide-text-dim);-webkit-app-region:no-drag;flex:0 0 auto}
/* IDE 模式下：官方 MenuSurface/Menu 弹层通过 portal 挂到 body 且自身没有 z-index，
   会被全屏覆盖层（shell.overlay 的层叠上下文）盖住——表现为弹窗被聊天框/覆盖层遮挡。
   给这些语义节点一个高于覆盖层的层级（覆盖层 z-index 20、浮动会话 2147483040）。 */
html[data-ide-usage] .ide-sidepanel .ide-panel-body{padding-bottom:calc(var(--ide-usage-height, 0px) + 4px)}
[data-ide-usage-dock="1"]{pointer-events:auto!important}
/* 停靠的侧栏 footer 里隐藏我们自己的「返回经典模式」按钮，避免与标题栏重复 */
[data-ide-foot-dock="1"] .ide-footer-action{display:none!important}
[data-ide-foot-dock="1"]{padding:0 2px!important}
html[data-ide] [data-menu-material],
html[data-ide] [role="menu"],
html[data-ide] [role="listbox"],
html[data-ide] [role="tooltip"],
html[data-ide] [role="dialog"] {
  z-index: 2147483060 !important;
}
.ide-kbd{display:inline-flex;align-items:center;justify-content:center;min-width:38px;height:22px;padding:0 7px;border-radius:6px;
  border:0.5px solid var(--ide-border-strong);background:var(--ide-solid-layer, rgba(255,255,255,0.06));
  color:var(--ide-solid-text, var(--dsw-alias-label-primary));font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ide-shortcuts-dialog{width:min(540px,94vw)}
.ide-shortcuts-dialog .ide-modal-body{max-height:min(60vh,520px);overflow:auto;padding:6px 14px}
.ide-session-backdrop{position:absolute;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;padding:20px;
  background:color-mix(in srgb, #000 42%, transparent)}
.ide-session-dialog{width:min(520px,92vw);color:var(--ide-solid-text, var(--dsw-alias-label-primary));
  background:linear-gradient(160deg, var(--ide-solid-layer2, var(--dsw-alias-bg-layer-2)) 0%, var(--ide-solid-layer, var(--dsw-alias-bg-layer-1)) 100%)}
.ide-session-dialog .ide-modal-body{max-height:min(52vh,460px);overflow:auto;gap:4px;padding:10px 12px}
.ide-session-row{display:flex;align-items:center;gap:8px;width:100%;min-width:0;height:34px;padding:0 10px;border:0;border-radius:8px;
  background:transparent;color:inherit;cursor:pointer;font-size:12.5px;text-align:left;white-space:nowrap;flex:0 0 auto}
.ide-session-row:hover{background:color-mix(in srgb, var(--ide-solid-text, #888) 9%, transparent)}
.ide-session-row[data-current]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-session-group{display:flex;flex-direction:column;padding:2px 4px}
.ide-session-group-head{display:flex;align-items:center;gap:6px;width:100%;padding:6px 8px;border:0;border-radius:7px;
  background:transparent;color:var(--ide-text-dim);cursor:pointer;font:inherit;font-size:11.5px;text-align:left}
.ide-session-group-head:hover{background:var(--ide-hover)}
.ide-session-group-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ide-text);font-weight:600}
.ide-session-group-count{font-size:10.5px;opacity:.6;font-variant-numeric:tabular-nums}
.ide-session-group[data-current] .ide-session-group-head{color:var(--ide-text)}
.ide-session-group .ide-session-row{margin-left:10px}
/* 官方同款 body 级 portal 容器（弹窗渲染到这里，天然在停靠会话之上） */
/* 层级契约（见 docs/KNOWN-PITFALLS.md）：
   1 = IDE覆盖层；2147483040 = 右侧停靠会话；2147483060 = 官方 DSH 菜单/弹窗；
   2147483100 = IDE portal（所有弹窗/菜单）；2147483200 = toast。 */
#ide-portal-root{position:fixed;inset:0;z-index:2147483100;pointer-events:none;
  /* portal 在 body 层，拿不到 .ide-root 上的主题变量；这里补齐一套（固色变量由 60-dock 同步写入 inline） */
  --ide-accent:#c0392b;--ide-accent-soft:color-mix(in srgb, var(--ide-accent) 16%, transparent);
  --ide-bg:var(--ide-solid-bg, var(--dsw-alias-bg-base, #17181c));--ide-layer:var(--ide-solid-layer, var(--dsw-alias-bg-layer-1, #1d1f24));
  --ide-layer2:var(--ide-solid-layer2, var(--dsw-alias-bg-layer-2, #23262c));
  --ide-solid-overlay-bg:var(--ide-solid-overlay, var(--dsw-alias-bg-overlay, #2a2d34));
  --ide-border:var(--dsw-alias-border-l1, rgba(255,255,255,0.1));--ide-border-strong:var(--dsw-alias-border-l2, rgba(255,255,255,0.18));
  --ide-text:var(--ide-solid-text, var(--dsw-alias-label-primary, #f4f1e8));--ide-text-dim:var(--ide-solid-text-dim, var(--dsw-alias-label-secondary, rgba(244,241,232,0.66)));
  --ide-hover:color-mix(in srgb, var(--ide-text) 7%, transparent);--ide-active:color-mix(in srgb, var(--ide-text) 11%, transparent);
  color:var(--ide-text);font-size:13px;line-height:1.45}
/* DSH(macOS) 会给 body>:not(#root) 统一加 -webkit-app-region:no-drag；
   这个全屏 portal 容器即使是空的，也会把整窗拖拽区挖掉。空的时候直接不渲染盒子。 */
#ide-portal-root:empty{display:none!important}
#ide-portal-root>*{pointer-events:auto}
/* macOS 的 MenuSurface 会在 body 追加一块同尺寸的不透明原生毛玻璃底（data-menu-backing），
   DOM 顺序在菜单表面之后；它必须始终低于菜单表面，否则同层级会盖住整个菜单内容，只剩空白底板。 */
html[data-ide] [data-menu-backing]{z-index:2147483059!important}
.ide-session-workspace-btn{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--ide-border);background:var(--ide-layer2);
  color:var(--ide-text-dim);border-radius:7px;padding:2px 8px;font:inherit;font-size:11.5px;cursor:pointer;max-width:260px}
.ide-session-workspace-btn:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-session-workspace-btn span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-session-workspace-picker{display:flex;flex-direction:column;gap:2px;padding:6px 10px;max-height:220px;overflow:auto;
  border-top:1px solid var(--ide-border);border-bottom:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-session-workspace-option{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:7px;
  background:transparent;color:var(--ide-text);font:inherit;font-size:12px;cursor:pointer;text-align:left}
.ide-session-workspace-option:hover{background:var(--ide-hover)}
.ide-session-workspace-option[data-current]{background:var(--ide-active)}
.ide-session-workspace-option-title{flex:0 0 auto;font-weight:550}
.ide-session-workspace-option-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--ide-text-dim);font-size:10.5px;text-align:right}
.ide-session-workspace{font-size:11px;color:var(--ide-text-dim);max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-session-row-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis}
.ide-session-row-when{flex:0 0 auto;font-size:10.5px;color:var(--ide-solid-text-dim, var(--dsw-alias-label-secondary));font-variant-numeric:tabular-nums}
.ide-session-row-status{width:16px;height:16px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center}
.ide-session-state-dot{position:relative;display:inline-block;width:16px;height:16px;color:var(--dsw-alias-state-idle-primary,var(--ide-solid-text-dim, #8b949e))}
.ide-session-state-dot::after{content:"";position:absolute;inset:30%;border-radius:50%;background:currentColor}
.ide-session-state-dot[data-state="done"]{color:var(--dsw-alias-state-success-primary,#3fb950)}
.ide-session-state-dot[data-state="warning"]{color:var(--dsw-alias-state-warn-primary,#d29922)}
.ide-session-state-spinner{display:inline-block;width:13px;height:13px;border-radius:50%;border:1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--ide-accent)) 22%, transparent);border-top-color:var(--dsw-alias-state-business-primary, var(--ide-accent));animation:ide-session-spin 1s linear infinite}
@keyframes ide-session-spin{to{transform:rotate(360deg)}}
.ide-strength-range{-webkit-appearance:none;appearance:none;width:86px;height:3px;border-radius:2px;margin:0;cursor:pointer;outline:none;
  background:color-mix(in srgb, var(--ide-text) 22%, transparent)}
/* 以下 3 条为其余注入点各自独有的尾巴规则；公共规则已在上面保留一份，避免整段重复注入。 */
.ide-strength-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:11px;height:11px;border-radius:50%;
  background:var(--ide-accent);border:2px solid var(--ide-layer);box-shadow:0 1px 3px color-mix(in srgb, #000 30%, transparent);cursor:grab}
.ide-strength-range:active::-webkit-slider-thumb{cursor:grabbing}
.ide-strength-value{font-size:10.5px;min-width:30px;text-align:right;font-variant-numeric:tabular-nums}
.ide-strength-range{
  -webkit-mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.12) 6%, rgba(0,0,0,.55) 16%, #000 34%, #000 100%);
  mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.12) 6%, rgba(0,0,0,.55) 16%, #000 34%, #000 100%)}
.ide-blame-inline{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--ide-text-dim);opacity:0.55;pointer-events:none;margin-left:18px}
.ide-backdrop-scrim{position:absolute;inset:0;
  background:linear-gradient(90deg, var(--liang-mask-strong, transparent) 0%, var(--liang-mask-soft, transparent) 38%, transparent 66%),
             linear-gradient(var(--liang-mask-base, transparent), var(--liang-mask-base, transparent))}
.ide-shell{position:relative;z-index:1;flex:1 1 auto;display:flex;flex-direction:column;height:100%;min-height:0;width:100%;min-width:0}
.ide-markdown-toggle{position:absolute;top:8px;right:12px;z-index:6;display:inline-flex;align-items:center;gap:5px;
  padding:4px 10px;border:1px solid var(--ide-border);border-radius:6px;background:var(--ide-layer);color:var(--ide-text);
  font:inherit;font-size:12px;line-height:18px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.18)}
.ide-markdown-toggle:hover{background:var(--ide-hover);border-color:var(--ide-border-strong)}
.ide-markdown-preview{position:absolute;inset:0;overflow:auto;background:var(--ide-bg)}
.ide-markdown-body{max-width:900px;margin:0 auto;padding:40px 32px 64px;color:var(--ide-text);font-size:14px;line-height:1.7;word-wrap:break-word}
.ide-markdown-body h1,.ide-markdown-body h2,.ide-markdown-body h3,.ide-markdown-body h4,.ide-markdown-body h5,.ide-markdown-body h6{margin:1.3em 0 .55em;line-height:1.3;font-weight:650}
.ide-markdown-body h1{font-size:1.8em;padding-bottom:.25em;border-bottom:1px solid var(--ide-border)}
.ide-markdown-body h2{font-size:1.4em;padding-bottom:.2em;border-bottom:1px solid var(--ide-border)}
.ide-markdown-body h3{font-size:1.18em}.ide-markdown-body h4{font-size:1.05em}
.ide-markdown-body p{margin:.65em 0}
.ide-markdown-body a{color:var(--ide-accent);text-decoration:underline;text-underline-offset:2px}
.ide-markdown-body code{padding:.12em .35em;border-radius:4px;background:var(--ide-layer2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}
.ide-markdown-body pre{margin:.8em 0;padding:12px 14px;overflow:auto;border:1px solid var(--ide-border);border-radius:6px;background:var(--ide-layer)}
.ide-markdown-body pre code{padding:0;background:transparent;font-size:12.5px;line-height:1.55}
.ide-markdown-body blockquote{margin:.8em 0;padding:.15em 0 .15em 1em;border-left:3px solid var(--ide-border-strong);color:var(--ide-text-dim)}
.ide-markdown-body ul,.ide-markdown-body ol{margin:.5em 0;padding-left:1.7em}
.ide-markdown-body li{margin:.25em 0}.ide-markdown-body li>p{margin:.25em 0}
.ide-markdown-body img{max-width:100%;height:auto;border-radius:4px;vertical-align:middle}
.ide-markdown-body table{margin:.8em 0;border-collapse:collapse;display:block;max-width:100%;overflow:auto}
.ide-markdown-body th,.ide-markdown-body td{padding:6px 12px;border:1px solid var(--ide-border);text-align:left}
.ide-markdown-body th{background:var(--ide-layer);font-weight:600}
.ide-markdown-body hr{margin:1.2em 0;border:0;border-top:1px solid var(--ide-border)}
.ide-markdown-body input[type=checkbox]{margin:0 .35em 0 -.1em;vertical-align:middle}
html[data-windows-titlebar] .ide-overlay-root{padding-top:var(--dsh-windows-titlebar-height,0px)}
.ide-root{--ide-accent:#c0392b;--ide-accent-soft:color-mix(in srgb, var(--ide-accent) 16%, transparent);
  --ide-success:var(--dsw-alias-state-success-primary, #3fb950);--ide-warning:var(--dsw-alias-state-warn-primary, #d29922);
  --ide-error:var(--dsw-alias-state-error-primary, #f85149);--ide-info:var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #58a6ff));
  --ide-add:var(--ide-success);--ide-del:var(--ide-error);--ide-selected:color-mix(in srgb, var(--ide-accent) 16%, transparent);
  --ide-on-accent:#fff;
  --ide-bg:var(--ide-solid-bg, var(--dsw-alias-bg-base));--ide-layer:var(--ide-solid-layer, var(--dsw-alias-bg-layer-1));--ide-layer2:var(--ide-solid-layer2, var(--dsw-alias-bg-layer-2));
  --ide-solid-overlay-bg:var(--ide-solid-overlay, var(--dsw-alias-bg-overlay));
  --ide-border:var(--dsw-alias-border-l1);--ide-border-strong:var(--dsw-alias-border-l2);
  --ide-text:var(--dsw-alias-label-primary);--ide-text-dim:var(--dsw-alias-label-secondary);
  --ide-hover:color-mix(in srgb, var(--ide-text) 7%, transparent);
  --ide-active:color-mix(in srgb, var(--ide-text) 11%, transparent);
  position:relative;display:flex;flex-direction:column;height:100%;min-height:0;width:100%;overflow:hidden;
  /* DSH(macOS) 把窗口顶部设为原生拖拽区；不显式 no-drag 时，activity bar 第一个按钮的点击会被拖拽区吞掉。
     窗口拖动仍由子元素 .ide-titlebar 的 drag 负责。 */
  -webkit-app-region:no-drag;
  background:var(--ide-bg);color:var(--ide-text);font-size:13px;line-height:1.45}
.ide-root *{box-sizing:border-box}
.ide-root button{font:inherit;color:inherit}
.ide-titlebar{display:flex;align-items:center;gap:10px;height:44px;padding:0 10px 0 14px;flex:0 0 auto;
  border-bottom:1px solid var(--ide-border);background:var(--ide-layer);-webkit-app-region:drag}
html[data-platform=darwin] .ide-titlebar{height:48px;padding-left:86px}
html[data-platform=darwin][data-fullscreen] .ide-titlebar{height:44px;padding-left:16px}
.ide-titlebar button,.ide-titlebar input,.ide-titlebar .ide-project,.ide-titlebar-action{-webkit-app-region:no-drag}
.ide-brand{display:flex;align-items:center;gap:8px;min-width:0}
.ide-brand-logo{width:24px;height:24px;flex:0 0 auto}
.ide-brand-name{font-weight:650;font-size:14px;letter-spacing:.02em;white-space:nowrap}
.ide-build-tag{font-size:9.5px;color:var(--ide-text-dim);opacity:.6;letter-spacing:.3px;flex:0 0 auto}
.ide-brand-sub{font-size:10px;letter-spacing:.18em;color:var(--ide-text-dim);white-space:nowrap}
.ide-project{appearance:none;border:0;background:transparent;font:inherit;color:inherit;cursor:pointer}
.ide-project:hover{background:var(--ide-hover)}
.ide-workspace-row{height:auto;min-height:38px;padding:5px 8px}
.ide-workspace-title{display:block;font-size:12px;line-height:1.3}
.ide-workspace-path{display:block;font-size:10.5px;color:var(--ide-text-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-project{display:flex;align-items:center;gap:6px;min-width:0;margin-left:6px;padding:3px 9px;border-radius:7px;
  border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text-dim);font-size:12px}
.ide-project-name{color:var(--ide-text);font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.ide-titlebar-spacer{flex:1 1 auto}
.ide-titlebar-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.ide-body{flex:1 1 auto;display:flex;min-height:0;min-width:0;position:relative}
.ide-activity{flex:0 0 48px;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 0;
  border-right:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-activity-btn{width:38px;height:38px;border:0;border-radius:9px;background:transparent;color:var(--ide-text-dim);
  display:flex;align-items:center;justify-content:center;cursor:pointer;position:relative}
.ide-activity-btn:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-activity-btn[data-active]{background:var(--ide-active);color:var(--ide-text)}
.ide-activity-btn[data-active]:before{content:"";position:absolute;left:-5px;top:9px;bottom:9px;width:3px;border-radius:2px;background:var(--ide-accent)}
.ide-activity-fill{flex:1 1 auto}
.ide-sidepanel{flex:0 0 auto;display:flex;flex-direction:column;min-width:0;border-right:1px solid var(--ide-border);background:var(--ide-bg)}
.ide-panel-head{display:flex;align-items:center;gap:6px;height:34px;padding:0 6px 0 12px;flex:0 0 auto;
  font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ide-text-dim);border-bottom:1px solid var(--ide-border)}
.ide-panel-head-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-panel-body{flex:1 1 auto;overflow:auto;min-height:0}
.ide-iconbtn{width:32px;height:32px;border:0;border-radius:6px;background:transparent;color:var(--ide-text-dim);
  display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 auto}
.ide-iconbtn:hover:not([aria-disabled="true"]){background:var(--ide-hover);color:var(--ide-text)}
.ide-iconbtn[data-active]{background:var(--ide-active);color:var(--ide-text)}
.ide-iconbtn:disabled,.ide-iconbtn[aria-disabled="true"]{opacity:.4;cursor:default}
.ide-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 11px;border-radius:7px;cursor:pointer;
  border:1px solid var(--ide-border-strong);background:var(--ide-layer2);color:var(--ide-text);font-size:12px;white-space:nowrap}
.ide-btn:hover{border-color:var(--ide-accent);color:var(--ide-text)}
.ide-btn[data-primary]{background:var(--ide-accent);border-color:var(--ide-accent);color:var(--ide-on-accent)}
.ide-btn[data-primary]:hover{background:color-mix(in srgb, var(--ide-accent) 86%, #000)}
.ide-btn:disabled{opacity:.5;cursor:default}
.ide-main{flex:1 1 auto;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ide-bg)}
.ide-main-row{flex:1 1 auto;display:flex;min-height:0;min-width:0}
.ide-editor-area{flex:1 1 auto;display:flex;flex-direction:column;min-width:0;min-height:0}
.ide-tabs{display:flex;align-items:stretch;height:36px;flex:0 0 auto;overflow-x:auto;overflow-y:hidden;
  border-bottom:1px solid var(--ide-border);background:var(--ide-layer);scrollbar-width:none}
.ide-tabs::-webkit-scrollbar{display:none}
.ide-nav-btns{display:flex;align-items:center;gap:2px;padding:0 4px;border-right:1px solid var(--ide-border);
  flex:0 0 auto;position:sticky;left:0;z-index:1;background:var(--ide-layer)}
.ide-nav-btn{width:24px;height:24px}
.ide-nav-btn:disabled{opacity:.3;cursor:default}
.ide-tab{display:flex;align-items:center;gap:7px;padding:0 8px 0 12px;border:0;border-right:1px solid var(--ide-border);
  background:transparent;color:var(--ide-text-dim);cursor:pointer;font-size:12px;white-space:nowrap;max-width:220px;flex:0 0 auto}
.ide-tab:hover{background:var(--ide-hover)}
.ide-tab[data-active]{background:var(--ide-bg);color:var(--ide-text);box-shadow:inset 0 2px 0 var(--ide-accent)}
.ide-tab-name{overflow:hidden;text-overflow:ellipsis}
/* VS Code 式「临时打开/预览」标签：斜体；双击/编辑后转正体 */
.ide-tab[data-preview] .ide-tab-name{font-style:italic}
.ide-tab-dot{width:7px;height:7px;border-radius:50%;background:var(--ide-accent);flex:0 0 auto}
.ide-tab-close{width:18px;height:18px;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;
  display:flex;align-items:center;justify-content:center;opacity:.65;flex:0 0 auto}
.ide-tab-close:hover{background:var(--ide-active);opacity:1}
.ide-breadcrumb{display:flex;align-items:center;gap:4px;height:26px;padding:0 12px;flex:0 0 auto;font-size:11.5px;color:var(--ide-text-dim);
  border-bottom:1px solid var(--ide-border);overflow:hidden;white-space:nowrap}
.ide-breadcrumb b{font-weight:500;color:var(--ide-text)}
.ide-editor-host{flex:1 1 auto;position:relative;min-height:0;min-width:0;overflow:hidden}
.ide-def-link{text-decoration:underline;text-decoration-color:var(--ide-accent);text-decoration-thickness:1px;text-underline-offset:2px;cursor:pointer}
/* Cmd 悬停：只变正经链接蓝，不下划线、不弹框 */
.ide-def-link-color{color:var(--ide-info)!important;text-decoration:none!important;cursor:pointer}
.monaco-editor.ide-def-hover .view-lines{cursor:pointer}
.ide-editor-fallback{position:absolute;inset:0;overflow:auto;margin:0;padding:14px 18px;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;tab-size:2}
.ide-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;height:100%;padding:28px;
  color:var(--ide-text-dim);text-align:center}
.ide-empty-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;margin-top:4px}
.ide-empty-title{font-size:14px;font-weight:600;color:var(--ide-text)}
.ide-empty-hint{font-size:12px;max-width:340px;line-height:1.6}
.ide-seal{width:54px;height:54px;opacity:.85}
.ide-chatpane{flex:0 0 auto;display:flex;flex-direction:column;min-width:0;border-left:1px solid var(--ide-border);background:var(--ide-bg);position:relative}
.ide-root[data-backdrop="on"] .ide-chatpane:before{content:"";position:absolute;inset:0;pointer-events:none;z-index:0;
  background:linear-gradient(90deg, color-mix(in srgb, var(--ide-bg) 62%, transparent) 0%, color-mix(in srgb, var(--ide-bg) 18%, transparent) 46%, transparent 100%)}
.ide-root[data-backdrop="on"] .ide-chatdock{position:relative;z-index:1}
.ide-statusbar{display:flex;align-items:center;gap:10px;height:24px;min-height:24px;padding:0 8px;flex:0 0 auto;overflow:hidden;
  border-top:1px solid var(--ide-border);background:var(--ide-layer);font-size:11px;color:var(--ide-text-dim);white-space:nowrap}
.ide-statusbar-group{display:flex;align-items:center;gap:10px;min-width:0}
.ide-statusbar-left{flex:0 1 auto}
.ide-statusbar-right{flex:0 1 auto;justify-content:flex-end;overflow:hidden}
.ide-status-item{display:inline-flex;align-items:center;gap:4px;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ide-status-fill{flex:1 1 auto}
.ide-status-trigger{border:0;border-radius:5px;background:transparent;color:inherit;font:inherit;cursor:pointer;padding:0 5px;height:20px}
.ide-status-trigger:hover,.ide-status-trigger[data-active]{background:var(--ide-hover);color:var(--ide-text)}
.ide-splitter{flex:0 0 5px;cursor:col-resize;background:transparent;position:relative;z-index:2}
.ide-splitter:after{content:"";position:absolute;top:0;bottom:0;left:2px;width:1px;background:var(--ide-border)}
.ide-splitter:hover:after,.ide-splitter[data-dragging]:after{background:var(--ide-accent);width:2px;left:1.5px}
.ide-hsplitter{flex:0 0 5px;cursor:row-resize;position:relative}
.ide-hsplitter:after{content:"";position:absolute;left:0;right:0;top:2px;height:1px;background:var(--ide-border)}
.ide-hsplitter:hover:after{background:var(--ide-accent);height:2px;top:1.5px}
.ide-tree{display:flex;flex-direction:column;padding:4px 0}
.ide-tree-row{display:flex;align-items:center;gap:5px;height:24px;padding:0 8px 0 8px;border:0;background:transparent;
  color:var(--ide-text);cursor:pointer;text-align:left;font-size:12.5px;white-space:nowrap;min-width:0;width:100%}
.ide-tree-row:hover{background:var(--ide-hover)}
.ide-tree-row[data-selected]{background:var(--ide-active)}
.ide-tree-row[data-drop]{background:color-mix(in srgb, var(--ide-accent) 18%, transparent);outline:1px dashed var(--ide-accent);outline-offset:-1px;border-radius:6px}
.ide-panel-body[data-drop-root]{box-shadow:inset 0 0 0 2px color-mix(in srgb, var(--ide-accent) 55%, transparent)}
.ide-tree-row[data-kind="dir"]{color:var(--ide-text)}
.ide-tree-row[data-drop]{background:color-mix(in srgb, var(--ide-accent) 22%, transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--ide-accent) 60%, transparent)}
.ide-tree-name{overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
.ide-explorer-notice{margin:4px 10px 0;padding:3px 8px;border-radius:6px;font-size:11px;line-height:1.5;color:var(--ide-text);
  background:color-mix(in srgb, var(--ide-accent) 14%, transparent);border:0.5px solid color-mix(in srgb, var(--ide-accent) 40%, transparent);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* ── 搜索面板（全局文本搜索） ───────────────────────────────────────── */
.ide-search-bar{display:flex;flex-direction:column;gap:6px;padding:6px 8px;border-bottom:1px solid var(--ide-border);flex:0 0 auto}
.ide-search-input-wrap{display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border-radius:7px;border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text-dim)}
.ide-search-input-wrap:focus-within{border-color:var(--ide-accent)}
.ide-search-input{flex:1 1 auto;min-width:0;height:100%;border:0;background:transparent;color:var(--ide-text);font-size:12px;outline:none}
.ide-search-input::placeholder{color:var(--ide-text-dim)}
.ide-search-toggles{display:flex;align-items:center;gap:5px;min-height:22px}
.ide-search-toggle{height:22px;min-width:25px;padding:0 5px;border-radius:5px;border:1px solid var(--ide-border);background:transparent;color:var(--ide-text-dim);font:600 11px ui-monospace,Menlo,Consolas,monospace;cursor:pointer}
.ide-search-toggle:hover{color:var(--ide-text);background:var(--ide-hover)}
.ide-search-toggle[data-active]{background:var(--ide-accent);border-color:var(--ide-accent);color:var(--ide-on-accent)}
.ide-search-summary{margin-left:auto;font-size:11px;color:var(--ide-text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-search-file{margin:0 6px}
.ide-search-file-head{display:flex;align-items:center;gap:5px;width:100%;height:24px;padding:0 6px;border:0;background:transparent;color:var(--ide-text);border-radius:5px;cursor:pointer;text-align:left}
.ide-search-file-head:hover{background:var(--ide-hover)}
.ide-search-file-toggle{flex:1 1 auto;display:flex;align-items:center;gap:5px;min-width:0;height:24px;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left}
.ide-search-file-name{flex:0 0 auto;max-width:55%;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-search-file-dir{flex:1 1 auto;min-width:0;font-size:10.5px;color:var(--ide-text-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-search-file-count{flex:0 0 auto;font-size:10.5px;color:var(--ide-text-dim);border:1px solid var(--ide-border);border-radius:999px;padding:0 6px;line-height:15px}
.ide-search-match{display:flex;align-items:baseline;gap:8px;width:100%;padding:2px 6px 2px 24px;border:0;background:transparent;color:var(--ide-text-dim);cursor:pointer;border-radius:5px;text-align:left}
.ide-search-match:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-search-line{flex:0 0 auto;min-width:24px;text-align:right;font:11px ui-monospace,Menlo,Consolas,monospace;opacity:.65}
.ide-search-text{flex:1 1 auto;min-width:0;font:11.5px ui-monospace,Menlo,Consolas,monospace;white-space:pre;overflow:hidden;text-overflow:clip}
.ide-search-hit{background:color-mix(in srgb, var(--ide-accent) 38%, transparent);color:var(--ide-text);border-radius:2px;padding:0 1px}
.ide-search-replace-row{margin-top:0}
.ide-search-actions{display:flex;align-items:center;gap:6px;margin-top:6px}
.ide-search-action{height:24px;padding:0 9px;border-radius:6px;border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text);font-size:11.5px;cursor:pointer}
.ide-search-action:hover:not(:disabled){border-color:var(--ide-accent)}
.ide-search-action:disabled{opacity:.5;cursor:default}
.ide-search-action[data-primary]{background:var(--ide-accent);border-color:var(--ide-accent);color:var(--ide-on-accent)}
.ide-search-confirm{margin:6px 8px 0;padding:7px 9px;border-radius:7px;border:1px solid var(--ide-accent);background:color-mix(in srgb, var(--ide-accent) 12%, transparent);font-size:11.5px;line-height:1.55;color:var(--ide-text)}
.ide-search-confirm-actions{display:flex;justify-content:flex-end;gap:6px;margin-top:6px}
.ide-search-error{margin:6px 8px 0;padding:5px 9px;border-radius:7px;font-size:11.5px;color:var(--dsw-alias-state-error-primary);border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)}
.ide-search-file-replace{position:relative;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin-left:2px;border-radius:4px;color:var(--ide-text-dim);cursor:pointer}
.ide-search-file-replace:hover{background:var(--ide-active);color:var(--ide-text)}
.ide-search-file-replace{opacity:0;transition:opacity .12s ease}
.ide-search-file-head:hover .ide-search-file-replace,.ide-search-file-head:focus-within .ide-search-file-replace{opacity:1}
.ide-search-match{min-height:23px;align-items:center}
.ide-search-match-actions{display:none;flex:0 0 auto;align-items:center;gap:4px;margin-left:auto}
.ide-search-match:hover .ide-search-match-actions,.ide-search-match:focus-within .ide-search-match-actions{display:flex}
.ide-search-row-action{position:relative;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:4px;color:var(--ide-text-dim);cursor:pointer}
.ide-search-row-action:hover{background:var(--ide-active);color:var(--ide-text)}
.ide-search-file-replace:focus-visible,.ide-search-file-dismiss:focus-visible,.ide-search-row-action:focus-visible{outline:2px solid var(--ide-accent);outline-offset:1px}
.ide-search-file-replace:after,.ide-search-file-dismiss:after,.ide-search-row-action:after{content:"";position:absolute;inset:-5px}
.ide-search-filter{display:flex;flex-direction:column;gap:3px;margin-top:5px}
.ide-search-filter-label{font-size:10.5px;color:var(--ide-text-dim)}
.ide-search-filter-input{width:100%;height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text);font-size:11.5px;outline:none}
.ide-search-filter-input:focus{border-color:var(--ide-accent)}
.ide-search-filter-input::placeholder{color:var(--ide-text-dim)}
.ide-search-summarybar{display:flex;align-items:center;gap:8px}
.ide-search-summarybar .ide-search-summary{flex:1 1 auto;margin-left:0}
.ide-search-summarybar .ide-search-link{flex:0 0 auto}
.ide-tip{position:fixed;z-index:2147483600;max-width:320px;padding:4px 8px;border-radius:5px;background:var(--ide-solid-overlay-bg);color:var(--ide-text);border:1px solid var(--ide-border-strong);font-size:11px;line-height:1.45;white-space:normal;pointer-events:none;box-shadow:0 4px 14px color-mix(in srgb, #000 40%, transparent)}
.ide-hover-tip{overflow-wrap:anywhere;word-break:break-word}
.ide-search-file-dismiss{position:relative;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin-left:2px;border-radius:4px;color:var(--ide-text-dim);cursor:pointer;opacity:0;transition:opacity .12s ease}
.ide-search-file-head:hover .ide-search-file-dismiss,.ide-search-file-head:focus-within .ide-search-file-dismiss{opacity:1}
.ide-search-file-dismiss:hover{background:var(--ide-active);color:var(--ide-text)}
.ide-search-link{border:0;background:transparent;color:var(--ide-accent);font-size:11px;cursor:pointer;padding:0}
.ide-search-link:hover{text-decoration:underline}
.ide-problems-count{flex:0 0 auto;font-size:11px;font-weight:600;padding:0 4px}
.ide-problems-file{margin:2px 6px 6px}
.ide-problems-file-head{display:flex;align-items:center;gap:5px;height:22px;padding:0 4px;border-radius:5px;color:var(--ide-text-dim)}
.ide-problems-file-name{flex:0 0 auto;max-width:55%;font-size:12px;font-weight:600;color:var(--ide-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-problems-file-dir{flex:1 1 auto;min-width:0;font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-problems-item{display:flex;align-items:center;gap:6px;width:100%;min-height:23px;padding:2px 6px 2px 18px;border:0;background:transparent;color:var(--ide-text-dim);cursor:pointer;border-radius:5px;text-align:left}
.ide-problems-item:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-problems-line{flex:0 0 auto;font-size:10.5px;font-variant-numeric:tabular-nums;min-width:22px;text-align:right;opacity:.75}
.ide-problems-message{flex:1 1 auto;min-width:0;font-size:11.5px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.ide-tree-chevron{width:14px;flex:0 0 auto;opacity:.7;display:flex;align-items:center;justify-content:center}
.ide-tree-icon{width:15px;flex:0 0 auto;opacity:.85;display:flex;align-items:center;justify-content:center}
.ide-tree-badge{font-size:10px;color:var(--ide-accent);flex:0 0 auto;font-weight:600}
.ide-panel-section{display:flex;flex-direction:column;padding:8px 10px;gap:8px}
.ide-row{display:flex;align-items:center;gap:8px;min-width:0}
.ide-input{width:100%;min-width:0;height:28px;padding:0 9px;border-radius:7px;border:1px solid var(--ide-border-strong);
  background:var(--ide-layer);color:var(--ide-text);font:inherit;font-size:12px;outline:none}
.ide-input:focus{border-color:var(--ide-accent)}
.ide-input::placeholder{color:var(--ide-text-dim)}
.ide-textarea{width:100%;min-height:64px;resize:vertical;padding:7px 9px;border-radius:7px;border:1px solid var(--ide-border-strong);
  background:var(--ide-layer);color:var(--ide-text);font:inherit;font-size:12px;outline:none}
.ide-textarea:focus{border-color:var(--ide-accent)}
.ide-git-change{display:flex;align-items:center;gap:7px;height:26px;padding:0 8px;border-radius:6px;min-width:0}
.ide-git-open{display:flex;align-items:center;gap:7px;flex:1 1 auto;height:100%;min-width:0;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ide-git-open:focus-visible{outline:2px solid var(--ide-accent);outline-offset:-2px}
.ide-git-change:hover{background:var(--ide-hover)}
.ide-git-status{width:15px;flex:0 0 auto;text-align:center;font-weight:700;font-size:11px;color:var(--ide-accent)}
.ide-git-status[data-kind="D"]{color:var(--dsw-alias-state-error-primary)}
.ide-git-status[data-kind="U"],.ide-git-status[data-kind="??"]{color:var(--dsw-alias-state-success-primary)}
.ide-git-path{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;direction:rtl;text-align:left}
.ide-git-repos{border-bottom:1px solid var(--ide-border);padding:4px 6px 6px;flex:0 0 auto}
.ide-git-repos-head{display:flex;align-items:center;justify-content:space-between;padding:2px 4px 4px;font-size:11px;font-weight:600;color:var(--ide-text-dim)}
.ide-git-repos-list{display:flex;flex-direction:column;gap:1px;max-height:min(30vh,220px);overflow:auto}
.ide-git-repo-row{display:flex;align-items:center;gap:7px;width:100%;height:30px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:var(--ide-text);font:inherit;font-size:12px;cursor:pointer;text-align:left;min-width:0}
.ide-git-repo-row:hover{background:var(--ide-hover)}
.ide-git-repo-row[data-active]{background:var(--ide-active)}
.ide-git-repo-meta{display:flex;flex-direction:column;min-width:0;flex:1 1 auto;line-height:1.25}
.ide-git-repo-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.ide-git-repo-branch{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--ide-text-dim)}
.ide-git-repo-sync{flex:0 0 auto;font-size:10.5px;color:var(--ide-text-dim);font-variant-numeric:tabular-nums}
.ide-badge{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 5px;border-radius:9px;
  background:var(--ide-accent);color:var(--ide-on-accent);font-size:10px;font-weight:700}
.ide-ssh-host{display:flex;align-items:center;gap:8px;height:30px;padding:0 10px;cursor:pointer;border-radius:6px;min-width:0}
.ide-ssh-host:hover{background:var(--ide-hover)}
.ide-ssh-alias{font-weight:600;font-size:12px;white-space:nowrap}
.ide-ssh-hostname{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ide-text-dim);font-size:11px;direction:rtl;text-align:left}
.ide-hint{font-size:11px;color:var(--ide-text-dim);line-height:1.6}
.ide-error-fallback{position:absolute;inset:0;z-index:130;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:40px;
  background:var(--ide-solid-bg, #17191e);color:var(--ide-solid-text, #e8eaed);text-align:center}
.ide-error-fallback-title{font-size:14px;font-weight:600}
.ide-error-fallback-detail{max-width:min(720px,90vw);max-height:40vh;overflow:auto;margin:0;padding:10px 12px;border-radius:8px;border:1px solid var(--ide-border-strong);
  background:var(--ide-solid-layer2, #23252a);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;text-align:left;white-space:pre-wrap}
.ide-error-fallback-actions{display:flex;gap:10px}
/* Monaco diff 的红绿兜底：直接覆盖差异行/字符的 class，不依赖主题 token（皮肤可能覆盖变量）。 */
.ide-root .monaco-diff-editor .line-insert{background-color:color-mix(in srgb, var(--ide-add) 42%, transparent)!important}
.ide-root .monaco-diff-editor .line-delete{background-color:color-mix(in srgb, var(--ide-del) 42%, transparent)!important}
.ide-root .monaco-diff-editor .char-insert{background-color:color-mix(in srgb, var(--ide-add) 62%, transparent)!important;border-radius:2px}
.ide-root .monaco-diff-editor .char-delete{background-color:color-mix(in srgb, var(--ide-del) 62%, transparent)!important;border-radius:2px}
.ide-root .monaco-diff-editor .gutter-insert{background-color:color-mix(in srgb, var(--ide-add) 85%, transparent)!important}
.ide-root .monaco-diff-editor .gutter-delete{background-color:color-mix(in srgb, var(--ide-del) 85%, transparent)!important}
.ide-root .monaco-diff-editor .inline-deleted-margin-view-zone{background-color:color-mix(in srgb, var(--ide-del) 28%, transparent)!important}
.ide-root .monaco-diff-editor .inline-deleted-text{background-color:color-mix(in srgb, var(--ide-del) 42%, transparent)!important}
.ide-graph-view{position:absolute;inset:0;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ide-bg,#111)}
.ide-graph-head{display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;flex:0 0 auto;border-bottom:0.5px solid var(--ide-border);font-size:12px}
.ide-graph-branch{display:inline-flex;align-items:center;gap:4px;color:var(--ide-text-dim);font-size:11.5px}
.ide-graph-loading{display:flex;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--ide-text-dim);font-size:12px}
.ide-graph-detail{display:flex;align-items:center;gap:10px;flex:0 0 auto;padding:6px 12px;border-bottom:0.5px solid var(--ide-border);font-size:11.5px;background:var(--ide-solid-layer, rgba(255,255,255,0.04))}
.ide-graph-detail-hash{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ide-accent)}
.ide-graph-detail-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-graph-split{flex:1 1 auto;min-height:0;display:flex;align-items:stretch}
.ide-graph-body{flex:1 1 auto;min-width:0;min-height:0;overflow:auto}
.ide-graph-aside{flex:0 0 340px;min-width:0;border-left:0.5px solid var(--ide-border);display:flex;flex-direction:column;min-height:0;overflow:auto}
.ide-graph-aside-empty{padding:16px 14px;color:var(--ide-text-dim);font-size:12px}
.ide-graph-commit{padding:10px 12px 8px;border-bottom:0.5px solid var(--ide-border);display:flex;flex-direction:column;gap:6px}
.ide-graph-commit-subject{font-size:13px;line-height:1.4;word-break:break-word}
.ide-graph-commit-meta{display:flex;flex-wrap:wrap;gap:8px;font-size:11px;color:var(--ide-text-dim)}
.ide-graph-commit-meta code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ide-accent)}
.ide-graph-commit-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ide-graph-files-head{display:flex;align-items:center;gap:6px;padding:8px 12px 4px;font-size:11.5px;color:var(--ide-text-dim)}
.ide-graph-files-count{padding:0 6px;border-radius:8px;background:color-mix(in srgb, var(--ide-accent) 18%, transparent);color:var(--ide-accent);font-size:10.5px}
.ide-graph-files{display:flex;flex-direction:column;padding:2px 6px 10px}
.ide-graph-file{display:flex;align-items:center;gap:8px;appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;
  font:inherit;font-size:12px;padding:4px 6px;border-radius:6px;text-align:left;min-width:0}
.ide-graph-file:hover{background:var(--ide-hover, rgba(255,255,255,0.06))}
.ide-graph-file-status{flex:0 0 16px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--ide-text-dim)}
.ide-graph-file-status[data-kind="A"]{color:var(--ide-success)}
.ide-graph-file-status[data-kind="D"]{color:var(--ide-error)}
.ide-graph-file-status[data-kind="M"]{color:var(--ide-warning)}
.ide-graph-file-status[data-kind="R"]{color:var(--ide-info)}
.ide-graph-file-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-graph-row{display:flex;align-items:center;gap:8px;height:26px;padding:0 10px;cursor:pointer;font-size:12px;white-space:nowrap}
.ide-graph-row:hover{background:var(--ide-hover, rgba(255,255,255,0.05))}
.ide-graph-row[data-selected]{background:var(--ide-selected)}
.ide-graph-svg{flex:0 0 auto;display:inline-flex;height:26px}
.ide-graph-refs{display:inline-flex;gap:4px;flex:0 0 auto;max-width:40%;overflow:hidden}
.ide-graph-ref{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;font-size:10.5px;
  border:0.5px solid color-mix(in srgb, var(--ide-accent) 45%, transparent);color:var(--ide-accent);white-space:nowrap}
.ide-graph-ref[data-current]{background:color-mix(in srgb, var(--ide-accent) 18%, transparent)}
.ide-graph-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ide-graph-meta{flex:0 0 auto;font-size:11px;color:var(--ide-text-dim)}
.ide-history-view{position:absolute;inset:0;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ide-bg,#111)}
.ide-history-head{display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;flex:0 0 auto;
  border-bottom:0.5px solid var(--ide-border);font-size:12px;min-width:0}
.ide-history-path{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ide-text-dim);font-size:11.5px}
.ide-history-body{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;padding:4px 0 10px}
.ide-history-loading{display:flex;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--ide-text-dim);font-size:12px}
.ide-history-item{display:flex;flex-direction:column;gap:4px;appearance:none;border:0;border-bottom:0.5px solid var(--ide-border);
  background:transparent;color:inherit;cursor:pointer;font:inherit;text-align:left;padding:8px 12px;min-width:0}
.ide-history-item:hover{background:var(--ide-hover, rgba(255,255,255,0.05))}
.ide-history-item-head{display:flex;align-items:center;gap:8px;min-width:0}
.ide-history-item code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--ide-accent);flex:0 0 auto}
.ide-history-item-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}
.ide-history-item-meta{display:flex;gap:8px;font-size:11px;color:var(--ide-text-dim);min-width:0}
.ide-history-patch{margin:0;padding:6px 8px;border-radius:6px;background:var(--ide-solid-layer, rgba(255,255,255,0.04));
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.45;white-space:pre;overflow-x:auto;max-height:160px;color:var(--ide-text-dim)}
.ide-history-line{display:block;white-space:pre}
.ide-history-line[data-kind="add"]{color:var(--ide-add, #4ec97a);background:color-mix(in srgb, var(--ide-add, #4ec97a) 12%, transparent)}
.ide-history-line[data-kind="del"]{color:var(--ide-del, #e5646b);background:color-mix(in srgb, var(--ide-del, #e5646b) 12%, transparent)}
.ide-history-line[data-kind="hunk"]{color:var(--ide-accent);opacity:.85}
.ide-history-note{padding:6px 12px 0;font-size:11px;color:var(--ide-text-dim)}
.ide-branch-dialog-backdrop{position:fixed;inset:0;z-index:2147483200;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.42);backdrop-filter:blur(2px)}
.ide-branch-dialog{width:min(380px,92vw);max-height:min(72vh,560px);display:flex;flex-direction:column;
  border-radius:12px;border:1px solid var(--ide-border-strong);background:var(--ide-solid-overlay-bg);
  box-shadow:0 24px 60px rgba(0,0,0,.45);overflow:hidden}
.ide-branch-dialog-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:0.5px solid var(--ide-border)}
.ide-branch-dialog-current{font-size:11px;color:var(--ide-text-dim);margin-left:4px}
.ide-branch-dialog-list{flex:1 1 auto;min-height:0;overflow:auto;padding:6px}
.ide-branch-row{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:7px;
  background:transparent;color:var(--ide-text);cursor:pointer;font-size:12px;text-align:left}
.ide-branch-row:hover{background:var(--ide-hover)}
.ide-branch-item{display:flex;align-items:center;gap:2px;padding-right:4px;border-radius:7px}
.ide-branch-item:hover{background:var(--ide-hover)}
.ide-branch-item>.ide-branch-row{flex:1 1 auto;min-width:0}
.ide-branch-item>.ide-branch-row:hover{background:transparent}
.ide-branch-actions{display:flex;align-items:center;gap:2px;flex:0 0 auto;opacity:.6}
.ide-branch-item:hover .ide-branch-actions,.ide-branch-item:focus-within .ide-branch-actions{opacity:1}
.ide-branch-group{padding:8px 10px 3px;font-size:10.5px;font-weight:600;letter-spacing:.03em;color:var(--ide-text-dim);text-transform:uppercase}
.ide-branch-row[data-remote]{color:var(--ide-text-dim)}
.ide-branch-row[data-remote]:hover{color:var(--ide-text)}
.ide-branch-tag[data-kind="remote"]{color:var(--ide-text-dim);border:0.5px solid var(--ide-border);background:transparent}
.ide-branch-row[data-current]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-branch-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-branch-tag{font-size:10px;padding:1px 6px;border-radius:8px;color:var(--ide-accent);
  background:color-mix(in srgb, var(--ide-accent) 18%, transparent)}
.ide-branch-dialog-new{display:flex;gap:6px;padding:10px 12px;border-top:0.5px solid var(--ide-border)}
.ide-branch-menu .ide-menu-item[data-current]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
/* IDE 模式下第三方皮肤（滑动变祖等）的背景层会持续跑 canvas 动画；IDE 自己已渲染背景，直接隐藏以省性能 */
/* IDE 模式下第三方皮肤背景层拿不到稳定渲染（停靠/层级问题），统一隐藏，由我们的背景层+粒子复刻 */
html[data-ide] .liang-skin-backdrop{display:none!important}
/* 右侧 AI 面板会挡住皮肤原位置的人像：IDE 模式下把人像往中间挪，让编辑区也能看到 */
.ide-root[data-backdrop="on"] .ide-backdrop-portrait{right:0;left:26%;width:74%;height:108%;opacity:.9;
  object-fit:cover;object-position:58% 40%;
  -webkit-mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.28) 10%, rgba(0,0,0,.8) 28%, #000 42%, #000 100%);
  mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.28) 10%, rgba(0,0,0,.8) 28%, #000 42%, #000 100%)}
.ide-hunk-action{display:inline-flex;align-items:center;gap:6px;padding:1px 0 3px;}
.ide-hunk-btn{appearance:none;border:0.5px solid color-mix(in srgb, var(--ide-accent) 55%, var(--ide-border));background:var(--ide-solid-layer,var(--ide-bg));color:var(--ide-accent);cursor:pointer;font:inherit;font-size:11px;line-height:18px;padding:1px 8px;border-radius:5px;box-shadow:0 1px 4px rgba(0,0,0,.18)}
.ide-hunk-btn:hover{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-hunk-btn.ide-hunk-discard{border-color:color-mix(in srgb, var(--ide-del) 62%, var(--ide-border));color:var(--ide-del)}
.ide-hunk-btn.ide-hunk-discard:hover{background:color-mix(in srgb, var(--ide-del) 16%, transparent)}
.ide-diff-toolbar{position:absolute;top:0;left:0;right:0;height:30px;z-index:6;display:flex;align-items:center;gap:4px;
  padding:0 8px;border-bottom:0.5px solid var(--ide-border);background:var(--ide-solid-layer, var(--ide-bg))}
.ide-sync{appearance:none;border:0;background:transparent;color:var(--ide-accent);cursor:pointer;font:inherit;font-size:11.5px;
  padding:1px 5px;border-radius:5px;font-variant-numeric:tabular-nums}
.ide-sync:hover:not(:disabled){background:color-mix(in srgb, var(--ide-accent) 14%, transparent)}
.ide-sync:disabled{opacity:.5;cursor:default}
.ide-git-sync{display:inline-flex;align-items:center;gap:2px;appearance:none;border:0;background:transparent;color:var(--ide-text-dim);
  cursor:pointer;font:inherit;height:22px;padding:0 4px;border-radius:6px}
.ide-git-sync:hover:not(:disabled){background:var(--ide-hover);color:var(--ide-text)}
.ide-git-sync:disabled{opacity:.5;cursor:default}
.ide-git-sync[data-active]{color:var(--ide-accent)}
.ide-git-sync-count{font-size:10.5px;font-variant-numeric:tabular-nums;min-width:8px;text-align:center}
.ide-git-sync[data-active] .ide-git-sync-count{font-weight:700}
/* 资源管理器：Git 改动状态颜色（M/A/D/R/??） */
.ide-tree-row[data-git-status="M"] .ide-tree-name{color:var(--ide-warning)}
.ide-tree-row[data-git-status="A"] .ide-tree-name{color:var(--ide-success)}
.ide-tree-row[data-git-status="D"] .ide-tree-name{color:var(--ide-error);text-decoration:line-through}
.ide-tree-row[data-git-status="R"] .ide-tree-name{color:var(--ide-info)}
.ide-tree-row[data-git-status="?"] .ide-tree-name,.ide-tree-row[data-git-status="??"] .ide-tree-name{color:var(--ide-success);font-style:italic}
.ide-tree-row[data-git-status] .ide-tree-icon{opacity:.95}
.ide-tree-problem{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--ide-error);margin-left:5px;flex:0 0 auto}
.ide-tree-problem[data-level="warning"]{background:var(--ide-warning)}
.ide-tree-problem[data-level="dir"]{background:color-mix(in srgb, var(--ide-accent) 80%, transparent)}
.ide-tab-problem{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--ide-error);margin-left:4px}
.ide-tab-problem[data-level="warning"]{background:var(--ide-warning)}
.ide-success-banner{display:flex;align-items:center;gap:6px;flex:0 0 auto;margin:8px 10px 0;padding:5px 9px;border-radius:6px;font-size:12px;
  color:var(--dsw-alias-state-success-primary, #3fa66f);border:1px solid color-mix(in srgb, currentColor 45%, transparent);
  background:color-mix(in srgb, currentColor 12%, transparent)}
.ide-error-banner{display:flex;align-items:center;gap:8px;margin:8px 10px;padding:8px 10px;border-radius:8px;font-size:12px;
  border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent);
  background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);color:var(--dsw-alias-state-error-primary)}
.ide-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--ide-border-strong);border-top-color:var(--ide-accent);
  animation:ide-spin .7s linear infinite;flex:0 0 auto}
@keyframes ide-spin{to{transform:rotate(360deg)}}
.ide-modal-backdrop{position:absolute;inset:0;background:color-mix(in srgb, #000 42%, transparent);display:flex;align-items:center;
  justify-content:center;z-index:120;padding:20px calc(var(--ide-dock-width,0px) + 20px) 20px 20px}
.ide-modal{width:min(460px,92vw);max-height:80vh;display:flex;flex-direction:column;border-radius:12px;overflow:hidden;
  border:1px solid var(--ide-border-strong);background:var(--ide-solid-overlay-bg);color:var(--ide-solid-text, var(--dsw-alias-label-primary));
  box-shadow:0 18px 48px color-mix(in srgb, #000 34%, transparent)}
.ide-modal-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);font-weight:600;font-size:13px}
.ide-modal-body{padding:14px;display:flex;flex-direction:column;gap:10px;overflow:auto;font-size:12.5px}
.ide-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l1)}
.ide-modal-close{margin-left:auto}
.ide-more-entry{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;text-align:left}
.ide-more-entry:hover{background:var(--dsw-alias-interactive-bg-hover, var(--ide-hover))}
.ide-more-entry-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 经典模式聊天右上角工具区的「IDE编程」入口：只加一个显眼边框，其余保持原生 link 样式 */
.ide-header-entry{min-height:28px;flex:none;display:inline-flex;align-items:center;padding:3px 9px;border:1.5px solid var(--ide-accent, #b13a2b);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary, var(--ide-text-dim));font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer;white-space:nowrap;transition:background .15s ease,color .15s ease}
.ide-header-entry:hover{color:var(--dsw-alias-label-primary, var(--ide-text));background:var(--dsw-alias-interactive-bg-hover, var(--ide-hover))}
.ide-header-entry:focus-visible{outline:2px solid var(--dsw-focus-ring-color, var(--ide-accent));outline-offset:2px}
.ide-header-entry-label{white-space:nowrap}
.ide-menu{position:absolute;z-index:2147483000;min-width:150px;padding:5px;border-radius:9px;border:1px solid var(--ide-border-strong);
  background:var(--ide-solid-overlay-bg);box-shadow:0 12px 30px color-mix(in srgb, #000 28%, transparent)}
.ide-menu-section{padding:4px 9px 2px;font-size:10.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--ide-text-dim)}
.ide-menu-sep{height:1px;margin:4px 6px;background:var(--ide-border)}
.ide-menu-slider{padding:4px 7px 6px}
.ide-menu-slider .ide-strength{width:100%}
.ide-titlebar .ide-menu{-webkit-app-region:no-drag}
.ide-titlebar-more{position:relative;display:inline-flex}
.ide-titlebar-menu{position:absolute;top:calc(100% + 6px);right:0;min-width:240px;max-width:min(300px, calc(100vw - 24px))}
.ide-statusbar-save{position:relative}
.ide-status-menu{position:absolute;right:0;bottom:calc(100% + 6px);min-width:230px;z-index:2147483000}
.ide-menu-item{display:flex;align-items:center;gap:8px;width:100%;height:28px;padding:0 9px;border:0;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;text-align:left;white-space:nowrap}
.ide-menu-item:hover{background:var(--ide-hover)}
.ide-menu-item[data-active]{background:var(--ide-active);color:var(--ide-text)}
.ide-menu-item:focus-visible{outline:2px solid var(--ide-accent);outline-offset:-2px}
.ide-menu-item[data-danger]{color:var(--dsw-alias-state-error-primary)}
.ide-menu-item:disabled,.ide-iconbtn:disabled{opacity:.4;cursor:not-allowed}
.ide-menu-item:disabled:hover{background:transparent}
.ide-scroll::-webkit-scrollbar{width:9px;height:9px}
.ide-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb, var(--ide-text) 22%, transparent);border-radius:6px;border:2px solid transparent;background-clip:content-box}
.ide-scroll::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb, var(--ide-text) 34%, transparent);background-clip:content-box;border:2px solid transparent}
.ide-scroll::-webkit-scrollbar-track{background:transparent}
/* 皮肤背景模式：各面板半透明，让右侧人像与渐变透出来（背景层在覆盖层内部，不会露出 DSH 原界面） */
.ide-root[data-backdrop="on"] .ide-titlebar{background:color-mix(in srgb, var(--ide-layer) 76%, transparent)}
.ide-root[data-backdrop="on"] .ide-activity{background:color-mix(in srgb, var(--ide-layer) 58%, transparent)}
.ide-root[data-backdrop="on"] .ide-sidepanel{background:color-mix(in srgb, var(--ide-bg) 72%, transparent)}
.ide-root[data-backdrop="on"] .ide-main{background:color-mix(in srgb, var(--ide-bg) 58%, transparent)}
.ide-root[data-backdrop="on"] .ide-editor-area{background:color-mix(in srgb, var(--ide-bg) 46%, transparent)}
.ide-root[data-backdrop="on"] .ide-tabs{background:color-mix(in srgb, var(--ide-layer) 64%, transparent)}
.ide-root[data-backdrop="on"] .ide-chatpane{background:color-mix(in srgb, var(--ide-bg) 46%, transparent)}
.ide-root[data-backdrop="on"] .ide-dock-host{background:transparent}
.ide-root[data-backdrop="on"] .ide-chatdock{background:transparent}
.ide-root[data-backdrop="on"] .ide-statusbar{background:color-mix(in srgb, var(--ide-layer) 70%, transparent)}
.ide-root[data-backdrop="on"] .ide-dock-toolbar{background:color-mix(in srgb, var(--ide-layer) 62%, transparent)}
.ide-root[data-backdrop="on"] .ide-empty{background:transparent}
/* 皮肤背景模式下：编辑区保持半透明（Monaco 主题背景是实色，会盖住背景层，这里覆盖成透明） */
.ide-root[data-backdrop="on"] .ide-editor-host{background:transparent}
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-editor,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-editor .margin,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-editor-background,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-diff-editor .editor.original,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-diff-editor .editor.modified{background:transparent!important}
.ide-root[data-backdrop="on"] .ide-editor-host .ide-empty,
.ide-root[data-backdrop="on"] .ide-editor-host .ide-editor-fallback{background:transparent!important}
.ide-chatdock{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;width:100%;position:relative}
.ide-dock-sessions{position:absolute;top:34px;right:calc(100% + 10px);z-index:60;min-width:250px;max-width:320px;max-height:min(380px,60vh);
  display:flex;flex-direction:column;padding:5px;border-radius:10px;border:1px solid var(--ide-border-strong);
  background:var(--ide-solid-overlay-bg);box-shadow:0 14px 36px color-mix(in srgb, #000 30%, transparent)}
.ide-dock-session{display:flex;align-items:center;gap:8px;width:100%;min-width:0;height:30px;padding:0 9px;border:0;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;text-align:left;white-space:nowrap}
.ide-dock-session:hover{background:var(--ide-hover)}
.ide-dock-session[data-current]{background:var(--ide-active)}
.ide-dock-session-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis}
.ide-dock-session-when{flex:0 0 auto;font-size:10.5px;color:var(--ide-text-dim)}
.ide-dock-sep{height:1px;margin:4px 6px;background:var(--ide-border)}
.ide-dock-toolbar{display:flex;align-items:center;gap:6px;height:32px;padding:0 6px 0 10px;flex:0 0 auto;
  border-bottom:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-dock-title{display:flex;align-items:center;gap:6px;min-width:0;flex:0 1 auto;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-dock-sub{flex:0 1 auto;min-width:0;font-size:10.5px;font-weight:400;color:var(--ide-text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-dock-quick{position:relative;display:inline-flex}
.ide-dock-quickmenu{position:absolute;top:calc(100% + 6px);right:0;z-index:70;min-width:190px;max-width:min(260px, calc(100vw - 32px))}
.ide-dock-fill{flex:1 1 auto}
.ide-dock-live{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:0 0 auto;box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 20%, transparent)}
.ide-dock-host{flex:1 1 auto;min-height:0;min-width:0;position:relative;background:var(--ide-bg);display:flex;flex-direction:column}
.ide-dock-fallback{display:flex;flex-direction:column;height:100%;min-height:0}
.ide-dock-notice{display:flex;align-items:center;gap:6px;padding:6px 10px;font-size:11px;color:var(--ide-text-dim);border-bottom:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-dock-mismatch{display:flex;align-items:center;gap:6px;padding:5px 8px;font-size:11px;color:var(--ide-warning);border-bottom:1px solid var(--ide-border);background:var(--ide-layer);flex:0 0 auto}
.ide-dock-missing{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;padding:10px}
[data-ide-dock="1"] [class*="headerCorner"]{display:none!important}
[data-ide-dock="1"] [class*="widthHandle"]{display:none!important}
[data-ide-dock="1"]{box-sizing:border-box!important;border-left:1px solid var(--dsw-alias-border-l1)!important;
  box-shadow:-10px 0 28px color-mix(in srgb, #000 14%, transparent)!important;border-radius:0!important}
.ide-footer-action{display:flex;align-items:center;gap:8px;width:100%;min-width:0;height:32px;padding:0 10px;border:0;border-radius:8px;
  background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12.5px;white-space:nowrap}
.ide-footer-action:hover{background:var(--dsw-alias-bg-layer-2)}
.ide-footer-action-label{overflow:hidden;text-overflow:ellipsis}
.ide-panel-icon{border-radius:6px}
.ide-firstrun-wrap{flex:1 1 auto;height:100%;min-height:0;display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto}
.ide-firstrun{position:relative;width:min(720px,100%);display:flex;flex-direction:column;align-items:center;gap:8px;padding:26px 24px 22px;border:1px solid var(--ide-border);border-radius:14px;background:var(--ide-layer);box-shadow:0 18px 48px color-mix(in srgb,#000 12%,transparent)}
.ide-firstrun-close{position:absolute;top:8px;right:8px}
.ide-firstrun-title{font-size:17px;font-weight:600;margin-top:2px}
.ide-firstrun-hint{font-size:12.5px;color:var(--ide-text-dim);text-align:center;max-width:560px;line-height:1.55}
.ide-firstrun-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;width:100%;margin-top:12px}
.ide-firstrun-card{display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-height:132px;padding:13px 13px 11px;border:1px solid var(--ide-border);border-radius:10px;background:var(--ide-layer2);color:var(--ide-text);cursor:pointer;font:inherit;text-align:left;transition:border-color .15s,transform .15s,background .15s}
.ide-firstrun-card:hover,.ide-firstrun-card:focus-visible{border-color:var(--ide-accent);background:var(--ide-hover);transform:translateY(-1px);outline:none}
.ide-firstrun-card-icon{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:8px;color:var(--ide-accent);background:color-mix(in srgb,var(--ide-accent) 15%,transparent)}
.ide-firstrun-card-title{font-size:13px;font-weight:600}
.ide-firstrun-card-desc{flex:1 1 auto;font-size:11.5px;line-height:1.5;color:var(--ide-text-dim)}
.ide-composer-attention{animation:ide-composer-flash 1.1s ease-out;border-radius:10px}
@keyframes ide-composer-flash{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ide-accent) 0%,transparent)}20%{box-shadow:0 0 0 3px color-mix(in srgb,var(--ide-accent) 55%,transparent)}100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ide-accent) 0%,transparent)}}
.ide-modal-tabs{display:flex;gap:4px;padding:8px 12px 0;border-bottom:1px solid var(--ide-border)}
.ide-modal-tab{border:0;border-bottom:2px solid transparent;background:transparent;color:var(--ide-text-dim);cursor:pointer;font:inherit;font-size:12.5px;padding:6px 10px 7px}
.ide-modal-tab:hover{color:var(--ide-text)}
.ide-modal-tab[data-active]{color:var(--ide-text);border-bottom-color:var(--ide-accent);font-weight:600}
.ide-guide-intro{font-size:12px;color:var(--ide-text-dim);padding:8px 2px 4px;line-height:1.55}
.ide-guide-step{display:flex;align-items:flex-start;gap:10px;padding:9px 2px;border-bottom:0.5px solid var(--ide-border)}
.ide-guide-step:last-child{border-bottom:0}
.ide-guide-num{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:color-mix(in srgb,var(--ide-accent) 16%,transparent);color:var(--ide-accent);font-size:11px;font-weight:600}
.ide-guide-step-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;font-weight:600}
.ide-guide-step-desc{font-size:11.5px;line-height:1.55;color:var(--ide-text-dim);margin-top:3px}
.ide-picker-group{padding:7px 9px 3px;font-size:10.5px;font-weight:600;letter-spacing:.03em;color:var(--ide-text-dim)}
.ide-lsp-guide{width:min(540px,92vw);color:var(--ide-solid-text,var(--dsw-alias-label-primary))}
.ide-lsp-guide-body{display:flex;flex-direction:column;gap:7px;padding:13px 14px;overflow:auto;font-size:12px;line-height:1.55}
.ide-lsp-guide-current{font-weight:600;font-size:12.5px}
.ide-lsp-guide-text{color:var(--ide-text-dim)}
.ide-lsp-guide-step{font-size:12px;font-weight:600;margin-top:4px}
.ide-lsp-guide-code{margin:0;padding:9px 10px;border:1px solid var(--ide-border);border-radius:8px;background:var(--ide-layer2);color:var(--ide-text);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all}
`

/** 注入插件样式（幂等；unmount 时移除）。 */
G.injectStyles = function injectStyles() {
  const id = 'ide-code/styles'
  if (document.querySelector(`style[data-ide="${id}"]`) !== null) return () => {}
  const style = document.createElement('style')
  style.dataset.ide = id
  style.textContent = G.CSS
  document.head.append(style)
  return () => style.remove()
}

/**
 * 计算悬浮提示位置：默认在目标下方居中，左右夹在视口内，底部放不下时翻到上方。
 * 纯函数，方便无浏览器测试；返回视口坐标（px）。
 */
G.hoverTipPosition = function hoverTipPosition(rect, size, viewport) {
  const margin = 8
  const gap = 6
  const width = Math.max(0, Number(size?.width) || 0)
  const height = Math.max(0, Number(size?.height) || 0)
  const vw = Math.max(0, Number(viewport?.width) || 0)
  const vh = Math.max(0, Number(viewport?.height) || 0)
  const left = Number(rect?.left) || 0
  const top = Number(rect?.top) || 0
  const rectWidth = Number(rect?.width) || 0
  const rectHeight = Number(rect?.height) || 0
  const bottom = Number.isFinite(Number(rect?.bottom)) ? Number(rect.bottom) : top + rectHeight
  const maxLeft = Math.max(margin, vw - width - margin)
  const x = Math.max(margin, Math.min(left + rectWidth / 2 - width / 2, maxLeft))
  let y = bottom + gap
  if (y + height > vh - margin) {
    const above = top - gap - height
    y = above >= margin ? above : Math.max(margin, vh - height - margin)
  }
  return { left: Math.round(x), top: Math.round(y) }
}

/**
 * 全局图标/按钮悬浮提示：事件委托到 document，覆盖 .ide-root 与 body 级 IDE portal。
 * 显示时暂存 title 到 data-ide-tip 以关闭慢速原生提示，隐藏时还原，避免破坏 React 的 title 属性。
 */
G.installHoverTips = function installHoverTips() {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof document.addEventListener !== 'function' || typeof document.createElement !== 'function') {
    return () => {}
  }
  const doc = document
  const win = window
  let tip = null
  let target = null
  let savedTitle = null
  let savedDescribedBy = null
  let timer = null
  let pending = null
  let visible = false
  let lastPointerAt = 0

  const inIdeScope = (node) => {
    if (node === null || node === undefined || typeof node.closest !== 'function') return false
    try {
      return node.closest('.ide-root, #ide-portal-root') !== null
    } catch {
      return false
    }
  }
  const findTarget = (node) => {
    if (!inIdeScope(node)) return null
    if (typeof node.matches === 'function' && node.matches('.ide-tip')) return null
    let el = null
    try {
      el = node.closest('[title], [data-ide-tip]')
    } catch {
      return null
    }
    if (el === null || !inIdeScope(el)) return null
    const raw = el.getAttribute('title') ?? el.getAttribute('data-ide-tip')
    if (typeof raw !== 'string' || raw.trim() === '') return null
    return { el, text: raw.trim() }
  }
  const titleAtPoint = (x, y) => {
    try {
      const direct = findTarget(doc.elementFromPoint(x, y))
      if (direct !== null) return direct
    } catch {
      /* ignore */
    }
    try {
      const stack = typeof doc.elementsFromPoint === 'function' ? doc.elementsFromPoint(x, y) : []
      for (const node of stack) {
        const found = findTarget(node)
        if (found !== null) return found
      }
    } catch {
      /* ignore */
    }
    return null
  }
  const ensureTip = () => {
    if (tip !== null && tip.isConnected !== false) return tip
    tip = doc.createElement('div')
    tip.className = 'ide-tip ide-hover-tip'
    tip.id = 'ide-hover-tip'
    tip.setAttribute('role', 'tooltip')
    tip.setAttribute('aria-hidden', 'true')
    tip.style.display = 'none'
    doc.body.appendChild(tip)
    return tip
  }
  const clearTimer = () => {
    if (timer !== null) {
      win.clearTimeout(timer)
      timer = null
    }
  }
  const restoreTitle = () => {
    if (target === null || savedTitle === null || target.isConnected === false) return
    target.removeAttribute('data-ide-tip')
    if (!target.hasAttribute('title')) target.setAttribute('title', savedTitle)
    /* 可见 tooltip 与控件的无障碍关联只在显示期间存在，隐藏后恢复原状。 */
    if (savedDescribedBy === null) target.removeAttribute('aria-describedby')
    else target.setAttribute('aria-describedby', savedDescribedBy)
  }
  const hide = () => {
    clearTimer()
    pending = null
    restoreTitle()
    target = null
    savedTitle = null
    savedDescribedBy = null
    visible = false
    if (tip !== null) {
      tip.style.display = 'none'
      tip.setAttribute('aria-hidden', 'true')
      tip.textContent = ''
    }
  }
  const show = (found) => {
    clearTimer()
    pending = null
    if (target !== found.el) {
      restoreTitle()
      target = found.el
      const described = target.getAttribute('aria-describedby')
      savedDescribedBy = described
      const current = target.getAttribute('title')
      savedTitle = current !== null && current.trim() !== '' ? current.trim() : (target.getAttribute('data-ide-tip') ?? found.text).trim()
    } else {
      const current = target.getAttribute('title')
      if (current !== null && current.trim() !== '') savedTitle = current.trim()
    }
    if (savedTitle === null || savedTitle === '') {
      hide()
      return
    }
    target.setAttribute('data-ide-tip', savedTitle)
    if (target.hasAttribute('title')) target.removeAttribute('title')
    const node = ensureTip()
    node.textContent = savedTitle
    node.style.display = 'block'
    node.setAttribute('aria-hidden', 'false')
    /* 只在没有既有描述时建立关联；已有描述时不覆盖，避免破坏 aria-describedby 的其它引用。 */
    if (savedDescribedBy === null || savedDescribedBy.trim() === '') {
      target.setAttribute('aria-describedby', node.id)
    }
    visible = true
    let rect = { left: 0, top: 0, width: 0, height: 0, bottom: 0 }
    try {
      rect = target.getBoundingClientRect()
    } catch {
      /* ignore */
    }
    const pos = G.hoverTipPosition(
      rect,
      { width: node.offsetWidth || 0, height: node.offsetHeight || 0 },
      { width: win.innerWidth || 1024, height: win.innerHeight || 768 },
    )
    node.style.left = `${pos.left}px`
    node.style.top = `${pos.top}px`
  }
  const schedule = (found) => {
    if (found === null) {
      if (pending !== null || timer !== null || visible || target !== null) hide()
      return
    }
    if (visible && target === found.el) {
      show(found)
      return
    }
    if (pending === found.el && timer !== null) return
    if (pending !== null || timer !== null || visible || target !== null) hide()
    pending = found.el
    timer = win.setTimeout(() => {
      timer = null
      const el = pending
      pending = null
      if (el === null || el === undefined || el.isConnected === false) return
      const raw = el.getAttribute('title')
      if (typeof raw !== 'string' || raw.trim() === '') return
      show({ el, text: raw.trim() })
    }, 180)
  }
  const onPointerMove = (event) => {
    if (event.pointerType === 'touch') return
    const inside = inIdeScope(event.target)
    if (!inside && !visible && timer === null) return
    schedule(inside ? titleAtPoint(event.clientX, event.clientY) : null)
  }
  const onPointerDown = () => {
    lastPointerAt = Date.now()
    hide()
  }
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && (visible || timer !== null || target !== null)) hide()
  }
  const onFocusIn = (event) => {
    if (Date.now() - lastPointerAt < 500) return
    const found = findTarget(event.target)
    if (found !== null) show(found)
  }
  const onFocusOut = () => {
    if (target !== null) hide()
  }
  const onScroll = () => {
    if (visible || timer !== null || target !== null || pending !== null) hide()
  }
  doc.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  win.addEventListener('scroll', onScroll, true)
  win.addEventListener('resize', onScroll)
  return () => {
    hide()
    doc.removeEventListener('pointermove', onPointerMove, true)
    doc.removeEventListener('pointerdown', onPointerDown, true)
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onFocusOut, true)
    win.removeEventListener('scroll', onScroll, true)
    win.removeEventListener('resize', onScroll)
    if (tip !== null) {
      if (typeof tip.remove === 'function') tip.remove()
      else if (typeof tip.parentNode?.removeChild === 'function') tip.parentNode.removeChild(tip)
    }
    tip = null
  }
}

/* ── 基础控件（React 元素，无第三方依赖） ───────────────────────────────── */
/** 小图标按钮。 */
G.IconButton = function IconButton(props) {
  /* 软禁用：需要让键盘/读屏用户知道「为什么不可用」时，不用原生 disabled（它不可聚焦、
     读屏也不会读出原因），改为 aria-disabled + tabIndex，点击仍走守卫逻辑。 */
  const softDisabled = props.disabled === true && typeof props.disabledReason === 'string' && props.disabledReason !== ''
  const title = softDisabled ? props.disabledReason : props.title
  return h(
    'button',
    {
      type: 'button',
      className: G.cls('ide-iconbtn', props.className),
      title,
      'aria-label': title,
      'aria-disabled': softDisabled ? 'true' : undefined,
      'aria-haspopup': props['aria-haspopup'],
      'aria-expanded': props['aria-expanded'],
      'data-active': props['data-active'],
      disabled: softDisabled ? undefined : props.disabled,
      tabIndex: softDisabled ? 0 : props.tabIndex,
      onClick: softDisabled ? undefined : props.onClick,
      style: props.style,
    },
    props.children,
  )
}

/** 常规按钮。 */
G.Button = function Button(props) {
  return h(
    'button',
    {
      type: 'button',
      className: G.cls('ide-btn', props.className),
      'data-primary': props.primary ? '' : undefined,
      disabled: props.disabled,
      title: props.title,
      onClick: props.onClick,
      style: props.style,
    },
    props.icon ? h(G.Icon, { name: props.icon, size: 14 }) : null,
    props.children,
  )
}

G.Spinner = function Spinner() {
  return h('span', { className: 'ide-spinner', role: 'status', 'aria-label': G.t('common.loading') })
}

/** 空状态。 */
G.Empty = function Empty(props) {
  return h(
    'div',
    { className: `ide-empty${typeof props.className === 'string' && props.className !== '' ? ` ${props.className}` : ''}` },
    props.icon === 'seal' ? h(G.Seal, { className: 'ide-seal' }) : props.icon ? h(G.Icon, { name: props.icon, size: 30 }) : null,
    props.title ? h('div', { className: 'ide-empty-title' }, props.title) : null,
    props.hint ? h('div', { className: 'ide-empty-hint' }, props.hint) : null,
    props.children ?? null,
  )
}

/** 首次进入引导只记一个本地标记；读写失败（隐私模式等）当作未关闭。 */
G.ONBOARDING_KEY = 'ide-code:onboarding:v1'
G.onboarding = {
  dismissed() {
    try {
      return localStorage.getItem(G.ONBOARDING_KEY) === '1'
    } catch {
      return false
    }
  },
  dismiss() {
    try {
      localStorage.setItem(G.ONBOARDING_KEY, '1')
    } catch {
      /* 隐私模式忽略 */
    }
  },
  reset() {
    try {
      localStorage.removeItem(G.ONBOARDING_KEY)
    } catch {
      /* ignore */
    }
  },
}

/** 首次空编辑器引导：三张卡片分别打开文件、引导选区发给 AI、打开快捷键与上手指南。 */
G.FirstRunGuide = function FirstRunGuide(props) {
  const t = G.useT()
  const keyOf = (action) => {
    const entry = Array.isArray(G.SHORTCUTS) ? G.SHORTCUTS.find((item) => item.action === action) : null
    return entry === undefined || entry === null ? '' : G.shortcutKeyText(entry)
  }
  const card = (id, icon, title, desc, keyHint, onClick) =>
    h(
      'button',
      { type: 'button', className: 'ide-firstrun-card', 'data-card': id, onClick },
      h('span', { className: 'ide-firstrun-card-icon' }, h(G.Icon, { name: icon, size: 18 })),
      h('span', { className: 'ide-firstrun-card-title' }, title),
      h('span', { className: 'ide-firstrun-card-desc' }, desc),
      keyHint === '' ? null : h('kbd', { className: 'ide-kbd' }, keyHint),
    )
  return h(
    'div',
    { className: 'ide-firstrun-wrap' },
    h(
      'div',
      { className: 'ide-firstrun' },
      h(
        G.IconButton,
        { className: 'ide-firstrun-close', title: t('onboarding.dismiss'), onClick: props.onDismiss },
        h(G.Icon, { name: 'close', size: 13 }),
      ),
      h(G.Seal, { size: 44 }),
      h('div', { className: 'ide-firstrun-title' }, t('onboarding.title')),
      h('div', { className: 'ide-firstrun-hint' }, t('onboarding.hint')),
      h(
        'div',
        { className: 'ide-firstrun-cards' },
        card('open', 'file', t('onboarding.open.title'), t('onboarding.open.desc'), keyOf('quickOpen'), props.onOpenFile),
        card('ai', 'code', t('onboarding.ai.title'), t('onboarding.ai.desc'), keyOf('insertSelectionRef'), props.onAi),
        card('shortcuts', 'keyboard', t('onboarding.shortcuts.title'), t('onboarding.shortcuts.desc'), keyOf('shortcuts'), props.onShortcuts),
      ),
    ),
  )
}

/** LSP 缺失引导：按平台给出安装位置、配置路径和可直接照抄的 JSON 片段。 */
G.LspGuideDialog = function LspGuideDialog(props) {
  const t = G.useT()
  const info = props.info !== null && typeof props.info === 'object' ? props.info : {}
  const mac = typeof G.isMacPlatform === 'function' && G.isMacPlatform() === true
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const language = String(info.language ?? '')
  const server = String(info.server ?? '')
  const command = String(info.command ?? '').trim() || server || 'language-server'
  const base = command.split(/[\\/]/).pop() || command
  const configPath = String(info.configPath ?? '')
  const bundled = info.kind === 'bundled'
  /* 渲染进程拿不到 Node 的 process.arch；不猜 Homebrew 前缀，macOS 示例用 PATH 里的命令名，安装说明同时列出两种前缀。 */
  const exampleCommand = win ? `C:\\Tools\\${base}.exe` : mac ? base : `/usr/local/bin/${base}`
  const snippet = JSON.stringify({ [language || 'language']: { command: exampleCommand } }, null, 2)
  const close = () => props.onClose?.()
  const copyPath = () => {
    try {
      if (configPath !== '' && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(configPath).then(
          () => { if (typeof G.refToast === 'function') G.refToast(t('lspGuide.copied'), 'ok') },
          () => { if (typeof G.refToast === 'function') G.refToast(t('ref.copyFailed'), 'err') },
        )
        return
      }
    } catch {
      /* ignore */
    }
    if (typeof G.refToast === 'function') G.refToast(t('lspGuide.noConfigPath'), 'err')
  }
  return h(
    'div',
    { className: 'ide-branch-dialog-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) close() } },
    h(
      'div',
      { className: 'ide-branch-dialog ide-lsp-guide', role: 'dialog', 'aria-modal': 'true', 'aria-label': t(info.unsupported === true ? 'lspGuide.titleUnsupported' : 'lspGuide.title'), onMouseDown: (event) => event.stopPropagation() },
      h(
        'div',
        { className: 'ide-branch-dialog-head' },
        h(G.Icon, { name: 'warn', size: 15 }),
        h('span', { style: { flex: '1 1 auto' } }, t(info.unsupported === true ? 'lspGuide.titleUnsupported' : 'lspGuide.title')),
        h(G.IconButton, { title: t('common.close'), onClick: close }, h(G.Icon, { name: 'close', size: 13 })),
      ),
      h(
        'div',
        { className: 'ide-lsp-guide-body' },
        h('div', { className: 'ide-lsp-guide-current' }, t('lspGuide.current', { language: info.label ? `${info.label} (${language})` : language })),
        info.unsupported === true
          ? h('div', { className: 'ide-lsp-guide-text' }, t('lspGuide.unsupported'))
          : [
              h('div', { key: 'missing', className: 'ide-lsp-guide-text' }, t(bundled ? 'lspGuide.missingBundled' : 'lspGuide.missing', { server })),
              bundled ? null : h('div', { key: 'install-step', className: 'ide-lsp-guide-step' }, t('lspGuide.install')),
              bundled ? null : h('div', { key: 'install-text', className: 'ide-lsp-guide-text' }, t(mac ? 'lspGuide.installMac' : win ? 'lspGuide.installWin' : 'lspGuide.installOther', { command })),
              h('div', { key: 'config-step', className: 'ide-lsp-guide-step' }, t(bundled ? 'lspGuide.configBundled' : 'lspGuide.config')),
              h('div', { key: 'config-path', className: 'ide-lsp-guide-text' }, t('lspGuide.configPath', { path: configPath || t('lspGuide.noConfigPath') })),
              h('pre', { key: 'snippet', className: 'ide-lsp-guide-code' }, snippet),
              h('div', { key: 'note', className: 'ide-lsp-guide-text' }, t(bundled ? 'lspGuide.configNoteBundled' : 'lspGuide.configNote')),
            ],
      ),
      h(
        'div',
        { className: 'ide-modal-foot' },
        info.unsupported === true ? null : h(G.Button, { onClick: copyPath }, t('lspGuide.copyPath')),
        h(G.Button, { onClick: close }, t('lspGuide.gotIt')),
      ),
    ),
  )
}

/** 面板小标题。 */
G.SectionHeader = function SectionHeader(props) {
  return h(
    'div',
    { className: 'ide-panel-head' },
    h('span', { className: 'ide-panel-head-title' }, props.title),
    props.children ?? null,
  )
}

/** 弹窗（Escape 关闭、焦点管理尽量贴近 Harness 风格）。 */
G.Modal = function Modal(props) {
  const [value, setValue] = useState(props.initialValue ?? '')
  const inputRef = useRef(null)
  useLayoutEffect(() => {
    if (inputRef.current !== null) {
      inputRef.current.focus()
      if (typeof inputRef.current.select === 'function') inputRef.current.select()
    }
  }, [])
  useEffect(() => {
    const onKey = (event) => {
      /* 中文等输入法确认候选时也会发 Escape；关掉弹窗会丢掉正在重命名的输入。 */
      if (event.isComposing === true || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        props.onCancel()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [value, props])
  return h(
    'div',
    { className: 'ide-modal-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onCancel() } },
    h(
      'div',
      { className: 'ide-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
      h(
        'div',
        { className: 'ide-modal-head' },
        props.title,
        h(G.IconButton, { className: 'ide-modal-close', title: G.t('common.close'), onClick: props.onCancel }, h(G.Icon, { name: 'close', size: 14 })),
      ),
      h(
        'div',
        { className: 'ide-modal-body' },
        props.description ? h('div', { className: 'ide-hint' }, props.description) : null,
        props.children?.({ value, setValue, inputRef }) ??
          (props.multiline
            ? h('textarea', {
                className: 'ide-textarea',
                ref: inputRef,
                value,
                placeholder: props.placeholder,
                onChange: (event) => setValue(event.target.value),
              })
            : h('input', {
                className: 'ide-input',
                ref: inputRef,
                value,
                placeholder: props.placeholder,
                onChange: (event) => setValue(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && props.onSubmit !== undefined) {
                    if (G.isImeEnter(event)) return
                    event.preventDefault()
                    props.onSubmit(value)
                  }
                },
              })),
        props.error ? h('div', { className: 'ide-error-banner', style: { margin: 0 } }, props.error) : null,
      ),
      h(
        'div',
        { className: 'ide-modal-foot' },
        h(G.Button, { onClick: props.onCancel }, G.t('common.cancel')),
        props.secondary !== undefined && props.secondary !== null
          ? h(G.Button, { disabled: props.pending === true || props.secondary.disabled === true, onClick: () => props.secondary.onClick() }, props.secondary.label)
          : null,
        h(G.Button, { primary: true, disabled: props.pending, onClick: () => props.onSubmit(value) }, props.pending ? h(G.Spinner) : null, props.submitLabel ?? G.t('common.confirm')),
      ),
    ),
  )
}
