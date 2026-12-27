#!/usr/bin/env node
/**
 * 第三轮深审 Host 回归：并发重命名/软链围栏、零宽替换、搜索列号与 glob、POSIX 文件名、
 * Git 隔离合并/删除/丢弃、AI 回合软链越界、SSH Match、外部进程输出与进程树上限。
 * 用法：node scripts/selftest-audit3.mjs
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { segmentsOf } from '../host/segments.js'
import { diagnostics as embeddedDiagnostics } from '../host/embedded.js'

let passed = 0
let failed = 0
let skipped = 0
function skip(name, why) {
  skipped += 1
  console.log(`  skip ${name} — ${why}`)
}
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-audit3-')))
const fakeHome = join(temp, 'home')
const draftDir = join(temp, 'drafts')
mkdirSync(fakeHome)
mkdirSync(draftDir)
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

const { ProjectRegistry } = await import('../host/context.js')
const hostFs = await import('../host/fs.js')
const code = await import('../host/code.js')
const git = await import('../host/git.js')
const turns = await import('../host/turns.js')
const project = await import('../host/project.js')
const ssh = await import('../host/ssh.js')
const proc = await import('../host/process-utils.js')
const terminal = await import('../host/terminal.js')

const router = {
  methods: new Map(),
  method(name, fn) { this.methods.set(name, fn) },
  asset() {},
  stream() {},
  ws() {},
  onDispose() {},
}
const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry(), draftDir }
for (const module of [hostFs, git, turns, project, terminal]) module.register(router, env)

async function call(name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}
async function caught(promise) {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}
async function externalTicket(root, path) {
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
    return await call('terminal.issueExternalTicket', { root, path })
  } finally {
    if (previous === undefined) group.delete(fixtureId)
    else group.set(fixtureId, previous)
    if (group.size === 0) store.groups.delete(root)
  }
}
function writeDisk(dir, rel, content) {
  const absolute = join(dir, rel)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
  return absolute
}
async function openProject(name, { gitRepo = false } = {}) {
  const dir = join(temp, name)
  mkdirSync(dir, { recursive: true })
  if (gitRepo) {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'ide selftest'], { cwd: dir, stdio: 'ignore' })
  }
  const opened = await env.projects.open(dir)
  return { dir: opened.root }
}

try {
  console.log('1. fs.rename 并发同目标 / 悬空软链')
  {
    const root = (await openProject('rename-proj')).dir
    writeDisk(root, 'a.txt', 'A')
    writeDisk(root, 'b.txt', 'B')
    const [ra, rb] = await Promise.allSettled([
      call('fs.rename', { root, path: 'a.txt', nextPath: 'target.txt' }),
      call('fs.rename', { root, path: 'b.txt', nextPath: 'target.txt' }),
    ])
    const winner = ra.status === 'fulfilled' ? 'a.txt' : 'b.txt'
    const loser = winner === 'a.txt' ? 'b.txt' : 'a.txt'
    const rejected = ra.status === 'rejected' ? ra.reason : rb.status === 'rejected' ? rb.reason : null
    check('并发同目标仅一个成功，另一个 409 target-exists', [ra.status, rb.status].filter((s) => s === 'fulfilled').length === 1 && rejected?.code === 'target-exists' && rejected?.status === 409, JSON.stringify({ a: ra.status, b: rb.status, error: rejected?.code }))
    check('失败者源文件保留且目标为胜者内容', readFileSync(join(root, loser), 'utf8') === (loser === 'a.txt' ? 'A' : 'B') && readFileSync(join(root, 'target.txt'), 'utf8') === (winner === 'a.txt' ? 'A' : 'B'))

    const linked = join(root, 'dangle.txt')
    let hasLink = false
    try {
      symlinkSync(join(temp, 'missing-dangle-target'), linked, 'file')
      hasLink = true
    } catch {
      hasLink = false
    }
    if (hasLink) {
      writeDisk(root, 'dangle-source.txt', 'D')
      const error = await caught(call('fs.rename', { root, path: 'dangle-source.txt', nextPath: 'dangle.txt' }))
      check('悬空软链目标被拒绝且链接保留', error?.code === 'target-exists' && error?.status === 409 && lstatSync(linked).isSymbolicLink() && !existsSync(join(temp, 'missing-dangle-target')) && readFileSync(join(root, 'dangle-source.txt'), 'utf8') === 'D', JSON.stringify({ code: error?.code, status: error?.status }))
    } else {
      skip('悬空软链目标被拒绝且链接保留', 'symlink unavailable')
    }
  }

  console.log('2. code.definition / code.resolvePath 软链围栏')
  {
    const { dir: root } = await openProject('code-proj', { gitRepo: true })
    const outside = join(temp, 'outside-secret')
    mkdirSync(outside, { recursive: true })
    writeDisk(outside, 'secret.js', "export function leakedFromOutside() { return 'OUT' }\n")
    writeDisk(root, 'main.js', 'const marker = 1\n')
    writeDisk(root, 'real.js', "export function leakedFromOutside() { return 'IN' }\n")
    let hasLink = false
    try {
      symlinkSync(join(outside, 'secret.js'), join(root, 'evil.js'), 'file')
      hasLink = true
    } catch {
      hasLink = false
    }
    if (hasLink) {
      execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'ignore' })
      const direct = await caught(code.definition({ root, path: 'evil.js', line: 1, column: 1, word: 'leakedFromOutside' }, env))
      check('definition 直接路径拒绝根外软链', direct?.code === 'path-outside' && direct?.status === 403, JSON.stringify({ code: direct?.code, status: direct?.status }))
      const found = await code.definition({ root, path: 'main.js', line: 1, column: 1, word: 'leakedFromOutside' }, env)
      const names = (found.matches || []).map((item) => item.path)
      check('definition 候选跳过根外软链并保留项目内真文件', names.includes('real.js') && !names.includes('evil.js'), JSON.stringify(names))
      const resolved = await code.resolvePath({ root, path: 'evil.js' }, env)
      const real = await code.resolvePath({ root, path: 'real.js' }, env)
      check('resolvePath 不返回根外软链', resolved.path === null && Array.isArray(resolved.matches) && resolved.matches.length === 0 && real.path === 'real.js', JSON.stringify({ resolved, real }))
    } else {
      skip('definition/resolvePath 软链围栏', 'symlink unavailable')
    }
  }

  console.log('3. fs.replace / fs.search / glob / 权限与 mtime')
  {
    const root = (await openProject('replace-proj')).dir
    writeDisk(root, 'zero.txt', 'ab cd\n')
    const z1 = await call('fs.replace', { root, query: '\\b', replacement: 'X', options: { regex: true }, paths: ['zero.txt'] })
    check('零宽 \\b 不替换且计数为 0', z1.replacedCount === 0 && readFileSync(join(root, 'zero.txt'), 'utf8') === 'ab cd\n', JSON.stringify(z1))
    writeDisk(root, 'alt.txt', 'foo bar\n')
    const z2 = await call('fs.replace', { root, query: 'foo|\\b', replacement: 'X', options: { regex: true }, paths: ['alt.txt'] })
    check('混合零宽只替换非零宽匹配', z2.replacedCount === 1 && readFileSync(join(root, 'alt.txt'), 'utf8') === 'X bar\n', JSON.stringify({ z2, content: readFileSync(join(root, 'alt.txt'), 'utf8') }))
    writeDisk(root, 'word.txt', '中文 abc\n')
    const unicodeWord = await call('fs.search', { root, query: '\\p{Script=Han}+', options: { regex: true, wholeWord: true } })
    const wordMatch = unicodeWord.files[0]?.matches?.[0]
    check('正则+整词支持 Unicode 属性转义', unicodeWord.files[0]?.path === 'word.txt' && wordMatch?.column === 1 && wordMatch?.end === 2, JSON.stringify(unicodeWord.files))

    writeDisk(root, 'tpl.txt', '$1\n')
    const tpl = await call('fs.replace', { root, query: '(\\$)(1)', replacement: '$& text $1 ${1} $$ $3', options: { regex: true }, paths: ['tpl.txt'] })
    check('替换模板只展开一次且越界组保留字面', tpl.replacedCount === 1 && readFileSync(join(root, 'tpl.txt'), 'utf8') === '$1 text $ $ $ $3\n', JSON.stringify({ tpl, content: readFileSync(join(root, 'tpl.txt'), 'utf8') }))

    const unicodeRoot = (await openProject('unicode-proj')).dir
    writeDisk(unicodeRoot, 'unicode.txt', 'İx\n')
    const uni = await call('fs.search', { root: unicodeRoot, query: 'x' })
    const hit = uni.files[0]?.matches[0]
    check('大小写扩张字符后保持原文列号', uni.files[0]?.path === 'unicode.txt' && hit?.column === 2 && hit?.start === 1 && hit?.end === 2, JSON.stringify(uni.files))

    const globRoot = (await openProject('glob-proj')).dir
    for (const rel of ['src/a.ts', 'src/b.js', 'src/nested/d.ts', 'other/src/c.ts']) writeDisk(globRoot, rel, 'NEEDLE\n')
    const filtered = await call('fs.search', { root: globRoot, query: 'NEEDLE', options: { include: ['/src/*.ts'] } })
    check('前导 / glob 根锚定且只匹配一层', filtered.files.map((f) => f.path).join(',') === 'src/a.ts', JSON.stringify(filtered.files.map((f) => f.path)))
    const matchedField = (await call('fs.search', { root: globRoot, query: 'NEEDLE' })).files[0]?.matches?.[0]
    check('搜索结果 matched 为命中串、text 为整行上下文', matchedField?.matched === 'NEEDLE' && matchedField?.text === 'NEEDLE', JSON.stringify(matchedField))
    if (process.platform !== 'win32') {
      writeDisk(globRoot, 'src/upper.TS', 'NEEDLE\n')
      const cased = await call('fs.search', { root: globRoot, query: 'NEEDLE', options: { include: ['*.ts'] } })
      check('POSIX include glob 大小写敏感', !cased.files.some((f) => f.path === 'src/upper.TS'), JSON.stringify(cased.files.map((f) => f.path)))
    }

    if (process.platform !== 'win32') {
      const repoParent = (await openProject('git-subdir-parent')).dir
      execFileSync('git', ['-C', repoParent, 'init', '-q'], { stdio: 'ignore' })
      writeDisk(repoParent, '.gitignore', 'ignored.txt\n')
      mkdirSync(join(repoParent, 'sub'))
      writeDisk(repoParent, 'sub/ignored.txt', 'HIT\n')
      writeDisk(repoParent, 'sub/keep.txt', 'HIT\n')
      const sub = (await env.projects.open(join(repoParent, 'sub'))).root
      const gitSub = await call('fs.search', { root: sub, query: 'HIT' })
      check('git 子目录沿用上层 .gitignore', gitSub.files.map((f) => f.path).join(',') === 'keep.txt', JSON.stringify(gitSub.files.map((f) => f.path)))
    }

    for (let i = 0; i < 20; i += 1) writeDisk(globRoot, `many/f${String(i).padStart(2, '0')}.txt`, 'hit\n')
    const limited = await call('fs.search', { root: globRoot, query: 'hit', options: { maxScanned: 2 } })
    check('maxScanned=2 时只返回 2 个文件并标记截断', limited.total === 2 && limited.files.length === 2 && limited.truncated === true && limited.scanned === 2, JSON.stringify({ total: limited.total, files: limited.files.length, truncated: limited.truncated, scanned: limited.scanned }))

    const modePath = writeDisk(root, 'secret.txt', 'old\n')
    chmodSync(modePath, 0o600)
    const before = await call('fs.read', { root, path: 'secret.txt' })
    const written = await call('fs.write', { root, path: 'secret.txt', content: 'new\n', expectedRevision: before.revision })
    check('fs.write 返回 mtimeMs 且与磁盘一致', typeof written.mtimeMs === 'number' && written.mtimeMs === statSync(modePath).mtimeMs, JSON.stringify({ returned: written.mtimeMs, disk: statSync(modePath).mtimeMs }))
    if (process.platform !== 'win32') {
      check('fs.write 原子替换保持 0600 权限', (statSync(modePath).mode & 0o777) === 0o600)
      await call('fs.replace', { root, query: 'new', replacement: 'changed', paths: ['secret.txt'] })
      check('fs.replace 原子替换保持 0600 权限', (statSync(modePath).mode & 0o777) === 0o600 && readFileSync(modePath, 'utf8') === 'changed\n')
    } else {
      skip('fs.write/fs.replace 原子替换保持 0600 权限', 'POSIX mode')
    }

    check('safeUploadName win32 处理保留名与非法字符', hostFs.safeUploadName('CON.txt', 'win32') === '_CON.txt' && hostFs.safeUploadName('CON.txt', 'darwin') === 'CON.txt')
    if (process.platform !== 'win32') {
      check('safeUploadName POSIX 保留字面反斜杠名', hostFs.safeUploadName('a\\b.txt', 'darwin') === 'a\\b.txt')
      const literal = 'back\\slash.txt'
      const created = await call('fs.create', { root, path: literal })
      check('POSIX fs.create 保留反斜杠文件名', created.path === literal && existsSync(join(root, literal)) && !existsSync(join(root, 'back/slash.txt')), JSON.stringify(created))
      const empty = await call('fs.read', { root, path: literal })
      await call('fs.write', { root, path: literal, content: 'literal\n', expectedRevision: empty.revision })
      writeDisk(root, 'back/slash.txt', 'nested\n')
      const literalRead = await call('fs.read', { root, path: literal })
      check('POSIX fs.read 优先字面反斜杠文件', literalRead.path === literal && literalRead.content === 'literal\n', JSON.stringify({ path: literalRead.path, content: literalRead.content }))
      const uploadName = 'up\\load.txt'
      const uploaded = await call('fs.upload', { root, dir: '', files: [{ name: uploadName, data: Buffer.from('uploaded\n').toString('base64') }] })
      check('POSIX upload 保留反斜杠文件名', uploaded.written?.length === 1 && uploaded.written[0].path === uploadName && existsSync(join(root, uploadName)), JSON.stringify(uploaded.written))
      const draftName = 'draft\\note.txt'
      const saved = await call('fs.draftSave', { root, path: draftName, content: 'unsaved\n', revision: 'r1' })
      const list = await call('fs.draftList', { root })
      const draft = await call('fs.draftRead', { root, path: draftName })
      await call('fs.draftRemove', { root, path: draftName })
      check('POSIX 草稿保留反斜杠路径', saved.ok === true && list.drafts?.length === 1 && list.drafts[0].path === draftName && draft.draft?.content === 'unsaved\n', JSON.stringify({ saved, list, draft }))
    } else {
      skip('POSIX 反斜杠文件名保留', 'win32')
    }
    const externalFile = writeDisk(temp, 'outside-note.txt', 'outside link\n')
    const bareRejected = await caught(call('fs.readExternal', { root, path: externalFile }))
    check('fs.readExternal 拒绝无票据裸路径', bareRejected?.code === 'external-not-allowed', JSON.stringify(bareRejected))
    const ticket = await externalTicket(root, externalFile)
    const externalRead = await call('fs.readExternal', { root, path: externalFile, ticket: ticket.ticket })
    const reused = await caught(call('fs.readExternal', { root, path: externalFile, ticket: ticket.ticket }))
    check('fs.readExternal 票据单次失效', reused?.code === 'external-not-allowed', JSON.stringify(reused))
    /* 终端行常带 :行:列：带行号可签发；但更长路径不得为子串路径签发票据。 */
    const probeStore = (globalThis.__ideTerminalStore ??= { groups: new Map(), sessions: new Set() })
    if (!(probeStore.groups instanceof Map)) probeStore.groups = new Map()
    const probeGroup = probeStore.groups.get(root) ?? new Map()
    probeStore.groups.set(root, probeGroup)
    probeGroup.set('__prefix_probe__', { replay: { toString: () => `${externalFile}:12:5\n` } })
    try {
      const lineIssued = await call('terminal.issueExternalTicket', { root, path: externalFile })
      const prefixTrap = await caught(call('terminal.issueExternalTicket', { root, path: externalFile.slice(0, -4) }))
      check('带行列号的终端路径可签发票据、更长路径不签发子串票据',
        typeof lineIssued?.ticket === 'string' && prefixTrap?.code === 'external-not-allowed',
        JSON.stringify({ line: typeof lineIssued?.ticket, prefix: prefixTrap?.code }))
    } finally {
      probeGroup.delete('__prefix_probe__')
    }
    if (process.platform === 'win32') {
      probeGroup.set('__win_probe__', { replay: { toString: () => 'C:\\dir\\a.js:12\n' } })
      try {
        const winTicket = await call('terminal.issueExternalTicket', { root, path: 'C:/dir/a.js' })
        check('Windows 反斜杠回放可签发正斜杠票据', typeof winTicket?.ticket === 'string', JSON.stringify(winTicket))
      } finally {
        probeGroup.delete('__win_probe__')
        if (probeGroup.size === 0) probeStore.groups.delete(root)
      }
    } else {
      skip('Windows 反斜杠回放可签发正斜杠票据', '仅 Windows 平台')
    }
    const externalRelative = await caught(call('fs.readExternal', { root, path: 'outside-note.txt' }))
    const externalDirectory = await caught(call('fs.readExternal', { root, path: temp, ticket: (await externalTicket(root, temp)).ticket }))
    check('fs.readExternal 只读打开项目外绝对路径文本文件', externalRead.content === 'outside link\n' && externalRead.absolutePath === externalFile && externalRead.name === 'outside-note.txt', JSON.stringify(externalRead))
    check('fs.readExternal 拒绝相对路径与目录', externalRelative?.code === 'path-invalid' && externalDirectory?.code === 'not-a-file', JSON.stringify({ relative: externalRelative?.code, directory: externalDirectory?.code }))
  }

  console.log('4. project.create 校验 / SSH Match')
  {
    for (const name of ['C:foo', 'foo.', 'bad?name', '..']) {
      const error = await caught(call('project.create', { name, parent: temp }))
      check(`project.create 拒绝非法项目名 ${JSON.stringify(name)}`, error !== null && error.status === 400, JSON.stringify({ code: error?.code, status: error?.status }))
    }
    const created = await call('project.create', { name: 'audit-created-proj', parent: temp })
    check('project.create 正常创建项目', existsSync(created.path ?? join(temp, 'audit-created-proj')) && created.root !== undefined, JSON.stringify(created))

    const hosts = ssh.parseSshConfig('Host a\n  HostName a.example.com\n  User ua\nMatch host a.example.com\n  User wrong\nHost b\n  HostName b.example.com\n')
    const hostileHosts = ssh.parseSshConfig('Host * !bastion server\n  User ok\nHost $(touch /tmp/pwn) "quoted"\n  User bad\nHost prod-1.example\n  HostName prod.example.com\n')
    check('ssh_config 过滤否定/通配/shell 元字符别名', hostileHosts.length === 2 && hostileHosts[0].alias === 'server' && hostileHosts[1].alias === 'prod-1.example' && !hostileHosts.some((item) => item.alias.includes('$') || item.alias.startsWith('!')), JSON.stringify(hostileHosts))
    const a = hosts.find((h) => h.alias === 'a')
    const b = hosts.find((h) => h.alias === 'b')
    check('SSH Match 结束前一个 Host 且不污染下一个 Host', a?.host === 'a.example.com' && a?.user === 'ua' && b?.host === 'b.example.com' && b?.user === '', JSON.stringify(hosts))
  }

  console.log('5. Git 隔离合并/删除/丢弃全部')
  {
    const { dir: root } = await openProject('git-proj', { gitRepo: true })
    writeDisk(root, '.gitignore', 'out.log\ncache.log\n')
    writeDisk(root, 'tracked.txt', 'base\n')
    execFileSync('git', ['-C', root, 'add', '-A'])
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'init'])

    const wt = await call('git.worktreeCreate', { root })
    writeDisk(wt.path, 'out.log', 'BRANCH\n')
    writeDisk(wt.path, 'tracked.txt', 'branch\n')
    execFileSync('git', ['-C', wt.path, 'add', '-f', 'out.log'])
    execFileSync('git', ['-C', wt.path, 'add', 'tracked.txt'])
    execFileSync('git', ['-C', wt.path, 'commit', '-q', '-m', 'branch work'])

    writeDisk(root, 'out.log', 'USER-IGNORED\n')
    const mergeErr = await caught(call('git.worktreeMerge', { root, path: wt.path }))
    check('合并不覆盖主工作区 ignored 文件', mergeErr !== null && readFileSync(join(root, 'out.log'), 'utf8') === 'USER-IGNORED\n' && readFileSync(join(root, 'tracked.txt'), 'utf8') === 'base\n', JSON.stringify({ code: mergeErr?.code, message: mergeErr?.message }))
    let mergeHead = ''
    try {
      mergeHead = execFileSync('git', ['-C', root, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      mergeHead = ''
    }
    check('失败合并未留下 MERGE_HEAD', mergeHead === '', mergeHead)
    unlinkSync(join(root, 'out.log'))
    const merged = await call('git.worktreeMerge', { root, path: wt.path })
    check('清理冲突后快进合并成功', merged.merged === true && readFileSync(join(root, 'out.log'), 'utf8') === 'BRANCH\n' && readFileSync(join(root, 'tracked.txt'), 'utf8') === 'branch\n', JSON.stringify(merged))

    writeDisk(wt.path, 'cache.log', 'CACHE\n')
    const removeErr = await caught(call('git.worktreeRemove', { root, path: wt.path }))
    check('删除隔离工作区拒绝丢弃 ignored 文件', removeErr?.code === 'worktree-ignored' && removeErr?.status === 409 && existsSync(wt.path), JSON.stringify({ code: removeErr?.code, status: removeErr?.status }))
    unlinkSync(join(wt.path, 'cache.log'))
    const openedWt = (await call('project.open', { path: wt.path })).root
    const inUseErr = await caught(call('git.worktreeRemove', { root, path: wt.path }))
    check('删除隔离工作区拒绝已打开项目', inUseErr?.code === 'worktree-in-use' && inUseErr?.status === 409 && existsSync(wt.path), JSON.stringify({ code: inUseErr?.code, status: inUseErr?.status }))
    await call('project.forget', { root: openedWt })
    await call('git.worktreeRemove', { root, path: wt.path })
    check('清理 ignored 文件后删除成功', !existsSync(wt.path))

    writeDisk(root, 'newstaged.txt', 'NEW\n')
    execFileSync('git', ['-C', root, 'add', 'newstaged.txt'])
    writeDisk(root, 'tracked.txt', 'dirty\n')
    const discarded = await call('git.discardAll', { root })
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    check('discardAll 删除已暂存新文件并还原已跟踪改动', discarded.removed?.includes('newstaged.txt') && !existsSync(join(root, 'newstaged.txt')) && readFileSync(join(root, 'tracked.txt'), 'utf8') === 'branch\n' && status === '', JSON.stringify({ discarded, status }))

    const { dir: noHead } = await openProject('git-nohead-proj', { gitRepo: true })
    writeDisk(noHead, 'first.txt', 'FIRST\n')
    execFileSync('git', ['-C', noHead, 'add', 'first.txt'])
    const discardedNoHead = await call('git.discardAll', { root: noHead })
    const statusNoHead = execFileSync('git', ['-C', noHead, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    check('无 HEAD 仓库 discardAll 清空暂存与文件且不报错', discardedNoHead.removed?.includes('first.txt') && !existsSync(join(noHead, 'first.txt')) && statusNoHead === '' && execFileSync('git', ['-C', noHead, 'ls-files'], { encoding: 'utf8' }).trim() === '', JSON.stringify({ discardedNoHead, statusNoHead }))
  }

  console.log('6. AI 回合恢复拒绝父目录软链越界')
  {
    const root = (await openProject('turn-proj')).dir
    const outside = join(temp, 'turn-outside')
    mkdirSync(outside, { recursive: true })
    writeDisk(outside, 'file.txt', 'OUTSIDE\n')
    writeDisk(root, 'sub/file.txt', 'base\n')
    const begun = await call('ai.turnBegin', { root, sessionId: 'sess-a' })
    unlinkSync(join(root, 'sub/file.txt'))
    await call('ai.turnEnd', { root, sessionId: 'sess-a' })
    let linked = false
    try {
      rmSync(join(root, 'sub'), { recursive: true, force: true })
      symlinkSync(outside, join(root, 'sub'), process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      const error = await caught(call('ai.turnRestore', { root, turnId: begun.turn.turnId, path: 'sub/file.txt' }))
      check('父目录外部软链时恢复被拒绝且工作区外文件不变', error?.code === 'turn-restore-failed' && readFileSync(join(outside, 'file.txt'), 'utf8') === 'OUTSIDE\n', JSON.stringify({ code: error?.code, status: error?.status }))
    } else {
      skip('父目录外部软链时恢复被拒绝且工作区外文件不变', 'symlink unavailable')
    }
  }

  console.log('7. 外部进程输出上限 / 超时进程树')
  {
    const exact = await proc.runWithStdin(process.execPath, ['-e', 'process.stdout.write("x".repeat(64))'], '', { maxBytes: 64, timeoutMs: 5000 })
    check('stdout 恰好等于 maxBytes 时成功', exact.code === 0 && exact.stdout.length === 64)
    const overflow = await caught(proc.runWithStdin(process.execPath, ['-e', 'process.stdout.write("x".repeat(64)); setInterval(() => {}, 1000)'], '', { maxBytes: 16, timeoutMs: 5000 }))
    check('stdout 超限立即拒绝而不返回截断前缀', overflow !== null && /输出超限|maxBytes/.test(overflow.message), overflow?.message)
    const timedOut = await caught(proc.runWithStdin(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], '', { timeoutMs: 150 }))
    check('外部进程超时仍拒绝', timedOut !== null && /超时/.test(timedOut.message), timedOut?.message)
    if (process.platform !== 'win32' && existsSync('/bin/sh')) {
      const pidFile = join(temp, 'grandchild.pid')
      const timeout = await caught(proc.runWithStdin('/bin/sh', ['-c', 'sleep 30 & echo $! > "$1"; wait', 'sh', pidFile], '', { timeoutMs: 250 }))
      let dead = false
      let grandchildPid = 0
      for (let i = 0; i < 20; i += 1) {
        if (existsSync(pidFile)) {
          grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
          if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
            try {
              process.kill(grandchildPid, 0)
              dead = false
            } catch {
              dead = true
            }
          }
        }
        if (dead) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      check('POSIX 超时回收孙进程（进程树）', timeout !== null && grandchildPid > 0 && dead, JSON.stringify({ timeout: timeout?.message, pid: grandchildPid, dead }))
    } else {
      skip('POSIX 超时回收孙进程（进程树）', 'non-POSIX')
    }
  }

  console.log('8. 分段器与内嵌语言诊断文案')
  {
    const attribute = segmentsOf("<?php\n#[Attr('?>')]\nfunction f() {}\n", 'php')
    check('PHP 8 属性中的 ?> 不提前结束 PHP 段', attribute.length === 1 && attribute[0].kind === 'php', JSON.stringify(attribute))
    const heredoc = segmentsOf("<?php\n$s = <<<HTML\n  <b>x</b>\n  HTML;\n?>\n<style>a{color:red}</style>\n<script>let x = 1</script>\n", 'php')
    const kinds = heredoc.map((item) => item.kind).join(',')
    check('弹性 heredoc 缩进结束符正确切出 php/html/css/js', heredoc.length > 1 && heredoc.filter((item) => item.kind === 'php').length === 1 && heredoc.some((item) => item.kind === 'css') && heredoc.some((item) => item.kind === 'js'), kinds)
    /* PHP 7.3+ 允许 `LABEL);` 收尾：结束符后不是 [;,]+换行 时也必须结束 heredoc。 */
    const heredocCall = segmentsOf("<?php\n$s = <<<HTML\n<b>x</b>\nHTML);\n?>\n<script>let x = 1</script>\n", 'php')
    const callKinds = heredocCall.map((item) => item.kind).join(',')
    check('heredoc 以 LABEL); 收尾仍正确切段', heredocCall.some((item) => item.kind === 'html') && heredocCall.some((item) => item.kind === 'js'), callKinds)
    const env = { projects: { ensure: (value) => ({ root: value }) } }
    const orphan = embeddedDiagnostics({ root: temp, path: 'orphan.html', language: 'html', content: '</div>' }, env)
    check('孤立闭合标签诊断文案方向正确', orphan.diagnostics.some((item) => item.message.includes('没有对应开标签')) && !orphan.diagnostics.some((item) => item.message.includes('<div> 没有闭合')), JSON.stringify(orphan.diagnostics))
    const unclosed = embeddedDiagnostics({ root: temp, path: 'unclosed.html', language: 'html', content: '<div>' }, env)
    check('未闭合开标签文案保持', unclosed.diagnostics.some((item) => item.message.includes('<div> 没有闭合')), JSON.stringify(unclosed.diagnostics))
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
process.exit(failed === 0 ? 0 : 1)
