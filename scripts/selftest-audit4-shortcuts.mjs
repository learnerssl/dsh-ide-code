import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src/client/85-shortcuts.js'), 'utf8')

const startMarker = '  const onKeyDown = (event) => {'
const endMarker = "  window.addEventListener('keydown', onKeyDown, true)"
const start = source.indexOf(startMarker)
const end = source.indexOf(endMarker, start)
assert.ok(start >= 0 && end > start, '无法从 85-shortcuts.js 抽取 onKeyDown 源码')
const onKeyDownSource = source.slice(start, end)

function makeHarness({ action, focusEditor, handler, activeElement, focusRegion, regions }) {
  let preventCalls = 0
  let stopCalls = 0
  let handlerCalls = 0
  const G = {
    shortcutAction: () => action,
    shortcutServiceActive: null,
    ideShortcutsBlocked: () => false,
    isGitCommitInputFocused: () => false,
    api: () => Promise.resolve(),
  }
  const document = {
    activeElement: activeElement === undefined ? {
      closest: (selector) => (focusEditor && selector === '.monaco-editor' ? {} : null),
    } : activeElement,
  }
  const region = focusRegion === undefined ? (focusEditor ? 'editable' : 'page') : focusRegion
  const sandbox = {
    G,
    document,
    navigator: { platform: 'MacIntel' },
    console,
    ideKeyDiagnosticsLeft: 0,
    ideShortcutFiredLogsLeft: 0,
    ideShortcutHandlers: { [action]: () => { handlerCalls += 1; handler() } },
    ideFocusRegion: () => region,
    ideShortcutRegionsAllow: (candidate, targetRegion) => {
      const list = regions === undefined ? undefined : regions[candidate]
      return list === undefined || list.length === 0 ? true : list.includes(targetRegion)
    },
  }
  const onKeyDown = vm.runInNewContext(`${onKeyDownSource}\n onKeyDown`, sandbox, { filename: '85-shortcuts.js#onKeyDown' })
  const event = {
    key: '/',
    code: 'Slash',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    target: { tagName: 'TEXTAREA' },
    preventDefault() { preventCalls += 1; this.defaultPrevented = true },
    stopPropagation() { stopCalls += 1 },
  }
  return {
    fire: () => onKeyDown(event),
    counts: () => ({ preventCalls, stopCalls, handlerCalls }),
  }
}

// 外部聚焦：commentLine 既不执行 handler，也不吞按键（preventDefault/stopPropagation）
{
  const h = makeHarness({ action: 'commentLine', focusEditor: false, handler: () => {} })
  h.fire()
  assert.deepEqual(h.counts(), { preventCalls: 0, stopCalls: 0, handlerCalls: 0 },
    '焦点在终端/聊天时 commentLine 不得拦截按键')
}

// 编辑器聚焦：commentLine 仍需 preventDefault 并执行 handler
{
  const h = makeHarness({ action: 'commentLine', focusEditor: true, handler: () => {} })
  h.fire()
  assert.deepEqual(h.counts(), { preventCalls: 1, stopCalls: 1, handlerCalls: 1 },
    '焦点在 monaco-editor 时 commentLine 应正常拦截并调用 handler')
}

// activeElement 为 null：按外部聚焦处理
{
  const h = makeHarness({ action: 'commentLine', activeElement: null, handler: () => {} })
  h.fire()
  assert.deepEqual(h.counts(), { preventCalls: 0, stopCalls: 0, handlerCalls: 0 })
}

// 快捷键清单把生效范围写进帮助面板：三个有焦点/上下文限制的动作必须带 scopeKey 并被渲染
{
  const help = fs.readFileSync(path.join(root, 'src/client/89-app-helpers.js'), 'utf8') + fs.readFileSync(path.join(root, 'src/client/90-app.js'), 'utf8')
  const scopeKeys = ['shortcuts.scope.commitInput', 'shortcuts.scope.clearTerminal', 'shortcuts.scope.toggleTerminal']
  for (const key of scopeKeys) {
    assert.ok(source.includes(`scopeKey: '${key}'`), `85-shortcuts.js 缺少 ${key}`)
    assert.ok(help.includes('t(entry.scopeKey)'), '90-app.js 帮助面板未渲染 scopeKey')
  }
}

