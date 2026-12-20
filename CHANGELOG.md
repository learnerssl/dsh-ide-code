# 更新日志

## 1.17.0（2026-12-20）

### 修复

- **PHP 模板内嵌块不遵守项目 Prettier 配置**：`.php` / `.phtml` / `.ctp` 里 `<style>` / `<script>` 的内容走 `⇧⌥F` 时只用硬编码 parser，忽略项目 `.prettierrc` / `.editorconfig`（例如 `singleQuote` 不生效），格式化后产生假 diff。现在内嵌块与外层同样带项目配置和文件路径，块缓存键含配置签名，换配置后不再命中旧结果；按原文 CRLF/LF 保留行尾。
- **状态栏「仅高亮」提示自相矛盾**：CSS / HTML / Vue / Svelte / Astro 等未接语义 LSP 的语言，状态栏先说「仅高亮」又在同一行写「补全 / 诊断可能不可用」，但 Emmet、模板内嵌块补全、诊断与 Prettier 格式化实际可用。现在改为「未接语义 LSP」并按该语言真实能力动态列出 Emmet、内嵌块补全/诊断、诊断与格式化；中英字典归位到 `00-core.js` 单一来源。
- **补全触发过密、旧结果堆积**：基础代码联想延迟从 10ms 提到 80ms；同一 model 的多次 LSP 补全加序号守卫，Host 即使返回过期结果也丢弃（取消信号无法中止 Host 侧请求）；PHP 内嵌补全 miss 回退 LSP 时只读取一次全文，不再为两条路径各复制一份。
- **Git 状态双轮询重复扫描**：App 的 3~4s 根仓库轮询与 Git 面板的 5s 全仓摘要轮询各自调用 `git.status`，根仓库被扫两遍。现在客户端加 2s TTL 缓存，以 root+repo+代次隔离，在途请求复用；手动刷新与工作区状态变化会换代次清空缓存穿透。
- **Windows SSH 连接写死 `ssh` 命令**：`host/ssh.js` 探测到 Windows OpenSSH 的绝对路径（`C:\Windows\System32\OpenSSH\ssh.exe`）只用于展示，点击主机仍在终端执行字面 `ssh <alias>`；PATH 里没有 `ssh` 的 Windows 会报命令不存在。现在把探测到的 binary 透传到终端命令，含空格的路径自动加引号；macOS 仍用 `ssh`。
- **全局搜索逐文件串行读盘**：搜索每个候选文件串做 realpath / stat / readFile，上万文件受 12s 预算截断，命中不全。现在两处搜索循环共用 8 路有界并发池，工作按数组下标归位、`total` / `truncated` / 上限语义不变，结果仍按路径排序。
- **撤回提交在 detached HEAD 上摧毁仓库**：HEAD 处于 detached 且指向根提交时点「撤回上次提交」，`reset --soft HEAD~1` 失败后的兜底 `update-ref -d HEAD` 会删掉 `.git/HEAD` 文件本身，仓库随即报 `fatal: not a git repository`。现在兜底前先用 `symbolic-ref` 判断 HEAD 是否附着分支，仅附着时才执行删除，detached 直接报错保留仓库。
- **Markdown 预览里的相对链接点不开**：预览正文的相对路径链接（如 `./guide.md`）此前按浏览器相对于 `dsh-app://` 解析，无法跳转。现在拦截预览区锚点点击，把站内相对路径交给 IDE 打开；外链、`mailto:` 与 `#` 锚点仍走浏览器默认行为，越界与危险协议被拒绝。
- **Git Graph 连线画到空泳道**：criss-cross merge 下提交连第二父时优先用父提交自身所在行的泳道，而该泳道已被 `splice` 重排，连线落到空位。现在优先取父提交在下一行的实际泳道，找不到才回退；刷新/切仓时同时清空旧选中项，避免侧栏停在已不存在的提交详情上。
- **分支菜单与 Git 状态串仓**：打开 A 仓分支菜单后切到 B 仓，A 的迟到响应会写进 B 的菜单（可能 checkout 错分支）；根仓轮询与 Git 面板子仓状态互相覆盖，状态栏/徽标在两仓间跳变。现在分支响应写回前校验仓库路径一致，Git 面板打开时轮询不再覆盖其状态源。

### 性能

