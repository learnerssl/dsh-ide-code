#!/usr/bin/env node
/**
 * 发布工具链自测：ESLint 最小规则接入、G.api 兜底超时、release 脚本的发布边界。
 * 只做静态 seam：这些是「发布前某一步漏了」才会出事的东西，行为测试会重复现有测试套件。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(root, file), 'utf8')
const pkg = JSON.parse(read('package.json'))

/* ── 1. lint 接进测试链，规则覆盖会真炸的错误 ─────────────────────────── */
const testScript = String(pkg.scripts.test ?? '')
assert.equal(typeof pkg.scripts.lint, 'string', '缺少 npm run lint')
assert.ok(testScript.includes('node scripts/lint.mjs'), 'npm test 首位之后必须跑 lint')
assert.ok(testScript.indexOf('scripts/lint.mjs') < testScript.indexOf('scripts/build-client.mjs --check'), 'lint 应在产物校验之前')
const lintScript = read('scripts/lint.mjs')
assert.ok(lintScript.includes('build-client.mjs'), 'lint 需要先生成可读的客户端产物')
assert.ok(lintScript.includes('--no-minify'), '客户端产物必须是不压缩的，否则行列号无法定位')
/* Host 运行时 `import { ESLint } from 'eslint'` 需要 v8；工具链 flat config 需要 v9，走 npm 别名 */
assert.match(String(pkg.dependencies?.eslint ?? ''), /^\^8\./, 'host/lint.js 依赖 ESLint 8 运行时')
assert.match(String(pkg.devDependencies?.eslint9 ?? ''), /^npm:eslint@\^9\./, '工具链需用别名安装 ESLint 9')
assert.ok(lintScript.includes("node_modules', 'eslint9'"), 'lint 必须调用别名里的 ESLint 9')
const config = read('eslint.config.mjs')
assert.ok(!/^\s*'no-use-before-define': /m.test(config), 'no-use-before-define 在闭包场景误报过多，不应启用')
for (const rule of ['no-undef', 'no-dupe-keys', 'no-unreachable', 'no-const-assign', 'no-self-assign']) {
  assert.ok(config.includes(`'${rule}'`), `缺少规则 ${rule}`)
}

/* ── 2. G.api 兜底超时：超时原因必须能被识别并换成可读提示 ───────────── */
const core = read('src/client/00-core.js')
assert.ok(core.includes('API_TIMEOUT_MS = 120 * 1000'), 'G.api 缺少 120 秒兜底超时')
assert.ok(core.includes("AbortSignal.any([signal ?? new AbortController().signal, timeout])"), '需要把调用方 signal 与超时信号合并')
assert.ok(core.includes("error?.name === 'TimeoutError'"), '超时必须与调用方主动取消区分开')
assert.ok(core.includes("G.t('api.timeout')"), '超时提示应走 i18n')
const i18n = read('src/client/05-i18n.js')
assert.ok(i18n.includes("'api.timeout': '请求超时"), '缺少中文超时文案')
assert.ok(i18n.includes("'api.timeout': 'Request timed out"), '缺少英文超时文案')

/* ── 3. release 脚本：本地可逆步骤自动化，push/publish 只打印 ─────────── */
const release = read('scripts/release.mjs')
assert.ok(release.includes('工作区不干净'), 'release 必须在脏工作区拒绝执行')
assert.ok(release.includes('## 未发布'), 'release 要求先写 CHANGELOG 未发布小节')
assert.ok(release.includes('scripts/sync-language-docs.mjs'), 'release 需要复用版本一致性校验')
assert.ok(release.includes("'pack'") && release.includes('--json'), 'release 需要 npm pack 并核对版本')
assert.ok(release.includes('git push origin HEAD') && release.includes('npm publish'), 'push/publish 只打印命令，不自动执行')
assert.ok(!/execFileSync\(\s*'npm',\s*\['publish'/.test(release), 'release 不得自动 publish')
assert.ok(!/execFileSync\(\s*'git',\s*\['push'/.test(release), 'release 不得自动 push')
assert.ok(release.includes('refreshReadmeVersion'), 'release 必须推进 README 的安装命令版本号')
assert.ok(read('README.md').includes(`dsh-ide-code@${pkg.version}`), 'README 安装命令必须与当前版本一致')
/* 文档计数由实测写回，不允许再手抄 */
for (const file of ['README.md', 'docs/PERFORMANCE.md', 'docs/RELEASE.md']) {
  assert.ok(release.includes(file), `release 应刷新 ${file} 里的计数`)
}

console.log('selftest-release-tooling: 全部通过')
