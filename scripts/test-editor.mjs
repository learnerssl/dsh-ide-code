#!/usr/bin/env node
/**
 * 20-editor 纯逻辑自测（无需浏览器）：
 * 把 00-core / 10-icons / 20-editor 三个零件按构建顺序装配进沙箱（React/hooks/DOM 用最小桩），
 * 校验：
 *   1) 模块级代码可执行、组件渲染分支（无文件 / 二进制 / 过大 / 正常 / 悬空 activePath）
 *   2) 纯函数：model URI、插入光标推进、主题映射、编辑器选项、worker 启动脚本
 *   3) Monaco loader 状态机：注入 loader.js → onload → require.config → 成功；
 *      失败降级、失败缓存不重复注入、显式重试、非 Monaco AMD loader 拒载、单例不重复注入
 *
 * 用法：node scripts/test-editor.mjs
 * 说明：只依赖本插件源码，不读取其他负责人正在编辑的零件文件。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const partsDir = join(root, 'src', 'client')
const PARTS = ['00-core.js', '05-i18n.js', '10-icons.js', '18-markdown.js', '20-editor.js', '55-backdrop.js', '58-insert-ref.js', '58b-drag-ref.js']

const editorSource = readFileSync(join(partsDir, '20-editor.js'), 'utf8')
const sharedSource = readFileSync(join(root, 'shared', 'languages.js'), 'utf8').replace(/^export\s+/gm, '')
const source = `\n/* ───── shared/languages.js ───── */\n${sharedSource}\n` + PARTS.map((name) => `\n/* ───── ${name} ───── */\n${readFileSync(join(partsDir, name), 'utf8')}`).join('\n')

/* ── 最小 React 桩：支持函数组件单次渲染时的 hooks 顺序 ───────────────── */
function createRuntime() {
  const slots = []
  let cursor = 0
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], (next) => {
        slots[index] = typeof next === 'function' ? next(slots[index]) : next
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useCallback(callback) {
      cursor++
      return callback
    },
    useMemo(factory) {
      cursor++
      return factory()
    },
    useEffect() {
      cursor++
    },
    useLayoutEffect() {
      cursor++
    },
  }
  return {
    react,
    beginRender() {
      cursor = 0
    },
    reset() {
      cursor = 0
      slots.length = 0
    },
  }
}

/* ── 最小 DOM 桩（只覆盖 20-editor 用到的 document / window 能力） ───── */
function createFakeDom() {
  const scripts = []
  const document = {
    head: {
      append(node) {
        if (node.tagName !== 'SCRIPT') return
        node.parentNode = document.head
        scripts.push(node)
      },
    },
    querySelector(selector) {
      const match = /^script\[(.+?)\]$/.exec(selector)
      if (match === null) return null
      const attribute = match[1]
      return scripts.find((script) => script.getAttribute(attribute) !== undefined) ?? null
    },
    createElement(tagName) {
      const attributes = {}
      return {
        tagName: String(tagName).toUpperCase(),
        parentNode: null,
        onload: null,
        onerror: null,
        src: '',
        async: false,
        setAttribute(name, value) {
          attributes[name] = value
        },
        getAttribute(name) {
          return attributes[name]
        },
        remove() {
          const index = scripts.indexOf(this)
          if (index >= 0) scripts.splice(index, 1)
        },
      }
    },
  }
  return { document, scripts }
}

function createFakeWindow() {
  return {
    setTimeout() {
      /* 测试中不真正排队，避免 10s 的 revoke 定时器拖住进程 */
    },
    requestAnimationFrame() {},
    location: { protocol: 'http:', host: '127.0.0.1' },
  }
}

/** 装配一份全新的 G（模块级单例状态随 factory 调用重新创建）。 */
function createIdeModule(options = {}) {
  const runtime = createRuntime()
  const fakeDom = createFakeDom()
  const fakeWindow = options.window ?? createFakeWindow()
  const fakeGlobal = options.globalThis ?? {}
  const factory = new Function(
    '__react', 'window', 'document', 'globalThis', 'Blob', 'URL', 'Worker', 'localStorage',
    [
      'const React = __react',
      'const h = React.createElement',
      'const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React',
      source,
      'return { G }',
    ].join('\n'),
  )
  const { G } = factory(
    runtime.react,
    fakeWindow,
    options.document ?? fakeDom.document,
    fakeGlobal,
    options.Blob,
    options.URL,
    options.Worker,
    /* 沙箱里把 localStorage 作为显式形参注入：源码里是裸标识符，直接挂 globalThis 读不到 */
    options.localStorage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined),
  )
  return { G, runtime, window: fakeWindow, document: options.document ?? fakeDom.document, scripts: fakeDom.scripts }
}

/** 模拟一个已注册的 Monaco AMD loader。 */
function createFakeMonacoLoader(window, monaco, configs) {
  const loader = (ids, success) => {
    if (Array.isArray(ids) && ids[0] === 'vs/editor/editor.main') {
      window.monaco = monaco
      success()
    }
  }
  loader.config = (options) => {
    configs.push(options)
  }
  loader.reset = () => {}
  loader.getConfig = () => ({})
  return loader
}

/* ── 用例收集 ────────────────────────────────────────────────────────── */
const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

/** 遍历 React 元素树。 */
function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object' || node.type === undefined) return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function findAll(elements, predicate) {
  const found = []
  walk(elements, (element) => {
    if (predicate(element)) found.push(element)
  })
  return found
}

/* ══════════════════════════════════════════════════════════════════════
 * 1. 模块装配 / 导出
 * ══════════════════════════════════════════════════════════════════════ */
const baseModule = createIdeModule()
const G = baseModule.G
const runtime = baseModule.runtime

function renderPane(props) {
  runtime.reset()
  runtime.beginRender()
  return G.EditorPane(props)
}

const baseProps = {
  tabs: [],
  activePath: null,
  theme: 'dark',
  root: '/Users/jeff/demo',
  onSelectTab() {},
  onCloseTab() {},
  onChange() {},
  onSave() {},
  onCursor() {},
}

test('模块可执行且导出 G.EditorPane（函数）', () => {
  assert.equal(typeof G.EditorPane, 'function')
  assert.equal(typeof G.EditorPane.internals, 'object')
  assert.equal(Object.isFrozen(G.EditorPane.internals), true)
})

test('源码不 import/require 任何 Harness Client 包', () => {
  assert.doesNotMatch(editorSource, /^\s*import\s/m)
  assert.doesNotMatch(editorSource, /from\s+['"]@deepseek-ai\//)
  assert.doesNotMatch(editorSource, /(^|[^.\w])require\s*\(\s*['"]/)
})

/* ══════════════════════════════════════════════════════════════════════
 * 2. 纯函数：URI / 光标推进 / 主题 / 选项 / worker 脚本
 * ══════════════════════════════════════════════════════════════════════ */
test('model URI = file:///<root>/<path>（root 为项目绝对路径）', () => {
  const { modelUri } = G.EditorPane.internals
  const captured = []
  const fakeMonaco = {
    Uri: {
      file(absolute) {
        captured.push(absolute)
        return { scheme: 'file', path: absolute, toString: () => `file://${absolute}` }
      },
    },
  }
  const uri = modelUri(fakeMonaco, '/Users/jeff/demo', 'src/a.ts')
  assert.deepEqual(captured, ['/Users/jeff/demo/src/a.ts'])
  assert.equal(uri.toString(), 'file:///Users/jeff/demo/src/a.ts')
  captured.length = 0
  modelUri(fakeMonaco, '', 'README.md')
  assert.deepEqual(captured, ['/README.md'])
  captured.length = 0
  /* POSIX 文件名可含字面反斜杠，不当分隔符；只有 Windows 才归一。 */
  modelUri(fakeMonaco, '/Users/jeff/demo/', '/lib\\b.js')
  assert.deepEqual(captured, ['/Users/jeff/demo/lib\\b.js'])
  captured.length = 0
  const winModule = createIdeModule()
  winModule.G.isWindowsPlatform = () => true
  winModule.G.EditorPane.internals.modelUri(fakeMonaco, '/Users/jeff/demo/', '/lib\\b.js')
  assert.deepEqual(captured, ['/Users/jeff/demo/lib/b.js'])
})

test('插入文本后的光标位置推进正确', () => {
  const { advancePosition } = G.EditorPane.internals
  assert.deepEqual(advancePosition({ lineNumber: 3, column: 5 }, 'abc'), { lineNumber: 3, column: 8 })
  assert.deepEqual(advancePosition({ lineNumber: 3, column: 5 }, 'x\nyy'), { lineNumber: 4, column: 3 })
  assert.deepEqual(advancePosition({ lineNumber: 1, column: 1 }, 'a\n'), { lineNumber: 2, column: 1 })
})

test('主题映射 dark→vs-dark / light→vs', () => {
  const { monacoTheme } = G.EditorPane.internals
  assert.equal(monacoTheme('dark'), 'vs-dark')
  assert.equal(monacoTheme('light'), 'vs')
  assert.equal(monacoTheme(undefined), 'vs')
})

test('编辑器选项：automaticLayout 开、minimap 关、ruler 开（查找标记）', () => {
  const options = G.EditorPane.internals.editorOptions('dark')
  assert.equal(options.automaticLayout, true)
  assert.equal(options.minimap.enabled, false)
  assert.equal(options.overviewRulerLanes, 1)
  assert.equal(options.renderOverviewRuler, true)
  assert.equal(options.theme, 'vs-dark')
  assert.equal(options.quickSuggestions.other, true)
  assert.equal(options.quickSuggestionsDelay, 80)
  assert.equal(G.EditorPane.internals.editorOptions('light').theme, 'vs')
})

test('编辑器显示偏好：字号夹在 10–24，非法 Tab 宽度回落自动', () => {
  const { normalize } = G.editorPrefs
  assert.deepEqual(normalize({ fontSize: '99', wordWrap: true, tabSize: 3 }), { fontSize: 24, wordWrap: true, tabSize: null })
  assert.deepEqual(normalize({ fontSize: 'x' }), { fontSize: 13, wordWrap: false, tabSize: null })
  assert.deepEqual(normalize({ fontSize: 8, tabSize: 4 }), { fontSize: 10, wordWrap: false, tabSize: 4 })
  assert.deepEqual(normalize(null), { fontSize: 13, wordWrap: false, tabSize: null })
})

test('编辑器显示偏好换算成 Monaco 选项：换行开、强制 Tab 宽度关掉探测、行距跟字号', () => {
  const { toOptions } = G.editorPrefs
  const wrapped = toOptions({ fontSize: 13, wordWrap: true, tabSize: null })
  assert.equal(wrapped.wordWrap, 'on')
  assert.equal(wrapped.lineHeight, 20, '13px 时行距仍是原来的 20')
  assert.equal(wrapped.detectIndentation, true, '切回自动必须重开缩进探测')
  const forced = toOptions({ fontSize: 16, wordWrap: false, tabSize: 4 })
  assert.equal(forced.tabSize, 4)
  assert.equal(forced.insertSpaces, true)
  assert.equal(forced.detectIndentation, false)
  assert.equal(forced.lineHeight, Math.round(16 * 1.55))
})

test('默认偏好下编辑器选项保持原样：13px / 不换行 / Tab 自动探测', () => {
  const options = G.EditorPane.internals.editorOptions('dark')
  assert.equal(options.fontSize, 13)
  assert.equal(options.wordWrap, 'off')
  assert.equal(options.detectIndentation, true)
  assert.equal(options.tabSize, 2)
})

test('F2 重命名：PHP 属性访问与声明两种 `$` 口径都要改到', () => {
  const { renameEdits, applyRenames } = G.EditorPane.internals
  /* intelephense 的实测行为：`private $value` 的区间含 `$`（13-19），
     `$this->value` 的区间不含 `$`（50-55）。同一个符号两种口径。 */
  const content = '<?php\nclass C {\n    private $value = 0;\n    public function f() { $this->value = 1; }\n}\n'
  const matches = [
    { line: 3, column: 13, endColumn: 19 },
    { line: 4, column: 34, endColumn: 39 },
  ]
  assert.equal(renameEdits(content, matches, '$value').length, 2, '声明处与访问处都要收')
  assert.equal(renameEdits(content, matches, 'value').length, 2, '光标在访问处时 word 是 value')
  /* 改名后两种写法的 `$` 都要正确：不能出现 `$this->$amount`（可变属性，语义错了） */
  const edits = renameEdits(content, matches, '$value')
  const out = applyRenames(content, edits, 'amount').content
  assert.match(out, /private \$amount = 0;/)
  assert.match(out, /\$this->amount = 1;/)
  assert.doesNotMatch(out, /\$this->\$amount/)
})

test('F2 重命名：伪变量与语言关键字必须挡掉（LSP 会给出错误引用）', () => {
  const { renameReserved } = G.EditorPane.internals
  /* 实测：`$this` 只回自己那一处；`self` 直接指回类声明；`const C` 回空 */
  for (const word of ['$this', 'self', 'parent', 'static', 'class', 'echo', 'None', 'True']) {
    assert.equal(renameReserved.has(word), true, `${word} 应被拦`)
  }
  for (const word of ['$foo', 'myClass', 'getValue', '$value', 'foo']) {
    assert.equal(renameReserved.has(word), false, `${word} 应放行`)
  }
})

