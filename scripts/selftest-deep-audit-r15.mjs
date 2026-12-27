#!/usr/bin/env node
/**
 * 第十五轮全功能深度审计回归断言。
 * 用法：node scripts/selftest-deep-audit-r15.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/* ── 行为 1：AMD loader 回调成功但 window.monaco 缺失时不定居 pending ─── */
{
  const partsDir = join(ROOT, 'src', 'client')
  const shared = read('shared/languages.js').replace(/^export\s+/gm, '')
  const source = [shared, ...['00-core.js', '05-i18n.js', '10-icons.js', '20-editor.js'].map((n) => read(`src/client/${n}`))].join('\n')
  const react = {
    createElement: () => null,
    useState: () => [null, () => {}],
    useRef: () => ({ current: null }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const fakeWindow = { setTimeout: () => {}, requestAnimationFrame: () => {} }
  const loader = function (deps, ok) { ok() }
  loader.config = () => {}
  loader.reset = () => {}
  loader.getConfig = () => ({})
  fakeWindow.require = loader
  const factory = new Function(
    '__react', 'window', 'document', 'globalThis', 'Blob', 'URL', 'Worker', 'localStorage',
    `const React = __react; const h = React.createElement;
     const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React;
     ${source}; return { G }`,
  )
  const { G } = factory(react, fakeWindow, { querySelector: () => null, createElement: () => ({ remove() {} }), head: { append() {} } }, {}, undefined, undefined, undefined, undefined)
  const pending = G.EditorPane.internals.loadMonaco()
  const settled = await Promise.race([
    pending.then(() => 'resolved', (error) => `rejected:${error.message}`),
    new Promise((res) => setTimeout(() => res('pending'), 300)),
  ])
  check('succeed() 在 window.monaco 缺失时拒绝而非永久 pending', settled.startsWith('rejected:'), settled)
  const second = await Promise.race([
    G.EditorPane.internals.loadMonaco().then(() => 'resolved', (error) => `rejected:${error.message}`),
    new Promise((res) => setTimeout(() => res('pending'), 300)),
  ])
  check('失败原因被缓存，再次调用同样拒绝', second.startsWith('rejected:'), second)
}

/* ── 行为 2：openSessionInWorkspace 错误分支保留提示且不残留 pin ──────── */
{
  const src = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
  const start = src.indexOf('const openSessionInWorkspace = useCallback')
  const body = src.slice(start, src.indexOf('}, [project])', start))
  const errorIdx = body.indexOf("setBanner(G.t('session.uiNoSwitchSession'))")
  const catchIdx = body.indexOf('} catch (error)', errorIdx)
  const clearIdx = body.indexOf("setBanner('')")
  check('openSessionInWorkspace 错误提示之后不再无条件清空 banner', errorIdx >= 0 && catchIdx > errorIdx && !body.slice(errorIdx, catchIdx).includes("setBanner('')") && clearIdx > body.indexOf('service.openSession(sessionId)'), body.slice(errorIdx, catchIdx))
  check('openSessionInWorkspace 仅在 openSession 成功后置 pin', body.indexOf('sessionPinnedRef.current') > body.indexOf('service.openSession(sessionId)'))
}

/* ── 静态 3：用户可见错误文案走 i18n 字典，EN 纯英文 ─────────────────── */
{
  const core = read('src/client/05-i18n.js')
  const dict = (name) => {
    const from = core.indexOf(`const ${name} = {`)
    const to = core.indexOf('\n}', from)
    return new Set([...core.slice(from, to).matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1]))
  }
  const zh = dict('DICT_ZH')
  const en = dict('DICT_EN')
  const keys = [
    'monaco.initFailed', 'monaco.loaderMissing', 'monaco.moduleFailed', 'monaco.loaderConflict', 'monaco.loaderFailed',
    'editor.invalidEdit', 'editor.invalidEditRange', 'editor.outOfRangeEdit', 'editor.overlappingEdit',
    'terminal.ctorMissing', 'terminal.fitMissing',
  ]
  check('字典 ZH/EN 对称', zh.size === en.size && [...zh].every((k) => en.has(k)), `${zh.size}/${en.size}`)
  check('11 条用户可见错误文案均已入典', keys.every((k) => zh.has(k) && en.has(k)), keys.filter((k) => !zh.has(k) || !en.has(k)).join(','))
  const enBlock = core.slice(core.indexOf('const DICT_EN = {'), core.indexOf('\n}', core.indexOf('const DICT_EN = {')))
  const enValues = keys.map((k) => new RegExp(`'${k.replace('.', '\\.')}':\\s*'([^']*)'`).exec(enBlock)?.[1] ?? '')
  check('EN 错误文案无中文字符', enValues.every((v) => v !== '' && !/[\u4e00-\u9fff]/.test(v)), JSON.stringify(enValues))
  const editor = read('src/client/20-editor.js')
  const terminal = read('src/client/30-terminal.js')
  check('20-editor Monaco 加载错误全部走 G.t', !/new Error\([^)]*[\u4e00-\u9fff]/.test(editor.slice(editor.indexOf('function ideLoadMonaco'), editor.indexOf('function ideResetMonacoFailure'))))
  check('20-editor 编辑校验错误全部走 G.t', !/new Error\('[^']*[\u4e00-\u9fff]/.test(editor.slice(editor.indexOf('function ideApplyWorkspaceEdits'), editor.indexOf('function ideApplyWorkspaceEdits') + 3000)))
  check('30-terminal 资产加载错误全部走 G.t', !/new Error\('[^']*[\u4e00-\u9fff]/.test(terminal))
  check('Monaco loader 失败提示括号兼容英文界面', !/`（\$\{event\.type\}`/.test(editor), 'hint 仍带中文全角括号')
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
