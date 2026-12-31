/**
 * 无障碍落地 + classIndex 并行化自测。
 * 直接执行源码里被改到的表达式/函数，断言渲染属性与运行结果，而非查源码子串。
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import vm from 'node:vm'

const root = fileURLToPath(new URL('..', import.meta.url))
const refSrc = readFileSync(join(root, 'src/client/58-insert-ref.js'), 'utf8')
const panelsSrc = readFileSync(join(root, 'src/client/50-panels.js'), 'utf8')
const coreSrc = readFileSync(join(root, 'src/client/00-core.js'), 'utf8')
const appSrc = readFileSync(join(root, 'src/client/89-app-helpers.js'), 'utf8') + readFileSync(join(root, 'src/client/90-app.js'), 'utf8')
const assistSrc = readFileSync(join(root, 'host/assist.js'), 'utf8')

let failed = 0
function check(label, ok, detail) {
  if (ok) return
  failed += 1
  process.stderr.write(`FAIL ${label}: ${detail ?? ''}\n`)
}

function matching(src, openAt, openChar, closeChar) {
  let depth = 0
  let i = openAt
  while (i < src.length) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue }
    if (c === "'" || c === '"' || c === '`') {
      const q = c; i += 1
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === q) { i += 1; break }
        i += 1
      }
      continue
    }
    if (c === openChar) depth += 1
    else if (c === closeChar) { depth -= 1; if (depth === 0) return i }
    i += 1
  }
  throw new Error(`unbalanced ${openChar}`)
}

function extractFunction(src, marker) {
  const at = src.indexOf(marker)
  if (at < 0) throw new Error(`missing function ${marker}`)
  const openAt = src.indexOf('{', at)
  return src.slice(at, matching(src, openAt, '{', '}') + 1)
}

function extractUntil(src, marker, endMarker) {
  const at = src.indexOf(marker)
  const end = src.indexOf(endMarker, at)
  if (at < 0 || end < 0) throw new Error(`missing range ${marker} .. ${endMarker}`)
  return src.slice(at, end)
}

/** 取包住 marker 的最近一个 h(...) 调用，执行它得到真实 vnode。 */
function enclosingCall(src, marker, occurrence = 0) {
  let at = -1
  for (let i = 0; i <= occurrence; i += 1) at = src.indexOf(marker, at + 1)
  if (at < 0) throw new Error(`missing marker ${marker}`)
  for (let i = at; i >= 0; i -= 1) {
    if (!src.startsWith('h(', i)) continue
    const end = matching(src, i + 1, '(', ')')
    if (end > at) return src.slice(i, end + 1)
  }
  throw new Error(`no enclosing h call for ${marker}`)
}

function evalExpr(code, ctx) {
  return vm.runInNewContext(`(${code})`, vm.createContext(ctx))
}

const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
const t = (key) => key
const stubIcon = () => null
const mockG = () => ({
  Icon: stubIcon,
  IconButton: stubIcon,
  Button: stubIcon,
  MenuItem: (props) => ({ type: 'menuitem', props }),
  portal: (node) => node,
  basename: (path) => path,
})

// 1. refToast：错误/成功共用同一 host，role 与 aria-live 每次调用都要更新
{
  const attrs = {}
  const host = { style: {}, textContent: '', parentNode: null, setAttribute: (k, v) => { attrs[k] = v } }
  const overlayRoot = { appendChild: () => { host.parentNode = overlayRoot } }
  const document = {
    getElementById: () => host,
    createElement: () => host,
    body: { appendChild: () => { host.parentNode = document.body } },
    querySelector: (selector) => selector === '.ide-main-row'
      ? { getBoundingClientRect: () => ({ left: 480, width: 1520 }) }
      : selector === '.ide-overlay-root' ? overlayRoot : null,
  }
  const ctx = vm.createContext({ document, window: { setTimeout: () => 1 }, clearTimeout: () => {}, G: {} })
  const toast = vm.runInNewContext(`(${extractFunction(refSrc, 'function refToast(text, kind)')})`, ctx)
  ctx.G.refToast = toast
  toast('done')
  check('refToast 成功提示为 status/polite', attrs.role === 'status' && attrs['aria-live'] === 'polite', JSON.stringify(attrs))
  toast('boom', 'err')
  check('refToast 错误提示切换为 alert/assertive 且复用节点', attrs.role === 'alert' && attrs['aria-live'] === 'assertive' && attrs['aria-live'] !== undefined, JSON.stringify(attrs))
  check('refToast 文本仍写入', host.textContent === 'boom', host.textContent)
  check('refToast 在 IDE 主区居中而非窗口居中', host.style.left === '1240px', String(host.style.left))
  check('refToast 挂在 IDE 覆盖层内，退出即销毁', host.parentNode === overlayRoot, String(host.parentNode === overlayRoot))
}

