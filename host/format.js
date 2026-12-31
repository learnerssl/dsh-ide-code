/**
 * 文档格式化：Host 侧跑 Prettier（Node ESM 直接 import，走插件自带的 node_modules）。
 *
 * 不在浏览器里塞 Prettier standalone：那要 vendor 约 1.1MB 的打包产物
 * （standalone 83KB + babel 311KB + estree 215KB + postcss 161KB + html 168KB + php 插件 178KB），
 * 而 Host 侧已经有 lint.js 这套「按需动态 import + 带 mtime 绕开热重载缓存」的先例。
 *
 * 依赖：prettier、@prettier/plugin-php、diff（npm i --no-save 装进插件 node_modules，
 * 升级 dsh-ide-code 后需重跑安装命令）。
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { diffLines } from 'diff'
import { format as prettierFormat, resolveConfig } from 'prettier'
import * as phpPluginModule from '@prettier/plugin-php'
import { ApiError, badRequest, missingArgument } from './context.js'
import { markupBlocks } from './segments.js'
import { IDE_FORMAT_TOOLS, IDE_LANGUAGE_CAPABILITIES } from '../shared/languages.js'
import { resolveExecutable, runWithStdin } from './process-utils.js'
import { languageOf } from './fs.js'

/* php 插件的 standalone/主入口是 CJS，import() 拿到的是 { default: plugin } 形状 */
const PHP_PLUGIN = phpPluginModule.default ?? phpPluginModule

/**
 * Prettier 官方不支持 svelte（`getSupportInfo()` 的 parser 表里没有），必须有
 * prettier-plugin-svelte。插件是可选依赖：装了就按 svelte parser 格式化，
 * 没装就在格式化时给出明确错误（而不是抛 `Couldn't resolve parser "svelte"` 这种看不懂的原文）。
 * 懒加载 + 缓存，避免没装插件的用户每次启动都触发一次失败的 import。
 */
let sveltePluginPromise = null

function loadSveltePlugin() {
  if (sveltePluginPromise === null) {
    sveltePluginPromise = import('prettier-plugin-svelte')
      .then((module) => module.default ?? module)
      .catch((error) => {
        sveltePluginPromise = null
        throw new ApiError(
          'format-failed',
          '格式化失败：缺少 prettier-plugin-svelte，请重新运行插件安装命令',
          422,
        )
      })
  }
  return sveltePluginPromise
}

/** Monaco 语言 id → Prettier parser；扩展名归属统一由 languageOf 决定。 */
const PARSER_BY_LANGUAGE = {
  javascript: 'babel',
  typescript: 'typescript',
  php: 'php',
  json: 'json',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  vue: 'vue',
  svelte: 'svelte',
  markdown: 'markdown',
  yaml: 'yaml',
}

export function parserOf(path) {
  const language = languageOf(path)
  /* blade 里是 @if/@foreach 指令：沿用旧路径让 prepare 通过，真正格式化前整篇/选区原样返回。 */
  if (language === 'blade') return 'php'
  const parser = PARSER_BY_LANGUAGE[language]
  if (parser === 'json' && String(path ?? '').split('.').pop()?.toLowerCase() === 'json5') return 'json5'
  return parser
}

export function externalTargetOf(path) {
  const language = languageOf(path)
  const tool = IDE_LANGUAGE_CAPABILITIES[language]?.format
  if (typeof tool !== 'string' || tool === '' || tool === 'prettier') return null
  return { language, tool }
}

/** 探测一份待格式化文件可用的外部工具；没有可用项时给安装提示而不是改坏文件。 */
export async function externalFormatterStatus(root = '') {
  const tools = {}
  for (const [id, spec] of Object.entries(IDE_FORMAT_TOOLS)) {
    if (id === 'prettier') continue
    const candidates = Array.isArray(spec.fallback) ? spec.fallback : [spec]
    const available = candidates.some((candidate) => resolveExecutable(candidate.command, root) !== '')
    tools[id] = { label: spec.label, available, commands: candidates.map((candidate) => candidate.command) }
  }
  return tools
}

