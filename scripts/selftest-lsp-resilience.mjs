#!/usr/bin/env node
/**
 * 定向回归：LSP stdin 异步错误、索引期空诊断不可信、诊断版本/旧代隔离。
 * 自包含：临时目录 + 假 LSP，配置通过 IDE_CODE_LSP_CONFIG 注入。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const sandbox = mkdtempSync(join(tmpdir(), 'ide-lsp-resilience-'))
const logPath = join(sandbox, 'fake-lsp.log')
const fakePath = join(sandbox, 'fake-lsp.mjs')
const configPath = join(sandbox, 'language-servers.json')
const previousConfig = process.env.IDE_CODE_LSP_CONFIG

const fakeSource = [
  "import { appendFileSync, closeSync } from 'node:fs'",
  "const [logPath, mode, tag] = process.argv.slice(2)",
  "const log = (event) => appendFileSync(logPath, JSON.stringify({ ...event, mode, tag, pid: process.pid, t: Date.now() }) + '\\n')",
  "log({ event: 'spawn' })",
  "let buffer = Buffer.alloc(0)",
  "const docs = new Map()",
  "let indexed = mode !== 'index'",
  "const send = (message) => {",
  "  const body = JSON.stringify(message)",
  "  process.stdout.write('Content-Length: ' + Buffer.byteLength(body, 'utf8') + '\\r\\n\\r\\n' + body)",
  "}",
  "const publishLater = (uri, version, code, delay, versioned) => {",
  "  setTimeout(() => {",
  "    const diagnostics = code === '' ? [] : [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, code, source: 'fake', message: code }]",
  "    const params = { uri, diagnostics }",
  "    if ((mode === 'versioned' || versioned === true) && version !== undefined) params.version = version",
  "    log({ event: 'publish', uri, code, version: params.version ?? null })",
  "    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params })",
  "  }, delay)",
  "}",
  "const publish = (uri, version, text) => {",
  "  if (mode === 'stdin') {",
  "    if (text === 'close-stdin') {",
  "      setTimeout(() => {",
  "        closeSync(0)",
  "        log({ event: 'stdinClosed' })",
  "      }, 60)",
  "    }",
  "    return",
  "  }",
  "  if (mode === 'index') { publishLater(uri, version, indexed ? 'diag:INDEXED' : '', 20); return }",
  "  if (mode === 'versioned') {",
  "    if (text === 'warm') publishLater(uri, version, 'diag:C', 20)",
  "    else if (text === 'A-slow') publishLater(uri, version, 'diag:A-stale', 4450)",
  "    else if (text === 'B-fast') publishLater(uri, version, 'diag:B', 900)",
  "    return",
  "  }",
  "  if (mode === 'mixed') {",
  "    /* 先推一次带 version 的空诊断，再推一次不带 version 的真实诊断（同一个服务）。 */",
  "    if (text === 'mixed') {",
  "      publishLater(uri, version, '', 20, true)",
  "      publishLater(uri, undefined, 'diag:MIXED', 200)",
  "    }",
  "    return",
  "  }",
  "  if (mode === 'unversioned') {",
  "    if (text === 'A-slow') publishLater(uri, version, 'diag:A-stale', 4450)",
  "    else if (text === 'B-fast') publishLater(uri, version, 'diag:B', 900)",
  "  }",
  "}",
  "const handle = (message) => {",
  "  if (message === null || typeof message !== 'object') return",
  "  if (message.method === 'initialize') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true } } })",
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
  "  if (message.method === 'textDocument/didClose') {",
  "    const uri = message.params.textDocument.uri",
  "    docs.delete(uri)",
  "    log({ event: 'didClose', uri })",
  "    return",
  "  }",
  "  if (message.method === 'textDocument/hover') {",
  "    send({ jsonrpc: '2.0', id: message.id, result: { contents: { kind: 'plaintext', value: 'hover:' + (docs.get(message.params.textDocument.uri) ?? '') } } })",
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
  "if (mode === 'index') {",
  "  setTimeout(() => {",
  "    indexed = true",
  "    log({ event: 'indexingEnded' })",
  "    send({ jsonrpc: '2.0', method: 'indexingEnded', params: {} })",
  "  }, 10000)",
  "}",
  "setInterval(() => {}, 1000)",
].join('\n')

const delay = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

