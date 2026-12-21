#!/usr/bin/env node
// 审计4 回归：搜索面板「全部替换」确认数与渲染上限同源；确认期间结果变化必须作废。
import fs from 'node:fs';
import vm from 'node:vm';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const panelsSrc = fs.readFileSync(join(ROOT, 'src/client/50-panels.js'), 'utf8');

function sliceComponent(src, name, nextName) {
  const start = src.indexOf(`G.${name} = function ${name}(`);
  if (start < 0) throw new Error(`missing ${name}`);
  const next = src.indexOf(`\nG.${nextName} =`, start + 1);
  if (next < 0) throw new Error(`missing next ${nextName}`);
  return src.slice(start, next);
}

function searchRenderHelperSrc() {
  const start = panelsSrc.indexOf('G.limitSearchRender = function');
  const end = panelsSrc.indexOf('/* ── 资源管理器', start);
  if (start < 0 || end < 0) throw new Error('missing limitSearchRender definition');
  return panelsSrc.slice(start, end);
}
const SEARCH_RENDER_HELPER = searchRenderHelperSrc();
const EXPLORER_HELPERS = panelsSrc.slice(panelsSrc.indexOf('G.createKeyedRefreshQueue'), panelsSrc.indexOf('G.MenuItem = function'));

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
      component = fn; currentProps = props; hooks = []; cleanups = [];
      flushRender(); return vnode;
    },
    update(props) { currentProps = props; flushRender(); return vnode; },
    unmount() {
      for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
      cleanups = [];
    },
    flush: flushRender,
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
const tick = () => new Promise((resolve) => setImmediate(resolve));

function mountComponent(componentText, name, helpers = SEARCH_RENDER_HELPER) {
  const h = createMiniReact();
  const timers = [];
  const noop = () => {};
  const G = {
    useT: () => (key, vars) => vars === undefined ? key : `${key}:${JSON.stringify(vars)}`,
    api: async () => { throw new Error('api not stubbed'); },
    errorText: (error) => String(error?.message ?? error),
    basename: (p) => String(p ?? '').split('/').pop() ?? '',
    dirname: (p) => String(p ?? '').split('/').slice(0, -1).join('/'),
    joinPath: (a, b) => [a, b].filter(Boolean).join('/'),
    isImeEnter: () => false,
    Icon: 'Icon', IconButton: 'IconButton', Spinner: 'Spinner', Button: 'Button',
    GitChangeRow: 'GitChangeRow', GitRepoDetail: 'GitRepoDetail', AiTurnsPanel: 'AiTurnsPanel', MenuItem: 'MenuItem', Empty: 'Empty',
    bus: { on: () => noop, emit: noop },
    portal: (node) => node,
    resolveConflictText: () => null,
    useModalFocus: noop,
    useExplorerMenuFocus: noop,
    useProblems: () => [],
    t: (key) => key,
  };
  const window = {
    innerWidth: 1200, innerHeight: 800,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cancelled: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
    setInterval: () => 1, clearInterval: () => {},
    addEventListener: noop, removeEventListener: noop,
  };
  const ctx = vm.createContext({
    G, h: h.h, window, console, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
    document: { visibilityState: 'visible', activeElement: null, addEventListener: noop, removeEventListener: noop, contains: () => false },
    React: h.React,
    ...h.React,
  });
  vm.runInContext(`${helpers}\n${componentText}\n;globalThis.__component = G.${name};`, ctx);
  const component = ctx.__component;
  return { h, G, ctx, timers, component, mount: (props) => h.mount(component, props), update: (props) => h.update(props) };
}

