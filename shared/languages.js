/**
 * 跨语言能力的单一事实来源。
 *
 * Host 直接 import；客户端由 scripts/build-client.mjs 去掉 export 后内联，
 * 因此这里不能 import 任何浏览器/Node 专属模块。改这里要同步跑
 * `node scripts/build-client.mjs` 与 `node scripts/sync-language-docs.mjs`。
 */

/** Monaco languageId → 能力声明。未列出的语言按「仅高亮」处理。 */
export const IDE_LANGUAGE_CAPABILITIES = {
  javascript: { label: 'JavaScript', highlight: true, lsp: 'ts', format: 'prettier', lint: true, embedded: false, emmet: true, definition: true },
  typescript: { label: 'TypeScript', highlight: true, lsp: 'ts', format: 'prettier', lint: true, embedded: false, emmet: true, definition: true },
  php: { label: 'PHP', highlight: true, lsp: 'intelephense', format: 'prettier', lint: true, embedded: true, emmet: true, definition: true },
  python: { label: 'Python', highlight: true, lsp: 'pyright', format: 'ruff', lint: true, embedded: false, emmet: false, definition: true },
  json: { label: 'JSON', highlight: true, lsp: '', format: 'prettier', lint: false, embedded: false, emmet: false, definition: false },
  css: { label: 'CSS', highlight: true, lsp: '', format: 'prettier', lint: false, embedded: false, emmet: true, definition: false },
  scss: { label: 'SCSS', highlight: true, lsp: '', format: 'prettier', lint: false, embedded: false, emmet: true, definition: false },
  less: { label: 'Less', highlight: true, lsp: '', format: 'prettier', lint: false, embedded: false, emmet: true, definition: false },
  html: { label: 'HTML', highlight: true, lsp: '', format: 'prettier', lint: true, embedded: true, emmet: true, definition: false },
  vue: { label: 'Vue', highlight: true, lsp: '', format: 'prettier', lint: true, embedded: true, emmet: true, definition: false },
  svelte: { label: 'Svelte', highlight: true, lsp: '', format: 'prettier', lint: true, embedded: true, emmet: true, definition: false },
  astro: { label: 'Astro', highlight: true, lsp: '', format: '', lint: true, embedded: true, emmet: true, definition: false },
  markdown: { label: 'Markdown', highlight: true, lsp: '', format: 'prettier', lint: false, embedded: false, emmet: false, definition: false },
  yaml: { label: 'YAML', highlight: true, lsp: 'yaml', format: 'prettier', lint: true, embedded: false, emmet: false, definition: true },
  toml: { label: 'TOML', highlight: true, lsp: 'taplo', format: 'taplo', lint: true, embedded: false, emmet: false, definition: true },
  'objective-c': { label: 'Objective-C', highlight: true, lsp: 'clangd', format: 'clang-format', lint: true, embedded: false, emmet: false, definition: true },
  go: { label: 'Go', highlight: true, lsp: 'gopls', format: 'gofmt', lint: true, embedded: false, emmet: false, definition: true },
  java: { label: 'Java', highlight: true, lsp: 'jdtls', format: 'google-java-format', lint: true, embedded: false, emmet: false, definition: true },
  rust: { label: 'Rust', highlight: true, lsp: 'rust-analyzer', format: 'rustfmt', lint: true, embedded: false, emmet: false, definition: true },
  c: { label: 'C', highlight: true, lsp: 'clangd', format: 'clang-format', lint: true, embedded: false, emmet: false, definition: true },
  cpp: { label: 'C++', highlight: true, lsp: 'clangd', format: 'clang-format', lint: true, embedded: false, emmet: false, definition: true },
  csharp: { label: 'C#', highlight: true, lsp: 'csharp-ls', format: '', lint: true, embedded: false, emmet: false, definition: true },
  kotlin: { label: 'Kotlin', highlight: true, lsp: 'kotlin-language-server', format: 'ktlint', lint: true, embedded: false, emmet: false, definition: true },
  swift: { label: 'Swift', highlight: true, lsp: 'sourcekit-lsp', format: 'swift-format', lint: true, embedded: false, emmet: false, definition: true },
  ruby: { label: 'Ruby', highlight: true, lsp: 'solargraph', format: '', lint: true, embedded: false, emmet: false, definition: true },
  lua: { label: 'Lua', highlight: true, lsp: 'lua-language-server', format: 'stylua', lint: true, embedded: false, emmet: false, definition: true },
  dart: { label: 'Dart', highlight: true, lsp: 'dart', format: '', lint: true, embedded: false, emmet: false, definition: true },
  sql: { label: 'SQL', highlight: true, lsp: 'sqls', format: '', lint: true, embedded: false, emmet: false, definition: true },
  /* ObjC/ObjC++ 走 clangd；clang-format 同时覆盖两种扩展名。 */
  shell: { label: 'Shell', highlight: true, lsp: 'bash-language-server', format: 'shfmt', lint: true, embedded: false, emmet: false, definition: true },
}

