# 更新日志

## 未发布

### 新增

- **跳转历史（后退 / 前进）**：F12、⌘/Ctrl+点击、`⌘T` 工作区符号、问题面板、终端链接与标签切换都会记录出发位置；标签栏左侧提供 ← / → 按钮，macOS 快捷键为 `⌃-` / `⌃⇧-`，Windows 为 `Alt+←` / `Alt+→`（分别避开 Option+方向键与 Ctrl+-），命令面板与快捷键表同步收录。历史按项目隔离、每侧最多 50 条并合并连续相同位置；向后返回时尝试重开已关闭的目标文件，打开失败不消耗历史。
- **Markdown 预览**：`.md` / `.markdown` / `.mdx` 编辑器右上角新增「预览 / 源码」切换；零依赖安全渲染标题、列表、任务项、表格、引用、代码块、链接与相对路径图片，原始 HTML 一律按文本显示，危险协议与越出项目根的图片路径被丢弃，站内标题锚点可直接跳转。
- **F2 标准 LSP 跨文件重命名**：优先走 `textDocument/rename`，支持 `changes` / `documentChanges`，所有文件的编辑先整体校验再落盘；项目外、文件级操作、非法或重叠范围整批拒绝；服务明确不支持 rename 时回退原引用替换，超时或服务报错直接提示。适用于 Windows 与 Apple Silicon（沿用现有语言服务探测与路径处理）。
- **Rename / Quick Fix / Workspace Symbols 协议补齐**：新增 `lsp.rename`、`lsp.codeActions`、`lsp.workspaceSymbols` Host 路由；快速修复合并标准 LSP 的 quickfix / organizeImports / fixAll（仅当前文件、去重、上限 50）；`⌘T` 工作区符号优先走 `workspace/symbol`，无语言服务时扫描项目 JS/TS/Python 声明并跳过 `node_modules`。
- **任务运行器增强**：除根 `package.json` / `composer.json` 外，收集根 `Makefile`、工作区各 `package.json` scripts 与 pytest / go test / cargo test 常见测试入口；按项目记录上次实际运行的任务，`⌥⌘T` 直接重跑。

### 修复

- **图片在桌面端无法预览**：项目资源 URL 改为站内相对地址，由桌面壳的 `dsh-app://` 协议转发请求；此前拼成 `http://127.0.0.1` 绝对地址，直连不带桌面私有 cookie 会 401。Markdown 预览里的相对图片同路径同样修复。

## 1.13.0（2026-12-18）

### 新增

- **跨语言能力矩阵单一来源**：新建 `shared/languages.js`，集中声明 27 种语言的语义服务（LSP）、诊断、格式化、Emmet、跳转定义与方言映射；客户端语言集合、保存流水线、Host LSP 路由与 README 矩阵均由它派生。`.vue` / `.svelte` / `.astro` / `.toml` 使用各自显式语言 ID，不再落到 HTML / INI。
- **外部 LSP 语言服务**：Go（`gopls`）、Java（`jdtls`）、Rust（`rust-analyzer`）、C/C++（`clangd`）、C#（`csharp-ls`）、Kotlin（`kotlin-language-server`）、Swift（`sourcekit-lsp`）、Ruby（`solargraph`）、Lua（`lua-language-server`）、Dart（`dart language-server`）、SQL（`sqls`）接入补全、悬停、参数提示、跳转定义、引用、文档符号与诊断；优先探测项目 `node_modules/.bin` 与 PATH，缺失只在状态栏提示，不自动下载。支持 `IDE_CODE_LSP_CONFIG` / `~/.dsh/ide-code/language-servers.json` 按语言或服务配置 `command` / `args` / `initializationOptions`。兼容 Windows `PATHEXT` / `cmd.exe`（含空格路径）与 Apple Silicon 的 Homebrew / Go / Cargo 路径。
- **外部格式化器（⇧⌥F）**：Python（`ruff format -`，回落 `black -`）、Go（`gofmt`）、Java（`google-java-format`）、Rust（`rustfmt`）、C/C++（`clang-format`，按真实文件名区分 C/C++）、Kotlin（`ktlint`）、Swift（`swift-format`）、Lua（`stylua`）走 Host 子进程 stdin → stdout，不自动下载、不改写项目文件，并保留 CRLF；工具缺失或失败只提示，不拦保存。
- **语言能力可见**：状态栏新增当前语言能力提示（内置语义 / 已连接服务 / 未安装服务 / 仅高亮 / 格式化工具缺失），命令面板新增「查看当前文件语言能力」；未进入能力矩阵的 Monaco 语言也明确显示「仅高亮」。README 新增由脚本生成的完整语言能力矩阵，并新增 `docs/语言服务配置.md`。

