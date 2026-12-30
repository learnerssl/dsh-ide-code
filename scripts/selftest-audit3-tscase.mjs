#!/usr/bin/env node
/**
 * audit3 TS 大小写：Windows 大小写不敏感下 host/embedded.js 与 host/lint.js 的 canonical 口径。
 * 用法：node scripts/selftest-audit3-tscase.mjs
 *
 * 手法：从两个真实源文件抽取函数文本，注入 TypeScript API 桩和假磁盘内容，
 * 在「大小写不敏感」与「大小写敏感」两种宿主契约下检查同一入口的行为。
 * 不依赖运行机真实文件系统的大小写敏感性，也不需要 npm test/build。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute as pathIsAbsolute, relative as pathRelative, resolve as pathResolve, sep as pathSep } from 'node:path'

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

const embeddedSource = readFileSync(new URL('../host/embedded.js', import.meta.url), 'utf8')
const lintSource = readFileSync(new URL('../host/lint.js', import.meta.url), 'utf8')
const pathsSource = readFileSync(new URL('../host/paths.js', import.meta.url), 'utf8')

function extractFunction(source, marker) {
  const start = source.indexOf(marker)
  if (start < 0) throw new Error(`missing source: ${marker}`)
  let depth = 0
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}' && --depth === 0) return source.slice(start, i + 1)
  }
  throw new Error(`unterminated source: ${marker}`)
}

const BUFFER = 'BUFFER-FRESH'
const DISK_STALE = 'DISK-STALE'
const DISK_OTHER = 'DISK-OTHER'
const LOWER = '/proj/src/foo.ts'
const MIXED = '/proj/src/Foo.ts'
const OTHER = '/proj/src/bar.ts'

/* embedded.js 的虚拟 TS Host：桩替换 ts API，并捕获 createLanguageService(host) 的 host。 */
function embeddedHost(useCaseSensitiveFileNames) {
  const source = extractFunction(embeddedSource, 'function createTsEntry(')
  /* 边界判定已收敛到 host/paths.js（嵌入/诊断/资源/LSP/TS 定义共用） */
  const inside = extractFunction(pathsSource, 'function inside(')
  const disk = new Map([[LOWER, DISK_STALE], [OTHER, DISK_OTHER]])
  const read = (file) => disk.get(pathResolve(file)) ?? disk.get(pathResolve(file).toLowerCase())
  const ts = {
    sys: {
      useCaseSensitiveFileNames,
      readFile: read,
      fileExists: (file) => read(file) !== undefined,
      readDirectory: () => ['OUTSIDE_SECRET'],
      directoryExists: () => true,
      getDirectories: () => ['OUTSIDE_SECRET'],
    },
    ScriptSnapshot: { fromString: (text) => ({ text }) },
    createLanguageService: (host) => ({ host }),
    getDefaultLibFilePath: () => 'lib.d.ts',
  }
  const insideFn = new Function('relative', 'sep', 'isAbsolute', `${inside}\nreturn inside`)(
    pathRelative, pathSep, pathIsAbsolute,
  )
  const createTsEntry = new Function('ts', 'resolve', 'dirname', 'tsOptions', 'safeReal', 'inside', 'createHash',
    `${source}\nreturn createTsEntry`)(
    ts, pathResolve, dirname, () => ({}), (p) => p, insideFn, createHash,
  )
  return createTsEntry(LOWER, BUFFER, '/proj').languageService.host
}

/* lint.js 的 canonical 与 getCanonicalFileName：单独抽出来，用 TS 桩注入宿主契约。 */
function lintCanonical(useCaseSensitiveFileNames) {
  const canonicalSource = extractFunction(lintSource, 'function canonical(')
  const matches = [...lintSource.matchAll(/getCanonicalFileName:\s*([^\n]+)/g)]
  if (matches.length !== 1) throw new Error(`expected exactly 1 getCanonicalFileName, got ${matches.length}`)
  const expression = matches[0][1].trim().replace(/,$/, '')
  const canonical = new Function('resolve', `${canonicalSource}\nreturn canonical`)(pathResolve)
  const ts = { sys: { useCaseSensitiveFileNames } }
  return new Function('ts', 'canonical', `return (${expression})`)(ts, canonical)
}

console.log('1. embedded.js 虚拟 TS Host（大小写不敏感）')
{
  const host = embeddedHost(false)
  check('getCanonicalFileName 折叠大小写后指向同一个 key',
    host.getCanonicalFileName(MIXED) === host.getCanonicalFileName(LOWER),
    JSON.stringify({ mixed: host.getCanonicalFileName(MIXED), lower: host.getCanonicalFileName(LOWER) }))
  check('getScriptVersion 用不同大小写引用同一缓冲返回同一版本',
    host.getScriptVersion(MIXED) === host.getScriptVersion(LOWER) && host.getScriptVersion(MIXED) === '1',
    JSON.stringify({ mixed: host.getScriptVersion(MIXED), lower: host.getScriptVersion(LOWER) }))
  check('getScriptSnapshot 大小写不一致时仍取未保存缓冲而非磁盘旧内容',
    host.getScriptSnapshot(MIXED)?.text === BUFFER,
    JSON.stringify({ got: host.getScriptSnapshot(MIXED)?.text, expect: BUFFER }))
  check('readFile 大小写不一致时仍读未保存缓冲',
    host.readFile(MIXED) === BUFFER,
    JSON.stringify({ got: host.readFile(MIXED), expect: BUFFER }))
  check('fileExists 大小写不一致时命中虚拟文件', host.fileExists(MIXED) === true)
  check('其它文件仍走磁盘',
    host.getScriptSnapshot(OTHER)?.text === DISK_OTHER && host.readFile(OTHER) === DISK_OTHER,
    JSON.stringify({ snapshot: host.getScriptSnapshot(OTHER)?.text, read: host.readFile(OTHER) }))
  check('目录枚举 API 拒绝 root 外路径',
    host.directoryExists('/outside') === false &&
    host.readDirectory('/outside').length === 0 &&
    host.getDirectories('/outside').length === 0)
}

console.log('2. embedded.js 虚拟 TS Host（大小写敏感：不得过度折叠）')
{
  const host = embeddedHost(true)
  check('getCanonicalFileName 保留原大小写', host.getCanonicalFileName(MIXED) === MIXED,
    JSON.stringify(host.getCanonicalFileName(MIXED)))
  /* 桩的 read 在大小写敏感模式下仍回退小写键，MIXED 读到 DISK_STALE */
  check('不同大小写视为不同文件，非虚拟文件按磁盘内容算版本',
    host.getScriptVersion(MIXED) === createHash('sha1').update(DISK_STALE).digest('hex') && host.getScriptVersion(LOWER) === '1',
    JSON.stringify({ mixed: host.getScriptVersion(MIXED), lower: host.getScriptVersion(LOWER) }))
}

console.log('3. lint.js getCanonicalFileName（大小写不敏感）')
{
  const gcf = lintCanonical(false)
  check('getCanonicalFileName 折叠大小写，import ./Foo 与 foo.ts 归一到同一 key',
    gcf(MIXED) === gcf(LOWER) && gcf(LOWER) === LOWER,
    JSON.stringify({ mixed: gcf(MIXED), lower: gcf(LOWER) }))
}

console.log('4. lint.js getCanonicalFileName（大小写敏感：不得过度折叠）')
{
  const gcf = lintCanonical(true)
  check('getCanonicalFileName 保留原大小写', gcf(MIXED) === MIXED && gcf(LOWER) === LOWER,
    JSON.stringify({ mixed: gcf(MIXED), lower: gcf(LOWER) }))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
