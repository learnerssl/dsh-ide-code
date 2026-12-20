// 客户端异步竞态回归：在 VM 里加载真实组件/回调，驱动请求乱序返回、切换工作区等场景。
import fs from 'node:fs';
import vm from 'node:vm';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const panelsSrc = fs.readFileSync(join(ROOT, 'src/client/50-panels.js'), 'utf8');
const appSrc = fs.readFileSync(join(ROOT, 'src/client/90-app.js'), 'utf8');

function sliceComponent(src, name, nextName) {
  const start = src.indexOf(`G.${name} = function ${name}(`);
  if (start < 0) throw new Error(`missing ${name}`);
  const next = src.indexOf(`\nG.${nextName} =`, start + 1);
  if (next < 0) throw new Error(`missing next ${nextName}`);
  return src.slice(start, next);
}

/* SearchPanel 渲染时调用 G.limitSearchRender；切片只取组件本体，把源文件里的
   同款纯函数定义一并注入，避免测试桩另写一份实现导致行为漂移。 */
function searchRenderHelperSrc() {
  const start = panelsSrc.indexOf('G.limitSearchRender = function');
  const end = panelsSrc.indexOf('/* ── 资源管理器', start);
  if (start < 0 || end < 0) throw new Error('missing limitSearchRender definition');
  return panelsSrc.slice(start, end);
}
const SEARCH_RENDER_HELPER = searchRenderHelperSrc();

function matchingBrace(src, open) {
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const q = c; i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error('unbalanced brace');
}

function extractCallback(src, marker) {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`missing marker ${marker}`);
  const arrow = src.indexOf('async (', at);
  const open = src.indexOf('{', arrow);
  if (arrow < 0 || open < 0) throw new Error(`missing arrow ${marker}`);
  return src.slice(arrow, matchingBrace(src, open) + 1);
}

function extractUseCallback(src, name) {
  const marker = `const ${name} = useCallback(`;
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`missing callback ${name}`);
  const start = at + marker.length;
  const arrow = src.indexOf('=>', start);
  const open = src.indexOf('{', arrow);
  if (arrow < 0 || open < 0) throw new Error(`missing arrow ${name}`);
  return src.slice(start, matchingBrace(src, open) + 1);
}