// 快捷键清单与处理器一一对应：清单里新增动作却忘了挂 handler 时，帮助面板会显示但按键无反应
{
  const listStart = source.indexOf('G.SHORTCUTS = [')
  const listEnd = source.indexOf('\n]', listStart)
  assert.ok(listStart >= 0 && listEnd > listStart, '无法从 85-shortcuts.js 抽取 SHORTCUTS 清单')
  const list = source.slice(listStart, listEnd)
  const actions = [...list.matchAll(/\{ action: '([^']+)'/g)].map((match) => match[1])
  assert.ok(actions.length > 0, 'SHORTCUTS 清单为空')

  const help = fs.readFileSync(path.join(root, 'src/client/89-app-helpers.js'), 'utf8') + fs.readFileSync(path.join(root, 'src/client/90-app.js'), 'utf8')
  const handlersStart = help.indexOf('const ideShortcutHandlers = useMemo(() => ({')
  const handlersEnd = help.indexOf('}), [', handlersStart)
  assert.ok(handlersStart >= 0 && handlersEnd > handlersStart, '无法从 90-app.js 抽取 ideShortcutHandlers')
  const handlers = help.slice(handlersStart, handlersEnd)
  for (const action of actions) {
    assert.ok(handlers.includes(`    ${action}: (`), `快捷键 ${action} 没有对应 handler`)
    assert.ok(source.includes(`labelKey:`) && help.includes('t(entry.labelKey)'), '快捷键帮助面板未渲染 labelKey')
  }
}

// 终端焦点：命令表 regions 未声明 terminal 的动作必须放行给 shell（Ctrl+W 不能关编辑器标签）
{
  const h = makeHarness({
    action: 'closeTab',
    focusEditor: false,
    focusRegion: 'terminal',
    regions: { closeTab: ['page', 'editable'] },
    handler: () => {},
  })
  h.fire()
  assert.deepEqual(h.counts(), { preventCalls: 0, stopCalls: 0, handlerCalls: 0 },
    '焦点在终端时 closeTab 不得拦截 Ctrl+W')
}

// 终端焦点：声明了 terminal 的动作照常拦截（保存/清终端/开关终端面板）
{
  const h = makeHarness({
    action: 'save',
    focusEditor: false,
    focusRegion: 'terminal',
    regions: { save: ['page', 'editable', 'terminal'] },
    handler: () => {},
  })
  h.fire()
  assert.deepEqual(h.counts(), { preventCalls: 1, stopCalls: 1, handlerCalls: 1 },
    '焦点在终端时 save 应正常拦截')
}

// 命令表真身：closeTab 的 regions 不含 terminal，save/clearTerminal 含 terminal
{
  const tableStart = source.indexOf('const IDE_SHORTCUT_COMMANDS = [')
  const tableEnd = source.indexOf('\n]', tableStart)
  assert.ok(tableStart >= 0 && tableEnd > tableStart, '无法抽取 IDE_SHORTCUT_COMMANDS')
  const table = vm.runInNewContext(`${source.slice(tableStart, tableEnd + 2).replace('const ', 'globalThis.__table = ')}; __table`, {})
  const regionsOf = (action) => table.find((cmd) => cmd.action === action)?.regions ?? null
  assert.ok(Array.isArray(regionsOf('closeTab')) && regionsOf('closeTab').includes('terminal') === false
    && regionsOf('closeTab').includes('editable'), 'closeTab 应只声明 page/editable，不含 terminal')
  for (const action of ['save', 'clearTerminal', 'toggleTerminal', 'newTerminal']) {
    assert.ok(regionsOf(action)?.includes('terminal') === true, `${action} 应声明 terminal 区域`)
  }
}

console.log('PASS 8/8')