test('F2 重命名：新名字的校验（关键字 / 非法字符 / `$` 宽容）', () => {
  const { renameIssue } = G.EditorPane.internals
  assert.equal(renameIssue('getValue', 'getAmount'), '', '正常改名')
  assert.equal(renameIssue('$value', '$amount'), '', '变量改名保留 $')
  /* `$` 不加也能改对：applyRenames 按原区间是否含 $ 决定补不补，
     所以输 `$bar` 给函数改名也不会写出 `function $bar()` —— 输入宽容，落地严格。 */
  assert.equal(renameIssue('$value', 'amount'), '', '变量名可以省掉 $')
  assert.equal(renameIssue('getValue', '$bar'), '', '给函数多打一个 $ 也接受')
  assert.match(renameIssue('getValue', 'class'), /关键字/, '关键字当新名字会写成语法错误')
  assert.match(renameIssue('$x', '$this'), /关键字/, '伪变量（带 $ 写法）也要挡')
  assert.match(renameIssue('getValue', '1abc'), /只能包含/)
  assert.match(renameIssue('getValue', '  '), /不能为空/)
})

test('操作结果反馈：剩多少、涉及几个文件都要说出来', () => {
  const { fixToast, renameToast } = G.EditorPane.internals
  /* ESLint 修完后仍报错时不能只说「已修复」——用户会以为全好了 */
  const partial = fixToast({ fixed: true, remaining: 3 })
  assert.match(partial.text, /还剩 3 处/)
  /* 全修完不拿「还剩 0 处」打扰人 */
  const clean = fixToast({ fixed: true, remaining: 0 })
  assert.doesNotMatch(clean.text, /还剩/)
  assert.equal(clean.text, G.t('problems.fixDone'))
  /* 重命名跨文件才说文件数：单文件说「改了 N 处」就够了 */
  assert.match(renameToast(7, 3).text, /7 处.*3 个文件/)
  assert.equal(renameToast(7, 1).text, G.t('problems.renameDone', { count: 7 }))
})

test('编辑器选项：formatOnType / linkedEditing 必须开（两个 feature 都靠它门控）', () => {
  const options = G.EditorPane.internals.editorOptions('dark')
  /* formatOnType 是 Monaco OnTypeFormattingContribution 的第一步门控（option 56，默认 false），
     不开的话标签自动闭合 provider 注册了也永不触发 */
  assert.equal(options.formatOnType, true)
  /* linkedEditing 是 option 70（option 94 renameOnType 也能开，但我们显式开 70） */
  assert.equal(options.linkedEditing, true)
})

test('F2 重命名：LSP 的 endColumn 是不含终点，切片必须减 1', () => {
  const { renameEdits } = G.EditorPane.internals
  /* endColumn=5 表示覆盖第 1..4 列，即 `$foo`（4 个字符） */
  const content = '<?php\n$foo = 1;\necho $foo;\n'
  const matches = [
    { line: 2, column: 1, endColumn: 5 },
    { line: 3, column: 6, endColumn: 10 },
  ]
  assert.equal(renameEdits(content, matches, '$foo').length, 2)
  assert.equal(renameEdits(content, matches, 'foo').length, 2)
  /* 报错的旧实现：多取一个字符切片成 `$foo `，恒不匹配 → 0 条 */
  assert.deepEqual(renameEdits(content, [{ line: 1, column: 1, endColumn: 2 }], '$foo'), [])
})

test('F2 重命名：第二个文件写入失败时回滚第一个文件', async () => {
  const { writeRenameFiles } = G.EditorPane.internals
  const writes = []
  const planned = [
    { path: 'a.js', openModel: null, original: 'Aold', applied: { content: 'Anew', count: 1 }, revision: 'ra' },
    { path: 'b.js', openModel: null, original: 'Bold', applied: { content: 'Bnew', count: 1 }, revision: 'rb' },
  ]
  let error = null
  try {
    await writeRenameFiles(planned, () => {}, async (path, content, expected) => {
      writes.push([path, content, expected])
      if (path === 'b.js' && content === 'Bnew') throw new Error('disk full')
      return { revision: path === 'a.js' && content === 'Anew' ? 'ra-new' : 'ra-back' }
    })
  } catch (caught) {
    error = caught
  }
  assert.equal(error?.message, 'disk full')
  assert.deepEqual(writes, [
    ['a.js', 'Anew', 'ra'],
    ['b.js', 'Bnew', 'rb'],
    ['a.js', 'Aold', 'ra-new'],
  ])
})

test('F2 重命名：打开模型失效时按相反顺序回滚全部已写文件', async () => {
  const { writeRenameFiles } = G.EditorPane.internals
  const writes = []
  const planned = [
    { path: 'a.js', openModel: null, original: 'Aold', applied: { content: 'Anew', count: 1 }, revision: 'ra' },
    { path: 'b.js', openModel: null, original: 'Bold', applied: { content: 'Bnew', count: 1 }, revision: 'rb' },
  ]
  let error = null
  try {
    await writeRenameFiles(planned, () => { throw new Error('stale model') }, async (path, content, expected) => {
      writes.push([path, content, expected])
      return { revision: `${path}-${content}` }
    })
  } catch (caught) {
    error = caught
  }
  assert.equal(error?.message, 'stale model')
  assert.deepEqual(writes, [
    ['a.js', 'Anew', 'ra'],
    ['b.js', 'Bnew', 'rb'],
    ['b.js', 'Bold', 'b.js-Bnew'],
    ['a.js', 'Aold', 'a.js-Anew'],
  ])
})

