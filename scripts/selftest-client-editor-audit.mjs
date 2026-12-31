#!/usr/bin/env node
/**
 * 客户端编辑器回归：模板语言注册、冲突解决状态机、预览 mailto 协议、预加载 model 复用、非活动 model 重命名标脏。
 * 读取根目录构建产物 client.js，先跑 `npm run build:client`。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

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

/* ── 有状态的最小 React 桩：仅用于直接调用 G.EditorPane 做预览点击回归 ── */
function createReactRuntime() {
  const slots = []
  let cursor = 0
  let effects = []
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const useState = (initial) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
    return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
  }
  const useRef = (value) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = { current: value }
    return slots[index]
  }
  const useMemo = (factory) => { cursor += 1; return factory() }
  const useCallback = (fn) => { cursor += 1; return fn }
  const useEffect = (effect, deps) => { cursor += 1; effects.push({ effect, deps }) }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement,
    useState,
    useEffect,
    useLayoutEffect: useEffect,
    useRef,
    useMemo,
    useCallback,
    memo: (fn) => fn,
  }
  return {
    react,
    reset() { slots.length = 0; cursor = 0; effects = [] },
    beginRender() { cursor = 0; effects = [] },
  }
}

const runtime = createReactRuntime()

function loadClient(react) {
  const styleTags = []
  const documentStub = {
    documentElement: { dataset: {} },
    body: { hasAttribute: () => false, appendChild: () => {} },
    head: { append: (node) => styleTags.push(node) },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => ({ tag, dataset: {}, style: {}, setAttribute() {}, remove() {}, textContent: '' }),
  }
  const localStorageStub = {
    store: new Map(),
    getItem(key) { return this.store.has(key) ? this.store.get(key) : null },
    setItem(key, value) { this.store.set(key, String(value)) },
    removeItem(key) { this.store.delete(key) },
  }
  const navigatorStub = { platform: 'MacIntel', userAgent: '' }
  const locationStub = { protocol: 'http:', host: '127.0.0.1:53091' }
  const windowStub = {
    __ModuleLoader__: { load(definition) { windowStub.__definition = definition } },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
    monaco: undefined,
    require: undefined,
  }
  const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: null }) })
  class TextDecoderStub { decode(value) { return String(value) } }
  class AbortControllerStub {
    constructor() { this.signal = { aborted: false } }
    abort() { this.signal.aborted = true }
  }
  class MutationObserverStub { observe() {} disconnect() {} }
  new Function(
    'window', 'document', 'localStorage', 'location', 'navigator', 'fetch', 'TextDecoder', 'AbortController', 'MutationObserver', 'console',
    code,
  )(windowStub, documentStub, localStorageStub, locationStub, navigatorStub, fetchStub, TextDecoderStub, AbortControllerStub, MutationObserverStub, console)
  const definition = windowStub.__definition ?? {}
  const plugin = definition.factory((name) => {
    if (name === 'react') return react
    throw new Error(`unexpected require: ${name}`)
  })
  const registrations = []
  const slotApi = {
    inject(owner, callback) {
      const effect = callback()
      return typeof effect === 'function' ? effect : () => {}
    },
    register(options, component) { registrations.push({ options, component }); return () => {} },
  }
  const localeApi = {
    register() { return () => {} },
    bind() { return (key) => key },
    subscribe() { return () => {} },
  }
  const ctx = {
    get(name) {
      if (name === 'locale') return localeApi
      if (name === 'slots') return slotApi
      if (name === 'layout') return { selectPanel() {} }
      if (name === 'uiWorkspace') return { pickDirectory: async () => null }
      return undefined
    },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    inject(names, callback) {
      const scope = { slots: slotApi, get: ctx.get, effect: ctx.effect }
      callback(scope)
      return () => {}
    },
  }
  plugin.apply(ctx)
  return { G: windowStub.__IDE_CODE__?.G, windowStub }
}

const { G } = loadClient(runtime.react)

