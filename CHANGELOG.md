# 更新日志

## 1.19.14（2026-12-29）

### 修复

- **凭据目录判定**：`~/.dshrc`、`~/.sshrc`、`~/.config/ghost` 这类与凭据目录共享前缀的普通路径不再被当成敏感文件拒绝；目录本身与目录下文件仍拒绝。
- **终端 UMD 全局恢复**：加载 xterm 期间隐藏 `module`/`exports`/`define`，恢复时只清掉仍为空的全局，不再删掉别的插件新挂的 AMD `define`；脚本请求 15 秒超时并移除挂起脚本，避免整页 AMD 长期失效。
- **终端标签无障碍**：标签栏补 `tablist`、`aria-controls` 与漫游 tabindex，左右方向键可切换并移交焦点，与编辑器标签一致。
- **测试假绿**：保存串行队列补同路径排队/异路径并行行为断言；客户端 8 个导出守卫改为缺失即红；LSP npm 安装断言环境不含凭据哨兵。
- **发布时点**：`index.json` 的 `publishTimestamp` 改为打包前一刻重写（市场排序与展示日期用；24 小时发布等待期由 npm 发布时间决定，改它不影响等待期）；市场提交文档与 README 更新日志补到当前版本。

### 修复（第21轮补发）

- **AI 回合收尾与恢复**：断线/空转按 `ai.turnAbandon` 收尾，恢复时整文件与 hunk 恢复对 oversize 快照同样拒绝。
- **皮肤接线**：模式切换与 `pagehide` 接入皮肤停用/恢复。
- **LSP 安装环境**：npm 补装只传 `filteredEnvironment`，stderr 尾部最多 64 KiB。
- **PHP 容器与文件操作**：docker 启动返回空串不再误判成功；复制失败清半成品目标。
- **未知错误码**：英文界面回落到通用错误文案。
- **保存与改名竞态**：普通/合并/对比保存共用串行队列；改名与 diff 收起时发 `didClose`。

### 修复（第24轮补发）

- **回合互斥补口**：拉取、暂存、隔离工作区合回与还原/切分支同口径拒绝 AI 回合进行中执行。
- **回合幽灵指针**：收尾写完 done 清单后崩溃留下的 active 指针，sweep 按清单状态清理，不再永久显示回合进行中。
- **用户保存登记失败**：登记不进去时中止保存并报错，不再让回合撤销把用户刚写的内容当 AI 改动覆盖。
- **LSP 文档版本与关闭**：重开文档版本继续递增，迟到旧代诊断不再被当当前；关闭走每 URI 队列，排队的 change 不会在 close 后留下幽灵文档。
- **Git 还原**：悬空/越界软链只跳过并上报 `skipped`，不再整批 400；先还原已跟踪文件再移未跟踪文件，失败时文件不会静默消失。
- **编辑器保存竞态**：写盘期间又变脏时「保存并关闭」拒绝关闭；保存刷新不再关掉带未保存输入的 diff 标签；新建工作区先切项目根再开会话。
- **终端标签点击**：点击传 `session.id` 而非 React 事件，终端不再整块隐藏；遗忘项目即使无会话也删空组，spawn 完成后 PTY 不落进已遗忘项目。
- **复制失败提示**：Git 面板与编辑器复制失败不再假装成功，按错误提示。
- **PHP 检查完整性**：`php -l` 没跑完时不再当成通过（结果带 `complete`，客户端两处以此判定）；版本探测只向上到工作区根，不再被父目录 `composer.json` 带偏。
- **打开方式追加**：macOS applet 写 pending 改为尾追加，冷启动窗口内连开两个文件不再覆盖第一个；菜单图标换用已存在的图标名。

### 修复（第25轮补发）

- **重复保存失败回滚**：同一回合同一路径第二次保存失败时，只撤销本次新增的用户写入登记，不再把早先成功保存的登记一起删掉，AI 回合撤销不会覆盖用户内容。
- **终端并发与探针**：关闭最后一个会话不再提前删掉空分组，spawn 完成后的 PTY 不会被误判为已遗忘项目的孤儿；探针兼容同步返回 void 的写入实现。
- **Git 还原与回合互斥**：`git add -N` 的文件与「已暂存删除后又出现未跟踪内容」的路径按未跟踪/跳过处理，不再清成 0 字节或覆盖；拉取、暂存、隔离工作区合回与还原/切分支同口径拒绝 AI 回合进行中执行。
- **LSP 重建限流**：无 version 推送的服务首诊超时会重建会话，但同一根与服务两分钟内只重建一次，gopls 整库索引不再陷入反复 spawn/索引。
- **转定义截断**：命中上限或 7 秒预算提前退出时返回 `truncated`，前端能区分「没找到」与「没扫完」。
- **目录与搜索**：`fs.list` 先排序再截断，子目录不会整批消失；`rg` 预筛未命中的文件不占 `maxScanned` 配额；同名候选不再截断 200，上传查重不再误报「项目里没有」。
- **流水线预览失配**：预览期间缓冲被改过时留在弹窗说明并中止，不再静默丢弃用户已看到的内容。
- **快捷键与输入法**：字母快捷键同时按 `event.code` 匹配，非拉丁布局下 ⌘S/⌘P 恢复；输入法取消候选的 Esc 不再关闭弹窗/查找框；只读、diff 与外部文件的脏标签关闭前备份草稿。
- **菜单夹视口**：标签右键菜单与转定义候选按实际高度夹在视口内，靠边时末几项可点。

### 修复（第26轮补发）

- **Git 还原 intent-to-add**：`git.discard` 里的 `.catch` 误挂在参数数组字面量上，遇到 `git add -N` 文件就抛 `.catch is not a function` 令整批还原失败；改为挂在 `git()` 返回的 Promise 上。
- **Monaco 加载门禁**：loader 或 AMD 模块请求挂起时 `ideMonacoPromise` 永久 pending 且全局 `module`/`exports` 被删；补 15 秒超时、移除挂起脚本并恢复全局，恢复时只删仍为空的全局。
- **皮肤设置保存**：IDE 会话中通过官方设置弹窗改动皮肤偏好后，退出时不再把整键覆盖回进入前快照，只补回临时关闭的粒子与动效两项。
- **跨工作区上传**：资源管理器批量粘贴/拖入文件编码或上传期间切换工作区时，按工作区代次中止，不再把文件写进切换前的旧工作区。

### 修复（第27轮补发）

- **快捷键焦点归属**：原生命令改派与 ⌘K 兜底按焦点区域约束，终端读线输入不再被改派吞掉或误关标签，普通输入框不再触发清终端。
- **用户保存保护**：同路径并发保存补登与批量替换真实大小写路径登记，避免 AI 回合撤销覆盖用户编辑；Linux xclip EPIPE 不再崩 Host。
- **定义与格式化**：候选扫描触顶如实报 `truncated`；有独立外部格式器的语言不再误借无格式化能力的 LSP 兜底白等 20 秒并触发安装。
- **PHP 检查与终端票据**：常驻容器冷启动单飞，避免并发互删容器导致 30 秒诊断失效；桌面壳票据表跨 Host 热重载保留。
- **引用与任务串台**：无行号引用 chip 可点击、插入失败不再粘贴源码正文；跨工作区迟到任务输入不再污染当前工作区任务状态；提交版本非 UTF-8 显示明确提示而非空差异。

### 修复（第28轮补发）

- **热重载状态归属**：AI 回合锁、快照缓存与 LSP 收尾跨代一致，改 `host/*.js` 不再并发失锁或误杀语言服务全量重建索引。
- **搜索与替换口径**：Git 预筛保留二进制跳过计数；批量替换的 revision 指纹按磁盘真实大小写匹配，避免误跳过 stale 校验。
- **进程与引用围栏**：Docker 超时杀整棵进程树防 Windows `.cmd` 残留；历史标题 chip 跨工作区点击不再按同名路径打开错文件。

### 修复（第29轮补发）

- **保存锁序**：同路径并发写补登移到路径写锁外，避免与撤销回合的 root→路径锁序形成循环等待。
- **嵌套仓库守卫**：8 处改工作树的 Git 操作统一按项目根检查 AI 回合，嵌套仓库不再绕过互斥。
- **搜索与单点替换**：非 Git 搜索文件枚举与候选扫描同口径；经软链单点替换同时登记真实目标，撤销不再覆盖用户编辑。
- **刷新恢复**：持久化 IDE 模式刷新后补暂停皮肤动效。