// 2. 搜索开关：states 要在 aria-pressed 上可见，图标按钮要有可读名称
{
  const code = enclosingCall(panelsSrc, "className: 'ide-search-toggles'")
  const setters = []
  const render = (caseSensitive, wholeWord, regex) => evalExpr(code, {
    h, t, caseSensitive, wholeWord, regex,
    setCaseSensitive: (v) => setters.push(['case', v]),
    setWholeWord: (v) => setters.push(['word', v]),
    setRegex: (v) => setters.push(['regex', v]),
  })
  const off = render(false, false, false)
  const buttons = off.children
  check('搜索三个开关仍是 button', buttons.length === 3 && buttons.every((b) => b.type === 'button'), JSON.stringify(buttons.map((b) => b.type)))
  check('关闭态 aria-pressed=false', buttons.every((b) => b.props['aria-pressed'] === 'false'), JSON.stringify(buttons.map((b) => b.props['aria-pressed'])))
  check('开关有 aria-label', ['search.caseSensitive', 'search.wholeWord', 'search.regex'].every((k, i) => buttons[i].props['aria-label'] === k), JSON.stringify(buttons.map((b) => b.props['aria-label'])))
  const on = render(true, false, false)
  check('开启态 aria-pressed=true', on.children[0].props['aria-pressed'] === 'true', String(on.children[0].props['aria-pressed']))
  buttons[0].props.onClick()
  check('点击仍走原 setter 的取反 updater', typeof setters[0]?.[1] === 'function' && setters[0][1](false) === true, JSON.stringify(setters))
}

// 3. 两条错误横幅都要能被读屏播报
{
  const code = enclosingCall(appSrc, "className: 'ide-error-banner'", 1)
  const node = evalExpr(code, {
    h, t, G: mockG(), banner: 'boom', bannerAction: null,
    setBanner: () => {}, setBannerAction: () => {},
  })
  check('错误横幅 role=alert/aria-live=assertive', node.props.role === 'alert' && node.props['aria-live'] === 'assertive', JSON.stringify(node.props))
  const stale = evalExpr(enclosingCall(appSrc, "borderColor: 'var(--dsw-alias-state-warn-primary)'"), {
    h, t, G: mockG(), setHostStale: () => {},
  })
  check('host 过期提示 role=status/aria-live=polite', stale.props.role === 'status' && stale.props['aria-live'] === 'polite', JSON.stringify(stale.props))
}

// 4. 编辑器标签栏与标签项的 tab 语义
{
  const code = enclosingCall(appSrc, "className: 'ide-tabs'")
  const tabs = [{ path: 'a.php', title: 'a' }, { path: 'b.php', title: 'b' }]
  const node = evalExpr(code, {
    h, t, G: mockG(), tabs, navButtons: null, activePath: 'a.php', problems: {}, tabsStripRef: { current: null },
    handleSelectTab: () => {}, pinTab: () => {}, setTabMenu: () => {},
  })
  check('标签容器 role=tablist', node.props.role === 'tablist', String(node.props.role))
  const tabNodes = node.children.filter((child) => child && child.props?.role === 'tab')
  check('两个标签仍是 role=tab', tabNodes.length === 2, String(tabNodes.length))
  check('标签 aria-controls 指向编辑器区', tabNodes.every((child) => child.props['aria-controls'] === 'ide-editor-host'), JSON.stringify(tabNodes.map((child) => child.props['aria-controls'])))
  const hostCode = enclosingCall(appSrc, "className: 'ide-editor-host'")
  const hostNode = evalExpr(hostCode, {
    h, t, G: { ...mockG(), Empty: () => null, FirstRunGuide: () => null },
    activeTab: null, welcome: null, onboardingDismissed: true,
    openPickerFiles: () => {}, onboardingAi: () => {},
    setShortcutsTab: () => {}, setShortcutsOpen: () => {},
  })
  check('编辑器区提供受控面板 id', hostNode.props.id === 'ide-editor-host', String(hostNode.props.id))
  let emptyUsed = false
  const guideNode = evalExpr(hostCode, {
    h, t, G: { ...mockG(), Empty: () => { emptyUsed = true; return null }, FirstRunGuide: () => 'guide' },
    activeTab: null, welcome: null, onboardingDismissed: false,
    openPickerFiles: () => {}, onboardingAi: () => {},
    setShortcutsTab: () => {}, setShortcutsOpen: () => {},
  })
  check('首次进入只渲染引导卡且不叠加空文件提示', guideNode.children.length === 1 && guideNode.children[0].type?.name === 'FirstRunGuide' && !emptyUsed, JSON.stringify(guideNode.children.map((child) => child.type?.name)))
  check('引导卡容器占满编辑器区并双向居中', /\.ide-firstrun-wrap\{[^}]*height:100%[^}]*align-items:center;justify-content:center/.test(coreSrc), '')
}

