#!/usr/bin/env node
// 面板审计回归：搜索替换旧结果/快照绑定/防抖/切根、冲突重试暂存、AI 回合部分恢复失败刷新、Git 轮询代次。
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
    GitChangeRow: 'GitChangeRow', GitRepoDetail: 'GitRepoDetail', AiTurnsPanel: 'AiTurnsPanel', MenuItem: 'MenuItem', Empty: 'Empty',
    bus: { on: () => noop, emit: noop },
    portal: (node) => node,
    resolveConflictText: () => null,
    /* 真入口里由 50-panels/90-app 定义；这里只挂载面板组件。 */
    useModalFocus: noop,
    useExplorerMenuFocus: noop,
    setVisibleInterval: (fn) => { window.setInterval(fn); return noop },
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
    React: h.React,
    ...h.React,
  });
  vm.runInContext(`${SEARCH_RENDER_HELPER}\n${componentText}\n;globalThis.__component = G.${name};`, ctx);
  const component = ctx.__component;
  return { h, G, ctx, timers, component, mount: (props) => h.mount(component, props), update: (props) => h.update(props) };
}

const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: !!condition });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${!condition && detail !== undefined ? ` :: ${detail}` : ''}`);
}

const searchTree = (tree, query) => ({ files: query === 'foo'
  ? [{ path: 'src/a.js', matches: [{ line: 1, column: 1, start: 0, end: 3, text: 'foo' }] }]
  : [{ path: 'src/b.js', matches: [{ line: 2, column: 1, start: 0, end: 3, text: 'bar' }, { line: 3, column: 1, start: 0, end: 3, text: 'bar' }] }],
  total: query === 'foo' ? 1 : 2, truncated: false });

// 1. SearchPanel: 输入变化立即作废旧结果，防抖期不显示/不能替换；ready 后按新条件执行
{
  const env = mountComponent(sliceComponent(panelsSrc, 'SearchPanel', 'GitRepoDetail'), 'SearchPanel');
  const searches = [];
  const replaces = [];
  env.G.api = async (method, params) => {
    if (method === 'fs.search') {
      searches.push(params);
      return searchTree(null, params.query);
    }
    if (method === 'fs.replace') { replaces.push(params); return { stale: false, replacedFiles: ['src/b.js'] }; }
    throw new Error(`unexpected api ${method}`);
  };
  let props = { root: '/projA', active: false, onBeforeReplace: async () => true, onFilesChanged: async () => {} };
  let tree = env.mount(props);
  find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input').props.onChange({ target: { value: 'foo' } });
  env.h.flush();
  const fooTimer = env.timers.filter((t) => t.ms === 320 && !t.cancelled).at(-1);
  fooTimer.fn();
  await tick(); await tick(); env.h.flush();
  tree = env.h.update(props);
  find(tree, (n) => n.props?.title === 'search.replaceToggle').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input').props.onChange({ target: { value: 'bar' } });
  env.h.flush(); tree = env.h.update(props);
  const oldVisibleBeforeDebounce = findAll(tree, (n) => typeof n === 'string' || typeof n === 'number').some((s) => String(s).includes('src/a.js'));
  const replaceBtn = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.replaceAll');
  check('SearchPanel 改 query 后防抖等待期间旧结果不显示', !oldVisibleBeforeDebounce, textOf(tree));
  check('SearchPanel 改 query 后防抖等待期间替换按钮禁用', replaceBtn?.props.disabled === true, JSON.stringify(replaceBtn?.props));
  if (replaceBtn && typeof replaceBtn.props.onClick === 'function') replaceBtn.props.onClick();
  env.h.flush(); tree = env.h.update(props);
  check('SearchPanel 改 query 后不能对旧结果发起替换确认', find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes') === undefined && replaces.length === 0);
  const barTimer = env.timers.filter((t) => t.ms === 320 && !t.cancelled).at(-1);
  barTimer.fn();
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  const readyBtn = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.replaceAll');
  check('SearchPanel 防抖结束只按新 query 搜索并恢复可替换', searches.at(-1)?.query === 'bar' && readyBtn?.props.disabled === false, JSON.stringify({ lastSearch: searches.at(-1)?.query, disabled: readyBtn?.props.disabled }));
  readyBtn.props.onClick();
  env.h.flush(); tree = env.h.update(props);
  check('SearchPanel 确认框显示新结果的数量', textOf(tree).includes('search.confirmReplace') && find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes') !== undefined, textOf(tree));
  find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes').props.onClick();
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('SearchPanel 确认后替换请求绑定新 query、快照选项与可见范围', replaces.length === 1 && replaces[0].query === 'bar' && replaces[0].root === '/projA' && replaces[0].options.caseSensitive === false && replaces[0].paths?.includes('src/b.js') === true && replaces[0].maxReplacements === 2, JSON.stringify(replaces));

  // 确认框绑定快照：换替换词后旧确认消失、新确认携带新替换词
  find(tree, (n) => n.props?.title === 'search.replaceToggle');
  const searchInputs = findAll(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input');
  const replaceInput = searchInputs[1];
  replaceInput.props.onChange({ target: { value: 'ZZZ' } });
  env.h.flush(); tree = env.h.update(props);
  const barBtn = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.replaceAll');
  barBtn.props.onClick();
  env.h.flush(); tree = env.h.update(props);
  check('SearchPanel 第二次确认框使用当前替换词并存在', find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes') !== undefined);
  replaceInput.props.onChange({ target: { value: 'YYY' } });
  env.h.flush(); tree = env.h.update(props);
  check('SearchPanel 替换词变化后旧确认框被清除', find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes') === undefined);
  find(tree, (n) => n.type === 'button' && textOf(n) === 'search.replaceAll').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes').props.onClick();
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('SearchPanel 重新确认后替换词快照使用最新输入', replaces.length === 2 && replaces[1].replacement === 'YYY' && replaces[1].query === 'bar', JSON.stringify(replaces.map((r) => ({ q: r.query, r: r.replacement }))));
}

// 2. SearchPanel: 确认框停留期间新搜索/结果数量变化，确认不能沿用旧计数
{
  const env = mountComponent(sliceComponent(panelsSrc, 'SearchPanel', 'GitRepoDetail'), 'SearchPanel');
  const replaces = [];
  let resolveSearch = null;
  let searchCount = 0;
  env.G.api = async (method, params) => {
    if (method === 'fs.search') {
      searchCount += 1;
      if (searchCount === 1) return searchTree(null, 'foo');
      return new Promise((resolve) => { resolveSearch = resolve; });
    }
    if (method === 'fs.replace') { replaces.push(params); return { stale: false, replacedFiles: [] }; }
    throw new Error(`unexpected api ${method}`);
  };
  const props = { root: '/projA', active: false, onBeforeReplace: async () => true, onFilesChanged: async () => {} };
  let tree = env.mount(props);
  const input = () => find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input');
  input().props.onChange({ target: { value: 'foo' } });
  env.h.flush();
  env.timers.filter((t) => t.ms === 320 && !t.cancelled).at(-1).fn();
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.props?.title === 'search.replaceToggle').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.type === 'button' && textOf(n) === 'search.replaceAll').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  const confirmYes = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes');
  // 同一 query 按 Enter 重新搜索（loading 中结果已作废）
  input().props.onKeyDown({ key: 'Enter', preventDefault() {}, metaKey: false, ctrlKey: false, isComposing: false });
  env.h.flush(); tree = env.h.update(props);
  const duringLoading = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes');
  (duringLoading ?? confirmYes).props.onClick();
  await tick(); env.h.flush();
  check('SearchPanel 新搜索 loading 期间旧确认不执行替换', replaces.length === 0, JSON.stringify(replaces));
  // 新结果数量变了：确认数 1 ≠ 新结果 2，仍拒绝
  resolveSearch({ files: [{ path: 'src/a.js', matches: [{ line: 1, column: 1, start: 0, end: 3, text: 'foo' }, { line: 2, column: 1, start: 0, end: 3, text: 'foo' }] }], total: 2, truncated: false });
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  const afterReady = find(tree, (n) => n.type === 'button' && textOf(n) === 'search.confirmYes');
  if (afterReady) afterReady.props.onClick();
  await tick(); await tick(); env.h.flush();
  check('SearchPanel 结果数量变化后旧确认不按旧计数替换', replaces.length === 0, JSON.stringify(replaces));
}

// 3. SearchPanel: 切换 root 清空输入并取消待执行定时器，不在新 root 自动重搜旧 query
{
  const env = mountComponent(sliceComponent(panelsSrc, 'SearchPanel', 'GitRepoDetail'), 'SearchPanel');
  const searches = [];
  env.G.api = async (method, params) => {
    if (method === 'fs.search') { searches.push(params); return searchTree(null, 'foo'); }
    throw new Error(`unexpected api ${method}`);
  };
  const props = { root: '/projA', active: false };
  let tree = env.mount(props);
  find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input').props.onChange({ target: { value: 'foo' } });
  env.h.flush();
  tree = env.h.update({ ...props, root: '/projB' });
  env.h.flush(); tree = env.h.update({ ...props, root: '/projB' });
  for (const timer of env.timers) { if (!timer.cancelled) timer.fn(); }
  await tick(); await tick(); env.h.flush(); tree = env.h.update({ ...props, root: '/projB' });
  const input = find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input');
  check('SearchPanel 切 root 后清空旧 query 输入', input.props.value === '' && !textOf(tree).includes('src/a.js'), textOf(tree));
  check('SearchPanel 切 root 后推进定时器不向新 root 发旧 query 搜索', searches.filter((s) => s.root === '/projB').length === 0 && searches.length === 0, JSON.stringify(searches));
}

// 4. GitRepoDetail: 冲突解决写盘成功但 stage 失败，重试时文件已无冲突标记仍可直接 stage
{
  const env = mountComponent(sliceComponent(panelsSrc, 'GitRepoDetail', 'GitPanel'), 'GitRepoDetail');
  env.ctx.window.confirm = () => true;
  env.G.resolveConflictText = (text, choice) => {
    if (!/^<{7}( |$)/mu.test(String(text ?? ''))) return null;
    if (choice === 'ours') return String(text).split('\n').filter((line) => line === 'mine' || line === 'header' || line === 'footer').join('\n');
    return String(text);
  };
  let content = '<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> b';
  const writes = [];
  const stages = [];
  let stageAttempts = 0;
  let readCount = 0;
  const conflictStatus = { isGit: true, branch: 'main', ahead: 0, behind: 0, changes: [
    { path: 'conflict.txt', status: 'UU', conflict: true, staged: false },
    { path: 'a.js', status: 'M', conflict: false, staged: false, untracked: false },
  ] };
  const discards = [];
  const confirms = [];
  env.G.api = async (method, params) => {
    if (method === 'git.status') return conflictStatus;
    if (method === 'fs.read') { readCount += 1; return { content, revision: 'r2' }; }
    if (method === 'fs.write') { writes.push(params); content = params.content; return { revision: 'r3' }; }
    if (method === 'git.discard') { discards.push(params); return {}; }
    if (method === 'git.stage') {
      stages.push(params);
      stageAttempts += 1;
      if (stageAttempts === 1) throw new Error('stage boom');
      return {};
    }
    if (method === 'git.stashList') return { stashes: [] };
    throw new Error(`unexpected api ${method}`);
  };
  const props = { root: '/projA', repo: null, onStatus() {}, onOpenDiff() {}, onChanged() {}, onOpenTurnDiff() {}, onOpenBranches() {}, onOpenGraph() {} };
  let tree = env.mount(props);
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  const textarea = find(tree, (n) => n.type === 'textarea' && n.props?.['data-ide-commit-message'] !== undefined);
  textarea.props.onChange({ target: { value: 'draft commit msg' } });
  env.h.flush(); tree = env.h.update(props);
  const rowOf = (node) => find(node, (n) => n.type === 'GitChangeRow' && n.props?.change?.path === 'conflict.txt');
  rowOf(tree).props.onResolve();
  env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.type === 'Button' && textOf(n) === 'git.conflictUseOurs').props.onClick();
  await tick(); await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('GitRepoDetail 首次冲突解决写盘后 stage 失败保留确认弹层', writes.length === 1 && writes[0].content === 'mine' && stages.length === 1 && find(tree, (n) => n.type === 'Button' && textOf(n) === 'git.conflictUseOurs') !== undefined, JSON.stringify({ writes: writes.length, stages: stages.length, text: textOf(tree).slice(0, 200) }));
  find(tree, (n) => n.type === 'Button' && textOf(n) === 'git.conflictUseOurs').props.onClick();
  await tick(); await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('GitRepoDetail 重试读取无标记文件跳过写盘直接 stage 当前冲突路径', writes.length === 1 && stages.length === 2 && stages[1].paths?.[0] === 'conflict.txt' && stages[1].root === '/projA', JSON.stringify({ writes: writes.length, stages }));
  check('GitRepoDetail 重试 stage 成功后关闭冲突弹层并清错误', find(tree, (n) => n.type === 'Button' && textOf(n) === 'git.conflictUseOurs') === undefined && !textOf(tree).includes('stage boom'), textOf(tree).slice(0, 200));
  check('冲突解决提示不覆盖或清空用户已编辑的提交信息', find(tree, (n) => n.type === 'textarea' && n.props?.['data-ide-commit-message'] !== undefined)?.props?.value === 'draft commit msg' && textOf(tree).includes('git.conflictDone'));
  env.ctx.window.confirm = (msg) => { confirms.push(msg); return false; };
  find(tree, (n) => n.type === 'GitChangeRow' && n.props?.change?.path === 'a.js').props.onRevert();
  await tick(); await tick();
  check('GitChangeRow 已跟踪文件还原按钮先确认且取消后不丢弃', confirms.length === 1 && confirms[0] === 'git.discardFileConfirm' && discards.length === 0, JSON.stringify({ confirms, discards }));
}

// 5. AiTurnsPanel: 部分恢复失败后刷新列表、通知 onRestored，并保留原错误；refresh 失败不吞原错误
{
  const make = (refreshRejects) => {
    const env = mountComponent(sliceComponent(panelsSrc, 'AiTurnsPanel', 'GitRepoDetail'), 'AiTurnsPanel');
    env.ctx.window.confirm = () => true;
    let stateCalls = 0;
    let onRestored = 0;
    env.G.api = async (method) => {
      if (method === 'ai.turnState') {
        stateCalls += 1;
        if (stateCalls === 1) return { active: [], history: [{ turnId: 't1', startedAt: '2026-01-01T00:00:00Z', status: 'done', files: [{ path: 'a.ts', status: 'M', restored: false }, { path: 'b.ts', status: 'M', restored: false }] }] };
        if (refreshRejects) throw new Error('refresh failed');
        return { active: [], history: [{ turnId: 't1', startedAt: '2026-01-01T00:00:00Z', status: 'done', files: [{ path: 'a.ts', status: 'M', restored: true }, { path: 'b.ts', status: 'M', restored: false }] }] };
      }
      if (method === 'ai.turnRestore') throw new Error('partial restore failed');
      throw new Error(`unexpected api ${method}`);
    };
    const props = { root: '/projA', onRestored: () => { onRestored += 1; } };
    const tree = env.mount(props);
    return { env, props, get stateCalls() { return stateCalls; }, get onRestored() { return onRestored; }, tree };
  };
  {
    const t = make(false);
    await tick(); envFlush(t);
    find(t.tree, (n) => n.type === 'Button' && textOf(n) === 'ai.restoreAll').props.onClick();
    await tick(); await tick(); await tick(); await tick();
    t.env.h.flush(); const tree = t.env.h.update(t.props);
    check('AiTurnsPanel 恢复失败后重新读取 turnState', t.stateCalls === 2, String(t.stateCalls));
    check('AiTurnsPanel 恢复失败后通知 onRestored 刷新父级', t.onRestored === 1, String(t.onRestored));
    check('AiTurnsPanel 恢复失败后保留原错误并展示刷新后的部分恢复状态', textOf(tree).includes('partial restore failed') && textOf(tree).includes('ai.restored') && textOf(tree).includes('src/a.ts') === false && textOf(tree).includes('a.ts') && textOf(tree).includes('b.ts'), textOf(tree));
  }
  function envFlush(t) { t.env.h.flush(); t.tree = t.env.h.update(t.props); return t.tree; }
  {
    const t = make(true);
    await tick(); envFlush(t);
    find(t.tree, (n) => n.type === 'Button' && textOf(n) === 'ai.restoreAll').props.onClick();
    await tick(); await tick(); await tick(); await tick();
    t.env.h.flush(); const tree = t.env.h.update(t.props);
    check('AiTurnsPanel 恢复失败后的 refresh 失败不吞原错误', t.stateCalls === 2 && textOf(tree).includes('partial restore failed') && !textOf(tree).includes('refresh failed'), textOf(tree));
  }
}

// 5b. AiTurnsPanel: Host 因用户回合后改过文件而跳过恢复时，必须把跳过项告诉用户
{
  const env = mountComponent(sliceComponent(panelsSrc, 'AiTurnsPanel', 'GitRepoDetail'), 'AiTurnsPanel');
  env.ctx.window.confirm = () => true;
  env.G.api = async (method) => {
    if (method === 'ai.turnState') return { active: [], history: [{ turnId: 't1', startedAt: '2026-01-01T00:00:00Z', status: 'done', files: [{ path: 'a.ts', status: 'M', restored: false }, { path: 'b.ts', status: 'M', restored: false }] }] };
    if (method === 'ai.turnRestore') return { ok: true, restored: [], userEdited: ['a.ts'], status: 'done' };
    throw new Error(`unexpected api ${method}`);
  };
  const props = { root: '/projA', onRestored: () => {} };
  env.mount(props); await tick(); env.h.flush(); let tree = env.h.update(props);
  find(tree, (n) => n.type === 'Button' && textOf(n) === 'ai.restoreAll').props.onClick();
  await tick(); await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('恢复被用户改动跳过时提示具体文件', textOf(tree).includes('ai.restoreUserEdited') && textOf(tree).includes('a.ts'), textOf(tree).slice(0, 300));
}

// 6. GitPanel: 详情刚回传新状态后，迟到的旧轮询不能覆盖摘要/回传上层
{
  const env = mountComponent(sliceComponent(panelsSrc, 'GitPanel', 'GitChangeRow'), 'GitPanel');
  const pendingStatus = [];
  const forwarded = [];
  env.G.api = (method, params) => {
    if (method === 'git.repos') return Promise.resolve({ repos: [{ path: '/proj', rel: '', name: 'proj', isRoot: true }] });
    if (method === 'git.status') return new Promise((resolve) => pendingStatus.push({ repo: params.repo, resolve }));
    throw new Error(`unexpected api ${method}`);
  };
  const props = { root: '/proj', active: true, refreshToken: 0, onStatus: (value) => forwarded.push(value), onOpenFile() {}, onOpenDiff() {}, onOpenTurnDiff() {}, onOpenBranches() {}, onOpenGraph() {}, onChanged() {} };
  let tree = env.mount(props);
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('GitPanel 初次列出仓库并启动摘要轮询', pendingStatus.length === 1 && pendingStatus[0].repo === '/proj', JSON.stringify(pendingStatus.map((p) => p.repo)));
  const fresh = { repo: '/proj', isGit: true, branch: 'main', ahead: 0, behind: 0, changes: [{ path: 'a.js', status: 'M', conflict: false, staged: true, untracked: false }] };
  const detail = find(tree, (n) => n.type === 'GitRepoDetail');
  detail.props.onStatus(fresh);
  env.h.flush(); tree = env.h.update(props);
  const stale = { repo: '/proj', isGit: true, branch: 'stale-branch', ahead: 0, behind: 0, changes: [{ path: 'a.js', status: 'M', conflict: false, staged: false, untracked: false }, { path: 'b.js', status: 'M', conflict: false, staged: false, untracked: false }] };
  pendingStatus[0].resolve(stale);
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  const detailAfter = find(tree, (n) => n.type === 'GitRepoDetail');
  check('GitPanel 旧轮询迟到不覆盖详情已回传的新摘要', detailAfter.props.summaryStatus?.branch === 'main' && detailAfter.props.summaryStatus?.changes?.length === 1 && detailAfter.props.summaryStatus?.changes?.[0]?.staged === true, JSON.stringify(detailAfter.props.summaryStatus));
  check('GitPanel 旧轮询迟到不回传上层旧状态', forwarded.length === 1 && forwarded[0].branch === 'main' && forwarded[0].changes?.[0]?.staged === true, JSON.stringify(forwarded.map((f) => f.branch)));
}

// 7. GitRepoDetail: pending 期间忽略父级 summaryStatus 覆盖
{
  const env = mountComponent(sliceComponent(panelsSrc, 'GitRepoDetail', 'GitPanel'), 'GitRepoDetail');
  let resolveStage = null;
  env.G.api = (method) => {
    if (method === 'git.status') return Promise.resolve({ isGit: true, branch: 'main', ahead: 0, behind: 0, hasUpstream: true, changes: [{ path: 'a.js', status: 'M', conflict: false, staged: false, untracked: false }] });
    if (method === 'git.stage') return new Promise((resolve) => { resolveStage = resolve; });
    if (method === 'git.commit') return Promise.resolve({});
    throw new Error(`unexpected api ${method}`);
  };
  let props = { root: '/projA', repo: null, summaryStatus: undefined, onStatus() {}, onOpenDiff() {}, onChanged() {}, onOpenTurnDiff() {}, onOpenBranches() {}, onOpenGraph() {} };
  let tree = env.mount(props);
  await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  const textarea = find(tree, (n) => n.type === 'textarea');
  textarea.props.onChange({ target: { value: 'msg' } });
  env.h.flush(); tree = env.h.update(props);
  find(tree, (n) => n.type === 'Button' && textOf(n) === 'git.commit').props.onClick();
  env.h.flush(); tree = env.h.update(props);
  check('GitRepoDetail 触发提交后进入 pending 并调用暂存', resolveStage !== null);
  const staleSummary = { repo: null, isGit: true, branch: 'stale-branch', ahead: 0, behind: 0, changes: [] };
  tree = env.h.update({ ...props, summaryStatus: staleSummary });
  env.h.flush();
  check('GitRepoDetail pending 时忽略 summaryStatus 覆盖', !textOf(tree).includes('stale-branch') && textOf(tree).includes('main'), textOf(tree).slice(0, 200));
  resolveStage({});
  await tick(); await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
  check('GitRepoDetail 操作结束后仍显示自身刷新状态', textOf(tree).includes('main') && !textOf(tree).includes('stale-branch'), textOf(tree).slice(0, 200));
}

// 8. SearchPanel: 文件头/结果行内嵌按钮键盘可达，Enter/Space 不冒泡触发父级
{
  const mountSearch = async () => {
    const env = mountComponent(sliceComponent(panelsSrc, 'SearchPanel', 'GitRepoDetail'), 'SearchPanel');
    const replaced = [];
    const opened = [];
    env.G.api = async (method, params) => {
      if (method === 'fs.search') return {
        files: [
          { path: 'src/a.js', matches: [{ line: 1, column: 1, start: 0, end: 3, text: 'foo' }] },
          { path: 'src/b.js', matches: [{ line: 2, column: 1, start: 0, end: 3, text: 'foo' }] },
        ],
        total: 2, truncated: false,
      };
      if (method === 'fs.replace') { replaced.push(params); return { stale: false, replacedFiles: [] }; }
      throw new Error(`unexpected api ${method}`);
    };
    const props = { root: '/projA', active: false, onBeforeReplace: async () => true, onFilesChanged: async () => {}, onOpenFile: (...args) => opened.push(args) };
    let tree = env.mount(props);
    find(tree, (n) => n.type === 'input' && n.props.className === 'ide-search-input').props.onChange({ target: { value: 'foo' } });
    env.h.flush();
    env.timers.filter((t) => t.ms === 320 && !t.cancelled).at(-1).fn();
    await tick(); await tick(); env.h.flush(); tree = env.h.update(props);
    find(tree, (n) => n.props?.title === 'search.replaceToggle').props.onClick();
    env.h.flush(); tree = env.h.update(props);
    const sync = () => { env.h.flush(); tree = env.h.update(props); return tree; };
    const fireKey = (node, parent, key) => {
      const event = { key, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      if (typeof node?.props?.onKeyDown === 'function') node.props.onKeyDown(event);
      if (!event.stopped && typeof parent?.props?.onKeyDown === 'function') parent.props.onKeyDown(event);
      return event;
    };
    return { env, props, replaced, opened, get tree() { return tree; }, sync, fireKey };
  };
  const keys = ['fileReplace', 'fileDismiss', 'rowReplace', 'rowDismiss'];
  const actions = (tree) => ({
    fileReplace: find(tree, (n) => n.props?.className === 'ide-search-file-replace'),
    fileDismiss: find(tree, (n) => n.props?.className === 'ide-search-file-dismiss'),
    rowReplace: find(tree, (n) => n.props?.className === 'ide-search-row-action' && n.props?.title === 'search.replaceOne'),
    rowDismiss: find(tree, (n) => n.props?.className === 'ide-search-row-action' && n.props?.title === 'search.dismiss'),
    fileHead: find(tree, (n) => n.props?.className === 'ide-search-file-head'),
    match: find(tree, (n) => n.props?.className === 'ide-search-match'),
  });

  const a11yEnv = await mountSearch();
  const found = actions(a11yEnv.tree);
  check('SearchPanel 四个内嵌操作均有 role=button 与 tabIndex=0',
    keys.every((k) => found[k]?.props?.role === 'button' && found[k]?.props?.tabIndex === 0),
    JSON.stringify(keys.map((k) => [k, found[k]?.props?.role, found[k]?.props?.tabIndex])));
  /* 需求变化：匹配行自身可激活（Enter/Space 打开），必须声明为 button 才能被读屏识别；
     文件头仍为 group 容器，其内是真实按钮。 */
  check('SearchPanel 文件头为 group 容器，匹配行为可激活 button 且都有 aria-label',
    found.fileHead?.props?.role === 'group' && typeof found.fileHead?.props?.['aria-label'] === 'string'
    && found.match?.props?.role === 'button' && typeof found.match?.props?.['aria-label'] === 'string',
    JSON.stringify({ fileHead: found.fileHead?.props?.role, match: found.match?.props?.role }));
  {
    const toggle = find(found.fileHead, (n) => n.props?.className === 'ide-search-file-toggle');
    check('SearchPanel 折叠开关是真实按钮并播报 aria-expanded',
      toggle?.type === 'button' && toggle?.props?.['aria-expanded'] === 'true'
      && typeof toggle?.props?.['aria-controls'] === 'string',
      JSON.stringify({ type: toggle?.type, expanded: toggle?.props?.['aria-expanded'], controls: toggle?.props?.['aria-controls'] }));
    toggle.props.onClick({ stopPropagation() {}, preventDefault() {} });
    a11yEnv.sync();
    const after = find(a11yEnv.tree, (n) => n.props?.className === 'ide-search-file-toggle');
    const hiddenMatch = find(a11yEnv.tree, (n) => n.props?.className === 'ide-search-match' && String(n.props?.title).startsWith('src/a.js:'));
    check('SearchPanel 折叠后 aria-expanded=false 且匹配行隐藏',
      after?.props?.['aria-expanded'] === 'false' && after?.props?.['aria-controls'] === undefined
      && hiddenMatch === undefined,
      JSON.stringify({ expanded: after?.props?.['aria-expanded'], matchVisible: hiddenMatch !== undefined }));
  }
  for (const key of ['Enter', ' ']) {
    const label = key === ' ' ? 'Space' : 'Enter';
    const r1 = await mountSearch();
    const n1 = actions(r1.tree);
    const e1 = r1.fireKey(n1.fileReplace, n1.fileHead, key);
    await tick(); await tick(); r1.sync();
    check(`SearchPanel ${label} 触发文件替换且不冒泡折叠`,
      e1.stopped && e1.prevented && r1.replaced.length === 1 && r1.replaced[0].paths?.[0] === 'src/a.js' && r1.opened.length === 0
        && find(r1.tree, (x) => x.props?.title === 'src/a.js') !== undefined && find(r1.tree, (x) => x.props?.title === 'src/b.js') !== undefined,
      JSON.stringify({ stopped: e1.stopped, prevented: e1.prevented, replaced: r1.replaced, opened: r1.opened }));

    const r2 = await mountSearch();
    const n2 = actions(r2.tree);
    const e2 = r2.fireKey(n2.rowReplace, n2.match, key);
    await tick(); await tick(); r2.sync();
    check(`SearchPanel ${label} 触发单条替换且不冒泡打开文件`,
      e2.stopped && e2.prevented && r2.replaced.length === 1 && r2.replaced[0].target?.path === 'src/a.js' && r2.opened.length === 0,
      JSON.stringify({ stopped: e2.stopped, prevented: e2.prevented, replaced: r2.replaced.length, opened: r2.opened }));

    const r3 = await mountSearch();
    const n3 = actions(r3.tree);
    const e3 = r3.fireKey(n3.fileDismiss, n3.fileHead, key);
    r3.sync();
    check(`SearchPanel ${label} 触发忽略整个文件且不冒泡折叠`,
      e3.stopped && e3.prevented && find(r3.tree, (x) => x.props?.title === 'src/a.js') === undefined && find(r3.tree, (x) => x.props?.title === 'src/b.js') !== undefined,
      JSON.stringify({ stopped: e3.stopped, prevented: e3.prevented }));

    const r4 = await mountSearch();
    const n4 = actions(r4.tree);
    const matchB = findAll(r4.tree, (x) => x.props?.className === 'ide-search-match')[1];
    const dismissB = findAll(r4.tree, (x) => x.props?.className === 'ide-search-row-action' && x.props?.title === 'search.dismiss')[1];
    const e4 = r4.fireKey(dismissB, matchB, key);
    r4.sync();
    check(`SearchPanel ${label} 触发忽略单条匹配且不冒泡打开文件`,
      e4.stopped && e4.prevented && r4.opened.length === 0
        && find(r4.tree, (x) => x.props?.title === 'src/a.js') !== undefined && find(r4.tree, (x) => x.props?.title === 'src/b.js') === undefined,
      JSON.stringify({ stopped: e4.stopped, prevented: e4.prevented, opened: r4.opened }));
  }
  const otherEnv = await mountSearch();
  const other = actions(otherEnv.tree);
  const ignoredKey = otherEnv.fireKey(other.rowReplace, other.match, 'a');
  await tick(); await tick(); otherEnv.sync();
  check('SearchPanel 内嵌操作忽略非 Enter/Space 键，不改变鼠标/父级行为',
    !ignoredKey.stopped && !ignoredKey.prevented && otherEnv.replaced.length === 0 && otherEnv.opened.length === 0
      && find(otherEnv.tree, (x) => x.props?.title === 'src/a.js') !== undefined);
}

const failed = results.filter((r) => !r.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`);
if (failed.length > 0) process.exitCode = 1;
