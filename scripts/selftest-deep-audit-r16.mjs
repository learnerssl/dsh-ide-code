#!/usr/bin/env node
/**
 * 第十六轮全功能深度审计回归断言。
 * 只锁本轮审计确认必须保留的边界，不复述实现细节。
 * 用法：node scripts/selftest-deep-audit-r16.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const lsp = read('host/lsp.js')
/* 自动启动只查 PATH，仓库 node_modules/.bin 要显式 override.command 才用 */
check('LSP 自动启动不搜索项目本地二进制', lsp.includes("resolveExecutable(command, override?.command ? root : '')"))
check('LSP terminate 等待进程退出有 5s 上限', lsp.includes('Promise.race([session.exited'))
check('LSP indexing waiter 完成时从等待列表摘除', lsp.includes('this.indexingWaiters.splice(index, 1)'))
check('LSP rpc 已关闭的会话摘除后收尾进程', lsp.includes('void terminateSession(existing)'))
/* P1003 的整词匹配不能用 \b：$a / Foo\Bar 的首尾不是词边界 */
check('P1003 假阳性过滤按标识符字符集定界', lsp.includes('(?<![A-Za-z0-9_$'))

const term = read('host/terminal.js')
check('插件卸载时回收全部 PTY', term.includes("env.ctx.effect(() => () => {") && term.includes('disposeTerminalsForRoot(root)'))
check('无 effect 的测试桩不炸注册', term.includes("typeof env.ctx.effect === 'function'"))
check('terminal.probe 写超时不再记成功', term.includes('if (wrote === true) result.writeOk = true'))

const fsHost = read('host/fs.js')
/* 多选里单个项消失时只跳过该项，不能整批放弃写系统剪贴板 */
check('复制到系统剪贴板时逐条降级', fsHost.includes("failed.push({ from: raw, error:") && fsHost.includes('if (absolute.length === 0) throw new ApiError'))
check('剪贴板失败文案不把 Linux 原因套到所有平台', fsHost.includes("process.platform === 'linux' ? '写入系统剪贴板失败（Linux 需要安装 xclip）'"))
/* 项目 node_modules/.bin 里的 rg 不可信，搜索只用 PATH 上的系统 rg */
check('搜索不执行项目自带的 rg', fsHost.includes("resolveExecutable('rg')") && fsHost.includes("resolveExecutable('rg', root)") === false)

const editor = read('src/client/20-editor.js')
check('正在输入且 model 已偏离快照时不回灌 tabs 内容', editor.includes('focused !== true || modelMatchesKnown'))
check('非 UTF-8 标签不建可编辑 model', editor.includes('tab.notUtf8 === true) continue') && editor.includes("activeTab.notUtf8 !== true ? activeTab : null"))
check('插入代码前拦截只读标签', editor.includes("active.external === true || active.notUtf8 === true") && editor.includes("G.t('editor.insertReadOnly')"))
check('销毁 model 前清 file:// marker', editor.includes("setModelMarkers(model, 'ide-ts', [])"))
check('只读 diff 不显示暂存按钮', editor.includes("(tab.diff.editable === true || stagedView)"))

const terminal = read('src/client/30-terminal.js')
check('大段粘贴不拆 UTF-16 代理对', terminal.includes('code >= 0xdc00 && code <= 0xdfff') && terminal.includes('data.slice(offset, end)'))

const app = read('src/client/90-app.js')
check('卸载 IDE 时复位项目根', app.includes('useEffect(() => () => { G.projectRoot = null }, [])'))
check('创建工作区先打开成功再切工作区', app.indexOf('await openProjectPath(created.path)') !== -1)
/* 批量关标签 / 删除文件同样要让语言服务释放文档，不能只有单个关闭走 didClose */
check('关闭全部标签逐个释放 LSP 文档', (() => {
  const body = app.slice(app.indexOf('const closeAllTabs'), app.indexOf('const tabAbsolutePath'))
  return body.includes('releaseLspDocument(tab)')
})())
check('删除文件/目录时释放对应标签 LSP 文档', (() => {
  const body = app.slice(app.indexOf('const deleteEntry = useCallback'), app.indexOf('/* ── Git diff / 两文件对比'))
  return body.includes('releaseLspDocument(tab)')
})())

const main = read('src/client/99-main.js')
check('open.watch 失败累计后放弃并提示', main.includes('G.openWatchRetries') && main.includes("G.t('openWith.openFailed')"))

/* 第十八轮：经典模式下不再吞 DSH 原生文件粘贴 */
const insertRef = read('src/client/58-insert-ref.js')
check('无项目时纯文件粘贴放行给宿主', insertRef.includes("typeof G.projectRoot !== 'string' || G.projectRoot === ''"))
check('AI 回合只读 diff 不显示放弃块按钮', editor.includes('tab.diff.aiTurn === undefined && typeof tab.diff.gitPath === \'string\''))
/* 与同段注释相反：contain 会增加流式滚动成本，且改变 fixed 后代的包含块 */
check('停靠会话根不再设置 contain', (() => {
  const dock = read('src/client/60-dock.js')
  return dock.includes("root.style.contain = ''") && dock.includes("root.style.contain = 'layout paint'") === false
})())
/* 宿主把工作区菜单项从「重命名」改名「编辑工作区」，入口注入不能跟着消失 */
check('工作区菜单入口适配「编辑工作区」新文案', main.includes('isRenameText') && main.includes('isRenameMenuText') && main.includes('编辑工作区'))

if (failed > 0) {
  console.error(`deep-audit-r16: ${failed} 项失败`)
  process.exit(1)
}
console.log(`deep-audit-r16: ${passed} 项通过`)