// 5. 三处右键菜单 role=menu + 焦点归还 hook 接线；执行真实表达式，不做源码文本断言
{
  const tabMenuRef = { current: null }
  const tabMenuNode = evalExpr(enclosingCall(appSrc, 'style: { left: tabMenu.x'), {
    h, t, G: mockG(), tabMenuRef, tabMenu: { x: 1, y: 2, path: 'a.php' },
    activePath: 'a.php', activeTab: null,
    setTabMenu: () => {}, closeTabWithConfirm: () => {}, closeOtherTabs: () => {},
    closeAllTabs: () => {}, copyText: () => {}, tabAbsolutePath: () => '', pinTab: () => {},
  })
  const headMenuRef = { current: null }
  const rowMenuRef = { current: null }
  const menuCtx = {
    h, t, G: mockG(), window: { confirm: () => true }, props: {}, repo: null,
    headMenuRef, rowMenuRef,
    headMenu: { x: 1, y: 2 }, rowMenu: { x: 3, y: 4, change: { path: 'a.php', staged: false, untracked: false } },
    unstaged: [], staged: [], changes: [], stashes: [],
    menuAction: (fn) => fn, act: async () => {}, stashCurrent: () => {},
    setStashOpen: () => {}, loadStashes: () => {},
    changeWithRepo: (change) => change, copyText: () => {},
    setHeadMenu: () => {}, setRowMenu: () => {},
  }
  menuCtx.G.api = async () => ({})
  const headMenuNode = evalExpr(enclosingCall(panelsSrc, 'style: { left: headMenu.x'), menuCtx)
  const rowMenuNode = evalExpr(enclosingCall(panelsSrc, 'style: { left: rowMenu.x'), menuCtx)
  for (const [label, node, ref] of [
    ['标签右键菜单', tabMenuNode, tabMenuRef],
    ['Git 头部菜单', headMenuNode, headMenuRef],
    ['Git 行菜单', rowMenuNode, rowMenuRef],
  ]) {
    check(`${label} role=menu`, node.props.role === 'menu', JSON.stringify(node.props))
    check(`${label} tabIndex=-1`, node.props.tabIndex === -1, String(node.props.tabIndex))
    check(`${label} 挂了 focus ref`, node.props.ref === ref, 'ref mismatch')
  }
  const closed = []
  const wired = []
  const hookCtx = vm.createContext({
    G: { useExplorerMenuFocus: (...args) => wired.push(args) },
    headMenu: { x: 1 }, headMenuRef, rowMenu: { x: 2 }, rowMenuRef,
    tabMenu: { x: 3 }, tabMenuRef,
    setHeadMenu: (v) => closed.push(['head', v]),
    setRowMenu: (v) => closed.push(['row', v]),
    setTabMenu: (v) => closed.push(['tab', v]),
  })
  for (const src of [panelsSrc, appSrc]) {
    for (const line of src.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('G.useExplorerMenuFocus(')) continue
      if (!/(head|row|tab)MenuRef/.test(trimmed)) continue
      vm.runInNewContext(trimmed, hookCtx)
    }
  }
  check('三处菜单都接了 focus hook', wired.length === 3, String(wired.length))
  check('hook 收到对应菜单与 ref', wired[0]?.[0] === hookCtx.headMenu && wired[0]?.[1] === headMenuRef && wired[1]?.[0] === hookCtx.rowMenu && wired[1]?.[1] === rowMenuRef && wired[2]?.[0] === hookCtx.tabMenu && wired[2]?.[1] === tabMenuRef, JSON.stringify(wired.map((w) => [w[0], w[1]])))
  wired.forEach(([, , , onClose]) => onClose?.())
  check('hook 关闭回调复位菜单状态', JSON.stringify(closed) === JSON.stringify([['head', null], ['row', null], ['tab', null]]), JSON.stringify(closed))
}

