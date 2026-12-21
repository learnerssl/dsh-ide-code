#!/usr/bin/env node
/**
 * chat.js / code.js 审计修复回归：
 * 1) 最后一条 user 消息按 QUESTION_LIMIT=20000 截断，历史仍 8000；
 * 2) resolvePath 显式路径直接探测（含 gitignore/过滤文件），同时保持根内外软链围栏；
 * 3) POSIX 保留字面反斜杠文件名，不把 hint/activePath 的反斜杠当分隔符。
 * 用法：node scripts/selftest-chat-code-fixes.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import * as chat from '../host/chat.js'
import { normalizeReferencePath, resolvePath } from '../host/code.js'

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

const sandbox = mkdtempSync(join(tmpdir(), 'ide-chat-code-fixes-'))
const resolveEnv = { projects: { ensure: (value) => ({ root: value }) } }
const writeAt = (root, rel, content) => {
  const absolute = join(root, rel)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, content, 'utf8')
  return absolute
}
const questionOf = (prompt) => {
  const marker = '【当前问题】\n'
  const index = prompt.lastIndexOf(marker)
  return index < 0 ? '' : prompt.slice(index + marker.length)
}

try {
  console.log('1. host/chat.js 问题与历史截断上限')
  {
    const full = '字'.repeat(15000)
    const prompt = chat.buildChatPrompt({ messages: [{ role: 'user', content: full }] })
    const question = questionOf(prompt)
    check('15000 字当前问题完整保留且无截断标记', question === full && !prompt.includes('已截断'), JSON.stringify({ length: question.length, tail: question.slice(-20) }))

    const over = '字'.repeat(20001)
    const overPrompt = chat.buildChatPrompt({ messages: [{ role: 'user', content: over }] })
    const overQuestion = questionOf(overPrompt)
    check('20001 字当前问题按 20000 截断并带问题截断提示', overQuestion === `${over.slice(0, 20000)}\n…（问题过长，已截断）` && !overQuestion.includes('消息过长'), JSON.stringify({ length: overQuestion.length, tail: overQuestion.slice(-20) }))

    const history = '旧'.repeat(9000)
    const historyPrompt = chat.buildChatPrompt({
      messages: [
        { role: 'user', content: history },
        { role: 'assistant', content: '回答' },
        { role: 'user', content: '新问题' },
      ],
    })
    check('历史超 8000 字仍按 8000 截断', historyPrompt.includes(`${'旧'.repeat(8000)}\n…（消息过长，已截断）`) && !historyPrompt.includes('旧'.repeat(8001)) && !historyPrompt.includes(`${history}\n`), JSON.stringify({ excerpt: historyPrompt.slice(historyPrompt.indexOf('用户：'), historyPrompt.indexOf('用户：') + 40) }))

    const trailingAssistant = chat.buildChatPrompt({
      messages: [
        { role: 'user', content: full },
        { role: 'assistant', content: '压缩前回答' },
      ],
    })
    check('末条为 assistant 时前一条 user 属于历史仍按 8000 截断', trailingAssistant.includes('…（消息过长，已截断）') && !trailingAssistant.includes(full) && !trailingAssistant.includes('问题过长'), JSON.stringify({ question: questionOf(trailingAssistant) }))

    const normalized = chat.normalizeMessages([
      { role: 'tool', content: 'tool ignored' },
      { role: 'system', content: 'system ignored' },
      { role: 'user', content: '   ' },
      { role: 'user', content: full },
      { role: 'assistant', content: 'a'.repeat(9000) },
      { role: 'user', content: '  最后提问  ' },
    ])
    check('normalizeMessages 过滤空/角色消息且末条 user 走问题上限', normalized.length === 3 && normalized[2].text === '最后提问' && normalized[0].text === `${full.slice(0, 8000)}\n…（消息过长，已截断）` && normalized[1].text === `${'a'.repeat(8000)}\n…（消息过长，已截断）`, JSON.stringify(normalized.map((item) => [item.role, item.text.length, item.text.slice(-12)])))

    const normalizedQuestion = chat.normalizeMessages([{ role: 'user', content: full }])
    check('normalizeMessages 首条也是末条 user 时完整保留 15000', normalizedQuestion.length === 1 && normalizedQuestion[0].text === full, JSON.stringify({ length: normalizedQuestion[0]?.text.length }))
  }

  console.log('2. host/code.js resolvePath 显式路径直接探测与安全围栏')
  {
    const root = join(sandbox, 'project')
    mkdirSync(root, { recursive: true })
    writeAt(root, '.gitignore', 'gen/\n.env\nbuild/\n')
    writeAt(root, 'gen/x.js', 'ignored\n')
    writeAt(root, '.env', 'SECRET=1\n')
    writeAt(root, 'build/out.js', 'excluded dir\n')
    writeAt(root, 'assets/logo.png', 'skip ext\n')
    writeAt(root, 'src/main.ts', 'main\n')
    writeAt(root, 'a/x.js', 'a\n')
    writeAt(root, 'b/x.js', 'b\n')
    try { execFileSync('git', ['init', '-q', root], { stdio: 'ignore' }) } catch { /* 无 git 时仍走目录遍历分支 */ }

    const gen = await resolvePath({ root, path: 'gen/x.js' }, resolveEnv)
    check('显式路径返回被 gitignore 的 gen/x.js', gen.path === 'gen/x.js' && Array.isArray(gen.matches) && gen.matches.includes('gen/x.js'), JSON.stringify(gen))
    const dotEnv = await resolvePath({ root, path: '.env' }, resolveEnv)
    check('显式路径返回被 ignore 的 .env', dotEnv.path === '.env' && dotEnv.matches.includes('.env'), JSON.stringify(dotEnv))
    const excludedDir = await resolvePath({ root, path: 'build/out.js' }, resolveEnv)
    check('显式路径返回被排除目录 build/out.js', excludedDir.path === 'build/out.js', JSON.stringify(excludedDir))
    const skipExt = await resolvePath({ root, path: 'assets/logo.png' }, resolveEnv)
    check('显式路径返回 SKIP_EXT 文件 assets/logo.png', skipExt.path === 'assets/logo.png', JSON.stringify(skipExt))
    const dotSlash = await resolvePath({ root, path: './gen/x.js' }, resolveEnv)
    check('显式路径 ./ 前缀仍命中', dotSlash.path === 'gen/x.js', JSON.stringify(dotSlash))
    const basename = await resolvePath({ root, path: 'main.ts' }, resolveEnv)
    check('既有 basename 模糊匹配保持', basename.path === 'src/main.ts' && basename.matches.includes('src/main.ts'), JSON.stringify(basename))
    const near = await resolvePath({ root, path: 'x.js', activePath: 'a/current.js' }, resolveEnv)
    check('既有 activePath 邻近排序保持', near.path === 'a/x.js', JSON.stringify(near))
    const missing = await resolvePath({ root, path: 'not-exist-file.ts' }, resolveEnv)
    check('不存在的显式路径仍返回 null 形状', missing.path === null && Array.isArray(missing.matches) && missing.matches.length === 0, JSON.stringify(missing))
    const directoryHint = await resolvePath({ root, path: 'src' }, resolveEnv)
    check('目录不作为文件返回', directoryHint.path === null && directoryHint.matches.length === 0, JSON.stringify(directoryHint))

    const outsideDir = join(sandbox, 'outside')
    const outsideFile = writeAt(outsideDir, 'secret.js', 'outside\n')
    const absoluteOutside = await resolvePath({ root, path: outsideFile }, resolveEnv)
    check('根外绝对路径返回 null', absoluteOutside.path === null && absoluteOutside.matches.length === 0, JSON.stringify(absoluteOutside))
    const traversal = await resolvePath({ root, path: '../outside/secret.js' }, resolveEnv)
    check('.. 穿越返回 null', traversal.path === null && traversal.matches.length === 0, JSON.stringify(traversal))
    const fileUrlOutside = await resolvePath({ root, path: pathToFileURL(outsideFile).href }, resolveEnv)
    check('根外 file:// URL 返回 null', fileUrlOutside.path === null && fileUrlOutside.matches.length === 0, JSON.stringify(fileUrlOutside))
    const insideAbsolute = await resolvePath({ root, path: join(root, 'gen/x.js') }, resolveEnv)
    check('根内绝对路径仍转换为相对路径', insideAbsolute.path === 'gen/x.js', JSON.stringify(insideAbsolute))

    let hasLink = false
    try {
      symlinkSync(outsideFile, join(root, 'evil.js'), 'file')
      mkdirSync(join(root, 'gen'), { recursive: true })
      symlinkSync(outsideFile, join(root, 'gen', 'evil-ignored.js'), 'file')
      symlinkSync(join(root, 'src', 'main.ts'), join(root, 'link-main.js'), 'file')
      hasLink = true
    } catch {
      hasLink = false
    }
    if (hasLink) {
      const evil = await resolvePath({ root, path: 'evil.js' }, resolveEnv)
      check('根外软链直接路径返回 null', evil.path === null && evil.matches.length === 0, JSON.stringify(evil))
      const evilIgnored = await resolvePath({ root, path: 'gen/evil-ignored.js' }, resolveEnv)
      check('被 ignore 的根外软链仍返回 null', evilIgnored.path === null && evilIgnored.matches.length === 0, JSON.stringify(evilIgnored))
      const insideLink = await resolvePath({ root, path: 'link-main.js' }, resolveEnv)
      check('根内软链返回引用处相对路径', insideLink.path === 'link-main.js', JSON.stringify(insideLink))
    } else {
      skip('软链围栏', 'symlink unavailable')
    }

    const nonGitRoot = join(sandbox, 'non-git')
    writeAt(nonGitRoot, 'node_modules/pkg/index.js', 'excluded\n')
    writeAt(nonGitRoot, 'plain.txt', 'plain\n')
    const excludedInNonGit = await resolvePath({ root: nonGitRoot, path: 'node_modules/pkg/index.js' }, resolveEnv)
    check('非 git 目录下被排除目录中的显式文件可返回', excludedInNonGit.path === 'node_modules/pkg/index.js', JSON.stringify(excludedInNonGit))
  }

  console.log('3. POSIX 字面反斜杠文件名与 activePath')
  if (process.platform !== 'win32') {
    const root = join(sandbox, 'backslash-project')
    writeAt(root, 'src/a.js', 'slash\n')
    writeAt(root, 'src\\a.js', 'literal\n')
    const resolved = await resolvePath({ root, path: 'src\\a.js' }, resolveEnv)
    check('POSIX 请求 src\\a.js 解析到字面量文件', resolved.path === 'src\\a.js' && resolved.matches.includes('src\\a.js'), JSON.stringify(resolved))
    const urlResolved = await resolvePath({ root, path: pathToFileURL(join(root, 'src\\a.js')).href }, resolveEnv)
    check('POSIX file:// URL 也按字面反斜杠解析', urlResolved.path === 'src\\a.js', JSON.stringify(urlResolved))
    writeAt(root, 'a\\b/x.js', 'literal dir\n')
    writeAt(root, 'a/b/x.js', 'slash dir\n')
    const active = await resolvePath({ root, path: 'x.js', activePath: 'a\\b/current.js' }, resolveEnv)
    check('POSIX activePath 保留字面反斜杠', active.path === 'a\\b/x.js', JSON.stringify(active))
    const slashResolved = await resolvePath({ root, path: 'src/a.js' }, resolveEnv)
    check('POSIX 正斜杠请求仍解析到 src/a.js', slashResolved.path === 'src/a.js', JSON.stringify(slashResolved))
  } else {
    skip('POSIX 字面反斜杠文件名', 'win32 反斜杠是路径分隔符，无字面反斜杠文件名')
  }

  console.log('4. Windows 路径提示归一（纯函数，win32 分支不受宿主平台限制）')
  {
    const win = (value) => normalizeReferencePath(value, true)
    check('Windows 反斜杠转正斜杠', win('src\\a.js') === 'src/a.js', win('src\\a.js'))
    check('Windows 盘符反斜杠路径保持盘符', win('C:\\work\\a.js') === 'C:/work/a.js', win('C:\\work\\a.js'))
    check('Windows file URL 去掉盘符前导斜杠', win('/C:/work/a.js') === 'C:/work/a.js', win('/C:/work/a.js'))
    check('Windows UNC 路径保留双斜杠前缀', win('\\\\server\\share\\a.js') === '//server/share/a.js', win('\\\\server\\share\\a.js'))
    check('POSIX 保留字面反斜杠', normalizeReferencePath('src\\a.js', false) === 'src\\a.js')
    check('POSIX 不剥盘符形态前导斜杠', normalizeReferencePath('/C:/work/a.js', false) === '/C:/work/a.js')
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
process.exit(failed === 0 ? 0 : 1)