/**
 * 显式方言：这些扩展名不再被笼统映射到 html/ini。
 * 客户端 15-template-languages 会为它们注册同名 Monaco languageId。
 */
export const IDE_DIALECT_BY_EXTENSION = {
  vue: 'vue',
  svelte: 'svelte',
  astro: 'astro',
  toml: 'toml',
}

/**
 * 扩展名 → Monaco language id（与 VS Code 常用映射一致）。
 * Host 的 languageOf、格式化 parser/外部工具、PHP 本地 lint 都从这里派生，
 * 不再各自维护扩展名清单；客户端同名映射由 selftest-client 校验。
 */
export const IDE_EXTENSION_LANGUAGE = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', es6: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json', bowerrc: 'json', jshintrc: 'json', jscsrc: 'json', eslintrc: 'json', babelrc: 'json', har: 'json',
  md: 'markdown', markdown: 'markdown', mdown: 'markdown', mkdn: 'markdown', mkd: 'markdown', mdwn: 'markdown', mdtxt: 'markdown', mdtext: 'markdown',
  css: 'css', scss: 'scss', less: 'less',
  ...IDE_DIALECT_BY_EXTENSION,
  html: 'html', htm: 'html',
  shtml: 'html', xhtml: 'html', mdoc: 'html', jsp: 'html', asp: 'html', aspx: 'html', jshtm: 'html',
  mdx: 'mdx',
  ejs: 'ejs', eta: 'ejs',
  hbs: 'handlebars', handlebars: 'handlebars', mustache: 'handlebars',
  pug: 'pug', jade: 'pug',
  njk: 'jinja', nunjucks: 'jinja', jinja: 'jinja', jinja2: 'jinja', j2: 'jinja',
  liquid: 'liquid', twig: 'twig', ftl: 'freemarker2', razor: 'razor', cshtml: 'razor',
  erb: 'erb', rhtml: 'erb',
  haml: 'haml', slim: 'slim',
  xml: 'xml', svg: 'xml', plist: 'xml', csproj: 'xml',
  xsd: 'xml', dtd: 'xml', ascx: 'xml', config: 'xml', props: 'xml', targets: 'xml',
  wxi: 'xml', wxl: 'xml', wxs: 'xml', xaml: 'xml', svgz: 'xml', opf: 'xml', xslt: 'xml', xsl: 'xml',
  yaml: 'yaml', yml: 'yaml', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', env: 'ini', gitconfig: 'ini',
  py: 'python', pyw: 'python', pyi: 'python', rpy: 'python', cpy: 'python', gyp: 'python', gypi: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  bat: 'bat', cmd: 'bat', azcli: 'azcli', bicep: 'bicep', abap: 'abap', apex: 'apex', cls: 'apex',
  clj: 'clojure', cljs: 'clojure', cljc: 'clojure', edn: 'clojure',
  coffee: 'coffeescript', csp: 'csp', cypher: 'cypher', cyp: 'cypher', ecl: 'ecl',
  ex: 'elixir', exs: 'elixir', flow: 'flow9', fs: 'fsharp', fsi: 'fsharp', ml: 'fsharp', mli: 'fsharp', fsx: 'fsharp', fsscript: 'fsharp',
  graphql: 'graphql', gql: 'graphql', tf: 'hcl', tfvars: 'hcl', hcl: 'hcl', jl: 'julia',
  lex: 'lexon', m3: 'm3', i3: 'm3', mg: 'm3', ig: 'm3', s: 'mips',
  mligo: 'cameligo', pp: 'pascal',
  tcpou: 'st', tcdut: 'st', tcgvl: 'st', tcio: 'st',
  dax: 'msdax', msdax: 'msdax', m: 'objective-c', mm: 'objective-c', pas: 'pascal', p: 'pascal',
  ligo: 'pascaligo', pl: 'perl', pm: 'perl', pla: 'pla', dats: 'postiats', sats: 'postiats', hats: 'postiats',
  pq: 'powerquery', pqm: 'powerquery', proto: 'protobuf', qs: 'qsharp',
  r: 'r', rhistory: 'r', rmd: 'r', rt: 'r', redis: 'redis', rst: 'restructuredtext',
  sb: 'sb', scm: 'scheme', ss: 'scheme', sch: 'scheme', rkt: 'scheme',
  sol: 'sol', rq: 'sparql', st: 'st', iecst: 'st', iecplc: 'st', lc3lib: 'st',
  sv: 'systemverilog', svh: 'systemverilog', v: 'systemverilog', vh: 'systemverilog',
  tcl: 'tcl', tsp: 'typespec', vb: 'vb', wgsl: 'wgsl',
  verilog: 'systemverilog', systemverilog: 'systemverilog',
  lua: 'lua', java: 'java', jav: 'java', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hxx: 'cpp', hh: 'cpp',
  cs: 'csharp', csx: 'csharp', cake: 'csharp', go: 'go', rs: 'rust', rlib: 'rust',
  rb: 'ruby', rbx: 'ruby', rjs: 'ruby', gemspec: 'ruby',
  php: 'php', php4: 'php', php5: 'php', phtml: 'php', ctp: 'php', sql: 'sql',
  swift: 'swift', kt: 'kotlin', kts: 'kotlin', dart: 'dart', scala: 'scala', sc: 'scala', sbt: 'scala',
  ftlh: 'freemarker2', ftlx: 'freemarker2',
  dockerfile: 'dockerfile', makefile: 'makefile', cmake: 'cmake',
  txt: 'plaintext', log: 'plaintext', gitignore: 'plaintext', lock: 'plaintext',
}