### 修复

- **Windows 外部工具调用**：`.cmd` / `.bat` 经 `cmd.exe /d /s /c` 启动时整条命令加外层引号，修复可执行路径含空格时被拆段的问题。
- **版本信息不一致**：`index.json` 版本与 `package.json` 重新对齐。
- **Git 路径与仓库越界校验**：`git.*` 接口统一拒绝绝对路径、盘符、反斜杠与 `..` 段，仓库必须位于当前工作区内；`git show` 改用 `-z` 输出，非 ASCII（中文）文件名不再乱码或串行。
- **搜索替换的数据安全**：保存失败（冲突/写盘错误）时中止替换，未保存标签不被替换结果覆盖；删除目录时连带清理子孙标签、缓冲与 `activePath`；已被忽略的替换位置不再被后续替换改动。
- **Blade 模板格式化**：`.blade.php` 只保留高亮，整篇/选区格式化原样返回，不会被 PHP parser 改写模板。
- **`.env*` 语言识别**：`.env`、`.env.local` 等按 `plaintext` 处理，`environment.ts` 之类不再被误判。
- **引用复制失败提示**：选区引用复制失败时给出明确提示，不再静默。

## 1.12.2（2026-12-18）

### 新增

- **Git diff 按块放弃工作树改动**：工作树 diff 的每个改动块在「暂存此块」旁新增「放弃此块」。确认后 Host 的 `git.discardHunk` 用与 `git.stageHunk` 相同的 hunk 头与内容指纹校验（文件已变化返回 `hunk-stale`，不落盘），再以暂存区为基线只对工作树反向应用：已暂存内容、同文件其他块和索引都不受影响。暂存区视图仍只有「取消暂存此块」，不会把取消暂存误做成丢弃内容。字节级补丁通道保留 CRLF 与 UTF-8；路径与 Git 调用不依赖 shell，兼容 Windows 与 Apple Silicon macOS。

## 1.12.0（2026-12-18）

### 新增

- **Git diff 按块暂存 / 取消暂存**：已跟踪文本文件的 diff 每个改动块上方新增「暂存此块 / 取消暂存此块」按钮，Host 新增 `git.stageHunk`：按当前 diff 的块索引与内容指纹校验后用 `git apply --cached`（取消暂存加 `--reverse`）只应用这一块；按钮显示后文件又被改动则报「改动已变化，请刷新 diff 后重试」并自动刷新，不会错暂存其他行。未跟踪文件需先整文件暂存一次，之后即可按块取消/重新暂存。
- **按工作区恢复标签与光标**：每个工作区独立记住上次打开的普通标签（最多 40 个）、当前标签和光标行列，重启 DSH 或切回该工作区时自动恢复。只恢复仍存在于磁盘的普通文件（已删除的文件静默跳过），不恢复 diff / 提交历史 / Git Graph 等虚拟标签，不恢复未保存内容。

## 1.11.0（2026-12-17）

### 新增

- **编辑器显示设置**：状态栏新增 `Aa NN` 入口，点开可改字号（10–24）、自动换行、Tab 宽度（自动 / 2 / 4 / 8）。偏好存本机 localStorage（`ide-code:editor-prefs:v1`），不写项目文件；确认后立即套到已打开的编辑器与 Git diff 视图，Tab 宽度同时写回 Monaco model，当前文件不用关标签就按新缩进重排。Tab 宽度选「自动」时保持原行为：按语言默认缩进（PHP/Go 等 4 空格）+ 文件内容探测。

