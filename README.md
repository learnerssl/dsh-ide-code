<p align="center">
  <img src="docs/icon-180.png" width="104" height="104" alt="IDE编程 图标">
</p>

<h1 align="center">IDE编程 · AI 辅助</h1>

<p align="center"><b>充分、合理、克制地运用 AI。</b><br>
在 DeepSeek Harness 里一键进入 VS Code 风格 IDE：左手编辑器、文件树与终端，右手就是当前 DSH 会话；它改了什么、跑了什么、什么时候等你确认，都在眼前。</p>

<p align="center">
  <img alt="npm version" src="https://img.shields.io/npm/v/dsh-ide-code">
  <img alt="DSH" src="https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.1-4fa8ff">
  <img alt="tests" src="https://img.shields.io/badge/tests-445%20%2F%20549%20%2F%2024%20%2F%20129-63f5c9">
  <img alt="license" src="https://img.shields.io/npm/l/dsh-ide-code">
</p>

## 快速开始

```sh
# 桌面端：--profile 后面填 ~/.dsh/profiles 下的 profile 目录名（常见为 desktop）
dsh plugin --profile desktop add dsh-ide-code@2.0.1
# 浏览器版 dsh web
dsh plugin --profile web add dsh-ide-code@2.0.1
```

装完重启 DSH，在工作区行的「…」菜单里点 **IDE编程**。也可以在 DSH 插件市场的「发现」里搜 `dsh-ide-code` 一键安装。

> 写死版本号可确保装到指定版本，不受市场 / pnpm 发布等待期影响；升级时换成目标版本号重跑即可。

## 目录

