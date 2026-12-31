#!/usr/bin/env node
/** 深度审查最终修复回归：SSH 等号配置、git 状态缓存失效、终端退出会话、对比标签保存。 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSshConfig } from '../host/ssh.js';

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
function extractBody(src, startMarker) {
  const at = src.indexOf(startMarker);
  if (at < 0) throw new Error(`missing marker ${startMarker}`);
  const arrow = src.indexOf('=>', at);
  const open = src.indexOf('{', arrow);
  return src.slice(open, matchingBrace(src, open) + 1);
}

// 1. ssh_config 等号写法
{
  const hosts = parseSshConfig('Host=prod\n  HostName=prod.example.com\n  User=deploy\n  Port=2222\n');
  check('ssh_config 等号分隔的 Host/HostName/User/Port 被解析', hosts.length === 1
    && hosts[0].alias === 'prod' && hosts[0].host === 'prod.example.com'
    && hosts[0].user === 'deploy' && hosts[0].port === '2222', JSON.stringify(hosts));
}

// 1b. Host 多别名各出一条；同名多段按 OpenSSH 首个取值合并，补缺不覆盖
{
  const multi = parseSshConfig('Host alpha beta\n  HostName shared.example.com\n  User u\n  Port 2200\n');
  check('Host 多别名各出一条目并共享块内参数', multi.length === 2
    && multi[0].alias === 'alpha' && multi[1].alias === 'beta'
    && multi.every((h) => h.host === 'shared.example.com' && h.user === 'u' && h.port === '2200'), JSON.stringify(multi));
  const merged = parseSshConfig('Host Prod\n  HostName p1.example.com\nHost prod\n  Port 2222\n  User later\nHost prod\n  Port 2201\n  User earlier\n');
  check('同名多段补缺不覆盖，展示保留首个写法', merged.length === 1
    && merged[0].alias === 'Prod' && merged[0].host === 'p1.example.com'
    && merged[0].port === '2222' && merged[0].user === 'later', JSON.stringify(merged));
  const firstWins = parseSshConfig('Host x\n  HostName a\n  HostName b\n');
  check('同一块内同名键也取首个值', firstWins.length === 1 && firstWins[0].host === 'a', JSON.stringify(firstWins));
}

// 1c. 回放期间协议应答过滤：DA1/DA2/DA3、DSR/CPR、OSC4/10 应答必须拦住，正常输入必须放行
{
  const src = read('src/client/30-terminal.js');
  const start = src.indexOf('function ideTermIsProtocolReply(');
  const open = src.indexOf('{', start);
  const fnSource = src.slice(start, matchingBrace(src, open) + 1);
  const isReply = new Function(`${fnSource}; return ideTermIsProtocolReply`)();
  const replies = [
    '\x1b[?1;2c',            // DA1
    '\x1b[>0;276;0c',        // DA2
    '\x1b[=1;2;3c',          // DA3
    '\x1b[12;40R',           // CPR
    '\x1b[?12;40R',          // DECXCPR
    '\x1b]4;1;rgb:1234/5678/9abc\x07',  // OSC4 BEL
    '\x1b]4;2;#112233\x1b\\',           // OSC4 ST
    '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', // OSC10
  ];
  check('协议应答全部识别', replies.every((item) => isReply(item) === true), JSON.stringify(replies.filter((item) => isReply(item) !== true)));
  const inputs = ['ls -la\r', '\x1b[A', 'a\x1b[1;2c', '\x1b[>0;276;0cX', '输入中文\r'];
  check('正常输入不误伤', inputs.every((item) => isReply(item) === false), JSON.stringify(inputs.filter((item) => isReply(item) !== false)));
}

// 1d. terminal.input 返回 ok:false/dropped 时客户端提示“输入过大，未送达”
{
  const src = read('src/client/30-terminal.js');
  const start = src.indexOf('const postInput = ');
  const open = src.indexOf('{', src.indexOf('=>', start));
  const fnSource = src.slice(start, matchingBrace(src, open) + 1);
  const makePostInput = new Function('inputChain', 'G', 'setNoticeSafe', 'scheduleReconnect', 'root', 'terminalId', 'ideTermDebug', 't', `${fnSource}\nreturn postInput`);
  const t = (key) => key === 'terminal.inputTooLarge' ? '输入过大，未送达' : key;
  const notices = [];
  let reconnects = 0;
  const post = makePostInput(Promise.resolve(), { api: async () => ({ ok: false, dropped: true }), errorText: (error) => String(error) },
    (message) => notices.push(message), () => { reconnects += 1; }, '', 'term-x', () => {}, t);
  post('too-big');
  await new Promise((done) => setImmediate(done));
  check('超限输入提示未送达且不重连', notices.filter((m) => m === '输入过大，未送达').length === 1 && reconnects === 0, JSON.stringify({ notices, reconnects }));
  const okNotices = [];
  const postOk = makePostInput(Promise.resolve(), { api: async () => ({ ok: true }), errorText: (error) => String(error) },
    (message) => okNotices.push(message), () => {}, '', 'term-x', () => {}, t);
  postOk('pwd\r');
  await new Promise((done) => setImmediate(done));
  check('正常输入不提示错误', okNotices.length === 0, JSON.stringify(okNotices));
}

// 2. git 变更后 2s 内的 git.status 不得命中旧缓存
{
  const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js');
  const start = appSrc.indexOf('const gitStatusApiRaw = G.api');
  const end = appSrc.indexOf('function readJson', start);
  const slice = appSrc.slice(start, end);
  let rawCalls = 0;
  const G = { api: async (method) => { rawCalls += 1; return { method, n: rawCalls }; } };
  const ctx = { G, window: { addEventListener() {} }, Date, JSON, Map };
  vm.createContext(ctx);
  vm.runInContext(slice, ctx);
  const first = await G.api('git.status', { root: '/p' });
  await G.api('git.commit', { root: '/p', message: 'm' });
  const second = await G.api('git.status', { root: '/p' });
  check('git 变更清除 git.status 缓存', rawCalls === 3 && first.n === 1 && second.n === 3, `rawCalls=${rawCalls} second=${second.n}`);
}

// 3. 已退出终端不能吞掉排队输入；新建按钮不能把退出标签计入 8 个上限
{
  const termSrc = read('src/client/30-terminal.js');
  const sent = [];
  const ctx = vm.createContext({
    pendingInputRef: { current: [{ text: 'ssh prod', root: '/p', generation: 1 }] },
    rootRef: { current: '/p' },
    bootRef: { current: 1 },
    activeRef: { current: 'exited' },
    channelsRef: { current: new Map([['exited', { channel: { send: (t) => sent.push(`exited:${t}`) }, root: '/p', generation: 1 }], ['live', { channel: { send: (t) => sent.push(`live:${t}`) }, root: '/p', generation: 1 }]]) },
    sessionsRef: { current: [{ id: 'exited', exited: true }, { id: 'live', exited: false }] },
    taskTargetRef: { current: null },
  });
  const drainFn = vm.runInContext(`(() => ${extractBody(termSrc, 'const drainPending = () => {')})`, ctx);
  drainFn();
  check('活动终端已退出时输入改投存活终端且不丢队列', sent.length === 1 && sent[0] === 'live:ssh prod' && ctx.pendingInputRef.current.length === 0, JSON.stringify(sent));
  const canCreateLine = termSrc.match(/const canCreate = .*?\n/)[0];
  const canCreate = vm.runInNewContext(`${canCreateLine} canCreate`, {
    root: '/p', assets: { status: 'ready' }, creating: false, restoring: false,
    sessions: Array.from({ length: 8 }, (_, i) => ({ id: String(i), exited: true })),
  });
  check('8 个已退出标签仍可新建终端', canCreate === true, String(canCreate));
}

// 4. 两文件对比标签（虚拟路径）保存必须走 saveCompareRef，不能走 fs.write(saveFile)
{
  const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js');
  const body = extractBody(appSrc, 'const beforeSearchReplace = useCallback(');
  const saved = [];
  const fn = vm.runInNewContext(`(async (payload) => ${body})`, {
    flushBuffersRef: { current() {} },
    editorBuffersRef: { current: new Map() },
    tabsRef: { current: [{ path: 'ide-diff:a::b', dirty: true, kind: 'diff', diff: { compare: true } }] },
    saveFile: async () => { saved.push('saveFile'); return false; },
    saveCompareRef: { current: async (path) => { saved.push(path); return true; } },
  });
  /* 真实调用会带 replace payload；没有范围时退回全量（含脏对比标签） */
  const ok = await fn({});
  check('搜索替换前的脏对比标签走 saveCompareRef 而非 saveFile', ok === true && saved.length === 1 && saved[0] === 'ide-diff:a::b', JSON.stringify(saved));
  const applyProject = appSrc.slice(appSrc.indexOf('const applyProject = useCallback('), appSrc.indexOf('const openProjectPath = useCallback('));
  check('切换工作区的脏对比标签也走 saveCompareRef', /saveCompareRef\.current\?\.\(tab\.path\)/.test(applyProject) && /tab\.kind === 'diff' && tab\.diff\?\.compare === true/.test(applyProject));
}