## 1.19.13（2026-12-29）

### 修复

- **工作区菜单入口**：宿主「编辑工作区」菜单项带省略号（显示为「编辑工作区…」），精确等值匹配仍认不出模板项，入口继续缺席。菜单项识别改为接受尾随省略号。
- **LSP 自动启动与消息头**：自动启动不再把项目 `node_modules/.bin` 注入 PATH 或作为搜索根；消息头无分隔符且超限时清空缓冲并终止进程树。
- **AI 回合与恢复安全**：工作树放弃/切分支按项目根守卫正在运行的回合；整文件与 hunk 恢复对 oversize 快照同样拒绝；批量 replace/copy/paste/upload 逐项登记用户写入。
- **文件写入与保存串行**：`fs.write` 拒绝超过 4MB 文本，软链保存按真实目标登记；同一路径保存串行化，双 ⌘S 不再假报 revision-conflict。
- **dockerHint 与重命名**：未探测 Docker 时不再弹不可用提示；重命名后自动保存计时器清掉旧句柄并由 effect 重建。

## 1.19.12（2026-12-29）

### 修复

- **工作区菜单入口**：宿主把工作区菜单的「重命名」改成「编辑工作区」后，按旧文案识别菜单容器的逻辑整段失效，工作区「...」菜单里的「IDE编程」入口消失。识别与模板项判定改为同时认新旧文案。
- **AI 回合崩溃遗留**：快照写入 manifest 与 active 指针之间被杀/写盘失败时，会留下没有指针的 active 回合，导致之后所有回合被判时间重叠、撤销永久 409。根锁内回收无指针或超过 12 小时的孤儿 manifest，且只清指向该回合的指针。
- **工作区遍历**：`walkWorkspace` 的 `queue.shift()` 改为游标遍历，避免目录多时在回合快照根锁内出现 O(n²)。
- **暂存/丢弃分块**：`git apply` 超时从 30s 提到 120s，降低超时 SIGKILL 遗留 `index.lock` 卡死后续写操作的概率。
- **经典模式文件粘贴**：未打开项目时，非图片文件粘贴不再被插件截走成「无工作区」报错，改为放行 DSH 原生附件处理。
- **AI 回合只读 diff**：不再渲染点了无反应的「放弃此块」按钮，只保留「撤销此块」。
- **停靠会话根**：移除与同段注释实测结论相反的 `contain: layout paint`，避免增加流式滚动成本与改变 fixed 后代包含块。
- **终端探针**：`terminal.probe` 写入超时不再记成成功（仅 `writeOk === true` 才置成功）。
- **剪贴板**：资源管理器多选复制时单个项已删除/改名不再整批失败，逐条降级；失败文案按平台区分，不把 xclip 原因套到 macOS/Windows。
- **输入框焦点保护**：输入框失焦时不再执行 `execCommand`，@ 路径不会误写进 Monaco 源文件；粘贴/拖拽引用先校验焦点归属。

## 1.19.11（2026-12-27）

### 工程

- **ESLint 最小规则进测试链**：`npm run lint` 先拼接未压缩的客户端产物再检查（`no-undef` / `no-dupe-keys` / `no-unreachable` / `no-const-assign` / `no-self-assign` 等），`npm test` 第二位执行。抓到一个真实的重复对象键（AI 会话面板 `ChatDock` 的 `theme` 传了两次）。不开 `no-use-before-define`：该规则不区分「闭包里稍后执行」与「渲染期立即读取」，客户端与测试桩上会产生大量误报。

- **`G.api` 兜底超时**：Host 端外部命令都有超时，但进程卡死、socket 挂起、网络盘不响应时请求永不返回，UI 会永久转圈。现在 120 秒无响应抛 `api.timeout` 可读提示；调用方显式传入的 `signal` 仍可提前取消，超时与主动取消分开判定。
- **`scripts/release.mjs`**：版本三处（`package.json` / `package-lock.json` / `index.json`）+ `CHANGELOG` 未发布小节 + README/`PERFORMANCE.md`/`RELEASE.md` 的测试计数，一次命令完成并跑完整测试、重建产物、`npm pack`、本地提交；push / publish / tag 只打印命令，不自动执行不可逆步骤。

## 1.19.10（2026-12-27）

### 性能与体验
- **静态资产缓存**：Monaco 主包 `editor.main.js` 有 3.6MB，资产响应此前无任何校验器，每次刷新 IDE 都无条件全量重传。现在按 mtime+size 返回 `ETag` / `Last-Modified`，刷新走 `304` 只回几十字节；内容一变 mtime 必变，不会拿到旧文件。
- **工作区会话恢复**：恢复期间用户手动点开别的文件时，后续静默打开与末尾的 `setActivePath` 都会让位，不再把焦点抢回恢复清单里的文件。
- **CI**：测试矩阵增加 Node 24（本机 DSH 跑 Node 24，此前只测 22）。

### 修复
- 修复打开 IDE 白屏：`definitionPicker` 的 Esc 状态桥在声明之前就被渲染期读取（TDZ，报 `Cannot access 'definitionPicker' before initialization` / 压缩后 `'tn'`）。新增渲染冒烟 `scripts/selftest-client-render.mjs`，用假 React 真实调用根组件，防止同类顺序问题再进发布。
- **语言服务落点**：懒装的语言服务器与 intelephense 索引缓存从插件包目录移到 `~/.dsh/ide-code/`（可用 `IDE_CODE_LSP_HOME` 覆盖）。`dsh plugin add` 升级后不再重新联网补装、也不再重建整库索引；手动补装命令提示同步改为 `npm install --prefix <状态目录> <服务名>`。
- **搜索**：Git 项目优先用 `ripgrep` 预筛候选文件，命中文件仍由 JS 逐行复核（窗口、列号、`matched`、非 UTF-8 跳过与截断语义不变）；rg 不可用或正则不受支持时回退原实现。未命中文件不再逐文件读盘。
- **语言服务会话**：关闭文件标签后发送 `textDocument/didClose` 并清理该 URI 的文档与诊断缓存；此前文档常驻，长会话反复开关文件会涨内存、重开还可能读到旧诊断。
- **发布校验**：`node scripts/sync-language-docs.mjs --check`（`npm test` 首位）现在同时校验 `package.json` / `package-lock.json` / `index.json` 三处版本一致且 `publishTimestamp` 存在，防止市场索引与上架包版本漂移。

## 1.19.9（2026-12-27）

### 性能与体积

- **依赖**：`intelephense`、`pyright` 从 `dependencies` 移到 `devDependencies`，发布包不再预装语言服务器；首次打开 PHP/Python 文件由 Host 既有的 `ensureServer()` 自动 `npm install` 补装（联网，约 20–60s，离线失败明确报错）。每个 profile 的基础安装体积减约 120MB；本地开发与测试仍在 `npm install` 时装齐。

### 修复

- **Host（第六轮审计）**：AI 回合进行中用户手动复制/粘贴整个目录时，现在把目录展开成逐个文件路径记入 `userPaths`；此前只记目录本身，「撤销整轮」会连带删掉目录里用户自己的文件。
- **Host**：批量替换携带搜索时的内容指纹（内容 + mtime），确认期间被外部改过的文件整文件跳过并提示，不再按漂移的行列硬改；打满每文件 50 条上限的结果明确标为截断。部分文件写失败现在会在面板提示，不再静默当成功。
- **Host**：Git「撤销所有改动」的确认文案明确说明已暂存改动也会被丢弃；暂存/未跟踪清单读取失败（index.lock、超时、权限）会中止操作，不再按「没有改动」继续执行破坏性命令；行历史查询去掉 `--no-renames`，重命名前的提交重新可见。
- **客户端**：工作树/暂存区/提交 diff 遇到超限或二进制文件会明确拒绝打开，不再显示成空 diff 误导「无改动」；只读对比视图不再接受格式化命令；提交详情里从行历史打开「本次提交新增的文件」不再误报文件不存在。
- **客户端**：Git 面板右键「丢弃文件改动」对已跟踪文件也弹确认（与 diff 工具栏的「还原」一致）；格式化整篇替换后恢复光标与滚动位置；切换项目根清空 viewState 缓存。
- **客户端**：问题面板收入 info/hint 级诊断（PHP「未使用导入」等此前被静默丢掉），明细被 200 条上限截断时给出提示；暂存一块后只关闭本次 diff 标签，不再连带关掉同路径普通文件标签。
- **Host（第五轮审计）**## 性能与体积