/**
 * 目标 PHP 版本：必须显式传，不能让 php 插件自己用 'auto'。
 *
 * 插件 resolvePhpVersion('auto') 走的是 getComposerPhpVersion()，而那个函数只从
 * **process.cwd()** 往上找 composer.json。Host 进程的 cwd 是插件安装目录，那里没有
 * composer.json，于是回落到 LATEST_SUPPORTED_PHP_VERSION（当前 8.5）。后果是
 * needs-parens.mjs 里 `node.kind === "new" && options.phpVersion < 8.4` 判为假，
 * `(new Foo())->bar()` 被改写成 `new Foo()->bar()` —— 那是 PHP 8.4 才允许的语法，
 * 在老项目里直接 Parse error。（实测 jbcxxj：354 个文件格式化后 41 个 php -l 失败。）
 *
 * 所以这里按**被格式化文件的真实路径**往上找 composer.json 的 require.php。
 * 找不到时的默认值取 7.4 而不是最新版：版本号只影响三件事——
 *   new 表达式要不要留括弧（越低越保守，< 8.4 都留）
 *   尾随逗号（越低越少写）
 *   短数组语法 []（>= 5.4 才用）
 * 7.4 在这三项上都落安全侧，且不会把 [] 改写成 array()。
 */
const DEFAULT_PHP_VERSION = '7.4'
const MIN_PHP_VERSION = 5.4
const PHP_VERSION_CACHE = new Map()

/**
 * 从文件所在目录往上找最近的 composer.json。
 *
 * 缓存键是 **composer.json 的路径 + mtime**，不是目录：只在真的找到 composer.json 时缓存，
 * 并且改文件后 mtime 变、缓存自动失效。不要缓存「这个目录没有 composer.json」这种否定结果——
 * 新建 composer.json（或测试里先无后有）会拿到过期的默认值。
 */
export function detectPhpVersion(absolute, root = null) {
  /* 只向上走到工作区根：工作区外的 composer.json 不是本项目的运行事实，
     顺着它取版本会把父目录的 8.4 约束写进 8.2 子项目 */
  const stopAt = typeof root === 'string' && root !== '' ? resolve(root) : null
  let directory = dirname(absolute)
  for (;;) {
    if (stopAt !== null) {
      const rel = relative(stopAt, directory)
      if (rel !== '' && (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))) return DEFAULT_PHP_VERSION
    }
    const composerPath = join(directory, 'composer.json')
    let stat = null
    try {
      stat = statSync(composerPath)
    } catch {
      stat = null
    }
    if (stat !== null) {
      const cached = PHP_VERSION_CACHE.get(composerPath)
      if (cached !== undefined && cached.mtimeMs === stat.mtimeMs) return cached.version
      const version = readComposerPhpVersion(composerPath)
      PHP_VERSION_CACHE.set(composerPath, { mtimeMs: stat.mtimeMs, version })
      return version
    }
    if (stopAt !== null && directory === stopAt) return DEFAULT_PHP_VERSION
    const parent = dirname(directory)
    if (parent === directory) return DEFAULT_PHP_VERSION
    directory = parent
  }
}

function readComposerPhpVersion(composerPath) {
  try {
    const manifest = JSON.parse(readFileSync(composerPath, 'utf8'))
    const requirement = manifest?.require?.php
    if (typeof requirement !== 'string') return DEFAULT_PHP_VERSION
    /* ">7.1" / "^8.1" / ">=7.4" / "7.2.*" / "~8.0" —— 取主次版本号；
       OR 约束（`^8.4 || ^7.4`）必须取各分支里最低的支持版本，否则旧项目会被按 8.4 改写。 */
    const versions = requirement.split(/\s*\|\|?\s*/).map((part) => {
      const match = /(\d+)\.(\d+)/.exec(part)
      return match === null ? NaN : Number(`${match[1]}.${match[2]}`)
    }).filter((value) => Number.isFinite(value))
    if (versions.length === 0) return DEFAULT_PHP_VERSION
    const version = Math.min(...versions)
    return Math.min(Math.max(version, MIN_PHP_VERSION), 8.5).toFixed(1)
  } catch {
    return DEFAULT_PHP_VERSION
  }
}

function effectiveParser(parser, rawPath, content) {
  const lower = rawPath.toLowerCase()
  /* blade 单独排除：@if/@foreach 指令塞进 html parser 会被当成文本重排，风险大于收益 */
  if (lower.endsWith('.blade.php')) return parser
  /* php 系扩展名但整篇没有 `<?` 时其实是纯 HTML 模板（如 framework 视图）；php parser 会原样吐出，
     改用 html parser。这里的 php 判定同样走统一的 languageOf，避免 php4/php5 等别名再漏。 */
  if (parser === 'php' && languageOf(rawPath) === 'php' && !content.includes('<?')) return 'html'
  return parser
}