- **大文件每键复制整篇文档**：普通 Monaco 编辑的 `onDidChangeModelContent` 不再每个按键调用 `model.getValue()` 并写缓冲；按键只登记 `path → reader`、切换脏标记并启动 300ms 合并，真正读取（并缓存）发生在 flush、保存、切标签、草稿备份或关闭前。Diff/合并视图仍走即时回调；所有按路径管理缓冲、删除、保存与搜索替换的入口统一经过同一组 helper，避免懒读取器残留或旧缓冲回灌。
- **资源管理器大目录滚动**：文件夹树改为摊平行列表，只挂载视口上下 overscan 内的行，上下用等高占位撑开滚动高度；目录展开、加载/错误/空态、范围选择、右键菜单与拖拽仍按完整可见行索引工作，不依赖 DOM 中所有行都存在。
- **Git 与文件树后台轮询自适应**：合并为一个 1 秒 tick；Git 面板可见 3s、窗口活跃 4s、60s 无交互后 20s，非 Git 目录在资源管理器可见 6s、活跃 8s、空闲 30s；隐藏时跳过，窗口恢复可见立即刷新 Git；Git 仓库摘要轮询仅在源代码管理面板可见时运行。

### 修复

- **标准 LSP 补全丢失 snippet 与精确替换区间**：外部 LSP 的成员/函数补全此前被客户端重建成纯文本候选，丢弃了 `textEdit`/`textEditText`、`insertTextFormat: 2`、`filterText`、`sortText`、`preselect` 与文档字段。现在 Host 透传这些字段（含 TextEdit 与 InsertReplaceEdit 两种形态），客户端按 LSP 的 0-based 偏移转成 Monaco 1-based 区间，snippet 占位符可正常插入并按 Tab 跳转，排序、过滤与预选结果保持语言服务原意。
- **项目外定义无法打开、虚拟 URI 定义静默失败**：语言服务返回项目目录外的 `file://` 定义（如 Python 标准库、Go 模块缓存）时，点击曾直接报错。现 Host 记录语言服务近期返回的外部定义路径（10 分钟 TTL、最多 500 条），提供受限只读 `lsp.readExternal`（2 MB 上限、拒二进制、未登记路径拒绝），客户端用只读标签打开并保留行列；`jdt://` 等无本地文件的虚拟 URI 明确提示当前无法打开，不再静默无响应。
- **Windows 正斜杠根路径导致项目白名单查询失败**：编辑器把 `G.projectRoot` 中的反斜杠转成斜杠用于路径匹配，但 Host 的项目注册表用系统原生 canonical root 精确查找；Windows 上语言服务请求可能因此报 `project-not-open`。现在项目白名单会先归一化正/反斜杠、尾斜杠及 Windows 大小写后再匹配，同时兼容 macOS 符号链接的真实路径。

- **外部 LSP 实时诊断未接入编辑器**：`runLint` 的入口白名单此前只允许 JavaScript / TypeScript / PHP / HTML / Vue / Svelte，Python（Pyright）、Go（gopls）、Java（jdtls）、Rust（rust-analyzer）、C/C++（clangd）、C#（csharp-ls）、Kotlin、Swift、Ruby、Lua、Dart、SQL 虽然已在能力矩阵中声明诊断并通过 Host 测试，编辑器中却从未触发 `lsp.diagnostics`。现按 `shared/languages.js` 的能力矩阵统一分发本地语法检查（JS/TS/PHP）、外部 LSP 语义诊断和内嵌块诊断三路，互不阻塞；同时把 `ideLintCapabilities` 暴露给单测覆盖全部语言。
- **工作区符号搜索只认当前标签语言且不随输入刷新**：`⌘T` 原先只按打开时标签的 LSP 语言请求一次 `workspace/symbol`，且在 JS/TS 文件中即使项目是 Go/Java/Rust 也不会询问已安装的语言服务。现在 Host 在未指定语言时按项目根标记文件与源码扩展名探测外部 LSP（PHP、Python、Go、Rust、Java、Kotlin、C#、C/C++、Ruby、Swift、Dart、Lua，clangd 去重），客户端弹窗输入 180ms 防抖实时搜索、忽略过期响应并在关闭/切换项目时取消；结果超过 300 条时在弹窗内提示。原有本地声明扫描兜底保留。

## 1.16.0（2026-12-19）

### 新增

- **资源管理器文件夹重命名**：右键文件夹的菜单现在也有「重命名」（此前只对文件显示）。重命名走既有的 `fs.rename` 与 F2 同一路径，会自动同步该文件夹下已打开标签与缓冲的新路径，仅改大小写时兼容 macOS APFS / Windows NTFS 的大小写不敏感文件系统。

## 1.15.0（2026-12-18）

### 修复