/**
 * LSP 服务清单。
 * - bundled：存在 npm 入口路径；包内未随附（1.19.9 起懒装）时首次使用联网 npm install。
 * - system：用户 PATH/项目本地已有的可执行文件；缺了只提示，不自动下载。
 * - args 是默认参数，可在用户配置里覆盖。
 */
export const IDE_LSP_SERVERS = {
  pyright: { label: 'Pyright', bundled: ['node_modules', 'pyright', 'langserver.index.js'], command: 'pyright-langserver', args: ['--stdio'] },
  intelephense: { label: 'Intelephense', bundled: ['node_modules', 'intelephense', 'lib', 'intelephense.js'], command: 'intelephense', args: ['--stdio'] },
  gopls: { label: 'gopls', command: 'gopls', args: ['serve'] },
  jdtls: { label: 'jdtls', command: 'jdtls', args: [] },
  'rust-analyzer': { label: 'rust-analyzer', command: 'rust-analyzer', args: [] },
  clangd: { label: 'clangd', command: 'clangd', args: [] },
  'csharp-ls': { label: 'csharp-ls', command: 'csharp-ls', args: [] },
  'kotlin-language-server': { label: 'kotlin-language-server', command: 'kotlin-language-server', args: [] },
  'sourcekit-lsp': { label: 'sourcekit-lsp', command: 'sourcekit-lsp', args: [] },
  solargraph: { label: 'solargraph', command: 'solargraph', args: ['stdio'] },
  'lua-language-server': { label: 'lua-language-server', command: 'lua-language-server', args: [] },
  dart: { label: 'Dart Language Server', command: 'dart', args: ['language-server'] },
  sqls: { label: 'sqls', command: 'sqls', args: [] },
  'bash-language-server': { label: 'Bash Language Server', command: 'bash-language-server', args: ['start'] },
  yaml: { label: 'YAML Language Server', command: 'yaml-language-server', args: ['--stdio'] },
  taplo: { label: 'Taplo', command: 'taplo', args: ['lsp', 'stdio'] },
  ts: { label: 'TypeScript', builtin: true },
}

