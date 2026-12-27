#!/usr/bin/env node
/**
 * 深度只读审计第十一轮回归（无浏览器）：
 * - 分支重命名 Esc 不被外层弹层吞掉
 * - useSplitter 不往 documentElement 写 CSS 变量
 * - LSP 配置路径复制失败时报错而非虚假成功
 * - 工作区列表迟到响应不重开已关闭弹窗
 * - banner 清除定时器不抹掉更新的提示
 * 用法：node scripts/selftest-deep-audit-r11.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const appSrc = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
const coreSrc = readFileSync(new URL('../src/client/00-core.js', import.meta.url), 'utf8')

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
const slice = (src, start, end) => {
  const a = src.indexOf(start)
  const b = src.indexOf(end, a + start.length)
  return a < 0 || b < 0 ? '' : src.slice(a, b)
}

/* 1. 分支重命名时，弹层 capture handler 必须把 Escape 留给 input */
{
  const body = slice(appSrc, '/* 点其它地方 / Esc 关闭分支弹层 */', '  const checkoutBranch = useCallback')
  const marker = 'const onKeyDown = (event) => {'
  const start = body.indexOf(marker)
  const end = body.indexOf('\n    }\n    window.addEventListener', start)
  const fn = start < 0 || end < 0 ? '' : `${body.slice(start, end)}\n    }\n`
  let closed = 0
  try {
    // eslint-disable-next-line no-new-func
    new Function('branchRename', 'closeBranchMenu', `${fn}; onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })`)({ from: 'main', value: 'x' }, () => { closed += 1 })
    check('重命名中 Escape 不关闭分支菜单', closed === 0, `closeBranchMenu called ${closed} time(s)`)
  } catch (error) {
    check('重命名中 Escape 不关闭分支菜单', false, String(error))
  }
  check('外层 Escape 守卫依赖 branchRename', /\[branchMenu,\s*closeBranchMenu,\s*branchRename\]/.test(body) || /branchRename[^\n]*closeBranchMenu|closeBranchMenu[^\n]*branchRename/.test(body), 'deps missing')
}

/* 2. useSplitter 不往根写 CSS 变量（注释明确禁止） */
{
  const fn = slice(appSrc, 'G.useSplitter = function useSplitter(options) {', '  /* 拖拽中卸载时没有 mouseup')
  check('useSplitter 不写 documentElement CSS 变量', fn !== '' && fn.includes('applyToTarget(target, size)') && !fn.includes('document.documentElement.style'), 'found documentElement.style.setProperty or missing layout effect')
}

/* 3. 剪贴板拒绝时报失败而不是成功 */
{
  const body = slice(coreSrc, 'const copyPath = () => {', '  const configPath') // fallback below
  const start = coreSrc.indexOf('const copyPath = () => {')
  const end = coreSrc.indexOf('\n  }', start)
  const fn = start < 0 || end < 0 ? '' : coreSrc.slice(start, end + 4)
  const toasts = []
  const unhandled = []
  const onUnhandled = (event) => unhandled.push(event.reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    // eslint-disable-next-line no-new-func
    new Function('configPath', 'navigator', 'G', 't', `${fn}; return copyPath()`)(
      '/tmp/lsp.json',
      { clipboard: { writeText: () => Promise.reject(new Error('denied')) } },
      { refToast: (message, tone) => toasts.push([message, tone]) },
      (key) => key,
    )
    await new Promise((r) => setTimeout(r, 10))
    check('复制失败时报错误提示', toasts.some(([, tone]) => tone === 'err'), JSON.stringify(toasts))
    check('复制失败不产生未处理拒绝', unhandled.length === 0, String(unhandled[0] ?? ''))
  } catch (error) {
    check('复制失败时报错误提示', false, String(error))
    check('复制失败不产生未处理拒绝', false, String(error))
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  void body
}

/* 4. 工作区弹窗关闭后，迟到响应不再重开 */
{
  const openMarker = 'const openWorkspaceDialog = useCallback(async () => {'
  const openStart = appSrc.indexOf(openMarker)
  const openEnd = appSrc.indexOf('\n  }, [])', openStart)
  const openBody = openStart < 0 || openEnd < 0 ? '' : appSrc.slice(openStart + openMarker.length, openEnd)
  const closeMarker = 'const closeWorkspaceDialog = useCallback(() => {'
  const closeStart = appSrc.indexOf(closeMarker)
  const closeEnd = appSrc.indexOf('\n  }, [])', closeStart)
  const closeBody = closeStart < 0 || closeEnd < 0 ? '' : appSrc.slice(closeStart + closeMarker.length, closeEnd)
  let resolveApi
  const calls = []
  const seqRef = { current: 0 }
  const setWorkspaceDialog = (value) => calls.push(value)
  try {
    // eslint-disable-next-line no-new-func
    const openFn = new Function('G', 'setWorkspaceDialog', 'workspaceDialogSeqRef', `const openWorkspaceDialog = async () => {${openBody}}; return openWorkspaceDialog`)(
      { api: () => new Promise((r) => { resolveApi = r }), errorText: (error) => String(error) },
      setWorkspaceDialog,
      seqRef,
    )
    // eslint-disable-next-line no-new-func
    const closeFn = new Function('setWorkspaceDialog', 'workspaceDialogSeqRef', `const closeWorkspaceDialog = () => {${closeBody}}; return closeWorkspaceDialog`)(setWorkspaceDialog, seqRef)
    const pending = openFn()
    closeFn()
    calls.length = 0
    resolveApi({ available: true, workspaces: [] })
    await pending
    check('迟到工作区响应不重开弹窗', calls.length === 0, JSON.stringify(calls))
  } catch (error) {
    check('迟到工作区响应不重开弹窗', false, String(error))
  }
}

/* 5. banner 清除不抹掉新提示 */
{
  const helper = appSrc.slice(appSrc.indexOf('const clearBannerAfter = useCallback('), appSrc.indexOf('const showBanner = useCallback('))
  check('存在代次安全的 banner 清除助手', helper.includes('clearTimeout') && helper.includes('current ==='), 'missing clearBannerAfter')
  const raw = (appSrc.match(/window\.setTimeout\(\(\) => \{ setBanner\(''\) \}, 2400\)/g) ?? []).length
  check('无裸 banner 清除定时器', raw === 0, `${raw} raw timer(s)`)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
