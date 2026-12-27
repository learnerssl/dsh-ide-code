#!/usr/bin/env node
/**
 * Host 性能/跨平台修复定向回归：
 *   hostLog 请求日志开关与 tmpdir 路径、fs.list 有界并发/容错、
 *   ReplayBuffer 队列语义、safeUploadName Windows 保留名、
 *   resolveProjectPath 反斜杠文件名优先、终端 shell 默认值。
 * 用法：node scripts/selftest-host-fixes.mjs
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as fs from '../host/fs.js'
import { ProjectRegistry } from '../host/context.js'
import { sameWorkspacePath } from '../host/project.js'
import { ReplayBuffer, defaultShellPath } from '../host/terminal-pty.js'
import * as terminal from '../host/terminal.js'
import { appendLogLine, MAX_LOG_BYTES } from '../host/log-file.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sandbox = mkdtempSync(join(tmpdir(), 'ide-code-fixes-'))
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

function makeRouter() {
  const router = {
    methods: new Map(),
    streams: new Map(),
    sockets: [],
    assets: [],
    disposers: [],
    method(name, fn) { router.methods.set(name, fn) },
    stream(name, fn) { router.streams.set(name, fn) },
    ws(channel, handler) { router.sockets.push({ channel, handler }) },
    asset(prefix, resolver) { router.assets.push({ prefix, resolver }) },
    onDispose(fn) { router.disposers.push(fn) },
  }
  return router
}

async function call(router, name, body = {}) {
  return await router.methods.get(name)(body, {})
}

try {
  console.log('hostLog: 请求日志开关与 os.tmpdir 路径')
  {
    const childLogDir = join(sandbox, 'hostlog')
    mkdirSync(childLogDir, { recursive: true })
    const script = [
      "import { readFileSync, statSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "import { tmpdir } from 'node:os'",
      "import { createRouter, HOST_LOG_PATH } from './host/context.js'",
      'const handlers = new Map()',
      'const ctx = {',
      '  connection: {},',
      '  on(name, fn) { handlers.set(name, fn) },',
      '  effect(fn) { fn() },',
      '  webServer: { register() {}, registerUpgrade() {} },',
      '}',
      'const router = createRouter(ctx)',
      'router.mount()',
      "const handler = handlers.get('webserver/request')",
      'const before = statSync(HOST_LOG_PATH).size',
      'let next = 0',
      'for (let i = 0; i < 3; i += 1) {',
      "  await handler({ url: '/ide-code/api/fs.list?ticket=secret', method: 'POST', headers: { cookie: 'x' } }, {}, async () => { next += 1 })",
      '}',
      "const log = readFileSync(HOST_LOG_PATH, 'utf8')",
      "console.log(JSON.stringify({ path: HOST_LOG_PATH, expected: join(tmpdir(), 'ide-host.log'), before, after: statSync(HOST_LOG_PATH).size, next, reqLines: (log.match(/^\\[[^\\]]+\\] req /gm) || []).length, boot: log.includes('boot') }))",
    ].join('\n')
    const runChild = (debug) => {
      const env = { ...process.env, TMPDIR: childLogDir, TEMP: childLogDir, TMP: childLogDir }
      if (debug) env.IDE_CODE_DEBUG = '1'
      else delete env.IDE_CODE_DEBUG
      const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repoRoot, env, encoding: 'utf8' })
      if (out.status !== 0) throw new Error(`child failed: ${out.stderr || out.stdout}`)
      return JSON.parse(out.stdout.trim().split('\n').at(-1))
    }
    const normal = runChild(false)
    check('HOST_LOG_PATH 基于 os.tmpdir()', normal.path === normal.expected && dirname(normal.path) === childLogDir, JSON.stringify(normal))
    check('正常模式多请求不追加请求日志', normal.next === 3 && normal.reqLines === 0 && normal.after === normal.before && normal.boot, JSON.stringify(normal))
    rmSync(join(childLogDir, 'ide-host.log'), { force: true })
    const debug = runChild(true)
    check('调试模式写入请求日志', debug.next === 3 && debug.reqLines === 3 && debug.after > debug.before, JSON.stringify(debug))
  }

  console.log('log-file: 拒软链 + 5MB 轮转')
  {
    /* 软链目标：攻击者预置同名软链，追加日志不能写进链接指向的文件 */
    const logDir = join(sandbox, 'logs', 'symlink')
    mkdirSync(logDir, { recursive: true })
    const victim = join(sandbox, 'logs', 'victim.txt')
    writeFileSync(victim, 'victim-base\n')
    const linked = join(logDir, 'ide-host.log')
    symlinkSync(victim, linked)
    const rejected = appendLogLine(linked, 'should-not-land\n')
    check('日志文件是软链时拒写，目标文件不被污染',
      rejected === false && readFileSync(victim, 'utf8') === 'victim-base\n',
      JSON.stringify({ rejected }))

    /* 日志目录本身是软链：同样拒写 */
    const realDir = join(sandbox, 'logs', 'real-dir')
    mkdirSync(realDir, { recursive: true })
    const dirLink = join(sandbox, 'logs', 'dir-link')
    symlinkSync(realDir, dirLink)
    appendLogLine(join(dirLink, 'x.log'), 'nope\n')
    check('日志目录是软链时拒写', existsSync(join(realDir, 'x.log')) === false, readdirSync(realDir).join(','))

    /* 正常路径写入 + 超过 5MB 轮转成 .1，原文件重新从小体积开始 */
    const rotating = join(sandbox, 'logs', 'rotate', 'host.log')
    appendLogLine(rotating, 'first-line\n')
    check('正常路径写入成功', readFileSync(rotating, 'utf8') === 'first-line\n', '')
    writeFileSync(rotating, 'B'.repeat(MAX_LOG_BYTES))
    appendLogLine(rotating, 'after-rotate\n')
    check('超过 5MB 轮转，只保留一份 .1',
      statSync(rotating).size === 'after-rotate\n'.length
      && readFileSync(`${rotating}.1`, 'utf8').length === MAX_LOG_BYTES,
      JSON.stringify({ size: statSync(rotating).size, backup: statSync(`${rotating}.1`).size }))
  }

  console.log('fs.list: 有界并发列表与容错')
  {
    const rootDir = join(sandbox, 'list-root')
    mkdirSync(join(rootDir, '.git'), { recursive: true })
    mkdirSync(join(rootDir, 'many'), { recursive: true })
    const total = 600
    for (let i = 0; i < total; i += 1) writeFileSync(join(rootDir, 'many', `file-${String(i).padStart(4, '0')}.txt`), 'x')
    const router = makeRouter()
    const env = { projects: new ProjectRegistry(), ctx: {} }
    const opened = await env.projects.open(rootDir)
    const root = opened.root
    fs.register(router, env)
    const listed = await call(router, 'fs.list', { root, path: 'many' })
    check('大量条目全部返回且 total/truncated 正确', listed.entries.length === total && listed.total === total && listed.truncated === false, JSON.stringify({ len: listed.entries.length, total: listed.total, truncated: listed.truncated }))
    check('大量条目按名称排序并带 size/mtime', listed.entries[0].name === 'file-0000.txt' && listed.entries.at(-1).name === 'file-0599.txt' && listed.entries.every((e) => typeof e.size === 'number' && typeof e.mtimeMs === 'number'))
    const rootList = await call(router, 'fs.list', { root, path: '' })
    check('忽略 .git 且保留目录优先排序', rootList.entries.length === 1 && rootList.entries[0].name === 'many' && rootList.entries[0].kind === 'dir', JSON.stringify(rootList.entries.map((e) => e.name)))

    if (process.platform !== 'win32') {
      const locked = join(rootDir, 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'inside.txt'), 'secret')
      chmodSync(locked, 0o400)
      try {
        const lockedList = await call(router, 'fs.list', { root, path: 'locked' })
        check('无权 lstat 的条目仍返回且不炸', lockedList.entries.length === 1 && lockedList.entries[0].name === 'inside.txt' && lockedList.entries[0].size === undefined, JSON.stringify(lockedList.entries))
      } finally {
        chmodSync(locked, 0o700)
      }
    }
  }

  console.log('ReplayBuffer: head 队列、sliceFrom、clear、size')
  {
    const buffer = new ReplayBuffer(10)
    buffer.push('aaa')
    buffer.push('bbb')
    buffer.push('ccc')
    check('未超限保留 3 块', buffer.size === 3 && buffer.toString() === 'aaabbbccc' && buffer.retainedStart === 0, JSON.stringify({ size: buffer.size, text: buffer.toString() }))
    buffer.push('ddd')
    check('超限按块淘汰最旧', buffer.toString() === 'bbbcccddd' && buffer.retainedBytes === 9 && buffer.retainedStart === 3 && buffer.totalBytes === 12 && buffer.size === 3, JSON.stringify({ size: buffer.size, text: buffer.toString(), bytes: buffer.retainedBytes, start: buffer.retainedStart }))
    check('sliceFrom 区块边界', JSON.stringify(buffer.sliceFrom(3)) === JSON.stringify({ text: 'bbbcccddd', lossy: false }) && JSON.stringify(buffer.sliceFrom(6)) === JSON.stringify({ text: 'cccddd', lossy: false }), JSON.stringify(buffer.sliceFrom(3)))
    check('sliceFrom 滑出窗口 lossy', buffer.sliceFrom(0).lossy === true && buffer.sliceFrom(0).text === 'bbbcccddd' && buffer.sliceFrom(4).text === 'bbcccddd' && buffer.sliceFrom(4).lossy === false, JSON.stringify(buffer.sliceFrom(4)))
    check('sliceFrom 末尾与非法偏移', JSON.stringify(buffer.sliceFrom(12)) === JSON.stringify({ text: '', lossy: false }) && buffer.sliceFrom(13).lossy === true)

    const compact = new ReplayBuffer(5)
    for (let i = 0; i < 200; i += 1) compact.push(String.fromCharCode(97 + (i % 26)))
    const expectedTail = Array.from({ length: 5 }, (_, i) => String.fromCharCode(97 + ((195 + i) % 26))).join('')
    check('长流压缩后 size 有界且文本正确', compact.size === 5 && compact.toString() === expectedTail && compact.retainedStart === 195 && compact.retainedBytes === 5 && compact.totalBytes === 200, JSON.stringify({ size: compact.size, text: compact.toString(), start: compact.retainedStart, total: compact.totalBytes }))
    check('压缩后 sliceFrom 仍可续传', compact.sliceFrom(197).text === expectedTail.slice(2) && compact.sliceFrom(197).lossy === false && compact.sliceFrom(190).lossy === true)

    const oversized = new ReplayBuffer(8)
    oversized.push('0123456789abcdef')
    check('超大块保留尾部且重置队列', oversized.toString() === '89abcdef' && oversized.totalBytes === 16 && oversized.retainedStart === 8 && oversized.size === 1)
    oversized.push('XY')
    check('超大块后追加仍正确', oversized.toString() === 'XY' && oversized.totalBytes === 18 && oversized.retainedStart === 16 && oversized.size === 1 && oversized.retainedBytes === 2, JSON.stringify({ text: oversized.toString(), size: oversized.size, start: oversized.retainedStart, bytes: oversized.retainedBytes }))
    oversized.clear()
    check('clear 保留总偏移并清空保留窗口', oversized.totalBytes === 18 && oversized.retainedBytes === 0 && oversized.size === 0 && oversized.toString() === '' && oversized.retainedStart === 18, JSON.stringify({ total: oversized.totalBytes, start: oversized.retainedStart, size: oversized.size }))
    check('clear 后旧偏移 lossy、末偏移空', oversized.sliceFrom(0).lossy === true && oversized.sliceFrom(0).text === '' && JSON.stringify(oversized.sliceFrom(18)) === JSON.stringify({ text: '', lossy: false }))
    oversized.push('zz')
    check('clear 后可继续写入', oversized.size === 1 && oversized.toString() === 'zz' && oversized.retainedStart === 18 && oversized.totalBytes === 20 && oversized.sliceFrom(18).text === 'zz', JSON.stringify({ size: oversized.size, text: oversized.toString(), start: oversized.retainedStart }))
  }

  console.log('safeUploadName: Windows 保留设备名')
  {
    const reserved = [
      ['CON.txt', '_CON.txt'],
      ['nul.json', '_nul.json'],
      ['COM1.log', '_COM1.log'],
      ['LPT9', '_LPT9'],
      ['CONIN$', '_CONIN$'],
      ['CONOUT$.txt', '_CONOUT$.txt'],
      ['prn.tar.gz', '_prn.tar.gz'],
      ['CON .txt', '_CON .txt'],
    ]
    for (const [input, expected] of reserved) {
      const actual = fs.safeUploadName(input, 'win32')
      check(`win32 保留名 ${JSON.stringify(input)} -> ${expected}`, actual === expected, actual)
    }
    for (const safe of ['console.txt', 'COM10.log', 'LPT0.txt', 'nul-log.txt', 'auxiliary.md']) {
      check(`win32 正常名 ${safe} 不误伤`, fs.safeUploadName(safe, 'win32') === safe, fs.safeUploadName(safe, 'win32'))
    }
    check('darwin 保留名不改写', fs.safeUploadName('CON.txt', 'darwin') === 'CON.txt' && fs.safeUploadName('nul.json', 'linux') === 'nul.json')
    check('win32 空/./.. 仍回退 file', fs.safeUploadName('   ', 'win32') === 'file' && fs.safeUploadName('.', 'win32') === 'file' && fs.safeUploadName('..', 'win32') === 'file')
    check('POSIX 保留首尾空格', fs.safeUploadName(' spaced .txt ', 'linux') === ' spaced .txt ', JSON.stringify(fs.safeUploadName(' spaced .txt ', 'linux')))
    check('win32 去掉尾部空格/点', fs.safeUploadName('spaced.txt. ', 'win32') === 'spaced.txt', JSON.stringify(fs.safeUploadName('spaced.txt. ', 'win32')))
  }

  console.log('resolveProjectPath: 反斜杠文件名与安全校验')
  {
    const rootDir = join(sandbox, 'resolve-root')
    mkdirSync(join(rootDir, 'a'), { recursive: true })
    writeFileSync(join(rootDir, 'a', 'b.txt'), 'normal')
    const canonicalRoot = realpathSync(rootDir)
    const target = fs.resolveProjectPath
    let codeOf = async (...args) => {
      try {
        await target(...args)
        return 'ok'
      } catch (error) {
        return error.code
      }
    }
    check('常规 a\\b.txt 回退归一化解析', (await target(canonicalRoot, 'a\\b.txt')) === join(canonicalRoot, 'a', 'b.txt'), await target(canonicalRoot, 'a\\b.txt'))
    if (process.platform !== 'win32') {
      const literal = join(rootDir, 'a\\b.txt')
      writeFileSync(literal, 'literal')
      const canonicalLiteral = join(canonicalRoot, 'a\\b.txt')
      check('macOS/Linux 优先按原始反斜杠文件名解析', (await target(canonicalRoot, 'a\\b.txt')) === canonicalLiteral, await target(canonicalRoot, 'a\\b.txt'))
      writeFileSync(join(rootDir, 'x\\y.txt'), 'literal2')
      check('根目录反斜杠文件名可解析', (await target(canonicalRoot, 'x\\y.txt')) === join(canonicalRoot, 'x\\y.txt'))
    }
    check('..\\ 越界拒绝', await codeOf(canonicalRoot, '..\\outside.txt') === 'path-outside', await codeOf(canonicalRoot, '..\\outside.txt'))
    check('../ 越界拒绝', await codeOf(canonicalRoot, '../outside.txt') === 'path-outside', await codeOf(canonicalRoot, '../outside.txt'))
    check('绝对路径拒绝', await codeOf(canonicalRoot, '/etc/passwd') === 'path-invalid')
    if (process.platform === 'win32') {
      check('盘符路径拒绝', await codeOf(canonicalRoot, 'C:\\Windows\\system32') === 'path-invalid' && await codeOf(canonicalRoot, 'C:/Windows/system32') === 'path-invalid')
    } else {
      writeFileSync(join(rootDir, 'C:\\drive.txt'), 'literal-drive')
      check('POSIX 盘符样式按字面文件名解析', (await target(canonicalRoot, 'C:\\drive.txt')) === join(canonicalRoot, 'C:\\drive.txt'), await target(canonicalRoot, 'C:\\drive.txt'))
      check('POSIX 盘符样式缺失仍 not-found', await codeOf(canonicalRoot, 'C:\\Windows\\system32') === 'not-found', await codeOf(canonicalRoot, 'C:\\Windows\\system32'))
    }
    check('缺失路径返回 not-found', await codeOf(canonicalRoot, 'missing\\file.txt') === 'not-found' && await codeOf(canonicalRoot, 'missing/file.txt') === 'not-found')
    mkdirSync(join(rootDir, 'newdir'))
    const created = await target(canonicalRoot, 'newdir\\new.txt', { create: true })
    check('create 使用归一化路径', created === join(canonicalRoot, 'newdir', 'new.txt'), created)
    if (process.platform === 'win32') {
      check('create 父目录缺失仍报 parent-missing', await codeOf(canonicalRoot, 'nodir\\new.txt', { create: true }) === 'parent-missing')
    } else {
      check('POSIX create 保留反斜杠字面文件名', await target(canonicalRoot, 'nodir\\new.txt', { create: true }) === join(canonicalRoot, 'nodir\\new.txt'))
    }
  }

  console.log('sameWorkspacePath: 尾分隔符与大小写')
  {
    check('忽略尾部分隔符', sameWorkspacePath('/Users/A/Repo/', '/Users/A/Repo') === true)
    /* macOS APFS 可大小写敏感：realpath 归一到磁盘实际大小写，不无条件折叠 */
    const folded = process.platform === 'win32'
    check(`大小写折叠（${process.platform}）`, sameWorkspacePath('/Users/A/Repo', '/Users/a/repo') === folded)
    check('空路径不相等', sameWorkspacePath('', '/Users/A') === false)
  }

  console.log('终端默认 shell 回退')
  {
    check('win32 优先 COMSPEC', defaultShellPath('win32', { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }) === 'C:\\Windows\\System32\\cmd.exe')
    check('win32 无 COMSPEC 回退 powershell.exe', defaultShellPath('win32', {}) === 'powershell.exe')
    check('darwin 默认 /bin/zsh', defaultShellPath('darwin', {}) === '/bin/zsh')
    check('linux 默认 /bin/bash', defaultShellPath('linux', {}) === '/bin/bash')
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
