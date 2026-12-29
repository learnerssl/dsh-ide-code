#!/usr/bin/env node
/** 第三轮审计客户端回归：静态检查已修复的样式/焦点/自检副作用/跳转根校验。 */
import { readFileSync } from 'node:fs'

const read = (name) => readFileSync(new URL(`../src/client/${name}`, import.meta.url), 'utf8')
let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.log(`  FAIL ${name}${ok ? '' : ` — ${detail}`}`) }
}

const core = read('00-core.js')
const workbench = read('62-workbench.js')
const shortcuts = read('85-shortcuts.js')
const editor = read('20-editor.js')
const app = read('89-app-helpers.js') + read('90-app.js')

check('强度滑杆样式规则带左花括号', /\.ide-strength-range\{/.test(core))
const picker = workbench.slice(workbench.indexOf('function PickerOverlay'))
check('PickerOverlay 接入共享弹窗焦点', /const dialogRef = useRef\(null\)/.test(picker) && /G\.useModalFocus\(true, dialogRef\)/.test(picker) && /ref: dialogRef/.test(picker))
check('快捷键 v2 自检用 spy 包裹并 restore', /window\.__ideIdeShortcutDispatch = \(action\) =>/.test(shortcuts) && /finally \{\s*window\.__ideIdeShortcutDispatch = saved\s*\}/.test(shortcuts))
check('定义点击 none 分支：已登记定义语言返回，其它语言保留原生兜底', /if \(!IDE_DEFINITION_LANGUAGES\.includes\(clickLanguage\)\) \{/.test(editor) && editor.includes("instance.getAction('editor.action.revealDefinition')"))
const turns = readFileSync(new URL('../host/turns.js', import.meta.url), 'utf8')
check('回合快照字典读取归一化为空原型对象', /Object\.assign\(Object\.create\(null\), side\)/.test(turns) && (turns.match(/normalizeManifestSides\(await readJson/g) ?? []).length >= 3)
check('pending reveal 写入带项目根并在应用前核对', (editor.match(/pendingRevealRef\.current = \{ path, line, column, focus, root: modelsRootRef\.current \}/g) ?? []).length === 2 && /pending\.root !== undefined && pending\.root !== modelsRootRef\.current/.test(editor) && /pending\.root === modelsRootRef\.current/.test(editor))
check('applyProject 在改根前无条件清理弹窗与 banner', /setModal\(null\)\s*setModalError\(''\)\s*setModalPending\(false\)\s*setBanner\(''\)\s*setBannerAction\(null\)\s*const previousRoot/.test(app))
check('自动保存监听格式化/检查偏好、自动保存流水线开关及关闭确认弹窗', /\[tabs, modal, pipelinePrefs\.format, pipelinePrefs\.lint, pipelinePrefs\.auto\]/.test(app))

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