// 切项目发生在首屏渲染之后：useCallback 捕获的 project 仍是 null，projectRef 才是当前值
{
  const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js');
  const body = extractBody(appSrc, 'const applyProject = useCallback(');
  const saved = [];
  const noop = () => {};
  const tab = { path: 'a.php', dirty: true };
  const ctx = {
    flushDraftBackupsRef: { current: noop },
    project: null,
    projectRef: { current: { root: '/p' } },
    tabsRef: { current: [tab] },
    activePathRef: { current: 'a.php' },
    /* 真实保存成功后标签会变干净；这里同步清 dirty，否则会命中「写盘期间又有输入」的中止分支 */
    saveFileRef: { current: async (path) => { saved.push(path); tab.dirty = false; return true } },
    saveCompareRef: { current: async () => true },
    draftPromptRef: { current: null },
    setModal: noop, setModalError: noop, setModalPending: noop, setBanner: noop, setBannerAction: noop,
    G: { projectRoot: '/p', cursorStore: { set: noop } },
    window: { clearTimeout: noop },
    sessionSaveTimerRef: { current: null },
    ideWorkspaceSessionKey: () => 'k',
    buildWorkspaceSession: () => ({}),
    sessionGenerationRef: { current: 0 },
    applySeqRef: { current: 0 },
    restoringRootRef: { current: null },
    pickerFilesSeqRef: { current: 0 },
    restoreTaskRef: { current: null },
    navPendingRef: { current: null },
    syncNavAvailability: noop,
    setProject: noop,
    writeJson: noop,
    IDE_LS: {},
    setTabs: noop, setActivePath: noop, setSelection: noop,
    selectionTimerRef: { current: null },
    pendingSelectionRef: { current: null },
    clearEditorBuffers: noop,
    flushTimerRef: { current: null },
    setGitStatus: noop, cancelSymbolSearch: noop, setPicker: noop,
    setRefreshToken: noop, setGitRefreshToken: noop, setSshRefreshToken: noop,
  };
  const fn = vm.runInNewContext(`(async (value) => ${body})`, ctx);
  const ok = await fn({ root: '/q' });
  check('切换工作区的脏文件写盘不读陈旧 project 闭包', ok === true && saved.length === 1 && saved[0] === 'a.php', JSON.stringify(saved));
}