- **依赖**：`intelephense`、`pyright` 从 `dependencies` 移到 `devDependencies`，发布包不再预装语言服务器；首次打开 PHP/Python 文件由 Host 既有的 `ensureServer()` 自动 `npm install` 补装（联网，约 20–60s，离线失败明确报错）。每个 profile 的基础安装体积减约 120MB；本地开发与测试仍在 `npm install` 时装齐。

### 修复

- **Host（第五轮审计）**：终端里点项目外路径的票据与语言服务返回的外部定义，现在共用一份凭据/密钥拒绝名单（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.dsh`、`~/.netrc`、`/etc/shadow` 等）。此前只要路径在终端输出里打印过（npm postinstall、构建日志都能做到）就能把私钥读成只读标签。`lsp.status` 也补上项目白名单。
- **Host**：客户端诊断日志（`dev.log`）改为默认关闭，与 `IDE_CODE_DEBUG=1` 同一开关，和 README 的「请求日志默认关闭」一致；常开会把绝对路径持续写进 `$TMPDIR`。
- **客户端**：⌘K 在普通输入框/文本域里不再被当成「清空终端」并吞掉原生按键；分支切换/新建/改名/删除同一时间只放一个请求，连点不会再并发 `git checkout`；终端关闭等 Host 确认成功后再移除标签（Host 报会话不存在也移除）；git 轮询瞬时失败不再抹掉分支名、改动数与文件徽标；复制到系统剪贴板失败会提示。
- **Host**：`open.ensure` 注册失败不再被客户端整段吞掉，启动时提示一次。
- **发布面**：版本号升到 1.19.9，CHANGELOG 小节与 README 安装命令、懒装说明同步。
- **Host（第四轮审计）**：AI 回合进行中用户亲手新建/重命名/复制/粘贴/上传/删除的文件现在都会记进 `userPaths`，「撤销整轮」不再静默删掉这些文件或把旧路径恢复错位（此前只记 `fs.write` 与批量替换）。批量替换一次只抢一把 root 锁。
- **Host**：Emmet 展开接受 `body[contenteditable]` 触发的输入事件（无 `keydown` 的软件键盘/输入法回车不再展开失败）；括号折叠把标签内 `>`、`=>` 视为箭头而非括号，`<div a={b}>` 尾部不再被误当未闭合标签。
- **Host**：补全 `documentation` 对象统一拍平；`highlightMarkdown` 的 XSS 白名单补 `mark/hljs` 类与 `data-*` 属性。
- **客户端**：文件树方向键/Home/End 选中读到 `row.entry`（此前写进 `{path: undefined}`，Enter/F2/Delete 全部失效）；搜索面板 IME 合成中的 Esc 不再清空查询。
- **客户端**：暂存/工作树 diff 与 Git 面板右键菜单按「来自哪一列」判断动作，部分暂存文件（`MM`/`AM`）不再被下一次刷新关掉工作树 diff、也不再在未暂存行显示「取消暂存」。
- **客户端**：diff 工具栏的「还原文件」先确认（`git restore` 在 IDE 内不可撤销）；「全部替换」按完整结果集授权与替换，不再只覆盖渲染上限内的 100 文件/300 匹配。
- **客户端**：转到定义的多结果菜单进入 Esc 层级并聚焦首项；标签栏活动标签自动滚入视口，方向键切换且只保留一个 Tab 停靠点；Quick Open 缓存随文件树变化立即失效；`open.watch` 收到 `unsupported` 后停止重连（此前每 1.5s 重开一次流）。

- **Host（第三轮审计）**：未知异常的 `message` 不再原样下发（`fs.stat` 等 ENOENT/EACCES 会带绝对路径，404 变 500），统一 `内部错误` 并写 Host 日志；静态资源写到一半出错改 `res.destroy()`，客户端能看到失败而不是把截断内容当完整文件；`decodeUriPath` 移进 API/`/asset` 的 `try`，`%zz` 这类越界请求恢复插件自己的 400 JSON 契约。`/asset` 的 vendor 文件按 realpath 复核，软链不能指到包外。
- **Host**：终端输出 SSE 的 `Access-Control-Allow-Origin` 从前缀放行改为精确放行 `dsh-app://app`（`dsh-app://evil` 这类同前缀来源不再能读票据 URL）。
- **Host**：「打开方式」的 AppleScript 每次不再清空 pending 文件（冷启动/第二次请求不再抹掉上一次），读取侧按路径去重；HTML 正文里 `Hello.`、`Text` 这类句尾/大写单词不再被 Emmet 展开成标签（jsx/tsx 的组件名照旧展开）；PHP 7.3+ 的 `LABEL);`、`LABEL, 1)` heredoc 收尾能正确结束，不再把正文当代码。
- **Host**：括号折叠识别 JS 正则字面量与模板串，`/["']/` 之后的括号不再被吞；`//` 只在对应该语法的语言里算行注释。
- **客户端**：删除页面级一次性自检（2s 后抢编辑器焦点并全选，配合自动保存可能写盘）；diff 编辑器依赖去掉 `theme` 与 2s `dev.log` 计时器，切换明暗主题不再销毁重建 diff（撤销栈、光标、滚动保留）。
- **Host**：`fs.write` 缺 `path` 时先做参数校验再进写锁，返回 400 `missing-argument`（此前对 `undefined` 做字符串操作抛 TypeError → 500 裸文案）。`fs.list` 传入文件路径改回 400 `not-dir`，不再裸 ENOTDIR 500。
- **Host**：`fs.copy`/`fs.upload` 批量操作中单个文件失败只记 `failed` 并继续：已落盘的副本随 `written`/`copied` 返回（上传先整体预检大小再逐文件写），客户端按部分成功提示；此前中途抛错让整批返回 4xx，用户看不到已完成的副本。
- **Host**：内嵌（模板 `<script>`/`<style>`）补全的 `documentation` 拍平成字符串再下发，客户端此前只认字符串，`{value}` 对象导致文档永不显示；`assist` 的 `wordAt` 校验行列为整数，缺参数时不再退成文件首词并生成错误的「导入 X」快速修复。
- **Host**：`.woff` 单独返回 `font/woff`（此前与 `.woff2` 同标成 woff2）；大 git 仓库的搜索/替换候选按 `maxScanned` 截断并如实带 `truncated`（此前 git 分支全量返回）。
- **客户端**：会话排障日志字段与 `host/project.js` 返回的 `debug.membership/visible/archived/records` 对齐（此前读 `debug.list/roots/stats` 恒为空）。
- **Host**：随包语言服务自动安装失败不再是裸 `Error` → 500：落成 `lsp-install-failed`（503，单行原因 + 手动 `npm install --prefix <插件目录> <服务名>` + 诊断日志路径），`lsp.status` 的提示会列出上次失败原因；npm 原文只进诊断日志。此前保存自检会把 500 吞成「未检查」，用户看不到任何原因。并发补装仍是单飞，失败在成功后才清除。
- **客户端**：键盘监听改成按「焦点区域 + 命令表 `regions`」放行：焦点在终端时，`closeTab` 等未声明 terminal 的命令不再拦截按键，⌘W 恢复关标签；保存、清屏、开/关终端面板这类声明了 terminal 的命令照旧拦截，两端行为由命令表统一。
- **Host**：回合快照把超过 2MB 的文件记为 `unsupported: oversize`，不再整读；大文件不进 changed、不落 blob，`turnDiff` 返回 422、`turnRestore` 整回合拒绝，避免 200MB 画面卡死与堆内存翻倍。
- **客户端**：终端面板未挂载时攒的输出超过 512KB 改为退到最近的换行再截，保留段不再从半截 CSI 开始（花屏/丢 prompt）。
- **Host**：`fs.upload` 先写同目录临时文件再硬链接到最终名，同名冲突与中断不再在资源树里留下「名字正常、内容截断」的半截文件；不支持硬链接的文件系统回退到锁内判空 + rename。
- **客户端**：`G.stream` 失败响应分支补 `finish()` / `body.cancel()` / `abort()`，会话事件流失败后也能按契约触发重连；重连前先断旧流，不再每轮泄漏一个连接。
- **客户端**：AI「插入到编辑器」按可见视图路由：diff 标签下写入右侧可编辑面板，暂存区/对比/合并视图直接拒绝并提示。此前写入隐藏主编辑器里挂的 diff 模型，自动保存随后用索引内容覆盖工作区文件（未暂存改动整段丢失）。
- **客户端**：`saveFile` 的 diff 白名单收紧到「仅工作树可编辑视图」；自动保存计时器不再在每次 `tabs` 变化时清空全部 timer（持续编辑别的标签会无限推迟脏标签落盘），清理改到卸载时。
- **客户端**：终端输入按 64KiB 切片串行发送，粘贴大段文本不再因 Host 单帧 1MB 上限被整段丢弃；回放窗口改为「下一帧实时输出」结束，慢链路下不再把 xterm 协议应答漏给 shell；`terminal.list` 失败后补建会话让排队命令被 drain。
- **Host**：外部语言服务子进程的 `PATH` 改用 `resolveExecutable` 的同一份目录表（homebrew/go/cargo/dotnet），jdtls、rust-analyzer 等内部再找工具链不再失败；`realpath` 失败按词法根继续（项目目录被删不再 500）；懒装加 `--no-save --no-package-lock`，运行期不再改写插件 `package.json`/锁文件。
- **Host**：`host/paths.js` 收敛五处重复的 `inside()`（`lsp`/`embedded`/`lint`/`assets`/`ts-definition`）与 `safeReal`，边界判定单一实现；保持词法比较（不按平台折叠大小写），真实路径校验仍由调用方 realpath 复核。
- **Host**：`git` 缺路径解析按第一个冒号切分（路径含冒号不再误判 400）；`rev-parse` 失败的兜底分支补 realpath 包含校验（软链目录不能把写操作带到工作区外）；`add`/`commit`/`amend` 超时放宽到 120s；`GIT_CEILING_DIRECTORIES`/`GIT_DISCOVERY_ACROSS_FILESYSTEM` 进剔除表。
- **Host**：请求体超限改为排空后再回 413（不再中止流导致客户端只看到连接断开）；`admit` 不可用时仍尝试宿主的 `requestRejection`；`fs.write` 的 `noteUserWrite` 前移到路径写锁之前（锁序 root→path 一致）；`active` 回合超过 12h 视为崩溃残留可被新回合覆盖；日志文件用 `O_NONBLOCK` + `fstat.isFile()` 挡 FIFO 阻塞。
- **Host**：`classIndex` 先跑 `maskNonCode` 再扫类声明，注释/字符串里的 `class X` 不再生成错误的「导入 X」快速修件。
- **测试/文档**：`sync-language-docs.mjs --check` 接入 `npm test` 首位，README 矩阵过期会红；README 手写段「随包安装的 Pyright 与 Intelephense」改为懒装描述；`classIndex` 新增「注释/字符串 class 不进索引」用例。

