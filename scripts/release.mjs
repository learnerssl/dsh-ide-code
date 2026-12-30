#!/usr/bin/env node
/**
 * 发布流水线：把「改三处版本 + 更新文档计数 + 构建 + 打包」从手工操作变成一条命令。
 * 只做可逆的本地步骤；push / npm publish / 打 tag 属于不可逆发布，脚本只打印命令，不替你执行。
 *
 * 用法：
 *   node scripts/release.mjs patch|minor|major|X.Y.Z [--dry-run]
 *
 * 前置：工作区干净；`CHANGELOG.md` 顶部有 `## 未发布` 小节（发布说明先写在那里）。
 *
 * 文档计数漂移怎么处理：`npm test` 之后单独跑四个主套件取实测计数，
 * 写回 README 徽章、`docs/PERFORMANCE.md`、`docs/RELEASE.md`；不再手抄。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const bump = args.find((value) => value !== '--dry-run') ?? 'patch'
if (!['patch', 'minor', 'major'].includes(bump) && !/^\d+\.\d+\.\d+$/.test(bump)) {
  console.error(`release: 未知版本参数 ${bump}（可用 patch | minor | major | X.Y.Z）`)
  process.exit(2)
}

function fail(message) {
  console.error(`release: ${message}`)
  process.exit(1)
}

function read(file) {
  return readFileSync(join(root, file), 'utf8')
}

function write(file, text) {
  writeFileSync(join(root, file), text)
  console.log(`release: 写入 ${file}`)
}

/* Windows 上 npm 是 npm.cmd，只有它必须过 shell。shell 会把整条命令交给 cmd.exe、
   不再单独加引号，所以 process.execPath（Node 默认装在含空格的 Program Files 下）
   绝不能走 shell 分支，否则报 `'C:\Program' is not recognized`。 */
const npmNeedsShell = process.platform === 'win32'

