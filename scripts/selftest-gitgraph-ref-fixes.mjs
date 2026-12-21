#!/usr/bin/env node
// 客户端回归：GitGraphView 切仓/切 all 立即清旧提交并隔离旧响应；引用跳转按 root 精确匹配 Monaco model。
import fs from 'node:fs';
import vm from 'node:vm';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const graphSrc = fs.readFileSync(join(ROOT, 'src/client/46-gitgraph.js'), 'utf8');
const dragSrc = fs.readFileSync(join(ROOT, 'src/client/58b-drag-ref.js'), 'utf8');

const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: !!condition });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${!condition && detail !== undefined ? ` :: ${detail}` : ''}`);
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

/* ── 迷你 React（同 scripts/test-client-races.mjs 的驱动方式） ───────────── */
function createMiniReact() {
  let hooks = [];
  let cleanups = [];
  let pendingEffects = [];
  let dirty = false;
  let idx = 0;
  let component = null;
  let currentProps = null;
  let vnode = null;
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const useState = (init) => {
    const i = idx++;
    if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init };
    const cell = hooks[i];
    return [cell.value, (next) => {
      const value = typeof next === 'function' ? next(cell.value) : next;
      if (!Object.is(cell.value, value)) { cell.value = value; dirty = true; }
    }];
  };
  const useRef = (init) => {
    const i = idx++;
    if (!(i in hooks)) hooks[i] = { current: init };
    return hooks[i];
  };
  const useMemo = (fn, deps) => {
    const i = idx++;
    const prev = hooks[i];
    if (prev !== undefined && same(prev.deps, deps)) return prev.value;
    const value = fn();
    hooks[i] = { value, deps };
    return value;
  };
  const useCallback = (fn, deps) => useMemo(() => fn, deps);
  const useEffect = (fn, deps) => {
    const i = idx++;
    const prev = hooks[i];
    if (prev === undefined || !same(prev.deps, deps)) {
      pendingEffects.push({ i, fn, old: prev });
      hooks[i] = { deps };
    }
  };
  const flushRender = () => {
    for (let round = 0; round < 50; round += 1) {
      idx = 0;
      pendingEffects = [];
      dirty = false;
      vnode = component(currentProps);
      for (const effect of pendingEffects) {
        if (effect.old !== undefined && typeof cleanups[effect.i] === 'function') cleanups[effect.i]();
        const cleanup = effect.fn();
        cleanups[effect.i] = typeof cleanup === 'function' ? cleanup : undefined;
      }
      if (!dirty) break;
    }
  };
  return {
    h(type, props, ...children) {
      const flat = [];
      const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x !== null && x !== undefined && x !== false) flat.push(x); };
      walk(children);
      return { type, props: props ?? {}, children: flat };
    },
    React: { Fragment: Symbol('Fragment'), useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect: useEffect },
    mount(fn, props) {
      component = fn; currentProps = props; hooks = []; cleanups = []; flushRender(); return vnode;
    },
    update(props) { currentProps = props; flushRender(); return vnode; },
    flush: flushRender,
    greedyEffectRun(fn, props) {
      /* 仅渲染不执行 effect，用于验证 render 阶段同步隐藏旧 scope 数据 */
      idx = 0; cleanups = []; hooks = []; component = fn; currentProps = props;
      return component(props);
    },
  };
}

function allNodes(root, out = []) {
  if (root === null || root === undefined || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children ?? []) allNodes(child, out);
  return out;
}
function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join('');
}
function find(root, pred) { return allNodes(root).find(pred); }
function findAll(root, pred) { return allNodes(root).filter(pred); }

function mountGraph() {
  const h = createMiniReact();
  const calls = [];
  const pending = [];
  const G = {
    useT: () => (key) => key,
    api: (method, params, marker) => {
      calls.push({ method, params });
      return new Promise((resolve, reject) => pending.push({ method, params, resolve, reject }));
    },
    errorText: (error) => String(error?.message ?? error),
    Icon: 'Icon', IconButton: 'IconButton', Spinner: 'Spinner', Button: 'Button', Empty: 'Empty',
  };
  const ctx = vm.createContext({
    G, h: h.h, React: h.React, ...h.React, console,
    window: { setTimeout: () => 0, clearTimeout: () => {} },
    navigator: {},
  });
  vm.runInContext(`${graphSrc}\n;globalThis.__component = G.GitGraphView;`, ctx);
  const component = ctx.__component;
  return {
    h, G, calls, pending, component,
    mount: (props) => h.mount(component, props),
    update: (props) => h.update(props),
  };
}

const graphRows = (tree) => findAll(tree, (n) => typeof n.type === 'function' && n.type.name === 'ideGraphRow');
const rowHashes = (tree) => graphRows(tree).map((n) => n.props.row.commit.hash);
const commitA = { hash: 'hashA', short: 'hashA', parents: [], subject: 'commit A', author: 'Ann', when: 'yesterday', refs: [] };
const commitA2 = { hash: 'hashA2', short: 'hashA2', parents: ['hashA'], subject: 'commit A2', author: 'Ann', when: 'today', refs: [] };
const commitB = { hash: 'hashB', short: 'hashB', parents: [], subject: 'commit B', author: 'Bob', when: 'now', refs: [] };
const commitB2 = { hash: 'hashB2', short: 'hashB2', parents: ['hashB'], subject: 'commit B2', author: 'Bob', when: 'later', refs: [] };

/* ── 1. GitGraphView：切 repo 立刻隐藏旧提交，旧响应晚到不覆盖新 scope ── */
{
  const env = mountGraph();
  let props = { root: '/proj', repo: 'repoA', refreshToken: 0 };
  let tree = env.mount(props);
  check('graph initial loading hides rows', rowHashes(tree).length === 0 && env.calls.length === 1 && env.calls[0].params.repo === 'repoA');
  env.pending[0].resolve({ commits: [commitA], branch: 'main' });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('graph repoA commits render', JSON.stringify(rowHashes(tree)) === JSON.stringify(['hashA']), JSON.stringify(rowHashes(tree)));

  /* 选中 A 提交，产生 commitFiles 请求 */
  const rowA = graphRows(tree)[0];
  rowA.props.onSelect(rowA.props.row.commit);
  env.h.flush();
  const filesReqA = env.pending.find((p) => p.method === 'git.commitFiles');
  check('graph select A requests commitFiles', filesReqA !== undefined && filesReqA.params.repo === 'repoA' && filesReqA.params.hash === 'hashA');
  if (filesReqA) filesReqA.resolve({ files: [{ status: 'M', path: 'a.js' }] });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('graph commit files rendered for A', textOf(tree).includes('a.js'));

  /* 切到 repoB，B 请求尚未返回 */
  props = { root: '/proj', repo: 'repoB', refreshToken: 0 };
  tree = env.h.update(props);
  check('graph switch repo hides old commit rows while B loading', rowHashes(tree).length === 0 && !textOf(tree).includes('commit A') && !textOf(tree).includes('hashA'), textOf(tree));
  check('graph switch repo shows loading spinner', find(tree, (n) => n.props?.className === 'ide-graph-loading') !== undefined);
  check('graph switch repo clears old selected aside/files', !textOf(tree).includes('a.js') && !textOf(tree).includes('commit A'));
  check('graph switch repo requests B', env.pending.some((p) => p.method === 'git.graph' && p.params.repo === 'repoB'));
  check('graph switch repo never requests old commitFiles under B', !env.calls.some((c) => c.method === 'git.commitFiles' && c.params.repo === 'repoB'), JSON.stringify(env.calls));
  const reqB = env.pending.find((p) => p.method === 'git.graph' && p.params.repo === 'repoB');
  reqB.resolve({ commits: [commitB], branch: 'dev', error: '' });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('graph repoB commits render', JSON.stringify(rowHashes(tree)) === JSON.stringify(['hashB']) && textOf(tree).includes('dev'), textOf(tree));

  /* 同 scope 手动 refresh：保留旧图 refeshing，新响应回来后替换 */
  props = { root: '/proj', repo: 'repoB', refreshToken: 1 };
  tree = env.h.update(props);
  check('graph same-scope refresh keeps old graph while pending', JSON.stringify(rowHashes(tree)) === JSON.stringify(['hashB']), JSON.stringify(rowHashes(tree)));
  const reqRefresh = env.pending.filter((p) => p.method === 'git.graph').at(-1);
  reqRefresh.resolve({ commits: [commitB2], branch: 'dev', error: '' });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('graph same-scope refresh adopts new commits', JSON.stringify(rowHashes(tree)) === JSON.stringify(['hashB2']), JSON.stringify(rowHashes(tree)));
}

/* ── 2. GitGraphView：旧 A 请求晚到不覆盖 B ─────────────────────────── */
{
  const env = mountGraph();
  let props = { root: '/projA', repo: undefined, refreshToken: 0 };
  env.mount(props);
  const reqA = env.pending[0];
  props = { root: '/projB', repo: undefined, refreshToken: 0 };
  env.update(props);
  const reqB = env.pending.find((p) => p.method === 'git.graph' && p.params.root === '/projB');
  check('graph root switch sends request for new root', reqB !== undefined);
  reqB.resolve({ commits: [commitB], branch: 'b-branch', error: '' });
  await tick(); env.h.flush();
  let tree = env.h.update(props);
  reqA.resolve({ commits: [commitA], branch: 'a-branch', error: '' });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('graph late old-root response cannot overwrite new root', JSON.stringify(rowHashes(tree)) === JSON.stringify(['hashB']) && textOf(tree).includes('b-branch') && !textOf(tree).includes('a-branch') && !textOf(tree).includes('commit A'), textOf(tree));
}

/* ── 3. GitGraphView：切 showAll 也按 scope 清旧列表 ─────────────────── */
{
  const env = mountGraph();
  let props = { root: '/proj', repo: 'repoA', refreshToken: 0 };
  let tree = env.mount(props);
  env.pending[0].resolve({ commits: [commitA], branch: 'main' });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  const toggle = find(tree, (n) => n.type === 'Button' && n.props.title === 'graph.toggleAll');
  check('graph toggle-all button present', toggle !== undefined);
  toggle.props.onClick();
  tree = env.h.update(props);
  check('graph toggle showAll clears old commits and shows loading', rowHashes(tree).length === 0 && find(tree, (n) => n.props?.className === 'ide-graph-loading') !== undefined);
  const last = env.pending.filter((p) => p.method === 'git.graph').at(-1);
  check('graph toggle showAll requests all=false', last.params.all === false, JSON.stringify(last.params));
  last.resolve({ commits: [commitA2], branch: 'main' });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('graph showAll result renders', JSON.stringify(rowHashes(tree)) === JSON.stringify(['hashA2']), JSON.stringify(rowHashes(tree)));
}

/* ══════════════════════════════════════════════════════════════════════
 * 58b-drag-ref：modelFor/selectRange 按 root 精确匹配 + disposed 跳过
 * ══════════════════════════════════════════════════════════════════════ */
function createDragEnv(options = {}) {
  const listeners = new Map();
  const timeouts = [];
  const events = [];
  const document = {
    body: {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    execCommand() { return false; },
  };
  class ElementMock {
    constructor(attrs = {}, text = '') { this.attrs = attrs; this.textContent = text; this.childElementCount = 0; }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    closest(selector) {
      if (selector === '[title^="@"]') return typeof this.attrs.title === 'string' && this.attrs.title.startsWith('@') ? this : null;
      if (selector.includes('data-lexical-decorator')) return this.attrs.decorator === true ? this : null;
      if (selector === '[data-conversation-region="composer"]') return this.attrs.decorator === true ? {} : null;
      if (selector === '[data-conversation-content]') return null;
      if (selector === '[data-edrv-path]') return null;
      if (selector === '[data-ide-explorer]') return null;
      if (selector === '.monaco-editor') return null;
      return null;
    }
    querySelectorAll() { return []; }
  }
  class MutationObserverMock {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }
  const storage = new Map(Object.entries(options.storage ?? {}));
  const localStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); },
  };
  const editorState = new Map();
  const makeModel = (uriPath, disposed = false) => {
    const model = {
      uri: { path: uriPath },
      isDisposed() { return disposed; },
      getLineCount: () => 200,
      getLineMaxColumn: () => 80,
    };
    return model;
  };
  const makeEditor = (model, name = '') => {
    const editor = {
      name,
      model,
      selections: [],
      getModel() { return this.model; },
      setSelection(range) { this.selections.push(range); },
      revealRangeInCenter() {},
      focus() {},
      hasTextFocus() { return false; },
    };
    return editor;
  };
  class RangeMock {
    constructor(startLine, startColumn, endLine, endColumn) {
      this.startLine = startLine;
      this.startColumn = startColumn;
      this.endLine = endLine;
      this.endColumn = endColumn;
    }
  }
  const monaco = {
    Range: RangeMock,
    editor: {
      getModels: () => options.models ?? [],
      getEditors: () => options.editors ?? [],
    },
  };
  const G = {
    projectRoot: options.projectRoot ?? '/rootA',
    isWindowsPlatform: () => options.windows === true,
    bus: { emit: (name, payload) => events.push({ name, payload }) },
    refToast() {},
    t: (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key),
    mentionOfPath: (p) => `@${p}`,
    errorText: (e) => String(e?.message ?? e),
  };
  const window = {
    monaco,
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout() {},
  };
  const ctx = vm.createContext({
    G, window, document, Element: ElementMock, MutationObserver: MutationObserverMock,
    localStorage, navigator: {}, console, Date,
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout() {},
    getComputedStyle: () => ({ display: 'block' }),
  });
  vm.runInContext(dragSrc, ctx);
  const dispose = G.installIdeRefBridge({
    get(name) {
      if (name === 'sessions') return { scope: () => ({}) };
      if (name === 'conversation') return { input: { for: () => undefined } };
      return undefined;
    },
  });
  return {
    G, listeners, timeouts, events, makeModel, makeEditor, ElementMock,
    makeTitleChip: (title, text = title) => new ElementMock({ title }, text),
    makeDecoratorChip: (attrs, text = '') => new ElementMock({ ...attrs, decorator: true }, text),
    click(target) {
      const handler = listeners.get('click');
      if (typeof handler !== 'function') throw new Error('click handler not installed');
      handler({ target, preventDefault() {}, stopPropagation() {} });
    },
    dispose,
  };
}

/* ── 4. 跨 root 同名路径必须命中 projectRoot 的 B 模型 ─────────────────── */
{
  const env = createDragEnv({
    projectRoot: '/rootB',
    models: [],
    editors: [],
  });
  const mA = env.makeModel('/rootA/src/a.js');
  const mB = env.makeModel('/rootB/src/a.js');
  const eA = env.makeEditor(mA, 'A');
  const eB = env.makeEditor(mB, 'B');
  env.models = [mA, mB];
  env.editors = [eA, eB];
  // 直接替换闭包内的 monaco 数组
  const monaco = env.G.__monaco ?? null;
  const win = env.window?.monaco;
  // createDragEnv 返回的 monaco 未暴露，改为通过 options 引用
  env.dispose();
}
{
  const models = [];
  const editors = [];
  const env = createDragEnv({ projectRoot: '/rootB', models, editors });
  const mA = env.makeModel('/rootA/src/a.js');
  const mB = env.makeModel('/rootB/src/a.js');
  const eA = env.makeEditor(mA, 'A');
  const eB = env.makeEditor(mB, 'B');
  models.push(mA, mB);
  editors.push(eA, eB);
  env.click(env.makeTitleChip('@src/a.js L2-3'));
  check('ref cross-root picks rootB model, not rootA same-path model', eB.selections.length === 1 && eA.selections.length === 0, JSON.stringify({ a: eA.selections.length, b: eB.selections.length }));
  check('ref cross-root selects requested line range', eB.selections.length === 1 && eB.selections[0].startLine === 2 && eB.selections[0].endLine === 3, JSON.stringify(eB.selections[0]));
  check('ref cross-root emits editor:open-at', env.events.length === 1 && env.events[0].name === 'editor:open-at' && env.events[0].payload.path === 'src/a.js' && env.events[0].payload.line === 2);
}

/* ── 5. 同 root 嵌套路径不误命中后缀同名 ─────────────────────────────── */
{
  const models = [];
  const editors = [];
  const env = createDragEnv({ projectRoot: '/rootA', models, editors });
  const mNested = env.makeModel('/rootA/nested/src/a.js');
  const mDirect = env.makeModel('/rootA/src/a.js');
  const eNested = env.makeEditor(mNested, 'nested');
  const eDirect = env.makeEditor(mDirect, 'direct');
  /* 嵌套模型排在前面：旧的 endsWith 模糊匹配会先抓走它 */
  models.push(mNested, mDirect);
  editors.push(eNested, eDirect);
  env.click(env.makeTitleChip('@src/a.js L4-5'));
  check('ref same-root direct path hits direct model not nested suffix', eDirect.selections.length === 1 && eNested.selections.length === 0, JSON.stringify({ nested: eNested.selections.length, direct: eDirect.selections.length }));
  env.click(env.makeTitleChip('@nested/src/a.js L6-7'));
  check('ref same-root nested path hits nested model', eNested.selections.length === 1 && eNested.selections[0].startLine === 6 && eDirect.selections.length === 1, JSON.stringify({ nested: eNested.selections, direct: eDirect.selections }));
}

/* ── 6. disposed 模型跳过 ───────────────────────────────────────────── */
{
  const models = [];
  const editors = [];
  const env = createDragEnv({ projectRoot: '/rootB', models, editors });
  const mDisposed = env.makeModel('/rootB/src/a.js', true);
  const mActive = env.makeModel('/rootB/src/a.js', false);
  const eDisposed = env.makeEditor(mDisposed, 'disposed');
  const eActive = env.makeEditor(mActive, 'active');
  models.push(mDisposed, mActive);
  editors.push(eDisposed, eActive);
  env.click(env.makeTitleChip('@src/a.js L8-9'));
  check('ref skips disposed model and selects active model', eActive.selections.length === 1 && eDisposed.selections.length === 0, JSON.stringify({ disposed: eDisposed.selections.length, active: eActive.selections.length }));
}
{
  const models = [];
  const editors = [];
  const env = createDragEnv({ projectRoot: '/rootB', models, editors });
  const mDisposedB = env.makeModel('/rootB/src/a.js', true);
  const mA = env.makeModel('/rootA/src/a.js', false);
  const eDisposedB = env.makeEditor(mDisposedB, 'disposedB');
  const eA = env.makeEditor(mA, 'A');
  models.push(mDisposedB, mA);
  editors.push(eDisposedB, eA);
  env.click(env.makeTitleChip('@src/a.js L3-4'));
  check('ref does not select disposed model nor other-root fallback', eDisposedB.selections.length === 0 && eA.selections.length === 0 && env.timeouts.length === 1, JSON.stringify({ disposed: eDisposedB.selections.length, a: eA.selections.length, timeouts: env.timeouts.length }));
}

/* ── 7. Windows 分隔符/盘符/大小写归一 ─────────────────────────────── */
{
  const models = [];
  const editors = [];
  const env = createDragEnv({ projectRoot: 'c:\\work\\projb\\', windows: true, models, editors });
  const mDecoy = env.makeModel('/C:/Work/ProjA/src/a.js');
  const mTarget = env.makeModel('/C:/Work/ProjB/src/a.js');
  const eDecoy = env.makeEditor(mDecoy, 'decoy');
  const eTarget = env.makeEditor(mTarget, 'target');
  models.push(mDecoy, mTarget);
  editors.push(eDecoy, eTarget);
  env.click(env.makeTitleChip('@src/a.js L10-11'));
  check('ref windows normalizes separators, drive letter and case', eTarget.selections.length === 1 && eDecoy.selections.length === 0, JSON.stringify({ decoy: eDecoy.selections.length, target: eTarget.selections.length }));
  check('ref windows range selection line values', eTarget.selections.length === 1 && eTarget.selections[0].startLine === 10 && eTarget.selections[0].endLine === 11);
}

/* ── 8. 跨工作区旧引用拒绝打开，同一根（含尾斜杠）才定位 ─────────────── */
{
  const key = JSON.stringify(['/rootA', 'src/a.js', 2, 4]);
  const stored = JSON.stringify({ version: 2, refs: { [key]: { root: '/rootA', path: 'src/a.js', startLine: 2, endLine: 4 } } });
  const models = [];
  const editors = [];
  const env = createDragEnv({ projectRoot: '/rootB', models, editors, storage: { 'ide-code.refs.v1': stored } });
  const mB = env.makeModel('/rootB/src/a.js');
  const mA = env.makeModel('/rootA/src/a.js');
  const eB = env.makeEditor(mB, 'B');
  const eA = env.makeEditor(mA, 'A');
  models.push(mB, mA);
  editors.push(eB, eA);
  env.click(env.makeDecoratorChip({ 'data-ide-ref-key': key }, 'a.js 2-4 行'));
  check('ref from another workspace neither opens nor selects any model', env.events.length === 0 && eA.selections.length === 0 && eB.selections.length === 0, JSON.stringify({ events: env.events.length, a: eA.selections.length, b: eB.selections.length }));

  const sameModels = [];
  const sameEditors = [];
  const sameEnv = createDragEnv({ projectRoot: '/rootA', models: sameModels, editors: sameEditors, storage: { 'ide-code.refs.v1': stored } });
  const sameA = sameEnv.makeModel('/rootA/src/a.js');
  const sameEditor = sameEnv.makeEditor(sameA, 'A');
  sameModels.push(sameA);
  sameEditors.push(sameEditor);
  sameEnv.click(sameEnv.makeDecoratorChip({ 'data-ide-ref-key': key }, 'a.js 2-4 行'));
  check('ref record.root matching current workspace (canonical) opens and selects its model', sameEnv.events.length === 1 && sameEditor.selections.length === 1 && sameEditor.selections[0].startLine === 2 && sameEditor.selections[0].endLine === 4, JSON.stringify({ events: sameEnv.events.length, selections: sameEditor.selections }));
}

const failed = results.filter((r) => !r.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`);
if (failed.length > 0) process.exitCode = 1;