const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: !!condition });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${!condition && detail !== undefined ? ` :: ${detail}` : ''}`);
}

function fileOf(n, path, fromLine) {
  return { path, matches: Array.from({ length: n }, (_, i) => ({ line: fromLine + i, column: 1, start: 0, end: 3, text: 'foo' })) };
}
const bigTree = () => ({ files: [fileOf(150, 'src/a.js', 1), fileOf(200, 'src/b.js', 1000)], total: 350, truncated: false });
const smallTree = () => ({ files: [fileOf(2, 'src/a.js', 1)], total: 2, truncated: false });
const COMPONENT = sliceComponent(panelsSrc, 'SearchPanel', 'GitRepoDetail');
const EXPLORER_COMPONENT = sliceComponent(panelsSrc, 'Explorer', 'MenuItem');
const props = { root: '/projA', active: false, onBeforeReplace: async () => true, onFilesChanged: async () => {} };
const inputOf = (tree) => find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input');
const buttonOf = (tree, label) => find(tree, (n) => n.type === 'button' && textOf(n) === label);

async function readySearch(env, initialTree) {
  const treeRef = { value: initialTree };
  env.G.api = async (method, params) => {
    if (method === 'fs.search') return treeRef.value;
    if (method === 'fs.replace') { env.replaces.push(params); return { stale: false, replacedFiles: [] }; }
    throw new Error(`unexpected api ${method}`);
  };
  let tree = env.mount(props);
  inputOf(tree).props.onChange({ target: { value: 'foo' } });
  env.h.flush();
  env.timers.filter((t) => t.ms === 320 && !t.cancelled).at(-1).fn();
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.props?.title === 'search.replaceToggle').props.onClick();
  env.h.flush();
  return { tree: env.h.update(props), treeRef };
}

// 1. view.total(350) > renderedView.total(150)：确认框与替换载荷必须按渲染上限走，不能静默 return。
{
  const env = mountComponent(COMPONENT, 'SearchPanel');
  env.replaces = [];
  const { tree } = await readySearch(env, bigTree());
  buttonOf(tree, 'search.replaceAll').props.onClick();
  env.h.flush(); let next = env.h.update(props);
  check('确认框数量来自 renderedView 而非未截断 view', textOf(next).includes('"count":150,"files":1'), textOf(next).slice(0, 300));
  buttonOf(next, 'search.confirmYes').props.onClick();
  await tick(); await tick(); env.h.flush(); env.h.update(props);
  check('大结果点击全部替换必须实际调用 fs.replace', env.replaces.length === 1, JSON.stringify(env.replaces));
  check('替换载荷受渲染上限约束', env.replaces.length === 1 && env.replaces[0].paths.length === 1 && env.replaces[0].paths[0] === 'src/a.js' && env.replaces[0].maxReplacements === 150, JSON.stringify(env.replaces));
}

// 2. 确认框停留期间忽略项变化：不能沿用旧确认数。
{
  const env = mountComponent(COMPONENT, 'SearchPanel');
  env.replaces = [];
  const { tree } = await readySearch(env, bigTree());
  buttonOf(tree, 'search.replaceAll').props.onClick();
  env.h.flush(); let next = env.h.update(props);
  const dismiss = find(next, (n) => n.type === 'span' && n.props?.title === 'search.dismissFile' && typeof n.props.onClick === 'function');
  if (dismiss) dismiss.props.onClick({ stopPropagation() {}, preventDefault() {} });
  env.h.flush(); next = env.h.update(props);
  const yes = buttonOf(next, 'search.confirmYes');
  if (yes) yes.props.onClick();
  await tick(); await tick(); env.h.flush();
  check('确认期间忽略项变化后不执行替换', env.replaces.length === 0, JSON.stringify(env.replaces));
}

// 3. 确认框停留期间新搜索换了结果：同样不能沿用旧确认数。
{
  const env = mountComponent(COMPONENT, 'SearchPanel');
  env.replaces = [];
  const { tree, treeRef } = await readySearch(env, bigTree());
  buttonOf(tree, 'search.replaceAll').props.onClick();
  env.h.flush(); let next = env.h.update(props);
  treeRef.value = smallTree();
  inputOf(next).props.onKeyDown({ key: 'Enter', preventDefault() {}, metaKey: false, ctrlKey: false, isComposing: false });
  await tick(); await tick(); env.h.flush(); next = env.h.update(props);
  const yes = buttonOf(next, 'search.confirmYes');
  if (yes) yes.props.onClick();
  await tick(); await tick(); env.h.flush();
  check('确认期间结果变化后不执行替换', env.replaces.length === 0, JSON.stringify(env.replaces));
}

// 4. 常规小结果仍可正常替换（防止修复把守卫改松）。
{
  const env = mountComponent(COMPONENT, 'SearchPanel');
  env.replaces = [];
  const { tree } = await readySearch(env, smallTree());
  buttonOf(tree, 'search.replaceAll').props.onClick();
  env.h.flush(); const next = env.h.update(props);
  buttonOf(next, 'search.confirmYes').props.onClick();
  await tick(); await tick(); env.h.flush();
  check('小结果全部替换仍正常调用 fs.replace', env.replaces.length === 1 && env.replaces[0].maxReplacements === 2, JSON.stringify(env.replaces));
}

// 5. 资源管理器空白区域右键菜单：靠近视口右下角必须向内收，不能超出屏幕。
{
  const env = mountComponent(EXPLORER_COMPONENT, 'Explorer', EXPLORER_HELPERS);
  env.G.api = async (method) => {
    if (method === 'fs.list') return { entries: [], truncated: false, total: 0 };
    throw new Error(`unexpected api ${method}`);
  };
  let tree = env.mount({ root: '/projA', active: false, gitStatuses: {} });
  await tick(); await tick(); env.h.flush(); tree = env.h.update({ root: '/projA', active: false, gitStatuses: {} });
  const body = find(tree, (n) => n.type === 'div' && n.props.className === 'ide-panel-body ide-scroll');
  body.props.onContextMenu({
    target: { closest: () => null },
    preventDefault() {}, stopPropagation() {},
    clientX: 1190, clientY: 790,
  });
  env.h.flush(); tree = env.h.update({ root: '/projA', active: false, gitStatuses: {} });
  const menu = find(tree, (n) => n.type === 'div' && n.props.className === 'ide-menu' && n.props.role === 'menu');
  check('空白右键菜单贴近视口右下角时向内收', menu?.props?.style?.left === 1012 && menu?.props?.style?.top === 592, JSON.stringify(menu?.props?.style));
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exitCode = 1;