### 修复

- **Git 面板推送按钮显示成「↑↑」**：无上游时按钮同时渲染 `arrow-up` 图标和文字 `↑`，又被 `data-active` 染成强调色，看起来像坏图标。改为只在有上游时渲染领先数。
- **Windows 终端链接不认反斜杠路径**：终端里 `src\a.php:12`、`C:\Users\x\a.js:12:3` 这类带反斜杠或盘符的 `文件:行[:列]` 识别不出来（正则只认 `/`）。现在两个分隔符与盘符前缀都认，时间戳/URL 仍不误判。
- **Windows 跨盘撤销删除失败**：回收站固定放在 `TEMP`，项目在另一个盘（如 D:）时撤销删除用裸 `rename` 会抛 EXDEV。删除与撤销改为共用「rename 失败则复制后删除」的跨卷回退。

## 1.10.0（2026-12-17）

### 新增

- **Windows 文件关联打开**：插件加载时在 `%LOCALAPPDATA%\IdeCodeOpen` 写一个 PowerShell 启动脚本，并向 HKCU 注册右键菜单项「IDE编程」（用户级注册表，无需管理员权限，不抢默认打开方式）。点击后写 pending 再 `Start-Process 'dsh://open'`，与 macOS 共用 `open.watch` / `open.ack` 流程；`open.ensure` / `open.status` / `open.uninstall` 均支持 Windows。
- **SSH 可用性提示**：`ssh.hosts` 额外返回 `available` / `binary`（Windows 会额外探测 `C:\Windows\System32\OpenSSH\ssh.exe`）；SSH 面板在找不到 ssh 客户端时直接提示装 OpenSSH 客户端，而不是等连接失败。
- **跨平台 CI**：新增 `.github/workflows/test.yml`，在 macos-latest 与 windows-latest 上跑 selftest。

### 修复

- **Windows 终端起不来（cmd.exe 收到 `-NoLogo`）**：`terminalShellArgs` 从「按平台」改成「按 shell 名」派生参数——POSIX `-l`，PowerShell/pwsh `-NoLogo`，cmd.exe 不加参数。Windows 上 `resolveShellPath` 会回落到 `COMSPEC`（通常 cmd.exe），旧逻辑必然给它传 PowerShell 的开关。

## 1.9.9（2026-12-15）

### 变更

- 发布前文档与版本清理；随后重新发布，仓库与 npm 包中只保留当前版本内容。

## 1.9.8（2026-12-15）

### 修复

- **界面内品牌徽标与 `icon.svg` 同步**：客户端 `G.Seal`（标题栏「IDE编程」徽标、侧边栏图标、空状态大水印、登录面板）按仓库根 `icon.svg` 的几何逐项重画：深蓝黑渐变面板、顶部窗口三点与 8%/12% 白条、8% 白内描边、青→蓝渐变提示符、`#e9f2ff` 光标块。
- 新增 `selftest-client` 断言：`G.Seal` 的配色、关键几何与图元数量必须与 `icon.svg` 同步，只改其中一边会红。

## 1.9.7（2026-12-14）

只做「必要性与安全性复核」留下的三件事：两个缺陷级体验问题 + 一处死代码。

### 修复

- **搜索静默跳过文件**：超过 2 MB 或含二进制内容的文件在 `fs.search` 里被静默丢弃，用户看到的是「没有结果」，而同样的文件能在编辑器里正常打开（`fs.read` 的上限是 4 MB）。现在 `fs.search` 返回 `skippedLarge` / `skippedBinary` 计数，搜索面板结果栏显示「另有 N 个文件未搜索（二进制或超过 2 MB）」，不再假装搜完了。

### 新增

- **搜索的整词匹配开关**（面板 `ab` 按钮，Host `fs.search` / `fs.replace` 的 `options.wholeWord`）：`\b` 只认 ASCII 的 `\w`，`\b中文\b` 永远匹配不上；实现改为按 Unicode 字母/数字判边界（`(?<![\p{L}\p{N}_])…(?![\p{L}\p{N}_])`，即两侧不是字母/数字/下划线），中英文都能用。`u` 标志只在本函数构造时添加，不改变用户自己写的正则的语义。

