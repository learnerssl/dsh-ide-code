#!/usr/bin/env node
/**
 * 落地审计修复自测（纯 Node，无浏览器 / DOM）：
 * - 状态栏保存流水线图标有效且含自动保存开关；
 * - DICT_ZH / DICT_EN 对称且新增 key 齐备；
 * - 提交提示与全局快捷键一致；
 * - dotfile 语言映射与 host/fs.js 一致；
 * - savePipeline.auto 默认 false；
 * - macOS 路径不再折叠大小写；
 * - .ide-blame-inline CSS 唯一且属性齐备。
 * 用法：node scripts/selftest-landing-fixes.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')
const core = read('src/client/00-core.js')
const i18n = read('src/client/05-i18n.js')
const app = read('src/client/89-app-helpers.js') + read('src/client/90-app.js')
const icons = read('src/client/10-icons.js')
const insertRef = read('src/client/58-insert-ref.js')
const workbench = read('src/client/62-workbench.js')
const zhLocale = read('locale/zh.json')
const enLocale = read('locale/en.json')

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
function between(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker)
  if (start < 0) throw new Error(`未找到 ${startMarker}`)
  const from = start + startMarker.length
  const end = src.indexOf(endMarker, from)
  if (end < 0) throw new Error(`未找到 ${endMarker}`)
  return src.slice(from, end)
}

/* ── 状态栏保存流水线 ─────────────────────────────────────────────────── */
const iconKeys = new Set(
  [...between(icons, 'const ICON_PATHS = {', '\n}').matchAll(/^[ \t]+'?([\w-]+)'?:[ \t]+\[/gm)].map((m) => m[1]),
)
const statusStart = app.indexOf("title: t('editor.pipelineLabel')")
const status = app.slice(statusStart, app.indexOf('h(G.StatusCursor', statusStart))
check('ICON_PATHS 非空且包含 sparkles / check', iconKeys.size > 0 && iconKeys.has('sparkles') && iconKeys.has('check'))
check('状态栏流水线未使用不存在的 filter 图标', !/name:\s*'filter'/.test(status))
const statusIcon = /h\(G\.Icon,\s*\{\s*name:\s*'([^']+)'/.exec(status)
check('状态栏流水线图标是 ICON_PATHS 有效键', statusIcon !== null && iconKeys.has(statusIcon[1]), statusIcon?.[1])
check('状态栏含自动保存流水线开关', /t\('editor\.autoPipeline'\)/.test(status) && /auto:\s*pipelinePrefs\.auto !== true/.test(status))

/* ── DICT 对称与新增 key ──────────────────────────────────────────────── */
const zhBody = between(i18n, 'const DICT_ZH = {', '\nconst DICT_EN = {')
const enBody = between(i18n, 'const DICT_EN = {', '\nG.translate = function translate')
const keyPattern = /^[ \t]*'([^']+)'[ \t]*:/gm
const zhKeys = [...zhBody.matchAll(keyPattern)].map((m) => m[1])
const enKeys = [...enBody.matchAll(keyPattern)].map((m) => m[1])
const zhSet = new Set(zhKeys)
const enSet = new Set(enKeys)
check(`DICT key 对称（ZH=${zhKeys.length}, EN=${enKeys.length}）`,
  zhKeys.length === enKeys.length && zhKeys.length === zhSet.size && enKeys.length === enSet.size
  && zhKeys.every((k) => enSet.has(k)))
