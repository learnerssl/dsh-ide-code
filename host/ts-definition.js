/**
 * JS/TS 定义解析（供 Monaco 原生 DefinitionProvider / F12 / Cmd+点击使用）。
 *
 * 和 host/lint.js 一样把当前编辑内容 + 本地 import 组成一个 TypeScript Program，
 * 但这里用 LanguageService 的 getDefinitionAtPosition：比原来的正则项目搜索准确，
 * 不会再因为同名函数/变量跳到别的文件。
 */
import { realpathSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import ts from 'typescript'

import { ApiError, badRequest } from './context.js'

const GLOBALS_FILE = resolve('/', '__ide_code_tsdef_globals__.d.ts')
const GLOBALS_TEXT = 'declare var process: any;\ndeclare var require: any;\ndeclare var module: any;\ndeclare var exports: any;\n'

function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function realPathOf(target, memo) {
  if (memo !== undefined) {
    const key = String(target)
    if (memo.real.has(key)) return memo.real.get(key)
    let value
    try {
      value = realpathSync(target)
    } catch {
      value = undefined
    }
    memo.real.set(key, value)
    return value
  }
  try {
    return realpathSync(target)
  } catch {
    return undefined
  }
}

function insideReal(rootReal, target, memo) {
  const real = realPathOf(target, memo)
  return real !== undefined && inside(rootReal, real) ? real : undefined
}

function compilerOptions(root) {
  return {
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
    types: [],
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    allowNonTsExtensions: true,
    baseUrl: root,
  }
}

function allowedReadPath(realRoot, realLibDir, fileName, memo) {
  const real = realPathOf(fileName, memo)
  if (real === undefined) return undefined
  return inside(realRoot, real) || inside(realLibDir, real) ? real : undefined
}

function readAllowed(realRoot, realLibDir, fileName, memo) {
  const real = allowedReadPath(realRoot, realLibDir, fileName, memo)
  if (real === undefined) return undefined
  if (memo !== undefined && memo.text.has(real)) return memo.text.get(real)
  let text
  try {
    text = ts.sys.readFile(real)
  } catch {
    text = undefined
  }
  if (memo !== undefined) memo.text.set(real, text)
  return text
}

function collectScriptFiles(realRoot, realLibDir, currentAbsolute, currentContent, options, memo) {
  const virtual = new Map([[currentAbsolute, currentContent], [GLOBALS_FILE, GLOBALS_TEXT]])
  const scriptFiles = [currentAbsolute, GLOBALS_FILE]
  const seen = new Set(scriptFiles)
  const queue = [currentAbsolute]
  const resolutionHost = {
    fileExists: (fileName) => virtual.has(resolve(fileName)) || allowedReadPath(realRoot, realLibDir, fileName, memo) !== undefined,
    readFile: (fileName) => virtual.get(resolve(fileName)) ?? readAllowed(realRoot, realLibDir, fileName, memo),
  }
  while (queue.length > 0 && seen.size <= 40) {
    const file = queue.shift()
    const text = virtual.get(file) ?? readAllowed(realRoot, realLibDir, file, memo)
    if (typeof text !== 'string') continue
    let pre = null
    try {
      pre = ts.preProcessFile(text, true, true)
    } catch {
      continue
    }
    const specs = [...(pre.importedFiles ?? []), ...(pre.referencedFiles ?? [])]
    for (const spec of specs) {
      try {
        const resolution = ts.resolveModuleName(spec.fileName, file, options, resolutionHost)
        const resolved = resolution.resolvedModule?.resolvedFileName
        if (typeof resolved !== 'string' || resolved === '') continue
        /* 模块解析结果可能经根内软链指向根外：按 realpath 后再围栏。 */
        const key = insideReal(realRoot, resolved, memo)
        if (key === undefined) continue
        if (seen.has(key)) continue
        seen.add(key)
        scriptFiles.push(key)
        queue.push(key)
      } catch {
        /* ignore */
      }
    }
  }
  return { scriptFiles, virtual }
}

export async function tsDefinition(body, env) {
  if (typeof body.root !== 'string' || body.root === '') throw badRequest('root is required')
  const project = env.projects.ensure(body.root)
  const root = project.root
  /* 单次定义请求内复用 realpath / 文件内容；同一文件会被 TS 语言服务反复读取。 */
  const memo = { real: new Map(), text: new Map() }
  const realRoot = realPathOf(root, memo) ?? root
  const rawPath = typeof body.path === 'string' ? body.path : ''
  if (rawPath === '') throw badRequest('path is required')
  const absolute = resolve(root, rawPath)
  if (!inside(root, absolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const realAbsolute = realPathOf(absolute, memo)
  if (realAbsolute !== undefined && !inside(realRoot, realAbsolute)) throw new ApiError('path-outside', '路径超出项目范围', 403)
  const canonicalAbsolute = realAbsolute ?? absolute
  const extension = rawPath.split('.').pop()?.toLowerCase() ?? ''
  if (!['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'].includes(extension)) return { matches: [] }
  const line = Math.max(1, Math.trunc(Number(body.line) || 1))
  const column = Math.max(1, Math.trunc(Number(body.column) || 1))
  let content
  if (typeof body.content === 'string') {
    content = body.content
  } else {
    if (realAbsolute === undefined) throw new ApiError('not-found', `文件不存在：${rawPath}`, 404)
    try {
      content = await readFile(realAbsolute, 'utf8')
    } catch {
      throw new ApiError('not-found', `文件不存在：${rawPath}`, 404)
    }
  }

  const options = compilerOptions(realRoot)
  const libDir = dirname(ts.getDefaultLibFilePath(options))
  const realLibDir = realPathOf(libDir, memo) ?? libDir
  const { scriptFiles, virtual } = collectScriptFiles(realRoot, realLibDir, canonicalAbsolute, content, options, memo)
  const canonicalize = (fileName) => {
    const resolved = resolve(fileName)
    if (virtual.has(resolved)) return resolved
    return realPathOf(resolved, memo) ?? resolved
  }
  const host = {
    getScriptFileNames: () => scriptFiles,
    getScriptVersion: (fileName) => (virtual.has(canonicalize(fileName)) ? '1' : '0'),
    getScriptSnapshot: (fileName) => {
      const key = canonicalize(fileName)
      const text = virtual.get(key) ?? readAllowed(realRoot, realLibDir, key, memo)
      if (text === undefined) return undefined
      return ts.ScriptSnapshot.fromString(text)
    },
    getCurrentDirectory: () => realRoot,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (compileOptions) => ts.getDefaultLibFilePath(compileOptions),
    fileExists: (fileName) => {
      const key = canonicalize(fileName)
      if (virtual.has(key)) return true
      const real = allowedReadPath(realRoot, realLibDir, key, memo)
      return real !== undefined && ts.sys.fileExists(real)
    },
    readFile: (fileName) => {
      const key = canonicalize(fileName)
      return virtual.get(key) ?? readAllowed(realRoot, realLibDir, key, memo)
    },
    readDirectory: (rootDir, extensions, excludes, includes, depth) => {
      const realDir = allowedReadPath(realRoot, realLibDir, rootDir, memo)
      if (realDir === undefined) return []
      return ts.sys.readDirectory(realDir, extensions, excludes, includes, depth)
        .filter((fileName) => allowedReadPath(realRoot, realLibDir, fileName, memo) !== undefined)
    },
    directoryExists: (directoryName) => {
      const real = allowedReadPath(realRoot, realLibDir, directoryName, memo)
      return real !== undefined && ts.sys.directoryExists(real)
    },
    getDirectories: (directoryName) => {
      const real = allowedReadPath(realRoot, realLibDir, directoryName, memo)
      return real === undefined ? [] : ts.sys.getDirectories(real)
    },
    getCanonicalFileName: (fileName) => canonicalize(fileName),
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getNewLine: () => '\n',
  }
  let languageService = null
  try {
    languageService = ts.createLanguageService(host)
  } catch {
    languageService = null
  }
  if (languageService === null) return { matches: [] }
  let definitions = []
  try {
    const program = languageService.getProgram()
    const sourceFile = program?.getSourceFile(canonicalAbsolute)
    if (sourceFile === undefined || sourceFile === null) return { matches: [] }
    const offset = ts.getPositionOfLineAndCharacter(sourceFile, Math.min(sourceFile.getLineStarts().length - 1, line - 1), column - 1)
    definitions = languageService.getDefinitionAtPosition(canonicalAbsolute, offset) ?? []
  } catch {
    definitions = []
  }
  const matches = []
  const seen = new Set()
  for (const definition of definitions) {
    if (definition === null || definition === undefined) continue
    const resolvedName = resolve(definition.fileName)
    const fileName = realPathOf(resolvedName, memo)
    if (fileName === undefined) continue
    const internalFile = inside(realRoot, fileName)
    const libFile = !internalFile && inside(realLibDir, fileName)
    /* 项目内定义正常返回；TS 内置 lib（parseInt/Promise 等）也返回，
       客户端会以只读标签打开 node_modules/typescript/lib/*.d.ts。 */
    if (!internalFile && !libFile) continue
    let defSource = null
    try {
      const currentProgram = languageService.getProgram()
      defSource = currentProgram?.getSourceFile(fileName) ?? currentProgram?.getSourceFile(resolvedName)
    } catch {
      defSource = null
    }
    if (defSource === undefined || defSource === null) continue
    const start = Math.max(0, Number(definition.textSpan?.start) || 0)
    const position = ts.getLineAndCharacterOfPosition(defSource, start)
    const path = internalFile ? relative(realRoot, fileName).split(sep).join('/') : relative(realLibDir, fileName).split(sep).join('/')
    const key = `${internalFile ? 'in' : 'lib'}:${fileName}:${position.line + 1}:${position.character + 1}`
    if (seen.has(key)) continue
    seen.add(key)
    matches.push({
      path,
      absolutePath: internalFile ? undefined : fileName,
      external: internalFile ? undefined : true,
      line: position.line + 1,
      column: position.character + 1,
      kind: internalFile ? 'lsp' : 'lib',
      preview: internalFile ? '' : `typescript/lib/${path}`,
      score: internalFile ? 1000 : 900,
    })
    if (matches.length >= 8) break
  }
  return { matches }
}

const LIB_EXTENSIONS = new Set(['.d.ts', '.ts', '.js'])

/** 只读打开 TypeScript 内置 lib（parseInt/Promise/Array 等定义）用。 */
export async function readTsLib(body) {
  const libDir = dirname(ts.getDefaultLibFilePath({}))
  const realLibDir = await realpath(libDir).catch(() => libDir)
  const libName = typeof body.libName === 'string' ? body.libName.trim() : ''
  const rawPath = typeof body.absolutePath === 'string' ? body.absolutePath : ''
  let absolute = ''
  if (libName !== '') {
    if (!/^lib\.[A-Za-z0-9._-]+\.d\.ts$/.test(libName)) throw new ApiError('forbidden', '非法的 TypeScript lib 名称', 403)
    absolute = resolve(libDir, libName)
  } else {
    if (rawPath === '') throw new ApiError('bad-request', '缺少 absolutePath 参数', 400)
    absolute = resolve(rawPath)
  }
  const realAbsolute = await realpath(absolute).catch(() => undefined)
  if (realAbsolute === undefined) {
    if (!inside(libDir, absolute)) throw new ApiError('forbidden', '只允许读取 TypeScript 内置 lib 文件', 403)
  } else if (!inside(realLibDir, realAbsolute)) {
    throw new ApiError('forbidden', '只允许读取 TypeScript 内置 lib 文件', 403)
  }
  if (realAbsolute !== undefined) absolute = realAbsolute
  const extension = absolute.slice(absolute.lastIndexOf('.')).toLowerCase()
  if (!LIB_EXTENSIONS.has(extension)) throw new ApiError('forbidden', '不允许的文件类型', 403)
  const content = await readFile(absolute, 'utf8')
  return {
    content,
    language: 'typescript',
    absolutePath: absolute,
    /* Windows 上 path.resolve 返回反斜杠绝对路径，硬编码 '/' 会把整条路径当 name（lastIndexOf 返回 -1） */
    name: absolute.slice(absolute.lastIndexOf(sep) + 1),
  }
}

export function registerTsDefinition(router, env) {
  router.method('code.tsDefinition', (body) => tsDefinition(body, env))
  router.method('code.readTsLib', (body) => readTsLib(body))
}