/* ── 1. 模板语言定义形状 ─────────────────────────────────────────────── */
{
  const providers = new Map()
  const configs = new Map()
  const monaco = {
    languages: {
      getLanguages: () => [],
      register() {},
      setMonarchTokensProvider(id, definition) {
        if (definition === null || typeof definition !== 'object' || typeof definition.defaultToken !== 'string'
          || definition.tokenizer === null || typeof definition.tokenizer !== 'object' || !Array.isArray(definition.tokenizer.root)) {
          throw new TypeError(`invalid monarch definition for ${id}`)
        }
        providers.set(id, definition)
      },
      setLanguageConfiguration(id, configuration) { configs.set(id, configuration) },
    },
  }
  G.registerTemplateLanguages(monaco)
  const ids = ['ejs', 'erb', 'jinja', 'blade', 'haml', 'slim', 'vue', 'svelte', 'astro', 'toml']
  for (const id of ids) {
    const definition = providers.get(id)
    check(`模板语言 ${id} 的 Monarch provider 有 defaultToken/tokenizer 包装`,
      definition !== undefined && definition.defaultToken === '' && Array.isArray(definition.tokenizer?.root),
      definition === undefined ? '未注册' : JSON.stringify(Object.keys(definition)))
    check(`模板语言 ${id} 的语言配置已注册`, configs.has(id))
  }
  for (const [id, definition] of providers) {
    check(`已注册 Monarch provider ${id} 形状统一`, typeof definition.defaultToken === 'string' && Array.isArray(definition.tokenizer?.root))
  }
  for (const id of ['vue', 'svelte', 'astro']) {
    const tokenizer = providers.get(id).tokenizer
    for (const tag of ['script', 'style']) {
      const open = tokenizer.root.map(([re]) => re).find((re) => re instanceof RegExp && re.source.startsWith(`<${tag}`))
      const close = tokenizer[`embed_${tag}`].map(([re]) => re).find((re) => re instanceof RegExp && re.test(`</${tag.toUpperCase()}>`))
      check(`${id} 的 <${tag}> / </${tag}> 闭合匹配不区分大小写`,
        open?.test(`<${tag.toUpperCase()}>`) === true && close?.test(`</${tag.toUpperCase()}>`) === true,
        `open=${open?.source} close=${close?.source}`)
    }
  }

  // 失败不再静默：重置一次性标记，让 setMonarchTokensProvider 对一个语言抛错
  const warned = []
  const originalWarn = console.warn
  console.warn = (...args) => { warned.push(args.map(String).join(' ')) }
  try {
    G.__templateLanguagesRegistered = false
    const broken = {
      languages: {
        getLanguages: () => [],
        register() {},
        setMonarchTokensProvider(id) {
          if (id === 'vue') throw new Error('provider exploded')
        },
        setLanguageConfiguration() {},
      },
    }
    let threw = false
    const brokenProviders = []
    const originalSet = broken.languages.setMonarchTokensProvider
    broken.languages.setMonarchTokensProvider = (id, definition) => {
      brokenProviders.push(id)
      originalSet(id, definition)
    }
    try { G.registerTemplateLanguages(broken) } catch { threw = true }
    check('单个语言注册失败不中断其它语言', threw === false && brokenProviders.length === 10 && brokenProviders.includes('vue') && brokenProviders.includes('astro') && brokenProviders.includes('toml'), JSON.stringify(brokenProviders))
    check('注册失败时 console.warn 带语言 id 与错误', warned.some((line) => line.includes('vue') && line.includes('provider exploded')), JSON.stringify(warned))
  } finally {
    console.warn = originalWarn
  }
}

