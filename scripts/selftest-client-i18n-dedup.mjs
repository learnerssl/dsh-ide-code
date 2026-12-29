#!/usr/bin/env node
/**
 * 客户端 i18n / CSS 去重自测（无浏览器）：
 * - DICT_ZH 与 DICT_EN 的 key 集合必须完全对称；
 * - 本轮新增 key 的 EN 值必须纯英文（不含中文）；
 * - 注入 CSS 中不得出现整条重复规则（selector + declarations 完全相同）。
 * 用法：node scripts/selftest-client-i18n-dedup.mjs
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(join(root, 'src', 'client', '05-i18n.js'), 'utf8')
const coreCode = readFileSync(join(root, 'src', 'client', '00-core.js'), 'utf8')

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

/* ── DICT 抽取（05-i18n.js） ──────────────────────────────────────────── */
function dictBody(marker, endMarker) {
  const start = code.indexOf(marker)
  if (start < 0) throw new Error(`未找到 ${marker}`)
  const from = start + marker.length
  const end = code.indexOf(endMarker, from)
  if (end < 0) throw new Error(`未找到 ${endMarker}`)
  return code.slice(from, end)
}

const zhBody = dictBody('const DICT_ZH = {', '\nconst DICT_EN = {')
const enBody = dictBody('const DICT_EN = {', '\nG.translate = function translate')

const keyPattern = /^[ \t]*'([^']+)'[ \t]*:/gm
const zhKeys = [...zhBody.matchAll(keyPattern)].map((match) => match[1])
const enKeys = [...enBody.matchAll(keyPattern)].map((match) => match[1])
const zhSet = new Set(zhKeys)
const enSet = new Set(enKeys)

check(`DICT key 数量对称（ZH=${zhKeys.length}, EN=${enKeys.length}）`,
  zhKeys.length === enKeys.length && zhKeys.length > 0,
  `ZH=${zhKeys.length} EN=${enKeys.length}`)
const onlyZh = zhKeys.filter((key) => !enSet.has(key))
const onlyEn = enKeys.filter((key) => !zhSet.has(key))
check('DICT_ZH / DICT_EN key 集合完全对称', onlyZh.length === 0 && onlyEn.length === 0,
  `仅 ZH: ${onlyZh.join(',') || '无'}；仅 EN: ${onlyEn.join(',') || '无'}`)
check('DICT 内无重复 key', zhKeys.length === zhSet.size && enKeys.length === enSet.size)