async function readLog() {
  try {
    const text = readFileSync(logPath, 'utf8')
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

async function configure(mode) {
  const args = [fakePath, logPath, mode, mode]
  const config = mode === 'index'
    ? { php: { command: process.execPath, args } }
    : { python: { command: process.execPath, args } }
  writeFileSync(configPath, JSON.stringify(config))
}

async function mkroot(name) {
  const root = join(sandbox, name)
  mkdirSync(root, { recursive: true })
  return root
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
const onUncaught = (error) => { unhandled.push(error) }
process.on('uncaughtException', onUncaught)

let lsp
let call

async function main() {
  writeFileSync(fakePath, fakeSource)
  process.env.IDE_CODE_LSP_CONFIG = configPath
  lsp = await import(pathToFileURL(join(repoRoot, 'host', 'lsp.js')).href)
  const methods = new Map()
  const env = { projects: { ensure: (root) => ({ root }) } }
  lsp.registerLsp({ method: (name, handler) => methods.set(name, handler) }, env)
  call = (name, body) => {
    const handler = methods.get(name)
    assert.equal(typeof handler, 'function', `missing router method ${name}`)
    return handler(body)
  }

  await test('stdin 异步 EPIPE 被监听：无 unhandled，pending 立即拒绝并关闭会话', async () => {
    await configure('stdin')
    const root = await mkroot('stdin')
    const before = unhandled.length
    try {
      const first = await call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'close-stdin', line: 1, column: 1 })
      assert.equal(first.contents, 'hover:close-stdin')
      await waitFor(async () => (await readLog()).some((entry) => entry.tag === 'stdin' && entry.event === 'stdinClosed'), 4000, 'fake stdin closed')
      await delay(100)
      const started = Date.now()
      const pending = call('lsp.hover', { root, path: 'a.py', language: 'python', content: 'after-close', line: 1, column: 1 })
      const outcome = await Promise.race([
        pending.then(() => ({ kind: 'resolved' }), (error) => ({ kind: 'rejected', error })),
        delay(1500).then(() => ({ kind: 'timeout' })),
      ])
      await delay(80)
      assert.equal(unhandled.length, before, `unhandled stream errors: ${unhandled.slice(before).map((error) => error?.message ?? String(error)).join('; ')}`)
      assert.notEqual(outcome.kind, 'timeout', 'pending request must be rejected promptly, not left until request timeout')
      assert.equal(outcome.kind, 'rejected')
      assert.equal(outcome.error?.code, 'lsp-error')
      assert.ok(Date.now() - started < 1400, 'stdin error should close the connection immediately')
    } finally {
      lsp.dropSessions(root)
    }
    await delay(100)
  })

  await test('lsp.didClose 通知服务端释放文档，二次关闭返回 0，越界路径拒绝', async () => {
    /* 用独占模式名，避免和后面 versioned 用例共用 tag 与日志计数。 */
    await configure('close-doc')
    const root = await mkroot('close-doc')
    try {
      await call('lsp.hover', { root, path: 'b.py', language: 'python', content: 'warm', line: 1, column: 1 })
      const first = await call('lsp.didClose', { root, path: 'b.py' })
      assert.equal(first.closed, 1)
      await waitFor(async () => (await readLog()).some((entry) => entry.tag === 'close-doc' && entry.event === 'didClose'), 3000, 'didClose notify')
      const second = await call('lsp.didClose', { root, path: 'b.py' })
      assert.equal(second.closed, 0)
      await assert.rejects(
        /* 同步抛出的错误必须经 async 包装成拒绝，否则 assert.rejects 把它当成自身失败。 */
        async () => call('lsp.didClose', { root, path: '../outside.py' }),
        (error) => error?.code === 'path-outside' && error?.status === 403,
        '越界路径必须拒绝',
      )
    } finally {
      lsp.dropSessions(root)
    }
  })

  await test('索引期空推送不判干净/不缓存，indexingEnded 重同步后返回正确诊断', async () => {
    await configure('index')
    const root = await mkroot('index')
    try {
      const body = { root, path: 'index.php', language: 'php', content: 'index-slow' }
      const outcome = await call('lsp.diagnostics', body).then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      )
      assert.equal(outcome.ok, false, `indexing empty push must not return clean: ${JSON.stringify(outcome.value?.diagnostics)}`)
      assert.equal(outcome.error?.code, 'lsp-indexing')
      const beforeEnd = await readLog()
      assert.ok(beforeEnd.some((entry) => entry.tag === 'index' && entry.event === 'publish' && entry.code === ''), 'fixture must publish an empty diagnostic while indexing')
      await waitFor(async () => (await readLog()).some((entry) => entry.tag === 'index' && entry.event === 'indexingEnded'), 3000, 'indexingEnded')
      await delay(80)
      const second = await call('lsp.diagnostics', body)
      assert.deepEqual(second.diagnostics.map((item) => item.code), ['diag:INDEXED'])
      const after = await readLog()
      assert.ok(after.some((entry) => entry.tag === 'index' && entry.event === 'didChange' && entry.text === 'index-slow'), 'index end should force a same-content resync')
    } finally {
      lsp.dropSessions(root)
    }
    await delay(100)
  })

  await test('带 version 推送过滤迟到旧版：B 同步后迟到的 A 不得当 B', async () => {
    await configure('versioned')
    const root = await mkroot('versioned')
    try {
      const body = (content) => ({ root, path: 'a.py', language: 'python', content })
      const warm = await call('lsp.diagnostics', body('warm'))
      assert.deepEqual(warm.diagnostics.map((item) => item.code), ['diag:C'])
      const slow = await call('lsp.diagnostics', body('A-slow'))
      assert.deepEqual(slow.diagnostics, [])
      const resultB = await call('lsp.diagnostics', body('B-fast'))
      assert.deepEqual(resultB.diagnostics.map((item) => item.code), ['diag:B'])
      const log = (await readLog()).filter((entry) => entry.tag === 'versioned')
      const stale = log.find((entry) => entry.event === 'publish' && entry.code === 'diag:A-stale')
      const syncB = log.find((entry) => entry.event === 'didChange' && entry.text === 'B-fast')
      assert.ok(stale !== undefined && syncB !== undefined && stale.t > syncB.t, 'fixture should deliver stale versioned A after B sync')
      assert.equal(stale.version, 2)
      assert.equal(log.filter((entry) => entry.event === 'spawn').length, 1, 'observed versioned service should stay in one session')
    } finally {
      lsp.dropSessions(root)
    }
    await delay(100)
  })

  await test('同一服务先推带 version 再推不带 version：后者不被永久丢弃', async () => {
    await configure('mixed')
    const root = await mkroot('mixed')
    try {
      const result = await call('lsp.diagnostics', { root, path: 'a.py', language: 'python', content: 'mixed' })
      assert.deepEqual(result.diagnostics.map((item) => item.code), ['diag:MIXED'], JSON.stringify(result.diagnostics))
      const log = (await readLog()).filter((entry) => entry.tag === 'mixed')
      const unversionedPush = log.find((entry) => entry.event === 'publish' && entry.code === 'diag:MIXED')
      assert.ok(unversionedPush !== undefined && unversionedPush.version === null, 'fixture must deliver an unversioned push after a versioned one')
    } finally {
      lsp.dropSessions(root)
    }
    await delay(100)
  })

  await test('无 version 服务超时后隔离旧代：重建会话，B 不接收迟到 A', async () => {
    await configure('unversioned')
    const root = await mkroot('unversioned')
    try {
      const body = (content) => ({ root, path: 'a.py', language: 'python', content })
      const slow = await call('lsp.diagnostics', body('A-slow'))
      assert.deepEqual(slow.diagnostics, [])
      const resultB = await call('lsp.diagnostics', body('B-fast'))
      assert.deepEqual(resultB.diagnostics.map((item) => item.code), ['diag:B'])
      const log = (await readLog()).filter((entry) => entry.tag === 'unversioned')
      assert.equal(log.filter((entry) => entry.event === 'spawn').length, 2, 'unversioned timeout must rebuild the session')
    } finally {
      lsp.dropSessions(root)
    }
    await delay(100)
  })

  await test('同 server 的不同语言配置各自建会话；配置变化重建并收尾旧会话', async () => {
    const root = await mkroot('shared-server')
    const writeShared = (cppTag) => writeFileSync(configPath, JSON.stringify({
      c: { command: process.execPath, args: [fakePath, logPath, 'stdin', 'c'] },
      cpp: { command: process.execPath, args: [fakePath, logPath, 'stdin', cppTag] },
    }))
    writeShared('cpp-v1')
    try {
      await call('lsp.hover', { root, path: 'a.c', language: 'c', content: 'int a;', line: 1, column: 1 })
      await call('lsp.hover', { root, path: 'b.cpp', language: 'cpp', content: 'int b;', line: 1, column: 1 })
      const before = await readLog()
      assert.equal(before.filter((entry) => entry.tag === 'c' && entry.event === 'spawn').length, 1, 'c should spawn its own session')
      assert.equal(before.filter((entry) => entry.tag === 'cpp-v1' && entry.event === 'spawn').length, 1, 'cpp should not reuse c session')
      writeShared('cpp-v2')
      await call('lsp.hover', { root, path: 'b.cpp', language: 'cpp', content: 'int b2;', line: 1, column: 1 })
      await waitFor(async () => (await readLog()).some((entry) => entry.tag === 'cpp-v2' && entry.event === 'spawn'), 3000, 'new cpp config spawn')
      const oldPids = before.filter((entry) => entry.tag === 'cpp-v1').map((entry) => entry.pid)
      await waitFor(() => oldPids.every((pid) => !isAlive(pid)), 3000, 'old cpp session terminated')
      const after = await readLog()
      assert.equal(after.filter((entry) => entry.tag === 'c' && entry.event === 'spawn').length, 1, 'c session must stay alive')
      assert.equal(after.filter((entry) => entry.tag === 'cpp-v2' && entry.event === 'spawn').length, 1, 'new cpp config should spawn once')
    } finally {
      lsp.dropSessions(root)
    }
    await delay(100)
  })
}

let cleanupFailed = false
try {
  await main()
} catch (error) {
  failed += 1
  console.error(`not ok - resilience suite: ${error?.stack ?? error}`)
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
  process.removeListener('uncaughtException', onUncaught)
  if (unhandled.length > 0) {
    failed += 1
    console.error(`unhandled errors: ${unhandled.map((error) => error?.stack ?? String(error)).join('\n')}`)
  }
  if (previousConfig === undefined) delete process.env.IDE_CODE_LSP_CONFIG
  else process.env.IDE_CODE_LSP_CONFIG = previousConfig
  try {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* ignore */
  }
}
if (failed > 0 || cleanupFailed) process.exitCode = 1
else console.log(`selftest-lsp-resilience: ${passed} passed`)
