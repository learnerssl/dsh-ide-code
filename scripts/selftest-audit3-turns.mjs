#!/usr/bin/env node
/** 回归：ai.turnRestore 必须区分「path 未提供」与「path 存在但非字符串/空串」。 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`); }
}

/** Router stub + restoreLocked 桩：跑真实 register/ai.turnRestore，只把 restoreLocked 换成记录调用。 */
function loadTurns() {
  let src = readFileSync(`${ROOT}/host/turns.js`, 'utf8')
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '');
  const needle = 'async function restoreLocked(root, turnId, rawPath) {';
  if (!src.includes(needle)) throw new Error('restoreLocked 定义未找到，桩注入失败');
  src = src.replace(needle, `${needle}\n  globalThis.__restoreCalls.push([root, turnId, rawPath]); return { ok: true, stub: true };`);
  const ctx = vm.createContext({
    __restoreCalls: [],
    execFile: () => Promise.reject(new Error('stub: no child process')),
    createHash: () => ({ update: () => ({ digest: () => 'stubkey' }) }),
    resolve: (p) => String(p),
    promisify: (fn) => fn,
    ApiError: class ApiError extends Error {
      constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
    },
    badRequest: (message) => new ctx.ApiError('bad-request', message, 400),
    invalidArgument: (field) => new ctx.ApiError('invalid-argument', '参数无效：' + field, 400, { field }),
    process, Buffer, Date, Set, Map, JSON, Math, Number, String, Array, Object, RegExp, Error, Promise,
  });
  vm.runInContext(`${src}\n;globalThis.__register = register;`, ctx);
  const handlers = new Map();
  ctx.__register({ method: (name, fn) => handlers.set(name, fn) }, { projects: { ensure: (r) => ({ root: r }) } });
  return { handlers, calls: ctx.__restoreCalls };
}

const { handlers, calls } = loadTurns();
const root = '/virtual/proj';
const turnId = 'abcd1234-aaaa';
const call = async (body) => handlers.get('ai.turnRestore')(body);
const errOf = async (body) => { try { await call(body); return null; } catch (e) { return e; } };

// 1) path 未提供：维持「恢复整轮全部文件」语义
{
  calls.length = 0;
  const res = await call({ root, turnId });
  check('path 未提供 → restoreLocked(root,turnId,\'\') 恢复全部',
    calls.length === 1 && calls[0][0] === root && calls[0][1] === turnId && calls[0][2] === '',
    JSON.stringify(calls));
  check('path 未提供 → 返回 restoreLocked 结果', res?.stub === true, JSON.stringify(res));
}

// 2) path 为合法字符串：原样透传
{
  calls.length = 0;
  await call({ root, turnId, path: 'a.ts' });
  check('path 合法字符串 → 原样传给 restoreLocked', calls.length === 1 && calls[0][2] === 'a.ts', JSON.stringify(calls));
}

// 3) path:123：非字符串必须 400，且绝不调用 restoreLocked（红：旧代码调了 restoreLocked(root,turnId,'')）
{
  calls.length = 0;
  const err = await errOf({ root, turnId, path: 123 });
  check('path:123 → 抛 400 bad-request', err?.status === 400 && err?.code === 'invalid-argument',
    `err=${err ? `${err.code}/${err.status}/${err.message}` : 'none'}; restoreCalls=${JSON.stringify(calls)}`);
  check('path:123 → 不调用 restoreLocked', calls.length === 0, JSON.stringify(calls));
}

// 4) path:''：空串必须 400，与「未提供」区分
{
  calls.length = 0;
  const err = await errOf({ root, turnId, path: '' });
  check('path:\'\' → 抛 400 bad-request', err?.status === 400 && err?.code === 'invalid-argument',
    `err=${err ? `${err.code}/${err.status}/${err.message}` : 'none'}; restoreCalls=${JSON.stringify(calls)}`);
  check('path:\'\' → 不调用 restoreLocked', calls.length === 0, JSON.stringify(calls));
}

// 5) path:null / path:undefined（字段存在但非字符串）同样 400
for (const [label, value] of [['null', null], ['undefined', undefined]]) {
  calls.length = 0;
  const body = { root, turnId };
  body.path = value;
  const err = await errOf(body);
  check(`path:${label} → 抛 400 且不调用 restoreLocked`, err?.status === 400 && calls.length === 0,
    `err=${err ? `${err.code}/${err.status}` : 'none'}; restoreCalls=${JSON.stringify(calls)}`);
}

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed > 0) process.exitCode = 1;
