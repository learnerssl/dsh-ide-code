#!/usr/bin/env node
/**
 * 把 src/client/*.js 按文件名顺序拼接成单个浏览器产物 client.js。
 * 每个零件文件都在 lazy-CJS factory 函数体内执行，共享 React / h / hooks / G。
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const partsDir = join(root, 'src', 'client')
const files = readdirSync(partsDir).filter((name) => name.endsWith('.js')).sort()
if (files.length === 0) {
  console.error('build-client: src/client 下没有零件文件')
  process.exit(1)
}
/* 跨语言能力矩阵是 Host 与 Client 的单一来源：Host 直接 import，客户端去 export 后内联。 */
const sharedSource = readFileSync(join(root, 'shared', 'languages.js'), 'utf8').replace(/^export\s+/gm, '')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
/* loader id 必须等于包名，dsh-client-modules 按包名查找注册项 */
const header = `window.__ModuleLoader__.load({
  id: '${pkg.name}',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } = React
`

const body = `\n/* ─────────────────────── shared/languages.js ─────────────────────── */\n${sharedSource}\n` + files
  .map((name) => `\n/* ─────────────────────── ${name} ─────────────────────── */\n${readFileSync(join(partsDir, name), 'utf8')}`)
  .join('\n')

const footer = `
  },
})
`

const version = typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0'
/* 版本号统一由 package.json 注入，避免 00-core 里手写的 G.BUILD 忘记更新 */
const versionedBody = body.replaceAll("G.BUILD = 'dev'", `G.BUILD = '${version}'`)
/* 产物是「源码顺序拼接 + 压缩」：不压缩的话每个打开 DSH 的页面都要解析近 1MB 的插件代码。
   需要可读堆栈时 `node scripts/build-client.mjs --no-minify`。 */
let output = header + versionedBody + footer
if (!process.argv.includes('--no-minify')) {
  const minified = await transform(output, { minify: true, target: 'es2022', charset: 'utf8', legalComments: 'none' })
  output = minified.code
}
/* --out 供测试把产物写到临时路径，避免覆盖仓库里的 client.js。 */
const outIndex = process.argv.indexOf('--out')
const target = outIndex > 0 && typeof process.argv[outIndex + 1] === 'string'
  ? resolve(process.argv[outIndex + 1])
  : join(root, 'client.js')
if (process.argv.includes('--check')) {
  let current = ''
  try {
    current = readFileSync(target, 'utf8')
  } catch {
    /* 产物缺失按不一致处理，下面统一报错 */
  }
  if (current !== output) {
    console.error('build-client: client.js 与 src/client 不一致，请运行 npm run build:client')
    process.exit(1)
  }
  console.log(`build-client: client.js 已与源码一致（${(Buffer.byteLength(output) / 1024).toFixed(1)} KB）`)
  process.exit(0)
}
writeFileSync(target, output, 'utf8')
console.log(`build-client: ${files.length} parts -> client.js (${(Buffer.byteLength(output) / 1024).toFixed(1)} KB)`)
if (process.argv.includes('--list')) console.log(files.join('\n'))
