#!/usr/bin/env node
/**
 * 客户端 i18n / CSS 去重自测（无浏览器）：
 * - DICT_ZH 与 DICT_EN 的 key 集合必须完全对称；
 * - 本轮新增 key 的 EN 值必须纯英文（不含中文）；
 * - 注入 CSS 中不得出现整条重复规则（selector + declarations 完全相同）。
 * 用法：node scripts/selftest-client-i18n-dedup.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const code = readFileSync(join(root, 'src', 'client', '00-core.js'), 'utf8')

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

/* ── DICT 抽取 ─────────────────────────────────────────────────────────── */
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
]
const enValues = new Map(
  [...enBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((match) => [match[1], match[2]]),
)
const chinese = /[\u4e00-\u9fff]/
const dirty = newKeys.filter((key) => !enValues.has(key) || chinese.test(enValues.get(key)))
check(`新增 ${newKeys.length} 个 key 的 EN 值均为纯英文`, dirty.length === 0, dirty.join(','))

/* ── CSS 无整条重复规则 ────────────────────────────────────────────────── */
const cssMarker = '/* IDE 模式下：官方 MenuSurface/Menu 弹层'
const cssStart = code.indexOf(cssMarker)
const cssEnd = code.indexOf('.ide-backdrop-scrim', cssStart)
if (cssStart < 0 || cssEnd < 0) throw new Error('未找到注入 CSS 区间')
const cssRegion = code.slice(cssStart, cssEnd).replace(/\/\*[\s\S]*?\*\//g, '')
const norm = (text) => text.replace(/\s+/g, ' ').trim()
const rules = [...cssRegion.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((match) => `${norm(match[1])} { ${norm(match[2])} }`)
const counts = new Map()
for (const rule of rules) counts.set(rule, (counts.get(rule) ?? 0) + 1)
const duplicated = [...counts.entries()].filter(([, count]) => count > 1)
check(`注入 CSS 共 ${rules.length} 条规则，无整条重复`, duplicated.length === 0,
  duplicated.map(([rule, count]) => `${count}× ${rule}`).join(' | '))

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
