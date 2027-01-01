/**
 * 最小 ESLint 规则集：不追求风格，只拦会在运行时炸掉的问题。
 * 背景：1.19.9 因 `shellOverlayStateRef` 在声明前读取（TDZ）导致打开 IDE 白屏，
 * 现有测试全是静态 seam，抓不到这类错误，所以把不依赖类型信息的规则放进 `npm test`。
 *
 * 客户端不逐文件检查：`src/client/*.js` 是 build-client 按文件名顺序拼接的片段，
 * 跨文件共享顶层 const，逐文件跑 `no-undef` 会满屏误报。这里对拼接后的未压缩产物检查，
 * 顺序、作用域与真实运行时一致。
 */
const baseRules = {
  /* 不开 no-use-before-define：它不区分「闭包里稍后执行」与「渲染期立即读取」，
     拼接后的客户端与测试桩上会产生大量误报（已逐一核对为延迟执行）。 */
  'no-dupe-keys': 'error',
  'no-dupe-args': 'error',
  'no-duplicate-case': 'error',
  'no-unreachable': 'error',
  'no-self-assign': 'error',
  'no-const-assign': 'error',
  'no-func-assign': 'error',
  'no-cond-assign': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
}

const nodeGlobals = {
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  fetch: 'readonly',
  process: 'readonly',
  localStorage: 'readonly',
  queueMicrotask: 'readonly',
  setImmediate: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
  structuredClone: 'readonly',
}

const browserGlobals = {
  ...nodeGlobals,
  AbortSignal: 'readonly',
  Blob: 'readonly',
  CustomEvent: 'readonly',
  DOMParser: 'readonly',
  DragEvent: 'readonly',
  Element: 'readonly',
  Event: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  HTMLElement: 'readonly',
  DataTransfer: 'readonly',
  Image: 'readonly',
  innerHeight: 'readonly',
  innerWidth: 'readonly',
  IntersectionObserver: 'readonly',
  KeyboardEvent: 'readonly',
  MonacoEnvironment: 'readonly',
  MouseEvent: 'readonly',
  MutationObserver: 'readonly',
  Node: 'readonly',
  ResizeObserver: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  StorageEvent: 'readonly',
  WebSocket: 'readonly',
  Worker: 'readonly',
  XMLHttpRequest: 'readonly',
  __ModuleLoader__: 'readonly',
  ClipboardEvent: 'readonly',
  alert: 'readonly',
  cancelAnimationFrame: 'readonly',
  confirm: 'readonly',
  crypto: 'readonly',
  document: 'readonly',
  getComputedStyle: 'readonly',
  history: 'readonly',
  localStorage: 'readonly',
  location: 'readonly',
  matchMedia: 'readonly',
  monaco: 'readonly',
  navigator: 'readonly',
  performance: 'readonly',
  prompt: 'readonly',
  requestAnimationFrame: 'readonly',
  requestIdleCallback: 'readonly',
  screen: 'readonly',
  sessionStorage: 'readonly',
  window: 'readonly',
}

/* 源码里保留了 `eslint-disable-next-line react-hooks/exhaustive-deps` 注释；
   不装插件也行，但要注册一条空规则，否则 ESLint 会把未知规则名当错误。 */
const reactHooksShim = { rules: { 'exhaustive-deps': { create: () => ({}) } } }

export default [
  {
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    ignores: ['client.js', 'node_modules/**', 'docs/**', 'scripts/fixtures/**', '.ide-fs/**', '.ide-lsp/**'],
  },
  {
    files: ['index.js', 'host/**/*.js', 'shared/**/*.js', 'scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: nodeGlobals,
    },
    plugins: { 'react-hooks': reactHooksShim },
    rules: { ...baseRules, 'no-undef': 'error' },
  },
  {
    /* build-client --no-minify 产出的临时文件，由 scripts/lint.mjs 生成 */
    files: ['.stage/client.lint.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: browserGlobals,
    },
    plugins: { 'react-hooks': reactHooksShim },
    rules: { ...baseRules, 'no-undef': 'error' },
  },
]
