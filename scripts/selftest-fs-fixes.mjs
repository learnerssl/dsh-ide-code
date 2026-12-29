#!/usr/bin/env node
/**
 * fs.js 修复回归：并发写/替换、自复制拒绝、正则越界分组、Windows 风格反斜杠路径。
 * 不启动 Host，直接调用 fs 模块注册的 handler。
 * 用法：node scripts/selftest-fs-fixes.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

/* 剪贴板读取走系统命令；用桩喂路径，测试不碰真实剪贴板 */
const require = createRequire(import.meta.url)
const childProcess = require('node:child_process')
const clipboardSources = { value: [] }
const originalExecFile = childProcess.execFile
const originalCommand = promisify(originalExecFile)
const stubExecFile = (...args) => originalExecFile(...args)
stubExecFile[promisify.custom] = (command, args, options) => {
  if (command === 'osascript' || (command === 'powershell' && Array.isArray(args) && args.some((arg) => String(arg).includes('GetFileDropList')))) {
    return Promise.resolve({ stdout: JSON.stringify(clipboardSources.value), stderr: '' })
  }
  if (command === 'wl-paste' || command === 'xclip') {
    const urls = clipboardSources.value.map((path) => pathToFileURL(path).href)
    return Promise.resolve({ stdout: urls.join('\n') + (urls.length === 0 ? '' : '\n'), stderr: '' })
  }
  return originalCommand(command, args, options)
}
childProcess.execFile = stubExecFile

const fs = await import('../host/fs.js')
const { ProjectRegistry } = await import('../host/context.js')

let passed = 0
let failed = 0
let skipped = 0
function skip(name, why) {
  skipped += 1
  console.log(`  skip ${name} — ${why}`)
}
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
const sandbox = mkdtempSync(join(tmpdir(), 'ide-fs-fixes-'))
let root = join(sandbox, 'project')
mkdirSync(root)
const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry() }
env.draftDir = join(sandbox, 'drafts')
fs.register(router, env)

async function call(name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}
const writeFile = (rel, content) => {
  const absolute = join(root, rel)
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, content)
}
const read = (rel) => readFileSync(join(root, rel), 'utf8')
const rejectedCode = async (promise) => {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    return error?.code ?? String(error)
  }
}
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