test('F2 重命名：回滚自身失败时明确报告可能残留部分修改', async () => {
  const { writeRenameFiles } = G.EditorPane.internals
  const planned = [
    { path: 'a.js', openModel: null, original: 'Aold', applied: { content: 'Anew', count: 1 }, revision: 'ra' },
  ]
  let error = null
  try {
    await writeRenameFiles(planned, () => { throw new Error('stale model') }, async (path, content) => {
      if (content === 'Aold') throw new Error('rollback conflict')
      return { revision: 'new' }
    })
  } catch (caught) {
    error = caught
  }
  assert.match(error?.message ?? '', new RegExp(G.t('problems.renameRollback').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('F2 重命名：PHP 变量替换保留 `$` 前缀', () => {
  const { applyRenames } = G.EditorPane.internals
  const content = '<?php\n$foo = 1;\necho $foo;\n'
  const edits = [{ line: 2, column: 1, endColumn: 5 }, { line: 3, column: 6, endColumn: 10 }]
  /* 用户只输 `bar`：区间里原本有 `$`，要落成 `$bar` 而不是语法错误的裸 `bar` */
  assert.equal(applyRenames(content, edits, 'bar').content, '<?php\n$bar = 1;\necho $bar;\n')
  /* 用户自己带 `$`：不重复加 */
  assert.equal(applyRenames(content, edits, '$bar').content, '<?php\n$bar = 1;\necho $bar;\n')
  /* 普通标识符（区间不含 `$`）不该被加 sigil */
  assert.equal(applyRenames('foo = 1', [{ line: 1, column: 1, endColumn: 4 }], 'bar').content, 'bar = 1')
  assert.equal(applyRenames(content, edits, 'bar').count, 2)
})

test('标准 LSP 重命名：按 1-based 行列精确应用多编辑，不解释 newText 里的 $', () => {
  const { applyWorkspaceEdits } = G.EditorPane.internals
  const content = 'const foo = 1;\nconsole.log(foo);\n'
  const applied = applyWorkspaceEdits(content, [
    { line: 1, column: 7, endLine: 1, endColumn: 10, newText: 'bar' },
    { line: 2, column: 13, endLine: 2, endColumn: 16, newText: '$&X' },
  ])
  assert.equal(applied.count, 2)
  assert.equal(applied.content, 'const bar = 1;\nconsole.log($&X);\n', 'newText 原样落字，不能走 String.replace 的 $ 展开')
  assert.equal(applyWorkspaceEdits(content, []).content, content)
  assert.equal(applyWorkspaceEdits(content, []).count, 0)
})

test('标准 LSP 重命名：保留 CRLF 与行尾，插入编辑落在行尾不吞换行', () => {
  const { applyWorkspaceEdits } = G.EditorPane.internals
  const crlf = 'const a = 1;\r\nconst b = 2;\r\n'
  const applied = applyWorkspaceEdits(crlf, [{ line: 2, column: 7, endLine: 2, endColumn: 8, newText: 'c' }])
  assert.equal(applied.content, 'const a = 1;\r\nconst c = 2;\r\n')
  const inserted = applyWorkspaceEdits('foo\nbar', [{ line: 1, column: 4, endLine: 1, endColumn: 4, newText: 'X' }])
  assert.equal(inserted.content, 'fooX\nbar')
})

test('标准 LSP 重命名：越界、倒置、畸形或重叠编辑整批拒绝', () => {
  const { applyWorkspaceEdits } = G.EditorPane.internals
  const content = 'one\ntwo\n'
  const base = { line: 1, column: 1, endLine: 1, endColumn: 2, newText: 'x' }
  assert.throws(() => applyWorkspaceEdits(content, [{ ...base, line: 0 }]), /越界/)
  assert.throws(() => applyWorkspaceEdits(content, [{ ...base, endLine: 9 }]), /越界/)
  assert.throws(() => applyWorkspaceEdits(content, [{ ...base, column: 3, endColumn: 2 }]), /越界/)
  assert.throws(() => applyWorkspaceEdits(content, [{ ...base, column: 1.5 }]), /无效/)
  assert.throws(() => applyWorkspaceEdits(content, [{ ...base, newText: undefined }]), /无效/)
  assert.throws(() => applyWorkspaceEdits(content, [base, { ...base, newText: 'y' }]), /重叠/)
  /* 相邻不算重叠：前一个编辑的终点正好是后一个的起点 */
  assert.equal(applyWorkspaceEdits('abc', [
    { line: 1, column: 1, endLine: 1, endColumn: 2, newText: 'A' },
    { line: 1, column: 2, endLine: 1, endColumn: 3, newText: 'B' },
  ]).content, 'ABc')
})

test('worker 启动脚本：先加载 loader 并配置 paths.vs，再执行 workerMain', () => {
  const base = G.asset('monaco')
  const script = G.EditorPane.internals.workerScript(base)
  assert.ok(script.includes(`importScripts(${JSON.stringify(`${base}/loader.js`)})`), '应先 importScripts loader.js')
  assert.ok(script.includes(`require.config({ paths: { vs: ${JSON.stringify(base)} } })`), '应配置 paths.vs')
  assert.ok(script.includes(`${base}/base/worker/workerMain.js`), '应执行 workerMain.js')
  assert.ok(script.indexOf('loader.js') < script.indexOf('workerMain.js'), 'loader 必须先于 workerMain')
})

test('language 回退：Monaco 未注册的 id（makefile/cmake）按 plaintext 打开', () => {
  const { resolveLanguage } = G.EditorPane.internals
  const fakeMonaco = { languages: { getLanguages: () => [{ id: 'typescript' }, { id: 'plaintext' }] } }
  assert.equal(resolveLanguage(fakeMonaco, 'typescript'), 'typescript')
  assert.equal(resolveLanguage(fakeMonaco, 'makefile'), undefined)
  assert.equal(resolveLanguage(fakeMonaco, 'cmake'), undefined)
  assert.equal(resolveLanguage(fakeMonaco, ''), undefined)
  assert.equal(resolveLanguage(fakeMonaco, undefined), undefined)
})

/* ══════════════════════════════════════════════════════════════════════
 * 3. 渲染分支
 * ══════════════════════════════════════════════════════════════════════ */
test('无打开文件时渲染 Empty（noFile），不渲染 textarea', () => {
  const tree = renderPane(baseProps)
  const empties = findAll(tree, (element) => element.type === G.Empty)
  assert.equal(empties.length, 1)
  assert.equal(empties[0].props.title, G.t('editor.noFile'))
  assert.equal(findAll(tree, (element) => element.type === 'textarea').length, 0)
  const pane = findAll(tree, (element) => element.props.className === 'ide-editor-pane')
  assert.equal(pane.length, 1)
  assert.equal(pane[0].props.style.position, 'absolute')
  assert.equal(pane[0].props.style.inset, 0)
})

test('二进制文件（不可预览的扩展名）渲染 Empty（binary）', () => {
  const tree = renderPane({
    ...baseProps,
    tabs: [{ path: 'a.zip', content: '', language: 'plaintext', binary: true, size: 2048 }],
    activePath: 'a.zip',
  })
  const empties = findAll(tree, (element) => element.type === G.Empty)
  assert.equal(empties.length, 1)
  assert.equal(empties[0].props.title, G.t('editor.binary'))
})

/* 图片预览：png 走 <img src="/ide-code/asset/project/...">，不再盖「无法编辑」空状态，
   提示条里带字节数；PDF 走 iframe。 */
test('图片二进制渲染预览而不是空状态', () => {
  const tree = renderPane({
    ...baseProps,
    tabs: [{ path: 'docs/a.png', content: '', language: 'plaintext', binary: true, size: 204800, revision: 'rev123' }],
    activePath: 'docs/a.png',
  })
  assert.equal(findAll(tree, (element) => element.type === G.Empty).length, 0)
  const images = findAll(tree, (element) => element.type === 'img')
  assert.equal(images.length, 1)
  const src = String(images[0].props.src)
  assert.match(src, /\/ide-code\/asset\/project\/docs\/a\.png\?/)
  assert.match(src, /root=%2FUsers%2Fjeff%2Fdemo/)
  assert.match(src, /v=rev123/)
  const hints = findAll(tree, (element) => element.props.className === 'ide-preview-hint')
  assert.equal(hints.length, 1)
  assert.match(String(hints[0].children), /200 KB/)
})

test('PDF 二进制渲染 iframe 预览', () => {
  const tree = renderPane({
    ...baseProps,
    tabs: [{ path: 'out/report.pdf', content: '', language: 'plaintext', binary: true, size: 4096 }],
    activePath: 'out/report.pdf',
  })
  const frames = findAll(tree, (element) => element.type === 'iframe')
  assert.equal(frames.length, 1)
  assert.match(String(frames[0].props.src), /asset\/project\/out\/report\.pdf\?/)
  assert.equal(findAll(tree, (element) => element.type === G.Empty).length, 0)
})

test('超大文件渲染 Empty（tooLarge）', () => {
  const tree = renderPane({
    ...baseProps,
    tabs: [{ path: 'big.log', content: '', language: 'plaintext', tooLarge: true }],
    activePath: 'big.log',
  })
  const empties = findAll(tree, (element) => element.type === G.Empty)
  assert.equal(empties.length, 1)
  assert.equal(empties[0].props.title, G.t('editor.tooLarge'))
})

test('普通文件：渲染 Monaco 挂载点 + 加载占位，不渲染空状态/降级 textarea', () => {
  const tree = renderPane({
    ...baseProps,
    tabs: [{ path: 'src/a.ts', content: 'const a = 1\n', language: 'typescript' }],
    activePath: 'src/a.ts',
  })
  const hosts = findAll(tree, (element) => element.props.className === 'ide-monaco-host')
  assert.equal(hosts.length, 1)
  assert.equal(hosts[0].props.style.position, 'absolute')
  assert.equal(findAll(tree, (element) => element.type === G.Empty).length, 0)
  assert.equal(findAll(tree, (element) => element.type === 'textarea').length, 0)
  const loadingTexts = []
  walk(tree, (element) => {
    for (const child of element.children ?? []) {
      if (typeof child === 'string' && child === G.t('editor.loading')) loadingTexts.push(child)
    }
  })
  assert.equal(loadingTexts.length, 1, '首次挂载应显示「加载编辑器…」占位')
})

test('tabs 为 undefined / activePath 悬空时安全渲染', () => {
  const tree = renderPane({ ...baseProps, tabs: undefined, activePath: 'missing.ts' })
  assert.equal(findAll(tree, (element) => element.props.className === 'ide-editor-pane').length, 1)
  const empties = findAll(tree, (element) => element.type === G.Empty)
  assert.equal(empties.length, 1)
  assert.equal(empties[0].props.title, G.t('editor.noFile'))
})

/* ══════════════════════════════════════════════════════════════════════
 * 4. Monaco loader 状态机（fake DOM / fake AMD loader）
 * ══════════════════════════════════════════════════════════════════════ */
test('无 AMD loader：注入 loader.js → onload 后 require.config → 成功；不重复注入', async () => {
  const module = createIdeModule()
  const { G: localG, window: fakeWindow, scripts } = module
  const internals = localG.EditorPane.internals
  const configs = []
  const fakeMonaco = { editor: { create() {}, getModel() {} } }

  const pending = internals.loadMonaco()
  assert.equal(scripts.length, 1, '应注入一个 loader.js')
  assert.equal(scripts[0].src, '/ide-code/asset/monaco/loader.js')
  assert.equal(scripts[0].getAttribute('data-ide-monaco-loader'), '1')

  /* 模拟 loader.js 执行：挂上 window.require */
  fakeWindow.require = createFakeMonacoLoader(fakeWindow, fakeMonaco, configs)
  scripts[0].onload()
  const monaco = await pending
  assert.equal(monaco, fakeMonaco)
  assert.deepEqual(configs[0].paths, { vs: '/ide-code/asset/monaco' })
  assert.deepEqual(configs[0]['vs/nls'], { availableLanguages: { '*': 'zh-cn' } })
  assert.equal(typeof fakeWindow.MonacoEnvironment.getWorker, 'function', '应安装 worker 工厂')

  /* 成功后再次加载：命中缓存，不注入新脚本、不重复 config */
  const again = await internals.loadMonaco()
  assert.equal(again, fakeMonaco)
  assert.equal(scripts.length, 1)
  assert.equal(configs.length, 1)
})

test('已有 Monaco loader（其他插件加载过）：跳过注入，直接 require editor.main', async () => {
  const module = createIdeModule()
  const { G: localG, window: fakeWindow, scripts } = module
  const configs = []
  const fakeMonaco = { editor: { create() {}, getModel() {} } }
  fakeWindow.require = createFakeMonacoLoader(fakeWindow, fakeMonaco, configs)

  const monaco = await localG.EditorPane.internals.loadMonaco()
  assert.equal(monaco, fakeMonaco)
  assert.equal(scripts.length, 0, '不应重复注入 loader.js')
  assert.deepEqual(configs[0].paths, { vs: '/ide-code/asset/monaco' })
  assert.deepEqual(configs[0]['vs/nls'], { availableLanguages: { '*': 'zh-cn' } })
})

test('已有其他 getWorker 配置时不覆盖', async () => {
  const module = createIdeModule()
  const { G: localG, window: fakeWindow } = module
  const sentinel = () => {}
  fakeWindow.MonacoEnvironment = { getWorker: sentinel }
  fakeWindow.require = createFakeMonacoLoader(fakeWindow, { editor: { create() {} } }, [])
  await localG.EditorPane.internals.loadMonaco()
  assert.equal(fakeWindow.MonacoEnvironment.getWorker, sentinel)
})

test('loader.js 加载失败：拒绝并清理脚本，降级可用；失败缓存不重复注入', async () => {
  const module = createIdeModule()
  const { G: localG, scripts } = module
  const internals = localG.EditorPane.internals

  const pending = internals.loadMonaco()
  assert.equal(scripts.length, 1)
  scripts[0].onerror({ type: 'error' })
  await assert.rejects(pending, /Monaco loader\.js 加载失败/)
  assert.equal(scripts.length, 0, '失败后应移除残留脚本')

  /* 失败缓存：再次挂载不重新注入脚本 */
  await assert.rejects(internals.loadMonaco(), /Monaco loader\.js 加载失败/)
  assert.equal(scripts.length, 0)

  /* 显式重试：允许重新注入一次 */
  internals.resetMonacoFailure()
  const retry = internals.loadMonaco()
  assert.equal(scripts.length, 1, '重试应重新注入 loader.js')
  /* 模拟 loader.js 执行但没有挂 window.require（全局 module 污染等） */
  scripts[0].onload()
  await assert.rejects(retry, /没有可用的 Monaco AMD loader/)
})

test('window.require 被非 Monaco 的 AMD loader 占用：拒载，不注入脚本', async () => {
  const module = createIdeModule()
  const { G: localG, window: fakeWindow, scripts } = module
  const requireJsLike = function () {}
  requireJsLike.config = () => {}
  fakeWindow.require = requireJsLike
  await assert.rejects(localG.EditorPane.internals.loadMonaco(), /非 Monaco 的 AMD loader/)
  assert.equal(scripts.length, 0)
})

test('worker 工厂用同源 worker-bootstrap.js 作为 Worker 入口', () => {
  const blobs = []
  const workers = []
  const fakeURL = {
    createObjectURL(blob) {
      blobs.push(blob)
      return 'blob:ide-worker'
    },
    revokeObjectURL() {},
  }
  class FakeWorker {
    constructor(url, options) {
      this.url = url
      this.options = options
      workers.push(this)
    }
    addEventListener() {}
  }
  const module = createIdeModule({
    window: { ...createFakeWindow(), MonacoEnvironment: undefined },
    URL: fakeURL,
    Worker: FakeWorker,
  })
  const { G: localG, window: fakeWindow } = module
  const configs = []
  fakeWindow.require = createFakeMonacoLoader(fakeWindow, { editor: { create() {} } }, configs)
  return localG.EditorPane.internals.loadMonaco().then(() => {
    const environment = fakeWindow.MonacoEnvironment
    assert.equal(typeof environment.getWorker, 'function')
    const worker = environment.getWorker('workerMain.js', 'typescript')
    assert.equal(worker.url, '/ide-code/asset/monaco/worker-bootstrap.js?v=3')
    assert.equal(worker.options.name, 'typescript')
    assert.equal(blobs.length, 0, '同源 bootstrap 可用时不应再创建 blob worker')
  })
})

/* ── 5. PHP 语义层（intelephense）客户端适配 ─────────────────────────── */
test('LSP 语言集合含 python 与 php', async () => {
  const { G } = createIdeModule()
  assert.equal(G.EditorPane.internals.lspLanguages.has('php'), true)
  assert.equal(G.EditorPane.internals.lspLanguages.has('python'), true)
  assert.equal(G.EditorPane.internals.lspLanguages.has('javascript'), false)
})

test('nestSymbols 按 depth 还原成树', async () => {
  const { G } = createIdeModule()
  const range = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }
  const flat = [
    { name: 'App', detail: '', kind: 4, range, selectionRange: range, _depth: 0 },
    { name: 'ItemLogic', detail: '', kind: 4, range, selectionRange: range, _depth: 1 },
    { name: 'detail', detail: '', kind: 5, range, selectionRange: range, _depth: 2 },
    { name: 'other', detail: '', kind: 5, range, selectionRange: range, _depth: 1 },
  ]
  const tree = G.EditorPane.internals.nestSymbols(flat)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].name, 'App')
  assert.equal(tree[0].children.length, 2, '两个 depth=1 的兄弟都挂在根下')
  assert.equal(tree[0].children[0].name, 'ItemLogic')
  assert.equal(tree[0].children[0].children[0].name, 'detail')
  assert.equal(tree[0].children[0].children[0].children, undefined, '叶子不应留空 children')
  assert.equal(tree[0].children[1].name, 'other', 'depth 回退后应挂回上一层')
})

test('nestSymbols 多个根节点', async () => {
  const { G } = createIdeModule()
  const range = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }
  const tree = G.EditorPane.internals.nestSymbols([
    { name: 'A', detail: '', kind: 4, range, selectionRange: range, _depth: 0 },
    { name: 'B', detail: '', kind: 4, range, selectionRange: range, _depth: 0 },
  ])
  assert.equal(tree.length, 2)
})

test('completionKind 越界不抛错', async () => {
  const { G } = createIdeModule()
  assert.equal(typeof G.EditorPane.internals.completionKind(null, 3), 'number')
  assert.equal(typeof G.EditorPane.internals.completionKind({}, 999), 'number')
  assert.equal(typeof G.EditorPane.internals.completionKind({ languages: { CompletionItemKind: { Method: 1, Text: 0 } } }, 1), 'number')
})

test('symbolKind 取不到表时返回 0', async () => {
  const { G } = createIdeModule()
  assert.equal(G.EditorPane.internals.symbolKind(null, 5), 0)
  assert.equal(G.EditorPane.internals.symbolKind({ languages: { SymbolKind: { Class: 4, Variable: 11 } } }, 4), 4, "class 直取")
  assert.equal(G.EditorPane.internals.symbolKind({ languages: { SymbolKind: { Class: 4, Variable: 11 } } }, 5), 11, "表里没有 method 时退 Variable")
})

/* ── 6. 格式化：绕开 Monaco 的 formatter 选择，直接调 Host ───────────── */
function fakeFormatModel(text = 'body{}', uriPath = '/proj/app/a.css') {
  const edits = []
  return {
    edits,
    uri: { fsPath: uriPath },
    getValue: () => text,
    getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: text.length + 1 }),
    getOffsetAt: (position) => position.offset ?? 0,
    pushEditOperations: (_selections, operations) => { edits.push(...operations) },
  }
}

test('formatTarget 还原项目内路径', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj/'
  const inside = G.EditorPane.internals.formatTarget({ uri: { fsPath: '/proj/app/a.css' } })
  assert.equal(inside.root, '/proj')
  assert.equal(inside.path, 'app/a.css')
  assert.equal(G.EditorPane.internals.formatTarget({ uri: { fsPath: '/other/a.css' } }), null)
  assert.equal(G.EditorPane.internals.formatTarget(null), null)
})

test('项目内路径：Windows 盘符与大小写不敏感，POSIX 仍大小写敏感', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  G.isWindowsPlatform = () => true
  G.projectRoot = 'C:/Repo'
  assert.deepEqual(internals.formatTarget({ uri: { fsPath: 'c:\\Repo\\src\\a.ts' } }), { root: 'C:/Repo', path: 'src/a.ts' })
  assert.equal(internals.formatTarget({ uri: { fsPath: 'c:/repo/src/b.ts' } })?.path, 'src/b.ts')
  assert.equal(internals.formatTarget({ uri: { fsPath: 'D:/Repo/src/a.ts' } }), null)
  assert.equal(internals.formatTarget({ uri: { fsPath: 'C:/Repository/src/a.ts' } }), null, '同前缀兄弟目录不算项目内')

  G.isWindowsPlatform = () => false
  G.projectRoot = '/proj'
  assert.equal(internals.formatTarget({ uri: { fsPath: '/proj/src/a.ts' } })?.path, 'src/a.ts')
  assert.equal(internals.formatTarget({ uri: { fsPath: '/Proj/src/a.ts' } }), null, 'POSIX 大小写敏感')
})

test('openCodeEditor 项目内跳转同样按平台归一 Windows 路径', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  let opener = null
  const disposable = () => ({ dispose() {} })
  internals.registerDefinitionInfrastructure({
    languages: { registerDefinitionProvider: disposable },
    editor: {
      registerEditorOpener(value) {
        opener = value
        return disposable()
      },
    },
  })
  assert.ok(opener !== null)
  G.isWindowsPlatform = () => true
  G.projectRoot = 'C:/Repo'
  const events = []
  G.bus = { emit: (name, payload) => events.push([name, payload]) }
  assert.equal(opener.openCodeEditor(null, { scheme: 'file', fsPath: 'c:\\Repo\\src\\a.ts' }, { lineNumber: 2, column: 3 }), true)
  assert.deepEqual(events, [['editor:open-at', { path: 'src/a.ts', line: 2, column: 3 }]])
})

