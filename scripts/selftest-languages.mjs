#!/usr/bin/env node
/**
 * 跨语言能力自测：能力矩阵↔服务表一致性、方言映射、外部格式化器 stdin 协议。
 * 不启动 Harness；外部格式化器用项目 node_modules/.bin 下的假 ruff 验证。
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  IDE_DEFINITION_LANGUAGES_LIST,
  IDE_DIALECT_BY_EXTENSION,
  IDE_FORMAT_LANGUAGES_LIST,
  IDE_FORMAT_TOOLS,
  IDE_LANGUAGE_CAPABILITIES,
  IDE_LINT_LANGUAGES_LIST,
  IDE_LSP_LANGUAGES_LIST,
  IDE_LSP_SERVERS,
} from '../shared/languages.js'
import { languageOf } from '../host/fs.js'
import { externalFormatterStatus, formatDocument } from '../host/format.js'
import { dropSessions, lspConfigPath, registerLsp } from '../host/lsp.js'
import { resolveExecutable } from '../host/process-utils.js'

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  FAIL ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log('language capability matrix')
await test('每个 lsp id 都有服务定义，每个 format id 都有工具定义', () => {
  for (const [language, capability] of Object.entries(IDE_LANGUAGE_CAPABILITIES)) {
    if (capability.lsp !== '' && capability.lsp !== 'ts') assert.ok(IDE_LSP_SERVERS[capability.lsp], `${language} 的 lsp ${capability.lsp} 未定义`)
    if (capability.format !== '' && capability.format !== 'prettier') assert.ok(IDE_FORMAT_TOOLS[capability.format], `${language} 的 format ${capability.format} 未定义`)
  }
})
await test('LSP / definition / lint / format 列表从矩阵派生且不含内置 TS 的 LSP', () => {
  assert.ok(IDE_LSP_LANGUAGES_LIST.includes('go'))
  assert.ok(IDE_LSP_LANGUAGES_LIST.includes('python'))
  assert.ok(!IDE_LSP_LANGUAGES_LIST.includes('javascript'))
  assert.ok(IDE_DEFINITION_LANGUAGES_LIST.includes('javascript'))
  assert.ok(IDE_LANGUAGE_CAPABILITIES.go.lint === true)
  assert.ok(IDE_LANGUAGE_CAPABILITIES.python.lint === true)
  assert.ok(IDE_FORMAT_LANGUAGES_LIST.includes('go'))
  assert.ok(!IDE_FORMAT_LANGUAGES_LIST.includes('astro'))
  assert.ok(IDE_LINT_LANGUAGES_LIST.includes('python'))
})
await test('方言扩展名显式映射，不再落到 html / ini', () => {
  assert.deepEqual(IDE_DIALECT_BY_EXTENSION, { vue: 'vue', svelte: 'svelte', astro: 'astro', toml: 'toml' })
  for (const [ext, language] of Object.entries(IDE_DIALECT_BY_EXTENSION)) {
    assert.equal(languageOf(`demo.${ext}`), language)
    assert.equal(languageOf(`DEMO.${ext.toUpperCase()}`), language)
  }
})
await test('lsp 配置路径可由 IDE_CODE_LSP_CONFIG 覆盖', () => {
  const old = process.env.IDE_CODE_LSP_CONFIG
  try {
    process.env.IDE_CODE_LSP_CONFIG = '/tmp/custom-language-servers.json'
    assert.equal(lspConfigPath(), '/tmp/custom-language-servers.json')
  } finally {
    if (old === undefined) delete process.env.IDE_CODE_LSP_CONFIG
    else process.env.IDE_CODE_LSP_CONFIG = old
  }
})

console.log('external formatters')
const root = mkdtempSync(join(tmpdir(), 'ide-lang-test-'))
const env = { projects: { ensure: (value) => ({ root: value }) } }
try {
  const binDir = join(root, 'node_modules', '.bin')
  mkdirSync(binDir, { recursive: true })
  const script = [
    'let data = ""',
    'process.stdin.setEncoding("utf8")',
    'process.stdin.on("data", (chunk) => { data += chunk })',
    'process.stdin.on("end", () => { process.stdout.write(data.toUpperCase()) })',
  ].join('\n')
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'ruff.js'), script, 'utf8')
    writeFileSync(join(binDir, 'ruff.cmd'), `@echo off\r\nnode "%~dp0ruff.js" %*\r\n`, 'utf8')
  } else {
    const file = join(binDir, 'ruff')
    writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, 'utf8')
    chmodSync(file, 0o755)
  }
  await test('优先探测项目 node_modules/.bin 里的 ruff', async () => {
    const status = await externalFormatterStatus(root)
    assert.equal(status.ruff.available, true)
    assert.ok(!('prettier' in status))
  })
  await test('Python 经外部 ruff 走 stdin → stdout，保留 CRLF', async () => {
    const result = await formatDocument({ root, path: 'demo.py', content: 'x = 1\r\nprint(x)\r\n' }, env)
    assert.equal(result.content, 'X = 1\r\nPRINT(X)\r\n')
    assert.equal(result.formatter, 'ruff')
  })
  const writeFake = (name, js) => {
    if (process.platform === 'win32') {
      writeFileSync(join(binDir, `${name}.js`), js, 'utf8')
      writeFileSync(join(binDir, `${name}.cmd`), `@echo off\r\nnode "%~dp0${name}.js" %*\r\n`, 'utf8')
    } else {
      const file = join(binDir, name)
      writeFileSync(file, `#!/usr/bin/env node\n${js}\n`, 'utf8')
      chmodSync(file, 0o755)
    }
  }
  writeFake('gofmt', 'process.stdin.setEncoding("utf8"); let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>process.stdout.write(d.replace(/\\s+$/, "") + "\\n"))')
  writeFake('clang-format', 'const args=process.argv.slice(2).join("|"); process.stdin.setEncoding("utf8"); let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>process.stdout.write("ARGS:"+args+"\\n"+d))')
  writeFake('ktlint', 'process.stdin.setEncoding("utf8"); let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>process.exit(1))')
  await test('Go 经 gofmt stdin → stdout', async () => {
    const result = await formatDocument({ root, path: 'main.go', content: 'package main\n\nfunc main(){}\n' }, env)
    assert.equal(result.formatter, 'gofmt')
    assert.equal(result.content, 'package main\n\nfunc main(){}\n')
  })
  await test('C 经 clang-format 附带真实文件名的 --assume-filename', async () => {
    const result = await formatDocument({ root, path: 'demo.c', content: 'int main() {}\n' }, env)
    assert.equal(result.formatter, 'clang-format')
    assert.match(result.content, /--assume-filename=.*demo\.c/)
  })
  await test('外部工具非零退出返回 format-failed 且不改写文件', async () => {
    const original = 'fun main() {}\n'
    await assert.rejects(formatDocument({ root, path: 'demo.kt', content: original }, env), (error) => error?.code === 'format-failed')
  })
  await test('Python 无外部工具时返回 format-tool-missing，不改写文件', async () => {
    if (resolveExecutable('ruff', '') !== '' || resolveExecutable('black', '') !== '') {
      console.log('       (本机 PATH 已有 ruff/black，跳过缺失分支)')
      return
    }
    const emptyRoot = join(root, 'empty-project')
    mkdirSync(emptyRoot, { recursive: true })
    await assert.rejects(
      formatDocument({ root: emptyRoot, path: 'demo.py', content: 'x = 1\n' }, env),
      (error) => error?.code === 'format-tool-missing' && /ruff|black/.test(String(error.message)),
    )
  })
  await test('未配置格式化器的扩展名返回 unsupported-language', async () => {
    await assert.rejects(
      formatDocument({ root, path: 'demo.astro', content: '<div />\n' }, env),
      (error) => error?.code === 'unsupported-language',
    )
  })

  await test('用户配置 command + args 能拉起外部 LSP，并返回跳转定义', async () => {
    const fakeServer = join(root, 'fake-lsp.mjs')
    writeFileSync(fakeServer, [
      "import { pathToFileURL } from 'node:url'",
      "import { join } from 'node:path'",
      'let buffer = Buffer.alloc(0)',
      'const send = (value) => {',
      '  const body = Buffer.from(JSON.stringify(value), "utf8")',
      '  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`)',
      '  process.stdout.write(body)',
      '}',
      'process.stdin.on("data", (chunk) => {',
      '  buffer = Buffer.concat([buffer, chunk])',
      '  while (true) {',
      '    const headerEnd = buffer.indexOf("\\r\\n\\r\\n")',
      '    if (headerEnd === -1) break',
      '    const header = buffer.slice(0, headerEnd).toString("utf8")',
      '    const match = /Content-Length:\\s*(\\d+)/i.exec(header)',
      '    const length = match === null ? 0 : Number(match[1])',
      '    if (buffer.length < headerEnd + 4 + length) break',
      '    const message = JSON.parse(buffer.slice(headerEnd + 4, headerEnd + 4 + length).toString("utf8"))',
      '    buffer = buffer.slice(headerEnd + 4 + length)',
      '    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { definitionProvider: true, renameProvider: true, codeActionProvider: true, workspaceSymbolProvider: true } } })',
      '    if (message.method === "textDocument/definition") {',
      '      const target = pathToFileURL(join(process.argv[2], "target.go")).href',
      '      send({ jsonrpc: "2.0", id: message.id, result: { uri: target, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } } })',
      '    }',
      '    if (message.method === "textDocument/rename") {',
      '      if (message.params.newName === "trigger-unsupported") { send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }); return }',
      '      const uri = message.params.textDocument.uri',
      '      send({ jsonrpc: "2.0", id: message.id, result: { changes: { [uri]: [{ range: { start: { line: 2, character: 9 }, end: { line: 2, character: 13 } }, newText: message.params.newName }] } } })',
      '    }',
      '    if (message.method === "textDocument/codeAction") {',
      '      const uri = message.params.textDocument.uri',
      '      const target = pathToFileURL(join(process.argv[2], "target.go")).href',
      '      const edit = (newText) => ({ range: { start: { line: 2, character: 9 }, end: { line: 2, character: 13 } }, newText })',
      '      send({ jsonrpc: "2.0", id: message.id, result: [',
      '        { title: "Rename main to run", kind: "quickfix", isPreferred: true, edit: { changes: { [uri]: [edit("run")] } } },',
      '        { title: "Duplicate", kind: "quickfix", edit: { changes: { [uri]: [edit("dup")] } } },',
      '        { title: "Duplicate", kind: "quickfix", edit: { changes: { [uri]: [edit("dup2")] } } },',
      '        { title: "Format document", kind: "source.formatDocument", edit: { changes: { [uri]: [edit("fmt")] } } },',
      '        { title: "Create file", kind: "quickfix", edit: { documentChanges: [{ kind: "create", uri: target }] } },',
      '        { title: "Cross file", kind: "quickfix", edit: { changes: { [uri]: [edit("cross")], [target]: [edit("x")] } } },',
      '      ] })',
      '    }',
      '    if (message.method === "workspace/symbol") {',
      '      const main = pathToFileURL(join(process.argv[2], "main.go")).href',
      '      send({ jsonrpc: "2.0", id: message.id, result: [',
      '        { name: "main", kind: 12, containerName: "main", location: { uri: main, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } } } },',
      '        { name: "outside", kind: 12, location: { uri: "file:///etc/passwd", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } } },',
      '      ] })',
      '    }',
      '  }',
      '})',
    ].join('\n'), 'utf8')
    const configPath = join(root, 'language-servers.json')
    const routes = {}
    registerLsp({ method: (name, handler) => { routes[name] = handler } }, { projects: { ensure: (value) => ({ root: value }) } })
    const old = process.env.IDE_CODE_LSP_CONFIG
    process.env.IDE_CODE_LSP_CONFIG = configPath
    try {
      writeFileSync(configPath, JSON.stringify({ go: { command: join(root, 'no-such-language-server') } }), 'utf8')
      const missing = await routes['lsp.status']({ root })
      const missingGo = missing.servers.find((item) => item.language === 'go')
      assert.equal(missingGo.available, false)
      assert.equal(missingGo.kind, 'configured')

      writeFileSync(configPath, JSON.stringify({ gopls: { command: process.execPath, args: [fakeServer, root] } }), 'utf8')
      const configured = await routes['lsp.status']({ root })
      const go = configured.servers.find((item) => item.language === 'go')
      assert.equal(go.available, true)
      assert.equal(go.kind, 'configured')
      const warmed = await routes['lsp.warm']({ root, language: 'go' })
      assert.equal(warmed.ready, true)
      const definition = await routes['lsp.definition']({ root, path: 'main.go', language: 'go', content: 'package main\n\nfunc main() {}\n', line: 2, column: 1 })
      assert.equal(definition.matches.length, 1)
      assert.equal(definition.matches[0].path, 'target.go')
      assert.equal(definition.matches[0].line, 1)
      const source = 'package main\n\nfunc main() {}\n'
      const renamed = await routes['lsp.rename']({ root, path: 'main.go', language: 'go', content: source, line: 3, column: 10, newName: 'run' })
      assert.deepEqual(renamed.edits, [{ path: 'main.go', line: 3, column: 10, endLine: 3, endColumn: 14, newText: 'run' }])
      await assert.rejects(
        routes['lsp.rename']({ root, path: 'main.go', language: 'go', content: source, line: 3, column: 10, newName: 'bad\nname' }),
        (error) => error?.code === 'bad-request',
      )
      await assert.rejects(
        routes['lsp.rename']({ root, path: 'main.go', language: 'go', content: source, line: 3, column: 10, newName: 'trigger-unsupported' }),
        (error) => error?.code === 'lsp-rename-unsupported',
      )
      const actions = await routes['lsp.codeActions']({
        root, path: 'main.go', language: 'go', content: source,
        line: 3, column: 10, endLine: 3, endColumn: 14, diagnostics: [],
      })
      assert.deepEqual(actions.actions.map((item) => item.title), ['Rename main to run', 'Duplicate'])
      assert.equal(actions.actions[0].isPreferred, true)
      assert.deepEqual(actions.actions[0].edits, [{ path: 'main.go', line: 3, column: 10, endLine: 3, endColumn: 14, newText: 'run' }])
      const symbols = await routes['lsp.workspaceSymbols']({ root, language: 'go', query: 'main' })
      assert.equal(symbols.source, 'lsp')
      assert.equal(symbols.language, 'go')
      assert.deepEqual(symbols.symbols, [{ name: 'main', kind: 12, container: 'main', path: 'main.go', line: 3, column: 1 }])
    } finally {
      dropSessions(root)
      if (old === undefined) delete process.env.IDE_CODE_LSP_CONFIG
      else process.env.IDE_CODE_LSP_CONFIG = old
    }
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
