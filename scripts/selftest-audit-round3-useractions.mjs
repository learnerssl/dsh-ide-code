#!/usr/bin/env node
/**
 * 第三轮审计回归：用户手势（新建/重命名/复制/删除）在 AI 回合进行中必须记进 userPaths，
 * 撤销整轮时不得静默删掉/覆盖；以及本轮客户端修复的静态 seam。
 * 用法：node scripts/selftest-audit-round3-useractions.mjs
 */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProjectRegistry } from '../host/context.js'
import * as turns from '../host/turns.js'
import * as fsApi from '../host/fs.js'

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

function makeRouter() {
  return {
    methods: new Map(),
    assets: [],
    disposers: [],
    method(name, fn) { this.methods.set(name, fn) },
    asset(prefix, resolver) { this.assets.push({ prefix, resolver }) },
    onDispose(fn) { this.disposers.push(fn) },
  }
}
const call = async (router, name, body = {}) => await router.methods.get(name)(body, {})

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-r3-user-')))
const repo = join(temp, 'repo')
mkdirSync(repo)
const oldHome = process.env.HOME
const oldUserProfile = process.env.USERPROFILE
const fakeHome = join(temp, 'home')
mkdirSync(fakeHome)
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

try {
  const projects = new ProjectRegistry()
  await projects.open(repo)
  const router = makeRouter()
  const env = { projects, draftDir: join(fakeHome, 'drafts') }
  turns.register(router, env)
  fsApi.register(router, env)

  writeFileSync(join(repo, 'keep.txt'), 'base\n')

  /* ── 1. 回合中用户新建的文件不能被「撤销整轮」删掉 ── */
  const begun = await call(router, 'ai.turnBegin', { root: repo, sessionId: 's1' })
  writeFileSync(join(repo, 'keep.txt'), 'base\nai edit\n')
  const created = await call(router, 'fs.create', { root: repo, path: 'user-new.txt', kind: 'file' })
  await call(router, 'fs.write', { root: repo, path: 'user-new.txt', content: 'mine\n', create: true })
  check('fs.create + user save writes the file', created?.path === 'user-new.txt' && readFileSync(join(repo, 'user-new.txt'), 'utf8') === 'mine\n')
  await call(router, 'ai.turnEnd', { root: repo, sessionId: 's1' })
  const restored = await call(router, 'ai.turnRestore', { root: repo, turnId: begun.turn.turnId })
  check('turn restore still reverts the AI edit', readFileSync(join(repo, 'keep.txt'), 'utf8') === 'base\n')
  check('user-created file survives whole-turn restore', existsSync(join(repo, 'user-new.txt')) && restored.userEdited.includes('user-new.txt'), JSON.stringify(restored.userEdited))

  /* ── 2. 回合中用户重命名：新旧路径都记 ── */
  const begun2 = await call(router, 'ai.turnBegin', { root: repo, sessionId: 's2' })
  await call(router, 'fs.rename', { root: repo, path: 'user-new.txt', nextPath: 'user-renamed.txt' })
  await call(router, 'ai.turnEnd', { root: repo, sessionId: 's2' })
  const restored2 = await call(router, 'ai.turnRestore', { root: repo, turnId: begun2.turn.turnId })
  check('rename is recorded as a user write for both paths', restored2.userEdited.includes('user-new.txt') && restored2.userEdited.includes('user-renamed.txt'), JSON.stringify(restored2.userEdited))
  check('renamed file keeps its new name after restore', existsSync(join(repo, 'user-renamed.txt')) && !existsSync(join(repo, 'user-new.txt')))

  /* ── 3. 回合中用户删除：撤销不得把它恢复回来 ── */
  const begun3 = await call(router, 'ai.turnBegin', { root: repo, sessionId: 's3' })
  writeFileSync(join(repo, 'ai-created.txt'), 'from ai\n')
  await call(router, 'fs.delete', { root: repo, path: 'user-renamed.txt' })
  await call(router, 'ai.turnEnd', { root: repo, sessionId: 's3' })
  await call(router, 'ai.turnRestore', { root: repo, turnId: begun3.turn.turnId })
  check('user-deleted file is not resurrected by restore', !existsSync(join(repo, 'user-renamed.txt')))
  check('ai-created file is still removed by restore', !existsSync(join(repo, 'ai-created.txt')))
} finally {
  process.env.HOME = oldHome
  process.env.USERPROFILE = oldUserProfile
  rmSync(temp, { recursive: true, force: true })
}

/* ── 4. 客户端静态 seam：本轮修复只允许这几种写法 ── */
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const panels = read('src/client/50-panels.js')
const app = read('src/client/90-app.js')
const main = read('src/client/99-main.js')

check('explorer keyboard nav reads row.entry.path', panels.includes("entryRows.findIndex((row) => row.entry.path === currentSelection.path)") && panels.includes('setSelected({ path: nextRow.entry.path, kind: nextRow.entry.kind })'))
check('replace-all authorizes the full view, not the render cap', panels.includes('paths: view.files.map((file) => file.path)') && panels.includes('maxReplacements: view.total'))
check('search Escape respects IME composition', panels.includes("if (G.isImeEnter(event)) return") && /Escape'\) \{\s*\/\* 输入法合成中的 Esc/.test(panels))
check('half-staged worktree diff is not closed', app.includes("item?.staged !== true || item?.unstaged === true"))
check('revert file asks for confirmation', app.includes("t('diff.revertFileConfirm')") && read('src/client/05-i18n.js').includes("'diff.revertFileConfirm'"))
check('definition picker joins Esc layers and takes focus', app.includes('definitionPicker: null') && app.includes("querySelector?.('.ide-menu-item')") && app.includes("role: 'menu'"))
check('tab strip scrolls active tab and uses roving tabindex', app.includes('tabsStripRef') && app.includes("tabIndex: activePath === tab.path ? 0 : -1") && app.includes("event.key === 'ArrowRight' || event.key === 'ArrowLeft'"))
check('quick open cache invalidated on tree change', app.includes('pickerFilesRef.current = { at: 0, root: \'\', files: null }'))
check('row menu uses the list side, not change.staged', panels.includes('stagedSide: true') && panels.includes('stagedSide: false') && panels.includes('rowMenu.stagedSide === true'))
check('open.watch unsupported stops reconnect', main.includes("event.type === 'unsupported') stopped = true"))

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
