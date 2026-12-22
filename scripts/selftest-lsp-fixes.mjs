#!/usr/bin/env node
/**
 * 定向回归：可执行文件解析（含 Windows 扩展名/相对路径）、LSP 位置归一化、
 * completion 去重、内嵌 script 语言别名、SQL 工作区探测。
 * 自包含：临时目录 + 假 LSP，通过 IDE_CODE_LSP_CONFIG 注入。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const sandbox = mkdtempSync(join(tmpdir(), 'ide-lsp-fixes-'))
const previousConfig = process.env.IDE_CODE_LSP_CONFIG
const previousCwd = process.cwd()

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  FAIL ${name} — ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const processUtils = await import(pathToFileURL(join(repoRoot, 'host/process-utils.js')).href)
const { resolveExecutable, quoteCmdToken } = processUtils
const embedded = await import(pathToFileURL(join(repoRoot, 'host/embedded.js')).href)
const segments = await import(pathToFileURL(join(repoRoot, 'host/segments.js')).href)
const lsp = await import(pathToFileURL(join(repoRoot, 'host/lsp.js')).href)

console.log('resolveExecutable')
const exeRoot = join(sandbox, 'exe-project')
mkdirSync(join(exeRoot, 'bin'), { recursive: true })
mkdirSync(join(exeRoot, 'tools'), { recursive: true })
mkdirSync(join(exeRoot, 'sub'), { recursive: true })
mkdirSync(join(exeRoot, 'node_modules', '.bin'), { recursive: true })
writeFileSync(join(exeRoot, 'bin', 'lsp'), '#!/bin/sh\n')
writeFileSync(join(exeRoot, 'tools', 'fmt.exe'), 'MZ')
writeFileSync(join(exeRoot, 'sub', 'lsp.cmd'), '@echo off\r\n')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'path-tool'), '#!/bin/sh\n')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'fixture-lsp.cmd'), '@echo off\r\n')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'fixture-tool.cmd'), '@echo off\r\n')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'fixture-plain.exe'), 'MZ')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'fixture-decoy.cmd.cmd'), '@echo off\r\n')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'fixture-conflict'), '#!/bin/sh\n')
writeFileSync(join(exeRoot, 'node_modules', '.bin', 'fixture-conflict.cmd'), '@echo off\r\n')

await test('含分隔符的相对命令按 root 解析为绝对路径', () => {
  assert.equal(resolveExecutable('./bin/lsp', exeRoot), resolve(exeRoot, 'bin', 'lsp'))
  assert.equal(resolveExecutable('tools/fmt.exe', exeRoot), resolve(exeRoot, 'tools', 'fmt.exe'))
  assert.equal(resolveExecutable('tools\\fmt.exe', exeRoot), resolve(exeRoot, 'tools', 'fmt.exe'))
  assert.equal(resolveExecutable('sub/lsp.cmd', exeRoot), resolve(exeRoot, 'sub', 'lsp.cmd'))
  assert.equal(resolveExecutable('./bin/missing', exeRoot), '')
})

await test('root 为空时相对命令回退当前工作目录', () => {
  try {
    process.chdir(exeRoot)
    assert.equal(resolveExecutable('./bin/lsp', ''), resolve(process.cwd(), 'bin', 'lsp'))
  } finally {
    process.chdir(previousCwd)
  }
})

await test('PATH 中无扩展名命令按 PATHEXT 探测且显式扩展名不追加后缀', () => {
  const moduleUrl = pathToFileURL(join(repoRoot, 'host/process-utils.js')).href
  const code = [
    "Object.defineProperty(process, 'platform', { value: 'win32' })",
    `const { resolveExecutable } = await import(${JSON.stringify(moduleUrl)})`,
    `const root = ${JSON.stringify(exeRoot)}`,
    'const out = {',
    "  explicit: resolveExecutable('fixture-lsp.cmd', root),",
    "  noExt: resolveExecutable('fixture-tool', root),",
    "  exe: resolveExecutable('fixture-plain', root),",
    "  decoy: resolveExecutable('fixture-decoy.cmd', root),",
    "  pathTool: resolveExecutable('path-tool', root),",
    "  conflict: resolveExecutable('fixture-conflict', root),",
    '}',
    'console.log(JSON.stringify(out))',
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, PATHEXT: '.cmd;.bat', PATH: '', Path: '' },
  })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
  const out = JSON.parse(child.stdout.trim().split('\n').at(-1))
  const binDir = join(exeRoot, 'node_modules', '.bin')
  assert.equal(out.explicit, join(binDir, 'fixture-lsp.cmd'))
  assert.equal(out.noExt, join(binDir, 'fixture-tool.cmd'))
  assert.equal(out.exe, join(binDir, 'fixture-plain.exe'))
  assert.equal(out.decoy, '', '显式扩展名命令不能匹配追加 PATHEXT 后的错误文件')
  assert.equal(out.pathTool, join(binDir, 'path-tool'))
  assert.equal(out.conflict, join(binDir, 'fixture-conflict.cmd'), 'win32 裸命令优先按 PATHEXT 探测，同目录无扩展名 sh 垫片不应遮蔽 .cmd')
})

await test('PATH 不含 ~/.dotnet/tools 时仍能探测 dotnet 全局工具', () => {
  const fakeHome = join(sandbox, 'fake-home')
  const toolsDir = join(fakeHome, '.dotnet', 'tools')
  mkdirSync(toolsDir, { recursive: true })
  const tool = join(toolsDir, 'cs-test-fixture')
  writeFileSync(tool, '#!/bin/sh\n')
  const moduleUrl = pathToFileURL(join(repoRoot, 'host/process-utils.js')).href
  const code = [
    `const { resolveExecutable } = await import(${JSON.stringify(moduleUrl)})`,
    "console.log(resolveExecutable('cs-test-fixture', ''))",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PATH: '', Path: '' },
  })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
  assert.equal(child.stdout.trim().split('\n').at(-1), tool)
})

await test('quoteCmdToken 保持引号转义行为', () => {
  assert.equal(quoteCmdToken('plain'), 'plain')
  assert.equal(quoteCmdToken('C:\\Program Files\\tool.exe'), '"C:\\Program Files\\tool.exe"')
  assert.equal(quoteCmdToken('say "hi"'), '"say ""hi"""')
  /* 空参数必须保留为一对引号；%VAR% 必须打断展开；引号前/结尾的反斜杠成对。 */
  assert.equal(quoteCmdToken(''), '""')
  assert.equal(quoteCmdToken('%PATH%'), '"%%cd:~,%PATH%%cd:~,%"')
  assert.equal(quoteCmdToken('C:\\Program Files\\dir\\'), '"C:\\Program Files\\dir\\\\"')
  assert.equal(quoteCmdToken('--x=1'), '"--x=1"')
  assert.equal(quoteCmdToken('a;b'), '"a;b"')
  assert.throws(() => quoteCmdToken('a\nb'), /换行/, '换行参数应被拒绝')
})