- **双端兼容**：Windows 任务运行器送命令原本用 LF 结尾，cmd/ConPTY 下不会执行，改用 CR（POSIX PTY 同样接受）；Windows 上语言服务与 npm 自动安装的子进程由 cmd.exe 包装，裸 `kill` 只结束壳、真正服务变孤儿，改为 `taskkill /T /F` 终止整棵进程树；macOS 剪贴板逐行 POSIX 路径不再 `trim`，保留合法的首尾空格文件名；Windows 上传文件名按平台替换 `< > : " / \ | ? *` 等非法字符并去首尾空格/点，macOS 仍保留上述特殊字符；Git 提交提示移除硬编码的 `⌘⇧↵`，双端措辞一致。
- **编辑与搜索性能**：PHP 一次诊断里 `model.getValue()` 原本调用三次（语法检查 / 语义诊断 / 内嵌块诊断各一次），大文件等于整篇文档复制三份并跨 IPC 传三份，改为取一次复用（末尾版本校验不变，编辑期间的旧结果照旧作废）；搜索结果一次渲染上千 DOM 行会卡顿，现只渲染前 100 个文件 / 300 处匹配并在摘要提示被隐藏的数量，搜索与「全部替换」仍作用于完整结果。
- **修复存在未保存草稿时 IDE 覆盖层渲染崩溃**：草稿恢复回调 `advanceDraftPrompt` 的依赖数组在渲染期引用了尚未初始化的 `patchTab`，压缩后表现为 `Cannot access 'nt' before initialization`，导致重开工作区时整个 IDE 白屏。已将 `patchTab` 声明上移到依赖它的回调之前，并补充源码顺序断言防止回归；真实桌面验证草稿提示、恢复、保存合并均正常。

### 新增

- **保存冲突对比合并**：磁盘被外部或 AI 改动导致保存返回 `revision-conflict` 时，不再只提供「覆盖 / 重载」二选一；本地未保存内容立即备份并进入左侧最新磁盘（只读）/ 右侧本地草稿（可编辑）的合并视图，工具栏「保存合并结果」把右侧结果写到最新磁盘版本之上并转回普通标签；如果保存期间磁盘再次变化，左侧刷新为最新内容、右侧草稿保留并提示再次保存。合并结果不会自动写盘，自动保存也跳过合并标签。
- **未保存草稿恢复**：编辑器有未保存修改时约每 0.4 秒以及关闭/切换项目/页面隐藏时把正文备份到本机 `~/.dsh/ide-code/drafts`（Host `fs.draftSave` / `fs.draftList` / `fs.draftRead` / `fs.draftRemove`），按项目根与相对路径隔离，单文件上限 512 KiB，超出跳过；不写项目文件。重启或回到工作区后逐个提示「恢复草稿 / 丢弃」（检测到基线版本变化会额外提示），恢复只回到编辑器缓冲，随后保存仍走版本冲突检测和对比合并；保存成功、无修改、关闭或放弃后清理草稿。
- **重开刚关闭的标签**：`⌘⇧T`（Windows `Ctrl+Shift+T`）按项目恢复最近关闭的普通文件标签及行列位置，每项目最多 20 条；文件已删除则继续尝试更早的条目；不重新打开虚拟 diff / Graph / 历史标签。Windows 的任务运行器快捷键调整为 `Alt+Shift+T`，避免与重开标签的 `Ctrl+Shift+T` 冲突。

### 测试

- `selftest-client` 断言任务命令用 CR 提交、提交提示不含硬编码 `⌘`；`selftest-host` 断言进程树终止按平台分流、剪贴板路径保留首尾空格、上传文件名非法字符清洗与回退。
- `selftest-client` 补充诊断单次取内容的源码断言与搜索渲染上限 `G.limitSearchRender` 的截断断言；`test-client-races` 注入同款纯函数定义，避免测试桩行为漂移。
- `selftest-client` 补充草稿资格、重开历史与跨平台快捷键断言；`selftest-host` 补充草稿落盘/隔离/超限/删除测试；`test-client-races` 补充保存冲突与合并视图保存/再次冲突测试。

## 1.14.1（2026-12-18）

### 修复

- **修复 1.14.0 启动时与 DSH 内置快捷键冲突导致 web boot 失败**：1.14.0 把 IDE 快捷键命令注册进 DSH 原生快捷键表，与 `pane.fullscreen.toggle`（`⌥⌘↵`）、`session.search`（`⌘K`）、`workspace.files`（`⌘P`）、`browser.new`（`⌘T`）和 `session.toggleRead`（`⌘⇧U`）的默认绑定重叠，DSH 注册表检测到冲突后抛错，导致 `dsh-client-ui-workspace`、`dsh-client-ui-sidebar-right` 等内置插件启动失败。现移除原生快捷键注册；IDE 模式下改为在命令派发层改派实际占用这些按键的 DSH 内置命令，未被占用的键继续走页面快捷键桥，经典模式保持原生行为。新增回归断言防止再次注册。