/**
 * 外部格式化器。全部走 stdin → stdout，不要求工具改写项目文件。
 * fallback 按顺序探测（例如 Python 先用 ruff，再退 black）。
 */
export const IDE_FORMAT_TOOLS = {
  prettier: { label: 'Prettier', kind: 'prettier' },
  gofmt: { label: 'gofmt', command: 'gofmt', args: [] },
  ruff: { label: 'ruff', fallback: [
    { command: 'ruff', args: ['format', '-'] },
    { command: 'black', args: ['-'] },
  ] },
  'google-java-format': { label: 'google-java-format', command: 'google-java-format', args: ['-'] },
  rustfmt: { label: 'rustfmt', command: 'rustfmt', args: ['--emit', 'stdout'] },
  'clang-format': { label: 'clang-format', command: 'clang-format', args: [] },
  taplo: { label: 'Taplo', command: 'taplo', args: ['fmt', '-'] },
  ktlint: { label: 'ktlint', command: 'ktlint', args: ['-F', '--stdin'] },
  'swift-format': { label: 'swift-format', command: 'swift-format', args: [] },
  stylua: { label: 'StyLua', command: 'stylua', args: ['-'] },
  shfmt: { label: 'shfmt', command: 'shfmt', args: [] },
}

export const IDE_LSP_LANGUAGES_LIST = Object.keys(IDE_LANGUAGE_CAPABILITIES).filter((language) => {
  const server = IDE_LANGUAGE_CAPABILITIES[language].lsp
  return server !== '' && server !== 'ts'
})
export const IDE_DEFINITION_LANGUAGES_LIST = Object.keys(IDE_LANGUAGE_CAPABILITIES).filter((language) => IDE_LANGUAGE_CAPABILITIES[language].definition === true)
export const IDE_FORMAT_LANGUAGES_LIST = Object.keys(IDE_LANGUAGE_CAPABILITIES).filter((language) => IDE_LANGUAGE_CAPABILITIES[language].format !== '')
export const IDE_LINT_LANGUAGES_LIST = Object.keys(IDE_LANGUAGE_CAPABILITIES).filter((language) => IDE_LANGUAGE_CAPABILITIES[language].lint === true)
export const IDE_EMBEDDED_LANGUAGES_LIST = Object.keys(IDE_LANGUAGE_CAPABILITIES).filter((language) => IDE_LANGUAGE_CAPABILITIES[language].embedded === true)
export const IDE_EMMET_LANGUAGES_LIST = Object.keys(IDE_LANGUAGE_CAPABILITIES).filter((language) => IDE_LANGUAGE_CAPABILITIES[language].emmet === true)

export const IDE_LSP_LANGUAGE_SET = new Set(IDE_LSP_LANGUAGES_LIST)
export const IDE_DEFINITION_LANGUAGE_SET = new Set(IDE_DEFINITION_LANGUAGES_LIST)
export const IDE_FORMAT_LANGUAGE_SET = new Set(IDE_FORMAT_LANGUAGES_LIST)
export const IDE_LINT_LANGUAGE_SET = new Set(IDE_LINT_LANGUAGES_LIST)
export const IDE_EMBEDDED_LANGUAGE_SET = new Set(IDE_EMBEDDED_LANGUAGES_LIST)
export const IDE_EMMET_LANGUAGE_SET = new Set(IDE_EMMET_LANGUAGES_LIST)

/** 未在矩阵中声明的语言返回 null；调用方据此显示「仅高亮」。 */
export function ideCapabilitiesOf(language) {
  return IDE_LANGUAGE_CAPABILITIES[language] ?? null
}
