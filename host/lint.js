/**
 * JS/TS 诊断（语法错误 + 未定义变量等语义错误）：Host 侧用 TypeScript 编译器
 * 直接分析当前编辑内容，返回 Monaco marker 需要的行列信息。
 *
 * 不用 Monaco 的 TS worker：桌面壳页面是 dsh-app:// 自定义协议，worker 里
 * importScripts 自定义协议资源会失败，导致语法/语义诊断时有时无；Host 侧
 * 编译结果稳定，且可以随插件依赖（typescript）一起分发。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { inside } from './paths.js'

import { ESLint } from 'eslint'
import ts from 'typescript'

import { ApiError, missingArgument } from './context.js'
import { killProcessTree, resolveExecutable, spawnExternal, spawnSyncExternal } from './process-utils.js'
import { IDE_EXTENSION_LANGUAGE } from '../shared/languages.js'

const IGNORED_CODES = new Set([
  2307, // Cannot find module（项目的模块解析/依赖不一定完整，避免盖住真正的错误）
  2792,
  7016,
  2688,
  1479,
  2580, // Cannot find name 'require' 等（由 globals shim 兜底，仍兜不住时静默）
])

/** 只保留用户真正需要的语义诊断：未定义变量（2304/2552）等；
 *  属性类型不匹配（2339 等）在动态 JS/JSON 配置项目里误报太多，直接不展示。 */
const SEMANTIC_CODES = new Set([2304, 2552, 2448, 2454])

const GLOBALS_FILE = resolve('/', '__ide_code_globals__.d.ts')
const GLOBALS_TEXT = [
  'declare var process: any;',
  'declare var require: any;',
  'declare var module: any;',
  'declare var exports: any;',
  'declare var __dirname: string;',
  'declare var __filename: string;',
  'declare var Buffer: any;',
  'declare var global: any;',
  'declare function setTimeout(handler: any, timeout?: any, ...args: any[]): any;',
  'declare function clearTimeout(handle?: any): void;',
  'declare function setInterval(handler: any, timeout?: any, ...args: any[]): any;',
  'declare function clearInterval(handle?: any): void;',
  'declare function setImmediate(handler: any, ...args: any[]): any;',
  'declare function clearImmediate(handle?: any): void;',
  '',
].join('\n')

function canonical(file) {
  return resolve(file)
}

function severityOf(category) {
  if (category === ts.DiagnosticCategory.Error) return 1
  if (category === ts.DiagnosticCategory.Warning) return 0
  return 2
}

const TSC_CACHE_LIMIT = 50
const tscDiagnosticsCache = new Map()

function depsFresh(deps) {
  for (const dep of deps) {
    let info
    try {
      info = statSync(dep.path)
    } catch {
      return false
    }
    if (info.mtimeMs !== dep.mtimeMs) return false
  }
  return true
}

function rememberTscDiagnostics(key, diagnostics, deps) {
  if (tscDiagnosticsCache.size >= TSC_CACHE_LIMIT) {
    const oldest = tscDiagnosticsCache.keys().next()
    if (oldest.done !== true) tscDiagnosticsCache.delete(oldest.value)
  }
  tscDiagnosticsCache.set(key, { diagnostics, deps })
}

