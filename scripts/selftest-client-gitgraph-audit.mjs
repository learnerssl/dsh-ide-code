#!/usr/bin/env node
// 客户端审计回归：复制事件归属、Monaco URI 不二次解码、Git 图谱泳道空位不压缩。
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(join(ROOT, 'client.js'), 'utf8');
const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: !!condition });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${!condition && detail !== undefined ? ` :: ${detail}` : ''}`);
}

class TestElement {
  constructor(attrs = {}, text = '', parent = null) {
    this.attrs = { ...attrs };
    this.textContent = text;
    this.childElementCount = 0;
    this.parent = parent;
    this.children = [];
    if (parent !== null) parent.children.push(this);
  }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  matches(selector) {
    if (selector === '.monaco-editor') return typeof this.attrs.className === 'string' && this.attrs.className.split(/\s+/).includes('monaco-editor');
    if (selector === '[title^="@"]') return typeof this.attrs.title === 'string' && this.attrs.title.startsWith('@');
    if (selector === '[data-lexical-decorator="true"], [contenteditable="false"]') {
      return this.attrs['data-lexical-decorator'] === 'true' || this.attrs.contenteditable === 'false';
    }
    if (selector === '[data-conversation-region="composer"]') return this.attrs['data-conversation-region'] === 'composer';
    if (selector === '[data-conversation-content]') return this.attrs['data-conversation-content'] !== undefined;
    if (selector === '[data-ide-explorer]') return this.attrs['data-ide-explorer'] !== undefined;
    if (selector === '[data-edrv-path]') return this.attrs['data-edrv-path'] !== undefined;
    return false;
  }
  closest(selector) {
    for (let node = this; node !== null; node = node.parent) {
      if (typeof node.matches === 'function' && node.matches(selector)) return node;
    }
    return null;
  }
  querySelectorAll() { return []; }
  contains(node) {
    for (let current = node; current !== null && current !== undefined; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }
}

function createEnv(options = {}) {
  const listeners = new Map();
  const emits = [];
  const toasts = [];
  const storage = new Map(Object.entries(options.storage ?? {}));
  const documentStub = {
    body: { hasAttribute: () => false, appendChild() {} },
    documentElement: { dataset: {} },
    head: { append() {} },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    execCommand() { return false; },
  };
  const localStorageStub = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); },
  };
  const models = options.models ?? [];
  const editors = options.editors ?? [];
  const monaco = {
    editor: {
      getModels: () => models,
      getEditors: () => editors,
    },
    Range: class RangeStub {
      constructor(startLine, startColumn, endLine, endColumn) {
        this.startLine = startLine;
        this.startColumn = startColumn;
        this.endLine = endLine;
        this.endColumn = endColumn;
      }
    },
  };
  const windowStub = {
    __ModuleLoader__: { load(definition) { windowStub.__definition = definition; } },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    monaco,
  };
  const ReactStub = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useLayoutEffect() {},
    useRef: (value) => ({ current: value }),
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    memo: (fn) => fn,
  };
  const navigatorStub = { platform: 'MacIntel', userAgent: '' };
  const locationStub = { protocol: 'http:', host: '127.0.0.1:53091' };
  const fetchStub = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: null }) });
  class TextDecoderStub { decode(value) { return String(value); } }
  class AbortControllerStub {
    constructor() { this.signal = { aborted: false }; }
    abort() { this.signal.aborted = true; }
  }
  class MutationObserverStub {
    constructor(callback) { this.callback = callback; }
    observe() {}
    disconnect() {}
  }
  new Function(
    'window', 'document', 'localStorage', 'location', 'navigator', 'fetch', 'TextDecoder', 'AbortController', 'MutationObserver', 'Element', 'console', 'getComputedStyle',
    bundle,
  )(
    windowStub, documentStub, localStorageStub, locationStub, navigatorStub, fetchStub, TextDecoderStub, AbortControllerStub, MutationObserverStub, TestElement, console,
    () => ({ display: 'block' }),
  );
  const definition = windowStub.__definition;
  if (definition === undefined || typeof definition.factory !== 'function') throw new Error('client.js did not register a module definition');
  definition.factory((name) => {
    if (name === 'react') return ReactStub;
    throw new Error(`unexpected require: ${name}`);
  });
  const G = windowStub.__IDE_CODE__?.G;
  if (G === undefined) throw new Error('client.js did not expose G');
  G.projectRoot = options.projectRoot ?? '/rootA';
  G.isWindowsPlatform = () => options.windows === true;
  G.bus = { emit: (name, payload) => emits.push({ name, payload }) };
  G.refToast = (text, kind) => toasts.push({ text, kind });
  G.mentionOfPath = (path) => `@${path}`;
  G.errorText = (error) => String(error?.message ?? error);
  const dispose = G.installIdeRefBridge({
    get(name) {
      if (name === 'sessions') return { scope: () => ({}) };
      if (name === 'conversation') return { input: { for: () => undefined } };
      return undefined;
    },
  });
  return { G, window: windowStub, monaco, listeners, emits, toasts, dispose };
}

function makeModel({ uriPath, fsPath, text = '', maxColumn = 20, lineCount = 100, disposed = false }) {
  const uri = {};
  if (uriPath !== undefined) uri.path = uriPath;
  if (fsPath !== undefined) uri.fsPath = fsPath;
  return {
    uri,
    text,
    isDisposed() { return disposed; },
    getValueInRange() { return this.text; },
    getLineCount() { return lineCount; },
    getLineMaxColumn() { return maxColumn; },
  };
}

function makeEditor({ model, dom, textFocus = false, selection = null }) {
  return {
    model,
    dom,
    textFocus,
    selection,
    selectionCalls: [],
    getModel() { return this.model; },
    getSelection() { return this.selection; },
    getDomNode() { return this.dom; },
    hasTextFocus() { return this.textFocus; },
    setSelection(range) { this.selectionCalls.push(range); this.selection = range; },
    revealRangeInCenter() {},
    revealLineInCenter() {},
    focus() {},
  };
}

function editorDom() {
  return new TestElement({ className: 'monaco-editor' });
}

function fireCopy(env, target) {
  const clipboard = {
    values: new Map(),
    setData(kind, value) { this.values.set(kind, String(value)); },
    getData(kind) { return this.values.has(kind) ? this.values.get(kind) : ''; },
  };
  let prevented = false;
  const event = {
    target,
    clipboardData: clipboard,
    preventDefault() { prevented = true; },
    stopPropagation() {},
  };
  const handler = env.listeners.get('copy');
  if (typeof handler !== 'function') throw new Error('copy listener missing');
  handler(event);
  return { prevented, clipboard };
}

function fireClick(env, title) {
  const chip = new TestElement({ title }, title);
  const handler = env.listeners.get('click');
  if (typeof handler !== 'function') throw new Error('click listener missing');
  handler({ target: chip, preventDefault() {}, stopPropagation() {} });
}

const multiLine = (start = 2, end = 4) => ({
  startLineNumber: start,
  startColumn: 2,
  endLineNumber: end,
  endColumn: 3,
});

/* ── 1. 普通编辑器多行选区复制仍生成代码引用 ─────────────────────────── */
{
  const dom = editorDom();
  const model = makeModel({ uriPath: '/rootA/src/a.js', fsPath: '/rootA/src/a.js', text: 'line2\nline3\nline4' });
  const editor = makeEditor({ model, dom, textFocus: true, selection: multiLine() });
  const env = createEnv({ projectRoot: '/rootA', models: [model], editors: [editor] });
  const result = fireCopy(env, new TestElement({}, '', dom));
  const ref = JSON.parse(result.clipboard.getData('application/x-dsh-code-ref') || 'null');
  check('copy normal multi-line selection intercepts and writes text', result.prevented && result.clipboard.getData('text/plain') === 'line2\nline3\nline4', JSON.stringify([...result.clipboard.values]));
  check('copy normal multi-line selection writes code ref path/range', ref !== null && ref.path === 'src/a.js' && ref.startLine === 2 && ref.endLine === 4 && ref.root === '/rootA', JSON.stringify(ref));
  env.dispose();
}

/* ── 2. diff 编辑器 / 输入框复制不得被唯一普通编辑器旧选区接管 ─────────── */
{
  const mainDom = editorDom();
  const diffDom = editorDom();
  const mainModel = makeModel({ uriPath: '/rootA/src/main.js', fsPath: '/rootA/src/main.js', text: 'STALE' });
  const main = makeEditor({ model: mainModel, dom: mainDom, textFocus: false, selection: multiLine(1, 3) });
  const env = createEnv({ projectRoot: '/rootA', models: [mainModel], editors: [main] });
  const inDiff = fireCopy(env, new TestElement({}, '', diffDom));
  check('copy inside diff editor is not intercepted by sole normal editor fallback', !inDiff.prevented && inDiff.clipboard.values.size === 0, JSON.stringify({ prevented: inDiff.prevented, data: [...inDiff.clipboard.values] }));

  /* 即使主编辑器误报 hasTextFocus，目标不在其 DOM 内也不能接管 */
  main.textFocus = true;
  const inDiffFocused = fireCopy(env, new TestElement({}, '', diffDom));
  check('copy target outside editor DOM is rejected even when editor reports text focus', !inDiffFocused.prevented && inDiffFocused.clipboard.values.size === 0, JSON.stringify({ prevented: inDiffFocused.prevented, data: [...inDiffFocused.clipboard.values] }));

  /* 同一编辑器 DOM 内的查找/重命名输入框：焦点在输入控件，编辑器 hasTextFocus 为假 */
  main.textFocus = false;
  const inputTarget = new TestElement({}, '', mainDom);
  const inInput = fireCopy(env, inputTarget);
  check('copy inside find/rename input is not intercepted by stale selection', !inInput.prevented && inInput.clipboard.values.size === 0, JSON.stringify({ prevented: inInput.prevented, data: [...inInput.clipboard.values] }));
  env.dispose();
}

/* ── 3. URI 路径含 % / %20：生成引用不抛错、不二次解码 ─────────────────── */
{
  const cases = [
    { label: 'posix percent', projectRoot: '/rootA', rel: 'src/100%.js', uriPath: '/rootA/src/100%.js', fsPath: '/rootA/src/100%.js', root: '/rootA' },
    { label: 'posix percent20', projectRoot: '/rootA', rel: 'src/a%20b.js', uriPath: '/rootA/src/a%20b.js', fsPath: '/rootA/src/a%20b.js', root: '/rootA' },
    { label: 'posix uri.path fallback', projectRoot: '/rootA', rel: 'src/only%20path%25.js', uriPath: '/rootA/src/only%20path%25.js', fsPath: undefined, root: '/rootA' },
    { label: 'windows percent', projectRoot: 'c:\\Work\\Proj', windows: true, rel: 'src/100%.js', uriPath: '/C:/work/proj/src/100%.js', fsPath: 'C:\\work\\proj\\src\\100%.js', root: 'c:/Work/Proj' },
    { label: 'windows percent20', projectRoot: 'c:\\Work\\Proj', windows: true, rel: 'src/a%20b.js', uriPath: '/C:/work/proj/src/a%20b.js', fsPath: 'C:\\work\\proj\\src\\a%20b.js', root: 'c:/Work/Proj' },
  ];
  for (const item of cases) {
    const dom = editorDom();
    const model = makeModel({ uriPath: item.uriPath, fsPath: item.fsPath, text: 'selected' });
    const editor = makeEditor({ model, dom, textFocus: true, selection: multiLine() });
    const env = createEnv({ projectRoot: item.projectRoot, windows: item.windows === true, models: [model], editors: [editor] });
    const result = fireCopy(env, new TestElement({}, '', dom));
    const ref = JSON.parse(result.clipboard.getData('application/x-dsh-code-ref') || 'null');
    check(`copy URI ${item.label} keeps reference path`, result.prevented && ref !== null && ref.path === item.rel && ref.root === item.root, JSON.stringify({ prevented: result.prevented, ref }));
    env.dispose();
  }
}

/* ── 4. 含 % / %20 路径的引用芯片点击定位 ─────────────────────────────── */
{
  const posixCases = [
    { title: '@src/100%.js L2-3', rel: 'src/100%.js', uriPath: '/rootA/src/100%.js', fsPath: '/rootA/src/100%.js', line: 2, end: 3 },
    { title: '@src/a%20b.js L4-5', rel: 'src/a%20b.js', uriPath: '/rootA/src/a%20b.js', fsPath: '/rootA/src/a%20b.js', line: 4, end: 5 },
  ];
  const models = posixCases.map((item) => makeModel({ uriPath: item.uriPath, fsPath: item.fsPath }));
  const editors = models.map((model) => makeEditor({ model, dom: editorDom() }));
  const env = createEnv({ projectRoot: '/rootA', models, editors });
  for (let i = 0; i < posixCases.length; i += 1) {
    const item = posixCases[i];
    fireClick(env, item.title);
    const selected = editors[i].selectionCalls[0];
    check(`click posix ${item.rel} selects model/range`, editors[i].selectionCalls.length === 1 && selected.startLine === item.line && selected.endLine === item.end && env.emits.at(-1)?.payload.path === item.rel, JSON.stringify({ calls: editors[i].selectionCalls, last: env.emits.at(-1) }));
  }
  env.dispose();
}
{
  const winCases = [
    { title: '@src/a%20b.js L3-4', rel: 'src/a%20b.js', uriPath: '/C:/work/proj/src/a%20b.js', fsPath: 'C:\\work\\proj\\src\\a%20b.js', line: 3, end: 4 },
    { title: '@src/100%.js L5-6', rel: 'src/100%.js', uriPath: '/C:/work/proj/src/100%.js', fsPath: 'C:\\work\\proj\\src\\100%.js', line: 5, end: 6 },
  ];
  const models = winCases.map((item) => makeModel({ uriPath: item.uriPath, fsPath: item.fsPath }));
  const editors = models.map((model) => makeEditor({ model, dom: editorDom() }));
  const env = createEnv({ projectRoot: 'c:\\Work\\Proj', windows: true, models, editors });
  for (let i = 0; i < winCases.length; i += 1) {
    const item = winCases[i];
    fireClick(env, item.title);
    const selected = editors[i].selectionCalls[0];
    check(`click windows ${item.rel} selects model/range`, editors[i].selectionCalls.length === 1 && selected.startLine === item.line && selected.endLine === item.end && env.emits.at(-1)?.payload.path === item.rel, JSON.stringify({ calls: editors[i].selectionCalls, last: env.emits.at(-1) }));
  }
  env.dispose();
}

/* ── 5. Git 图谱：内层空泳道遇额外父提交合并时不压缩中间 null ─────────── */
{
  const env = createEnv();
  const commits = [
    { hash: 'M0', parents: ['A', 'B'] },
    { hash: 'A', parents: ['P', 'C'] },
    { hash: 'B', parents: ['P'] },
    { hash: 'M', parents: ['P', 'E'] },
    { hash: 'C', parents: ['P'] },
    { hash: 'P', parents: [] },
    { hash: 'E', parents: [] },
  ];
  const layout = env.G.gitGraphLayout(commits);
  const shape = layout.rows.map((row) => [row.commit.hash, row.lane, row.lanesBefore, row.lanesAfter]);
  const expected = [
    ['M0', 0, ['M0'], ['A', 'B']],
    ['A', 0, ['A', 'B'], ['P', 'B', 'C']],
    ['B', 1, ['P', 'B', 'C'], ['P', 'M', 'C']],
    ['M', 1, ['P', 'M', 'C'], ['P', 'E', 'C']],
    ['C', 2, ['P', 'E', 'C'], ['P', 'E']],
    ['P', 0, ['P', 'E'], [null, 'E']],
    ['E', 1, [null, 'E'], []],
  ];
  check('git graph fixture keeps active lanes in place without compressing middle null', JSON.stringify(shape) === JSON.stringify(expected), JSON.stringify(shape));
  check('git graph fixture laneCount is 3', layout.laneCount === 3, String(layout.laneCount));

  const active = (lanes) => lanes.filter((hash) => hash !== null);
  check('git graph fixture has no duplicate active lanes', layout.rows.every((row) => {
    const before = active(row.lanesBefore);
    const after = active(row.lanesAfter);
    return new Set(before).size === before.length && new Set(after).size === after.length;
  }));

  const stable = layout.rows.every((row) => row.lanesBefore.every((hash, index) => {
    if (hash === null || hash === row.commit.hash) return true;
    return row.lanesAfter[index] === hash;
  }));
  check('git graph fixture never shifts other active columns', stable);

  const connections = layout.rows.every((row, rowIndex) => (row.commit.parents ?? []).every((parent) => {
    const targetRow = layout.hashRow.get(parent);
    const parentLane = targetRow === undefined ? -1 : layout.rows[targetRow].lane;
    const targetLane = env.G.gitGraphParentLane(row, parent, layout.rows, layout.hashRow);
    const sameLaneContinuation = targetLane === row.lane && row.lanesAfter[row.lane] === parent;
    const arcContinuation = targetLane !== row.lane && row.lanesAfter[targetLane] === parent;
    return targetRow > rowIndex && targetLane === parentLane && (sameLaneContinuation || arcContinuation);
  }));
  check('git graph fixture every parent edge lands on its real lane without fake lines', connections);
  const rowByHash = Object.fromEntries(layout.rows.map((row) => [row.commit.hash, row]));
  check('git graph fixture merge M refills freed lane 1 with E while C stays lane 2',
    rowByHash.M.lanesAfter[1] === 'E' && rowByHash.C.lane === 2 && rowByHash.C.lanesBefore[2] === 'C');
  env.dispose();
}

/* ── 6. Git 图谱提交行：键盘可达，Enter/Space 选中提交 ────────────────── */
{
  const vm = await import('node:vm');
  const src = fs.readFileSync(join(ROOT, 'src/client/46-gitgraph.js'), 'utf8');
  const end = src.indexOf('\nG.GitGraphView =');
  if (end < 0) throw new Error('missing ideGraphRow source');
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const G = { useT: () => (key) => key, gitGraphParentLane: () => 0 };
  const ctx = vm.createContext({ G, h });
  vm.runInContext(`${src.slice(0, end)}\n;globalThis.__ideGraphRow = ideGraphRow;`, ctx);
  const ideGraphRow = ctx.__ideGraphRow;
  const commit = { hash: 'abc123', parents: ['def456'], subject: 'fix a11y', author: 'dev', when: 'now', refs: [] };
  const row = { commit, lane: 0, lanesBefore: ['abc123'], lanesAfter: ['def456'] };
  const selected = [];
  const vnode = ideGraphRow({ row, laneCount: 1, rows: [row], hashRow: new Map([['abc123', 0], ['def456', 1]]), selected: false, onSelect: (c) => selected.push(c) });
  check('git graph row is keyboard reachable with role=button and tabIndex=0',
    vnode.type === 'div' && vnode.props.role === 'button' && vnode.props.tabIndex === 0 && typeof vnode.props.onKeyDown === 'function',
    JSON.stringify({ role: vnode.props.role, tabIndex: vnode.props.tabIndex, onKeyDown: typeof vnode.props.onKeyDown }));
  for (const key of ['Enter', ' ']) {
    let prevented = false;
    if (typeof vnode.props.onKeyDown === 'function') vnode.props.onKeyDown({ key, preventDefault() { prevented = true; } });
    check(`git graph row ${key === ' ' ? 'Space' : 'Enter'} selects commit`,
      prevented && selected.length === 1 && selected[0] === commit,
      JSON.stringify({ prevented, selected: selected.length }));
    selected.length = 0;
  }
  const otherSelected = [];
  const other = ideGraphRow({ row, laneCount: 1, rows: [row], hashRow: new Map([['abc123', 0], ['def456', 1]]), selected: false, onSelect: (c) => otherSelected.push(c) });
  if (typeof other.props.onKeyDown === 'function') other.props.onKeyDown({ key: 'a', preventDefault() { throw new Error('unexpected preventDefault'); } });
  check('git graph row ignores other keys', otherSelected.length === 0);
  other.props.onClick();
  check('git graph row mouse click still selects commit', otherSelected.length === 1 && otherSelected[0] === commit);
}

const failed = results.filter((item) => !item.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`);
if (failed.length > 0) process.exitCode = 1;
