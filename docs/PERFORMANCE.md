# 编辑器性能设计（避免按键「不跟手」）

Monaco 本身很快；IDE编程编辑器之前卡顿的主要原因是 **React 状态更新链路**：
每按一个键，Monaco 的 `onDidChangeModelContent` 会同步到 App 状态，导致整个 IDE
（资源管理器、终端、右侧 AI 会话、状态栏…）重渲染一次；光标位置变化又触发一次。
快捷键连打时就是每秒几十次整树渲染。

## 现在的实现

1. **懒内容缓冲（不在每次按键时读取或 setState）**
   - 普通 Monaco 编辑的 `onDidChangeModelContent` 只调用 `onLazyChange(path, reader)`：登记 `path → () => model.getValue()`、切换脏标记，不调用 `getValue()`、不触发整树渲染；
   - 只有「干净 ↔ 脏」变化时更新一次 tabs（标签圆点），每个编辑段最多一次；
   - 停顿 **300ms** 后用 `flushEditorBuffers()` 捕获待读取内容、同步进 tabs 并重新核对 dirty（撤销回已保存内容也会变回干净）；
   - 保存、切标签、草稿备份（400ms）、搜索替换前与关闭页面前通过同一组 buffer helper **按需读取真实编辑器内容**，不会写入旧内容；
   - Diff/合并视图与 textarea 回退仍走 `changeFile(path, content)` 即时缓冲。

2. **光标/行号走外部 store**
   - Monaco 的光标事件写入 `G.cursorStore`（module-level，去重 + 订阅），
   - 状态栏的 `G.StatusCursor` 用 `useSyncExternalStore` 订阅，**只渲染状态栏那一小块**；
   - App 根组件不再因为光标移动而重渲染；选区（AI 引用用）180ms 防抖后单独更新。

3. **EditorPane 用 React.memo + 稳定回调**
   - 父组件因其它原因重渲染时，只要 tabs/activePath/theme 等 props 没变，Monaco 外层不重渲染；
   - `onChange/onSave/onSelectTab/onCursor` 都用 `useCallback`，依赖只包含真正会变的数据。

## 实测（macOS，113 行文本文件；历史版本）

- 连续输入 `abc`：标签立即变脏、状态栏 Ln/Col 正常更新；
- 自动保存在 700ms 档内把 `abc` 写入磁盘（通过 Host `fs.read` 校验内容 +3 字节）；
- `Cmd+Z` 撤销后自动保存把文件恢复为原始内容（与 baseline 全等）；
- 当前测试计数：`selftest-client` 259 / `selftest-host` 474 / `selftest-languages` 18 / `test-editor` 103，另有竞态、LSP 回归、终端与聊天渲染套件；`npm test` 全绿。

## 坑：内容缓冲不能把旧内容回灌给 Monaco（1.3.58 修复）

缓冲方案第一版在「干净→脏」的状态更新里只改了 `dirty`、没带最新 `content`，
导致 App 用旧的 `tabs.content` 重渲染 → EditorPane 的 model 同步逻辑误判为外部修改并
`model.setValue(旧内容)` → 用户刚输入的内容被覆盖、光标跳回开头。

修复：
1. 脏标记更新时把**缓冲里最新内容**一起写进 tabs；
2. EditorPane 同步 model 时增加保护：如果编辑器有焦点、且 model 内容仍等于上次上报内容，
   就认定是 App 状态暂时落后，**不 setValue**；只有非焦点场景/真正外部更新才同步。

回归验证：主窗口 113 行文件输入 `abcdef` → 内容保留、光标不跳；自动保存写入 +6 字节；
`Cmd+Z` 后恢复原始内容（1498 字节逐字节相等）。

## 已完成的后续优化

- 超大文件按键时的 `getValue()`：改为仅在 flush / 保存 / 备份 / 切标签时读取一次（懒读取器），见上方第 1 节；
- 资源管理器虚拟滚动：平铺目录行后只挂载视口附近行，上下用占位撑开高度；支持展开、加载/错误/空态、选择与右键；
- 后台轮询降频：Git 状态与文件树在隐藏时跳过、空闲时降频，Git 面板不可见时不轮询仓库摘要；右侧 AI 流式回复仍保持现有渲染策略（频发更新暂无必要进一步拆分）。