/** 校验 root/path/content，并把扩展名解析成 parser；解析不到直接抛错。 */
function prepare(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  if (typeof body.content !== 'string') throw badRequest('content must be a string')
  const declared = parserOf(rawPath)
  const external = declared === undefined ? externalTargetOf(rawPath) : null
  if (declared === undefined && external === null) {
    const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
    throw new ApiError('unsupported-language', `不支持格式化的文件类型：${extension === '' ? '(无扩展名)' : extension}`, 400)
  }
  const absolute = resolve(project.root, rawPath)
  /* 与 embedded / assist 同一口径：三条路由都对入参做越界校验，少一条就能
     通过 `../x.php` 格式化项目外的文件（实测 format.document 曾 ACCEPTED）。 */
  const rel = relative(project.root, absolute)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new ApiError('path-outside', '路径超出项目范围', 403)
  }
  return {
    absolute,
    parser: declared === undefined ? undefined : effectiveParser(declared, rawPath, body.content),
    declared,
    external,
    root: project.root,
  }
}

/**
 * 外部格式化器：统一 stdin → stdout，优先项目本地 node_modules/.bin，再 PATH。
 * 不要求工具原地改文件，也不自动下载。
 */
async function runExternal(content, target, absolute, root) {
  if (content === '') return content
  const spec = IDE_FORMAT_TOOLS[target.tool]
  const candidates = Array.isArray(spec?.fallback) ? spec.fallback : (spec === undefined ? [] : [spec])
  const eol = detectEol(content)
  const tried = []
  let lastError = null
  for (const candidate of candidates) {
    const exe = resolveExecutable(candidate.command, root)
    tried.push(candidate.command)
    if (exe === '') continue
    /* 传给工具的参数复制一份，避免用户配置/运行期改写共享常量 */
    const args = Array.isArray(candidate.args) ? [...candidate.args] : []
    /* clang-format 没有文件参数时按 C++ 解析；把真实文件名给它，.c/.h 才按 C 规则。 */
    if (target.tool === 'clang-format' && !args.some((item) => String(item).startsWith('--assume-filename'))) args.push(`--assume-filename=${absolute}`)
    if (target.tool === 'ruff' && candidate.command === 'ruff' && !args.some((item) => String(item).startsWith('--stdin-filename'))) args.push(`--stdin-filename=${absolute}`)
    let result
    try {
      result = await runWithStdin(exe, args, content, { cwd: root, timeoutMs: 20000 })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      lastError = new ApiError('format-failed', `格式化失败（${candidate.label ?? candidate.command ?? spec.label}）：${detail}`, 422)
      continue
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim().split(/\r?\n/)[0] || `exit ${result.code}`
      lastError = new ApiError('format-failed', `格式化失败（${candidate.label ?? candidate.command ?? spec.label}）：${detail}`, 422)
      continue
    }
    if (result.stdout === '') {
      const detail = result.stderr.trim().split(/\r?\n/)[0] || '输出为空'
      lastError = new ApiError('format-failed', `格式化失败（${candidate.label ?? candidate.command ?? spec.label}）：${detail}`, 422)
      continue
    }
    return eol === '' ? result.stdout : applyEol(result.stdout, eol)
  }
  if (lastError !== null) throw lastError
  throw new ApiError(
    'format-tool-missing',
    `缺少格式化工具：${spec?.label ?? target.tool}（${tried.join(' / ')}）；请安装后重试`,
    422,
  )
}

/** 项目自己的 .prettierrc / .editorconfig / overrides 优先；读不到（无配置或配置写错）用 Prettier 默认值，
 *  不能因为配置错误让整个格式化不可用。 */
async function loadConfig(absolute) {
  try {
    /* useCache:false 是必须的：Prettier 的 resolveConfig 默认按「配置文件的路径」做模块级缓存，
       而缓存只在进程生命周期内有效 —— 用户在编辑器里改了 .prettierrc 之后，Host 进程不会重启，
       于是新配置永远读不到（实测改 tabWidth:8 仍输出 4 空格）。关掉缓存后每次读真实文件。 */
    return (await resolveConfig(absolute, { editorconfig: true, useCache: false })) ?? {}
  } catch {
    return {}
  }
}