// 6. classIndex：并行读但保持 first-win 顺序，输出与串行版逐字段等价
{
  const { mapBounded } = await import('../host/fs.js')
  const { maskNonCode } = await import('../host/assist.js')
  const dir = await mkdtemp(join(tmpdir(), 'ide-a11y-classindex-'))
  const rels = ['b.php', 'a.php', 'sub/c.php', 'd.php']
  await mkdir(join(dir, 'sub'))
  await writeFile(join(dir, 'a.php'), '<?php\nnamespace App;\nclass Alpha {}\ninterface Iface {}\n')
  await writeFile(join(dir, 'b.php'), '<?php\nnamespace App\\Sub;\nfinal class Beta {}\ntrait Alpha {}\n')
  await writeFile(join(dir, 'sub', 'c.php'), '<?php\nnamespace Zed;\nenum Color {}\n')
  /* 注释与字符串里的 class 字面量不是声明：掩码不到位会生成错误的「导入 X」quickfix */
  await writeFile(join(dir, 'd.php'), "<?php\nnamespace App;\n// class Ghost {}\n$label = 'class Phantom';\nclass Real {}\n")
  let peak = 0
  let active = 0
  let opens = 0
  const countedOpen = async (...args) => {
    opens += 1
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 1))
    try { return await open(...args) } finally { active -= 1 }
  }
  const ctx = vm.createContext({
    CLASS_INDEX: new Map(),
    CLASS_INDEX_TTL: 60000,
    CLASS_INDEX_PREFIX_BYTES: 16 * 1024,
    CLASS_INDEX_TEXT_LIMIT: 4000,
    walkPhpFiles: async () => rels,
    open: countedOpen,
    join,
    Buffer,
    mapBounded,
    maskNonCode,
  })
  const classIndex = vm.runInNewContext(`(${extractUntil(assistSrc, 'async function classIndex(root)', '/* ── 文本工具')})`, ctx)
  const result = await classIndex(dir)
  const expected = {
    Alpha: { fqcn: 'App\\Sub\\Alpha', namespace: 'App\\Sub', path: 'b.php' },
    Iface: { fqcn: 'App\\Iface', namespace: 'App', path: 'a.php' },
    Beta: { fqcn: 'App\\Sub\\Beta', namespace: 'App\\Sub', path: 'b.php' },
    Color: { fqcn: 'Zed\\Color', namespace: 'Zed', path: 'sub/c.php' },
    Real: { fqcn: 'App\\Real', namespace: 'App', path: 'd.php' },
  }
  const normalized = (map) => JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)))
  check('classIndex 输出与串行版等价（含 first-win）', normalized(result) === normalized(new Map(Object.entries(expected))), normalized(result))
  check('注释/字符串里的 class 不进类索引', !result.has('Ghost') && !result.has('Phantom'), JSON.stringify([...result.keys()]))
  check('classIndex 读取确实并发', peak > 1, `peak=${peak}`)
  check('classIndex 并发有上界', peak <= 8, `peak=${peak}`)
  const opensBefore = opens
  const cached = await classIndex(dir)
  check('classIndex 缓存命中不重读', cached === result && opens === opensBefore, `opens ${opensBefore}->${opens}`)
  await rm(dir, { recursive: true, force: true })
}

if (failed > 0) {
  process.stderr.write(`selftest-a11y-landing: ${failed} failed\n`)
  process.exit(1)
}
process.stdout.write('selftest-a11y-landing: all passed\n')