// 工作区会话恢复失败：只清恢复标记，不用当前（可能为空）的标签集合覆写磁盘快照
{
  const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js');
  const start = appSrc.indexOf('const session = readJson(ideWorkspaceSessionKey(root))');
  const block = appSrc.slice(start, appSrc.indexOf('}, [project?.root, restoreWorkspaceSession, recoverDrafts])', start));
  check('恢复会话 IIFE 捕获失败且只在成功后写回快照',
    /catch \(error\) \{/.test(block) && /if \(restored\) \{/.test(block) && /restored = true/.test(block) && block.includes('恢复工作区会话失败'),
    JSON.stringify({ hasCatch: /catch \(error\) \{/.test(block), hasGuard: /if \(restored\) \{/.test(block) }));
}

// 恢复工作区会话期间用户手动切文件：后续静默打开与末尾 setActivePath 都不能抢回焦点
{
  const appSrc = read('src/client/90-app.js');
  const start = appSrc.indexOf('const restoreWorkspaceSession = useCallback(');
  const block = appSrc.slice(start, appSrc.indexOf('}, [openFile])', start));
  const guards = (block.match(/activePathRef\.current !== expected/g) ?? []).length;
  check('恢复会话不抢用户焦点', guards >= 2 && block.includes('expected = activePathRef.current'),
    JSON.stringify({ guards }));
}

console.log(`\nRESULT ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