/* ── 新增 EN 值无中文 ──────────────────────────────────────────────────── */
const newKeys = [
  'session.relative.justNow', 'session.relative.minutes', 'session.relative.hours', 'session.relative.days',
  'error.renderFailed', 'session.uiNoNewSession', 'session.uiNoSwitchSession', 'diff.unsavedFirst',
  'diff.tabTitle.staged', 'diff.tabTitle.worktree', 'diff.tabTitle.ai', 'app.buildTagTitle',
  'branch.createTrackingTitle', 'session.pickWorkspaceTitle', 'files.moving', 'files.moved',
  'files.movedWithFailures', 'files.moveFailed', 'files.tooLarge', 'files.batchTooLarge',
  'files.writing', 'files.pasteFailed', 'files.f2Multi', 'git.changeTitle',
  'ref.noWorkspace', 'ref.workspaceSwitched', 'ref.readFailed', 'ref.matchFailed',
  'ref.insertedFiles', 'ref.insertFailed', 'ref.notInWorkspace', 'common.listSep',
  'emmet.unsupported', 'emmet.unknownLanguage', 'emmet.selectFirst',
  'ai.commitScope', 'ai.commitMessagePrompt', 'ai.reviewStagedPrompt', 'ai.conflictPrompt',
  'ref.fileInserted', 'ref.codeInserted',
  'ctx.selectionTruncated', 'ctx.problemsMore', 'ctx.terminalHeading', 'ctx.terminalTruncated',
  'ctx.taskOutputHeading', 'ctx.taskOutputTruncated', 'ctx.taskTitleCommand', 'ctx.taskTitleLabel',
  'ctx.taskStateQueued', 'ctx.taskStateRunning', 'ctx.taskExitCode', 'ctx.taskStateNoCode',
  'shortcuts.scope.commitInput', 'shortcuts.scope.clearTerminal', 'shortcuts.scope.toggleTerminal',
  'dock.quickDisabled.noComposer', 'dock.quickDisabled.mismatch', 'dock.quickDisabled.noFile',
  'ssh.notAvailable',
  'api.code.path-outside', 'api.code.path-invalid', 'api.code.path-readonly', 'api.code.not-found',
  'api.code.exists', 'api.code.too-large', 'api.code.read-failed', 'api.code.git-failed',
  'api.code.terminal-unavailable', 'api.code.upload-failed', 'api.code.worktree-dirty',
  'api.code.branch-exists', 'api.code.bad-range', 'api.code.hunk-stale',
  'api.code.unsupported-language', 'api.code.lsp-failed', 'api.code.forbidden',
  'api.code.turn-conflict', 'api.code.turn-overlap', 'api.code.turn-active',
  'api.code.external-not-allowed', 'api.code.format-failed',
  'api.code.lsp-install-failed', 'api.code.missing-argument', 'api.code.invalid-argument',
]
const enValues = new Map(
  [...enBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((match) => [match[1], match[2]]),
)
const chinese = /[\u4e00-\u9fff]/
const dirty = newKeys.filter((key) => !enValues.has(key) || chinese.test(enValues.get(key)))
check(`新增 ${newKeys.length} 个 key 的 EN 值均为纯英文`, dirty.length === 0, dirty.join(','))

/* ── Host 错误码翻译（G.apiErrorMessage） ─────────────────────────────── */
const helperStart = code.indexOf('G.apiErrorMessage = function apiErrorMessage')
if (helperStart < 0) throw new Error('未找到 G.apiErrorMessage')
const helperEnd = code.indexOf('\n}', helperStart)
const helperSrc = code.slice(helperStart, helperEnd + 2)
const makeHelper = new Function('G', 'DICT_ZH', `${helperSrc}\nreturn G.apiErrorMessage`)
const zhValues = new Map(
  [...zhBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((match) => [match[1], match[2]]),
)
const zhLookup = Object.fromEntries(zhValues)
const interpolate = (text, params) => (params === undefined || params === null
  ? text
  : text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)))
const translate = makeHelper(
  { t: (key, params) => interpolate(key in zhLookup ? zhLookup[key] : key, params), ideUsesChineseUi: () => false },
  zhLookup,
)
const translateZh = makeHelper(
  { t: (key) => (key in zhLookup ? zhLookup[key] : key), ideUsesChineseUi: () => true },
  zhLookup,
)
const apiCodes = zhKeys.filter((key) => key.startsWith('api.code.'))
check(`Host 错误码翻译覆盖 ${apiCodes.length} 个码`, apiCodes.length >= 20, apiCodes.length)
check('非中文界面：已知码换成翻译文案',
  translate('path-outside', '路径 /a 不在工作区 /b 内') === zhLookup['api.code.path-outside'])
check('中文界面：已知码保留 Host 原文（含路径细节）',
  translateZh('path-outside', '路径 /a 不在工作区 /b 内') === '路径 /a 不在工作区 /b 内')
check('未知码走通用文案并带 code，不回落到 Host 中文', translate('some-new-code', 'Some host message') === '操作失败（some-new-code）')
check('无码回落到 Host 原文', translate(undefined, 'Fallback') === 'Fallback')
check('无码且无原文不报错', translate('', null) === '')
check('参数化错误码按 params 渲染', translate('missing-argument', '缺少必要参数：path', { field: 'path' }) === '缺少必要参数：path')
check('params 缺失时模板原样保留占位', translate('invalid-argument', '参数无效：path', undefined) === '参数无效：{field}')
check('语言判定单一来源：G.ideUsesChineseUi 定义在 05-i18n，20-editor 只委托',
  code.includes('G.ideUsesChineseUi = function ideUsesChineseUi') &&
  readFileSync(join(root, 'src', 'client', '20-editor.js'), 'utf8').includes('return G.ideUsesChineseUi()'))
check('G.api 用翻译并保留原文作 detail、params 透传',
  coreCode.includes('G.apiErrorMessage(code, fallback, params)') && coreCode.includes('error.detail = payload?.error?.message') &&
  coreCode.includes('error.params = params'))