/**
 * `.php` 模板里 `<style>` / `<script>` 的内层是 CSS / JS，php parser 一个字符都不动它们。
 * 单独先按 HTML 把每个标签块格式化一遍，再交给 php parser 处理 PHP 部分。
 *
 * 为什么要按块切而不是整篇过一次 html parser：整篇过会把 `<?php ... ?>` 里的
 * `<` `>` 和引号里的 HTML 当成标签解析（实测 `if ($a < 2 && $b > 1)` 被拆行、
 * `'<div class="x">hi</div>'` 直接抛「Unexpected closing tag」）。
 * 按块切则 php 段一个字节都不进 html parser。
 *
 * 块边界由 `embeddedBlocks()` 算（会跳过 HTML 注释、跳过 JS/CSS 字符串与注释），
 * 不能用 `/...[\s\S]*?<\/script>/` 这种正则：实测 ``const s = `</script>`;``
 * 会被提前收尾，写回后模板字符串拦腰截断，产出非法 JS。
 */
/**
 * 块级结果缓存。
 *
 * 800 个内嵌块的模板实测一次格式化 845ms 冷 / 689ms 热 —— 每个块都要起一次
 * Prettier 的 html parser。模板里的 `<style>` / `<script>` 经常是**同一段重复出现**
 * （组件里复制粘贴的样式块），按「块原文的哈希」缓存后这些块零成本。
 * 键里带上 language、parser 语义与配置签名（`tag` + `lang` + config），避免 css/scss 混用或换配置后命中旧结果。
 */
const blockCache = new Map()
const BLOCK_CACHE_LIMIT = 200

function configSignature(config) {
  const seen = new WeakSet()
  try {
    return JSON.stringify(config ?? {}, (_key, value) => {
      if (typeof value === 'function') return `function:${value.name ?? ''}`
      if (value !== null && typeof value === 'object') {
        if (seen.has(value)) return '[circular]'
        seen.add(value)
      }
      return value
    }) ?? ''
  } catch {
    return ''
  }
}

function rememberBlock(key, value) {
  if (blockCache.size >= BLOCK_CACHE_LIMIT) {
    const oldest = blockCache.keys().next()
    if (oldest.done !== true) blockCache.delete(oldest.value)
  }
  blockCache.set(key, value)
  return value
}

async function expandEmbeddedBlocks(content, absolute, config = {}) {
  /* 必须用 markupBlocks 而不是 embeddedBlocks：PHP 段里的 `'<style>…</style>'` 是字符串字面量，
     把它当成内嵌块展开会把 PHP 字符串拆成多行（实测会写坏代码）。 */
  const jobs = markupBlocks(content, 'php')
  if (jobs.length === 0) return content
  const configKey = configSignature(config)
  /* 先并发算好每块的替换文本，再按位置拼回去：块与块互不重叠，
     顺序不敏感，但拼接必须在全部算完之后（否则缓存命中与未命中的顺序会互相影响）。 */
  const replacements = await Promise.all(
    jobs.map((job) => {
      const original = content.slice(job.start, job.end)
      const key = `${job.tag}\u0000${job.lang}\u0000${configKey}\u0000${original}`
      const cached = blockCache.get(key)
      if (cached !== undefined) return cached
      return formatOneBlock(job, original, content, absolute, config).then((text) => rememberBlock(key, text))
    }),
  )
  const pieces = []
  let cursor = 0
  for (let index = 0; index < jobs.length; index += 1) {
    const job = jobs[index]
    pieces.push(content.slice(cursor, job.start), replacements[index])
    cursor = job.end
  }
  pieces.push(content.slice(cursor))
  return pieces.join('')
}

/**
 * 格式化单个内嵌块。
 *
 * 优先整块交给 html parser（最省事、标签也能一起整理）。整块失败时退回「只格式化内层」：
 * html parser 的 JS 解析器不认模板字符串里的 `</script>`，会报
 * `Unexpected closing tag "script"`（实测），而那时内层本身完全合法。
 * 只整理内层 + 原封不动保留首尾标签，既不会写坏代码，也不会让这块白白不格式化。
 */
