#!/usr/bin/env node
/** 审计3编辑器 controller 回归：进入/退出 diff 时必须恢复主编辑器的 file controller。 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dirname, join, resolve } from 'node:path';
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
function blockAt(src, start) {
  const open = src.indexOf('{', start);
  if (open < 0) throw new Error(`missing brace after ${start}`);
  return src.slice(start, matchingBrace(src, open) + 1);
}
const scopeOrNull = (c) => c === null || c === undefined ? String(c) : String(c.scope);

/** 从真实源码抽取三个语句块：主编辑器 file controller、diff effect 的写入与 cleanup。 */
const editorSrc = read('src/client/20-editor.js');
const fileScopeIdx = editorSrc.indexOf("scope: 'file'");
const diffScopeIdx = editorSrc.indexOf("scope: 'diff'");
if (fileScopeIdx < 0 || diffScopeIdx < 0) throw new Error('missing controller scope markers');
const fileAssignIdx = editorSrc.lastIndexOf('G.__ideEditorController = {', fileScopeIdx);
const diffAssignIdx = Math.max(
  editorSrc.lastIndexOf('G.__ideEditorController = {', diffScopeIdx),
  editorSrc.lastIndexOf('const diffController = {', diffScopeIdx),
);
const cleanupIdx = editorSrc.lastIndexOf('if (G.__ideEditorController');
if (fileAssignIdx < 0 || diffAssignIdx < 0 || cleanupIdx < 0) throw new Error('missing controller blocks');

const fileBlock = blockAt(editorSrc, fileAssignIdx);
const diffBlock = blockAt(editorSrc, diffAssignIdx);
const cleanupBlock = blockAt(editorSrc, cleanupIdx);
const saveStmt = editorSrc.match(/\bconst\s+previousController\s*=\s*G\.__ideEditorController\s*;?/)?.[0] ?? '';
const assignStmt = editorSrc.match(/\bG\.__ideEditorController\s*=\s*diffController\s*;?/)?.[0] ?? '';

/** 一次完整场景：主编辑器设 file controller → 进入 diff → 退出 diff（cleanup）。 */
function scenario({ editorAlive }) {
  const G = {};
  const editorRef = { current: editorAlive ? { stub: 'main-editor' } : null };
  const instance = {};
  const ctx = vm.createContext({ G, editorRef, instance, console });
  vm.runInContext([
    fileBlock,
    ';globalThis.__fileController = G.__ideEditorController;',
    saveStmt,
    diffBlock,
    assignStmt,
    ';globalThis.__diffSeen = G.__ideEditorController;',
    cleanupBlock,
    ';globalThis.__after = G.__ideEditorController;',
  ].join('\n'), ctx);
  return { fileController: ctx.__fileController, diffSeen: ctx.__diffSeen, after: ctx.__after };
}

// 1) 正常退出 diff：必须恢复进入 diff 前那个 file controller（同一对象引用）
{
  const r = scenario({ editorAlive: true });
  check('进入 diff 后 controller.scope 为 diff', r.diffSeen?.scope === 'diff', scopeOrNull(r.diffSeen));
  check('原 file controller 有效', r.fileController?.scope === 'file', scopeOrNull(r.fileController));
  check('退出 diff 恢复原 file controller（同一对象）', r.after === r.fileController,
    `after=${scopeOrNull(r.after)} expected=file`);
}

// 2) 组件卸载（主编辑器已清理，editorRef.current=null）：不得复活旧 file controller
{
  const r = scenario({ editorAlive: false });
  check('卸载时不复活旧 file controller', r.after !== r.fileController,
    `after=${scopeOrNull(r.after)} fileController=${scopeOrNull(r.fileController)}`);
}

console.log(`\n通过 ${passed}，失败 ${failed}`);
if (failed > 0) process.exitCode = 1;