/* ── CSS 无整条重复规则 ────────────────────────────────────────────────── */
const cssMarker = '/* IDE 模式下：官方 MenuSurface/Menu 弹层'
const cssStart = coreCode.indexOf(cssMarker)
const cssEnd = coreCode.indexOf('.ide-backdrop-scrim', cssStart)
if (cssStart < 0 || cssEnd < 0) throw new Error('未找到注入 CSS 区间')
const cssRegion = coreCode.slice(cssStart, cssEnd).replace(/\/\*[\s\S]*?\*\//g, '')
const norm = (text) => text.replace(/\s+/g, ' ').trim()
const rules = [...cssRegion.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((match) => `${norm(match[1])} { ${norm(match[2])} }`)
const counts = new Map()
for (const rule of rules) counts.set(rule, (counts.get(rule) ?? 0) + 1)
const duplicated = [...counts.entries()].filter(([, count]) => count > 1)
check(`注入 CSS 共 ${rules.length} 条规则，无整条重复`, duplicated.length === 0,
  duplicated.map(([rule, count]) => `${count}× ${rule}`).join(' | '))

/* ── r6 深度审计：残留硬编码中文收敛（en locale 下会显示中文） ────────── */
const readClient = (name) => readFileSync(join(root, 'src', 'client', name), 'utf8')
const dragSrc = readClient('58b-drag-ref.js')
const workbenchSrc = readClient('62-workbench.js')
const editorSrc = readClient('20-editor.js')
/* 每项 = [文件源码, 不应再出现的中文短语, 应出现的 G.t key] */
const staleHardcoded = [
  [dragSrc, '松手位置不在输入框内', 'ref.dropOutsideInput'],
  [dragSrc, '插入失败：', 'ref.insertFailedReason'],
  [dragSrc, '代码引用来自其他工作区，已按普通文本粘贴', 'ref.crossWorkspacePasted'],
  [dragSrc, '代码引用来自其他工作区，无法在当前工作区打开', 'ref.crossWorkspaceCannotOpen'],
  [workbenchSrc, '运行 Python 测试', 'tasks.pythonTest'],
  [workbenchSrc, '运行全部 Go 包测试', 'tasks.goTest'],
  [workbenchSrc, '运行 Rust 测试', 'tasks.rustTest'],
  [editorSrc, "'新名字'", 'problems.renamePlaceholder'],
  [readClient('58-insert-ref.js'), '选区已截断：', 'ctx.selectionTruncated'],
  [readClient('58-insert-ref.js'), '终端选区：', 'ctx.terminalHeading'],
  [readClient('58-insert-ref.js'), '最近一次任务输出', 'ctx.taskOutputHeading'],
  [readClient('58-insert-ref.js'), '请根据当前已暂存改动生成', 'ai.commitMessagePrompt'],
  [readClient('58-insert-ref.js'), '请帮我解决以下 Git 合并冲突', 'ai.conflictPrompt'],
  [readClient('58b-drag-ref.js'), '已插入引用：', 'ref.fileInserted'],
  [readClient('58b-drag-ref.js'), '已插入代码引用：', 'ref.codeInserted'],
]
for (const [src, phrase, key] of staleHardcoded) {
  check(`硬编码中文已收敛：${phrase} → ${key}`,
    !src.includes(phrase) && src.includes(`G.t('${key}'`),
    `phrase=${src.includes(phrase)} key=${src.includes(`G.t('${key}'`)}`)
}
/* 新增 key 必须进 DICT 且 EN 纯英文 */
const r6Keys = [...new Set(staleHardcoded.map(([, , key]) => key))]
const r6Dirty = r6Keys.filter((key) => !zhSet.has(key) || !enSet.has(key) || chinese.test(enValues.get(key) ?? ''))
check(`r6 新增 ${r6Keys.length} 个 key 均入 DICT 且 EN 纯英文`, r6Dirty.length === 0, r6Dirty.join(','))

/* ── 静态 t() 键必须都在两部字典中（缺键会直接显示原始键名） ───────────── */
const clientFiles = readdirSync(join(root, 'src', 'client')).filter((name) => name.endsWith('.js'))
const missingKeys = new Map()
for (const name of clientFiles) {
  const src = readClient(name)
  for (const match of src.matchAll(/(?<![A-Za-z0-9_.$])(?:G\.)?t\('([^']+)'/g)) {
    const key = match[1]
    if (!zhSet.has(key) || !enSet.has(key)) {
      if (!missingKeys.has(key)) missingKeys.set(key, [])
      missingKeys.get(key).push(name)
    }
  }
}
check('静态 t() 键均存在于 DICT_ZH / DICT_EN', missingKeys.size === 0,
  [...missingKeys.entries()].map(([key, files]) => `${key} (${files.join(',')})`).join(' | '))

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
