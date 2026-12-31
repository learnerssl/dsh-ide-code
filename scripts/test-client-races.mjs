// 客户端异步竞态回归：在 VM 里加载真实组件/回调，驱动请求乱序返回、切换工作区等场景。
import fs from 'node:fs';
import vm from 'node:vm';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const panelsSrc = fs.readFileSync(join(ROOT, 'src/client/50-panels.js'), 'utf8');
const appSrc = fs.readFileSync(join(ROOT, 'src/client/89-app-helpers.js'), 'utf8') + fs.readFileSync(join(ROOT, 'src/client/90-app.js'), 'utf8');
const mainSrc = fs.readFileSync(join(ROOT, 'src/client/99-main.js'), 'utf8');
const shortcutsSrc = fs.readFileSync(join(ROOT, 'src/client/85-shortcuts.js'), 'utf8');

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

function extractBracedFunction(src, start) {
  const open = src.indexOf('{', start);
  if (open < 0) throw new Error('missing function brace');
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
    React: { Fragment: Symbol('Fragment'), useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect: useEffect },
    mount(fn, props) {
      component = fn; currentProps = props; hooks = []; cleanups = []; mounted = true;
      flushRender(); return vnode;
    },
    update(props) { currentProps = props; flushRender(); return vnode; },
    unmount() {
      for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
      cleanups = []; mounted = false;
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
function findAll(root, pred) { return allNodes(root).filter(pred); }
const tick = () => new Promise((resolve) => setImmediate(resolve));

function mountComponent(componentText, name) {
  const h = createMiniReact();
  const timers = [];
  const noop = () => {};
  const G = {
    useT: () => (key) => key,
    t: (key) => key,
    api: async () => { throw new Error('api not stubbed'); },
    errorText: (error) => String(error?.message ?? error),
    basename: (p) => String(p ?? '').split('/').pop() ?? '',
    dirname: (p) => String(p ?? '').split('/').slice(0, -1).join('/'),
    joinPath: (a, b) => [a, b].filter(Boolean).join('/'),
    isImeEnter: () => false,
    Icon: 'Icon', IconButton: 'IconButton', Spinner: 'Spinner', Button: 'Button',
    bus: { on: () => noop, emit: noop },
    portal: (node) => node,
    resolveConflictText: () => null,
    /* 真入口里由 50-panels/90-app 定义；这里只挂载面板组件，焦点 hook 用空实现即可。 */
    useModalFocus: noop,
    useExplorerMenuFocus: noop,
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
    projectRef: { current: { root: '/projA' } },
    IDE_LS: { project: 'ide-code:project' },
    tabsRef: { current: [{ path: 'src/a.js', dirty: true, content: 'UNSAVED EDIT', savedContent: 'BASE', revision: 'r1', identity: 1 }] },
    editorBuffersRef: { current: buffers },
    saveFileRef: { current: async () => { saveCalls += 1; return false; } },
    flushTimerRef: { current: null }, sessionSaveTimerRef: { current: null }, sessionGenerationRef: { current: 0 }, applySeqRef: { current: 0 },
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

// 3b. applyProject: 写盘往返期间又输入（保存成功但标签仍脏）也不能清空标签丢输入
{
  const code = extractCallback(appSrc, 'const applyProject = useCallback(');
  let saveCalls = 0;
  const buffers = new Map([['src/a.js', 'EDIT']]);
  const logs = { setTabs: [], setActivePath: [], setProject: [] };
  const tab = { path: 'src/a.js', dirty: true, content: 'EDIT', savedContent: 'BASE', revision: 'r1', identity: 1 };
  const ctx = vm.createContext({
    project: { root: '/projA' },
    projectRef: { current: { root: '/projA' } },
    IDE_LS: { project: 'ide-code:project' },
    tabsRef: { current: [tab] },
    editorBuffersRef: { current: buffers },
    /* 写盘成功，但在往返期间用户又输入了：模拟保存后标签仍是脏的 */
    saveFileRef: { current: async () => { saveCalls += 1; tab.dirty = true; return true; } },
    flushTimerRef: { current: null }, sessionSaveTimerRef: { current: null }, sessionGenerationRef: { current: 0 }, applySeqRef: { current: 0 },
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
  check('applyProject 保存成功但仍有新输入时中止切换', saveCalls === 1 && result === false);
  check('applyProject 仍脏时不切项目、不清标签与缓冲', logs.setProject.length === 0 && ctx.G.projectRoot === '/projA' && logs.setTabs.length === 0 && buffers.get('src/a.js') === 'EDIT');
}

// 3c. 两次切换交错：先发那次写盘回来后不能再按当时的 root/tabs 写会话记录
{
  const code = extractCallback(appSrc, 'const applyProject = useCallback(');
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const tab = { path: 'src/a.js', dirty: true, content: 'EDIT', savedContent: 'BASE', revision: 'r1', identity: 1 };
  const buffers = new Map([['src/a.js', 'EDIT']]);
  const logs = { setProject: [], sessions: [] };
  let saveCalls = 0
  const gates = []
  const ctx = vm.createContext({
    project: { root: '/projA' },
    projectRef: { current: { root: '/projA' } },
    IDE_LS: { project: 'ide-code:project' },
    tabsRef: { current: [tab] },
    editorBuffersRef: { current: buffers },
    saveFileRef: { current: async () => { saveCalls += 1; await new Promise((resolve) => gates.push(resolve)); tab.dirty = false; return true } },
    flushTimerRef: { current: null }, sessionSaveTimerRef: { current: null }, sessionGenerationRef: { current: 0 }, applySeqRef: { current: 0 },
    restoringRootRef: { current: null }, restoreTaskRef: { current: null }, navPendingRef: { current: null },
    flushDraftBackupsRef: { current: null }, draftPromptRef: { current: null },
    activePathRef: { current: 'src/a.js' },
    G: { projectRoot: '/projA', cursorStore: { get: () => null, set: () => {} }, api: async () => ({}) },
    window: { clearTimeout: () => {}, __ideProjectApplyLogs: 0 },
    writeJson: (key, value) => logs.sessions.push([key, value]), ideWorkspaceSessionKey: (root) => `session:${root}`, buildWorkspaceSession: (tabs) => ({ paths: tabs.map((t) => t.path) }),
    syncNavAvailability: () => {},
    setProject: (v) => logs.setProject.push(v), setTabs: () => {}, setActivePath: () => {},
    setBanner: () => {}, setBannerAction: () => {},
    setSelection: () => {}, setGitStatus: () => {}, setRefreshToken: () => {}, setGitRefreshToken: () => {}, setSshRefreshToken: () => {},
    setModal: () => {}, setModalError: () => {}, setModalPending: () => {}, clearEditorBuffers: () => {}, cancelSymbolSearch: () => {},
    setPicker: () => {}, pickerFilesSeqRef: { current: 0 }, selectionTimerRef: { current: null }, pendingSelectionRef: { current: null }, saveCompareRef: { current: null },
  });
  const applyProject = vm.runInNewContext(`(${code})`, ctx);
  const first = applyProject({ root: '/projB' });
  await tick();
  const second = applyProject({ root: '/projC' });
  gates[0]();
  const firstResult = await first;
  gates[1]();
  const secondResult = await second;
  check('交错的旧切换让位且不写会话', firstResult === true && saveCalls === 2 && logs.sessions.filter(([key]) => key.startsWith('session:')).length === 1 && logs.sessions[0][0] === 'session:/projA', JSON.stringify(logs.sessions));
  check('交错的旧切换不覆盖最后一次的 root', secondResult === true && logs.setProject.length === 1 && ctx.G.projectRoot === '/projC' && logs.setProject[0].root === '/projC', JSON.stringify(logs.setProject));
}

// 4. saveFile: 旧项目/旧标签的迟到写响应不能覆盖新项目同名标签
{
  const code = extractCallback(appSrc, 'const saveFileDirect = useCallback(');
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

// 4b. saveFile: 整理/自检写盘期间不得回灌旧快照，写盘后新输入仍须保持脏
{
  const code = extractCallback(appSrc, 'const saveFileDirect = useCallback(');
  const make = () => {
    let resolveWrite; let writeParams = null;
    const state = {
      tabsRef: { current: [{ path: 'src/a.js', content: 'A', savedContent: 'A', dirty: true, revision: 'r1', size: 1, identity: 1 }] },
      buffers: { current: new Map([['src/a.js', 'A']]) }, sessionGenerationRef: { current: 0 },
    };
    const ctx = vm.createContext({
      project: { root: '/projA' }, tabsRef: state.tabsRef, editorBuffersRef: state.buffers, sessionGenerationRef: state.sessionGenerationRef,
      hasEditorBuffer: (path) => state.buffers.current.has(path),
      readEditorBuffer: (path, fallback) => (state.buffers.current.has(path) ? state.buffers.current.get(path) : fallback),
      dropEditorBuffer: (path) => { state.buffers.current.delete(path) },
      setEditorBuffer: (path, content) => { state.buffers.current.set(path, content) },
      patchTab: (path, patch) => { state.tabsRef.current = state.tabsRef.current.map((t) => t.path === path ? { ...t, ...patch } : t); },
      cancelDraftTimer: () => {}, removeDraft: () => Promise.resolve(), refreshGit: () => {}, setGitRefreshToken: () => {}, setBanner: () => {},
      G: { projectRoot: '/projA', api: (method, params) => { if (method !== 'fs.write') throw new Error(method); writeParams = params; return new Promise((r) => { resolveWrite = r; }); } },
    });
    return { ctx, state, save: vm.runInNewContext(`(${code})`, ctx), resolve: (v) => resolveWrite(v), params: () => writeParams };
  };
  {
    const env = make();
    const pending = env.save('src/a.js', { content: 'C', sourceContent: 'A' });
    await tick();
    env.resolve({ revision: 'r2', size: 1 });
    const ok = await pending;
    const tab = env.state.tabsRef.current[0];
    check('整理保存期间缓冲仍为来源快照：写盘后同步整理结果并清脏', ok === true && env.params()?.content === 'C' && env.state.buffers.current.get('src/a.js') === 'C' && tab.content === 'C' && tab.savedContent === 'C' && tab.dirty === false && tab.revision === 'r2', JSON.stringify({ tab, buffer: env.state.buffers.current.get('src/a.js') }));
  }
  {
    const env = make();
    const pending = env.save('src/a.js', { content: 'C', sourceContent: 'A' });
    await tick();
    env.state.buffers.current.set('src/a.js', 'D');
    env.state.tabsRef.current[0] = { ...env.state.tabsRef.current[0], content: 'D', dirty: true };
    env.resolve({ revision: 'r2', size: 1 });
    const ok = await pending;
    const tab = env.state.tabsRef.current[0];
    check('整理保存期间继续输入：保留新输入为脏，不回灌整理结果', ok === true && env.state.buffers.current.get('src/a.js') === 'D' && tab.content === 'D' && tab.savedContent === 'C' && tab.dirty === true && tab.revision === 'r2', JSON.stringify({ tab, buffer: env.state.buffers.current.get('src/a.js') }));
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

// 7b. openFile: 慢读盘失败时切了项目，错误横幅不能落到新项目
{
  const code = extractCallback(appSrc, 'const openFile = useCallback(');
  const mount = () => {
    const state = { banners: [], tabs: [] }
    const pending = new Map()
    const ctx = vm.createContext({
      project: { root: '/projA' }, tabs: [], editorBuffersRef: { current: new Map() },
      sessionGenerationRef: { current: 0 }, openSeqRef: { current: 0 }, tabIdentityRef: { current: 0 },
      flushBuffersRef: { current: () => {} }, reloadTabFromDiskRef: { current: async () => false },
      G: {
        projectRoot: '/projA',
        api: (method, params) => (method !== 'fs.read' ? Promise.reject(new Error(method)) : new Promise((resolve, reject) => pending.set(params.path, { resolve, reject }))),
        bus: { emit: () => {} }, errorText: (e) => String(e?.message ?? e),
      },
      setTabs: (updater) => { state.tabs = typeof updater === 'function' ? updater(state.tabs) : updater },
      setActivePath: () => {}, activePathRef: { current: null }, recordNav: () => {}, captureNavLocation: () => null,
      setBanner: (value) => state.banners.push(value),
      ideNormalizeProjectPath: (v) => String(v ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''),
      window: { setTimeout: () => 0 },
    })
    return { openFile: vm.runInNewContext(`(${code})`, ctx), state, pending, ctx }
  }

  const switched = mount();
  const pOld = switched.openFile('slow.js');
  await tick();
  switched.ctx.G.projectRoot = '/projB';
  switched.ctx.sessionGenerationRef.current = 1;
  switched.pending.get('slow.js').reject(new Error('EIO'))
  const oldResult = await pOld;
  check('openFile 读盘失败前已切项目时不写错误横幅',
    oldResult === false && switched.state.banners.length === 0 && switched.state.tabs.length === 0,
    JSON.stringify({ oldResult, banners: switched.state.banners, tabs: switched.state.tabs.length }));

  const same = mount();
  const pSame = same.openFile('ok.js');
  await tick();
  same.pending.get('ok.js').reject(new Error('EACCES: denied'))
  const sameResult = await pSame;
  check('openFile 同项目读盘失败仍提示错误并返回 false',
    sameResult === false && same.state.banners.length === 1 && String(same.state.banners[0]).includes('EACCES'),
    JSON.stringify({ sameResult, banners: same.state.banners }));
}

// 7c. openFile: 收掉同路径 diff 标签前写盘往返期间又输入，标签仍脏就中止并保留缓冲
{
  const code = extractCallback(appSrc, 'const openFile = useCallback(');
  const diffTab = { path: 'src/a.js', kind: 'diff', dirty: true, diff: { gitPath: 'src/a.js' }, identity: 1 };
  const tabs = [diffTab];
  const dropped = [];
  let saveCalls = 0;
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabs, tabsRef: { current: tabs }, editorBuffersRef: { current: new Map([['src/a.js', 'NEW EDIT']]) },
    sessionGenerationRef: { current: 0 }, openSeqRef: { current: 0 }, tabIdentityRef: { current: 0 },
    flushBuffersRef: { current: () => {} }, reloadTabFromDiskRef: { current: async () => false },
    saveFileRef: { current: async () => { saveCalls += 1; diffTab.dirty = true; return true; } },
    dropEditorBuffer: (path) => dropped.push(path),
    G: {
      projectRoot: '/projA',
      api: (method) => Promise.reject(new Error(method)),
      bus: { emit: () => {} }, errorText: (e) => String(e?.message ?? e),
    },
    setTabs: () => {}, setActivePath: () => {}, activePathRef: { current: null }, recordNav: () => {}, captureNavLocation: () => null, setBanner: () => {},
    ideNormalizeProjectPath: (v) => String(v ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''),
    window: { setTimeout: () => 0 },
  });
  const openFile = vm.runInNewContext(`(${code})`, ctx);
  const result = await openFile('src/a.js');
  check('openFile 收 diff 标签前仍脏时中止打开', saveCalls === 1 && result === false && dropped.length === 0);
}

// 8. 保存版本冲突：不覆盖磁盘，进入左侧最新磁盘 / 右侧本地草稿的可编辑合并视图，并备份草稿
{
  const code = extractCallback(appSrc, 'const saveFileDirect = useCallback(');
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

  state.tabsRef.current = [{ path: 'src/a.js', content: 'MY LOCAL', savedContent: 'OLD BASE', dirty: true, revision: 'r1', size: 8, identity: 2 }];
  ctx.editorBuffersRef.current.set('src/a.js', 'MY LOCAL');
  backups = []; banner = null; action = null;
  const pending2 = save('src/a.js');
  await tick();
  ctx.editorBuffersRef.current.set('src/a.js', 'LATEST LOCAL');
  state.tabsRef.current[0] = { ...state.tabsRef.current[0], content: 'LATEST LOCAL', dirty: true };
  readResolve({ content: 'REMOTE NEW', revision: 'r2', size: 10 });
  const ok2 = await pending2;
  const tab2 = state.tabsRef.current[0];
  check('冲突读盘期间继续输入：最新输入进入合并视图并重新备份', ok2 === false && tab2.kind === 'diff' && tab2.diff?.merge === true && tab2.content === 'LATEST LOCAL' && tab2.savedContent === 'REMOTE NEW' && tab2.dirty === true && backups.length === 2 && backups[1].content === 'LATEST LOCAL', JSON.stringify({ tab2, backups }));
  check('冲突读盘期间继续输入：旧快照不回灌编辑器缓冲', !ctx.editorBuffersRef.current.has('src/a.js'), JSON.stringify([...ctx.editorBuffersRef.current]));
}

// 9. 合并视图保存：成功将结果写到最新磁盘版本之上；磁盘再次变化刷新左侧并保留右侧草稿
{
  const code = extractCallback(appSrc, 'const saveMergeTabDirect = useCallback(');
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
  {
    let resolveWrite;
    const env = make((method) => method === 'fs.write' ? new Promise((resolve) => { resolveWrite = resolve; }) : null);
    const pending = env.fn('src/a.js');
    await tick();
    const current = env.state.tabsRef.current[0];
    env.state.tabsRef.current[0] = { ...current, content: 'MY LATER EDIT', dirty: true };
    resolveWrite({ revision: 'r4', size: 14 });
    const ok = await pending;
    const tab = env.state.tabsRef.current[0];
    check('合并保存期间继续输入：保留合并视图、新输入与脏状态', ok === true && tab.kind === 'diff' && tab.diff?.merge === true && tab.content === 'MY LATER EDIT' && tab.savedContent === 'MY MERGE' && tab.dirty === true && tab.revision === 'r4' && tab.diff?.mergeBaseRevision === 'r4', JSON.stringify(tab));
    check('合并保存期间继续输入：不回灌旧快照、不删草稿、不重新加载编辑器', env.state.draftsRemoved.length === 0 && env.state.emits.every((e) => e.event !== 'editor:external-reload'), JSON.stringify(env.state));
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

// 10b. ⌘P 文件列表请求：关闭/切项目后晚到的结果不得把 picker 重新弹出来
{
  const code = extractCallback(appSrc, 'const openPickerFiles = useCallback(')
  const pickers = []
  let resolveFiles = null
  const ctx = vm.createContext({
    project: { root: '/proj' },
    t: (key) => key,
    cancelSymbolSearch: () => {},
    pickerFilesSeqRef: { current: 0 },
    pickerFilesRef: { current: { at: 0, root: '', files: null } },
    setBanner: (value) => pickers.push({ banner: value }),
    setPicker: (value) => pickers.push({ picker: value }),
    G: { api: () => new Promise((resolve) => { resolveFiles = resolve }) },
  })
  const open = vm.runInNewContext(`(${code})`, ctx)
  const pending = open()
  ctx.pickerFilesSeqRef.current += 1 // 等价于 Esc / 切项目使旧请求失效
  resolveFiles({ files: ['a.js'] })
  await pending
  check('失效的文件列表响应不写回 picker', !pickers.some((item) => item.picker?.items?.length === 1), JSON.stringify(pickers))
}

// 11. IdeApp boot: sessionCwd 变化不得取消首次 boot，按 ref 读取当前会话工作区
{
  const marker = 'useEffect(() => {\n    if (bootedRef.current) return';
  const at = appSrc.indexOf(marker);
  if (at < 0) throw new Error('missing boot effect');
  const effectCode = extractBracedFunction(appSrc, at + 'useEffect('.length);
  const depsAt = appSrc.indexOf('}, [', at);
  const depsCode = appSrc.slice(depsAt, appSrc.indexOf(')', depsAt) + 1);
  const openPaths = [], applied = [], errors = [];
  let resolveOpen = null;
  const ctx = vm.createContext({
    bootedRef: { current: false },
    sessionCwd: '/sessionA',
    /* boot 同步段在第一次 await 前就读 ref；把「会话已切到 /sessionB」放进初值，才能验证从 ref 读 */
    sessionCwdRef: { current: '/sessionB' },
    setBootStage: () => {},
    setBootError: (value) => errors.push(value),
    applyProject: async (value) => { applied.push(value) },
    readJson: () => null,
    writeJson: () => {},
    IDE_LS: { project: 'ide-code:project' },
    G: {
      pendingOpenEntries: [], pendingSessionEntry: false, pendingEntryWorkspace: null,
      api: (method, params) => {
        if (method === 'project.open') {
          openPaths.push(params.path);
          return new Promise((resolve) => { resolveOpen = resolve });
        }
        if (method === 'workspaces.list') return Promise.resolve({ workspaces: [] });
        return Promise.resolve({});
      },
      errorText: (error) => String(error?.message ?? error),
    },
  });
  const boot = vm.runInNewContext(`(${effectCode})`, ctx);
  const cleanup = boot();
  resolveOpen({ root: '/sessionB' });
  await tick();
  cleanup();
  check('boot 只启动一次且从 ref 读 sessionCwd', openPaths.length === 1 && openPaths[0] === '/sessionB' && applied.length === 1 && errors.length === 0, JSON.stringify({ openPaths, applied, errors }));
  check('boot effect 依赖不随 sessionCwd 重跑', !depsCode.includes('sessionCwd') && depsCode.includes('applyProject'), depsCode);
}

// 11b. boot 按入口打开后立即消费 pendingEntryWorkspace，entry-sync 不会再二次 apply
{
  const marker = 'useEffect(() => {\n    if (bootedRef.current) return'
  const at = appSrc.indexOf(marker)
  if (at < 0) throw new Error('missing boot effect')
  const effectCode = extractBracedFunction(appSrc, at + 'useEffect('.length)
  const applied = []
  const ctx = vm.createContext({
    bootedRef: { current: false },
    sessionCwd: '',
    sessionCwdRef: { current: '' },
    setBootStage: () => {},
    setBootError: () => {},
    applyProject: async (value) => { applied.push(value) },
    readJson: () => null,
    writeJson: () => {},
    IDE_LS: { project: 'ide-code:project' },
    G: {
      pendingOpenEntries: [],
      pendingSessionEntry: false,
      pendingEntryWorkspace: { key: 'w1' },
      api: (method) => {
        if (method === 'workspaces.list') return Promise.resolve({ workspaces: [{ id: 'w1', path: '/projEntry' }] })
        if (method === 'project.open') return Promise.resolve({ root: '/projEntry' })
        return Promise.resolve({})
      },
      errorText: (error) => String(error?.message ?? error),
    },
  })
  const boot = vm.runInNewContext(`(${effectCode})`, ctx)
  boot()
  await tick()
  await tick()
  check('boot 打开入口工作区后清空 pending 且只 apply 一次', ctx.G.pendingEntryWorkspace === null && applied.length === 1 && applied[0].root === '/projEntry', JSON.stringify({ pending: ctx.G.pendingEntryWorkspace, applied }))
}

// 12. open-with: 失败、异常、stopped 都必须复位 active 标记，后续入口同步才不会被永久跳过
{
  const code = extractBracedFunction(mainSrc, mainSrc.indexOf('const handlePending = async (event) => {') + 'const handlePending = '.length);
  const make = (openEntries) => {
    const ctx = vm.createContext({
      stopped: false, busy: false, queuedPending: [], lastToken: '', retryTimer: 0,
      G: { openWithActive: false, api: async (method, params) => ({ method, params }) },
      log: () => {},
      openEntries,
      window: { setTimeout: () => 1, clearTimeout: () => {} },
    });
    const handle = vm.runInNewContext(`(${code})`, ctx);
    ctx.handlePending = handle;
    return { ctx, handle };
  };
  const event = { token: 't1', entries: [{ path: '/proj', kind: 'dir' }] };
  const failedOpen = make(async () => false);
  await failedOpen.handle(event);
  check('open-with 失败后复位 active/busy', failedOpen.ctx.G.openWithActive === false && failedOpen.ctx.busy === false, JSON.stringify({ active: failedOpen.ctx.G.openWithActive, busy: failedOpen.ctx.busy }));
  const thrown = make(async () => { throw new Error('boom') });
  await thrown.handle(event).catch(() => {});
  check('open-with 异常后复位 active/busy', thrown.ctx.G.openWithActive === false && thrown.ctx.busy === false, JSON.stringify({ active: thrown.ctx.G.openWithActive, busy: thrown.ctx.busy }));
  let resolveOpen = null;
  const stopped = make(() => new Promise((resolve) => { resolveOpen = resolve }));
  const pending = stopped.handle(event);
  await tick();
  stopped.ctx.stopped = true;
  resolveOpen(false);
  await pending;
  check('open-with stopped 分支复位 active/busy', stopped.ctx.G.openWithActive === false && stopped.ctx.busy === false, JSON.stringify({ active: stopped.ctx.G.openWithActive, busy: stopped.ctx.busy }));
  const opened = [];
  let releaseFirst = null;
  const queued = make((entries) => {
    opened.push(entries);
    if (opened.length === 1) return new Promise((resolve) => { releaseFirst = resolve });
    return true;
  });
  const first = queued.handle({ token: 't1', entries: [{ path: '/first', kind: 'file' }] });
  await tick();
  const latest = { token: 't2', entries: [{ path: '/second', kind: 'file' }] };
  await queued.handle(latest);
  releaseFirst(true);
  await first;
  await tick();
  check('open-with 忙时按序保留多个 pending 并在当前请求结束后逐个消费', opened.length === 2 && opened[1] === latest.entries && queued.ctx.queuedPending.length === 0, JSON.stringify(opened));
}

// 13. 快捷键集成：热重载后旧订阅/定时器/包装必须随单一 disposer 释放
{
  const modeSubs = [], configSubs = [], catalogSubs = [], cleared = [], intervals = [];
  const shortcutG = {
    mode: { get: () => true, subscribe: () => { const off = () => modeSubs.push('off'); return off } },
    api: async () => ({}), bus: { emit: () => {} },
    isMacPlatform: () => true, isWindowsPlatform: () => false,
  };
  const windowStub = {
    setInterval: (fn, ms) => { intervals.push(ms); return intervals.length },
    clearInterval: (id) => cleared.push(id),
    setTimeout: () => 1, clearTimeout: () => {},
  };
  const ctx = vm.createContext({
    G: shortcutG, console, document: { querySelector: () => null }, navigator: { platform: 'MacIntel' },
    window: windowStub, Map, Set, JSON, Object, Array, Promise,
  });
  vm.runInContext(shortcutsSrc, ctx);
  const backing = new Map();
  const originalResolve = () => ({ status: 'pass' });
  const commands = {
    values: () => backing.values(),
    get(id) { if (!backing.has(id)) backing.set(id, { id, resolve: originalResolve }); return backing.get(id) },
    set(id, command) { backing.set(id, command) },
    keys: () => backing.keys(),
    get size() { return backing.size },
  };
  const originalDispatch = () => ({ status: 'pass' });
  const originalSet = commands.set;
  const registry = { commands, catalog: { getSnapshot: () => [], subscribe: () => () => {} }, dispatch: originalDispatch };
  const service = {
    registry,
    catalog: { subscribe: () => { const off = () => catalogSubs.push('off'); return off } },
    config: { subscribe: () => { const off = () => configSubs.push('off'); return off } },
  };
  const dispose = ctx.G.installShortcutIntegration(service);
  check('shortcut integration 返回单一 disposer', typeof dispose === 'function');
  if (typeof dispose === 'function') dispose();
  /* 命令表就绪时只建 healthTimer；integrationTimer 仅在 wrapped<expected 时创建，不能强求两个 */
  check('shortcut dispose 退订并清定时器', modeSubs.length === 1 && configSubs.length === 1 && catalogSubs.length === 1 && intervals.length >= 1 && cleared.length === intervals.length, JSON.stringify({ modeSubs, configSubs, catalogSubs, intervals, cleared }));
  check('shortcut dispose 还原 command/dispatch/set', commands.get('session.search').resolve === originalResolve && registry.dispatch === originalDispatch && commands.set === originalSet && service.__ideModeSubscribed !== true, JSON.stringify({ wrapped: commands.get('session.search').__ideWrapped, dispatchPatched: registry.__ideDispatchPatched, setPatched: commands.__ideSetPatched }));
  check('shortcut disposer 由 ctx.effect 注册', /const disposeShortcuts = G\.installShortcutIntegration\(service\)[\s\S]{0,240}ctx\.effect\(\(\) => disposeShortcuts/.test(mainSrc));
}

// 14. pruneMissingTabs: 只读外部定义标签不能被项目 fs.stat 误判为删除
{
  const code = extractCallback(appSrc, 'const pruneMissingTabs = useCallback(');
  const state = { tabs: [
    { path: '~typescript/lib.es5.d.ts', kind: 'file' },
    { path: '~external/usr/include/stdio.h', kind: 'file' },
    { path: 'types/globals.d.ts', external: true, kind: 'file' },
    { path: 'src/a.ts', kind: 'file' },
  ] };
  const statPaths = [];
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabs: state.tabs, tabsRef: { current: state.tabs }, sessionGenerationRef: { current: 1 },
    G: { projectRoot: '/projA', api: async (method, params) => {
      if (method !== 'fs.stat') throw new Error(method);
      statPaths.push(params.path);
      if (params.path === 'src/a.ts') return {};
      throw Object.assign(new Error('missing'), { code: 'not-found' });
    } },
    dropEditorBuffer: () => {},
    setTabs: (value) => { state.tabs = typeof value === 'function' ? value(state.tabs) : value },
    setActivePath: () => {}, showBanner: () => {},
  });
  const prune = vm.runInNewContext(`(${code})`, ctx);
  await prune();
  check('prune 跳过 external/tilde 标签', statPaths.join('|') === 'src/a.ts' && state.tabs.length === 4, JSON.stringify({ statPaths, paths: state.tabs.map((tab) => tab.path) }));
}

// 14b. pruneMissingTabs: stat 往返期间刚改脏的标签不能被当成外部删除清掉
{
  const code = extractCallback(appSrc, 'const pruneMissingTabs = useCallback(');
  const tab = { path: 'src/a.ts', kind: 'file', identity: 1 };
  const state = { tabs: [tab], dropped: [] };
  const ctx = vm.createContext({
    project: { root: '/projA' }, tabs: state.tabs, tabsRef: { current: state.tabs }, sessionGenerationRef: { current: 1 },
    G: { projectRoot: '/projA', api: async (method) => {
      if (method !== 'fs.stat') throw new Error(method);
      tab.dirty = true;
      throw Object.assign(new Error('missing'), { code: 'not-found' });
    } },
    dropEditorBuffer: (path) => state.dropped.push(path),
    setTabs: (value) => { state.tabs = typeof value === 'function' ? value(state.tabs) : value; ctx.tabsRef.current = state.tabs; },
    setActivePath: () => {}, showBanner: () => {},
  });
  const prune = vm.runInNewContext(`(${code})`, ctx);
  await prune();
  check('prune stat 往返间刚变脏的标签保留且不丢缓冲', state.tabs.length === 1 && state.tabs[0] === tab && state.dropped.length === 0, JSON.stringify({ paths: state.tabs.map((t) => t.path), dropped: state.dropped }));
}

// 15. 异步开标签：切工作区后旧响应不能把标签写进新项目
{
  const makeEnv = (code) => {
    const state = { tabs: [], activePath: null, banners: [], timers: [], emits: [] };
    const pending = [];
    const G = {
      projectRoot: '/projA',
      api: (method, params) => new Promise((resolve) => { pending.push({ method, params, resolve }) }),
      errorText: (error) => String(error?.message ?? error),
      basename: (path) => String(path).split('/').pop(),
      languageOfPath: () => 'typescript',
      bus: { emit: (event, payload) => state.emits.push({ event, payload }) },
      isWindowsPlatform: () => false,
    };
    const ctx = vm.createContext({
      project: { root: '/projA' }, sessionGenerationRef: { current: 1 },
      G, tabs: state.tabs, tabsRef: { current: state.tabs }, tabIdentityRef: { current: 0 },
      setTabs: (value) => { state.tabs = typeof value === 'function' ? value(state.tabs) : value },
      setActivePath: (value) => { state.activePath = typeof value === 'function' ? value(state.activePath) : value },
      setBanner: (value) => state.banners.push(value),
      flushBuffersRef: { current: () => {} }, dropEditorBuffer: () => {},
      refreshGit: () => {}, setGitRefreshToken: () => {}, setRefreshToken: () => {}, t: (key) => key,
      window: { setTimeout: (fn) => { state.timers.push(fn); return state.timers.length }, clearTimeout: () => {} },
    });
    return { ctx, fn: vm.runInNewContext(`(${code})`, ctx), pending, state };
  };
  const staleCase = async (name, callbackName, invoke, expectedCalls, responses) => {
    const env = makeEnv(extractCallback(appSrc, `const ${callbackName} = useCallback(`));
    const promise = invoke(env.fn);
    /* 源码是顺序 await，同一时刻只有一个 pending；「读取期间切工作区」要在任何响应 resolve 之前发生 */
    env.ctx.G.projectRoot = '/projB';
    env.ctx.sessionGenerationRef.current = 2;
    let calls = 0;
    for (let i = 0; i < 20; i += 1) {
      const next = env.pending.shift();
      if (next === undefined) break;
      calls += 1;
      next.resolve(responses[next.method]);
      await tick();
    }
    check(`${name} 发起异步读取`, calls === expectedCalls, `${calls}/${expectedCalls}`);
    await promise;
    check(`${name} 切工作区后旧响应被丢弃`, env.state.tabs.length === 0 && env.state.activePath === null && env.state.timers.length === 0, JSON.stringify({ tabs: env.state.tabs, activePath: env.state.activePath, timers: env.state.timers.length, banners: env.state.banners }));
  };
  await staleCase('Git diff', 'openDiffForChange', (fn) => fn({ path: 'src/a.ts', staged: false }, {}), 3, {
    'fs.read': { content: 'B', revision: 'r1', language: 'typescript', size: 1 },
    'git.show': { text: 'A' }, 'git.diff': { hunks: [] },
  });
  await staleCase('commit file', 'openCommitFile', (fn) => fn({ hash: 'abcdef1234567890', short: 'abcdef1' }, { path: 'src/a.ts' }, null), 2, {
    'git.fileVersion': { text: 'A' },
  });
  await staleCase('compare', 'compareFiles', (fn) => fn('a.ts', 'b.ts'), 2, {
    'fs.read': { content: 'X', revision: 'rx', language: 'typescript', size: 1 },
  });
  await staleCase('AI turn diff', 'openAiTurnDiff', (fn) => fn({ turnId: 't1' }, { path: 'src/a.ts' }), 1, {
    'ai.turnDiff': { left: 'A', right: 'B' },
  });
  await staleCase('external definition', 'openExternalTab', (fn) => fn({ source: 'lsp', absolutePath: '/sdk/a.py', root: '/projA', line: 1, column: 1 }), 1, {
    'lsp.readExternal': { content: 'print(1)', language: 'python', name: 'a.py' },
  });
}

// 16. useSplitter: 拖拽中卸载必须移除 window 监听、取消帧并复位拖拽标记
{
  const code = extractBracedFunction(appSrc, appSrc.indexOf('G.useSplitter = function useSplitter('));
  const listeners = { mousemove: new Set(), mouseup: new Set(), blur: new Set() };
  const cancelled = [];
  let frame = 0;
  const windowStub = {
    addEventListener: (type, fn) => listeners[type].add(fn),
    removeEventListener: (type, fn) => listeners[type].delete(fn),
    setTimeout: (fn) => { frame = fn; return 1 }, clearTimeout: () => {},
  };
  const documentStub = { documentElement: { style: { setProperty: () => {} } }, body: { style: {} }, querySelector: () => null };
  const G = { bus: { emit: () => {} }, __ideSplitterDragging: false };
  const h = createMiniReact();
  const ctx = vm.createContext({
    G, React: h.React, ...h.React, window: windowStub, document: documentStub,
    localStorage: { getItem: () => null, setItem: () => {} },
    requestAnimationFrame: (fn) => { frame = fn; return 7 },
    cancelAnimationFrame: (id) => cancelled.push(id), console,
  });
  vm.runInContext(code, ctx);
  const hook = h.mount(() => G.useSplitter({ initial: 200, min: 100, max: 400, cssVar: '--x' }));
  hook[1]({ button: 0, clientX: 0, preventDefault() {}, currentTarget: { setAttribute() {}, removeAttribute() {} } });
  for (const fn of listeners.mousemove) fn({ clientX: 10 });
  check('splitter 拖拽安装监听与帧', listeners.mousemove.size === 1 && G.__ideSplitterDragging === true && cancelled.length === 0, JSON.stringify({ listeners: [...listeners.mousemove].length, dragging: G.__ideSplitterDragging }));
  h.unmount();
  check('splitter 卸载移除监听/取消帧/复位标记', listeners.mousemove.size === 0 && listeners.mouseup.size === 0 && listeners.blur.size === 0 && G.__ideSplitterDragging === false && cancelled.length === 1, JSON.stringify({ sizes: [listeners.mousemove.size, listeners.mouseup.size, listeners.blur.size], cancelled, dragging: G.__ideSplitterDragging }));
}

// 17. pruneMissingTabs: 旧根/旧代次的迟到 fs.stat 不能清理新根标签或新标签缓冲；同路径新标签也不受旧标签 identity 影响
{
  const code = extractCallback(appSrc, 'const pruneMissingTabs = useCallback(');
  const make = () => {
    const state = { tabs: [{ path: 'src/a.ts', identity: 1 }], activePath: 'src/a.ts', dropped: [], setTabsCalls: 0 };
    const pending = [];
    const G = {
      projectRoot: '/projA',
      api: (method, params) => new Promise((resolve, reject) => pending.push({ method, params, resolve, reject })),
    };
    const ctx = vm.createContext({
      project: { root: '/projA' }, tabs: state.tabs, tabsRef: { current: state.tabs }, sessionGenerationRef: { current: 1 },
      G, dropEditorBuffer: (path) => state.dropped.push(path), showBanner: () => {},
      setTabs: (value) => { state.setTabsCalls += 1; state.tabs = typeof value === 'function' ? value(state.tabs) : value; ctx.tabsRef.current = state.tabs; },
      setActivePath: (value) => { state.activePath = typeof value === 'function' ? value(state.activePath) : value; },
    });
    return { ctx, state, pending, fn: vm.runInNewContext(`(${code})`, ctx) };
  };
  const missing = () => Object.assign(new Error('missing'), { code: 'not-found' });

  const staleRoot = make();
  const p1 = staleRoot.fn();
  staleRoot.ctx.G.projectRoot = '/projB';
  staleRoot.ctx.sessionGenerationRef.current = 2;
  staleRoot.state.tabs = [{ path: 'src/a.ts', identity: 2 }];
  staleRoot.ctx.tabs = staleRoot.state.tabs;
  staleRoot.ctx.tabsRef.current = staleRoot.state.tabs;
  staleRoot.pending[0].reject(missing());
  await p1;
  check('prune 切根后旧响应不删新根标签/缓冲/activePath', staleRoot.state.setTabsCalls === 0 && staleRoot.state.tabs.length === 1 && staleRoot.state.tabs[0].identity === 2 && staleRoot.state.dropped.length === 0 && staleRoot.state.activePath === 'src/a.ts', JSON.stringify(staleRoot.state));

  const sameRoot = make();
  const p2 = sameRoot.fn();
  sameRoot.state.tabs = [{ path: 'src/a.ts', identity: 2 }];
  /* 模拟 React 尚未提交新标签：闭包 tabs 与 tabsRef 都仍是旧 identity 1，只有 setTabs 的 updater 能看到新标签 */
  sameRoot.pending[0].reject(missing());
  await p2;
  check('prune 同根只清理发起时 identity 的标签，保留同路径新标签', sameRoot.state.tabs.length === 1 && sameRoot.state.tabs[0].identity === 2 && sameRoot.state.dropped.length === 0 && sameRoot.state.activePath === 'src/a.ts', JSON.stringify(sameRoot.state));
}

// 18. refreshGit: 切根后新根可立即发起请求；旧请求的 reject/finally 不清新根状态或 in-flight owner
{
  const code = extractCallback(appSrc, 'const refreshGit = useCallback(');
  const state = { status: null, refreshTokens: 0, gitTokens: 0, statusWrites: 0 };
  const pending = [];
  const G = {
    projectRoot: '/projA',
    api: (method, params) => new Promise((resolve, reject) => pending.push({ method, params, resolve, reject })),
  };
  const ctx = vm.createContext({
    project: { root: '/projA', isGit: true }, G, sessionGenerationRef: { current: 1 },
    gitInFlightRef: { current: null }, gitSignatureRef: { current: '' },
    uiRef: { current: { sidebarOpen: false, view: 'explorer' } }, gitSelfTokenRef: { current: false },
    setGitStatus: (value) => { state.status = value; state.statusWrites += 1; },
    setRefreshToken: () => { state.refreshTokens += 1; }, setGitRefreshToken: () => { state.gitTokens += 1; },
  });
  const refreshGit = vm.runInNewContext(`(${code})`, ctx);
  const statusA = refreshGit();
  ctx.G.projectRoot = '/projB';
  ctx.sessionGenerationRef.current = 2;
  ctx.project = { root: '/projB', isGit: true };
  const statusB = refreshGit();
  check('refreshGit 切根后立即为新根发起 git.status', pending.length === 2 && pending[0].params.root === '/projA' && pending[1].params.root === '/projB', JSON.stringify(pending.map((p) => p.params.root)));
  pending[1].resolve({ branch: 'B', changes: [] });
  await statusB;
  pending[0].reject(new Error('old root failed'));
  await statusA;
  check('refreshGit 旧根失败不清新根状态', state.status?.branch === 'B', JSON.stringify(state.status));

  ctx.G.projectRoot = '/projC';
  ctx.sessionGenerationRef.current = 3;
  ctx.project = { root: '/projC', isGit: true };
  const statusB2 = refreshGit();
  ctx.G.projectRoot = '/projD';
  ctx.sessionGenerationRef.current = 4;
  ctx.project = { root: '/projD', isGit: true };
  const statusC = refreshGit();
  pending[2].reject(new Error('B failed late'));
  await statusB2;
  check('refreshGit 旧根 finally 不清新根 in-flight owner', ctx.gitInFlightRef.current?.root === '/projD', JSON.stringify(ctx.gitInFlightRef.current));
  pending[3].resolve({ branch: 'D', changes: [] });
  await statusC;
  check('refreshGit 新根请求完成后写入新根状态', state.status?.branch === 'D', JSON.stringify(state.status));
}

// 19. deleteEntry: 旧根 fs.trash 返回不得清理新根同名标签、缓冲、activePath 或刷新当前根
{
  const code = extractCallback(appSrc, 'const deleteEntry = useCallback(');
  const state = { tabs: [{ path: 'src/a.ts', identity: 1 }], activePath: 'src/a.ts', dropped: [], refreshGitCalls: 0, refreshTokens: 0, banners: [], changed: 0 };
  const pending = [];
  const G = {
    projectRoot: '/projA',
    api: (method, params) => new Promise((resolve, reject) => pending.push({ method, params, resolve, reject })),
    bufferPathsToDrop: (tabs, removedPath) => tabs.filter((tab) => tab.path === removedPath || tab.path.startsWith(`${removedPath}/`)).map((tab) => tab.path),
  };
  const ctx = vm.createContext({
    project: { root: '/projA' }, G, sessionGenerationRef: { current: 1 }, tabsRef: { current: state.tabs },
    dropEditorBuffer: (path) => state.dropped.push(path),
    setTabs: (value) => { state.tabs = typeof value === 'function' ? value(state.tabs) : value; ctx.tabsRef.current = state.tabs; },
    setActivePath: (value) => { state.activePath = typeof value === 'function' ? value(state.activePath) : value; },
    setBanner: (value) => state.banners.push(value), setRefreshToken: () => { state.refreshTokens += 1; }, setGitRefreshToken: () => { state.refreshTokens += 1; },
    refreshGit: () => { state.refreshGitCalls += 1; }, props: { onChanged: () => { state.changed += 1; } },
  });
  const deleteEntry = vm.runInNewContext(`(${code})`, ctx);
  const task = deleteEntry('src/a.ts');
  ctx.G.projectRoot = '/projB';
  ctx.sessionGenerationRef.current = 2;
  state.tabs = [{ path: 'src/a.ts', identity: 2 }];
  ctx.tabsRef.current = state.tabs;
  pending[0].resolve({ path: 'src/a.ts' });
  await task;
  check('deleteEntry 旧根返回不清新根标签/缓冲/activePath/刷新', state.tabs.length === 1 && state.tabs[0].identity === 2 && state.dropped.length === 0 && state.activePath === 'src/a.ts' && state.refreshGitCalls === 0 && state.refreshTokens === 0 && state.changed === 0 && state.banners.length === 0, JSON.stringify(state));
}

// 19b. deleteEntry: 删除脏文件前先把未保存内容备份成草稿，再丢缓冲
{
  const code = extractCallback(appSrc, 'const deleteEntry = useCallback(');
  const state = { tabs: [{ path: 'src/a.ts', identity: 1, dirty: true }], dropped: [], backups: [] };
  const ctx = vm.createContext({
    project: { root: '/projA' },
    G: {
      projectRoot: '/projA',
      api: async (method) => { if (method !== 'fs.trash') throw new Error(method); return { path: 'src/a.ts' } },
      errorText: (error) => String(error?.message ?? error),
      bufferPathsToDrop: (tabs, removedPath) => tabs.filter((tab) => tab.path === removedPath || tab.path.startsWith(`${removedPath}/`)).map((tab) => tab.path),
    },
    sessionGenerationRef: { current: 1 }, tabsRef: { current: state.tabs },
    backupDraftNowRef: { current: (path) => state.backups.push(path) },
    releaseLspDocument: () => {},
    dropEditorBuffer: (path) => state.dropped.push(path),
    setTabs: (value) => { state.tabs = typeof value === 'function' ? value(state.tabs) : value; ctx.tabsRef.current = state.tabs },
    setActivePath: () => {}, setBanner: () => {}, setRefreshToken: () => {}, setGitRefreshToken: () => {},
    refreshGit: () => {}, props: { onChanged: () => {} },
  });
  const deleteEntry = vm.runInNewContext(`(${code})`, ctx);
  await deleteEntry('src/a.ts');
  check('deleteEntry 删除脏文件前备份草稿', state.backups.length === 1 && state.backups[0] === 'src/a.ts', JSON.stringify(state.backups));
  check('deleteEntry 备份后仍按原顺序丢弃缓冲与标签', state.dropped.length === 1 && state.tabs.length === 0);
}

// 20. submitModal: 旧根的文件操作返回后不得移动/清理/打开新根标签或刷新当前根
{
  const code = extractCallback(appSrc, 'const submitModal = useCallback(');
  const make = (modal) => {
    const state = { tabs: [{ path: 'src/a.ts', identity: 1 }], dropped: [], backups: [], moved: 0, treeChanged: 0, opened: [], modalPending: [] };
    const pending = [];
    const G = {
      projectRoot: '/projA',
      api: (method, params) => new Promise((resolve, reject) => pending.push({ method, params, resolve, reject })),
      joinPath: (a, b) => [a, b].filter(Boolean).join('/'),
      dirname: (p) => String(p).split('/').slice(0, -1).join('/'),
      bufferPathsToDrop: (tabs, removedPath) => tabs.filter((tab) => tab.path === removedPath || tab.path.startsWith(`${removedPath}/`)).map((tab) => tab.path),
    };
    const ctx = vm.createContext({
      modal, project: { root: '/projA' }, activePath: 'src/a.ts', G, sessionGenerationRef: { current: 1 }, tabsRef: { current: state.tabs },
      t: (key) => key, dirname: (p) => String(p).split('/').slice(0, -1).join('/'),
      backupDraftNowRef: { current: (path) => state.backups.push(path) },
      setModalPending: (value) => state.modalPending.push(value), setModalError: () => {}, setModal: () => {},
      afterTreeChange: () => { state.treeChanged += 1; }, moveOpenPaths: () => { state.moved += 1; },
      dropEditorBuffer: (path) => state.dropped.push(path),
      setTabs: (value) => { state.tabs = typeof value === 'function' ? value(state.tabs) : value; ctx.tabsRef.current = state.tabs; },
      setActivePath: () => {}, openFile: (path) => { state.opened.push(path); },
      openProjectPath: async () => {}, applyProject: async () => true, closeTab: () => {},
    });
    return { ctx, state, pending, fn: vm.runInNewContext(`(${code})`, ctx) };
  };
  const rename = make({ type: 'rename', path: 'src/a.ts' });
  const renameTask = rename.fn('b.ts');
  rename.ctx.G.projectRoot = '/projB';
  rename.ctx.sessionGenerationRef.current = 2;
  rename.state.tabs = [{ path: 'src/a.ts', identity: 2 }];
  rename.ctx.tabsRef.current = rename.state.tabs;
  rename.pending[0].resolve({});
  await renameTask;
  check('submitModal rename 旧根返回不移动新根标签/缓冲或刷新', rename.state.tabs[0].path === 'src/a.ts' && rename.state.moved === 0 && rename.state.treeChanged === 0 && rename.state.dropped.length === 0, JSON.stringify(rename.state));

  const create = make({ type: 'newFile', dir: 'src' });
  const createTask = create.fn('new.ts');
  create.ctx.G.projectRoot = '/projB';
  create.ctx.sessionGenerationRef.current = 2;
  create.pending[0].resolve({});
  await createTask;
  check('submitModal newFile 旧根返回不在新根 openFile/刷新', create.state.opened.length === 0 && create.state.treeChanged === 0, JSON.stringify(create.state));

  const del = make({ type: 'delete', path: 'src/a.ts' });
  const delTask = del.fn('');
  del.ctx.G.projectRoot = '/projB';
  del.ctx.sessionGenerationRef.current = 2;
  del.state.tabs = [{ path: 'src/a.ts', identity: 2 }];
  del.ctx.tabsRef.current = del.state.tabs;
  del.pending[0].resolve({});
  await delTask;
  check('submitModal delete 旧根返回不清新根标签/缓冲或刷新', del.state.tabs.length === 1 && del.state.tabs[0].identity === 2 && del.state.dropped.length === 0 && del.state.treeChanged === 0, JSON.stringify(del.state));

  /* 同一个根内删掉脏标签：先备份草稿再丢缓冲，删除本身仍成功 */
  const delDirty = make({ type: 'delete', path: 'src/a.ts' });
  delDirty.state.tabs = [{ path: 'src/a.ts', identity: 1, dirty: true }];
  delDirty.ctx.tabsRef.current = delDirty.state.tabs;
  const dirtyTask = delDirty.fn('');
  delDirty.pending[0].resolve({});
  await dirtyTask;
  check('submitModal delete 删脏标签前备份草稿后继续删除', delDirty.state.backups.length === 1 && delDirty.state.backups[0] === 'src/a.ts'
    && delDirty.state.dropped.length === 1 && delDirty.state.tabs.length === 0 && delDirty.state.treeChanged === 1, JSON.stringify(delDirty.state));
}

// 21. AiTurnsPanel: 旧根 restore 返回不刷新旧根、不写新面板、不调 onRestored、不清新根的 pending
{
  const env = mountComponent(sliceComponent(panelsSrc, 'AiTurnsPanel', 'GitRepoDetail'), 'AiTurnsPanel');
  const pending = [];
  env.G.api = (method, params) => new Promise((resolve, reject) => pending.push({ method, params, resolve, reject }));
  env.ctx.window.confirm = () => true;
  let restored = 0;
  const turnState = (turnId, path) => ({ active: [], history: [{ turnId, startedAt: '2026-01-01T00:00:00Z', status: 'done', files: [{ path, status: 'M', restored: false }] }] });
  let props = { root: '/projA', onRestored: () => { restored += 1; } };
  env.mount(props);
  check('AiTurnsPanel 首次请求旧根 turnState', pending.length === 1 && pending[0].params.root === '/projA');
  pending[0].resolve(turnState('tA', 'src/a.ts'));
  await tick(); env.h.flush();
  let tree = env.h.update(props);
  find(tree, (n) => n.type === 'Button' && textOf(n) === 'ai.restoreAll').props.onClick();
  const restoreCall = pending.find((p) => p.method === 'ai.turnRestore');
  check('AiTurnsPanel 修复触发旧根 turnRestore', restoreCall?.params.root === '/projA' && restoreCall?.params.turnId === 'tA');
  props = { ...props, root: '/projB' };
  env.h.update(props);
  const stateB = pending.filter((p) => p.method === 'ai.turnState' && p.params.root === '/projB').at(-1);
  check('AiTurnsPanel 切根后为新根请求 turnState', stateB !== undefined);
  stateB.resolve(turnState('tB', 'src/b.ts'));
  await tick(); env.h.flush();
  find(env.h.update(props), (n) => n.type === 'Button' && textOf(n) === 'ai.restoreAll').props.onClick();
  const stateBCount = pending.filter((p) => p.method === 'ai.turnState' && p.params.root === '/projB').length;
  restoreCall.resolve({});
  await tick(); await tick(); env.h.flush();
  tree = env.h.update(props);
  check('AiTurnsPanel 旧根 restore 返回不写旧根状态/不调 onRestored', restored === 0 && pending.filter((p) => p.method === 'ai.turnState' && p.params.root === '/projA').length === 1 && pending.filter((p) => p.method === 'ai.turnState' && p.params.root === '/projB').length === stateBCount, JSON.stringify({ restored, calls: pending.map((p) => `${p.method}:${p.params.root}`) }));
  const restoreBButton = find(tree, (n) => n.type === 'Button' && textOf(n) === 'ai.restoreAll');
  check('AiTurnsPanel 旧根 restore finally 不清新根 pending', restoreBButton?.props.disabled === true, JSON.stringify(restoreBButton?.props));
  check('AiTurnsPanel 新面板仍显示 B 的回合', textOf(tree).includes('src/b.ts') && !textOf(tree).includes('src/a.ts'), textOf(tree));
  const restoreB = pending.filter((p) => p.method === 'ai.turnRestore' && p.params.root === '/projB').at(-1);
  if (restoreB) restoreB.resolve({});
  await tick(); await tick(); env.h.flush();
}

// 22. SshPanel: 旧 ssh.hosts 响应（成功或失败）不得覆盖最新请求结果
{
  const env = mountComponent(sliceComponent(panelsSrc, 'SshPanel', 'ProblemsPanel'), 'SshPanel');
  const pending = [];
  env.G.api = (method) => new Promise((resolve, reject) => pending.push({ method, resolve, reject }));
  const props = { refreshToken: 0, onConnect() {} };
  env.mount(props);
  check('SshPanel 首次请求 ssh.hosts', pending.length === 1 && pending[0].method === 'ssh.hosts');
  let tree = env.h.update(props);
  find(tree, (n) => n.type === 'IconButton' && n.props.title === 'ssh.refresh').props.onClick();
  check('SshPanel 手动刷新发起第二个 ssh.hosts', pending.length === 2);
  pending[1].resolve({ hosts: [{ alias: 'hostB', host: 'b.example' }], available: true });
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('SshPanel 新响应先返回显示新主机', textOf(tree).includes('hostB'), textOf(tree));
  pending[0].reject(new Error('old ssh failure'));
  await tick(); env.h.flush();
  tree = env.h.update(props);
  check('SshPanel 旧响应失败不覆盖新主机/不显示旧错误', textOf(tree).includes('hostB') && !textOf(tree).includes('old ssh failure'), textOf(tree));
}

// 22b. SshPanel 主机行：键盘/读屏可达（role=button + Enter/Space 触发 onConnect）
{
  const env = mountComponent(sliceComponent(panelsSrc, 'SshPanel', 'ProblemsPanel'), 'SshPanel');
  env.G.api = async (method) => {
    if (method === 'ssh.hosts') {
      return { hosts: [{ alias: 'hostK', host: 'k.example', user: 'u', port: 22 }], available: true, binary: '/usr/bin/ssh' };
    }
    throw new Error(`unexpected api ${method}`);
  };
  const connects = [];
  const props = { refreshToken: 0, onConnect: (alias, binary) => connects.push({ alias, binary }) };
  env.mount(props); await tick(); env.h.flush();
  const tree = env.h.update(props);
  const row = find(tree, (n) => n.type === 'div' && n.props.className === 'ide-ssh-host');
  check('SSH 主机行带 button 语义与可聚焦入口', row?.props?.role === 'button' && row?.props?.tabIndex === 0, JSON.stringify(row?.props));
  row?.props?.onKeyDown({ key: 'Enter', preventDefault() {} });
  check('SSH 主机行 Enter 触发连接', connects.length === 1 && connects[0].alias === 'hostK' && connects[0].binary === '/usr/bin/ssh', JSON.stringify(connects));
  row?.props?.onKeyDown({ key: ' ', preventDefault() {} });
  check('SSH 主机行 Space 触发连接', connects.length === 2 && connects[1].alias === 'hostK', JSON.stringify(connects));
}

// 22c. startNewSessionInWorkspace：列表返回前项目切走必须放弃；pin 以最新项目为准
{
  const makeEnv = () => {
    const pending = [];
    const started = [];
    const state = { banner: '', pin: false, project: { root: '/projA' } };
    const projectRef = { current: state.project };
    const service = { startSession: (id) => started.push(id) };
    const G = {
      api: (method, params) => new Promise((resolve, reject) => pending.push({ method, params, resolve, reject })),
      sameWorkspacePath: (a, b) => String(a ?? '').replace(/\/+$/u, '') === String(b ?? '').replace(/\/+$/u, ''),
      errorText: (error) => String(error?.message ?? error),
      t: (key) => key,
    };
    const ctx = vm.createContext({
      projectRef,
      setBanner: (value) => { state.banner = value; },
      sessionPinnedRef: { get current() { return state.pin; }, set current(v) { state.pin = v; } },
      workspaceService: () => service,
      G,
    });
    const fn = vm.runInNewContext(`(${extractUseCallback(appSrc, 'startNewSessionInWorkspace')})`, ctx);
    return { pending, started, state, projectRef, fn };
  };

  // 1) await 期间项目切到 B：放弃此次新建
  {
    const env = makeEnv();
    env.fn('/projB');
    check('新建会话先向 Host 拉取工作区列表', env.pending.length === 1 && env.pending[0].method === 'workspaces.list');
    env.projectRef.current = { root: '/projB' };
    env.pending[0].resolve({ workspaces: [{ id: 'wB', path: '/projB' }] });
    await tick(); await tick();
    check('列表返回前项目已切走则放弃新建', env.started.length === 0 && env.state.pin === false, JSON.stringify({ started: env.started, pin: env.state.pin }));
  }

  // 2) 项目未变：按弹窗选中的工作区建会话，跨工作区 pin 住
  {
    const env = makeEnv();
    env.fn('/projB');
    env.pending[0].resolve({ workspaces: [{ id: 'wB', path: '/projB' }] });
    await tick(); await tick();
    check('跨工作区新建落到选中的工作区 id', env.started.length === 1 && env.started[0] === 'wB', JSON.stringify(env.started));
    check('跨工作区新建后 pin 住避免项目自动跟随', env.state.pin === true, JSON.stringify(env.state.pin));
  }

  // 3) 选中工作区就是当前项目：不 pin
  {
    const env = makeEnv();
    env.fn('/projA');
    env.pending[0].resolve({ workspaces: [{ id: 'wA', path: '/projA' }] });
    await tick(); await tick();
    check('同工作区新建不 pin', env.started.length === 1 && env.started[0] === 'wA' && env.state.pin === false, JSON.stringify({ started: env.started, pin: env.state.pin }));
  }
}

// 23. Explorer moveEntries: 切根后旧 fs.rename 返回不调用 onMoved/onChanged，不改新根状态
{
  const env = mountComponent(sliceComponent(panelsSrc, 'Explorer', 'SearchPanel'), 'Explorer');
  env.G.useProblems = () => ({});
  env.G.explorerBuildRows = () => [{ key: 'src/a.ts', type: 'entry', entry: { path: 'src/a.ts', name: 'a.ts', kind: 'file' }, depth: 0, isDir: false, isExpanded: false }];
  env.G.explorerVirtualRange = (total) => (total > 0 ? { start: 0, end: 1 } : { start: 0, end: 0 });
  env.G.createKeyedRefreshQueue = (fetchDir) => (...args) => fetchDir(...args);
  env.G.useExplorerMenuFocus = () => {};
  class ElementMock {
    constructor(attrs) { this.attrs = attrs; }
    closest(sel) { return sel === '[data-edrv-path]' && this.attrs ? this : null; }
    getAttribute(name) { return this.attrs?.[name] ?? null; }
  }
  env.ctx.Element = ElementMock;
  env.ctx.document = { addEventListener() {}, removeEventListener() {} };
  env.ctx.IDE_EXPLORER_MOVE_TYPE = 'application/x-ide-explorer-move';
  const pending = [];
  env.G.api = (method, params) => new Promise((resolve, reject) => {
    if (method === 'fs.rename') pending.push({ method, params, resolve, reject });
    else resolve({ entries: [] });
  });
  let moved = 0;
  let changed = 0;
  let props = { root: '/projA', activePath: null, refreshToken: 0, gitStatuses: {}, onMoved: () => { moved += 1; }, onChanged: () => { changed += 1; } };
  env.mount(props);
  await tick(); env.h.flush();
  let tree = env.h.update(props);
  const rowNode = find(tree, (n) => n.type === 'button' && n.props.className === 'ide-tree-row');
  check('Explorer 渲染拖动源行', rowNode !== undefined);
  rowNode.props.onDragStart({ dataTransfer: { effectAllowed: '', setData() {} } });
  tree = env.h.update(props);
  tree.props.onDrop({
    dataTransfer: { types: ['application/x-ide-explorer-move'] },
    target: new ElementMock({ 'data-edrv-path': 'dest', 'data-kind': 'dir' }),
    preventDefault() {}, stopPropagation() {},
  });
  check('Explorer 拖放发起 fs.rename', pending.length === 1 && pending[0].params.root === '/projA' && pending[0].params.nextPath === 'dest/a.ts', JSON.stringify(pending[0]?.params));
  props = { ...props, root: '/projB' };
  env.h.update(props);
  pending[0].resolve({});
  await tick(); await tick(); env.h.flush();
  env.h.update(props);
  check('Explorer 切根后旧 rename 返回不调用 onMoved/onChanged', moved === 0 && changed === 0, JSON.stringify({ moved, changed }));
}

// 24. useModalFocus: 打开后聚焦 dialog 内首项、Tab/Shift+Tab 循环、关闭后归还触发控件
{
  const code = extractBracedFunction(appSrc, appSrc.indexOf('G.useModalFocus = function useModalFocus('));
  let focusedName = '';
  let doc = null;
  const makeNode = (name) => ({ name, hidden: false, focus() { focusedName = name; doc.activeElement = this; } });
  const trigger = makeNode('trigger');
  const first = makeNode('first');
  const last = makeNode('last');
  const nodes = [first, last];
  doc = { activeElement: trigger, contains(node) { return node === trigger || nodes.includes(node); } };
  const keyListeners = [];
  const dialog = {
    ownerDocument: doc,
    contains(node) { return nodes.includes(node); },
    querySelectorAll() { return nodes; },
    addEventListener(type, fn) { if (type === 'keydown') keyListeners.push(fn); },
    removeEventListener(type, fn) { const at = keyListeners.indexOf(fn); if (at >= 0) keyListeners.splice(at, 1); },
  };
  const host = { querySelector(selector) { return selector === '.ide-modal' ? dialog : null; } };
  const G = {};
  G.modalFocusableElements = (container) => container === dialog ? nodes.filter((node) => node.hidden !== true) : [];
  G.trapModalTab = (container, event) => {
    if (event === null || event === undefined || event.key !== 'Tab') return false;
    const items = G.modalFocusableElements(container);
    if (items.length === 0) { event.preventDefault(); return true; }
    const index = items.indexOf(doc.activeElement);
    const backwards = event.shiftKey === true;
    const next = backwards ? (index <= 0 ? items.length - 1 : index - 1) : (index === -1 || index === items.length - 1 ? 0 : index + 1);
    event.preventDefault();
    items[next].focus();
    return true;
  };
  const timers = [];
  const windowStub = {
    setTimeout(fn) { timers.push({ fn, cancelled: false }); return timers.length; },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cancelled = true; },
  };
  const h = createMiniReact();
  const ctx = vm.createContext({ G, React: h.React, ...h.React, window: windowStub, document: doc, console });
  vm.runInContext(code, ctx);
  const containerRef = { current: host };
  h.mount((props) => { G.useModalFocus(props.active, containerRef, { selector: '.ide-modal' }); return null; }, { active: false });
  h.update({ active: true });
  check('弹窗焦点打开后挂载 Tab 监听并延迟聚焦', keyListeners.length === 1 && timers.length === 1 && focusedName === '', JSON.stringify({ listeners: keyListeners.length, timers: timers.length, focusedName }));
  timers[0].fn();
  check('弹窗焦点打开后位于 dialog 内首项', focusedName === 'first' && dialog.contains(doc.activeElement), focusedName);
  let prevented = 0;
  keyListeners[0]({ key: 'Tab', preventDefault() { prevented += 1; } });
  check('弹窗焦点 Tab 从首项移到下一项', focusedName === 'last' && prevented === 1, focusedName);
  keyListeners[0]({ key: 'Tab', preventDefault() { prevented += 1; } });
  check('弹窗焦点末项 Tab 循环回首项', focusedName === 'first' && prevented === 2, focusedName);
  keyListeners[0]({ key: 'Tab', shiftKey: true, preventDefault() { prevented += 1; } });
  check('弹窗焦点首项 Shift+Tab 循环回末项', focusedName === 'last' && prevented === 3, focusedName);
  h.update({ active: false });
  check('弹窗焦点关闭后归还触发控件并移除监听', focusedName === 'trigger' && timers[0].cancelled && keyListeners.length === 0, JSON.stringify({ focusedName, timers, listeners: keyListeners.length }));
}

// 25. Explorer 右键菜单：打开聚焦首项、方向键/Home/End 跳过 disabled、Esc 关闭并归还焦点
{
  const code = [
    extractBracedFunction(panelsSrc, panelsSrc.indexOf('G.explorerMenuItems = function explorerMenuItems(')),
    extractBracedFunction(panelsSrc, panelsSrc.indexOf('G.explorerMenuMove = function explorerMenuMove(')),
    extractBracedFunction(panelsSrc, panelsSrc.indexOf('G.useExplorerMenuFocus = function useExplorerMenuFocus(')),
  ].join('\n');
  let focusedName = '';
  let doc = null;
  const makeItem = (name, disabled) => ({ name, disabled: disabled === true, hidden: false, focus() { focusedName = name; doc.activeElement = this; } });
  const trigger = makeItem('trigger', false);
  const item1 = makeItem('item1', false);
  const item2 = makeItem('item2', false);
  const disabled = makeItem('disabled', true);
  const item3 = makeItem('item3', false);
  const items = [item1, item2, disabled, item3];
  const menuListeners = [];
  const menuNode = {
    ownerDocument: null,
    querySelectorAll(selector) {
      return selector.includes(':not([disabled])') ? items.filter((item) => !item.disabled) : items;
    },
    addEventListener(type, fn) { if (type === 'keydown') menuListeners.push(fn); },
    removeEventListener(type, fn) { const at = menuListeners.indexOf(fn); if (at >= 0) menuListeners.splice(at, 1); },
  };
  doc = { activeElement: trigger, contains(node) { return node === trigger || items.includes(node); } };
  menuNode.ownerDocument = doc;
  const timers = [];
  const windowStub = {
    setTimeout(fn) { timers.push({ fn, cancelled: false }); return timers.length; },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cancelled = true; },
  };
  const h = createMiniReact();
  const G = {};
  const ctx = vm.createContext({ G, React: h.React, ...h.React, window: windowStub, document: doc, console });
  vm.runInContext(code, ctx);
  const menuRef = { current: null };
  const triggerRef = { current: trigger };
  let setMenuExternal = null;
  let closeCalls = 0;
  const Comp = () => {
    const [menu, setMenu] = h.React.useState(null);
    setMenuExternal = setMenu;
    G.useExplorerMenuFocus(menu, menuRef, triggerRef, () => { closeCalls += 1; setMenu(null); });
    return null;
  };
  h.mount(Comp);
  menuRef.current = menuNode;
  setMenuExternal({});
  h.flush();
  check('Explorer 右键菜单打开后挂载键盘监听并延迟聚焦', menuListeners.length === 1 && timers.length === 1 && focusedName === '', JSON.stringify({ listeners: menuListeners.length, timers: timers.length, focusedName }));
  timers[0].fn();
  check('Explorer 右键菜单初始聚焦首个可用菜单项', focusedName === 'item1', focusedName);
  let prevented = 0;
  let stopped = 0;
  const press = (key) => {
    const event = { key, preventDefault() { prevented += 1; }, stopPropagation() { stopped += 1; } };
    for (const fn of [...menuListeners]) fn(event);
  };
  press('ArrowDown');
  check('Explorer 右键菜单 ArrowDown 移到下一可用项', focusedName === 'item2', focusedName);
  press('ArrowDown');
  check('Explorer 右键菜单方向键跳过 disabled 项', focusedName === 'item3', focusedName);
  press('ArrowDown');
  check('Explorer 右键菜单 ArrowDown 循环回首项', focusedName === 'item1', focusedName);
  press('ArrowUp');
  check('Explorer 右键菜单 ArrowUp 循环到末项', focusedName === 'item3', focusedName);
  press('Home');
  check('Explorer 右键菜单 Home 移到首项', focusedName === 'item1', focusedName);
  press('End');
  check('Explorer 右键菜单 End 移到末项', focusedName === 'item3', focusedName);
  const before = { prevented, stopped };
  press('Escape');
  h.flush();
  check('Explorer 右键菜单 Esc 关闭并归还触发控件焦点', closeCalls === 1 && focusedName === 'trigger' && prevented === before.prevented + 1 && stopped === before.stopped + 1 && menuListeners.length === 0 && timers[0].cancelled, JSON.stringify({ closeCalls, focusedName, prevented, stopped, listeners: menuListeners.length, timers }));
}

// 26. 焦点 helper 接线回归：四个弹窗接入通用 hook，Explorer 两处菜单均有 menu/menuitem 语义
{
  const modalWired = appSrc.includes("G.useModalFocus(modal !== null, modalHostRef, { selector: '.ide-modal' })")
    && appSrc.includes('G.useModalFocus(workspaceDialog !== null, workspaceDialogRef)')
    && appSrc.includes('G.useModalFocus(sessionsOpen === true, sessionsDialogRef)')
    && appSrc.includes('G.useModalFocus(aiTurnsOpen === true, aiTurnsDialogRef)')
    && appSrc.includes("ref: workspaceDialogRef")
    && appSrc.includes("ref: aiTurnsDialogRef")
    && appSrc.includes("ref: sessionsDialogRef");
  check('会话/AI回合/通用modal/workspace 四个弹窗接入焦点管理', modalWired);
  const menuWired = panelsSrc.includes('G.useExplorerMenuFocus(menu, menuRef, menuTriggerRef, () => setMenu(null))')
    && (panelsSrc.match(/role: 'menu'/g) ?? []).length >= 2
    && panelsSrc.includes("props.role ?? 'menuitem'");
  check('Explorer 右键菜单接入焦点/方向键并带 menu/menuitem 语义', menuWired);
}

// 27. 保存串行队列：同路径排队、异路径并行，且合并/普通/对比三处都经队列
{
  const code = extractUseCallback(appSrc, 'saveSerialized');
  const queue = { current: new Map() }
  const save = vm.runInNewContext(`(${code})`, { saveSerializedQueueRef: queue })
  let releaseA
  const started = []
  const first = save('/p/a.js', () => { started.push('a1'); return new Promise((r) => { releaseA = r }) })
  const samePath = save('/p/a.js', () => { started.push('a2'); return Promise.resolve() })
  const otherPath = save('/p/b.js', () => { started.push('b1'); return Promise.resolve() })
  await tick()
  check('保存队列：异路径立即开始', started.includes('b1'), JSON.stringify(started))
  check('保存队列：同路径第二个任务等待前一个完成', started.join(',') === 'a1,b1', JSON.stringify(started))
  releaseA()
  await Promise.all([first, samePath, otherPath])
  check('保存队列：前一个完成后同路径继续', started.join(',') === 'a1,b1,a2', JSON.stringify(started))
  check('保存队列：完成后清空条目', queue.current.size === 0, String(queue.current.size))
  const wrapped = appSrc.includes('saveSerialized(path, () => saveMergeTabDirect(path))')
    && appSrc.includes('saveSerialized(path, () => saveFileDirect(path, options))')
    && appSrc.includes('saveSerialized(path, () => saveCompareTabDirect(path))')
  check('普通/合并/对比保存三处都经 saveSerialized', wrapped)
}

const failed = results.filter((r) => !r.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`);
if (failed.length > 0) process.exitCode = 1;