console.log('embedded script 语言别名')
const templateRoot = join(sandbox, 'template-project')
mkdirSync(templateRoot, { recursive: true })
const templateEnv = { projects: { ensure: (root) => ({ root }) } }
const scriptBodyOf = (lang, body) => `<div>\n<script${lang === '' ? '' : ` lang="${lang}"`}>\n${body}\n</script>\n</div>`
const embeddedAt = (content, offset) => ({ root: templateRoot, path: 'template.php', language: 'php', content, offset })

await test('typescript 归一为 ts，按 .ts 补全', async () => {
  const body = [
    'interface Props { age: number; label: string }',
    "const p: Props = { age: 1, label: 'x' };",
    'p.ag',
  ].join('\n')
  const content = scriptBodyOf('typescript', body)
  const offset = content.indexOf('p.ag') + 4
  const ctx = await embedded.context(embeddedAt(content, offset), templateEnv)
  assert.equal(ctx.kind, 'js')
  assert.equal(ctx.lang, 'ts')
  assert.equal(embedded.internals.tsFileNameOf('/tmp/template.php', 'typescript'), '/tmp/template.php.ts')
  const done = await embedded.completion(embeddedAt(content, offset), templateEnv)
  assert.ok(done.items.some((item) => item.label === 'age'), JSON.stringify(done.items.slice(0, 5)))
  const segs = segments.segmentsOf(content, 'php')
  assert.ok(segs.some((seg) => seg.kind === 'js' && seg.lang === 'ts'), JSON.stringify(segs))
  const masked = segments.maskOf(content, segs, 'js')
  assert.equal(masked.length, content.length)
  assert.ok(masked.includes('p.ag'))
})