async function formatOneBlock(job, original, content, absolute, config = {}) {
  const inner = content.slice(job.innerStart, job.innerEnd)
  /* 内层含 PHP 的块整块跳过：html parser 对「模板里混 PHP 的 `<script>`」不是幂等的 ——
     实测 `<script>{url:"<?php echo base_url(\n…\n); ?>"}` 每跑一次缩进就 +2，
     连跑 8 次从 0 缩进长到 16，保存流水线每按一次 ⌘S 都会写出新的假 diff。
     这类块的 PHP 部分本来也不归前端格式化管，保持原样最安全。
     收窄到「只有跨行 PHP 才跳过」的尝试已做过并放弃：单行 PHP 的 `<script>` 块虽然 html
     parser 连跑 5 次零漂移，但放进整篇格式化后 `resource/Channels/index.php` 的 JS 缩进
     仍然第一遍 6 空格、第二遍 4 空格 —— 每按一次 ⌘S 就多一份假 diff，收益抵不上风险。 */
  if (inner.includes('<?')) return original
  try {
    /* html parser 会在块后补一个换行，拼回去时会出现空行，去掉尾部换行 */
    return (await prettierFormat(original, {
      ...config,
      parser: 'html',
      filepath: absolute,
    })).replace(/(?:\r\n|\n)+$/g, '')
  } catch {
    /* 落到只格式化内层 */
  }
  const parser = job.tag === 'style' ? (job.lang === 'scss' ? 'scss' : (job.lang === 'less' ? 'less' : 'css')) : 'babel'
  try {
    /* 内层尾部换行要保留：innerEnd 正好落在闭标签的 `<` 上，去掉换行会把 `</script>` 顶到代码后面 */
    const formatted = await prettierFormat(inner, {
      ...config,
      parser,
      filepath: absolute,
      plugins: mergePlugins([PHP_PLUGIN], config.plugins),
    })
    return `${content.slice(job.start, job.innerStart)}${formatted}${content.slice(job.innerEnd, job.end)}`
  } catch {
    /* 内层也格式化不了（语法错）：整块保持原样，绝不拼接半成品 */
    return original
  }
}

/**
 * 原文用的换行风格。Prettier 默认 `endOfLine: "lf"`，会把 CRLF 文件整篇换成 LF ——
 * 在 Windows 检出的仓库或跨平台协作的项目里，按一次 ⇧⌥F 会让**每一行**都出现在 diff 里。
 * 所以格式化后按原文主风格还原（原文没有换行时无从判断，保持 Prettier 输出）。
 */
function detectEol(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  if (crlf === 0 && lf === 0) return ''
  return crlf > lf ? '\r\n' : '\n'
}

function applyEol(text, eol) {
  /* 原文无换行时不猜；否则统一归一为 LF 再按目标风格输出。
     旧实现只在目标为 CRLF 时转换，外部格式化器输出 CRLF 而原文是 LF 时会留下裸 \r，整篇行尾反转。 */
  if (eol === '') return text
  const normalized = text.replace(/\r\n?/g, '\n')
  return eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized
}

function mergePlugins(required, configured) {
  const entries = Array.isArray(configured) ? configured.flat(Infinity) : (configured === undefined || configured === null ? [] : [configured])
  const merged = []
  const seen = new Set()
  for (const plugin of [...required, ...entries]) {
    if (plugin === undefined || plugin === null) continue
    const key = typeof plugin === 'string' ? `path:${plugin}` : (plugin instanceof URL ? `url:${plugin.href}` : plugin)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(plugin)
  }
  return merged
}

async function runPrettier(content, parser, absolute, config, root = null, options = {}) {
  const eol = detectEol(content)
  try {
    /* 模型缩进作为默认值先合进 config：内嵌块也要同口径，项目配置仍覆盖它。 */
    const effective = {
      ...(Number.isInteger(options.tabSize) && options.tabSize > 0 && options.tabSize <= 16 ? { tabWidth: options.tabSize } : {}),
      ...(typeof options.insertSpaces === 'boolean' ? { useTabs: !options.insertSpaces } : {}),
      ...config,
    }
    const source = parser === 'php' ? await expandEmbeddedBlocks(content, absolute, effective) : content
    /* svelte 不在 Prettier 内置 parser 表里，必须显式挂插件 */
    const requiredPlugins = [PHP_PLUGIN]
    if (parser === 'svelte') requiredPlugins.push(await loadSveltePlugin())
    const plugins = mergePlugins(requiredPlugins, effective.plugins)
    const formatted = await prettierFormat(source, {
      ...effective,
      parser,
      plugins,
      /* filepath 让 Prettier 的 overrides / 特定语言默认值按真实文件名生效 */
      filepath: absolute,
      /* php 插件默认 'auto' 会按 process.cwd() 找 composer.json，在 Host 里必然落空并
         回落到最新版（8.5），从而写出 8.4+ 才合法的语法。必须按文件真实路径探测。 */
      ...(parser === 'php' ? { phpVersion: detectPhpVersion(absolute, root) } : {}),
    })
    return applyEol(formatted, eol)
  } catch (error) {
    if (error instanceof ApiError) throw error
    /* 语法错误等情况：把 Prettier 的原始信息带回客户端，由界面提示，不落成 marker */
    const message = error instanceof Error ? error.message : String(error)
    throw new ApiError('format-failed', `格式化失败：${message.split('\n')[0]}`, 422)
  }
}

