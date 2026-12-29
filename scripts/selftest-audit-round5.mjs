#!/usr/bin/env node
/**
 * 第五轮审计回归：凭据目录/系统密钥不发票据、语言服务外部定义不进白名单，
 * 以及本轮客户端/host 修复的静态 seam。
 * 用法：node scripts/selftest-audit-round5.mjs
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { isSensitivePath } from '../host/paths.js'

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
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

/* 1. 凭据/密钥目录判定（纯函数是唯一判定点） */
const home = homedir()
check('拒绝 ~/.ssh 下的文件', isSensitivePath(join(home, '.ssh', 'id_rsa')) === true)
check('拒绝 ~/.aws 下的文件', isSensitivePath(join(home, '.aws', 'credentials')) === true)
check('拒绝 ~/.dsh 下的文件', isSensitivePath(join(home, '.dsh', 'profiles', 'desktop', 'token')) === true)
check('拒绝 /etc/shadow', isSensitivePath('/etc/shadow') === true)
check('拒绝 ~/.netrc', isSensitivePath(join(home, '.netrc')) === true)
check('拒绝反斜杠写法的凭据路径', isSensitivePath(join(home, '.ssh', 'id_rsa').replace(/\//g, '\\')) === true)
check('普通项目文件放行', isSensitivePath('/tmp/project/src/a.js') === false)
check('与凭据目录共享前缀的普通文件放行', isSensitivePath(join(home, '.dshrc')) === false && isSensitivePath(join(home, '.sshrc')) === false && isSensitivePath(join(home, '.config', 'ghost', 'x.txt')) === false)
check('凭据目录本身仍拒绝', isSensitivePath(join(home, '.ssh')) === true && isSensitivePath(join(home, '.config', 'gh')) === true)
check('普通系统文件放行', isSensitivePath('/tmp/notes.txt') === false)
check('空路径不算敏感', isSensitivePath('') === false)

/* 2. 票据与 LSP 白名单接入同一判定 */
const terminal = read('host/terminal.js')
check('票据签发对凭据目录直接 403（词法与真实目标都判）', terminal.includes("if (!inside(project.root, candidate) && isSensitivePath(candidate))") && terminal.includes('const realTarget = safeReal(target)'))
check('票据拒绝复用同一路径判定', terminal.includes("import { isSensitivePath, inside, safeReal } from './paths.js'"))
const lsp = read('host/lsp.js')
check('语言服务外部定义跳过凭据目录（含软链真实目标）', lsp.includes('isSensitivePath(absolute) || (real !== undefined && real !== absolute && isSensitivePath(real))'))
check('lsp.status 过项目白名单', lsp.includes("env.projects.ensure(body.root).root") && lsp.includes("router.method('lsp.status', (body) => status(body, env))"))

/* 3. 客户端/host 本轮 seam */
const shortcuts = read('src/client/85-shortcuts.js')
check('普通输入框算 editable（⌘K 不再清终端）', shortcuts.includes("active.closest('input, textarea, [contenteditable=\"true\"]') !== null"))
check('清终端不再声明 editable 区域', shortcuts.includes("{ action: 'clearTerminal', id: 'ide.ide.clearTerminal', labelKey: 'shortcuts.clearTerminal', code: 'KeyK', modifiers: ['primary'], regions: ['page', 'terminal'] }"))
const app = read('src/client/90-app.js')
check('分支操作串行化（四个动作都过重入守卫）', (app.match(/beginBranchOp\(\) === false/g) ?? []).length === 4)
check('删除分支不再递归调用自己', app.includes('let forceFlag = force === true') && !app.includes('await deleteBranch(name, true)'))
check('git 轮询失败不再清空状态', app.includes('瞬时失败不 setGitStatus(null)'))
const term = read('src/client/30-terminal.js')
check('终端关闭成功后才移除标签', term.includes('.then(removeFromUi)') && term.includes("closeError?.code === 'not-found'"))
check('复制到系统剪贴板失败有提示', read('src/client/50-panels.js').includes('setMenuError(G.errorText(copyError))'))
check('dev.log 受 IDE_CODE_DEBUG 门禁', read('host/dev.js').includes("if (process.env.IDE_CODE_DEBUG !== '1') return"))
check('打开方式注册失败会提示', read('src/client/99-main.js').includes("G.refToast(G.t('openWith.registerFailed'), 'err')"))
check('i18n 含打开方式失败文案', read('src/client/05-i18n.js').includes("'openWith.registerFailed'"))

/* 4. 发布面一致：版本号、CHANGELOG 分节、README 安装命令 */
const pkg = JSON.parse(read('package.json'))
const changelog = read('CHANGELOG.md')
const readme = read('README.md')
check('package 版本与 CHANGELOG 小节一致', changelog.includes(`## ${pkg.version}`) && readme.includes(`dsh-ide-code@${pkg.version}`))
/* 懒装是 1.19.9 引入的历史事实，起始版本号不随发版推进 */
check('README 懒装描述标注引入版本', readme.includes('从 1.19.9 起'))

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