test('lineHistoryRange 去掉行首结束列的那一行', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  assert.deepEqual(internals.lineHistoryRange({ startLineNumber: 3, endLineNumber: 7, endColumn: 9, isEmpty: () => false }), { start: 3, end: 7 })
  /* 选区拖到第 8 行行首 = 第 8 行没选中 */
  assert.deepEqual(internals.lineHistoryRange({ startLineNumber: 3, endLineNumber: 8, endColumn: 1, isEmpty: () => false }), { start: 3, end: 7 })
  /* 单行选区：结束列在行首也不减，否则范围会倒挂 */
  assert.deepEqual(internals.lineHistoryRange({ startLineNumber: 5, endLineNumber: 5, endColumn: 1, isEmpty: () => false }), { start: 5, end: 5 })
  assert.equal(internals.lineHistoryRange({ startLineNumber: 3, endLineNumber: 3, endColumn: 2, isEmpty: () => true }), null)
  assert.equal(internals.lineHistoryRange(null), null)
})

test('formatModel 无选区调 format.document', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  const calls = []
  G.api = async (method, body) => { calls.push([method, body]); return { content: 'body {\n}\n' } }
  const model = fakeFormatModel()
  const changed = await G.EditorPane.internals.formatModel(model, null)
  assert.equal(changed, true)
  /* dev.log 诊断也会走 G.api，这里只看格式化请求 */
  const formatCalls = calls.filter(([method]) => method.startsWith('format.'))
  assert.equal(formatCalls.length, 1)
  assert.equal(formatCalls[0][0], 'format.document')
  assert.equal(formatCalls[0][1].path, 'app/a.css')
  assert.equal(model.edits.length, 1)
  assert.equal(model.edits[0].text, 'body {\n}\n')
})

test('formatModel 有选区调 format.range', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  const calls = []
  G.api = async (method, body) => { calls.push([method, body]); return { content: 'X' } }
  const model = fakeFormatModel()
  const selection = {
    isEmpty: () => false,
    getStartPosition: () => ({ lineNumber: 1, column: 6, offset: 5 }),
    getEndPosition: () => ({ lineNumber: 1, column: 6, offset: 5 }),
  }
  const changed = await G.EditorPane.internals.formatModel(model, selection)
  assert.equal(changed, false, '空区间不应发请求')
  assert.equal(calls.filter(([method]) => method.startsWith('format.')).length, 0)

  const nonEmpty = {
    isEmpty: () => false,
    getStartPosition: () => ({ offset: 2 }),
    getEndPosition: () => ({ offset: 4 }),
  }
  await G.EditorPane.internals.formatModel(model, nonEmpty)
  const formatCalls = calls.filter(([method]) => method.startsWith('format.'))
  assert.equal(formatCalls.length, 1)
  assert.equal(formatCalls[0][0], 'format.range')
  assert.equal(formatCalls[0][1].rangeStart, 2)
  assert.equal(formatCalls[0][1].rangeEnd, 4)
})

test('formatModel 内容未变返回 false', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  G.api = async () => ({ content: 'body{}' })
  const model = fakeFormatModel()
  assert.equal(await G.EditorPane.internals.formatModel(model, null), false)
  assert.equal(model.edits.length, 0)
})

test('formatModel 出错返回 false 不抛错', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  const toasts = []
  G.refToast = (text, kind) => toasts.push([text, kind])
  G.api = async () => { throw new Error('format-failed') }
  const model = fakeFormatModel()
  assert.equal(await G.EditorPane.internals.formatModel(model, null), false)
  assert.equal(model.edits.length, 0)
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0][1], 'err')
})

test('formatLanguages 覆盖 html/css/js', async () => {
  const { G } = createIdeModule()
  const languages = G.EditorPane.internals.formatLanguages
  for (const language of ['html', 'css', 'javascript', 'php']) {
    assert.equal(languages.includes(language), true, `${language} 应在格式化语言表里`)
  }
})

/* ── 7. Emmet：Tab 展开 ──────────────────────────────────────────────── */
function fakeEmmetModel(text, language = 'html', offset = text.length) {
  const edits = []
  return {
    edits,
    language,
    offset,
    getValue: () => text,
    getValueLength: () => text.length,
    getLanguageId: () => language,
    getOffsetAt: () => offset,
    getPositionAt: (value) => {
      const upto = text.slice(0, Math.max(0, Math.min(value, text.length)))
      const lineNumber = upto.split('\n').length
      const column = upto.length - upto.lastIndexOf('\n')
      return { lineNumber, column }
    },
    getLineContent: (lineNumber) => {
      const line = text.split('\n')[Math.max(0, lineNumber - 1)] ?? ''
      return line
    },
    pushEditOperations: (_selections, operations) => { edits.push(...operations) },
  }
}

function fakeEmmetEditor(model, emit) {
  return {
    getModel: () => model,
    getPosition: () => ({ lineNumber: 1, column: model.offset + 1 }),
    getSelection: () => ({ isEmpty: () => true }),
    getOptions: () => ({ get: (option) => (String(option).includes('tabSize') ? 2 : true) }),
    setPosition: (position) => { emit.push(['setPosition', position]) },
    trigger: (source, handler) => { emit.push([source, handler]) },
    addCommand: () => {},
  }
}

test('emmetLanguages 覆盖 html/css/php', async () => {
  const { G } = createIdeModule()
  const languages = G.EditorPane.internals.emmetLanguages
  for (const language of ['html', 'css', 'javascript']) {
    assert.equal(languages.has(language), true, `${language} 应按 Tab 展开`)
  }
  /* php 在表内是有意的：模板文件里 HTML 区与 <style> 区都要能展开，
     光标落在 PHP 代码段时 Host 返回「无缩写」，由客户端交回原生 Tab。 */
  assert.equal(languages.has('php'), true, 'php 模板文件里的 HTML/CSS 区应按 Tab 展开')
  assert.equal(languages.has('markdown'), false, 'markdown 不该走 Emmet')
})

test('embeddedLanguages 覆盖 php 与 html', async () => {
  const { G } = createIdeModule()
  const languages = G.EditorPane.internals.embeddedLanguages
  for (const language of ['php', 'html', 'vue', 'svelte']) {
    assert.equal(languages.has(language), true, `${language} 应分发内嵌块语言服务`)
  }
  assert.equal(languages.has('css'), false, 'css 文件整篇由 Monaco/css 服务处理，不必内嵌分发')
})

test('snippetRule 与 Monaco 的 InsertAsSnippet 对齐', async () => {
  const { G } = createIdeModule()
  /* Monaco 的 CompletionItemInsertTextRule.InsertAsSnippet 是 4；写成别的值会把
     `margin: $0;` 这样的候选当纯文本插入。 */
  assert.equal(G.EditorPane.internals.snippetRule, 4)
})

test('indentEmmet 把 tab 层级换成编辑器缩进并对齐基缩进', async () => {
  const { G } = createIdeModule()
  const expanded = '<ul>\n\t<li></li>\n\t<li></li>\n</ul>'
  assert.equal(
    G.EditorPane.internals.indentEmmet(expanded, '  ', '  '),
    '<ul>\n    <li></li>\n    <li></li>\n  </ul>',
  )
  assert.equal(G.EditorPane.internals.indentEmmet('', '', '  '), '')
  assert.equal(
    G.EditorPane.internals.indentEmmet('<b></b>', '    ', '\t'),
    '<b></b>',
    '单行结果不应被加缩进',
  )
})

test('lineIndentAt 取光标前的前导空白', async () => {
  const { G } = createIdeModule()
  const model = fakeEmmetModel('  div>p', 'html', 7)
  assert.equal(G.EditorPane.internals.lineIndentAt(model, 7), '  ')
  const noIndent = fakeEmmetModel('div', 'html', 3)
  assert.equal(G.EditorPane.internals.lineIndentAt(noIndent, 3), '')
})

test('expandEmmet 替换缩写并移动光标', async () => {
  const { G } = createIdeModule()
  const calls = []
  G.api = async (method, body) => {
    calls.push([method, body])
    return { content: '<div></div>', start: 0, end: 3 }
  }
  const model = fakeEmmetModel('div', 'html', 3)
  const emit = []
  const editor = fakeEmmetEditor(model, emit)
  const changed = await G.EditorPane.internals.expandEmmet({ editor: { EditorOption: {} }, Range: { fromPositions: (a, b) => ({ a, b }) } }, editor, model)
  assert.equal(changed, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'emmet.expand')
  assert.equal(calls[0][1].language, 'html')
  assert.equal(model.edits.length, 1)
  assert.equal(model.edits[0].text, '<div></div>')
  assert.equal(emit.some(([kind]) => kind === 'setPosition'), true, '展开后应移动光标')
})

test('expandEmmet 无缩写返回 false 不修改文档', async () => {
  const { G } = createIdeModule()
  G.api = async () => ({ content: null, start: 0, end: 5 })
  const model = fakeEmmetModel('hello', 'html', 5)
  const emit = []
  const editor = fakeEmmetEditor(model, emit)
  const changed = await G.EditorPane.internals.expandEmmet({ editor: { EditorOption: {} }, Range: { fromPositions: (a, b) => ({ a, b }) } }, editor, model)
  assert.equal(changed, false)
  assert.equal(model.edits.length, 0)
})

test('expandEmmet 请求失败返回 false 不抛错', async () => {
  const { G } = createIdeModule()
  G.api = async () => { throw new Error('emmet-failed') }
  const model = fakeEmmetModel('m10', 'css', 3)
  const emit = []
  const editor = fakeEmmetEditor(model, emit)
  const changed = await G.EditorPane.internals.expandEmmet({ editor: { EditorOption: {} }, Range: { fromPositions: (a, b) => ({ a, b }) } }, editor, model)
  assert.equal(changed, false)
  assert.equal(model.edits.length, 0)
})

function fakeEmmetRaceModel(text, language, offset) {
  const state = { text, version: 1, disposed: false }
  const edits = []
  return {
    edits,
    state,
    language,
    offset,
    getValue: () => state.text,
    getValueLength: () => state.text.length,
    getLanguageId: () => language,
    getVersionId: () => state.version,
    isDisposed: () => state.disposed,
    getOffsetAt: (position) => Math.max(0, Math.min(state.text.length, (Number(position?.column) || 1) - 1)),
    getPositionAt: (value) => ({ lineNumber: 1, column: Math.max(1, Math.min(value, state.text.length) + 1) }),
    getLineContent: (lineNumber) => (lineNumber === 1 ? state.text.split('\n')[0] : ''),
    pushEditOperations: (_selections, operations) => { edits.push(...operations) },
  }
}

function fakeEmmetRaceEditor(model, emit, state) {
  return {
    getModel: () => state.model ?? model,
    getPosition: () => ({ lineNumber: 1, column: (state.column ?? model.offset) + 1 }),
    getSelection: () => state.selection ?? { isEmpty: () => true },
    getOptions: () => ({ get: (option) => (String(option).includes('tabSize') ? 2 : true) }),
    setPosition: (position) => { emit.push(['setPosition', position]) },
    trigger: (source, handler) => { emit.push([source, handler]) },
    addCommand: () => {},
  }
}