async function diagnoseWithTsc(body, env, content) {
  if (typeof body.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  /* 项目内指向外部的软链不能借 lint 读取越界文件。 */
  const realRoot = await realpath(root).catch(() => root)
  const realAbsolute = await realpath(absolute).catch(() => undefined)
  if (realAbsolute !== undefined && !inside(realRoot, realAbsolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
  if (!['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'].includes(extension)) return { diagnostics: [] }
  /* 每次 createProgram 要几十毫秒；敲字时根文件在变、被 import 的兄弟文件基本不变，
     所以按「入口内容 + 依赖 mtime」缓存，命中就跳过建 Program 和 import 解析。
     ponytail: 只盯已解析出文件的 mtime；「import 指向的文件刚被创建」这类变化不触发失效，
     那类诊断（2307）本来就在 IGNORED_CODES 里。 */
  const cacheKey = `${root}\u0000${canonical(absolute)}\u0000${createHash('sha1').update(content).digest('hex')}`
  const cached = tscDiagnosticsCache.get(cacheKey)
  if (cached !== undefined && depsFresh(cached.deps)) return { diagnostics: cached.diagnostics }
  const virtual = new Map([
    [canonical(absolute), content],
    [GLOBALS_FILE, GLOBALS_TEXT],
  ])
  const options = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    jsx: ts.JsxEmit.Preserve,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    strict: false,
    noImplicitAny: false,
    noUnusedLocals: false,
    noUnusedParameters: false,
    types: [],
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    allowNonTsExtensions: true,
    baseUrl: root,
  }
  const nodeHost = ts.createCompilerHost(options)
  const host = {
    ...nodeHost,
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      const file = canonical(fileName)
      if (virtual.has(file)) return ts.createSourceFile(file, virtual.get(file), languageVersion ?? ts.ScriptTarget.Latest, true)
      return nodeHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
    },
    readFile(fileName) {
      const file = canonical(fileName)
      if (virtual.has(file)) return virtual.get(file)
      return nodeHost.readFile(fileName)
    },
    fileExists(fileName) {
      const file = canonical(fileName)
      if (virtual.has(file)) return true
      return nodeHost.fileExists(fileName)
    },
    getCurrentDirectory: () => root,
    getCanonicalFileName: (fileName) => ts.sys.useCaseSensitiveFileNames ? canonical(fileName) : canonical(fileName).toLowerCase(),
  }

  /* 解析本地 import，拼成一个小 Program；这样跨文件定义/未定义变量判断更准。 */
  const rootNames = [absolute, GLOBALS_FILE]
  const seen = new Set([canonical(absolute), GLOBALS_FILE])
  const queue = [canonical(absolute)]
  while (queue.length > 0 && seen.size <= 40) {
    const file = queue.shift()
    const text = virtual.get(file) ?? ts.sys.readFile(file)
    if (typeof text !== 'string') continue
    let pre = null
    try {
      pre = ts.preProcessFile(text, true, true)
    } catch {
      continue
    }
    const references = [...(pre.importedFiles ?? []), ...(pre.referencedFiles ?? [])]
    for (const reference of references) {
      try {
        const resolution = ts.resolveModuleName(reference.fileName, file, options, {
          fileExists: host.fileExists,
          readFile: host.readFile,
        })
        const resolved = resolution.resolvedModule?.resolvedFileName
        if (typeof resolved !== 'string' || resolved === '') continue
        if (!inside(root, resolved)) continue
        /* 项目内指向外部的软链要按真实路径再挡一次：词法 inside 放行、TS 会继续往里解析，
         外部文件的类型声明能影响当前文件诊断（同源缺陷在 ts-definition 已修）。 */
        let realResolved = resolved
        try {
          realResolved = realpathSync(resolved)
        } catch {
          /* 解析结果不可读时退回词法判定，不让一条坏 import 中断其它诊断 */
        }
        if (!inside(realRoot, realResolved)) continue
        const key = canonical(resolved)
        if (seen.has(key)) continue
        seen.add(key)
        rootNames.push(key)
        queue.push(key)
      } catch {
        /* 单个 import 解析失败不影响其它诊断 */
      }
    }
  }

  const program = ts.createProgram(rootNames, options, host)
  const sourceFile = program.getSourceFile(canonical(absolute))
  const deps = []
  for (const file of seen) {
    if (virtual.has(file)) continue
    const info = statSync(file, { throwIfNoEntry: false })
    if (info !== null && info !== undefined) deps.push({ path: file, mtimeMs: info.mtimeMs })
  }
  if (sourceFile === undefined || sourceFile === null) {
    rememberTscDiagnostics(cacheKey, [], deps)
    return { diagnostics: [] }
  }
  /* 语法错误全保留；语义只保留「未定义变量」这类，避免动态 JS 项目的类型误报 */
  const syntactic = program.getSyntacticDiagnostics(sourceFile)
  const semantic = program.getSemanticDiagnostics(sourceFile).filter((diagnostic) => SEMANTIC_CODES.has(Number(diagnostic.code)))
  const collected = [...syntactic, ...semantic]
  const diagnostics = []
  const seenDiagnostics = new Set()
  for (const diagnostic of collected) {
    const code = Number(diagnostic.code)
    if (IGNORED_CODES.has(code)) continue
    const start = typeof diagnostic.start === 'number' ? diagnostic.start : 0
    const length = typeof diagnostic.length === 'number' ? diagnostic.length : 0
    const startPosition = ts.getLineAndCharacterOfPosition(sourceFile, start)
    const endPosition = ts.getLineAndCharacterOfPosition(sourceFile, start + length)
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
    const key = `${code}:${start}:${message}`
    if (seenDiagnostics.has(key)) continue
    seenDiagnostics.add(key)
    diagnostics.push({
      severity: severityOf(diagnostic.category),
      message,
      code,
      line: startPosition.line + 1,
      column: startPosition.character + 1,
      endLine: endPosition.line + 1,
      endColumn: endPosition.character + 1,
    })
    if (diagnostics.length >= 200) break
  }
  rememberTscDiagnostics(cacheKey, diagnostics, deps)
  return { diagnostics }
}

/* 9.x 的官方加载器也认 TS 形态的扁平配置（加载靠可选依赖 jiti）；漏掉它们会误把项目配置当「无配置」，
   自动修复就会按内置回退规则改写用户的代码。 */
const FLAT_CONFIG_FILES = ['eslint.config.js', 'eslint.config.cjs', 'eslint.config.mjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts']
const LEGACY_CONFIG_FILES = ['.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml']
const CONFIG_DEPENDENCY_EXTENSIONS = ['.js', '.mjs', '.cjs', '.json', '.ts', '.mts', '.cts']
const eslintCache = new Map()
/* 每份实例常驻 ESLint 配置图与插件；长会话反复开不同项目时只增不减。与 tsc 缓存同口径封顶。 */
const ESLINT_INSTANCE_LIMIT = 20

function rememberEslintInstance(cache, root, value) {
  if (cache.size >= ESLINT_INSTANCE_LIMIT && !cache.has(root)) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(root, value)
}

function configSpecifiers(text) {
  const specifiers = []
  for (const pattern of [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of text.matchAll(pattern)) specifiers.push(match[1])
  }
  return specifiers
}

function resolveConfigDependency(fromFile, specifier) {
  /* 配置里的 import/require 用 / 或 Windows 的 \ 都按本机路径解析 */
  const normalized = specifier.replace(/\\/g, '/')
  if (!normalized.startsWith('.') && !isAbsolute(normalized)) return null
  const base = resolve(dirname(fromFile), normalized)
  const candidates = [base]
  for (const ext of CONFIG_DEPENDENCY_EXTENSIONS) candidates.push(base + ext)
  for (const ext of CONFIG_DEPENDENCY_EXTENSIONS) candidates.push(join(base, `index${ext}`))
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      /* 继续尝试下一个候选；全部缺失时返回 base，由签名层记录 missing */
    }
  }
  return base
}