/* ── 2. 冲突解决状态机严格化 ──────────────────────────────────────────── */
{
  const resolve = (text) => ({
    ours: G.resolveConflictText(text, 'ours'),
    theirs: G.resolveConflictText(text, 'theirs'),
    both: G.resolveConflictText(text, 'both'),
  })
  const normal = 'header\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature\nfooter'
  const r1 = resolve(normal)
  check('冲突：正常 ours', r1.ours === 'header\nmine\nfooter', JSON.stringify(r1.ours))
  check('冲突：正常 theirs', r1.theirs === 'header\ntheirs\nfooter', JSON.stringify(r1.theirs))
  check('冲突：正常 both（ours 后接 theirs）', r1.both === 'header\nmine\ntheirs\nfooter', JSON.stringify(r1.both))

  const diff3 = 'top\n<<<<<<< HEAD\nmine\n||||||| merged common ancestors\nbase\n=======\ntheirs\n>>>>>>> other\nbottom'
  const r2 = resolve(diff3)
  check('冲突：diff3 ours 丢弃 base', r2.ours === 'top\nmine\nbottom', JSON.stringify(r2.ours))
  check('冲突：diff3 theirs 丢弃 base', r2.theirs === 'top\ntheirs\nbottom', JSON.stringify(r2.theirs))
  check('冲突：diff3 both 丢弃 base', r2.both === 'top\nmine\ntheirs\nbottom', JSON.stringify(r2.both))

  const illegal = [
    ['嵌套 <<<<<<<（ours 中）', '<<<<<<< HEAD\nmine\n<<<<<<< HEAD\nnested\n=======\ntheirs\n>>>>>>> x'],
    ['嵌套 <<<<<<<（theirs 中）', '<<<<<<< HEAD\nmine\n=======\ntheirs\n<<<<<<< HEAD\nagain\n=======\nt2\n>>>>>>> x'],
    ['缺分隔就 >>>>', '<<<<<<< HEAD\nmine\n>>>>>>> x'],
    ['ours 中直接 >>>>', '<<<<<<< HEAD\nmine\n>>>>>>> x\n'],
    ['重复 =======（theirs 中）', '<<<<<<< HEAD\nmine\n=======\ntheirs\n=======\nmore\n>>>>>>> x'],
    ['结尾停留在 ours', '<<<<<<< HEAD\nmine\n'],
    ['结尾停留在 theirs', '<<<<<<< HEAD\nmine\n=======\ntheirs\n'],
    ['结尾停留在 base', '<<<<<<< HEAD\nmine\n||||||| base\nbase\n'],
    ['||||||| 出现在 text（冲突后）', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n||||||| base\nbase'],
    ['||||||| 出现在 base（重复）', '<<<<<<< HEAD\na\n||||||| b1\nb\n||||||| b2\nc\n=======\nd\n>>>>>>> x'],
    ['||||||| 出现在 theirs', '<<<<<<< HEAD\na\n=======\nb\n||||||| base\nc\n>>>>>>> x'],
    ['>>>>>>> 出现在 ours', '<<<<<<< HEAD\na\n>>>>>>> x'],
    ['>>>>>>> 出现在 text（多余结束）', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n>>>>>>> y'],
    /* 「======= 出现在 text」不再算非法：普通文本里恰好 7 个 = 的行是 setext 标题/分隔线，
       判坏会让这类文件（含 README）整次合并永久失败；块内重复分隔（theirs 中）仍在非法表里。 */
    ['只有 <<<<<<< 无其他标记', '<<<<<<< HEAD\nmine'],
    ['无冲突标记', 'plain text\nno markers'],
  ]
  for (const [label, text] of illegal) {
    const result = resolve(text)
    check(`冲突非法：${label} → null`, result.ours === null && result.theirs === null && result.both === null, JSON.stringify(result))
  }

  /* 块外（块前/块后）的 7 个 = 行按正文保留，否则 setext 标题页无法在应用内合并 */
  const withSetext = 'title\n=======\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> x\n=======\nnext'
  const setext = resolve(withSetext)
  check('冲突：块外 ======= 行按正文保留', setext.ours === 'title\n=======\nmine\n=======\nnext', JSON.stringify(setext.ours))
  check('冲突：块外 ======= 行在 both 中同样保留', setext.both === 'title\n=======\nmine\ntheirs\n=======\nnext', JSON.stringify(setext.both))

  // ours 中标 ||||||| 后允许再来 =======（diff3 合法路径）
  const baseThenSep = '<<<<<<< HEAD\nmine\n||||||| base\nbase\n=======\ntheirs\n>>>>>>> x'
  check('冲突：diff3 正常路径仍通过', resolve(baseThenSep).both === 'mine\ntheirs')
}

/* ── 3. Markdown 预览 MAILTO/Mailto 不被当成项目文件 ───────────────────── */
{
  const internals = G.EditorPane?.internals ?? {}
  check('EditorPane.internals 存在', Object.keys(internals).length > 0)
  const resolveLink = G.markdown?.resolvePreviewLink
  const base = 'docs/readme.md'
  check('markdown.resolvePreviewLink 存在', typeof resolveLink === 'function')
  if (typeof resolveLink === 'function') {
    check('resolvePreviewLink 放行 MAILTO:', resolveLink(base, 'MAILTO:user@example.com') === 'MAILTO:user@example.com', String(resolveLink(base, 'MAILTO:user@example.com')))
    check('resolvePreviewLink 放行 Mailto:', resolveLink(base, 'Mailto:user@example.com') === 'Mailto:user@example.com', String(resolveLink(base, 'Mailto:user@example.com')))
    check('resolvePreviewLink 解析相对链接', resolveLink(base, './guide.md') === 'docs/guide.md', String(resolveLink(base, './guide.md')))
  }

  const tab = { path: 'docs/readme.md', language: 'markdown', content: '# hi\n[mail](MAILTO:user@example.com)\n[rel](./guide.md)' }
  const props = { tabs: [tab], activePath: tab.path, root: '/repo', theme: 'dark' }
  const render = () => {
    runtime.beginRender()
    return G.EditorPane(props)
  }
  const find = (node, predicate, out = []) => {
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (typeof node === 'string' || typeof node === 'number') return out
    if (Array.isArray(node)) { for (const item of node) find(item, predicate, out); return out }
    if (typeof node === 'object' && 'type' in node) {
      if (predicate(node)) out.push(node)
      const children = node.children ?? []
      for (const item of children) find(item, predicate, out)
      if (node.props?.children !== undefined) find(node.props.children, predicate, out)
    }
    return out
  }
  runtime.reset()
  let tree = render()
  const toggle = find(tree, (node) => node.props?.className === 'ide-markdown-toggle')[0]
  check('Markdown 标签渲染预览开关', toggle !== undefined && typeof toggle.props.onClick === 'function')
  if (toggle !== undefined && typeof toggle.props.onClick === 'function') {
    toggle.props.onClick()
    tree = render()
    const body = find(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('ide-markdown-body'))[0]
    check('预览正文渲染并带点击处理器', body !== undefined && typeof body.props.onClick === 'function', body === undefined ? '未找到' : String(body.props.className))
    if (body !== undefined && typeof body.props.onClick === 'function') {
      const emitted = []
      const off = G.bus.on('editor:open-at', (payload) => emitted.push(payload))
      const clickHref = (href) => {
        emitted.length = 0
        const anchor = { getAttribute: (name) => (name === 'href' ? href : null) }
        let defaultPrevented = false
        body.props.onClick({ target: { closest: (selector) => (selector === 'a' ? anchor : null) }, preventDefault() { defaultPrevented = true } })
        return { emitted: emitted.slice(), defaultPrevented }
      }
      try {
        const mailtoUpper = clickHref('MAILTO:user@example.com')
        check('点击 MAILTO: 链接不打开项目文件', mailtoUpper.emitted.length === 0 && mailtoUpper.defaultPrevented === false, JSON.stringify(mailtoUpper))
        const mailtoMixed = clickHref('Mailto:user@example.com')
        check('点击 Mailto: 链接不打开项目文件', mailtoMixed.emitted.length === 0 && mailtoMixed.defaultPrevented === false, JSON.stringify(mailtoMixed))
        const relative = clickHref('./guide.md')
        check('点击站内相对链接仍打开项目文件', relative.emitted.length === 1 && relative.emitted[0]?.path === 'docs/guide.md' && relative.defaultPrevented === true, JSON.stringify(relative))
      } finally {
        if (typeof off === 'function') off()
      }
    }
  }
}

/* ── 4. TS 预加载 model 过期后复用时以最新磁盘内容为准 ─────────────────── */
{
  const internals = G.EditorPane?.internals ?? {}
  const openTabModel = internals.openTabModel
  check('internals.openTabModel 暴露', typeof openTabModel === 'function')
  if (typeof openTabModel === 'function') {
    const registry = new Map()
    const languageCalls = []
    const makeModel = (value, language, uri) => {
      const model = {
        value,
        language,
        disposed: false,
        getValue() { return this.value },
        setValue(next) { this.value = String(next) },
        getLanguageId() { return this.language },
        isDisposed() { return this.disposed },
        getFullModelRange() { return { start: 1, end: 1 } },
      }
      model.uri = uri
      return model
    }
    const monaco = {
      Uri: {
        file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }),
        parse: (value) => ({ fsPath: String(value).replace(/^file:\/\//, ''), toString: () => String(value) }),
      },
      languages: {
        getLanguages: () => [{ id: 'typescript' }, { id: 'javascript' }, { id: 'markdown' }],
      },
      editor: {
        getModel: (uri) => registry.get(String(uri.fsPath)) ?? null,
        createModel(value, language, uri) {
          const model = makeModel(String(value), language, uri)
          registry.set(String(uri.fsPath), model)
          return model
        },
        setModelLanguage(model, language) {
          languageCalls.push([model, language])
          model.language = language
        },
      },
    }
    const root = '/repo'
    const preloaded = makeModel('export const dep = 1 // 旧预加载', 'typescript', monaco.Uri.file(`${root}/src/dep.ts`))
    registry.set(`${root}/src/dep.ts`, preloaded)
    const models = new Map()
    const lastProp = new Map()
    const fresh = 'export const dep = 2 // 磁盘更新'
    const model = openTabModel(monaco, root, { path: 'src/dep.ts', language: 'typescript' }, fresh, models, lastProp)
    check('预加载过期 model 复用后内容为最新磁盘内容', model.getValue() === fresh, model.getValue())
    check('复用后的 model 与 lastPropContent 一致', lastProp.get('src/dep.ts') === model.getValue() && lastProp.get('src/dep.ts') === fresh, JSON.stringify(lastProp.get('src/dep.ts')))
    check('打开后的 model 登记到打开的 model 表', models.get('src/dep.ts') === model)
    check('registry 中该路径的 model 即打开的 model', registry.get(`${root}/src/dep.ts`) === model)

    // 语言不一致时同步更新
    const lastProp2 = new Map()
    const models2 = new Map()
    const model2 = openTabModel(monaco, root, { path: 'src/dep.ts', language: 'javascript' }, fresh, models2, lastProp2)
    check('复用 model 语言不一致时更新为标签语言', model2.getLanguageId() === 'javascript' && languageCalls.some(([m, lang]) => m === model2 && lang === 'javascript'), model2.getLanguageId())
    check('语言更新后 lastPropContent 仍与 model 一致', lastProp2.get('src/dep.ts') === model2.getValue())

    // 全新文件仍走创建路径
    const lastProp3 = new Map()
    const models3 = new Map()
    const created = openTabModel(monaco, root, { path: 'src/new.ts', language: 'typescript' }, 'export const fresh = true', models3, lastProp3)
    check('无预加载 model 时创建新 model 并登记', created.getValue() === 'export const fresh = true' && models3.get('src/new.ts') === created && lastProp3.get('src/new.ts') === created.getValue())

    // 预加载 model 已被释放时不能复用
    preloaded.disposed = true
    registry.delete(`${root}/src/dep.ts`)
    const rebuilt = openTabModel(monaco, root, { path: 'src/dep.ts', language: 'typescript' }, 'rebuilt', new Map(), new Map())
    check('已释放的预加载 model 不复用而重建', rebuilt !== preloaded && rebuilt.getValue() === 'rebuilt' && rebuilt.isDisposed() === false)
  }
}

/* ── 5. F2 重命名改到非活动已打开 model 也要标脏登记 ───────────────────── */
{
  const internals = G.EditorPane?.internals ?? {}
  const applyRename = internals.applyRenameEditsToModel
  check('internals.applyRenameEditsToModel 暴露', typeof applyRename === 'function')
  if (typeof applyRename === 'function') {
    const makeModel = (text) => {
      const state = { text, edits: 0 }
      return {
        state,
        getValue() { return state.text },
        getFullModelRange() { return { start: 1, end: 1 } },
        pushEditOperations(selections, edits) {
          state.edits += 1
          state.text = edits[0].text
          return null
        },
        isDisposed() { return false },
      }
    }
    const inactive = makeModel('import {foo} from "./foo"\nfoo()')
    const renamed = 'import {bar} from "./bar"\nbar()'
    const lastProp = new Map()
    const lazy = []
    const changed = []
    applyRename(
      { path: 'src/other.ts', openModel: inactive, applied: { content: renamed, count: 2 } },
      {
        activeModel: null,
        lastPropContent: lastProp,
        onLazyChange: (path, read) => {
          lazy.push({ path, read })
          lastProp.set(path, read())
        },
        onChange: (path, content) => changed.push([path, content]),
      },
    )
    check('非活动已打开 model 应用改名编辑', inactive.state.text === renamed && inactive.state.edits === 1, inactive.state.text)
    check('非活动 model 改名后通过 onLazyChange 登记脏缓冲', lazy.length === 1 && lazy[0].path === 'src/other.ts' && lazy[0].read() === renamed, JSON.stringify(lazy.map((x) => x.path)))
    check('登记读取器返回 model 实际内容且 lastPropContent 同步', lastProp.get('src/other.ts') === renamed)
    check('有 onLazyChange 时不走 onChange 兜底', changed.length === 0)

    // 当前活动 model 不额外登记：由编辑器自身的 onDidChangeModelContent 负责，避免重复通知
    const active = makeModel('const foo = 1\nfoo()')
    const lazyActive = []
    const changedActive = []
    applyRename(
      { path: 'src/active.ts', openModel: active, applied: { content: 'const bar = 1\nbar()', count: 2 } },
      {
        activeModel: active,
        lastPropContent: new Map(),
        onLazyChange: (path, read) => lazyActive.push({ path, read }),
        onChange: (path, content) => changedActive.push([path, content]),
      },
    )
    check('活动 model 仍应用改名但不重复登记', active.state.text === 'const bar = 1\nbar()' && lazyActive.length === 0 && changedActive.length === 0, JSON.stringify({ lazyActive: lazyActive.length, changedActive: changedActive.length }))

    // 没有 onLazyChange 的旧调用方退回 onChange
    const legacy = makeModel('old')
    const legacyChanges = []
    applyRename(
      { path: 'src/legacy.ts', openModel: legacy, applied: { content: 'new', count: 1 } },
      { activeModel: null, lastPropContent: new Map(), onChange: (path, content) => legacyChanges.push([path, content]) },
    )
    check('缺少 onLazyChange 时回退 onChange 通知', legacy.state.text === 'new' && legacyChanges.length === 1 && legacyChanges[0][0] === 'src/legacy.ts' && legacyChanges[0][1] === 'new', JSON.stringify(legacyChanges))

    // 没有打开的 model（仅磁盘改动）不触发任何通知
    let called = 0
    applyRename(
      { path: 'src/disk-only.ts', openModel: null, applied: { content: 'disk', count: 1 } },
      { activeModel: null, lastPropContent: new Map(), onLazyChange: () => { called += 1 }, onChange: () => { called += 1 } },
    )
    check('仅磁盘改动的计划项不误报缓冲变更', called === 0)
  }
}

/* ── 6. embedded.tagComplete 异步返回后必须复核 model 未过期 ──────────────── */
{
  const editorSource = readFileSync(new URL('../src/client/20-editor.js', import.meta.url), 'utf8')
  const slice = (from, to) => {
    const start = editorSource.indexOf(from)
    const end = editorSource.indexOf(to, start)
    if (start < 0 || end < 0) throw new Error(`源码切片失败: ${from}`)
    return editorSource.slice(start, end)
  }
  const projectPathCode = slice('function ideProjectRoot() {', '/** 这些声明类型算「定义级」')
  const stillActiveCode = slice('function ideModelStillActive(model, editor, version) {', '/**\n * TS 依赖预加载刷新已有 model')
  const tagInfraCode = slice('function ideRegisterHtmlTagInfrastructure(monaco) {', '/* ── model / URI ──')
  const providers = new Map()
  const monaco = {
    languages: {
      registerLinkedEditingRangeProvider(language, provider) { providers.set(`linked:${language}`, provider); return { dispose() {} } },
      registerOnTypeFormattingEditProvider(language, provider) { providers.set(`type:${language}`, provider); return { dispose() {} } },
    },
    Range: class Range { constructor(startLineNumber, startColumn, endLineNumber, endColumn) { Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn }) } },
  }
  const Gstub = {
    projectRoot: '/tmp/ide-proj',
    isWindowsPlatform: () => false,
    __ideEditorController: null,
    api: async () => null,
  }
  new Function('G', 'IDE_EMBEDDED_LANGUAGES', 'IDE_EMBEDDED_LANGUAGE_SET', 'ideResetProviders', 'monaco',
    `${projectPathCode}\n${stillActiveCode}\n${tagInfraCode}\nideRegisterHtmlTagInfrastructure(monaco)`)(
    Gstub, ['html'], ['html'], () => ({ add() {} }), monaco,
  )
  const provider = providers.get('type:html')
  check('embedded.tagComplete on-type provider 已注册', typeof provider?.provideOnTypeFormattingEdits === 'function')
  if (typeof provider?.provideOnTypeFormattingEdits === 'function') {
    const makeModel = (text = '<div>', version = 7) => ({
      state: { text, version, disposed: false },
      uri: { fsPath: '/tmp/ide-proj/index.html' },
      getValue() { return this.state.text },
      getVersionId() { return this.state.version },
      getOffsetAt() { return 5 },
      isDisposed() { return this.state.disposed },
    })
    const position = { lineNumber: 1, column: 5 }
    let resolveApi = null
    Gstub.api = () => new Promise((resolve) => { resolveApi = () => resolve({ text: '</div>' }) })
    const runScenario = async (name, mutate) => {
      const model = makeModel()
      const pending = provider.provideOnTypeFormattingEdits(model, position)
      if (typeof mutate === 'function') mutate(model)
      resolveApi()
      const edits = await pending
      check(name, Array.isArray(edits) && edits.length === 0, JSON.stringify(edits))
    }

    const normalModel = makeModel()
    const normalPending = provider.provideOnTypeFormattingEdits(normalModel, position)
    resolveApi()
    const normalEdits = await normalPending
    check('正常 embedded.tagComplete 仍返回补全编辑', normalEdits.length === 1 && normalEdits[0].text === '</div>' && normalEdits[0].range.startColumn === 5, JSON.stringify(normalEdits))
    await runScenario('embedded.tagComplete version 变化后丢弃过期编辑', (model) => { model.state.version += 1 })
    await runScenario('embedded.tagComplete 内容变化后丢弃过期编辑', (model) => { model.state.text = '<div>typed' })
    await runScenario('embedded.tagComplete model 释放后丢弃过期编辑', (model) => { model.state.disposed = true })
    await runScenario('embedded.tagComplete 切换到其它 model 后丢弃过期编辑', () => {
      Gstub.__ideEditorController = { scope: 'file', getModel: () => makeModel('other') }
    })
    Gstub.__ideEditorController = null
  }
}

/* ── 7. 关闭脏标签的保存路径与 5 项缺陷守卫 ─────────────────────────── */
{
  /* 7.1 模态 secondary 按钮：存在才渲染，点击走自己的处理器，pending 时禁用 */
  const collectButtons = (node, out = []) => {
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (typeof node === 'string' || typeof node === 'number' || Array.isArray(node)) {
      if (Array.isArray(node)) for (const item of node) collectButtons(item, out)
      return out
    }
    if (typeof node === 'object' && 'type' in node) {
      if (node.type === G.Button) out.push(node)
      collectButtons(node.children, out)
      if (node.props?.children !== undefined) collectButtons(node.props.children, out)
    }
    return out
  }
  const textOf = (element) => (Array.isArray(element.children) ? element.children : [element.children])
    .filter((item) => typeof item === 'string').join('')
  const openCloseModal = (extra = {}) => {
    runtime.beginRender()
    return G.Modal({
      title: '关闭',
      description: 'src/a.js',
      submitLabel: '保存并关闭',
      onCancel() {},
      onSubmit() {},
      ...extra,
    })
  }
  let secondaryClicks = 0
  const withSecondary = openCloseModal({ secondary: { label: '不保存关闭', onClick: () => { secondaryClicks += 1 } } })
  const buttons = collectButtons(withSecondary)
  const secondaryButton = buttons.find((button) => textOf(button) === '不保存关闭')
  const saveButton = buttons.find((button) => textOf(button) === '保存并关闭')
  check('closeTab 模态渲染“不保存关闭”与“保存并关闭”两个按钮',
    buttons.length === 3 && secondaryButton !== undefined && saveButton !== undefined)
  check('“不保存关闭”点击调用自己的 onClick',
    typeof secondaryButton?.props?.onClick === 'function' && (secondaryButton.props.onClick(), secondaryClicks === 1))
  const pendingButtons = collectButtons(openCloseModal({ pending: true, secondary: { label: '不保存关闭', onClick: () => { secondaryClicks += 1 } } }))
  const pendingSecondary = pendingButtons.find((button) => textOf(button) === '不保存关闭')
  check('pending 时“不保存关闭”按钮禁用', pendingSecondary?.props?.disabled === true)
  const noSecondary = collectButtons(openCloseModal())
  check('没有 secondary 时不多渲染按钮', noSecondary.length === 2, String(noSecondary.length))

  /* 7.2 源码守卫（防回归；这些是结构断言，不等于行为覆盖） */
  const appSource = readFileSync(new URL('../src/client/89-app-helpers.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/client/90-app.js', import.meta.url), 'utf8')
  const coreSource = readFileSync(new URL('../src/client/00-core.js', import.meta.url), 'utf8')
  const i18nSource = readFileSync(new URL('../src/client/05-i18n.js', import.meta.url), 'utf8')
  const normalize = (text) => text.replace(/\s+/g, ' ')
  const sliceSource = (source, from, to) => {
    const start = source.indexOf(from)
    const end = source.indexOf(to, start)
    if (start < 0 || end < 0) throw new Error(`源码切片失败: ${from} → ${to}`)
    return source.slice(start, end)
  }
  const openFileCode = sliceSource(appSource, 'const openFile = useCallback(async (rawPath, options) => {', 'const pinTab = useCallback')
  check('openFile 识别非 merge diff 标签并先清掉再打开',
    openFileCode.includes('isSamePathDiff') && openFileCode.includes("tab.diff?.merge !== true")
    && openFileCode.includes('if (saved === false) return false') && openFileCode.includes('dropEditorBuffer(diffTab.path)'))
  check('openFile 判重时排除同 path 的 diff 标签',
    openFileCode.includes('!isSamePathDiff(tab, path)'))
  const openDiffCode = sliceSource(appSource, 'const openDiffForChange = useCallback', 'const stageDiffHunk = useCallback')
  check('openDiffForChange 不把普通文件标签原位改写成 diff',
    openDiffCode.includes("current[index].kind !== 'diff'") && openDiffCode.includes('dropEditorBuffer(wsPath)'))
  const reloadCode = sliceSource(appSource, 'const reloadTabFromDisk = useCallback', 'reloadTabFromDiskRef.current = reloadTabFromDisk')
  check('reloadTabFromDisk 对 buffer 内容等于已保存内容的外部变更放行',
    reloadCode.includes('readEditorBuffer(path, latest.content) !== latest.savedContent')
    && reloadCode.includes('[project, patchTab, cancelDraftTimer, removeDraft, readEditorBuffer]'))
  const stageCode = sliceSource(appSource, 'const stageDiffHunk = useCallback', 'const discardDiffHunk = useCallback')
  check('stageDiffHunk 保存失败即中止，与 discard 对齐',
    normalize(stageCode).includes('const saved = await saveFileRef.current?.(path) if (saved === false) return')
    && normalize(stageCode).includes('} catch { return }'))
  const compareCode = sliceSource(appSource, 'const saveCompareTabDirect = useCallback', 'const saveCompareTab = useCallback')
  check('saveCompareTab 成功返回 true、中止/失败返回 false',
    compareCode.includes('return true') && compareCode.includes('return false')
    && compareCode.split('return false').length - 1 >= 3)
  check('关闭脏标签提交前先保存，失败抛出并保留标签',
    normalize(appSource).includes('if ((await saveTabForClose(modal.path)) !== true) throw new Error(t(\'editor.saveFailed\'))')
    && !/discardTabDraft/.test(appSource))
  check('关闭脏标签时不再无条件删除草稿',
    appSource.includes('void backupDraftNowRef.current?.(path)'))
  check('G.Modal 支持可选的 secondary 按钮', coreSource.includes('props.secondary !== undefined && props.secondary !== null')
    && coreSource.includes('onClick: () => props.secondary.onClick()'))
  check('关闭标签相关文案 zh/en 成对',
    i18nSource.includes("'editor.saveAndClose': '保存并关闭'") && i18nSource.includes("'editor.saveAndClose': 'Save and close'")
    && i18nSource.includes("'editor.closeWithoutSave': '不保存关闭'") && i18nSource.includes("'editor.closeWithoutSave': 'Close without saving'")
    && i18nSource.includes("'editor.saveFailed': '保存失败，标签未关闭'") && i18nSource.includes("'editor.saveFailed': 'Save failed; the tab stays open'"))
}

console.log(`\nclient-editor-audit: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
