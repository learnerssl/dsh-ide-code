#!/usr/bin/env node
/* 发布后核对：本地 tgz 与 npm 上同名版本是否是同一份字节。
   同版本内容漂移（1.19.6 的实测案例）只有对比 integrity 才能发现。
   用法：npm pack 之后 `node scripts/check-release.mjs`（发布成功后再跑一次）。 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const tgzPath = new URL(`../${pkg.name}-${pkg.version}.tgz`, import.meta.url)

const localIntegrity = 'sha512-' + createHash('sha512').update(readFileSync(tgzPath)).digest('base64')
let remoteIntegrity
/* Windows 上 npm 是 npm.cmd，只能过 shell；整条命令作为一个字符串交给 shell，
   既不拼参数（Node 24 对 shell+args 报 DEP0190），也不涉及 execPath 空格。 */
const npmView = `npm view ${pkg.name}@${pkg.version} dist.integrity --registry=https://registry.npmjs.org`
try {
  remoteIntegrity = execFileSync(npmView, { encoding: 'utf8', shell: true }).trim()
} catch (error) {
  console.error(`未发布或查询失败：${pkg.name}@${pkg.version}`)
  console.error(error.stderr?.toString() ?? error.message)
  process.exit(1)
}

if (localIntegrity !== remoteIntegrity) {
  console.error('integrity 不一致：本地 tgz 与 npm 已发布包不是同一份字节')
  console.error(`本地：${localIntegrity}`)
  console.error(`npm ：${remoteIntegrity}`)
  console.error('源码在发布后又改过。新内容换新版本号重发，不要覆盖同号。')
  process.exit(1)
}
console.log(`integrity 一致：${pkg.name}@${pkg.version}`)
