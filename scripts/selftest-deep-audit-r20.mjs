#!/usr/bin/env node
/**
 * 第二十轮全功能深度审计回归断言。
 * 只锁本轮审计确认必须保留的边界，不复述实现细节。
 * 用法：node scripts/selftest-deep-audit-r20.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const lsp = read('host/lsp.js')
/* 服务内再 spawn 的 PATH 若带上仓库 node_modules/.bin，会绕过 resolveExecutable 的信任边界 */
check('LSP 外部服务 PATH 只信任显式配置的项目本地二进制', lsp.includes("dirsWith(localBin === true ? root : '')"))
check('LSP localBin 由启动方式标记且仅 configured 为真', (lsp.match(/localBin: true/g) ?? []).length === 1
  && (lsp.match(/localBin: false/g) ?? []).length === 2
  && lsp.includes('externalEnv(root, launch.localBin === true)'))
check('LSP 流式头部无终止符时有大小上限', lsp.includes("'语言服务消息头部超长'") && lsp.includes('this.buffer.length > MAX_LSP_MESSAGE'))
/* checkedAt=0 是未探测，不是不可用 */
check('Docker 状态只在探测后提示不可用', lsp.includes('Number(docker.checkedAt ?? 0) > 0 && !docker.available'))

const turns = read('host/turns.js')
check('整文件恢复拒绝 oversize/unreadable 快照', turns.includes('isUnsupportedSnapshotEntry(currentEntry) || isUnsupportedSnapshotEntry(expected)'))
check('预检与锁内都拒绝不可核对内容的恢复', (turns.match(/isUnsupportedSnapshotEntry\(currentEntry\) \|\| isUnsupportedSnapshotEntry\(expected\)/g) ?? []).length >= 3)

const git = read('host/git.js')
/* turns 清单按项目根建键（turns.js:1113），嵌套仓库与仓库子目录都必须查 project.root */
/* 需求变化（2026-12-31）：暂守卫扩到 git.stage/unstage/stageHunk（653 行互斥清单含「暂存」），
   ctx.project.root 形式 4→7，project.root 形式仍 4 */
check('Git 改工作树守卫按项目根检查回合', (git.match(/assertNoActiveTurn\(env, ctx\.project\.root, /g) ?? []).length === 7
  && (git.match(/assertNoActiveTurn\(env, project\.root, /g) ?? []).length === 4)

const fsHost = read('host/fs.js')
check('保存新内容同样受文本上限约束', fsHost.includes("Buffer.byteLength(body.content, 'utf8') > TEXT_LIMIT"))
check('软链保存同时登记真实目标', fsHost.includes('real !== canonical && withinRoot(root, real)'))
check('批量替换/复制/粘贴/上传逐项登记用户写', (fsHost.match(/recordUserWrites\(env, root, rel\)/g) ?? []).length >= 2
  && fsHost.includes('recordUserWrites(env, root, writtenPath)')
  && fsHost.includes('recordUserWrites(env, root, outcome.path)'))
check('批量收尾不再一次性登记', !fsHost.includes('await recordUserWrites(env, root, replacedFiles)')
  && !fsHost.includes('await recordUserWrites(env, root, copied.map((item) => item.to))')
  && !fsHost.includes('await recordUserWrites(env, root, written.map((item) => item.path))'))

const core = read('src/client/00-core.js')
check('dockerHint 区分未探测与不可用', core.includes('Number(status?.docker?.checkedAt) > 0 && status.docker.available === false'))

const app = read('src/client/90-app.js')
check('同一路径保存串行队列', app.includes('const saveFileDirect = useCallback') && app.includes('const saveSerializedQueueRef = useRef(new Map())')
  && app.includes('saveSerialized(path, () => saveFileDirect(path, options))'))
check('重命名不搬运自动保存计时器而是清掉重建', app.includes("for (const [key, timer] of Array.from(autoSaveTimersRef.current.entries()))")
  && !app.includes('pipelineErrorCursorRef.current, autoSaveTimersRef.current]'))
check('重开关闭标签遇到切项目停止且归还历史', app.includes('if (G.projectRoot !== root) {') && app.includes('history.record(root, entry)'))
check('关闭空 diff 保仍开着的同路径普通标签', app.includes("ordinary.path === wsPath") === false
  && app.includes("item.path === wsPath && item.kind !== 'diff'") && app.includes('(ordinary === undefined ? null : wsPath)'))

/* 空组也要摘掉：terminal.create 先建组再 await spawn，忘了项目时空组若留在 groups 里，
   spawn 完成后的 !groups.has(root) 守卫失效，新 PTY 会落进已遗忘项目变成孤儿。 */
{
  const { disposeTerminalsForRoot } = await import('../host/terminal.js')
  const root = '/tmp/dsh-selftest-forgotten-project'
  globalThis.__ideTerminalStore = { groups: new Map([[root, new Map()]]), sessions: new Set(), pending: new Map() }
  await disposeTerminalsForRoot(root)
  check('遗忘项目时空终端组同样被移除', globalThis.__ideTerminalStore.groups.has(root) === false)
  delete globalThis.__ideTerminalStore
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