/**
 * 外部格式器缺失/不支持时，能否改用该语言的语言服务兜底。
 * 返回用于 LSP 的语言标识；不可兜底返回空串。
 */
function lspFallbackLanguage(body, error) {
  if (!(error instanceof ApiError)) return ''
  if (error.code !== 'format-tool-missing' && error.code !== 'unsupported-language') return ''
  const language = typeof body.path === 'string' ? languageOf(body.path) : ''
  /* 有独立外部格式器的语言不借 LSP 兜底：pyright 等并无 documentFormattingProvider，
     不仅会白等 20s，还会为了未配置的外部工具误触发 LSP 安装。 */
  if ((IDE_LANGUAGE_CAPABILITIES[language]?.format ?? '') !== '') return ''
  const server = IDE_LANGUAGE_CAPABILITIES[language]?.lsp ?? ''
  return server !== '' && server !== 'ts' ? language : ''
}

/**
 * 格式化整篇文档；外部格式器缺失时，若该语言有语言服务则用 LSP 的
 * textDocument/formatting 兜底（C# / Ruby / Dart / SQL 等没有独立格式器的语言）。
 * @returns {Promise<{content: string}>} 格式化后的完整文本
 */
export async function formatDocument(body, env) {
  try {
    return await formatDocumentWithFormatter(body, env)
  } catch (error) {
    const language = lspFallbackLanguage(body, error)
    if (language !== '') {
      try {
        /* 动态 import：lsp.js 也在运行时 import 本文件查外部格式器状态，静态引用会成环。 */
        const lsp = await import('./lsp.js')
        return await lsp.formatDocumentLsp({ ...body, language }, env)
      } catch {
        /* LSP 不可用或格式化失败：抛出原始错误，外部工具缺失的提示更直接。 */
      }
    }
    throw error
  }
}

async function formatDocumentWithFormatter(body, env) {
  const { absolute, parser, external, root } = prepare(body, env)
  /* blade 只保留高亮：整篇/选区格式化都原样返回，不能落到 PHP parser 改写模板。 */
  if (/\.blade\.php$/i.test(absolute)) return { content: body.content }
  /* 与 format.range 同口径：给了 rangeStart/rangeEnd 就一并校验，
     避免两条路由对同一份入参给出不同的接受/拒绝结论。 */
  const hasRange = body.rangeStart !== undefined || body.rangeEnd !== undefined
  if (hasRange) {
    const rangeStart = Number(body.rangeStart ?? 0)
    const rangeEnd = Number(body.rangeEnd ?? body.content.length)
    if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd)) throw badRequest('rangeStart/rangeEnd must be integers')
    if (rangeStart < 0 || rangeStart > body.content.length || rangeEnd < rangeStart || rangeEnd > body.content.length) {
      throw new ApiError('bad-range', '选区范围无效', 400)
    }
  }
  if (external !== null) {
    return { content: await runExternal(body.content, external, absolute, root), formatter: external.tool }
  }
  const config = await loadConfig(absolute)
  return { content: await runPrettier(body.content, parser, absolute, config, root, body), formatter: 'prettier' }
}

/* ── 选区格式化 ─────────────────────────────────────────────────────── */

