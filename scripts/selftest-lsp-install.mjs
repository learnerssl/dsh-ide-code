#!/usr/bin/env node
/**
 * 懒装语言服务（pyright / intelephense）的失败路径自测。
 *
 * 为什么单独一组：这两个包移出 dependencies 后，「首次打开自动安装」成了第一句
 * 必然走到的代码，但原来的失败分支只有真联网跑 npm 才会执行到；失败时抛的是
 * 裸 Error，经 sendError 变成 500 internal，而客户端保存自检把 500 吞成「未检查」，
 * 用户看不到任何原因。这里用注入的 spawn/exists 把三条分支钉住：
 *   1) 并发两次只装一次（单飞）
 *   2) npm 退出码非 0 → ApiError('lsp-install-failed')，短句单行，含手动安装提示
 *   3) 安装成功但入口文件仍缺失 → 同一个对外错误码
 * 用法：node scripts/selftest-lsp-install.mjs
 */
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const lsp = await import(pathToFileURL(join(repoRoot, 'host', 'lsp.js')).href)

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const tick = () => new Promise((done) => setTimeout(done, 0))

/** 假 npm 子进程：只要 stderr 与 exit/error 三个事件位。 */
function fakeChild() {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  return child
}

/* ── 1) 单飞 ───────────────────────────────────────────────────────────── */
const spawns = []
let installed = false
lsp.setInstallHooks({
  exists: async () => installed,
  spawn: () => {
    const child = fakeChild()
    spawns.push(child)
    return child
  },
})
const entry = '/fake/node_modules/pyright/langserver.index.js'
const first = lsp.ensureServerForTest('pyright', entry)
const second = lsp.ensureServerForTest('pyright', entry)
await tick()
check('并发两次只启动一次 npm', spawns.length === 1, `spawns=${spawns.length}`)
installed = true
spawns[0].emit('exit', 0)
const results = await Promise.all([first, second])
check('并发两次都拿到同一个入口', results[0] === entry && results[1] === entry, JSON.stringify(results))

/* ── 2) npm 退出码非 0 ─────────────────────────────────────────────────── */
installed = false
const failSpawns = []
const failCalls = []
const stateHome = join(tmpdir(), 'ide-code-lsp-state-test')
process.env.IDE_CODE_LSP_HOME = stateHome
lsp.setInstallHooks({
  exists: async () => installed,
  spawn: (command, args, options) => {
    const child = fakeChild()
    failSpawns.push(child)
    failCalls.push({ command, args, options })
    return child
  },
})
process.env.OPENAI_API_KEY = 'selftest-leaky-key'
const failing = lsp.ensureServerForTest('intelephense', '/fake/node_modules/intelephense/lib/intelephense.js')
await tick()
failSpawns[0].stderr.emit('data', 'npm ERR! code EAI_AGAIN\nnpm ERR! network\n')
failSpawns[0].emit('exit', 1)
let thrown = null
try {
  await failing
} catch (error) {
  thrown = error
}
check('失败抛出 ApiError 且 code 为 lsp-install-failed', thrown?.name === 'ApiError' && thrown?.code === 'lsp-install-failed', JSON.stringify({ name: thrown?.name, code: thrown?.code }))
check('对外消息是单行短句（多行 npm 原文只进日志）', typeof thrown?.message === 'string' && thrown.message.includes('\n') === false, JSON.stringify(thrown?.message))
check('消息给出手动安装命令与日志路径', thrown?.message.includes('npm install --no-save --no-package-lock --prefix ') && thrown?.message.includes(' intelephense') === true && thrown?.message.includes('ide-host.log') === true, JSON.stringify(thrown?.message))
check('HTTP 状态为 503', thrown?.status === 503, String(thrown?.status))
check('npm 安装环境已剔除凭据类变量', failCalls[0]?.options?.env?.OPENAI_API_KEY === undefined, JSON.stringify({ key: failCalls[0]?.options?.env?.OPENAI_API_KEY }))
check('补装前缀指向状态目录而不是插件包', Array.isArray(failCalls[0]?.args) && failCalls[0].args.includes('--prefix') && failCalls[0].args.includes(stateHome) && failCalls[0]?.options?.cwd === stateHome, JSON.stringify(failCalls[0]))
check('手动安装提示同步指向状态目录', thrown?.message.includes(`--prefix ${stateHome}`) === true, JSON.stringify(thrown?.message))
delete process.env.IDE_CODE_LSP_HOME
delete process.env.OPENAI_API_KEY

/* ── 3) 装完仍找不到入口 ───────────────────────────────────────────────── */
const emptySpawns = []
lsp.setInstallHooks({
  exists: async () => false,
  spawn: () => {
    const child = fakeChild()
    emptySpawns.push(child)
    return child
  },
})
const empty = lsp.ensureServerForTest('pyright', '/fake/missing.js')
await tick()
emptySpawns[0].emit('exit', 0)
let emptyError = null
try {
  await empty
} catch (error) {
  emptyError = error
}
check('装完缺入口同样落成 lsp-install-failed', emptyError?.code === 'lsp-install-failed', JSON.stringify({ code: emptyError?.code, message: emptyError?.message }))

/* ── 3.5) 安装进行中时 status 要给出「正在装」，否则界面看起来像卡死 ───── */
{
  const busySpawns = []
  lsp.setInstallHooks({
    exists: async () => false,
    spawn: () => {
      const child = fakeChild()
      busySpawns.push(child)
      return child
    },
  })
  const pending = lsp.ensureServerForTest('pyright', '/fake/busy.js')
  await tick()
  const snapshot = await lsp.statusForTest({ root: '/virtual/proj' })
  check('安装进行中 status 提示正在自动安装', typeof snapshot?.hint === 'string' && snapshot.hint.includes('正在自动安装：Pyright'), JSON.stringify(snapshot?.hint))
  busySpawns[0].emit('exit', 1)
  await pending.catch(() => undefined)
  const after = await lsp.statusForTest({ root: '/virtual/proj' })
  check('安装结束后不再提示正在自动安装', typeof after?.hint === 'string' && after.hint.includes('正在自动安装：') === false, JSON.stringify(after?.hint))
}

/* ── 3.6) 失败冷却：断网时不要每个诊断/定义请求都重跑一次 npm ──────────── */
{
  let spawns = 0
  lsp.setInstallHooks({
    exists: async () => false,
    spawn: () => {
      spawns += 1
      const child = fakeChild()
      setTimeout(() => child.emit('exit', 1), 0)
      return child
    },
  })
  const firstError = await lsp.ensureServerForTest('pyright', '/fake/cool.js').catch((error) => error)
  const secondError = await lsp.ensureServerForTest('pyright', '/fake/cool.js').catch((error) => error)
  check('失败冷却期内不再重复拉起 npm', secondError?.code === 'lsp-install-failed' && spawns === 1, JSON.stringify({ spawns, code: secondError?.code }))
  check('冷却期错误仍给出手动安装命令', typeof secondError?.message === 'string' && secondError.message.includes('npm install --no-save'), String(firstError?.message ?? ''))
}

/* ── 4) 恢复默认钩子后不再走测试实现 ──────────────────────────────────── */
lsp.setInstallHooks(null)
check('setInstallHooks(null) 恢复默认实现（导出表仍可用）', typeof lsp.ensureServerForTest === 'function' && typeof lsp.setInstallHooks === 'function')

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
