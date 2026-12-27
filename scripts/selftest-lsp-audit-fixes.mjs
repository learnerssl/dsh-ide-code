#!/usr/bin/env node
/**
 * 定向回归：LSP 冷启动配置切换、CSS 段 `//` 语义、HTML class 第二 token 补全、
 * 平铺 SymbolInformation 列号。
 * 自包含：临时目录 + 假 LSP，配置通过 IDE_CODE_LSP_CONFIG 注入。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const sandbox = await mkdtemp(join(tmpdir(), 'ide-lsp-audit-fixes-'))
const logPath = join(sandbox, 'fake-lsp.log')
const fakePath = join(sandbox, 'fake-lsp.mjs')
const configPath = join(sandbox, 'language-servers.json')
const previousConfig = process.env.IDE_CODE_LSP_CONFIG

const fakeSource = [
  "import { appendFileSync } from 'node:fs'",
  "const [logPath, tag = 'v1', initDelayArg = '0'] = process.argv.slice(2)",
  "const initDelay = Number(initDelayArg) || 0",
  "const log = (event) => appendFileSync(logPath, JSON.stringify({ ...event, tag, pid: process.pid, t: Date.now() }) + '\\n')",
  "log({ event: 'spawn' })",
  "let buffer = Buffer.alloc(0)",
  "const docs = new Map()",
  "const send = (message) => {",
  "  const body = JSON.stringify(message)",
  "  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\\r\\n\\r\\n${body}`)",
  "}",
  "const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })",
  "const handle = (message) => {",
  "  if (message === null || typeof message !== 'object') return",
  "  if (message.method === 'initialize') {",
  "    setTimeout(() => send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, documentSymbolProvider: true } } }), initDelay)",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/didOpen' || message.method === 'textDocument/didChange') {",
  "    const doc = message.params.textDocument",
  "    const text = message.method === 'textDocument/didOpen' ? doc.text : message.params.contentChanges[0].text",
  "    docs.set(doc.uri, text)",
  "    log({ event: message.method === 'textDocument/didOpen' ? 'didOpen' : 'didChange', uri: doc.uri, text })",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/hover') {",
  "    const text = docs.get(message.params.textDocument.uri) ?? ''",
  "    send({ jsonrpc: '2.0', id: message.id, result: { contents: { kind: 'plaintext', value: `hover:${tag}:${text}` } } })",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/documentSymbol') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: [",
  "      { name: 'flat', kind: 12, location: { uri: message.params.textDocument.uri, range: range(2, 4, 2, 9) } },",
  "      { name: 'nested', kind: 5, range: range(4, 0, 8, 1), selectionRange: range(4, 2, 4, 8), children: [",
  "        { name: 'child', kind: 6, range: range(5, 2, 5, 8), selectionRange: range(5, 4, 5, 9) },",
  "      ] },",
  "    ] })",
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
  "process.stdin.on('end', () => process.exit(0))",
].join('\n')

const delay = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

async function readLog() {
  try {
    const text = await readFile(logPath, 'utf8')
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await delay(20)
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

async function configure(tag, initDelay = 0) {
  await writeFile(configPath, JSON.stringify({
    python: { command: process.execPath, args: [fakePath, logPath, tag, String(initDelay)] },
  }))
}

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

const unhandled = []
const onUnhandled = (error) => { unhandled.push(error) }
process.on('unhandledRejection', onUnhandled)
process.on('uncaughtException', onUnhandled)

let lsp
let call
let embedded
let segments

async function main() {
  await writeFile(fakePath, fakeSource)
  await configure('v1', 0)
  process.env.IDE_CODE_LSP_CONFIG = configPath

  lsp = await import(pathToFileURL(join(repoRoot, 'host/lsp.js')).href)
  embedded = await import(pathToFileURL(join(repoRoot, 'host/embedded.js')).href)
  segments = await import(pathToFileURL(join(repoRoot, 'host/segments.js')).href)

  const methods = new Map()
  const env = { projects: { ensure: (root) => ({ root }) } }
  lsp.registerLsp({ method: (name, handler) => methods.set(name, handler) }, env)
  call = (name, body) => {
    const handler = methods.get(name)
    assert.equal(typeof handler, 'function', `missing router method ${name}`)
    return handler(body)
  }

  await test('冷启动中改配置：后到请求按新配置拉起会话，旧会话被收尾', async () => {
    await configure('v1', 600)
    const root = join(sandbox, 'cold-config')
    await mkdir(root, { recursive: true })
    const before = (await readLog()).filter((entry) => entry.event === 'spawn').length
    const body = (content) => ({ root, path: 'a.py', language: 'python', content, line: 1, column: 1 })
    const first = call('lsp.hover', body('first')).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    )
    await waitFor(async () => (await readLog()).filter((entry) => entry.event === 'spawn').length > before, 4000, 'v1 spawn')
    await configure('v2', 0)
    const second = await call('lsp.hover', body('second'))
    assert.equal(second.contents, 'hover:v2:second', `later request must use new config session, got ${second.contents}`)
    const firstOutcome = await first
    if (!firstOutcome.ok) {
      assert.equal(firstOutcome.error?.code, 'lsp-exited', `first request may only fail because old session is terminated: ${firstOutcome.error?.code}`)
    } else {
      assert.equal(firstOutcome.value.contents, 'hover:v1:first')
    }
    const log = await readLog()
    const spawns = log.filter((entry) => entry.event === 'spawn').slice(before)
    assert.deepEqual(spawns.map((entry) => entry.tag), ['v1', 'v2'], 'should spawn once per config')
    const v1Pid = spawns.find((entry) => entry.tag === 'v1').pid
    await waitFor(() => !isAlive(v1Pid), 4000, `old v1 pid ${v1Pid} exit`)
    assert.equal(lsp.dropSessions(root), 1)
    await delay(80)
    await configure('v1', 0)
  })

  await test('冷启动占位仍同步登记：drop 会取消启动且不 spawn', async () => {
    await configure('v1', 600)
    const root = join(sandbox, 'cold-drop')
    await mkdir(root, { recursive: true })
    const before = (await readLog()).filter((entry) => entry.event === 'spawn').length
    const pending = call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'drop', line: 1, column: 1 })
    assert.equal(lsp.dropSessions(root), 1)
    await assert.rejects(pending, (error) => error?.code === 'lsp-dropped')
    await delay(100)
    const spawns = (await readLog()).filter((entry) => entry.event === 'spawn')
    assert.equal(spawns.length, before, 'cancelled cold start must not spawn after drop')
    assert.equal(lsp.dropSessions(root), 0)
    await configure('v1', 0)
  })

  await test('单行 style 里的 url(http://x) 不被当行注释，闭合标签正确识别', () => {
    const html = '<style>.a{background:url(http://x)}</style>'
    const segs = segments.segmentsOf(html, 'html')
    const css = segs.find((seg) => seg.kind === 'css')
    assert.ok(css !== undefined, JSON.stringify(segs))
    assert.equal(html.slice(css.start, css.end), '.a{background:url(http://x)}')
    const tail = segs.filter((seg) => seg.kind === 'html').map((seg) => html.slice(seg.start, seg.end)).join('')
    assert.ok(tail.includes('</style>'), `closing tag must remain html: ${JSON.stringify(segs)}`)
    const blocks = segments.markupBlocks(html, 'html')
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].innerEnd, html.indexOf('</style>'))
    assert.equal(blocks[0].end, html.length)
  })

  await test('普通多行 style 正常切段，字符串/块注释里的 </style> 不提前闭合', () => {
    const html = [
      '<style>',
      '.a { background: url(http://x); }',
      '.b { background: url("http://y"); }',
      '/* </style> */',
      '.c::before { content: "</style>"; }',
      '</style>',
      '<p>after</p>',
    ].join('\n')
    const segs = segments.segmentsOf(html, 'html')
    const css = segs.find((seg) => seg.kind === 'css')
    assert.ok(css !== undefined, JSON.stringify(segs))
    const cssText = html.slice(css.start, css.end)
    assert.ok(cssText.includes('.a { background: url(http://x); }'), cssText)
    assert.ok(cssText.includes('.c::before'), cssText)
    assert.ok(cssText.includes('</style> */'), cssText)
    assert.equal(css.end, html.lastIndexOf('</style>'))
    const after = segs.filter((seg) => seg.kind === 'html').map((seg) => html.slice(seg.start, seg.end)).join('')
    assert.ok(after.includes('<p>after</p>'), after)
  })

  await test('script 的 // 行注释与 SCSS/LESS style 的行注释仍跳过', () => {
    const script = '<script>const u = "http://x"; // </script>\nconsole.log(1)</script>'
    const scriptBlocks = segments.markupBlocks(script, 'html')
    assert.equal(scriptBlocks.length, 1)
    assert.equal(scriptBlocks[0].end, script.length)
    for (const lang of ['scss', 'less']) {
      const style = `<style lang="${lang}">// </style>\n.a { color: red; }</style>`
      const blocks = segments.markupBlocks(style, 'html')
      assert.equal(blocks.length, 1, lang)
      assert.equal(blocks[0].end, style.length, lang)
    }
  })

  const root = join(sandbox, 'embedded')
  await mkdir(root, { recursive: true })
  const embeddedEnv = { projects: { ensure: (value) => ({ root: value }) } }
  const completeAt = (content, offset) => embedded.completion({ root, path: 'page.html', language: 'html', content, offset }, embeddedEnv)

  await test('HTML class 第二 token 按最后一个词补全，尾部空白/空值给全部候选', async () => {
    const content = [
      '<div class="wrapper wapper"></div>',
      '<div class="wapper w"></div>',
      '<div class="wapper "></div>',
      '<div class=""></div>',
    ].join('\n')
    const secondOffset = content.indexOf('class="wapper w"') + 'class="wapper w'.length
    const second = await completeAt(content, secondOffset)
    assert.ok(second.items.some((item) => item.label === 'wrapper'), JSON.stringify(second.items.map((item) => item.label)))
    assert.ok(second.items.some((item) => item.label === 'wapper'), JSON.stringify(second.items.map((item) => item.label)))

    const trailingOffset = content.indexOf('class="wapper "') + 'class="wapper '.length
    const trailing = await completeAt(content, trailingOffset)
    const trailingLabels = trailing.items.map((item) => item.label)
    assert.ok(trailingLabels.includes('wrapper') && trailingLabels.includes('wapper'), JSON.stringify(trailingLabels))

    const emptyOffset = content.lastIndexOf('class="') + 'class="'.length
    const empty = await completeAt(content, emptyOffset)
    const emptyLabels = empty.items.map((item) => item.label)
    assert.ok(emptyLabels.includes('wrapper') && emptyLabels.includes('wapper'), JSON.stringify(emptyLabels))
  })

  await test('平铺 SymbolInformation 用 location.range 的 character 计算列号', async () => {
    const rootSymbols = join(sandbox, 'symbols')
    await mkdir(rootSymbols, { recursive: true })
    const result = await call('lsp.symbols', { root: rootSymbols, path: 'sym.py', language: 'python', content: 'x = 1\n', line: 1, column: 1 })
    const flat = result.symbols.find((item) => item.name === 'flat')
    assert.ok(flat !== undefined, JSON.stringify(result.symbols))
    assert.equal(flat.line, 3)
    assert.equal(flat.column, 5, `flat symbol column should be character+1, got ${flat.column}`)
    const nested = result.symbols.find((item) => item.name === 'nested')
    const child = result.symbols.find((item) => item.name === 'child')
    assert.equal(nested.column, 3)
    assert.equal(child.column, 5)
    assert.equal(child.depth, 1)
    assert.equal(lsp.dropSessions(rootSymbols), 1)
    await delay(80)
  })

  await test('lsp.status 与 fs.js 共用同一 lint 模块 URL，读到同一份 Docker 状态', async () => {
    const source = await readFile(join(repoRoot, 'host/lsp.js'), 'utf8')
    assert.match(source, /new URL\('\.\/lint\.js', import\.meta\.url\)/)
    assert.match(source, /\?ide-lint=\$\{stamp\}/)
    assert.match(source, /async function status\(body, env\)/)
  })
}