await test('Astro frontmatter 切为 js，其余按 markup 切段', () => {
  const content = ['---', 'const x: number = 1', '---', '<div>{x}</div>'].join('\n')
  const segs = segments.segmentsOf(content, 'astro')
  assert.equal(segs[0].kind, 'js')
  assert.equal(content.slice(segs[0].start, segs[0].end).trim(), 'const x: number = 1')
  assert.equal(segs[1].kind, 'html')
  assert.equal(content.slice(segs[1].start, segs[1].end), '<div>{x}</div>')
  assert.equal(segments.segmentsOf(content, 'astro').length, 2)
})

await test('HTML 属性引号内的反斜杠不是转义：<script src="a\\"> 后仍能切出内嵌块', () => {
  const content = ['<script src="a\\">', 'let x = 1', '</script>', '<style>.b{color:red}</style>'].join('\n')
  const blocks = segments.markupBlocks(content, 'html')
  assert.equal(blocks.length, 2, JSON.stringify(blocks))
  assert.equal(blocks[0].tag, 'script')
  assert.equal(blocks[1].tag, 'style')
  assert.equal(content.slice(blocks[0].innerStart, blocks[0].innerEnd), '\nlet x = 1\n')
})

await test('tsx / jsx 保持各自后缀并按 .tsx / .jsx 补全', async () => {
  const tsxBody = [
    'interface Props { age: number }',
    'const p: Props = { age: 1 };',
    'const view = <div>{p.ag}</div>',
  ].join('\n')
  const tsxContent = scriptBodyOf('tsx', tsxBody)
  const tsxOffset = tsxContent.indexOf('p.ag') + 4
  const tsxCtx = await embedded.context(embeddedAt(tsxContent, tsxOffset), templateEnv)
  assert.equal(tsxCtx.lang, 'tsx')
  assert.equal(embedded.internals.tsFileNameOf('/tmp/template.php', 'tsx'), '/tmp/template.php.tsx')
  const tsxDone = await embedded.completion(embeddedAt(tsxContent, tsxOffset), templateEnv)
  assert.ok(tsxDone.items.some((item) => item.label === 'age'), JSON.stringify(tsxDone.items.slice(0, 5)))

  const jsxBody = [
    'const obj = { age: 1 };',
    'const view = <div>{obj.ag}</div>',
  ].join('\n')
  const jsxContent = scriptBodyOf('jsx', jsxBody)
  const jsxOffset = jsxContent.indexOf('obj.ag') + 6
  const jsxCtx = await embedded.context(embeddedAt(jsxContent, jsxOffset), templateEnv)
  assert.equal(jsxCtx.lang, 'jsx')
  assert.equal(embedded.internals.tsFileNameOf('/tmp/template.php', 'jsx'), '/tmp/template.php.jsx')
  const jsxDone = await embedded.completion(embeddedAt(jsxContent, jsxOffset), templateEnv)
  assert.ok(jsxDone.items.some((item) => item.label === 'age'), JSON.stringify(jsxDone.items.slice(0, 5)))
})

await test('已有 ts / 无 lang 脚本行为不回归', async () => {
  const body = [
    'interface Props { age: number }',
    'const p: Props = { age: 1 };',
    'p.ag',
  ].join('\n')
  const tsContent = scriptBodyOf('ts', body)
  const tsOffset = tsContent.indexOf('p.ag') + 4
  const tsCtx = await embedded.context(embeddedAt(tsContent, tsOffset), templateEnv)
  assert.equal(tsCtx.lang, 'ts')
  assert.equal(embedded.internals.tsFileNameOf('/tmp/template.php', 'ts'), '/tmp/template.php.ts')
  const tsDone = await embedded.completion(embeddedAt(tsContent, tsOffset), templateEnv)
  assert.ok(tsDone.items.some((item) => item.label === 'age'))

  const plainContent = scriptBodyOf('', 'const obj = { age: 1 };\nobj.ag')
  const plainOffset = plainContent.indexOf('obj.ag') + 6
  const plainCtx = await embedded.context(embeddedAt(plainContent, plainOffset), templateEnv)
  assert.equal(plainCtx.kind, 'js')
  assert.equal(plainCtx.lang, '')
  assert.equal(embedded.internals.tsFileNameOf('/tmp/template.php', ''), '/tmp/template.php.js')
})