### 可维护性

- **Host/客户端**：错误文案开始参数化：`ApiError` 增 `params`，`sendError` 带出；`missingArgument(field)` / `invalidArgument(field)` 两个 helper 替换 `path is required` / `root is required` / `path is invalid` 共 43 处（中文 message + `{field}`），客户端 `G.apiErrorMessage(code, fallback, params)` 按参数渲染，`G.api` 透传并挂 `error.params`。
- **客户端**：`90-app.js` 首批拆分——库 API 封装与缓存（`G.api`、`gitStatusCache`）、hook 工厂（`useSplitter`、`useModalFocus`）、`reopenHistory`、工作区会话序列化（`workspaceSession`、`buildWorkspaceSession`、`parseWorkspaceSession`）、导航历史等自包含顶层代码移入新零件 `89-app-helpers.js`（按文件名顺序在 `90-app.js` 前执行，行为等价）；`90-app.js` 从 7005 行降到约 6330 行，只留 `G.IdeApp` 根组件。测试侧读取 app 源码处统一改为「助手零件 + 主界面」拼接。
- **客户端**：Host 错误码映射成当前语言文案（`G.apiErrorMessage`，覆盖 22 个高频码）：非中文界面用通用译文，中文界面保留 Host 原文（带路径/原因细节）；未知码一律回落原文，原文同时保留在 `error.detail`。此前英文界面下 Host 错误一律显示中文。语言判定收敛到单一入口 `G.ideUsesChineseUi`（原在 `20-editor.js`，现委托给 `05-i18n.js`）。

### 安全

- **Host**：桌面壳终端 SSE（`/ide-code/terminal-stream`）的短期票据改为**单次使用**并绑定 `root`+终端 `id`，换项目/终端或复用同一张票一律 401；CORS 不再回 `access-control-allow-origin: *`，只回显 `dsh-app://` 自身 Origin。此前票据一旦进 URL（历史/日志/第三方页）就能在 120s 内被任意站点读取终端输出。
- **Host**：诊断日志统一收进新模块 `host/log-file.js`（`hostLog` / `debugLog` 全部改走它）：拒绝软链目录与软链日志文件、`O_NOFOLLOW` + 0600、超过 5MB 轮转为 `.1`；同机其他进程不能再借日志路径把内容追加进任意可写文件。

### 打包与测试

- **打包**：`engines` 补 `node >= 22`（`host/ssh.js` 用 `node:fs/promises` 的 `glob`）；`vscode-languageserver-textdocument` 提为显式 `dependencies`（此前只靠传递依赖，pnpm 严格布局下内嵌补全会报 Cannot find module）。
- **测试**：`selftest-audit3-*`、`selftest-chat-render`、`selftest-terminal-pty`、`selftest-r3-termapp` 共 11 个既有自测接入 `npm test`（此前从未执行）；新增「票据单次使用」「票据绑定 root」两条用例。
- **文档**：README 语言矩阵的 PHP/Python 标为「懒装，首用联网补装」（生成脚本同步改），与「不再随包预装」一节一致；测试计数更新为 416 / 545 / 24 / 129，`npm test` 76 组。

### 测试

- 补回归：终端焦点快捷键放行与命令表 `regions` 真身（`selftest-audit4-shortcuts`）、over-size 快照不读不写 blob（`selftest-turns-fixes`）、日志软链拒绝与 5MB 轮转（`selftest-host-fixes`）、`G.stream` 失败收尾（`selftest-deep-audit-r9`）、pendingOutput 按行截断（`selftest-terminal-client`）、懒装失败三条分支（`selftest-lsp-install`）、接口名对表（`test-api-names`）。

### 清理

- **Host**：删除 `ts-definition.js` 里从未被调用的 `registerTsDefinition`（路由由 `fs.js` 懒加载转发注册），顺带消掉 `code.tsDefinition` / `code.readTsLib` 的重复注册隐患。

## 1.19.7（2026-12-27）

### 修复

- **客户端**：`openFile` 读盘失败分支补项目/会话代次/打开序号三重过期守卫，慢读盘期间切工作区或改点别的文件时，错误横幅不再落到新项目并常驻（成功分支原有同样守卫）。
- **客户端**：工作区会话恢复 IIFE 补 `catch` 与成功标记；恢复抛错时只清恢复标记、不用当前（可能为空）的标签集合覆写磁盘快照，避免下次启动静默丢标签结构。

### 无障碍

- **客户端**：搜索结果文件头改为「非按钮容器 + 内部真实折叠按钮」，折叠按钮带 `aria-expanded` 与展开态 `aria-controls`，读屏可播报展开/折叠；补充 `selftest-panels-audit` 断言。

### 构建

- **CI**：`npm pack` 清单校验的必需产物补 `host/fs.js`、`cordis.patch.yml`、`shared/languages.js`、`locale/en.json`，误删 Host 侧文件时不再只靠人工核对。

## 1.19.6（2026-12-26）

### 变更