/* cmd.exe 的引号规则：整条命令包一层引号后，内部引号写成两个 */
function cmdQuote(value) {
  return /[ \t"]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function run(command, commandArgs, label) {
  console.log(`release: ${label}`)
  if (npmNeedsShell && command === 'npm') {
    execFileSync([command, ...commandArgs.map(cmdQuote)].join(' '), { cwd: root, stdio: 'inherit', shell: true })
    return
  }
  execFileSync(command, commandArgs, { cwd: root, stdio: 'inherit' })
}

function capture(command, commandArgs) {
  try {
    if (npmNeedsShell && command === 'npm') {
      return execFileSync([command, ...commandArgs.map(cmdQuote)].join(' '), { cwd: root, encoding: 'utf8', shell: true })
    }
    return execFileSync(command, commandArgs, { cwd: root, encoding: 'utf8' })
  } catch (error) {
    console.error(`release: ${commandArgs.join(' ')} 失败`)
    if (typeof error.stdout === 'string') console.error(error.stdout.slice(-800))
    process.exit(1)
  }
}

function status() {
  // 去掉末尾换行：干净时输出空字符串
  return execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()
}

function nextVersion(current) {
  if (/^\d+\.\d+\.\d+$/.test(bump)) {
    const a = bump.split('.').map(Number)
    const b = current.split('.').map(Number)
    const ahead = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
    if (ahead <= 0) fail(`目标版本 ${bump} 不大于当前 ${current}`)
    return bump
  }
  const [major, minor, patch] = current.split('.').map(Number)
  if (bump === 'major') return `${major + 1}.0.0`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** 从一个套件的输出里取断言计数：`N passed` 或 `N/M 通过`。 */
function countOf(output) {
  const passed = output.match(/(\d+) passed/)
  if (passed !== null) return Number(passed[1])
  const via = output.match(/(\d+)\s*\/\s*\d+\s*通过/)
  if (via !== null) return Number(via[1])
  return null
}

const suiteScripts = [
  { label: 'client', script: 'scripts/selftest-client.mjs' },
  { label: 'host', script: 'scripts/selftest-host.mjs' },
  { label: 'languages', script: 'scripts/selftest-languages.mjs' },
  { label: 'editor', script: 'scripts/test-editor.mjs' },
]

function measureCounts() {
  const counts = {}
  for (const suite of suiteScripts) {
    const output = capture(process.execPath, [suite.script])
    const value = countOf(output)
    if (value === null) fail(`无法从 ${suite.script} 的输出里读到断言数`)
    counts[suite.label] = value
  }
  return counts
}

/** `npm test` 链里真正的测试脚本数（去掉前置的 sync / lint / 构建校验）。 */
function groupCount() {
  const test = JSON.parse(read('package.json')).scripts.test ?? ''
  const commands = test.split('&&').map((part) => part.trim())
  const skip = (part) => part.includes('sync-language-docs') || part.includes('scripts/lint.mjs') || part.includes('build-client.mjs --check')
  return commands.filter((part) => part.startsWith('node scripts/') && !skip(part)).length
}

/** 用实测计数改写三处会漂移的文档，不让发布依赖手抄。 */
/** README 的安装命令写死当前版本号，发版时必须一起推进。
    懒装起始版本是历史事实（1.19.9 引入），不随发版推进，故不在此替换。 */
function refreshReadmeVersion(from, to) {
  const text = read('README.md')
    .replaceAll(`dsh-ide-code@${from}`, `dsh-ide-code@${to}`)
    .replaceAll(`dsh-ide-code-${from}.tgz`, `dsh-ide-code-${to}.tgz`)
  write('README.md', text)
}

function refreshCounts(counts, groups) {
  const numbers = `${counts.client} / ${counts.host} / ${counts.languages} / ${counts.editor}`
  const badge = numbers.replaceAll(' / ', '%20%2F%20')
  const readme = read('README.md').replace(/tests-[^"]*-63f5c9/, `tests-${badge}-63f5c9`)
  write('README.md', readme)
  const perf = read('docs/PERFORMANCE.md').replace(
    /^- 当前测试计数：.*$/m,
    `- 当前测试计数：\`selftest-client\` ${counts.client} / \`selftest-host\` ${counts.host} / \`selftest-languages\` ${counts.languages} / \`test-editor\` ${counts.editor}，\`npm test\` 共 ${groups} 组；全绿。`,
  )
  write('docs/PERFORMANCE.md', perf)
  /* 原文是「当前主计数 A / B / C / D，其余…」，只替换计数片段，不动后面句子 */
  const release = read('docs/RELEASE.md').replace(
    /当前主计数[^，]+/,
    `当前主计数 \`selftest-client\` ${counts.client} / \`selftest-host\` ${counts.host} / \`selftest-languages\` ${counts.languages} / \`test-editor\` ${counts.editor}`,
  )
  write('docs/RELEASE.md', release)
}

if (status() !== '') fail('工作区不干净，先提交或还原改动再发布')
if (dryRun) {
  console.log(`release: dry-run，跳过版本改写与构建（目标 ${bump}）`)
  process.exit(0)
}

const current = String(JSON.parse(read('package.json')).version ?? '')
const next = nextVersion(current)
const today = new Date().toISOString().slice(0, 10)

const changelog = read('CHANGELOG.md')
/* 只吃掉行尾空白；\s* 会连标题后的空行一起吞掉，换成版本号后与下一行贴死 */
const unreleased = /^## 未发布[ \t]*$/m
if (!unreleased.test(changelog)) {
  fail('CHANGELOG.md 顶部缺少 `## 未发布` 小节：发布说明先写在那里，再由脚本改成版本号')
}

console.log(`release: ${current} -> ${next}`)

/* 先跑完整测试：版本号改动前失败还能干净退出 */
run('npm', ['test'], 'npm test')
const counts = measureCounts()
const groups = groupCount()

const pkg = JSON.parse(read('package.json'))
pkg.version = next
write('package.json', `${JSON.stringify(pkg, null, 2)}\n`)

const lock = JSON.parse(read('package-lock.json'))
lock.version = next
if (lock.packages?.[''] !== undefined) lock.packages[''].version = next
write('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`)

const index = JSON.parse(read('index.json'))
index.version = next
const entry = Array.isArray(index.plugins?.[0]?.versions) ? index.plugins[0].versions.at(-1) : undefined
if (entry === undefined) fail('index.json 缺少 plugins[0].versions 末项')
index.plugins[0].versions.push({
  ...entry,
  version: next,
  publishTimestamp: Math.floor(Date.now() / 1000),
})
write('index.json', `${JSON.stringify(index, null, 2)}\n`)

write('CHANGELOG.md', changelog.replace(unreleased, `## ${next}（${today}）`))
refreshCounts(counts, groups)
refreshReadmeVersion(current, next)

/* 版本三处一致由既有校验脚本守住，改完立刻复核 */
run(process.execPath, ['scripts/sync-language-docs.mjs', '--check'], '版本一致性校验')
run('npm', ['run', 'build:client'], '重建 client.js')
run(process.execPath, ['scripts/build-client.mjs', '--check'], '产物校验')
run(process.execPath, ['scripts/lint.mjs'], 'lint')

/* 时间戳代表真实打包时点（市场按它展示、排同版本日期；24h 等待期读 npm 发布时间，不读这里）。
   等测试/构建跑完再写，避免把它写成旧时间、与 tarball 实际打包时点不符。 */
index.plugins[0].versions.at(-1).publishTimestamp = Math.floor(Date.now() / 1000)
write('index.json', `${JSON.stringify(index, null, 2)}\n`)

const packed = capture('npm', ['pack', '--json'])
const packInfo = JSON.parse(packed).at(-1)
if (packInfo?.version !== next) fail(`npm pack 产出 ${String(packInfo?.version)}，与目标 ${next} 不符`)

execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'inherit' })
execFileSync('git', ['commit', '-m', `chore: 发布 ${next}`], { cwd: root, stdio: 'inherit' })

const shasum = String(packInfo.shasum ?? '')
console.log(`
release: 本地步骤完成，产物 ${packInfo.filename}（sha1 ${shasum}，integrity ${String(packInfo.integrity ?? '')}）

以下不可逆步骤逐条执行（先 push，再 publish，最后确认注册表并把 tag 对齐到发布提交）：

  git push origin HEAD
  git tag -f v${next} && git push -f origin v${next}
  npm publish ${packInfo.filename} --registry=https://registry.npmjs.org
  curl -s "https://registry.npmjs.org/dsh-ide-code?ts=$(date +%s)" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).dist-tags.latest))'
  node scripts/check-release.mjs
`)
