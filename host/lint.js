/**
 * JS/TS 诊断（语法错误 + 未定义变量等语义错误）：Host 侧用 TypeScript 编译器
 * 直接分析当前编辑内容，返回 Monaco marker 需要的行列信息。
 *
 * 不用 Monaco 的 TS worker：桌面壳页面是 dsh-app:// 自定义协议，worker 里
 * importScripts 自定义协议资源会失败，导致语法/语义诊断时有时无；Host 侧
 * 编译结果稳定，且可以随插件依赖（typescript）一起分发。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { ESLint } from 'eslint'
import ts from 'typescript'

import { ApiError, badRequest } from './context.js'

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

const GLOBALS_FILE = '/__ide_code_globals__.d.ts'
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

function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function severityOf(category) {
  if (category === ts.DiagnosticCategory.Error) return 1
  if (category === ts.DiagnosticCategory.Warning) return 0
  return 2
}

async function diagnoseWithTsc(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw badRequest('root is required')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw badRequest('path is required')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
  if (!['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'].includes(extension)) return { diagnostics: [] }
  let content = typeof body.content === 'string' ? body.content : ''
  if (content === '') {
    try {
      content = await readFile(absolute, 'utf8')
    } catch {
      throw new ApiError('not-found', `文件不存在：${rawPath}`, 404)
    }
  }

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
    getCanonicalFileName: (fileName) => canonical(fileName),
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
  if (sourceFile === undefined || sourceFile === null) return { diagnostics: [] }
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
  return { diagnostics }
}

const FLAT_CONFIG_FILES = ['eslint.config.js', 'eslint.config.cjs', 'eslint.config.mjs']
const LEGACY_CONFIG_FILES = ['.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml']
const eslintCache = new Map()

function configSignature(root) {
  const parts = []
  for (const name of [...FLAT_CONFIG_FILES, ...LEGACY_CONFIG_FILES, 'package.json']) {
    const file = join(root, name)
    try {
      parts.push(`${name}:${statSync(file).mtimeMs}`)
    } catch {
      /* ignore */
    }
  }
  return parts.join('|')
}