- **客户端**：停靠面板“新建会话”改为交给 App 按 IDE 当前项目解析工作区（`startNewSession`），项目与会话工作区不一致时不再建到旧工作区。
- **客户端**：删除内置轻量对话（`40-chat.js`、`host/chat.js`）及其测试；停靠模式在会话缺失时改为“新建会话”按钮，依赖官方会话面板。右侧官方会话面板仍是默认入口，聊天能力不再维护第二份。
- **客户端**：中英文字典从 `00-core.js` 拆到 `05-i18n.js`（1423 行），`00-core.js` 由 3812 行降到 2331 行，构建顺序保持不变；测试改用字典源文件断言。

### 新增

- **构建**：`npm run build:client:check` 校验 `client.js` 是否与 `src/client` 同步，`npm test` 首步自动执行；不一致时退出码 1。
- **客户端**：会话、编辑器、布局等兜底轮询改用 `G.setVisibleInterval`，页面隐藏时暂停、可见时恢复，不再在后台标签页空转（`85-shortcuts.js` 的两个自愈计时器保留原实现）。

### 测试

- 删除聊天相关测试文件 4 个，精简 12 个测试脚本中的聊天断言；手动装配客户端的测试补入 `05-i18n.js`。

## 1.19.5（2026-12-26）

### 修复

- **客户端**：Monaco loader 失败提示中的事件类型括号改为 ASCII `(...)`，英文界面不再渲染中文全角括号。

### 测试

- `scripts/selftest-deep-audit-r15.mjs` 补 1 项括号兼容断言（10 → 11 项，全绿）。

## 1.19.4（2026-12-26）

### 修复

- **客户端**：Monaco AMD loader 回调成功但 `window.monaco` 缺失时，`succeed()` 不再先标记 settled 后提前退出，避免加载 Promise 永久 pending 且缓存失败态；失败后可正常重试。
- **客户端**：`openSessionInWorkspace` 在会话切换失败时不再清空错误横幅，且仅在 `openSession` 成功后设置跨工作区 pin。
- **客户端**：Monaco 加载、编辑校验、终端资产加载共 11 条用户可见错误文案接入中英文字典，英文界面不再漏中文。

### 测试

- 新增 `scripts/selftest-deep-audit-r15.mjs`（10 项断言，已接入 `npm test`）。

## 1.19.3（2026-12-26）

### 修复

- **客户端**：⌘+点击跳转定义时，「同文件多条同名声明」不再一律直跳第一条；列表只列「被点位置自身之外」的声明候选（`ideDecideDefinition`），≥2 条弹列表、=1 条直跳，点声明本身不再原地跳。

### 测试

- 新增 `scripts/selftest-audit4-definition.mjs`（7 条断言，已接入 `npm test`）。

## 1.19.2（2026-12-25）

### 修复

- **Host**：`ssh.config` 的 `Include` 指令支持带引号且含空格的路径，不再把引号与空格切碎导致分片主机被静默忽略。
- **客户端**：补齐 `ssh.notAvailable` 中英文字典文案，并在自测中静态校验 `t()` 引用的键全部存在。

### 测试

- `scripts/selftest-host.mjs` 新增 Include 带引号含空格路径断言（`selftest-host` 539 → 540）；`scripts/selftest-client-i18n-dedup.mjs` 新增字典键完整性断言。

## 1.19.1（2026-12-24）

### 修复

- **Host**：`fs.replace` 候选清单被截断时不再静默漏改；`ai.turnDiff` 整文件已恢复时右栏取基线（不再显示成整份删除）；PSR-4 空前缀按根映射匹配；格式化编辑同位置多条插入按服务端顺序；Emmet 用 CSS 属性名白名单区分「合法无默认值」与未知词；PHP `use` 插到 `declare(strict_types=1);` 之后；`tsc` 诊断的导入按 realpath 围栏。
- **客户端**：编辑器字号/换行偏好在重挂载后保留；关闭其他/关闭全部标签前备份未保存草稿；退出 IDE 面板后复位引用跨工作区守卫；macOS 不再抢占 ⌘⇧反引号，新终端改用 ⌃⇧反引号；Git 冲突行隐藏行内与右键「还原」；Markdown `***文本***` 正确渲染为嵌套强调；清理「打开完整对话/收起」两个无按钮的死文案与引导。

### 测试

- 新增 `scripts/selftest-deep-audit-r14.mjs`（23 项：3 项行为 + 20 项静态不变量），接入 `npm test`。

## 1.19.0（2026-12-23）

### 新增

- **无障碍**：`refToast` 与错误横幅补 `role`/`aria-live`；搜索开关补 `aria-pressed`/`aria-label`；编辑器标签栏补 `tablist`/`tab` 语义与面板关联；三处右键菜单补 `role`/`tabIndex` 并接入既有焦点 hook；聊天删除、搜索替换、Git 图谱与任务项的键盘可达与可访问名称补齐。
- **可读性**：活动栏图标悬浮提示带键位与徽章数量（Git 更改数、问题错误数），状态栏诊断计数可点开问题面板。
- **AI 回合**：回合 diff 支持单块撤销（`diff.revertTurnHunk`），新建文件在最后一块撤销后删除空文件；单文件/整轮/按块撤销不再覆盖用户中途保存的文件。
- **Git**：提交支持 `--amend`（`git.amendCommit`）。
- **语言服务**：新增 Shell（`bash-language-server` + `shfmt`）及 YAML/TOML/ObjC 能力矩阵；外置格式化器缺失或不支持时，C#/Ruby/Dart/SQL 等回落 LSP `textDocument/formatting`、`rangeFormatting`，命令面板新增格式化入口。
- **诊断状态**：`lsp.diagnostics` 新增 `checked`，未拿到针对当前内容的推送时标「未检查」而非「干净」；服务下发 settings；`⌘T` 缺服务时给出提示。
- **文案与快捷键**：运行期残留提示/气泡收敛到 zh/en 字典，快捷键目录说明细化。

### 修复

- **Git**：`git` 子进程共享 `gitEnv` 并剔除重定向变量；内嵌仓库与目录丢弃保护、暂存删除 diff、`git.fileVersion` 按原始字节判非 UTF-8；操作取消后终止进程，错误不再误判或误删分支引用。
- **终端**：超 1MB 输入返回未送达并在 WS 回传 `dropped`，xterm 协议应答补全，SSH `Host` 多别名解析，探针异常路径不再泄漏 PTY，会话 root 归一与消息回填。
- **编辑器**：属性引号内 `>` 不再截断开标签，分组 `use` 插入点按语句结束偏移计算；空预览不再弹整理确认框，`Modal` 在输入法组字期不响应 Esc，替换确认数与实际写入范围绑定；批量替换按搜索可见范围封顶且忽略项不占配额。
- **文件与工作区**：反斜杠与 POSIX 盘符文件名、macOS 大小写路径、上传名首尾空格、搜索 `matched` 字段、子目录 `.gitignore`；异步切项目竞态、入口工作区被二次 apply 覆盖标签、文件选择器晚到响应重开弹窗、虚拟 diff 标签插入不存在的 `@` 引用。
- **跨平台**：Windows 子进程统一 `windowsHide`；GUI 启动 PATH 补 Homebrew/版本管理器目录，Windows 盘符/`ctrlc`/进程树解析加固；只读文件保存在两端一致拒绝并给可读错误。
- **客户端**：diff 与文件标签去重，关闭脏标签先保存再关闭；`Cmd/Ctrl+点击` 只对 IDE 定义语言报「未找到定义」；快捷键目录改派比对去掉平台分隔符；面板尺寸回退与复制失败假成功修正。

### 性能

- **Host**：按根的 `(mtime,size,mode)` → hash 表复用未变文件的快照哈希（2 秒稳定期防 mtime 粒度漏写）；按段诊断内嵌块；缓存 `tsc` 与子模块；回收闲置会话；`classIndex` 文件头读取改 8 路有界并发且解析保持原顺序。
- **Client**：消息分段与消息视图 `memo` 缓存，流式重绘不再重算；拖拽观察批量处理；配色短路。

### 测试

- 新增 `selftest-a11y-landing`、`selftest-chat-render`、`selftest-deep-audit-r11` 与 `selftest-audit4-{fold,panels,path,portability,shortcuts,winportability}` 共 9 个套件并入 `npm test`，由 48 组增至 57 组；`selftest-client` 413 / `selftest-host` 539 / `selftest-languages` 24 / `test-editor` 129，全绿。
- React 测试桩补 `memo` 以匹配真实 React；`.codegraph/` 索引目录加入忽略。