/* 假 LSP：按位置返回内部/外部 LocationLink 与多种重复 completion。 */
const lspRoot = join(sandbox, 'lsp-project')
const externalDir = join(sandbox, 'external')
mkdirSync(lspRoot, { recursive: true })
mkdirSync(externalDir, { recursive: true })
const externalFile = join(externalDir, 'ext.py')
writeFileSync(externalFile, 'def external_helper():\n    return 42\n', 'utf8')
writeFileSync(join(lspRoot, 'sample.py'), 'x = 1\n', 'utf8')
const configPath = join(lspRoot, 'language-servers.json')
const fakePath = join(lspRoot, 'fake-lsp.mjs')
const configReplyPath = join(lspRoot, 'config-reply.json')
const fakeSource = [
  "const [root, externalFile, replyPath] = process.argv.slice(2)",
  "import { writeFileSync } from 'node:fs'",
  "import { pathToFileURL } from 'node:url'",
  "import { join } from 'node:path'",
  "const mainUri = pathToFileURL(join(root, 'sample.py')).href",
  "const externalUri = pathToFileURL(externalFile).href",
  "const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })",
  "let buffer = Buffer.alloc(0)",
  "const send = (message) => {",
  "  const body = JSON.stringify(message)",
  "  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\\r\\n\\r\\n${body}`)",
  "}",
  "const completionFixture = [",
  "  { label: 'same', kind: 6, detail: 'sig A', insertText: 'same', insertTextFormat: 1 },",
  "  { label: 'same', kind: 6, detail: 'sig B', insertText: 'same', insertTextFormat: 1 },",
  "  { label: 'sameEdit', kind: 6, detail: 'same', textEdit: { range: range(0, 0, 0, 4), newText: 'editA' } },",
  "  { label: 'sameEdit', kind: 6, detail: 'same', textEdit: { range: range(0, 0, 0, 4), newText: 'editB' } },",
  "  { label: 'dupe', kind: 3, detail: 'same', documentation: { kind: 'markdown', value: 'docs' }, insertText: 'dupe', insertTextFormat: 2 },",
  "  { label: 'dupe', kind: 3, detail: 'same', documentation: 'docs', insertText: 'dupe', insertTextFormat: 2 },",
  "  { label: 'ins', kind: 3, insertText: 'one' },",
  "  { label: 'ins', kind: 3, insertText: 'two' },",
  "  { label: 'fmt', kind: 3, insertText: 'fmt', insertTextFormat: 1 },",
  "  { label: 'fmt', kind: 3, insertText: 'fmt', insertTextFormat: 2 },",
  "  { label: 'extra', kind: 3, textEditText: 'legacy' },",
  "  { label: 'extra', kind: 3, textEditText: 'legacy2' },",
  "]",
  "const handle = (message) => {",
  "  if (message === null || typeof message !== 'object') return",
  "  if (message.method === 'initialize') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, completionProvider: {} } } })",
    /* 断言 settings 下发：初始化后按 sqls 的做法主动要一次 workspace/configuration，把得到的回复落盘 */
  "    send({ jsonrpc: '2.0', id: 9001, method: 'workspace/configuration', params: { items: [{ section: '' }, { section: 'sqls' }] } })",
  "    return",
  "  }",
  "  if (message.id === 9001) { writeFileSync(replyPath, JSON.stringify(message.result)); return }",
  "  if (message.method === 'textDocument/definition') {",
  "    const line = message.params.position.line",
  "    let result = []",
  "    if (line === 0) result = [{ targetUri: mainUri, targetRange: range(0, 0, 0, 20), targetSelectionRange: range(0, 10, 0, 16) }]",
  "    else if (line === 1) result = [{ targetUri: mainUri, targetRange: range(1, 2, 1, 8) }]",
  "    else if (line === 2) result = [{ uri: mainUri, range: range(2, 4, 2, 7) }]",
  "    else if (line === 3) result = [{ targetUri: externalUri, targetRange: range(0, 0, 0, 9), targetSelectionRange: range(0, 3, 0, 6) }]",
  "    send({ jsonrpc: '2.0', id: message.id, result })",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/completion') {",
  "    const line = message.params.position.line",
  "    let result = completionFixture",
  "    if (line === 1) result = Array.from({ length: 305 }, (_, i) => ({ label: `cap${i}`, kind: 3, detail: `d${i}`, insertText: `cap${i}` }))",
  "    send({ jsonrpc: '2.0', id: message.id, result })",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/signatureHelp') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: { signatures: [{ label: 'sig(aaa, bbb)', parameters: [{ label: [4, 7] }, { label: 'literal' }] }] } })",
  "    return",
  "  }",
  "  if (message.method === 'shutdown') { send({ jsonrpc: '2.0', id: message.id, result: null }); return }",
  "  if (message.method === 'exit') { process.exit(0); return }",
  "  if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result: null })",
  "}",
  "process.stdin.on('data', (chunk) => {",
  "  buffer = Buffer.concat([buffer, chunk])",
  "  for (;;) {",
  "    const headerEnd = buffer.indexOf('\\r\\n\\r\\n')",
  "    if (headerEnd < 0) return",
  "    const header = buffer.subarray(0, headerEnd).toString('utf8')",
  "    const match = /content-length:\\s*(\\d+)/i.exec(header)",
  "    if (match === null) { buffer = buffer.subarray(headerEnd + 4); continue }",
  "    const total = headerEnd + 4 + Number(match[1])",
  "    if (buffer.length < total) return",
  "    const body = buffer.subarray(headerEnd + 4, total).toString('utf8')",
  "    buffer = buffer.subarray(total)",
  "    try { handle(JSON.parse(body)) } catch {}",
  "  }",
  "})",
].join('\n')
writeFileSync(fakePath, fakeSource)
writeFileSync(configPath, JSON.stringify({
  python: { command: process.execPath, args: [fakePath, lspRoot, externalFile, configReplyPath], settings: { sqls: { connections: [{ alias: 'dev' }] }, other: 1 } },
}))
process.env.IDE_CODE_LSP_CONFIG = configPath

