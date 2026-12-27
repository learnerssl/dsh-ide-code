#!/usr/bin/env node
/**
 * 从 shared/languages.js 生成 README 的跨语言能力矩阵。
 * 用法：node scripts/sync-language-docs.mjs [--check]
 * 改能力表后跑一次；--check 只校验 README 是否过期，不写文件。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { IDE_LANGUAGE_CAPABILITIES, IDE_LSP_SERVERS } from '../shared/languages.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readmePath = join(root, 'README.md')
const START = '<!-- LANGUAGE_MATRIX:START -->'
const END = '<!-- LANGUAGE_MATRIX:END -->'
const mark = (value) => (value ? '✓' : '—')

function renderMatrix() {
  const lines = [
    '| 语言 | 语义服务（LSP） | 诊断 | 格式化 | Emmet | 跳转定义 |',
    '| --- | --- | --- | --- | --- | --- |',
  ]
  for (const [language, cap] of Object.entries(IDE_LANGUAGE_CAPABILITIES)) {
    let lsp = '—'
    if (cap.lsp === 'ts') {
      lsp = '内置 TypeScript'
    } else if (cap.lsp !== '') {
      const server = IDE_LSP_SERVERS[cap.lsp]
      /* bundled 只表示入口在插件 node_modules 里；包已把这些服务移到 devDependencies，
         首次使用时才 npm install（README 的“懒装”一节）。标“随包”会让用户以为离线可用。 */
      lsp = `\`${cap.lsp}\`${Array.isArray(server?.bundled) ? '（懒装，首用联网补装）' : '（外部）'}`
    }
    let format = '—'
    if (cap.format === 'prettier') format = 'Prettier（随包）'
    else if (cap.format !== '') format = `\`${cap.format}\`（外部）`
    else if (cap.lsp !== '' && cap.lsp !== 'ts') format = 'LSP 兜底'
    lines.push(`| ${cap.label} | ${lsp} | ${mark(cap.lint)} | ${format} | ${mark(cap.emmet)} | ${mark(cap.definition)} |`)
  }
  return [
    START,
    '',
    '> 由 `node scripts/sync-language-docs.mjs` 从 `shared/languages.js` 生成，勿手改。',
    '> 「诊断」表示该语言已接入对应的诊断通道；外部语言服务器 / 格式化器需本机已安装，缺失时状态栏会提示，不会静默假装可用。',
    '',
    ...lines,
    '',
    END,
  ].join('\n')
}

const readme = readFileSync(readmePath, 'utf8')
const start = readme.indexOf(START)
const end = readme.indexOf(END)
if (start === -1 || end === -1 || end < start) {
  console.error(`README.md 缺少矩阵标记 ${START} / ${END}`)
  process.exit(1)
}
const next = `${readme.slice(0, start)}${renderMatrix()}${readme.slice(end + END.length)}`
if (process.argv.includes('--check')) {
  if (next !== readme) {
    console.error('README.md 的语言能力矩阵已过期，请运行 node scripts/sync-language-docs.mjs')
    process.exit(1)
  }
  console.log('README 语言能力矩阵与 shared/languages.js 一致')
} else if (next === readme) {
  console.log('README 语言能力矩阵无变化')
} else {
  writeFileSync(readmePath, next, 'utf8')
  console.log('README 语言能力矩阵已同步')
}