## 1.18.5（2026-12-21）

### 修复

- **数据完整性**：工作树 diff 输入后立即「暂存当前文件」先落盘再暂存，避免暂存旧内容丢改动；暂存期间若用户继续输入，保留新缓冲与标签，不再随标签关闭丢字。`ai.turnBegin` 的 `gitOut` 剔除 `GIT_DIR` 等重定向变量，避免快照指向错误仓库/index。
- **双端兼容**：`format.applyEol` 双向归一（裸 CR/CRLF/LF 互转且幂等），避免 Windows 项目 LF 原文被反转；`fs.list` 指向目录的软链按目标判为目录；`git.lineHistory` 不再 trim 首尾空格文件名；冲突合并接受 UTF-8 BOM 文件；POSIX 下反斜杠是合法文件名字面量，路径归一按平台守卫；`.pyi` 类型存根映射到 `python`。
- **稳定性**：终端断线重连不再 8 次后永久停摆；终端命令携带发起工作区 root，切工作区后丢弃异 root 命令；`open-with` 的 `open.ack` 失败时不再提前记账导致文件永远打不开；空回复占位不再作为真实历史发给下一轮；隐藏的外部弹窗不再被判为打开；Git 状态缓存在途旧响应不再回写。
- **Git 与外部进程**：`git()` 与 `gitSpawn()` 输出超过上限立即杀进程树并报错；`gitSpawn` 继承环境剔除六个 `GIT_*` 定位变量；语言服务非法/超大 `Content-Length` 立即终止会话，避免 buffer 膨胀。
- **非 UTF-8 文件**：`fs.search` 跳过 GBK/UTF-16 文件并计入 `skippedBinary`，不再搜不到中文或把预览显示成乱码；`git.show` 返回 `notUtf8`，差异视图遇非 UTF-8 文件拒绝打开并提示，不再整篇误判为改动。
- **编辑器**：文本 SVG 不再被图片预览层盖住；调色板变化不再重建 DiffEditor、丢失滚动位置；AI 回合软链快照给出准确提示而非「快照已损坏」；诊断跳转同行按列；diff 标签不再被误清理；`IdeHeaderEntry` 裸 `t` 引用改为 `G.t`；`parseBracket` 两循环加长度上界防 O(n²)。
- **英文文案与无障碍**：快速提示/聊天标签/重命名错误等残留文案走 `G.t`，`DICT_ZH` / `DICT_EN` 键集合对称、英文值为纯英文；路径必填提示、Windows 路径占位符、HTTP 请求失败、引用行号、消息截断提示统一走 `G.t`；列选择快捷键键位改为英文 `drag`；快速打开/命令面板/任务选择器补 dialog/listbox/option 语义与 `aria-activedescendant`；图标按钮 aria 随状态更新。
- **易用性**：快速打开/命令面板方向键与 Esc 在输入法组字期不再误触发。

### 性能

- TS/JS 依赖预加载先用 `fs.mtimes` 批量筛存在项，最多 330 次 `fs.read` 往返降为 ≤4 次批量 stat + 命中数；批量失败自动退回逐个读取。`gitSpawn` stdout/stderr 有 `MAX_BUFFER` 上限；`parseBracket` 有长度上界。

### 测试

- 新增 `selftest-deep-audit-r5`、`selftest-deep-audit-r8`、`selftest-deep-audit-r9`（含 GBK 文件在 `fs.search` / `git.show` 下的真实行为断言）、`selftest-deep-audit-r10` 四个回归套件，`npm test` 由 43 组增至 48 组，全绿。

## 1.18.4（2026-12-21）

### 修复

- **Git 进程与路径**：`git()` 与 `gitSpawn()` 超时统一杀整棵进程树（POSIX 上 `detached` 后按进程组终止），不再遗留 ssh/凭据 helper 子进程；macOS 默认卷大小写不敏感、但 APFS 可格式化为敏感卷，同路径判定改走 `realpath` 归一，敏感卷上 `Foo`/`foo` 保持不同路径，路径不存在时按不同处理（拒绝操作）。
- **macOS GUI 下 PHP 诊断**：Docker 调用统一走 `resolveExecutable` 解析真实路径，兼容 GUI 进程 PATH 缺少 `/usr/local/bin`、`/opt/homebrew/bin` 的情况；PHP 语法错误现在视为一次成功的 `php -l` 探测，不再让 `lsp.status` 误报「Docker 不可用」。
- **Windows 命令调用**：`.cmd`/`.bat` 走 `cmd.exe` 时补 `/e:on /v:off`，显式启用命令扩展并关闭延迟展开。
- **编辑器与引用**：搜索替换框 Enter 忽略输入法组字；引用插入在 `input` 为 `undefined` 时不再误入并崩溃。
- **客户端文案与样式**：残留的硬编码中文提示收敛到 i18n 字典，`DICT_ZH` / `DICT_EN` 键集合对称、英文值为纯英文；注入 CSS 中整条重复规则删除。

### 测试

- 新增 `selftest-audit-landing`、`selftest-client-i18n-dedup`、`selftest-deep-test-round3` 三个回归套件，`npm test` 由 40 组增至 43 组，全绿。

## 1.18.3（2026-12-21）

### 修复

- **外部文件与目录**：非 UTF-8 外部文件不再按 UTF-8 强解成乱码，预览页显示不可解码提示；新建已存在目录返回 409 而不是 500；`.env.js` / `.env.php` 不再被误判为 `.env` 文件；打开器不再把多选文件截断到 20 个。
- **SSH 与 Git**：SSH `Include` 支持通配、相对路径与递归展开并去重；SSH 探测跳过 `EACCES` 与超时候选；Git 超时终止整个进程树，避免遗留子进程。
- **Windows 与编辑器按键**：Windows 输入法组字（`keyCode=229`）不再误触发发送；Monaco 聚焦时 `Cmd/Ctrl+K` 放行给编辑器，不再被清终端快捷键抢占。
- **语言服务**：`workspace/applyEdit` 按协议返回 `{applied:false}`，不再回 `null`。

## 1.18.2（2026-12-21）

### 修复

- **客户端状态与焦点**：会话过期（401）一次只弹一条提示；消息列表增量同步 key 冲突不再丢项；模型/渠道/草稿等选择器、工作区确认、Git 冲突与 Stash 弹窗、Git Graph 历史视图与 Git 面板菜单补齐焦点陷阱、Esc 关闭与焦点归还；问题菜单键盘可达；清空或换根时残留弹窗/横幅动作不再落到新工作区；输入法组字期间的发送与快捷键不再抢占；快捷键自检不再真的执行关闭终端等动作。
- **编辑器与引用**：等待定位的引用/搜索结果带上工作区身份，换根后不跳错文件；定义点击区分「尚未解析」与「无定义」，已登记语言不再落回原生跳转；无行号文件引用可打开到首行；浅色主题下拉选项可读；样式表 `.ide-strength-range` 选择器大括号修正，不再吞掉后续 `.ide-backdrop-scrim`。
- **终端与聊天**：恢复的会话全部已退出且有排队任务时补建存活终端；活动终端退出后任务改投存活终端并回填真实目标；自动创建失败按工作区与代次清理排队输入；终端写入统一按 `MAX_INPUT_BYTES` 截断；SSH 重连与宿主机列表的旧代次响应不回写。
- **文件、Git 与语言服务**：格式化错误提示显示实际候选工具名；格式/检查预览确认后写盘成功才标记；自动保存与关窗写盘尊重发布拦截标记；LSP 声明未冻结的旧诊断不再覆盖新代次，启动期改配置重开会话，真实路径解析失败不再拒绝打开，修复文档同步与路径围栏；ESLint 旧式 `extends` 与配置签名缓存失效、Docker 探测失败后冷却重探；Git 丢弃/还原整批预校验；搜索忽略项按真实路径匹配。

## 1.18.1（2026-12-20）

### 修复

