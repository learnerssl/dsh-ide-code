#!/usr/bin/env node
/**
 * Host 工具修复回归：
 * 1) ESLint 项目 flat config 缺失/v8 时回退内置 ESLint 8，fallback 规则与 fix 仍生效；
 * 2) tsDefinition 对 root、当前文件、模块解析结果与 TS host 统一 realpath 围栏；
 * 3) code.definition 候选目录按路径段排除（git 与目录遍历两条路径），合法文件名保留。
 * 用法：node scripts/selftest-host-tool-fixes.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { diagnose, fix } from '../host/lint.js'
import { tsDefinition } from '../host/ts-definition.js'
import { definition } from '../host/code.js'

const env = { projects: { ensure: (root) => ({ root }) } }
let passed = 0
let failed = 0
let skipped = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
function skip(name, reason) {
  skipped += 1
  console.log(`  skip ${name} — ${reason}`)
}
async function caught(promise) {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}
function writeDisk(dir, rel, content) {
  const absolute = join(dir, rel)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
  return absolute
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-host-tool-fixes-')))

try {
  console.log('1. ESLint 回退项目 flat config 缺失时启用 fallback 规则')
  {
    const root = join(temp, 'lint-missing')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'eslint.config.mjs'), 'export default []\n')
    writeFileSync(join(root, 'a.js'), 'const x = unknownGlobalName\n')
    const result = await diagnose({ root, path: 'a.js', content: 'const x = unknownGlobalName\n' }, env)
    const codes = result.diagnostics.map((item) => item.code)
    check('缺失本地 eslint 时内置 ESLint fallback 报 no-undef', codes.includes('no-undef'), JSON.stringify(codes))
    const fixed = await fix({ root, path: 'a.js', content: 'var x = 1\n' }, env)
    check('缺失本地 eslint 时 fix 使用 fixable fallback', fixed.fixed === true && fixed.content.includes('const x = 1;') && !fixed.content.includes('var '), JSON.stringify(fixed))
  }

  console.log('2. ESLint 回退项目 flat config 遇到本地 v8 时启用 fallback 规则')
  {
    const root = join(temp, 'lint-v8')
    mkdirSync(join(root, 'node_modules', 'eslint'), { recursive: true })
    writeFileSync(join(root, 'eslint.config.mjs'), 'export default []\n')
    writeFileSync(join(root, 'node_modules', 'eslint', 'package.json'), '{"name":"eslint","version":"8.57.1","main":"index.cjs"}\n')
    writeFileSync(join(root, 'node_modules', 'eslint', 'index.cjs'), [
      'class ESLint {',
      '  constructor() { this.legacy = true }',
      '  async lintText(text, options = {}) {',
      "    return [{ filePath: options.filePath, messages: [{ ruleId: 'project-v8-used', severity: 2, message: 'should not use v8', line: 1, column: 1 }] }]",
      '  }',
      '}',
      'module.exports = { ESLint }',
      '',
    ].join('\n'))
    const source = 'const x = unknownGlobalName\n'
    const result = await diagnose({ root, path: 'a.js', content: source }, env)
    const codes = result.diagnostics.map((item) => item.code)
    check('本地 eslint v8 不接管 flat config，回退内置并报 no-undef', codes.includes('no-undef') && !codes.includes('project-v8-used'), JSON.stringify(codes))
    const fixed = await fix({ root, path: 'a.js', content: 'var x = 1\n' }, env)
    check('本地 eslint v8 时 fix 走 fixable fallback', fixed.fixed === true && fixed.content.includes('const x = 1;') && !fixed.content.includes('var '), JSON.stringify(fixed))
  }

  console.log('3. ESLint 项目本地 v9 仍优先接管 flat config')
  {
    const root = join(temp, 'lint-v9')
    mkdirSync(join(root, 'node_modules', 'eslint'), { recursive: true })
    writeFileSync(join(root, 'eslint.config.mjs'), 'export default []\n')
    writeFileSync(join(root, 'node_modules', 'eslint', 'package.json'), '{"name":"eslint","version":"9.0.0","main":"index.cjs"}\n')
    writeFileSync(join(root, 'node_modules', 'eslint', 'index.cjs'), [
      'class ESLint {',
      '  constructor(options = {}) { this.cwd = options.cwd }',
      '  async lintText(text, options = {}) {',
      "    return [{ filePath: options.filePath, messages: [{ ruleId: 'project-v9-used', severity: 2, message: 'project rule', line: 1, column: 1 }] }]",
      '  }',
      '}',
      'module.exports = { ESLint }',
      '',
    ].join('\n'))
    const source = 'const x = unknownGlobalName\n'
    const result = await diagnose({ root, path: 'a.js', content: source }, env)
    const codes = result.diagnostics.map((item) => item.code)
    check('本地 eslint v9 接管项目 flat config', codes.includes('project-v9-used') && !codes.includes('no-undef'), JSON.stringify(codes))
  }

  console.log('4. tsDefinition realpath 围栏与根内正常跳转')
  {
    const realProj = join(temp, 'tsdef-real')
    const rootLink = join(temp, 'tsdef-root-link')
    mkdirSync(join(realProj, 'src'), { recursive: true })
    writeDisk(realProj, 'src/defs.js', 'export function insideHelper() { return 1 }\n')
    writeDisk(realProj, 'src/use.js', [
      "import { insideHelper } from './defs.js'",
      'const value = insideHelper()',
      "const n = parseInt('1')",
      '',
    ].join('\n'))
    let hasRootLink = false
    try {
      symlinkSync(realProj, rootLink, 'dir')
      hasRootLink = true
    } catch {
      hasRootLink = false
    }
    const root = hasRootLink ? rootLink : realProj
    const internal = await tsDefinition({ root, path: 'src/use.js', line: 2, column: 15, word: 'insideHelper' }, env)
    check('根内正常跳转到定义', internal.matches.some((item) => item.path === 'src/defs.js' && item.line === 1 && item.external !== true), JSON.stringify(internal.matches))
    if (hasRootLink) {
      check('root 为根内软链时仍按 realpath 正常跳转', internal.matches.some((item) => item.path === 'src/defs.js'), JSON.stringify(internal.matches))
    } else {
      skip('root 为根内软链时仍按 realpath 正常跳转', 'symlink unavailable')
    }
    const builtin = await tsDefinition({ root, path: 'src/use.js', line: 3, column: 11, word: 'parseInt' }, env)
    check('TypeScript 内置 lib 定义仍可返回', builtin.matches.some((item) => item.external === true && String(item.absolutePath || '').includes('lib.')), JSON.stringify(builtin.matches))

    const outside = join(temp, 'tsdef-outside')
    writeDisk(outside, 'secret.js', 'export function leakedSecret() { return 42 }\n')
    writeDisk(outside, 'nested/other.js', 'export function leakedNested() { return 43 }\n')
    const proj = join(temp, 'tsdef-proj')
    writeDisk(proj, 'src/main-file-link.js', [
      "import { leakedSecret } from './file-link.js'",
      'const a = leakedSecret()',
      '',
    ].join('\n'))
    writeDisk(proj, 'src/main-dir-link.js', [
      "import { leakedNested } from './dir-link/nested/other.js'",
      'const b = leakedNested()',
      '',
    ].join('\n'))
    let hasLinks = false
    try {
      symlinkSync(join(outside, 'secret.js'), join(proj, 'src', 'file-link.js'), 'file')
      symlinkSync(outside, join(proj, 'src', 'dir-link'), 'dir')
      hasLinks = true
    } catch {
      hasLinks = false
    }
    if (hasLinks) {
      const viaFileLink = await tsDefinition({ root: proj, path: 'src/main-file-link.js', line: 2, column: 11, word: 'leakedSecret' }, env)
      const filePaths = viaFileLink.matches.map((item) => item.path)
      check('根内文件软链指向根外时定义解析被拒绝', filePaths.every((name) => name === 'src/main-file-link.js'), JSON.stringify(viaFileLink.matches))
      const viaDirLink = await tsDefinition({ root: proj, path: 'src/main-dir-link.js', line: 2, column: 11, word: 'leakedNested' }, env)
      const dirPaths = viaDirLink.matches.map((item) => item.path)
      check('根内目录软链指向根外时定义解析被拒绝', dirPaths.every((name) => name === 'src/main-dir-link.js'), JSON.stringify(viaDirLink.matches))
      const direct = await caught(tsDefinition({ root: proj, path: 'src/file-link.js', line: 1, column: 17, word: 'leakedSecret' }, env))
      check('当前文件为根外软链时返回 path-outside', direct !== null && direct.code === 'path-outside' && direct.status === 403, JSON.stringify({ code: direct?.code, status: direct?.status }))
    } else {
      skip('根外软链定义围栏', 'symlink unavailable')
    }
  }

  console.log('5. code.definition 候选目录按路径段排除')
  {
    const layout = (root) => {
      writeDisk(root, 'src/keep.js', 'export function targetFn() { return 1 }\n')
      writeDisk(root, 'legal/vendor', 'export function targetFn() { return 2 }\n')
      writeDisk(root, 'legal/dist', 'export function targetFn() { return 3 }\n')
      writeDisk(root, 'node_modules/pkg/mod.js', 'export function targetFn() { return 4 }\n')
      writeDisk(root, 'src/dist/bundle.js', 'export function targetFn() { return 5 }\n')
      writeDisk(root, 'vendor/lib.js', 'export function targetFn() { return 6 }\n')
      writeDisk(root, 'packages/app/node_modules/deep/x.js', 'export function targetFn() { return 7 }\n')
      writeDisk(root, 'packages/app/dist/out.js', 'export function targetFn() { return 8 }\n')
      writeDisk(root, 'packages/app/vendor/v.js', 'export function targetFn() { return 9 }\n')
    }
    const verify = (label, found) => {
      const names = found.matches.map((item) => item.path)
      const expectedPresent = ['src/keep.js', 'legal/vendor', 'legal/dist']
      const forbidden = [
        'node_modules/pkg/mod.js', 'src/dist/bundle.js', 'vendor/lib.js',
        'packages/app/node_modules/deep/x.js', 'packages/app/dist/out.js', 'packages/app/vendor/v.js',
      ]
      check(`${label}：合法文件名保留，嵌套排除目录不返回`,
        expectedPresent.every((name) => names.includes(name)) && forbidden.every((name) => !names.includes(name)),
        JSON.stringify(names))
    }
    const bfsRoot = join(temp, 'candidates-bfs')
    mkdirSync(bfsRoot, { recursive: true })
    layout(bfsRoot)
    const bfs = await definition({ root: bfsRoot, path: 'src/keep.js', line: 1, column: 17, word: 'targetFn' }, env)
    verify('目录遍历', bfs)

    const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0
    if (gitAvailable) {
      const gitRoot = join(temp, 'candidates-git')
      mkdirSync(gitRoot, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: gitRoot, stdio: 'ignore' })
      layout(gitRoot)
      writeDisk(gitRoot, 'src/ignored.js', 'export function targetFn() { return 10 }\n')
      writeDisk(gitRoot, '.gitignore', 'src/ignored.js\n')
      const found = await definition({ root: gitRoot, path: 'src/keep.js', line: 1, column: 17, word: 'targetFn' }, env)
      verify('git ls-files', found)
      check('git 分支仍尊重 .gitignore', !found.matches.some((item) => item.path === 'src/ignored.js'), JSON.stringify(found.matches.map((item) => item.path)))
    } else {
      skip('git ls-files 候选排除', 'git not available')
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed${skipped > 0 ? `, ${skipped} skipped` : ''}`)
if (failed > 0) process.exitCode = 1
