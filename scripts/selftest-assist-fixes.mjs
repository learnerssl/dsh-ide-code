#!/usr/bin/env node
/**
 * host/assist.js 定向回归：匿名类 trait use、多行 PHP 字符串/heredoc 掩码、模板内补 use 插入点。
 * 用法：node scripts/selftest-assist-fixes.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { actions } from '../host/assist.js'

const root = mkdtempSync(join(tmpdir(), 'ide-assist-fixes-'))
const env = { projects: { ensure: (value) => ({ root: value }) } }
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

const runActions = async (content, extra = {}) => (
  await actions({ root, path: 'app/test.php', content, ...extra }, env)
).actions
const wrapOf = async (content) => (await runActions(content)).filter((item) => item.id === 'wrap-new-parens')

try {
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'lib', 'Target.php'), '<?php\nnamespace Vendor\\Pkg;\n\nclass Target {}\n')

  console.log('assist: class body / trait use')
  await test('匿名类里的 trait use 不被删除，真正的未使用 import 仍删除', async () => {
    const content = [
      '<?php',
      'namespace App;',
      '',
      'use Vendor\\Pkg\\Target;',
      '',
      '$obj = new class {',
      '    use SomeTrait;',
      '};',
      '',
    ].join('\n')
    const remove = (await runActions(content)).find((item) => item.id === 'remove-unused-use')
    assert.ok(remove, '应当仍为真正未使用的 Target 提供删除操作')
    assert.equal(remove.edits.length, 1)
    assert.equal(remove.edits[0].line, 4)
    assert.match(remove.title, /Target/)
    assert.doesNotMatch(remove.title, /SomeTrait/)
  })

  await test('匿名类及其中嵌套匿名类的 trait use 均不算 import', async () => {
    const content = [
      '<?php',
      'namespace App;',
      '',
      'use Vendor\\Pkg\\Target;',
      '',
      '$factory = function () {',
      '    return new class extends Base {',
      '        use TraitA;',
      '        public function inner() {',
      '            return new class { use TraitB; };',
      '        }',
      '    };',
      '};',
      '',
    ].join('\n')
    const remove = (await runActions(content)).find((item) => item.id === 'remove-unused-use')
    assert.ok(remove, '应当仍为真正未使用的 Target 提供删除操作')
    assert.equal(remove.edits.length, 1)
    assert.match(remove.title, /Target/)
    assert.doesNotMatch(remove.title, /TraitA|TraitB/)
  })

  console.log('assist: wrap-new-parens 字符串扫描')
  await test('多行双引号字符串里的 new Foo()->bar() 不报加括号', async () => {
    const content = [
      '<?php',
      '$sql = "',
      'new Foo()->bar()',
      '";',
      '',
    ].join('\n')
    assert.deepEqual(await wrapOf(content), [])
  })

  await test('多行单引号字符串里的 new Foo()->bar() 不报加括号', async () => {
    const content = [
      '<?php',
      "$sql = '",
      'new Foo()->bar()',
      "';",
      '',
    ].join('\n')
    assert.deepEqual(await wrapOf(content), [])
  })

  await test('heredoc 里的 new Foo()->bar() 不报加括号（含缩进结束标识）', async () => {
    const content = [
      '<?php',
      '$sql = <<<SQL',
      'new Foo()->bar()',
      'SQL;',
      '$indented = <<<HTML',
      '    new Foo()->bar()',
      '    HTML;',
      '',
    ].join('\n')
    assert.deepEqual(await wrapOf(content), [])
  })

  await test('nowdoc 里的 new Foo()->bar() 不报加括号', async () => {
    const content = [
      '<?php',
      "$sql = <<<'SQL'",
      'new Foo()->bar()',
      'SQL;',
      '',
    ].join('\n')
    assert.deepEqual(await wrapOf(content), [])
  })

  await test('多行字符串与 heredoc/nowdoc 外的 new 仍正常给编辑', async () => {
    const content = [
      '<?php',
      '$sql = "',
      'new Foo()->bar()',
      '";',
      '$a = <<<SQL',
      'new Foo()->bar()',
      'SQL;',
      "$b = <<<'TXT'",
      'new Foo()->bar()',
      'TXT;',
      '$model = new Bar()->baz();',
      '',
    ].join('\n')
    const wraps = await wrapOf(content)
    assert.equal(wraps.length, 1)
    assert.equal(wraps[0].edits.length, 1)
    assert.equal(wraps[0].edits[0].line, 11)
    assert.equal(wraps[0].edits[0].text, '(new Bar())')
  })

  console.log('assist: add-missing-use 插入点')
  await test('HTML 模板 + 同行 PHP namespace 时 use 插在 PHP 内且位于 namespace 之后', async () => {
    const line = '<?php namespace App\\Tpl;'
    const content = [
      '<div class="page">',
      line,
      '',
      '$x = new Target();',
      '?>',
      '<p>done</p>',
      '',
    ].join('\n')
    const add = (await runActions(content, { line: 4, column: 11 })).find((item) => item.id === 'add-missing-use')
    assert.ok(add, '应当给出补 use 操作')
    assert.equal(add.edits.length, 1)
    assert.equal(add.edits[0].line, 2, '插入点应为 <?php namespace ...; 所在行之后')
    assert.match(add.edits[0].text, /^\nuse Vendor\\Pkg\\Target;$/)
    const lines = content.split('\n')
    lines[add.edits[0].line - 1] += add.edits[0].text
    const updated = lines.join('\n')
    const openAt = updated.indexOf('<?php')
    const namespaceAt = updated.indexOf('namespace App\\Tpl;')
    const useAt = updated.indexOf('use Vendor\\Pkg\\Target;')
    const closeAt = updated.indexOf('?>')
    assert.ok(openAt !== -1 && namespaceAt > openAt, '原 namespace 仍在 PHP 段内')
    assert.ok(useAt > namespaceAt, 'use 应在 namespace 之后')
    assert.ok(closeAt !== -1 && useAt < closeAt, 'use 应在 PHP 段内（?> 之前）')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
