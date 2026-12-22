#!/usr/bin/env node
/**
 * 跨语言能力自测：能力矩阵↔服务表一致性、方言映射、外部格式化器 stdin 协议。
 * 不启动 Harness；外部格式化器用项目 node_modules/.bin 下的假 ruff 验证。
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  IDE_DEFINITION_LANGUAGES_LIST,
  IDE_DIALECT_BY_EXTENSION,
  IDE_EXTENSION_LANGUAGE,
  IDE_FORMAT_LANGUAGES_LIST,
  IDE_FORMAT_TOOLS,
  IDE_LANGUAGE_CAPABILITIES,
  IDE_LINT_LANGUAGES_LIST,
  IDE_LSP_LANGUAGES_LIST,
  IDE_LSP_SERVERS,
} from '../shared/languages.js'
import { languageOf } from '../host/fs.js'
import { resolvePath } from '../host/code.js'
import { externalFormatterStatus, externalTargetOf, formatDocument, formatRange, parserOf } from '../host/format.js'
import { applyFormattingEdits, dropSessions, lspConfigPath, missingServerHint, registerLsp } from '../host/lsp.js'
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
await test('LSP 格式化 TextEdit 应用：按行列替换、保留 CRLF、任一无效/越界/重叠整批拒绝', () => {
  const source = 'foo\r\nbar\r\n'
  const replaced = applyFormattingEdits(source, [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'let' }])
  assert.equal(replaced, 'let\r\nbar\r\n')
  const full = applyFormattingEdits(source, [{ range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } }, newText: 'x\ny\n' }])
  assert.equal(full, 'x\r\ny\r\n')
  const multi = applyFormattingEdits('abcdef', [
    { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 6 } }, newText: 'EF' },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: 'AB' },
  ])
  assert.equal(multi, 'ABcdEF')
  const skipped = applyFormattingEdits('abc', [{ range: { start: { line: 5, character: 0 }, end: { line: 5, character: 0 } }, newText: 'x' }])
  assert.equal(skipped, 'abc')
  const mixedInvalid = applyFormattingEdits('abcdef', [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: 'AB' },
    { range: { start: { line: 9, character: 0 }, end: { line: 9, character: 0 } }, newText: 'x' },
  ])
  assert.equal(mixedInvalid, 'abcdef')
  const overlapping = applyFormattingEdits('abcdef', [
    { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 6 } }, newText: 'EF' },
    { range: { start: { line: 0, character: 5 }, end: { line: 0, character: 6 } }, newText: 'X' },
  ])
  assert.equal(overlapping, 'abcdef')
  assert.equal(applyFormattingEdits('abc', []), 'abc')
})
await test('方言扩展名显式映射，不再落到 html / ini', () => {
  assert.deepEqual(IDE_DIALECT_BY_EXTENSION, { vue: 'vue', svelte: 'svelte', astro: 'astro', toml: 'toml' })
  for (const [ext, language] of Object.entries(IDE_DIALECT_BY_EXTENSION)) {
    assert.equal(languageOf(`demo.${ext}`), language)
    assert.equal(languageOf(`DEMO.${ext.toUpperCase()}`), language)
  }
})
await test('Python 类型存根 .pyi 映射到 python（含大写）', () => {
  assert.equal(IDE_EXTENSION_LANGUAGE.pyi, 'python')
  assert.equal(languageOf('demo.pyi'), 'python')
  assert.equal(languageOf('typeshed/DEMO.PYI'), 'python')
})
await test('Dockerfile / Containerfile 后缀变体识别为 dockerfile', () => {
  assert.equal(languageOf('Dockerfile.dev'), 'dockerfile')
  assert.equal(languageOf('dockerfile-prod'), 'dockerfile')
  assert.equal(languageOf('Containerfile'), 'dockerfile')
  assert.equal(languageOf('DockerfileX'), 'plaintext')
})
await test('缺失语言服务提示按 kind 区分自动安装与 PATH', () => {
  const bundled = missingServerHint('python', 'Pyright', 'bundled', '/tmp/language-servers.json')
  assert.match(bundled, /自动安装/)
  assert.doesNotMatch(bundled, /PATH/)
  const external = missingServerHint('go', 'gopls', 'system', '/tmp/language-servers.json')
  assert.match(external, /安装命令/)
  assert.match(external, /command/)
})
await test('所有支持格式化的扩展名别名都路由到 parser 或对应外部工具', () => {
  const missing = []
  for (const [ext, language] of Object.entries(IDE_DIALECT_BY_EXTENSION)) {
    assert.equal(languageOf(`demo.${ext}`), language)
  }
  for (const [ext, language] of Object.entries(IDE_EXTENSION_LANGUAGE)) {
    const capability = IDE_LANGUAGE_CAPABILITIES[language]
    if (!capability || capability.format === '' || capability.format === 'none') continue
    if (capability.format === 'prettier') {
      if (!parserOf(`demo.${ext}`)) missing.push(`${ext}:parser`)
    } else if (externalTargetOf(`demo.${ext}`)?.tool !== capability.format) missing.push(`${ext}:${capability.format}`)
  }
  assert.deepEqual([...new Set(missing)], [])
  assert.equal(parserOf('demo.eslintrc'), 'json')
  assert.equal(parserOf('demo.mkd'), 'markdown')
  assert.equal(parserOf('demo.php4'), 'php')
  assert.equal(externalTargetOf('demo.rpy').tool, 'ruff')
  assert.equal(externalTargetOf('demo.jav').tool, 'google-java-format')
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
  await test('Python 别名 .rpy 走外部 ruff；.eslintrc/.mkd/.php4 走统一映射', async () => {
    const rpy = await formatDocument({ root, path: 'legacy.rpy', content: 'x = 1\n' }, env)
    assert.equal(rpy.formatter, 'ruff')
    assert.equal(rpy.content, 'X = 1\n')
    const eslintrc = await formatDocument({ root, path: 'sample.eslintrc', content: '{"a":1}' }, env)
    assert.equal(eslintrc.content, '{ "a": 1 }\n')
    const mkd = await formatDocument({ root, path: 'README.mkd', content: '#  Title\n' }, env)
    assert.equal(mkd.content, '# Title\n')
    const php4 = await formatDocument({ root, path: 'legacy.php4', content: '<?php echo 1;' }, env)
    assert.equal(php4.formatter, 'prettier')
    assert.ok(php4.content.includes('echo 1;'))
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

  const writeStubIn = (binDir, name, js) => {
    if (process.platform === 'win32') {
      writeFileSync(join(binDir, `${name}.js`), js, 'utf8')
      writeFileSync(join(binDir, `${name}.cmd`), `@echo off\r\nnode "%~dp0${name}.js" %*\r\n`, 'utf8')
    } else {
      const file = join(binDir, name)
      writeFileSync(file, `#!/usr/bin/env node\n${js}\n`, 'utf8')
      chmodSync(file, 0o755)
    }
  }
  const makeFallbackRoot = (name, ruffJs, blackJs) => {
    const fallbackRoot = join(root, name)
    const localBin = join(fallbackRoot, 'node_modules', '.bin')
    mkdirSync(localBin, { recursive: true })
    writeStubIn(localBin, 'ruff', ruffJs)
    writeStubIn(localBin, 'black', blackJs)
    return fallbackRoot
  }
  const readStdin = 'process.stdin.setEncoding("utf8"); let d=""; process.stdin.on("data",c=>d+=c);'
  await test('外部格式化器 ruff 非零退出后继续尝试 black 并采用其输出', async () => {
    const fallbackRoot = makeFallbackRoot(
      'fallback-ok',
      `${readStdin} process.stdin.on("end",()=>{process.stderr.write("ruff boom\\n");process.exit(1)})`,
      `${readStdin} process.stdin.on("end",()=>process.stdout.write("BLACK:"+d))`,
    )
    const result = await formatDocument({ root: fallbackRoot, path: 'demo.py', content: 'x = 1\n' }, env)
    assert.equal(result.formatter, 'ruff')
    assert.equal(result.content, 'BLACK:x = 1\n')
  })
  await test('外部格式化器非空输入遇到空 stdout 视为失败并继续回退', async () => {
    const fallbackRoot = makeFallbackRoot(
      'fallback-empty-stdout',
      `${readStdin} process.stdin.on("end",()=>process.exit(0))`,
      `${readStdin} process.stdin.on("end",()=>process.stdout.write("BLACK:"+d))`,
    )
    const result = await formatDocument({ root: fallbackRoot, path: 'demo.py', content: 'x = 1\n' }, env)
    assert.equal(result.content, 'BLACK:x = 1\n')
  })
  await test('外部格式化器所有候选失败时抛最后一个错误；空输入原样返回', async () => {
    const fallbackRoot = makeFallbackRoot(
      'fallback-fail',
      `${readStdin} process.stdin.on("end",()=>{process.stderr.write("ruff exploded\\n");process.exit(1)})`,
      `${readStdin} process.stdin.on("end",()=>{process.stderr.write("black exploded\\n");process.exit(2)})`,
    )
    await assert.rejects(
      formatDocument({ root: fallbackRoot, path: 'demo.py', content: 'x = 1\n' }, env),
      (error) => error?.code === 'format-failed' && /black exploded/.test(String(error.message)),
    )
    const empty = await formatDocument({ root: fallbackRoot, path: 'demo.py', content: '' }, env)
    assert.equal(empty.content, '')
  })

  console.log('prettier config plugins')
  const pluginRoot = join(root, 'prettier-plugin')
  mkdirSync(pluginRoot, { recursive: true })
  const pluginPath = join(pluginRoot, 'custom-printer.mjs')
  writeFileSync(pluginPath, [
    'export default {',
    '  printers: {',
    '    estree: {',
    "      print() { return 'CUSTOM_PRINTER_OUTPUT' },",
    '    },',
    '  },',
    '}',
  ].join('\n'), 'utf8')
  await test('项目配置的 printer 插件在直接调用 Prettier 与 format.document 时都生效', async () => {
    const { format: prettierFormat } = await import('prettier')
    assert.equal(
      await prettierFormat('const x = 1\n', { parser: 'babel', plugins: [pluginPath] }),
      'CUSTOM_PRINTER_OUTPUT',
    )
    writeFileSync(join(pluginRoot, '.prettierrc'), JSON.stringify({ plugins: [pluginPath] }), 'utf8')
    const viaArray = await formatDocument({ root: pluginRoot, path: 'demo.js', content: 'const x = 1\n' }, env)
    assert.equal(viaArray.formatter, 'prettier')
    assert.equal(viaArray.content, 'CUSTOM_PRINTER_OUTPUT')
    const php = await formatDocument({ root: pluginRoot, path: 'demo.php', content: '<?php echo 1;' }, env)
    assert.ok(php.content.includes('<?php') && php.content.includes('echo 1'), '内置 PHP 插件应与项目插件合并保留')
    const pluginStringRoot = join(root, 'prettier-plugin-string')
    mkdirSync(pluginStringRoot, { recursive: true })
    writeFileSync(join(pluginStringRoot, '.prettierrc'), JSON.stringify({ plugins: pluginPath }), 'utf8')
    const viaString = await formatDocument({ root: pluginStringRoot, path: 'demo.js', content: 'const x = 1\n' }, env)
    assert.equal(viaString.content, 'CUSTOM_PRINTER_OUTPUT')
    const pluginObjectRoot = join(root, 'prettier-plugin-object')
    mkdirSync(pluginObjectRoot, { recursive: true })
    writeFileSync(join(pluginObjectRoot, '.prettierrc.mjs'), [
      "import plugin from '../prettier-plugin/custom-printer.mjs'",
      'export default { plugins: plugin }',
    ].join('\n'), 'utf8')
    const viaObject = await formatDocument({ root: pluginObjectRoot, path: 'demo.js', content: 'const x = 1\n' }, env)
    assert.equal(viaObject.content, 'CUSTOM_PRINTER_OUTPUT')
  })
  await test('无项目插件或 plugins 为空数组时保持既有 Prettier 行为与选项', async () => {
    const bareRoot = join(root, 'prettier-bare')
    mkdirSync(bareRoot, { recursive: true })
    const bare = await formatDocument({ root: bareRoot, path: 'demo.js', content: 'const x=1\n' }, env)
    assert.equal(bare.formatter, 'prettier')
    assert.equal(bare.content, 'const x = 1;\n')
    const emptyPluginsRoot = join(root, 'prettier-empty-plugins')
    mkdirSync(emptyPluginsRoot, { recursive: true })
    writeFileSync(join(emptyPluginsRoot, '.prettierrc'), JSON.stringify({ semi: false, singleQuote: true, plugins: [] }), 'utf8')
    const configured = await formatDocument({ root: emptyPluginsRoot, path: 'demo.js', content: 'const x = "a";\n' }, env)
    assert.equal(configured.formatter, 'prettier')
    assert.equal(configured.content, "const x = 'a'\n")
  })

  await test('code.resolvePath 按路径段拒绝 ..，允许文件名包含双点', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'ide-resolve-test-'))
    try {
      mkdirSync(join(projectRoot, 'src'), { recursive: true })
      writeFileSync(join(projectRoot, 'src', 'foo..bar.js'), '', 'utf8')
      const resolveEnv = { projects: { ensure: (value) => ({ root: value }) } }
      assert.equal((await resolvePath({ root: projectRoot, path: 'src/foo..bar.js' }, resolveEnv)).path, 'src/foo..bar.js')
      assert.equal((await resolvePath({ root: projectRoot, path: 'foo..bar.js' }, resolveEnv)).path, 'src/foo..bar.js')
      assert.deepEqual(await resolvePath({ root: projectRoot, path: '../secret.js' }, resolveEnv), { path: null, matches: [] })
      assert.deepEqual(await resolvePath({ root: projectRoot, path: 'a/../../b' }, resolveEnv), { path: null, matches: [] })
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  await test('用户配置 command + args 能拉起外部 LSP，并返回跳转定义', async () => {
    const fakeServer = join(root, 'fake-lsp.mjs')
    writeFileSync(fakeServer, [
      "import { pathToFileURL } from 'node:url'",
      "import { join } from 'node:path'",
      "import { writeFileSync } from 'node:fs'",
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
      '    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { definitionProvider: true, completionProvider: { triggerCharacters: ["."] }, renameProvider: true, codeActionProvider: true, workspaceSymbolProvider: true, documentFormattingProvider: true, documentRangeFormattingProvider: true } } })',
      '    if (message.method === "textDocument/formatting") { send({ jsonrpc: "2.0", id: message.id, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "// formatted\\n" }] }); return }',
      '    if (message.method === "textDocument/rangeFormatting") { send({ jsonrpc: "2.0", id: message.id, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "Class" }] }); return }',
      '    if (message.method === "textDocument/definition") {',
      '      if (message.params.position.line === 4) {',
      '        const outside = pathToFileURL(process.argv[3]).href',
      '        send({ jsonrpc: "2.0", id: message.id, result: { uri: outside, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } } }); return',
      '      }',
      '      if (message.params.position.line === 5) {',
      '        send({ jsonrpc: "2.0", id: message.id, result: { uri: "jdt://contents/java.base/java/lang/String.class?=demo", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } } }); return',
      '      }',
      '      const target = pathToFileURL(join(process.argv[2], "target.go")).href',
      '      send({ jsonrpc: "2.0", id: message.id, result: { uri: target, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } } })',
      '    }',
      '    if (message.method === "textDocument/completion") {',
      '      send({ jsonrpc: "2.0", id: message.id, result: { isIncomplete: false, items: [',
      '        { label: "console.log", kind: 3, detail: "snippet", documentation: { kind: "markdown", value: "**print**" }, insertText: "console.log(${1:msg})$0", insertTextFormat: 2, filterText: "log", sortText: "01", preselect: true, textEdit: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "console.log(${1:msg})$0" } },',
      '        { label: "plain", kind: 6, insertText: "plainValue" },',
      '        { label: "replace", kind: 3, insertTextFormat: 2, textEdit: { insert: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, replace: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: "fn(${1:x})" } },',
      '      ] } })',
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
      '      writeFileSync(join(process.argv[2], "workspace-query.json"), JSON.stringify(message.params ?? null), "utf8")',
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

      const externalDir = mkdtempSync(join(tmpdir(), 'ide-lsp-external-'))
      const externalGoFile = join(externalDir, 'external.go')
      writeFileSync(externalGoFile, 'package stdlib\n\n// 外部标准库定义\nfunc ExternalFunc() {}\n', 'utf8')
      writeFileSync(configPath, JSON.stringify({ gopls: { command: process.execPath, args: [fakeServer, root, externalGoFile] } }), 'utf8')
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
      assert.equal(definition.unsupported, 0)
      const outsideDefinition = await routes['lsp.definition']({ root, path: 'main.go', language: 'go', content: 'package main\n\nfunc main() {}\n', line: 5, column: 1 })
      assert.equal(outsideDefinition.matches.length, 1)
      assert.equal(outsideDefinition.matches[0].external, true)
      assert.equal(outsideDefinition.matches[0].absolutePath, externalGoFile)
      assert.equal(outsideDefinition.matches[0].path, externalGoFile)
      const outsideDoc = await routes['lsp.readExternal']({ root, path: externalGoFile })
      assert.equal(outsideDoc.content.includes('ExternalFunc'), true)
      assert.equal(outsideDoc.name, 'external.go')
      const virtualDefinition = await routes['lsp.definition']({ root, path: 'main.go', language: 'go', content: 'package main\n\nfunc main() {}\n', line: 6, column: 1 })
      assert.deepEqual(virtualDefinition.matches, [])
      assert.equal(virtualDefinition.unsupported, 1)
      const completions = await routes['lsp.completion']({ root, path: 'main.go', language: 'go', content: 'package main\n\nfunc main() {}\n', line: 1, column: 4 })
      assert.equal(completions.items.length, 3)
      assert.equal(completions.items[0].insertTextFormat, 2)
      assert.equal(completions.items[0].insertText, 'console.log(${1:msg})$0')
      assert.equal(completions.items[0].filterText, 'log')
      assert.equal(completions.items[0].sortText, '01')
      assert.equal(completions.items[0].preselect, true)
      assert.equal(completions.items[0].documentation, '**print**')
      assert.deepEqual(completions.items[0].textEdit, { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'console.log(${1:msg})$0' })
      assert.equal(completions.items[1].insertTextFormat, 1)
      assert.equal(completions.items[1].textEdit, undefined)
      assert.deepEqual(completions.items[2].textEdit, { insert: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, replace: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: 'fn(${1:x})' })
      writeFileSync(configPath, JSON.stringify({
        gopls: { command: process.execPath, args: [fakeServer, root, externalGoFile] },
        csharp: { command: process.execPath, args: [fakeServer, root, externalGoFile] },
      }), 'utf8')
      const formattedCs = await formatDocument(
        { root, path: 'main.cs', content: 'class C{}\r\n', tabSize: 4, insertSpaces: true },
        { projects: { ensure: (value) => ({ root: value }) } },
      )
      assert.equal(formattedCs.formatter, 'lsp')
      assert.equal(formattedCs.content, '// formatted\r\nclass C{}\r\n')
      const formattedRangeCs = await formatRange(
        { root, path: 'main.cs', content: 'class C{}\r\n', rangeStart: 0, rangeEnd: 5 },
        { projects: { ensure: (value) => ({ root: value }) } },
      )
      assert.equal(formattedRangeCs.formatter, 'lsp')
      assert.equal(formattedRangeCs.content, 'Class C{}\r\n')
      assert.equal(formattedCs.content, '// formatted\r\nclass C{}\r\n')

      rmSync(externalDir, { recursive: true, force: true })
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
      writeFileSync(join(root, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n', 'utf8')
      const symbols = await routes['lsp.workspaceSymbols']({ root, query: 'main' })
      assert.equal(symbols.source, 'lsp')
      assert.equal(symbols.language, 'go')
      assert.deepEqual(symbols.symbols, [{ name: 'main', kind: 11, container: 'main', path: 'main.go', line: 3, column: 1 }])
      const recordedQuery = JSON.parse(readFileSync(join(root, 'workspace-query.json'), 'utf8'))
      assert.equal(recordedQuery.query, 'main')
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