### 删除

- **`git.log` 死路由**：客户端 0 调用，Git 面板用 `git.graph`（含未暂存文件标注）与 `git.fileVersion`（单文件）已完全覆盖；删除后 `selftest-host` 的提交断言改走 `git.graph`。

## 1.9.6（2026-12-14）

- **换一枚新图标**：终端窗口 + 提示符构图，冷色系（深蓝黑面板 + 青→蓝提示符）。`icon.svg` 为源文件，`docs/icon-180.png` / `icon-512.png` 由 `scripts/render-icon.py` 生成（本机无 cairosvg/rsvg，脚本用 Pillow 按同一份几何 4 倍超采样重画）。
- **README 重构**：顶部改成居中图标 + 一句话定位 + 徽章，补「特性一览」表与目录；内嵌的整段更新日志（与 `CHANGELOG.md` 重复且长期漂移）替换为最近四个版本的要点 + 指向 `CHANGELOG.md` / `docs/ENHANCEMENTS.md` / `docs/KNOWN-PITFALLS.md` 的链接。

## 1.9.5（2026-12-14）

第四轮评审换未覆盖的切面：搜索替换的写入语义、启动回落链、存储健壮性。不新增功能。

### 修复

- **单条与批量替换语义统一**：替换文本里的 `$&` / `$1` / `$$` 只在正则模式展开，字面模式一律原样写入。以前单条替换在字面模式下也会展开 `$&`，且用 `^(?:query)$` 重跑导致正则分组丢失。
- **被「忽略」的匹配不再被全部替换改动**：宿主按 `行:列` 跳过忽略项，替换确认数 = 实际改动数；以前确认数减去忽略项，实际却全替换。
- **非 UTF-8 文件不再被替换写回**：GBK/UTF-16 等文件以前按 utf8 解码再写回，整篇变乱码；现在与二进制同等跳过。
- **分隔条恢复在隐私模式下崩溃**：`localStorage.getItem` 抛错会中断整个编辑器首渲染，读取已改为容错。
- **会话工作区打不开时回落到上次项目**：以前只停在错误页，不再尝试已保存的项目。
- **清理死键**：`IDE_LS.tabs` 全仓无读写，移除以避免误导。

## 1.9.4（2026-12-14）

第三轮评审换未覆盖的切面：保存/整理流水线的数据安全、客户端与宿主的契约一致性、体量与启动实测。同样不新增功能。

### 修复

- **切项目不再丢未保存的内容**：换工作区/目录会清空标签与编辑器缓冲，而自动保存的 700ms 计时器可能还没触发。现在切换前先把仍脏的文件尽力写盘，再清空。
- **⌘S 整理期间输入的文字不再被回灌覆盖**：整理（格式化 + 自检）是秒级操作，期间敲的字属于更新的文本，但整理结果会无条件回灌编辑器。现在只在缓冲仍等于开始时快照的情况下回灌。
- **整理后不再清空撤销栈**：外部回灌以前走 monaco `setValue`，内部会清掉全部 undo 历史。改成一次整体 `pushEditOperations`，整理后的文本仍可 ⌘Z 撤回。
- **同一文件的并发写串行化**：`fs.write` 的 revision 校验到 rename 之间有 await 窗口，两条请求可同时通过校验、后完成者用旧内容覆盖新内容。宿主按 `root+path` 排队。
- **diff 不再把失败当空内容**：读工作树文件或 git 版本失败时以前一律按 `''` 渲染，权限/宿主故障会显示成「整篇删除」。现在只有 `not-found` 才算空，其余弹出错误。
- **源代码管理面板不再吞错误**：`git.repos` 只有「未知的接口方法」才视为旧宿主并退回单仓库模式；`git.status` 失败保留上次摘要并显示原因，不再静默显示 0 处改动。
- **LSP 预热按语言进行**：`lsp.warm` 以前不带 `language`，宿主会把所有语言服务（含约 158MB 的 intelephense）一起拉起。

### 精简

