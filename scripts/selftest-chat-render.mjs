#!/usr/bin/env node
// Markdown 渲染无障碍回归：任务列表复选框既保持 disabled/外观，又有可访问名称。
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const G = {};
vm.runInContext(fs.readFileSync(join(ROOT, 'src/client/18-markdown.js'), 'utf8'), vm.createContext({ G }));
const results = [];
function check(name, condition, detail) {
  results.push({ name, pass: !!condition });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${!condition && detail !== undefined ? ` :: ${detail}` : ''}`);
}

const plain = G.markdown.render('- [ ] 完成代码审查\n');
const input = /<input[^>]*>/.exec(plain)?.[0] ?? '';
check('任务列表复选框保持 type=checkbox 与 disabled', /^<input type="checkbox" disabled(?: [^>]*)?>$/.test(input) && !input.includes(' checked'), input);
check('未完成任务复选框以任务文本作为 aria-label', /aria-label="完成代码审查"/.test(input), input);

const done = G.markdown.render('- [x] 修复 **关键** [问题](https://example.com)\n');
const doneInput = /<input[^>]*>/.exec(done)?.[0] ?? '';
check('已完成任务保持 checked/disabled 且 aria-label 用纯文本任务名',
  doneInput.includes(' disabled') && doneInput.includes(' checked') && /aria-label="修复 关键 问题"/.test(doneInput), doneInput);

const injection = G.markdown.render('- [ ] "><img src=x onerror=alert(1)>\n');
const injectionInput = /<input[^>]*>/.exec(injection)?.[0] ?? '';
check('任务文本中的引号与尖括号在 aria-label 中被转义',
  injectionInput.includes('aria-label="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"') && !injection.includes('<img src=x'), injectionInput);

const empty = G.markdown.render('- [ ] \n');
const emptyInput = /<input[^>]*>/.exec(empty)?.[0] ?? '';
check('空任务文本仍有非空 aria-label 兜底', /aria-label="[^"]+"/.test(emptyInput), emptyInput);

const failed = results.filter((item) => !item.pass);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} assertions passed`);
if (failed.length > 0) process.exitCode = 1;
