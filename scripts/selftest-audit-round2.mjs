#!/usr/bin/env node
/** 第二轮深审静态源码 seam 断言（非行为回归）：状态残留、草稿/预览持久化、路径边界、会话生命周期、错误归因。 */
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

const app = read('src/client/90-app.js');
const term = read('src/client/30-terminal.js');
const git = read('host/git.js');
const openWith = read('host/open-with.js');
const lsp = read('host/lsp.js');
const lint = read('host/lint.js');
const chat = read('host/chat.js');
const format = read('host/format.js');

// 1. 恢复终端列表只剩已退出会话时，排队任务补建存活终端
{
  const part = slice(term, 'const restored = []', '} catch (listError)');
  check('终端恢复：已退出列表有排队输入时补建终端', part.includes('pendingInputRef.current.length > 0') && part.includes('createSession(generation)'));
}
// 2. 虚拟标签不得沿用旧文件选区
{
  const part = slice(app, 'const selectionForChat = useMemo', '/* ── IDE 专属快捷键');
  check('选区引用：非当前文件标签不沿用旧选区', part.includes('activeFileForChat') && part.includes('selection.path'));
}
// 3. 项目切换清掉待提交选区定时器
{
  const part = slice(app, 'setTabs([])', 'setGitStatus(null)');
  check('项目切换：清除选区定时器与待提交值', part.includes('selectionTimerRef.current') && part.includes('pendingSelectionRef.current'));
}
// 4. pagehide 不绕过保存流水线拦截
{
  const part = slice(app, 'const flushPending = () => {', "window.addEventListener('pagehide'");
  check('pagehide：跳过被自检拦截的文件', part.includes('pipelineBlockedRef.current.has(tab.path)'));
}
// 5. 关闭流水线开关后自动保存重新排定
{
  const auto = slice(app, '/* 自动保存：dirty 后 700ms', '/* 关窗/刷新前的最后一道保险');
  const deps = auto.slice(auto.lastIndexOf('}, ['));
  check('自动保存 effect 依赖流水线开关', deps.includes('pipelinePrefs'));
}
// 6. 预览确认写盘失败后不标记已预览
{
  const part = slice(app, 'const confirmPipelinePreview = useCallback', '/* 搜索面板批量替换前');
  const atMark = part.indexOf('markPreviewed(');
  const atSave = part.indexOf('const ok = await saveFile(pending.path');
  check('预览确认：写盘成功才标记已预览', atMark > 0 && atSave > 0 && atMark > atSave);
}
// 7. 移动已打开文件同步重映射草稿
{
  const part = slice(app, 'const moveOpenPaths = useCallback', 'const onSearchFilesChanged');
  check('移动文件：同步草稿路径', part.includes("G.api('fs.draftSave'") && part.includes("G.api('fs.draftRemove'"));
}
// 8. git.discard 混合非法路径整批拒绝
{
  const part = slice(git, "router.method('git.discard'", "const removed = []");
  check('git.discard：执行前整批校验路径', part.includes('toGitPaths(ctx, body)'));
}
// 9. open.watch 建立监听后补发一次，覆盖首次 emit 与 watcher 安装间隙
{
  const part = slice(openWith, 'await emit()', 'await new Promise((resolve) => {');
  check('open.watch：建立监听后补发', part.split('await emit()').length - 1 >= 2);
}
// 10. LSP openDocument 校验 realpath
{
  const part = slice(lsp, 'async function openDocument', 'if (typeof body.content');
  check('LSP openDocument：校验解析软链后的真实路径', part.includes('realpathSync(absolute)'));
}
// 11. lint diagnose 校验 realpath
{
  const part = slice(lint, 'export async function diagnose', 'const extension =');
  check('lint diagnose：校验解析软链后的真实路径', part.includes('realpath(absolute)'));
}
// 13. 聊天流每段活动都重置总超时
{
  const part = slice(chat, 'for (;;) {', 'if (next === ABORTED) break');
  check('chat 流：收到活动即重置超时', part.includes('armTimeout()'));
}
// 14. 格式化回退错误标出实际命中的工具
{
  const part = slice(format, 'async function runExternal', 'if (result.stdout');
  check('格式化错误：使用实际候选工具名', part.includes('candidate.label'));
}

console.log(`audit-round2 static seams: ${passed} passed, ${failed} failed（仅静态源码断言，不代表行为覆盖）`);
process.exitCode = failed === 0 ? 0 : 1;
