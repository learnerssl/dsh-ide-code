#!/usr/bin/env node
/** 第三轮回归：任务目标存活判定、失败创建排队清理、切根时旧弹窗/横幅残留。 */
import { readFileSync } from 'node:fs';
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
function slice(src, start, end) {
  const a = src.indexOf(start);
  if (a < 0) throw new Error(`missing start ${start}`);
  const b = end === undefined ? src.length : src.indexOf(end, a);
  if (b < 0) throw new Error(`missing end ${end}`);
  return src.slice(a, b);
}

const term = read('src/client/30-terminal.js');
const app = read('src/client/89-app-helpers.js') + read('src/client/90-app.js');

{
  const part = slice(term, 'const drainPending = () => {', 'const createSession = useCallback');
  check('drainPending：任务目标为空时回填真实存活终端', /taskTargetRef\.current\.channelId === null[\s\S]*channelId: target\.id/.test(part));
}
{
  const part = slice(term, "return G.bus.on('terminal:send'", '/* 标签过多时');
  check('terminal:send：按 sessionsRef 判定活动端存活', /sessionsRef\.current[\s\S]*exited !== true/.test(part) && !/channelId:\s*activeRef\.current/.test(part));
  check('terminal:send：活动端已退出时任务目标先置空', /channelId:\s*activeAlive\s*\?\s*activeId\s*:\s*null/.test(part));
}
{
  const part = slice(term, '} catch (createError) {', '} finally {');
  check('自动创建失败：按 root/generation 清本次排队输入', /pendingInputRef\.current\s*=\s*pendingInputRef\.current\.filter\([\s\S]*item\.root !== targetRoot[\s\S]*item\.generation !== generation/.test(part));
  check('自动创建失败：不再依赖 activeRef 是否为空', !/activeRef\.current\s*===\s*null/.test(part));
}
{
  const part = slice(app, 'const applyProject = useCallback', 'const openProjectPath = useCallback');
  const saved = part.indexOf('if (ok !== true) return false');
  const cleared = part.indexOf('setModal(null)');
  const switched = part.indexOf('G.projectRoot = nextRoot');
  check('applyProject：脏保存成功后无条件清弹窗与横幅状态', saved > 0 && cleared > saved
    && part.includes("setModalError('')") && part.includes('setModalPending(false)')
    && part.includes("setBanner('')") && part.includes('setBannerAction(null)'));
  check('applyProject：清理旧 modal/bannerAction 后才切 root', cleared > 0 && switched > cleared && !part.includes('if (hadDraftPrompt)'));
}

console.log(`selftest-r3-termapp: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
