#!/usr/bin/env node
/**
 * host/fs.js + host/project.js 第二轮回归：
 * 1) 原子写失败清理 *.ide.tmp；
 * 2) rename/delete/write 共用规范写锁（含大小写别名）；
 * 3) project.create 在 win32 拒绝保留设备名。
 * 用法：node scripts/selftest-host-fs-fixes2.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fs = await import('../host/fs.js')
const { fsOps, withWriteLock } = fs
const { ProjectRegistry } = await import('../host/context.js')
const { register: registerProject } = await import('../host/project.js')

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

const router = {
  methods: new Map(),
  assets: [],
  disposers: [],
  method(name, fn) { router.methods.set(name, fn) },
  asset(prefix, resolver) { router.assets.push({ prefix, resolver }) },
  onDispose(fn) { router.disposers.push(fn) },
}
const sandbox = mkdtempSync(join(tmpdir(), 'ide-fs-fixes2-'))
const rawRoot = join(sandbox, 'project')
const projectParent = join(sandbox, 'projects')
mkdirSync(rawRoot)
mkdirSync(projectParent)
const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry() }
env.draftDir = join(sandbox, 'drafts')
fs.register(router, env)
registerProject(router, env)

async function call(name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}
const writeDisk = (rel, content) => {
  const absolute = join(root, rel)
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, content)
}
const readDisk = (rel) => readFileSync(join(root, rel), 'utf8')
const rejectedError = async (promise) => {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}
const withPlatform = async (platform, task) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
  try {
    return await task()
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor)
    else delete process.platform
  }
}
/* 给「冲突操作未被锁挡住就应立即产生副作用」留出确定窗口；不依赖随机值。 */
const settleWindow = () => new Promise((resolve) => setTimeout(resolve, 200))
const tempLeftovers = () => readdirSync(root).filter((name) => name.endsWith('.ide.tmp'))
const withOp = async (name, impl, task) => {
  const original = fsOps[name]
  fsOps[name] = (...args) => impl(original, ...args)
  try {
    return await task(original)
  } finally {
    fsOps[name] = original
  }
}
/* 拦截原子写 temp→目标 的 rename：进入临界区后暂停，直到测试显式释放。 */
function pauseTempRename() {
  const original = fsOps.rename
  const state = { order: [], paused: null, release: null, restore: () => { fsOps.rename = original } }
  let signalPaused
  state.paused = new Promise((resolve) => { signalPaused = resolve })
  fsOps.rename = async (from, to) => {
    if (String(from).endsWith('.ide.tmp')) {
      state.order.push('write-rename')
      signalPaused()
      await new Promise((resolve) => { state.release = resolve })
      return original(from, to)
    }
    state.order.push('fs-rename')
    return original(from, to)
  }
  return state
}

