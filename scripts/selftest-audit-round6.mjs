#!/usr/bin/env node
/** 第六轮功能审计回归：目录登记展开、批量替换指纹、只读 diff 与大小拒绝、Git 破坏性操作提示、问题面板明细。 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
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
    const c = src[i]; const n = src[i + 1];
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

// 1. 目录展开：复制/粘贴整个目录后撤销整轮不删用户文件
{
  const hostFs = read('host/fs.js');
  const start = hostFs.indexOf('async function expandTreePaths');
  const open = hostFs.indexOf('{', start);
  const signature = hostFs.slice(start, open);
  const body = hostFs.slice(open, matchingBrace(hostFs, open) + 1);
  const temp = mkdtempSync(join(os.tmpdir(), 'idecode-expand-'));
  mkdirSync(join(temp, 'pack', 'deep'), { recursive: true });
  writeFileSync(join(temp, 'pack', 'a.php'), 'a');
  writeFileSync(join(temp, 'pack', 'deep', 'b.js'), 'b');
  writeFileSync(join(temp, 'single.txt'), 's');
  try {
    /* 直接跑源片段：两个依赖只来自 node 内置模块 */
    const moduleSource = `import { lstat, readdir } from 'node:fs/promises'; import { join } from 'node:path';
${signature}${body}
export { expandTreePaths };`;
    const url = 'data:text/javascript,' + encodeURIComponent(moduleSource);
    const mod = await import(url);
    const out = await mod.expandTreePaths(temp, ['pack', 'single.txt']);
    check('目录展开为逐个文件路径', out.includes('pack/a.php') && out.includes('pack/deep/b.js') && out.includes('single.txt'),
      JSON.stringify(out));
    check('展开结果不含目录本身', out.every((item) => !item.endsWith('pack') && !item.endsWith('deep')), JSON.stringify(out));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// 2. 批量替换：搜索指纹随结果下发，Host 按指纹拒绝漂移文件
{
  const hostFs = read('host/fs.js');
  const client = read('src/client/50-panels.js');
  check('Host 批量替换比对内容指纹', hostFs.includes("revisionOf(buffer, info.mtimeMs) !== revisions[rel]")
    && hostFs.includes("return { kind: 'stale' }"));
  check('Host 返回 stale 标记', hostFs.includes('stale: staleFiles.length > 0'));
  check('客户端回传 revisions', client.includes('revisions: Object.fromEntries(view.files'));
  check('客户端 stale 时同步已写文件再重搜', client.includes('const writtenOnStale = Array.isArray(value?.replacedFiles)'));
  check('客户端提示部分替换失败', client.includes("value.failed.length > 0) setReplaceError(t('search.replaceFailed'))"));
}

// 3. 工作树 diff 拒绝超限/二进制，不再显示空 diff
{
  const app = read('src/client/90-app.js');
  check('工作树侧拒绝 tooLarge/binary', app.includes("change.staged !== true && (file?.tooLarge === true || file?.binary === true)"));
  check('索引侧拒绝 tooLarge/binary', app.includes("shown.tooLarge === true || shown.binary === true"));
  check('commit 侧拒绝 tooLarge/binary', app.includes("indexDoc.tooLarge === true || indexDoc.binary === true"));
  const zh = read('src/client/05-i18n.js');
  check('diff.tooLarge 双语文案存在', zh.includes("'diff.tooLarge': '文件过大或为二进制，无法显示差异'"));
}

// 4. 只读 diff 不接收格式化命令
{
  const editor = read('src/client/20-editor.js');
  check('只读 diff 拦截格式化命令', editor.includes("view.diffReadOnly === true && commandId.includes('format')"));
  check('formatReadOnlyDiff 文案存在', read('src/client/05-i18n.js').includes("'editor.formatReadOnlyDiff'"));
}

// 5. 格式化整篇替换后恢复光标/滚动；切根清空 viewState
{
  const editor = read('src/client/20-editor.js');
  check('格式化前后保存/恢复 viewState', editor.includes('const viewState = editor !== null') && editor.includes('editor.restoreViewState(viewState)'));
  check('切根清空 viewState 并 Dispose 模型', editor.includes('viewStatesRef.current.clear()') && editor.includes('modelsRootRef.current = root'));
}

// 6. info/hint 诊断进明细且标明 200 条截断
{
  const editor = read('src/client/20-editor.js');
  const panels = read('src/client/50-panels.js');
  check('发布问题包含全部 severity', editor.includes('itemsTruncated: items.length > 200')
    && !editor.includes('if (errors > 0 || warnings > 0) next[path]'));
  check('面板显示截断提示', panels.includes("itemsTruncated: entry.itemsTruncated === true") && panels.includes("t('problems.truncated')"));
}

// 7. Git 破坏性操作：探测失败不吞、清单失败即中止、行历史保留重命名
{
  const git = read('host/git.js');
  check('discardAll 暂存探测不再吞错', !git.includes("['diff', '--cached', '--name-only', '--', scope]).catch(() => '')"));
  check('discardAll 未跟踪清单不再吞错', git.includes("--exclude-standard', '-z', '--', scope])).split"));
  check('行历史不再禁重命名', git.includes("'-M',") && !/\'-n\$\{limit\}'[^\]]*\.includes\('--no-renames'\)/.test(git)
    && !/[\s\S]{0,300}'-L\$\{start\}'.*?'--no-renames'/.test(git));
  check('已暂存改动会被告知一并丢弃', read('src/client/05-i18n.js').includes('已暂存的改动会被一并丢弃'));
  check('已跟踪文件丢弃前确认', read('src/client/50-panels.js').includes("t('git.discardFileConfirm')"));
}

// 8. 提交新增文件从行历史打开不再误报缺失
{
  const app = read('src/client/90-app.js');
  check('缺一侧视为新增/删除，只有两侧都缺才报错', app.includes('if (leftMissing && rightMissing)'));
}

// 9. 暂存后只关本次 diff 标签
{
  const app = read('src/client/90-app.js');
  check('按 diff kind 关闭，不按 path 连带关普通标签', app.includes("!(item.path === wsPath && item.kind === 'diff')"));
}

console.log(`selftest-audit-round6: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