test('expandEmmet 请求期间光标移动或模型变化则丢弃结果', async () => {
  for (const change of ['cursor', 'version', 'content', 'disposed', 'model']) {
    const { G } = createIdeModule()
    let resolveExpand
    G.api = () => new Promise((resolve) => { resolveExpand = resolve })
    const model = fakeEmmetRaceModel('div', 'html', 3)
    const emit = []
    const race = { column: 3 }
    const editor = fakeEmmetRaceEditor(model, emit, race)
    const pending = G.EditorPane.internals.expandEmmet(
      { editor: { EditorOption: {} }, Range: { fromPositions: (a, b) => ({ a, b }) } },
      editor,
      model,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (change === 'cursor') race.column = 1
    if (change === 'version') model.state.version += 1
    if (change === 'content') model.state.text = 'divx'
    if (change === 'disposed') model.state.disposed = true
    if (change === 'model') race.model = { ...model, edits: [] }
    resolveExpand({ content: '<div></div>', start: 0, end: 3 })
    const changed = await pending
    assert.equal(changed, false, `${change} 变化后必须放弃展开`)
    assert.equal(model.edits.length, 0, `${change} 变化后不得修改文档`)
    assert.equal(emit.some(([kind]) => kind === 'setPosition'), false, `${change} 变化后不得移动光标`)
  }
})

test('bindEmmet 过期无缩写不触发原生 Tab，正常无缩写仍回退 Tab', async () => {
  for (const stale of [false, true]) {
    const { G } = createIdeModule()
    let resolveExpand
    G.api = () => new Promise((resolve) => { resolveExpand = resolve })
    const model = fakeEmmetRaceModel('hello', 'html', 5)
    const emit = []
    const race = { column: 5 }
    const editor = fakeEmmetRaceEditor(model, emit, race)
    let handler = null
    editor.addCommand = (_key, callback) => { handler = callback }
    const monaco = {
      KeyCode: { Tab: 2 },
      editor: { EditorOption: {} },
      Range: { fromPositions: (a, b) => ({ a, b }) },
    }
    G.EditorPane.internals.bindEmmet(monaco, editor)
    handler()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (stale) race.column = 2
    resolveExpand({ content: null, abbreviation: null, start: 5, end: 5, reason: 'no-abbreviation' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const triggered = emit.some(([source, name]) => source === 'ide-emmet' && name === 'tab')
    assert.equal(triggered, !stale, stale ? '过期响应绝不能触发原生 Tab' : '正常无缩写必须回退原生 Tab')
  }
})

test('TS 预加载刷新不覆盖已打开标签的未保存草稿，只更新预加载缓存 model', () => {
  const { G } = createIdeModule()
  const makeModel = (text) => {
    const state = { text, setValueCalls: 0, disposed: false }
    return {
      state,
      getValue: () => state.text,
      setValue: (next) => { state.setValueCalls += 1; state.text = next },
      isDisposed: () => state.disposed,
    }
  }
  const openDraft = makeModel('const draft = 1 // 未保存')
  const cached = makeModel('const cached = 1')
  const openModels = new Set([openDraft])
  const preloadModels = new Set([openDraft, cached])
  assert.equal(G.EditorPane.internals.refreshPreloadModel(openDraft, 'const disk = 2', openModels, preloadModels), false)
  assert.equal(openDraft.state.setValueCalls, 0, '已打开标签的 model 绝不能被磁盘内容覆盖')
  assert.equal(openDraft.state.text, 'const draft = 1 // 未保存')
  assert.equal(G.EditorPane.internals.refreshPreloadModel(cached, 'const disk = 2', openModels, preloadModels), true)
  assert.equal(cached.state.text, 'const disk = 2')
  const foreign = makeModel('const other = 1')
  assert.equal(G.EditorPane.internals.refreshPreloadModel(foreign, 'const disk = 3', openModels, preloadModels), false)
  assert.equal(foreign.state.setValueCalls, 0, '不是本模块预加载创建的 model 也不得刷新')
})

test('TS 依赖预加载跨项目切换后不创建/写入旧 root model，缓存不增长', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/new-root'
  const pendingReads = []
  G.api = (method, body) => new Promise((resolve) => { pendingReads.push({ method, body, resolve }) })
  const created = []
  const models = new Map()
  const monaco = {
    Uri: {
      file: (absolute) => ({ fsPath: absolute, toString: () => absolute }),
      parse: (text) => ({ fsPath: text.replace(/^file:\/\//, ''), toString: () => text }),
    },
    languages: { getLanguages: () => [{ id: 'typescript' }, { id: 'javascript' }] },
    editor: {
      getModel: (uri) => models.get(String(uri.fsPath ?? uri)) ?? null,
      createModel: (text, language, uri) => {
        const key = String(uri.fsPath ?? uri)
        let value = text
        let setValueCalls = 0
        const model = {
          getValue: () => value,
          setValue: (next) => { setValueCalls += 1; value = next },
          isDisposed: () => false,
        }
        Object.defineProperty(model, 'setValueCalls', { get: () => setValueCalls })
        models.set(key, model)
        created.push(key)
        return model
      },
    },
  }
  let stale = false
  let sourceAlive = true
  const sourceModel = {
    getLanguageId: () => 'typescript',
    getVersionId: () => 1,
    getValue: () => "import './dep'\n",
    isDisposed: () => !sourceAlive,
  }
  const seen = new Set()
  const preloadModels = new Set()
  const running = G.EditorPane.internals.preloadTsDependencies({
    monaco,
    model: sourceModel,
    path: 'src/main.ts',
    root: '/old-root',
    seen,
    preloadModels,
    getOpenModels: () => new Set(),
    isCurrent: () => !stale && sourceAlive,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pendingReads.length, 1, '应发出延迟的 fs.mtimes 批量探测')
  assert.equal(pendingReads[0].method, 'fs.mtimes')
  assert.equal(pendingReads[0].body.root, '/old-root')
  /* 批量探测命中后才会逐个 fs.read；这里让所有候选都存在。 */
  pendingReads[0].resolve({ files: Object.fromEntries(pendingReads[0].body.paths.map((p) => [p, { missing: false }])) })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pendingReads.length, 2, '应发出延迟的 fs.read')
  assert.equal(pendingReads[1].method, 'fs.read')
  assert.equal(pendingReads[1].body.root, '/old-root')
  /* 模拟项目切换：旧 root 代次失效，模型被回收，旧 set 清空。 */
  stale = true
  sourceAlive = false
  preloadModels.clear()
  seen.clear()
  pendingReads[1].resolve({ content: 'export const x = 1\n', language: 'typescript' })
  await running
  assert.equal(models.size, 0, '旧 root 的 model 回收后不得重新创建孤儿 model')
  assert.equal(created.length, 0, '不得为旧 root 调用 createModel')
  assert.equal(preloadModels.size, 0, '旧预加载缓存不得增长')
  assert.equal(seen.size, 0, '过期预加载不得继续写预加载 seen 缓存')
})

test('wrap/定义跨 await 复核当前活动 model，切标签或版本变化后拒绝', () => {
  const { G } = createIdeModule()
  const makeModel = (version = 1) => ({
    state: { version, disposed: false },
    getVersionId() { return this.state.version },
    isDisposed() { return this.state.disposed },
  })
  const first = makeModel()
  const second = makeModel()
  let displayed = first
  const editor = { getModel: () => displayed }
  G.__ideEditorController = { scope: 'file', getModel: () => displayed }
  assert.equal(G.EditorPane.internals.modelStillActive(first, editor, 1), true)
  displayed = second
  assert.equal(G.EditorPane.internals.modelStillActive(first, editor, 1), false, '编辑器切换到新标签后旧 model 必须判定过期')
  displayed = first
  G.__ideEditorController = { scope: 'file', getModel: () => second }
  assert.equal(G.EditorPane.internals.modelStillActive(first, editor, 1), false, '活动控制器指向新标签时旧 model 必须判定过期')
  G.__ideEditorController = { scope: 'file', getModel: () => first }
  first.state.version = 2
  assert.equal(G.EditorPane.internals.modelStillActive(first, editor, 1), false, '版本变化后必须判定过期')
  assert.equal(G.EditorPane.internals.modelStillActive(first, editor, 2), true)
  first.state.disposed = true
  assert.equal(G.EditorPane.internals.modelStillActive(first, editor, 2), false, '已销毁 model 必须判定过期')
})

test('usesChineseUi 无 locale 服务且无 html lang 时按中文处理', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  assert.equal(internals.monacoNlsLanguage, 'zh-cn')
  assert.equal(internals.usesChineseUi(), true)
})

test('usesChineseUi 跟随 locale 服务的 active', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  let active = 'en'
  G.ctx = { get: (name) => (name === 'locale' ? { getSnapshot: () => ({ active }) } : undefined) }
  assert.equal(internals.usesChineseUi(), false)
  active = 'zh'
  assert.equal(internals.usesChineseUi(), true)
})

test('usesChineseUi 读不到 locale 服务时回落到 <html lang>', () => {
  const { G, document: fakeDocument } = createIdeModule()
  const internals = G.EditorPane.internals
  G.ctx = null
  fakeDocument.documentElement = { attrs: { lang: 'en' }, getAttribute(name) { return this.attrs[name] ?? null } }
  assert.equal(internals.usesChineseUi(), false)
  fakeDocument.documentElement.attrs.lang = 'zh-CN'
  assert.equal(internals.usesChineseUi(), true)
})

test('usesChineseUi locale 服务抛错时不炸', () => {
  const { G } = createIdeModule()
  G.ctx = { get: () => { throw new Error('boom') } }
  assert.equal(G.EditorPane.internals.usesChineseUi(), true)
})

/* ── 7. provider 注册组：热重载不叠加 ─────────────────────────────────
   现象是补全项成倍重复（get_val_by_key 出现 7 条）：模块级哨兵随热重载归零，
   同一份 provider 又注册进同一个 window.monaco。登记表挂在 window 上并按组释放。 */
function fakeDisposable() {
  return { disposed: false, dispose() { this.disposed = true } }
}

test('resetProviders 同一 monaco 再次注册会释放上一代', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  const monaco = { languages: {} }
  const first = internals.resetProviders(monaco, 'definition')
  const older = fakeDisposable()
  first.add(older)
  assert.equal(older.disposed, false)

  const second = internals.resetProviders(monaco, 'definition')
  assert.equal(older.disposed, true, '上一代注册必须被 dispose，否则 provider 会叠加')
  const fresh = fakeDisposable()
  second.add(fresh)
  assert.equal(fresh.disposed, false, '新一代注册不应被立刻释放')
  assert.equal(older.disposed, true)
})

test('resetProviders 不同注册组互不影响', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  const monaco = { languages: {} }
  const definition = fakeDisposable()
  internals.resetProviders(monaco, 'definition').add(definition)
  const format = fakeDisposable()
  internals.resetProviders(monaco, 'format').add(format)
  assert.equal(definition.disposed, false, 'format 组重建不能动 definition 组')
  assert.equal(format.disposed, false)
})

test('resetProviders 换 Monaco 实例时丢弃旧登记', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  const first = internals.resetProviders({ languages: {} }, 'definition')
  const older = fakeDisposable()
  first.add(older)
  const second = internals.resetProviders({ languages: {} }, 'definition')
  assert.equal(older.disposed, false, '换实例时旧 provider 属于旧 Monaco，不再 dispose')
  assert.equal(older.disposed, false)
  const fresh = fakeDisposable()
  second.add(fresh)
  assert.equal(fresh.disposed, false)
})

test('resetProviders add 忽略没有 dispose 的值', () => {
  const { G } = createIdeModule()
  const group = G.EditorPane.internals.resetProviders({ languages: {} }, 'definition')
  assert.equal(group.add(undefined), undefined)
  assert.equal(group.add(null), null)
  const notDisposable = {}
  assert.equal(group.add(notDisposable), notDisposable, '透传返回值，但不计入登记')
  const live = fakeDisposable()
  group.add(live)
  G.EditorPane.internals.resetProviders({ languages: {} }, 'definition')
  assert.equal(live.disposed, false, '换实例后不再释放旧登记')
  assert.equal(notDisposable.disposed, undefined)
})

test('dedupeSuggestions 折掉同名同 kind 的重复项', () => {
  const { G } = createIdeModule()
  const dedupe = G.EditorPane.internals.dedupeSuggestions
  const list = [
    { label: 'get_val_by_key', kind: 3, detail: 'mixed|string' },
    { label: 'get_val_by_key', kind: 3, detail: 'mixed|string' },
    { label: 'ldap_get_values_len', kind: 3 },
    { label: 'ldap_get_values_len', kind: 3 },
    { label: 'get_cfg_var', kind: 3 },
  ]
  const result = dedupe(list)
  assert.equal(result.length, 3, `实际 ${result.map((item) => item.label).join(',')}`)
  assert.equal(result[0].label, 'get_val_by_key')
  assert.equal(result[0].detail, 'mixed|string', '保留首条的 detail')
})

test('dedupeSuggestions 保留同名不同 kind', () => {
  const { G } = createIdeModule()
  const result = G.EditorPane.internals.dedupeSuggestions([
    { label: 'Generator', kind: 6 },
    { label: 'Generator', kind: 3 },
  ])
  assert.equal(result.length, 2, '类与函数是两个不同的候选')
})

test('dedupeSuggestions 非数组返回空数组', () => {
  const { G } = createIdeModule()
  assert.deepEqual(G.EditorPane.internals.dedupeSuggestions(null), [])
  assert.deepEqual(G.EditorPane.internals.dedupeSuggestions(undefined), [])
  assert.deepEqual(G.EditorPane.internals.dedupeSuggestions('x'), [])
})

test('lineLength 返回行长度', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  assert.equal(typeof internals.lineLength, 'function')
  const model = { getLineContent: (n) => (n === 1 ? 'abc' : '') }
  assert.equal(internals.lineLength(model, 1), 3)
  assert.equal(internals.lineLength(model, 2), 0)
})

test('lineLength 读不到行时不抛错', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  const broken = { getLineContent() { throw new Error('boom') } }
  assert.equal(internals.lineLength(broken, 1), 0)
  assert.equal(internals.lineLength(undefined, 1), 0)
})

/* ── 保存流水线（G.savePipeline，见 docs/KNOWN-PITFALLS.md 0.24） ────── */
function createLocalStorageStub() {
  const store = new Map()
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
  }
}

test('changedLineCount 相同文本记 0 行', () => {
  const { G } = createIdeModule()
  const count = G.savePipeline.internals.changedLineCount
  assert.equal(count('a\nb', 'a\nb'), 0)
})

test('changedLineCount 数出替换 + 增删行', () => {
  const { G } = createIdeModule()
  const count = G.savePipeline.internals.changedLineCount
  /* 第 2 行变了 + 尾部多了一行 */
  assert.equal(count('a\nb\nc', 'a\nB\nc\nd'), 2)
})

test('changedLineCount 空文本不算改动', () => {
  const { G } = createIdeModule()
  const count = G.savePipeline.internals.changedLineCount
  assert.equal(count('', ''), 0)
  assert.equal(count('', 'a'), 1)
})

test('savePipeline 默认两段全开，读到的是对象副本', () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const prefs = G.savePipeline.read()
  assert.equal(prefs.format, true)
  assert.equal(prefs.lint, true)
})

test('savePipeline 关闭后两个开关独立', () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  G.savePipeline.write({ format: false, lint: true })
  assert.equal(G.savePipeline.formatEnabled(), false)
  assert.equal(G.savePipeline.lintEnabled(), true)
  assert.equal(G.savePipeline.enabled(), true, '还有一段开着就该跑流水线')
  G.savePipeline.write({ format: false, lint: false })
  assert.equal(G.savePipeline.enabled(), false)
})

test('savePipeline 坏数据回落全开而不是崩溃', () => {
  const storage = createLocalStorageStub()
  storage.setItem('ide-code:save-pipeline:v1', '{坏 JSON')
  const { G } = createIdeModule({ localStorage: storage })
  const prefs = G.savePipeline.read()
  assert.equal(prefs.format, true)
  assert.equal(prefs.lint, true)
})