function hasLegacyRegexConfig(root) {
  for (const name of LEGACY_CONFIG_FILES) {
    if (existsSync(join(root, name))) return true
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    return pkg !== null && typeof pkg === 'object' && pkg.eslintConfig !== undefined
  } catch {
    return false
  }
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

/** 优先用项目自己的 eslint（支持 eslint.config.js / 自定义规则），否则用插件内置 ESLint。 */
async function getEslint(root) {
  const signature = configSignature(root)
  const cached = eslintCache.get(root)
  if (cached !== undefined && cached.signature === signature) return cached.instance
  let instance = null
  const flatConfig = FLAT_CONFIG_FILES.find((name) => existsSync(join(root, name)))
  if (flatConfig !== undefined) {
    try {
      const projectRequire = createRequire(join(root, 'package.json'))
      const projectModule = projectRequire('eslint')
      const ProjectESLint = projectModule?.ESLint
      if (typeof ProjectESLint === 'function') {
        instance = new ProjectESLint({ cwd: root, errorOnUnmatchedPattern: false })
      }
    } catch {
      instance = null
    }
  }
  if (instance === null) {
    try {
      const legacy = hasLegacyRegexConfig(root) || flatConfig !== undefined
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
  eslintCache.set(root, { signature, instance })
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
  const eslint = await getEslint(root)
  if (eslint === null || eslint === undefined) return null
  const cacheKey = `${configSignature(root)}\u0000${absolute}\u0000${createHash('sha1').update(content).digest('hex')}`
  const cached = eslintResultCache.get(cacheKey)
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
  return rememberEslint(cacheKey, diagnostics)
}

/* ───────────────────────── PHP 语法检查 ───────────────────────── */

/** 本机通常没有 php（macOS 自带已移除），改用容器里的 php -l。
 *  镜像是 tag 固定的 php:8.1-cli，可用 IDE_PHP_IMAGE 覆盖。 */
const PHP_EXTENSIONS = ['php', 'phtml', 'ctp']
const PHP_IMAGE = process.env.IDE_PHP_IMAGE ?? 'php:8.1-cli'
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
const DOCKER_RETRY_MS = 30_000

function dockerUnavailable() {
  return dockerUnavailableAt !== 0 && Date.now() - dockerUnavailableAt < DOCKER_RETRY_MS
}

function markDockerUnavailable() {
  dockerUnavailableAt = Date.now()
}

/**
 * 供 `lsp.status` 自查用（用户能判断「诊断没出来是不是因为 Docker 没跑」）。
 * `checkedAt` 是「上一次实际跑过 php -l 的时间」——原来报的是「上次判定不可用的时间」，
 * 恒为 0，看起来像「从没检查过」，用户无法据此判断诊断到底有没有在工作。
 */
let dockerCheckedAt = 0

export function dockerState() {
  return {
    available: dockerUnavailableAt === 0 || Date.now() - dockerUnavailableAt >= DOCKER_RETRY_MS,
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
 * 不因为常驻就放松隔离。容器名固定，多个 Host 进程会互相复用同一个容器 ——
 * 这没问题：`php -l` 从 stdin 读、无状态，exec 泄露了就重建。
 */
const PHP_CONTAINER = process.env.IDE_PHP_CONTAINER ?? 'ide-php-lint'
/* 给容器打 label：Host 崩溃（被 kill -9、断电）时 process.once('exit') 根本来不及跑，
   会留下一个 sleep 3600 的孤儿容器占着内存；下次启动按 label 清掉。 */
const PHP_CONTAINER_LABEL = 'ide=php-lint'
let phpContainerState = 'unknown' // unknown | starting | ready | unusable
let phpContainerStartedAt = 0
/* 本次 Host 进程是否已经扫过孤儿容器（只扫一次，不要每次保存都 docker ps） */
let sweptOrphans = false

/**
 * 清掉上一次 Host 崩溃留下的孤儿容器。
 *
 * 只在 `phpContainerState` 还是 unknown（即本次进程第一次要起容器）时跑一次：
 * `docker ps -aq --filter label=…` 会把「同名但不是我起的」也算进来，所以按 id 删、
 * 不按名字删，避免误伤用户自己起的容器。
 */
function sweepOrphanContainers() {
  try {
    const result = spawnSync('docker', ['ps', '-aq', '--filter', `label=${PHP_CONTAINER_LABEL}`], { encoding: 'utf8', timeout: 5000 })
    if (result.status !== 0) return
    const ids = String(result.stdout ?? '').trim().split(/\s+/).filter((id) => id !== '')
    if (ids.length === 0) return
    spawnSync('docker', ['rm', '-f', ...ids], { timeout: 10_000 })
  } catch {
    /* docker 不可用或没有权限：交给后续 run 失败判定 */
  }
}

function containerRunning() {
  try {
    const result = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', PHP_CONTAINER], { encoding: 'utf8', timeout: 3000 })
    return result.status === 0 && String(result.stdout).trim() === 'true'
  } catch {
    return false
  }
}

/** 起常驻容器（已在跑就复用）。同步起 + 短暂等就绪，避免第一次保存时 exec 打空。 */
function ensurePhpContainer() {
  if (phpContainerState === 'ready') return true
  if (phpContainerState === 'unknown' && sweptOrphans !== true) {
    sweptOrphans = true
    sweepOrphanContainers()
  }
  if (phpContainerState === 'unusable') return false
  if (containerRunning()) {
    phpContainerState = 'ready'
    return true
  }
  if (phpContainerState === 'starting' && Date.now() - phpContainerStartedAt < 10_000) return false
  phpContainerState = 'starting'
  phpContainerStartedAt = Date.now()
  try {
    const started = spawnSync('docker', [
      'run', '-d', '--rm', '--name', PHP_CONTAINER, '--label', PHP_CONTAINER_LABEL,
      '--network', 'none', '--memory', '256m',
      '--entrypoint', 'sh', PHP_IMAGE, '-c', 'while true; do sleep 3600; done',
    ], { encoding: 'utf8', timeout: 20_000 })
    if (started.status !== 0) {
      /* 名字被占（上一个 Host 进程留下的）就先删掉再起一次 */
      spawnSync('docker', ['rm', '-f', PHP_CONTAINER], { timeout: 5000 })
      const retry = spawnSync('docker', [
        'run', '-d', '--rm', '--name', PHP_CONTAINER, '--label', PHP_CONTAINER_LABEL,
        '--network', 'none', '--memory', '256m',
        '--entrypoint', 'sh', PHP_IMAGE, '-c', 'while true; do sleep 3600; done',
      ], { encoding: 'utf8', timeout: 20_000 })
      if (retry.status !== 0) {
        phpContainerState = 'unusable'
        return false
      }
    }
  } catch {
    phpContainerState = 'unusable'
    return false
  }
  /* 实测 `docker run -d` 返回后立刻 `docker exec` 就能成功（4/4，run -d 本身已等容器起来近 100ms），
     不必再小睡 + `docker inspect` 复核，那两步要多花 100ms 左右，正好吃掉省下来的钱。
     真打空了（容器被别人删掉之类）由 runPhpLint 的 close 分支复位重试。 */
  phpContainerState = 'ready'
  return true
}

/** Host 退出时收掉常驻容器（`--rm` 只管容器自己退出，不管 Host 进程）。 */
export function stopPhpContainer() {
  if (phpContainerState !== 'ready' && phpContainerState !== 'starting') return
  phpContainerState = 'unknown'
  try {
    spawnSync('docker', ['rm', '-f', PHP_CONTAINER], { timeout: 5000 })
  } catch {
    /* ignore */
  }
}

/* Host 进程退出时把常驻容器一起收掉：`--rm` 只在容器自己退出时生效，
   不会因为父进程没了而自动清理（实测会留下一个 sleep 进程常驻）。 */
process.once('exit', () => {
  stopPhpContainer()
})

function runPhpLint(content) {
  return new Promise((resolvePromise) => {
    if (dockerUnavailable()) {
      resolvePromise([])
      return
    }
    let child
    const args = ensurePhpContainer() === true
      ? ['exec', '-i', PHP_CONTAINER, 'php', '-l']
      /* 常驻容器起不来（镜像没拉、docker 刚重启）时回落到一次性容器，行为与以前一致 */
      : ['run', '--rm', '-i', '--network', 'none', '--memory', '256m', PHP_IMAGE, 'php', '-l']
    try {
      dockerCheckedAt = Date.now()
      child = spawn('docker', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch {
      markDockerUnavailable()
      resolvePromise([])
      return
    }
    let output = ''
    let settled = false
    const finish = (diagnostics) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(diagnostics)
    }
    /* 冷启动约 0.18s（镜像已在本地）；10s 是 Docker 守护进程异常时的兜底，超时按「无诊断」处理，
       不能因为环境问题把用户的文件标红。 */
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      finish([])
    }, 10_000)
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('error', (error) => {
      if (error.code === 'ENOENT') markDockerUnavailable()
      finish([])
    })
    child.on('close', (code) => {
      /* docker 起不来时是 125（无法运行容器）、126/127（找不到镜像/命令），不是 PHP 语法错 */
      if (code === 125 || code === 126 || code === 127) {
        markDockerUnavailable()
        finish([])
        return
      }
      /* 常驻容器没了（被手动删掉、docker 重启）：复位状态，下一次保存重新拉起 */
      if (code !== 0 && /No such container|is not running|not running/i.test(output)) {
        phpContainerState = 'unknown'
        finish([])
        return
      }
      /* 只要跑成功了就说明 docker 现在可用，清掉冷却标记 */
      dockerUnavailableAt = 0
      finish(code === 0 ? [] : parsePhpLint(output))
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
  if (cached !== undefined) return cached
  const pending = phpInFlight.get(absolute)
  if (pending !== undefined) await pending.catch(() => undefined)
  const job = runPhpLint(content)
  phpInFlight.set(absolute, job)
  try {
    const diagnostics = await job
    rememberPhpDiagnostics(key, diagnostics)
    return diagnostics
  } finally {
    phpInFlight.delete(absolute)
  }
}

export async function diagnose(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw badRequest('root is required')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw badRequest('path is required')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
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
    if (content.trim() === '') return { diagnostics: [] }
    return { diagnostics: await phpDiagnostics(absolute, content) }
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
  return diagnoseWithTsc(body, env)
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

async function getEslintFixer(root) {
  const signature = configSignature(root)
  const cached = eslintFixCache.get(root)
  if (cached !== undefined && cached.signature === signature) return cached.instance
  let instance = null
  const flatConfig = FLAT_CONFIG_FILES.find((name) => existsSync(join(root, name)))
  if (flatConfig !== undefined) {
    try {
      const projectRequire = createRequire(join(root, 'package.json'))
      const projectModule = projectRequire('eslint')
      const ProjectESLint = projectModule?.ESLint
      if (typeof ProjectESLint === 'function') {
        instance = new ProjectESLint({ cwd: root, errorOnUnmatchedPattern: false, fix: true })
      }
    } catch {
      instance = null
    }
  }
  if (instance === null) {
    try {
      const legacy = hasLegacyRegexConfig(root) || flatConfig !== undefined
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
  eslintFixCache.set(root, { signature, instance })
  return instance
}

/**
 * 返回修复后的整篇文本。
 * `output` 只在「确实有可修项」时是字符串，无修复时是 undefined，此时原样返回入参。
 * 修复不落盘：客户端拿到文本后自己走编辑器替换，保留撤销栈。
 */
export async function fix(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw badRequest('root is required')
  const project = env.projects.ensure(body.root)
  const root = project.root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw badRequest('path is required')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
  if (!['js', 'jsx', 'mjs', 'cjs'].includes(extension)) {
    throw new ApiError('unsupported-language', 'ESLint 自动修复只支持 JS / JSX', 400)
  }
  const content = typeof body.content === 'string' ? body.content : ''
  const eslint = await getEslintFixer(root)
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