let root = rawRoot
try {
  root = (await env.projects.open(rawRoot)).root

  console.log('原子写失败清理临时文件')
  /* writeProjectFile (fs.write)：chmod / writeFile / rename 失败都要抛原错并清理 temp */
  for (const phase of ['chmod', 'writeFile', 'rename']) {
    const rel = `atomic-write-${phase}.txt`
    writeDisk(rel, 'old\n')
    const before = tempLeftovers().length
    let seenTemp = null
    const error = await withOp(phase, async (original, ...args) => {
      const [file] = args
      if (phase === 'writeFile') {
        await original(...args)
        seenTemp = file
        throw new Error(`injected ${phase} failure`)
      }
      if (phase === 'chmod') {
        seenTemp = file
        throw new Error(`injected ${phase} failure`)
      }
      seenTemp = file
      throw new Error(`injected ${phase} failure`)
    }, async () => await rejectedError(call('fs.write', { root, path: rel, content: 'new\n' })))
    check(`fs.write ${phase} 失败：原错误仍抛出`, error?.message === `injected ${phase} failure` && seenTemp !== null, JSON.stringify({ message: error?.message, seenTemp }))
    check(`fs.write ${phase} 失败：清理 .ide.tmp 且原文不变`, !existsSync(seenTemp) && tempLeftovers().length === before && readDisk(rel) === 'old\n', JSON.stringify({ seenTemp, leftovers: tempLeftovers(), content: readDisk(rel) }))
  }

  /* writeTextAtomic (fs.replace)：批量分支 chmod 失败、单点分支 writeFile/rename 失败 */
  {
    const rel = 'atomic-replace-chmod.txt'
    writeDisk(rel, 'alpha beta\n')
    const before = tempLeftovers().length
    let seenTemp = null
    const result = await withOp('chmod', async (original, file) => {
      seenTemp = file
      throw new Error('injected replace chmod failure')
    }, async () => await call('fs.replace', { root, query: 'alpha', replacement: 'A', paths: [rel] }))
    check('fs.replace chmod 失败：报告 failed 且清理 .ide.tmp', result.failed.includes(rel) && result.replacedCount === 0 && seenTemp !== null && !existsSync(seenTemp) && tempLeftovers().length === before && readDisk(rel) === 'alpha beta\n', JSON.stringify({ result, seenTemp, leftovers: tempLeftovers() }))
  }
  for (const phase of ['writeFile', 'rename']) {
    const rel = `atomic-replace-${phase}.txt`
    writeDisk(rel, 'one two\n')
    const before = tempLeftovers().length
    let seenTemp = null
    const result = await withOp(phase, async (original, ...args) => {
      const [file] = args
      if (phase === 'writeFile') {
        await original(...args)
        seenTemp = file
        throw new Error(`injected replace ${phase} failure`)
      }
      seenTemp = file
      throw new Error(`injected replace ${phase} failure`)
    }, async () => await call('fs.replace', { root, query: 'one', replacement: 'ONE', target: { path: rel, line: 1, column: 1 } }))
    check(`fs.replace ${phase} 失败：报告 failed 且清理 .ide.tmp`, result.failed.includes(rel) && result.replacedCount === 0 && seenTemp !== null && !existsSync(seenTemp) && tempLeftovers().length === before && readDisk(rel) === 'one two\n', JSON.stringify({ result, seenTemp, leftovers: tempLeftovers() }))
  }
  /* 成功路径回归 */
  writeDisk('atomic-ok.txt', 'ok2\n')
  const okWrite = await call('fs.write', { root, path: 'atomic-ok.txt', content: 'ok\n' })
  check('fs.write 成功路径仍正常', readDisk('atomic-ok.txt') === 'ok\n' && typeof okWrite.revision === 'string' && tempLeftovers().length === 0)
  writeDisk('atomic-replace-ok.txt', 'alpha\n')
  const okReplace = await call('fs.replace', { root, query: 'alpha', replacement: 'A', paths: ['atomic-replace-ok.txt'] })
  check('fs.replace 成功路径仍正常', readDisk('atomic-replace-ok.txt') === 'A\n' && okReplace.replacedCount === 1 && tempLeftovers().length === 0)

  console.log('写锁覆盖 rename / delete / 大小写别名')
  /* 1) rename 源 key 与 write 同 key：write 停在 rename 系统调用前，rename 必须等待 */
  {
    const src = 'lock-rename-src.txt'
    const dst = 'lock-rename-dst.txt'
    writeDisk(src, 'old\n')
    const hook = pauseTempRename()
    try {
      const writePromise = call('fs.write', { root, path: src, content: 'new\n' })
      await hook.paused
      const renamePromise = call('fs.rename', { root, path: src, nextPath: dst })
      await settleWindow()
      check('rename 等待同 key 的 write（源路径锁）', existsSync(join(root, src)) && !existsSync(join(root, dst)) && !hook.order.includes('fs-rename'), JSON.stringify({ order: hook.order, src: existsSync(join(root, src)), dst: existsSync(join(root, dst)) }))
      hook.release()
      await writePromise
      await renamePromise
      check('release 后 rename 在 write 完成后执行且旧路径不复活', !existsSync(join(root, src)) && readDisk(dst) === 'new\n' && hook.order.join(',') === 'write-rename,fs-rename', JSON.stringify({ order: hook.order, src: existsSync(join(root, src)), content: readDisk(dst) }))
    } finally {
      hook.restore()
    }
  }
  /* 2) rename 目标 key 与 write 同 key：目标已有进行中 write，rename 必须等待并最终因目标存在拒绝 */
  {
    const target = 'lock-target.txt'
    const other = 'lock-other.txt'
    writeDisk(target, 'old\n')
    writeDisk(other, 'other\n')
    const hook = pauseTempRename()
    try {
      const writePromise = call('fs.write', { root, path: target, content: 'new\n' })
      await hook.paused
      let renameSettled = false
      const renamePromise = call('fs.rename', { root, path: other, nextPath: target }).then(
        (value) => { renameSettled = true; return value },
        (error) => { renameSettled = true; return error },
      )
      await settleWindow()
      check('rename 等待同 key 的 write（目标路径锁）', !renameSettled && existsSync(join(root, other)) && readDisk(target) === 'old\n', JSON.stringify({ renameSettled, other: existsSync(join(root, other)) }))
      hook.release()
      await writePromise
      const outcome = await renamePromise
      check('release 后目标已存在仍拒绝且不覆盖写入结果', outcome?.code === 'target-exists' && readDisk(target) === 'new\n' && existsSync(join(root, other)), JSON.stringify({ code: outcome?.code, content: readDisk(target) }))
    } finally {
      hook.restore()
    }
  }
  /* 3) 大小写别名：仅改大小写的 rename 与 write 同 key（win32 桩下验证平台大小写规则） */
  await withPlatform('win32', async () => {
    const src = 'CaseLock.txt'
    const dst = 'caselock.txt'
    writeDisk(src, 'old\n')
    const hook = pauseTempRename()
    try {
      const writePromise = call('fs.write', { root, path: src, content: 'new\n' })
      await hook.paused
      const renamePromise = call('fs.rename', { root, path: src, nextPath: dst })
      await settleWindow()
      check('大小写别名 rename 与 write 共用同一锁', hook.order.join(',') === 'write-rename', JSON.stringify({ order: hook.order }))
      hook.release()
      await Promise.all([writePromise, renamePromise])
      check('大小写别名 rename 在 write 完成后执行且内容为写入结果', hook.order.join(',') === 'write-rename,fs-rename' && readDisk(dst) === 'new\n', JSON.stringify({ order: hook.order, content: readDisk(dst) }))
    } finally {
      hook.restore()
    }
  })
  /* 4) delete 与 write 同 key 串行；未被挡住则会在 write 暂停时删掉文件并被 rename 复活 */
  {
    const rel = 'lock-delete.txt'
    writeDisk(rel, 'old\n')
    const hook = pauseTempRename()
    try {
      const writePromise = call('fs.write', { root, path: rel, content: 'new\n' })
      await hook.paused
      let deleteSettled = false
      const deletePromise = call('fs.delete', { root, path: rel }).then(
        (value) => { deleteSettled = true; return value },
        (error) => { deleteSettled = true; return error },
      )
      await settleWindow()
      check('delete 等待同 key 的 write', !deleteSettled && existsSync(join(root, rel)), JSON.stringify({ deleteSettled, exists: existsSync(join(root, rel)) }))
      hook.release()
      await writePromise
      const deleted = await deletePromise
      check('release 后 delete 在 write 完成后删除且不复活', deleted?.ok === true && !existsSync(join(root, rel)), JSON.stringify({ deleted, exists: existsSync(join(root, rel)) }))
    } finally {
      hook.restore()
    }
  }
  /* 5) withWriteLock 对不存在路径的大小写别名同样归并到同一 key */
  await withPlatform('win32', async () => {
    const events = []
    let startedResolve
    const started = new Promise((resolve) => { startedResolve = resolve })
    let releaseFirst
    const gate = new Promise((resolve) => { releaseFirst = resolve })
    const first = withWriteLock(root, 'AliasLock.txt', async () => {
      events.push('first:start')
      startedResolve()
      await gate
      events.push('first:end')
    })
    await started
    const second = withWriteLock(root, 'aliaslock.txt', async () => {
      events.push('second:start')
      events.push('second:end')
    })
    await settleWindow()
    check('大小写别名路径共用同一锁键', !events.includes('second:start'), JSON.stringify(events))
    releaseFirst()
    await Promise.all([first, second])
    check('别名锁按 FIFO 串行完成', events.join(',') === 'first:start,first:end,second:start,second:end', JSON.stringify(events))
  })

  console.log('project.create 在 win32 拒绝保留设备名')
  await withPlatform('win32', async () => {
    for (const name of ['CON', 'NUL', 'COM1', 'PRN.txt']) {
      const error = await rejectedError(call('project.create', { parent: projectParent, name }))
      check(`win32 project.create 拒绝 ${name} 且不调用 mkdir`, error?.status === 400 && !existsSync(join(projectParent, name)), JSON.stringify({ code: error?.code, status: error?.status, created: existsSync(join(projectParent, name)) }))
    }
    const created = await call('project.create', { parent: projectParent, name: 'normal-project' })
    check('win32 project.create 正常名称仍可创建', created?.root !== undefined && existsSync(join(projectParent, 'normal-project')), JSON.stringify(created))
  })
  const normalOnPosix = await withPlatform('darwin', async () => await rejectedError(call('project.create', { parent: projectParent, name: 'CON' })))
  check('非 Windows 平台不拒绝 CON（行为不变）', normalOnPosix === null && existsSync(join(projectParent, 'CON')), JSON.stringify({ code: normalOnPosix?.code, status: normalOnPosix?.status }))
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