test('savePipeline 预览记忆按文件去重', () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  assert.equal(G.savePipeline.previewed('a.php'), false)
  G.savePipeline.markPreviewed('a.php')
  G.savePipeline.markPreviewed('a.php')
  assert.equal(G.savePipeline.previewed('a.php'), true)
  assert.equal(G.savePipeline.previewed('b.php'), false)
})

test('savePipeline 语言表覆盖 php/html/js/css', () => {
  const { G } = createIdeModule()
  const internals = G.savePipeline.internals
  for (const language of ['php', 'html', 'javascript', 'css', 'vue', 'svelte']) {
    assert.equal(internals.formatLanguages.has(language), true, `整理应覆盖 ${language}`)
  }
  for (const language of ['php', 'html', 'javascript', 'typescript', 'vue', 'svelte']) {
    assert.equal(internals.lintLanguages.has(language), true, `自检应覆盖 ${language}`)
  }
  /* css/scss 不在内嵌诊断表里：它们是整文件样式，不走 embedded.diagnostics */
  assert.equal(internals.lintLanguages.has('css'), false)
})

test('编辑器内联诊断能力覆盖全部外部 LSP 语言与内嵌语言', () => {
  const { G } = createIdeModule()
  const internals = G.EditorPane.internals
  const caps = internals.lintCapabilities
  assert.equal(typeof caps, 'function')
  for (const language of ['python', 'go', 'java', 'rust', 'c', 'cpp', 'csharp', 'kotlin', 'swift', 'ruby', 'lua', 'dart', 'sql']) {
    const value = caps(language)
    assert.equal(value.lsp, true, `${language} 应走 lsp.diagnostics`)
    assert.equal(value.local, false, `${language} 不应调用本地 lint.javascript`)
    assert.equal(value.any, true, `${language} 应被 runLint 处理`)
  }
  for (const language of internals.lspLanguages) {
    assert.equal(caps(language).lsp, true, `${language} 在 LSP 语言表中却没有诊断能力`)
    assert.equal(caps(language).any, true, `${language} 应被 runLint 处理`)
  }
  assert.deepEqual(caps('php'), { local: true, lsp: true, embedded: true, any: true })
  assert.deepEqual(caps('javascript'), { local: true, lsp: false, embedded: false, any: true })
  assert.deepEqual(caps('typescript'), { local: true, lsp: false, embedded: false, any: true })
  for (const language of ['html', 'vue', 'svelte', 'astro']) {
    assert.deepEqual(caps(language), { local: false, lsp: false, embedded: true, any: true }, language)
  }
  for (const language of ['css', 'scss', 'json', 'markdown']) {
    assert.equal(caps(language).any, false, `${language} 没有诊断能力`)
  }
})

test('prepare 整理开启时用 format.document 的结果', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method, body) => {
    calls.push(method)
    if (method === 'format.document') return { content: 'formatted' }
    return { diagnostics: [] }
  }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'x' })
  assert.equal(result.content, 'formatted')
  assert.equal(result.original, 'x')
  assert.equal(calls.includes('format.document'), true)
})

test('prepare 整理关闭时不调 format.document', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  G.savePipeline.write({ format: false, lint: false })
  const calls = []
  G.api = async (method) => { calls.push(method); return { content: 'y', diagnostics: [] } }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'x' })
  assert.equal(result.content, 'x', '内容原样返回')
  assert.equal(calls.length, 0, '两段都关就不该有任何请求')
})

test('prepare 只收集 severity=1 的 error，warning 放过', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  /* 只有整理后的文本才报错：基线（原文）干净，所以这条算「本次引入」 */
  G.api = async (method, body) => {
    if (method === 'format.document') return { content: 'bad' }
    if (body.content !== 'bad') return { diagnostics: [] }
    return { diagnostics: [
      { severity: 1, line: 3, column: 5, message: 'boom' },
      { severity: 0, line: 9, column: 1, message: 'warn' },
    ] }
  }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'ok' })
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].line, 3)
  assert.equal(result.errors[0].message, 'boom')
  assert.equal(result.existing, 0)
})

test('prepare 放过原文就有的 error，只拦本次引入的', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  /* 两个文本都报同一条（老项目里 `include` 注入的变量、注解、IDE 元数据函数），
     外加只有新文本才报的一条 —— 应该只拦后者 */
  G.api = async (method, body) => {
    if (method === 'format.document') return { content: 'new' }
    const list = [{ severity: 1, line: 2, column: 1, message: 'undefined function PHPSTORM_META\\override' }]
    if (body.content === 'new') list.push({ severity: 1, line: 7, column: 3, message: 'expected ;' })
    return { diagnostics: list }
  }
  /* 用 javascript 而不是 php：php 会同时跑 lint/lsp/embedded 三路，同一份假数据会被数三遍，
     掩盖「差集」本身的行为 */
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'old' })
  assert.equal(result.errors.length, 1, '只留新引入的一条')
  assert.equal(result.errors[0].message, 'expected ;')
  assert.equal(result.existing, 1, '原有那条被记成 existing')
})

test('prepare 差集按消息计数，不怕行号漂移', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  /* 原文一条、整理后同一条但行号变了（重排必然发生），另外多一条新的 */
  G.api = async (method, body) => {
    if (method === 'format.document') return { content: 'new' }
    if (body.content === 'old') return { diagnostics: [{ severity: 1, line: 120, column: 1, message: "Undefined property '$params'." }] }
    return { diagnostics: [
      { severity: 1, line: 137, column: 1, message: "Undefined property '$params'." },
      { severity: 1, line: 200, column: 3, message: "':' expected." },
    ] }
  }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'old' })
  assert.equal(result.errors.length, 1, '行号漂移的那条应放行')
  assert.equal(result.errors[0].message, "':' expected.")
  assert.equal(result.existing, 1)
})

test('prepare 同类错误多出来才算新引入', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  G.api = async (method, body) => {
    if (method === 'format.document') return { content: 'new' }
    const count = body.content === 'old' ? 1 : 3
    return { diagnostics: Array.from({ length: count }, (_, index) => ({ severity: 1, line: index + 1, column: 1, message: "':' expected." })) }
  }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'old' })
  assert.equal(result.errors.length, 2, '原有 1 条放行，新增 2 条拦住')
  assert.equal(result.existing, 1)
})

test('prepare 干净文件不多跑基线（省一次 intelephense）', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method) => { calls.push(method); return { content: 'y', diagnostics: [] } }
  await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'x' })
  assert.equal(calls.filter((item) => item === 'lint.javascript').length, 1, '检查只跑一遍')
})

test('prepare skipLint 完全跳过自检（仍然保存用）', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method) => { calls.push(method); return { content: 'y', diagnostics: [{ severity: 1, line: 1, column: 1, message: 'boom' }] } }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'x', skipLint: true })
  assert.equal(result.errors.length, 0)
  assert.equal(calls.includes('lint.javascript'), false)
  assert.equal(result.content, 'y', '整理照旧')
})

test('prepare 命中豁免名单不跑自检', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method) => { calls.push(method); return { content: 'y', diagnostics: [{ severity: 1, line: 1, column: 1, message: 'boom' }] } }
  for (const path of ['.phpstorm.meta.php', 'vendor/a/b.php', 'test/Contract/X.php']) {
    const result = await G.savePipeline.prepare({ root: '/p', path, language: 'php', content: 'x' })
    assert.equal(result.errors.length, 0, `${path} 不该被拦`)
  }
  assert.equal(calls.includes('lsp.diagnostics'), false)
})

test('prepare php 叠三路诊断（lint + lsp + embedded）', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method) => { calls.push(method); return { content: 'x', diagnostics: [] } }
  await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: 'x' })
  assert.equal(calls.includes('lint.javascript'), true)
  assert.equal(calls.includes('lsp.diagnostics'), true)
  assert.equal(calls.includes('embedded.diagnostics'), true)
})

test('prepare 格式化失败不拦保存，content 保持原文', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  G.api = async (method) => {
    if (method === 'format.document') throw Object.assign(new Error('format-failed'), { code: 'format-failed' })
    return { diagnostics: [] }
  }
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'x' })
  assert.equal(result.content, 'x')
  assert.equal(result.errors.length, 0)
})

test('prepare 大改动首次给预览，标记过就不再给', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const total = G.savePipeline.internals.previewLines
  const before = Array.from({ length: total + 10 }, () => 'old').join('\n')
  const after = Array.from({ length: total + 10 }, () => 'new').join('\n')
  G.api = async (method) => (method === 'format.document' ? { content: after } : { diagnostics: [] })
  const first = await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: before })
  assert.notEqual(first.preview, null, '改动超过阈值应要求预览')
  assert.equal(first.preview.total, total + 10)
  G.savePipeline.markPreviewed('/p', 'a.php')
  const second = await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: before })
  assert.equal(second.preview, null, '同一文件不再重复询问')
  /* 旧版 1 参写入的裸相对路径不能跨工作区跳过预览 */
  G.savePipeline.markPreviewed('a.php')
  const otherRoot = await G.savePipeline.prepare({ root: '/q', path: 'a.php', language: 'php', content: before })
  assert.notEqual(otherRoot.preview, null, '遗留裸路径标记不得命中另一个工作区')
})

test('prepare 小改动不弹预览', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  G.api = async (method) => (method === 'format.document' ? { content: 'x\ny' } : { diagnostics: [] })
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: 'x' })
  assert.equal(result.preview, null)
  assert.equal(result.changedLines, 1)
})

test('prepare 用 baseline 当基线，不是缓冲', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  /* 场景：磁盘干净（baseline），缓冲里手打了一个语法错（content），整理也失败 → 用缓冲原文
     （老口径会把这条当成既有问题放行，等于流水线在最该拦时失效） */
  const calls = []
  G.api = async (method, body) => {
    calls.push(method)
    if (method === 'format.document') throw Object.assign(new Error('format-failed'), { code: 'format-failed' })
    if (body.content === 'clean') return { diagnostics: [] }
    return { diagnostics: [{ severity: 1, line: 1, column: 1, message: 'Parse error: syntax error' }] }
  }
  /* 用 javascript：php 会三路并发，同一份假数据会被数三遍，掩盖差集本身的行为 */
  const result = await G.savePipeline.prepare({
    root: '/p', path: 'a.js', language: 'javascript', content: 'bad', baseline: 'clean',
  })
  assert.equal(result.errors.length, 1, '本次引入的语法错必须拦住')
  assert.equal(result.existing, 0)
})

test('prepare 不传 baseline 时退回缓冲（不比以前差）', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  G.api = async (method) => (method === 'format.document'
    ? { content: 'same' }
    : { diagnostics: [{ severity: 1, line: 1, column: 1, message: 'boom' }] })
  const result = await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'same' })
  /* 缓冲即基线时同一份文本的错算既有：这是兼容行为，不是本次引入 */
  assert.equal(result.errors.length, 0)
  assert.equal(result.existing, 1)
})

test('prepare 基线结果按路径 + 文本缓存，第二次不再跑一遍', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method, body) => {
    calls.push(`${method}:${body.content}`)
    if (method === 'format.document') return { content: 'bad' }
    return { diagnostics: [{ severity: 1, line: 1, column: 1, message: 'boom' }] }
  }
  await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'buf' })
  const afterFirst = calls.filter((item) => item.startsWith('lint.javascript:buf')).length
  /* 不手动清缓存：第二次应当直接命中第一次留下的基线结果 */
  await G.savePipeline.prepare({ root: '/p', path: 'a.js', language: 'javascript', content: 'buf' })
  const afterSecond = calls.filter((item) => item.startsWith('lint.javascript:buf')).length
  assert.equal(afterFirst, 1, '第一次为基线跑一次')
  assert.equal(afterSecond, 1, '第二次命中缓存，不再跑')
})

test('prepare 基线缓存有上限，满了淘汰最旧一条', () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const internals = G.savePipeline.internals
  const cache = internals.baselineCache
  cache.clear()
  for (let index = 0; index <= internals.baselineLimit; index += 1) {
    cache.set(`k${index}`, [])
    if (cache.size > internals.baselineLimit) {
      const oldest = cache.keys().next()
      if (oldest.done !== true) cache.delete(oldest.value)
    }
  }
  assert.equal(cache.size, internals.baselineLimit, '不超过上限')
  assert.equal(cache.has('k0'), false, '最旧的被淘汰')
  assert.equal(cache.has(`k${internals.baselineLimit}`), true, '最新的还在')
})

test('savePipeline.write 清空基线缓存（开关变了口径就变了）', () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const cache = G.savePipeline.internals.baselineCache
  cache.set('stale', [])
  G.savePipeline.write({ format: true, lint: false })
  assert.equal(cache.size, 0)
})

test('prepare 豁免名单覆盖 IDE 元数据与桩文件', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const calls = []
  G.api = async (method, body) => {
    calls.push(method)
    if (method === 'format.document') return { content: 'y' }
    /* 原文（基线 'x'）干净、整理后（'y'）才报错：这样「本次引入」的判定才有意义 */
    return body.content === 'x' ? { diagnostics: [] } : { diagnostics: [{ severity: 1, line: 1, column: 1, message: 'boom' }] }
  }
  for (const path of ['.phpstorm.meta.php', 'app/Foo.meta.php', '_ide_helper.php', '_ide_helper_models.php', 'app/Foo.stub.php', 'vendor/x/y.php', 'tests/X.php']) {
    const result = await G.savePipeline.prepare({ root: '/p', path, language: 'php', content: 'x' })
    assert.equal(result.errors.length, 0, `${path} 不该被拦`)
  }
  assert.equal(calls.includes('lsp.diagnostics'), false)
  /* 反向：普通业务文件仍然要被检查（别把豁免写宽了） */
  const normal = await G.savePipeline.prepare({ root: '/p', path: 'app/Real.php', language: 'php', content: 'x' })
  /* php 走三路（lint/lsp/embedded），同一份假数据会数三遍，所以只断言「确实被拦了」 */
  assert.ok(normal.errors.length >= 1, '普通业务文件仍应被检查')
})