- **命令面板提交与文件身份**：移除「提交（暂存区）」动作里的重复焦点守卫，命令面板选中后可直接切到 Git 面板并提交，按键快捷键仍由 bridge 守卫；大小写不敏感文件系统上 `fs.read` 返回磁盘真实大小写路径，跳转与编辑器 model 使用同一身份，避免同一文件出现重复标签或跳转失效。
- **同 server 的语言服务会话隔离**：LSP 会话键纳入语言与实际启动配置签名，C/C++ 等共用 server 的语言各自使用自己的配置；修改配置后下一次请求自动拉起新会话并终止旧进程。
- **macOS 弹层空白**：DSH 菜单的原生毛玻璃 backing 与菜单表面在 IDE 模式下被抬到同一 z-index，且 backing 的 DOM 顺序在表面之后，导致 mac 上模型、子智能体等弹层只剩空白外框；现在将 backing 固定在菜单表面下一层，Windows 不受影响。快捷键表新增 mac / Windows 双平台逐项映射回归。
- **客户端保存与工作区切换竞态**：整理/自检保存写盘期间继续输入不再被整理结果回灌；合并保存写盘期间的新输入保留在合并视图且下次仍以新 revision 保存；保存冲突读盘期间的新输入会重新备份并进入合并，不用旧草稿清脏；dirty 的 diff / 合并 / 对比标签不再被异步读盘覆盖；分支菜单按项目根与请求代次隔离，旧 checkout / create / rename / delete 响应不回写；终端创建票据按项目代次隔离，切换项目可并行创建；Git diff 工具条对嵌套仓库按仓库内路径执行还原/暂存且只关闭发起时的标签。LSP 跨文件重命名在后续文件写入失败或模型失效时，按新 revision 回滚已写文件并提示无法回滚的残留。
- **Host 写入、回合与语言服务**：文件写锁在 canonical key 失败时回退到原始路径，恢复已删除文件；回合撤销处理软链替换、结束后 chmod 与旧快照 blob 复用；Git stash 丢弃校验快照 hash、暂存重命名可正确取消暂存；嵌入式 CSS 补全透传 textEdit range；PHP assist 排除匿名/嵌套类与 trait 误替换、heredoc/nowdoc 与跨行字符串，并在 HTML 模板的 PHP 命名空间补全 use 插入点；LSP stdin EPIPE 统一收尾、索引期空诊断不写缓存、带版本/无版本迟到诊断不会覆盖更新代次；SSH 别名白名单与命令引号修正。
- **全量审计补修（编辑器、页面与 Git 子目录）**：工作区切换、标签替换或模型销毁后的 LSP 补全/诊断、Emmet 展开、TS 预加载与 Cmd+点击定义不再回灌旧结果；代码引用来自其他工作区时拒绝按同名相对路径打开；Git Graph 切换工作区/仓库与 SSE 刷新不再显示或写回旧仓库数据；资源管理器移动、AI 回合恢复、SSH 刷新只接受当前工作区响应；模态框与资源管理器菜单补齐焦点陷阱、键盘导航与焦点归还；PHP 辅助编辑避开匿名类、trait、heredoc/nowdoc 与跨行字符串并修正 use 插入点；Composer OR 约束取最低版本、lint 配置签名缓存随依赖失效、LSP stdin EPIPE/超时取消收尾、打开器残缺安装回滚、回合撤销对不可读文件/软链幂等恢复；文件写锁按 canonical key 串行化、Git 子目录的提交拒绝混入暂存区外改动且 stash 只收当前工作区改动；Windows 路径提示归一按平台分支并增加纯函数回归。
- **全量审计补修（写入锁、LSP/段解析、编辑器与客户端交互）**：文件写锁移入独立共享模块，保存/复制/上传/回收站与 AI 回合撤销互斥，粘贴不再把悬空软链当空位；Windows 回合撤销替换软链时先备份并在失败时回滚，非 Git 工作区软链与 POSIX 字面反斜杠文件进入快照；LSP 冷启动期间改配置会按新配置重开会话，普通 CSS 的单行 `url(http://...)` 不再吞掉 `</style>`，HTML `class`/`id` 第二 token 补全与平铺符号列号修正；TS 定义解析加 realpath 围栏，ESLint 回退正确区分 flat/legacy 配置，候选目录仅按目录段排除；模板语言 Monarch provider 包装为 `{ defaultToken, tokenizer }`，冲突状态机拒绝非法标记序列，`MAILTO:` 大小写不敏感，TS 预加载与 F2 重命名同步最新 model；搜索替换清空旧结果并在确认时校验请求快照，切换工作区清空旧查询，Git 轮询/详情与冲突暂存重试不再串状态；终端恢复期间禁止新建并保留排队输入，关闭任务终端不再回退到其他终端，聊天保存失败提示保留；模态快捷键守卫覆盖原生派发与 DOM 桥，弹窗焦点归还触发控件并按层关闭 Esc，预览标签读盘期间不再覆盖已变脏/已固定的标签；复制不再被 diff/输入框旧选区接管，URI 路径不再二次解码，Git Graph 泳道保留活动列不压缩；Windows `.cmd` 参数补全空参数、`%VAR%` 与引号前反斜杠转义；静态资产改为 `no-cache` 并在 README 明确仅入口模块参与热重载。

### 性能

- **减少重复读取与无效更新**：Git 面板刷新令牌先重拉仓库列表，再由一轮摘要刷新驱动列表与当前仓库详情，详情不再重复发 `git.status`；ESLint 配置签名每次诊断只计算一次；终端 fit 后的同尺寸重复 resize 在客户端按会话去重、HTTP 路由也跳过无变化 resize；Git 仓库上下文不再在 `--show-toplevel` 成功后再查一次 `--is-inside-work-tree`。

## 1.18.0（2026-12-20）

### 新增

- **易用性引导与反馈**：空编辑器首次显示三张引导卡（打开文件 / 选中代码发给 AI / 查看快捷键，键位按平台）；快捷键弹窗增加「上手指南」页；向 AI 输入框插入提示、选区引用或终端上下文后短暂高亮并聚焦输入框并给 toast/横幅；非 Git 工作区可从活动栏或状态栏「AI 改动」查看并撤销 AI 回合；语言服务缺失时从状态栏、命令或跳转定义失败打开按平台区分安装位置与配置路径的引导弹层；命令面板按中文别名与常用分组展示。
- **图标悬浮提示**：IDE 图标按钮和带 `title` 的控件悬停或键盘聚焦时显示自定义即时提示，自动避让视口边缘，底部空间不足时上翻；仅作用于 IDE 与其弹窗。
- **隔离工作区合回主工作区**：工作区弹窗的隔离工作区行支持合回主工作区；主工作区或隔离工作区有未提交改动时拒绝，冲突停止并列出冲突文件，不自动解决/提交/推送，worktree 与分支保留。
- **AI 回合改动审查与撤销**：按官方会话运行状态和会话独立为每轮 AI 拍工作区快照，切走会话不提前收尾，同一工作区可并行记录多个会话回合；Git 面板支持切换查看最近 10 个回合并单文件或整轮撤销；只恢复回合开始版本，回合结束后被用户再改过的文件拒绝恢复，不覆盖用户改动；仍有会话修改该工作区时拒绝撤销。
- **Git 提交区 AI 审查/生成提交信息**：按当前已暂存文件范围向右侧官方会话插入审查或提交信息生成提示，不自动发送、不自动修改、不自动提交。
- **终端最近任务输出发给 AI**：终端工具栏把最近运行任务与当前终端缓冲区末尾输出（去 ANSI、限长）插入右侧官方会话输入框，不判断任务成败、不自动发送。
- **停靠会话快捷 AI 提问**：停靠模式的会话工具条新增解释、查错、注释、重构四个快捷提问按钮（与内置聊天面板共用同一份提示词），只把当前文件引用与选中代码连同提问注入输入框，不自动发送；无文件/跨工作区或未投入停靠时禁用。
- **Git 冲突让 AI 协助解决**：冲突弹窗把仓库与冲突文件路径插入右侧官方会话输入框，不自动发送、解决冲突、暂存或提交。
- **终端内查找**：终端聚焦时按 `⌘F` / `Ctrl+F` 打开查找条，支持区分大小写、上一个 / 下一个（`Enter` / `⇧Enter`）与匹配计数，`Esc` 关闭；随包附带官方 `@xterm/addon-search` 0.16.0，不改全局快捷键表，Monaco 的 `⌘F` 不受影响。
- **分支重命名与删除**：分支弹窗的本地分支行新增重命名 / 删除按钮；当前分支拒绝删除，未合并分支需确认后强制删除，同名或非法分支名会被拒绝。
- **Git Stash**：Git 面板「⋯」菜单可暂存当前已跟踪改动（未跟踪文件留在工作区）、弹出最近一条或打开暂存列表逐条弹出 / 丢弃（丢弃需确认）。
- **AI 回合只读 diff**：Git 面板与「AI 改动」面板的回合文件行可打开「回合前 ↔ 回合后」只读对比，直接使用回合快照，不经过 Git 暂存/还原；二进制、非法 UTF-8 或超过 512KB 的文件给出不可预览提示。
- **选区引用附带选中文本**：向 AI 输入框插入选区引用时附带当前选区原文（含未保存修改，限 4000 字符）；右侧会话与当前项目跨工作区时明确提示，并可一键切换到项目对应会话。
- **任务选择器失败可重试**：任务清单读取失败时不再静默显示空列表，而是显示错误与重试项；终端任务上下文附带运行中/已退出与退出码，未拿到退出码时不推断任务成败。