const methods = new Map()
const env = { projects: { ensure: (root) => ({ root }) } }
lsp.registerLsp({ method: (name, handler) => methods.set(name, handler) }, env)
const call = (name, body) => {
  const handler = methods.get(name)
  assert.equal(typeof handler, 'function', `missing method ${name}`)
  return handler(body)
}
const defBody = (line) => ({
  root: lspRoot, path: 'sample.py', language: 'python', content: 'x = 1\ny = 2\nz = 3\nw = 4\n', line, column: 1,
})

console.log('normalizeLocations / 假 LSP definition')
await test('LocationLink 优先 targetSelectionRange（内部与外部）', async () => {
  const internal = await call('lsp.definition', defBody(1))
  assert.equal(internal.matches.length, 1, JSON.stringify(internal.matches))
  assert.equal(internal.matches[0].path, 'sample.py')
  assert.equal(internal.matches[0].line, 1)
  assert.equal(internal.matches[0].column, 11)
  assert.equal(internal.matches[0].endLine, 1)
  assert.equal(internal.matches[0].endColumn, 17)

  const external = await call('lsp.definition', defBody(4))
  assert.equal(external.matches.length, 1, JSON.stringify(external.matches))
  const match = external.matches[0]
  assert.equal(match.external, true)
  assert.equal(match.absolutePath, externalFile)
  assert.equal(match.path, externalFile)
  assert.equal(match.line, 1)
  assert.equal(match.column, 4)
  assert.equal(match.endLine, 1)
  assert.equal(match.endColumn, 7)
  const read = await call('lsp.readExternal', { root: lspRoot, path: externalFile })
  assert.match(read.content, /external_helper/)
})

await test('缺 targetSelectionRange 退回 targetRange，普通 Location 取 range', async () => {
  const fallback = await call('lsp.definition', defBody(2))
  assert.equal(fallback.matches.length, 1, JSON.stringify(fallback.matches))
  assert.equal(fallback.matches[0].line, 2)
  assert.equal(fallback.matches[0].column, 3)
  assert.equal(fallback.matches[0].endLine, 2)
  assert.equal(fallback.matches[0].endColumn, 9)

  const plain = await call('lsp.definition', defBody(3))
  assert.equal(plain.matches.length, 1, JSON.stringify(plain.matches))
  assert.equal(plain.matches[0].line, 3)
  assert.equal(plain.matches[0].column, 5)
  assert.equal(plain.matches[0].endLine, 3)
  assert.equal(plain.matches[0].endColumn, 8)
})