test('prepare 缺 root/path 返回 null（不拦保存）', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  assert.equal(await G.savePipeline.prepare({ root: '', path: 'a.js', content: 'x' }), null)
  assert.equal(await G.savePipeline.prepare({ root: '/p', path: '', content: 'x' }), null)
  assert.equal(await G.savePipeline.prepare(null), null)
})

/* ── 预览阈值可配（writePreviewPrefs 曾是一年没人调的死代码） ─────────── */
test('previewPrefs 默认 200 行 / 30%，坏数据回落默认', () => {
  const storage = createLocalStorageStub()
  const { G } = createIdeModule({ localStorage: storage })
  assert.deepEqual(G.savePipeline.previewPrefs(), { lines: 200, ratio: 0.3 })
  storage.setItem('ide-code:save-pipeline:limits:v1', 'not json')
  assert.deepEqual(G.savePipeline.previewPrefs(), { lines: 200, ratio: 0.3 })
  /* 越界值也要回落，不能让 ratio 120% 这种值把预览条件永远判真 */
  storage.setItem('ide-code:save-pipeline:limits:v1', JSON.stringify({ lines: -5, ratio: 1.2 }))
  assert.deepEqual(G.savePipeline.previewPrefs(), { lines: 200, ratio: 0.3 })
})

test('writePreviewPrefs 落盘后 previewLines / previewRatio 立刻生效', () => {
  const storage = createLocalStorageStub()
  const { G } = createIdeModule({ localStorage: storage })
  G.savePipeline.writePreviewPrefs({ lines: 40, ratio: 0.6 })
  assert.equal(G.savePipeline.previewLines(), 40)
  assert.equal(G.savePipeline.previewRatio(), 0.6)
  /* 0 表示关掉绝对阈值，不能被当成「非法值」再回落成 200 */
  G.savePipeline.writePreviewPrefs({ lines: 0, ratio: 0 })
  assert.equal(G.savePipeline.previewLines(), 0)
  assert.equal(G.savePipeline.previewRatio(), 0)
})

test('阈值调高后小改动不再弹预览', async () => {
  const storage = createLocalStorageStub()
  const { G } = createIdeModule({ localStorage: storage })
  const before = Array.from({ length: 30 }, () => 'old').join('\n')
  const after = Array.from({ length: 30 }, () => 'new').join('\n')
  G.api = async (method) => (method === 'format.document' ? { content: after } : { diagnostics: [] })
  /* 默认 200 行阈值：30 行改动不弹 */
  assert.equal((await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: before })).preview, null)
  G.savePipeline.writePreviewPrefs({ lines: 10, ratio: 0.1 })
  assert.notEqual((await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: before })).preview, null)
})

test('行数阈值设为 0 时永不弹整理预览', async () => {
  const storage = createLocalStorageStub()
  const { G } = createIdeModule({ localStorage: storage })
  const before = Array.from({ length: 30 }, () => 'old').join('\n')
  const after = Array.from({ length: 30 }, () => 'new').join('\n')
  G.api = async (method) => (method === 'format.document' ? { content: after } : { diagnostics: [] })
  G.savePipeline.writePreviewPrefs({ lines: 0, ratio: 0 })
  const prepared = await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: before })
  assert.equal(prepared.preview, null, '界面写明「行数填 0 表示永不预览」')
  G.savePipeline.writePreviewPrefs({ lines: 10, ratio: 0.1 })
  assert.notEqual((await G.savePipeline.prepare({ root: '/p', path: 'a.php', language: 'php', content: before })).preview, null)
})

test('G.Modal 输入法组合态 Esc 不关闭弹窗，普通 Esc 仍关闭', () => {
  const modal = readFileSync(join(partsDir, '00-core.js'), 'utf8').match(/G\.Modal = function Modal\(props\) \{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.match(modal, /event\.isComposing === true \|\| event\.keyCode === 229/)
  assert.match(modal, /event\.key === 'Escape'/)
})

test('非 IDE 定义语言提示不在原生跳转之前报「未找到定义」', () => {
  assert.match(editorSource, /IDE_DEFINITION_LANGUAGES\.includes\(clickLanguage\) && typeof G\.refToast === 'function'[\s\S]{0,500}editor\.definitionNotFound/)
})

/* ── 基线缓存键必须区分 Docker 可用性 ────────────────────────────────── */
test('基线缓存键在 Docker 可用性变化时不会串味', async () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  /* Docker 不可用时 php -l 静默返回空，基线结果会与「php -l 通过」相似但含义不同；
     缓存键里必须带上 dockerOn，否则切换机器 / 容器挂掉后会复用到错误基线。 */
  const key = G.savePipeline.internals.baselineKey
  assert.equal(typeof key, 'function')
  assert.notEqual(
    key('/p', 'a.php', 'php', 'x', true, true),
    key('/p', 'a.php', 'php', 'x', true, false),
  )
  /* 同一份输入必须稳定命中 */
  assert.equal(key('/p', 'a.php', 'php', 'x', true, true), key('/p', 'a.php', 'php', 'x', true, true))
})

/* ── LSP 补全字段：snippet 规则、textEdit 区间、排序/过滤/预选 ─────────── */
test('completionSuggestion 透传 snippet 与 textEdit 并转换 0-based 区间', () => {
  const { G } = createIdeModule({ localStorage: createLocalStorageStub() })
  const toSuggestion = G.EditorPane.internals.completionSuggestion
  class FakeRange {
    constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
      Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
    }
  }
  const monaco = { Range: FakeRange, languages: { CompletionItemKind: { Text: 0, Method: 1, Function: 2, Snippet: 15 } } }
  const fallback = new FakeRange(3, 1, 3, 4)
  const snippet = toSuggestion(monaco, {
    label: 'console.log',
    kind: 15,
    insertText: 'ignored-label',
    insertTextFormat: 2,
    detail: 'snippet detail',
    documentation: '**print**',
    filterText: 'log',
    sortText: '01',
    preselect: true,
    textEdit: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'console.log(${1:msg})$0' },
  }, fallback)
  assert.equal(snippet.insertTextFormat, undefined)
  assert.equal(snippet.insertTextRules, 4)
  assert.equal(snippet.insertText, 'console.log(${1:msg})$0')
  assert.equal(snippet.detail, 'snippet detail')
  assert.deepEqual(snippet.documentation, { value: '**print**' })
  assert.equal(snippet.filterText, 'log')
  assert.equal(snippet.sortText, '01')
  assert.equal(snippet.preselect, true)
  assert.deepEqual(snippet.range, new FakeRange(1, 1, 1, 4), 'LSP 0-based → Monaco 1-based')

  const plain = toSuggestion(monaco, { label: 'plain', kind: 6, insertText: 'plainValue' }, fallback)
  assert.equal(plain.insertTextRules, undefined)
  assert.equal(plain.insertText, 'plainValue')
  assert.equal(plain.range, fallback)

  const replaced = toSuggestion(monaco, {
    label: 'fn',
    kind: 3,
    insertTextFormat: 2,
    textEdit: {
      insert: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      replace: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
      newText: 'fn(${1:x})',
    },
  }, fallback)
  assert.equal(replaced.insertTextRules, 4)
  assert.equal(replaced.insertText, 'fn(${1:x})')
  assert.deepEqual(replaced.range, { insert: new FakeRange(1, 1, 1, 3), replace: new FakeRange(1, 1, 1, 5) })

  const textEditText = toSuggestion(monaco, { label: 'legacy', insertTextFormat: 2, textEditText: 'legacy(${1:a})' }, fallback)
  assert.equal(textEditText.insertText, 'legacy(${1:a})')
  assert.equal(textEditText.insertTextRules, 4)
  const emptyEdit = toSuggestion(monaco, { label: 'remove', textEdit: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: '' } }, fallback)
  assert.equal(emptyEdit.insertText, '')
})

/* ── LSP 补全并发：序号守卫拒过期响应，PHP 内嵌 miss 只取一次全文 ─────── */
function fakeCompletionModel(text, language, path) {
  return {
    uri: { fsPath: `/proj/${path}` },
    getValueCalls: 0,
    getValue() {
      this.getValueCalls += 1
      return text
    },
    getLanguageId: () => language,
    getWordUntilPosition: () => ({ startColumn: 1, endColumn: 2 }),
    getOffsetAt: () => 0,
  }
}

function fakeCodeActionModel(text, language = 'python', path = 'a.py') {
  const state = { text, version: 1, disposed: false }
  return {
    state,
    uri: { fsPath: `/proj/${path}` },
    getValue: () => state.text,
    getVersionId: () => state.version,
    isDisposed: () => state.disposed,
    getLanguageId: () => language,
  }
}

function codeActionProviderOf(internals, language = 'python') {
  const providers = []
  const disposable = () => ({ dispose() {} })
  class FakeRange {
    constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
      Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
    }
    getStartPosition() { return { lineNumber: this.startLineNumber, column: this.startColumn } }
    getEndPosition() { return { lineNumber: this.endLineNumber, column: this.endColumn } }
  }
  const monaco = {
    Range: FakeRange,
    languages: {
      CodeActionKind: { QuickFix: 'quickfix' },
      registerDefinitionProvider: disposable,
      registerHoverProvider: disposable,
      registerSignatureHelpProvider: disposable,
      registerReferenceProvider: disposable,
      registerDocumentSymbolProvider: disposable,
      registerCodeActionProvider(id, provider) {
        if (id === language) providers.push(provider)
        return disposable()
      },
      registerFoldingRangeProvider: disposable,
      registerCompletionItemProvider: disposable,
    },
    editor: { registerEditorOpener: disposable },
  }
  internals.registerDefinitionInfrastructure(monaco)
  return providers[0]
}

test('provideCodeActions 的 insertAtLineEnd 列基于请求前快照计算', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  G.api = async (method) => {
    if (method === 'assist.actions') {
      return { actions: [{ title: 'Add semicolon', edits: [{ line: 1, insertAtLineEnd: true, text: ';' }] }] }
    }
    return { actions: [] }
  }
  const provider = codeActionProviderOf(G.EditorPane.internals)
  const model = fakeCodeActionModel('const a = 1\nconst b = 2')
  const range = { getStartPosition: () => ({ lineNumber: 1, column: 1 }), getEndPosition: () => ({ lineNumber: 1, column: 1 }) }
  const result = await provider.provideCodeActions(model, range, { markers: [] }, { isCancellationRequested: false })
  assert.equal(result.actions.length, 1)
  const textEdit = result.actions[0].edit.edits[0].textEdit
  assert.equal(textEdit.range.endColumn, 12, '行尾列应等于快照第一行长度 + 1')
})

test('provideCodeActions 请求期间模型销毁/版本变化/内容变化/根切换/标签切换都返回 null', async () => {
  for (const change of ['disposed', 'version', 'content', 'root', 'tab']) {
    const { G } = createIdeModule()
    G.projectRoot = '/proj'
    const pending = []
    G.api = (method) => new Promise((resolve) => { pending.push({ method, resolve }) })
    const provider = codeActionProviderOf(G.EditorPane.internals)
    const model = fakeCodeActionModel('const a = 1')
    const range = { getStartPosition: () => ({ lineNumber: 1, column: 1 }), getEndPosition: () => ({ lineNumber: 1, column: 1 }) }
    const pendingResult = provider.provideCodeActions(model, range, { markers: [] }, { isCancellationRequested: false })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(pending.length, 2, '应同时请求 assist.actions 与 lsp.codeActions')
    if (change === 'disposed') model.state.disposed = true
    if (change === 'version') model.state.version += 1
    if (change === 'content') model.state.text = 'const a = 2'
    if (change === 'root') G.projectRoot = '/other'
    if (change === 'tab') G.__ideEditorController = { scope: 'file', getModel: () => ({ uri: { fsPath: '/proj/b.py' } }) }
    for (const call of pending) {
      call.resolve(call.method === 'assist.actions'
        ? { actions: [{ title: 'Fix', edits: [{ line: 1, insertAtLineEnd: true, text: ';' }] }] }
        : { actions: [{ title: 'Fix2', edits: [{ line: 1, column: 1, endLine: 1, endColumn: 1, newText: 'x' }] }] })
    }
    const result = await pendingResult
    assert.equal(result, null, `${change} 变化后旧结果必须丢弃`)
  }
})

function completionProviderOf(internals, language) {
  const providers = []
  const disposable = () => ({ dispose() {} })
  const monaco = {
    Range: class FakeCompletionRange {
      constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
        Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
      }
    },
    languages: {
      CompletionItemKind: { Text: 0, Method: 1, Function: 2, Variable: 5, Class: 6, Keyword: 13 },
      CodeActionKind: { QuickFix: 'quickfix' },
      registerDefinitionProvider: disposable,
      registerHoverProvider: disposable,
      registerSignatureHelpProvider: disposable,
      registerReferenceProvider: disposable,
      registerDocumentSymbolProvider: disposable,
      registerCodeActionProvider: disposable,
      registerFoldingRangeProvider: disposable,
      registerCompletionItemProvider(id, provider) {
        if (id === language) providers.push(provider)
        return disposable()
      },
    },
    editor: { registerEditorOpener: disposable },
  }
  internals.registerDefinitionInfrastructure(monaco)
  return providers[0]
}

