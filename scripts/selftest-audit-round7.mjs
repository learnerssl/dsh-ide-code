#!/usr/bin/env node
/** 第七轮审计修复回归：祖先 ESLint 配置入签名、终端路径边界、目录级用户改动覆盖、保存失败回滚登记、
    lint 修复软链围栏、Monaco 主题槽位复用、批量替换只保存本次范围、多引用逐个插入。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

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

function matchingBrace(src, open) {
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 1; continue }
    if (c === "'" || c === '"' || c === '`') {
      const q = c
      i += 1
      while (i < src.length) { if (src[i] === '\\') { i += 2; continue } if (src[i] === q) break; i += 1 }
      continue
    }
    if (c === '{') depth += 1
    else if (c === '}' && --depth === 0) return i
  }
  throw new Error('unbalanced brace')
}

/* 按标记切片而不是大括号匹配：源里大量正则字面量带 `{`，会骗过朴素括号计数。 */
function sliceBetween(src, from, until) {
  const start = src.indexOf(from)
  const end = src.indexOf(until, start + from.length)
  if (start < 0 || end < 0) throw new Error(`missing slice ${from}`)
  return src.slice(start, end)
}

const temp = mkdtempSync(join(tmpdir(), 'idecode-round7-'))
try {
  /* ── 1. 祖先目录的 ESLint 配置参与签名：monorepo 里改父级规则必须让诊断缓存失效 ── */
  console.log('configSignature ancestor configs')
  const lint = read('host/lint.js')
  const constantsStart = lint.indexOf('const FLAT_CONFIG_FILES')
  const constants = lint.slice(constantsStart, lint.indexOf('\n\n', constantsStart))
  const pieces = sliceBetween(lint, 'function configSpecifiers', 'function hasLegacyRegexConfig')
  const parentDir = join(temp, 'packages')
  const childRoot = join(parentDir, 'app')
  mkdirSync(childRoot, { recursive: true })
  writeFileSync(join(parentDir, 'eslint.config.js'), 'export default [{ rules: { semi: "off" } }]\n')
  const moduleSource = `import { existsSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
/* host/paths.js 的 inside：切片后的 configSignature 用它与 homedir 判断个人配置 */
function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}
${constants}
${pieces}
export { configSignature }`
  const mod = await import('data:text/javascript,' + encodeURIComponent(moduleSource))
  const first = mod.configSignature(childRoot)
  check('祖先配置出现在签名里', typeof first === 'string' && first.includes('eslint.config.js'), String(first).slice(0, 120))
  writeFileSync(join(parentDir, 'eslint.config.js'), 'export default [{ rules: { semi: "error" } }]\n')
  const second = mod.configSignature(childRoot)
  check('父级配置改动后签名变化', typeof first === 'string' && typeof second === 'string' && first !== second)
  check('TS 扁平配置在查找名单内', /'eslint\.config\.ts'/.test(constants) && /'\.mts'/.test(constants), constants)

  /* ── 1b. 实例选择必须也用祖先扁平配置：monorepo 子包不能掉进 ESLint 8 回退规则 ── */
  console.log('findFlatConfig ancestor wiring')
  const flatHelper = lint.match(/function findFlatConfig\(root\) \{[\s\S]*?\n\}/)
  check('findFlatConfig 存在', flatHelper !== null)
  const flatMod = await import('data:text/javascript,' + encodeURIComponent(
    'import { existsSync } from "node:fs"\nimport { dirname, resolve } from "node:path"\nimport { homedir } from "node:os"\n'
    + constants + '\n' + flatHelper[0] + '\nexport { findFlatConfig }'))
  const found = flatMod.findFlatConfig(childRoot)
  check('祖先扁平配置被实例选择看见', typeof found === 'string' && found.endsWith('packages/eslint.config.js'), String(found))
  rmSync(join(parentDir, 'eslint.config.js'))
  check('没有扁平配置时返回 undefined', flatMod.findFlatConfig(childRoot) === undefined)
  check('诊断与修复两条路径都按文件目录走 findFlatConfig', /const flatConfig = findFlatConfig\(from\)/.test(lint)
    && lint.split('const flatConfig = findFlatConfig(from)').length === 3
    && lint.includes('new ProjectESLint({ cwd: configDir,'))

  /* ── 1c. docker 超时即使 close 不来也必须结算，否则 PHP 诊断 await 永久挂住 ── */
  console.log('runDocker timeout settles')
  const dockerSrc = sliceBetween(lint, 'async function runDocker', 'async function containerRunning')
  const dockerMod = await import('data:text/javascript,' + encodeURIComponent(
    'import { EventEmitter } from "node:events"\n'
    + 'const spawnExternal = () => { const child = new EventEmitter(); child.stdout = new EventEmitter(); child.kill = () => {}; return child }\n'
    + 'const dockerBin = () => "docker"\n'
    + 'const killProcessTree = (child) => { child.kill("SIGKILL") }\n' + dockerSrc + 'export { runDocker }'))
  const settled = await dockerMod.runDocker(['ps'], 30)
  check('超时回调结算为空串', settled === '')

  /* ── 1d. ESLint 实例缓存有上限，长会话不随项目数无界增长 ── */
  console.log('eslint instance cache bound')
  const cacheHelper = lint.match(/const ESLINT_INSTANCE_LIMIT = [^\n]+\n[\s\S]*?function rememberEslintInstance[\s\S]*?\n\}/)[0]
  const cacheMod = await import('data:text/javascript,' + encodeURIComponent(cacheHelper + '\nexport { ESLINT_INSTANCE_LIMIT, rememberEslintInstance }'))
  const cache = new Map()
  for (let i = 0; i < 25; i += 1) cacheMod.rememberEslintInstance(cache, `root-${i}`, { i })
  check('实例缓存不超过上限且保留最新键',
    cache.size === cacheMod.ESLINT_INSTANCE_LIMIT && cache.has('root-24') && !cache.has('root-0'),
    JSON.stringify({ size: cache.size, limit: cacheMod.ESLINT_INSTANCE_LIMIT }))

  /* ── 2. 终端路径必须是完整路径匹配：/var/tmp/a.txt 不算打印过 /tmp/a.txt ── */
  console.log('terminal path boundary')
  const terminal = read('host/terminal.js')
  const mentions = sliceBetween(terminal, 'function outputMentionsPath', 'export function issueExternalTicket')
  const mentionsMod = await import('data:text/javascript,' + encodeURIComponent(`${mentions}\nexport { outputMentionsPath }`))
  check('绝对路径前缀不同不算命中', mentionsMod.outputMentionsPath('see /var/tmp/a.txt', '/tmp/a.txt') === false)
  check('带行号后缀仍算命中', mentionsMod.outputMentionsPath('/tmp/a.txt:12:3', '/tmp/a.txt') === true)
  check('作为独立参数出现算命中', mentionsMod.outputMentionsPath('open("/tmp/a.txt")', '/tmp/a.txt') === true)

  /* ── 3. 目录级用户改动覆盖其下文件：撤销不能复活用户删掉的文件 ── */
  console.log('manifestPathCovers')
  const turns = read('host/turns.js')
  const covers = sliceBetween(turns, 'function toManifestPath', 'export async function noteUserWrite')
  const coversMod = await import('data:text/javascript,' + encodeURIComponent(`${covers}\nexport { manifestPathCovers, toManifestPath }`))
  check('目录登记覆盖目录内文件', coversMod.manifestPathCovers(['pack'], 'pack/a.php') === true)
  check('目录登记覆盖 ./ 前缀与反斜杠形态', coversMod.manifestPathCovers(['./pack'], 'pack/deep/b.js') === true)
  check('同前缀但非子路径不算覆盖', coversMod.manifestPathCovers(['pack'], 'pack2/a.php') === false)
  check('精确同名仍算覆盖', coversMod.manifestPathCovers(['a.txt'], 'a.txt') === true)

  /* ── 4. lint 自动修复同样有软链围栏，保存失败回滚用户改动登记 ── */
  console.log('host fences and rollback')
  check(
    'lint fix 有真实路径围栏',
    /realAbsolute !== undefined && !inside\(realRoot, realAbsolute\)/.test(lint) && lint.match(/const realRoot = await realpath/g).length >= 2,
  )
  const fsHost = read('host/fs.js')
  const writeStart = fsHost.indexOf("router.method('fs.write'")
  const writeBody = fsHost.slice(writeStart, fsHost.indexOf("\n  router.method(", writeStart + 20))
  check('fs.write 失败回滚 dropUserWrite', writeBody.includes('dropUserWrite') && writeBody.includes('catch'))
  check('turns 导出并注册 dropUserWrite', /export async function dropUserWrite/.test(turns) && /env\.turns = \{ noteUserWrite, dropUserWrite/.test(turns))

  /* ── 5. Monaco 主题按槽位复用，客户端替换只保存本次范围、多引用逐个插入 ── */
  console.log('client fixes')
  const editor = read('src/client/20-editor.js')
  check('主题名按槽位轮转', /IDE_SKIN_THEME_SLOTS = 4/.test(editor) && /% IDE_SKIN_THEME_SLOTS/.test(editor))
  const app = read('src/client/90-app.js')
  check('批量替换按 payload 范围保存', /beforeSearchReplace = useCallback\(async \(payload\)/.test(app) && /editorBuffersRef\.current\.has\(path\)/.test(app))
  check('弹窗打开期间暂停自动保存', /modal\.type === 'closeTab'\) \{/.test(app) && /\[tabs, modal, pipelinePrefs/.test(app))
  check('关闭标签撤掉计时器', /const pendingTimer = autoSaveTimersRef\.current\.get\(path\)/.test(app))
  const panels = read('src/client/50-panels.js')
  check('onBeforeReplace 收到 payload', panels.includes('props.onBeforeReplace?.(payload)'))
  check('切项目复位待确认撤销与 stash 弹窗', /setDiscardArmed\(false\)\n    setStashOpen\(false\)/.test(panels))
  check('stash 列表按 root/repo 守卫', panels.includes('rootRef.current !== target || repoRef.current !== targetRepo'))
  const helpers = read('src/client/89-app-helpers.js')
  check('弹窗关闭不在后台抢焦点', helpers.includes('typeof doc?.hasFocus !== \'function\' || doc.hasFocus()'))
  const graph = read('src/client/46-gitgraph.js')
  check('复制哈希提示计时器可清理', /copyTipTimerRef\.current !== null\) window\.clearTimeout/.test(graph) && /copyTipTimerRef\.current = window\.setTimeout/.test(graph))
  const insertRef = read('src/client/58-insert-ref.js')
  check('多引用逐个插入', /refs\.filter\(\(ref\) => G\.insertIntoComposer/.test(insertRef) && !/refs\.join\(' '\) \+ ' '\)/.test(insertRef))
} finally {
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
