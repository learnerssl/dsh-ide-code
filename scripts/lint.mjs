#!/usr/bin/env node
/**
 * Lint 入口：先拼接出未压缩的客户端产物再检查，保证客户端的作用域与真实运行时一致。
 * `.stage/` 是临时目录，产物不进仓库。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const stageDir = join(root, '.stage')
const artifact = join(stageDir, 'client.lint.js')

function run(command, args, label) {
  /* 不走 shell：这里只调 process.execPath，Node 默认安装路径可能含空格，
     shell 会把路径交给 cmd.exe 并在空格处截断（`'C:\Program' is not recognized`）。 */
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined || result.status !== 0) {
    if (result.error !== undefined) console.error(`lint: ${label} 启动失败`, result.error)
    process.exit(result.status ?? 1)
  }
}

mkdirSync(stageDir, { recursive: true })
run(process.execPath, ['scripts/build-client.mjs', '--no-minify', '--out', artifact], 'build-client')
/* 用本地 node_modules 里的 eslint 而不是 npx：npx 会联网/走缓存，CI 里不稳定。
   eslint9 是 npm 别名：Host 运行时要 v8（`host/lint.js` 直接 `import { ESLint } from 'eslint'`），
   工具链要 v9 的 flat config，两者不能共用一份。 */
const eslintCli = join(root, 'node_modules', 'eslint9', 'bin', 'eslint.js')
run(process.execPath, [eslintCli, '--config', join(root, 'eslint.config.mjs'), 'index.js', 'host', 'shared', 'scripts', '.stage/client.lint.js'], 'eslint')
