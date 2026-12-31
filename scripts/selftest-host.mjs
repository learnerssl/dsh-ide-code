#!/usr/bin/env node
/**
 * Host 半自测：不启动 Harness、不走 HTTP，直接调用各 host 模块注册的 handler。
 * 覆盖：项目打开/新建、文件读写/新建/重命名/删除、Git 状态/暂存/提交、SSH 配置解析、静态资产解析。
 * 用法：node scripts/selftest-host.mjs
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import * as assets from '../host/assets.js'
import * as code from '../host/code.js'
import * as dev from '../host/dev.js'
import * as fs from '../host/fs.js'
import * as git from '../host/git.js'
import * as lsp from '../host/lsp.js'
import * as openWith from '../host/open-with.js'
import * as project from '../host/project.js'
import { localRequestAllowed, ProjectRegistry } from '../host/context.js'
import * as ssh from '../host/ssh.js'
import { quoteCmdToken } from '../host/process-utils.js'
import * as processUtils from '../host/process-utils.js'
import * as terminal from '../host/terminal.js'
import { resolveShellPath, terminalShellArgs, terminalTitleFor } from '../host/terminal-pty.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

let passed = 0
let failed = 0
let skipped = 0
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
  const router = {
    methods: new Map(),
    streams: new Map(),
    sockets: [],
    assets: [],
    disposers: [],
    method(name, fn) {
      router.methods.set(name, fn)
    },
    stream(name, fn) {
      router.streams.set(name, fn)
    },
    ws(channel, handler) {
      router.sockets.push({ channel, handler })
    },
    asset(prefix, resolver) {
      router.assets.push({ prefix, resolver })
    },
    onDispose(fn) {
      router.disposers.push(fn)
    },
  }
  return router
}

async function call(router, name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}
async function externalTicket(router, root, path) {
  const store = (globalThis.__ideTerminalStore ??= { groups: new Map(), sessions: new Set() })
  if (!(store.groups instanceof Map)) store.groups = new Map()
  let group = store.groups.get(root)
  if (group === undefined) {
    group = new Map()
    store.groups.set(root, group)
  }
  const fixtureId = '__external_ticket_fixture__'
  const previous = group.get(fixtureId)
  group.set(fixtureId, { replay: { toString: () => `${path}\n` } })
  try {
    return await call(router, 'terminal.issueExternalTicket', { root, path })
  } finally {
    if (previous === undefined) group.delete(fixtureId)
    else group.set(fixtureId, previous)
    if (group.size === 0) store.groups.delete(root)
  }
}

/* ── 内嵌块切段（host/segments.js）──
   `markupBlocks` 是「.php 里 <style>/<script> 格式化」的唯一入口，边界算错会直接写坏文件，
   所以这里锁三类硬约束：块区间必须自洽、PHP 段里的标签字面量不算块、带 PHP 的开标签不能被截断。 */
{
  const segments = await import('../host/segments.js')
  const blockOk = (content, language = 'php') => {
    const blocks = segments.markupBlocks(content, language)
    for (const block of blocks) {
      if (block.innerStart > block.innerEnd) return `innerStart > innerEnd: ${JSON.stringify(block)}`
      if (block.start > block.innerStart || block.innerEnd > block.end) return `越界: ${JSON.stringify(block)}`
      if (block.end > content.length) return `end 超出内容长度: ${JSON.stringify(block)}`
    }
    return ''
  }
  check('segments 普通 <style>/<script> 各算一块', segments.markupBlocks('<style>.a{}</style><script>var b=1</script>', 'php').length === 2)
  check('segments PHP 字符串里的标签不算块', segments.markupBlocks('<?php $h = "<style>.x{}</style>"; ?><style>.y{}</style>', 'php').length === 1)
  check('segments 开标签带 PHP 属性的块区间自洽', blockOk('<script src="<?php echo $x; ?>/a.js"></script>', 'php') === '', blockOk('<script src="<?php echo $x; ?>/a.js"></script>', 'php'))
  check('segments 带 PHP 属性的内联 script 不被截断成空内层', blockOk('<script src="<?php echo $x; ?>">var a = 1</script>', 'php') === '', blockOk('<script src="<?php echo $x; ?>">var a = 1</script>', 'php'))
  check('segments 属性引号里的 > 不截断开标签', (() => {
    const html = '<script data-x="a>b">var a = 1</script>'
    const blocks = segments.markupBlocks(html, 'php')
    return blocks.length === 1 && html.slice(blocks[0].innerStart, blocks[0].innerEnd) === 'var a = 1'
  })(), JSON.stringify(segments.markupBlocks('<script data-x="a>b">var a = 1</script>', 'php')))
  check('segments HTML 注释里的标签不算块', segments.markupBlocks('<!-- <script>var a</script> --><p>x</p>', 'php').length === 0)
  check('segments 段列表有序且不重叠', (() => {
    const list = segments.segmentsOf('<div>x</div><script>let a=1</script><style>.b{}</style>', 'php')
    let last = -1
    for (const item of list) {
      if (item.start < last || item.end <= item.start) return false
      last = item.end
    }
    return true
  })())
  check('segments maskOf 长度不变且只留所选段', (() => {
    const source = '<div>x</div><script>let a=1</script>'
    const masked = segments.maskOf(source, segments.segmentsOf(source, 'php'), ['js'])
    return masked.length === source.length && masked.includes('let a=1') && !masked.includes('<div>')
  })())
  /* PHP 模式的结束标记 `?>` 在字符串/heredoc/注释里不算结束 —— `scanPhpEnd` 就是为此写的。
     这几条锁住它，否则一次「顺手改成正则」就会把含 `?>` 的字符串模板切坏。 */
  const phpSegments = (content) => segments.segmentsOf(content, 'php').filter((item) => item.kind === 'php')
  const phpEnd = (content) => {
    const list = phpSegments(content)
    return list.length === 0 ? -1 : list[0].end
  }
  check('segments 单引号字符串里的 ?> 不结束 PHP 段', phpEnd("<?php $q = '?>'; ?>x") === "<?php $q = '?>'; ?>".length, String(phpEnd("<?php $q = '?>'; ?>x")))
  check('segments 双引号字符串里的 ?> 不结束 PHP 段', phpEnd('<?php $q = "?>"; ?>x') === '<?php $q = "?>"; ?>'.length, String(phpEnd('<?php $q = "?>"; ?>x')))
  check('segments 块注释里的 ?> 不结束 PHP 段', phpEnd('<?php /* ?> */ echo 1; ?>x') === '<?php /* ?> */ echo 1; ?>'.length, String(phpEnd('<?php /* ?> */ echo 1; ?>x')))
  check('segments heredoc 里的 ?> 不结束 PHP 段', phpEnd('<?php $s = <<<EOT\nhas ?> inside\nEOT; ?>x') === '<?php $s = <<<EOT\nhas ?> inside\nEOT; ?>'.length, String(phpEnd('<?php $s = <<<EOT\nhas ?> inside\nEOT; ?>x')))
  /* 与上面相反：行注释里的 `?>` 在 PHP 里**真的**结束模式（php:7.4-cli 实测 `// c ?> X` 输出 X），
     所以这里必须提前收尾，不能当成字符串保护。 */
  check('segments 行注释里的 ?> 确实结束 PHP 段', phpEnd('<?php // c ?>X') === '<?php // c ?>'.length, String(phpEnd('<?php // c ?>X')))
  check('segments <?xml 不算 PHP 段', phpSegments('<?xml version="1.0"?><div>x</div>').length === 0)
}

/* 内嵌块判定：`insideBlocks` 决定「混了 PHP 的 js/css 段要不要跳过诊断」。
   判定错一边的代价都是假的 —— 跳过太多就等于内嵌 JS 永远不查，跳过太少就是一堆掩码残片假阳性。 */
{
  const embedded = await import('../host/embedded.js')
  const segments = await import('../host/segments.js')
  const mixed = (content) => embedded.internals.phpMixedBlocks(content, 'php', segments.segmentsOf(content, 'php'))
  const html = embedded.internals.phpMixedBlocks('<div>x</div>', 'html', segments.segmentsOf('<div>x</div>', 'html'))
  check('phpMixedBlocks 纯 HTML 无混块', html.length === 0)
  check('phpMixedBlocks 块内无 PHP 不算混块', mixed('<script>var a = 1</script>').length === 0)
  check('phpMixedBlocks 块内含 PHP 算混块', mixed('<script>var u = "<?php echo $x; ?>";</script>').length === 1)
  check('phpMixedBlocks 跨 PHP 段的块也认', (() => {
    const content = '<div>x</div>\n<script>\nvar u = "<?php echo base_url(); ?>";\nvar a = 1;\n</script>\n<p>y</p>'
    const blocks = mixed(content)
    /* phpMixedBlocks 返回 [start, end] 二元组数组，不是对象 */
    return blocks.length === 1 && blocks[0][0] <= content.indexOf('<script>')
  })())
  check('insideBlocks 区间内命中', (() => {
    const block = embedded.internals.insideBlocks
    const list = [[10, 40]]
    return block(list, { start: 12, end: 20 }) === true && block(list, { start: 0, end: 5 }) === false
  })())
  check('tsFileNameOf 按语言给扩展名', (() => {
    const fn = embedded.internals.tsFileNameOf
    return fn('/p/a.php', 'js') === '/p/a.php.js' && fn('/p/a.php', 'ts') === '/p/a.php.ts'
  })())
}

const sandbox = mkdtempSync(join(tmpdir(), 'ide-selftest-'))
const projectDir = join(sandbox, 'demo-project')
const router = makeRouter()
const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry() }
env.draftDir = join(sandbox, 'draft-store')
for (const module of [assets, project, fs, git, ssh, terminal, code, dev]) module.register(router, env)