- npm 包体不再分发 `src/` 与 `scripts/`（构建期产物，运行时只用 `client.js`）：包的 tar 体积 3.77MB → 3.4MB，解包 15.26MB → 14.0MB。

### 验证

- 自测：144 / **368**（+2 条并发写断言）/ 93 全过；`client.js` 17 段 → 486.0 KB。

## 1.9.3（2026-12-14）

第二轮全功能双轴评审（宿主运行时 / 客户端运行时 / 文档规格与冗余，三路并行）。本轮不新增功能，只修可复现的故障与已知浪费。

### 修复

- **终端与目录监听不再泄漏**：SSE 请求此前只监听 `req` 的 `aborted`，而流式响应里客户端断开只会触发 `res` 的 `close`，于是取消信号永不触发 —— 每次断开/重连都留下一个终端订阅者（还被持续写入）与一个 `fs.watch`。现在两条事件都接上取消。
- **改 `host/*.js` 不再杀掉用户正在跑的终端**：热重载注册表本来就挂在 `globalThis` 上（为的是下一代接管），但 dispose 又把它们全 terminate 了。现在 dispose 只关本代服务面，PTY 只由 `terminal.close` 结束。
- **LSP 冷启动去重**：同一项目并发两条请求（打开 PHP 文件后的诊断 + ⌘ 点击定义）会各起一个 intelephense，只有一个进会话表，另一个无人回收。现在按 root 去重，复用同一个启动 promise。
- **中文输入法回车不再误触发**：搜索、工作台选择器、项目名、新分支、终端降级输入框的 Enter 都加了 `isComposing` 守卫，输入法确认候选不会顺手打开首项或提交。
- **⌘P 立刻看得到刚新建/删除的文件**：九个写盘路由（write/create/rename/delete/copy/pasteClipboard/upload/trash/untrash）成功后作废快速打开清单缓存，不再等 30 秒 TTL。
- **切项目不再显示上一个仓库的分支**：`git.status` 在途期间切项目，旧结果被丢弃；`fs.read` 同理，旧项目的文件内容不会落进新项目的标签区。
- **终端指针焦点监听成对解绑**：重建终端（切换资源/项目/会话）时旧监听会被移除，不再叠加持有已 dispose 的 term。
- **切换分支前校验分支名**：先过 `git check-ref-format --branch`，以 `-` 开头的伪造值不会被 git 当选项吃掉；只有老 git 缺 `switch` 子命令时才回落 `checkout`，真实失败（脏工作区等）直接上报根因。

### 性能

- **对话流式渲染攒批**：delta 每 60ms 合并一次进状态，之前每个 delta 都重渲染整段对话（2 万字回答≈数百次全列表重渲染）；停止流、完成、切项目、卸载都会先落盘攒着的文本。
- **弹窗层级监听只感知外层变化**：IDE 子树（Monaco 打字）产生的 mutation 直接跳过，不再每批都全文档扫 `[role=dialog]`，并合并到一帧。
- **背景粒子缓存画布矩形**：`pointermove` 不再每次 `getBoundingClientRect()` 强制布局，resize 时失效重算。

### 文档

- 三套自测计数统一到当前 144 / 366 / 93（README、docs/PERFORMANCE.md）；DICT 条数改为 385 / 385；`docs/KNOWN-PITFALLS.md` 四处行号引用与预览阈值（200）对齐；`index.json` 版本对齐 1.9.3；市场文档不再写死 1.0.0。

## 1.9.2（2026-12-14）

全功能双轴评审（Standards + Spec）后的收口版本：修数据安全与行为漂移，削掉评测暴露的 CPU 与体积开销。

> 1.9.1 发布后发现客户端 300MB 预检与服务端上限脱节、产物未保留 utf8 字符集，1.9.2 一并修正（含上传上限统一为 40MB）。两版之间无功能差异，升级到 1.9.2 即可。

### 修复

