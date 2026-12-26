#!/usr/bin/env node
// 审计4 回归：Cmd+点击定义的落点决策——列表只列自身之外的声明，单候选直跳。
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(join(ROOT, 'src/client/20-editor.js'), 'utf8');

const start = src.indexOf('function ideDecideDefinition(result) {');
const end = src.indexOf('\n}\n', start);
if (start < 0 || end < 0) throw new Error('missing ideDecideDefinition');
const decide = new Function(
  'IDE_DEFINITION_STRONG_KINDS',
  `${src.slice(start, end + 3)}\nreturn ideDecideDefinition`,
)(new Set(['function', 'class', 'method', 'def', 'func', 'fn', 'type', 'export', 'lsp']));

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

const lsp = (path, line) => ({ path, line, column: 1, kind: 'lsp', score: 100 });

check('无候选 → none', decide({ matches: [], current: { path: 'a.php', line: 1 } }).kind === 'none');

check(
  '自身被过滤，同文件另外两处声明进列表',
  (() => {
    const d = decide({
      matches: [lsp('app/Helper/Functions.php', 107), lsp('app/Helper/Functions.php', 210), lsp('app/Helper/Functions.php', 305)],
      current: { path: 'app/Helper/Functions.php', line: 107 },
    });
    return d.kind === 'pick' && d.matches.length === 2 && d.matches.every((m) => m.line !== 107);
  })(),
);

check(
  '只有自身 → 原地跳，不弹单项列表',
  (() => {
    const d = decide({ matches: [lsp('a.php', 9)], current: { path: 'a.php', line: 9 } });
    return d.kind === 'open' && d.match.line === 9;
  })(),
);

check(
  '自身之外只有一个声明 → 直接跳它',
  (() => {
    const d = decide({ matches: [lsp('a.php', 9), lsp('b.php', 12)], current: { path: 'a.php', line: 9 } });
    return d.kind === 'open' && d.match.path === 'b.php' && d.match.line === 12;
  })(),
);

check(
  '调用点无自身命中 → 所有声明都进列表',
  (() => {
    const d = decide({
      matches: [lsp('a.php', 9), lsp('b.php', 12), lsp('c.php', 20)],
      current: { path: 'call.php', line: 40 },
    });
    return d.kind === 'pick' && d.matches.length === 3;
  })(),
);

check(
  '弱匹配低分 → none，不硬跳',
  decide({ matches: [{ path: 'a.php', line: 9, kind: 'variable', score: 20 }], current: { path: 'call.php', line: 40 } }).kind === 'none',
);

check('列表上限 15 条', (() => {
  const matches = Array.from({ length: 20 }, (_, i) => lsp('m.php', i + 1));
  const d = decide({ matches, current: { path: 'call.php', line: 5 } });
  return d.kind === 'pick' && d.matches.length === 15;
})());

console.log(`\ndefinition 决策 ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