function legacyExtendsSpecifiers(text) {
  const specifiers = []
  const hasExtends = /(?:^|[\s,{])["']?extends["']?\s*:/m.test(text)
  const pattern = /(?:^|[\s,{])["']?extends["']?\s*:\s*(?:\[([^\]]*)\]|(["'])([^"'\r\n]+)\2)/g
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined) {
      for (const item of match[1].matchAll(/(["'])([^"'\r\n]+)\1/g)) specifiers.push(item[2])
    } else if (match[3] !== undefined) {
      specifiers.push(match[3])
    }
  }
  /* 看不懂 extends 写法时不能继续复用实例：宁愿少缓存，也不能把旧规则当成当前规则。 */
  return hasExtends && specifiers.length === 0 ? null : specifiers
}

/* from：被 lint 文件所在目录。ESLint 按「文件所在目录」向上级联配置，
   只看 root 会漏掉 root/src/.eslintrc 这类子目录配置，改完仍返回旧诊断/旧 --fix 规则。 */
function configSignature(root, from = root) {
  const parts = []
  const seen = new Set()
  const queue = []
  /* .eslintignore 也参与 ESLint 实例构造：改它必须重建实例和结果缓存，否则诊断停留在旧规则。
     ESLint 不只是读 root 内的配置：v8 沿文件所在目录一路向上级联到 homedir，v9 从 cwd 向上发现
     扁平配置。monorepo 里把工作区设成 packages/app 时，父级改规则不会改变 root 内的签名，
     诊断与自动修复就会一直用旧规则。这里把祖先目录（到 homedir 为止）的配置也计入签名。 */
  const home = homedir()
  let level = typeof from === 'string' && from !== '' ? from : root
  for (;;) {
    for (const name of [...FLAT_CONFIG_FILES, ...LEGACY_CONFIG_FILES, '.eslintignore', 'package.json']) {
      const file = resolve(level, name)
      if (existsSync(file)) queue.push(file)
    }
    if (level === home || level === dirname(level)) break
    level = dirname(level)
  }
  /* ESLint 8 只对 home 之外的 cwd 加载 ~/.eslintrc.*；项目在 home 之外时祖先链不会经过 home，
     必须补进签名，否则个人配置变更不触发实例和结果缓存失效。 */
  if (!inside(home, root)) {
    for (const name of [...FLAT_CONFIG_FILES, ...LEGACY_CONFIG_FILES, '.eslintignore', 'package.json']) {
      const file = resolve(home, name)
      if (existsSync(file)) queue.push(file)
    }
  }
  while (queue.length > 0) {
    const file = queue.shift()
    if (seen.has(file)) continue
    seen.add(file)
    let info
    let content
    try {
      info = statSync(file)
      if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' })
      content = readFileSync(file)
    } catch (error) {
      /* missing/不可读也要进签名：文件随后出现或恢复时签名必须变化，且不能吞掉真实配置错误 */
      parts.push(`${file}:unreadable:${error?.code ?? 'error'}`)
      continue
    }
    parts.push(`${file}:${info.mtimeMs}:${content.length}:${createHash('sha1').update(content).digest('hex')}`)
    const text = content.toString('utf8')
    const specifiers = []
    if (/\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(file)) specifiers.push(...configSpecifiers(text))
    /* 只有 legacy 配置（及 package.json 的 eslintConfig）才可能出现 extends；
       对 .eslintignore / package.json scripts / 普通依赖误判会让整个签名退化成 null、缓存永久失效。 */
    const baseName = basename(file)
    let legacy = []
    if (LEGACY_CONFIG_FILES.includes(baseName)) legacy = legacyExtendsSpecifiers(text)
    else if (baseName === 'package.json') {
      try {
        const pkg = JSON.parse(text)
        if (pkg !== null && typeof pkg === 'object' && pkg.eslintConfig !== undefined) legacy = legacyExtendsSpecifiers(JSON.stringify(pkg.eslintConfig))
      } catch {
        return null
      }
    }
    if (legacy === null) return null
    specifiers.push(...legacy)
    for (const specifier of specifiers) {
      const dependency = resolveConfigDependency(file, specifier)
      if (dependency !== null) queue.push(dependency)
    }
  }
  return parts.join('|')
}

function hasLegacyRegexConfig(from, root = from) {
  const home = homedir()
  let level = from
  for (;;) {
    /* ESLint 8 在 cwd 位于 home 之下时不加载 homedir 个人配置；把它算作 legacy 会抑制 fallback 使规则全失效 */
    if (level === home && root !== home) break
    for (const name of LEGACY_CONFIG_FILES) {
      if (existsSync(join(level, name))) return true
    }
    try {
      const pkg = JSON.parse(readFileSync(join(level, 'package.json'), 'utf8'))
      if (pkg !== null && typeof pkg === 'object' && pkg.eslintConfig !== undefined) return true
    } catch {
      /* 无 package.json 或内容损坏：继续向上找 */
    }
    if (level === home || level === dirname(level)) break
    level = dirname(level)
  }
  /* 项目位于 home 之外时 ESLint 8 会读 ~/.eslintrc.* / package.json#eslintConfig 作为个人配置；
     不认成 legacy 就会用 fallback overrideConfig 盖掉它，误报 no-undef 或改写一个不存在的风格。 */
  if (!inside(home, root)) {
    for (const name of LEGACY_CONFIG_FILES) {
      if (existsSync(join(home, name))) return true
    }
    try {
      const pkg = JSON.parse(readFileSync(join(home, 'package.json'), 'utf8'))
      if (pkg !== null && typeof pkg === 'object' && pkg.eslintConfig !== undefined) return true
    } catch {
      /* 无个人配置或损坏：继续用 fallback */
    }
  }
  return false
}

/* 无项目配置时 ESLint 默认不开任何规则，`--fix` 就永远修不出东西。
   修复路径额外打开几条纯机械规则（引号/分号/var→let、const），只在 fix 实例上生效，
   不影响 diagnose 的诊断口径。 */
function fixableFallbackConfig() {
  const base = fallbackEslintConfig()
  return {
    ...base,
    rules: {
      ...base.rules,
      'no-var': 'error',
      'prefer-const': 'error',
      quotes: ['error', 'single', { avoidEscape: true }],
      semi: ['error', 'always'],
    },
  }
}

function fallbackEslintConfig() {
  return {
    env: { browser: true, node: true, es2022: true },
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': 'off',
    },
  }
}

/**
 * v9 从 cwd 向上发现扁平配置，实例选择必须与 configSignature 的祖先范围一致（到 homedir）。
 * 只看 root 会让 monorepo 子包落到内置 ESLint 8 回退规则——诊断报假 no-undef，自动修复按
 * fallback 风格静默改写用户代码。
 */
function findFlatConfig(root) {
  const home = homedir()
  let level = root
  for (;;) {
    const hit = FLAT_CONFIG_FILES.map((name) => resolve(level, name)).find((file) => existsSync(file))
    if (hit !== undefined) return hit
    if (level === home || level === dirname(level)) break
    level = dirname(level)
  }
  return undefined
}

/**
 * 项目本地 flat config 只有 eslint v9+ 才真正读取 eslint.config.*。
 * 本地 v8 / 缺失 / 加载失败都返回 null，交给内置 ESLint 8 回退。
 */
function projectFlatEslint(root, flatConfig, configDir, extraOptions) {
  if (flatConfig === undefined) return null
  /* 非提升工作区（如 pnpm）eslint 装在子包而不是根：先按 flat config 所在目录解析，
     找不到 v9 再回落根；早期 v8 不能中断候选，否则子包的 v9 永远没机会生效。 */
  for (const dir of [configDir, root]) {
    try {
      const candidate = createRequire(join(dir, 'package.json'))
      const version = candidate('eslint/package.json')?.version
      const major = Number.parseInt(String(version), 10)
      const ProjectESLint = candidate('eslint')?.ESLint
      if (typeof ProjectESLint !== 'function') continue
      /* 真实 v8 暴露 configType === 'eslintrc'；版本号兜底覆盖没有该字段的 v8。 */
      if (ProjectESLint.configType === 'eslintrc') continue
      if (Number.isFinite(major) && major > 0 && major < 9) continue
      /* v9 扁平配置从 cwd 向上发现；cwd 必须是实际配置文件所在目录，monorepo 子包配置才会生效。 */
      return new ProjectESLint({ cwd: configDir, errorOnUnmatchedPattern: false, ...extraOptions })
    } catch {
      /* 换下一个候选目录 */
    }
  }
  return null
}

/** 优先用项目自己的 eslint（支持 eslint.config.js / 自定义规则），否则用插件内置 ESLint。 */
async function getEslint(root, signature = configSignature(root), from = root) {
  const flatConfig = findFlatConfig(from)
  const configDir = flatConfig === undefined ? root : dirname(flatConfig)
  const cacheKey = `${root}\0${configDir}`
  if (signature === null) eslintCache.delete(cacheKey)
  const cached = signature === null ? undefined : eslintCache.get(cacheKey)
  if (cached !== undefined && cached.signature === signature) return cached.instance
  let instance = projectFlatEslint(root, flatConfig, configDir, {})
  if (instance === null) {
    try {
      /* 内置 ESLint 8 不认 flat config；项目只有 eslint.config.* 时必须用 fallback 规则，
         否则等同于“无配置”，no-undef 与 fix 全部失效。 */
      const legacy = hasLegacyRegexConfig(from, root)
      instance = new ESLint({
        cwd: root,
        useEslintrc: true,
        errorOnUnmatchedPattern: false,
        resolvePluginsRelativeTo: root,
        ...(legacy ? {} : { overrideConfig: fallbackEslintConfig() }),
      })
    } catch {
      instance = null
    }
  }
  if (signature !== null) rememberEslintInstance(eslintCache, cacheKey, { signature, instance })
  return instance
}

/**
 * 内容哈希 → ESLint 诊断。
 *
 * 编辑器每次改动都会重新诊断，而 ESLint 跑一遍 85KB 的 JS 冷启 393ms、之后每次改动
 * 仍要 81–98ms —— 其中大部分是用户在补全/诊断之间反复停在**同一份内容**上的重复劳动
 * （光标移动、切标签页、撤销再重做都会触发）。按「配置文件签名 + 文件路径 + 内容哈希」
 * 缓存，同一份内容第二次开始就是 0 成本。
 *
 * 不能用「文件路径」当键：那会把上一次的内容结果当成当前内容的结果，改一行就漏报。
 */
const eslintResultCache = new Map()
const ESLINT_CACHE_LIMIT = 200

function rememberEslint(key, diagnostics) {
  if (eslintResultCache.size >= ESLINT_CACHE_LIMIT) {
    const oldest = eslintResultCache.keys().next()
    if (oldest.done !== true) eslintResultCache.delete(oldest.value)
  }
  eslintResultCache.set(key, diagnostics)
  return diagnostics
}

async function eslintDiagnostics(root, absolute, content) {
  const from = dirname(absolute)
  const signature = configSignature(root, from)
  const eslint = await getEslint(root, signature, from)
  if (eslint === null || eslint === undefined) return null
  const cacheKey = signature === null ? null : `${signature}\u0000${absolute}\u0000${createHash('sha1').update(content).digest('hex')}`
  const cached = cacheKey === null ? undefined : eslintResultCache.get(cacheKey)
  if (cached !== undefined) return cached
  let results = []
  try {
    results = await eslint.lintText(content, { filePath: absolute, warnIgnored: false })
  } catch {
    return null
  }
  const result = Array.isArray(results) ? results[0] : null
  if (result === null || result === undefined) return []
  const diagnostics = []
  const seen = new Set()
  for (const message of Array.isArray(result.messages) ? result.messages : []) {
    if (message === null || typeof message !== 'object') continue
    if (Number(message.severity) < 1) continue
    const ruleId = typeof message.ruleId === 'string' && message.ruleId !== '' ? message.ruleId : (message.fatal === true ? 'parsing-error' : 'eslint')
    const line = Math.max(1, Math.trunc(Number(message.line) || 1))
    const column = Math.max(1, Math.trunc(Number(message.column) || 1))
    const endLine = Math.max(line, Math.trunc(Number(message.endLine) || line))
    const endColumn = Math.max(column + 1, Math.trunc(Number(message.endColumn) || (column + 1)))
    const text = String(message.message ?? '')
    const key = `${ruleId}:${line}:${column}:${text}`
    if (seen.has(key)) continue
    seen.add(key)
    diagnostics.push({
      severity: Number(message.severity) === 2 ? 1 : 0,
      message: text,
      code: ruleId,
      line,
      column,
      endLine,
      endColumn,
    })
    if (diagnostics.length >= 200) break
  }
  return cacheKey === null ? diagnostics : rememberEslint(cacheKey, diagnostics)
}

/* ───────────────────────── PHP 语法检查 ───────────────────────── */

/** 本机通常没有 php（macOS 自带已移除），改用容器里的 php -l。
 *  镜像是 tag 固定的 php:8.1-cli，可用 IDE_PHP_IMAGE 覆盖。 */
/* 与语言识别、格式化共用同一张扩展名表，避免 php4/php5 这类别名漏检 */
const PHP_EXTENSIONS = Object.keys(IDE_EXTENSION_LANGUAGE).filter((ext) => IDE_EXTENSION_LANGUAGE[ext] === 'php')
const PHP_IMAGE = process.env.IDE_PHP_IMAGE ?? 'php:8.1-cli'
/* macOS GUI 进程 PATH 常缺 /usr/local/bin、/opt/homebrew/bin（Docker Desktop CLI 装这里），
   裸 spawn('docker') 会 ENOENT → PHP 诊断静默降级；按真实文件系统解析，运行时再查以配合冷却重试。 */
function dockerBin() {
  return resolveExecutable('docker') || 'docker'
}
/** 内容哈希 → 诊断：回退/重复内容零成本，编辑器每次重新诊断都命中缓存。 */
const phpCache = new Map()
const PHP_CACHE_LIMIT = 200
/** 同一文件并发只跑一次容器，避免快速输入把容器叠起来。 */
const phpInFlight = new Map()
/**
 * Docker 不可用时静默降级（不弹错、不误报），但**不能永久粘住**：
 * docker 先没起来、用户后启动 Docker（或先关机再开机）之后，PHP 语法诊断要能自己回来。
 * 所以记一个「上次确认不可用的时间」，超过冷却期就重新试一次。
 */
let dockerUnavailableAt = 0
let dockerConfirmedAvailable = false
const DOCKER_RETRY_MS = 30_000

function dockerUnavailable() {
  return dockerUnavailableAt !== 0 && Date.now() - dockerUnavailableAt < DOCKER_RETRY_MS
}

function markDockerUnavailable() {
  dockerUnavailableAt = Date.now()
  dockerConfirmedAvailable = false
}

/**
 * 供 `lsp.status` 自查用（用户能判断「诊断没出来是不是因为 Docker 没跑」）。
 * `checkedAt` 是「上一次实际跑过 php -l 的时间」——原来报的是「上次判定不可用的时间」，
 * 恒为 0，看起来像「从没检查过」，用户无法据此判断诊断到底有没有在工作。
 */
let dockerCheckedAt = 0

export function dockerState() {
  return {
    available: dockerConfirmedAvailable,
    image: PHP_IMAGE,
    checkedAt: dockerCheckedAt,
    lastFailureAt: dockerUnavailableAt,
  }
}

function rememberPhpDiagnostics(key, diagnostics) {
  /* 满了淘汰最旧一条，不要全清：全清会让「刚好写满」那一刻掉到零命中，
     而用户往往在连续保存同一批文件，写满时的命中率最高。 */
  if (phpCache.size >= PHP_CACHE_LIMIT) {
    const oldest = phpCache.keys().next()
    if (oldest.done !== true) phpCache.delete(oldest.value)
  }
  phpCache.set(key, diagnostics)
}

/**
 * php -l 输出解析。
 * 实测（php:8.1-cli，从 stdin 读）：
 *   正确 → stdout `No syntax errors detected in Standard input code`，exit 0
 *   错误 → stdout `Parse error: syntax error, unexpected token "}", expecting ";" in Standard input code on line 5`
 *                  `Errors parsing Standard input code`，exit 255
 * 注意：错误信息走 **stdout**，stderr 为空；退出码是 255。
 */
function parsePhpLint(text) {
  const lineMatch = /on line (\d+)/.exec(text)
  if (lineMatch === null) return []
  const raw = /(Parse error|Fatal error|syntax error)[^\n]*/.exec(text)?.[0] ?? 'PHP 语法错误'
  /* 去掉 "in Standard input code on line N" 尾巴，只留人话部分 */
  const message = raw.replace(/\s+in Standard input code on line \d+$/, '').trim()
  const line = Number(lineMatch[1])
  return [{ severity: 1, message, code: 'php-parse', line, column: 1, endLine: line, endColumn: 1 }]
}

/* ── 常驻 lint 容器 ────────────────────────────────────────────────────────
 * 每次保存都 `docker run --rm` 要付容器创建开销：实测 `php:7.4-cli` 单次 0.25–0.28s，
 * 换成启动一次、之后 `docker exec` 只要 0.16–0.17s（省约 37%，冷启动那次更明显：
 * 首次 0.84s → 0.22s）。保存流水线里 php -l 本来占 60%–90% 的时间，这笔省得很值。
 *
 * 容器 `--rm` + 常驻 sleep，进程退出时删掉；`--network none` 与内存上限照旧，
 * 不因为常驻就放松隔离。容器名按 Host 实例唯一，只在模块初始化生成一次；
 * 启动、重建、停止都只操作本实例容器，不再按共享 label 清理其他实例的容器。
 */
/* 只按 Host PID 命名：开发期热重载 lint.js 时新旧模块实例复用同一容器，避免遗留空闲容器 */
const PHP_CONTAINER = process.env.IDE_PHP_CONTAINER ?? `ide-php-lint-${process.pid}`
const PHP_CONTAINER_LABEL = 'ide=php-lint'
let phpContainerState = 'unknown' // unknown | starting | ready
let phpContainerStartedAt = 0
let sweptOrphans = false
let phpContainerPromise = null

/**
 * 清掉已退出 Host 留下的孤儿 lint 容器：只回收带本工具 label、且记录的所有者 PID 已不存在的容器，
 * 不碰并行运行的另一个 Host 实例（它的 PID 仍存活）。看不清归属的容器保持不动。
 * 全部改用异步子进程：这些 docker 调用最长可达 20s，同步版会冻住 Host 事件循环，
 * 第一次 PHP 诊断时整个 IDE（RPC/终端流）一起卡住。
 */
async function sweepOrphanContainers() {
  try {
    const listed = await runDocker(['ps', '-aq', '--filter', `label=${PHP_CONTAINER_LABEL}`], 5000)
    const ids = String(listed ?? '').trim().split(/\s+/).filter((id) => id !== '')
    for (const id of ids) {
      const owner = await runDocker(['inspect', '-f', '{{.Config.Labels.ide_host_pid}}', id], 3000)
      const pid = Number(String(owner ?? '').trim())
      if (!Number.isInteger(pid) || pid <= 0) continue
      let alive = true
      try {
        process.kill(pid, 0)
      } catch (error) {
        alive = error?.code === 'EPERM'
      }
      if (alive) continue
      await runDocker(['rm', '-f', id], 10_000)
    }
  } catch {
    /* Docker 不可用或权限不足：不阻塞本次 lint */
  }
}

/**
 * 异步 docker 调用：走 spawnExternal 保留 Windows .cmd 包装，失败/超时一律返回空串，
 * 由调用方按「不可用」处理。
 */
async function runDocker(args, timeout) {
  return await new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const child = spawnExternal(dockerBin(), args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      const chunks = []
      const timer = setTimeout(() => {
        /* Windows .cmd 垫片要连子树一起杀，否则 docker.exe 残留并和后续容器名冲突 */
        killProcessTree(child)
        /* SIGKILL 对 D 状态进程 / Windows .cmd 包装可能不生效，close 永远不来：
            直接按超时结算，不让 ensurePhpContainer 的 await 永久挂住整个 PHP 诊断 */
        finish('')
      }, timeout)
      child.stdout?.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      child.on('error', () => { clearTimeout(timer); finish('') })
      child.on('close', (code) => {
        clearTimeout(timer)
        finish(code === 0 ? Buffer.concat(chunks).toString('utf8') : '')
      })
    } catch {
      finish('')
    }
  })
}

async function containerRunning() {
  const out = await runDocker(['inspect', '-f', '{{.State.Running}}', PHP_CONTAINER], 3000)
  return out !== undefined && String(out).trim() === 'true'
}

/** 起常驻容器（已在跑就复用）。异步起 + 短暂等就绪，避免第一次保存时 exec 打空。 */
async function ensurePhpContainer() {
  /* 并发冷启动单飞：否则两次 sweep/run 竞态会让后一次 rm -f 掉前一次刚起的容器 */
  if (phpContainerPromise !== null) return phpContainerPromise
  phpContainerPromise = ensurePhpContainerOnce()
  try { return await phpContainerPromise } finally { phpContainerPromise = null }
}

async function ensurePhpContainerOnce() {
  if (phpContainerState === 'ready') return true
  if (sweptOrphans !== true) {
    sweptOrphans = true
    await sweepOrphanContainers()
  }
  if (phpContainerState === 'starting' && Date.now() - phpContainerStartedAt < 10_000) return false
  if (await containerRunning()) {
    phpContainerState = 'ready'
    return true
  }
  phpContainerState = 'starting'
  phpContainerStartedAt = Date.now()
  const start = () => runDocker([
    'run', '-d', '--rm', '--name', PHP_CONTAINER, '--label', PHP_CONTAINER_LABEL, '--label', `ide_host_pid=${process.pid}`,
    '--network', 'none', '--memory', '256m',
    '--entrypoint', 'sh', PHP_IMAGE, '-c', 'while true; do sleep 3600; done',
  ], 20_000)
  let started = await start()
  /* runDocker 失败一律 resolve('')，不会返回 undefined：判空串才能识别启动失败。 */
  if (started === undefined || started === '') {
    /* 同名残留只可能是本实例上一次异常启动留下的：只清自己的名字，再重建一次。 */
    await runDocker(['rm', '-f', PHP_CONTAINER], 5000)
    started = await start()
  }
  if (started === undefined || started === '') {
    phpContainerState = 'unknown'
    return false
  }
  /* 实测 `docker run -d` 返回后立刻 `docker exec` 就能成功（4/4，run -d 本身已等容器起来近 100ms），
     不必再小睡 + `docker inspect` 复核，那两步要多花 100ms 左右，正好吃掉省下来的钱。
     真打空了（容器被手动删掉、Docker 重启等）由 runPhpLint 的 close 分支复位重试。 */
  phpContainerState = 'ready'
  return true
}

/** Host 退出时收掉本实例的常驻容器（`--rm` 只管容器自己退出，不管 Host 进程）。 */
export function stopPhpContainer() {
  phpContainerState = 'unknown'
  try {
    spawnSyncExternal(dockerBin(), ['rm', '-f', PHP_CONTAINER], { timeout: 5000 })
  } catch {
    /* ignore */
  }
}

/* Host 进程退出时把常驻容器一起收掉：`--rm` 只在容器自己退出时生效，
   不会因为父进程没了而自动清理（实测会留下一个 sleep 进程常驻）。
   热重载会重新执行本模块，故用全局哨兵只挂一个监听、但始终指向最新一次加载的 stop： */
const exitHook = (globalThis[Symbol.for('dsh-ide-code.php-container-exit-hook')] ??= { registered: false, stop: () => {} })
exitHook.stop = stopPhpContainer
if (!exitHook.registered) {
  exitHook.registered = true
  process.once('exit', () => exitHook.stop())
}

async function runPhpLint(content) {
  if (dockerUnavailable()) return { diagnostics: [], complete: false }
  /* 容器准备最长几十秒：必须在进入同步请求路径前 await，否则会冻住整个 Host 事件循环。 */
  const persistent = (await ensurePhpContainer()) === true
  return new Promise((resolvePromise) => {
    let child
    const args = persistent
      ? ['exec', '-i', PHP_CONTAINER, 'php', '-l']
      /* 常驻容器起不来（镜像没拉、docker 刚重启）时回落到一次性容器，行为与以前一致 */
      : ['run', '--rm', '-i', '--network', 'none', '--memory', '256m', PHP_IMAGE, 'php', '-l']
    try {
      dockerCheckedAt = Date.now()
      child = spawnExternal(dockerBin(), args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch {
      markDockerUnavailable()
      if (persistent) phpContainerState = 'unknown'
      resolvePromise({ diagnostics: [], complete: false })
      return
    }
    let output = ''
    let settled = false
    const finish = (diagnostics, complete) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (persistent) phpContainerState = complete ? 'ready' : 'unknown'
      resolvePromise({ diagnostics, complete })
    }
    /* 冷启动约 0.18s（镜像已在本地）；10s 是 Docker 守护进程异常时的兜底，超时按「无诊断」处理，
       不能因为环境问题把用户的文件标红，也不能把这种结果写进缓存。 */
    const timer = setTimeout(() => {
      dockerConfirmedAvailable = false
      try {
        killProcessTree(child)
      } catch {
        /* ignore */
      }
      finish([], false)
    }, 10_000)
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('error', (error) => {
      if (error.code === 'ENOENT') markDockerUnavailable()
      else dockerConfirmedAvailable = false
      finish([], false)
    })
    child.on('close', (code) => {
      if (code === 0) {
        /* php -l 真正成功才算确认可用，同时清掉冷却标记 */
        dockerConfirmedAvailable = true
        dockerUnavailableAt = 0
        finish([], true)
        return
      }
      /* docker 起不来时是 125（无法运行容器）、126/127（找不到镜像/命令），不是 PHP 语法错 */
      const unavailable = code === 125 || code === 126 || code === 127
      const diagnostics = code === null || unavailable ? [] : parsePhpLint(output)
      if (diagnostics.length > 0) {
        /* 语法错误说明 php -l 真正跑到了（否则解析不出 PHP 错误），是一次成功的探测：
           保留可用标志，否则 lsp.status 会对着已产出的诊断误报「Docker 不可用」。 */
        dockerConfirmedAvailable = true
        dockerUnavailableAt = 0
        finish(diagnostics, true)
        return
      }
      if (unavailable) markDockerUnavailable()
      else dockerConfirmedAvailable = false
      /* 退出码非零却没有解析出 PHP 语法错，属于未完成的检查：复位容器状态，下一次保存重新拉起。 */
      finish([], false)
    })
    child.stdin.on('error', () => {
      /* 容器提前退出导致 EPIPE：结果以 close 事件为准 */
    })
    child.stdin.end(content)
  })
}

async function phpDiagnostics(absolute, content) {
  const key = createHash('sha1').update(content).digest('hex')
  const cached = phpCache.get(key)
  /* 只缓存完整跑完的结果，命中时同样回报 complete */
  if (cached !== undefined) return { diagnostics: cached, complete: true }
  const pending = phpInFlight.get(absolute)
  if (pending !== undefined) await pending.catch(() => undefined)
  const job = runPhpLint(content)
  phpInFlight.set(absolute, job)
  try {
    const result = await job
    if (result.complete) rememberPhpDiagnostics(key, result.diagnostics)
    return result
  } finally {
    phpInFlight.delete(absolute)
  }
}

export async function diagnose(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  /* 项目内指向外部的软链不能借 lint 读取越界文件。 */
  const realRoot = await realpath(root).catch(() => root)
  const realAbsolute = await realpath(absolute).catch(() => undefined)
  if (realAbsolute !== undefined && !inside(realRoot, realAbsolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
  if (!['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', ...PHP_EXTENSIONS].includes(extension)) return { diagnostics: [] }
  let content = typeof body.content === 'string' ? body.content : ''
  /* 客户端总是把编辑器内容一起发过来（新建未保存的文件就是空字符串）。空 content 有两种可能：
     ①真的是一篇空文件（新建、还没敲字）②调用方希望 Host 自己读磁盘。
     只要 body.content 是字符串就按 ① 处理 —— 否则新建空文件敲第一个字之前就弹「文件不存在」404。 */
  if (content === '' && typeof body.content !== 'string') {
    try {
      content = await readFile(absolute, 'utf8')
    } catch {
      throw new ApiError('not-found', `文件不存在：${rawPath}`, 404)
    }
  }
  /* PHP 只做语法检查（php -l），没有语义层（未定义变量/方法查不出）：
     语义诊断要等 phpactor 一类的 LSP，属于 P2 的事。 */
  if (PHP_EXTENSIONS.includes(extension)) {
    if (content.trim() === '') return { diagnostics: [], complete: true }
    return await phpDiagnostics(absolute, content)
  }
  /* JS/JSX 用 ESLint（尊重项目 .eslintrc / eslint.config.js 的 globals、rules、插件）；
     TS/TSX 仍用 TypeScript 编译器（ESLint 默认 parser 不解析 TS 语法）。 */
  if (['js', 'jsx', 'mjs', 'cjs'].includes(extension)) {
    try {
      const diagnostics = await eslintDiagnostics(root, absolute, content)
      if (diagnostics !== null) return { diagnostics }
    } catch {
      /* 配置/插件加载失败时回落 tsc，避免完全没诊断 */
    }
  }
  return diagnoseWithTsc(body, env, content)
}

/**
 * ESLint 自动修复（`--fix`）。
 *
 * 三个必须绕开的坑：
 * 1. `fix` 只能在**构造参数**里给；放进 `lintText(content, {fix:true})` 会抛
 *    `'options' must not include the unknown option(s): fix`。
 * 2. 不能复用 `getEslint` 的实例缓存 —— 那边的实例是按「不带 fix」造的。
 * 3. 不能复用 `eslintResultCache` —— 缓存键只有内容哈希、不带 fix 标记，
 *    修完的文本一旦写进缓存，后续普通诊断会把已修复内容当成诊断源。
 */
const eslintFixCache = new Map()

async function getEslintFixer(root, from = root) {
  const signature = configSignature(root, from)
  const flatConfig = findFlatConfig(from)
  const configDir = flatConfig === undefined ? root : dirname(flatConfig)
  const cacheKey = `${root}\0${configDir}`
  if (signature === null) eslintFixCache.delete(cacheKey)
  const cached = signature === null ? undefined : eslintFixCache.get(cacheKey)
  if (cached !== undefined && cached.signature === signature) return cached.instance
  let instance = projectFlatEslint(root, flatConfig, configDir, { fix: true })
  if (instance === null) {
    try {
      const legacy = hasLegacyRegexConfig(from, root)
      instance = new ESLint({
        cwd: root,
        useEslintrc: true,
        errorOnUnmatchedPattern: false,
        resolvePluginsRelativeTo: root,
        fix: true,
        ...(legacy ? {} : { overrideConfig: fixableFallbackConfig() }),
      })
    } catch {
      instance = null
    }
  }
  if (signature !== null) rememberEslintInstance(eslintFixCache, cacheKey, { signature, instance })
  return instance
}

/**
 * 返回修复后的整篇文本。
 * `output` 只在「确实有可修项」时是字符串，无修复时是 undefined，此时原样返回入参。
 * 修复不落盘：客户端拿到文本后自己走编辑器替换，保留撤销栈。
 */
export async function fix(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw missingArgument('root')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw missingArgument('path')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  /* 软链不能让它成为 ESLint 的配置查找起点：ESLint 会沿 dirname(filePath) 向上加载
     `.eslintrc.*` / `eslint.config.*` 并执行其中的 JS，项目内指向外部的软链等于任意代码执行。 */
  const realRoot = await realpath(root).catch(() => root)
  const realAbsolute = await realpath(absolute).catch(() => undefined)
  if (realAbsolute !== undefined && !inside(realRoot, realAbsolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
  if (!['js', 'jsx', 'mjs', 'cjs'].includes(extension)) {
    throw new ApiError('unsupported-language', 'ESLint 自动修复只支持 JS / JSX', 400)
  }
  const content = typeof body.content === 'string' ? body.content : ''
  /* 与 eslintDiagnostics 同用文件词法目录：ESLint 按 filePath 目录发现配置，
     realAbsolute 仅用于真实路径越界围栏。 */
  const eslint = await getEslintFixer(root, dirname(absolute))
  if (eslint === null || eslint === undefined) throw new ApiError('eslint-unavailable', 'ESLint 不可用', 500)
  let results
  try {
    results = await eslint.lintText(content, { filePath: absolute, warnIgnored: false })
  } catch (error) {
    throw new ApiError('eslint-failed', `ESLint 修复失败：${String(error?.message ?? error).split('\n')[0]}`, 422)
  }
  const first = Array.isArray(results) ? results[0] : null
  const output = first !== null && first !== undefined && typeof first.output === 'string' ? first.output : null
  if (output === null || output === content) {
    return { content, fixed: false, remaining: Array.isArray(first?.messages) ? first.messages.length : 0 }
  }
  return {
    content: output,
    fixed: true,
    remaining: Array.isArray(first?.messages) ? first.messages.length : 0,
  }
}
