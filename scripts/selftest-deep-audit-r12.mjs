#!/usr/bin/env node
/**
 * 第十二轮全功能深度审计落地特征测试（15 项确证缺陷）。
 * 用法：node scripts/selftest-deep-audit-r12.mjs
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const contextSrc = read('host/context.js')
const lintSrc = read('host/lint.js')
const formatSrc = read('host/format.js')
const turnsSrc = read('host/turns.js')
const openWithSrc = read('host/open-with.js')
const appSrc = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
const panelsSrc = read('src/client/50-panels.js')
const editorSrc = read('src/client/20-editor.js')
const shortcutsSrc = read('src/client/85-shortcuts.js')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}
function extractFn(src, signature) {
  const at = src.indexOf(signature)
  if (at < 0) throw new Error(`missing ${signature}`)
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(at, i + 1) }
  }
  throw new Error(`unbalanced ${signature}`)
}

/* ── 行为 1：GIT_CONFIG_PARAMETERS 等注入变量被 gitEnv 剔除 ───────────── */
{
  const prev = {
    GIT_CONFIG_PARAMETERS: "'core.worktree'='/tmp'",
    GIT_CONFIG_GLOBAL: '/tmp/evil',
    GIT_CONFIG_SYSTEM: '/tmp/evil',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/tmp/evil',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
  Object.assign(process.env, prev)
  try {
    const { gitEnv } = await import('../host/git-env.js')
    const env = gitEnv()
    check('gitEnv 剔除全部 GIT_CONFIG_* 注入并保留 GIT_CONFIG_NOSYSTEM',
      !Object.keys(env).some((k) => k.startsWith('GIT_CONFIG_') && k !== 'GIT_CONFIG_NOSYSTEM')
      && env.GIT_CONFIG_NOSYSTEM === '1'
      && env.GIT_TERMINAL_PROMPT === '0',
      JSON.stringify(env))
  } finally {
    for (const key of Object.keys(prev)) delete process.env[key]
  }
}

/* ── 行为 2：languageOf 不命中 LANG_BY_EXT 原型链 ──────────────────────── */
{
  const { languageOf } = await import('../host/fs.js')
  check('languageOf 原型链扩展名回落 plaintext',
    languageOf('a.__proto__') === 'plaintext' && languageOf('a.constructor') === 'plaintext'
    && languageOf('a.ts') === 'typescript',
    `${languageOf('a.__proto__')}/${languageOf('a.constructor')}/${languageOf('a.ts')}`)
}

/* ── 行为 3：fs.write 规范路径传给 noteUserWrite，noteUserWrite 落盘 ───── */
{
  const { register: registerFs } = await import('../host/fs.js')
  const { ProjectRegistry } = await import('../host/context.js')
  const turns = await import('../host/turns.js')
  const sandbox = mkdtempSync(join(tmpdir(), 'ide-r12-userpath-'))
  const root = join(sandbox, 'proj')
  mkdirSync(root)
  writeFileSync(join(root, 'a.txt'), '')
  const router = { methods: new Map(), assets: [], disposers: [], method(n, fn) { this.methods.set(n, fn) }, asset(prefix, resolver) { this.assets.push({ prefix, resolver }) }, onDispose(fn) { this.disposers.push(fn) } }
  const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry() }
  registerFs(router, env)
  turns.register(router, env)
  await env.projects.open(root)
  const seen = []
  const original = env.turns.noteUserWrite
  env.turns.noteUserWrite = async (r, p) => { seen.push(p); return await original(r, p) }
  try {
    await router.methods.get('ai.turnBegin')({ root, sessionId: 's1' }, {})
    await router.methods.get('fs.write')({ root, path: './a.txt', content: 'hello' }, {})
    const state = await router.methods.get('ai.turnState')({ root, sessionId: 's1' }, {})
    const turnId = state.active[0].turnId
    const key = createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 24)
    const manifest = JSON.parse(readFileSync(join(homedir(), '.dsh', 'ide-code', 'turns', 'roots', key, `${turnId}.json`), 'utf8'))
    check('fs.write ./a.txt 传给 noteUserWrite 规范相对路径',
      seen.length === 1 && Array.isArray(seen[0]) && seen[0][0] === 'a.txt', JSON.stringify(seen))
    check('noteUserWrite 记入 active manifest.userPaths',
      Array.isArray(manifest.userPaths) && manifest.userPaths.includes('a.txt'), JSON.stringify(manifest.userPaths))
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

/* ── 静态守卫：其余 12 项确证缺陷的关键不变量 ─────────────────────────── */
{
  const ensure = extractFn(contextSrc, '  ensure(root) {')
  check('ProjectRegistry.ensure darwin 仅 realpath.native 不折叠大小写',
    /realpathSync\.native\(candidate\)/.test(ensure)
    && !/toLowerCase\(\)/.test(ensure.split("process.platform === 'win32'")[0]))
  check('PHP lint 超时杀进程树', /import \{ killProcessTree[^}]*\} from '\.\/process-utils\.js'/.test(lintSrc) && /killProcessTree\(child\)/.test(lintSrc))
  check('format 内嵌块尾换行兼容 CRLF', /\.replace\(\/\(\?:\\r\\n\|\\n\)\+\$\/g, ''\)/.test(formatSrc))
  check('turnRestoreHunk 共享活跃会话守卫与 overlap 兜底',
    (turnsSrc.match(/await assertNoActiveTurn\(root\)/g) ?? []).length >= 2
    && (turnsSrc.match(/manifest\.overlap === undefined && await overlapsOtherTurn/g) ?? []).length >= 2)
  check('hunkAdjusted 也做 null 原型规范化',
    /hunkAdjusted: normalize\(manifest\.hunkAdjusted\)/.test(turnsSrc)
    && (turnsSrc.match(/: Object\.create\(null\)/g) ?? []).length >= 2)
  check('open.ack 原子移开后核对 token', /rename\(PENDING_FILE, claimed\)/.test(openWithSrc) && /stat\(claimed\)/.test(openWithSrc))
  check('pruneMissingTabs 保留脏标签',
    (appSrc.match(/tab\.dirty !== true/g) ?? []).length >= 2)
  check('pending entry 与 switchWorkspace 先对齐项目根',
    appSrc.indexOf('if (targetPath !== \'\') await openProjectPath(targetPath)', appSrc.indexOf('G.pendingEntryWorkspace = null'))
      < appSrc.indexOf("G.api('workspaces.sessions', { path: targetPath", appSrc.indexOf('G.pendingEntryWorkspace = null'))
    && appSrc.indexOf('await openProjectPath(workspace.path)')
      < appSrc.indexOf("G.api('workspaces.sessions', { path: workspace.path"))
  check('冲突文件不走直接暂存，右键提供解决入口',
    /unstaged\.filter\(\(item\) => item\.conflict !== true\)/.test(panelsSrc)
    && /rowMenu\.change\.conflict === true/.test(panelsSrc)
    && /setConflict\(changeWithRepo\(rowMenu\.change\)\)/.test(panelsSrc))
  check('rename/wrap 提交时校验模型版本与内容',
    /renameVersion/.test(editorSrc) && /renameContent/.test(editorSrc) && /wrapContent/.test(editorSrc)
    && /model\.getValue\(\) !== renameContent/.test(editorSrc))
  check('linkedEditingRanges await 后校验模型未变',
    /provideLinkedEditingRanges/.test(editorSrc) && /ideModelStillActive\(model, null, versionId\)/.test(editorSrc))
  check('DOM 快捷键桥忽略系统按键重复', /if \(event\.repeat === true\) return/.test(shortcutsSrc))
}

console.log(`r12 result: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