/** 每行起始 offset（1-based 行号减一即下标）。 */
function lineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** offset → 0-based 行下标。 */
function lineIndexAt(starts, offset) {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (starts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return low
}

/**
 * 只保留「与选区相交」的差异块，其余行还原成原样。
 *
 * 为什么要自己过滤：Prettier 的 rangeStart/rangeEnd 只有 babel/typescript 真支持；
 * php、css、html、markdown、yaml 会忽略范围直接格式化整篇，把结果塞回编辑器就等于
 * 改了用户没选中的部分。所以统一走「整篇格式化 → 逐差异块判断 → 未命中的块回退原文」。
 *
 * 行级 diff 不够细：相邻几行都被改时会合成一个大块，块里只要有一行在选区内就整块替换。
 * 所以块内还要再细一次——行数相同就逐行配对；行数不同（如 CSS 一条规则展开成多行）
 * 无法对应到原始行，整段原子取舍（要么全采用格式化结果、要么全保留原文），不做字符级 diff。
 *
 * @param {string} original 原文
 * @param {string} formatted 整篇格式化结果
 * @param {number} selStartLine 选区起始行（0-based）
 * @param {number} selEndLine 选区结束行（0-based，含）
 */
/** 把 diff 块的 value 切成带换行的完整行（diffLines 一个块可能是整段多行）。 */
function splitLines(text) {
  if (text === '') return []
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function keepOnlySelectedHunks(original, formatted, selStartLine, selEndLine) {
  const hitOf = (oldStartLine, oldEndLine) => oldStartLine <= selEndLine && selStartLine <= oldEndLine
  const originalLines = splitLines(original)
  const formattedLines = splitLines(formatted)
  /* 末尾空行不参与 diff：trim+join 会把末尾空行代表的换行吃掉，diff 旧侧少一行，
     输出循环就永远写不到那一行（选区外内容被静默删除）。格式化器也常直接丢掉它们。
     先摘出来，末尾原样补回，保证选区外空行不变。 */
  const trailingBlanks = (lines) => {
    let count = 0
    for (let i = lines.length - 1; i >= 0 && lines[i].trim() === ''; i -= 1) count += 1
    return count
  }
  const originalTail = originalLines.slice(originalLines.length - trailingBlanks(originalLines))
  const bodyOriginal = originalLines.slice(0, originalLines.length - originalTail.length)
  const bodyFormatted = formattedLines.slice(0, formattedLines.length - trailingBlanks(formattedLines))

  /* 关键：拿「去掉行首缩进后」的行做 diff。
     原样 diff 时，同一段代码只是整体缩进变了也会算成一个大块，块粗到一整片，
     取舍时要么整片换掉（破坏未选中区域）要么整片保留（等于没格式化）。
     去掉缩进后 diff 只标出「真的重排过」的行，块自然细，取舍才准确。 */
  const normalizedOriginal = bodyOriginal.map((line) => line.trim()).join('\n')
  const normalizedFormatted = bodyFormatted.map((line) => line.trim()).join('\n')
  const parts = diffLines(normalizedOriginal, normalizedFormatted)

  /* 把 diff 结果整理成段列表。每段只记行数，正文在取舍时按行号从原文/结果里取，
     这样归一化只用于「对齐」，输出永远是真的代码文本。 */
  const segments = []
  let originalCursor = 0
  let formattedCursor = 0
  let index = 0
  while (index < parts.length) {
    const part = parts[index]
    if (part.added !== true && part.removed !== true) {
      const count = splitLines(String(part.value)).length
      segments.push({ changed: false, oldStart: originalCursor, oldLines: count, newStart: formattedCursor, newLines: count })
      originalCursor += count
      formattedCursor += count
      index += 1
      continue
    }
    const oldStart = originalCursor
    const newStart = formattedCursor
    let removedCount = 0
    let addedCount = 0
    while (index < parts.length && (parts[index].added === true || parts[index].removed === true)) {
      const count = splitLines(String(parts[index].value)).length
      if (parts[index].removed === true) {
        removedCount += count
        originalCursor += count
      } else {
        addedCount += count
        formattedCursor += count
      }
      index += 1
    }
    segments.push({ changed: true, oldStart, oldLines: removedCount, newStart, newLines: addedCount })
  }

  /* 按段取舍：整段采用格式化结果，或整段保留原文，绝不按字符/按行混拼。
     各段首尾相接覆盖全文，所以无论怎么取舍都不会丢字、不会重复。 */
  const out = []
  for (const segment of segments) {
    /* 行数相等 = 新旧行一一对应，可以逐行判：只选中间一行时不会波及其它行。
       行数不等（一行展开成多行）时新旧行无法对应，必须整段原子取舍。 */
    if (segment.changed === true && segment.oldLines > 0 && segment.oldLines === segment.newLines) {
      const lines = []
      for (let offset = 0; offset < segment.oldLines; offset += 1) {
        const lineNo = segment.oldStart + offset
        lines.push(hitOf(lineNo, lineNo) ? formattedLines[segment.newStart + offset] : originalLines[lineNo])
      }
      out.push(lines.join(''))
      continue
    }
    const takeFormatted = (() => {
      if (segment.changed !== true) return false
      if (segment.oldLines === 0) {
        /* 纯插入段挂在 oldStart 这个插入点上。插入点必须落在选区之内，
           否则插进去的行会把选区外的行整体推走（等于改了没选中的区域）。 */
        return segment.oldStart >= selStartLine && segment.oldStart <= selEndLine
      }
      /* 关键：只采纳「整段都在选区内」的差异块。
         用 hitOf（与选区只要有交集就整段替换）会把跨越选区边界的块整片换掉，
         连带改掉选区之外的若干行 —— 实测在真实项目上会动到选区之前的调用表达式。
         宁可放弃这种跨边界的局部重排，也不能碰用户没选中的内容。 */
      return segment.oldStart >= selStartLine && segment.oldStart + segment.oldLines - 1 <= selEndLine
    })()
    if (takeFormatted) {
      out.push(formattedLines.slice(segment.newStart, segment.newStart + segment.newLines).join(''))
      continue
    }
    /* 未命中段整段回退原文。但若其中某些行与格式化结果「逐字相同、只有缩进不同」，
       且这些行落在选区内，就用格式化后的缩进 —— 此时新旧行是一一对应的（oldLines === newLines
       且去缩进后完全相同），逐行替换不可能丢内容，只是把选区内那几行的缩进补正，
       否则会出现「选区内缩进别扭、未选中部分不变」的割裂观感。 */
    const sameShape = segment.oldLines === segment.newLines
    const lines = []
    for (let offset = 0; offset < segment.oldLines; offset += 1) {
      const lineNo = segment.oldStart + offset
      const originalLine = originalLines[lineNo] ?? ''
      const formattedLine = formattedLines[segment.newStart + offset] ?? ''
      const inside = lineNo >= selStartLine && lineNo <= selEndLine
      lines.push(sameShape && inside && originalLine.trim() === formattedLine.trim() ? formattedLine : originalLine)
    }
    out.push(lines.join(''))
  }
  return out.concat(originalTail).join('')
}

/**
 * 只格式化选区。
 *
 * body.rangeStart / rangeEnd 是相对 content 的字符 offset（客户端用 model.getOffsetAt 算）。
 * 返回的仍是整篇文本，但保证只有跨过选区的行会变 —— 客户端整篇替换即可，
 * 不需要再算一次文本差异。
 *
 * @returns {Promise<{content: string, changed: boolean}>}
 */
export async function formatRange(body, env) {
  try {
    return await formatRangeWithFormatter(body, env)
  } catch (error) {
    const language = lspFallbackLanguage(body, error)
    if (language !== '') {
      try {
        const lsp = await import('./lsp.js')
        return await lsp.formatRangeLsp({ ...body, language }, env)
      } catch {
        /* LSP 不可用或格式化失败：抛出原始错误。 */
      }
    }
    throw error
  }
}

async function formatRangeWithFormatter(body, env) {
  const { absolute, parser, external, root } = prepare(body, env)
  const original = body.content
  if (/\.blade\.php$/i.test(absolute)) return { content: original, changed: false }
  const rangeStart = Number(body.rangeStart)
  const rangeEnd = Number(body.rangeEnd)
  if (!Number.isInteger(rangeStart) || !Number.isInteger(rangeEnd)) throw badRequest('rangeStart/rangeEnd must be integers')
  if (rangeStart < 0 || rangeEnd > original.length || rangeStart >= rangeEnd) {
    throw new ApiError('bad-range', '选区范围无效', 400)
  }
  let formatted
  if (external !== null) {
    formatted = await runExternal(original, external, absolute, root)
  } else {
    const config = await loadConfig(absolute)
    formatted = await runPrettier(original, parser, absolute, config, root, body)
  }
  if (formatted === original) return { content: original, changed: false }
  const starts = lineStarts(original)
  const selStartLine = lineIndexAt(starts, rangeStart)
  /* rangeEnd 是开区间：选区正好停在下一行行首时，不该把那一行算进来 */
  const selEndLine = lineIndexAt(starts, Math.max(rangeStart, rangeEnd - 1))
  const content = keepOnlySelectedHunks(original, formatted, selStartLine, selEndLine)
  return { content, changed: content !== original }
}
