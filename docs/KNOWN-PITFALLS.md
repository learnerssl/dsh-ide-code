# 已知坑（踩过的，别再踩）

> 这份清单记录已经犯过、并且容易再犯的错误。加新功能前先扫一遍。

## 0. 两种模式不要串味（见 docs/MODES.md）

- 经典 / IDE编程 两态，判断只认 `html[data-ide]`；IDE编程的功能锁见 `docs/MODES.md`。

## 0.5 Cmd/Ctrl+点击跳转定义（1.3.78 起）

- 编辑器 DOM 上挂 **document 级 mousedown 捕获**（不要挂 Monaco DOM 节点：标签切换/重建后容易挂到废弃节点）。
- 流程：`getTargetAtClientPoint` → `model.getWordAtPosition` → 先 `editor.action.revealDefinition`（Monaco 自带语言服务），160ms 内检测跳转/peek；没有则调 `code.definition` Host API 兜底。
- Host `code.definition` 注册在 `host/fs.js` 里，用带 mtime query 的动态 import 加载 `host/code.js`——Host 热重载只按 `MODULE_FILES`（host/*.js）的 mtime 触发，静态 import code.js 会一直吃老缓存。
- 兜底匹配会解析 import/require 来源（+220 分）、跳过压缩/生成的大文件（单行超长、>512KB）、按目录距离降权；**不要一有多结果就弹列表**：同文件/import/唯一候选直接跳，`function/class/method/type` 之外的弱匹配先要求分数 ≥50 且领先第二名 ≥10，否则静默；只有多个真正同名声明（不同文件、强类型）才弹 picker（最多 8 条）。

## 0.6 语言服务（LSP / Python）与 JS/TS 预加载

- Python 定义跳转走 **Pyright LSP**：Host 用 `spawn(process.execPath, [serverEntry('pyright'), '--stdio'])` 以 JSON-RPC over stdio 管理 initialize/didOpen/didChange/textDocument/definition；client 通过 `lsp.definition` API 调用，不在 renderer 里实现 LSP。
- `pyright` 与 `intelephense` 都在 `devDependencies`：发布包不含这两个语言服务器，首用懒装。宿主先按 Node 解析找包，缺失时 `npm install <server>` 兜底一次（cwd 为包目录，180s 超时），装完再校验入口文件。理由：两者共约 120MB（intelephense 还拖入 applicationinsights/@opentelemetry 约 46MB），预装只是把体积转嫁给每个 profile。代价：首次打开 PHP/Python 文件要联网等待 20–60s；离线时补装失败会提示安装命令，不静默降级。
- JS/TS 用 Monaco 内置 TS worker；它只认识**已加载进 Monaco 的 model**，所以 Cmd+点击前要把当前文件的相对 import 依赖按需 `fs.read` + `createModel` 预加载，跨文件定义/变量才能解析。系统库（lib.d.ts）由 TS worker 自带的 lib 处理。
- LSP 细节：server→client 请求（workspace/configuration、registerCapability、workDoneProgress）必须回 null，否则 Pyright 初始化会挂住；`textDocument/definition` 返回 LocationLink 也要归一化（targetUri/targetRange）。
- fs.js 热重载只重载 fs.js 本身，`lsp.js` 是静态 import 缓存的；session 在模块级 Map 里，改 lsp.js 需要重启 Host 才生效（不影响功能）。

## 0.7 Copilot 风格 Tab 行内补全（1.3.89）

- 不依赖 Copilot/Codeium 等外部订阅：直接复用 Harness 的 `ctx.llm` 服务（`llm.stream`），provider/model 取 `ctx.get('agentDefaultModel').currentSelection()`，默认 `deepseek-official/deepseek-flash`，约 1s 返回。
- 客户端 Monaco：`editor options inlineSuggest.enabled=true` + `monaco.languages.registerInlineCompletionsProvider`，返回单条 `insertText`，Monaco 自带 Tab 接受；不要自己绑 Tab，否则会和缩进冲突。
- 必须做防串扰：`provideInlineCompletions` 里 260ms 防抖 + 全局 500ms 限流 + `token.isCancellationRequested` 取消 + 按 `path/version/position` 缓存；否则每敲一个字符都打模型、又慢又费 token。
- Host prompt 只带 `prefix`（末尾 3200 字）和 `suffix`（800 字），`maxTokens 160`、`temperature 0.2`；返回前剥掉 markdown 围栏。上下文太大不仅慢，而且容易让模型续写整段而不是补一行。

## 0.8 代码引用/拖拽引用（原 dsh-drag-ref 已并入）

- 原先独立插件 dsh-drag-ref 的复制代码引用、拖文件到输入框、chip 点击跳回能力已并入 `src/client/58b-drag-ref.js`，profile 里不再装独立插件；两边同时装会重复 `copy` 监听。
- 复制语义：**跨行选区一律算引用**（首行/末行只选半行也可以，行范围按实际首尾行）；**单行必须整行选中**才生成引用，否则不拦截、按普通文本复制。
- 成功复制/插入/拖动/跳转一律不弹 toast（用户明确讨厌成功提示），只有失败才提示；toast 复用 `G.refToast`。
- IDE 内点击引用 chip：优先 `G.bus.emit('editor:open-at')` 打开自己的 Monaco 标签，再 `selectRange` 选中行范围；不要依赖 DSH 侧边栏资源路由。
- 行范围引用格式 `@path Lx-Ly`；chip 标签里存路径+行号用于点击定位，`localStorage` key 使用 `ide-code.refs.v1`。
- **model URI 是项目绝对路径，引用 chip 必须转成项目相对路径**（`G.projectRoot` 前缀剥离），否则点击 chip 会走 `fs.read` 绝对路径并报「路径不存在」；这个坑 1.3.92 已修。

## 0.9 HTML 模板语法（1.3.93）

- Monaco 的 `editor.main` 自带 handlebars / twig / liquid / pug / razor / freemarker2 等 basic-languages；**EJS/ERB/Nunjucks/Jinja2/Blade/Haml/Slim 需要自己注册**（`src/client/15-template-languages.js`，`monaco.languages.register` + `setMonarchTokensProvider` + `setLanguageConfiguration`）。
- 注册时机必须在 `ideLoadMonaco()` 之后、创建 model 之前；`ideResolveLanguage` 只接受 `getLanguages()` 里存在的 id，所以注册失败会静默回落 plaintext。
- `host/fs.js` 的 `LANG_BY_EXT` 决定 `.ejs/.njk/...` 返回哪个 language id；`.blade.php` 双扩展名要在 `languageOf` 里先特判，否则会命中 `php`。
- 自定义 tokenizer 是「HTML + 模板分隔符里的代码」简化版，不提供语义服务；Monarch 里 `@brackets`、`blockComment` 状态要各自定义，且 `htmlTag` 状态里 `/>` 要在 `>` 之前。

## 0.10 Monaco 语言映射审计（1.3.94）

- Monaco basic-languages 里注册的 81 种语言，扩展名表在 `vendor/monaco/vs/editor/editor.main.js` 里；`host/fs.js` 的 `LANG_BY_EXT` 必须全部覆盖，否则打开文件会落到 plaintext。
- 审计脚本思路：从 `editor.main.js` 抓 `id:"x" ... extensions:[...]`（注意 `aliases` 可能夹在 `id` 与 `extensions` 之间，正则要允许中间内容），再对比 `LANG_BY_EXT` 的值集合。
- 有多个语言共享扩展名（`.p` Pascal、`.m` Objective-C、`.v` Verilog、`.cls` Apex、`.pp` Ruby/Pascal、`.s` MIPS、`.config` XML 等）时，按 Monaco 默认取一个；用户项目里如果扩展名含义不同，改 `LANG_BY_EXT` 一行即可。
- 点开头文件（`.babelrc/.eslintrc/.jshintrc/.jscsrc/.bowerrc` → json、`.gitconfig` → ini、`.rprofile` → r）要在 `languageOf` 的 `lastIndexOf('.')` 之前特判，否则会被当成 plaintext。

## 0.12 AI/外部修改后编辑器自动刷新（1.3.112）

- 不能只在 Git 签名变化时刷新资源管理器：已打开标签的**内容**不会自己变，用户必须关掉重开；点击文件树时 `openFile` 对已存在标签只 `setActivePath`，也不会重新读盘。
- 方案：Host 新增 `fs.mtimes`（批量 stat，只返回 mtimeMs/size，不读全文）；客户端每 1.6s 对可见窗口里的已打开干净标签轮询，mtime/size 变了才 `fs.read` 并更新 tab；`dirty` 标签绝不覆盖。
- 更新 Monaco model 不能只靠 App 的 props 同步：编辑器聚焦时同步 effect 会故意跳过外部内容以避免覆盖输入。App 通过 `G.bus.emit('editor:external-reload', {path, content})` 通知 EditorPane 直接 `model.setValue`，用 `suppressChangeRef` 防止把这次更新当用户输入回传，并恢复光标/滚动；同时写 `lastPropContentRef` 避免后续 props 同步再灌一次。
- 点击已打开文件（文件树/搜索）时也要先 `reloadTabFromDisk`，否则用户点文件列表看不到 AI 改动。

## 0.13 Git 提交只提交已暂存（1.3.113）

- 旧实现点「提交」永远先 `git.stage` 所有未暂存文件再 `git.commit`，导致有暂存+未暂存时把两者都提交了，暂存失去意义。
- 正确策略（两层）：`staged.length > 0` 时**只**调 `git.commit`（Host 是 `git commit -m`，只消费 index），未暂存保持不动；`staged.length === 0` 且存在改动时才自动 `git.stage` 全部再提交（快捷模式）。按钮只在没有改动或没填 message 时禁用。
- 单测覆盖：暂存 `src/staged.ts`、保留未跟踪 `src/unstaged.ts` 后提交，断言 unstaged 文件不在 HEAD 且仍出现在 status 的未暂存列表里。

## 0.14 AI Tab 补全已移除，改为 Host 侧 JS/TS 诊断（1.3.117）

- 1.3.90 引入的 AI ghost text 结果质量不稳定、每次停顿触发模型请求（约 1s）体感卡顿；用户要求直接去掉。客户端 inline provider、`inlineSuggest` 选项、Host `completion.suggest` 路由/模块均已删除。
- 诊断改由 Host 的 TypeScript 编译器提供（`host/lint.js`，依赖 `typescript@5.x`，**不要装 typescript@7**：7.x 是 native 预览，npm 包没有 JS API，`createProgram` 等全是 undefined）。
  - 客户端 debounce 650ms 调 `lint.javascript`，Host 解析当前内容 + 本地 import，返回语法/语义诊断；客户端 `setModelMarkers(model,'ide-ts',markers)`。
  - 同时关闭 Monaco worker 诊断（`noSemanticValidation/noSyntaxValidation=true`），避免 dsh-app 自定义协议下 worker importScripts 失败产生重复/后台报错；补全仍由 worker 提供。
  - 模块解析失败码（2307/2792 等）忽略，并注入 Node 全局 shim（process/require/module/Buffer 等），否则 JS 文件会被 `Cannot find name process` 淹没。

## 0.15 诊断误报：只保留语法 + 未定义变量（1.3.118）

- 全量 `getSemanticDiagnostics` 在动态 JS/JSON 配置项目里误报极多：`lodash` 的 UMD 包报 2306 "File is not a module"、从 `config.json` 推断出的类型报 2339 "Property 'username' does not exist"、`node-uuid` 类型声明报 `v4` 不存在等等。用户看到的 3/19/45 行“语法错误”都是这类噪音。
- 策略：语法诊断（`getSyntacticDiagnostics`）全保留；语义诊断白名单 `2304/2552/2448/2454`（Cannot find name / Block-scoped variable before declaration 等），其余（2339、2306、模块解析类）不展示。
- 实测 `baiducomp/taskks.js` 从 4 条误报 → 0 条；回归测试覆盖“属性不存在不报”。

## 0.16 分割条拖拽不能每帧 setState（1.3.119）

- 现象：拖动左栏/聊天栏/终端高度拖沓。原因：`useSplitter` 的 mousemove 每帧 `setSize`，导致 `IdeApp` 整棵树（含 Monaco 容器、DSH ChatDock）反复 re-render，且聊天栏里的 DSH 原生浮层还要等下一次轮询才重定位。
- 方案：拖拽中只写目标元素自身的 width/height，用 rAF 合帧、不触发 React；松手时才 `setSize` 一次并写 localStorage。终端/Monaco 靠自己的 ResizeObserver 自适应；ChatDock 监听 `layout:resize` 事件逐帧重定位原生浮层。
- 不要往 `document.documentElement` 写 `--ide-w-explorer / --ide-w-chat / --ide-h-terminal`：根节点自定义属性变化会让整棵文档（含 Monaco/DSH）样式重算，且面板重挂载后根变量会覆盖 `var(--ide-*, 数值px)` 的 React state 回退值。组件尺寸走 `var(--ide-*, 数值px)`，`useLayoutEffect` 在首帧前同步目标元素尺寸，避免恢复持久化宽度时闪一下。

## 0.17 Cmd+点击跳转定义改回 Monaco 原生链路（1.3.120）

- 旧实现：自定义 DOM mousedown → 先 setPosition 再 `instance.getAction('editor.action.revealDefinition').run()`，但**没有先把光标移到点击位置**，native action 在旧光标处解析；失败后再走 Host 搜索兜底，导致“有时跳错、有时没反应、hover 还要等项目级搜索”。
- 新实现：
  - 用 `monaco.languages.registerDefinitionProvider` 给 JS/TS/Python 注册 provider；JS/TS 后端改用 **TypeScript LanguageService 的 `getDefinitionAtPosition`**（`host/ts-definition.js` / `code.tsDefinition`），不再用正则项目搜索（正则会出现同名函数跳到别的文件）；Python 用 pyright `lsp.definition`；
  - 用 `monaco.editor.registerEditorOpener` 把 Monaco 打开的 `file://` 位置转成 App 的 `editor:open-at`；
  - Cmd+点击只做「focus + setPosition(点击位置) + 触发原生 revealDefinition」，F12 同样走原生；多结果由 Monaco 原生 peek 处理；
  - 同时用 `setModeConfiguration({...mode, definitions:false})` 关掉 Monaco TS worker 自带的 definition provider，避免它和 Host 结果合并/跳错；
  - Cmd 悬停不再跑 Host 搜索，按住 Cmd 立即给当前单词下划线/手型，真正解析只在点击时发生。
- 注意：`ideRegisterDefinitionInfrastructure` 全局只注册一次（`G.__ideDefinitionInfra`），provider 内动态读 `G.projectRoot`，HMR/多窗口都复用。

## 0.18 ⌘+点击内置 API 跳到 TS lib（1.3.126）

- `parseInt` 这类系统 API 的定义在 `node_modules/typescript/lib/*.d.ts`，不在项目根内。旧 `code.tsDefinition` 把 root 外的定义全过滤掉，客户端拿不到结果；而旧兜底 `code.definition` 是正则项目搜索，会把 `parseInt` 当成普通单词，跳到项目里别的使用处（用户看到的“乱跳”）。
- 现在：`tsDefinition` 允许返回 TypeScript lib 内的定义（`external: true, absolutePath`）；Cmd+点击不再经过 Monaco 原生动作/正则兜底，直接调 `code.tsDefinition`：
  - 项目内定义 → `editor:open-at`；
  - 系统 lib → `editor:open-external`，App 调 `code.readTsLib` 以只读标签打开（`~typescript/lib.es5.d.ts`），编辑器 `readOnly=true`，保存/自动保存跳过。
- `code.readTsLib` 只允许读 `typescript/lib` 下的 `.d.ts/.ts/.js`，不是任意路径读取。

## 0.19 Monaco 原生功能审计（1.3.127）

用户质问「本项目外定义全过滤」后，逐项核对我们对 Monaco 原生行为的覆盖：

| 能力 | 状态 |
| --- | --- |
| JS/TS **F12 Go to Definition** | 1.3.121 曾用 `setModeConfiguration({definitions:false})` 关掉原生 TS DefinitionProvider，属于误伤；**1.3.127 已恢复**，F12 重新走 Monaco 原生 TS worker；系统 lib（parseInt 等）由 `registerEditorOpener` 转成只读 `~typescript/lib*.d.ts` 标签 |
| JS/TS **Cmd+点击** | Monaco standalone **本来就没有** VS Code 层的定义链接（tsMode 只注册 DefinitionProvider/Hover，不注册 LinkProvider）；所以必须自定义手势。现在 Cmd+点击直接走 Host TypeScript LanguageService（`code.tsDefinition`），不再经过原生动作/旧正则兜底，内置 API 也能跳 lib |
| JS/TS **diagnostics** | 1.3.117 起关闭 Monaco TS worker 诊断（`noSemanticValidation/noSyntaxValidation=true`），改用 Host tsc + 白名单语义错误（2304/2552/2448/2454）。这是**有意替换**：worker 诊断在 dsh-app 下不稳定，且动态 JS 项目全量语义诊断误报多（2339/2306）。若要恢复原生诊断，需同时接受这些误报 |
| AI Tab 补全 | 从来是自研（不是 Monaco 内置），用户要求移除，已删 |
| `automaticLayout` | 只在拖拽分割条期间临时关闭，松手恢复并 layout 一次（性能优化，不是功能删除） |
| 项目根白名单 | `ProjectRegistry` / `fs.read` 只允许项目内路径，这是文件读写安全限制；系统 TS lib 通过只读 `code.readTsLib` 单独放行 |
| minimap / overview ruler | 初始设计就关闭（视觉取舍），未改过 |

结论：真正误伤原生功能的是「TS DefinitionProvider 被禁用」和「项目外定义被过滤」，1.3.126/1.3.127 已修正；diagnostics 是有意替换，若要原生诊断需要接受误报或用更细的过滤。

## 0.20 Cmd+点击与 F12 统一（1.3.128）

- Monaco 的 F12 是内置 action：`editor.action.revealDefinition` → 查询所有 `registerDefinitionProvider` → 通过 `ICodeEditorService` + `registerEditorOpener` 打开。Cmd+点击不是 action，Monaco standalone 没有鼠标手势；`tsMode.js` 只注册 DefinitionProvider/Hover，不注册 LinkProvider（VS Code 的 Cmd+点击是 workbench 层另做的），所以鼠标事件必须自定义。
- 之前为了绕开不稳定的 TS worker，Cmd+点击走了 Host LanguageService 另一套解析，导致 F12 和 Cmd+点击行为不一致；1.3.123 恢复原生 TS DefinitionProvider 后，1.3.128 把 Cmd+点击改成：
  1. `focus()` + `setPosition(点击位置)`；
  2. 直接 `instance.getAction('editor.action.revealDefinition').run()`；
  3. 同一个 `registerEditorOpener` 打开项目文件或只读 `~typescript/lib*.d.ts`。
- 也就是说 Cmd+点击现在和 F12 **完全同一条代码路径**，不再有自己的解析/兜底。唯一的自定义只是「把鼠标事件翻译成这个 action」这一层。

## 0.21 诊断改用 ESLint（1.3.138）

- 之前 Host tsc 单文件 Program 不认识项目里自定义的全局变量，把业务里的 global 变量全报成未定义；Monaco 原生 worker 在桌面壳又不稳定。
- 现在 JS/JSX/MJS/CJS 用 ESLint：
  - 优先用项目自己的 ESLint（存在 `eslint.config.js` 时从项目 node_modules 加载）；
  - 否则用插件内置 ESLint 8 + `useEslintrc`，自动读取 `.eslintrc.*` / package.json `eslintConfig`；没有配置时用内置 `no-undef` 规则 + node/browser globals；
  - `.eslintrc` 里的 `globals` / `rules` / 插件会生效，自定义全局变量不再误报；
  - TS/TSX 仍走 Host tsc（ESLint 默认 parser 不解析 TS 语法）。
- Monaco 原生 worker 诊断关闭，避免同一错误双份 marker；Host lint 仍 debounce 650ms 更新。
- 项目示例 `.eslintrc.json`：
  ```json
  { "env": { "node": true, "browser": true, "es2022": true },
    "globals": { "myGlobal": "readonly" },
    "rules": { "no-undef": "error" } }
  ```

## 0.22 会话文件引用跳IDE编辑器（1.3.139）

- DSH 对话里的文件引用（MarkdownText 的 `fileMention`/`fileLink` 按钮、用户引用 chip）原生 onClick 调用的是 ChatView 的 `openFile`，它打开 `ctx.sidebarRight` 资源面板；在IDE 覆盖层下这个面板被挡住，所以点了“没反应”。
- 修复：ChatDock 停靠成功后，在**官方会话根节点**上挂 capture click 监听：
  - 命中 `button.fileMention / .fileLink / [data-ref-chip]`；
  - 从 `title`（完整路径）+ 文本（`xxx.js:165` / `#L165`）解析 path/line；
  - 调 Host `code.resolvePath` 把 basename/相对路径解析成项目内路径（优先当前目录、层级更浅）；
  - `editor:open-at` 打开IDE编辑器并定位，同时 preventDefault/stopPropagation 阻止 DSH 侧边栏打开；
  - `undock()`/根节点变化时移除监听。

## 0.23 文件树内拖放移动（本地热补丁，1.3.213 基线）

- 现状：资源管理器原本只有两套拖拽——`58b-drag-ref.js` 的 document 级捕获（把行拖进聊天输入框生成 `@引用`）和 Explorer 容器只接系统 `Files`（上传）。**树内把文件/文件夹拖到另一个目录行没有任何逻辑**，这正是「不支持拖动移动」的根因。
- 实现要点：
  - 行 `onDragStart` 写 `dragInfoRef.current = {path, isDir}` 并额外 `setData('application/x-dsh-explorer-move', ...)`；`58b` 的捕获式 dragstart 会同时写 `application/x-dsh-explorer-path`，两个载荷并存不冲突（引用仍能拖进输入框）。
  - 容器 `onDragOver` 先判 `dragInfoRef.current !== null` 走移动分支（`dropEffect='move'` + `setDropDir` 高亮 `data-drop`），否则保留原来的 `Files` 上传分支；最后才 `stopPropagation`，不能挡在 `58b` 之前否则引用插入失效——事实上 `58b` 是 capture 阶段，早于冒泡的 React 容器，顺序天然安全。
  - 落点只认行（`moveTargetDir`）：拖到空白处返回 `null` → `canDropInto` 拒绝，避免手滑把文件挪到项目根；上传仍用原来的 `dropTargetDir`（空白处回落 `selectedDir`）。两个函数必须并存，不能合并。
  - 合法性：不能拖进自己或自己的子目录；同名目标由 Host `fs.rename` 抛 `target-exists`（409）。
  - `58b` 的 `onDrop` 在原「松手位置不在输入框内」报错前必须先 return：命中行（`closest(ROW)`）或 `[data-ide-explorer]` 都算树内拖动，否则用户每次移动都会看到红色报错。
  - 成功后 `props.onMoved(from, to)`：`90-app.js` 要把 **tabs、`editorBuffersRef`（未保存缓冲）、`activePath`** 三者一起按 `from → to` 重映射（含子路径 `from + '/'` 前缀分支）。只改 tabs 会让 `<EditorPane>` 按新 path 找不到缓冲、Monaco model 也对不上（model 按绝对路径 URI 索引）。
  - 成功不弹 toast（遵循 0.8），失败走 `menuError` 错误条；文案键 `explorer.moveIntoItself` / `explorer.moveFailed`（字典在 `00-core.js` 的 DICT_ZH/DICT_EN，`locale/*.json` 只是元数据）。
- 验证：`node scripts/build-client.mjs` + `node --check client.js` + `selftest-client(100) / test-editor(51) / selftest-host(274)`；另有一次「有状态假 React + 真实临时目录」的模拟拖放脚本确认磁盘真 rename、`onMoved` 触发、拖进自身/子目录被拒。
- **风险**：这是直接改 `~/.dsh/profiles/desktop/node_modules/dsh-ide-code` 的热补丁，重装/升级插件会覆盖丢失。

## 0.24 保存流水线：显式 ⌘S 才整理+自检（本地热补丁，1.3.213 基线）

- 现状：格式化（⇧⌥F）与诊断（php -l / ESLint / 内嵌块）各自都能跑，但**保存动作本身什么也不做**——写坏了照样落盘，第二天才发现。全包 grep `formatOnSave` 零命中。
- 实现要点（三段在 `src/client/00-core.js` 的 `G.savePipeline`，接线在 `src/client/90-app.js`）：
  - **拆成两个函数是最关键的一步**：`saveFile(path, {content})` 只负责写盘，`saveFileWithPipeline(path)` 才是 ⌘S 入口。700ms 自动保存（`saveFileRef`）、批量替换前刷盘（`beforeSearchReplace`）、对比标签的 `saveCompareTab` **必须继续直连 `saveFile`**；只改三处显式入口（`ideShortcutHandlers.save`、`handleEditorSave`、编辑器内 Ctrl/Cmd+S 兜底）。否则 AI 写进来的半成品会被整篇重排、甚至被自检拦下，两边互相打架。
  - 顺序：`format.document` 整理 → `lint.javascript` + `lsp.diagnostics` + `embedded.diagnostics` 自检 → 只有 `severity === 1`（error）才短路写盘，**warning 一律放行**（`php -l` 之外的诊断噪声很大，拦住 warning 会让人关掉整个功能）。
  - 格式化失败（缺 parser、语法错）只跳过整理，**不拦保存**；诊断通道抛错同理。宁可漏检，也不能让 ⌘S 失效。
  - 被拦下时**不要往 `editorBuffersRef` 写整理后的文本**：缓冲一旦与 Monaco model 存两份不同文本，之后每次按键都会把旧文本又写回去。拦截只做「跳第一处 + 提示条」，内容原样留着。
  - **拦截必须让自动保存也停手**：只拦 ⌘S 是不够的，700ms 自动保存照样会把有语法错误的草稿写进磁盘。所以拦下时把 path 塞进 `pipelineBlockedRef`，自动保存循环里跳过它；用户再次 ⌘S（重新自检）或把流水线整段关掉时解除。反过来，⌘S 进入流水线时要先 `clearTimeout` 掉这个文件待触发的自动保存计时器，否则整理完还没写盘，计时器先把原文落了一次盘。
  - 写盘成功且整理改过文本时，必须 `G.bus.emit('editor:external-reload', {path, content})` 把同一份文本回灌 model。只 patch tab 不更新 model，下一次按键就会把未整理的旧文本写回磁盘。
  - **老项目首次整理会炸出巨大 diff**：`ideChangedLineCount()`（行级粗比对，不是 LCS）算出改动行数 ≥ `IDE_PIPELINE_PREVIEW_LINES`（200）且该文件没预览过时，先弹 `pipelinePreview` modal 说明「将改动 N 行 / 全文 M 行」，确认后才落盘并用 `markPreviewed()` 记进 localStorage（只留最近 300 条）。不弹这一步，第一次按 ⌘S 就能把一个文件变成上千行 diff。
  - **预览的「取消」必须是「跳过整理、按原文保存」**，不是「放弃保存」也不 markPreviewed：用户按过 ⌘S 就是要存盘；记成「已看过」则等于骗他以后每次都动他的文件。取消按钮的语义只有一种——这次别整理。
  - 开关存 localStorage 键 `ide-code:save-pipeline:v1`（`{format,lint}`，缺省全开），状态栏两个可点按钮直接切；坏 JSON 一律回落全开而不是崩。**不要**用 `G.mode` 判断（0. 那条坑）。
- **PHP 自检依赖 Docker，缺镜像时静默失效**：`host/lint.js` 的 `PHP_IMAGE` 默认 `php:8.1-cli`，本机可能只有 7.x；镜像缺失时 `runPhpLint` 判 125/126/127 后返回 `[]`，保存拦截形同虚设。所以 `G.savePipeline.dockerHint()` 每会话探一次 `lsp.status` 的 `docker.available`，不可用时用 `editor.pipelineDockerHint` 提示一次镜像名。
  - **提示要在 `saveFile` 之后挂**：`saveFile` 成功路径里有 `setBanner('')` 清空提示条，先挂提示会被当场抹掉，看起来像什么都没发生。
- 文案键：`editor.pipelineBlocked` / `pipelinePreviewTitle` / `pipelinePreviewBody` / `pipelinePreviewSubmit` / `pipelinePreviewCancel` / `pipelineDockerHint` / `pipelineLabel` / `pipelineStatFormat` / `pipelineStatLint` / `pipelineSaveAnyway` / `pipelineSaveAnywayHint` / `pipelineExisting` / `pipelinePreviewHint`（字典在 `00-core.js` 的 DICT_ZH/DICT_EN）。
- 验证：`node scripts/build-client.mjs` + `node --check client.js` + `selftest-client(100) / test-editor(67) / selftest-host(274)`；其中 `test-editor` 新增 16 条专门覆盖流水线（行数比对、开关读写、坏数据回落、预览去重、severity 过滤、三种语言各调哪几条路由、格式化失败不拦、缺 root/path 返回 null）。测试沙箱原先只把 `globalThis` 塞进 factory，而源码里 `localStorage` 是**裸标识符**，必须把它作为显式形参注入才测得到。
- **风险**：这是直接改 `~/.dsh/profiles/desktop/node_modules/dsh-ide-code` 的热补丁，重装/升级插件会覆盖丢失。

### 0.24.1 拦截口径：只拦「本次引入」（深测后重做，别再退回「有 error 就拦」）

- **原口径在真实项目里不可用**：只要文件里有任何 `severity === 1` 就拦，实测 ecm 项目 162 个 PHP 文件拦掉 **24 个（14.8%）**，绝大多数是文件本来就有的——`.phpstorm.meta.php` 的 `PHPSTORM_META\override()` 未定义（48 条）、模板里由 `include` 注入的变量（`P1008 Undefined variable`）、Swoft 注解与魔术属性。用户第一天就会把整个功能关掉。
- 现在的做法：**对磁盘原文也跑一遍同一套诊断，取差集**。
  - 只在新结果非空时才跑基线，干净文件不多付一次 intelephense；
  - 差集指纹**只用 message，不带行号**。带行号是错的：整理会把整篇重排，一条本来就有 `Undefined property '$params'.` 从 120 行挪到 137 行，就被判成新增。实测这一条就占掉剩下假阳性的一大半。
  - 同一条 message 出现多次时**按条数比**（`ideFreshErrors`）：原文有 3 条就放行 3 条，第 4 条才算新引入。既不怕行号漂移，也不会因为「以前有一条同类错误」而漏掉后续新增。
  - 放行的旧错误数目通过 `prepared.existing` 回给 UI，横幅提示 `editor.pipelineExisting`，用户知道「这些不是这次改坏的」。
- **豁免名单**（`IDE_PIPELINE_SKIP_PATTERNS`）：`.phpstorm.meta.php`、`vendor/`、`node_modules/`、`test/`、`tests/`（相对路径开头或中间任意位置）。这些文件写进去不会伤到运行中的站点，拦了只会制造噪声。
- **必须有出口**：被拦时横幅右侧挂「仍然保存」（`bannerAction` → `saveRegardless`），一次点击只跳过本次自检、整理照旧。真实项目里存在会长期报错的文件（if 分支里成对的标签、只被 IDE 认识的函数），没有出口等于把文件锁死。
  - `saveRegardless` 走 `prepare({skipLint: true})`，**不要**直接调 `saveFile`：那样会连整理一起跳过，用户点「仍然保存」期待的是整理后的文本落盘。
- 预览阈值同时改成 `changed >= 200 && changed >= 全文 30%`（原 40 行绝对量）。实测 161 个文件：只按 40 行判定会命中 111 个（69%，等于每个文件都弹），新口径 32 个（20%）。两者都可用 localStorage `ide-code:save-pipeline:limits:v1` 的 `{lines, ratio}` 覆盖，`lines: 0` 等于关掉预览。
- **intelephense 的「纯语法错」在 php 模板里不可信**：`php -l` 干净时它仍会报 `':' expected.` / `'}' expected.`，因为它把 `<script>` 里的 JS 一起解析，遇到 `window.x={list:"<?php echo base_url(...); ?>"}` 这种对象字面量就崩。实测格式化把 `base_url(...)` 拆成多行后必现（`resource/Recommendation/index.php` 等 7 个文件）。
  - 判据：`lint.javascript`（承载 `php -l`）零错误 **且** Docker 真的可用时，把 `lsp.diagnostics` 里匹配 `IDE_PIPELINE_SYNTAX_NOISE`（`expected\b` / `Unexpected` / `unexpected token` / `Parse error` / `syntax error` / `Declaration or statement` / `Unterminated`）。注意写成 `expected[.,]` 会漏掉收在末尾、不带标点的 `{ expected`，实测这一条就是剩下唯一的误拦的条目滤掉；语义错（`Undefined variable` / `Undefined property` / 未知类型）照收。
  - **必须先用 `dockerHint()` 确认 Docker 可用**：Docker 不可用时 `lint.javascript` 静默返回空诊断，看起来与「php -l 通过」一模一样，直接平移会把真语法错也放行。
- 验证：`test-editor` 里 8 条专门覆盖口径（只收 sev1、放行原有错误、行号漂移、同类多条计数、skipLint、豁免名单）。

### 0.24.2 内嵌块切段：一个字符级状态机，不要退回正则

- **`embeddedBlocks()` 原来的开标签正则 `/<(style|script)\b[^>]*>/iy` 会写坏文件**：`[^>]*>` 会停在开标签内 PHP 代码的 `?>` 上。`<script src="<?php echo config('uri_prefix'); ?>/plugins/global/plugins.bundle.js"></script>` 被算成 `start 18 / end 31`，`innerStart 66 > innerEnd 31`，之后 `content.slice(innerStart, innerEnd)` 取到空串拼回去，**PHP 段被复制两遍**，每格式化一次多一份。实测 ecm 项目 9 个文件非幂等（`resource/Common/js.php` 首轮 311 行 → 第二轮 338 行）。
- 现在的做法（`host/segments.js`）：
  - `scanOpenTagEnd(content, lt, limit)` 逐字符扫开标签，遇 `<? … ?>` 整段跳过（`<?xml` 不跳），遇未被引号包住的新 `<` 返回 -1 表示放弃该块；
  - `scanPhpEnd(content, start, limit)` 认 PHP 的字符串 / heredoc / nowdoc / 块注释；**`//` 与 `#` 行注释里的 `?>` 会真的结束 PHP 模式**（php 7.4 实测），所以行注释只看到行尾为止；
  - `phpRangesOf` + `subtractRanges` 取代朴素正则 `/<\?(?!xml)(?:php\b|=)?[\s\S]*?(?:\?>|$)/gi`（那个不认字符串里的 `?>`，`test/Contract/*.php` 里 7 个文件的段边界是错的）；
  - `embeddedBlocksOutsidePhp` 的 `findCloseTag` limit 用**整篇长度**，不再用单个 HTML 段的末端 —— 用段末端时永远找不到跨 PHP 段的 `</script>`，实测 16 个块被截断。
- **块边界修对之后暴露的新问题：Prettier `parser:'html'` 对内层含跨行 PHP 的 `<script>` 不幂等**。`overview.php` 第 112 行 `window.recommendationStatisticsConfig` 每格式化一次缩进 +2，连跑 8 遍 0→2→…→16 无上限。纯 JS 块幂等、整篇 php parser 也幂等，只有 html parser 这一环累积。所以 `formatOneBlock` 里 `inner.includes('<?')` 就整块原样返回 —— 代价是这类块不做 HTML/JS 缩进整理，换个绝对幂等。
- 效果：内嵌诊断的 HTML `unclosedTag` 假阳性从 **17 个文件降到 2 个**（`resource/Common/topbar.php` 的 if 分支里成对标签、`resource/login.php` 少一个 `</div>`，都是文件本身的问题）；js/css 段若落在「含 PHP 的内嵌块」里一律跳过诊断（掩码残片会报 `css-lcurlyexpected`、`Unterminated string literal`）。
- 回归：`selftest-host` 有 7 条切段用例（普通块、PHP 字符串里的标签、带 PHP 属性的开标签、HTML 注释、区间不重叠、`maskOf` 长度不变）。

### 0.24.3 性能：三笔可省的钱

- **`php -l` 改常驻容器**：`docker run --rm` 每次 0.25–0.28s，`docker exec` 到常驻容器 0.16–0.17s（省 37%，首次 0.84s→0.22s）；去掉多余的 `inspect` 复核后实测 180ms→50ms。容器名 `ide-php-lint`（可用 `IDE_PHP_CONTAINER` 覆盖），`--network none --memory 256m` 照旧；`process.once('exit')` 里 `docker rm -f` 收尾（`--rm` 只管容器自己退出，不管 Host 进程消失）。起不来时自动回落 `docker run`，行为与以前一致。
- **`lsp.diagnostics` 不再对「内容没变」白等 4s**：`context.changed === true` 才等满 4000ms，否则 1200ms。实测干净文件连查 5 次会出现一次 4004ms 打满，就是在等一个不会来的推送。
- **intelephense 预热**已在 `20-editor.js:3422` 打开 PHP 文件时调 `lsp.warm`（`IDE_LSP_WARMED` 每 root 一次）。**不要**在 `G.savePipeline.prepare` 里再预热一次：那是保存路径，等索引会把 ⌘S 卡成秒级。

### 0.24.4 基线是磁盘原文，不是编辑器缓冲（否则流水线在最该拦的时候不拦）

- **症状**：手打一个语法错再按 ⌘S，流水线放行。实测 `<?php function x( {` → 整理失败回落原文 → `current` 与 `baseline` 完全相同 → 差集把两条错全当「既有」放行。
- **根因**：`prepare()` 早期拿 `input.content`（编辑器缓冲）**同时**当格式化输入和差集基线。缓冲里已经含用户刚敲的改动，等于拿自己跟自己比；整理失败时 `content === original`，差集恒为空。
- **修法**：`prepare` 新增 `input.baseline`，调用方传 `tab.savedContent`（上次落盘内容）。`changedLines` 也改成按 `baseline → content` 算 —— 预览要提示的是「这次落盘会让文件变多少」，不是「整理把刚敲的几行重排了多少」。
- 不传 `baseline` 时退回缓冲（不比以前差），所以老调用点不会崩。
- 验证：`test-editor` 有两条（`prepare 用 baseline 当基线，不是缓冲`、`prepare 不传 baseline 时退回缓冲`）。

### 0.24.5 基线结果必须缓存，且缓存键要带 Docker 可用性

- **为什么必须缓存**：intelephense 每个文档只保留「最后一次」诊断推送（`syncDocument` 语义），正文与基线**交替**调用时双方互相顶掉，每轮都掉回冷分析。实测同一文件两份文本交替：`689ms / 1133ms` → `1104 / 1093` → `1102 / 1100`，三轮都没降下来。客户端缓存历史上文后，第二次保存省掉整段基线开销（`p94.mjs`：`save#0 baseline MISS 1112ms` → `save#1/#2 baseline HIT`）。
- `ideBaselineCache` 上限 40 条（`IDE_BASELINE_CACHE_LIMIT`），满了**淘汰最旧一条**，不要 `clear()` 全清 —— 全清会让下一轮又全冷。
- 键是 `root + path + language + 文本指纹 + lintOn + dockerOn`，文本指纹用 `createHashHint()`（长度 + 头 64 字 + 尾 32 字），别把整份原文塞进键里。**`dockerOn` 必须进键**：Docker 不可用时 `php -l` 静默返回空，与「真的干净」同形但含义不同，串了会复用错基线。
- `savePipeline.write()` 里要 `ideBaselineCache.clear()`：开关一变，诊断口径就变。
- 验证：`test-editor` 有 4 条（缓存命中、上限淘汰、`write()` 清缓存、键区分 Docker 可用性）。

### 0.24.6 其余三处小修（都在同一次深测里查出来的）

- **`writePreviewPrefs` 曾是死代码**：定义了但 `src/client/` 零调用点，阈值只能手动改 localStorage。现在接到状态栏第三个按钮（显示 `${lines}/${ratio}%`），点开 `pipelineLimits` 弹窗改，带「恢复默认」。`lines: 0` 是关掉预览，必须当合法值接受，不能当非法值回落成 200。
- **缓存满了不要 `clear()`**：`host/lint.js` 的 `phpCache` 与 `host/embedded.js` 的 `embeddedCache` 原来满 200/100 条就全清，写满瞬间掉到零命中。改成删最旧一条。
- **常驻容器的孤儿清理**：`process.once('exit')` 在 Host 崩掉时不执行，`ide-php-lint` 会活到 `sleep 3600` 结束。给容器打 `--label ide=php-lint`，`ensurePhpContainer()` 首次启动前 `docker ps -aq --filter label=…` 拿 id 再 `docker rm -f`（按 id 不按名字，避免误伤用户自己的容器）。

## 0.25 第五轮深度测试：五处硬伤（本地热补丁，1.3.215 基线）

这一轮只打自家新增的 5 个 host 模块（`format` / `embedded` / `emmet` / `assist` / `segments`）的 17 条路由，开的是对抗性输入而不是正常路径。五处都是「正常用法碰不到、换个输入就现形」的类型，回归全部写进 `scripts/selftest-host.mjs` 的「深度测试回归」小节（19 + 6 条）。

### 0.25.1 `format.prepare` 少了路径越界校验（安全，三条路由口径不一致）

- **现象**：`format.document({ root, path: '../outside.php' })` 正常返回格式化结果，文件在项目根之外。
- **根因**：`host/format.js` 的 `prepare()` 只做 `resolve(project.root, rawPath)`，没有越界断言；同一件事 `host/embedded.js:223` 的 `prepare()` 有 `if (!inside(root, absolute)) throw new ApiError('path-outside', ...)`，`host/assist.js:441/581` 也有 `rel.startsWith('..' + sep)` 检查。三个模块各自的 `prepare` 是复制出来的，校验漏在了最新的一份上。
- **修法**：`prepare()` 返回前补
  `const rel = relative(project.root, absolute); if (isAbsolute(rel) || rel === '..' || rel.startsWith(\`..${sep}\`)) throw new ApiError('path-outside', '路径超出项目范围', 403)`。
  `format.range` 共用 `prepare`，一处修两处生效。
- **教训**：这类「每个模块一份 prepare」的复制，新增模块时最容易漏掉安全断言。以后再复制这份模板，先对齐 `embedded` 那份（它是校验最全的基准）。

### 0.25.2 `kindAt()` 段边界归属错了，内嵌块第一个字符不吃补全

- **现象**：`.php` 里 `<style>df</style>`，光标贴在 `df` 的第一个字符（即 `<style>` 后面）按 Tab 不展开 CSS；把光标挪到 `d` 后面（offset 9）就正常出 `display: flex;`。同一处 CSS 补全、悬停也全空。
- **根因**：段区间是**左闭右开**（`pushSegment(list, kind, start, end)`、`host/segments.js` 全程按这个语义），但 `kindAt()` 判的是 `if (offset <= segment.end) return segment.kind`。offset 落在段尾（== 下一段段首）时就返回了**上一段**的 kind。`<style>df</style>` 切成 `[html 0-7][css 7-9][html 9-17]`，`kindAt(7)` 返回 `html`。
- **修法**（不是简单把 `<=` 改 `<`，那样 `df|</style>` 会退化回 html）：边界单独判——落到段尾时看下一段是谁，下一段是内嵌段（css/js）就归下一段，是 html 或没有下一段就留在当前段。
  ```
  if (offset < segment.end) return segment.kind
  if (offset === segment.end) {
    const next = segments[index + 1]
    if (next === undefined || next.kind === 'html') return segment.kind
    return next.kind
  }
  ```
  同源修改 `host/embedded.js` 的 `contextOf()` 取 lang 的匹配：先按 `[start, end)` 找段，落空（光标正好在段尾）再按 `=== end` 兜底，与 `kindAt` 的归属口径对齐。
- **影响面**：`host/emmet.js` 的 `expand` 与 `host/embedded.js` 的 `contextOf` 两个调用点，即所有「光标落在内嵌块第一个字符」的补全 / 展开 / 悬停。
- **回归**：贴 `<style>`、贴 `</style>`、开标签后一个字符三处都判 css；贴 `</style>` 仍能展开 CSS。

### 0.25.3 `wrapNewParensActions()` 在字符串/注释里误报快捷修复（会改坏代码）

- **现象**：`$msg = "call new Foo()->bar()";` 和 `// new Foo()->bar() 是旧的写法` 都会产出「给 new 表达式加括号：(new Foo())」的 quickfix。用户一点，字符串内容和注释就被改了。
- **根因**：`host/assist.js` 那个正则 `/(?<!\()\bnew\s+([A-Za-z_\\][\w\\]*)\s*(\([^()]*\))?\s*->/g` 直接在全文上裸跑，完全不看上下文。同文件其它检查（括号配对、未使用 use）都走了 `commentedLines()` / `skipQuoted()`，只有这一处忘了。
- **修法**：新增 `maskNonCode(content)`——用 `content.split('')` 逐码元处理（**不要**用 `Array.from`，emoji 会变成单个代理对，偏移与编辑器对不上），把 `//`、`#`、`/* */`、单双引号区间替换成空格并保留换行，偏移严格不变。正则扫掩码、命中后再回原文 `content.slice(...)` 取字面。
- **回归**：字符串 / 行注释 / 块注释里的 `new` 不报；真实表达式仍报；混合场景只报真实那处。

### 0.25.4 Emmet 空文档报「不支持该语言」

- **现象**：新建的空 HTML 文件里按 Tab，弹「不支持 Emmet 缩写的语言：html」。`'   '`（纯空白）却正常返回 `no-abbreviation`，两个口径不一致。
- **根因**：`host/emmet.js` 的判断是 `syntaxOf(language) === null && segmentsOf(content, language).length === 0` → 报 `unsupported-language`。空内容切不出段，模板语言（html/php/vue/svelte）的语法又完全由段决定，于是空文档必然命中这条。
- **修法**：`content === ''` 且语言是模板语言时，直接返回 `{ content: null, abbreviation: null, start: offset, end: offset, segment: null, reason: 'empty-document' }`；同时把 `bad-offset` 校验**前移**到语言判断之前（越界是入参错误，不该被语言错误盖掉）。
- **回归**：html/php/vue/svelte 四种空文档都是 `empty-document`；非空的不支持语言仍报错；越界仍是 `bad-offset`。

### 0.25.5 以数字开头的「缩写」被当标签展开

- **现象**：`const a = 1` 光标在末尾按 Tab 展开成 `<1></1>`；html 里 `1.5` 变成 `<1 class="5">`。
- **根因**：`plausibleMarkup()` 的启发式 `ABBREVIATION_HINTS = /[>+^*)][\s\S]*|[*.#$\[\]{}|@]|:|\d/` 里那个 `\d`。它是为了 `div*3` / `h2` / `w100` 这类带数字的合法缩写，但裸 `1` 也命中。
- **修法**：加 `if (/^\d/.test(abbreviation)) return false`——合法 markup 缩写都以字母或 `!` 开头，数字打头的一律不展开。`div*3` / `h2` / `ul>li` / `a.b` / CSS `w100` 全部不受影响。
- **回归**：`1` / `1.5` 不展开；`div*3` / `h2` / `w100` 仍展开。

### 0.25.6 一条已知限制（**未修**，别当 bug 再查一遍）

- CSS 字符串里含 `</style>`（`<style>.a::after{content:"</style>"}</style>`）时格式化报 `format-failed: Unexpected closing tag "style"`。根因是块边界扫描用正则找 `</style>`，不认 CSS 字符串。真实项目里这种写法罕见（要同时满足「在 CSS 里写 HTML 注释体」），改块扫描的风险高于收益，**按限制记录**。真踩到的话：先把字符串拆出去格式化，或临时改文件扩展名绕开内嵌块展开。

## 1. 弹窗/菜单层级：只有一个正确做法（反复踩过多次，最终定案）

**现象**：弹窗被右侧「IDE AI」聊天栏压住、只显示一半、关闭按钮点不到；或者反过来把官方设置/会话弹窗盖住。

**根因**：IDE编程界面在 `.ide-overlay-root`（z-index:1）这个层叠上下文里；右侧停靠的官方会话根节点是 body 级
`position:fixed; z-index:2147483040`。任何渲染在 root 内部的弹窗/菜单，z-index 写多大都出不了 root 的上下文，
必然被会话盖住。

**定案（不要再发明新写法）**：

1. 所有浮层（modal / 菜单 / 列表 / 确认框）一律用 `G.portal(node)` 渲染到 `#ide-portal-root`（body 级，官方同款 portal 机制）；
   - 新增浮层时**必须**用 `G.portal(...)` 包裹，否则一定踩坑；
   - 模块内联菜单（`50-panels.js` 的 `.ide-menu`）已经全部 portal，坐标本来就是 client 坐标 + `position:fixed`。
2. 层级契约（见 `00-core.js` 注释，按顺序递增）：
   - `1`：`.ide-overlay-root`（IDE 本体）
   - `2147483040`：右侧停靠会话
   - `2147483050`：桌宠
   - `2147483060`：官方 DSH 菜单/弹窗（`html[data-ide] [role=...]` 规则）
   - `2147483100`：`#ide-portal-root`（IDE所有弹窗/菜单）
   - `2147483200`：toast
3. 官方弹窗打开时（`59-dialog-layer.js` 检测 body 级 `[role=dialog][aria-modal=true]`）：
   `html[data-ide-external-modal]` 把停靠会话降到 2、`#ide-portal-root` 降到 1，保证官方弹窗永远在最上面。
4. **禁止**：抬高 `.ide-overlay-root` 或它的祖先来做层级修正（历史补丁，已删除，最容易造成“弹窗层级混乱”）。

**人工验收方式**：改完层级后，在有右侧会话、且 IDE 里有打开文件的情况下，逐一点一遍：
资源管理器右键菜单 / Git 菜单 / 切换会话 / 工作区切换 / 设置弹窗，确认都能完整显示、能点、能关。


### 1.1 portal 弹窗必须自带主题变量（易漏，表现为“弹窗像一层空蒙层”）

- 现象：弹窗打开后，弹窗区域只看到变暗的遮罩、面板内容是透明的，像整个屏幕盖了一层膜。
- 原因：弹窗被 portal 到 `#ide-portal-root`（body 层），**拿不到 `.ide-root` 上定义/内联的 `--ide-*` 主题变量**
  （包括 60-dock 写入的固色变量），于是 `background:var(--ide-solid-layer2, ...)` 解析失败 → 背景透明。
- 修法（已做）：
  1. `#ide-portal-root` 在 CSS 里补一套完整的 `--ide-*` 变量（带 `--dsw-*` 和固色回退）；
  2. `60-dock.js` 的 `applyPalette` 把 `--ide-solid-*` 同步写入 portal host；
  3. 新增/修改弹窗时，样式尽量只依赖这套变量，不要假设能继承 `.ide-root` 的其它属性。

## 3. Monaco worker：dsh-app:// 下不能 importScripts 相对路径

- 现象：Git diff 永远没有红绿、`getLineChanges()` 一直为空；
- 原因：页面源是 `dsh-app://`，Monaco 默认 blob worker 里 `importScripts('/ide-code/...')` 是非法 URL；
- 修法：worker 用同源 `vendor/monaco/vs/worker-bootstrap.js` 作为入口，里面只做
  `MonacoEnvironment.baseUrl` + `importScripts(workerMain.js)`；**不要**先加载 AMD `loader.js`（模块系统冲突）。

## 资源管理器外部文件变化（1.3.59 修复）

问题：在 Finder/终端里新建/删除文件后切回IDE编程，资源管理器不显示；点右上角刷新也只刷新根目录，
展开的子目录里新建的文件仍然看不到。

原因：刷新按钮只调用 `loadDir('')`（根目录），没有刷新已经展开/加载过的子目录；
切换回窗口时也不会自动刷新。

修复：
- 刷新按钮改为 `refreshAll()`：重读「根目录 + 所有已加载目录」；
- 窗口 `focus` / `visibilitychange`（可见）时防抖 180ms 自动 `refreshAll()`，从 Finder 切回来无需手动刷新。

## AI 改代码后 Git/资源管理器标识不刷新（1.3.61 修复）

问题：AI（或任何外部进程）改了文件后，Git 面板和资源管理器的修改标识要手动点一下 Git 按钮才出现。
原因：之前只在「本插件自己的操作」（保存、新建、删除、切换面板）后刷新 git 状态；
AI 是通过 Host 工具直接写盘，客户端收不到任何通知。

修复：窗口可见时每 3.5s 轮询一次 `git.status`，计算「分支 + changes 路径/状态」签名，
签名变化就自动刷新 Git 面板和资源管理器；非 Git 项目每 6s 静默重读已加载目录。
窗口 focus / visibilitychange 时也会立即刷新一次。

## 全局搜索（1.3.62 新增）

- Host 侧新增 `fs.search`：Git 项目先用 `git ls-files -z --cached --others --exclude-standard` 拿文件清单（快、尊重 .gitignore、含未跟踪文件），非 Git 项目才目录遍历（BFS，跳过 node_modules/dist/.venv 等，明显二进制扩展名直接跳过）。
- 搜索有时限（12s）与扫描上限（默认 20000 文件 / 500 命中 / 200 文件），超出返回 `truncated: true`，UI 会提示「结果过多已截断」。
- 结果行带 `line/column/start/end/text`，前端高亮 `start..end`；点击结果通过 `G.bus 'editor:reveal'` 让 Monaco 跳到对应行列（tab 切换未完成时事件先存到 `pendingRevealRef`）。
- **坑**：往 `G.CSS` 模板里加规则时一定插在完整规则之后。曾把搜索样式插进 `.ide-explorer-notice{...}` 规则中间，CSS nesting 把整块样式变成后代选择器，面板渲染成原生输入框。插入后检查 `client.js` 里 `.ide-explorer-notice{...}` 的闭合括号是否在搜索块之前。

## 全局替换（1.3.63 新增）

- Host 侧 `fs.replace`：与 `fs.search` 共用 `listProjectCandidates`（Git 项目 `git ls-files`，非 Git BFS 遍历）；按 query 构造正则（字面量走 `escapeRegExp` + 函数 replacer 保持 `$` 字面量，正则模式支持 `$1` 分组），只写内容确实变化的文件。
- 正则模式禁止「能匹配空字符串」的表达式（如 `a*`），否则会在每个字符间插入替换文本。
- 替换前客户端先 `beforeSearchReplace`：flush 编辑器缓冲 + 保存所有脏标签，避免磁盘旧内容覆盖用户输入；替换后 `onSearchFilesChanged` 重新读盘并 patch 已打开标签、刷新目录/Git。
- 前端替换入口在搜索输入框右侧 chevron：展开后出现替换输入、`全部替换`、每个文件头部的单文件替换铅笔按钮；全部替换需要一次内联确认（直接写盘，编辑器撤销无效）。
