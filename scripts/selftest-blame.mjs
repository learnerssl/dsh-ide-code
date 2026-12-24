/**
 * 聚焦自检：git.blame porcelain 解析、Windows 终端 UTF-8 参数、Intelephense 缓存裁剪与 git.blame 路由。
 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { parseGitBlamePorcelain, register as registerGit } from '../host/git.js'
import { pruneIntelephenseCache } from '../host/lsp.js'
import { terminalUtf8Args } from '../host/terminal-pty.js'

const PORCELAIN = [
  '1111111111111111111111111111111111111111 1 1 2',
  'author Alice',
  'author-mail <alice@example.com>',
  'author-time 1700000000',
  'author-tz +0000',
  'summary first commit',
  'filename example.js',
  '\tline one',
  '\tline two',
  '2222222222222222222222222222222222222222 3 3',
  'author Bob',
  'author-time 1700003600',
  'summary second commit',
  'filename example.js',
  '\tline three',
  '',
].join('\n')

const parsed = parseGitBlamePorcelain(PORCELAIN)
assert.deepEqual(parsed, {
  truncated: false,
  lines: [
    { line: 1, hash: '1111111111111111111111111111111111111111', short: '11111111', author: 'Alice', date: '2023-11-14T22:13:20.000Z', summary: 'first commit' },
    { line: 2, hash: '1111111111111111111111111111111111111111', short: '11111111', author: 'Alice', date: '2023-11-14T22:13:20.000Z', summary: 'first commit' },
    { line: 3, hash: '2222222222222222222222222222222222222222', short: '22222222', author: 'Bob', date: '2023-11-14T23:13:20.000Z', summary: 'second commit' },
  ],
})
const truncated = parseGitBlamePorcelain(PORCELAIN, { maxLines: 2 })
assert.equal(truncated.truncated, true)
assert.equal(truncated.lines.length, 2)
console.log('ok   parseGitBlamePorcelain（含分组行号、short、ISO date、截断）')

assert.deepEqual(terminalUtf8Args('win32', 'C:\\Windows\\System32\\cmd.exe'), ['/K', '@chcp 65001 >nul'])
assert.deepEqual(terminalUtf8Args('win32', 'powershell.exe'), [
  '-NoExit', '-Command', '[Console]::OutputEncoding=[Console]::InputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8',
])
assert.deepEqual(terminalUtf8Args('win32', 'pwsh'), [
  '-NoExit', '-Command', '[Console]::OutputEncoding=[Console]::InputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8',
])
assert.deepEqual(terminalUtf8Args('darwin', '/bin/zsh'), [])
assert.deepEqual(terminalUtf8Args('linux', '/bin/bash'), [])
console.log('ok   terminalUtf8Args（cmd/powershell/pwsh/POSIX）')

const base = '/cache/intelephense'
const names = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'not-a-hash', 'eeeeeeee']
const mtimes = Object.fromEntries([['aaaaaaaa', 1], ['bbbbbbbb', 2], ['cccccccc', 3], ['dddddddd', 4], ['eeeeeeee', 5]])
const removed = []
const deleted = await pruneIntelephenseCache(base, {
  maxDirs: 2,
  readDirFn: async () => names,
  statFn: async (target) => ({ mtimeMs: mtimes[target.split('/').at(-1)] }),
  rmFn: async (target) => { removed.push(target) },
  protectedDirs: ['/active/bbbbbbbb'],
})
assert.equal(deleted, 2)
assert.deepEqual(removed.sort(), ['/cache/intelephense/aaaaaaaa', '/cache/intelephense/cccccccc'])
assert.equal(await pruneIntelephenseCache('/missing', { readDirFn: async () => { throw new Error('boom') } }), 0)
const keptByTime = []
assert.equal(await pruneIntelephenseCache(base, {
  maxDirs: 1,
  readDirFn: async () => names,
  statFn: async (target) => ({ mtimeMs: mtimes[target.split('/').at(-1)] }),
  rmFn: async (target) => { keptByTime.push(target) },
  minMtime: 4,
}), 3)
assert.deepEqual(keptByTime.sort(), ['/cache/intelephense/aaaaaaaa', '/cache/intelephense/bbbbbbbb', '/cache/intelephense/cccccccc'])
console.log('ok   pruneIntelephenseCache（保留最新 N + 保护活跃目录/活跃时间窗 + 清理失败不抛）')

const methods = new Map()
registerGit({ method: (name, fn) => methods.set(name, fn) }, {
  projects: { ensure: async (root) => ({ root: resolve(root) }) },
})
const blame = methods.get('git.blame')
assert.equal(typeof blame, 'function')
const root = resolve(import.meta.dirname, '..')
const result = await blame({ root, path: 'host/project.js' })
assert.equal(result.error, '')
assert.equal(result.path, 'host/project.js')
assert.equal(result.repo, root)
assert.ok(result.lines.length > 0)
assert.ok(result.lines.every((entry) => typeof entry.line === 'number' && /^[0-9a-f]{8}$/.test(entry.short) && typeof entry.author === 'string' && typeof entry.date === 'string' && typeof entry.summary === 'string'))
assert.equal(result.lines[0].line, 1)
const missing = await blame({ root, path: 'host/definitely-not-here.js' })
assert.equal(missing.lines.length, 0)
assert.ok(typeof missing.error === 'string' && missing.error !== '')
console.log(`ok   git.blame 路由（真实仓库 ${result.lines.length} 行，失败返回 error 不抛）`)