try {
  console.log('project.create / project.open')
  const created = await call(router, 'project.create', { parent: sandbox, name: 'demo-project' })
  const root = created.root
  check('new project root', created.root.split('/').at(-1) === 'demo-project', created.root)
  check('project name', created.name === 'demo-project')
  check('registered in registry', env.projects.list().length === 1)

  /* 未保存草稿：按项目隔离、不带内容列表、越界拒绝、超大跳过、删除生效 */
  const savedDraft = await call(router, 'fs.draftSave', { root, path: 'draft-target.txt', content: 'local unsaved\n', revision: 'rev-1' })
  check('fs.draftSave 返回 ok 并落盘', savedDraft.ok === true)
  const draftList = await call(router, 'fs.draftList', { root })
  check('fs.draftList 只返回元数据并在列表中', draftList.drafts.length === 1 && draftList.drafts[0].path === 'draft-target.txt' && draftList.drafts[0].revision === 'rev-1' && draftList.drafts[0].content === undefined && draftList.drafts[0].size > 0, JSON.stringify(draftList))
  const draftRead = await call(router, 'fs.draftRead', { root, path: 'draft-target.txt' })
  check('fs.draftRead 返回草稿正文与 revision', draftRead.draft?.content === 'local unsaved\n' && draftRead.draft?.revision === 'rev-1', JSON.stringify(draftRead))
  const tooLargeDraft = await call(router, 'fs.draftSave', { root, path: 'draft-target.txt', content: 'x'.repeat(512 * 1024 + 1), revision: 'rev-2' })
  check('fs.draftSave 超过 512KiB 跳过且不覆盖旧草稿', tooLargeDraft.ok === false && tooLargeDraft.skipped === 'too-large' && (await call(router, 'fs.draftRead', { root, path: 'draft-target.txt' })).draft?.content === 'local unsaved\n', JSON.stringify(tooLargeDraft))
  let draftBadPath = null
  try { await call(router, 'fs.draftSave', { root, path: '../outside.txt', content: 'no' }) } catch (error) { draftBadPath = error }
  check('fs.draftSave 拒绝越出项目的路径', draftBadPath?.code === 'path-invalid', draftBadPath?.code)
  const otherDraftRoot = join(sandbox, 'draft-other-project')
  mkdirSync(otherDraftRoot, { recursive: true })
  const otherDraftOpened = (await call(router, 'project.open', { path: otherDraftRoot })).root
  const otherDraftList = await call(router, 'fs.draftList', { root: otherDraftOpened })
  check('fs.draftList 按项目隔离', otherDraftList.drafts.length === 0 && (await call(router, 'fs.draftRead', { root: otherDraftOpened, path: 'draft-target.txt' })).draft === null, JSON.stringify(otherDraftList))
  await call(router, 'fs.draftRemove', { root, path: 'draft-target.txt' })
  check('fs.draftRemove 清除后列表与读取均为空', (await call(router, 'fs.draftList', { root })).drafts.length === 0 && (await call(router, 'fs.draftRead', { root, path: 'draft-target.txt' })).draft === null)

  console.log('fs.create / fs.list / fs.read / fs.write')
  await call(router, 'fs.create', { root, path: 'src', kind: 'dir' })
  let duplicateDir = null
  try {
    await call(router, 'fs.create', { root, path: 'src', kind: 'dir' })
  } catch (error) {
    duplicateDir = error.code
  }
  check('重复新建目录返回 exists 而不是 500', duplicateDir === 'exists', String(duplicateDir))
  await call(router, 'fs.create', { root, path: 'src/main.ts', kind: 'file' })
  const listing = await call(router, 'fs.list', { root, path: '' })
  check('root lists src dir', listing.entries.some((entry) => entry.name === 'src' && entry.kind === 'dir'))
  const doc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('read empty file', doc.content === '')
  check('language detected', doc.language === 'typescript', doc.language)
  const saved = await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'const answer = 42\n', expectedRevision: doc.revision })
  check('write returns revision', typeof saved.revision === 'string' && saved.revision.length > 0)
  const reread = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('content persisted', reread.content === 'const answer = 42\n')
  let conflict = false
  try {
    await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'x', expectedRevision: doc.revision })
  } catch (error) {
    conflict = error.code === 'revision-conflict'
  }
  check('stale revision rejected', conflict)
  /* 同一文件的并发写必须串行：两条带同一 expectedRevision 的请求同时发出时，
     只能有一条通过校验，否则后完成的那条会用旧内容盖掉新内容 */
  const concurrentBase = (await call(router, 'fs.read', { root, path: 'src/main.ts' })).revision
  const concurrent = await Promise.allSettled([
    call(router, 'fs.write', { root, path: 'src/main.ts', content: 'A\n', expectedRevision: concurrentBase }),
    call(router, 'fs.write', { root, path: 'src/main.ts', content: 'B\n', expectedRevision: concurrentBase }),
  ])
  check('concurrent writes serialized', concurrent.filter((item) => item.status === 'fulfilled').length === 1, concurrent.map((item) => item.status).join(','))
  const afterConcurrent = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('concurrent write leaves winner content', ['A\n', 'B\n'].includes(afterConcurrent.content), JSON.stringify(afterConcurrent.content))
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'const answer = 42\n', expectedRevision: afterConcurrent.revision })

  /* 写队列按规范化真实路径排队：./ 别名与大小写别名并发不能绕过同一文件的串行与 revision 校验 */
  await call(router, 'fs.create', { root, path: 'alias-dot.txt', kind: 'file' })
  const dotAliasBase = (await call(router, 'fs.read', { root, path: 'alias-dot.txt' })).revision
  const dotAlias = await Promise.allSettled([
    call(router, 'fs.write', { root, path: 'alias-dot.txt', content: 'dot-a\n', expectedRevision: dotAliasBase }),
    call(router, 'fs.write', { root, path: './alias-dot.txt', content: 'dot-b\n', expectedRevision: dotAliasBase }),
  ])
  const summarizeSettled = (results) => results.map((item) => item.status === 'fulfilled' ? 'ok' : item.reason?.code)
  check('fs.write ./ 别名并发串行（第二个 revision-conflict）', dotAlias.filter((item) => item.status === 'fulfilled').length === 1 && dotAlias.filter((item) => item.status === 'rejected' && item.reason?.code === 'revision-conflict').length === 1, JSON.stringify(summarizeSettled(dotAlias)))
  /* 大小写不敏感探测不依赖平台名：用当前可写项目根里的实际文件做 stat 比较 */
  const aliasProbePath = join(root, 'case-probe.txt')
  writeFileSync(aliasProbePath, 'probe\n')
  let caseInsensitiveProbe = false
  try {
    const probeLower = statSync(aliasProbePath)
    const probeUpper = statSync(join(root, 'CASE-PROBE.TXT'))
    caseInsensitiveProbe = probeLower.dev === probeUpper.dev && probeLower.ino === probeUpper.ino
  } catch {
    caseInsensitiveProbe = false
  }
  if (caseInsensitiveProbe) {
    const caseAliasBase = (await call(router, 'fs.read', { root, path: 'alias-dot.txt' })).revision
    const caseAlias = await Promise.allSettled([
      call(router, 'fs.write', { root, path: 'alias-dot.txt', content: 'case-a\n', expectedRevision: caseAliasBase }),
      call(router, 'fs.write', { root, path: 'ALIAS-DOT.TXT', content: 'case-b\n', expectedRevision: caseAliasBase }),
    ])
    check('fs.write 大小写别名并发串行（第二个 revision-conflict）', caseAlias.filter((item) => item.status === 'fulfilled').length === 1 && caseAlias.filter((item) => item.status === 'rejected' && item.reason?.code === 'revision-conflict').length === 1, JSON.stringify(summarizeSettled(caseAlias)))
    const casedPath = join(root, 'Case-Path.txt')
    writeFileSync(casedPath, 'cased\n')
    const casedDoc = await call(router, 'fs.read', { root, path: 'case-path.txt' })
    check('fs.read 返回磁盘真实大小写路径（重复标签身份一致）', casedDoc.path === 'Case-Path.txt', JSON.stringify(casedDoc.path))
    rmSync(casedPath, { force: true })
  }
  rmSync(aliasProbePath, { force: true })
  rmSync(join(root, 'alias-dot.txt'), { force: true })
  let outside = false
  try {
    await call(router, 'fs.read', { root, path: '../../../etc/passwd' })
  } catch (error) {
    outside = error.code === 'path-outside' || error.code === 'not-found'
  }
  check('path traversal rejected', outside)
  await call(router, 'fs.create', { root, path: 'src/util.ts', kind: 'file' })
  await call(router, 'fs.rename', { root, path: 'src/util.ts', nextPath: 'src/helper.ts' })
  const afterRename = await call(router, 'fs.list', { root, path: 'src' })
  check('rename applied', afterRename.entries.some((entry) => entry.name === 'helper.ts'))
  await call(router, 'fs.delete', { root, path: 'src/helper.ts' })
  const afterDelete = await call(router, 'fs.list', { root, path: 'src' })
  check('delete applied', !afterDelete.entries.some((entry) => entry.name === 'helper.ts'))

  console.log('fs.read / fs.write 编码·权限·软链保护')
  const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a])
  writeFileSync(join(root, 'gbk.txt'), gbkBytes)
  const gbkDoc = await call(router, 'fs.read', { root, path: 'gbk.txt' })
  check('GBK 识别为 notUtf8 且不加载内容', gbkDoc.notUtf8 === true && gbkDoc.content === '')
  const externalGbk = join(sandbox, 'external-gbk.txt')
  writeFileSync(externalGbk, gbkBytes)
  let bareExternal = null
  try {
    await call(router, 'fs.readExternal', { root, path: externalGbk })
  } catch (error) {
    bareExternal = error
  }
  check('fs.readExternal 拒绝无票据裸绝对路径', bareExternal?.code === 'external-not-allowed', bareExternal?.code)
  const externalTicketIssued = await externalTicket(router, root, externalGbk)
  const externalGbkDoc = await call(router, 'fs.readExternal', { root, path: externalGbk, ticket: externalTicketIssued.ticket })
  check('项目外 GBK 同样识别为 notUtf8 且不加载内容', externalGbkDoc.notUtf8 === true && externalGbkDoc.content === '')
  let reusedTicket = null
  try {
    await call(router, 'fs.readExternal', { root, path: externalGbk, ticket: externalTicketIssued.ticket })
  } catch (error) {
    reusedTicket = error
  }
  check('fs.readExternal 票据单次失效', reusedTicket?.code === 'external-not-allowed', reusedTicket?.code)
  check('env.js / env.php 按扩展名识别，不误判为 .env', fs.languageOf('env.js') === 'javascript' && fs.languageOf('env.php') === 'php' && fs.languageOf('.env.local') === 'plaintext')
  let gbkSaveBlocked = false
  try {
    await call(router, 'fs.write', { root, path: 'gbk.txt', content: 'hello\n', expectedRevision: gbkDoc.revision })
  } catch (error) {
    gbkSaveBlocked = error.code === 'not-utf8'
  }
  check('GBK 文件拒绝写入', gbkSaveBlocked)
  check('GBK 原字节未被改动', readFileSync(join(root, 'gbk.txt')).equals(gbkBytes))
  const utf16Bytes = Buffer.from('\ufefffoo\n', 'utf16le')
  writeFileSync(join(root, 'utf16.txt'), utf16Bytes)
  const utf16Doc = await call(router, 'fs.read', { root, path: 'utf16.txt' })
  let utf16SaveBlocked = false
  try {
    await call(router, 'fs.write', { root, path: 'utf16.txt', content: 'bar\n', expectedRevision: utf16Doc.revision })
  } catch (error) {
    utf16SaveBlocked = error.code === 'not-utf8'
  }
  check('UTF-16LE 含 NUL 文件拒绝写入', utf16Doc.binary === true && utf16SaveBlocked && readFileSync(join(root, 'utf16.txt')).equals(utf16Bytes))
  rmSync(join(root, 'utf16.txt'), { force: true })

  const scriptPath = join(root, 'run.sh')
  writeFileSync(scriptPath, '#!/bin/sh\necho hi\n')
  chmodSync(scriptPath, 0o755)
  const scriptDoc = await call(router, 'fs.read', { root, path: 'run.sh' })
  await call(router, 'fs.write', { root, path: 'run.sh', content: '#!/bin/sh\necho hello\n', expectedRevision: scriptDoc.revision })
  if (process.platform === 'win32') {
    skipped += 1
    console.log('  skip 保存保留可执行位 — win32 无 POSIX 可执行位，仅验内容')
    check('保存保留可执行位时内容正确写入', readFileSync(scriptPath, 'utf8') === '#!/bin/sh\necho hello\n')
  } else {
    check('保存保留可执行位', (statSync(scriptPath).mode & 0o777) === 0o755, (statSync(scriptPath).mode & 0o777).toString(8))
  }

  writeFileSync(join(root, 'real.txt'), 'one\n')
  symlinkSync('real.txt', join(root, 'link.txt'))
  const linkDoc = await call(router, 'fs.read', { root, path: 'link.txt' })
  await call(router, 'fs.write', { root, path: 'link.txt', content: 'two\n', expectedRevision: linkDoc.revision })
  check('软链保存后仍是软链', lstatSync(join(root, 'link.txt')).isSymbolicLink())
  check('软链保存写进真实文件', readFileSync(join(root, 'real.txt'), 'utf8') === 'two\n')

  const roPath = join(root, 'readonly.txt')
  writeFileSync(roPath, 'locked\n')
  chmodSync(roPath, 0o444)
  const roDoc = await call(router, 'fs.read', { root, path: 'readonly.txt' })
  let roBlocked = false
  try {
    await call(router, 'fs.write', { root, path: 'readonly.txt', content: 'changed\n', expectedRevision: roDoc.revision })
  } catch (error) {
    roBlocked = error.code === 'path-readonly'
  }
  check('只读文件拒绝保存并保持原内容', roBlocked && readFileSync(roPath, 'utf8') === 'locked\n')
  chmodSync(roPath, 0o644)
  rmSync(roPath, { force: true })

  let trashRootRejected = false
  try {
    await call(router, 'fs.trash', { root, path: '' })
  } catch {
    trashRootRejected = true
  }
  check('trash 拒绝项目根目录', trashRootRejected)
  for (const name of ['gbk.txt', 'run.sh', 'real.txt', 'link.txt']) rmSync(join(root, name), { force: true })

  /* 仅大小写改名：同一真实文件的 target 别名不应被 target-exists 挡住；真正不同且已存在的目标仍拒绝 */
  writeFileSync(join(root, 'case-rename.txt'), 'case\n')
  writeFileSync(join(root, 'case-probe.txt'), 'probe\n')
  let caseInsensitiveRename = false
  try {
    const probeLower = statSync(join(root, 'case-probe.txt'))
    const probeUpper = statSync(join(root, 'CASE-PROBE.TXT'))
    caseInsensitiveRename = probeLower.dev === probeUpper.dev && probeLower.ino === probeUpper.ino
  } catch {
    caseInsensitiveRename = false
  }
  if (caseInsensitiveRename) {
    const renamed = await call(router, 'fs.rename', { root, path: 'case-rename.txt', nextPath: 'Case-Rename.txt' })
    const renamedList = await call(router, 'fs.list', { root, path: '' })
    check('fs.rename 支持仅大小写改名', renamed.path === 'Case-Rename.txt' && readFileSync(join(root, 'Case-Rename.txt'), 'utf8') === 'case\n' && renamedList.entries.some((entry) => entry.name === 'Case-Rename.txt'), JSON.stringify(renamed))
    rmSync(join(root, 'Case-Rename.txt'), { force: true })
  }
  rmSync(join(root, 'case-rename.txt'), { force: true })
  rmSync(join(root, 'case-probe.txt'), { force: true })
  writeFileSync(join(root, 'rename-existing-src.txt'), 'src\n')
  writeFileSync(join(root, 'rename-existing-dst.txt'), 'dst\n')
  let renameExistingRejected = false
  try {
    await call(router, 'fs.rename', { root, path: 'rename-existing-src.txt', nextPath: 'rename-existing-dst.txt' })
  } catch (error) {
    renameExistingRejected = error.code === 'target-exists'
  }
  check('fs.rename 真正不同且已存在的目标仍返回 target-exists', renameExistingRejected && readFileSync(join(root, 'rename-existing-src.txt'), 'utf8') === 'src\n' && readFileSync(join(root, 'rename-existing-dst.txt'), 'utf8') === 'dst\n')
  rmSync(join(root, 'rename-existing-src.txt'), { force: true })
  rmSync(join(root, 'rename-existing-dst.txt'), { force: true })
  if (process.platform !== 'win32') {
    writeFileSync(join(root, 'hardlink-src.txt'), 'same inode\n')
    linkSync(join(root, 'hardlink-src.txt'), join(root, 'hardlink-dst.txt'))
    let hardlinkRejected = false
    try {
      await call(router, 'fs.rename', { root, path: 'hardlink-src.txt', nextPath: 'hardlink-dst.txt' })
    } catch (error) {
      hardlinkRejected = error.code === 'target-exists'
    }
    check('fs.rename 拒绝把同一 inode 的硬链接当大小写改名', hardlinkRejected && existsSync(join(root, 'hardlink-src.txt')) && existsSync(join(root, 'hardlink-dst.txt')), JSON.stringify({ rejected: hardlinkRejected }))
    rmSync(join(root, 'hardlink-src.txt'), { force: true })
    rmSync(join(root, 'hardlink-dst.txt'), { force: true })
  }

  console.log('fs.languageOf (Monaco 语言映射)')
  const languageCases = [
    ['a.ejs', 'ejs'], ['a.eta', 'ejs'], ['a.erb', 'erb'], ['a.html.erb', 'erb'],
    ['a.njk', 'jinja'], ['a.jinja2', 'jinja'], ['a.hbs', 'handlebars'], ['a.mustache', 'handlebars'],
    ['a.pug', 'pug'], ['a.twig', 'twig'], ['a.liquid', 'liquid'], ['a.blade.php', 'blade'],
    ['a.haml', 'haml'], ['a.slim', 'slim'], ['a.mdx', 'mdx'],
    ['a.pyi', 'python'],
    ['a.abap', 'abap'], ['a.cls', 'apex'], ['a.bat', 'bat'], ['a.clj', 'clojure'],
    ['a.coffee', 'coffeescript'], ['a.graphql', 'graphql'], ['a.tf', 'hcl'], ['a.jl', 'julia'],
    ['a.m', 'objective-c'], ['a.pas', 'pascal'], ['a.pl', 'perl'], ['a.proto', 'protobuf'],
    ['a.r', 'r'], ['a.rst', 'restructuredtext'], ['a.sol', 'sol'], ['a.sv', 'systemverilog'],
    ['a.tcl', 'tcl'], ['a.tsp', 'typespec'], ['a.vb', 'vb'], ['a.wgsl', 'wgsl'],
    ['.babelrc', 'json'], ['.gitconfig', 'ini'],
    ['environment.js', 'javascript'], ['.env.local', 'plaintext'],
  ]
  for (const [file, expected] of languageCases) check(`languageOf ${file} -> ${expected}`, fs.languageOf(file) === expected, fs.languageOf(file))
  console.log('fs.mtimes')
  const mtimes = await call(router, 'fs.mtimes', { root, paths: ['src/main.ts', 'missing-file.txt'] })
  check('fs.mtimes returns mtime/size', typeof mtimes.files['src/main.ts']?.mtimeMs === 'number' && mtimes.files['src/main.ts']?.size > 0)
  check('fs.mtimes marks missing file', mtimes.files['missing-file.txt']?.missing === true)
  const missingMtimes = await call(router, 'fs.mtimes', { root, paths: [] })
  check('fs.mtimes handles empty list', missingMtimes.files !== null && typeof missingMtimes.files === 'object' && Object.keys(missingMtimes.files).length === 0)
  const orderedMtimes = await call(router, 'fs.mtimes', { root, paths: ['missing-first.txt', 'src/main.ts', 'missing-second.txt'] })
  check(
    'fs.mtimes 保留路径顺序与返回形状',
    JSON.stringify(Object.keys(orderedMtimes.files)) === JSON.stringify(['missing-first.txt', 'src/main.ts', 'missing-second.txt'])
      && orderedMtimes.files['missing-first.txt']?.missing === true
      && orderedMtimes.files['missing-second.txt']?.missing === true
      && orderedMtimes.files['src/main.ts']?.missing === false
      && typeof orderedMtimes.files['src/main.ts']?.mtimeMs === 'number'
      && orderedMtimes.files['src/main.ts']?.size === statSync(join(root, 'src/main.ts')).size
      && JSON.stringify(Object.keys(orderedMtimes.files['src/main.ts']).sort()) === JSON.stringify(['missing', 'mtimeMs', 'size']),
    JSON.stringify(orderedMtimes),
  )

  const resolvedPath = await call(router, 'code.resolvePath', { root, path: 'main.ts' })
  check('code.resolvePath resolves basename', resolvedPath.path === 'src/main.ts', JSON.stringify(resolvedPath))
  const resolvedMissing = await call(router, 'code.resolvePath', { root, path: 'not-exist-file.ts' })
  check('code.resolvePath returns null for missing', resolvedMissing.path === null, JSON.stringify(resolvedMissing))

  console.log('lint.javascript')
  await call(router, 'fs.create', { root, path: 'src/lint-sample.js', kind: 'file' })
  const lintResult = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'const lintValue = undefinedVariable\n',
  })
  check('lint reports undefined variable', lintResult.diagnostics.some((item) => item.code === 'no-undef' && item.line === 1 && String(item.message).includes('not defined')), JSON.stringify(lintResult.diagnostics))
  const lintSyntax = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'const = 1\n',
  })
  check('lint reports syntax error', lintSyntax.diagnostics.some((item) => item.severity === 1 && item.code === 'parsing-error'), JSON.stringify(lintSyntax.diagnostics))
  const lintNoisy = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'const someObject = {}\nsomeObject.missingProperty\n',
  })
  check('lint suppresses dynamic property warnings', lintNoisy.diagnostics.length === 0, JSON.stringify(lintNoisy.diagnostics))
  await call(router, 'fs.create', { root, path: '.eslintrc.json', kind: 'file' })
  await call(router, 'fs.write', { root, path: '.eslintrc.json', content: JSON.stringify({ globals: { zzConfiguredGlobal: 'readonly' } }) })
  const lintConfigured = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'zzConfiguredGlobal\n',
  })
  check('lint respects project eslint globals', lintConfigured.diagnostics.length === 0, JSON.stringify(lintConfigured.diagnostics))
  await call(router, 'fs.delete', { root, path: '.eslintrc.json' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'src/lint-sample.js' }).catch(() => {})

  console.log('format.document / format.range')
  await call(router, 'fs.create', { root, path: 'src/format-sample.php', kind: 'file' })
  const phpSource = '<?php\n$a     =     1;\n$sel  =  2;\n$b     =     3;\n'
  const formatDoc = await call(router, 'format.document', { root, path: 'src/format-sample.php', content: phpSource })
  check('format.document formats php', formatDoc.content === '<?php\n$a = 1;\n$sel = 2;\n$b = 3;\n', JSON.stringify(formatDoc.content))
  /* 回归：`(new Foo())->bar()` 的括弧是 PHP < 8.4 的必需语法。
   * 曾经因为 php 插件的 phpVersion='auto' 按 process.cwd() 找 composer.json（Host 进程 cwd
   * 是插件目录，永远找不到），回落成最新版 8.5，于是括弧被剥写成 `new Foo()->bar()`，
   * 在真实项目里批量产出 Parse error（jbcxxj：354 个文件 41 个 php -l 失败）。
   * 现在按文件真实路径探测 composer.json，探测不到时保守取 7.4，括弧必须保留。 */
  const newChainSource = '<?php\n$x = (new Foo())->bar()->baz();\n'
  const newChainDefault = await call(router, 'format.document', { root, path: 'src/format-sample.php', content: newChainSource })
  check('format.document 保留 new 表达式括弧（无 composer.json 时）', newChainDefault.content.includes('(new Foo())->'), JSON.stringify(newChainDefault.content))
  writeFileSync(join(root, 'composer.json'), JSON.stringify({ require: { php: '>7.1' } }))
  const newChainComposer = await call(router, 'format.document', { root, path: 'src/format-sample.php', content: newChainSource })
  check('format.document 保留 new 表达式括弧（composer 声明 >7.1 时）', newChainComposer.content.includes('(new Foo())->'), JSON.stringify(newChainComposer.content))
  /* 项目声明 8.4+ 时才允许剥括弧，证明版本号确实被读到而不是恒用默认值 */
  writeFileSync(join(root, 'composer.json'), JSON.stringify({ require: { php: '>=8.4' } }))
  const newChainModern = await call(router, 'format.document', { root, path: 'src/format-sample.php', content: newChainSource })
  check('format.document 按 composer 版本剥括弧（>=8.4）', newChainModern.content.includes('new Foo()->'), JSON.stringify(newChainModern.content))
  await call(router, 'fs.delete', { root, path: 'composer.json' }).catch(() => {})
  /* 只选中间那行：格式化后只有第 3 行变，两边保持原样 —— 这是「选区格式化」的核心承诺 */
  const selStart = phpSource.indexOf('$sel')
  const formatRange = await call(router, 'format.range', {
    root,
    path: 'src/format-sample.php',
    content: phpSource,
    rangeStart: selStart,
    rangeEnd: selStart + '$sel  =  2;'.length,
  })
  check('format.range touches only selected line', formatRange.content === '<?php\n$a     =     1;\n$sel = 2;\n$b     =     3;\n', JSON.stringify(formatRange.content))
  const trailingBlankSource = '<?php\n$a     =     1;\n\n'
  const trailingBlank = await call(router, 'format.range', {
    root,
    path: 'src/format-sample.php',
    content: trailingBlankSource,
    rangeStart: trailingBlankSource.indexOf('$a'),
    rangeEnd: trailingBlankSource.indexOf('$a') + '$a     =     1;'.length,
  })
  check('format.range 保留选区外的末尾空行', trailingBlank.content === '<?php\n$a = 1;\n\n', JSON.stringify(trailingBlank.content))
  /* 全选必须与整篇结果一致，否则「有选区/无选区」会给人两套结果 */
  const formatAll = await call(router, 'format.range', { root, path: 'src/format-sample.php', content: phpSource, rangeStart: 0, rangeEnd: phpSource.length })
  check('format.range whole selection equals format.document', formatAll.content === formatDoc.content, JSON.stringify(formatAll.content))
  const formatEmptyRange = await call(router, 'format.range', { root, path: 'src/format-sample.php', content: phpSource, rangeStart: 5, rangeEnd: 5 }).catch((error) => error)
  check('format.range rejects empty selection', formatEmptyRange?.code === 'bad-range', String(formatEmptyRange?.code))
  /* 选区格式化最容易出的 bug：把 diff 块切碎后按行号硬拼，行数不等就吞内容。
   * 这里用「未缩进的整篇 HTML + 只选中间几行」复现过——<head>/<body> 会整段消失。
   * 回归口径：任何选区都不能丢原文里的结构标签，也不能凭空多出行。 */
  const messyHtml = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '',
    '<head>',
    '<meta charset="UTF-8">',
    '<title></title>',
    '</head>',
    '',
    '<body>',
    '<div class="wrap">',
    '<img src="a.png" class="pic">',
    '<p class="text">hi</p>',
    '</div>',
    '</body>',
    '',
    '</html>',
    '',
  ].join('\n')
  const messyLines = messyHtml.split('\n')
  const offsets = []
  {
    let cursor = 0
    for (const line of messyLines) {
      offsets.push(cursor)
      cursor += line.length + 1
    }
  }
  const anchors = ['<!DOCTYPE html>', '<head>', '</head>', '<body>', 'class="wrap"', '<img', 'class="pic"', 'class="text"', '</body>', '</html>']
  let missingAnchor = ''
  let growth = 0
  for (let from = 1; from <= messyLines.length && missingAnchor === ''; from += 1) {
    for (let to = from; to <= messyLines.length && missingAnchor === ''; to += 1) {
      const rangeStart = offsets[from - 1]
      const rangeEnd = to - 1 < messyLines.length - 1 ? offsets[to] : messyHtml.length
      if (rangeStart >= rangeEnd) continue
      const picked = await call(router, 'format.range', { root, path: 'src/format-sample.php', content: messyHtml, rangeStart, rangeEnd })
      const lost = anchors.filter((anchor) => !picked.content.includes(anchor))
      if (lost.length > 0) missingAnchor = `${from}-${to} 丢了 ${lost.join(',')}`
      const grew = picked.content.split('\n').length - messyLines.length
      if (grew > growth) growth = grew
    }
  }
  check('format.range 任何选区都不丢原文结构', missingAnchor === '', missingAnchor)
  /* 只有含 <img> 的那一行需要换行重排，所以最多只该多出 3 行；超过说明块切得太粗 */
  check('format.range 选区外文字不涨行数', growth <= 3, `多出 ${growth} 行`)
  const untouched = await call(router, 'format.range', { root, path: 'src/format-sample.php', content: messyHtml, rangeStart: offsets[0], rangeEnd: offsets[1] - 1 })
  check('format.range 只选第一行时不改其它行', untouched.content.split('\n').slice(1).join('\n') === messyLines.slice(1).join('\n'), JSON.stringify(untouched.content))
  /* 真实项目里最常见的情形：选区「之前」有一行会被 Prettier 展开成多行（长调用/长函数声明）。
   * 差异块一旦跨越选区上边界，之前那种「与选区有交集就整块替换」的取舍会把选区外的那几行
   * 一起换掉 —— 用户看到的就是「我只选了第 3 行，第 2 行却被改了」。这里锁死这条边界。 */
  const beforeExpand = '<?php\n$result = someFunctionCall($firstArgument, $secondArgument, $thirdArgument);\n$selected    =    1;\n'
  const selectedStart = beforeExpand.indexOf('$selected')
  const selectedEnd = beforeExpand.indexOf('\n', selectedStart)
  const expandPicked = await call(router, 'format.range', {
    root,
    path: 'src/format-sample.php',
    content: beforeExpand,
    rangeStart: selectedStart,
    rangeEnd: selectedEnd,
  })
  const expandLines = expandPicked.content.split('\n')
  check(
    'format.range 不因选区前的行被展开而改动它',
    expandLines[1] === '$result = someFunctionCall($firstArgument, $secondArgument, $thirdArgument);',
    JSON.stringify(expandLines[1]),
  )
  check('format.range 选区内仍然完成格式化', expandLines.includes('$selected = 1;'), JSON.stringify(expandPicked.content))
  /* 后缀同样必须逐字不变：整篇替换回编辑器时，选区之后的每一行都不能被顺手重排。 */
  const suffixPicked = await call(router, 'format.range', {
    root,
    path: 'src/format-sample.php',
    content: beforeExpand,
    rangeStart: beforeExpand.indexOf('$result'),
    rangeEnd: beforeExpand.indexOf('\n', beforeExpand.indexOf('$result')),
  })
  const suffixLines = suffixPicked.content.split('\n')
  check(
    'format.range 不改动选区之后的行',
    suffixLines[suffixLines.length - 1] === '' && suffixLines[suffixLines.length - 2] === '$selected    =    1;',
    JSON.stringify(suffixLines.slice(-3)),
  )
  const formatUnknown = await call(router, 'format.document', { root, path: 'src/format-sample.zzz', content: 'x' }).catch((error) => error)
  check('format.document rejects unsupported extension', formatUnknown?.code === 'unsupported-language', String(formatUnknown?.code))
  /* 纯 HTML 的 .php 视图文件（framework 的 resource/default.php 就是这样）：
   * php parser 会原样吐出，改成 html parser 才有真正的缩进。 */
  const pureHtml = '<!DOCTYPE html>\n<html>\n<body>\n<div class="w">\n        <img src="a.png">\n    <p>x</p>\n</div>\n</body>\n</html>\n'
  const formatPureHtml = await call(router, 'format.document', { root, path: 'src/format-sample.php', content: pureHtml })
  check('format.document 对无 PHP 标签的 .php 走 html parser', formatPureHtml.content === '<!DOCTYPE html>\n<html>\n  <body>\n    <div class="w">\n      <img src="a.png" />\n      <p>x</p>\n    </div>\n  </body>\n</html>\n', JSON.stringify(formatPureHtml.content))
  /* blade 必须原样返回：html parser 会重排 @if/@foreach，风险大于收益 */
  const formatBlade = await call(router, 'format.document', { root, path: 'src/format-sample.blade.php', content: '<div>@if(1)x@endif</div>' })
  check('format.document 不动 blade 模板', formatBlade.content === '<div>@if(1)x@endif</div>', JSON.stringify(formatBlade.content))
  const bladePhp = '<div><?php $x=array(1,2); ?></div>'
  const bladePhpDoc = await call(router, 'format.document', { root, path: 'src/format-sample.blade.php', content: bladePhp })
  const bladePhpRange = await call(router, 'format.range', { root, path: 'src/format-sample.blade.php', content: bladePhp, rangeStart: 0, rangeEnd: bladePhp.length })
  check('format 不动含 PHP 的 blade 模板', bladePhpDoc.content === bladePhp && bladePhpRange.content === bladePhp, JSON.stringify(bladePhpDoc.content))
  await call(router, 'fs.delete', { root, path: 'src/format-sample.php' }).catch(() => {})

  console.log('code.tsDefinition')
  await call(router, 'fs.create', { root, path: 'src/tsdef-sample.js', kind: 'file' })
  await call(router, 'fs.write', {
    root,
    path: 'src/tsdef-sample.js',
    content: 'function zzDefinitionTarget() {\n  return 1\n}\nzzDefinitionTarget()\n',
  })
  const tsDefResult = await call(router, 'code.tsDefinition', {
    root,
    path: 'src/tsdef-sample.js',
    line: 4,
    column: 1,
    content: 'function zzDefinitionTarget() {\n  return 1\n}\nzzDefinitionTarget()\n',
  })
  check('tsDefinition resolves local function', tsDefResult.matches.length > 0 && tsDefResult.matches[0].path === 'src/tsdef-sample.js' && tsDefResult.matches[0].line === 1, JSON.stringify(tsDefResult.matches))
  check('tsDefinition lands on function name column', tsDefResult.matches[0].column === 10, JSON.stringify(tsDefResult.matches))
  const tsLibResult = await call(router, 'code.tsDefinition', {
    root,
    path: 'src/tsdef-sample.js',
    line: 1,
    column: 18,
    content: 'const zzParsed = parseInt("42", 10)\n',
  })
  check('tsDefinition resolves builtin to TS lib', tsLibResult.matches.some((item) => item.external === true && String(item.absolutePath || '').includes('/typescript/lib/lib.')), JSON.stringify(tsLibResult.matches))
  const tsLibApi = await call(router, 'code.readTsLib', { absolutePath: tsLibResult.matches.find((item) => item.external === true)?.absolutePath ?? '' })
  check('readTsLib returns d.ts content', typeof tsLibApi.content === 'string' && tsLibApi.content.includes('parseInt') && tsLibApi.language === 'typescript')
  const tsLibByName = await call(router, 'code.readTsLib', { libName: 'lib.es5.d.ts' })
  check('readTsLib by libName', typeof tsLibByName.content === 'string' && tsLibByName.content.includes('parseInt'), String(tsLibByName.content?.length))
  let badLibName = false
  try {
    await call(router, 'code.readTsLib', { libName: '../package.json' })
  } catch (error) {
    badLibName = error.code === 'forbidden'
  }
  check('readTsLib rejects traversal', badLibName)
  await call(router, 'fs.delete', { root, path: 'src/tsdef-sample.js' }).catch(() => {})

  console.log('dev.version')
  const devInfo = await call(router, 'dev.version', {})
  check('dev.version 与 package.json 同步', devInfo.version === pkg.version, JSON.stringify(devInfo).slice(0, 200))

  console.log('git 冲突标记')
  check('冲突判定 UU', git.isConflictStatus('U', 'U', false) === true)
  check('冲突判定 AA / DD', git.isConflictStatus('A', 'A', false) === true && git.isConflictStatus('D', 'D', false) === true)
  check('未跟踪不算冲突', git.isConflictStatus('?', '?', true) === false)
  check('普通改动不算冲突', git.isConflictStatus(' ', 'M', false) === false && git.isConflictStatus('M', ' ', false) === false)

  console.log('fs.search')
  /* 并发调度器：搜索逐文件 stat/readFile 必须并发，否则上万文件串行磁盘操作会拖到 12s */
  let peakConcurrent = 0
  let runningConcurrent = 0
  const bounded = await fs.mapBounded([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4, async (n) => {
    runningConcurrent += 1
    peakConcurrent = Math.max(peakConcurrent, runningConcurrent)
    await new Promise((resolve) => setTimeout(resolve, n % 3 === 0 ? 4 : 1))
    runningConcurrent -= 1
    return n * 2
  })
  check('mapBounded 并发上限生效', peakConcurrent > 1 && peakConcurrent <= 4, String(peakConcurrent))
  check('mapBounded 保留顺序与结果', bounded.join(',') === '2,4,6,8,10,12,14,16,18,20', JSON.stringify(bounded))
  /* 并发读盘不能让完成先后改变上限内的入选顺序 */
  await call(router, 'fs.create', { root, path: 'search-order', kind: 'dir' })
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await call(router, 'fs.create', { root, path: `search-order/${name}`, kind: 'file' })
    await call(router, 'fs.write', { root, path: `search-order/${name}`, content: 'beta\n' })
  }
  const orderedSearch = await call(router, 'fs.search', { root, query: 'beta', options: { include: 'search-order/**', maxFiles: 2 } })
  const orderedPaths = orderedSearch.files.map((file) => file.path)
  check('并发搜索按候选原序消费上限', orderedPaths.join(',') === 'search-order/a.txt,search-order/b.txt', JSON.stringify(orderedPaths))
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await call(router, 'fs.delete', { root, path: `search-order/${name}` }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'search-order', kind: 'dir' }).catch(() => {})
  await call(router, 'fs.create', { root, path: 'search.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'search.txt', content: 'Alpha beta\nBETA gamma\nbeta BETA\n' })
  await call(router, 'fs.create', { root, path: 'node_modules', kind: 'dir' }).catch(() => {})
  await call(router, 'fs.create', { root, path: 'node_modules/hidden.txt', kind: 'file' }).catch(() => {})
  await call(router, 'fs.write', { root, path: 'node_modules/hidden.txt', content: 'beta hidden\n' }).catch(() => {})
  mkdirSync(join(root, '.next-cache'), { recursive: true })
  writeFileSync(join(root, '.next-cache', 'hidden.txt'), 'beta cache\n')
  writeFileSync(join(root, 'binary.exe'), 'beta binary\n')
  /* ⌘P 快速打开的文件清单：只给路径、跳过 node_modules、二次调用走缓存 */
  await call(router, 'fs.create', { root, path: 'open-name.png', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'open-name.png', content: 'png' })
  const quickFiles = await call(router, 'fs.files', { root })
  check('fs.files returns paths', Array.isArray(quickFiles.files) && quickFiles.files.includes('search.txt'), JSON.stringify(quickFiles).slice(0, 200))
  check('fs.files skips node_modules', !quickFiles.files.some((path) => path.startsWith('node_modules/')))
  const quickFilesAgain = await call(router, 'fs.files', { root })
  check('fs.files cached payload shape', quickFilesAgain.total === quickFiles.total && quickFilesAgain.viaGit === quickFiles.viaGit)
  const filesWithImage = quickFiles
  check("fs.files keeps image files (⌘P 能搜到图片)", filesWithImage.files.includes("open-name.png"), JSON.stringify(filesWithImage).slice(0,400))
  await call(router, 'fs.delete', { root, path: 'open-name.png' }).catch(() => {})
  const searchAll = await call(router, 'fs.search', { root, query: 'beta' })
  check('search finds file', searchAll.files.some((file) => file.path === 'search.txt'))
  check('search total (case-insensitive)', searchAll.total === 4, String(searchAll.total))
  check('search excludes node_modules', !searchAll.files.some((file) => file.path.startsWith('node_modules/')))
  check('search 排除前缀缓存目录并跳过二进制扩展名', !searchAll.files.some((file) => file.path.startsWith('.next-cache/')) && !searchAll.files.some((file) => file.path === 'binary.exe'), JSON.stringify(searchAll.files.map((file) => file.path)))
  const searchFile = searchAll.files.find((file) => file.path === 'search.txt')
  check('search line numbers', searchFile.matches[0].line === 1 && searchFile.matches[0].column === 7, JSON.stringify(searchFile.matches[0]))
  const searchCased = await call(router, 'fs.search', { root, query: 'beta', options: { caseSensitive: true } })
  check('search case sensitive', searchCased.total === 2, String(searchCased.total))
  const searchRegex = await call(router, 'fs.search', { root, query: 'b(eta|ETA)', options: { regex: true } })
  check('search regex', searchRegex.total === 4, String(searchRegex.total))
  let badRegex = false
  try {
    await call(router, 'fs.search', { root, query: '([', options: { regex: true } })
  } catch (error) {
    badRegex = error.code === 'bad-regex'
  }
  check('search invalid regex rejected', badRegex)
  await call(router, 'fs.create', { root, path: 'whole.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'whole.txt', content: 'beta betamax\nbetaaxis\n' })
  const searchWhole = await call(router, 'fs.search', { root, query: 'beta', options: { wholeWord: true } })
  const wholeFile = searchWhole.files.find((file) => file.path === 'whole.txt')
  check('search whole word skips substrings', wholeFile !== undefined && wholeFile.matches.length === 1, JSON.stringify(wholeFile?.matches ?? null))
  await call(router, 'fs.delete', { root, path: 'whole.txt' }).catch(() => {})
  await call(router, 'fs.create', { root, path: 'words.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'words.txt', content: '搜索 hello\n世界搜索\n' })
  const searchCjk = await call(router, 'fs.search', { root, query: '搜索', options: { wholeWord: true } })
  const cjkFile = searchCjk.files.find((file) => file.path === 'words.txt')
  check('whole word works for CJK', cjkFile !== undefined && cjkFile.matches.length === 1, JSON.stringify(cjkFile?.matches ?? null))
  await call(router, 'fs.delete', { root, path: 'words.txt' }).catch(() => {})
  await call(router, 'fs.create', { root, path: 'big.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'big.txt', content: `${'x'.repeat(2 * 1024 * 1024 + 10)}\nbeta\n` })
  const bigSearch = await call(router, 'fs.search', { root, query: 'beta' })
  check('search reports skipped large files', bigSearch.skippedLarge >= 1 && !bigSearch.files.some((file) => file.path === 'big.txt'), JSON.stringify({ skippedLarge: bigSearch.skippedLarge }))
  await call(router, 'fs.delete', { root, path: 'big.txt' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'search.txt' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'node_modules' }).catch(() => {})
  rmSync(join(root, '.next-cache'), { recursive: true, force: true })
  rmSync(join(root, 'binary.exe'), { force: true })

  console.log('git.status / stage / commit')
  execFileSync('git', ['init', '-q'], { cwd: projectDir })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: projectDir })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: projectDir })
  /* 固定换行策略，CRLF 补丁用例在 Windows / macOS 上都按字节原样走 */
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: projectDir })
  const status0 = await call(router, 'git.status', { root })
  check('git repo detected', status0.isGit === true)
  check('untracked change listed', status0.changes.some((change) => change.path === 'src/main.ts'), JSON.stringify(status0.changes))
  await call(router, 'git.stage', { root, paths: ['src/main.ts'] })
  const staged = await call(router, 'git.status', { root })
  check('change staged', staged.changes.some((change) => change.path === 'src/main.ts' && change.staged === true), JSON.stringify(staged.changes))
  await call(router, 'git.commit', { root, message: 'feat: selftest' })
  const clean = await call(router, 'git.status', { root })
  check('working tree clean after commit', clean.changes.length === 0, JSON.stringify(clean.changes))
  const log = await call(router, 'git.graph', { root })
  check('commit in graph', log.commits.length === 1 && log.commits[0].subject === 'feat: selftest', JSON.stringify(log.commits[0]))
  const headShow = await call(router, 'git.show', { root, path: 'src/main.ts', rev: 'head' })
  check('git.show HEAD content', headShow.text === 'const answer = 42\n', JSON.stringify(headShow.text))
  const indexShow = await call(router, 'git.show', { root, path: 'src/main.ts', rev: 'index' })
  check('git.show index content', indexShow.text === 'const answer = 42\n', JSON.stringify(indexShow.text))

  /* 真实 git 回归：含 `..` 的合法文件名、中文路径提交详情、rename 取新路径 */
  await call(router, 'fs.create', { root, path: 'src/a..b.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/a..b.txt', content: 'dots\n' })
  await call(router, 'fs.create', { root, path: 'src/中文 文档.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/中文 文档.txt', content: '汉字\n' })
  await call(router, 'git.stage', { root, paths: ['src/a..b.txt', 'src/中文 文档.txt'] })
  await call(router, 'git.commit', { root, message: 'feat: unicode and dots' })
  const dotsShow = await call(router, 'git.show', { root, path: 'src/a..b.txt', rev: 'head' })
  check('git.show accepts filename containing ..', dotsShow.text === 'dots\n' && dotsShow.missing === false, JSON.stringify(dotsShow))
  const dotsCommit = (await call(router, 'git.graph', { root })).commits[0]
  const commitFiles = await call(router, 'git.commitFiles', { root, hash: dotsCommit.hash })
  check('git.commitFiles keeps non-ASCII paths unquoted', commitFiles.files.some((row) => row.path === 'src/中文 文档.txt') && commitFiles.files.some((row) => row.path === 'src/a..b.txt'), JSON.stringify(commitFiles.files))
  execFileSync('git', ['mv', 'src/a..b.txt', 'src/renamed-dots.txt'], { cwd: projectDir })
  const renamedStatus = await call(router, 'git.status', { root })
  check('git.status reports renamed new path', renamedStatus.changes.some((change) => change.path === 'src/renamed-dots.txt' && change.status === 'R'), JSON.stringify(renamedStatus.changes))
  await call(router, 'git.discardAll', { root }).catch(() => {})
  /* discardAll 也必须接受含 `..` 的未跟踪文件名 */
  await call(router, 'fs.create', { root, path: 'src/untracked..dots.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/untracked..dots.txt', content: 'x\n' })
  const dotsDiscardAll = await call(router, 'git.discardAll', { root })
  check('git.discardAll removes filename containing ..', dotsDiscardAll.removed.includes('src/untracked..dots.txt'), JSON.stringify(dotsDiscardAll.removed))

  console.log('git.lineHistory')
  const noHistory = await call(router, 'git.lineHistory', { root, path: 'src/main.ts', start: 1, end: 1 })
  check('lineHistory lists the commit that introduced the line', noHistory.commits.length === 1 && noHistory.commits[0].subject === 'feat: selftest', JSON.stringify(noHistory.commits.map((commit) => commit.subject)))
  check('lineHistory carries the hunk patch', noHistory.commits[0].patch.includes('@@ -0,0 +1,1 @@') && noHistory.commits[0].patch.includes('+const answer = 42'), JSON.stringify(noHistory.commits[0].patch.slice(0, 60)))
  check('lineHistory rewrites workspace-relative path for nested repo', noHistory.path === 'src/main.ts', noHistory.path)
  /* 多提交场景用独立文件，避免改动 main.ts 影响后面的 discard/diff 用例 */
  await call(router, 'fs.create', { root, path: 'src/hist.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/hist.ts', content: 'line one\nline two\n' })
  await call(router, 'git.stage', { root, paths: ['src/hist.ts'] })
  await call(router, 'git.commit', { root, message: 'feat: hist' })
  await call(router, 'fs.write', { root, path: 'src/hist.ts', content: 'line one\nline two changed\n' })
  await call(router, 'git.stage', { root, paths: ['src/hist.ts'] })
  await call(router, 'git.commit', { root, message: 'fix: hist line two' })
  const editedHistory = await call(router, 'git.lineHistory', { root, path: 'src/hist.ts', start: 2, end: 2 })
  check('lineHistory returns every commit touching the range', editedHistory.commits.length === 2 && editedHistory.commits[0].subject === 'fix: hist line two', JSON.stringify(editedHistory.commits.map((commit) => commit.subject)))
  check('lineHistory second commit is the older one', editedHistory.commits[1].subject === 'feat: hist')
  check('lineHistory newest patch has the edited line', editedHistory.commits[0].patch.includes('-line two') && editedHistory.commits[0].patch.includes('+line two changed'), JSON.stringify(editedHistory.commits[0].patch))
  const otherLine = await call(router, 'git.lineHistory', { root, path: 'src/hist.ts', start: 1, end: 1 })
  check('lineHistory scope is the selected range only', otherLine.commits.length === 1 && otherLine.commits[0].subject === 'feat: hist', JSON.stringify(otherLine.commits.map((commit) => commit.subject)))
  const outsideError = await call(router, 'git.lineHistory', { root, path: '../escape.ts', start: 1, end: 1 }).then(() => '').catch((error) => error.code ?? String(error))
  check('lineHistory rejects path outside workspace', outsideError !== '', String(outsideError))
  const unknownPath = await call(router, 'git.lineHistory', { root, path: 'src/nope.ts', start: 1, end: 1 })
  check('lineHistory on unknown path reports git error', unknownPath.commits.length === 0 && unknownPath.error.includes('There is no path'), JSON.stringify(unknownPath.error))
  /* 只提交已暂存改动：未暂存文件不能进 commit */
  await call(router, 'fs.create', { root, path: 'src/staged.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/staged.ts', content: 'export const stagedOnly = 1\n' })
  await call(router, 'fs.create', { root, path: 'src/unstaged.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/unstaged.ts', content: 'export const unstagedOnly = 2\n' })
  await call(router, 'git.stage', { root, paths: ['src/staged.ts'] })
  await call(router, 'git.commit', { root, message: 'feat: staged only' })
  const afterStagedOnly = await call(router, 'git.status', { root })
  check('commit keeps unstaged file out', afterStagedOnly.changes.some((change) => change.path === 'src/unstaged.ts' && change.staged !== true), JSON.stringify(afterStagedOnly.changes))
  check('commit includes staged file', !afterStagedOnly.changes.some((change) => change.path === 'src/staged.ts'), JSON.stringify(afterStagedOnly.changes))
  const stagedOnlyHead = await call(router, 'git.show', { root, path: 'src/staged.ts', rev: 'head' })
  check('staged file in commit', stagedOnlyHead.text === 'export const stagedOnly = 1\n', JSON.stringify(stagedOnlyHead.text))
  const unstagedHead = await call(router, 'git.show', { root, path: 'src/unstaged.ts', rev: 'head' })
  check('unstaged file not in commit', unstagedHead.missing === true)

  /* git.diff 按块暂存 / 取消暂存：只动目标 hunk，陈旧指纹被拒绝 */
  console.log('git.diff / stageHunk')
  const hunkPath = 'src/hunk test.ts'
  const hunkBase = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  await call(router, 'fs.create', { root, path: hunkPath, kind: 'file' })
  await call(router, 'fs.write', { root, path: hunkPath, content: hunkBase })
  await call(router, 'git.stage', { root, paths: [hunkPath] })
  await call(router, 'git.commit', { root, message: 'feat: hunk base' })
  const hunkLines = hunkBase.split('\n')
  hunkLines[1] = 'line 2 edited'
  hunkLines[17] = 'line 18 edited'
  const hunkEdited = hunkLines.join('\n')
  await call(router, 'fs.write', { root, path: hunkPath, content: hunkEdited })
  const diffOne = await call(router, 'git.diff', { root, path: hunkPath })
  check('git.diff returns two hunks with headers and ids', diffOne.hunks.length === 2 && diffOne.hunks.every((hunk) => hunk.header.startsWith('@@ ') && typeof hunk.id === 'string' && hunk.id.length === 40), JSON.stringify(diffOne.hunks))
  check('git.diff no-renames keeps patch applicable', diffOne.patch.includes('--- a/src/hunk test.ts') && diffOne.patch.includes('+++ b/src/hunk test.ts'))
  const firstHunk = diffOne.hunks[0]
  await call(router, 'git.stageHunk', { root, path: hunkPath, staged: false, index: firstHunk.index, header: firstHunk.header, id: firstHunk.id })
  const indexAfterFirst = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  check('stageHunk stages only the selected hunk', indexAfterFirst.text.includes('line 2 edited') && !indexAfterFirst.text.includes('line 18 edited'), JSON.stringify(indexAfterFirst.text.split('\n')))
  const remaining = await call(router, 'git.diff', { root, path: hunkPath })
  check('git.diff reports one remaining worktree hunk', remaining.hunks.length === 1 && remaining.hunks[0].id !== firstHunk.id, JSON.stringify(remaining.hunks))
  let staleCode = ''
  try {
    await call(router, 'git.stageHunk', { root, path: hunkPath, staged: false, index: remaining.hunks[0].index, header: remaining.hunks[0].header, id: firstHunk.id })
  } catch (error) {
    staleCode = error.code
  }
  check('stageHunk rejects a stale hunk fingerprint', staleCode === 'hunk-stale', staleCode)
  let missingIdCode = ''
  try {
    await call(router, 'git.stageHunk', { root, path: hunkPath, staged: false, index: remaining.hunks[0].index, header: remaining.hunks[0].header })
  } catch (error) {
    missingIdCode = error.code
  }
  check('stageHunk rejects a missing hunk fingerprint', missingIdCode === 'hunk-stale', missingIdCode)
  await call(router, 'git.stageHunk', { root, path: hunkPath, staged: false, index: remaining.hunks[0].index, header: remaining.hunks[0].header, id: remaining.hunks[0].id })
  const indexBoth = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  check('stageHunk stages the remaining hunk', indexBoth.text === hunkEdited)
  const stagedDiff = await call(router, 'git.diff', { root, path: hunkPath, staged: true })
  check('staged diff has two hunks for unstaging', stagedDiff.hunks.length === 2, JSON.stringify(stagedDiff.hunks))
  await call(router, 'git.stageHunk', { root, path: hunkPath, staged: true, index: stagedDiff.hunks[0].index, header: stagedDiff.hunks[0].header, id: stagedDiff.hunks[0].id })
  const indexAfterUnstageOne = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  check('unstageHunk restores only the first hunk in index', !indexAfterUnstageOne.text.includes('line 2 edited') && indexAfterUnstageOne.text.includes('line 18 edited'), JSON.stringify(indexAfterUnstageOne.text.split('\n')))
  const stagedRemaining = await call(router, 'git.diff', { root, path: hunkPath, staged: true })
  check('staged diff has one remaining hunk', stagedRemaining.hunks.length === 1)
  await call(router, 'git.stageHunk', { root, path: hunkPath, staged: true, index: stagedRemaining.hunks[0].index, header: stagedRemaining.hunks[0].header, id: stagedRemaining.hunks[0].id })
  const indexRestored = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  check('unstageHunk restores HEAD index when all hunks are undone', indexRestored.text === hunkBase)
  const afterHunkUnstage = await call(router, 'git.status', { root })
  check('worktree keeps both edits after unstaging hunks', afterHunkUnstage.changes.some((change) => change.path === hunkPath && change.staged !== true), JSON.stringify(afterHunkUnstage.changes.filter((change) => change.path === hunkPath)))

  /* 放弃工作树 hunk：只撤回选中的块，索引完全不动；陈旧指纹不落盘 */
  const discardDiff = await call(router, 'git.diff', { root, path: hunkPath })
  check('discardHunk sees both worktree hunks', discardDiff.hunks.length === 2, JSON.stringify(discardDiff.hunks))
  let discardStaleCode = ''
  try {
    await call(router, 'git.discardHunk', { root, path: hunkPath, index: discardDiff.hunks[0].index, header: discardDiff.hunks[0].header, id: '0'.repeat(40) })
  } catch (error) {
    discardStaleCode = error.code
  }
  check('discardHunk rejects a stale hunk fingerprint', discardStaleCode === 'hunk-stale', discardStaleCode)
  check('discardHunk stale leaves worktree untouched', readFileSync(join(projectDir, hunkPath), 'utf8') === hunkEdited)
  await call(router, 'git.discardHunk', { root, path: hunkPath, index: discardDiff.hunks[0].index, header: discardDiff.hunks[0].header, id: discardDiff.hunks[0].id })
  const worktreeAfterDiscard = readFileSync(join(projectDir, hunkPath), 'utf8')
  check('discardHunk reverts only the selected worktree hunk', !worktreeAfterDiscard.includes('line 2 edited') && worktreeAfterDiscard.includes('line 18 edited'), JSON.stringify(worktreeAfterDiscard.split('\n')))
  const indexAfterDiscard = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  check('discardHunk leaves index untouched', indexAfterDiscard.text === hunkBase)
  const discardRemaining = await call(router, 'git.diff', { root, path: hunkPath })
  check('discardHunk leaves the other worktree hunk', discardRemaining.hunks.length === 1, JSON.stringify(discardRemaining.hunks))
  await call(router, 'git.stageHunk', { root, path: hunkPath, staged: false, index: discardRemaining.hunks[0].index, header: discardRemaining.hunks[0].header, id: discardRemaining.hunks[0].id })
  const stagedOne = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  const mixedLines = stagedOne.text.split('\n')
  mixedLines[1] = 'line 2 again'
  await call(router, 'fs.write', { root, path: hunkPath, content: mixedLines.join('\n') })
  const mixedDiff = await call(router, 'git.diff', { root, path: hunkPath })
  check('mixed staged/unstaged diff has one worktree hunk', mixedDiff.hunks.length === 1, JSON.stringify(mixedDiff.hunks))
  await call(router, 'git.discardHunk', { root, path: hunkPath, index: mixedDiff.hunks[0].index, header: mixedDiff.hunks[0].header, id: mixedDiff.hunks[0].id })
  const mixedWorktree = readFileSync(join(projectDir, hunkPath), 'utf8')
  const mixedIndex = await call(router, 'git.show', { root, path: hunkPath, rev: 'index' })
  check('discardHunk restores worktree to staged version and keeps the staged hunk', mixedWorktree === stagedOne.text && mixedIndex.text === stagedOne.text && mixedIndex.text.includes('line 18 edited'), JSON.stringify({ mixedWorktree, mixedIndex: mixedIndex.text }))
  execFileSync('git', ['reset', '-q', 'HEAD', '--', hunkPath], { cwd: projectDir })
  await call(router, 'git.discard', { root, paths: [hunkPath] })

  /* 重命名已暂存后取消暂存：新路径回到工作树，旧路径的删除也必须回退 */
  const renameOld = 'src/rename old.txt'
  const renameNew = 'src/rename new.txt'
  await call(router, 'fs.create', { root, path: renameOld, kind: 'file' })
  await call(router, 'fs.write', { root, path: renameOld, content: 'rename content\n' })
  await call(router, 'git.stage', { root, paths: [renameOld] })
  await call(router, 'git.commit', { root, message: 'feat: rename base' })
  execFileSync('git', ['mv', renameOld, renameNew], { cwd: projectDir })
  const renameStatus = await call(router, 'git.status', { root })
  check('git.status exposes oldPath for a staged rename', renameStatus.changes.some((change) => change.path === renameNew && change.oldPath === renameOld && change.staged === true), JSON.stringify(renameStatus.changes.filter((change) => change.path === renameNew || change.oldPath === renameOld)))
  await call(router, 'git.unstage', { root, paths: [renameNew] })
  const unrenamedStatus = await call(router, 'git.status', { root })
  check('git.unstage on renamed file leaves old deletion unstaged and new path untracked', !unrenamedStatus.changes.some((change) => change.staged === true) && unrenamedStatus.changes.some((change) => change.path === renameNew && change.untracked === true) && unrenamedStatus.changes.some((change) => change.path === renameOld && change.status === 'D' && change.staged !== true) && existsSync(join(projectDir, renameNew)), JSON.stringify(unrenamedStatus.changes.filter((change) => change.path === renameNew || change.oldPath === renameOld || change.path === renameOld)))
  execFileSync('git', ['reset', '-q', 'HEAD', '--', renameOld], { cwd: projectDir })
  rmSync(join(projectDir, renameNew))
  rmSync(join(projectDir, renameOld), { force: true })
  execFileSync('git', ['checkout', '--', renameOld], { cwd: projectDir })
  execFileSync('git', ['rm', '-q', renameOld], { cwd: projectDir })
  execFileSync('git', ['commit', '-q', '-m', 'chore: remove rename fixture'], { cwd: projectDir })

  /* CRLF + 非 ASCII：补丁走字节通道，不能因 UTF-8 解码 / 系统换行策略破坏行尾或把别的块带进索引 */
  const crlfPath = 'src/hunk crlf.txt'
  const crlfBase = Array.from({ length: 16 }, (_, i) => `第 ${i + 1} 行`).join('\r\n') + '\r\n'
  const crlfLines = crlfBase.split('\r\n')
  crlfLines[1] = '第 2 行（已改）'
  crlfLines[14] = '第 15 行（已改）'
  const crlfEdited = crlfLines.join('\r\n')
  await call(router, 'fs.create', { root, path: crlfPath, kind: 'file' })
  await call(router, 'fs.write', { root, path: crlfPath, content: crlfBase })
  await call(router, 'git.stage', { root, paths: [crlfPath] })
  await call(router, 'git.commit', { root, message: 'feat: hunk crlf base' })
  await call(router, 'fs.write', { root, path: crlfPath, content: crlfEdited })
  const crlfDiff = await call(router, 'git.diff', { root, path: crlfPath })
  check('CRLF diff parses two hunks without losing bytes', crlfDiff.hunks.length === 2 && crlfDiff.patch.includes('\r\n'), JSON.stringify(crlfDiff.hunks))
  await call(router, 'git.stageHunk', { root, path: crlfPath, staged: false, index: crlfDiff.hunks[0].index, header: crlfDiff.hunks[0].header, id: crlfDiff.hunks[0].id })
  const crlfIndex = execFileSync('git', ['show', `:${crlfPath}`], { cwd: projectDir }).toString('utf8')
  const crlfExpectedFirst = crlfBase.replace('第 2 行', '第 2 行（已改）')
  check('CRLF stageHunk stages one hunk and preserves CRLF + UTF-8', crlfIndex === crlfExpectedFirst, JSON.stringify(crlfIndex))
  const crlfRemainingDiff = await call(router, 'git.diff', { root, path: crlfPath })
  check('CRLF remaining worktree diff has one hunk', crlfRemainingDiff.hunks.length === 1, JSON.stringify(crlfRemainingDiff.hunks))
  await call(router, 'git.discardHunk', { root, path: crlfPath, index: crlfRemainingDiff.hunks[0].index, header: crlfRemainingDiff.hunks[0].header, id: crlfRemainingDiff.hunks[0].id })
  const crlfWorktree = readFileSync(join(projectDir, crlfPath), 'utf8')
  check('CRLF discardHunk reverts only worktree hunk preserving CRLF + UTF-8', crlfWorktree === crlfExpectedFirst, JSON.stringify(crlfWorktree))
  const crlfIndexAfterDiscard = execFileSync('git', ['show', `:${crlfPath}`], { cwd: projectDir }).toString('utf8')
  check('CRLF discardHunk leaves index untouched', crlfIndexAfterDiscard === crlfExpectedFirst)
  execFileSync('git', ['reset', '-q', 'HEAD', '--', crlfPath], { cwd: projectDir })
  execFileSync('git', ['checkout', '--', crlfPath], { cwd: projectDir })

  /* 多仓库：工作区根目录仓库 + 子目录仓库分别检测、分别提交 */
  const nestedRepo = join(projectDir, 'nested-lib')
  mkdirSync(nestedRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: nestedRepo })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: nestedRepo })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: nestedRepo })
  writeFileSync(join(nestedRepo, 'index.ts'), 'export const nested = 1\n')
  execFileSync('git', ['add', '.'], { cwd: nestedRepo })
  execFileSync('git', ['commit', '-qm', 'init nested'], { cwd: nestedRepo })
  const repoList = await call(router, 'git.repos', { root })
  check('git.repos lists root repo', repoList.repos.some((repo) => repo.rel === '' && repo.isRoot === true), JSON.stringify(repoList.repos.map((repo) => repo.rel)))
  check('git.repos lists direct child repo', repoList.repos.some((repo) => repo.rel === 'nested-lib'), JSON.stringify(repoList.repos.map((repo) => repo.rel)))
  const nested = repoList.repos.find((repo) => repo.rel === 'nested-lib')
  const nestedStatus = await call(router, 'git.status', { root, repo: nested.path })
  check('nested repo status isolated', nestedStatus.isGit === true && nestedStatus.changes.length === 0, JSON.stringify(nestedStatus.changes))
  writeFileSync(join(nestedRepo, 'index.ts'), 'export const nested = 2\n')
  const nestedDirty = await call(router, 'git.status', { root, repo: nested.path })
  check('nested repo shows own change', nestedDirty.changes.some((change) => change.path === 'index.ts'), JSON.stringify(nestedDirty.changes))
  await call(router, 'git.stage', { root, repo: nested.path, paths: ['index.ts'] })
  await call(router, 'git.commit', { root, repo: nested.path, message: 'nested change' })
  const nestedClean = await call(router, 'git.status', { root, repo: nested.path })
  check('nested repo commits independently', nestedClean.changes.length === 0, JSON.stringify(nestedClean.changes))
  const rootStillDirty = await call(router, 'git.status', { root })
  check('root repo unaffected by nested commit', rootStillDirty.isGit === true && !rootStillDirty.changes.some((change) => change.path === 'nested-lib/index.ts'), JSON.stringify(rootStillDirty.changes))
  let outsideRepoRejected = false
  try {
    await call(router, 'git.status', { root, repo: join(sandbox, 'outside-repo') })
  } catch (error) {
    outsideRepoRejected = error.code === 'bad-request'
  }
  check('git rejects repo outside workspace', outsideRepoRejected)

  /* 嵌套仓库文件的按行历史：仓库根由文件路径自己推导，不用前端传 repo */
  const nestedHistory = await call(router, 'git.lineHistory', { root, path: 'nested-lib/index.ts', start: 1, end: 1 })
  check('lineHistory resolves nested repo root from path', nestedHistory.path === 'index.ts', JSON.stringify(nestedHistory.path))
  check('lineHistory returns nested repo commits', nestedHistory.commits.length === 2 && nestedHistory.commits[0].subject === 'nested change', JSON.stringify(nestedHistory.commits.map((commit) => commit.subject)))

  /* 撤回提交（RED）：detached HEAD 指向根提交时不得删除 .git/HEAD 文件 */
  const undoRepo = join(sandbox, 'undo-detached')
  mkdirSync(undoRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: undoRepo })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: undoRepo })
  execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: undoRepo })
  writeFileSync(join(undoRepo, 'root.txt'), 'root\n')
  execFileSync('git', ['add', '.'], { cwd: undoRepo })
  execFileSync('git', ['commit', '-qm', 'root commit'], { cwd: undoRepo })
  const rootSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: undoRepo }).toString('utf8').trim()
  execFileSync('git', ['checkout', '-q', '--detach', rootSha], { cwd: undoRepo })
  const undoOpened = (await call(router, 'project.open', { path: undoRepo })).root
  let undoCode = ''
  try {
    await call(router, 'git.undoLastCommit', { root: undoOpened })
  } catch (error) {
    undoCode = error.code ?? String(error)
  }
  check('undoLastCommit on detached root commit reports failure', undoCode !== '', undoCode)
  check('undoLastCommit on detached root keeps .git/HEAD intact', existsSync(join(undoRepo, '.git', 'HEAD')), 'HEAD deleted')

  /* 未跟踪新文件：还原 = 删除文件；已跟踪文件：还原 = 恢复 HEAD 内容 */
  await call(router, 'fs.create', { root, path: 'src/temp-untracked.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/temp-untracked.ts', content: 'temporary\n' })
  const untrackedBefore = await call(router, 'git.status', { root })
  check('untracked file listed', untrackedBefore.changes.some((change) => change.path === 'src/temp-untracked.ts' && change.untracked === true), JSON.stringify(untrackedBefore.changes))
  const discardedUntracked = await call(router, 'git.discard', { root, paths: ['src/temp-untracked.ts'] })
  check('discard reports removed untracked', Array.isArray(discardedUntracked.removed) && discardedUntracked.removed.includes('src/temp-untracked.ts'), JSON.stringify(discardedUntracked.removed))
  let untrackedGone = false
  try {
    await call(router, 'fs.read', { root, path: 'src/temp-untracked.ts' })
  } catch {
    untrackedGone = true
  }
  const untrackedAfter = await call(router, 'git.status', { root })
  check('discard deletes untracked file', untrackedGone && !untrackedAfter.changes.some((change) => change.path === 'src/temp-untracked.ts'))
  const trackedDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'changed locally\n', expectedRevision: trackedDoc.revision })
  await call(router, 'git.discard', { root, paths: ['src/main.ts'] })
  const restoredDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('discard restores tracked file to HEAD', restoredDoc.content === 'const answer = 42\n', JSON.stringify(restoredDoc.content))

  /* 未跟踪分支：项目内指向外部的目录软链必须拒绝，外部真实文件不能被移走 */
  const discardOutsideDir = join(sandbox, 'discard-outside-dir')
  mkdirSync(discardOutsideDir, { recursive: true })
  const discardVictim = join(discardOutsideDir, 'victim.txt')
  writeFileSync(discardVictim, 'keep me\n')
  const discardOutsideLink = join(root, 'discard-outside-link')
  symlinkSync(discardOutsideDir, discardOutsideLink, process.platform === 'win32' ? 'junction' : 'dir')
  /* 越界项改为「跳过并上报」：单条不再 400，外部真实文件保持不动 */
  const discardOutside = await call(router, 'git.discard', { root, paths: ['discard-outside-link/victim.txt'] })
  const outsideSkipped = Array.isArray(discardOutside.skipped) && discardOutside.skipped.includes('discard-outside-link/victim.txt')
  check('git.discard 跳过经外部目录软链触达的未跟踪文件且不移走外部文件', outsideSkipped && readFileSync(discardVictim, 'utf8') === 'keep me\n', JSON.stringify({ skipped: outsideSkipped, exists: existsSync(discardVictim) }))
  /* 合法项照常还原/移走，越界项只记进 skipped，不整批失败 */
  const discardBatchKeep = join(root, 'src', 'discard-batch-keep.txt')
  writeFileSync(discardBatchKeep, 'keep me\n')
  const discardBatch = await call(router, 'git.discard', { root, paths: ['src/discard-batch-keep.txt', 'discard-outside-link/victim.txt'] })
  check('git.discard 批量遇到越界项只跳过并处理合法项', Array.isArray(discardBatch.removed) && discardBatch.removed.includes('src/discard-batch-keep.txt') && Array.isArray(discardBatch.skipped) && discardBatch.skipped.includes('discard-outside-link/victim.txt') && readFileSync(discardVictim, 'utf8') === 'keep me\n', JSON.stringify(discardBatch))
  rmSync(discardBatchKeep, { force: true })
  rmSync(discardOutsideLink, { force: true })
  rmSync(discardOutsideDir, { recursive: true, force: true })

  /* 撤销全部：未跟踪新文件删除 + 已跟踪改动还原 */
  await call(router, 'fs.create', { root, path: 'src/temp-all.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/temp-all.ts', content: 'to be removed\n' })
  const allDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'local edit\n', expectedRevision: allDoc.revision })
  const discardedAll = await call(router, 'git.discardAll', { root })
  check('discardAll reports removed untracked', Array.isArray(discardedAll.removed) && discardedAll.removed.includes('src/temp-all.ts'), JSON.stringify(discardedAll.removed))
  let allUntrackedGone = false
  try {
    await call(router, 'fs.read', { root, path: 'src/temp-all.ts' })
  } catch {
    allUntrackedGone = true
  }
  const restoredMain = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('discardAll deletes untracked files', allUntrackedGone)
  check('discardAll restores tracked files', restoredMain.content === 'const answer = 42\n', JSON.stringify(restoredMain.content))

  /* 远端分支：列出远端分支，并能从远端分支切出本地跟踪分支 */
  const bareRemote = join(sandbox, 'origin.git')
  execFileSync('git', ['init', '--bare', '-q', bareRemote], { cwd: sandbox })
  execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: projectDir })
  const baseBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectDir, encoding: 'utf8' }).trim()
  execFileSync('git', ['push', '-q', 'origin', baseBranch], { cwd: projectDir })
  execFileSync('git', ['branch', 'feature-remote'], { cwd: projectDir })
  execFileSync('git', ['push', '-q', 'origin', 'feature-remote'], { cwd: projectDir })
  execFileSync('git', ['branch', '-D', 'feature-remote'], { cwd: projectDir })
  const branchList = await call(router, 'git.branches', { root })
  check('git.branches lists remote branches', branchList.remotes.some((branch) => branch.name === 'origin/feature-remote'), JSON.stringify(branchList.remotes.map((branch) => branch.name)))
  await call(router, 'git.checkout', { root, branch: 'origin/feature-remote', remote: true })
  const trackedBranches = await call(router, 'git.branches', { root })
  check('checkout remote creates tracking branch', trackedBranches.branches.some((branch) => branch.name === 'feature-remote' && branch.current === true), JSON.stringify(trackedBranches.branches))
  await call(router, 'git.checkout', { root, branch: baseBranch })

  /* 分支重命名 / 删除：当前分支禁删、未合并需 force、不覆盖同名分支 */
  console.log('git.renameBranch / git.deleteBranch')
  await call(router, 'git.createBranch', { root, name: 'branch-old' })
  await call(router, 'git.renameBranch', { root, oldName: 'branch-old', newName: 'branch-new' })
  const renamedBranches = await call(router, 'git.branches', { root })
  check('renameBranch renames current branch', renamedBranches.branches.some((branch) => branch.name === 'branch-new' && branch.current === true) && !renamedBranches.branches.some((branch) => branch.name === 'branch-old'), JSON.stringify(renamedBranches.branches))
  let deleteCurrentCode = ''
  try {
    await call(router, 'git.deleteBranch', { root, name: 'branch-new' })
  } catch (error) {
    deleteCurrentCode = error.code ?? String(error)
  }
  check('deleteBranch refuses current branch', deleteCurrentCode === 'branch-current')
  const renameDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'branch-only commit\n', expectedRevision: renameDoc.revision })
  await call(router, 'git.stage', { root, paths: ['src/main.ts'] })
  await call(router, 'git.commit', { root, message: 'feat: branch only' })
  await call(router, 'git.checkout', { root, branch: baseBranch })
  let unmergedMessage = ''
  try {
    await call(router, 'git.deleteBranch', { root, name: 'branch-new' })
  } catch (error) {
    unmergedMessage = String(error.message ?? error)
  }
  const stillThere = await call(router, 'git.branches', { root })
  check('deleteBranch keeps unmerged branch without force', unmergedMessage.includes('not fully merged') && stillThere.branches.some((branch) => branch.name === 'branch-new'), unmergedMessage)
  await call(router, 'git.deleteBranch', { root, name: 'branch-new', force: true })
  const branchesAfterDelete = await call(router, 'git.branches', { root })
  check('deleteBranch force removes unmerged branch', !branchesAfterDelete.branches.some((branch) => branch.name === 'branch-new'), JSON.stringify(branchesAfterDelete.branches))
  execFileSync('git', ['branch', 'dup-a'], { cwd: projectDir })
  execFileSync('git', ['branch', 'dup-b'], { cwd: projectDir })
  let renameExistsCode = ''
  try {
    await call(router, 'git.renameBranch', { root, oldName: 'dup-a', newName: 'dup-b' })
  } catch (error) {
    renameExistsCode = error.code ?? String(error)
  }
  const dupBranches = await call(router, 'git.branches', { root })
  check('renameBranch refuses existing target', renameExistsCode === 'branch-exists' && dupBranches.branches.some((branch) => branch.name === 'dup-a') && dupBranches.branches.some((branch) => branch.name === 'dup-b'), renameExistsCode)
  let renameInvalidCode = ''
  try {
    await call(router, 'git.renameBranch', { root, oldName: 'dup-a', newName: 'bad name' })
  } catch (error) {
    renameInvalidCode = error.code ?? String(error)
  }
  check('renameBranch rejects invalid name', renameInvalidCode === 'branch-invalid', renameInvalidCode)
  let renameMissingCode = ''
  try {
    await call(router, 'git.renameBranch', { root, oldName: 'no-such-branch', newName: 'x-branch' })
  } catch (error) {
    renameMissingCode = error.code ?? String(error)
  }
  check('renameBranch rejects missing source', renameMissingCode === 'branch-missing', renameMissingCode)
  execFileSync('git', ['branch', '-D', 'dup-a', 'dup-b'], { cwd: projectDir })

  /* stash：只收已跟踪改动；列表 / 弹出 / 丢弃按 stash ref 精确操作 */
  console.log('git.stashList / stashPush / stashPop / stashDrop')
  const baseMain = (await call(router, 'git.show', { root, path: 'src/main.ts', rev: 'head' })).text
  const nothingToStash = await call(router, 'git.stashPush', { root })
  check('stashPush on clean tree reports nothing stashed', nothingToStash.ok === true && nothingToStash.stashed === false, JSON.stringify(nothingToStash))
  await call(router, 'fs.create', { root, path: 'src/stash-untracked.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/stash-untracked.txt', content: 'keep untracked\n' })
  const stashDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'stash edit\n', expectedRevision: stashDoc.revision })
  const pushed = await call(router, 'git.stashPush', { root, message: 'selftest stash one' })
  check('stashPush saves tracked change', pushed.ok === true && pushed.stashed === true, JSON.stringify(pushed))
  const stashedMain = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('worktree restored after stashPush', stashedMain.content === baseMain, JSON.stringify(stashedMain.content))
  const untrackedKept = await call(router, 'fs.read', { root, path: 'src/stash-untracked.txt' })
  check('stashPush leaves untracked file in worktree', untrackedKept.content === 'keep untracked\n', JSON.stringify(untrackedKept.content))
  const listOne = await call(router, 'git.stashList', { root })
  check('stashList returns ref, hash and message', listOne.stashes.length === 1 && listOne.stashes[0].ref === 'stash@{0}' && /^[0-9a-f]{40}$/.test(listOne.stashes[0].hash) && listOne.stashes[0].message.includes('selftest stash one'), JSON.stringify(listOne.stashes))
  await call(router, 'git.stashPop', { root, ref: listOne.stashes[0].ref, hash: listOne.stashes[0].hash })
  const poppedMain = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('stashPop restores content and drops entry', poppedMain.content === 'stash edit\n' && (await call(router, 'git.stashList', { root })).stashes.length === 0, JSON.stringify(poppedMain.content))
  await call(router, 'git.stashPush', { root, message: 'first' })
  const stashEditDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'second edit\n', expectedRevision: stashEditDoc.revision })
  await call(router, 'git.stashPush', { root, message: 'second' })
  const listTwo = await call(router, 'git.stashList', { root })
  check('stashList is newest first', listTwo.stashes.length === 2 && listTwo.stashes[0].message.includes('second') && listTwo.stashes[1].message.includes('first'), JSON.stringify(listTwo.stashes))
  let staleStashCode = ''
  try {
    await call(router, 'git.stashDrop', { root, ref: listTwo.stashes[1].ref, hash: listTwo.stashes[0].hash })
  } catch (error) {
    staleStashCode = error.code ?? String(error)
  }
  const afterStaleStash = await call(router, 'git.stashList', { root })
  check('stashDrop rejects mismatched hash without changing list', staleStashCode === 'stash-stale' && afterStaleStash.stashes.length === 2 && afterStaleStash.stashes.every((item, index) => item.hash === listTwo.stashes[index].hash), JSON.stringify({ staleStashCode, stashes: afterStaleStash.stashes }))
  await call(router, 'git.stashDrop', { root, ref: listTwo.stashes[1].ref, hash: listTwo.stashes[1].hash })
  const listAfterDrop = await call(router, 'git.stashList', { root })
  check('stashDrop removes only the selected entry', listAfterDrop.stashes.length === 1 && listAfterDrop.stashes[0].message.includes('second'), JSON.stringify(listAfterDrop.stashes))
  await call(router, 'git.stashPop', { root, ref: listAfterDrop.stashes[0].ref, hash: listAfterDrop.stashes[0].hash })
  const secondMain = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('stashPop restores latest remaining entry', secondMain.content === 'second edit\n' && (await call(router, 'git.stashList', { root })).stashes.length === 0, JSON.stringify(secondMain.content))
  let badStashRefCode = ''
  try {
    await call(router, 'git.stashDrop', { root, ref: '--all' })
  } catch (error) {
    badStashRefCode = error.code ?? String(error)
  }
  check('stash routes reject non-stash refs', badStashRefCode === 'bad-request', badStashRefCode)
  await call(router, 'git.discard', { root, paths: ['src/main.ts'] })
  await call(router, 'git.discard', { root, paths: ['src/stash-untracked.txt'] })
  const restoredBase = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('stash tests leave worktree clean', restoredBase.content === baseMain && (await call(router, 'git.stashList', { root })).stashes.length === 0, JSON.stringify(restoredBase.content))

  const gitSearch = await call(router, 'fs.search', { root, query: 'answer' })
  check('search uses git file list', gitSearch.viaGit === true, String(gitSearch.viaGit))
  check('search finds committed file', gitSearch.files.some((file) => file.path === 'src/main.ts'))
  console.log('fs.replace')
  await call(router, 'fs.create', { root, path: 'replace.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo FOO foo\n' })
  const replaced = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'bar', paths: ['replace.txt'] })
  check('replace count (case-insensitive)', replaced.replacedCount === 3, String(replaced.replacedCount))
  const replacedDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace wrote file', replacedDoc.content === 'bar bar bar\n', JSON.stringify(replacedDoc.content))
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'v1.2 v3.4\n', expectedRevision: replacedDoc.revision })
  const regexReplaced = await call(router, 'fs.replace', {
    root,
    query: 'v(\\d)\\.(\\d)',
    replacement: 'v$1-$2',
    options: { regex: true },
    paths: ['replace.txt'],
  })
  check('replace regex groups', regexReplaced.replacedCount === 2, String(regexReplaced.replacedCount))
  const regexDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace regex result', regexDoc.content === 'v1-2 v3-4\n', JSON.stringify(regexDoc.content))
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'abc\n', expectedRevision: regexDoc.revision })
  const literalDollar = await call(router, 'fs.replace', { root, query: 'abc', replacement: '$1', paths: ['replace.txt'] })
  const dollarDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('literal replacement keeps $', literalDollar.replacedCount === 1 && dollarDoc.content === '$1\n', JSON.stringify(dollarDoc.content))
  /* 单条替换与批量替换必须同一语义：字面模式下 $& 不展开 */
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo\n', expectedRevision: dollarDoc.revision })
  const singleDollar = await call(router, 'fs.replace', {
    root,
    query: 'foo',
    replacement: '$&',
    target: { path: 'replace.txt', line: 1, column: 1 },
  })
  const singleDollarDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('single literal replacement keeps $&', singleDollar.replacedCount === 1 && singleDollarDoc.content === '$&\n', JSON.stringify(singleDollarDoc.content))
  /* 被「忽略」的匹配跳过，确认数 = 实际改动数 */
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo foo\n', expectedRevision: singleDollarDoc.revision })
  const skipIgnored = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'x', paths: ['replace.txt'], dismissed: ['replace.txt:1:1'] })
  const skipIgnoredDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace skips dismissed match', skipIgnored.replacedCount === 1 && skipIgnoredDoc.content === 'foo x\n', JSON.stringify(skipIgnoredDoc.content))
  writeFileSync(join(root, 'many.txt'), `${Array.from({ length: 60 }, (_, index) => `x${index}`).join(' ')}\n`)
  const capped = await call(router, 'fs.replace', { root, query: 'x', replacement: 'y', paths: ['many.txt'] })
  const cappedDoc = await call(router, 'fs.read', { root, path: 'many.txt' })
  check('fs.replace 批量替换不超过搜索面板每文件 50 个匹配的上限', capped.replacedCount === 50 && (cappedDoc.content.match(/y\d+/g) ?? []).length === 50 && cappedDoc.content.includes('x59'), JSON.stringify({ replacedCount: capped.replacedCount, tail: cappedDoc.content.slice(-12) }))
  const dismissedMany = [1, 4, 7, 10, 13].map((column) => `many2.txt:1:${column}`)
  writeFileSync(join(root, 'many2.txt'), `${Array.from({ length: 60 }, (_, index) => `x${index}`).join(' ')}\n`)
  const cappedDismissed = await call(router, 'fs.replace', { root, query: 'x', replacement: 'y', paths: ['many2.txt'], dismissed: dismissedMany })
  const cappedDismissedDoc = await call(router, 'fs.read', { root, path: 'many2.txt' })
  check('fs.replace 忽略项不占每文件 50 配额，不替换用户未看见的第 51 个之后', cappedDismissed.replacedCount === 45 && (cappedDismissedDoc.content.match(/y\d+/g) ?? []).length === 45 && cappedDismissedDoc.content.includes('x55') && cappedDismissedDoc.content.includes('x0'), JSON.stringify({ replacedCount: cappedDismissed.replacedCount, tail: cappedDismissedDoc.content.slice(-12) }))
  const skipIgnoredSingle = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'y', target: { path: 'replace.txt', line: 1, column: 1 }, dismissed: ['replace.txt:1:1'] })
  const skipIgnoredSingleDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('single replace skips dismissed target', skipIgnoredSingle.replacedCount === 0 && skipIgnoredSingle.stale === true && skipIgnoredSingleDoc.content === 'foo x\n', JSON.stringify(skipIgnoredSingle))
  /* Git 索引里的文件名大小写可能与磁盘不同（大小写不敏感文件系统上改名常见），忽略项仍须生效。 */
  const aliasDismissed = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'z', target: { path: 'replace.txt', line: 1, column: 1 }, dismissed: ['REPLACE.TXT:1:1'] })
  const aliasDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  const caseInsensitiveFs = process.platform === 'darwin' || process.platform === 'win32'
  check('replace 忽略项按真实路径匹配（大小写别名）', caseInsensitiveFs
    ? aliasDismissed.replacedCount === 0 && aliasDismissed.stale === true && aliasDoc.content === 'foo x\n'
    : aliasDismissed.replacedCount === 1 && aliasDoc.content === 'z x\n', JSON.stringify({ result: aliasDismissed, doc: aliasDoc.content }))
  if (!caseInsensitiveFs) await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo x\n', expectedRevision: aliasDoc.revision })
  /* 非 UTF-8 文件不替换，避免整篇按 utf8 写回变乱码 */
  writeFileSync(join(root, 'gbk.txt'), Buffer.from([0x61, 0xc4, 0xe3, 0x0a]))
  const gbkReplace = await call(router, 'fs.replace', { root, query: 'a', replacement: 'z', paths: ['gbk.txt'] })
  check('replace refuses non-utf8', gbkReplace.replacedCount === 0 && gbkReplace.replacedFiles.length === 0, JSON.stringify(gbkReplace))
  let emptyRegexRejected = false
  try {
    await call(router, 'fs.replace', { root, query: 'a*', replacement: 'x', options: { regex: true }, paths: ['replace.txt'] })
  } catch (error) {
    emptyRegexRejected = error.code === 'bad-regex'
  }
  check('replace rejects empty-matching regex', emptyRegexRejected)
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo FOO Foo\n', expectedRevision: skipIgnoredDoc.revision })
  const cased = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'bar', options: { preserveCase: true }, paths: ['replace.txt'] })
  const casedDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace preserve case', cased.replacedCount === 3 && casedDoc.content === 'bar BAR Bar\n', JSON.stringify(casedDoc.content))
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'one two two\n', expectedRevision: casedDoc.revision })
  const single = await call(router, 'fs.replace', { root, query: 'two', replacement: 'X', target: { path: 'replace.txt', line: 1, column: 5 } })
  const singleDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace single match by line/column', single.replacedCount === 1 && singleDoc.content === 'one X two\n', JSON.stringify(singleDoc.content))
  const stale = await call(router, 'fs.replace', { root, query: 'two', replacement: 'Y', target: { path: 'replace.txt', line: 1, column: 50 } })
  check('replace single stale target', stale.replacedCount === 0 && stale.stale === true)
  /* 文件在搜索与点替换之间被外部改过：同 line:column 已换成另一段正则命中，必须按匹配原文判过期，不能盲替换 */
  writeFileSync(join(root, 'replace.txt'), 'one three\n')
  const staleText = await call(router, 'fs.replace', { root, query: '\\w+', options: { regex: true }, replacement: 'Q', target: { path: 'replace.txt', line: 1, column: 5, text: 'two' } })
  check('replace single stale match text is rejected', staleText.replacedCount === 0 && staleText.stale === true && readFileSync(join(root, 'replace.txt'), 'utf8') === 'one three\n', JSON.stringify(staleText))
  await call(router, 'fs.create', { root, path: 'anchor.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'anchor.txt', content: 'const a = 1;\r\nconst b = 2;\r\n' })
  const anchorOptions = { regex: true }
  const anchorSearch = await call(router, 'fs.search', { root, query: '^const (.) = (\\d);$', options: anchorOptions, paths: ['anchor.txt'] })
  const anchorBatch = await call(router, 'fs.replace', { root, query: '^const (.) = (\\d);$', replacement: 'let $1 = $2;', options: anchorOptions, paths: ['anchor.txt'] })
  const anchorDoc = await call(router, 'fs.read', { root, path: 'anchor.txt' })
  check('replace 批量正则 ^/$ 按行匹配且保留 CRLF', anchorSearch.total === 2 && anchorBatch.replacedCount === 2 && anchorDoc.content === 'let a = 1;\r\nlet b = 2;\r\n', JSON.stringify({ search: anchorSearch.total, batch: anchorBatch, content: anchorDoc.content }))
  const anchorSingle = await call(router, 'fs.replace', { root, query: '^let (.) = (\\d);$', replacement: 'var $1 = $2;', options: anchorOptions, target: { path: 'anchor.txt', line: 2, column: 1 } })
  const anchorSingleDoc = await call(router, 'fs.read', { root, path: 'anchor.txt' })
  check('replace 单点正则 ^/$ 命中第二行且保留 CRLF', anchorSingle.replacedCount === 1 && anchorSingleDoc.content === 'let a = 1;\r\nvar b = 2;\r\n', JSON.stringify({ single: anchorSingle, content: anchorSingleDoc.content }))
  await call(router, 'fs.create', { root, path: 'inc.md', kind: 'file' })
  await call(router, 'fs.create', { root, path: 'inc.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'inc.md', content: 'ZzIncToken here\n' })
  await call(router, 'fs.write', { root, path: 'inc.txt', content: 'ZzIncToken here\n' })
  const includeSearch = await call(router, 'fs.search', { root, query: 'ZzIncToken', options: { include: '*.md' } })
  check('search include filter', includeSearch.files.length === 1 && includeSearch.files[0].path === 'inc.md', JSON.stringify(includeSearch.files.map((file) => file.path)))
  const excludeSearch = await call(router, 'fs.search', { root, query: 'ZzIncToken', options: { exclude: '*.md' } })
  check('search exclude filter', excludeSearch.files.length === 1 && excludeSearch.files[0].path === 'inc.txt', JSON.stringify(excludeSearch.files.map((file) => file.path)))
  const includeReplace = await call(router, 'fs.replace', { root, query: 'ZzIncToken', replacement: 'Included', options: { include: '*.md' } })
  const incMd = await call(router, 'fs.read', { root, path: 'inc.md' })
  const incTxt = await call(router, 'fs.read', { root, path: 'inc.txt' })
  check('replace include filter', includeReplace.replacedCount === 1 && incMd.content === 'Included here\n' && incTxt.content === 'ZzIncToken here\n', JSON.stringify([incMd.content, incTxt.content]))
  await call(router, 'fs.delete', { root, path: 'inc.md' })
  await call(router, 'fs.delete', { root, path: 'inc.txt' })
  await call(router, 'fs.delete', { root, path: 'replace.txt' })
  /* 软链搜索/替换：解析后必须在项目内；替换写回真实目标并保留软链与权限 */
  const symlinkOutsideDir = join(sandbox, 'symlink-outside-target')
  mkdirSync(symlinkOutsideDir, { recursive: true })
  const outsideSecret = join(symlinkOutsideDir, 'secret.txt')
  writeFileSync(outsideSecret, 'ZzLinkToken outside\n')
  const symlinkReal = join(root, 'symlink-real.txt')
  writeFileSync(symlinkReal, 'ZzLinkToken inside\n')
  /* Windows 创建文件软链需要开发者模式/管理员权限，chmod 也不映射 POSIX 权限位；POSIX 平台跑完整断言。 */
  if (process.platform !== 'win32') {
  chmodSync(symlinkReal, 0o755)
  symlinkSync(outsideSecret, join(root, 'symlink-external.txt'))
  symlinkSync('symlink-real.txt', join(root, 'symlink-internal.txt'))
  const symlinkSearch = await call(router, 'fs.search', { root, query: 'ZzLinkToken' })
  const symlinkSearchPaths = symlinkSearch.files.map((file) => file.path)
  check('fs.search 跳过指向项目外的软链', !symlinkSearchPaths.includes('symlink-external.txt'), JSON.stringify(symlinkSearchPaths))
  check('fs.search 仍可搜索项目内软链与真实文件', symlinkSearchPaths.includes('symlink-internal.txt') && symlinkSearchPaths.includes('symlink-real.txt'), JSON.stringify(symlinkSearchPaths))
  const symlinkReplace = await call(router, 'fs.replace', { root, query: 'ZzLinkToken', replacement: 'ZzLinkDone' })
  check('fs.replace 跳过指向项目外的软链且不改外部文件', !symlinkReplace.replacedFiles.includes('symlink-external.txt') && readFileSync(outsideSecret, 'utf8') === 'ZzLinkToken outside\n', JSON.stringify(symlinkReplace))
  check('fs.replace 写回软链真实目标并保留软链与权限', lstatSync(join(root, 'symlink-internal.txt')).isSymbolicLink() && lstatSync(join(root, 'symlink-external.txt')).isSymbolicLink() && readFileSync(symlinkReal, 'utf8') === 'ZzLinkDone inside\n' && (statSync(symlinkReal).mode & 0o777) === 0o755, JSON.stringify({ internalLink: lstatSync(join(root, 'symlink-internal.txt')).isSymbolicLink(), externalLink: lstatSync(join(root, 'symlink-external.txt')).isSymbolicLink(), content: readFileSync(symlinkReal, 'utf8'), mode: (statSync(symlinkReal).mode & 0o777).toString(8) }))
  writeFileSync(symlinkReal, 'ZzLinkSingle inside\n')
  chmodSync(symlinkReal, 0o755)
  const symlinkSingle = await call(router, 'fs.replace', { root, query: 'ZzLinkSingle', replacement: 'ZzLinkSingleDone', target: { path: 'symlink-internal.txt', line: 1, column: 1 } })
  check('fs.replace 单点替换经内部软链仍保留软链与权限', symlinkSingle.replacedCount === 1 && lstatSync(join(root, 'symlink-internal.txt')).isSymbolicLink() && readFileSync(symlinkReal, 'utf8') === 'ZzLinkSingleDone inside\n' && (statSync(symlinkReal).mode & 0o777) === 0o755, JSON.stringify({ count: symlinkSingle.replacedCount, link: lstatSync(join(root, 'symlink-internal.txt')).isSymbolicLink(), content: readFileSync(symlinkReal, 'utf8'), mode: (statSync(symlinkReal).mode & 0o777).toString(8) }))
  const externalTarget = await call(router, 'fs.replace', { root, query: 'ZzLinkToken', replacement: 'pwn', target: { path: 'symlink-external.txt', line: 1, column: 1 } })
  check('fs.replace 指定外部软链目标被跳过且不改外部文件', externalTarget.replacedCount === 0 && externalTarget.stale === true && externalTarget.replacedFiles.length === 0 && readFileSync(outsideSecret, 'utf8') === 'ZzLinkToken outside\n', JSON.stringify({ result: externalTarget, outside: readFileSync(outsideSecret, 'utf8') }))
  for (const name of ['symlink-external.txt', 'symlink-internal.txt', 'symlink-real.txt']) rmSync(join(root, name), { force: true })
  }
  rmSync(symlinkOutsideDir, { recursive: true, force: true })
  writeFileSync(join(projectDir, 'src/main.ts'), 'const answer = 43\n')
  const diff = await call(router, 'git.diff', { root, path: 'src/main.ts' })
  check('diff contains change', diff.patch.includes('43'))

  console.log('code.definition')
  await call(router, 'fs.create', { root, path: 'nav', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'nav/defs.js', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'nav/defs.js', content: 'export function helperFn(){ return 1 }\n\nexport class WidgetBox {\n  render(){ return 2 }\n}\n' })
  await call(router, 'fs.create', { root, path: 'nav/use.js', kind: 'file' })
  const useContent = 'const value = helperFn()\nconst widget = new WidgetBox()\nwidget.render()\n'
  await call(router, 'fs.write', { root, path: 'nav/use.js', content: useContent })
  const defsResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 15, word: 'helperFn', content: useContent })
  check('definition finds cross-file function', defsResult.matches.some((item) => item.path === 'nav/defs.js' && item.line === 1), JSON.stringify(defsResult.matches.slice(0, 2)))
  const classResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 2, column: 20, word: 'WidgetBox', content: useContent })
  check('definition finds class', classResult.matches.some((item) => item.path === 'nav/defs.js' && item.kind === 'class'), JSON.stringify(classResult.matches.slice(0, 2)))
  const methodResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 3, column: 9, word: 'render', content: useContent })
  check('definition finds method', methodResult.matches.some((item) => item.path === 'nav/defs.js' && item.kind === 'method'), JSON.stringify(methodResult.matches.slice(0, 2)))
  const derivedResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 16, content: useContent })
  check('definition derives word from line/column', derivedResult.word === 'helperFn' && derivedResult.matches.length > 0, JSON.stringify(derivedResult.word))
  const edgeResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 23, content: useContent })
  check('definition derives full word when column lands after it', edgeResult.word === 'helperFn' && edgeResult.matches.length > 0, JSON.stringify({ word: edgeResult.word, n: edgeResult.matches.length }))
  const emptyResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 7, content: useContent, word: 'x' })
  check('definition ignores too-short word', emptyResult.word === 'x' && emptyResult.matches.length === 0)
  await call(router, 'fs.delete', { root, path: 'nav' }).catch(() => {})

  console.log('code.definition PHP')
  const phpComposer = JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }, null, 2)
  await call(router, 'fs.create', { root, path: 'composer.json', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'composer.json', content: phpComposer })
  await call(router, 'fs.create', { root, path: 'app', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Exception', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Exception/AppException.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Exception/AppException.php', content: '<?php\nnamespace App\\Exception;\n\nclass AppException extends \\RuntimeException\n{\n}\n' })
  await call(router, 'fs.create', { root, path: 'app/Helper', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Helper/Functions.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Helper/Functions.php', content: '<?php\n\nfunction get_return()\n{\n    return 1;\n}\n' })
  await call(router, 'fs.create', { root, path: 'app/Logic', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Logic/ItemLogic.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Logic/ItemLogic.php', content: '<?php\nnamespace App\\Logic;\n\nclass ItemLogic\n{\n    public function getItemData()\n    {\n        return [];\n    }\n}\n' })
  await call(router, 'fs.create', { root, path: 'app/Controller', kind: 'dir' })
  const phpUse = [
    '<?php',
    'namespace App\\Controller;',
    '',
    'use App\\Logic\\ItemLogic;',
    'use App\\Exception\\AppException;',
    '',
    'class Test',
    '{',
    '    public function run()',
    '    {',
    '        throw new AppException($msg, $code);',
    '        $x = get_return();',
    '        $y = ItemLogic::getItemData();',
    '    }',
    '}',
    '',
  ].join('\n')
  await call(router, 'fs.create', { root, path: 'app/Controller/Test.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Controller/Test.php', content: phpUse })
  const phpClassDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 11, column: 22, word: 'AppException', content: phpUse })
  check('PHP finds use-imported class via PSR-4', phpClassDef.matches[0]?.path === 'app/Exception/AppException.php', JSON.stringify(phpClassDef.matches.slice(0, 3)))
  check('PHP throw call is not treated as definition', !phpClassDef.matches.some((item) => item.path === 'app/Controller/Test.php'), JSON.stringify(phpClassDef.matches.slice(0, 3)))
  const phpFnDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 12, column: 14, word: 'get_return', content: phpUse })
  check('PHP finds global function', phpFnDef.matches[0]?.path === 'app/Helper/Functions.php', JSON.stringify(phpFnDef.matches.slice(0, 3)))
  const phpStaticClassDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 13, column: 22, word: 'ItemLogic', content: phpUse })
  check('PHP static call class resolves via use', phpStaticClassDef.matches[0]?.path === 'app/Logic/ItemLogic.php', JSON.stringify(phpStaticClassDef.matches.slice(0, 3)))
  const phpStaticMethodDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 13, column: 36, word: 'getItemData', content: phpUse })
  check('PHP static method resolves via qualified use', phpStaticMethodDef.matches[0]?.path === 'app/Logic/ItemLogic.php', JSON.stringify(phpStaticMethodDef.matches.slice(0, 3)))
  await call(router, 'fs.delete', { root, path: 'app' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'composer.json' }).catch(() => {})

  console.log('workspaces')
  const fakeSessions = new Map([
    ['s1', { id: 's1', updatedAt: 20 }],
    ['s2', { id: 's2', updatedAt: 30 }],
  ])
  const wsRouter = makeRouter()
  const wsEnv = {
    ctx: {
      get(name) {
        if (name === 'workspaceRegistry') {
          /* 对齐 DSH 真源：list() 返回原始 Workspace 实体（不含 path），主目录在 environments.mainDirectory */
          return {
            environments: {
              mainDirectory: (id) => ({ env1: '/tmp/project-a', env2: '/tmp/project-b' })[id] ?? '',
            },
            list: () => [
              { id: 'ws-1', defaultEnvironmentId: 'env1', title: 'Project A' },
              { id: 'ws-2', defaultEnvironmentId: 'env2' },
              { bad: true },
            ],
          }
        }
        if (name === 'workingDirectory') return { defaultDirectory: '/tmp' }
        if (name === 'workspaceController') {
          return {
            async *follow() {
              yield {
                type: 'baseline',
                value: {
                  items: [
                    { workspaceId: 'ws-1', path: '/tmp/project-a', title: 'Project A', sessionIds: ['s1', 's2'] },
                    { workspaceId: 'ws-2', path: '/tmp/project-b', title: 'Project B', sessionIds: [] },
                  ],
                },
              }
            },
          }
        }
        if (name === 'sessions') return { get: (id) => fakeSessions.get(id) }
        if (name === 'sessionTitle') return { get: (session) => ({ title: session.id === 's1' ? 'Grafana 搭建' : '新增 RTA' }) }
        return undefined
      },
    },
    projects: new ProjectRegistry(),
  }
  project.register(wsRouter, wsEnv)
  const wsList = await wsRouter.methods.get('workspaces.list')({})
  check('workspaces.list maps registry and derives path from environments', wsList.available === true && wsList.workspaces.length === 2 && wsList.workspaces[0].title === 'Project A' && wsList.workspaces[0].path === '/tmp/project-a' && wsList.workspaces[1].path === '/tmp/project-b', JSON.stringify(wsList))
  const wsSessions = await wsRouter.methods.get('workspaces.sessions')({ path: '/tmp/project-a' })
  check('workspaces.sessions returns workspace sessions', wsSessions.available === true && wsSessions.sessions.length === 2, JSON.stringify(wsSessions))
  check('workspaces.sessions membership', Array.isArray(wsSessions.sessionIds) && wsSessions.sessionIds.length === 2 && wsSessions.sessionIds[0] === 's1' && wsSessions.sessions.length === 2)
  const wsGroups = await wsRouter.methods.get('workspaces.sessions')({ path: '/tmp/project-a' })
  check('workspaces.sessions groups', Array.isArray(wsGroups.groups) && wsGroups.groups.length === 1 && wsGroups.groups[0].sessions.length === 2)
  const wsDefault = await wsRouter.methods.get('workspaces.defaultDirectory')({})
  check('workspaces.defaultDirectory', wsDefault.directory === '/tmp')
  const wsRouterUnavailable = makeRouter()
  project.register(wsRouterUnavailable, { ctx: {}, projects: new ProjectRegistry() })
  const wsNone = await wsRouterUnavailable.methods.get('workspaces.list')({})
  check('workspaces.list unavailable fallback', wsNone.available === false && wsNone.workspaces.length === 0)

  console.log('php 语义层（intelephense）')
  {
    /* 夹具：Admin 有 delete，User 没有；Handler 里对 User 调 delete —— 正则兜底会误跳 Admin。 */
    const phpDir = join(sandbox, 'php-project')
    mkdirSync(join(phpDir, 'app'), { recursive: true })
    writeFileSync(join(phpDir, 'composer.json'), JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }))
    writeFileSync(join(phpDir, 'app', 'Admin.php'), '<?php\nnamespace App;\n\nclass Admin\n{\n    public function delete(): void\n    {\n    }\n}\n')
    writeFileSync(join(phpDir, 'app', 'User.php'), '<?php\nnamespace App;\n\nclass User\n{\n}\n')
    const itemLogic = [
      '<?php',
      'namespace App;',
      '',
      'class ItemLogic',
      '{',
      '    /**',
      '     * 取详情',
      '     *',
      '     * @param int $id 主键',
      '     * @return array',
      '     */',
      '    public function detail(int $id): array',
      '    {',
      '        return [$id];',
      '    }',
      '',
      '    public function broken(): array',
      '    {',
      '        return $this->missingMethod(1);',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(phpDir, 'app', 'ItemLogic.php'), itemLogic)
    const handler = [
      '<?php',
      'namespace App;',
      '',
      'class Handler',
      '{',
      '    public function handle(User $user, ItemLogic $logic): void',
      '    {',
      '        $user->delete();',
      '        $logic->detail(1);',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(phpDir, 'app', 'Handler.php'), handler)

    const phpProject = await call(router, 'project.open', { path: phpDir })
    const phpRoot = phpProject.root

    const phpStatus = await call(router, 'lsp.status', {})
    check('lsp.status 报告 php 可用', Array.isArray(phpStatus.languages) && phpStatus.languages.includes('php'), JSON.stringify(phpStatus))
    check('lsp.status 仍报告 python', Array.isArray(phpStatus.languages) && phpStatus.languages.includes('python'))
    check('lsp.status 带 php 版本', typeof phpStatus.phpVersion === 'string' && phpStatus.phpVersion !== '', JSON.stringify(phpStatus.phpVersion))

    const phpWarm = await call(router, 'lsp.warm', { root: phpRoot, language: 'php' })
    check('lsp.warm php 返回 ready', phpWarm.ready === true && phpWarm.server === 'intelephense', JSON.stringify(phpWarm))

    /* $logic->detail(1) 在第 9 行，光标落在 detail 上 */
    const phpDef = await call(router, 'lsp.definition', {
      root: phpRoot, path: 'app/Handler.php', line: 9, column: 18, language: 'php', content: handler,
    })
    /* 落在 detail 的 docblock 或签名行都算对（intelephense 定位到 docblock 起） */
    check('php 定义解析到 ItemLogic::detail', phpDef.matches.some((m) => m.path === 'app/ItemLogic.php' && m.line >= 6 && m.line <= 12), JSON.stringify(phpDef.matches))
    check('php definition 标记 language/server', phpDef.language === 'php' && phpDef.server === 'intelephense', JSON.stringify({ l: phpDef.language, s: phpDef.server }))

    /* 回归：$user->delete() 在 User 上不存在，不能跳到 Admin */
    const phpFalse = await call(router, 'lsp.definition', {
      root: phpRoot, path: 'app/Handler.php', line: 8, column: 18, language: 'php', content: handler,
    })
    check('php 定义不吃假阳性（不跳 Admin）', phpFalse.matches.every((m) => m.path !== 'app/Admin.php'), JSON.stringify(phpFalse.matches))

    const phpHover = await call(router, 'lsp.hover', {
      root: phpRoot, path: 'app/Handler.php', line: 9, column: 18, language: 'php', content: handler,
    })
    check('php 悬停返回签名', typeof phpHover.contents === 'string' && phpHover.contents.includes('detail'), JSON.stringify(phpHover.contents).slice(0, 160))
    check('php 悬停带 docblock 参数', phpHover.contents.includes('@param') || phpHover.contents.includes('主键'), JSON.stringify(phpHover.contents).slice(0, 200))

    const phpSig = await call(router, 'lsp.signature', {
      root: phpRoot, path: 'app/Handler.php', line: 9, column: 25, language: 'php', content: handler,
    })
    check('php 参数提示返回签名', Array.isArray(phpSig.signatures) && phpSig.signatures.length > 0 && phpSig.signatures[0].label.includes('int $id'), JSON.stringify(phpSig.signatures))
    check('php 参数提示 activeParameter', typeof phpSig.activeParameter === 'number', String(phpSig.activeParameter))

    /* 补全用“光标刚打完 ->”的独立内容，避免依赖既有成员 */
    const completeContent = [
      '<?php',
      'namespace App;',
      '',
      'class Handler',
      '{',
      '    public function handle(ItemLogic $logic): void',
      '    {',
      '        $logic->',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(phpDir, 'app', 'Complete.php'), completeContent)
    const phpComplete = await call(router, 'lsp.completion', {
      root: phpRoot, path: 'app/Complete.php', line: 8, column: 16, language: 'php', content: completeContent,
    })
    check('php 补全返回成员', Array.isArray(phpComplete.items) && phpComplete.items.some((i) => i.label === 'detail'), JSON.stringify(phpComplete.items.map((i) => i.label).slice(0, 8)))
    const completeKeys = phpComplete.items.map((i) => `${i.label}\u0000${i.kind}`)
    check('php 补全不返回重复项', new Set(completeKeys).size === completeKeys.length, JSON.stringify(completeKeys.filter((k, index) => completeKeys.indexOf(k) !== index)))

    const phpRefs = await call(router, 'lsp.references', {
      root: phpRoot, path: 'app/ItemLogic.php', line: 12, column: 21, language: 'php', content: itemLogic,
    })
    check('php 引用包含调用处', phpRefs.matches.some((m) => m.path === 'app/Handler.php'), JSON.stringify(phpRefs.matches))

    const phpSymbols = await call(router, 'lsp.symbols', { root: phpRoot, path: 'app/ItemLogic.php', language: 'php', content: itemLogic })
    check('php 文档符号含类与方法', phpSymbols.symbols.some((s) => s.name === 'ItemLogic') && phpSymbols.symbols.some((s) => s.name === 'detail'), JSON.stringify(phpSymbols.symbols))

    const phpDiag = await call(router, 'lsp.diagnostics', { root: phpRoot, path: 'app/ItemLogic.php', language: 'php', content: itemLogic })
    check('php 语义诊断报未定义方法', phpDiag.diagnostics.some((d) => /missingMethod|Undefined method/i.test(String(d.message))), JSON.stringify(phpDiag.diagnostics))

    const phpEmpty = await call(router, 'lsp.diagnostics', { root: phpRoot, path: 'app/User.php', language: 'php', content: '<?php\nnamespace App;\n\nclass User\n{\n}\n' })
    check('php 诊断对干净文件为空', Array.isArray(phpEmpty.diagnostics) && phpEmpty.diagnostics.length === 0, JSON.stringify(phpEmpty.diagnostics))

    /* 真实项目里最常见的噪声：Swoft/Laravel 把类只写在文档注释的注解里
     * （`@ExceptionHandler(MpException::class)`），intelephense 认不出来照样报 P1003
     * "Symbol 'X' is declared but not used."。12 个文件 11 条诊断全是这种，必须过滤；
     * 但「真的没人用」的 use 仍要报出来，否则等于把这项检查关掉。 */
    const annotated = '<?php\nnamespace App;\n\nuse App\\Helper\\ViaAnnotation;\nuse App\\Helper\\TotallyUnused;\n\n/**\n * @SomeAnnotation(ViaAnnotation::class)\n */\nclass Annotated\n{\n}\n'
    await call(router, 'fs.create', { root: phpRoot, path: 'app/Annotated.php' })
    await call(router, 'fs.write', { root: phpRoot, path: 'app/Annotated.php', content: annotated })
    const annotatedDiag = await call(router, 'lsp.diagnostics', { root: phpRoot, path: 'app/Annotated.php', language: 'php', content: annotated })
    const unusedMessages = annotatedDiag.diagnostics.filter((d) => d.code === 'P1003').map((d) => String(d.message))
    check(
      'php 诊断过滤被注解用掉的 use',
      !unusedMessages.some((message) => message.includes('ViaAnnotation')),
      JSON.stringify(unusedMessages),
    )
    check(
      'php 诊断仍报真的没用的 use',
      unusedMessages.some((message) => message.includes('TotallyUnused')),
      JSON.stringify(unusedMessages),
    )

    /* 内容没变时 intelephense 不重推诊断：旧实现每次都等到 4000ms 超时才返回。
     * 这里锁住「第二次查询必须走缓存」，否则补全/诊断联动会把编辑器卡住。 */
    const diagFirst = await call(router, 'lsp.diagnostics', { root: phpRoot, path: 'app/ItemLogic.php', language: 'php', content: itemLogic })
    const diagStarted = Date.now()
    const diagSecond = await call(router, 'lsp.diagnostics', { root: phpRoot, path: 'app/ItemLogic.php', language: 'php', content: itemLogic })
    const diagElapsed = Date.now() - diagStarted
    check('php 诊断内容未变时不重复等待', diagElapsed < 1500, `${diagElapsed}ms`)
    check('php 诊断内容未变时结果一致', JSON.stringify(diagSecond.diagnostics) === JSON.stringify(diagFirst.diagnostics), `${diagFirst.diagnostics.length} vs ${diagSecond.diagnostics.length}`)

    /* 语言服务按项目常驻（intelephense 约 158MB），项目被忘记后必须收掉，
       否则每开一个工作区都多挂一份子进程。 */
    const droppedOnce = lsp.dropSessions(phpRoot)
    const droppedAgain = lsp.dropSessions(phpRoot)
    check('project.forget 之后语言服务会话被释放', droppedOnce >= 1 && droppedAgain === 0, `once=${droppedOnce} again=${droppedAgain}`)
    check('dropSessions 对外路径幂等', lsp.dropSessions(join(sandbox, 'no-such-project')) === 0)
  }

  console.log('emmet.expand')
  const emmetHtml = await call(router, 'emmet.expand', { language: 'html', content: 'div.card>p{hi}', offset: 14 })
  check('emmet 展开 html 缩写', emmetHtml.content === '<div class="card">\n\t<p>hi</p>\n</div>', JSON.stringify(emmetHtml.content))
  check('emmet 回报替换区间', emmetHtml.start === 0 && emmetHtml.end === 14, `${emmetHtml.start}-${emmetHtml.end}`)
  const emmetIndented = await call(router, 'emmet.expand', { language: 'html', content: '  ul>li*2', offset: 9 })
  check('emmet 只在光标前找缩写', emmetIndented.start === 2, String(emmetIndented.start))
  const emmetCss = await call(router, 'emmet.expand', { language: 'css', content: '.box {\n  m10', offset: 12 })
  check('emmet 展开 css 缩写', emmetCss.content === 'margin: 10px;', JSON.stringify(emmetCss.content))
  const emmetPlainWord = await call(router, 'emmet.expand', { language: 'html', content: 'hello', offset: 5 })
  check('emmet 不把普通单词当标签', emmetPlainWord.content === null && emmetPlainWord.skipped === true, JSON.stringify(emmetPlainWord))
  const emmetCssPlain = await call(router, 'emmet.expand', { language: 'css', content: 'hello', offset: 5 })
  check('emmet 不把普通单词当属性', emmetCssPlain.content === null, JSON.stringify(emmetCssPlain))
  /* 行尾裸冒号是正文/声明，不是缩写：按 Tab 不能被改写成标签或别的属性 */
  const emmetHtmlColon = await call(router, 'emmet.expand', { language: 'html', content: '<div>\n  note:\n</div>\n', offset: '<div>\n  note:'.length })
  check('emmet 不把行尾冒号的正文当标签', emmetHtmlColon.content === null && emmetHtmlColon.skipped === true, JSON.stringify(emmetHtmlColon))
  const emmetCssColon = await call(router, 'emmet.expand', { language: 'css', content: 'body {\n  foo:\n}\n', offset: 'body {\n  foo:'.length })
  check('emmet 不把行尾冒号的声明当属性缩写', emmetCssColon.content === null && emmetCssColon.skipped === true, JSON.stringify(emmetCssColon))
  const emmetColonAbbr = await call(router, 'emmet.expand', { language: 'html', content: 'input:checkbox', offset: 14 })
  check('emmet 仍展开冒号后带字符的缩写', typeof emmetColonAbbr.content === 'string' && emmetColonAbbr.content.includes('type="checkbox"'), JSON.stringify(emmetColonAbbr.content))
  const emmetKnownTag = await call(router, 'emmet.expand', { language: 'html', content: 'div', offset: 3 })
  check('emmet 展开已知标签', emmetKnownTag.content === '<div></div>', JSON.stringify(emmetKnownTag.content))
  const emmetBadLang = await call(router, 'emmet.expand', { language: 'markdown', content: 'abc', offset: 3 }).catch((error) => error)
  check('emmet 拒绝不支持的语言', emmetBadLang?.code === 'unsupported-language', String(emmetBadLang?.code))
  const emmetBadOffset = await call(router, 'emmet.expand', { language: 'html', content: 'div', offset: 99 }).catch((error) => error)
  check('emmet 拒绝越界光标', emmetBadOffset?.code === 'bad-offset', String(emmetBadOffset?.code))
  /* 回归：Emmet 的 extract 不看上下文，实测把光标放到 `<!DOCTYPE html>` 末尾按 Tab，
     它把 `html>` 当成缩写展开，整行变成 `<!DOCTYPE <html></html>` —— 直接毁掉文档头。
     同理 `<div>` 的 `div>`、已闭合标签内部都要避开。 */
  const doctypeSource = '<!DOCTYPE html>\n<div>x</div>\n'
  const doctypeTab = await call(router, 'emmet.expand', { language: 'html', content: doctypeSource, offset: 15 })
  check('emmet 不把 DOCTYPE 末尾当缩写', doctypeTab.content === null, JSON.stringify(doctypeTab))
  const divCloseTab = await call(router, 'emmet.expand', { language: 'html', content: '<div>\n', offset: 5 })
  check('emmet 不把已闭合标签的尾部当缩写', divCloseTab.content === null, JSON.stringify(divCloseTab))
  const attrTab = await call(router, 'emmet.expand', { language: 'html', content: '<div class="a"\n', offset: 14 })
  check('emmet 不在未闭合标签内部展开', attrTab.content === null, JSON.stringify(attrTab))
  /* 回归：javascript/typescript 不能一律按 jsx/tsx 解析，普通代码里的点式成员访问
     会被 emmet 当成带 class 的标签直接改坏。 */
  const jsConsoleLog = await call(router, 'emmet.expand', { language: 'javascript', content: 'console.log', offset: 11 })
  check('emmet 不展开 JS 的 console.log', jsConsoleLog.content === null, JSON.stringify(jsConsoleLog))
  const tsFooBar = await call(router, 'emmet.expand', { language: 'typescript', content: 'foo.bar', offset: 7 })
  check('emmet 不展开 TS 的 foo.bar', tsFooBar.content === null, JSON.stringify(tsFooBar))
  const jsObjProp = await call(router, 'emmet.expand', { language: 'javascript', content: 'obj.prop', offset: 8 })
  check('emmet 不展开 JS 的 obj.prop', jsObjProp.content === null, JSON.stringify(jsObjProp))
  /* 明确 JSX 子节点位置仍按真实 JSX 能力展开（不是一刀切砍掉 JS/TS 的 Emmet）。 */
  const jsxChild = 'const el = <div>\n  div\n</div>\n'
  const jsxChildOffset = jsxChild.indexOf('div\n</div>') + 3
  const jsxExpanded = await call(router, 'emmet.expand', { language: 'javascript', content: jsxChild, offset: jsxChildOffset })
  check('emmet 仍在 JSX 子节点展开 div', jsxExpanded.content === '<div></div>', JSON.stringify(jsxExpanded))
  const tsxExpanded = await call(router, 'emmet.expand', { language: 'typescript', content: jsxChild, offset: jsxChildOffset })
  check('emmet 仍在 TSX 子节点展开 div', tsxExpanded.content === '<div></div>', JSON.stringify(tsxExpanded))
  const wrapPlainJs = await call(router, 'emmet.wrap', {
    language: 'javascript',
    content: 'foo.bar',
    start: 0,
    end: 7,
    abbreviation: 'div',
  }).catch((error) => error)
  check('emmet.wrap 拒绝普通 JS 代码当 JSX 包裹', wrapPlainJs?.code === 'not-jsx-context', String(wrapPlainJs?.code))

  console.log('emmet 内嵌块（.php 里的 <style> / <script>）')
  const viewSource = [
    '<?php echo $title; ?>',
    '<style>',
    '.wrap {',
    '  df',
    '}',
    '</style>',
    '<div>',
    '  ul>li',
    '  <di',
    '</div>',
    '<script>',
    'const a = 1;',
    'get_v',
    '</script>',
    '',
  ].join('\n')
  const offsetOf = (needle, delta = 0) => viewSource.indexOf(needle) + delta
  const emmetInStyle = await call(router, 'emmet.expand', {
    language: 'php', content: viewSource, offset: offsetOf('  df') + 4,
  })
  check('php 模板 <style> 内按 CSS 展开', emmetInStyle.content === 'display: flex;', JSON.stringify(emmetInStyle.content))
  const emmetInHtml = await call(router, 'emmet.expand', {
    language: 'php', content: viewSource, offset: offsetOf('  ul>li') + 7,
  })
  check('php 模板 HTML 区按 HTML 展开', emmetInHtml.content === '<ul>\n\t<li></li>\n</ul>', JSON.stringify(emmetInHtml.content))
  const emmetInPhp = await call(router, 'emmet.expand', {
    language: 'php', content: viewSource, offset: offsetOf('<?php echo') + 8,
  })
  check('php 代码段不展开 Emmet', emmetInPhp.content === null, JSON.stringify(emmetInPhp))
  const emmetScriptWord = await call(router, 'emmet.expand', {
    language: 'php', content: viewSource, offset: offsetOf('get_v') + 5,
  })
  check('php 模板 <script> 内普通单词不展开', emmetScriptWord.content === null && emmetScriptWord.skipped === true, JSON.stringify(emmetScriptWord))

  console.log('embedded 内嵌语言服务')
  const viewPath = 'templates/view.php'
  mkdirSync(join(sandbox, 'php-project', 'templates'), { recursive: true })
  writeFileSync(join(sandbox, 'php-project', viewPath), viewSource)
  const phpRootView = (await call(router, 'project.open', { path: join(sandbox, 'php-project') })).root
  const embeddedBody = (offset) => ({
    root: phpRootView, path: viewPath, language: 'php', content: viewSource, offset,
  })
  const embCssCtx = await call(router, 'embedded.context', embeddedBody(offsetOf('  df') + 2))
  check('embedded 认出 <style> 段', embCssCtx.kind === 'css', JSON.stringify(embCssCtx))
  const embCss = await call(router, 'embedded.completion', embeddedBody(offsetOf('  df') + 4))
  check('embedded 在 <style> 内给出 CSS 补全', embCss.handled === true && embCss.items.length > 0 && embCss.items.every((i) => !['html', 'head', 'body'].includes(i.label)), `${embCss.items.length} items / ${embCss.items.slice(0, 3).map((i) => i.label).join(',')}`)
  const dashCssSource = '<style>\n.a {\n  -we\n}\n</style>\n'
  const dashCss = await call(router, 'embedded.completion', { root: phpRootView, path: viewPath, language: 'php', content: dashCssSource, offset: dashCssSource.indexOf('-we') + 3 })
  const rangeItem = dashCss.items.find((item) => item.textEdit?.range !== undefined)
  check('embedded CSS completion passes the full hyphenated replacement range', rangeItem?.textEdit?.range?.start.line === 2 && rangeItem.textEdit.range.start.character === 2 && rangeItem.textEdit.range.end.line === 2 && rangeItem.textEdit.range.end.character === 5, JSON.stringify(rangeItem))
  const embHtmlCtx = await call(router, 'embedded.context', embeddedBody(offsetOf('  <di') + 3))
  check('embedded 认出 HTML 段', embHtmlCtx.kind === 'html', JSON.stringify(embHtmlCtx))
  const embHtml = await call(router, 'embedded.completion', embeddedBody(offsetOf('  <di') + 5))
  check('embedded 在 HTML 区给出标签补全', embHtml.handled === true && embHtml.items.some((i) => i.label === 'div'), `${embHtml.items.length} items`)
  const embScriptCtx = await call(router, 'embedded.context', embeddedBody(offsetOf('get_v') + 3))
  check('embedded 认出 <script> 段', embScriptCtx.kind === 'js', JSON.stringify(embScriptCtx))
  const embJs = await call(router, 'embedded.completion', embeddedBody(offsetOf('const a') + 9))
  check('embedded 在 <script> 内给出 JS 补全', embJs.handled === true && embJs.items.length > 0, `${embJs.items.length} items`)
  const embPhpCtx = await call(router, 'embedded.context', embeddedBody(offsetOf('<?php echo') + 8))
  check('embedded 认出 php 段', embPhpCtx.kind === 'php', JSON.stringify(embPhpCtx))
  const embPhp = await call(router, 'embedded.completion', embeddedBody(offsetOf('<?php echo') + 8))
  check('embedded 不接管 php 段', embPhp.handled === false, JSON.stringify(embPhp))
  const embCssHover = await call(router, 'embedded.hover', embeddedBody(offsetOf('.wrap') + 2))
  check('embedded 给 CSS 悬停', embCssHover.handled === true && String(embCssHover.contents).length > 0, JSON.stringify(embCssHover).slice(0, 80))
  const scssView = `<style lang="scss">\n$brand: #fff;\n.a {\n  co\n}\n</style>\n<style>\n.b { co }\n</style>\n<script lang="ts">\ninterface P { age: number }\nconst p: P = { age: 1 };\np.ag\n</script>\n`
  const scssPath = 'templates/lang.php'
  writeFileSync(join(sandbox, 'php-project', scssPath), scssView)
  const langBody = (offset) => ({ root: phpRootView, path: scssPath, language: 'php', content: scssView, offset })
  const scssSeg = await call(router, 'embedded.context', langBody(scssView.indexOf('  co\n') + 4))
  check('embedded 读到 <style lang="scss">', scssSeg.kind === 'css' && scssSeg.lang === 'scss', JSON.stringify(scssSeg))
  const scssDone = await call(router, 'embedded.completion', langBody(scssView.indexOf('  co\n') + 4))
  check('embedded 按 scss 给补全', scssDone.items.some((i) => i.label === '@extend'), `${scssDone.items.length} items`)
  const plainSeg = await call(router, 'embedded.context', langBody(scssView.indexOf('.b { co }') + 7))
  check('embedded 无 lang 时按 css', plainSeg.lang === '' && plainSeg.kind === 'css', JSON.stringify(plainSeg))
  const tsSeg = await call(router, 'embedded.context', langBody(scssView.indexOf('p.ag') + 4))
  check('embedded 读到 <script lang="ts">', tsSeg.kind === 'js' && tsSeg.lang === 'ts', JSON.stringify(tsSeg))
  const tsDone = await call(router, 'embedded.completion', langBody(scssView.indexOf('p.ag') + 4))
  check('embedded 按 ts 给补全', tsDone.items.some((i) => i.label === 'age'), `${tsDone.items.length} items / ${tsDone.items.map((i) => i.label).slice(0, 5).join(',')}`)

  const embCssNoMarker = await call(router, 'embedded.completion', embeddedBody(offsetOf('  df') + 4))
  check('embedded CSS 补全不带 HTML 标签', embCssNoMarker.items.every((i) => !['html', 'head', 'link', 'meta'].includes(i.label)), String(embCssNoMarker.items.length))
  const embBadOffset = await call(router, 'embedded.completion', {
    root: phpRootView, path: viewPath, language: 'php', content: viewSource, offset: 99999,
  }).catch((error) => error)
  check('embedded 拒绝越界光标', embBadOffset?.code === 'bad-request', String(embBadOffset?.code))
  const embOutside = await call(router, 'embedded.completion', {
    root: phpRootView, path: '../outside.php', language: 'php', content: viewSource, offset: 0,
  }).catch((error) => error)
  check('embedded 拒绝项目外路径', embOutside?.code === 'path-outside', String(embOutside?.code))

  /* ── 1.3.214 本地补丁：标签自动闭合 / 联动改名 / Emmet 包裹 / ESLint 修复 ── */
  console.log('embedded.tagComplete / embedded.tagRanges（HTML 标签闭合与联动改名）')
  const tagSource = '<div>hello</div>'
  const tagBody = (offset) => ({ root: phpRootView, path: viewPath, language: 'php', content: tagSource, offset })
  const tagDone = await call(router, 'embedded.tagComplete', tagBody(5))
  check('tagComplete 补出闭合标签', tagDone.text === '</div>', JSON.stringify(tagDone))
  const tagDoneVoid = await call(router, 'embedded.tagComplete', {
    root: phpRootView, path: viewPath, language: 'php', content: '<br>', offset: 4,
  })
  check('tagComplete 不闭合 void 元素', tagDoneVoid.text === null, JSON.stringify(tagDoneVoid))
  const tagDonePlain = await call(router, 'embedded.tagComplete', tagBody(8))
  check('tagComplete 正文处不给闭合', tagDonePlain.text === null, JSON.stringify(tagDonePlain))
  const tagRanges = await call(router, 'embedded.tagRanges', tagBody(2))
  check(
    'tagRanges 返回开闭两个区间',
    Array.isArray(tagRanges.ranges) && tagRanges.ranges.length === 2 &&
      tagRanges.ranges[0].start === 1 && tagRanges.ranges[0].end === 4 &&
      tagRanges.ranges[1].start === 12 && tagRanges.ranges[1].end === 15,
    JSON.stringify(tagRanges),
  )
  const tagRangesPlain = await call(router, 'embedded.tagRanges', tagBody(8))
  check('tagRanges 正文处返回空', Array.isArray(tagRangesPlain.ranges) && tagRangesPlain.ranges.length === 0, JSON.stringify(tagRangesPlain))
  /* on-type 触发字符是 `>`：凡是「不是刚敲完开标签的 >」都必须安静返回，
     否则在 PHP 比较运算、箭头函数、属性值里敲 > 都会掉出一个闭合标签。 */
  const tagAtEnd = async (content, language = 'php') => {
    const result = await call(router, 'embedded.tagComplete', { root: phpRootView, path: viewPath, language, content, offset: content.length })
    return result.text ?? null
  }
  check('tagComplete PHP 比较运算的 > 不补标签', await tagAtEnd('<?php if ($a > $b) {}') === null)
  check('tagComplete PHP 箭头 -> 不补标签', await tagAtEnd('<?php echo $o->x;') === null)
  check('tagComplete 属性值里的 > 不误判（引号内 > 不算标签结束，末尾仍补闭标签）',
    await tagAtEnd('<a href="x>y">') === '</a>')
  check('tagComplete 引号未闭合时不给闭合', await tagAtEnd('<a href="x>y') === null)
  check('tagComplete script 内 JS 的 > 不补标签', await tagAtEnd('<script>if (a > b) {}') === null)
  check('tagComplete style 内 CSS 的 > 不补标签', await tagAtEnd('<style>a>b{}') === null)
  check('tagComplete 大写标签保留大小写', await tagAtEnd('<DIV>') === '</DIV>')
  check('tagComplete 敲 </ 补出闭标签名', await tagAtEnd('<div>\n  <p>x</p>\n</') === 'div>')
  check('tagComplete 多行嵌套取最近一个', await tagAtEnd('<div>\n  <span>') === '</span>')

  console.log('emmet.wrap（Emmet 包裹选区）')
  const wrapSource = '<p>hello</p>'
  const wrapHtml = await call(router, 'emmet.wrap', {
    language: 'html', content: wrapSource, start: 3, end: 8, abbreviation: 'div',
  })
  check('emmet.wrap 用 div 包裹选区', wrapHtml.content === '<div>hello</div>', JSON.stringify(wrapHtml))
  const wrapNested = await call(router, 'emmet.wrap', {
    language: 'html', content: wrapSource, start: 3, end: 8, abbreviation: 'ul>li',
  })
  check('emmet.wrap 支持嵌套缩写', wrapNested.content === '<ul>\n\t<li>hello</li>\n</ul>', JSON.stringify(wrapNested))
  const wrapMulti = await call(router, 'emmet.wrap', {
    language: 'html', content: wrapSource, start: 3, end: 8, abbreviation: 'ul>li*3',
  })
  check('emmet.wrap 多副本只填第一处', wrapMulti.content === '<ul>\n\t<li>hello</li>\n\t<li></li>\n\t<li></li>\n</ul>', JSON.stringify(wrapMulti))
  const wrapCss = await call(router, 'emmet.wrap', {
    language: 'css', content: '.a{}', start: 3, end: 3, abbreviation: 'div',
  }).catch((error) => error)
  check('emmet.wrap 拒绝样式表', wrapCss?.code === 'unsupported-syntax', String(wrapCss?.code))
  const wrapBraces = await call(router, 'emmet.wrap', {
    language: 'html', content: wrapSource, start: 3, end: 8, abbreviation: 'div{hi}',
  }).catch((error) => error)
  check('emmet.wrap 拒绝缩写里带内容节点', wrapBraces?.code === 'bad-abbreviation', String(wrapBraces?.code))
  const wrapBadRange = await call(router, 'emmet.wrap', {
    language: 'html', content: wrapSource, start: 9, end: 3, abbreviation: 'div',
  }).catch((error) => error)
  check('emmet.wrap 拒绝倒置区间', wrapBadRange?.code === 'bad-range', String(wrapBadRange?.code))

  console.log('lint.javascriptFix（ESLint 自动修复）')
  await call(router, 'fs.create', { root, path: 'src/fix-sample.js', kind: 'file' })
  const fixInput = 'var fixValue = "text"\n'
  const fixResult = await call(router, 'lint.javascriptFix', {
    root, path: 'src/fix-sample.js', content: fixInput,
  })
  check('lint.javascriptFix 修掉双引号与 var', fixResult.fixed === true && fixResult.content === "const fixValue = 'text';\n", JSON.stringify(fixResult))
  const fixClean = await call(router, 'lint.javascriptFix', {
    root, path: 'src/fix-sample.js', content: "const fixValue = 'text';\n",
  })
  check('lint.javascriptFix 无可修项时原样返回', fixClean.fixed === false && fixClean.content === "const fixValue = 'text';\n", JSON.stringify(fixClean))
  const fixPhp = await call(router, 'lint.javascriptFix', {
    root, path: 'src/fix-sample.php', content: '<?php echo 1;', language: 'php',
  }).catch((error) => error)
  check('lint.javascriptFix 拒绝非 JS 文件', fixPhp?.code === 'unsupported-language', String(fixPhp?.code))
  await call(router, 'fs.delete', { root, path: 'src/fix-sample.js' }).catch(() => {})

  /* ── P0：补全的 snippet 语义要透传，否则 Monaco 按纯文本插入，$0 / ${1:} 会原样落进文件 ── */
  const snippetCss = await call(router, 'embedded.completion', embeddedBody(offsetOf('  df') + 4))
  const marginItem = snippetCss.items.find((i) => i.label === 'margin')
  check(
    'embedded CSS 补全标出 snippet 格式',
    marginItem !== undefined && marginItem.insertTextFormat === 2 && /\$\d|\$\{/.test(String(marginItem.insertText)),
    JSON.stringify(marginItem),
  )
  const plainCssItem = snippetCss.items.find((i) => i.label === 'color')
  check(
    'embedded CSS 纯文本候选不带 snippet 标记',
    plainCssItem === undefined || plainCssItem.insertTextFormat !== 2 || /\$\d|\$\{/.test(String(plainCssItem.insertText)),
    JSON.stringify(plainCssItem),
  )

  /* ── P2：HTML 补全要覆盖「裸标签名」与「属性值」两种光标位置 ── */
  const bareTagView = ['<div>', '  di', '</div>', ''].join('\n')
  const bareTagPath = 'templates/bare.php'
  writeFileSync(join(sandbox, 'php-project', bareTagPath), bareTagView)
  const bareTagBody = (offset) => ({ root: phpRootView, path: bareTagPath, language: 'php', content: bareTagView, offset })
  const bareTagDone = await call(router, 'embedded.completion', bareTagBody(bareTagView.indexOf('  di') + 4))
  check(
    'embedded 裸标签名也能给补全',
    bareTagDone.handled === true && bareTagDone.items.some((i) => i.label === 'div'),
    `${bareTagDone.items.length} items / ${bareTagDone.items.slice(0, 5).map((i) => i.label).join(',')}`,
  )
  const classView = ['<div class="wapper">', '<span class="wapper alt"></span>', '<i class="', '</i>', '</div>', ''].join('\n')
  const classPath = 'templates/klass.php'
  writeFileSync(join(sandbox, 'php-project', classPath), classView)
  const classBody = (offset) => ({ root: phpRootView, path: classPath, language: 'php', content: classView, offset })
  const classDone = await call(router, 'embedded.completion', classBody(classView.lastIndexOf('class="') + 7))
  check(
    'embedded 属性值给出文档里已有的 class',
    classDone.handled === true && classDone.items.some((i) => i.label === 'wapper'),
    `${classDone.items.length} items / ${classDone.items.slice(0, 5).map((i) => i.label).join(',')}`,
  )
  const classEmpty = await call(router, 'embedded.completion', classBody(classView.lastIndexOf('class="') + 7))
  check('embedded 属性值补全不掺标签名', classEmpty.items.every((i) => !['div', 'span', 'html'].includes(i.label)), JSON.stringify(classEmpty.items.map((i) => i.label).slice(0, 6)))

  /* ── P1a：内嵌块也要出语法诊断（CSS / HTML） ── */
  const brokenView = [
    '<?php echo $title; ?>',
    '<style>',
    '.a {',
    '  colour: re;',
    '}',
    '</style>',
    '<div><span>x</div>',
    '',
  ].join('\n')
  const brokenPath = 'templates/broken.php'
  writeFileSync(join(sandbox, 'php-project', brokenPath), brokenView)
  const brokenDiag = await call(router, 'embedded.diagnostics', {
    root: phpRootView, path: brokenPath, language: 'php', content: brokenView,
  })
  check(
    'embedded 报告 CSS 未知属性',
    Array.isArray(brokenDiag.diagnostics) && brokenDiag.diagnostics.some((d) => /unknown property/i.test(d.message)),
    JSON.stringify(brokenDiag.diagnostics).slice(0, 200),
  )
  check(
    'embedded 报告没闭合的标签',
    Array.isArray(brokenDiag.diagnostics) && brokenDiag.diagnostics.some((d) => d.kind === 'html' && /没有闭合/.test(d.message)),
    JSON.stringify(brokenDiag.diagnostics).slice(0, 240),
  )
  check(
    'embedded 不把省略结束标签的 <p>/<li> 当错误',
    Array.isArray(brokenDiag.diagnostics) && brokenDiag.diagnostics.every((d) => !/<(p|li)>/.test(d.message)),
    JSON.stringify(brokenDiag.diagnostics).slice(0, 240),
  )
  const cleanView = [
    '<?php echo $title; ?>',
    '<style>',
    '.wrap {',
    '  color: red;',
    '}',
    '</style>',
    '<div>',
    '  <p>hi</p>',
    '</div>',
    '',
  ].join('\n')
  const cleanPath = 'templates/clean.php'
  writeFileSync(join(sandbox, 'php-project', cleanPath), cleanView)
  const cleanDiag = await call(router, 'embedded.diagnostics', {
    root: phpRootView, path: cleanPath, language: 'php', content: cleanView,
  })
  check(
    'embedded 干净文件不出诊断',
    Array.isArray(cleanDiag.diagnostics) && cleanDiag.diagnostics.length === 0,
    JSON.stringify(cleanDiag.diagnostics).slice(0, 240),
  )

  /* ── P1b：.php 里的 <style> / <script> 也要被格式化 ── */
  const inlineView = [
    '<?php echo $x; ?>',
    '<style>.a{color:red;margin:0}</style>',
    '<script>const a=1;function f(x){return x}</script>',
    '',
  ].join('\n')
  const inlinePath = 'templates/inline.php'
  writeFileSync(join(sandbox, 'php-project', inlinePath), inlineView)
  const inlineFormatted = await call(router, 'format.document', {
    root: phpRootView, path: inlinePath, content: inlineView,
  })
  check(
    'format 展开 .php 内嵌 <style>',
    inlineFormatted.content.includes('color: red;'),
    JSON.stringify(inlineFormatted.content).slice(0, 240),
  )
  check(
    'format 展开 .php 内嵌 <script>',
    inlineFormatted.content.includes('const a = 1;'),
    JSON.stringify(inlineFormatted.content).slice(0, 240),
  )

  /* PHP 字符串里的 `<style>` / `<script>` 是字面量，不是内嵌块。
     曾经会被 expandEmbeddedBlocks 当成真块展开，把 PHP 字符串拆成多行（写坏代码）。 */
  const literalView = [
    '<?php',
    "$h = '<style>.x{color:red;margin:0}</style>';",
    "return ['<script>var a=1;</script>'];",
    '$tpl = "<style>.a{b:c}</style>";',
    '?>',
    '',
  ].join('\n')
  const literalPath = 'templates/literal.php'
  writeFileSync(join(sandbox, 'php-project', literalPath), literalView)
  const literalFormatted = await call(router, 'format.document', {
    root: phpRootView, path: literalPath, content: literalView,
  })
  check(
    'format 不把 PHP 字符串里的 <style> 当内嵌块',
    literalFormatted.content.includes("$h = \"<style>.x{color:red;margin:0}</style>\";"),
    JSON.stringify(literalFormatted.content).slice(0, 240),
  )
  check(
    'format 不把 PHP 字符串里的 <script> 当内嵌块',
    literalFormatted.content.includes("return [\"<script>var a=1;</script>\"];"),
    JSON.stringify(literalFormatted.content).slice(0, 240),
  )
  check(
    'format 保留 PHP 字符串里的空行结构',
    literalFormatted.content.split('\n').length === literalView.split('\n').length,
    `lines ${literalFormatted.content.split('\n').length} vs ${literalView.split('\n').length}`,
  )
  {
    /* 选区只覆盖第 4 行，第 2 行的字符串必须逐字不动 */
    const literalLines = literalView.split('\n')
    const from = literalLines.slice(0, 3).join('\n').length + 1
    const to = literalLines.slice(0, 4).join('\n').length
    const ranged = await call(router, 'format.range', {
      root: phpRootView, path: literalPath, content: literalView, rangeStart: from, rangeEnd: to,
    })
    check(
      'format.range 不改动选区外 PHP 字符串里的 <style>',
      ranged.content.split('\n')[1] === literalLines[1],
      JSON.stringify(ranged.content.split('\n')[1]).slice(0, 160),
    )
  }

  console.log('代码操作（快速修复）与代码折叠')
  {
    const assistRoot = (await call(router, 'project.open', { path: join(sandbox, 'php-project') })).root

    /* 未使用的 use：User 没被用到，Admin 被 new 了 */
    const unusedUse = [
      '<?php',
      'namespace App;',
      '',
      'use App\\Admin;',
      'use App\\User;',
      '',
      'class Demo',
      '{',
      '    public function run(): void',
      '    {',
      '        $admin = new Admin();',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(sandbox, 'php-project', 'app', 'Demo.php'), unusedUse)
    const demoActions = await call(router, 'assist.actions', {
      root: assistRoot, path: 'app/Demo.php', content: unusedUse, line: 5, column: 1,
    })
    const removeAction = demoActions.actions.find((a) => a.id === 'remove-unused-use')
    check('assist 给出删除未使用 use 的操作', removeAction !== undefined, JSON.stringify(demoActions.actions.map((a) => a.id)))
    check(
      'assist 只删未使用的那个 use',
      removeAction !== undefined
        && removeAction.edits.length === 1
        && removeAction.edits[0].line === 5
        && /User/.test(removeAction.title),
      JSON.stringify(removeAction),
    )

    /* 缺失的 use：新的命名空间里用 ItemLogic，同命名空间不需要 use，所以故意换个命名空间 */
    const missingUse = [
      '<?php',
      'namespace App\\Http;',
      '',
      'class NeedsImport',
      '{',
      '    public function run(): void',
      '    {',
      '        $logic = new ItemLogic();',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(sandbox, 'php-project', 'app', 'NeedsImport.php'), missingUse)
    const importActions = await call(router, 'assist.actions', {
      root: assistRoot, path: 'app/NeedsImport.php', content: missingUse, line: 8, column: 25,
    })
    const addAction = importActions.actions.find((a) => a.id === 'add-missing-use')
    check('assist 给出补 use 的操作', addAction !== undefined, JSON.stringify(importActions.actions.map((a) => a.id)))
    check(
      'assist 补 use 的文本是 use App\\ItemLogic;',
      addAction !== undefined && addAction.edits.some((e) => e.text.includes('use App\\ItemLogic;')),
      JSON.stringify(addAction),
    )
    /* 编辑里不能出现 Infinity/NaN（JSON 序列化成 null 后客户端算列号会崩） */
    check(
      'assist 补 use 的编辑不含非法列号',
      addAction !== undefined
        && addAction.edits.every((e) => Number.isFinite(e.line) && (e.startColumn === undefined || Number.isFinite(e.startColumn))),
      JSON.stringify(addAction?.edits),
    )
    /* 同命名空间不该提示补 use */
    const sameNs = await call(router, 'assist.actions', {
      root: assistRoot, path: 'app/Demo.php', content: unusedUse, line: 11, column: 25,
    })
    check('assist 同命名空间不补 use', sameNs.actions.every((a) => a.id !== 'add-missing-use'), JSON.stringify(sameNs.actions.map((a) => a.id)))

    /* new 加括号：PHP < 8.4 时 (new X())->m() 必须保留括号 */
    const rawNew = [
      '<?php',
      'namespace App;',
      '',
      'class Chain',
      '{',
      '    public function run(): void',
      '    {',
      '        $x = new Admin()->delete();',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(sandbox, 'php-project', 'app', 'Chain.php'), rawNew)
    const parenActions = await call(router, 'assist.actions', {
      root: assistRoot, path: 'app/Chain.php', content: rawNew, line: 8, column: 20,
    })
    const parenAction = parenActions.actions.find((a) => a.id === 'wrap-new-parens')
    check('assist 给出 new 加括号的操作', parenAction !== undefined, JSON.stringify(parenActions.actions.map((a) => a.id)))
    check(
      'assist 加括号的编辑内容正确',
      parenAction !== undefined && parenAction.edits.length === 1 && /new Admin\(\)/.test(parenAction.edits[0].text),
      JSON.stringify(parenAction),
    )

    /* 干净文件不给多余操作 */
    const cleanActions = await call(router, 'assist.actions', {
      root: assistRoot, path: 'app/User.php', content: '<?php\nnamespace App;\n\nclass User\n{\n}\n', line: 4, column: 7,
    })
    check('assist 干净文件不给 new 加括号', cleanActions.actions.every((a) => a.id !== 'wrap-new-parens'), JSON.stringify(cleanActions.actions.map((a) => a.id)))

    /* 折叠：大括号、<style> 块 */
    const foldSrc = [
      '<?php',
      'class Fold',
      '{',
      '    public function a(): void',
      '    {',
      '        if (true) {',
      '            echo 1;',
      '        }',
      '    }',
      '}',
      '',
    ].join('\n')
    const foldOut = await call(router, 'assist.folding', { root: assistRoot, path: 'app/Fold.php', content: foldSrc, language: 'php' })
    /* 约定：`{` 所在行是 start，配对 `}` 所在行是 end（与 VS Code 的括号折叠一致）。
       class 的 `{` 在第 3 行、`}` 在第 10 行。 */
    check('assist.folding 返回 PHP 大括号区间', foldOut.ranges.some((r) => r.start === 3 && r.end === 10), JSON.stringify(foldOut.ranges))
    check('assist.folding 也给出方法体区间', foldOut.ranges.some((r) => r.start === 5 && r.end === 9), JSON.stringify(foldOut.ranges))
    check('assist.folding 区间都是跨行的', foldOut.ranges.every((r) => r.end > r.start), JSON.stringify(foldOut.ranges))

    const foldView = [
      '<?php echo $x; ?>',
      '<style>',
      '.a {',
      '  color: red;',
      '}',
      '</style>',
      '<div>',
      '  <p>x</p>',
      '</div>',
      '',
    ].join('\n')
    const foldViewOut = await call(router, 'assist.folding', { root: assistRoot, path: 'templates/fold.php', content: foldView, language: 'php' })
    check('assist.folding 认出 <style> 块', foldViewOut.ranges.some((r) => r.start === 2 && r.end === 6), JSON.stringify(foldViewOut.ranges))

    /* 模板里的成对标签也要能折（`<style>` 之外还有 <div> 等） */
    const foldTags = [
      '<div class="outer">',
      '  <div class="inner">',
      '    <p>x</p>',
      '  </div>',
      '</div>',
      '',
    ].join('\n')
    const foldTagsOut = await call(router, 'assist.folding', { root: assistRoot, path: 'templates/tags.php', content: foldTags, language: 'php' })
    check('assist.folding 认出成组标签', foldTagsOut.ranges.some((r) => r.start === 1 && r.end === 5), JSON.stringify(foldTagsOut.ranges))
    check('assist.folding 自闭合标签不产生区间', foldTagsOut.ranges.every((r) => r.start !== 3 || r.end !== 3), JSON.stringify(foldTagsOut.ranges))

    const foldJs = 'function f() {\n  return 1;\n}\n'
    const foldJsOut = await call(router, 'assist.folding', { root: assistRoot, path: 'app/x.js', content: foldJs, language: 'javascript' })
    check('assist.folding 对 JS 也给区间', foldJsOut.ranges.some((r) => r.start === 1 && r.end === 3), JSON.stringify(foldJsOut.ranges))
  }

  console.log('健壮性回归（深度扫描发现的 12 个缺陷 + 5 条小增强）')
  {
    const hRoot = (await call(router, 'project.open', { path: join(sandbox, 'php-project') })).root

    /* #3 CRLF：Prettier 默认 endOfLine=lf，会把 CRLF 文件整篇换成 LF，
       跨平台项目按一次 ⇧⌥F 就变成「每一行都改了」的巨型 diff。必须按原文还原。 */
    const crlfPhp = '<?php\r\n$a   =   1;\r\n$b   =   2;\r\n'
    const crlfOut = await call(router, 'format.document', { root: hRoot, path: 'app/crlf.php', content: crlfPhp })
    check('format 保留 CRLF 换行风格', crlfOut.content.includes('\r\n') && !/[^\r]\n/.test(crlfOut.content), JSON.stringify(crlfOut.content))
    const crlfJs = 'const a   = 1\r\nconst b  = 2\r\n'
    const crlfJsOut = await call(router, 'format.document', { root: hRoot, path: 'app/crlf.js', content: crlfJs })
    check('format 对 JS 也保留 CRLF', crlfJsOut.content.includes('\r\n') && !/[^\r]\n/.test(crlfJsOut.content), JSON.stringify(crlfJsOut.content))

    /* #1 `</script>` 字面量：正则版块边界会把模板字符串拦腰截断，产出非法 JS。
       现在块边界由字符串/注释感知的扫描算，字面量不能当闭合。 */
    const scriptLiteral = [
      '<?php echo $x; ?>',
      '<div>x</div>',
      '<script>',
      'const s = `</script>`;',
      'const a   =   1;',
      '</script>',
      '',
    ].join('\n')
    const literalOut = await call(router, 'format.document', { root: hRoot, path: 'templates/literal.php', content: scriptLiteral })
    check('format 不被 </script> 字面量截断', literalOut.content.includes('const a = 1;'), JSON.stringify(literalOut.content))
    check('format 不把 </script> 字面量拆成两行', /const s = `<\/script>`;/.test(literalOut.content), JSON.stringify(literalOut.content))

    /* #7 HTML 注释里的 <style> 不是真段：否则注释里的假 CSS 会去跑 CSS 服务并报 Unknown property */
    const commentedStyle = [
      '<?php echo $x; ?>',
      '<!-- <style>.a { colour: red; }</style> -->',
      '<div class="x">hi</div>',
      '',
    ].join('\n')
    const commentedCtx = await call(router, 'embedded.context', {
      root: hRoot, path: 'templates/commented.php', language: 'php', content: commentedStyle, offset: commentedStyle.indexOf('colour'),
    })
    check('embedded 不把 HTML 注释里的 <style> 当真段', commentedCtx.kind !== 'css', JSON.stringify(commentedCtx))
    const commentedDiag = await call(router, 'embedded.diagnostics', {
      root: hRoot, path: 'templates/commented.php', language: 'php', content: commentedStyle,
    })
    check('embedded 不对注释里的假 CSS 报诊断', commentedDiag.diagnostics.length === 0, JSON.stringify(commentedDiag.diagnostics))

    /* #2 trait use：类体里的 `use SomeTrait;` 是组合 trait，不是 import，删掉类就废了 */
    const traitUse = [
      '<?php',
      'namespace App;',
      '',
      'use App\\Admin;',
      '',
      'class UsesTrait',
      '{',
      '    use SomeTrait;',
      '',
      '    public function run(): void',
      '    {',
      '        $admin = new Admin();',
      '    }',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(sandbox, 'php-project', 'app', 'UsesTrait.php'), traitUse)
    const traitActions = await call(router, 'assist.actions', {
      root: hRoot, path: 'app/UsesTrait.php', content: traitUse, line: 8, column: 10,
    })
    const traitRemove = traitActions.actions.filter((a) => a.id === 'remove-unused-use')
    check('assist 不动类体里的 trait use', traitRemove.length === 0, JSON.stringify(traitRemove))

    /* 小增强：多个未使用 use 合并成一个操作，并带 detail */
    const manyUnused = [
      '<?php',
      'namespace App;',
      '',
      'use App\\Admin;',
      'use App\\User;',
      'use App\\Note;',
      '',
      'class ManyUnused',
      '{',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(sandbox, 'php-project', 'app', 'ManyUnused.php'), manyUnused)
    const manyActions = await call(router, 'assist.actions', {
      root: hRoot, path: 'app/ManyUnused.php', content: manyUnused, line: 8, column: 10,
    })
    const manyRemove = manyActions.actions.filter((a) => a.id === 'remove-unused-use')
    check('assist 把多个未使用 use 合成一个操作', manyRemove.length === 1 && manyRemove[0].edits.length === 3, JSON.stringify(manyRemove))
    check('assist 合并操作带 detail 清单', typeof manyRemove[0]?.detail === 'string' && manyRemove[0].detail.includes('Admin'), JSON.stringify(manyRemove[0]))

    /* #5 .prettierrc 改会话内立即可见（Prettier 的 resolveConfig 有模块级缓存） */
    writeFileSync(join(sandbox, 'php-project', '.prettierrc'), JSON.stringify({ tabWidth: 2 }))
    const cfgTwo = await call(router, 'format.document', { root: hRoot, path: 'app/crlf.php', content: '<?php\nif ($a) {\n$b = 1;\n}\n' })
    writeFileSync(join(sandbox, 'php-project', '.prettierrc'), JSON.stringify({ tabWidth: 8 }))
    const cfgEight = await call(router, 'format.document', { root: hRoot, path: 'app/crlf.php', content: '<?php\nif ($a) {\n$b = 1;\n}\n' })
    check('format 改 .prettierrc 后立即生效', cfgTwo.content !== cfgEight.content && /\n {8}\$b/.test(cfgEight.content), JSON.stringify({ two: cfgTwo.content, eight: cfgEight.content }))
    rmSync(join(sandbox, 'php-project', '.prettierrc'), { force: true })

    /* PHP 模板内嵌 <style>/<script> 必须走项目 Prettier 配置；换配置后块缓存也要失效。 */
    const embeddedConfigDir = join(sandbox, 'embedded-config-project')
    mkdirSync(embeddedConfigDir, { recursive: true })
    writeFileSync(join(embeddedConfigDir, '.prettierrc'), JSON.stringify({ singleQuote: true }))
    const embeddedConfigRoot = (await call(router, 'project.open', { path: embeddedConfigDir })).root
    const embeddedConfigPath = 'view.php'
    const embeddedQuoteView = [
      '<?php echo $x; ?>',
      '<style>.embedded-quote::after{content:"x"}</style>',
      '<script>const embeddedQuote = "x"</script>',
      '',
    ].join('\n')
    const embeddedSingle = await call(router, 'format.document', {
      root: embeddedConfigRoot, path: embeddedConfigPath, content: embeddedQuoteView,
    })
    check(
      'format 内嵌 <style>/<script> 遵守项目 .prettierrc',
      embeddedSingle.content.includes("content: 'x';") && embeddedSingle.content.includes("const embeddedQuote = 'x';"),
      JSON.stringify(embeddedSingle.content),
    )
    writeFileSync(join(embeddedConfigDir, '.prettierrc'), JSON.stringify({ singleQuote: false }))
    const embeddedDouble = await call(router, 'format.document', {
      root: embeddedConfigRoot, path: embeddedConfigPath, content: embeddedQuoteView,
    })
    check(
      'format 换 .prettierrc 后内嵌块缓存失效',
      embeddedDouble.content.includes('content: "x";') && embeddedDouble.content.includes('const embeddedQuote = "x";'),
      JSON.stringify(embeddedDouble.content),
    )

    /* #6 svelte 真的能格式化（Prettier 内置没有 svelte parser，靠 prettier-plugin-svelte） */
    const svelteOut = await call(router, 'format.document', {
      root: hRoot, path: 'app/sample.svelte', content: '<script>let a=1</script>\n<div class="x"><p>hi</p></div>\n',
    })
    check('format 支持 svelte', svelteOut.content.includes('let a = 1;'), JSON.stringify(svelteOut.content))

    /* #12 format.document 与 format.range 的 range 校验口径统一 */
    let badRangeRejected = false
    try {
      await call(router, 'format.document', { root: hRoot, path: 'app/crlf.php', content: '<?php\n$a = 1;\n', rangeStart: 0, rangeEnd: 9999 })
    } catch (error) {
      badRangeRejected = error.code === 'bad-range'
    }
    check('format.document 也拒绝越界 rangeEnd', badRangeRejected)

    /* #8 新建未保存的空文件：客户端把 content:'' 发过来，不能去读磁盘报 404 */
    let emptyLintOk = true
    let emptyLintDetail = ''
    try {
      const emptyLint = await call(router, 'lint.javascript', { root: hRoot, path: 'app/brand-new.php', language: 'php', content: '' })
      emptyLintDetail = JSON.stringify(emptyLint)
      emptyLintOk = Array.isArray(emptyLint.diagnostics) && emptyLint.diagnostics.length === 0
    } catch (error) {
      emptyLintOk = false
      emptyLintDetail = `${error.code}: ${error.message}`
    }
    check('空文件诊断不弹 404', emptyLintOk, emptyLintDetail)

    /* 小增强：emmet 返回 reason，客户端与文档都有依据 */
    const emmetNoAbbr = await call(router, 'emmet.expand', { root: hRoot, path: 'templates/literal.php', language: 'php', content: '<?php\n$a = 1;\n', offset: 9 })
    check('emmet 无缩写时给出 reason', emmetNoAbbr.content === null && emmetNoAbbr.reason === 'php-block', JSON.stringify(emmetNoAbbr))

    /* 小增强：lsp.status 暴露 docker / format 自查字段 */
    const statusOut = await call(router, 'lsp.status', {})
    check('lsp.status 暴露 docker 状态', statusOut.docker !== undefined && typeof statusOut.docker.available === 'boolean', JSON.stringify(statusOut.docker))
    check('lsp.status 暴露 format 配置来源', statusOut.format !== undefined && statusOut.format.configCache === false, JSON.stringify(statusOut.format))

    /* #11 折叠截断不再是静默的 */
    const foldOut = await call(router, 'assist.folding', { root: hRoot, path: 'app/ItemLogic.php', content: '<?php\nfunction f() {\n  return 1;\n}\n', language: 'php' })
    check('assist.folding 报告是否截断', foldOut.truncated === false && typeof foldOut.total === 'number', JSON.stringify({ truncated: foldOut.truncated, total: foldOut.total }))

    /* #10 embedded.diagnostics 命中缓存时明确标记 */
    const cachedBody = { root: hRoot, path: 'templates/clean2.php', language: 'php', content: '<?php\n<style>\n.a { color: red; }\n</style>\n' }
    const firstDiag = await call(router, 'embedded.diagnostics', cachedBody)
    const secondDiag = await call(router, 'embedded.diagnostics', cachedBody)
    check('embedded.diagnostics 第二次命中缓存', firstDiag.cached === false && secondDiag.cached === true, JSON.stringify({ first: firstDiag.cached, second: secondDiag.cached }))

    /* #4 干净文件诊断不再固定卡满超时 */
    const cleanPhp = '<?php\nnamespace App;\n\nclass CleanOne\n{\n    public function run(): void\n    {\n        $a = 1;\n    }\n}\n'
    writeFileSync(join(sandbox, 'php-project', 'app', 'CleanOne.php'), cleanPhp)
    await call(router, 'lsp.diagnostics', { root: hRoot, path: 'app/CleanOne.php', language: 'php', content: cleanPhp })
    const cleanStart = Date.now()
    const cleanSecond = await call(router, 'lsp.diagnostics', { root: hRoot, path: 'app/CleanOne.php', language: 'php', content: cleanPhp })
    const cleanElapsed = Date.now() - cleanStart
    check('干净文件第二次诊断不再等超时', cleanElapsed < 1200 && cleanSecond.diagnostics.length === 0, `${cleanElapsed}ms ${JSON.stringify(cleanSecond.diagnostics)}`)
  }

  console.log('性能优化（缓存与批处理）')
  {
    /* 800 个内嵌块：同内容的块必须命中块级缓存，来回跳变说明缓存没生效或被顺序污染。 */
    const perfRoot = (await call(router, 'project.open', { path: join(sandbox, 'php-project') })).root
    const block = '<style>.a{color:red;margin:0}</style>\n'
    const manyBlocks = '<?php $x=1; ?>\n' + block.repeat(200)
    const firstBlocks = await call(router, 'format.document', { root: perfRoot, path: 'perf.php', content: manyBlocks })
    const blockStart = Date.now()
    const secondBlocks = await call(router, 'format.document', { root: perfRoot, path: 'perf.php', content: manyBlocks })
    const blockElapsed = Date.now() - blockStart
    check('重复内嵌块格式化命中缓存', blockElapsed < 120 && firstBlocks.content === secondBlocks.content, `${blockElapsed}ms`)
    check('内嵌块缓存不影响输出正确性', secondBlocks.content.includes('.a {') && secondBlocks.content.split('</style>').length === 201, '')

    /* ESLint：同内容第二次必须 0 成本，改内容必须重算（两者都要，只测一个会漏掉「拿旧结果当新结果」）。 */
    const jsSource = 'const a = 1;\n' + Array.from({ length: 1200 }, (_, index) => `function f${index}(x) { return x + ${index}; }`).join('\n')
    await call(router, 'lint.javascript', { root: perfRoot, path: 'perf.js', language: 'javascript', content: jsSource })
    const lintStart = Date.now()
    const lintAgain = await call(router, 'lint.javascript', { root: perfRoot, path: 'perf.js', language: 'javascript', content: jsSource })
    const lintElapsed = Date.now() - lintStart
    check('ESLint 同内容第二次命中缓存', lintElapsed < 60 && Array.isArray(lintAgain.diagnostics), `${lintElapsed}ms`)
    const lintChanged = await call(router, 'lint.javascript', {
      root: perfRoot, path: 'perf.js', language: 'javascript', content: `${jsSource}\nconst b = undefinedName;\n`,
    })
    check('ESLint 内容变化时重新计算', lintChanged.diagnostics.length === 1 && lintChanged.diagnostics[0].code === 'no-undef', JSON.stringify(lintChanged.diagnostics))

    /* 内嵌诊断的缓存键要带 path，否则不同文件同内容会互相套用结论。 */
    const embSource = '<?php echo $x; ?>\n<style>.c1{color:red}</style>\n'
    const embA = await call(router, 'embedded.diagnostics', { root: perfRoot, path: 'emb-a.php', language: 'php', content: embSource })
    const embB = await call(router, 'embedded.diagnostics', { root: perfRoot, path: 'emb-b.php', language: 'php', content: embSource })
    check('内嵌诊断缓存按文件区分', embA.cached === false && embB.cached === false, `a=${embA.cached} b=${embB.cached}`)
    const embAgain = await call(router, 'embedded.diagnostics', { root: perfRoot, path: 'emb-a.php', language: 'php', content: embSource })
    check('内嵌诊断同文件同内容命中缓存', embAgain.cached === true)
  }

  console.log('返回形状一致性（小增强）')
  {
    /* 每种「没展开」都要能被客户端区分：只给 content: null 的话，界面只能统一当失败提示，
       而 php 段里按 Tab 本来就是正常的缩进动作，不该弹错。 */
    const phpOnly = '<?php\n$a = 1;\n'
    const phpTab = await call(router, 'emmet.expand', { language: 'php', content: phpOnly, offset: phpOnly.length - 1 })
    check('emmet 未展开时统一带 reason', typeof phpTab.reason === 'string' && phpTab.reason === 'php-block', JSON.stringify(phpTab))
    const plainTab = await call(router, 'emmet.expand', { language: 'html', content: 'hello', offset: 5 })
    check('emmet 无缩写时也带 segment 字段', Object.prototype.hasOwnProperty.call(plainTab, 'segment'), JSON.stringify(Object.keys(plainTab)))

    /* 折叠被截断时必须能被识别：静默砍到上限会让用户以为「后面那些块不能折叠」。 */
    const manyLines = Array.from({ length: 1400 }, (_, index) => `if ($a > ${index}) {\n    $b = ${index};\n}`).join('\n')
    const foldRoot = (await call(router, 'project.open', { path: join(sandbox, 'php-project') })).root
    const foldMany = await call(router, 'assist.folding', {
      root: foldRoot, path: 'fold-many.php', content: `<?php\n${manyLines}\n`, language: 'php',
    })
    check(
      '大文件折叠回报 truncated 与 total',
      typeof foldMany.truncated === 'boolean' && foldMany.total >= foldMany.ranges.length,
      JSON.stringify({ truncated: foldMany.truncated, total: foldMany.total, shown: foldMany.ranges.length }),
    )
    /* 超过上限时必须明说被截断，而不是静默砍掉 */
    const hugeLines = Array.from({ length: 1400 }, (_, index) => `if ($a > ${index}) {\n    $b = ${index};\n}`).join('\n')
    const foldHuge = await call(router, 'assist.folding', {
      root: foldRoot, path: 'fold-huge.php', content: `<?php\n${hugeLines}\n${hugeLines}\n`, language: 'php',
    })
    check(
      '折叠超过上限时回报 truncated',
      foldHuge.total > 2000 ? foldHuge.truncated === true && foldHuge.ranges.length <= 2000 : foldHuge.truncated === false,
      JSON.stringify({ truncated: foldHuge.truncated, total: foldHuge.total, shown: foldHuge.ranges.length }),
    )
  }

  console.log('深度测试回归（越界 / 段边界 / 字符串误报 / 空文档）')
  {
    const dRoot = (await call(router, 'project.open', { path: join(sandbox, 'php-project') })).root
    const rejects = async (method, body) => {
      try {
        await call(router, method, body)
        return null
      } catch (error) {
        return error?.code ?? error?.message ?? 'unknown'
      }
    }

    /* #1 三条路由的越界口径必须一致：embedded / assist 早就拦了，format 漏了，
       能用 `../x.php` 格式化项目外的文件。 */
    const outsideDoc = await rejects('format.document', { root: dRoot, path: '../outside.php', content: '<?php $a   =   1;' })
    check('format.document 拒绝越界路径', outsideDoc === 'path-outside', String(outsideDoc))
    const outsideRange = await rejects('format.range', {
      root: dRoot, path: '../outside.php', content: '<?php $a   =   1;', start: 0, end: 3,
    })
    check('format.range 拒绝越界路径', outsideRange === 'path-outside', String(outsideRange))
    const insideDoc = await call(router, 'format.document', { root: dRoot, path: 'app/inside.php', content: '<?php $a   =   1;' })
    check('format.document 正常路径仍可用', insideDoc.content.includes('$a = 1;'), JSON.stringify(insideDoc.content))

    /* #2 段边界：左闭右开区间下，光标贴 `<style>` / `</style>` 都必须算内层。
       曾把 `<=` 写成 `<`，导致 `<style>` 后第一个字符不展开 CSS。 */
    const styleDoc = '<style>df</style>'
    const afterOpen = await call(router, 'embedded.context', {
      root: dRoot, path: 'templates/boundary.php', language: 'php', content: styleDoc, offset: styleDoc.indexOf('d'),
    })
    check('embedded 光标贴 <style> 判为 css 段', afterOpen.kind === 'css', JSON.stringify(afterOpen))
    const beforeClose = await call(router, 'embedded.context', {
      root: dRoot, path: 'templates/boundary.php', language: 'php', content: styleDoc, offset: styleDoc.indexOf('</style>'),
    })
    check('embedded 光标贴 </style> 仍判为 css 段', beforeClose.kind === 'css', JSON.stringify(beforeClose))
    const openTagEnd = await call(router, 'embedded.context', {
      root: dRoot, path: 'templates/boundary.php', language: 'php', content: styleDoc, offset: styleDoc.indexOf('>') + 1,
    })
    check('embedded 光标在开标签后一个字符判为 css 段', openTagEnd.kind === 'css', JSON.stringify(openTagEnd))
    const firstCharAbbr = await call(router, 'emmet.expand', { language: 'php', content: '<style>df</style>', offset: 9 })
    check('emmet 光标贴 </style> 仍能展开 CSS', firstCharAbbr.content === 'display: flex;', JSON.stringify(firstCharAbbr))

    /* #3 字符串/注释里的 `new X()->` 不是可执行表达式，给出 quickfix 等于引导改坏内容 */
    const wrapOf = async (content) => (await call(router, 'assist.actions', {
      root: dRoot, path: 'app/assist.php', content,
    })).actions.filter((item) => item.id === 'wrap-new-parens')
    const inString = await wrapOf('<?php\n$msg = "call new Foo()->bar()";\n')
    check('字符串里的 new 不报加括号', inString.length === 0, JSON.stringify(inString.map((item) => item.title)))
    const inComment = await wrapOf('<?php\n// new Foo()->bar() 是旧的写法\n$x = 1;\n')
    check('行注释里的 new 不报加括号', inComment.length === 0, JSON.stringify(inComment.map((item) => item.title)))
    const inBlockComment = await wrapOf('<?php\n/* new Foo()->bar() */\n$x = 1;\n')
    check('块注释里的 new 不报加括号', inBlockComment.length === 0, JSON.stringify(inBlockComment.map((item) => item.title)))
    const realExpr = await wrapOf('<?php\n$x = new Foo()->bar();\n')
    check('真实 new 表达式仍报加括号', realExpr.length === 1 && realExpr[0].title.includes('(new Foo())'), JSON.stringify(realExpr.map((item) => item.title)))
    const mixed = await wrapOf('<?php\n$s = "x";\n$y = new Foo()->bar();\n// new Bar()->baz()\n')
    check('混合场景只报真实那一处', mixed.length === 1 && mixed[0].title.includes('Foo'), JSON.stringify(mixed.map((item) => item.title)))

    /* #4 空文档：模板语言的语法由内嵌段决定，空内容切不出段，不能因此报「语言不支持」 */
    for (const language of ['html', 'php', 'vue', 'svelte']) {
      const empty = await call(router, 'emmet.expand', { language, content: '', offset: 0 })
      check(`emmet 空文档 ${language} 不报语言不支持`, empty.content === null && empty.reason === 'empty-document', JSON.stringify(empty))
    }
    const blank = await call(router, 'emmet.expand', { language: 'html', content: '   ', offset: 3 })
    check('emmet 空白内容仍是 no-abbreviation', blank.reason === 'no-abbreviation', JSON.stringify(blank))
    const wrongLang = await rejects('emmet.expand', { language: 'python', content: 'x = 1', offset: 0 })
    check('emmet 非空的不支持语言仍报错', wrongLang === 'unsupported-language', String(wrongLang))
    const badOffset = await rejects('emmet.expand', { language: 'html', content: '<div>', offset: 99 })
    check('emmet 越界光标仍报错', badOffset === 'bad-offset', String(badOffset))

    /* #5 数字开头的缩写：`const a = 1` 末尾按 Tab 曾展开成 `<1></1>`，html 里 `1.5` 变
       `<1 class="5">`。合法 markup 缩写都以字母或 `!` 开头，带数字的 `div*3`/`h2`/`w100` 不受影响。 */
    for (const [language, content, offset] of [
      ['javascript', 'const a = 1', 11],
      ['html', '1.5', 3],
      ['html', '<div>1', 6],
    ]) {
      const numeric = await call(router, 'emmet.expand', { language, content, offset })
      check(`emmet 数字开头不展开 ${language} ${JSON.stringify(content)}`, numeric.content === null && numeric.skipped === true, JSON.stringify(numeric))
    }
    for (const [content, expected] of [['div*3', '<div></div>\n<div></div>\n<div></div>'], ['h2', '<h2></h2>']]) {
      const kept = await call(router, 'emmet.expand', { language: 'html', content, offset: content.length })
      check(`emmet 带数字的合法缩写仍展开 ${content}`, kept.content === expected, JSON.stringify(kept.content))
    }
    const cssNum = await call(router, 'emmet.expand', { language: 'css', content: 'w100', offset: 4 })
    check('emmet css 带数字缩写仍展开', cssNum.content === 'width: 100px;', JSON.stringify(cssNum.content))
  }

  console.log('ssh / assets / placeholders')
  const sshHosts = await call(router, 'ssh.hosts')
  check('ssh.hosts shape', Array.isArray(sshHosts.hosts))
  check('ssh.hosts 报告 ssh 可用性', typeof sshHosts.available === 'boolean', String(sshHosts.available))
  const savedSshEnv = { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
  try {
    const captureSshCandidates = async (platform) => {
      const seen = []
      await ssh.findSshBinary({
        platform,
        exec: async (file) => {
          seen.push(file)
          const error = new Error('missing')
          error.code = 'ENOENT'
          throw error
        },
      })
      return seen
    }
    delete process.env.SystemRoot
    delete process.env.windir
    const defaultSshCandidates = await captureSshCandidates('win32')
    check('ssh win32 默认回退 C:\\Windows', JSON.stringify(defaultSshCandidates) === JSON.stringify(['ssh', 'C:\\Windows\\System32\\OpenSSH\\ssh.exe']), JSON.stringify(defaultSshCandidates))
    process.env.SystemRoot = 'D:\\CustomWindows\\'
    process.env.windir = 'E:\\IgnoredWindows'
    const systemRootCandidates = await captureSshCandidates('win32')
    check('ssh win32 优先 SystemRoot 且归一尾分隔符', JSON.stringify(systemRootCandidates) === JSON.stringify(['ssh', 'D:\\CustomWindows\\System32\\OpenSSH\\ssh.exe']), JSON.stringify(systemRootCandidates))
    delete process.env.SystemRoot
    process.env.windir = 'E:\\OtherWindows'
    const windirCandidates = await captureSshCandidates('win32')
    check('ssh win32 无 SystemRoot 时使用 windir', JSON.stringify(windirCandidates) === JSON.stringify(['ssh', 'E:\\OtherWindows\\System32\\OpenSSH\\ssh.exe']), JSON.stringify(windirCandidates))
    const posixCandidates = await captureSshCandidates('darwin')
    check('ssh 非 win32 只探测 PATH 中的 ssh', JSON.stringify(posixCandidates) === JSON.stringify(['ssh']), JSON.stringify(posixCandidates))
    const accessError = new Error('permission denied')
    accessError.code = 'EACCES'
    const fallback = await ssh.findSshBinary({
      candidates: ['blocked', 'usable'],
      exec: async (file) => {
        if (file === 'blocked') throw accessError
        return ''
      },
    })
    check('ssh 不可执行时继续探测下一个候选', fallback === 'usable', fallback)
  } finally {
    if (savedSshEnv.SystemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = savedSshEnv.SystemRoot
    if (savedSshEnv.windir === undefined) delete process.env.windir
    else process.env.windir = savedSshEnv.windir
  }
  const sshIncludeDir = join(sandbox, 'ssh-include')
  mkdirSync(join(sshIncludeDir, 'config.d'), { recursive: true })
  writeFileSync(join(sshIncludeDir, 'config.d', 'work.conf'), 'Host work\n  HostName work.example.com\n')
  const expandedSsh = await ssh.expandSshConfig('Include config.d/*.conf\nHost direct\n  HostName direct.example.com\n', sshIncludeDir)
  const expandedHosts = ssh.parseSshConfig(expandedSsh)
  check('ssh_config Include 通配分片被展开', expandedHosts.some((host) => host.alias === 'work') && expandedHosts.some((host) => host.alias === 'direct'), JSON.stringify(expandedHosts))
  mkdirSync(join(sshIncludeDir, 'config spaces'), { recursive: true })
  writeFileSync(join(sshIncludeDir, 'config spaces', 'space.conf'), 'Host spaced\n  HostName spaced.example.com\n')
  const quotedSsh = await ssh.expandSshConfig('Include "config spaces/*.conf"\nHost direct\n  HostName direct.example.com\n', sshIncludeDir)
  const quotedHosts = ssh.parseSshConfig(quotedSsh)
  check('ssh_config Include 带引号含空格路径被展开', quotedHosts.some((host) => host.alias === 'spaced') && quotedHosts.some((host) => host.alias === 'direct'), JSON.stringify(quotedHosts))
  /* Windows 文件关联打开：命令行必须带 %1 与带引号的脚本路径 */
  const winCommand = openWith.windowsOpenCommand('C:\\Users\\x\\IdeCodeOpen\\open.ps1')
  check('windows open-with 命令行含 %1 与脚本', winCommand.includes('"%1"') && winCommand.includes('-File "C:\\Users\\x\\IdeCodeOpen\\open.ps1"'), winCommand)
  /* PowerShell 5 的 Set-Content -Encoding UTF8 会写 BOM，导致 pending 首行不是绝对路径 */
  check('windows open-with 脚本不用 Set-Content', openWith.windowsOpenScript().includes('WriteAllLines') && !openWith.windowsOpenScript().includes('Set-Content'))
  /* pending 逐行协议：只剥行尾 \r，保留路径首尾空格；含换行文件名协议不支持 */
  const parsedPending = openWith.parsePendingPaths('/tmp/trail-space.txt \r\n/tmp/keep-space .txt\n\n/tmp/crlf.txt\r\n')
  check('pending 解析保留首尾空格且只剥离行尾 CR', JSON.stringify(parsedPending) === JSON.stringify(['/tmp/trail-space.txt ', '/tmp/keep-space .txt', '/tmp/crlf.txt']), JSON.stringify(parsedPending))
  /* 冷启动时上一次请求若还在 pending 里，脚本追加会让同一路径出现两次；读取侧去重。 */
  const duplicatedPending = openWith.parsePendingPaths('/tmp/a.txt\n/tmp/a.txt\n/tmp/b.txt\n')
  check('pending 解析对重复路径去重', JSON.stringify(duplicatedPending) === JSON.stringify(['/tmp/a.txt', '/tmp/b.txt']), JSON.stringify(duplicatedPending))
  if (process.platform !== 'win32') {
    const pendingDir = join(sandbox, 'open-pending')
    mkdirSync(pendingDir, { recursive: true })
    const trailingFile = join(pendingDir, 'trail-space.txt ')
    writeFileSync(trailingFile, 'x\n')
    const pendingFile = join(pendingDir, 'pending.txt')
    writeFileSync(pendingFile, `${trailingFile}\r\n`, 'utf8')
    const pendingRead = await openWith.readPending(pendingFile)
    check('readPending 保留文件名尾部空格并解析为 file 条目', pendingRead.entries.length === 1 && pendingRead.entries[0].path === realpathSync(trailingFile) && pendingRead.entries[0].kind === 'file', JSON.stringify(pendingRead.entries))
    const manyFiles = []
    for (let index = 0; index < 21; index += 1) {
      const file = join(pendingDir, `many-${index}.txt`)
      writeFileSync(file, `${index}\n`)
      manyFiles.push(file)
    }
    writeFileSync(pendingFile, `${manyFiles.join('\n')}\n`, 'utf8')
    const manyRead = await openWith.readPending(pendingFile)
    check('readPending 不截断 20 个以上的多选文件', manyRead.entries.length === 21, String(manyRead.entries.length))
    rmSync(pendingDir, { recursive: true, force: true })
  }
  check('windows open-with 注册表路径带冒号', openWith.WIN_VERB_KEY.startsWith('HKCU:\\'))
  check('cmd 引号转义为双引号', quoteCmdToken('a "b" c') === '"a ""b"" c"', quoteCmdToken('a "b" c'))
  const monaco = await router.assets.find((item) => item.prefix === 'monaco').resolver('loader.js')
  check('monaco loader asset resolves', monaco !== undefined && monaco.type.includes('javascript'), JSON.stringify(monaco))
  const xterm = await router.assets.find((item) => item.prefix === 'xterm').resolver('xterm.js')
  check('xterm asset resolves', xterm !== undefined)

  /* 项目内二进制资源（图片/PDF 预览）：只服务已登记的项目根，路径不能逃出项目 */
  const projectAsset = router.assets.find((item) => item.prefix === 'project').resolver
  writeFileSync(join(root, 'docs-preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  const pngAsset = await projectAsset('docs-preview.png', new URL(`http://dsh.local/?root=${encodeURIComponent(root)}`))
  check('project asset resolves png with image mime', pngAsset.type === 'image/png' && pngAsset.path === join(root, 'docs-preview.png'), JSON.stringify(pngAsset))
  check('project asset uses no-cache header', pngAsset.cache === 'no-cache')
  let assetEscape = false
  try {
    await projectAsset('../outside.png', new URL(`http://dsh.local/?root=${encodeURIComponent(root)}`))
  } catch (error) {
    assetEscape = error.code === 'path-outside' || error.code === 'not-found'
  }
  check('project asset refuses path outside project', assetEscape)
  let assetNoRoot = false
  try {
    await projectAsset('docs-preview.png', new URL('http://dsh.local/'))
  } catch (error) {
    assetNoRoot = error.code === 'bad-request' || String(error.message).includes('root')
  }
  check('project asset requires root param', assetNoRoot)
  check('ws channel registered', router.sockets.some((item) => item.channel === 'terminal'))
  check('api method count', router.methods.size >= 20, String(router.methods.size))

  /* 桌面壳 dsh-app:// 页面：自定义 HTTP 路由会被 DSH 默认鉴权和来源围栏拦下（纯文本 unauthorized/403），
     终端 SSE 必须在路由鉴权之前的 webserver/request 中间件里自行校验票据并接管响应。 */
  console.log('terminal desktop SSE transport')
  {
    const middlewareRouter = makeRouter()
    let middleware = null
    let registeredRoute = false
    const fakeCtx = {
      get: () => undefined,
      webServer: {
        register() {
          registeredRoute = true
          return () => {}
        },
        registerUpgrade() {
          registeredRoute = true
          return () => {}
        },
      },
      on(event, handler) {
        if (event === 'webserver/request') middleware = handler
        return () => {
          if (middleware === handler) middleware = null
        }
      },
    }
    terminal.register(middlewareRouter, { ctx: fakeCtx, projects: new ProjectRegistry() })
    check('terminal SSE 走 webserver/request 中间件，不注册被默认鉴权拦截的路由', middleware !== null && !registeredRoute)
    const makeResponse = () => ({
      status: 0,
      headers: {},
      body: '',
      writableEnded: false,
      setHeader(key, value) {
        this.headers[key.toLowerCase()] = value
      },
      writeHead(status, headers = {}) {
        this.status = status
        Object.assign(this.headers, headers)
        return this
      },
      write(chunk) {
        this.body += chunk
        return true
      },
      end(chunk = '') {
        this.body += chunk
        this.writableEnded = true
      },
      once() {},
    })
    let nextCalls = 0
    const res = makeResponse()
    if (middleware !== null) await middleware({ method: 'GET', url: '/ide-code/terminal-stream', headers: {} }, res, async () => { nextCalls += 1 })
    check('terminal SSE 请求由中间件接管且无票据返回 JSON 401', nextCalls === 0 && res.status === 401 && JSON.parse(res.body).error.code === 'unauthorized', `${res.status} ${res.body}`)
    const otherRes = makeResponse()
    if (middleware !== null) await middleware({ method: 'GET', url: '/other', headers: {} }, otherRes, async () => { nextCalls += 1 })
    check('terminal SSE 中间件对其他路径继续 next', nextCalls === 1)
    for (const dispose of middlewareRouter.disposers) dispose()
  }

  /* 标准 LSP WorkspaceEdit 归一化：两种标准形态合并去重，越界/项目外/文件级操作计入 skipped。 */
  console.log('LSP WorkspaceEdit 与工作区符号兜底')
  {
    const editRoot = join(sandbox, 'edit-root')
    mkdirSync(editRoot, { recursive: true })
    writeFileSync(join(editRoot, 'a.ts'), 'const a = 1;\nlet b = 2;\n', 'utf8')
    const uri = pathToFileURL(join(editRoot, 'a.ts')).href
    const range = (a, b, c, d) => ({ start: { line: a, character: b }, end: { line: c, character: d } })
    const changesOnly = lsp.normalizeWorkspaceEdit(editRoot, {
      changes: { [uri]: [{ range: range(0, 0, 0, 3), newText: 'let' }, { range: range(0, 0, 0, 3), newText: 'let' }] },
    })
    check('changes 形态去重重复编辑并转成 1-based', changesOnly.edits.length === 1 && changesOnly.skipped === 0 && JSON.stringify(changesOnly.edits[0]) === JSON.stringify({ path: 'a.ts', line: 1, column: 1, endLine: 1, endColumn: 4, newText: 'let' }), JSON.stringify(changesOnly))
    const normalized = lsp.normalizeWorkspaceEdit(editRoot, {
      changes: { [uri]: [{ range: range(0, 1, 0, 2), newText: 'ignored' }] },
      documentChanges: [{ textDocument: { uri }, edits: [{ range: range(1, 2, 1, 5), newText: 'x' }, { range: range(1, 2, 1, 5), newText: 'x' }] }],
    })
    check('documentChanges 优先于 changes 并去重', normalized.edits.length === 1 && normalized.skipped === 0 && normalized.edits[0].newText === 'x', JSON.stringify(normalized))
    const badChanges = lsp.normalizeWorkspaceEdit(editRoot, {
      changes: {
        [uri]: [
          { range: range(0, 0, 0, 1), newText: 'ok' },
          { range: range(1, 1, 0, 0), newText: 'bad' },
          { range: range(0, 0, 0, 0) },
        ],
      },
    })
    check('畸形 changes 编辑计入 skipped', badChanges.edits.length === 1 && badChanges.skipped === 2, JSON.stringify(badChanges))
    const badDocChanges = lsp.normalizeWorkspaceEdit(editRoot, {
      changes: { [uri]: [{ range: range(0, 1, 0, 2), newText: 'ignored' }] },
      documentChanges: [
        { kind: 'create', uri },
        { textDocument: { uri: pathToFileURL(join(sandbox, 'outside.ts')).href }, edits: [] },
        { textDocument: { uri }, edits: [{ range: range(0, 0, 0, 1), newText: 'ok' }, { range: range(1, 1, 0, 0), newText: 'bad' }] },
      ],
    })
    check('documentChanges 畸形编辑/项目外/文件创建全部计入 skipped', badDocChanges.edits.length === 1 && badDocChanges.skipped === 3 && badDocChanges.edits[0].newText === 'ok', JSON.stringify(badDocChanges))
    const empty = lsp.normalizeWorkspaceEdit(editRoot, null)
    check('空 WorkspaceEdit 返回空列表', empty.edits.length === 0 && empty.skipped === 0)

    const symbolRoot = join(sandbox, 'symbol-project')
    mkdirSync(join(symbolRoot, 'src'), { recursive: true })
    mkdirSync(join(symbolRoot, 'node_modules', 'skip'), { recursive: true })
    writeFileSync(join(symbolRoot, 'src', 'demo.js'), 'export function greet() {}\nexport class Greeter {}\nexport const version = 1\n', 'utf8')
    writeFileSync(join(symbolRoot, 'src', 'tool.py'), 'def run():\n    pass\n\nclass Worker:\n    pass\n', 'utf8')
    writeFileSync(join(symbolRoot, 'node_modules', 'skip', 'hidden.js'), 'export function greet() {}\n', 'utf8')
    const symbolRootOpened = (await call(router, 'project.open', { path: symbolRoot })).root
    const slashVariant = `${symbolRootOpened.replace(/\\/g, '/')}/`
    const slashFound = await call(router, 'lsp.workspaceSymbols', { root: slashVariant, query: 'greet' })
    check('正斜杠与尾斜杠的根路径仍能被项目白名单识别', slashFound.source === 'fallback' && slashFound.symbols.length === 2, JSON.stringify(slashFound))
    const matched = await call(router, 'lsp.workspaceSymbols', { root: symbolRootOpened, query: 'greet' })
    check('workspaceSymbols 无语言服务时走 fallback 扫描', matched.source === 'fallback' && matched.symbols.length === 2 && matched.symbols.every((item) => item.path === 'src/demo.js'), JSON.stringify(matched))
    check('fallback 符号带相对路径与 1-based 行列', matched.symbols[0]?.path === 'src/demo.js' && matched.symbols[0]?.line === 1 && matched.symbols[0]?.column === 17, JSON.stringify(matched.symbols[0]))
    const allSymbols = await call(router, 'lsp.workspaceSymbols', { root: symbolRootOpened, query: '' })
    const names = new Set(allSymbols.symbols.map((item) => item.name))
    check('fallback 扫 JS/TS 与 Python 声明', ['greet', 'Greeter', 'version', 'run', 'Worker'].every((name) => names.has(name)), JSON.stringify([...names]))
    check('fallback 跳过 node_modules', allSymbols.symbols.every((item) => !item.path.startsWith('node_modules/')), JSON.stringify(allSymbols.symbols))
    const noSymbols = await call(router, 'lsp.workspaceSymbols', { root: symbolRootOpened, query: 'no-such-symbol-xyz' })
    check('fallback 按 query 过滤', noSymbols.symbols.length === 0, JSON.stringify(noSymbols))

    const detectRoot = join(sandbox, 'detect-languages')
    mkdirSync(detectRoot, { recursive: true })
    for (const name of ['composer.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle.kts', 'App.csproj', 'CMakeLists.txt', 'Gemfile', 'Package.swift', 'pubspec.yaml', '.luarc.json']) {
      writeFileSync(join(detectRoot, name), '', 'utf8')
    }
    const detected = await lsp.detectedWorkspaceLanguages(detectRoot)
    check('workspace 语言探测覆盖常见项目标记并保持顺序',
      JSON.stringify(detected) === JSON.stringify(['php', 'python', 'go', 'rust', 'java', 'kotlin', 'csharp', 'c', 'ruby', 'swift', 'dart', 'lua']),
      JSON.stringify(detected))

    const detectByExtension = join(sandbox, 'detect-extensions')
    mkdirSync(detectByExtension, { recursive: true })
    for (const name of ['index.php', 'main.py', 'main.go', 'lib.rs', 'Main.java', 'App.cs', 'main.cpp', 'tool.rb', 'App.swift', 'main.dart', 'init.lua']) {
      writeFileSync(join(detectByExtension, name), '', 'utf8')
    }
    const detectedByExtension = await lsp.detectedWorkspaceLanguages(detectByExtension)
    check('workspace 语言探测支持根目录源码扩展名且同服务去重',
      JSON.stringify(detectedByExtension) === JSON.stringify(['php', 'python', 'go', 'rust', 'java', 'csharp', 'c', 'ruby', 'swift', 'dart', 'lua']),
      JSON.stringify(detectedByExtension))

    const detectEmpty = join(sandbox, 'detect-empty')
    mkdirSync(detectEmpty, { recursive: true })
    const detectedEmpty = await lsp.detectedWorkspaceLanguages(detectEmpty)
    const detectedMissing = await lsp.detectedWorkspaceLanguages(join(sandbox, 'no-such-detect-dir'))
    check('workspace 语言探测对空目录/缺失目录返回空列表', detectedEmpty.length === 0 && detectedMissing.length === 0, JSON.stringify([detectedEmpty, detectedMissing]))

    /* 项目外定义：默认仍只保留项目内；definition 允许外部 file:// 并登记 allowlist；虚拟 URI 单独计数。 */
    const externalRoot = join(sandbox, 'external-defs')
    mkdirSync(externalRoot, { recursive: true })
    const externalFile = join(externalRoot, 'stdlib.py')
    writeFileSync(externalFile, 'def external_helper():\n    return 42\n# naïve ✓\n', 'utf8')
    const externalUri = pathToFileURL(externalFile).href
    const externalRange = (line, character) => ({ start: { line, character }, end: { line, character: character + 4 } })
    const externalDefault = lsp.normalizeLocations(symbolRootOpened, [{ uri: externalUri, range: externalRange(0, 4) }])
    check('normalizeLocations 默认仍过滤项目外定义', externalDefault.length === 0, JSON.stringify(externalDefault))
    let externalBefore = null
    try {
      await call(router, 'lsp.readExternal', { root: symbolRootOpened, path: externalFile })
    } catch (error) {
      externalBefore = error
    }
    check('lsp.readExternal 未授权外部路径返回 403', externalBefore?.code === 'external-not-allowed', externalBefore?.code)
    const externalMatches = lsp.normalizeLocations(symbolRootOpened, [{ uri: externalUri, range: externalRange(0, 4) }], true)
    check('definition 外部匹配带 external/absolutePath 与 1-based 行列',
      externalMatches.length === 1 && externalMatches[0].external === true && externalMatches[0].absolutePath === externalFile && externalMatches[0].path === externalFile && externalMatches[0].line === 1 && externalMatches[0].column === 5,
      JSON.stringify(externalMatches))
    const externalRead = await call(router, 'lsp.readExternal', { root: symbolRootOpened, path: externalFile })
    check('lsp.readExternal 读取最近定义过的外部文件并保留 UTF-8', externalRead.content.includes('external_helper') && externalRead.content.includes('naïve ✓') && externalRead.name === 'stdlib.py' && externalRead.absolutePath === resolve(externalFile), JSON.stringify(externalRead).slice(0, 200))
    const unlistedExternal = join(externalRoot, 'other.py')
    writeFileSync(unlistedExternal, 'SECRET = 1\n', 'utf8')
    let externalUnlisted = null
    try {
      await call(router, 'lsp.readExternal', { root: symbolRootOpened, path: unlistedExternal })
    } catch (error) {
      externalUnlisted = error
    }
    check('lsp.readExternal 拒绝同目录未授权文件', externalUnlisted?.code === 'external-not-allowed', externalUnlisted?.code)
    const binaryExternal = join(externalRoot, 'binary.bin')
    writeFileSync(binaryExternal, Buffer.from([0, 1, 2, 3]))
    lsp.normalizeLocations(symbolRootOpened, [{ uri: pathToFileURL(binaryExternal).href, range: externalRange(0, 0) }], true)
    let externalBinary = null
    try {
      await call(router, 'lsp.readExternal', { root: symbolRootOpened, path: binaryExternal })
    } catch (error) {
      externalBinary = error
    }
    check('lsp.readExternal 拒绝二进制外部定义', externalBinary?.code === 'external-binary', externalBinary?.code)
    const largeExternal = join(externalRoot, 'large.txt')
    writeFileSync(largeExternal, 'x'.repeat(2 * 1024 * 1024 + 1), 'utf8')
    lsp.normalizeLocations(symbolRootOpened, [{ uri: pathToFileURL(largeExternal).href, range: externalRange(0, 0) }], true)
    let externalLarge = null
    try {
      await call(router, 'lsp.readExternal', { root: symbolRootOpened, path: largeExternal })
    } catch (error) {
      externalLarge = error
    }
    check('lsp.readExternal 拒绝超过 2 MB 的外部定义', externalLarge?.code === 'external-too-large', externalLarge?.code)
    check('lsp.unsupportedLocationCount 统计虚拟 URI 定义', lsp.unsupportedLocationCount([{ uri: 'jdt://contents/java.base/java/lang/String.class?=demo', range: externalRange(0, 0) }, { uri: externalUri, range: externalRange(0, 0) }]) === 1)
  }

  /* 终端跨平台纯逻辑：Windows PowerShell/cmd 参数分流、反斜杠 shell 标题、各平台默认 shell。 */
  console.log('terminal cross-platform shell')
  check('Windows PowerShell 传 -NoLogo', JSON.stringify(terminalShellArgs('win32', 'C:\\Windows\\System32\\powershell.exe')) === '["-NoLogo"]')
  check('Windows cmd.exe 不传 -NoLogo', JSON.stringify(terminalShellArgs('win32', 'C:\\Windows\\System32\\cmd.exe')) === '[]')
  check('Windows 反斜杠路径标题正确', terminalTitleFor('C:\\Program Files\\Git\\bin\\bash.exe') === 'bash', terminalTitleFor('C:\\Program Files\\Git\\bin\\bash.exe'))
  const noShellExists = async () => false
  check('Windows 默认回落 powershell.exe', (await resolveShellPath({ platform: 'win32', env: {}, exists: noShellExists })) === 'powershell.exe')
  check('Windows 优先使用 COMSPEC', (await resolveShellPath({ platform: 'win32', env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, exists: noShellExists })) === 'C:\\Windows\\System32\\cmd.exe')
  check('Apple Silicon macOS 默认 /bin/zsh', (await resolveShellPath({ platform: 'darwin', env: {}, exists: noShellExists })) === '/bin/zsh')

/* Host 本机围栏曾把 127.evil.com 当 127.* 放行；锁住拒绝与放行边界。 */
{
  console.log('host local request fence')
  check('WS 本机围栏拒绝 127.evil.com Host', localRequestAllowed({ headers: { host: '127.evil.com' } }) === false)
  check('WS 本机围栏仍允许 127.0.0.1', localRequestAllowed({ headers: { host: '127.0.0.1' } }) === true)
  check('WS 本机围栏仍允许 localhost', localRequestAllowed({ headers: { host: 'localhost' } }) === true)
}

/* APFS 大小写不敏感但保留输入大小写；客户端回传别名不能被当成未打开项目。 */
{
  console.log('project registry darwin root alias')
  const caseDir = join(sandbox, 'case-root')
  mkdirSync(caseDir, { recursive: true })
  const caseOpened = await call(router, 'project.open', { path: caseDir })
  const alias = join(dirname(caseOpened.root), basename(caseOpened.root).toUpperCase())
  try { statSync(alias) } catch { symlinkSync(caseOpened.root, alias) }
  let caseFound = null
  const originalPlatform = process.platform
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    try { caseFound = env.projects.ensure(alias) } catch (error) { caseFound = error }
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  }
  check('darwin 大小写不同的已打开根路径仍被识别', caseFound?.root === caseOpened.root, String(caseFound?.code ?? caseFound))
}

/* CreateProcess 不认 .ps1；必须经 PowerShell，且参数不能拼进命令行字符串。
   真实 Windows 无法执行 shebang 假 powershell.exe，该执行用例仅在非 Windows 跑。 */
if (process.platform !== 'win32') {
  console.log('win32 .ps1 external tool')
  const fakeBin = join(sandbox, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  const fakePowerShell = join(fakeBin, 'powershell.exe')
  writeFileSync(fakePowerShell, '#!/bin/sh\nprintf "%s\\n" "$@"\n')
  chmodSync(fakePowerShell, 0o755)
  const script = join(sandbox, 'tool.ps1')
  writeFileSync(script, '')
  const originalPlatform = process.platform
  const originalPath = process.env.PATH
  let spawned = null
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    process.env.PATH = `${fakeBin}${originalPath === undefined ? '' : delimiter + originalPath}`
    spawned = await new Promise((resolvePromise, rejectPromise) => {
      const child = processUtils.spawnExternal(script, ['a b', 'third'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const chunks = []
      child.stdout.on('data', (chunk) => chunks.push(chunk))
      child.stderr.on('data', (chunk) => chunks.push(chunk))
      child.on('error', rejectPromise)
      child.on('close', (code) => resolvePromise({ code, stdout: Buffer.concat(chunks).toString() }))
    })
  } catch (error) {
    spawned = { error }
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
  }
  const argv = spawned?.stdout?.trim().split('\n') ?? []
  check('win32 .ps1 走 powershell.exe 且参数按数组传递',
    spawned?.code === 0 && argv[0] === '-NoProfile' && argv[1] === '-ExecutionPolicy' && argv[2] === 'Bypass' && argv[3] === '-File' && argv[4] === script && argv[5] === 'a b' && argv[6] === 'third',
    JSON.stringify(spawned))
}

/* 硬编码 /tmp 在 Windows 不存在且异常被吞；日志路径必须跟系统临时目录一致。 */
{
  console.log('dev debug log path')
  const devUrl = new URL('../host/dev.js', import.meta.url).href
  const childSource = 'import(' + JSON.stringify(devUrl) + ").then((m) => m.debugLog('selftest-debug-log'))"
  const logPath = join(sandbox, 'ide-code-debug.log')
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', childSource], {
      env: { ...process.env, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox, IDE_CODE_DEBUG: '1' },
      stdio: 'ignore',
    })
  } catch {}
  let written = false
  try { written = readFileSync(logPath, 'utf8').includes('selftest-debug-log') } catch {}
  check('dev.debugLog 使用系统临时目录而非硬编码 /tmp', written, logPath)
}

/* 双端兼容：Windows 进程树终止、剪贴板路径首尾空格、上传文件名非法字符。 */
{
  console.log('cross-platform process kill / clipboard / upload name')
  /* Windows LSP/安装进程由 cmd.exe 包装，kill 只结束壳；必须 taskkill /T /F 杀整棵树。 */
  check('killProcessTree exported for LSP and npm install', typeof processUtils.killProcessTree === 'function')
  if (typeof processUtils.killProcessTree === 'function') {
    const killed = []
    processUtils.killProcessTree({ pid: 4321, kill: () => killed.push('signal') }, {
      platform: 'win32',
      taskkill: (args) => killed.push(`taskkill:${args.join(' ')}`),
    })
    check('win32 kills whole process tree via taskkill', killed.length === 1 && killed[0] === 'taskkill:/PID 4321 /T /F', JSON.stringify(killed))
    const unixKilled = []
    processUtils.killProcessTree({ pid: 99, kill: (signal) => unixKilled.push(signal) }, { platform: 'darwin', taskkill: () => unixKilled.push('taskkill') })
    check('macOS kills child directly with SIGKILL', unixKilled.length === 1 && unixKilled[0] === 'SIGKILL', JSON.stringify(unixKilled))
  }

  /* 剪贴板 POSIX 路径：只剥行尾 CR，保留 macOS 合法的首尾空格文件名。 */
  check('clipboardFilePaths exported', typeof fs.clipboardFilePaths === 'function')
  if (typeof fs.clipboardFilePaths === 'function') {
    const clipPaths = fs.clipboardFilePaths('/tmp/trail.txt \r\n/tmp/keep .txt\n\n/tmp/crlf.txt\r\n')
    check('clipboard paths keep edge spaces, strip only CR', JSON.stringify(clipPaths) === JSON.stringify(['/tmp/trail.txt ', '/tmp/keep .txt', '/tmp/crlf.txt']), JSON.stringify(clipPaths))
  }

  /* 上传文件名：Windows 非法字符替换、去首尾空格/点；macOS 保留特殊字符与合法首尾空格。 */
  check('safeUploadName exported', typeof fs.safeUploadName === 'function')
  if (typeof fs.safeUploadName === 'function') {
    const winName = fs.safeUploadName('  report<final>:2026?.txt.  ', 'win32')
    check('win32 upload name strips illegal chars and edge dots', winName === 'report_final__2026_.txt', winName)
    const macName = fs.safeUploadName('  report<final>:2026?.txt.  ', 'darwin')
    check('macOS upload name keeps special chars and spaces', macName === '  report<final>:2026?.txt.  ', JSON.stringify(macName))
    check('upload name falls back on empty/unsafe', fs.safeUploadName('   ', 'win32') === 'file' && fs.safeUploadName('..', 'darwin') === 'file')
  }
}

/* index.js 的 MODULE_FILES 是热重载契约：写错或删文件后漏同步，路由会静默消失，必须钉住。 */
{
  console.log('project.forget 终端收尾 / embedded 软链围栏')
  mkdirSync(join(sandbox, 'pty-forget-project'))
  const ptyRoot = (await call(router, 'project.open', { path: join(sandbox, 'pty-forget-project') })).root
  const store = (globalThis.__ideTerminalStore ??= { groups: new Map(), sessions: new Set() })
  if (!(store.groups instanceof Map)) store.groups = new Map()
  if (!(store.sessions instanceof Set)) store.sessions = new Set()
  let disposed = false
  const fakeSession = { id: 'forget-fixture', root: ptyRoot, dispose: () => { disposed = true; return Promise.resolve() } }
  const group = new Map([[fakeSession.id, fakeSession]])
  store.groups.set(ptyRoot, group)
  store.sessions.add(fakeSession)
  await call(router, 'project.forget', { root: ptyRoot })
  check('project.forget 终止并移除活动 PTY', disposed === true && !store.groups.has(ptyRoot) && !store.sessions.has(fakeSession), JSON.stringify({ disposed, groups: store.groups.has(ptyRoot), sessions: store.sessions.has(fakeSession) }))

  mkdirSync(join(sandbox, 'embedded-realpath-project'))
  const embeddedRoot = (await call(router, 'project.open', { path: join(sandbox, 'embedded-realpath-project') })).root
  const outsideJs = join(sandbox, 'outside-secret.js')
  writeFileSync(outsideJs, 'export const secret = 42\n')
  symlinkSync(outsideJs, join(embeddedRoot, 'leak.js'))
  let embeddedOutside = null
  try {
    await call(router, 'embedded.context', { root: embeddedRoot, path: 'leak.js', content: '<?php ?><script>console.log(1)</script>', offset: 22, language: 'php' })
  } catch (error) {
    embeddedOutside = error
  }
  check('embedded 拒绝指向项目外软链', embeddedOutside?.code === 'path-outside' && embeddedOutside?.status === 403, JSON.stringify({ code: embeddedOutside?.code, status: embeddedOutside?.status }))
  let embeddedAbs = null
  let embeddedNul = null
  try {
    await call(router, 'embedded.completion', { root: embeddedRoot, path: '/etc/hosts', content: '<?php ?>', offset: 0, language: 'php' })
  } catch (error) {
    embeddedAbs = error
  }
  try {
    await call(router, 'embedded.completion', { root: embeddedRoot, path: 'a\0b', content: '<?php ?>', offset: 0, language: 'php' })
  } catch (error) {
    embeddedNul = error
  }
  check('embedded 拒绝绝对路径与 NUL 路径', embeddedAbs?.code === 'path-invalid' && embeddedNul?.status === 400, JSON.stringify({ abs: embeddedAbs?.code, nul: embeddedNul?.status }))
}
{
  console.log('index.js MODULE_FILES entries')
  const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const listMatch = indexSource.match(/const MODULE_FILES = \[([^\]]+)\]/)
  const listed = listMatch === null ? [] : [...listMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
  const missing = listed.filter((name) => !existsSync(new URL(`../host/${name}`, import.meta.url)))
  check('MODULE_FILES 非空且最终导出清单与文件一致',
    listed.length > 0 && missing.length === 0,
    `listed=${JSON.stringify(listed)} missing=${JSON.stringify(missing)}`)
}
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
process.exit(failed === 0 ? 0 : 1)