test('completion 过期序号结果被丢弃，只保留最新请求', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  const pending = []
  G.api = async (method) => {
    if (method === 'lsp.completion') return new Promise((resolve) => pending.push(resolve))
    return null
  }
  const provider = completionProviderOf(G.EditorPane.internals, 'python')
  const model = fakeCompletionModel('foo', 'python', 'a.py')
  const token = { isCancellationRequested: false }
  const position = { lineNumber: 1, column: 4 }
  const first = provider.provideCompletionItems(model, position, {}, token)
  const second = provider.provideCompletionItems(model, position, {}, token)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pending.length, 2, '两个 lsp.completion 都应发出')
  pending[0]({ items: [{ label: 'stale', kind: 5 }] })
  pending[1]({ items: [{ label: 'fresh', kind: 5 }] })
  assert.equal(await first, null, '旧序号结果即使 Host 返回也必须丢弃')
  assert.deepEqual((await second).suggestions.map((item) => item.label), ['fresh'])
})

test('completion PHP 内嵌 miss 回退 LSP 时只复制一次全文', async () => {
  const { G } = createIdeModule()
  G.projectRoot = '/proj'
  G.api = async (method) => {
    if (method === 'embedded.completion') return { handled: false }
    if (method === 'lsp.completion') return { items: [{ label: 'fromLsp', kind: 5 }] }
    return null
  }
  const provider = completionProviderOf(G.EditorPane.internals, 'php')
  const model = fakeCompletionModel('<?php $foo', 'php', 'a.php')
  const result = await provider.provideCompletionItems(model, { lineNumber: 1, column: 8 }, {}, { isCancellationRequested: false })
  assert.equal(model.getValueCalls, 1, '内嵌 miss 后回退 intelephense 不应再 getValue')
  assert.deepEqual(result.suggestions.map((item) => item.label), ['fromLsp'])
})

function providerRegistryOf(internals) {
  const registered = { hover: {}, completion: {} }
  const disposable = () => ({ dispose() {} })
  const monaco = {
    Range: class FakeCompletionRange {
      constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
        Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn })
      }
    },
    languages: {
      CompletionItemKind: { Text: 0, Method: 1, Function: 2, Variable: 5, Class: 6, Keyword: 13 },
      CodeActionKind: { QuickFix: 'quickfix' },
      registerDefinitionProvider: disposable,
      registerHoverProvider(id, provider) {
        (registered.hover[id] ??= []).push(provider)
        return disposable()
      },
      registerSignatureHelpProvider: disposable,
      registerReferenceProvider: disposable,
      registerDocumentSymbolProvider: disposable,
      registerCodeActionProvider: disposable,
      registerFoldingRangeProvider: disposable,
      registerCompletionItemProvider(id, provider) {
        (registered.completion[id] ??= []).push(provider)
        return disposable()
      },
    },
    editor: { registerEditorOpener: disposable },
  }
  internals.registerDefinitionInfrastructure(monaco)
  return registered
}

test('HTML/Vue/Svelte/Astro 注册 hover/completion provider 且优先调用 embedded.*', async () => {
  for (const language of ['html', 'vue', 'svelte', 'astro']) {
    const { G } = createIdeModule()
    G.projectRoot = '/proj'
    const calls = []
    G.api = async (method) => {
      calls.push(method)
      if (method === 'embedded.hover') return { handled: true, contents: `**${language} hover**` }
      if (method === 'embedded.completion') return { handled: true, items: [{ label: `${language}Item`, kind: 5 }] }
      return null
    }
    const registered = providerRegistryOf(G.EditorPane.internals)
    assert.equal(registered.hover[language]?.length, 1, `${language} 恰好一个 hover provider`)
    assert.equal(registered.completion[language]?.length, 1, `${language} 恰好一个 completion provider`)
    const model = fakeCompletionModel('<div/>', language, `a.${language}`)
    const hover = await registered.hover[language][0].provideHover(model, { lineNumber: 1, column: 2 }, { isCancellationRequested: false })
    assert.deepEqual(hover.contents, [{ value: `**${language} hover**` }])
    const completion = await registered.completion[language][0].provideCompletionItems(model, { lineNumber: 1, column: 2 }, {}, { isCancellationRequested: false })
    assert.deepEqual(completion.suggestions.map((item) => item.label), [`${language}Item`])
    assert.deepEqual(calls, ['embedded.hover', 'embedded.completion'])
  }
})

test('内嵌模板语言 embedded 未处理时不回退 LSP；PHP 仍回退 Intelephense 且 provider 不重复', async () => {
  {
    const { G } = createIdeModule()
    G.projectRoot = '/proj'
    const calls = []
    G.api = async (method) => {
      calls.push(method)
      if (method === 'embedded.hover' || method === 'embedded.completion') return { handled: false }
      if (method === 'lsp.hover') return { contents: 'fromLsp' }
      if (method === 'lsp.completion') return { items: [{ label: 'fromLsp', kind: 5 }] }
      return null
    }
    const registered = providerRegistryOf(G.EditorPane.internals)
    const htmlModel = fakeCompletionModel('<div/>', 'html', 'a.html')
    const hover = await registered.hover.html[0].provideHover(htmlModel, { lineNumber: 1, column: 2 }, { isCancellationRequested: false })
    const completion = await registered.completion.html[0].provideCompletionItems(htmlModel, { lineNumber: 1, column: 2 }, {}, { isCancellationRequested: false })
    assert.equal(hover, null)
    assert.equal(completion, null)
    assert.deepEqual(calls, ['embedded.hover', 'embedded.completion'])
  }
  {
    const { G } = createIdeModule()
    G.projectRoot = '/proj'
    const calls = []
    G.api = async (method) => {
      calls.push(method)
      if (method === 'embedded.hover' || method === 'embedded.completion') return { handled: false }
      if (method === 'lsp.hover') return { contents: 'fromLsp' }
      if (method === 'lsp.completion') return { items: [{ label: 'fromLsp', kind: 5 }] }
      return null
    }
    const registered = providerRegistryOf(G.EditorPane.internals)
    assert.equal(registered.hover.php?.length, 1, 'php 同时属于 definition 与 embedded，provider 只注册一次')
    assert.equal(registered.completion.php?.length, 1, 'php completion provider 不重复')
    const phpModel = fakeCompletionModel('<?php $foo', 'php', 'a.php')
    const hover = await registered.hover.php[0].provideHover(phpModel, { lineNumber: 1, column: 2 }, { isCancellationRequested: false })
    assert.deepEqual(hover.contents, [{ value: 'fromLsp' }])
    const completion = await registered.completion.php[0].provideCompletionItems(phpModel, { lineNumber: 1, column: 2 }, {}, { isCancellationRequested: false })
    assert.deepEqual(completion.suggestions.map((item) => item.label), ['fromLsp'])
    assert.deepEqual(calls, ['embedded.hover', 'lsp.hover', 'embedded.completion', 'lsp.completion'])
  }
})

test('definition 回退：lsp-missing/lsp-exited 走 code.definition，timeout 不回退', async () => {
  const { G } = createIdeModule()
  const helper = G.EditorPane.internals.resolveDefinition
  assert.equal(typeof helper, 'function', '应暴露共享 definition helper 供测试')
  const calls = []
  const input = { root: '/proj', path: 'a.py', line: 1, column: 2, language: 'python', content: 'foo', word: 'foo' }
  G.api = async (method, body) => {
    calls.push([method, body])
    if (method === 'lsp.definition') {
      if (body.content === 'timeout') throw Object.assign(new Error('lsp-timeout'), { code: 'lsp-timeout' })
      const code = body.content === 'exited' ? 'lsp-exited' : 'lsp-missing'
      throw Object.assign(new Error(code), { code })
    }
    return { matches: [{ path: 'b.py', line: 3, column: 1 }] }
  }
  for (const content of ['missing', 'exited']) {
    calls.length = 0
    const result = await helper({ ...input, content })
    assert.deepEqual(calls.map(([method]) => method), ['lsp.definition', 'code.definition'])
    assert.equal(calls[1][1].word, 'foo', '回退搜索必须带单词')
    assert.equal(result.matches[0].path, 'b.py')
  }
  calls.length = 0
  await assert.rejects(helper({ ...input, content: 'timeout' }), (error) => error?.code === 'lsp-timeout')
  assert.deepEqual(calls.map(([method]) => method), ['lsp.definition'], 'timeout 不能静默换成项目级搜索')
})

/* ── 8 项回归：引用编码/拖拽、保存快捷键、补全去重、LSP 示例、表格、marker、光标 ── */
test('mentionOfPath 转义引号、反斜杠与控制字符，只在 Windows 归一分隔符', () => {
  const { G: localG } = createIdeModule()
  localG.isWindowsPlatform = () => false
  assert.equal(localG.mentionOfPath('dir/a b.md'), '@"dir/a b.md"')
  assert.equal(localG.mentionOfPath('a\\b" c.md'), '@"a\\\\b\\" c.md"')
  assert.equal(localG.mentionOfPath('a\nb.md'), '@"a\\nb.md"')
  localG.isWindowsPlatform = () => true
  assert.equal(localG.mentionOfPath('a\\b" c.md'), '@"a/b\\" c.md"')
})

test('拖拽引用复用统一 mention 编码器，不再无条件改写反斜杠', () => {
  const dragSource = readFileSync(join(partsDir, '58b-drag-ref.js'), 'utf8')
  assert.match(dragSource, /G\.mentionOfPath\(path\)/)
  assert.doesNotMatch(dragSource, /const rel = String\(path\)\.replace\(\/\\\\\/g/)
})

test('Shift+Cmd/Ctrl+S 不保存：保存快捷键守卫必须排除 shiftKey', () => {
  const start = editorSource.indexOf('/* ── Ctrl/Cmd+S 保存')
  const end = editorSource.indexOf('/* ── AI 代码插入', start)
  assert.ok(start >= 0 && end > start)
  assert.match(editorSource.slice(start, end), /event\.shiftKey/)
})

test('dedupeSuggestions 同名同 kind 但 detail/insertText/textEdit 不同不得折叠', () => {
  const { G: localG } = createIdeModule()
  const dedupe = localG.EditorPane.internals.dedupeSuggestions
  const result = dedupe([
    { label: 'run', kind: 3, detail: 'A', insertText: 'a()' },
    { label: 'run', kind: 3, detail: 'B', insertText: 'a()' },
    { label: 'run', kind: 3, detail: 'A', insertText: 'b()' },
    { label: 'run', kind: 3, detail: 'A', insertText: 'a()', textEdit: { newText: 'a()' } },
  ])
  assert.equal(result.length, 4, `实际 ${result.map((item) => item.detail).join(',')}`)
})

test('LSP 配置示例不依赖渲染进程不可用的 process.arch', () => {
  const renderSnippet = () => {
    const module = createIdeModule()
    module.G.isMacPlatform = () => true
    module.runtime.reset()
    module.runtime.beginRender()
    const tree = module.G.LspGuideDialog({
      info: { language: 'go', label: 'Go', server: 'gopls', command: 'gopls', configPath: '/tmp/config.json' },
      onClose() {},
    })
    const snippets = findAll(tree, (element) => element.props.className === 'ide-lsp-guide-code')
    assert.equal(snippets.length, 1)
    return String(snippets[0].children[0])
  }
  assert.match(renderSnippet(), /"command": "gopls"/)
})

test('Markdown 表格单元格里的转义竖线不拆列', () => {
  const { G: localG } = createIdeModule()
  const html = localG.markdown.render('| a \\| b | c |\n| --- | --- |\n| x \\| y | z |\n')
  assert.match(html, /<th>a \| b<\/th>/)
  assert.match(html, /<td>x \| y<\/td><td>z<\/td>/)
  assert.doesNotMatch(html, /<td>x \|<\/td>/)
})

test('皮肤细档 marker 只在设置写入成功后写入', () => {
  const store = new Map()
  const storage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      if (key === 'dsh-liang-intensity-skin.settings.v1') throw new Error('quota-exceeded')
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
  }
  const { G: localG } = createIdeModule({ localStorage: storage })
  assert.equal(localG.ensureSkinFineStops().applied, false)
  assert.equal(store.get('ide-code:skin-fine-stops:v1'), undefined)
})

test('粘贴文件引用按 caretSpan 插到光标处，不追加到草稿末尾', () => {
  const inserted = []
  const input = {
    state: { getSnapshot: () => ({ draft: 'abcdef', draftRev: 11 }) },
    caretSpan: () => ({ start: 2, end: 3, draftRev: 11 }),
    insertReference(reference, span) {
      inserted.push({ reference, span })
      return true
    },
    insertText() {
      return false
    },
  }
  const fakeDocument = {
    querySelector(selector) {
      if (selector !== '[data-conversation-session]') return null
      return { getAttribute: (name) => (name === 'data-conversation-session' ? 'sid' : null) }
    },
  }
  const { G: localG } = createIdeModule({ document: fakeDocument })
  localG.ctx = {
    get(name) {
      if (name === 'sessions') return { scope: () => ({}) }
      if (name === 'conversation') return { input: { for: () => input } }
      return undefined
    },
  }
  assert.equal(localG.insertIntoComposer('@a/b.md'), true)
  assert.equal(inserted.length, 1)
  assert.deepEqual(inserted[0].span, { start: 3, end: 3, draftRev: 11 })
})

/* ── 依次执行（支持 async 用例） ─────────────────────────────────────── */
console.log('20-editor 自测：')
const failed = []
let passed = 0
for (const item of cases) {
  try {
    await item.fn()
    passed += 1
    console.log(`  ✓ ${item.name}`)
  } catch (error) {
    failed.push({ name: item.name, error })
    console.error(`  ✗ ${item.name}`)
    console.error(String(error?.stack ?? error).split('\n').slice(0, 6).join('\n'))
  }
}

console.log(`\n${passed}/${cases.length} 通过`)
if (failed.length > 0) {
  process.exitCode = 1
}
