#!/usr/bin/env node
/** 第三轮主代理直修回归（无浏览器）：搜索替换上限、空回复标志、Astro TS frontmatter、Windows SSH Include、引用回退。 */
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (p) => readFileSync(new URL(p, root), 'utf8')
const panels = read('src/client/50-panels.js')
const chat = read('src/client/40-chat.js')
const ssh = read('host/ssh.js')
const insertRef = read('src/client/58-insert-ref.js')

let passed = 0
let failed = 0
const check = (name, condition, detail) => {
  if (condition) { passed += 1; console.log(`  ok   ${name}`) }
  else { failed += 1; console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const assignedFn = (src, marker, name, stubs) => {
  const start = src.indexOf(marker)
  if (start < 0) throw new Error(`missing marker ${marker}`)
  const end = src.indexOf('\n}', start)
  if (end < 0) throw new Error(`missing end ${marker}`)
  const body = src.slice(start, end + 2)
  const keys = Object.keys(stubs)
  return new Function(...keys, `${body}\nreturn ${name};`)(...keys.map((key) => stubs[key]))
}

/* 1. 搜索渲染预算按文件粒度，确认数与 paths 同源，truncated 不静默吞掉 */
{
  const G = {}
  const limit = assignedFn(panels, 'G.limitSearchRender = function limitSearchRender', 'G.limitSearchRender', { G, Number, Math, Array })
  const view = { files: [
    { path: 'a.ts', matches: [1, 2] },
    { path: 'b.ts', matches: [3, 4, 5, 6] },
    { path: 'c.ts', matches: [7] },
  ], total: 7 }
  const out = limit(view, 2, 5)
  check('渲染预算不足时整文件丢弃，不留半截文件', out.files.length === 2 && out.files.some((f) => f.path === 'b.ts') === false && out.total === 3, JSON.stringify(out))
  check('确认框计数取 renderedView', /count:\s*renderedView\?\.total\b/.test(panels) && /files:\s*\(renderedView\?\.files\s*\?\?\s*\[\]\)\.length/.test(panels))
  check('applyReplace 不吞 truncated', /value\?\.truncated\s*===\s*true/.test(panels) && /setReplaceError\(/.test(panels))
}

/* 2. 空回复标志跨持久化裁剪保留 */
{
  const G = { t: (s) => s }
  const trim = assignedFn(chat, 'function ideChatTrimConversation', 'ideChatTrimConversation', {
    IDE_CHAT_MESSAGE_LIMIT: 1000, IDE_CHAT_MESSAGE_CHAR_LIMIT: 10000, ideChatNewId: () => 'id', G,
  })
  const out = trim({ messages: [{ id: 'a', role: 'assistant', content: '空回复', at: 1, empty: true }] })
  check('trim 保留 empty:true', out.messages[0].empty === true, JSON.stringify(out.messages[0]))
}

/* 3. Astro frontmatter 标为 TS */
{
  const { segmentsOf } = await import('../host/segments.js')
  const segments = segmentsOf('---\ninterface X { a: number }\n---\n<div />', 'astro')
  check('frontmatter 段 lang 为 ts', segments.some((s) => s.kind === 'js' && s.lang === 'ts'), JSON.stringify(segments))
}

/* 4. Windows SSH Include glob 用正斜杠 */
{
  check('glob 前归一 Windows 分隔符', /glob\([^\n]*replace\(\/\\\\\/g,\s*'\/'\)/.test(ssh), 'no slash normalization before glob')
}

/* 5. 普通文本不被伪装成路径引用 */
{
  const fallback = insertRef.slice(insertRef.indexOf('if (typeof input.insertReference'), insertRef.indexOf('  }\n}', insertRef.indexOf('if (typeof input.insertReference')))
  check('引用回退有路径判定', !/const mention = G\.mentionOfPath\(text\.replace/.test(fallback) || /isPath|pathLike|startsWith\('@'\)/.test(fallback), 'no path gate')
}

console.log(`SUMMARY ${passed}/${passed + failed} assertions passed`)
process.exit(failed === 0 ? 0 : 1)