function createMiniReact() {
  let hooks = [];
  let cleanups = [];
  let pendingEffects = [];
  let dirty = false;
  let idx = 0;
  let component = null;
  let currentProps = null;
  let vnode = null;
  let mounted = false;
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
    React: { Fragment: Symbol('Fragment'), useState, useRef, useMemo, useCallback, useEffect },
    mount(fn, props) {
      component = fn; currentProps = props; hooks = []; cleanups = []; mounted = true;
      flushRender(); return vnode;
    },
    update(props) { currentProps = props; flushRender(); return vnode; },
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
function findAll(root, pred) { return allNodes(root).filter(pred); }
const tick = () => new Promise((resolve) => setImmediate(resolve));

function mountComponent(componentText, name) {
  const h = createMiniReact();
  const timers = [];
  const noop = () => {};
  const G = {
    useT: () => (key) => key,
    api: async () => { throw new Error('api not stubbed'); },
    errorText: (error) => String(error?.message ?? error),
    basename: (p) => String(p ?? '').split('/').pop() ?? '',
    dirname: (p) => String(p ?? '').split('/').slice(0, -1).join('/'),
    joinPath: (a, b) => [a, b].filter(Boolean).join('/'),
    isImeEnter: () => false,
    Icon: 'Icon', IconButton: 'IconButton', Spinner: 'Spinner', Button: 'Button',
    Icon: 'Icon',
    bus: { on: () => noop, emit: noop },
    portal: (node) => node,
    resolveConflictText: () => null,
  };
  const window = {
    innerWidth: 1200, innerHeight: 800,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cancelled: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
    addEventListener: noop, removeEventListener: noop,
  };
  const ctx = vm.createContext({
    G, h: h.h, window, console, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
    React: h.React,
    ...h.React,
  });
  vm.runInContext(`${SEARCH_RENDER_HELPER}\n${componentText}\n;globalThis.__component = G.${name};`, ctx);
  const component = ctx.__component;
  return { h, G, ctx, timers, component, mount: (props) => h.mount(component, props), update: (props) => h.update(props) };
}

const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: !!condition, detail });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail && !condition ? ` :: ${detail}` : ''}`);
}

// 1. SearchPanel: 切换 root 后旧确认框必须消失，且不能向新 root 发旧请求
{
  const env = mountComponent(sliceComponent(panelsSrc, 'SearchPanel', 'GitRepoDetail'), 'SearchPanel');
  const replaceCalls = [];
  env.G.api = async (method, params) => {
    if (method === 'fs.search') {
      return { files: [{ path: 'src/a.js', matches: [{ line: 1, column: 1, start: 0, end: 3, text: 'foo' }] }], total: 1, truncated: false };
    }
    if (method === 'fs.replace') { replaceCalls.push(params); return { stale: false, replacedFiles: ['src/a.js'] }; }
    throw new Error(`unexpected api ${method}`);
  };
  const props = { root: '/projA', active: false, onBeforeReplace: async () => true, onFilesChanged: async () => {} };
  let tree = env.mount(props);
  find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input').props.onChange({ target: { value: 'foo' } });
  env.h.flush();
  env.timers.filter((t) => t.ms === 320 && !t.cancelled).at(-1).fn();
  await tick(); await tick(); env.h.flush();
  tree = env.h.update(props);
  find(tree, (n) => n.props?.title === 'search.replaceToggle').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  findAll(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input')[1].props.onChange({ target: { value: 'bar' } });
  env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.type === 'button' && textOf(n) === 'search.replaceAll').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  const hadConfirm = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes') !== undefined;
  tree = env.h.update({ ...props, root: '/projB' });
  env.h.flush();
  const confirmAfterSwitch = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes');
  if (confirmAfterSwitch) confirmAfterSwitch.props.onClick();
  await tick(); await tick(); env.h.flush();
  check('SearchPanel 切换项目前存在确认框', hadConfirm);
  check('SearchPanel 切换项目后旧替换确认被清除', confirmAfterSwitch === undefined);
  check('SearchPanel 不把旧项目替换请求发给新项目', replaceCalls.length === 0, JSON.stringify(replaceCalls));
}

// 2. GitRepoDetail: 旧 root 的迟到状态不能覆盖/转发给新面板
{
  const env = mountComponent(sliceComponent(panelsSrc, 'GitRepoDetail', 'GitPanel'), 'GitRepoDetail');
  const pending = [];
  env.G.api = (method, params) => {
    if (method === 'git.status') return new Promise((resolve) => pending.push({ root: params.root, resolve }));
    return Promise.resolve({});
  };
  const statuses = [];
  let props = { root: '/projA', repo: null, onStatus: (value) => statuses.push(value) };
  env.mount(props);
  await tick();
  props = { ...props, root: '/projB' };
  env.update(props);
  await tick();
  const callA = pending.find((p) => p.root === '/projA');
  const callB = pending.find((p) => p.root === '/projB');
  if (callB) { callB.resolve({ isGit: true, branch: 'B', changes: [] }); await tick(); await tick(); }
  if (callA) { callA.resolve({ isGit: true, branch: 'A', changes: [] }); await tick(); await tick(); }
  check('GitRepoDetail 为新 root 发起刷新', callB !== undefined);
  check('GitRepoDetail 旧 root 状态不覆盖新 root', statuses.length === 1 && statuses[0]?.branch === 'B', JSON.stringify(statuses.map((s) => s.branch)));
}

// 3. applyProject: 脏文件保存失败必须中止切换并保留未保存内容
{
  const code = extractCallback(appSrc, 'const applyProject = useCallback(');
  let saveCalls = 0;
  const buffers = new Map([['src/a.js', 'UNSAVED EDIT']]);
  const logs = { setTabs: [], setActivePath: [], setProject: [] };
  const ctx = vm.createContext({
    project: { root: '/projA' },
    IDE_LS: { project: 'ide-code:project' },
    tabsRef: { current: [{ path: 'src/a.js', dirty: true, content: 'UNSAVED EDIT', savedContent: 'BASE', revision: 'r1', identity: 1 }] },
    editorBuffersRef: { current: buffers },
    saveFileRef: { current: async () => { saveCalls += 1; return false; } },
    flushTimerRef: { current: null }, sessionSaveTimerRef: { current: null }, sessionGenerationRef: { current: 0 },
    restoringRootRef: { current: null }, restoreTaskRef: { current: null }, navPendingRef: { current: null },
    flushDraftBackupsRef: { current: null }, draftPromptRef: { current: null },
    activePathRef: { current: 'src/a.js' },
    G: { projectRoot: '/projA', cursorStore: { get: () => null, set: () => {} }, api: async () => ({}) },
    window: { clearTimeout: () => {}, __ideProjectApplyLogs: 0 },
    writeJson: () => {}, ideWorkspaceSessionKey: () => 'key', buildWorkspaceSession: (tabs) => ({ paths: tabs.map((t) => t.path) }),
    syncNavAvailability: () => {},
    setProject: (v) => logs.setProject.push(v), setTabs: (v) => logs.setTabs.push(v), setActivePath: (v) => logs.setActivePath.push(v),
    setBanner: () => {}, setBannerAction: () => {},
    setSelection: () => {}, setGitStatus: () => {}, setRefreshToken: () => {}, setGitRefreshToken: () => {}, setSshRefreshToken: () => {},
  });
  const applyProject = vm.runInNewContext(`(${code})`, ctx);
  const result = await applyProject({ root: '/projB' });
  check('applyProject 调用保存并返回失败', saveCalls === 1 && result === false);
  check('applyProject 保存失败不切项目', logs.setProject.length === 0 && ctx.G.projectRoot === '/projA');
  check('applyProject 保存失败保留脏缓冲与标签', buffers.get('src/a.js') === 'UNSAVED EDIT' && logs.setTabs.length === 0);
}

// 4. saveFile: 旧项目/旧标签的迟到写响应不能覆盖新项目同名标签
{
  const code = extractCallback(appSrc, 'const saveFile = useCallback(');
  const makeEnv = (projectRoot, state) => {
    let resolveWrite; let writeParams = null;
    const ctx = vm.createContext({
      project: { root: projectRoot },
      tabsRef: state.tabsRef,
      editorBuffersRef: state.buffers,
      hasEditorBuffer: (path) => state.buffers.current.has(path),
      readEditorBuffer: (path, fallback) => (state.buffers.current.has(path) ? state.buffers.current.get(path) : fallback),
      dropEditorBuffer: (path) => { state.buffers.current.delete(path) },
      sessionGenerationRef: state.sessionGenerationRef,
      patchTab: (path, patch) => { state.tabsRef.current = state.tabsRef.current.map((t) => t.path === path ? { ...t, ...patch } : t); },
      G: { projectRoot, api: (method, params) => { if (method !== 'fs.write') throw new Error(method); writeParams = params; return new Promise((r) => { resolveWrite = r; }); } },
      setBanner: () => {}, setBannerAction: () => {}, refreshGit: () => {}, setGitRefreshToken: () => {}, t: (k) => k,
    });
    return { ctx, save: vm.runInNewContext(`(${code})`, ctx), resolve: (v) => resolveWrite(v), params: () => writeParams };
  };
  {
    const oldProject = { root: '/projA' };
    const aTab = { path: 'src/a.js', content: 'A base', savedContent: 'A base', dirty: true, revision: 'A-rev1', size: 6, identity: 1 };
    const bTab = { path: 'src/a.js', content: 'B base', savedContent: 'B base', dirty: false, revision: 'B-rev1', size: 6, identity: 2 };
    const buffers = new Map([['src/a.js', 'A unsaved']]);
    const state = { tabsRef: { current: [aTab] }, buffers: { current: buffers }, sessionGenerationRef: { current: 0 } };
    const env = makeEnv('/projA', state);
    const promise = env.save('src/a.js');
    await tick();
    state.buffers.current.clear();
    state.tabsRef.current = [bTab];
    env.ctx.G.projectRoot = '/projB';
    env.resolve({ revision: 'A-rev2', size: 9 });
    const ok = await promise;
    const finalTab = state.tabsRef.current[0];
    check('saveFile 写到旧 root A', env.params()?.root === '/projA', JSON.stringify(env.params()));
    check('saveFile 旧项目响应被丢弃', ok === false && finalTab.content === 'B base' && finalTab.revision === 'B-rev1' && finalTab.dirty === false, JSON.stringify(finalTab));
  }
  {
    const aTab = { path: 'src/a.js', content: 'A base', savedContent: 'A base', dirty: true, revision: 'A-rev1', size: 6, identity: 1 };
    const reopened = { path: 'src/a.js', content: 'A fresh', savedContent: 'A fresh', dirty: false, revision: 'A-rev9', size: 7, identity: 2 };
    const state = { tabsRef: { current: [aTab] }, buffers: { current: new Map([['src/a.js', 'A unsaved']]) }, sessionGenerationRef: { current: 0 } };
    const env = makeEnv('/projA', state);
    const promise = env.save('src/a.js');
    await tick();
    state.buffers.current.clear();
    state.tabsRef.current = [reopened];
    env.resolve({ revision: 'A-rev2', size: 9 });
    const ok = await promise;
    const finalTab = state.tabsRef.current[0];
    check('saveFile 同项目重新打开的标签不被旧响应覆盖', ok === false && finalTab.content === 'A fresh' && finalTab.revision === 'A-rev9' && finalTab.dirty === false, JSON.stringify(finalTab));
  }
}

// 5. reloadTabFromDisk: 旧项目迟到读响应不能覆盖新项目同名干净标签
{
  const code = extractCallback(appSrc, 'const reloadTabFromDisk = useCallback(');
  let resolveRead; let readParams = null;
  const state = {
    tabsRef: { current: [{ path: 'src/a.js', content: 'A old', savedContent: 'A old', revision: 'A-rev1', dirty: false, size: 5, identity: 1 }] },
    buffers: { current: new Map() }, emits: [], sessionGenerationRef: { current: 0 },
  };
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabsRef: state.tabsRef, editorBuffersRef: state.buffers, sessionGenerationRef: state.sessionGenerationRef,
    hasEditorBuffer: (path) => state.buffers.current.has(path),
    readEditorBuffer: (path, fallback) => (state.buffers.current.has(path) ? state.buffers.current.get(path) : fallback),
    dropEditorBuffer: (path) => { state.buffers.current.delete(path) },
    patchTab: (path, patch) => { state.tabsRef.current = state.tabsRef.current.map((t) => t.path === path ? { ...t, ...patch } : t); },
    G: {
      api: (method, params) => { if (method !== 'fs.read') throw new Error(method); readParams = params; return new Promise((r) => { resolveRead = r; }); },
      bus: { emit: (event, payload) => state.emits.push({ event, payload }) },
    },
  });
  const reloadA = vm.runInNewContext(`(${code})`, ctx);
  const promise = reloadA('src/a.js');
  await tick();
  state.tabsRef.current = [{ path: 'src/a.js', content: 'B base', savedContent: 'B base', revision: 'B-rev1', dirty: false, size: 6, identity: 2 }];
  ctx.G.projectRoot = '/projB';
  ctx.project = { root: '/projB' };
  resolveRead({ content: 'A disk new', revision: 'A-rev2', size: 10, mtimeMs: 2 });
  const changed = await promise;
  const finalTab = state.tabsRef.current[0];
  check('reloadTabFromDisk 读取旧 root A', readParams?.root === '/projA', JSON.stringify(readParams));
  check('reloadTabFromDisk 旧项目响应被丢弃', changed === false && finalTab.content === 'B base' && finalTab.revision === 'B-rev1' && state.emits.length === 0, JSON.stringify({ finalTab, emits: state.emits }));
}

// 6. onSearchFilesChanged: 替换后回读在途时用户输入不能被覆盖
{
  const code = extractCallback(appSrc, 'const onSearchFilesChanged = useCallback(');
  let resolveRead;
  const state = {
    tabsRef: { current: [{ path: 'src/a.js', content: 'foo', savedContent: 'foo', revision: 'r1', dirty: false, size: 3, identity: 1 }] },
    buffers: { current: new Map() }, sessionGenerationRef: { current: 0 }, refreshTokens: [],
  };
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabsRef: state.tabsRef, editorBuffersRef: state.buffers, sessionGenerationRef: state.sessionGenerationRef,
    hasEditorBuffer: (path) => state.buffers.current.has(path),
    dropEditorBuffer: (path) => { state.buffers.current.delete(path) },
    patchTab: (path, patch) => { state.tabsRef.current = state.tabsRef.current.map((t) => t.path === path ? { ...t, ...patch } : t); },
    G: { projectRoot: '/projA', api: (method) => { if (method !== 'fs.read') throw new Error(method); return new Promise((r) => { resolveRead = r; }); } },
    refreshGit: () => {}, setRefreshToken: (fn) => state.refreshTokens.push(typeof fn === 'function' ? fn(0) : fn), setGitRefreshToken: () => {},
  });
  const onSearchFilesChanged = vm.runInNewContext(`(${code})`, ctx);
  const promise = onSearchFilesChanged(['src/a.js']);
  await tick();
  state.buffers.current.set('src/a.js', 'foo USER EDIT');
  state.tabsRef.current[0] = { ...state.tabsRef.current[0], content: 'foo USER EDIT', dirty: true };
  resolveRead({ content: 'bar', revision: 'r2', size: 3 });
  await promise;
  const finalTab = state.tabsRef.current[0];
  check('onSearchFilesChanged 不覆盖回读在途的用户输入', state.buffers.current.get('src/a.js') === 'foo USER EDIT' && finalTab.content === 'foo USER EDIT' && finalTab.dirty === true, JSON.stringify({ finalTab, buffer: state.buffers.current.get('src/a.js') }));
}

// 7. openFile: 先点的慢请求不能抢走最后一次点击的焦点
{
  const code = extractCallback(appSrc, 'const openFile = useCallback(');
  const state = { tabs: [], activePath: null };
  const activePathRef = { current: null };
  const pendingRead = new Map();
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabs: [], editorBuffersRef: { current: new Map() },
    sessionGenerationRef: { current: 0 }, openSeqRef: { current: 0 }, tabIdentityRef: { current: 0 },
    flushBuffersRef: { current: () => {} }, reloadTabFromDiskRef: { current: async () => false },
    G: {
      projectRoot: '/projA',
      api: (method, params) => { if (method !== 'fs.read') throw new Error(method); return new Promise((resolve) => pendingRead.set(params.path, resolve)); },
      bus: { emit: () => {} }, errorText: (e) => String(e?.message ?? e),
    },
    setTabs: (updater) => { state.tabs = typeof updater === 'function' ? updater(state.tabs) : updater; },
    setActivePath: (value) => { state.activePath = value; activePathRef.current = value; },
    activePathRef, recordNav: () => {}, captureNavLocation: () => null, setBanner: () => {},
    ideNormalizeProjectPath: (v) => String(v ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''),
    window: { setTimeout: () => 0 },
  });
  const openFile = vm.runInNewContext(`(${code})`, ctx);
  const pB = openFile('b.js');
  await tick();
  const pA = openFile('a.js');
  await tick();
  pendingRead.get('a.js')({ path: 'a.js', content: 'A', revision: 'a1' });
  await pA; await tick();
  pendingRead.get('b.js')({ path: 'b.js', content: 'B', revision: 'b1' });
  const late = await pB; await tick();
  check('openFile 最新点击 A 保持激活', state.activePath === 'a.js');
  check('openFile 迟到的旧点击 B 被丢弃', late === false && state.tabs.length === 1 && state.tabs[0].path === 'a.js', JSON.stringify({ late, activePath: state.activePath, tabs: state.tabs.map((t) => t.path) }));
}

// 8. 保存版本冲突：不覆盖磁盘，进入左侧最新磁盘 / 右侧本地草稿的可编辑合并视图，并备份草稿
{
  const code = extractCallback(appSrc, 'const saveFile = useCallback(');
  let readResolve;
  let backups = [];
  let banner = null;
  let action = null;
  const state = { tabsRef: { current: [{ path: 'src/a.js', content: 'NEW BASE', savedContent: 'OLD BASE', dirty: true, revision: 'r1', size: 8, identity: 1 }] } };
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabsRef: state.tabsRef, editorBuffersRef: { current: new Map([['src/a.js', 'MY LOCAL']]) }, sessionGenerationRef: { current: 0 },
    readEditorBuffer: (path, fallback) => (ctx.editorBuffersRef.current.has(path) ? ctx.editorBuffersRef.current.get(path) : fallback),
    dropEditorBuffer: (path) => { ctx.editorBuffersRef.current.delete(path) },
    patchTab: (path, patch) => { state.tabsRef.current = state.tabsRef.current.map((t) => t.path === path ? { ...t, ...patch } : t); },
    backupDraftNowRef: { current: (path, options) => { backups.push({ path, ...options }); return Promise.resolve(); } },
    cancelDraftTimer: () => {}, removeDraft: () => Promise.resolve(),
    refreshGit: () => {}, setGitRefreshToken: () => {}, t: (key) => key,
    setBanner: (value) => { banner = value; }, setBannerAction: (value) => { action = value; },
    G: { projectRoot: '/projA', api: (method, params) => {
      if (method === 'fs.write') return Promise.reject(Object.assign(new Error('changed'), { code: 'revision-conflict' }));
      if (method === 'fs.read') return new Promise((resolve) => { readResolve = resolve; });
      throw new Error(method);
    } },
  });
  const save = vm.runInNewContext(`(${code})`, ctx);
  const pending = save('src/a.js');
  await tick();
  readResolve({ content: 'REMOTE NEW', revision: 'r2', size: 10 });
  const ok = await pending;
  const tab = state.tabsRef.current[0];
  check('保存冲突进入可编辑合并视图且不写盘', ok === false && tab.kind === 'diff' && tab.diff?.merge === true && tab.diff?.editable === true && tab.diff?.left === 'REMOTE NEW' && tab.diff?.mergeBaseRevision === 'r2', JSON.stringify(tab));
  check('保存冲突保留本地草稿为右侧并清理缓冲', tab.content === 'MY LOCAL' && tab.savedContent === 'REMOTE NEW' && tab.dirty === true && !ctx.editorBuffersRef.current.has('src/a.js'), JSON.stringify(tab));
  check('保存冲突立即备份本地草稿并挂出合并操作', backups.length === 1 && backups[0].content === 'MY LOCAL' && backups[0].revision === 'r1' && banner === 'editor.mergeHint' && action?.label === 'editor.saveMerge' && action?.next?.label === 'editor.reloadFromDisk', JSON.stringify({ backups, banner, action: action?.label }));
}

// 9. 合并视图保存：成功将结果写到最新磁盘版本之上；磁盘再次变化刷新左侧并保留右侧草稿
{
  const code = extractCallback(appSrc, 'const saveMergeTab = useCallback(');
  const make = (respond) => {
    const state = {
      tabsRef: { current: [{ path: 'src/a.js', kind: 'diff', diff: { left: 'REMOTE NEW', editable: true, merge: true, mergeBaseRevision: 'r2' }, content: 'MY MERGE', savedContent: 'REMOTE NEW', revision: 'r2', dirty: true, identity: 1 }] },
      writes: [], draftsRemoved: [], emits: [], banners: [], actions: [],
    };
    const ctx = vm.createContext({
      project: { root: '/projA' }, tabsRef: state.tabsRef, sessionGenerationRef: { current: 0 },
      editorBuffersRef: { current: new Map([['src/a.js', 'MY MERGE']]) },
      readEditorBuffer: (path, fallback) => (ctx.editorBuffersRef.current.has(path) ? ctx.editorBuffersRef.current.get(path) : fallback),
      dropEditorBuffer: (path) => { ctx.editorBuffersRef.current.delete(path) },
      patchTab: (path, patch) => { state.tabsRef.current = state.tabsRef.current.map((t) => t.path === path ? { ...t, ...patch } : t); },
      cancelDraftTimer: () => {}, removeDraft: (root, path) => { state.draftsRemoved.push({ root, path }); return Promise.resolve(); },
      refreshGit: () => {}, setGitRefreshToken: () => {}, t: (key) => key,
      setBanner: (value) => { state.banners.push(value); }, setBannerAction: (value) => { state.actions.push(value); },
      backupDraftNowRef: { current: () => { state.backedUp = true; return Promise.resolve(); } }, saveMergeTabRef: { current: null }, reloadTabFromDiskRef: { current: null },
      G: { projectRoot: '/projA', api: (method, params) => { state.writes.push({ method, params }); return respond(method, params); }, bus: { emit: (event, payload) => state.emits.push({ event, payload }) } },
    });
    const fn = vm.runInNewContext(`(${code})`, ctx);
    return { state, fn };
  };
  {
    const env = make(async (method) => method === 'fs.write' ? { revision: 'r3', size: 8 } : null);
    const ok = await env.fn('src/a.js');
    const tab = env.state.tabsRef.current[0];
    check('合并保存按最新 revision 写盘并转回普通干净标签', ok === true && env.state.writes[0].params.expectedRevision === 'r2' && env.state.writes[0].params.content === 'MY MERGE' && tab.kind === undefined && tab.diff === undefined && tab.content === 'MY MERGE' && tab.revision === 'r3' && tab.savedContent === 'MY MERGE' && tab.dirty === false, JSON.stringify({ tab, writes: env.state.writes }));
    check('合并保存成功后清草稿、通知编辑器并清横幅', env.state.draftsRemoved.length === 1 && env.state.emits.some((e) => e.event === 'editor:external-reload') && env.state.banners.at(-1) === '' && env.state.actions.at(-1) === null, JSON.stringify(env.state));
  }
  {
    const env = make(async (method) => {
      if (method === 'fs.write') throw Object.assign(new Error('changed'), { code: 'revision-conflict' });
      if (method === 'fs.read') return { content: 'REMOTE AGAIN', revision: 'r4', size: 12 };
      return null;
    });
    const ok = await env.fn('src/a.js');
    const tab = env.state.tabsRef.current[0];
    check('合并保存再次冲突时保留右侧草稿并刷新左侧到最新磁盘', ok === false && tab.kind === 'diff' && tab.diff?.merge === true && tab.diff?.left === 'REMOTE AGAIN' && tab.diff?.mergeBaseRevision === 'r4' && tab.content === 'MY MERGE' && tab.savedContent === 'REMOTE AGAIN' && tab.revision === 'r4' && tab.dirty === true, JSON.stringify(tab));
    check('合并保存再次冲突时备份草稿并提示', env.state.backedUp === true && env.state.banners.at(-1) === 'editor.mergeChangedAgain' && env.state.actions.at(-1)?.label === 'editor.saveMerge', JSON.stringify(env.state.banners));
  }
}

// 10. 工作区符号实时搜索：旧响应、关闭/取消后的响应不覆盖；空语言不发送 language
{
  const calls = [], timers = [], pickers = [];
  let picker = null, banner = null, ref = { current: null };
  let apiImpl = async () => ({ symbols: [] });
  const setPicker = (next) => { picker = typeof next === 'function' ? next(picker) : next; pickers.push(picker); };
  const window = {
    setTimeout: (fn, ms) => { const item = { fn, ms, cleared: false }; timers.push(item); return item; },
    clearTimeout: (item) => { if (item) item.cleared = true; },
  };
  const ctx = vm.createContext({
    symbolSearchRef: ref, setPicker, setBanner: (value) => { banner = value; }, window,
    G: {
      api: (method, body) => { calls.push({ method, body }); return apiImpl(method, body); },
      workspaceSymbolItems: (value) => (value.symbols ?? []).map((s) => ({ id: s.path, label: s.name, path: s.path, line: s.line, column: s.column })),
      errorText: (error) => String(error?.message ?? error),
    },
  });
  const cancel = vm.runInNewContext(`(${extractUseCallback(appSrc, 'cancelSymbolSearch')})`, ctx);
  ctx.cancelSymbolSearch = cancel;
  const runSearch = vm.runInNewContext(`(${extractCallback(appSrc, 'const runWorkspaceSymbolSearch = useCallback(')})`, ctx);
  const handleQuery = vm.runInNewContext(`(${extractUseCallback(appSrc, 'handleSymbolQuery')})`, vm.createContext({ ...ctx, symbolSearchRef: ref, setPicker, window, runWorkspaceSymbolSearch: runSearch }));

  const pending = new Map();
  apiImpl = (method, body) => new Promise((resolve) => pending.set(body.query, resolve));
  const state = { root: '/proj', language: 'go', seq: 1, timer: null, query: '' };
  ref.current = state;
  picker = { kind: 'symbols', items: [], loading: true };
  handleQuery('g');
  const firstTimer = timers.at(-1);
  check('工作区符号输入按 180ms 防抖调度', firstTimer?.ms === 180 && calls.length === 0, JSON.stringify(timers));
  firstTimer.cleared = true; firstTimer.fn();
  handleQuery('gr');
  const secondTimer = timers.at(-1);
  secondTimer.cleared = true; secondTimer.fn();
  check('工作区符号搜索携带项目根与探测语言', calls.length === 2 && calls[0].body.query === 'g' && calls[1].body.query === 'gr' && calls[1].body.language === 'go' && calls[1].method === 'lsp.workspaceSymbols', JSON.stringify(calls));
  pending.get('gr')({ symbols: [{ name: 'main', path: 'main.go', line: 3, column: 1 }] });
  await tick();
  check('较新的符号响应刷新列表并结束加载', picker.loading === false && picker.items.length === 1 && picker.items[0].label === 'main', JSON.stringify(picker));
  pending.get('g')({ symbols: [{ name: 'old', path: 'old.go', line: 1, column: 1 }] });
  await tick();
  check('较早的符号响应晚到时不覆盖新结果', picker.items.length === 1 && picker.items[0].label === 'main', JSON.stringify(picker));
  handleQuery('m');
  const thirdTimer = timers.at(-1); thirdTimer.cleared = true; thirdTimer.fn();
  cancel();
  picker = null; // onClose 先取消搜索再关闭弹窗
  pending.get('m')({ symbols: [{ name: 'late', path: 'late.go', line: 1, column: 1 }] });
  await tick();
  check('关闭/取消后未完成的符号响应不再写回', ref.current === null && picker === null, JSON.stringify(picker));

  const emptyLangState = { root: '/proj', language: '', seq: 3, timer: null, query: '' };
  ref.current = emptyLangState;
  picker = { kind: 'symbols', items: [], loading: true };
  apiImpl = async () => ({ symbols: [], truncated: true });
  await runSearch('abc', emptyLangState, 3);
  const lastCall = calls.at(-1);
  check('无外部 LSP 语言时不发送 language 字段并透传截断提示', lastCall.body.root === '/proj' && lastCall.body.query === 'abc' && !('language' in lastCall.body) && picker.loading === false && picker.truncated === true, JSON.stringify({ lastCall, picker }));
}

const failed = results.filter((r) => !r.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`);
if (failed.length > 0) process.exitCode = 1;
