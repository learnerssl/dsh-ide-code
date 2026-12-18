/**
 * 回归：LSP 冷启动竞态、同 URI 并发诊断串行化、显式空内容不读盘。
 * 自包含：临时目录 + 假 LSP，配置通过 IDE_CODE_LSP_CONFIG 注入。
 */
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const sandbox = await mkdtemp(join(tmpdir(), 'ide-regression-lsp-'))
const logPath = join(sandbox, 'fake-lsp.log')
const fakePath = join(sandbox, 'fake-lsp.mjs')
const configPath = join(sandbox, 'language-servers.json')
const previousConfig = process.env.IDE_CODE_LSP_CONFIG

const fakeSource = [
  "import { appendFileSync } from 'node:fs'",
  "const [logPath, mode = 'unversioned', initDelayArg = '0'] = process.argv.slice(2)",
  "const initDelay = Number(initDelayArg) || 0",
  "const log = (event) => appendFileSync(logPath, JSON.stringify({ ...event, pid: process.pid, t: Date.now() }) + '\\n')",
  "log({ event: 'spawn' })",
  "let buffer = Buffer.alloc(0)",
  "const docs = new Map()",
  "const send = (message) => {",
  "  const body = JSON.stringify(message)",
  "  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\\r\\n\\r\\n${body}`)",
  "}",
  "const publish = (uri, version, text) => {",
  "  let delay = 20",
  "  let code = 'diag:OK'",
  "  if (text === '') { delay = 10; code = '' }",
  "  else if (text.includes('delay:250')) { delay = 250; code = 'diag:A' }",
  "  else if (text.includes('delay:900')) { delay = 900; code = 'diag:B' }",
  "  else if (text.includes('ERROR')) { delay = 20; code = 'diag:ERROR' }",
  "  setTimeout(() => {",
  "    const diagnostics = code === '' ? [] : [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, code, source: 'fake', message: code }]",
  "    const params = { uri, diagnostics }",
  "    if (mode === 'versioned' && version !== undefined) params.version = version",
  "    log({ event: 'publish', uri, code, version: params.version ?? null })",
  "    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params })",
  "  }, delay)",
  "}",
  "const handle = (message) => {",
  "  if (message === null || typeof message !== 'object') return",
  "  if (message.method === 'initialize') {",
  "    setTimeout(() => send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true } } }), initDelay)",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/didOpen' || message.method === 'textDocument/didChange') {",
  "    const doc = message.params.textDocument",
  "    const text = message.method === 'textDocument/didOpen' ? doc.text : message.params.contentChanges[0].text",
  "    docs.set(doc.uri, text)",
  "    log({ event: message.method === 'textDocument/didOpen' ? 'didOpen' : 'didChange', uri: doc.uri, version: doc.version, text })",
  "    publish(doc.uri, doc.version, text)",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/hover') {",
  "    const text = docs.get(message.params.textDocument.uri) ?? ''",
  "    send({ jsonrpc: '2.0', id: message.id, result: { contents: { kind: 'plaintext', value: `hover:${text}` } } })",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/definition') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: [] })",
  "    return",
  "  }",
  "  if (message.method === 'shutdown') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: null })",
  "    return",
  "  }",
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

async function waitFor(predicate, timeoutMs = 4000, label = 'condition') {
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

async function configure(initDelay = 0, mode = 'unversioned') {
  await writeFile(configPath, JSON.stringify({
    python: { command: process.execPath, args: [fakePath, logPath, mode, String(initDelay)] },
  }))
}

async function mkroot(name) {
  const root = join(sandbox, name)
  await mkdir(root, { recursive: true })
  return root
}

let env
let call
let lsp
let diagnose
let tsDefinition

async function main() {
  await writeFile(fakePath, fakeSource)
  await configure(0)
  process.env.IDE_CODE_LSP_CONFIG = configPath

  lsp = await import(pathToFileURL(join(repoRoot, 'host', 'lsp.js')).href)
  const methods = new Map()
  env = { projects: { ensure: (root) => ({ root }) } }
  lsp.registerLsp({ method: (name, handler) => methods.set(name, handler) }, env)
  call = (name, body) => {
    const handler = methods.get(name)
    assert.equal(typeof handler, 'function', `missing router method ${name}`)
    return handler(body)
  }
  diagnose = (await import(pathToFileURL(join(repoRoot, 'host', 'lint.js')).href)).diagnose
  tsDefinition = (await import(pathToFileURL(join(repoRoot, 'host', 'ts-definition.js')).href)).tsDefinition

  await test('并发冷启动只启动 1 个假 LSP，drop 释放后无存活子进程', async () => {
    await configure(0)
    const root = await mkroot('cold')
    const hover = call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'print(1)', line: 1, column: 1 })
    const definition = call('lsp.definition', { root, path: 'a.py', language: 'python', content: 'print(1)', line: 1, column: 1 })
    const [hoverResult, definitionResult] = await Promise.all([hover, definition])
    assert.equal(hoverResult.contents, 'hover:print(1)')
    assert.deepEqual(definitionResult.matches, [])
    const log = await readLog()
    const spawns = log.filter((entry) => entry.event === 'spawn')
    assert.equal(spawns.length, 1, `expected one spawn, got ${spawns.length}`)
    assert.equal(log.filter((entry) => entry.event === 'didOpen').length, 1)
    const pid = spawns[0].pid
    assert.equal(isAlive(pid), true)
    assert.equal(lsp.dropSessions(root), 1)
    assert.equal(lsp.dropSessions(root), 0)
    await waitFor(() => !isAlive(pid), 4000, `pid ${pid} exit after drop`)
    assert.equal(isAlive(pid), false)

    /* drop 后重新请求可以正常启动新进程，旧启动结果不会复活。 */
    const restarted = await call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'print(2)', line: 1, column: 1 })
    assert.equal(restarted.contents, 'hover:print(2)')
    const after = (await readLog()).filter((entry) => entry.event === 'spawn')
    assert.equal(after.length, 2)
    assert.notEqual(after[1].pid, pid)
    assert.equal(lsp.dropSessions(root), 1)
    await waitFor(() => !isAlive(after[1].pid), 4000, `pid ${after[1].pid} exit after drop`)
  })

  await test('首次调用尚未 spawn 时 drop 会取消启动且不会落回 sessions', async () => {
    await configure(0)
    const root = await mkroot('drop-before-spawn')
    const before = (await readLog()).filter((entry) => entry.event === 'spawn').length
    const pending = call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'print(3)', line: 1, column: 1 })
    assert.equal(lsp.dropSessions(root), 1)
    await assert.rejects(pending, (error) => error?.code === 'lsp-dropped')
    await delay(100)
    const spawns = (await readLog()).filter((entry) => entry.event === 'spawn')
    assert.equal(spawns.length, before, 'cancelled cold start must not spawn after drop')
    assert.equal(lsp.dropSessions(root), 0)
    const restarted = await call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'print(4)', line: 1, column: 1 })
    assert.equal(restarted.contents, 'hover:print(4)')
    assert.equal(lsp.dropSessions(root), 1)
    await delay(20)
  })

  await test('initialize 进行中 drop 会终止启动中的会话并等待子进程退出', async () => {
    await configure(800)
    const root = await mkroot('drop-during-initialize')
    const before = (await readLog()).filter((entry) => entry.event === 'spawn').length
    const pending = call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'print(5)', line: 1, column: 1 })
    await waitFor(async () => (await readLog()).filter((entry) => entry.event === 'spawn').length > before, 3000, 'fake LSP spawn')
    const spawns = (await readLog()).filter((entry) => entry.event === 'spawn')
    const pid = spawns.at(-1).pid
    assert.equal(isAlive(pid), true)
    assert.equal(lsp.dropSessions(root), 1)
    await assert.rejects(pending, (error) => error?.code === 'lsp-exited' || error?.code === 'lsp-dropped')
    await waitFor(() => !isAlive(pid), 4000, `pid ${pid} exit after in-flight drop`)
    assert.equal(isAlive(pid), false)
    assert.equal(lsp.dropSessions(root), 0)
    await configure(0)
  })

  await test('同 URI 并发诊断绝不交叉（无 version 推送）且保留缓存', async () => {
    await configure(0, 'unversioned')
    const root = await mkroot('diagnostics')
    await writeFile(join(root, 'a.py'), 'ERROR on disk\n')
    let aDoneAt = 0
    let bDoneAt = 0
    const aPromise = call('lsp.diagnostics', { root, path: 'a.py', language: 'python', content: 'delay:250' })
      .then((result) => { aDoneAt = Date.now(); return result })
    await waitFor(async () => (await readLog()).some((entry) => entry.event === 'didOpen' && entry.text === 'delay:250'), 3000, 'A diagnostics didOpen')
    const bPromise = call('lsp.diagnostics', { root, path: 'a.py', language: 'python', content: 'delay:900' })
      .then((result) => { bDoneAt = Date.now(); return result })
    const [resultA, resultB] = await Promise.all([aPromise, bPromise])
    assert.deepEqual(resultA.diagnostics.map((item) => item.code), ['diag:A'])
    assert.deepEqual(resultB.diagnostics.map((item) => item.code), ['diag:B'])
    assert.ok(aDoneAt > 0 && bDoneAt >= aDoneAt, `expected A before B: A=${aDoneAt} B=${bDoneAt}`)

    const before = await readLog()
    const notifications = before.filter((entry) => entry.event === 'didOpen' || entry.event === 'didChange').length
    const started = Date.now()
    const cached = await call('lsp.diagnostics', { root, path: 'a.py', language: 'python', content: 'delay:900' })
    const elapsed = Date.now() - started
    assert.deepEqual(cached.diagnostics.map((item) => item.code), ['diag:B'])
    assert.ok(elapsed < 1000, `unchanged diagnostics should reuse cache, took ${elapsed}ms`)
    const after = await readLog()
    assert.equal(after.filter((entry) => entry.event === 'didOpen' || entry.event === 'didChange').length, notifications)
    assert.equal(lsp.dropSessions(root), 1)
    await delay(20)
  })

  await test('lint 显式空内容按空文本处理，省略 content 仍读盘', async () => {
    const root = await mkroot('lint-content')
    await writeFile(join(root, 'disk-error.ts'), 'const = 1\n')
    await writeFile(join(root, 'disk-error.js'), 'const = 1\n')
    /* 损坏的 ESLint 配置让 JS 走 tsc 回退，覆盖 fallback 不再内部读盘。 */
    await writeFile(join(root, '.eslintrc.json'), '{ broken')

    for (const file of ['disk-error.ts', 'disk-error.js']) {
      const empty = await diagnose({ root, path: file, content: '' }, env)
      assert.deepEqual(empty.diagnostics, [], `${file}: explicit empty content must not report disk errors`)
      const fromDisk = await diagnose({ root, path: file }, env)
      assert.ok(fromDisk.diagnostics.length > 0, `${file}: omitted content must read disk`)
    }
    for (const file of ['brand-new.ts', 'brand-new.js']) {
      const empty = await diagnose({ root, path: file, content: '' }, env)
      assert.deepEqual(empty.diagnostics, [], `${file}: new unsaved empty file must not 404`)
      await assert.rejects(diagnose({ root, path: file }, env), (error) => error?.code === 'not-found')
    }
  })

  await test('tsDefinition 区分显式空内容与未传 content，新建空文件不 404', async () => {
    const root = await mkroot('definition-content')
    await writeFile(join(root, 'defs.ts'), 'const foo = 1\nfoo\n')
    const empty = await tsDefinition({ root, path: 'defs.ts', content: '', line: 2, column: 1 }, env)
    assert.deepEqual(empty.matches, [])
    const fromDisk = await tsDefinition({ root, path: 'defs.ts', line: 2, column: 1 }, env)
    assert.ok(fromDisk.matches.length > 0, 'omitted content should resolve definitions from disk')
    const brandNew = await tsDefinition({ root, path: 'brand-new.ts', content: '', line: 1, column: 1 }, env)
    assert.deepEqual(brandNew.matches, [])
    await assert.rejects(tsDefinition({ root, path: 'brand-new.ts', line: 1, column: 1 }, env), (error) => error?.code === 'not-found')
  })

  await test('LSP 共用入口对空内容不读盘，未传 content 与 diagnostics 语义保持', async () => {
    await configure(0)
    const root = await mkroot('lsp-content')
    await writeFile(join(root, 'disk-error.py'), 'ERROR on disk\n')
    const uriOf = (name) => pathToFileURL(join(root, name)).href

    const hoverEmpty = await call('lsp.hover', { root, path: 'disk-error.py', language: 'python', content: '', line: 1, column: 1 })
    assert.equal(hoverEmpty.contents, 'hover:')
    const definitionEmpty = await call('lsp.definition', { root, path: 'brand-new.py', language: 'python', content: '', line: 1, column: 1 })
    assert.deepEqual(definitionEmpty.matches, [])
    const logAfterEmpty = await readLog()
    const diskOpen = logAfterEmpty.find((entry) => entry.event === 'didOpen' && entry.uri === uriOf('disk-error.py'))
    assert.equal(diskOpen?.text, '', 'existing file requested with content:"" must open as empty text')
    const newOpen = logAfterEmpty.find((entry) => entry.event === 'didOpen' && entry.uri === uriOf('brand-new.py'))
    assert.equal(newOpen?.text, '', 'new unsaved file requested with content:"" must open as empty text')

    const hoverDisk = await call('lsp.hover', { root, path: 'disk-error.py', language: 'python', line: 1, column: 1 })
    assert.equal(hoverDisk.contents, 'hover:ERROR on disk\n')
    await assert.rejects(
      call('lsp.hover', { root, path: 'ghost.py', language: 'python', line: 1, column: 1 }),
      (error) => error?.code === 'not-found',
    )

    const emptyDiagnostics = await call('lsp.diagnostics', { root, path: 'disk-error.py', language: 'python', content: '' })
    assert.deepEqual(emptyDiagnostics.diagnostics, [])
    assert.equal(lsp.dropSessions(root), 1)
    await delay(20)
  })
}

async function test(name, fn) {
  await fn()
  console.log(`ok - ${name}`)
}

let failed = false
try {
  await main()
} catch (error) {
  failed = true
  console.error('not ok - regression suite')
  console.error(error?.stack ?? error)
} finally {
  try {
    lsp?.dropAllSessions()
  } catch {
    /* ignore */
  }
  try {
    const spawns = (await readLog()).filter((entry) => entry.event === 'spawn')
    await Promise.all([...new Set(spawns.map((entry) => entry.pid))].map((pid) => waitFor(() => !isAlive(pid), 4000, `cleanup pid ${pid}`).catch((error) => {
      console.error(`cleanup warning: ${error.message}`)
      failed = true
    })))
  } catch (error) {
    console.error(`cleanup warning: ${error?.message ?? error}`)
    failed = true
  }
  if (previousConfig === undefined) delete process.env.IDE_CODE_LSP_CONFIG
  else process.env.IDE_CODE_LSP_CONFIG = previousConfig
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
if (failed) process.exitCode = 1
else console.log('selftest-regression-lsp: all checks passed')
