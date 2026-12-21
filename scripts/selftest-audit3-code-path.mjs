#!/usr/bin/env node
/** 审计3代码路径回归：单字符标识符跳转定义、macOS 首尾空格路径保真（Host + Dock）。 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`); }
}

function matchingBrace(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '\\') { i += 1; continue; }
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 1; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const q = c; i += 1;
      while (i < src.length) { if (src[i] === '\\') { i += 2; continue; } if (src[i] === q) break; i += 1; }
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}' && --depth === 0) return i;
  }
  throw new Error('unbalanced brace');
}

/** Router stub：把 host/code.js 的导入换成虚拟 fs，直接跑真实 definition/resolvePath。 */
function loadHostCode({ files = new Map(), dirs = [] } = {}) {
  const src = read('host/code.js').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const ctx = vm.createContext({
    execFile: () => Promise.reject(new Error('stub: no git')),
    readFile: async (p) => files.get(String(p)) ?? '',
    readdir: async () => dirs.map((name) => ({ name, isDirectory: () => false, isFile: () => true })),
    realpath: async (p) => String(p),
    stat: async () => ({ isFile: () => true, isDirectory: () => false, size: 128 }),
    isAbsolute, join, relative, resolve, sep,
    promisify: (fn) => fn,
    ApiError: class ApiError extends Error {
      constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
    },
    badRequest: (code, message) => new Error(message),
    process, Date, Set, Map, Buffer, RegExp, Error, JSON, Math, Number, String, Array, Object,
  });
  vm.runInContext(src + '\n;globalThis.__api = { definition, resolvePath, normalizeReferencePath };', ctx);
  return ctx.__api;
}
const env = (root) => ({ projects: { ensure: (r) => ({ root: r }) } });

// 1) Cmd+点击单字符标识符（i/x/e）的正则兜底：不能被 word.length < 2 短路
{
  const root = '/virtual/proj';
  const content = 'function i() {}\nconst x = 1\ndef e():\n';
  const api = loadHostCode({
    files: new Map([[join(root, 'single.ts'), content]]),
    dirs: ['single.ts'],
  });
  for (const [word, line] of [['i', 1], ['x', 2], ['e', 3]]) {
    const got = await api.definition(
      { root, path: 'single.ts', line, column: 10, content, word }, env(root),
    );
    check(`definition 单字符 ${word} 命中声明`, got.matches.length >= 1
      && got.matches[0].path === 'single.ts' && got.matches[0].line === line,
    JSON.stringify(got.matches));
  }
  const illegal = await api.definition(
    { root, path: 'single.ts', line: 1, column: 10, content, word: '1bad' }, env(root),
  );
  check('definition 非法标识符仍返回空 matches', illegal.matches.length === 0, JSON.stringify(illegal.matches));
}

// 2) Host resolvePath：首尾空格路径保真 + 空白判空 + Windows/URL 语义不变
{
  const root = '/virtual/proj';
  const api = loadHostCode({
    files: new Map([
      [join(root, ' a.ts '), ''],
      [join(root, 'a.ts'), ''],
      [join(root, 'note.ts '), ''],
      [join(root, 'my file.ts'), ''],
    ]),
    dirs: [' a.ts ', 'a.ts', 'note.ts ', 'my file.ts'],
  });
  const spaced = await api.resolvePath({ root, path: ' a.ts ' }, env(root));
  check('resolvePath 保留首尾空格文件名（前后空格）', spaced.path === ' a.ts ' && spaced.matches[0] === ' a.ts ',
    JSON.stringify(spaced));
  const trailing = await api.resolvePath({ root, path: 'note.ts ' }, env(root));
  check('resolvePath 保留尾空格文件名', trailing.path === 'note.ts ', JSON.stringify(trailing));
  const blank = await api.resolvePath({ root, path: '   ' }, env(root));
  check('resolvePath 纯空白仍判空', blank.path === null && blank.matches.length === 0, JSON.stringify(blank));
  const url = await api.resolvePath({ root, path: `file://${root}/my%20file.ts` }, env(root));
  check('resolvePath file:// URL 解码不变', url.path === 'my file.ts', JSON.stringify(url));
  check('normalizeReferencePath Windows 反斜杠/盘符不变',
    api.normalizeReferencePath('C:\\dir\\a.ts', true) === 'C:/dir/a.ts'
    && api.normalizeReferencePath('/C:/dir/a.ts', true) === 'C:/dir/a.ts');
  check('normalizeReferencePath POSIX 反斜杠不作分隔符',
    api.normalizeReferencePath('a\\b.ts', false) === 'a\\b.ts');
}

// 3) Dock ideOpenMention：源码抽取 + G stub，首尾空格路径原样传给 Host
{
  const dockSrc = read('src/client/60-dock.js');
  const start = dockSrc.indexOf('async function ideOpenMention(mention) {');
  if (start < 0) throw new Error('missing ideOpenMention');
  const end = matchingBrace(dockSrc, dockSrc.indexOf('{', start));
  const calls = [];
  const emitted = [];
  const G = {
    projectRoot: '/virtual/proj',
    isWindowsPlatform: () => false,
    api: async (method, params) => { calls.push({ method, path: params.path }); return { path: params.path, line: 1 }; },
    bus: { emit: (name, payload) => emitted.push({ name, payload }) },
  };
  const ctx = vm.createContext({ G, Math, Number, String, JSON, Error, Object, Array });
  vm.runInContext(dockSrc.slice(start, end + 1) + '\n;globalThis.__fn = ideOpenMention;', ctx);
  const ideOpenMention = ctx.__fn;

  await ideOpenMention({ path: ' a.ts ', line: 3 });
  check('Dock 传给 Host 的 mention.path 保留首尾空格', calls[0]?.path === ' a.ts ', JSON.stringify(calls));
  check('Dock 打开事件使用保真路径', emitted[0]?.payload?.path === ' a.ts ' && emitted[0]?.payload?.line === 3,
    JSON.stringify(emitted));

  G.isWindowsPlatform = () => true;
  await ideOpenMention({ path: 'file:///C:/dir/a%20b.ts' });
  check('Dock Windows file:// URL 解码/盘符语义不变', calls.at(-1)?.path === 'C:/dir/a b.ts', JSON.stringify(calls.at(-1)));
  await ideOpenMention({ path: 'C:\\dir\\a.ts' });
  check('Dock Windows 反斜杠归一化不变', calls.at(-1)?.path === 'C:/dir/a.ts', JSON.stringify(calls.at(-1)));
}

console.log(`\n通过 ${passed}，失败 ${failed}`);
if (failed > 0) process.exitCode = 1;