- **删除/还原/文件消失不再污染缓冲区**：`deleteEntry`、`revertDiffFile`、`pruneMissingTabs` 三条「移出标签」的路径现在同时丢掉编辑器缓冲区。以前同路径文件重新出现时，旧缓冲区会被贴回新标签并置为待保存，自动保存随即用旧内容覆盖磁盘。
- **⌘P 能搜到图片与 PDF**：`fs.files` 与目录遍历改为保留可预览的二进制扩展名（全文本搜索仍然跳过）。1.9.0 能在编辑器里打开图片，快速打开却搜不到，是两套行为。
- **`fs.replace` 原子写**：单点替换与批量替换都改走临时文件 + rename，进程中断不再留下半截文件。
- **上传上限对齐**：单文件上限 300MB→40MB（base64 后约 53MB，仍塞得进 64MB 的 `fs.upload` 请求体），客户端预检同步改为 40MB；以前声明 300MB 却在读 8MB 默认 body 时必然 413。
- **搜索框清空不再回填旧结果**：清空时递增请求序号，在途响应作废。
- **快捷键说明表与绑定一致**：`⌘⇧B` 左栏、`⌘⇧W` 关标签、`⌘⇧/` 快捷键列表（`⌘/` 仍是 Monaco 的行注释）。
- **`dev.version` 返回真实版本**：以前硬编码 `1.0.0`，客户端「Host 是否为新代码」的判断一直失准。
- **诊断日志不带票据**：`/tmp/ide-host.log` 里的 URL 去掉 query，终端 ws 的 ticket 不再明文落盘。
- **IDE 模式下不再扫全页 DOM**：工作区菜单入口的 MutationObserver 在 IDE 模式下直接返回，Monaco 每次打字不再触发整页 `textContent` 遍历。

### 性能

- **`client.js` 压缩**：构建接入 esbuild（`--no-minify` 仍可出可读版），948KB → 500KB（-47%），首屏解析成本同比例下降。
- **vendor 语言包只留可达的**：Monaco 的 `availableLanguages` 只配置 `zh-cn` / `en`，删掉 8 个用不到的语言包（约 1.7MB）。
- **浮层兜底轮询降频**：DSH 浮层 300ms、背板 350ms 的强制布局轮询改为 700ms，拖拽与 ResizeObserver 仍然即时跟随。

### 精简

- 删掉 5 个从未被调用的 `register()` / `registerLint()` 导出、5 个零引用图标、`G.formatBytes`、恒真的 `IDE_LINT_ENABLED` 守卫、终端里没人读的 `outbox`，以及客户端零调用的 `fs.rawUrl` 路由。

## 1.9.0（2026-12-14）

二进制资源预览。

### 新增

- **图片 / PDF 预览**：资源管理器里点开 `.png/.jpg/.jpeg/.gif/.webp/.avif/.bmp/.ico` 与 `.pdf`，不再只显示「二进制文件，无法以文本编辑」。图片等比缩放到编辑器区域，点击切到 1:1 并出现滚动条，底部提示条显示原始尺寸与字节数；PDF 用内嵌查看器。资源经 `GET /ide-code/asset/project/<相对路径>?root=<项目根>&v=<revision>` 流式读取，路径校验复用 `resolveProjectPath`（不许逃出项目根），并按 revision 换 URL 避免改图后命中旧缓存。其他二进制类型维持原空状态。

### 文档

- README 功能清单补充预览一条；`docs/ENHANCEMENTS.md` 记录路由与断言位置。

## 1.8.0（2026-12-14）

可用性增强七项。

### 新增