- [快速开始](#快速开始) · [这是什么](#这是什么) · [特性一览](#特性一览) · [安装](#安装) · [功能](#功能) · [更新日志](#更新日志) · [发布](#发布维护者) · [开发](#开发) · [License](#license) · [作者的话](#作者的话给程序员的几点忠告)

## 这是什么

一个 DSH 插件。点工作区行「…」菜单里的 **IDE编程** 后，主面板切换成一个三栏 IDE：

- **左**：活动栏 + 资源管理器 / 全局搜索 / 源代码管理 / SSH / 终端；
- **中**：Monaco 编辑器（标签页、面包屑、状态栏、两文件对比、Git diff、⌘+点击/F12 跳转定义；Markdown 支持「预览 / 源码」切换，图片与 PDF 直接在编辑器里预览，点一下切 1:1；系统内置 API 如 `parseInt` 会打开 TypeScript lib 的只读标签；会话里的文件引用 chip 点击直接跳到IDE编程 编辑器对应行）；
- **右**：**官方 DSH 会话面板原样停靠** —— 工具调用、自动读写文件、审批弹窗、斜杠命令、上下文引用、会话历史都还在。

从哪个工作区点进来，IDE 就打开哪个工作区，右侧也自动是你在这个工作区正在聊的那个会话。

## 特性一览

| 能力 | 一句话 |
| --- | --- |
| 编辑器 | Monaco 全量体验：多标签、面包屑、状态栏、两文件对比、Git diff、⌘+点击 / F12 跳转定义，Markdown 预览 / 源码切换，图片与 PDF 直接预览 |
| 代码智能 | 20 种语言有语义服务（JS / TS 用编辑器内置，PHP / Python 首次使用联网懒装，Go / Java / Rust / C/C++ / C# / Kotlin / Swift / Ruby / Lua / Dart / SQL / Shell / YAML / TOML / Objective-C 用本机语言服务器）；28 种语言可格式化（Prettier 12 种 + 12 种外部工具 + 4 种语言服务兜底） |
| 搜索与替换 | 全项目文本搜索（尊重 `.gitignore`），正则、包含/排除 glob、按文件 / 按行替换、单条忽略 |
| 保存流水线 | ⌘S 依次「整理 → 自检 → 写盘」，只拦本次引入的错误；自动保存默认直连，可开启「自动保存时整理/自检」，AI 写盘一律直连 |
| Git 与终端 | 状态 / 暂存 / 提交 / 撤销上次提交、冲突三选一，分支重命名 / 删除，stash 暂存 / 弹出 / 丢弃；xterm 多会话终端 + 终端内查找（`⌘F` / `Ctrl+F`）+ SSH 配置读取 |
| AI 协作 | 右侧原样停靠官方会话面板：工具调用、写文件、审批弹窗、选区引用、diff 标签页都在眼前 |

### 语言能力矩阵

<!-- LANGUAGE_MATRIX:START -->

> 由 `node scripts/sync-language-docs.mjs` 从 `shared/languages.js` 生成，勿手改。
> 「诊断」表示该语言已接入对应的诊断通道；外部语言服务器 / 格式化器需本机已安装，缺失时状态栏会提示，不会静默假装可用。

| 语言 | 语义服务（LSP） | 诊断 | 格式化 | Emmet | 跳转定义 |
| --- | --- | --- | --- | --- | --- |
| JavaScript | 内置 TypeScript | ✓ | Prettier（随包） | ✓ | ✓ |
| TypeScript | 内置 TypeScript | ✓ | Prettier（随包） | ✓ | ✓ |
| PHP | `intelephense`（懒装，首用联网补装） | ✓ | Prettier（随包） | ✓ | ✓ |
| Python | `pyright`（懒装，首用联网补装） | ✓ | `ruff`（外部） | — | ✓ |
| JSON | — | — | Prettier（随包） | — | — |
| CSS | — | — | Prettier（随包） | ✓ | — |
| SCSS | — | — | Prettier（随包） | ✓ | — |
| Less | — | — | Prettier（随包） | ✓ | — |
| HTML | — | ✓ | Prettier（随包） | ✓ | — |
| Vue | — | ✓ | Prettier（随包） | ✓ | — |
| Svelte | — | ✓ | Prettier（随包） | ✓ | — |
| Astro | — | ✓ | — | ✓ | — |
| Markdown | — | — | Prettier（随包） | — | — |
| YAML | `yaml`（外部） | ✓ | Prettier（随包） | — | ✓ |
| TOML | `taplo`（外部） | ✓ | `taplo`（外部） | — | ✓ |
| Objective-C | `clangd`（外部） | ✓ | `clang-format`（外部） | — | ✓ |
| Go | `gopls`（外部） | ✓ | `gofmt`（外部） | — | ✓ |
| Java | `jdtls`（外部） | ✓ | `google-java-format`（外部） | — | ✓ |
| Rust | `rust-analyzer`（外部） | ✓ | `rustfmt`（外部） | — | ✓ |
| C | `clangd`（外部） | ✓ | `clang-format`（外部） | — | ✓ |
| C++ | `clangd`（外部） | ✓ | `clang-format`（外部） | — | ✓ |
| C# | `csharp-ls`（外部） | ✓ | LSP 兜底 | — | ✓ |
| Kotlin | `kotlin-language-server`（外部） | ✓ | `ktlint`（外部） | — | ✓ |
| Swift | `sourcekit-lsp`（外部） | ✓ | `swift-format`（外部） | — | ✓ |
| Ruby | `solargraph`（外部） | ✓ | LSP 兜底 | — | ✓ |
| Lua | `lua-language-server`（外部） | ✓ | `stylua`（外部） | — | ✓ |
| Dart | `dart`（外部） | ✓ | LSP 兜底 | — | ✓ |
| SQL | `sqls`（外部） | ✓ | LSP 兜底 | — | ✓ |
| Shell | `bash-language-server`（外部） | ✓ | `shfmt`（外部） | — | ✓ |

<!-- LANGUAGE_MATRIX:END -->

## 安装

插件市场（DSH 桌面端：设置 → 插件 → 发现，搜索 `dsh-ide-code`）或命令行：

```sh
# 桌面端
dsh plugin --profile desktop add dsh-ide-code@2.0.1
# 浏览器版 dsh web
dsh plugin --profile web add dsh-ide-code@2.0.1
```

- `--profile` 后面是 `~/.dsh/profiles` 下的 profile 目录名，按你的实际安装填（常见为 `desktop` 或 `web`）。
- 新版发布 24 小时内，市场可能因发布等待期仍提供旧版；要立刻装新版就写死版本号（如上）。
- 装完重启 DSH。

本包与任何同样占用 `/ide-code/*` 路由的插件不能同时启用（DSH 会报 duplicate route），如已安装请先卸载：

```sh
# 从本地目录安装本仓库（先 npm install 装运行时依赖）
cd dsh-ide-code && npm install --omit=dev
# 然后在 DSH 桌面端 / dsh web 的 插件 → 添加插件 里选这个目录
```

也可以 `npm pack` 出 tarball 后用 `dsh plugin --profile desktop add ./dsh-ide-code-2.0.1.tgz` 安装（版本号按实际产物替换）。

要求：DeepSeek Harness **0.3.0-rc.1** 及以上（本包 `engines.dsh` 已声明）；支持桌面端与浏览器里的 `dsh web`。

从 1.19.9 起，语言服务器（PHP 的 `intelephense`、Python 的 `pyright`）不再随插件预装：它们现在放在 `devDependencies`，安装时只占约 120MB。第一次打开 PHP/Python 文件时，Host 会自动 `npm install` 补装（需联网，约 20–60s）；离线时这次补装会失败：请求返回 `lsp-install-failed`（含失败原因、手动 `npm install --prefix <状态目录> <服务名>` 命令与诊断日志路径），状态栏提示同时列出上次失败原因，联网后重开文件即可。补装与索引缓存在 `~/.dsh/ide-code/`（可用 `IDE_CODE_LSP_HOME` 改路径），升级插件不会清掉它们。改用户配置里 `lsp.php` / `lsp.python` 的 `command` 可直接用系统命令，跳过补装。

## 功能

### 入口与工作区

- **系统「打开方式」（macOS / Windows，安装插件自动注册）**：插件首次加载会在 `~/Applications` 生成并注册一个「IDE编程」打开器（Host 监听打开请求并通过 SSE 推送，不做文件轮询）；之后右键 `.md` / `.php` / `.html` / `.txt` / 常见代码文件 →「打开方式」会出现「IDE编程」，点击自动唤起 DSH、进入经典IDE编程 IDE，并把工作区设为文件所在目录、打开该文件。系统默认打开方式仍需你在 Finder / 资源管理器里手动确认一次。
  - Windows：在 `%LOCALAPPDATA%\IdeCodeOpen` 生成 PowerShell 启动脚本，并向当前用户注册表写入右键菜单项「IDE编程」（`HKCU\Software\Classes\*\shell`，不需要管理员权限、不改默认打开方式）；`dsh://` 协议唤起 DSH，与 macOS 走同一套 pending 流程。Linux 仍不支持。
- 工作区行的 **「…」菜单** 里有「IDE编程」（第二项），点它进入 IDE；
- **经典界面聊天右上角工具区多了「IDE编程」文本入口**（在头像菜单左侧的空位，和「智能体团队」同款 link 样式）：点击直接进入 IDE，并打开当前聊天所在的工作区，不用先打开工作区菜单；
- 从哪个工作区点进来，就打开哪个工作区的IDE编程；
- IDE 左上角可切换工作区 / 新建工作区；退出只有一个入口：标题栏右上角 **「返回经典模式」**。

### 编辑器

- Monaco 编辑器（离线随包分发，无需联网下载）；Monaco 自带 81 种语言全部映射（ABAP、Apex、Clojure、Elixir、F#、GraphQL、HCL/Terraform、Julia、Objective-C、Pascal、Perl、Protobuf、R、RST、Scheme、Solidity、SystemVerilog/Verilog、Tcl、TypeSpec、VB、WGSL、Bicep、Batch、CoffeeScript、Cypher、DAX、Logstash/ECL、MIPS、Power Query、Q#、Redis、SPARQL、Structured Text、Modula-3、ATS、Pony 系列等）；
- **HTML 模板语法高亮**：EJS / Eta、ERB、Nunjucks / Jinja2（`.njk/.nunjucks/.jinja/.jinja2/.j2`）、Blade（`.blade.php`）、Haml、Slim，以及 Monaco 内置的 Handlebars / Mustache / Pug / Twig / Liquid / Razor / FreeMarker；扩展名自动识别；
- 多标签、按扩展名语法高亮、面包屑、状态栏（分支 / 行列 / 保存状态）；
- **标签与光标恢复**：重启 DSH 或切回某个工作区时，自动恢复该工作区上次打开的普通文件标签、当前标签和光标行列。只恢复磁盘上仍存在的文件，不恢复已关闭的 diff/提交视图；切工作区前仍会先尽力保存已修改文件，写不进去的内容另由本地草稿备份保护（见下）；
- **编辑器显示设置（状态栏 `Aa NN`）**：字号（10–24）、自动换行、Tab 宽度（自动 / 2 / 4 / 8）在状态栏点开就能改，偏好存本机 localStorage、不写项目文件；保存后立即套到已打开的编辑器与 Git diff 视图，Tab 宽度同时写回 Monaco model（当前文件马上按新缩进重排，不用关标签）。选「自动」时保持原来的行为：按语言默认缩进 + 文件内容探测；
- **JS/TS 实时诊断**：JS 用项目自己的 **ESLint**（自动读取 `.eslintrc.*` / `eslint.config.js` / package.json 的 eslintConfig，`globals` 里声明的全局变量不会误报；没有配置时用内置默认规则 `no-undef`）；TS 用 Host TypeScript 编译器兜底；Monaco 的自动缩进/括号引号自动闭合保持开启；
- **PHP 语法诊断**：`.php` / `.phtml` / `.ctp` 编辑停手 650ms 后在 Host 侧跑 `php -l`，语法错误按行标红并计入状态栏问题数。本机通常没有 PHP，实际走 Docker（默认镜像 `php:8.1-cli`，可用环境变量 `IDE_PHP_IMAGE` 换版本）；Docker 不可用时静默降级为「无 PHP 诊断」，不弹错也不误报；
- **PHP 语义层（intelephense）**：在上面语法检查之外，`.php` 还接了 intelephense 的免费档——**跳转定义（含 Cmd+点击 / F12）、悬停签名与 docblock、`(`/`,` 触发的参数提示、成员补全（`->` / `::` / `$` 触发）、查找引用（Shift+F12）、文档符号大纲、语义诊断**（未定义方法/类/变量按行标红，与语法错误同一个标记通道）。首次打开项目会整库建索引（140 个文件约 0.9 秒），索引期间定义查询会等它完成（上限 8 秒）；索引缓存在 `~/.dsh/ide-code/intelephense/`，不写进用户项目。免费档**不含**折叠、inlay hints、跳实现（intelephense 的 Premium 功能，未授权）；F2 重命名优先请求标准 LSP，服务不支持时回退到插件自己的引用文本替换；
- **文档格式化（⇧⌥F）**：Prettier 在 Host 侧跑，支持 PHP / JS / TS / JSON / CSS / SCSS / Less / HTML / Vue / Svelte / Markdown / YAML；另有外部格式化器：Python（`ruff format -`，缺省回落 `black -`）、Go（`gofmt`）、Java（`google-java-format -`）、Rust（`rustfmt --emit stdout`）、C/C++（`clang-format`）、Kotlin（`ktlint -F --stdin`）、Swift（`swift-format`）、Lua（`stylua -`）；C# / Ruby / Dart / SQL 没有独立格式器时，整篇与选区都回落到对应语言服务的 `textDocument/formatting` / `textDocument/rangeFormatting`。**有选区时只格式化选区，没选区才整篇**（选区外的行一个字都不动）。Prettier 自动读取项目自己的 `.prettierrc`、`.editorconfig` 与 overrides，PHP 模板里的 `<style>` / `<script>` 内嵌块同样遵守项目配置。`.blade.php` 不格式化（Blade 指令不是合法 PHP）。格式化失败、工具缺失或类型不支持只弹提示，不改动文档；外部工具只走 stdin → stdout，不直接改写项目文件，并保留原行尾（CRLF/LF）；
- **Emmet 缩写（Tab 展开）**：`.html` / `.css` / `.scss` / `.less` / `.js(x)` / `.ts(x)` / `.vue` / `.svelte`，以及 **`.php` 等模板文件里的 `<style>` / `<script>` / HTML 段**，输入缩写按 `Tab` 直接展开，如 `ul>li*3`、`div.card>p{hi}`、`.box`、`m10`、`p10-20`、`df`。展开在 Host 侧跑（`emmet` 包 173 KB，懒加载），客户端只做一处替换；缩进跟随编辑器设置（空格/tab 与 tabSize）并对齐光标所在行的前导缩进。**只展开"看起来真是缩写"的输入**：带 `> + ^ * . # $ [ ] { }` 等操作符、或已知 HTML 标签、或 PascalCase 组件名才展开；`hello` 这种普通单词、"当前文档单词"式输入一律不展开，按 Tab 仍是原生缩进（Emmet 本身会把任意单词变成 `<hello></hello>`，这层过滤是必需的）。补全列表打开时 Tab 仍归补全接受（绑定时挂了 `!suggestWidgetVisible`，否则会抢掉 Monaco 权重仅 190 的补全接受键）。模板文件按光标所在段选语法：`<style>` 内按 CSS、`<script>` 内按 JS/JSX、HTML 区按 HTML；光标在 `<?php … ?>` 代码段里时不展开，Tab 仍是原生缩进；
- **模板文件的内嵌块补全与悬停**：`.php` / `.phtml` / `.ctp` / `.html` / `.vue` / `.svelte` 里，光标在 `<style>` 内按 **CSS / SCSS / LESS**（读 `lang="scss"`）给补全与悬停、在 `<script>` 内按 **JS / TS**（读 `lang="ts"`）给补全与悬停、在 HTML 区给标签与属性补全；`<?php … ?>` 段和普通文本仍交回 intelephense。以前这些位置只有语法高亮，`<style>` 里敲 CSS 会弹出 HTML 标签。服务在 Host 侧跑（`vscode-css-languageservice` / `vscode-html-languageservice` / TypeScript），一次查询约 18ms（CSS）/ 250ms（JS 冷启）；
- **模板内嵌块的诊断与格式化**：`<style>` 里的 CSS 属性拼错（`colour: red`）、标签没闭合（`<div><span>x</div>`）现在会和 php -l、intelephense 的诊断一起标在同一通道里（原先这些位置一条警告都没有）；`<style>` / `<script>` 的**内容本身**也会参与 ⇧⌥F 格式化（php parser 不动内嵌块，插件按标签块单独过一遍 HTML 格式化再拼回去）。CSS/SCSS 的补全候选带 `$0`、`${1:}` 这类占位符时按 snippet 插入并按 Tab 跳转，不再把占位符原样写进代码；
- **HTML 补全补上两类空档**：行首还没打 `<` 的裸标签名（敲 `di` 就有 `div`）也能出候选；`class="…"` / `id="…"` 会给出当前文档里已经出现过的值，按前缀过滤；
- **AI Tab 行内补全已移除**（结果质量不稳定且增加输入延迟）；基础代码联想（Monaco 建议列表 / 当前文档单词）保持开启；
- **图标悬浮提示**：IDE 内图标按钮和带 `title` 的控件悬停或键盘聚焦时显示自定义即时提示，自动避开视口边缘，底部空间不足时翻到上方；不再等待较慢的原生 `title` 提示，且不影响 IDE 外的 DSH 界面；
- **首次引导与上手指南**：首次打开且没有文件时，空编辑器显示「打开文件 / 交给 AI / 上手指南」入口，键位按 macOS 或 Windows 自动显示；可关闭且不再出现。快捷键弹窗（`⌘⇧/`）分为「快捷键」与「上手指南」两页，四步说明打开文件、发给 AI、审查 AI 改动与保存提交；关闭后仍可从命令面板的「重新打开上手引导」找回；
- **界面密度与窄窗布局**：标题栏只保留「AI 面板 / 更多 / 退出」，布局预设（编辑器 / 编辑器 + AI / 全部）、刷新、外观背景与强度收进「更多」菜单；状态栏左右分组，窗口宽度低于 1040px 时自动收起聊天栏、低于 760px 时自动收起侧栏，仍可手动展开，且不会在手动展开后立刻再收起；
- **插入 AI 输入框有反馈**：所有把提示、选区引用或终端上下文插入右侧会话输入框的入口，成功后短暂高亮并聚焦输入框，同时显示 toast 或横幅；仍不自动发送；
- **AI/外部修改自动刷新**：已打开的标签每 1.6s 检查一次磁盘 mtime/size，AI 在会话里改完代码后编辑器自动换成新内容（保留光标位置），不需要关闭重开；点击文件树里的已打开文件也会重新对齐磁盘；有未保存修改时不会覆盖用户内容；
- **AI 回合改动审查与撤销**：IDE 跟随右侧官方会话的运行状态，按会话独立记录每轮 AI 回合；切走会话不会提前收尾，同一工作区多个会话各自拍文件快照（内容按哈希存本机 `~/.dsh/ide-code/turns`，不写进项目，Git 项目按 Git 文件清单排除忽略文件）。Git 工作区的 Git 面板列出「AI 本轮改动」的文件，支持切换查看最近 10 个回合、在只读 diff 标签查看单文件回合前后文本，并单文件或整轮撤销到回合开始前的版本；非 Git 工作区也能从活动栏或状态栏的「AI 改动」打开同一张卡片查看与撤销；回合结束后用户又改过的文件会被识别并拒绝恢复，不会覆盖用户后续改动；有会话仍在修改这个工作区时拒绝撤销；
- **隔离工作区合回主工作区**：工作区弹窗的隔离工作区行提供「合回主工作区」。只在当前位于主工作区、主工作区与隔离工作区都没有未提交改动时执行，能快进则快进，否则普通合并；冲突时停止合并并提示冲突文件，不自动解决、不自动提交、不推送，worktree 与分支保留供检查或删除；
- **Git 提交区接 AI 审查**：Git 面板的提交信息框下提供「让 AI 审查已暂存改动」与「生成提交信息」。只在存在已暂存改动时可用，会把当前仓库和准确暂存文件清单插入右侧官方会话输入框，并明确只审查已暂存内容；生成提交信息只让 AI 回复建议，不自动提交，也不改文件；
- **终端最近任务输出发给 AI**：终端工具栏的 AI 按钮把最近运行任务的名字和该终端缓冲区末尾 200 行（去 ANSI、超长只保留末尾 12000 字符）插入右侧会话输入框；能从终端进程事件获取时附带退出码 / 运行中 / 排队中提示，不推断任务成败，不自动发送；
- **Git 冲突让 AI 协助解决**：冲突弹窗新增「让 AI 解决此冲突」，只把仓库和冲突文件路径插入右侧会话输入框并提示保留双方有效改动；不自动发送、解决冲突、暂存或提交；
- **大文件与大目录性能**：普通编辑器按键只登记「内容已变」，停顿 300ms、保存、切标签或备份草稿时才读取一次 Monaco 文档，不再每个按键复制整篇字符串；资源管理器只渲染视口附近的行（超出用上下占位撑开），大目录滚动仍保留层级、空态与错误提示；Git 状态与目录轮询按面板是否可见、是否活跃与窗口空闲自适应降频；
- 保存走磁盘版本冲突检测 + 原子写；未保存标记；磁盘被外部或 AI 改动导致版本冲突时，不覆盖任何一边，进入**左侧最新磁盘 / 右侧本地草稿**的可编辑对比合并视图，点「保存合并结果」把右侧结果写到最新版本之上；期间磁盘再次变化会刷新左侧并保留右侧草稿。未保存草稿还会在输入后约 0.4 秒自动备份到本机 `~/.dsh/ide-code/drafts`（按项目和文件隔离，超过 512 KiB 跳过，不写项目文件），重启或切回工作区时逐个提示「恢复草稿 / 丢弃」，恢复后按上面的冲突合并流程保存；
- **保存时整理/自检（可选）**：状态栏「保存时」菜单统一管理保存时整理、自检、自动保存时整理/自检与预览阈值（默认关闭自动流水线）；打开相应开关后，手动保存或 700ms 自动保存走「整理 → 自检 → 写盘」，只拦本次引入的错误，被拦下的文件不自动落盘；
- **逐行 Git Blame**：编辑器可显示 / 隐藏 Git Blame，行尾以内联灰色等宽小字显示对应行的提交信息；无 Blame 信息或命令失败时给出提示，只读展示不拦截编辑；
- **重开刚关闭的标签**：`⌘⇧T`（Windows `Ctrl+Shift+T`）按项目记录最近关闭的普通文件标签位置，最多 20 个，已删除的文件自动跳过继续找更早的一个；只记路径与行列，不重新打开虚拟 diff/Graph 标签；
- **⌘/Ctrl + 点击 / F12 跳转定义**：JS/TS 走 Monaco 内置 TypeScript 语言服务（点击前按需把 import 依赖加载进 Monaco）；PHP / Python / Go / Java / Rust / C/C++ / C# / Kotlin / Swift / Ruby / Lua / Dart / SQL 走各自 LSP 服务（见下方能力矩阵）；未运行或未配置语言服务器时回退项目级声明搜索。目标文件未打开时，会等标签页和 Monaco 模型真正切过去后再落光标/滚动，`⌘+点击`、F12 和搜索结果都定位准确；多个真正同名的声明才弹「跳转到定义」列表；按住 ⌘/Ctrl 悬停可跳转符号显示下划线 + 手型光标。
- **外部只读定义与虚拟 URI 提示**：语言服务返回项目目录外的 `file://` 定义（例如 Python 标准库、Go 模块缓存）时，跳转会在只读标签中打开该文件；Host 只放行语言服务近期返回过的外部路径，限制文件大小并拒绝二进制文件，避免任意路径读取。语言服务返回 `jdt://` 等无本地文件的虚拟 URI 时，会明确提示当前无法打开；点击定义列表里被折叠的候选仍可跳转。
- **外部 LSP 补全字段**：LSP 返回的 snippet 补全（`insertTextFormat: 2`）按占位符插入并支持 Tab 跳转；普通 TextEdit 与 InsertReplaceEdit 都按服务给出的替换区间精确落位，同时保留 `filterText`、`sortText`、`preselect`、详情与文档等字段，避免客户端重建成简单文本补全后丢失排序和编辑范围。
- **跳转历史（后退 / 前进）**：F12、⌘/Ctrl+点击、`⌘T` 工作区符号、问题面板、终端链接与切换标签都会记下跳转前的位置；macOS 用 `⌃-` / `⌃⇧-`（不占用 Option+方向键），Windows 用 `Alt+←` / `Alt+→`（不占用 Ctrl+-），也可点标签栏左侧的 ← / → 按钮。历史按项目隔离、只存内存，每侧最多 50 条并合并连续相同位置；跳到已关闭或已删除的文件会尝试重新打开，失败时保留原历史。命令面板同样提供「后退 / 前进」。
- **标准 LSP 重命名 / 快速修复 / 工作区符号**：F2 重命名优先请求语言服务的 `textDocument/rename`，支持 `changes` 与 `documentChanges` 两种 WorkspaceEdit；先校验并算好涉及的所有文件再落盘，避免编辑范围非法/重叠时改到一半留下半套改名，含项目外路径、文件级操作或非法/重叠范围时整批拒绝并提示；服务明确不支持 rename 时才回退到原来的引用文本替换，超时或服务内部报错直接提示。`⌘.` 快速修复在插件自带 PHP 修复之外，合并语言服务返回的 `quickfix` / `source.organizeImports` / `source.fixAll`（只接受当前文件内的合法编辑，去重、上限 50，跨文件或文件级操作不展示）。`⌘T` 打开工作区符号：输入时防抖实时请求 `workspace/symbol`（旧请求/关闭弹窗后返回的结果不会覆盖界面），不依赖当前标签语言——有外部语言服务标记（如 `go.mod`、`Cargo.toml`、`pom.xml`、`pyproject.toml`、`Package.swift` 或根目录对应源码）时自动询问对应服务，没有可用的语言服务则扫描项目内 JS/TS/Python 等声明（跳过 `node_modules`）；超过 300 条时在弹窗内提示继续输入缩小范围，选中直接跳到声明位置。
- **跨语言能力矩阵与状态可见**：所有语言能力声明都来自 `shared/languages.js` 一张表，客户端语言集合、跳转/格式化/诊断/内嵌语言列表、Host 的 LSP 路由与文档表格都由它派生，不再各处硬编码。所有接入外部语言服务的语言（Python、Go、Java、Rust、C/C++、C#、Kotlin、Swift、Ruby、Lua、Dart、SQL 等）与 PHP/JS/TS 一样在编辑停手后自动显示该服务的实时语义诊断，不再只对 JS/TS/PHP 和模板内嵌块生效；没有本地语法检查的语言也照常收到语义诊断，外部服务未安装时状态栏提示缺失而不误报。状态栏和命令面板显示当前语言的真实能力：`未接语义 LSP`（并按实际能力列出 Emmet、内嵌块补全/诊断、诊断与格式化）、`LSP 服务缺失`、外部格式化器是否可用；没有对应能力的语言会明确说明，不会静默无功能。`.vue` / `.svelte` / `.astro` / `.toml` 使用各自显式的语言 ID，不再笼统落到 HTML / INI；
- **外部 LSP 服务**：除内置的 TypeScript、首次打开时自动补装（懒装，需联网）的 Pyright 与 Intelephense 外，支持 `gopls`（Go）、`jdtls`（Java）、`rust-analyzer`（Rust）、`clangd`（C/C++）、`csharp-ls`（C#）、`kotlin-language-server`（Kotlin）、`sourcekit-lsp`（Swift）、`solargraph`（Ruby）、`lua-language-server`（Lua）、`dart language-server`（Dart）、`sqls`（SQL）。优先使用项目 `node_modules/.bin` 与 PATH 中已有的工具，找不到只在状态栏提示，不自动下载，也不把服务器二进制塞进 npm 包；自定义命令、路径与参数写在 `IDE_CODE_LSP_CONFIG` 指向的 JSON 文件（默认 `~/.dsh/ide-code/language-servers.json`），格式见 `docs/语言服务配置.md`；点击状态栏语言项、执行「语言服务状态」命令，或跳转定义没有结果时，未接入或缺失的语言服务会打开引导弹层，按 macOS / Windows 给出安装位置、配置路径与 JSON 示例；已就绪时不弹窗；
- **Win / Apple Silicon 兼容**：外部工具解析兼容 Windows `PATHEXT`（`.exe` / `.cmd` / `.bat`）与 `cmd.exe` 调用（含空格路径），macOS 额外探测 `/opt/homebrew/bin`、`/usr/local/bin`、`~/go/bin`、`~/.cargo/bin`；所有 LSP / 格式化器通过 stdin/stdout 通信，不依赖 shell 脚本或 Unix 专用命令；
- **Host 健壮性与跨平台**：临时日志写入系统临时目录且请求日志默认关闭（`IDE_CODE_DEBUG=1` 才写）；文件列表与全局搜索使用有界并发；Windows 上传文件名自动避开 `CON` / `PRN` / `AUX` / `NUL` / `COM1`–`COM9` / `LPT1`–`LPT9` 等保留名；macOS 支持含反斜杠的真实文件名；内置终端回放缓冲改为下标队列避免大输出频繁搬移内存；Windows 终端回退使用系统默认 shell 而不是 `/bin/zsh`。
- **VS Code 风格标签页**：单击文件树先开「预览标签」（斜体，同位置替换），双击固定；标签右键支持关闭 / 关闭其他 / 关闭全部 / 复制路径 / 复制相对路径；`⌘⇧W` 关闭当前标签。
- **⌘P 快速打开 / ⌘⇧P 命令面板 / ⌘⇧O 文件内符号**：⌘P 模糊搜索项目文件（列出相对目录，回车打开）；⌘⇧P 列出 IDE 内全部动作（条目与快捷键表同源），按常用 / 编辑 / 导航 / 视图 / 终端 / Git 分组，并支持中文别名搜索（如「终端」「保存」「提交」）；⌘⇧O 在 Monaco 快速大纲里跳当前文件的类 / 方法 / 函数。文件清单由 Host 的 `fs.files` 提供，Git 项目走 `git ls-files`（尊重 `.gitignore`、含未跟踪文件），按项目根缓存 30 秒。
- **插入选区引用（`⌥⌘↵`）**：选中一段代码，一键把 `@文件 L起-止` 连同当前选区文本（不依赖已保存磁盘内容）插进右侧会话输入框；没有选区时提示而不是插入空引用。若右侧当前会话属于其他工作区，状态栏/引用入口会显示提示并可一键切回当前工作区，避免把代码发错会话。
- **任务运行器（macOS `⌥⇧T` / Windows `Alt+Shift+T`）与重跑上次任务（`⌥⌘T` / Windows `Ctrl+Alt+T`）**：收集项目根的 `package.json` / `composer.json` / `Makefile`、工作区子目录 `package.json` 的 scripts（`npm --prefix`）和常见测试入口（pytest / go test / cargo test），选中即在终端执行；按项目记住上一条实际跑过的任务，直接重跑时没跑过会明确提示，不猜一条来跑；读取失败不再伪装成空列表，可重试，部分子目录清单损坏时保留其余任务并提示。
- **终端链接**：终端输出里的 `文件:行[:列]` 可点击，直接跳到 IDE 里对应位置；Windows 的反斜杠路径与 `C:\` / `C:/` 盘符路径同样识别。URL、`12:30` 这类时间戳不会被误认。
- **选中所有匹配项**：`⌘⇧L`（主编辑器和 diff 修改侧都生效）。
- **全局搜索 / 替换**（左栏放大镜 / `⌘⇧F`）：整个项目的文本搜索，支持区分大小写、整词匹配（对中文同样有效，按字母/数字判边界，不依赖只认 ASCII 的 `\b`）、正则、包含/排除文件（glob）；结果按文件分组、高亮匹配，点击跳转行列；替换栏支持保留大小写（AB）、全部替换（需确认）、按文件替换（悬停文件头铅笔）、按单行匹配替换与忽略（悬停结果行）；替换前会自动保存未落盘的编辑器内容；Git 项目用 `git ls-files` 枚举文件（尊重 `.gitignore`、含未跟踪文件），非 Git 项目遍历目录并自动跳过 `node_modules` 等依赖/缓存目录；单个文件超过 2 MB 或为二进制时跳过，但会照实提示「另有 N 个文件未搜索」，不假装搜完了；
- 资源管理器文件/文件夹可直接**拖进右侧输入框**变成 @引用；
- 资源管理器右键：新建 / 重命名 / 删除 / 复制 / 粘贴 / 打开所在文件夹 / 两文件对比；
- **点击资源管理器空白处会选中工作区根目录**：之后新建文件/文件夹、粘贴都默认落到根目录，不再沿用上一次选中的文件或目录。
- **拖拽移动**：文件/文件夹可以直接拖进其它文件夹或根目录，支持多选一起拖、拖动目标高亮、禁止拖进自身/自己的子目录；拖到右侧输入框仍然是插入 `@` 引用。
- 资源管理器空白处右键还有：新建 / 粘贴 / 刷新 / 全部折叠 / 打开所在文件夹。

- **从 Finder 粘贴/拖入文件**：系统剪贴板里复制的文件可直接 ⌘V 粘进资源管理器（写入选中的目录，重名自动加「副本」），也可从 Finder 直接拖进文件树；
- **两个IDE编程实例之间复制粘贴**：在实例 A 资源管理器里复制文件/文件夹时，会把文件路径同时写入系统剪贴板；切到实例 B 的资源管理器 `⌘V`/右键粘贴即可复制过来（支持多选、文件夹、同名副本；macOS / Windows / Linux）。同一实例内仍走内部剪贴板，不写盘；

- **复制代码选区 / 拖动文件到输入框 = @代码引用**（原 dsh-drag-ref 能力已并入本插件，不再需要独立插件）：复制跨行选区（首尾半行也算）或完整单行时生成 `@文件 Lx-Ly` 代码引用，粘贴进输入框变成引用 chip；不足一行的选区按普通文本复制；成功复制/插入不再弹提示；
- **粘贴文件到聊天框 = @引用**：在 Finder 复制文件后在右侧对话输入框 ⌘V，会自动匹配项目内同名同内容文件并插入 `@相对路径` 引用（图片仍按 DSH 默认附件处理）；
- 支持 Ctrl/Cmd 多选；删除时移入系统回收站（macOS 废纸篓 / Windows 回收站 / Linux Trash），从系统回收站恢复；
- **Git diff**：Monaco diff 视图，红绿强对比、自动定位第一处改动，工作区一侧可编辑并自动保存；已跟踪文本文件的每个改动块上方有「暂存此块 / 取消暂存此块」按钮，工作树视图还有「放弃此块」：确认后只把工作区的这一块恢复到暂存区内容，已暂存的内容和其他改动不受影响（`git.discardHunk`，以暂存区为基线反向应用，不改索引）；暂存区视图的「取消暂存此块」只撤回索引、保留工作区内容；改动在按钮显示后发生变化时会拒绝并刷新，避免错暂存或错丢别的行；
- **Git 提交区 AI 动作**：提交框下方有「让 AI 审查已暂存改动」与「生成提交信息」按钮；没有已暂存改动时按钮禁用并提示先暂存。点击后只往当前官方会话输入框插入指令与暂存路径清单，不自动发送、不自动暂存、不自动提交；冲突弹窗也能把冲突文件位置插入输入框交给 AI，仍需人工复核与暂存；
- **两文件对比**：任选两个文件，左右都可编辑（本地草稿，保存时写回）。
- **快速修复（代码操作）**：`⌘.` / 灯泡 / 右键「快速修复」列出与光标相关的修复——**删除未使用的 `use`**、**自动补全缺失的 `use`**（反查全项目的类名索引，支持多级命名空间）、**给 `new X()->m()` 补括号**（PHP 8.4 以下必需），并合并标准 LSP 返回且只改当前文件的 quickfix / organizeImports / fixAll。intelephense 的 code action 是付费项，上述三类 PHP 修复由插件自己分析（`host/assist.js`）；
- **代码折叠**：按 `{}` `[]` `()` 以及模板里的成对标签、`<?php … ?>` 段生成折叠区间（`registerFoldingRangeProvider`），与 Monaco 内置的缩进折叠并存；intelephense 的 folding 同样是付费项。

### 快捷键（仅 IDE 模式生效，参考 VS Code）

`⌘P` 快速打开文件、`⌘⇧P` 命令面板、`⌘⇧O` 文件内符号、`⌘T` 工作区符号、`⌥⇧T` 任务运行器（Windows `Alt+Shift+T`）、`⌥⌘T` 重跑上次任务、`⌘⇧T` 重开刚关闭的标签（Windows `Ctrl+Shift+T`）、F2 重命名、`⌥⌘↵` 插入选区引用、`⌘S` 保存、`⇧⌥F` 格式化（有选区只格式化选区）、`Tab` 展开 Emmet 缩写（HTML/CSS/JS/Vue/Svelte/PHP 模板内嵌块）、F12 跳转定义、跳转后退/前进（macOS `⌃-` / `⌃⇧-`，Windows `Alt+←` / `Alt+→`）、`⌘⇧L` 选中所有匹配项、`⌘K` 清空终端（命令表变化/重连后自愈）、`⌘J` / `` ⌃` `` 终端、`⌘⇧B` 左栏、`⌘⇧W` 关标签、`⌘⇧E` / `⌘⇧F` / `⌘⇧G` 资源管理器 / 全局搜索 / 源代码管理、`⌘⇧U` SSH、`⌃⇧\`` 新建终端、`⌘/` 行注释、`⌘⇧/` 快捷键列表。Windows 上 `Alt+Shift+T` 留给任务运行器，`Ctrl+Shift+T` 用于重开关闭标签。
经典模式的快捷键完全不受影响。

### 左侧面板

- **经典模式入口**
- 聊天右上角工具区、头像菜单左侧新增一个带品牌色边框的「IDE编程」文本入口（只加边框，不做额外底纹/阴影），点击进入当前聊天工作区的 IDE；不再需要从工作区「…」菜单里找入口。

**macOS 窗口拖拽区**
- 修复 macOS 下 IDE 左侧活动栏第一个按钮（资源管理器）点不动：给 `.ide-root` 显式 `-webkit-app-region:no-drag`，窗口拖动仍由 `.ide-titlebar` 负责。（感谢 @flikos 提交的 #6）

**快捷键**
- 修复 IDE 内 `⌘⇧K`（删除当前行）被其它插件/DSH 快捷键服务抢占：编辑器聚焦时由IDE编程 IDE 优先接管并执行 Monaco `editor.action.deleteLines`；焦点不在编辑器时不拦截。

**系统文件打开方式（macOS）**
- 记住最后一次打开的工作区：重启 DSH 自动恢复 IDE 时，入口同步不再把项目改回当前会话 cwd，而是保留 boot 恢复的上一次工作区；新增 `project-apply` / `entry-sync keep-saved` 日志。
- pending 路径统一 `realpath` 规范化，避免 symlink/大小写差异导致相对路径算错；打开文件失败不再静默 ack，会保留请求重试并记录 `open-with open-failed rel=...`；日志补充完整 pending 路径。
- 修复日志定位的最后一环：boot effect 因 `sessionCwd` 依赖变化被 cleanup 取消，`finally` 里的完成信号被跳过，open-with 永远等到 `boot=false` 超时；改为无条件发出 `boot-stage done`。同时用 `G.openWithActive` 阻止「入口工作区同步」把 open-with 打开的目标工作区改回当前会话 cwd。
- 把 boot 完成信号改成 React 提交后的状态（`bootStage: idle → done` 的 effect），不再在 async finally 里直接写全局标记；App 挂载时先清掉旧标记。open-with 只认「boot 已提交 + mode 可见 + overlay 已挂载」，彻底消除旧项目晚提交覆盖新工作区的窗口。
- 修复日志定位到的交替失败：App 组件在经典模式下已挂载时，open-with 误判为「IDE 已就绪」而没有真正进入 IDE，文件被打开在隐藏的 IDE 里。现在必须以 `mode=true + overlay 挂载 + ideBootDone` 三重条件判定就绪，否则先 `enterIde()` 再等待。
- 修复冷启动真正根因：App 初始 boot 会先恢复上次项目，覆盖 open-with 刚打开的工作区，导致随后按相对路径打开文件报「路径不存在」。现在 boot 优先使用 pending 打开请求的目录，且 open-with 等 boot 完成后再打开文件；新增 `open-with boot/apply` 日志。
- 改为 Host 用 `fs.watch` 监听 pending 文件 + SSE `open.watch` 事件推送；客户端不再定时轮询文件，打开请求即时到达；宿主/网络断开时才做传输层重连。
- 修复 DSH 完全退出后冷启动打开文件的竞态：pending 请求不再被第一个轮询窗口直接消费，改为客户端处理成功后 ack 删除；未就绪的窗口不消费请求，失败会自动重试，不再出现「一次成功一次失败」的交替。
- 插件自动在用户目录生成并注册一个轻量「IDE编程」打开器，注册常见编程/文本/HTML/Markdown 扩展名；右键「打开方式」即可选择；打开文件自动进经典 IDE、工作区为文件所在目录。默认关联需用户确认一次。

**资源管理器**：懒加载文件树、Git 状态颜色、错误/问题点、目录改动标记；
- **源代码管理**：
  - **多仓库**：自动列出工作区根目录 + 一级子目录里的所有 Git 仓库（同一面板逐个切换），每个仓库独立暂存/提交/推送/拉取/切换分支/diff/Git Graph；子目录仓库摘要每 5 秒自动刷新；
  - **分支**：本地分支 / 远程分支分组展示；点远端分支自动创建同名本地跟踪分支并切换；打开分支弹窗时后台 fetch 一次，刚推到远端的分支也能看到；
  - **同步**：ahead/behind、进入面板/手动刷新时先 fetch，点击 ↑/↓ 直接推送/拉取；
  - **Git Graph**：泳道图、提交文件列表、某次提交的文件 diff；
  - **冲突解决**：冲突文件显示 `C` 徽标，点行尾按钮选「用我的 / 用对方的 / 两边都要」，合并后自动暂存；读改写带 `expectedRevision`，期间被 AI 改动会报冲突而不是覆盖；
  - **改动处理**：未跟踪文件显示 `U`；还原未跟踪的新文件 = 移入系统回收站（二次确认）；「撤销所有改动」会连同未跟踪新文件一起移入系统回收站（保留 `.gitignore` 忽略的文件）；逐文件暂存/取消暂存/还原，以及 diff 视图内按改动块暂存/取消暂存；撤销上次提交、丢弃全部；

- **SSH**：解析 `~/.ssh/config`，点一下就在终端里 `ssh <alias>`（Windows 自动用探测到的 OpenSSH 路径，PATH 里没有 ssh 也能连）；
- **终端**：真实 PTY + xterm，多标签、新建/关闭、自动 resize、明暗主题，SSH 与任意命令都行。

### 右侧 AI

- 右侧停靠的就是 **官方 DSH 会话本体**：工具调用、自动读写文件、审批、斜杠命令、上下文引用、会话历史全部可用；
- 工具条：新建会话 / 会话列表；
- 工具条快捷提问：解释 / 查错 / 注释 / 重构，只把当前文件引用与选中代码连同提问注入输入框，不自动发送；无文件或跨工作区时禁用；
- **会话弹窗里可以直接切换工作区**：点弹窗右上角的工作区名，选任意工作区后下方会话列表随之切换，点会话即打开（IDE 项目同时切到该工作区），不用再先切左侧工作区；
- **切换会话弹窗**：按工作区列出会话，并显示与经典侧边栏一致的状态——运行中（spinner）、待审批 / 计划待审 / 待回答（黄色点 + 紧凑文案）、已完成（绿点）、空闲（留空）；点工作区名可切换工作区会话。
- 会话里的文件链接、diff 标签页属于 DSH 右侧栏，被覆盖层挡住时点左上角「退出 IDE编程」回到经典界面即可查看。

### 外观

- 颜色全部走 DSH 主题 token，亮/暗主题自动跟随；界面宽度、开关状态持久化到 localStorage；
- 与皮肤插件兼容：如果装有「滑动变祖」这类皮肤，IDE 面板会半透明透出皮肤人像/粒子，编辑器区域也保持轻微透明。

## 更新日志

完整记录见 [`CHANGELOG.md`](CHANGELOG.md)；1.0.0 起的逐条实现说明见 [`docs/ENHANCEMENTS.md`](docs/ENHANCEMENTS.md)，踩过的坑见 [`docs/KNOWN-PITFALLS.md`](docs/KNOWN-PITFALLS.md)。

- **2.0.1**（2027-01-01）：修复两文件对比标签未保存改动被静默丢弃、切项目写盘期间合并标签草稿漏备份、macOS 剪贴板 JXA 失败无兜底；冲突解决与 stash 弹层补齐模态无障碍；入口 `index.js` 纳入 ESLint。
- **2.0.0**（2027-01-01）：合入第46轮补丁，覆盖语言服务凭据过滤与补装冷却、流错误容错、搜索大小写预筛、PHP 空 heredoc 切段、BOM 文件按块撤销、AI 会话列表适配 DSH 0.4、Git 取消暂存与行内还原保护、终端 PTY 回收。
- **1.19.18**（2026-12-31）：第42–45轮修复，覆盖冲突合并超大文件与 Markdown 边界、多处静默失败补提示、open-with 待打开队列化、暂存与 AI 回合互斥、JS/TS 定义跳转反馈与无障碍文案。
- **1.19.16**（2026-12-31）：第37–40轮修复，覆盖个人 ESLint 配置热失效、Git 还原确认与冲突提示、工作区菜单入口、首屏引导卡居中与引用提示条退出清理。
- **1.19.15**（2026-12-31）：第24–36轮深度审计修复，覆盖 ESLint 配置解析与签名、AI 回合孤儿清单与跨工作区围栏、保存与重命名竞态、LSP 与 PHP 容器生命周期、搜索预筛与任务注入。
- **1.19.14**（2026-12-29）：第22轮审计修复凭据目录前缀误判、客户端导出守卫静默跳过、npm 安装环境泄漏哨兵，发布时点改为打包前秒级写入。
- **1.19.13**（2026-12-29）：工作区菜单省略号入口、LSP 自动启动收窄与消息头超限、回合恢复 oversize 拒绝、保存串行与 4MB 写入上限。
- **1.19.12**（2026-12-29）：工作区菜单新旧文案兼容、AI 回合孤儿快照回收、暂存超时延长、经典模式附件放行与输入框焦点保护。
- **1.19.11**（2026-12-27）：ESLint 最小规则接入测试链（抓到一个真实的重复对象键）；`G.api` 120 秒兜底超时，Host 卡死不再永久转圈；发布脚本化（一条命令完成版本、文档计数、产物与本地提交，push/publish 只打印）。
- **1.19.10**（2026-12-27）：修复打开 IDE 白屏（`definitionPicker` Esc 状态桥早于声明被渲染读取的 TDZ）；语言服务与索引缓存移到 `~/.dsh/ide-code/`；Git 项目搜索用 ripgrep 预筛；关闭标签发送 `textDocument/didClose`；发布校验三份清单版本一致。
- **1.19.9**（2026-12-27）：PHP/Python 语言服务器移出运行时依赖，首次打开时懒装（包体减约 120MB）；宿主凭据拒绝名单覆盖终端票据与 LSP；AI 回合用户手写文件全部登记；命令行与密码框的 ⏎ 不再触发送出；客户端多项交互与竞态修复。第六轮审计修复：用户复制/粘贴目录展开记入 `userPaths`；批量替换带内容指纹，外部改过的文件整文件跳过；Git「撤销所有改动」探测失败即中止、确认文案说明已暂存改动、行历史保留重命名；diff 拒绝超限/二进制与只读格式化；提交新增文件可从行历史打开；已跟踪文件丢弃需确认；问题面板收 info/hint 并标 200 条截断。
- **1.19.7**：修复读盘失败时错误横幅跨项目常驻、会话恢复失败时覆写标签快照；搜索结果文件头补 `aria-expanded` 折叠播报；CI 包清单校验补 `host/` 等必需产物。
- **1.19.6**：删除内置轻量对话，停靠模式改为依赖官方会话面板；中英文字典拆到 `05-i18n.js`；新增构建同步校验与页面隐藏时暂停轮询；停靠新建会话按 IDE 当前项目解析工作区。
- **1.19.5**：修复 Monaco loader 失败提示在英文界面带中文全角括号；r15 套件补 1 项断言（11 项全绿）。
- **1.19.4**：修复 Monaco AMD loader 回调成功但 `window.monaco` 缺失时加载 Promise 永久 pending、会话切换失败后吞掉错误提示并误置跨工作区 pin，补齐 11 条用户可见错误的中英文字典文案；新增 r15 回归套件（10 项全绿）；其余功能与 1.19.3 兼容。
- **1.19.3**：⌘+点击跳转定义时列表只列「被点位置自身之外」的声明候选，点声明本身不再原地跳；新增 audit4-definition 回归套件（7 项全绿）。
- **1.19.2**：修复 `ssh.config` 的 `Include` 带引号含空格路径展开，补齐 `ssh.notAvailable` 中英文字典并加静态键自测；其余功能与 1.19.1 兼容。
- **1.19.1**：第十四轮全功能深度审计落地的 13 处确证缺陷（Host 7 + 客户端 6）与文案一致性修复，补 r14 套件（23 项全绿）；1.19.0 的功能面向下兼容。
- **1.19.0**：无障碍补齐（`aria-live`/`tablist`/菜单焦点）、活动栏提示带键位与徽章数、状态栏诊断计数可点开问题面板；回合 diff 单块撤销、Git `--amend`、Shell 语言与 YAML/TOML/ObjC、LSP 格式化兜底与「未检查」诊断标注；修复 git 环境隔离、终端 1MB 输入与 PTY 泄漏、编辑器替换范围与 IME 组字、Windows 控制台与只读文件保存、路径与工作区竞态；host 快照哈希复用与类索引并发。补 a11y/audit4/r11 共 9 个套件（57 组全绿）。
- **1.18.5**：第十轮全功能深度审计落地：diff 暂存前刷盘且不丢并发输入、`applyEol` 双向归一、软链目录/快照、终端断线重连与工作区串扰、gitEnv 与输出上限、非 UTF-8 搜索与差异预览、冲突 BOM、无提示空回复、隐藏弹窗判定、编辑器预览与滚动、输入法组字等；`.pyi` 映射到 Python；补 r5/r8/r9/r10 回归套件（48 组全绿）。
- **1.18.4**：修复 Git 超时遗留子进程与 macOS 大小写敏感卷同路径判定、macOS GUI PATH 下 Docker 解析与 PHP 语法错误误报、Windows `.cmd` 命令扩展、搜索替换框输入法组字与引用插入崩溃；客户端残留中文文案收敛到 i18n 并删除重复 CSS 规则。
- **1.18.3**：修复非 UTF-8 外部文件、重复目录、`.env.js`/`.env.php` 识别、SSH `Include` 与探测误判、Git 超时进程树、多选打开截断、Windows 输入法组字、Monaco `Cmd/Ctrl+K` 冲突与 LSP `applyEdit` 回复。
- **1.18.0**：新增上手引导与语言服务引导、AI 回合改动 diff 与撤销、隔离工作区合回主工作区、Git 提交区 AI 审查/生成提交信息、终端任务输出发给 AI、终端内查找、Git Stash、分支重命名/删除等体验增强；同时按双轮深度审查修复跨平台路径、LSP 进程退出、终端上限、回合撤销与 Git 字面路径边界。
- **1.18.2**：修复会话过期重复提示、选择器/弹窗焦点与工作区切换串状态、输入法组字误发、引用跳转串根、终端排队任务丢失与终端退出后命令投递，以及格式化候选提示、预览确认写盘、自动保存拦截、ESLint 旧式配置缓存、Git 整批校验与搜索真实路径忽略项。
- **1.18.1**：全量审计缺陷修复：文件写入锁统一到共享模块并覆盖保存、粘贴、上传、回收站与 AI 回合撤销；Windows 回合撤销先备份软链、失败回滚；非 Git 工作区软链与 POSIX 反斜杠路径进入快照；修复 LSP 配置切换、CSS 段解析、TS 定义越界、ESLint 回退、Monarch provider、Git 面板与终端/搜索/弹窗竞态，以及 Windows `.cmd` 参数转义；静态资产改用 `no-cache`。
- **1.17.0**：接通外部 LSP 实时诊断与工作区符号搜索、补齐补全 snippet 与项目外只读定义；大文件按键懒读取、资源管理器虚拟滚动、后台轮询自适应；修复撤回提交毁仓库、Markdown 相对链接、Git Graph 连线、分支菜单串仓，以及 Windows SSH 命令与全局搜索并发。
- **1.16.0**：资源管理器右键文件夹新增「重命名」（与 F2 同一路径，跨大小写改名兼容 macOS APFS / Windows NTFS）。
- **1.15.0**：保存版本冲突升级为左右可编辑对比合并（磁盘再次变化时刷新左侧保留草稿）；未保存草稿自动本地备份并在重启后提示恢复；`⌘⇧T` / `Ctrl+Shift+T` 重开刚关闭的标签；修复草稿恢复时的覆盖层崩溃；诊断内容单次取值与搜索结果渲染上限优化；双端修复（Windows 任务命令用 CR 提交、LSP/npm 进程树终止、上传文件名非法字符清洗，macOS 剪贴板路径保留首尾空格，提交提示平台无关）。
- **1.14.1**：修复 1.14.0 与 DSH 内置快捷键默认绑定冲突导致 web boot 失败的问题；IDE 快捷键不再注册到原生表，改为 IDE 模式内改派被占用的内置命令。
- **1.14.0**：新增跳转历史、Markdown 预览、LSP 跨文件重命名 / 快速修复 / 工作区符号与任务运行器增强；修复桌面图片预览、跨项目竞态、文件写盘边界、LSP / 终端 / 聊天流并发与 Diff 快捷键，并补齐 Windows / Linux / macOS 回归测试。
- **1.13.0**：新增跨语言能力矩阵 `shared/languages.js` 作为单一来源，接入 Go / Java / Rust / C/C++ / C# / Kotlin / Swift / Ruby / Lua / Dart / SQL 的外部 LSP 与外部格式化器；状态栏与命令面板显示当前语言能力（内置 / 已连接 / 缺失 / 仅高亮）；README 增加由脚本生成的完整语言能力矩阵。
- **1.12.2**：工作树 diff 每个改动块新增「放弃此块」，按 hunk 指纹校验后只反向应用该块，已暂存内容、同文件其他块与索引都不受影响。
- **1.12.0**：diff 按块暂存 / 取消暂存；每个工作区独立记住上次打开的标签与光标位置。
- **1.11.0**：状态栏新增编辑器显示设置（字号 / 自动换行 / Tab 宽度），改完实时生效并记住；Git 面板无上游时的推送按钮不再渲染成「↑↑」；Windows 终端里的反斜杠/盘符路径也能点击跳转，跨盘撤销删除不再失败。
- **1.9.9**：发布前文档与版本清理，包内只保留当前版本内容。
- **1.9.8**：界面内的品牌徽标（标题栏、侧边栏、空状态）同步为 `icon.svg` 的冷色终端窗口版本；`selftest-client` 新增徽标同步断言。
- **1.9.7**：搜索新增整词匹配（中文同样有效）；被跳过的二进制/超 2 MB 文件不再静默，结果栏照实显示「另有 N 个文件未搜索」；删掉客户端从未调用的 `git.log` 死路由。
- **1.9.5**：单条与批量替换语义统一（字面模式不再展开 `$&` / `$1`）；被「忽略」的匹配不再被全部替换改动；非 UTF-8（GBK 等）文件拒绝按 utf8 写回。
- **1.9.4**：切项目先尽力刷盘再清缓冲；⌘S 整理期间的输入不被回灌覆盖；同一文件的并发写串行化；契约失败不再伪装成「空数据」。
- **1.8.0**：⌘P 快速打开、⌘⇧P 命令面板、⌘⇧O 文件内符号、`⌥⇧T` 任务运行器、`⌥⌘↵` 插入选区引用；终端输出的 `文件:行[:列]` 可点击打开；Git 冲突三选一（合并后自动暂存）。
- **1.0.0**：保存流水线（整理 → 自检 → 写盘，只拦本次引入的错误）、AI 辅助栈、内嵌块诊断、Git / 终端 / SSH 全链路落地。

## 发布（维护者）

包已发布在 npm（`dsh-ide-code`）。**只有用户明确要求发版时才发布**；日常改动不发。发版时：

发版前把改动写进 [`CHANGELOG.md`](CHANGELOG.md) 顶部的 `## 未发布` 小节，然后：

```sh
node scripts/release.mjs patch   # 跑全量测试、改三处版本与文档计数、重建产物、打包、本地提交
# 脚本结尾会打印 push / tag / publish / 发布后校验的具体命令，逐条执行
```

`release.mjs` 只做可逆的本地步骤；push、打 tag、`npm publish` 属于不可逆发布，脚本只打印命令。完整步骤见 [`docs/RELEASE.md`](docs/RELEASE.md)。本机 `npm config get registry` 指向 npmmirror（只读镜像），直接 `npm publish` 会报 `ENEEDAUTH`，必须显式打官方源（`~/.npmrc` 里的 token 按 npmjs 配）；发布后元数据约 3 分钟才可见，`npm view` 短暂仍显示旧版属正常。

## 开发

```sh
# 首次：装依赖（含 build:client 需要的 esbuild，以及 prettier / emmet / ws 等；pyright / intelephense 也在 devDependencies，仅本地开发与测试需要）
npm install

# 构建 client.js（浏览器端零件按文件名顺序拼接）
npm run build:client

# 全量自测（Host + 客户端 + 各回归套件；先跑语言矩阵/客户端产物校验与 lint）
npm test

# 只跑静态检查（ESLint 最小规则集 + 未压缩产物）
npm run lint

# 只有 index.js MODULE_FILES 列出的 host 入口（assets/dev/project/fs/git/turns/ssh/terminal/open-with）参与请求级热重载
# 其余 host 模块及其静态依赖（如 host/context.js、host/lsp.js、host/process-utils.js、host/format.js、host/write-lock.js）
# 不随入口重新加载，修改后需重启 DSH；修改 client 后重新构建并刷新页面

# 改图标：先改 icon.svg，再用同一份几何重画 PNG（Pillow，4 倍超采样）
python3 scripts/render-icon.py               # 需要带 Pillow 的 python（见文件头说明）
```

> 加新功能/新浮层前先看 [`docs/KNOWN-PITFALLS.md`](docs/KNOWN-PITFALLS.md)（层级、TCC 权限、Monaco worker 三个坑）。

```sh
```

## License

MIT。Copyright (c) 2026 shensilu。

---

### English

**IDE Code** — a Cursor-style IDE mode for DeepSeek Harness. One click on a workspace's ⋮ menu turns the main panel into a VS Code-like workbench: Monaco editor, file tree, Git panel (with graphite graph, push/pull, per-file revert), SSH hosts and a real PTY terminal on the left; the **official DSH conversation docked on the right**, so agent tool calls, file edits, approvals and session history keep working while you edit. VS Code-style shortcuts, workspace-aware entry (the IDE opens the workspace you clicked from), theme-token based theming including translucent panels over skins, two-file compare and Monaco git diffs.

---

## 作者的话：给程序员的几点忠告

> 这一节不代表任何组织，只代表作者个人。

1. **一定要坚持「IDE编程」。** AI 该是工程师的助理，不是替身。代码可以让它起草、你来回改，但阅读、判断、调试、为结果兜底的能力必须留在自己身上——工具让人变快，不该让人变空。
2. **每一个改动都要心中有数。** 看不懂的 diff 不要合，讲不清的调用链不要信，跑不通的「魔法」不要上线。心中没数就问到有数为止；这一步省掉的，都会在故障复盘时加倍还回来。
3. **你是软件的第一责任人。** 署名是你，背锅也是你。过度崇信 AI 带来的线上事故、数据错误、安全漏洞，不会因为「是模型写的」就转移到别人头上——受损的是你自己的信心、公信力、权威和荣誉，严重的还会留下职业污点。真出了问题，亏的一定是你，而且亏得很大。
4. **AI 该是降低工作压力、提升水平的工具，不是让资本家无限压榨的工具。** 遇到那种「什么都想要」的老板或公司，尽量远离：既要速度又要质量、既要降本又要创新，最后压力全落在你身上，出事时只换来一句「你很差、你的责任、你能力不行」。软件行业的本质从来没变，AI 只是把「既要又要」无限放大了——这本该是让软件更优秀、更精良的巨大技术飞跃，却硬生生被做成了十倍百倍的屎山，最后还要赖到程序员头上。
5. **不要变蠢。** 把记忆外包给搜索、把思考外包给模型，短期很爽，长期是把吃饭的本事一点点交出去。刻意保留手写、读源码、自己定位问题的习惯——那才是 AI 加速器的底座。
6. **不要沉迷「AI 工作流组合」。** 把一堆 Agent、插件、提示词串成流程去解决场景，本质是「没苦硬吃」：这些流程能实现的事，大模型每进化一个版本就吃掉一批，说不定过不了多久一句话就全搞定了。想想 ChatGPT 最早那版和现在差多远——你我都是亲眼看着它一步步长起来的；参考扣子（Coze）这类工作流平台的结局就知道了。你辛辛苦苦东拼西凑的东西，可能抵不过一次模型升级；真正值得投入的，是你要想好、想清楚自己到底想要的是什么，并且 AI 给你的就是完完本本你想要的东西，包括每一处细节。
7. **工具越强，判断力越贵。** AI 把「写」的成本压到极低，抬高的恰恰是「选什么写、写得对不对、值不值得写」的价钱。能自己验证、能自己回退、能自己解释——这三件事决定你是使用者，还是被使用者。
8. **好的 AI 工具要看得见、可回退、可审计。** 这也是IDE编程的设计底线：每个动作落在你眼前，每处改动可 diff、可撤销，右侧就是官方 DSH 会话本体——AI 在明处干活，你在明处验收。
9. **DeepSeek 是历史上、也是将来最好的 AI。**