## 1.14.0（2026-12-18）

### 新增

- **跳转历史（后退 / 前进）**：F12、⌘/Ctrl+点击、`⌘T` 工作区符号、问题面板、终端链接与标签切换都会记录出发位置；标签栏左侧提供 ← / → 按钮，macOS 快捷键为 `⌃-` / `⌃⇧-`，Windows 为 `Alt+←` / `Alt+→`（分别避开 Option+方向键与 Ctrl+-），命令面板与快捷键表同步收录。历史按项目隔离、每侧最多 50 条并合并连续相同位置；向后返回时尝试重开已关闭的目标文件，打开失败不消耗历史。
- **Markdown 预览**：`.md` / `.markdown` / `.mdx` 编辑器右上角新增「预览 / 源码」切换；零依赖安全渲染标题、列表、任务项、表格、引用、代码块、链接与相对路径图片，原始 HTML 一律按文本显示，危险协议与越出项目根的图片路径被丢弃，站内标题锚点可直接跳转。
- **F2 标准 LSP 跨文件重命名**：优先走 `textDocument/rename`，支持 `changes` / `documentChanges`，所有文件的编辑先整体校验再落盘；项目外、文件级操作、非法或重叠范围整批拒绝；服务明确不支持 rename 时回退原引用替换，超时或服务报错直接提示。适用于 Windows 与 Apple Silicon（沿用现有语言服务探测与路径处理）。
- **Rename / Quick Fix / Workspace Symbols 协议补齐**：新增 `lsp.rename`、`lsp.codeActions`、`lsp.workspaceSymbols` Host 路由；快速修复合并标准 LSP 的 quickfix / organizeImports / fixAll（仅当前文件、去重、上限 50）；`⌘T` 工作区符号优先走 `workspace/symbol`，无语言服务时扫描项目 JS/TS/Python 声明并跳过 `node_modules`。
- **任务运行器增强**：除根 `package.json` / `composer.json` 外，收集根 `Makefile`、工作区各 `package.json` scripts 与 pytest / go test / cargo test 常见测试入口；按项目记录上次实际运行的任务，`⌥⌘T` 直接重跑。

### 修复

- **图片在桌面端无法预览**：项目资源 URL 改为站内相对地址，由桌面壳的 `dsh-app://` 协议转发请求；此前拼成 `http://127.0.0.1` 绝对地址，直连不带桌面私有 cookie 会 401。Markdown 预览里的相对图片同路径同样修复。
- **跨项目竞态与未保存数据保护**：切换项目时未保存标签保存失败会中止切换并保留缓冲；全局替换确认快照项目、查询与替换条件，切换项目后失效，不再把旧查询写入新项目；保存响应、替换后回读与磁盘重读等迟到的异步结果按项目和标签校验，过期响应直接丢弃，避免覆盖新项目标签或用户刚输入的内容。
- **文件边界与写盘安全**：项目路径越界改为按路径段与 realpath 校验；搜索替换跳过指向项目外的软链；原子写入保留真实目标和权限位，不把软链换成普通文件；Git 放弃改动前解析真实路径，避免移走项目外文件；大小写不敏感文件系统上仅改大小写的重命名可正常完成，同一文件的不同路径别名共享写队列；显式空内容与缺省内容分开处理，格式化器空输出不再当作成功返回。
- **LSP 与外部工具健壮性**：修复 LSP 会话并发启动/释放、诊断锁异常时未释放以及超时进程回收问题；外部格式化器按回退链逐个尝试，失败或空输出才继续下一个；Prettier 保留并合并用户配置的插件；Windows 外部工具超时改用 `taskkill /T /F` 结束整棵进程树；`open-with` 读取待打开路径只剥离行尾 CR，保留合法文件名中的首尾空格；快速文件查找不再误拒绝规范路径。
- **终端、聊天与 Git 图并发保护**：终端会话创建、销毁与输入队列避免重复会话和待处理计数泄漏；聊天渲染与 Git 图补齐异步竞态保护，过期结果不再写回当前界面。
- **Diff 快捷键与跨平台快捷键**：Diff 视图下编辑类快捷键作用于可见的 diff 编辑器，不再驱动隐藏的主编辑器；快捷键显示与匹配统一按平台生成，Windows 用 `+` 拼接、Linux/macOS 保持 DSH 原生格式，目录项与注册键对齐。
- **回归测试补齐**：新增/扩充 LSP 回归、客户端竞态、终端、终端客户端、聊天渲染与语言自测并接入 `npm test`，覆盖跨项目切换、迟到响应、软链边界及 Windows/Linux 快捷键分支。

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
