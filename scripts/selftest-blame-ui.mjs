#!/usr/bin/env node
/** 逐行 Git Blame 右键菜单自测：静态契约 + 无浏览器运行时切换/清理/错误分支。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const partsDir = join(root, 'src', 'client')
const editorSource = readFileSync(join(partsDir, '20-editor.js'), 'utf8')
assert.match(editorSource, /id:\s*'ide\.gitBlame'/)
assert.match(editorSource, /G\.api\('git\.blame'/)
assert.match(editorSource, /inlineClassName:\s*'ide-blame-inline'/)
assert.match(readFileSync(join(partsDir, '00-core.js'), 'utf8'), /\.ide-blame-inline\{/)

const PARTS = ['00-core.js', '05-i18n.js', '10-icons.js', '18-markdown.js', '20-editor.js', '55-backdrop.js', '58-insert-ref.js', '58b-drag-ref.js']
const shared = readFileSync(join(root, 'shared', 'languages.js'), 'utf8').replace(/^export\s+/gm, '')
const source = shared + PARTS.map((name) => readFileSync(join(partsDir, name), 'utf8')).join('\n')

const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useEffect() {},
  useLayoutEffect() {},
}
const styleNodes = []
const document = {
  head: { append(node) { styleNodes.push(node) } },
  createElement(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      textContent: '',
      setAttribute(name, value) { this[name] = value },
    }
  },
  querySelector(selector) {
    const match = /^style\[data-ide="(.+?)"\]$/.exec(selector)
    return match === null ? null : styleNodes.find((node) => node['data-ide'] === match[1]) ?? null
  },
}
const window = { setTimeout() {}, requestAnimationFrame() {}, location: { protocol: 'http:', host: '127.0.0.1' } }
const factory = new Function(
  'React', 'h', 'window', 'document', 'globalThis', 'Blob', 'URL', 'Worker', 'localStorage',
  `const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React\n${source}\nreturn { G }`,
)
const { G } = factory(react, react.createElement, window, document, {}, undefined, undefined, undefined, undefined)

const monaco = { Range: class Range {
  constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
    Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
  }
} }

const projectRoot = '/repo'
const filePath = 'src/app.js'
const blameLines = [
  { line: 1, hash: 'abc1234def', short: 'abc1234d', author: 'Alice', date: '2026-01-01', summary: 'init' },
  { line: 3, hash: 'beef5678aa', short: 'beef5678', author: 'Bob', date: '2026-01-02', summary: 'fix *bug*' },
]
const calls = []
const toasts = []
let apiResult = { error: '', lines: blameLines }

G.projectRoot = projectRoot
G.api = async (name, args) => { calls.push({ name, args }); return apiResult }
G.refToast = (text, kind) => toasts.push({ text, kind })
G.errorText = (error) => String(error?.message ?? error ?? '')

function createModel() {
  const ids = new Map()
  let seq = 0
  return {
    uri: { fsPath: `${projectRoot}/${filePath}` },
    getLineCount: () => 3,
    getVersionId: () => 1,
    deltaDecorations(old, next) {
      for (const id of old) ids.delete(id)
      const added = []
      for (const item of next) { const id = `d${++seq}`; ids.set(id, item); added.push(id) }
      return added
    },
    activeIds: () => [...ids.keys()],
    activeDecorations: () => [...ids.values()],
  }
}

function createEditor(model) {
  const actions = []
  const handlers = { changeModel: [], changeContent: [], dispose: [] }
  return {
    actions,
    handlers,
    addAction(action) { actions.push(action) },
    getModel: () => model,
    deltaDecorations(old, next) { return model.deltaDecorations(old, next) },
    onDidChangeModel(fn) { handlers.changeModel.push(fn); return { dispose() {} } },
    onDidChangeModelContent(fn) { handlers.changeContent.push(fn); return { dispose() {} } },
    onDidDispose(fn) { handlers.dispose.push(fn); return { dispose() {} } },
  }
}

const { bindGitBlame, blameDecorations } = G.EditorPane.internals
const model = createModel()
const editor = createEditor(model)
bindGitBlame(monaco, editor)
const action = editor.actions.find((item) => item.id === 'ide.gitBlame')
assert.ok(action, 'ide.gitBlame action registered')
assert.equal(action.label, G.t('git.blameShow'))
assert.equal(action.contextMenuGroupId, 'navigation')
assert.equal(action.contextMenuOrder, 1.6)
assert.equal(action.precondition, undefined)

/* 首次触发：拉 blame 并挂装饰 */
await action.run()
assert.equal(calls.length, 1)
assert.deepEqual(calls[0], { name: 'git.blame', args: { root: projectRoot, path: filePath } })
assert.equal(model.activeIds().length, 2)
const first = model.activeDecorations()[0]
assert.deepEqual({ ...first.range }, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 })
assert.equal(first.options.after.content, ' abc1234d Alice')
assert.equal(first.options.after.inlineClassName, 'ide-blame-inline')
assert.match(first.options.hoverMessage.value, /abc1234d · Alice · 2026-01-01/)
assert.match(model.activeDecorations()[1].options.hoverMessage.value, /fix \\\*bug\\\*/)
assert.equal(styleNodes.length, 0, 'blame 样式统一由 00-core.js G.CSS 注入，不重复注入')

/* 再次触发：清除装饰，不重复请求 */
await action.run()
assert.equal(model.activeIds().length, 0)
assert.equal(calls.length, 1)

/* 第三次触发：重新查询并恢复装饰 */
await action.run()
assert.equal(calls.length, 2)
assert.equal(model.activeIds().length, 2)

/* 切换标签与内容编辑：清理旧装饰 */
for (const fn of editor.handlers.changeModel) fn()
assert.equal(model.activeIds().length, 0)
await action.run()
assert.equal(model.activeIds().length, 2)
for (const fn of editor.handlers.changeContent) fn()
assert.equal(model.activeIds().length, 0)

/* 错误与空结果分支 */
apiResult = { error: 'not a repo', lines: [] }
await action.run()
assert.equal(model.activeIds().length, 0)
assert.equal(toasts.at(-1).text, G.t('git.blameError', { error: 'not a repo' }))
apiResult = { error: '', lines: [] }
await action.run()
assert.equal(model.activeIds().length, 0)
assert.equal(toasts.at(-1).text, G.t('git.blameNone'))

/* 纯装饰函数：过滤非法行号、截断 8 位短 hash */
const built = blameDecorations(monaco, [
  { line: 0, short: 'a', author: 'A' },
  { line: 99, short: 'b', author: 'B' },
  { line: 2, short: '1234567890', author: 'C', date: '2026', summary: 's' },
], 3)
assert.equal(built.length, 1)
assert.equal(built[0].options.after.content, ' 12345678 C')

console.log('selftest-blame-ui: OK (action/toggle/clear/error/pure-helper)')