- **⌘P 快速打开**：模糊匹配项目内文件（子序列匹配，路径越靠前 / 词首命中得分越高），列出相对目录，回车打开、↑↓ 选择、Esc 关闭。文件清单由 Host 的 `fs.files` 提供（Git 项目走 `git ls-files`，非 Git 项目目录遍历，跳过依赖目录与二进制；按项目根缓存 30 秒）。
- **⌘⇧P 命令面板**：列出 IDE 内全部动作与键位，模糊过滤后回车即执行；条目与快捷键表同源（`G.COMMAND_ENTRIES`）。
- **⌘⇧O 文件内符号**：转发给 Monaco 的快速大纲，跳转到当前文件的类 / 方法 / 函数。
- **终端链接**：终端输出里的 `文件:行[:列]` 变成可点击链接（绝对路径、`./` 相对路径、多重目录都认；URL 与 `12:30` 这类时间戳不误判），点击在 IDE 里打开并定位。
- **Git 冲突解决**：冲突文件在源代码管理面板显示 `C` 徽标，点击打开弹层，可选「用我的 / 用对方的 / 两边都要」，合并后自动暂存。带 `expectedRevision` 读改写，期间被 AI 或外部改动会报冲突而不是整篇覆盖；同时支持 diff3/zdiff3 的基线段（合并时丢弃基线段、两侧内容都保留）与带多个点的文件名；多仓工作区按仓库根换算路径。
- **任务运行器（⌥⇧T）**：读项目根的 `package.json` 与 `composer.json`，列出全部可运行脚本，选中后直接在终端里执行。
- **⌥⌘↵ 插入选区引用**：编辑器里选中一段代码，一键把 `@文件 L起-止` 插入右侧会话输入框，不用手工复制粘贴。

### 文档

- README 功能清单与快捷键表同步补充；`docs/ENHANCEMENTS.md` 记录实现要点（路由、纯函数、回归断言）。

## 1.7.3（2026-12-14）

数据安全与健壮性修复，按双轴评审清单落地。

### 修复

- 保存：源文件不是 UTF-8（GBK/UTF-16 等）时拒绝写回，README 注明只读；写盘保留软链与 755/644 权限。
- 删除：Git 还原与「丢弃全部」的未跟踪文件改为移入临时回收站（可手动找回），「丢弃全部」加二次确认。
- 保存竞态：写盘期间继续输入不再被覆盖；页面关闭/刷新前补一次保存。
- 冲突恢复：保存冲突横幅提供「覆盖 / 从磁盘重新加载」两个动作；启动链异常落到错误页。
- 资源管理器：切工作区丢弃迟到响应；目录超 4000 项显示截断提示。
- 资源回收：LSP 会话注册不再互相误删、插件卸载回收语言服务器；Monaco 预加载 model 回收并跟随磁盘刷新。
- 语言表：客户端与 host 合并为同一张 233 项扩展名映射，自测断言二者一致。

## 1.0.0（2026-12-14）

首个版本。

### 身份

- 包名 / 插件 id：`dsh-ide-code`（显示名「IDE编程」），`engines.dsh` 要求 `>=0.3.0-rc.1`。
- 原创 SVG 图标；`locale/*.json` 与 `src/client/00-core.js` 内置默认文案统一为「IDE编程」。
- 内部标识：`/ide-code/*` 路由、`IDE_*` 全局、`ide-*` CSS 前缀、`ide-code:*` 存储 key。

### 兼容 DSH 0.3

- 客户端 `inject` 补 `uiSession.sessionStatus`：DSH 0.2.2-rc.2 起该状态是 inject 服务，缺了会整块渲染报错。
- Host 鉴权兼容 `connection.admit`：0.3 移除了 `requestRejection`，而 `connection.authentication` 在插件 fiber 里不可 inject，`admit` 必抛；改为「抛错即降级放行」（路由 `auth=required` 已在 webServer 层兜底），并保留 0.2 的回退路径。

### 功能增强

- 保存流水线：⌘S 依次整理 → 自检 → 通过才写盘，拦截口径为「本次引入」，可用开关单独关掉整理/自检。
- 格式化：⇧⌥F 全文/选区，Host 侧跑 Prettier，尊重项目 PHP 版本，内嵌块（`<style>` / `<script>`）也格式化。
- Emmet：Tab 展开、⌥⌘G 包裹选区、内嵌块内可用。
- PHP：`php -l` 走常驻 Docker 容器、intelephense 语义层、内嵌块语言服务与诊断、快速修复、代码折叠、F2 重命名。
- 编辑器/面板：问题面板 + F8、HTML 标签自动闭合与联动改名、Git 图、拖拽文件引用、嵌入终端。

### 工程

- 三套自检脚本（`selftest-client` 105 / `selftest-host` 359 / `test-editor` 91），`npm test` 一把跑。
- 新增 `docs/ENHANCEMENTS.md`（改动地图）、本文件。