let cleanupFailed = false
try {
  await main()
} catch (error) {
  failed += 1
  console.error(`not ok - audit-fixes suite: ${error?.stack ?? error}`)
} finally {
  try {
    lsp?.dropAllSessions()
  } catch {
    /* ignore */
  }
  try {
    const spawns = (await readLog()).filter((entry) => entry.event === 'spawn')
    await Promise.all([...new Set(spawns.map((entry) => entry.pid))].map((pid) => waitFor(() => !isAlive(pid), 4000, `cleanup pid ${pid}`).catch((error) => {
      cleanupFailed = true
      console.error(`cleanup warning: ${error.message}`)
    })))
  } catch (error) {
    cleanupFailed = true
    console.error(`cleanup warning: ${error?.message ?? error}`)
  }
  process.removeListener('unhandledRejection', onUnhandled)
  process.removeListener('uncaughtException', onUnhandled)
  if (unhandled.length > 0) {
    failed += 1
    console.error(`unhandled errors: ${unhandled.map((error) => error?.stack ?? String(error)).join('\n')}`)
  }
  if (previousConfig === undefined) delete process.env.IDE_CODE_LSP_CONFIG
  else process.env.IDE_CODE_LSP_CONFIG = previousConfig
  try {
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* ignore */
  }
}

console.log(`selftest-lsp-audit-fixes: ${passed} passed, ${failed} failed`)
if (failed > 0 || cleanupFailed) process.exitCode = 1