await test('workspace/configuration 下发配置里的 settings（sqls 靠它拿连接）', async () => {
  /* 会话由上面的 definition 测试拉起；假服务初始化后会主动要一次配置，把回复落盘 */
  let reply = null
  for (let i = 0; i < 60 && reply === null; i += 1) {
    try {
      reply = JSON.parse(readFileSync(configReplyPath, 'utf8'))
    } catch {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25))
    }
  }
  assert.ok(reply !== null, '假服务没有收到 workspace/configuration 回复')
  assert.deepEqual(reply[0], { sqls: { connections: [{ alias: 'dev' }] }, other: 1 }, 'section 为空时整份 settings 原样返回')
  assert.deepEqual(reply[1], { connections: [{ alias: 'dev' }] }, '按 section 取子对象')
})

await test('normalizeLocations 直接处理混合 LocationLink / Location', () => {
  const uri = pathToFileURL(join(lspRoot, 'sample.py')).href
  const link = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })
  const out = lsp.normalizeLocations(lspRoot, [
    { targetUri: uri, targetRange: link(0, 0, 0, 12), targetSelectionRange: link(0, 5, 0, 8) },
    { uri, range: link(1, 1, 1, 4) },
  ])
  assert.equal(out.length, 2, JSON.stringify(out))
  assert.deepEqual([out[0].line, out[0].column, out[0].endColumn], [1, 6, 9])
  assert.deepEqual([out[1].line, out[1].column, out[1].endColumn], [2, 2, 5])
})

await test('signatureHelp 数组 label 按签名文本还原参数文本', async () => {
  const result = await call('lsp.signature', { root: lspRoot, path: 'sample.py', language: 'python', content: 'x = 1\n', line: 1, column: 1 })
  assert.equal(result.signatures.length, 1, JSON.stringify(result.signatures))
  assert.equal(result.signatures[0].label, 'sig(aaa, bbb)')
  assert.equal(result.signatures[0].parameters[0].label, 'aaa')
  assert.equal(result.signatures[0].parameters[1].label, 'literal')
})

console.log('LSP completion 去重与截断')
await test('completion 按完整归一字段去重：不同签名/textEdit 保留，等价重复删除', async () => {
  const result = await call('lsp.completion', {
    root: lspRoot, path: 'sample.py', language: 'python', content: 'x = 1\n', line: 1, column: 1,
  })
  const byLabel = (label) => result.items.filter((item) => item.label === label)
  assert.deepEqual(byLabel('same').map((item) => item.detail), ['sig A', 'sig B'])
  assert.deepEqual(byLabel('sameEdit').map((item) => item.textEdit?.newText), ['editA', 'editB'])
  assert.equal(byLabel('dupe').length, 1)
  assert.equal(byLabel('dupe')[0].documentation, 'docs')
  assert.equal(byLabel('dupe')[0].insertTextFormat, 2)
  assert.deepEqual(byLabel('ins').map((item) => item.insertText), ['one', 'two'])
  assert.deepEqual(byLabel('fmt').map((item) => item.insertTextFormat), [1, 2])
  assert.deepEqual(byLabel('extra').map((item) => item.textEditText), ['legacy', 'legacy2'])
  assert.equal(result.items.length, 11, JSON.stringify(result.items.map((item) => item.label)))
})

await test('completion 去重后仍截断到 300', async () => {
  const result = await call('lsp.completion', {
    root: lspRoot, path: 'sample.py', language: 'python', content: 'x = 1\n', line: 2, column: 1,
  })
  assert.equal(result.items.length, 300)
  assert.equal(result.items[0].label, 'cap0')
  assert.equal(result.items[299].label, 'cap299')
})

console.log('detectedWorkspaceLanguages SQL')
await test('根目录有 .sql 文件时探测到 sql（无需 sqls 配置）', async () => {
  const sqlRoot = join(sandbox, 'sql-project')
  mkdirSync(sqlRoot, { recursive: true })
  writeFileSync(join(sqlRoot, 'query.sql'), 'select 1;\n', 'utf8')
  const detected = await lsp.detectedWorkspaceLanguages(sqlRoot)
  assert.ok(detected.includes('sql'), JSON.stringify(detected))
})

