/**
 * audit4 折叠区间回归自检（红-绿）。
 *
 * 从 host/assist.js 直接抽取 lineStartsOf/lineOfOffset/BRACKETS/bracketRanges/folding
 * 的真实源码，在 vm 桩里注入外部依赖后跑公共 seam folding()，不复制实现、不耦合内部细节。
 *
 * 断言：
 *   1) CSS `#main { ... }` 的开括号不能被 `#` 吞掉，必须产出跨行折叠区间；
 *   2) Python、GraphQL、MIPS 的 `x = 1 # {` 里的 `{` 属于行注释，必须被忽略（无跨行区间）。
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const src = readFileSync(join(root, 'host/assist.js'), 'utf8')
const segSrc = readFileSync(join(root, 'host/segments.js'), 'utf8')

function slice(srcText, from, to, label) {
  const a = srcText.indexOf(from)
  const b = to === null ? srcText.length : srcText.indexOf(to, a + from.length)
  if (a === -1 || b === -1 || b <= a) throw new Error(`[selftest-audit4-fold] 抽取失败: ${label}`)
  return srcText.slice(a, b)
}

const helpers = slice(src, 'function lineStartsOf(', 'function editOf(', '文本工具')
const markup = slice(segSrc, 'export const MARKUP_LANGUAGES', '\n', 'MARKUP_LANGUAGES').replace(/^export /, '')
const foldingSection = slice(src, 'const BRACKETS =', null, '折叠逻辑')
  .replace('export async function folding', 'async function folding')

const context = vm.createContext({
  isAbsolute, relative, resolve, sep,
  badRequest: (msg) => new Error(msg),
  segmentsOf: () => [],
})
vm.runInContext(`${helpers}\n${markup}\n${foldingSection}\nglobalThis.folding = folding;`, context)

const env = { projects: { ensure: (dir) => ({ root: dir }) } }
const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}\n`)
}

const css = '#main {\n  color:red;\n}'
const py = 'x = 1 # {\nprint(2)\n}'
const cssResult = await context.folding({ root: '/proj', path: 'a.css', content: css, language: 'css' }, env)
const pyResult = await context.folding({ root: '/proj', path: 'a.py', content: py, language: 'python' }, env)
const graphqlResult = await context.folding({ root: '/proj', path: 'a.graphql', content: py, language: 'graphql' }, env)
const mipsResult = await context.folding({ root: '/proj', path: 'a.s', content: py, language: 'mips' }, env)

check('CSS #id 开括号产生跨行 range',
  cssResult.ranges.some((r) => r.start < r.end),
  `ranges=${JSON.stringify(cssResult.ranges)}`)
check('Python # 行注释里的 { 被忽略',
  pyResult.ranges.length === 0,
  `ranges=${JSON.stringify(pyResult.ranges)}`)
check('GraphQL # 行注释里的 { 被忽略',
  graphqlResult.ranges.length === 0,
  `ranges=${JSON.stringify(graphqlResult.ranges)}`)
check('MIPS # 行注释里的 { 被忽略',
  mipsResult.ranges.length === 0,
  `ranges=${JSON.stringify(mipsResult.ranges)}`)

/* 正则字面量里的引号不能当字符串起点：`/["']/` 之后整篇括号都会被吞掉。 */
const jsRegex = 'const a = /["\']/;\nconst b = {\n  c: 1,\n}\n'
const jsRegexResult = await context.folding({ root: '/proj', path: 'a.js', content: jsRegex, language: 'javascript' }, env)
check('JS 正则里的引号不吞后续括号',
  jsRegexResult.ranges.some((r) => r.start === 2 && r.end === 4),
  `ranges=${JSON.stringify(jsRegexResult.ranges)}`)

/* 模板串里的 `{` 不配对：只应折真正的 if 块，模板串那段不能产出假区间。 */
const jsTemplate = 'const t = `a { b\nc`;\nif (x) {\n  y()\n}\n'
const jsTemplateResult = await context.folding({ root: '/proj', path: 'a.js', content: jsTemplate, language: 'javascript' }, env)
check('JS 模板串里的 { 不产生假折叠',
  jsTemplateResult.ranges.length === 1 && jsTemplateResult.ranges[0].start === 3 && jsTemplateResult.ranges[0].end === 5,
  `ranges=${JSON.stringify(jsTemplateResult.ranges)}`)

const passed = results.filter((r) => r.ok).length
process.stdout.write(`[selftest-audit4-fold] ${passed}/${results.length} 通过\n`)
if (passed !== results.length) process.exitCode = 1