const zhValues = new Map([...zhBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1], m[2]]))
const enValues = new Map([...enBody.matchAll(/^[ \t]*'([^']+)'[ \t]*:[ \t]*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1], m[2]]))
const expectedDict = {
  'editor.autoPipeline': ['自动保存时整理/自检', 'Format & lint on autosave'],
  'git.blameShow': ['显示 Git Blame', 'Show Git Blame'],
  'git.blameHide': ['隐藏 Git Blame', 'Hide Git Blame'],
  'git.blameNone': ['此文件暂无 Git Blame 信息', 'No Git blame info for this file'],
  'git.blameError': ['Git Blame 失败：{error}', 'Git blame failed: {error}'],
}
for (const [key, [zh, en]] of Object.entries(expectedDict)) {
  check(`DICT ${key} 中英文一致`, zhValues.get(key) === zh && enValues.get(key) === en,
    `zh=${zhValues.get(key)} en=${enValues.get(key)}`)
}

/* ── 提交快捷键提示 ───────────────────────────────────────────────────── */
check('i18n 提交提示统一为 Shift 组合',
  i18n.includes("'git.commitPlaceholder': '提交信息（Ctrl+Shift+Enter 提交）'")
  && i18n.includes("'git.commitPlaceholderMac': '提交信息（⌘⇧↵ 提交）'")
  && i18n.includes("'git.commitPlaceholder': 'Commit message (Ctrl+Shift+Enter to commit)'")
  && i18n.includes("'git.commitPlaceholderMac': 'Commit message (⌘⇧↵ to commit)'")
  && !/commitPlaceholder[^'"]*['"][^'"]*(?:Ctrl\+Enter|⌘Enter)/.test(i18n))
check('locale 提交提示同步更新',
  zhLocale.includes('"commitPlaceholder": "提交信息（Ctrl+Shift+Enter 提交）"')
  && enLocale.includes('"commitPlaceholder": "Commit message (Ctrl+Shift+Enter to commit)"'))

/* ── dotfile 语言映射（直接执行 extracted 函数） ───────────────────────── */
const langStart = core.indexOf('G.languageOfPath = function languageOfPath(path) {')
const languageOfPath = new Function('G', 'IDE_EXTENSION_LANGUAGE',
  `${core.slice(langStart, core.indexOf('\n}', langStart) + 2)}; return G.languageOfPath`)({}, { js: 'javascript' })
const dotCases = [
  ['.eslintrc', 'json'], ['.babelrc', 'json'], ['.gitconfig', 'ini'],
  ['.rprofile', 'r'], ['.env', 'plaintext'], ['.env.local', 'plaintext'],
  ['.gitignore', 'plaintext'], ['src/App.JS', 'javascript'],
]
for (const [path, expected] of dotCases) {
  check(`languageOfPath(${path}) → ${expected}`, languageOfPath(path) === expected, `got=${languageOfPath(path)}`)
}

/* ── savePipeline.auto 默认关闭 ───────────────────────────────────────── */
const pipeStart = core.indexOf('G.savePipeline = {')
const store = new Map()
const localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
}
const pipeline = new Function('G', 'localStorage', 'ideBaselineCache', 'IDE_PIPELINE_KEY', 'IDE_PIPELINE_PREVIEW_KEY',
  `${core.slice(pipeStart, core.indexOf('\n}\n', pipeStart) + 2)}; return G.savePipeline`)(
  {}, localStorage, new Map(), 'ide.pipeline', 'ide.pipeline.preview',
)
const defaults = pipeline.read()
check('savePipeline 默认 format/lint 保持 true、auto 为 false',
  defaults.format === true && defaults.lint === true && defaults.auto === false && pipeline.autoEnabled() === false,
  JSON.stringify(defaults))
pipeline.write({ format: true, lint: true, auto: true })
check('savePipeline.write({auto:true}) 后 autoEnabled 为 true',
  pipeline.autoEnabled() === true && pipeline.formatEnabled() === true && pipeline.lintEnabled() === true)
pipeline.write({ format: false, lint: true })
check('savePipeline 未传 auto 时回落 false', pipeline.autoEnabled() === false && pipeline.read().format === false)
check('自动保存 effect 走 saveFileWithPipelineRef',
  app.includes('saveFileWithPipelineRef.current = saveFileWithPipeline')
  && app.includes('G.savePipeline?.autoEnabled?.() === true && G.savePipeline?.enabled?.() === true'))

/* ── macOS 大小写与 Blame CSS ─────────────────────────────────────────── */
check('路径比较仅 Windows 折叠大小写',
  insertRef.includes('return win ? path.toLowerCase() : path')
  && !/win\s*\|\|\s*mac/.test(insertRef)
  && workbench.includes('return { windows, foldCase: windows }')
  && !/foldCase:\s*windows\s*\|\|\s*mac/.test(workbench))
const blameRules = core.match(/^\.ide-blame-inline\{[^}]*\}/gm) ?? []
check('G.CSS 中 .ide-blame-inline 唯一且属性齐备',
  blameRules.length === 1
  && ['opacity:0.55', 'pointer-events:none', 'margin-left:18px', 'monospace'].every((prop) => blameRules[0].includes(prop)),
  `${blameRules.length}× ${blameRules[0] ?? ''}`)

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
