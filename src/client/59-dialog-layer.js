/**
 * 59-dialog-layer：外部门户弹窗（DSH 官方设置等）打开时，把IDE编程的会话停靠层降到弹窗之下。
 *
 * 背景：官方 dialog 通过 createPortal 挂到 document.body（`role="dialog" aria-modal="true"`），
 * 而停靠的官方会话根节点被 inline 设了 z-index 2147483040，会盖住弹窗右侧、导致关闭按钮点不到。
 * 这里只观察「外部 dialog」，不是我们自己的弹窗（在 `.ide-root` 内），开关 html 属性给 CSS 用。
 */

G.installDialogLayerWatch = function installDialogLayerWatch(ctx) {
  if (typeof document === 'undefined') return () => {}
  const ATTR = 'data-ide-external-modal'

  const isExternalDialog = (el) => {
    if (!(el instanceof Element) || typeof el.closest !== 'function') return false
    if (el.getAttribute('role') !== 'dialog' || el.getAttribute('aria-modal') !== 'true') return false
    if (el.closest('.ide-root') !== null) return false
    if (el.closest('#ide-portal-root') !== null) return false
    /* 官方弹窗关闭时可能只切 display:none 而保留节点；不可见的弹窗不算打开，
       否则停靠层一直被压低、html[data-ide-external-modal] 一直挂着。 */
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false
    const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null
    if (style !== null && (style.display === 'none' || style.visibility === 'hidden')) return false
    return true
  }

  const sync = () => {
    try {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]')
      let open = false
      for (const dialog of dialogs) {
        if (isExternalDialog(dialog)) {
          open = true
          break
        }
      }
      if (document.documentElement.getAttribute(ATTR) === (open ? '1' : null)) return
      if (open) document.documentElement.setAttribute(ATTR, '1')
      else document.documentElement.removeAttribute(ATTR)
    } catch {
      /* ignore */
    }
  }

  /* IDE 自己的子树（Monaco 打字、面板重渲染）每秒能产生几百条 mutation；
     那些节点不可能是外部弹窗（isExternalDialog 本来就排除 .ide-root/#ide-portal-root），
     只在外层节点变化时才同步，避免每批 mutation 都全文档扫一遍 [role=dialog]。 */
  const relevant = (records) => {
    for (const record of records) {
      const target = record.target
      if (!(target instanceof Element)) continue
      if (target.closest('.ide-root, #ide-portal-root') === null) return true
    }
    return false
  }
  let frame = 0
  const schedule = (records) => {
    if (frame !== 0) return
    if (!relevant(records)) return
    frame = window.requestAnimationFrame(() => {
      frame = 0
      sync()
    })
  }

  let observer = null
  try {
    observer = new MutationObserver(schedule)
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'aria-modal'],
    })
  } catch {
    observer = null
  }
  sync()
  /* 兜底：某些弹窗只是切换 display（不触发 mutation attributes），低频轮询成本很低 */
  const timer = window.setInterval(sync, 500)
  return () => {
    if (frame !== 0) window.cancelAnimationFrame(frame)
    if (observer !== null) observer.disconnect()
    window.clearInterval(timer)
    document.documentElement.removeAttribute(ATTR)
  }
}