console.log('JsonRpcClient request 超时')
await test('超时后向 stdin 发送 $/cancelRequest，清理 pending 并保留原 timeout 错误', async () => {
  const writes = []
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk))
      callback()
    },
  })
  child.kill = () => {}
  const rpc = new lsp.JsonRpcClient(child, lspRoot, 'stub')
  const result = await rpc.request('textDocument/hover', { textDocument: { uri: 'file:///a.py' } }, 30).then(
    () => null,
    (error) => error,
  )
  assert.equal(result?.code, 'lsp-timeout', `expected timeout error, got ${result?.code ?? 'resolved'}`)
  assert.match(result.message, /响应超时（textDocument\/hover）/)
  const raw = Buffer.concat(writes)
  const messages = []
  let offset = 0
  for (;;) {
    const headerEnd = raw.indexOf('\r\n\r\n', offset)
    if (headerEnd < 0) break
    const lengthMatch = /content-length:\s*(\d+)/i.exec(raw.subarray(offset, headerEnd).toString('utf8'))
    if (lengthMatch === null) { offset = headerEnd + 4; continue }
    const start = headerEnd + 4
    const end = start + Number(lengthMatch[1])
    if (raw.length < end) break
    messages.push(JSON.parse(raw.subarray(start, end).toString('utf8')))
    offset = end
  }
  const request = messages.find((message) => message.method === 'textDocument/hover')
  const cancel = messages.find((message) => message.method === '$/cancelRequest')
  assert.ok(request !== undefined, `missing request frame: ${raw.toString('utf8')}`)
  assert.ok(cancel !== undefined, `missing $/cancelRequest after timeout: ${raw.toString('utf8')}`)
  assert.deepEqual(cancel.params, { id: request.id })
  assert.equal(cancel.id, undefined, '$/cancelRequest 必须是通知，不带顶层 id')
  assert.equal(rpc.pending.has(request.id), false, '超时后 pending 不应残留原 id')
})

await test('workspace/applyEdit 返回 {applied:false} 而不是 null', async () => {
  const writes = []
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk))
      callback()
    },
  })
  child.kill = () => {}
  const rpc = new lsp.JsonRpcClient(child, lspRoot, 'stub')
  const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'workspace/applyEdit', params: { edit: {} } })
  child.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  await new Promise((resolve) => setTimeout(resolve, 30))
  const raw = Buffer.concat(writes).toString('utf8')
  const reply = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4))
  assert.deepEqual(reply.result, { applied: false })
})

await test('超时取消写入同步失败不掩盖原 timeout 错误', async () => {
  let writes = 0
  const unhandled = []
  const onUnhandled = (error) => { unhandled.push(error) }
  process.on('unhandledRejection', onUnhandled)
  process.on('uncaughtException', onUnhandled)
  try {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new Writable({
      write(_chunk, _encoding, callback) {
        writes += 1
        if (writes > 1) throw new Error('stub stdin write failed')
        callback()
      },
    })
    child.kill = () => {}
    const rpc = new lsp.JsonRpcClient(child, lspRoot, 'stub-failing-write')
    const result = await rpc.request('textDocument/hover', {}, 30).then(
      () => null,
      (error) => error,
    )
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30))
    assert.equal(result?.code, 'lsp-timeout', `timeout must not be masked by cancel write failure: ${result?.code ?? 'resolved'} ${result?.message ?? ''}`)
    assert.equal(unhandled.length, 0, unhandled.map((error) => error?.message ?? String(error)).join('; '))
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    process.removeListener('uncaughtException', onUnhandled)
  }
})

try {
  lsp.dropAllSessions()
} catch {
  /* ignore */
}
process.chdir(previousCwd)
try {
  const data = readFileSync(configPath, 'utf8')
  assert.ok(data.includes('fake-lsp'))
} catch {
  /* ignore */
}
await new Promise((resolvePromise) => setTimeout(resolvePromise, 80))
try {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
} catch {
  /* ignore */
}
if (previousConfig === undefined) delete process.env.IDE_CODE_LSP_CONFIG
else process.env.IDE_CODE_LSP_CONFIG = previousConfig

console.log(`${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