### 变更

- **删除直接移入系统回收站**：资源管理器的文件/文件夹删除，以及 Git 还原未跟踪文件、「丢弃全部」的未跟踪文件，统一移入系统回收站（macOS 废纸篓 / Windows 回收站 / Linux Trash），不再使用插件自建的临时目录 `ide-code-trash`。移除应用内 `⌘Z` 删除撤销与 `fs.untrash`；恢复改由系统回收站完成。

### 修复

- **Host 数据与路径安全（第三轮审计）**：隔离工作区合并不覆盖 ignored 文件、删除不丢 ignored 文件；AI 回合撤销拒绝父目录外部软链并按 `turnId` 结束回合；`fs.rename` 拒绝覆盖与悬空软链，`fs.replace` 批量替换不再误插零宽匹配、`$&` 只展开一次，搜索替换修正 Unicode 属性转义与大小写扩张列号；Windows 项目名拒绝 `C:foo`、尾点与保留字符，SSH 配置 `Match` 不再污染后续 Host。
- **LSP、终端与外部进程（第三轮审计）**：LSP 诊断等待新推送并按内容过滤过期诊断、重命名统一使用请求前版本快照、`code.definition`/`resolvePath` 拒绝根外软链；终端外链独立只读打开、UNC 双反斜杠保留、SSE/WS 背压与断连清理、退出会话不再占用 8 个并发名额；POSIX 外部进程超时/超限杀进程组，stdout 超限拒绝而不返回截断内容；PHP lint 异常退出后按宿主 PID 回收孤儿容器。
- **客户端状态与交互（第三轮审计）**：Git 面板刷新保留提交说明；流水线保存/预览/对比保存按项目、版本与旧快照防覆盖；终端队列跨项目隔离；资源管理器切根清理选择、多选删除/重命名与上传总大小修正；引用缓存按项目与同名路径隔离；任务选择器防取消回填；修复嵌套冲突标记、GitGraph 第二父泳道、弹窗重复提交、聊天卸载中断与复制失败提示。
- **AI 回合撤销与 Git 字面路径边界**：部分恢复失败会把已落盘文件写回 manifest，补齐缺失快照 blob 后可继续撤销，不再被判成「回合后又被修改」而永久 `turn-conflict`；Git 暂存/取消暂存/丢弃/按块操作与 diff 路径统一按字面处理，文件名含 `[ ] * ?` 不再误匹配其他文件；「丢弃全部」把未跟踪文件移入回收站前校验符号链接，空仓库（尚无 HEAD）也能清空暂存；macOS 大小写不敏感路径比较与 Windows 盘符路径判断对齐。
- **LSP 与跨平台细节**：LSP 子进程退出或启动失败时立即唤醒 intelephense 索引等待者，不再让定义跳转与预热白等 8–30 秒；Windows 上 TypeScript 内置库名改用平台分隔符；复合模板扩展名 `.blade.php` / `.html.liquid` / `.j2.html` 在客户端与 Host 统一识别；LSP 缺失引导不再依赖渲染进程不可用的 `process.arch`，macOS 示例改用 PATH 中的命令名，并修正只在非 Windows 运行的 PowerShell 测试夹具。
- **终端与文件接口健壮性**：终端并发上限只统计运行中的会话，连续退出后不再被保留回放的旧会话占满；终端标题去除 `.EXE` 不区分大小写；资源管理器复制粘贴检查悬挂软链占用并逐项返回失败原因，保存/读取 revision 循环读满前缀，Windows 路径段拒绝冒号（含 ADS 形式），项目关闭时按规范根清理语言服务，修复打开方式监听泄漏与 WebSocket 升级异常未收尾。
- **聊天与诊断收尾**：切换项目打断流式回复时标记 `stopped: true`，卸载时无内容的中断回复写入占位而不落空白 assistant；标签关闭后同步清理流水线错误游标；编辑器快捷键配置中平台判断不再读取不可用的 `process.arch`。
- **快捷键帮助与行注释冲突**：`⌘/`（Windows/Linux `Ctrl+/`）改为行注释，快捷键帮助改为 `⌘⇧/`（`Ctrl+Shift+/`）；按键识别同时看物理 `Slash` 键位，不依赖键盘布局产生字面 `/`，行注释仍只作用于聚焦的编辑器。
- **跨平台 Host 加固**：Windows 上传拒绝 `CON` / `NUL` / `COM1` 等保留设备名；Windows 可执行文件解析优先精确路径并按 `PATHEXT` 探测，相对命令按工作区解析，macOS 含反斜杠文件名不再被当路径分隔符；终端探测失败时按平台与环境回退默认 shell；调试日志默认关闭并写到系统临时目录。
- **LSP 与内嵌语言体验**：`LocationLink` 优先使用 `targetSelectionRange`，补全结果按完整字段去重以保留同名不同签名/编辑的重载，根目录 `.sql` 文件自动探测 SQL，内嵌 `<script>` 的 `typescript` 标签正确映射为 TS/TSX/JSX。
- **反斜杠路径只在 Windows 归一**：`mentionOfPath` 与工作区会话路径归一不再无条件把 `\` 换成 `/`；macOS / Linux 文件名可含字面反斜杠，现在按平台保留，避免引用与去重时改成错误路径。「打开方式」的目标工作区比对改用大小写不敏感的 `sameWorkspacePath`。
- **Windows 平台探测不再误判 macOS**：`isWindowsPlatform` 从「含 win 子串」改为精确匹配 `win32` / `windows`，`darwin` 不再被当成 Windows，反斜杠路径归一按平台正确生效。
- **定义跳转缺服务时回退项目搜索**：LSP 服务缺失或进程退出时，编辑器定义跳转与 Cmd+点击改用项目级 `code.definition` 兜底；服务内部错误与超时仍原样上报，不静默换语义。
- **Java 语言服务默认缓存目录**：`jdtls` 未配置 `args` 时默认补 `-data <家目录缓存>`（不指向用户项目），避免无参数启动失败；显式配置不受影响。
- **跨工作区上下文注入统一拦截**：问题面板、终端、Git AI 等直插 AI 输入框的路径统一经工作区一致性守卫，会话跨工作区时不再把相对引用注入错误项目。

### 性能

- **目录、搜索与缓冲（第三轮审计）**：`fs.list` 改用 16 路有界并发；搜索达到限额立即停止读盘；终端回放缓冲改为队列；LSP stdout 分帧并清理超时等待者；调试日志默认关闭并写到系统临时目录。
- **诊断等待者与消息归一化去重**：LSP 诊断等待者超时后从表移除自身，避免长会话无界增长；项目遗忘/Host 卸载时按 root 清理外部定义授权；聊天 prompt 复用已归一化的消息数组，不再重复归一化。
- **目录列举与终端输出缓冲**：`fs.list` 改用 16 路有界并发读取目录项，避免大目录串行停顿；终端输出缓冲裁切改为 O(1) 队列头指针，长输出滚动时不再整段复制数组。
- **状态栏与诊断去冗余**：`git.status` 自推进刷新 token 时跳过一次 effect，避免同一次状态变化重取两遍；诊断基线键不再拼接全文；错误游标随标签关闭一起清理；编辑器悬浮提示移除未使用的缓存 Map。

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