try {
  root = (await env.projects.open(root)).root

  console.log('fs.replace 并发读改写不丢更新')
  for (let round = 0; round < 6; round += 1) {
    const rel = `race-batch-${round}.txt`
    writeFile(rel, 'alpha beta\n')
    const [first, second] = await Promise.all([
      call('fs.replace', { root, query: 'alpha', replacement: 'A', paths: [rel] }),
      call('fs.replace', { root, query: 'beta', replacement: 'B', paths: [rel] }),
    ])
    check(`并发批量替换保留双方更新 #${round}`, read(rel) === 'A B\n' && first.replacedCount === 1 && second.replacedCount === 1, JSON.stringify({ content: read(rel), first, second }))
  }
  for (let round = 0; round < 6; round += 1) {
    const rel = `race-single-${round}.txt`
    writeFile(rel, 'one two\nthree four\n')
    const [first, second] = await Promise.all([
      call('fs.replace', { root, query: 'one', replacement: 'ONE', target: { path: rel, line: 1, column: 1 } }),
      call('fs.replace', { root, query: 'three', replacement: 'THREE', target: { path: rel, line: 2, column: 1 } }),
    ])
    check(`并发单点替换保留双方更新 #${round}`, read(rel) === 'ONE two\nTHREE four\n' && first.replacedCount === 1 && second.replacedCount === 1, JSON.stringify({ content: read(rel), first, second }))
  }
  for (let round = 0; round < 6; round += 1) {
    const rel = `race-mixed-${round}.txt`
    writeFile(rel, 'foo\n')
    const base = (await call('fs.read', { root, path: rel })).revision
    const [writeResult, replaceResult] = await Promise.allSettled([
      call('fs.write', { root, path: rel, content: 'foo baz\n', expectedRevision: base }),
      call('fs.replace', { root, query: 'foo', replacement: 'bar', paths: [rel] }),
    ])
    const content = read(rel)
    const writeFirst = writeResult.status === 'fulfilled' && replaceResult.status === 'fulfilled' && content === 'bar baz\n'
    const replaceFirst = writeResult.status === 'rejected' && writeResult.reason?.code === 'revision-conflict' && replaceResult.status === 'fulfilled' && content === 'bar\n'
    check(`并发 write/replace 串行结果一致 #${round}`, writeFirst || replaceFirst, JSON.stringify({ content, write: writeResult.status === 'fulfilled' ? 'ok' : writeResult.reason?.code, replace: replaceResult.status === 'fulfilled' ? replaceResult.value : replaceResult.reason?.code }))
  }

  console.log('fs.replace 正则 $N 越界保留字面')
  const named = { regex: true }
  const query = '(?<word>foo)'
  const replacement = '$1-$2-$10'
  /* 只有 1 个捕获组：$1 展开为 foo，越界的 $2/$10 保留字面 */
  const expected = 'foo-$2-$10'
  writeFile('regex-batch.txt', 'foo foo\n')
  const batch = await call('fs.replace', { root, query, replacement, options: named, paths: ['regex-batch.txt'] })
  check('批量替换命名分组越界保留字面', batch.replacedCount === 2 && read('regex-batch.txt') === `${expected} ${expected}\n`, JSON.stringify({ content: read('regex-batch.txt'), batch }))

  writeFile('regex-dismissed.txt', 'foo foo\n')
  const dismissed = await call('fs.replace', { root, query, replacement, options: named, paths: ['regex-dismissed.txt'], dismissed: ['regex-dismissed.txt:1:1'] })
  check('忽略分支命名分组越界保留字面', dismissed.replacedCount === 1 && read('regex-dismissed.txt') === `foo ${expected}\n`, JSON.stringify({ content: read('regex-dismissed.txt'), dismissed }))

  writeFile('regex-single.txt', 'foo foo\n')
  const single = await call('fs.replace', { root, query, replacement, options: named, target: { path: 'regex-single.txt', line: 1, column: 5 } })
  check('单点分支命名分组越界保留字面', single.replacedCount === 1 && read('regex-single.txt') === `foo ${expected}\n`, JSON.stringify({ content: read('regex-single.txt'), single }))

  writeFile('regex-plain.txt', 'abc\n')
  const plain = await call('fs.replace', { root, query: '(abc)', replacement: '$2', options: named, paths: ['regex-plain.txt'] })
  check('无命名分组 $2 越界保留字面', plain.replacedCount === 1 && read('regex-plain.txt') === '$2\n', JSON.stringify({ content: read('regex-plain.txt'), plain }))

  console.log('fs.copy 拒绝复制到自身/源内')
  writeFile('selfdir/note.txt', 'self\n')
  mkdirSync(join(root, 'selfdir', 'inner'), { recursive: true })
  const copyIntoSelf = await rejectedCode(call('fs.copy', { root, from: ['selfdir'], to: 'selfdir' }))
  check('复制目录到自身被拒绝', copyIntoSelf === 'refuse' && !existsSync(join(root, 'selfdir', 'selfdir')), copyIntoSelf)
  const copyIntoChild = await rejectedCode(call('fs.copy', { root, from: ['selfdir'], to: 'selfdir/inner' }))
  check('复制目录到源内子目录被拒绝', copyIntoChild === 'refuse' && !existsSync(join(root, 'selfdir', 'inner', 'selfdir')), copyIntoChild)
  mkdirSync(join(root, 'dest'), { recursive: true })
  await call('fs.create', { root, path: 'dest\\win-copy', kind: 'dir' })
  await call('fs.create', { root, path: 'dest\\win-dir', kind: 'dir' })
  const copyNormal = await call('fs.copy', { root, from: ['selfdir'], to: 'dest' })
  check('普通目录复制仍可用', copyNormal.copied.length === 1 && copyNormal.copied[0].to === 'dest/selfdir' && read('dest/selfdir/note.txt') === 'self\n', JSON.stringify(copyNormal))

  console.log('Windows 风格反斜杠路径归一')
  writeFile('win/dir/file.txt', 'slash\n')
  const windowsRead = await call('fs.read', { root, path: 'win\\dir\\file.txt' })
  check('fs.read 接受反斜杠相对路径', windowsRead.content === 'slash\n' && windowsRead.path === 'win/dir/file.txt', JSON.stringify({ content: windowsRead.content, path: windowsRead.path }))
  const windowsCopy = await call('fs.copy', { root, from: ['win\\dir\\file.txt'], to: 'dest\\win-copy' })
  check('fs.copy 反斜杠来源与目标可用', windowsCopy.copied.length === 1 && windowsCopy.copied[0].to === 'dest/win-copy/file.txt' && read('dest/win-copy/file.txt') === 'slash\n', JSON.stringify(windowsCopy))
  const windowsDirCopy = await call('fs.copy', { root, from: ['win\\dir'], to: 'dest\\win-dir' })
  check('fs.copy 反斜杠目录来源可用', windowsDirCopy.copied.length === 1 && windowsDirCopy.copied[0].to === 'dest/win-dir/dir' && read('dest/win-dir/dir/file.txt') === 'slash\n', JSON.stringify(windowsDirCopy))
  const draftSaved = await call('fs.draftSave', { root, path: 'win\\dir\\draft.txt', content: 'draft\n', revision: 'r1' })
  const draftList = await call('fs.draftList', { root })
  const draftRead = await call('fs.draftRead', { root, path: 'win\\dir\\draft.txt' })
  check('草稿接口归一后存取同一路径', draftSaved.ok === true && draftList.drafts.length === 1 && draftList.drafts[0].path === 'win/dir/draft.txt' && draftRead.draft?.content === 'draft\n', JSON.stringify({ saved: draftSaved, list: draftList, read: draftRead }))
  await call('fs.draftRemove', { root, path: 'win\\dir\\draft.txt' })
  check('草稿删除接受反斜杠路径', (await call('fs.draftList', { root })).drafts.length === 0)

  const draftTraversal = await rejectedCode(call('fs.draftSave', { root, path: '..\\outside.txt', content: 'no' }))
  const readTraversal = await rejectedCode(call('fs.read', { root, path: '..\\outside.txt' }))
  const draftAbsolute = await rejectedCode(call('fs.draftSave', { root, path: 'C:\\Windows\\x.txt', content: 'no' }))
  const readAbsolute = await rejectedCode(call('fs.read', { root, path: 'C:\\Windows\\x.txt' }))
  if (process.platform === 'win32') {
    check('反斜杠越界与 Windows 绝对路径被拒绝', draftTraversal === 'path-invalid' && readTraversal === 'path-outside' && draftAbsolute === 'path-invalid' && readAbsolute === 'path-invalid', JSON.stringify({ draftTraversal, readTraversal, draftAbsolute, readAbsolute }))
  } else {
    // POSIX 上盘符样式不是绝对路径，而是合法的相对文件名；不存在时只应 not-found。
    check('POSIX 盘符样式按字面相对文件名处理', draftTraversal === 'path-invalid' && readTraversal === 'path-outside' && draftAbsolute === 'resolved' && readAbsolute === 'not-found', JSON.stringify({ draftTraversal, readTraversal, draftAbsolute, readAbsolute }))
  }

  console.log('fs.write 大文件拒绝覆盖')
  const largeRel = 'large.txt'
  const largeBytes = Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)
  writeFileSync(join(root, largeRel), largeBytes)
  const largeRead = await call('fs.read', { root, path: largeRel })
  const largeError = await rejectedError(call('fs.write', { root, path: largeRel, content: 'short\n', expectedRevision: largeRead.revision }))
  check('fs.write 对超限文件返回 too-large 且保留原文', largeError?.code === 'too-large' && largeError?.status === 409 && (await call('fs.stat', { root, path: largeRel })).size === largeBytes.length, JSON.stringify({ code: largeError?.code, status: largeError?.status, size: largeBytes.length }))

  console.log('fs.pasteClipboard 拒绝别名绕过的自身复制')
  mkdirSync(join(root, 'paste-src', 'inner'), { recursive: true })
  writeFile('paste-src/note.txt', 'paste\n')
  clipboardSources.value = [join(root, 'paste-src')]
  let symlinkAliasReady = true
  try {
    symlinkSync(join(root, 'paste-src', 'inner'), join(root, 'paste-alias'), 'dir')
  } catch {
    symlinkAliasReady = false
  }
  if (symlinkAliasReady) {
    const pasted = await call('fs.pasteClipboard', { root, to: 'paste-alias' })
    check('符号链接别名指向源内子目录被拒绝', pasted.copied.length === 0 && pasted.failed.length === 1 && pasted.failed[0].error === '不能把文件夹复制到自身内部' && !existsSync(join(root, 'paste-src', 'inner', 'paste-src')), JSON.stringify(pasted))
    rmSync(join(root, 'paste-src', 'inner', 'paste-src'), { recursive: true, force: true })
  } else {
    skip('符号链接别名指向源内子目录被拒绝', 'symlink unavailable')
  }
  if (existsSync(join(root, 'PASTE-SRC', 'inner'))) {
    const pasted = await call('fs.pasteClipboard', { root, to: 'PASTE-SRC/inner' })
    check('大小写别名指向源内子目录被拒绝', pasted.copied.length === 0 && pasted.failed.length === 1 && pasted.failed[0].error === '不能把文件夹复制到自身内部' && !existsSync(join(root, 'paste-src', 'inner', 'paste-src')), JSON.stringify(pasted))
    rmSync(join(root, 'paste-src', 'inner', 'paste-src'), { recursive: true, force: true })
  } else {
    skip('大小写别名指向源内子目录被拒绝', 'case-sensitive fs')
  }
  clipboardSources.value = []

  console.log('fs.upload 并发同名文件')
  mkdirSync(join(root, 'upload-race'), { recursive: true })
  const uploadBody = { root, dir: 'upload-race', files: [{ name: 'same.txt', data: Buffer.from('same\n').toString('base64') }] }
  const uploads = await Promise.allSettled([call('fs.upload', uploadBody), call('fs.upload', uploadBody)])
  const uploadPaths = uploads.flatMap((item) => item.status === 'fulfilled' ? item.value.written.map((row) => row.path) : [])
  check('并发上传同名文件自动改名且不抛裸 EEXIST', uploads.every((item) => item.status === 'fulfilled') && uploadPaths.includes('upload-race/same.txt') && uploadPaths.includes('upload-race/same 副本.txt') && read('upload-race/same.txt') === 'same\n' && read('upload-race/same 副本.txt') === 'same\n', JSON.stringify(uploads.map((item) => item.status === 'fulfilled' ? item.value : item.reason?.code ?? String(item.reason))))

  const uploadLeftovers = readdirSync(join(root, 'upload-race')).filter((name) => name.includes('.upload.tmp'))
  check('上传成功后不留 .upload.tmp 临时文件', uploadLeftovers.length === 0, uploadLeftovers.join(','))
  check('上传落盘的是完整字节', readFileSync(join(root, 'upload-race', 'same.txt')).length === 5
    && readFileSync(join(root, 'upload-race', 'same 副本.txt')).length === 5, '')

  console.log('fs.upload / fs.copy 批量：单个失败不影响其余')
  /* 回归：此前批量里任一文件抛错就整批 4xx，用户看不到已经落盘的部分。 */
  mkdirSync(join(root, 'upload-batch'), { recursive: true })
  const oversizedData = Buffer.alloc(40 * 1024 * 1024 + 1, 0x61).toString('base64')
  const batchUpload = await call('fs.upload', {
    root,
    dir: 'upload-batch',
    files: [
      { name: 'ok.txt', data: Buffer.from('ok\n').toString('base64') },
      { name: 'huge.txt', data: oversizedData },
    ],
  })
  check('批量上传：超大文件进 failed，其余照常写入',
    batchUpload.written?.length === 1 && batchUpload.written[0].path === 'upload-batch/ok.txt'
    && batchUpload.failed?.length === 1 && batchUpload.failed[0].name === 'huge.txt'
    && read('upload-batch/ok.txt') === 'ok\n' && !existsSync(join(root, 'upload-batch', 'huge.txt')),
    JSON.stringify({ written: batchUpload.written, failed: batchUpload.failed }))

  writeFile('copy-batch-a.txt', 'a\n')
  mkdirSync(join(root, 'copy-batch-dest'), { recursive: true })
  const batchCopy = await call('fs.copy', {
    root,
    from: ['copy-batch-a.txt', 'copy-batch-missing.txt'],
    to: 'copy-batch-dest',
  })
  check('批量复制：失败项记 failed，其余照常',
    batchCopy.copied?.length === 1 && batchCopy.copied[0].to === 'copy-batch-dest/copy-batch-a.txt'
    && batchCopy.failed?.length === 1
    && read('copy-batch-dest/copy-batch-a.txt') === 'a\n'
    && !existsSync(join(root, 'copy-batch-dest', 'copy-batch-missing.txt')),
    JSON.stringify({ copied: batchCopy.copied, failed: batchCopy.failed }))

  console.log('fs.replace 单点替换登记用户写（撤销保护）')
  const notedWrites = []
  env.turns = { noteUserWrite: async (notedRoot, paths) => { notedWrites.push({ root: notedRoot, paths }) } }
  writeFile('user-write.txt', 'needle here\n')
  const singleReplace = await call('fs.replace', { root, query: 'needle', replacement: 'pin', target: { path: 'user-write.txt', line: 1, column: 1 } })
  check('单点替换成功后驻 turns 的路径集合与文件一致',
    singleReplace.replacedFiles?.[0] === 'user-write.txt'
    && read('user-write.txt') === 'pin here\n'
    && notedWrites.length === 1
    && notedWrites[0].root === root
    && JSON.stringify(notedWrites[0].paths) === JSON.stringify(['user-write.txt']),
    JSON.stringify({ result: singleReplace, noted: notedWrites }))
  const staleTarget = await call('fs.replace', { root, query: 'needle', replacement: 'x', target: { path: 'user-write.txt', line: 1, column: 1 } })
  check('过期单点替换不登记用户写', staleTarget.stale === true && notedWrites.length === 1, JSON.stringify({ result: staleTarget, noted: notedWrites.length }))
  env.turns = null

  console.log('Windows 保留设备名在 win32 桩下拒绝')
  mkdirSync(join(root, 'reserved'), { recursive: true })
  const reservedCreate = await withPlatform('win32', () => rejectedError(call('fs.create', { root, path: 'reserved/CON.txt' })))
  check('fs.create 拒绝 CON.txt', reservedCreate?.code === 'path-invalid' && reservedCreate?.status === 400 && !existsSync(join(root, 'reserved', 'CON.txt')), JSON.stringify({ code: reservedCreate?.code, status: reservedCreate?.status }))
  writeFile('reserved/source.txt', 'rename\n')
  const reservedRename = await withPlatform('win32', () => rejectedError(call('fs.rename', { root, path: 'reserved/source.txt', nextPath: 'reserved/NUL.txt' })))
  check('fs.rename 拒绝 NUL.txt', reservedRename?.code === 'path-invalid' && reservedRename?.status === 400 && existsSync(join(root, 'reserved', 'source.txt')) && !existsSync(join(root, 'reserved', 'NUL.txt')), JSON.stringify({ code: reservedRename?.code, status: reservedRename?.status }))
  const normalCreate = await withPlatform('win32', () => call('fs.create', { root, path: 'reserved/container.txt' }))
  check('win32 桩下普通文件名仍可创建', normalCreate.path === 'reserved/container.txt' && existsSync(join(root, 'reserved', 'container.txt')), JSON.stringify(normalCreate))
} finally {
  childProcess.execFile = originalExecFile
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
process.exit(failed === 0 ? 0 : 1)
