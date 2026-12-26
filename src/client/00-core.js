/**
 * 00-core：G 命名空间、网络请求、i18n、主题、样式、基础控件。
 * 构建时本文件最先拼进 client.js 的 factory 内。
 */
const IDE_NS = 'ide-code'

/** 全局命名空间：所有零件通过 G.xxx 共享能力与组件。 */
const G = {}
G.NS = IDE_NS
/** 客户端构建标记（排查页面是否加载了新代码时看标题栏） */
G.BUILD = 'dev'
G.PANEL_ID = 'ide-code'
/** 快捷提问文案：内置 ChatPanel 与停靠会话共用同一来源，保证同一按钮生成同一 prompt。 */
G.IDE_CHAT_QUICK_PROMPTS = [
  { key: 'explain', labelKey: 'chat.quickExplain', get prompt() { return G.t('chat.quickExplainPrompt') } },
  { key: 'bug', labelKey: 'chat.quickBug', get prompt() { return G.t('chat.quickBugPrompt') } },
  { key: 'comment', labelKey: 'chat.quickComment', get prompt() { return G.t('chat.quickCommentPrompt') } },
  { key: 'refactor', labelKey: 'chat.quickRefactor', get prompt() { return G.t('chat.quickRefactorPrompt') } },
  { key: 'test', labelKey: 'chat.quickTest', get prompt() { return G.t('chat.quickTestPrompt') } },
]
/** 从哪个工作区点进来的（工作区菜单/节点按钮写入，App 启动时消费）。 */
G.pendingEntryWorkspace = null
/** 经典模式悬浮入口：优先打开当前聊天所在工作区（而不是上次保存的项目）。 */
G.pendingSessionEntry = false
/** 由 App 暴露给文件打开器使用的编辑器入口（打开指定绝对路径文件）。 */
G.ideOpenPaths = null
/** 系统「打开方式」请求的目标条目：App boot 时优先打开该工作区，避免先恢复旧项目再被覆盖。 */
G.pendingOpenEntries = null
/** 正在处理系统「打开方式」请求：期间入口工作区同步不得把项目改回当前会话 cwd。 */
G.openWithActive = false
/** App 初始 boot（恢复项目/会话）是否完成；open-with 必须等它结束再切目标工作区。 */
G.ideBootDone = false
/** 输入法组合态（中文/日文候选窗）里按 Enter 是确认候选，不是提交；Enter 热键先过这一关，
 *  否则中文用户输入「搜索关键词」回车会被当成打开首项/提交。 */
G.isImeEnter = (event) => {
  const native = event?.nativeEvent ?? event
  return native?.isComposing === true || native?.keyCode === 229
}
G.ctx = null
G.h = h
G.React = React
/** 官方同款 portal：把弹窗渲染到 body（与 DSH 自己的设置/会话弹窗同一层级机制），
 *  避免被右侧停靠会话（body 级 fixed z-index 2147483040）盖住。 */
G.portal = (function createPortalHelper() {
  let ReactDOM = null
  try {
    ReactDOM = require('react-dom')
  } catch {
    ReactDOM = null
  }
  const ensureHost = () => {
    let host = document.getElementById('ide-portal-root')
    if (host === null) {
      host = document.createElement('div')
      host.id = 'ide-portal-root'
      document.body.appendChild(host)
    }
    return host
  }
  return function portal(content) {
    if (ReactDOM === null || typeof ReactDOM.createPortal !== 'function' || typeof document === 'undefined') return content
    return ReactDOM.createPortal(content, ensureHost())
  }
})()

/** 弹窗内可聚焦控件，按 DOM 顺序返回；用于 Tab 焦点循环。 */
G.modalFocusableElements = function modalFocusableElements(container) {
  if (container === null || container === undefined || typeof container.querySelectorAll !== 'function') return []
  return Array.from(container.querySelectorAll(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((node) => node !== null && node !== undefined && node.hidden !== true)
}

/** 把 Tab / Shift+Tab 限制在弹窗内；焦点在弹窗外时从首项或末项重新进入。 */
G.trapModalTab = function trapModalTab(container, event) {
  if (event === null || event === undefined || event.key !== 'Tab') return false
  const nodes = G.modalFocusableElements(container)
  if (nodes.length === 0) {
    event.preventDefault()
    return true
  }
  const doc = container.ownerDocument ?? document
  const index = nodes.indexOf(doc?.activeElement)
  const backwards = event.shiftKey === true
  const next = backwards
    ? (index <= 0 ? nodes.length - 1 : index - 1)
    : (index === -1 || index === nodes.length - 1 ? 0 : index + 1)
  event.preventDefault()
  if (typeof nodes[next].focus === 'function') nodes[next].focus()
  return true
}
G.hooks = { useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect }


/* ── 事件总线（零件之间解耦：SSH → 终端 发送命令等） ───────────────────── */
G.bus = (function createBus() {
  const listeners = new Map()
  return {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
      return () => listeners.get(type)?.delete(fn)
    },
    emit(type, detail) {
      for (const fn of listeners.get(type) ?? []) {
        try {
          fn(detail)
        } catch (error) {
          console.error('[ide-code] bus listener failed', error)
        }
      }
    },
  }
})()

/* ── i18n：字典走 Client locale 服务；未注册时回落到内置中文 ─────────────── */
const DICT_ZH = {
  'panel.label': 'IDE编程',
  'panel.enterHint': '一键进入 IDE编程',
  'dock.title': 'IDE AI',
  'dock.sub': 'DSH 会话',
  'dock.live': '已连接 DSH 会话',
  'dock.newSession': '新建会话',
  'dock.sessions': '切换会话（当前工作区）',
  'dock.quickDisabled.noComposer': '当前会话不可用，无法插入对话内容',
  'dock.quickDisabled.mismatch': '当前 IDE 工作区与会话项目不一致',
  'dock.quickDisabled.noFile': '先打开一个文件再使用',
  'session.status.running': '进行中',
  'session.status.idle': '空闲',
  'session.status.done': '已完成',
  'session.status.approval': '等待审批',
  'session.status.planReview': '计划待审',
  'session.status.compact.approval': '待审批',
  'session.status.compact.planReview': '计划待审',
  'session.status.compact.question': '待回答',
  'session.status.question': '等待回答',
  'dock.sessionsTitle': '切换会话',
  'dock.workspaceMismatch': '右侧会话属于其他工作区，@ 相对路径可能指向错误文件',
  'dock.switchSession': '切到当前项目会话',
  'shortcuts.title': 'IDE编程 快捷键',
  'shortcuts.tabKeys': '快捷键',
  'shortcuts.tabGuide': '上手指南',
  'shortcuts.guide.title': '四步上手 IDE编程',
  'shortcuts.guide.open.title': '打开文件',
  'shortcuts.guide.open.desc': '用快速打开搜索文件名，或在左侧资源管理器点击文件。',
  'shortcuts.guide.ai.title': '把代码交给 AI',
  'shortcuts.guide.ai.desc': '选中代码后按 {key} 插入右侧会话；右侧就是当前工作区的 AI。',
  'shortcuts.guide.changes.title': '审查 AI 改动',
  'shortcuts.guide.changes.desc': '在 Git 面板或状态栏「AI 改动」查看本轮修改，逐文件或整轮撤销；你之后又改过的文件不会被覆盖。',
  'shortcuts.guide.commit.title': '保存、提交与排查',
  'shortcuts.guide.commit.desc': '按 {save} 保存；在 Git 面板暂存、填写提交信息并提交；问题面板汇总 Lint、类型与语言服务问题。',
  'onboarding.title': '开始使用 IDE编程',
  'onboarding.hint': '打开一个文件，或直接让右侧的 AI 修改当前工作区。',
  'onboarding.open.title': '打开文件',
  'onboarding.open.desc': '搜索并打开项目里的文件',
  'onboarding.ai.title': '选中代码发给 AI',
  'onboarding.ai.desc': '把选区作为引用插入右侧会话',
  'onboarding.shortcuts.title': '查看快捷键',
  'onboarding.shortcuts.desc': '常用键位与上手指南',
  'onboarding.dismiss': '不再显示',
  'onboarding.aiNeedFile': '先打开文件并选中代码，再按 {key} 插入右侧会话。',
  'onboarding.aiNeedSelection': '先在编辑器里选中代码，再按 {key} 插入右侧会话。',
  'shortcuts.save': '保存当前文件',
  'shortcuts.commit': '提交改动（提交信息框内）',
  'shortcuts.clearTerminal': '清除终端内容',
  'shortcuts.toggleTerminal': '显示 / 隐藏终端',
  'shortcuts.scope.commitInput': '仅在提交信息框聚焦时；其他输入框不触发',
  'shortcuts.scope.clearTerminal': '编辑器聚焦时不生效，按键留给 Monaco 组合键',
  'shortcuts.scope.toggleTerminal': '终端已显示且聚焦时是隐藏；此时按键不会送到终端',
  'shortcuts.toggleSidebar': '显示 / 隐藏左侧栏',
  'shortcuts.closeTab': '关闭当前标签页',
  'shortcuts.explorer': '聚焦资源管理器',
  'shortcuts.search': '聚焦全局搜索',
  'shortcuts.git': '聚焦源代码管理',
  'shortcuts.ssh': '聚焦 SSH 主机',
  'shortcuts.problems': '聚焦问题面板',
  'shortcuts.newTerminal': '新建终端',
  'shortcuts.commentLine': '切换当前行注释',
  'shortcuts.help': '打开 / 关闭本快捷键列表',
  'shortcuts.editorTitle': '编辑器（Monaco / VS Code 同款键位）',
  'editor.gotoDefinition': '跳转到定义',
  'palette.quickOpen': '快速打开文件',
  'palette.quickOutline': '转到文件内符号',
  'palette.workspaceSymbol': '转到工作区符号',
  'palette.palette': '命令面板',
  'palette.runTask': '运行任务',
  'palette.insertSelectionRef': '插入选区引用到会话',
  'palette.languageStatus': '查看当前文件语言能力',
  'palette.formatDocument': '格式化文档',
  'palette.deleteLine': '删除当前行',
  'palette.selectAllOccurrences': '选中所有匹配项',
  'palette.nextProblem': '下一个问题',
  'palette.prevProblem': '上一个问题',
  'palette.refresh': '刷新文件树',
  'palette.nextTab': '下一个标签',
  'palette.prevTab': '上一个标签',
  'shortcuts.navBack': '后退',
  'shortcuts.navForward': '前进',
  'shortcuts.reopenClosedTab': '重新打开刚关闭的标签',
  'nav.back': '后退',
  'nav.forward': '前进',
  'palette.commit': '提交（暂存区）',
  'palette.shortcuts': '快捷键列表',
  'quickOpen.title': '快速打开',
  'quickOpen.placeholder': '输入文件名搜索（支持路径片段）',
  'quickOpen.empty': '没有匹配的文件',
  'quickOpen.loading': '正在读取文件清单…',
  'commands.title': '命令面板',
  'commands.placeholder': '输入命令名称或中文别名（如：提交、终端、保存）',
  'commands.empty': '没有匹配的命令',
  'commands.group.common': '常用',
  'commands.group.edit': '编辑',
  'commands.group.navigate': '导航',
  'commands.group.view': '视图',
  'commands.group.terminal': '终端',
  'commands.group.git': 'Git',
  'tasks.title': '运行任务',
  'tasks.placeholder': '选择要运行的任务',
  'tasks.empty': '这个项目没有可运行的任务',
  'tasks.none': '没有找到可运行的任务（package.json / composer.json / Makefile / 工作区）',
  'tasks.rerunLast': '重新运行上次任务',
  'tasks.rerunNone': '还没有运行过任务',
  'tasks.lastDetail': '上次运行',
  'tasks.outputSend': '把最近任务输出发给 AI',
  'tasks.outputSendNone': '还没有可发送的任务输出',
  'tasks.outputEmpty': '当前终端没有可发送的输出',
  'tasks.outputSent': '已把任务输出插入右侧 AI 输入框',
  'tasks.outputInsertFailed': '插入右侧 AI 输入框失败：请确认右侧会话已打开',
  'tasks.retry': '重试加载任务',
  'tasks.retryDetail': '重新读取任务清单',
  'tasks.loadFailed': '任务清单加载失败：{error}',
  'tasks.partialFailed': '部分任务清单读取失败：{error}',
  'symbols.title': '工作区符号',
  'symbols.placeholder': '输入符号名搜索（函数、类、方法）',
  'symbols.empty': '没有匹配的符号',
  'symbols.loading': '正在搜索工作区符号…',
  'symbols.truncated': '结果较多，仅显示前 300 个符号；输入名称可缩小范围',
  'ref.inserted': '已插入选区引用',
  'ref.copied': '引用已复制到剪贴板（会话输入框未打开）',
  'ref.copyFailed': '复制引用失败',
  'ref.noSelection': '先在编辑器里选中一段代码',
  'ref.virtualTab': '对比/历史视图是只读的，选区不能作为引用插入',
  'ref.workspaceMismatch': '右侧会话与当前项目工作区不一致，未插入相对路径引用；请先切换会话。',
  'git.conflictBadge': '冲突',
  'git.resolveConflict': '解决冲突',
  'git.conflictTitle': '解决冲突：{path}',
  'git.conflictHint': '按冲突块逐段选择保留哪一侧；解决后会自动暂存。',
  'git.conflictUseOurs': '用我的版本',
  'git.conflictUseTheirs': '用对方的版本',
  'git.conflictUseBoth': '两边都要',
  'git.conflictNone': '这个文件里没有冲突标记（可能已经解决或不是文本冲突）',
  'git.conflictDone': '冲突已解决并暂存',
  'editorKeys.comment': '切换行注释',
  'editorKeys.blockComment': '切换块注释',
  'editorKeys.nextOccurrence': '选中下一个相同内容（多光标）',
  'editorKeys.allOccurrences': '选中全部相同内容',
  'editorKeys.cursorAboveBelow': '向上 / 向下添加光标',
  'editorKeys.undoCursor': '撤销上一个光标',
  'editorKeys.moveLine': '上移 / 下移当前行',
  'editorKeys.copyLine': '向上 / 向下复制当前行',
  'editorKeys.deleteLine': '删除当前行',
  'editorKeys.insertLine': '在下方 / 上方插入新行',
  'editorKeys.indent': '增加 / 减少缩进',
  'editorKeys.columnSelect': '列选择（鼠标拖拽）',
  'editorKeys.find': '查找 / 替换',
  'editorKeys.goToLine': '跳转到行',
  'editorKeys.format': '格式化（有选区只格式化选区）',
  'editorKeys.rename': '重命名符号',
  'editorKeys.nextProblem': '跳到下一个问题',
  'editorKeys.prevProblem': '跳到上一个问题',
  'editorKeys.emmetWrap': '用 Emmet 缩写包裹选区',
  'editorKeys.eslintFix': 'ESLint 自动修复',
  'problems.title': '问题',
  'problems.empty': '没有问题',
  'problems.emptyHint': '打开文件并编辑，诊断结果会自动出现在这里',
  'problems.noProject': '先打开一个工作区',
  'problems.reveal': '定位',
  'problems.fix': '自动修复',
  'problems.fixNone': '没有可自动修复的问题',
  'problems.fixDone': '已自动修复',
  'problems.fixDonePartial': '已自动修复，还剩 {remaining} 处需手工处理',
  'problems.send': '引用问题给 AI',
  'problems.sendCurrent': '当前文件的问题',
  'problems.sendAll': '全部问题（{count} 条）',
  'context.inserted': '已插入对话输入框',
  'context.insertFailed': '没有找到对话输入框，请确保会话面板可见',
  'problems.renameTitle': '重命名符号',
  'problems.renameDescription': '把 {word} 改名为（引用位置会一起改）',
  'problems.renameNone': '没找到可重命名的引用',
  'problems.renameReserved': '{word} 是伪变量或语言关键字，不能重命名',
  'problems.renameDone': '已重命名 {count} 处',
  'problems.renameDoneFiles': '已重命名 {count} 处，涉及 {files} 个文件',
  'problems.renameStale': '文件在重命名期间被修改，已取消；请重试',
  'problems.renameRollback': '重命名写入失败，且部分文件无法回滚；请检查已修改文件后重试',
  'problems.wrapTitle': 'Emmet 包裹选区',
  'problems.wrapDescription': '输入缩写，例如 div / ul>li / section.card',
  'problems.wrapDone': '已包裹选区',
  'problems.notInProject': '当前文件不在项目内',
  'problems.wrapEmptyAbbr': '缩写不能为空',
  'problems.wrapEmptyResult': 'Emmet 没有产出内容',
  'dock.missingTitle': '未连接到 DSH 会话',
  'dock.missingHint': '未找到官方会话面板（可能没有选中会话）。点击「新建会话」或「重试连接」。',
  'dock.missingNotice': '未连接到 DSH 会话，暂用内置轻量对话',
  'dock.retry': '重试连接',
  'app.title': 'IDE编程',
  'app.subtitle': 'IDE CODE',
  'app.newProject': '新建工作区',
  'app.newWorkspace': '新建工作区',
  'app.switchWorkspace': '切换工作区',
  'app.noWorkspace': '选择工作区',
  'session.otherWorkspaces': '其他工作区',
  'workspace.title': '工作区',
  'workspace.current': '当前',
  'workspace.empty': '还没有工作区，点下方「新建工作区」开始',
  'workspace.unavailable': '当前环境未提供工作区服务；可以用「打开目录」方式进入',
  'workspace.create': '新建工作区',
  'worktree.title': '隔离工作区（Git worktree）',
  'worktree.create': '新建隔离工作区',
  'worktree.current': '当前',
  'worktree.merge': '合回主工作区',
  'worktree.mergeConfirm': '把隔离工作区 {branch} 合回主工作区？\n两侧都必须没有未提交改动；冲突时会停止并保留现场，不自动提交或推送。',
  'worktree.merged': '已合回主工作区：{branch}',
  'worktree.mergeUpToDate': '没有需要合回的新提交：{branch}',
  'worktree.remove': '删除隔离工作区',
  'worktree.removeConfirm': '删除隔离工作区 {branch}？\n{path}\n只会删除这个 worktree 目录；有未提交改动时 Git 会拒绝删除，分支会保留。',
  'worktree.noService': '当前环境未提供工作区服务，无法创建隔离工作区',
  'worktree.unavailable': '只有 Git 工作区可以创建隔离工作区',
  'worktree.empty': '暂无隔离工作区',
  'worktree.created': '已创建隔离工作区：{path}',
  'git.aiReview': '让 AI 审查已暂存改动',
  'git.aiCommitMessage': '生成提交信息',
  'git.aiNeedsStaged': '请先暂存要交给 AI 审查的改动',
  'git.aiInsertFailed': '插入右侧 AI 输入框失败：请确认右侧会话已打开',
  'git.aiStagedOnlyHint': '只把当前已暂存文件范围交给右侧 AI，不自动发送、暂存或提交',
  'git.aiResolveConflict': '让 AI 解决此冲突',
  'git.aiConflictHint': '只把冲突文件位置插入右侧 AI 输入框；不自动发送、解冲突、暂存或提交',
  'ai.restoreUserEdited': '以下文件在回合后被用户修改，已跳过恢复：{paths}',
  'ai.changesRunning': 'AI 正在修改工作区…本轮结束后会列出改动文件',
  'ai.changesTitle': 'AI 本轮改动（{count} 个文件）',
  'ai.recentTurns': '选择要查看的 AI 回合',
  'ai.turnOptionLatest': '最近一轮（{count} 个文件）',
  'ai.turnOption': '{time}（{count} 个文件）',
  'ai.restoreFile': '撤销该文件的 AI 改动',
  'ai.restoreFileConfirm': '把 {path} 恢复到本轮 AI 开始前的版本？',
  'ai.restoreAll': '撤销本轮 AI 改动',
  'ai.restoreAllConfirm': '把本轮 AI 修改的 {count} 个文件恢复到本轮开始前？回合结束后又被你改过的文件会导致整批拒绝，不会覆盖。',
  'ai.restoreScope': '只恢复纳入快照的工作树文件；Git 历史、暂存区、提交与 .gitignore 忽略的文件不会被回滚。',
  'ai.overlapWarning': '本轮与另一个 AI 会话在时间上重叠，改动无法归属到单个会话，已禁止撤销；请按文件手工核对。',
  'ai.restored': '已撤销',
  'ai.restoredAll': '已撤销本轮',
  'ai.viewDiff': '查看本轮改动（只读）',
  'ai.turnsTitle': 'AI 改动',
  'ai.turnsEmpty': '还没有已完成的 AI 回合。',
  'ai.turnsHint': 'AI 每轮开始/结束时自动记录改动，可逐文件或整轮撤销；不会覆盖你之后又改过的文件。',
  'ai.refresh': '刷新 AI 改动',
  'ai.promptInserted': '已填入右侧会话输入框，检查后发送',
  'ai.commitScope': '仓库：{repo}\n已暂存文件（共 {count} 个，仅这些文件）：\n{list}',
  'ai.commitMessagePrompt': '请根据当前已暂存改动生成一条简洁的中文提交信息，只回复提交信息本身，不要执行提交、暂存或修改任何文件。\n{scope}\n只读取这些文件的已暂存 diff；未暂存改动不在范围内。',
  'ai.reviewStagedPrompt': '请审查当前已暂存的改动。只审查下面这些文件的已暂存内容，不要审查或修改未暂存改动，也不要自动提交、暂存或修改任何文件。\n{scope}\n请先读取这些文件的已暂存 diff，按严重级别指出缺陷并给出最小修复建议。',
  'ai.conflictPrompt': '请帮我解决以下 Git 合并冲突。\n仓库：{repo}\n冲突文件：{file}\n先读取这个文件里的冲突标记（<<<<<<<、=======、>>>>>>>）和双方改动意图，尽量保留双方有效修改；不确定时先说明取舍。不要自动暂存、提交或丢弃任何一方改动。完成后指出需要人工复核的片段。',
  'app.openProject': '选择工作区',
  'app.refresh': '刷新',
  'app.exit': '返回经典模式',
  'app.exitHint': '退出 IDE编程，回到 DSH 经典界面',
  'app.enterIdeHint': '进入 IDE编程（当前聊天的工作区）',
  'app.openFolder': '打开文件夹',
  'app.noProject': '尚未打开工作区',
  'app.noProjectHint': '选择一个工作区，或新建一个工作区，开始编程。',
  'app.noProjectHintTop': '从左上角「选择工作区」切换已有工作区，或点右上角「+ 新建工作区」。',
  'app.projectName': '工作区名',
  'app.parentFolder': '父目录',
  'app.cancel': '取消',
  'app.confirm': '确定',
  'app.create': '创建',
  'app.loading': '加载中…',
  'app.error': '出错了',
  'app.retry': '重试',
  'app.hostStale': '插件已升级：当前 Host 仍是旧版本。AI 对话与编辑器已可用；请退出并重新打开 DeepSeek Harness 以启用真实终端。',
  'app.backdropOn': '开启梁圣背景图',
  'app.backdropOff': '关闭梁圣背景图',
  'app.backdropMissing': '未检测到梁圣皮肤背景（在设置中开启皮肤后可用）',
  'app.backdropStrength': '背景浓度（无级）',
  'app.backdropStrengthHint': '拖动到任意浓度；双击恢复跟随皮肤档位',
  'app.chooseFolder': '选择文件夹',
  'app.manualPath': '或直接输入路径',
  'app.pathPlaceholder': '例如 /Users/me/workspace',
  'app.pathPlaceholderWin': '例如 C:\\Users\\me\\workspace',
  'app.pathRequired': '请输入工作区路径',
  'app.switchProjectUnsaved': '切换已取消：有未保存文件保存失败，当前项目保持不变',
  'activity.explorer': '资源管理器',
  'activity.search': '搜索',
  'activity.git': '源代码管理',
  'activity.ssh': 'SSH 远程',
  'activity.problems': '问题',
  'activity.badgeChanges': '{n} 处更改',
  'activity.badgeProblems': '{n} 个错误',
  'activity.terminal': '终端',
  'activity.chat': 'IDE AI 助手',
  'activity.collapseChat': '收起 AI 面板',
  'activity.expandChat': '展开 AI 面板',
  'search.placeholder': '搜索工作区中的文本，回车立即搜索',
  'search.caseSensitive': '区分大小写',
  'search.regex': '使用正则表达式',
  'search.clear': '清空搜索',
  'search.searching': '搜索中…',
  'search.idle': '输入关键字搜索整个工作区',
  'search.noResult': '没有找到匹配结果',
  'search.summary': '{files} 个文件中有 {count} 个结果',
  'search.wholeWord': '整词匹配（对中文同样有效：按字母/数字判边界）',
  'search.skipped': '另有 {count} 个文件未搜索（二进制或超过 2 MB）',
  'search.truncated': '结果过多已截断，请缩小范围',
  'search.renderLimit': '另有 {count} 处结果未显示（全部替换仍作用于所有结果）',
  'search.error': '搜索失败',
  'search.replaceToggle': '显示/隐藏替换',
  'search.include': '包含的文件',
  'search.exclude': '排除的文件',
  'search.includePlaceholder': '例如 *.js, src/**',
  'search.excludePlaceholder': '例如 **/*.min.js, test/**',
  'search.preserveCase': '保留大小写（AB）',
  'search.replaceOne': '替换此匹配',
  'search.dismiss': '忽略此匹配',
  'search.dismissFile': '忽略该文件的所有匹配',
  'search.openInEditor': '在编辑器中打开',
  'search.stale': '匹配位置已变化，已重新搜索',
  'search.replacePlaceholder': '替换为…',
  'search.replaceAll': '全部替换',
  'search.replaceThisFile': '替换该文件所有匹配',
  'search.replacing': '替换中…',
  'search.confirmReplace': '确定替换 {count} 处（{files} 个文件）？直接写文件，编辑器撤销无效。',
  'search.confirmYes': '确定替换',
  'search.confirmNo': '取消',
  'search.replaceError': '替换失败',
  'search.saveBeforeReplaceFailed': '保存未落盘文件失败，已中止替换',
  'explorer.empty': '目录为空',
  'explorer.truncated': '目录条目过多，仅显示前 4000 项（共 {count} 项）',
  'explorer.newFile': '新建文件',
  'explorer.newFolder': '新建文件夹',
  'explorer.rename': '重命名',
  'explorer.copy': '复制',
  'explorer.paste': '粘贴',
  'explorer.pasteEmpty': '系统剪贴板里没有可粘贴的文件或文件夹',
  'explorer.pasteDone': '已粘贴 {count} 项',
  'explorer.moveIntoItself': '不能移动到自身或自身的子目录下',
  'explorer.moveFailed': '移动失败：',
  'explorer.revealInFinder': '打开所在文件夹',
  'explorer.compareSelected': '对比',
  'explorer.changedDir': '目录内有改动',
  'explorer.delete': '删除',
  'explorer.fileName': '文件名（可含子路径）',
  'explorer.folderName': '文件夹名',
  'explorer.deleteConfirm': '确定删除 {name}？',
  'explorer.refresh': '刷新目录',
  'explorer.loading': '读取目录…',
  'explorer.openProjectFirst': '请先选择工作区',
  'explorer.collapseAll': '全部折叠',
  'git.blameShow': '显示 Git Blame',
  'git.blameHide': '隐藏 Git Blame',
  'git.blameNone': '此文件暂无 Git Blame 信息',
  'git.blameError': 'Git Blame 失败：{error}',
  'git.branch': '分支',
  'git.changes': '更改',
  'git.noRepo': '当前工作区不是 Git 仓库',
  'git.repos': 'Git 仓库',
  'git.deleteUntrackedFile': '删除新文件',
  'git.deleteUntrackedConfirm': '删除这个未跟踪的新文件？\n{path}\n删除后会移入系统回收站，可从系统回收站恢复。',
  'git.workspaceRoot': '工作区根目录',
  'git.noChanges': '工作区干净',
  'git.stage': '暂存',
  'git.unstage': '取消暂存',
  'git.commitPlaceholder': '提交信息（Ctrl+Shift+Enter 提交）',
  'git.commitPlaceholderMac': '提交信息（⌘⇧↵ 提交）',
  'git.commit': '提交',
  'git.amend': '修订',
  'git.amendCancel': '取消修订',
  'git.amendCommit': '修订提交',
  'git.amendHint': '把已暂存改动合入上一次提交',
  'git.amendCancelHint': '退出修订，回到普通提交',
  'git.amendPlaceholder': '修订提交信息（留空沿用原信息）',
  'git.stageAll': '全部暂存',
  'git.unstageAll': '全部取消暂存',
  'git.noStagedHint': '没有已暂存的改动：点改动行右侧的 + 暂存，或点标题栏的「全部暂存」后再提交',
  'git.pushHint': '点击推送到远端',
  'git.pullHint': '点击从远端拉取',
  'git.push': '推送',
  'git.pushNoUpstream': '推送（首次会建立上游）',
  'git.aheadCount': '待推送',
  'git.behindCount': '待拉取',
  'git.pull': '拉取',
  'git.noUpstreamHint': '当前分支还没有上游：点标题栏 ↑ 推送一次即可自动创建上游（git push -u）',
  'git.discardFile': '还原该文件的改动',
  'git.commitStagedOnlyHint': '只提交「已暂存」的改动；未暂存的改动会留在工作区',
  'git.autoStageHint': '完全没有暂存时，点提交会自动暂存全部改动再提交；已有暂存时只提交暂存内容',
  'git.commitNeedsMessage': '请先填写提交信息，再提交',
  'git.more': '更多操作',
  'git.viewDiff': '查看改动对比',
  'git.copyPath': '复制文件路径',
  'graph.open': '打开 Git 图谱',
  'graph.title': 'Git 图谱',
  'graph.refresh': '刷新提交图',
  'graph.toggleAll': '切换显示范围',
  'graph.allBranches': '全部分支',
  'graph.currentBranch': '仅当前分支',
  'graph.noProject': '请先选择工作区',
  'graph.noCommits': '还没有提交',
  'graph.copyHash': '复制完整 hash',
  'graph.copied': '已复制',
  'graph.selectCommitHint': '选择一条提交查看详情',
  'graph.changedFiles': '改动的文件',
  'graph.noChangedFiles': '这次提交没有改动文件',
  'graph.openFileDiff': '打开该文件的差异',
  'graph.fileVersionMissing': '无法打开该提交中的差异：文件在这个版本中不存在',
  'graph.fileVersionBinary': '无法打开该提交中的差异：文件是二进制',
  'graph.fileVersionTooLarge': '无法打开该提交中的差异：文件过大',
  'history.menu': '查看选中行的 Git 历史',
  'history.title': '行历史',
  'history.range': '{path}（第 {start}-{end} 行）',
  'history.noProject': '请先选择工作区',
  'history.noCommits': '这段代码没有提交记录',
  'history.loading': '正在查询提交记录…',
  'history.openCommitDiff': '打开该提交里这个文件的差异',
  'history.lineNote': '按最新提交的行号追溯；编辑器里有未保存改动时可能错位',
  'git.branchesTitle': '分支',
  'git.branchSwitchHint': '点击切换 / 新建分支',
  'git.switchBranch': '切换到该分支',
  'git.currentBranch': '当前分支',
  'git.branchCurrent': '当前',
  'git.currentBranchLabel': '当前：{branch}',
  'git.branchNamePlaceholder': '新分支名',
  'git.branchCreate': '新建并切换',
  'git.branchesLocal': '本地分支',
  'git.branchesRemote': '远程分支',
  'git.branchRemoteTag': '远端',
  'git.branchRename': '重命名分支',
  'git.branchDelete': '删除分支',
  'git.branchDeleteUnmergedConfirm': '分支 {name} 尚未合并，仍要强制删除吗？',
  'git.branchRenamePlaceholder': '新分支名',
  'git.stashPush': '暂存当前更改',
  'git.stashNone': '没有可暂存的已跟踪改动',
  'git.stashPop': '弹出最近暂存',
  'git.stashList': '暂存列表',
  'git.stashListTitle': '暂存列表',
  'git.stashEmpty': '暂无暂存',
  'git.stashPopItem': '弹出',
  'git.stashDrop': '丢弃',
  'git.stashDropConfirm': '丢弃暂存「{message}」？此操作无法撤销。',
  'git.undoLastCommit': '撤回上次提交（保留改动）',
  'diff.prev': '上一处差异',
  'diff.next': '下一处差异',
  'diff.revertFile': '还原文件',
  'diff.stageFile': '暂存文件',
  'diff.stageHunk': '暂存此块',
  'diff.unstageHunk': '取消暂存此块',
  'diff.discardHunk': '放弃此块',
  'diff.revertTurnHunk': '撤销此块',
  'diff.revertTurnHunkConfirm': '只把这一块 AI 改动回退到回合开始前，同一文件的其他 AI 改动保留；文件在回合结束后又被修改过时会拒绝。',
  'diff.revertTurnHunkDone': '已撤销该块，剩余 {remaining} 块',
  'diff.discardHunkConfirm': '放弃此块改动？\n只把工作区的这一块恢复到暂存区内容，已暂存的内容和其他改动不受影响；此操作不可撤销。',
  'git.discardAll': '撤销所有改动（含未跟踪新文件）',
  'git.discardConfirm': '再点一次确认：未跟踪的新文件也会移入系统回收站',
  'git.discardAllConfirm': '撤销所有改动？\n未跟踪的新文件会移入系统回收站，可从系统回收站恢复。',
  'git.committed': '已提交',
  'git.refresh': '刷新',
  'git.staged': '已暂存',
  'git.unstaged': '未暂存',
  'git.untracked': '未跟踪',
  'git.noRepoHint': '初始化：git init',
  'ssh.hosts': 'SSH 主机',
  'ssh.noHosts': '~/.ssh/config 中没有主机配置',
  'ssh.connect': '连接',
  'ssh.connectHint': '点击主机将在终端中执行 ssh 连接',
  'ssh.configHint': '在 ~/.ssh/config 中添加 Host 配置后刷新',
  'ssh.refresh': '刷新',
  'ssh.notAvailable': '未找到 ssh 命令，无法连接 SSH 主机',
  'terminal.new': '新建终端',
  'terminal.sendSelection': '引用选区给 AI',
  'terminal.noSelection': '先在终端里选中文本',
  'terminal.close': '关闭终端',
  'terminal.exited': '进程已退出',
  'terminal.inputTooLarge': '输入过大，未送达',
  'terminal.inputUndelivered': '终端输入未送达，请重新输入',
  'terminal.assetLoadFailed': '终端资源加载失败：{src}',
  'terminal.session': '终端',
  'terminal.title': '终端',
  'terminal.findPlaceholder': '查找终端内容',
  'terminal.findNoResult': '无结果',
  'terminal.findCase': '区分大小写',
  'terminal.findPrev': '上一个匹配',
  'terminal.findNext': '下一个匹配',
  'terminal.findClose': '关闭查找',
  'editor.noFile': '选择或新建一个文件开始编辑',
  'editor.noFileHint': '左侧资源管理器中打开文件，或按「新建文件」',
  'editor.saveConflict': '文件已在磁盘上被修改，请选择覆盖或重新加载',
  'editor.saveOverwrite': '覆盖磁盘版本',
  'editor.saveOverwriteHint': '用编辑器里的内容覆盖磁盘上的新版文件',
  'editor.reloadFromDisk': '放弃我的改动',
  'editor.reloadFromDiskHint': '丢弃编辑器里的修改，改为读取磁盘上的最新内容',
  'editor.mergeHint': '文件已在磁盘上被修改：左侧为磁盘最新版本（只读），右侧为本地草稿。合并后点击「保存合并结果」。',
  'editor.saveMerge': '保存合并结果',
  'editor.saveMergeHint': '把右侧合并后的内容写入磁盘；若磁盘再次变化会重新提示',
  'editor.mergeChangedAgain': '磁盘又有了新变化：左侧已更新为最新版本，请确认右侧合并结果后再次保存。',
  'editor.draftPrompt': '发现上次未保存的草稿：{path}',
  'editor.draftPromptChanged': '发现上次未保存的草稿：{path}（磁盘已变化，恢复后保存会进入对比合并）',
  'editor.draftRestore': '恢复草稿',
  'editor.draftDiscard': '丢弃草稿',
  'editor.formatNoChange': '格式化未产生改动（文件已符合规范，或该内容无需重排）',
  'editor.definitionNotFound': '没有找到可跳转的定义（可能不在项目内，或语言服务尚未就绪）',
  'editor.definitionExternalUnsupported': '该定义位于语言服务的虚拟文件（例如 jdt://），当前无法打开',
  'editor.definitionFailed': '跳转定义失败，详见调试日志',
  'editor.binary': '二进制文件，无法以文本编辑',
  'editor.previewHint': '{width} × {height} 像素 · {size} · 点击查看原始大小',
  'editor.previewUnavailable': '无法预览这个文件（可能已被移动或删除）',
  'editor.markdownPreview': '预览',
  'editor.markdownSource': '源码',
  'editor.previewPdf': '在下方打开 PDF；需要编辑请用外部程序',
  'editor.tooLarge': '文件过大，无法打开',
  'editor.notUtf8': '非 UTF-8 编码，已按只读处理',
  'editor.notUtf8Hint': '这个文件可能是 GBK 或 UTF-16 编码。直接以 UTF-8 保存会把中文写成乱码，所以这里不加载内容。需要编辑请先转码为 UTF-8。',
  'editor.settingsLabel': '编辑器显示',
  'editor.settingsTitle': '编辑器显示设置',
  'editor.settingsBody': '只改这台机器上的编辑器显示，不写项目文件；改完立即生效。',
  'editor.settingsFontSize': '字号（10–24）',
  'editor.settingsWordWrap': '自动换行',
  'editor.settingsWrapOn': '开',
  'editor.settingsWrapOff': '关',
  'editor.settingsTabSize': 'Tab 宽度',
  'editor.settingsTabAuto': '自动（按语言与文件内容探测）',
  'editor.settingsFontInvalid': '字号需要是 10 到 24 之间的整数',
  'editor.loading': '加载编辑器…',
  'editor.save': '保存',
  'editor.pipelineBlocked': '自检发现 {count} 处错误，已阻止保存：第 {line} 行 {message}',
  'editor.pipelinePreviewTitle': '保存前整理会改动这个文件',
  'editor.pipelinePreviewBody': '本次整理预计改动 {changed} 行（全文 {total} 行）。确认后会先整理、再自检、通过才写盘；之后同一文件不再询问。',
  'editor.pipelinePreviewSubmit': '整理并保存',
  'editor.pipelinePreviewCancel': '已跳过整理，按原文保存（下次保存仍会询问）',
  'editor.pipelineDockerHint': '保存自检依赖 Docker 镜像 {image}，当前不可用：PHP 语法错误不会被拦下。',
  'editor.pipelineLabel': '保存流水线',
  'editor.pipelineStatFormat': '整理',
  'editor.pipelineStatLint': '自检',
  'editor.autoPipeline': '自动保存时整理/自检',
  'editor.pipelinePreviewHint': '预览阈值 {lines} 行 / {ratio}%（点击修改）',
  'editor.pipelineLimitsTitle': '保存流水线 · 预览阈值',
  'editor.pipelineLimitsBody': '「整理」改动行数与占全文比例**同时**满足时才弹预览；行数填 0 表示永不预览。',
  'editor.pipelineLimitsLines': '最少改动行数',
  'editor.pipelineLimitsRatio': '占全文比例',
  'editor.pipelineLimitsReset': '恢复默认',
  'editor.pipelineLimitsInvalid': '请填写 ≥ 0 的行数，比例在 0–100 之间',
  'editor.pipelineSaveAnyway': '仍然保存',
  'editor.pipelineSaveAnywayHint': '本次忽略自检',
  'editor.pipelineExisting': '自检发现 {count} 处既有问题（不是本次改动引入的），已放行保存',
  'editor.pipelineUnchecked': '语义诊断未返回结论（语言服务未安装或仍在索引），本次保存未做语义检查。',
  'editor.pipelineNextError': '下一条',
  'editor.pipelineNextErrorHint': '跳到下一处错误',
  'editor.close': '关闭',
  'editor.saveAndClose': '保存并关闭',
  'editor.closeWithoutSave': '不保存关闭',
  'editor.saveFailed': '保存失败，标签未关闭',
  'editor.closeOthers': '关闭其他',
  'editor.closeAll': '关闭全部',
  'editor.copyPath': '复制路径',
  'editor.copyRelativePath': '复制相对路径',
  'editor.pinTab': '固定为常驻标签',
  'editor.closeOthersConfirm': '有未保存的改动，仍要关闭其他标签页吗？',
  'editor.closeAllConfirm': '有未保存的改动，仍要关闭全部标签页吗？',
  'chat.title': 'IDE AI',
  'chat.newChat': '新建对话',
  'chat.history': '历史对话',
  'chat.noHistory': '暂无历史对话',
  'chat.noWorkspaceHistory': '这个工作区还没有对话记录',
  'chat.deleteChat': '删除对话',
  'chat.inputPlaceholder': '问问 AI，或让它解释左侧代码…（Enter 发送，Shift+Enter 换行）',
  'chat.send': '发送',
  'chat.stop': '停止',
  'chat.you': '你',
  'chat.assistant': 'IDE AI',
  'chat.thinking': '思考中…',
  'chat.emptyTitle': 'IDE AI 助手',
  'chat.emptyHint': '我在这里辅助你手写代码：解释、找错、补注释、给思路。',
  'chat.attachFile': '附带当前文件',
  'chat.insert': '插入到编辑器',
  'chat.copy': '复制',
  'chat.copied': '已复制',
  'chat.error': '请求失败',
  'chat.quickExplain': '解释当前代码',
  'chat.quickBug': '查找潜在问题',
  'chat.quickComment': '补充注释',
  'chat.quickRefactor': '重构建议',
  'chat.quickTest': '生成测试',
  'chat.contextLabel': '上下文',
  'chat.ctxFile': '当前文件',
  'chat.ctxSelection': '选中代码',
  'chat.clear': '清空对话',
  'chat.model': '模型',
  'status.ln': '行',
  'status.col': '列',
  'status.saved': '已保存',
  'status.dirty': '未保存',
  'status.noGit': '非 Git 仓库',
  'status.problemsHint': '打开问题面板查看诊断（{key}）',
  'status.lines': '行',
  'status.encoding': 'UTF-8',
  'status.spaces': '空格: 2',
  'status.languageBuiltin': '内置语义',
  'status.languageBuiltinHint': 'JavaScript / TypeScript 由编辑器内置语义服务提供补全、诊断、跳转与重命名。',
  'status.languageHighlightOnly': '未接语义 LSP',
  'status.languageHighlightOnlyHint': '该语言当前仅有语法高亮与正则定义搜索，未接入语义语言服务（补全 / 诊断 / 跳转可能不可用）。',
  'status.languageNoLspHint': '支持{features}；未接语义语言服务。',
  'status.capJoin': '、',
  'status.cap.emmet': 'Emmet 缩写',
  'status.cap.embedded': '内嵌块代码补全/诊断',
  'status.cap.lint': '诊断',
  'status.cap.format': '{tool} 格式化',
  'status.cap.none': '语法高亮与正则定义搜索',
  'status.languageMissing': '未连接语义服务',
  'status.languageMissingHint': '该语言需要外部语言服务，但当前未安装或未配置。',
  'status.languageUnchecked': '未检查',
  'status.languageUncheckedHint': '上次保存自检没有拿到语义诊断结论（服务未就绪或仍在索引）。',
  'lspGuide.title': '语言服务未连接',
  'lspGuide.titleUnsupported': '暂未接入语义语言服务',
  'lspGuide.current': '当前语言：{language}',
  'lspGuide.missing': '需要外部语言服务 {server}，但本机未找到。',
  'lspGuide.missingBundled': '随包语言服务 {server} 尚未就绪；首次打开该语言文件会自动安装。',
  'lspGuide.install': '1. 安装语言服务',
  'lspGuide.installMac': '把 {command} 加入 PATH，或放进 /opt/homebrew/bin、/usr/local/bin、~/go/bin、~/.cargo/bin；也可以用下方配置指定命令。',
  'lspGuide.installWin': '把 {command}（.exe/.cmd/.bat）所在目录加入 PATH，或放进 %LOCALAPPDATA%\\Programs；也可以用下方配置指定命令。',
  'lspGuide.installOther': '把 {command} 加入 PATH；也可以用下方配置指定命令。',
  'lspGuide.config': '2. 或指定命令路径',
  'lspGuide.configBundled': '安装失败时，可指定命令',
  'lspGuide.configPath': '配置文件：{path}',
  'lspGuide.configNote': '写入 command（可选 args）后，重新打开该语言文件或重启会话即可生效。插件不会自动下载语言服务。',
  'lspGuide.configNoteBundled': '写入 command（可选 args）后，重新打开该语言文件或重启会话即可生效；node 入口需带参数。',
  'lspGuide.unsupported': '该语言目前只提供高亮/基础编辑。已支持外部语言服务的语言：Go、Java、Rust、C/C++、C#、Kotlin、Swift、Ruby、Lua、Dart、SQL；JS/TS、Python、PHP 使用内置或随包服务。',
  'lspGuide.copyPath': '复制配置路径',
  'lspGuide.copied': '配置路径已复制',
  'lspGuide.gotIt': '知道了',
  'lspGuide.noConfigPath': '未获取到配置文件路径',
  'status.languageReadyHint': '当前语言：{language}；语义服务：{server}（已就绪）。',
  'status.languageFormatter': '格式化：{tool}',
  'status.formatterMissing': '未安装',
  'status.languageNoFile': '请先打开一个代码文件再查看语言能力。',
  'status.languageNoFormat': '未配置',
  'common.refresh': '刷新',
  'common.cancel': '取消',
  'common.confirm': '确定',
  'common.delete': '删除',
  'common.rename': '重命名',
  'common.close': '关闭',
  'common.retry': '重试',
  'common.error': '出错了',
  'common.loading': '加载中…',
  'common.empty': '空',
  'common.save': '保存',
  'session.relative.justNow': '刚刚',
  'session.relative.minutes': '{n} 分钟前',
  'session.relative.hours': '{n} 小时前',
  'session.relative.days': '{n} 天前',
  'error.renderFailed': 'IDE编程 渲染出错',
  'session.uiNoNewSession': '当前界面不支持新建会话',
  'session.uiNoSwitchSession': '当前界面不支持切换会话',
  'diff.unsavedFirst': '该文件有未保存修改，请先保存后再查看 diff',
  'diff.notUtf8': '文件不是 UTF-8 编码，无法显示差异，请用外部工具查看',
  'diff.tabTitle.staged': '{name}（暂存区）',
  'diff.tabTitle.worktree': '{name}（工作树）',
  'diff.tabTitle.ai': '{name}（AI 改动）',
  'app.buildTagTitle': 'IDE编程客户端版本（排查缓存用）',
  'branch.createTrackingTitle': '{name} → {short}（创建本地跟踪分支）',
  'session.pickWorkspaceTitle': '选择工作区（下方会话列表随之切换）',
  'files.moving': '正在移动 {n} 项…',
  'files.moved': '已移动 {n} 项',
  'files.movedWithFailures': '已移动 {n} 项，{f} 项失败',
  'files.moveFailed': '移动失败：{name}',
  'files.tooLarge': '文件太大（{mb}MB）：{name} 超过 40MB 上限',
  'files.batchTooLarge': '文件总大小过大（base64 后约 {mb}MB），超过单次上传请求上限',
  'files.writing': '正在写入 {n} 个文件…',
  'files.pasteFailed': '粘贴失败：{error}',
  'files.readFailed': '文件读取失败',
  'files.f2Multi': '多选时 F2 只重命名当前项：{path}',
  'git.changeTitle': '{path}（点击查看改动对比）',
  'ref.noWorkspace': '还没有打开工作区，无法把文件转成 @ 引用',
  'ref.workspaceSwitched': '工作区已切换，已取消插入文件引用',
  'ref.readFailed': '粘贴的文件读取失败',
  'ref.matchFailed': '匹配工作区文件失败：{error}',
  'ref.insertedFiles': '已插入 {n} 个文件引用',
  'ref.insertFailed': '插入引用失败：输入框不可用',
  'ref.notInWorkspace': '{names} 不在当前工作区里，未插入引用',
  'common.listSep': '、',
  'emmet.unsupported': 'Emmet 包裹不支持 {language}',
  'emmet.unknownLanguage': '该语言',
  'emmet.selectFirst': '先选中要包裹的内容',
  'chat.quickExplainPrompt': '请解释我提供的这段代码：它做了什么、关键逻辑是什么、有哪些需要注意的边界情况。',
  'chat.quickBugPrompt': '请检查我提供的这段代码可能存在的问题（bug、边界条件、性能、可读性），并给出修改建议。',
  'chat.quickCommentPrompt': '请为我提供的这段代码补充简洁清晰的中文注释，直接给出注释后的完整代码。',
  'chat.quickRefactorPrompt': '请给出我提供的这段代码的重构建议，并给出重构后的完整代码。',
  'chat.quickTestPrompt': '请为我提供的这段代码编写测试：覆盖主要路径、边界条件和失败分支，给出可直接运行的完整测试代码。',
  'chat.notReady': '未就绪',
  'chat.emptyReply': '（模型没有返回内容）',
  'chat.stopped': '（已停止）',
  'chat.ctrlHint': 'Enter 发送 · Shift+Enter 换行',
  'chat.openFileHint': '打开文件后可附带上下文',
  'chat.newConversation': '新对话',
  'chat.clearHint': '清空当前对话',
  'problems.renameEmpty': '名字不能为空',
  'problems.renameInvalidChars': '只能包含字母、数字、下划线，且不能以数字开头',
  'problems.renameReservedName': '{word} 是伪变量或语言关键字，不能作为新名字',
  'ref.dropOutsideInput': '松手位置不在输入框内，未插入',
  'ref.insertFailedReason': '插入失败：{reason}',
  'ref.fileInserted': '已插入引用：{label}',
  'ref.codeInserted': '已插入代码引用：{label} {range}',
  'ctx.selectionTruncated': '… 选区已截断：仅包含前 {limit} / {total} 字符\n',
  'ctx.problemsMore': '… 另有 {count} 条问题未列出',
  'ctx.terminalHeading': '终端选区：\n',
  'ctx.terminalTruncated': '… 选区已截断：仅包含前 {limit} / {total} 字符\n',
  'ctx.taskOutputHeading': '最近一次任务输出（仅供排查，不代表任务成功）：\n',
  'ctx.taskOutputTruncated': '… 输出已截断：仅包含末尾 {limit} / {total} 字符\n',
  'ctx.taskTitleCommand': '任务：{command}',
  'ctx.taskTitleLabel': '任务：{label}（{command}）',
  'ctx.taskStateQueued': '执行状态：命令已排队，尚未确认开始\n',
  'ctx.taskStateRunning': '执行状态：运行中（尚未收到退出事件）\n',
  'ctx.taskExitCode': '退出码：{code}\n',
  'ctx.taskStateNoCode': '执行状态：已结束（平台未提供退出码）\n',
  'ref.lineSingle': '{a} 行',
  'ref.lineRange': '{a}-{b} 行',
  'ref.reason.noSession': '找不到当前会话 id',
  'ref.reason.noSessions': 'sessions 服务不可用',
  'ref.reason.noConversation': 'conversation 服务不可用',
  'ref.reason.scopeMissing': 'sessions.scope({id}) 为空',
  'ref.reason.inputMissing': 'conversation.input.for(...) 为空',
  'ref.reason.parseFailed': '门面解析异常：{detail}',
  'ref.reason.insertReturnedFalse': 'insertReference/insertText 都返回 false',
  'ref.reason.insertException': '插入异常：{detail}',
  'ref.reason.noInput': '输入框不可用',
  'ref.crossWorkspacePasted': '代码引用来自其他工作区，已按普通文本粘贴',
  'ref.crossWorkspaceCannotOpen': '代码引用来自其他工作区，无法在当前工作区打开',
  'tasks.pythonTest': '运行 Python 测试',
  'tasks.goTest': '运行全部 Go 包测试',
  'tasks.rustTest': '运行 Rust 测试',
  'chat.saveFailed': '本地对话历史保存失败：浏览器存储空间不足。',
  'chat.contentTruncated': '（内容过长，已截断）',
  'api.requestFailed': '请求失败（HTTP {status}）',
  'chat.watchdogTimeout': '响应超时：长时间没有收到 AI 回复，请重试。',
  'problems.renamePlaceholder': '新名字',
  'monaco.initFailed': 'Monaco 初始化失败：window.monaco 不可用',
  'monaco.loaderMissing': '没有可用的 Monaco AMD loader（window.require 缺失）',
  'monaco.moduleFailed': 'Monaco 模块加载失败：{error}',
  'monaco.loaderConflict': '页面已被另一个非 Monaco 的 AMD loader 占用，无法加载离线 Monaco',
  'monaco.loaderFailed': 'Monaco loader.js 加载失败{hint}：请检查静态资产 {src}',
  'editor.invalidEdit': '语言服务返回了无效的编辑',
  'editor.invalidEditRange': '语言服务返回了无效的编辑位置',
  'editor.outOfRangeEdit': '语言服务返回了越界的编辑位置',
  'editor.overlappingEdit': '语言服务返回了重叠的编辑',
  'terminal.ctorMissing': 'xterm.js 已加载，但 window.Terminal 不可用',
  'terminal.fitMissing': 'addon-fit.js 已加载，但 window.FitAddon.FitAddon 不可用',
}

const DICT_EN = {
  'panel.label': 'IDE Code',
  'panel.enterHint': 'Open the IDE Code IDE',
  'dock.title': 'IDE AI',
  'dock.sub': 'DSH session',
  'dock.live': 'Connected to the DSH session',
  'dock.newSession': 'New session',
  'dock.sessions': 'Switch session (current workspace)',
  'dock.quickDisabled.noComposer': 'No chat session available to insert into',
  'dock.quickDisabled.mismatch': 'The IDE workspace does not match the session project',
  'dock.quickDisabled.noFile': 'Open a file first',
  'session.status.running': 'Running',
  'session.status.idle': 'Idle',
  'session.status.done': 'Completed',
  'session.status.approval': 'Waiting approval',
  'session.status.planReview': 'Plan awaiting review',
  'session.status.compact.approval': 'Approval',
  'session.status.compact.planReview': 'Plan review',
  'session.status.compact.question': 'Answer',
  'session.status.question': 'Waiting answer',
  'dock.sessionsTitle': 'Switch session',
  'dock.workspaceMismatch': 'This session belongs to another workspace; relative @ paths may point to the wrong files',
  'dock.switchSession': 'Switch to project session',
  'shortcuts.title': 'IDE Code shortcuts',
  'shortcuts.tabKeys': 'Shortcuts',
  'shortcuts.tabGuide': 'Getting started',
  'shortcuts.guide.title': 'Get started in four steps',
  'shortcuts.guide.open.title': 'Open a file',
  'shortcuts.guide.open.desc': 'Use quick open to search by filename, or click a file in the explorer on the left.',
  'shortcuts.guide.ai.title': 'Hand code to AI',
  'shortcuts.guide.ai.desc': 'Select code and press {key} to insert it into the chat on the right, scoped to this workspace.',
  'shortcuts.guide.changes.title': 'Review AI changes',
  'shortcuts.guide.changes.desc': 'Use the Git panel or the status bar "AI changes" to review this turn and undo one file or the whole turn. Files you edited afterwards are never overwritten.',
  'shortcuts.guide.commit.title': 'Save, commit, diagnose',
  'shortcuts.guide.commit.desc': 'Press {save} to save; stage, write a message and commit in the Git panel; the Problems panel collects lint, type and language-server issues.',
  'onboarding.title': 'Get started with IDE Code',
  'onboarding.hint': 'Open a file, or ask the AI on the right to change this workspace.',
  'onboarding.open.title': 'Open a file',
  'onboarding.open.desc': 'Search and open a file in this project',
  'onboarding.ai.title': 'Send code to AI',
  'onboarding.ai.desc': 'Insert the selection as a reference into the chat on the right',
  'onboarding.shortcuts.title': 'View shortcuts',
  'onboarding.shortcuts.desc': 'Keybindings and the getting-started guide',
  'onboarding.dismiss': "Don't show again",
  'onboarding.aiNeedFile': 'Open a file and select code first, then press {key} to insert it into the chat on the right.',
  'onboarding.aiNeedSelection': 'Select code in the editor first, then press {key} to insert it into the chat on the right.',
  'shortcuts.save': 'Save current file',
  'shortcuts.commit': 'Commit changes (in the message box)',
  'shortcuts.clearTerminal': 'Clear terminal',
  'shortcuts.toggleTerminal': 'Toggle terminal panel',
  'shortcuts.scope.commitInput': 'Only while the commit message box has focus; other inputs do not trigger it',
  'shortcuts.scope.clearTerminal': 'Inactive while the editor has focus; the chord stays with Monaco',
  'shortcuts.scope.toggleTerminal': 'Hides the terminal when it is shown and focused; the key is not sent to the terminal then',
  'shortcuts.toggleSidebar': 'Toggle sidebar',
  'shortcuts.closeTab': 'Close current tab',
  'shortcuts.explorer': 'Focus explorer',
  'shortcuts.search': 'Focus search',
  'shortcuts.git': 'Focus source control',
  'shortcuts.ssh': 'Focus SSH hosts',
  'shortcuts.problems': 'Focus problems',
  'shortcuts.newTerminal': 'New terminal',
  'shortcuts.commentLine': 'Toggle line comment',
  'shortcuts.help': 'Show / hide this shortcut list',
  'shortcuts.editorTitle': 'Editor (Monaco / VS Code keybindings)',
  'editor.gotoDefinition': 'Go to definition',
  'palette.quickOpen': 'Quick open file',
  'palette.quickOutline': 'Go to symbol in file',
  'palette.workspaceSymbol': 'Go to symbol in workspace',
  'palette.palette': 'Command palette',
  'palette.runTask': 'Run task',
  'palette.insertSelectionRef': 'Insert selection reference into chat',
  'palette.languageStatus': 'Inspect language capabilities of current file',
  'palette.formatDocument': 'Format document',
  'palette.deleteLine': 'Delete current line',
  'palette.selectAllOccurrences': 'Select all occurrences',
  'palette.nextProblem': 'Next problem',
  'palette.prevProblem': 'Previous problem',
  'palette.refresh': 'Refresh file tree',
  'palette.nextTab': 'Next tab',
  'palette.prevTab': 'Previous tab',
  'shortcuts.navBack': 'Go Back',
  'shortcuts.navForward': 'Go Forward',
  'shortcuts.reopenClosedTab': 'Reopen closed tab',
  'nav.back': 'Go back',
  'nav.forward': 'Go forward',
  'palette.commit': 'Commit staged changes',
  'palette.shortcuts': 'Shortcut list',
  'quickOpen.title': 'Quick Open',
  'quickOpen.placeholder': 'Type a file name (path fragments work)',
  'quickOpen.empty': 'No matching files',
  'quickOpen.loading': 'Reading file list…',
  'commands.title': 'Command Palette',
  'commands.placeholder': 'Type a command name or alias (e.g. commit, terminal, save)',
  'commands.empty': 'No matching commands',
  'commands.group.common': 'Common',
  'commands.group.edit': 'Edit',
  'commands.group.navigate': 'Navigate',
  'commands.group.view': 'View',
  'commands.group.terminal': 'Terminal',
  'commands.group.git': 'Git',
  'tasks.title': 'Run Task',
  'tasks.placeholder': 'Pick a task to run',
  'tasks.empty': 'This project has no runnable tasks',
  'tasks.none': 'No runnable tasks found (package.json / composer.json / Makefile / workspace)',
  'tasks.rerunLast': 'Rerun last task',
  'tasks.rerunNone': 'No task has been run yet',
  'tasks.lastDetail': 'Last run',
  'tasks.outputSend': 'Send latest task output to AI',
  'tasks.outputSendNone': 'No task output to send yet',
  'tasks.outputEmpty': 'This terminal has no output to send',
  'tasks.outputSent': 'Inserted task output into the right-hand AI composer',
  'tasks.outputInsertFailed': 'Could not insert into the AI composer: open the right-hand session first',
  'tasks.retry': 'Retry loading tasks',
  'tasks.retryDetail': 'Reload the task list',
  'tasks.loadFailed': 'Could not load tasks: {error}',
  'tasks.partialFailed': 'Some task manifests could not be read: {error}',
  'symbols.title': 'Workspace Symbols',
  'symbols.placeholder': 'Type a symbol name (functions, classes, methods)',
  'symbols.empty': 'No matching symbols',
  'symbols.loading': 'Searching workspace symbols…',
  'symbols.truncated': 'Many results; showing the first 300 symbols — type more to narrow the search',
  'ref.inserted': 'Selection reference inserted',
  'ref.copied': 'Reference copied to clipboard (composer not open)',
  'ref.copyFailed': 'Failed to copy reference',
  'ref.noSelection': 'Select some code in the editor first',
  'ref.virtualTab': 'Diff/history views are read-only; their selection cannot be inserted as a reference',
  'ref.workspaceMismatch': 'The chat session belongs to a different workspace; no relative reference was inserted. Switch the session first.',
  'git.conflictBadge': 'conflict',
  'git.resolveConflict': 'Resolve conflict',
  'git.conflictTitle': 'Resolve conflict: {path}',
  'git.conflictHint': 'Choose a side for each conflict block; the file is staged after resolving.',
  'git.conflictUseOurs': 'Keep mine',
  'git.conflictUseTheirs': 'Keep theirs',
  'git.conflictUseBoth': 'Keep both',
  'git.conflictNone': 'No conflict markers in this file (already resolved, or not a text conflict)',
  'git.conflictDone': 'Conflict resolved and staged',
  'editorKeys.comment': 'Toggle line comment',
  'editorKeys.blockComment': 'Toggle block comment',
  'editorKeys.nextOccurrence': 'Add next occurrence to multi-cursor',
  'editorKeys.allOccurrences': 'Select all occurrences',
  'editorKeys.cursorAboveBelow': 'Add cursor above / below',
  'editorKeys.undoCursor': 'Undo last cursor',
  'editorKeys.moveLine': 'Move line up / down',
  'editorKeys.copyLine': 'Copy line up / down',
  'editorKeys.deleteLine': 'Delete line',
  'editorKeys.insertLine': 'Insert line below / above',
  'editorKeys.indent': 'Indent / outdent line',
  'editorKeys.columnSelect': 'Column selection (mouse drag)',
  'editorKeys.find': 'Find / replace',
  'editorKeys.goToLine': 'Go to line',
  'editorKeys.format': 'Format (selection only if selected)',
  'editorKeys.rename': 'Rename symbol',
  'editorKeys.nextProblem': 'Go to next problem',
  'editorKeys.prevProblem': 'Go to previous problem',
  'editorKeys.emmetWrap': 'Wrap selection with Emmet abbreviation',
  'editorKeys.eslintFix': 'ESLint autofix',
  'problems.title': 'Problems',
  'problems.empty': 'No problems',
  'problems.emptyHint': 'Open a file and start editing — diagnostics show up here',
  'problems.noProject': 'Open a workspace first',
  'problems.reveal': 'Reveal',
  'problems.fix': 'Autofix',
  'problems.fixNone': 'Nothing to autofix',
  'problems.fixDone': 'Autofixed',
  'problems.fixDonePartial': 'Autofixed; {remaining} left to fix by hand',
  'problems.send': 'Attach problems to AI chat',
  'problems.sendCurrent': 'Problems in current file',
  'problems.sendAll': 'All problems ({count})',
  'context.inserted': 'Inserted into chat input',
  'context.insertFailed': 'No chat input found; make sure the session panel is visible',
  'problems.renameTitle': 'Rename symbol',
  'problems.renameDescription': 'Rename {word} (references are updated too)',
  'problems.renameNone': 'No renameable references found',
  'problems.renameReserved': '{word} is a pseudo-variable or keyword and cannot be renamed',
  'problems.renameDone': 'Renamed {count}',
  'problems.renameDoneFiles': 'Renamed {count} across {files} files',
  'problems.renameStale': 'Files changed while rename was in flight; cancelled. Please try again.',
  'problems.renameRollback': 'Rename write failed and some files could not be rolled back; check modified files before retrying.',
  'problems.wrapTitle': 'Wrap with Emmet',
  'problems.wrapDescription': 'Type an abbreviation, e.g. div / ul>li / section.card',
  'problems.wrapDone': 'Selection wrapped',
  'problems.notInProject': 'This file is not inside the project',
  'problems.wrapEmptyAbbr': 'Abbreviation cannot be empty',
  'problems.wrapEmptyResult': 'Emmet produced no output',
  'dock.missingTitle': 'Not connected to a DSH session',
  'dock.missingHint': 'The official conversation panel was not found (maybe no session is selected). Press “New session” or “Retry connection”.',
  'dock.missingNotice': 'Not connected to a DSH session — using the built-in lightweight chat',
  'dock.retry': 'Retry connection',
  'app.title': 'IDE Code',
  'app.subtitle': 'CLASSIC CODING',
  'app.newProject': 'New workspace',
  'app.openProject': 'Choose workspace',
  'app.refresh': 'Refresh',
  'app.exit': 'Classic mode',
  'app.exitHint': 'Leave IDE Code and return to the classic DSH UI',
  'app.enterIdeHint': 'Open IDE Code for this chat workspace',
  'app.openFolder': 'Open folder',
  'app.noProject': 'No workspace opened',
  'app.noProjectHint': 'Choose a workspace or create a new one to start classic coding.',
  'app.noProjectHintTop': 'Use the workspace picker at the top left, or + New workspace at the top right.',
  'app.newWorkspace': 'New workspace',
  'app.switchWorkspace': 'Switch workspace',
  'app.noWorkspace': 'Choose workspace',
  'session.otherWorkspaces': 'Other workspaces',
  'workspace.title': 'Workspace',
  'workspace.current': 'Current',
  'workspace.empty': 'No workspaces yet — use “New workspace” below to start',
  'workspace.unavailable': 'This environment provides no workspace service; use “Open folder” instead',
  'workspace.create': 'New workspace',
  'worktree.title': 'Isolated workspace (Git worktree)',
  'worktree.create': 'New isolated workspace',
  'worktree.current': 'Current',
  'worktree.merge': 'Merge into main workspace',
  'worktree.mergeConfirm': 'Merge isolated workspace {branch} into the main workspace?\nBoth workspaces must have no uncommitted changes; conflicts stop and stay in place, with no auto-commit or push.',
  'worktree.merged': 'Merged into the main workspace: {branch}',
  'worktree.mergeUpToDate': 'No new commits to merge: {branch}',
  'worktree.remove': 'Remove isolated workspace',
  'worktree.removeConfirm': 'Remove isolated workspace {branch}?\n{path}\nOnly this worktree directory is removed; Git refuses when it has uncommitted changes, and the branch is kept.',
  'worktree.noService': 'Workspace service is unavailable; cannot create an isolated workspace',
  'worktree.unavailable': 'Only Git workspaces can create isolated worktrees',
  'worktree.empty': 'No isolated workspaces yet',
  'worktree.created': 'Created isolated workspace: {path}',
  'git.aiReview': 'Ask AI to review staged',
  'git.aiCommitMessage': 'Generate commit message',
  'git.aiNeedsStaged': 'Stage changes before asking AI to review them',
  'git.aiInsertFailed': 'Could not insert into the AI composer: open the right-hand session first',
  'git.aiStagedOnlyHint': 'Gives the right-hand AI only the currently staged file scope; never sends, stages, or commits automatically',
  'git.aiResolveConflict': 'Ask AI to resolve conflict',
  'git.aiConflictHint': 'Only inserts the conflict file location into the right-hand AI composer; never sends, resolves, stages, or commits automatically',
  'ai.restoreUserEdited': 'Files you changed after this turn were skipped: {paths}',
  'ai.changesRunning': 'AI is editing this workspace… changed files appear when this turn finishes',
  'ai.changesTitle': 'AI changes this turn ({count} files)',
  'ai.recentTurns': 'Choose an AI turn to view',
  'ai.turnOptionLatest': 'Latest turn ({count} files)',
  'ai.turnOption': '{time} ({count} files)',
  'ai.restoreFile': 'Undo AI change in this file',
  'ai.restoreFileConfirm': 'Restore {path} to its version before this AI turn started?',
  'ai.restoreAll': 'Undo AI changes this turn',
  'ai.restoreAllConfirm': 'Restore the {count} files changed by this AI turn to their pre-turn versions? Files you edited after the turn make the whole restore refuse, so your changes are never overwritten.',
  'ai.restoreScope': 'Only files captured in the workspace snapshot are restored; Git history, index, commits, and .gitignore-excluded files are never rolled back.',
  'ai.overlapWarning': 'This turn overlapped another AI session, so its changes cannot be attributed to one session and undo is disabled. Review the files manually.',
  'ai.restored': 'Undone',
  'ai.restoredAll': 'Turn undone',
  'ai.viewDiff': 'View turn changes (read-only)',
  'ai.turnsTitle': 'AI changes',
  'ai.turnsEmpty': 'No completed AI turns yet.',
  'ai.turnsHint': 'Changes are recorded at the start and end of every AI turn. Undo a file or the whole turn; files you edited afterwards are never overwritten.',
  'ai.refresh': 'Refresh AI changes',
  'ai.promptInserted': 'Inserted into the chat composer on the right. Review, then send.',
  'ai.commitScope': 'Repository: {repo}\nStaged files ({count} total, only these):\n{list}',
  'ai.commitMessagePrompt': 'Write one concise commit message in English for the currently staged changes. Reply with the commit message only; do not commit, stage, or modify any file.\n{scope}\nRead only the staged diff of these files; unstaged changes are out of scope.',
  'ai.reviewStagedPrompt': 'Review the currently staged changes. Review only the staged content of the files below; do not review or modify unstaged changes, and do not commit, stage, or modify any file automatically.\n{scope}\nRead the staged diff of these files first, then list defects by severity with minimal fixes.',
  'ai.conflictPrompt': 'Help me resolve the following Git merge conflict.\nRepository: {repo}\nConflicted file: {file}\nRead the conflict markers (<<<<<<<, =======, >>>>>>>) and both sides\' intent first, and keep valid changes from both sides where possible; explain the tradeoffs if unsure. Do not stage, commit, or discard either side automatically. Point out the fragments that need human review when done.',
  'app.projectName': 'Workspace name',
  'app.parentFolder': 'Parent folder',
  'app.cancel': 'Cancel',
  'app.confirm': 'OK',
  'app.create': 'Create',
  'app.loading': 'Loading…',
  'app.error': 'Something went wrong',
  'app.retry': 'Retry',
  'app.hostStale': 'Plugin upgraded: the Host is still an older build. The editor and AI chat already work; quit and reopen DeepSeek Harness to enable the real terminal.',
  'app.backdropOn': 'Show the Liang skin backdrop',
  'app.backdropOff': 'Hide the Liang skin backdrop',
  'app.backdropMissing': 'Liang skin backdrop not detected (enable the skin in Settings)',
  'app.backdropStrength': 'Backdrop intensity (stepless)',
  'app.backdropStrengthHint': 'Drag to any intensity; double-click to follow the skin again',
  'app.chooseFolder': 'Choose folder',
  'app.manualPath': 'Or type a path',
  'app.pathPlaceholder': 'e.g. /Users/me/workspace',
  'app.pathPlaceholderWin': 'e.g. C:\\Users\\me\\workspace',
  'app.pathRequired': 'Enter a workspace path',
  'app.switchProjectUnsaved': 'Project switch cancelled: an unsaved file could not be saved; keeping the current project',
  'activity.explorer': 'Explorer',
  'activity.search': 'Search',
  'activity.git': 'Source control',
  'activity.ssh': 'SSH',
  'activity.problems': 'Problems',
  'activity.badgeChanges': '{n} changes',
  'activity.badgeProblems': '{n} errors',
  'activity.terminal': 'Terminal',
  'activity.chat': 'IDE AI',
  'activity.collapseChat': 'Collapse AI panel',
  'activity.expandChat': 'Expand AI panel',
  'search.placeholder': 'Search text across the workspace (Enter to run)',
  'search.caseSensitive': 'Match case',
  'search.regex': 'Use regular expression',
  'search.clear': 'Clear search',
  'search.searching': 'Searching…',
  'search.idle': 'Type a keyword to search the whole workspace',
  'search.noResult': 'No matches found',
  'search.summary': '{count} results in {files} files',
  'search.wholeWord': 'Match whole word (works for CJK too: letter/digit boundaries)',
  'search.skipped': '{count} file(s) not searched (binary or larger than 2 MB)',
  'search.truncated': 'Too many results, truncated — narrow the query',
  'search.renderLimit': '{count} more match(es) hidden (replace/dismiss still cover all)',
  'search.error': 'Search failed',
  'search.replaceToggle': 'Show / hide replace',
  'search.include': 'files to include',
  'search.exclude': 'files to exclude',
  'search.includePlaceholder': 'e.g. *.js, src/**',
  'search.excludePlaceholder': 'e.g. **/*.min.js, test/**',
  'search.preserveCase': 'Preserve case (AB)',
  'search.replaceOne': 'Replace this match',
  'search.dismiss': 'Dismiss this match',
  'search.dismissFile': 'Dismiss all matches in this file',
  'search.openInEditor': 'Open in editor',
  'search.stale': 'Match moved; search refreshed',
  'search.replacePlaceholder': 'Replace with…',
  'search.replaceAll': 'Replace all',
  'search.replaceThisFile': 'Replace all matches in this file',
  'search.replacing': 'Replacing…',
  'search.confirmReplace': 'Replace {count} occurrences in {files} files? This writes files directly; editor undo will not work.',
  'search.confirmYes': 'Replace',
  'search.confirmNo': 'Cancel',
  'search.replaceError': 'Replace failed',
  'search.saveBeforeReplaceFailed': 'Failed to save unsaved files; replace aborted',
  'explorer.empty': 'Folder is empty',
  'explorer.truncated': 'Too many entries; showing the first 4000 of {count}',
  'explorer.newFile': 'New file',
  'explorer.newFolder': 'New folder',
  'explorer.rename': 'Rename',
  'explorer.copy': 'Copy',
  'explorer.paste': 'Paste',
  'explorer.pasteEmpty': 'No files or folders found in the system clipboard',
  'explorer.pasteDone': 'Pasted {count} item(s)',
  'explorer.moveIntoItself': 'Cannot move into itself or its own subfolder',
  'explorer.moveFailed': 'Move failed: ',
  'explorer.revealInFinder': 'Open Containing Folder',
  'explorer.compareSelected': 'Compare',
  'explorer.changedDir': 'Contains changes',
  'explorer.delete': 'Delete',
  'explorer.fileName': 'File name (may include sub path)',
  'explorer.folderName': 'Folder name',
  'explorer.deleteConfirm': 'Delete {name}?',
  'explorer.refresh': 'Refresh folder',
  'explorer.loading': 'Reading folder…',
  'explorer.openProjectFirst': 'Choose a workspace first',
  'explorer.collapseAll': 'Collapse all',
  'git.blameShow': 'Show Git Blame',
  'git.blameHide': 'Hide Git Blame',
  'git.blameNone': 'No Git blame info for this file',
  'git.blameError': 'Git blame failed: {error}',
  'git.branch': 'Branch',
  'git.changes': 'Changes',
  'git.noRepo': 'This workspace is not a Git repository',
  'git.repos': 'Git repositories',
  'git.deleteUntrackedFile': 'Delete new file',
  'git.deleteUntrackedConfirm': 'Delete this untracked file?\n{path}\nIt will be moved to the system recycle bin, not erased.',
  'git.workspaceRoot': 'Workspace root',
  'git.noChanges': 'Working tree clean',
  'git.stage': 'Stage',
  'git.unstage': 'Unstage',
  'git.commitPlaceholder': 'Commit message (Ctrl+Shift+Enter to commit)',
  'git.commitPlaceholderMac': 'Commit message (⌘⇧↵ to commit)',
  'git.commit': 'Commit',
  'git.amend': 'Amend',
  'git.amendCancel': 'Cancel amend',
  'git.amendCommit': 'Amend commit',
  'git.amendHint': 'Fold staged changes into the previous commit',
  'git.amendCancelHint': 'Leave amend mode and return to normal commit',
  'git.amendPlaceholder': 'New commit message (leave empty to keep the original)',
  'git.stageAll': 'Stage all changes',
  'git.unstageAll': 'Unstage all changes',
  'git.noStagedHint': 'Nothing staged yet: click + on a change row, or use "Stage all" in the panel header before committing',
  'git.pushHint': 'Click to push to remote',
  'git.pullHint': 'Click to pull from remote',
  'git.push': 'Push',
  'git.pushNoUpstream': 'Push (creates upstream on first push)',
  'git.aheadCount': 'to push',
  'git.behindCount': 'to pull',
  'git.pull': 'Pull',
  'git.noUpstreamHint': 'No upstream for this branch yet: click ↑ in the header to push once (auto git push -u)',
  'git.discardFile': 'Revert this file',
  'git.commitStagedOnlyHint': 'Only staged changes are committed; unstaged changes stay in the working tree',
  'git.autoStageHint': 'If nothing is staged, Commit auto-stages everything first; once something is staged, only staged changes are committed',
  'git.commitNeedsMessage': 'Write a commit message first, then commit',
  'git.more': 'More actions',
  'git.viewDiff': 'View diff',
  'git.copyPath': 'Copy file path',
  'graph.open': 'Open Git Graph',
  'graph.title': 'Git Graph',
  'graph.refresh': 'Refresh graph',
  'graph.toggleAll': 'Toggle scope',
  'graph.allBranches': 'All branches',
  'graph.currentBranch': 'Current branch only',
  'graph.noProject': 'Choose a workspace first',
  'graph.noCommits': 'No commits yet',
  'graph.copyHash': 'Copy full hash',
  'graph.copied': 'Copied',
  'graph.selectCommitHint': 'Select a commit to see details',
  'graph.changedFiles': 'Changed files',
  'graph.noChangedFiles': 'This commit changed no files',
  'graph.openFileDiff': 'Open the diff for this file',
  'graph.fileVersionMissing': 'Cannot open this commit diff: the file does not exist in this version',
  'graph.fileVersionBinary': 'Cannot open this commit diff: the file is binary',
  'graph.fileVersionTooLarge': 'Cannot open this commit diff: the file is too large',
  'history.menu': 'Show Git history for the selected lines',
  'history.title': 'Line history',
  'history.range': '{path} (lines {start}-{end})',
  'history.noProject': 'Choose a workspace first',
  'history.noCommits': 'No commits touch this code',
  'history.loading': 'Loading commits…',
  'history.openCommitDiff': 'Open this file in that commit',
  'history.lineNote': 'Traced by line numbers in the latest commit; may drift while the file has unsaved edits',
  'git.branchesTitle': 'Branches',
  'git.branchSwitchHint': 'Click to switch / create branch',
  'git.switchBranch': 'Switch to this branch',
  'git.currentBranch': 'Current branch',
  'git.branchCurrent': 'current',
  'git.currentBranchLabel': 'Current: {branch}',
  'git.branchNamePlaceholder': 'New branch name',
  'git.branchCreate': 'Create & switch',
  'git.branchesLocal': 'Local branches',
  'git.branchesRemote': 'Remote branches',
  'git.branchRemoteTag': 'remote',
  'git.branchRename': 'Rename branch',
  'git.branchDelete': 'Delete branch',
  'git.branchDeleteUnmergedConfirm': 'Branch {name} is not fully merged. Force delete it?',
  'git.branchRenamePlaceholder': 'New branch name',
  'git.stashPush': 'Stash changes',
  'git.stashNone': 'No tracked changes to stash',
  'git.stashPop': 'Pop latest stash',
  'git.stashList': 'Stash list',
  'git.stashListTitle': 'Stashes',
  'git.stashEmpty': 'No stashes',
  'git.stashPopItem': 'Pop',
  'git.stashDrop': 'Drop',
  'git.stashDropConfirm': 'Drop stash "{message}"? This cannot be undone.',
  'git.undoLastCommit': 'Undo last commit (keep changes)',
  'diff.prev': 'Previous change',
  'diff.next': 'Next change',
  'diff.revertFile': 'Revert file',
  'diff.stageFile': 'Stage file',
  'diff.stageHunk': 'Stage this hunk',
  'diff.unstageHunk': 'Unstage this hunk',
  'diff.discardHunk': 'Discard this hunk',
  'diff.revertTurnHunk': 'Undo this hunk',
  'diff.revertTurnHunkConfirm': 'Undo only this AI hunk back to its pre-turn state; other AI changes in the same file stay. Refused if the file changed after the turn ended.',
  'diff.revertTurnHunkDone': 'Hunk undone, {remaining} left',
  'diff.discardHunkConfirm': 'Discard this hunk?\nOnly this hunk in the working tree returns to the staged version; staged content and other changes are kept. This cannot be undone.',
  'git.discardAll': 'Discard all changes (including untracked files)',
  'git.discardConfirm': 'Click again to confirm: untracked files will also be moved to the system recycle bin',
  'git.discardAllConfirm': 'Discard all changes?\nUntracked new files will be moved to the system recycle bin instead of being deleted outright.',
  'git.committed': 'Committed',
  'git.refresh': 'Refresh',
  'git.staged': 'Staged',
  'git.unstaged': 'Unstaged',
  'git.untracked': 'Untracked',
  'git.noRepoHint': 'Initialize: git init',
  'ssh.hosts': 'SSH hosts',
  'ssh.noHosts': 'No hosts in ~/.ssh/config',
  'ssh.connect': 'Connect',
  'ssh.connectHint': 'Click a host to run ssh in the terminal',
  'ssh.configHint': 'Add Host entries in ~/.ssh/config, then refresh',
  'ssh.refresh': 'Refresh',
  'ssh.notAvailable': 'ssh executable not found; cannot connect to SSH hosts',
  'terminal.new': 'New terminal',
  'terminal.sendSelection': 'Attach selection to AI chat',
  'terminal.noSelection': 'Select terminal text first',
  'terminal.close': 'Close terminal',
  'terminal.exited': 'Process exited',
  'terminal.inputTooLarge': 'Input too large; not sent',
  'terminal.inputUndelivered': 'Terminal input was not delivered; type it again',
  'terminal.assetLoadFailed': 'Failed to load terminal asset: {src}',
  'terminal.session': 'Terminal',
  'terminal.title': 'TERMINAL',
  'terminal.findPlaceholder': 'Find in terminal',
  'terminal.findNoResult': 'No results',
  'terminal.findCase': 'Match case',
  'terminal.findPrev': 'Previous match',
  'terminal.findNext': 'Next match',
  'terminal.findClose': 'Close find',
  'editor.noFile': 'Open or create a file to start editing',
  'editor.noFileHint': 'Pick a file in the explorer on the left, or press “New file”',
  'editor.saveConflict': 'File changed on disk; overwrite it or reload',
  'editor.saveOverwrite': 'Overwrite disk version',
  'editor.saveOverwriteHint': 'Replace the newer file on disk with what is in the editor',
  'editor.reloadFromDisk': 'Discard my changes',
  'editor.reloadFromDiskHint': 'Throw away the edits in the editor and load the latest content from disk',
  'editor.mergeHint': 'File changed on disk: the left side is the latest disk version (read-only), the right side is your local draft. Merge, then click "Save merge result".',
  'editor.saveMerge': 'Save merge result',
  'editor.saveMergeHint': 'Write the merged content on the right to disk; you will be prompted again if disk changes again',
  'editor.mergeChangedAgain': 'The file changed on disk again: the left side now shows the latest version. Review the merged content and save again.',
  'editor.draftPrompt': 'Unsaved draft from last session: {path}',
  'editor.draftPromptChanged': 'Unsaved draft from last session: {path} (disk has changed; saving after restore opens the comparison merge)',
  'editor.draftRestore': 'Restore draft',
  'editor.draftDiscard': 'Discard draft',
  'editor.formatNoChange': 'Nothing to format (already formatted or no reflow needed)',
  'editor.definitionNotFound': 'No definition found (not in this project, or the language server is still warming up)',
  'editor.definitionExternalUnsupported': 'This definition lives in a virtual language-server URI (for example jdt://) and cannot be opened yet',
  'editor.definitionFailed': 'Go to definition failed; see the debug log',
  'editor.binary': 'Binary file cannot be edited as text',
  'editor.previewHint': '{width} × {height} px · {size} · click for actual size',
  'editor.previewUnavailable': 'This file cannot be previewed (it may have been moved or deleted)',
  'editor.markdownPreview': 'Preview',
  'editor.markdownSource': 'Source',
  'editor.previewPdf': 'PDF opened below; use an external app to edit it',
  'editor.tooLarge': 'File too large to open',
  'editor.notUtf8': 'Not UTF-8 encoded, opened read-only',
  'editor.notUtf8Hint': 'This file may be GBK or UTF-16. Saving it back as UTF-8 would corrupt the text, so its content is not loaded. Convert it to UTF-8 to edit it.',
  'editor.settingsLabel': 'Editor display',
  'editor.settingsTitle': 'Editor display settings',
  'editor.settingsBody': 'Affects editor display on this machine only; nothing is written to project files. Takes effect immediately.',
  'editor.settingsFontSize': 'Font size (10–24)',
  'editor.settingsWordWrap': 'Word wrap',
  'editor.settingsWrapOn': 'On',
  'editor.settingsWrapOff': 'Off',
  'editor.settingsTabSize': 'Tab width',
  'editor.settingsTabAuto': 'Auto (from language and file content)',
  'editor.settingsFontInvalid': 'Font size must be an integer between 10 and 24',
  'editor.loading': 'Loading editor…',
  'editor.save': 'Save',
  'editor.pipelineBlocked': 'Self-check found {count} error(s); save blocked: line {line} {message}',
  'editor.pipelinePreviewTitle': 'Formatting will rewrite this file before saving',
  'editor.pipelinePreviewBody': 'About {changed} lines will change (file has {total}). After confirming it formats, self-checks, then writes only if clean; this file will not ask again.',
  'editor.pipelinePreviewSubmit': 'Format and save',
  'editor.pipelinePreviewCancel': 'Formatting skipped; saved as-is (next save will ask again)',
  'editor.pipelineDockerHint': 'Save self-check needs Docker image {image}, which is unavailable: PHP syntax errors will not be blocked.',
  'editor.pipelineLabel': 'Save pipeline',
  'editor.pipelineStatFormat': 'Format',
  'editor.pipelineStatLint': 'Self-check',
  'editor.autoPipeline': 'Format & lint on autosave',
  'editor.pipelinePreviewHint': 'Preview over {lines} lines / {ratio}% (click to change)',
  'editor.pipelineLimitsTitle': 'Save pipeline · preview threshold',
  'editor.pipelineLimitsBody': 'Preview only when both the changed-line count and the share of the file are met; set lines to 0 to never preview.',
  'editor.pipelineLimitsLines': 'Minimum changed lines',
  'editor.pipelineLimitsRatio': 'Share of file',
  'editor.pipelineLimitsReset': 'Restore defaults',
  'editor.pipelineLimitsInvalid': 'Enter lines ≥ 0 and a share between 0 and 100',
  'editor.pipelineSaveAnyway': 'Save anyway',
  'editor.pipelineSaveAnywayHint': 'Ignore this check',
  'editor.pipelineExisting': 'Self-check found {count} pre-existing issue(s) not introduced by this change; saved anyway',
  'editor.pipelineUnchecked': 'Semantic diagnostics returned no verdict (language server missing or still indexing); this save was not semantically checked.',
  'editor.pipelineNextError': 'Next error',
  'editor.pipelineNextErrorHint': 'Jump to the next error',
  'editor.close': 'Close',
  'editor.saveAndClose': 'Save and close',
  'editor.closeWithoutSave': 'Close without saving',
  'editor.saveFailed': 'Save failed; the tab stays open',
  'editor.closeOthers': 'Close others',
  'editor.closeAll': 'Close all',
  'editor.copyPath': 'Copy path',
  'editor.copyRelativePath': 'Copy relative path',
  'editor.pinTab': 'Keep tab pinned',
  'editor.closeOthersConfirm': 'You have unsaved changes. Close other tabs anyway?',
  'editor.closeAllConfirm': 'You have unsaved changes. Close all tabs anyway?',
  'chat.title': 'IDE AI',
  'chat.newChat': 'New chat',
  'chat.history': 'History',
  'chat.noHistory': 'No history yet',
  'chat.noWorkspaceHistory': 'No conversations in this workspace yet',
  'chat.deleteChat': 'Delete chat',
  'chat.inputPlaceholder': 'Ask the AI, or have it explain the code on the left… (Enter to send, Shift+Enter for newline)',
  'chat.send': 'Send',
  'chat.stop': 'Stop',
  'chat.you': 'You',
  'chat.assistant': 'IDE AI',
  'chat.thinking': 'Thinking…',
  'chat.emptyTitle': 'IDE AI assistant',
  'chat.emptyHint': 'I help you write code by hand: explain, spot bugs, add comments, suggest ideas.',
  'chat.attachFile': 'Attach current file',
  'chat.insert': 'Insert into editor',
  'chat.copy': 'Copy',
  'chat.copied': 'Copied',
  'chat.error': 'Request failed',
  'chat.quickExplain': 'Explain this code',
  'chat.quickBug': 'Find issues',
  'chat.quickComment': 'Add comments',
  'chat.quickRefactor': 'Refactor ideas',
  'chat.quickTest': 'Generate tests',
  'chat.contextLabel': 'Context',
  'chat.ctxFile': 'Current file',
  'chat.ctxSelection': 'Selection',
  'chat.clear': 'Clear chat',
  'chat.model': 'Model',
  'status.ln': 'Ln',
  'status.col': 'Col',
  'status.saved': 'Saved',
  'status.dirty': 'Unsaved',
  'status.noGit': 'No Git repo',
  'status.problemsHint': 'Open the Problems panel ({key})',
  'status.lines': 'lines',
  'status.encoding': 'UTF-8',
  'status.spaces': 'Spaces: 2',
  'status.languageBuiltin': 'built-in semantics',
  'status.languageBuiltinHint': 'JavaScript / TypeScript use the editor built-in language service for completion, diagnostics, go-to-definition and rename.',
  'status.languageHighlightOnly': 'no semantic LSP',
  'status.languageHighlightOnlyHint': 'This language currently has only syntax highlighting and regex definition search; no semantic language server is connected.',
  'status.languageNoLspHint': '{features}; no semantic language service connected.',
  'status.capJoin': ', ',
  'status.cap.emmet': 'Emmet abbreviations',
  'status.cap.embedded': 'embedded block completion/diagnostics',
  'status.cap.lint': 'diagnostics',
  'status.cap.format': '{tool} formatting',
  'status.cap.none': 'syntax highlighting and regex definition search',
  'status.languageMissing': 'language server missing',
  'status.languageMissingHint': 'This language needs an external language server, but none is installed or configured.',
  'status.languageUnchecked': 'Unchecked',
  'status.languageUncheckedHint': 'The last save self-check got no semantic diagnostics (server not ready or still indexing).',
  'lspGuide.title': 'Language server not connected',
  'lspGuide.titleUnsupported': 'No semantic language server yet',
  'lspGuide.current': 'Current language: {language}',
  'lspGuide.missing': 'This language needs the external language server {server}, but it was not found on this machine.',
  'lspGuide.missingBundled': 'The bundled language server {server} is not ready yet; it will be installed automatically the first time you open a file in this language.',
  'lspGuide.install': '1. Install a language server',
  'lspGuide.installMac': 'Add {command} to PATH or place it in /opt/homebrew/bin, /usr/local/bin, ~/go/bin or ~/.cargo/bin; you can also point to it in the config below.',
  'lspGuide.installWin': 'Add the directory containing {command} (.exe/.cmd/.bat) to PATH or place it in %LOCALAPPDATA%\\Programs; you can also point to it in the config below.',
  'lspGuide.installOther': 'Add {command} to PATH; you can also point to it in the config below.',
  'lspGuide.config': '2. Or set the command path',
  'lspGuide.configBundled': 'If automatic installation fails, set the command path',
  'lspGuide.configPath': 'Config file: {path}',
  'lspGuide.configNote': 'After setting command (and optional args), reopen a file in this language or restart the session. The plugin never downloads language servers for you.',
  'lspGuide.configNoteBundled': 'After setting command (and optional args), reopen a file in this language or restart the session; node entries need explicit args.',
  'lspGuide.unsupported': 'This language currently has highlighting/basic editing only. External language servers are supported for Go, Java, Rust, C/C++, C#, Kotlin, Swift, Ruby, Lua, Dart and SQL; JS/TS, Python and PHP use built-in or bundled servers.',
  'lspGuide.copyPath': 'Copy config path',
  'lspGuide.copied': 'Config path copied',
  'lspGuide.gotIt': 'Got it',
  'lspGuide.noConfigPath': 'Config path is unavailable',
  'status.languageReadyHint': 'Current language: {language}; language server: {server} (ready).',
  'status.languageFormatter': 'Formatter: {tool}',
  'status.formatterMissing': 'not installed',
  'status.languageNoFile': 'Open a code file first to inspect its language capabilities.',
  'status.languageNoFormat': 'not configured',
  'common.refresh': 'Refresh',
  'common.cancel': 'Cancel',
  'common.confirm': 'OK',
  'common.delete': 'Delete',
  'common.rename': 'Rename',
  'common.close': 'Close',
  'common.retry': 'Retry',
  'common.error': 'Something went wrong',
  'common.loading': 'Loading…',
  'common.empty': 'Empty',
  'common.save': 'Save',
  'session.relative.justNow': 'just now',
  'session.relative.minutes': '{n} min ago',
  'session.relative.hours': '{n} hr ago',
  'session.relative.days': '{n} d ago',
  'error.renderFailed': 'IDE Code render error',
  'session.uiNoNewSession': 'This UI does not support starting a new session',
  'session.uiNoSwitchSession': 'This UI does not support switching sessions',
  'diff.unsavedFirst': 'This file has unsaved changes. Save it before viewing the diff.',
  'diff.notUtf8': 'File is not UTF-8 encoded; diff cannot be shown. Open it with an external tool.',
  'diff.tabTitle.staged': '{name} (staged)',
  'diff.tabTitle.worktree': '{name} (worktree)',
  'diff.tabTitle.ai': '{name} (AI changes)',
  'app.buildTagTitle': 'IDE Code client version (for cache troubleshooting)',
  'branch.createTrackingTitle': '{name} → {short} (create a local tracking branch)',
  'session.pickWorkspaceTitle': 'Choose a workspace (the session list below switches with it)',
  'files.moving': 'Moving {n} items…',
  'files.moved': 'Moved {n} items',
  'files.movedWithFailures': 'Moved {n} items, {f} failed',
  'files.moveFailed': 'Move failed: {name}',
  'files.tooLarge': 'File too large ({mb}MB): {name} exceeds the 40MB limit',
  'files.batchTooLarge': 'Total file size too large (about {mb}MB after base64), exceeding the single-upload limit',
  'files.writing': 'Writing {n} files…',
  'files.pasteFailed': 'Paste failed: {error}',
  'files.readFailed': 'Failed to read the file',
  'files.f2Multi': 'With multiple items selected, F2 renames only the current item: {path}',
  'git.changeTitle': '{path} (click to view the diff)',
  'ref.noWorkspace': 'No workspace is open, cannot turn files into @ references',
  'ref.workspaceSwitched': 'The workspace changed; file reference insertion was cancelled',
  'ref.readFailed': 'Failed to read the pasted files',
  'ref.matchFailed': 'Failed to match workspace files: {error}',
  'ref.insertedFiles': 'Inserted {n} file references',
  'ref.insertFailed': 'Failed to insert references: the input box is unavailable',
  'ref.notInWorkspace': '{names} are not in the current workspace; references were not inserted',
  'common.listSep': ', ',
  'emmet.unsupported': 'Emmet wrap is not supported for {language}',
  'emmet.unknownLanguage': 'this language',
  'emmet.selectFirst': 'Select the content to wrap first',
  'chat.quickExplainPrompt': 'Explain the code I provided: what it does, its key logic, and any edge cases to watch for.',
  'chat.quickBugPrompt': 'Review the code I provided for potential issues (bugs, edge cases, performance, readability) and suggest fixes.',
  'chat.quickCommentPrompt': 'Add concise, clear comments to the code I provided and return the full commented code.',
  'chat.quickRefactorPrompt': 'Suggest a refactor for the code I provided and return the full refactored code.',
  'chat.quickTestPrompt': 'Write tests for the code I provided: cover the main path, edge cases, and failure branches, and return complete runnable test code.',
  'chat.notReady': 'Not ready',
  'chat.emptyReply': '(The model returned no content)',
  'chat.stopped': '(Stopped)',
  'chat.ctrlHint': 'Enter to send · Shift+Enter for a new line',
  'chat.openFileHint': 'Open a file to attach context',
  'chat.newConversation': 'New conversation',
  'chat.clearHint': 'Clear the current conversation',
  'problems.renameEmpty': 'Name cannot be empty',
  'problems.renameInvalidChars': 'Only letters, digits and underscores are allowed, and it cannot start with a digit',
  'problems.renameReservedName': '{word} is a pseudo-variable or language keyword and cannot be used as a name',
  'ref.dropOutsideInput': 'Released outside the input box; nothing inserted',
  'ref.insertFailedReason': 'Insert failed: {reason}',
  'ref.fileInserted': 'Reference inserted: {label}',
  'ref.codeInserted': 'Code reference inserted: {label} {range}',
  'ctx.selectionTruncated': '… selection truncated: only the first {limit} / {total} characters are included\n',
  'ctx.problemsMore': '… {count} more problems not listed',
  'ctx.terminalHeading': 'Terminal selection:\n',
  'ctx.terminalTruncated': '… selection truncated: only the first {limit} / {total} characters are included\n',
  'ctx.taskOutputHeading': 'Latest task output (for troubleshooting only; does not mean the task succeeded):\n',
  'ctx.taskOutputTruncated': '… output truncated: only the last {limit} / {total} characters are included\n',
  'ctx.taskTitleCommand': 'Task: {command}',
  'ctx.taskTitleLabel': 'Task: {label} ({command})',
  'ctx.taskStateQueued': 'Status: command queued, start not yet confirmed\n',
  'ctx.taskStateRunning': 'Status: running (no exit event yet)\n',
  'ctx.taskExitCode': 'Exit code: {code}\n',
  'ctx.taskStateNoCode': 'Status: finished (platform provided no exit code)\n',
  'ref.lineSingle': 'line {a}',
  'ref.lineRange': 'lines {a}-{b}',
  'ref.reason.noSession': 'current session id not found',
  'ref.reason.noSessions': 'sessions service unavailable',
  'ref.reason.noConversation': 'conversation service unavailable',
  'ref.reason.scopeMissing': 'sessions.scope({id}) is empty',
  'ref.reason.inputMissing': 'conversation.input.for(...) is empty',
  'ref.reason.parseFailed': 'facade resolution error: {detail}',
  'ref.reason.insertReturnedFalse': 'insertReference/insertText both returned false',
  'ref.reason.insertException': 'insert error: {detail}',
  'ref.reason.noInput': 'input box unavailable',
  'ref.crossWorkspacePasted': 'Code reference is from another workspace; pasted as plain text',
  'ref.crossWorkspaceCannotOpen': 'Code reference is from another workspace; cannot open in the current workspace',
  'tasks.pythonTest': 'Run Python tests',
  'tasks.goTest': 'Run all Go packages',
  'tasks.rustTest': 'Run Rust tests',
  'chat.saveFailed': 'Failed to save local chat history: browser storage is full.',
  'chat.contentTruncated': '(content truncated)',
  'api.requestFailed': 'Request failed (HTTP {status})',
  'chat.watchdogTimeout': 'Response timed out: no AI reply for a long time. Please retry.',
  'problems.renamePlaceholder': 'New name',
  'monaco.initFailed': 'Monaco initialization failed: window.monaco is unavailable',
  'monaco.loaderMissing': 'No Monaco AMD loader available (window.require is missing)',
  'monaco.moduleFailed': 'Failed to load Monaco module: {error}',
  'monaco.loaderConflict': 'The page is occupied by another non-Monaco AMD loader; cannot load offline Monaco',
  'monaco.loaderFailed': 'Failed to load Monaco loader.js{hint}: check the static asset {src}',
  'editor.invalidEdit': 'Language server returned an invalid edit',
  'editor.invalidEditRange': 'Language server returned an invalid edit range',
  'editor.outOfRangeEdit': 'Language server returned an out-of-range edit position',
  'editor.overlappingEdit': 'Language server returned overlapping edits',
  'terminal.ctorMissing': 'xterm.js loaded, but window.Terminal is unavailable',
  'terminal.fitMissing': 'addon-fit.js loaded, but window.FitAddon.FitAddon is unavailable',
}

G.translate = function translate(key, params) {
  const raw = DICT_ZH[key] ?? key
  if (!params) return raw
  return raw.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
}
G.t = G.translate

/** 订阅 locale 变化并重新渲染，返回翻译函数。 */
G.useT = function useT() {
  const [, setRevision] = useState(0)
  useEffect(() => {
    const locale = G.ctx === null ? undefined : G.ctx.get('locale')
    if (locale === undefined || locale === null || typeof locale.subscribe !== 'function') return undefined
    return locale.subscribe(() => setRevision((value) => value + 1))
  }, [])
  return G.translate
}

/* ── IDE编程模式开关（全局：覆盖层显示 / 隐藏） ───────────────────────── */
const MODE_KEY = 'ide-code:mode:v1'
function readModePreference() {
  try {
    return localStorage.getItem(MODE_KEY) === '1'
  } catch {
    return false
  }
}
let ideModeVisible = readModePreference()
const ideModeListeners = new Set()

G.mode = {
  get() {
    return ideModeVisible
  },
  set(value) {
    const next = value === true
    if (next === ideModeVisible) return
    ideModeVisible = next
    try {
      if (window.__ideModeLogs === undefined) window.__ideModeLogs = 20
      if (window.__ideModeLogs > 0) {
        window.__ideModeLogs -= 1
        void G.api('dev.log', { message: `mode-set ${next}` }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    try {
      localStorage.setItem(MODE_KEY, next ? '1' : '0')
    } catch {
      /* 隐私模式忽略 */
    }
    for (const listener of [...ideModeListeners]) {
      try {
        listener(next)
      } catch (error) {
        console.error('[ide-code] mode listener failed', error)
      }
    }
  },
  toggle() {
    G.mode.set(!ideModeVisible)
  },
  subscribe(listener) {
    ideModeListeners.add(listener)
    return () => ideModeListeners.delete(listener)
  },
}

/** 进入IDE编程：显示覆盖层，并确保主视图是 DSH 会话（这样官方对话已挂载，可停靠进右侧）。 */
G.enterIde = function enterIde() {
  G.mode.set(true)
  const layout = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('layout')
  try {
    layout?.selectPanel?.(null)
  } catch (error) {
    console.error('[ide-code] 切换到会话主视图失败', error)
  }
}

/** 订阅模式开关的 hook。 */
G.useMode = function useMode() {
  const [visible, setVisible] = useState(G.mode.get)
  useEffect(() => G.mode.subscribe(setVisible), [])
  return visible
}

/* ── 网络 ─────────────────────────────────────────────────────────────── */
G.api = async function api(method, body, signal) {
  const response = await fetch(`/ide-code/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal,
  })
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(G.t('api.requestFailed', { status: response.status }))
  }
  if (!response.ok || payload.ok !== true) {
    const error = new Error(payload?.error?.message ?? G.t('api.requestFailed', { status: response.status }))
    error.code = payload?.error?.code
    throw error
  }
  return payload.value
}

/** SSE 流式请求：onEvent 收到服务端事件对象，返回 abort 函数。 */
G.stream = function stream(method, body, onEvent, onEnd) {
  const controller = new AbortController()
  let completed = false
  const finish = () => {
    if (completed) return
    completed = true
    if (typeof onEnd === 'function') {
      try {
        onEnd()
      } catch (error) {
        console.error('[ide-code] stream onEnd failed', error)
      }
    }
  }
  void (async () => {
    try {
      const response = await fetch(`/ide-code/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      })
      if (!response.ok || response.body === null) {
        let message = G.t('api.requestFailed', { status: response.status })
        try {
          const payload = await response.json()
          message = payload?.error?.message ?? message
        } catch {
          /* 保留默认信息 */
        }
        onEvent({ type: 'error', message })
        return
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue
            try {
              onEvent(JSON.parse(line.slice(6)))
            } catch {
              /* 忽略坏帧 */
            }
          }
        }
      }
      finish()
    } catch (error) {
      if (controller.signal.aborted) return
      onEvent({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      finish()
    }
  })()
  return () => controller.abort()
}

G.asset = (path) => `/ide-code/asset/${path}`
/** 二进制资源预览的分类：图片走 <img>，PDF 走 <iframe>，其余返回 null（仍显示「无法编辑」空状态）。 */
G.previewKindOf = function previewKindOf(path) {
  const name = String(path ?? '').toLowerCase()
  const dot = name.lastIndexOf('.')
  const ext = dot <= 0 ? '' : name.slice(dot + 1)
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp' || ext === 'avif' || ext === 'bmp' || ext === 'ico' || ext === 'svg') return 'image'
  if (ext === 'pdf') return 'pdf'
  return null
}
/** 项目内资源的站内相对 URL（含项目根与版本号，避免同一路径改了内容还命中旧缓存）。
 *  不能拼成 G.serverBase() 的绝对地址：桌面壳页在 dsh-app://，http://127.0.0.1 的直连
 *  请求不带桌面私有 cookie 会 401；相对地址才走主进程的 dsh-app 协议转发。 */
G.projectAssetUrl = function projectAssetUrl(root, path, revision) {
  const params = new URLSearchParams({ root: String(root ?? '') })
  if (typeof revision === 'string' && revision !== '') params.set('v', revision.slice(0, 8))
  return `${G.asset('project')}/${String(path ?? '').split('/').map(encodeURIComponent).join('/')}?${params.toString()}`
}
/** 解析真实 Host 的 HTTP 基址：桌面壳页面在 dsh-app://，需用 __DSH_TRANSPORT__.streamBaseUrl。 */
G.serverBase = function serverBase() {
  try {
    const transport = globalThis.__DSH_TRANSPORT__
    if (transport !== null && transport !== undefined && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl !== '') {
      return transport.streamBaseUrl
    }
  } catch {
    /* ignore */
  }
  return typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : location.href
}

/** 终端 WS 地址（桌面壳下用真实 Host 基址解析，浏览器下与 document.baseURI 一致）。 */
G.wsUrl = function wsUrl(query, path) {
  const target = typeof path === 'string' && path !== '' ? path : '/ide-code/ws'
  let url
  try {
    const base = G.serverBase()
    url = target.startsWith('/') ? new URL(target, base) : new URL(target.slice(0), base)
  } catch {
    url = new URL(`${location.origin}${target}`)
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = query
  return url.href
}

/* ── 主题 ─────────────────────────────────────────────────────────────── */
G.theme = function theme() {
  return document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
}

G.useTheme = function useTheme() {
  const [value, setValue] = useState(G.theme)
  useEffect(() => {
    const observer = new MutationObserver(() => setValue(G.theme()))
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])
  return value
}

/* ── 不透明配色（皮肤可能把主题 token 改成半透明/透明，IDE 需要实底） ─────── */

/** 解析 CSS 颜色为 [r,g,b,a]；无法解析返回 null。 */
G.parseCssColor = function parseCssColor(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (text === '') return null
  if (text === 'transparent') return [0, 0, 0, 0]
  const hex = /^#([0-9a-f]{3,8})$/.exec(text)
  if (hex !== null) {
    const raw = hex[1]
    if (raw.length === 3) return [Number.parseInt(raw[0] + raw[0], 16), Number.parseInt(raw[1] + raw[1], 16), Number.parseInt(raw[2] + raw[2], 16), 1]
    if (raw.length === 6) return [Number.parseInt(raw.slice(0, 2), 16), Number.parseInt(raw.slice(2, 4), 16), Number.parseInt(raw.slice(4, 6), 16), 1]
    if (raw.length === 8) return [Number.parseInt(raw.slice(0, 2), 16), Number.parseInt(raw.slice(2, 4), 16), Number.parseInt(raw.slice(4, 6), 16), Number.parseInt(raw.slice(6, 8), 16) / 255]
    return null
  }
  const channel = (raw) => (raw.endsWith('%') ? Math.round((Number.parseFloat(raw) / 100) * 255) : Math.round(Number.parseFloat(raw)))
  const rgb = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(text)
  if (rgb !== null) {
    const alphaRaw = rgb[4]
    const alpha = alphaRaw === undefined ? 1 : alphaRaw.endsWith('%') ? Number.parseFloat(alphaRaw) / 100 : Number.parseFloat(alphaRaw)
    return [channel(rgb[1]), channel(rgb[2]), channel(rgb[3]), Math.max(0, Math.min(1, alpha))]
  }
  const srgb = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(text)
  if (srgb !== null) {
    return [Math.round(Number.parseFloat(srgb[1]) * 255), Math.round(Number.parseFloat(srgb[2]) * 255), Math.round(Number.parseFloat(srgb[3]) * 255), srgb[4] === undefined ? 1 : Number.parseFloat(srgb[4])]
  }
  return null
}

/** 相对亮度（0–1，用于判断背景深浅）。 */
G.luminance = function luminance(color) {
  const c = color ?? [0, 0, 0]
  const channel = (value) => {
    const v = Math.max(0, Math.min(255, value)) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2])
}

/** 把半透明前景色合成到不透明背景色上，返回 [r,g,b,a=1]。 */
G.compositeColor = function compositeColor(foreground, background) {
  const fg = foreground ?? [0, 0, 0, 0]
  const bg = background ?? [0, 0, 0, 1]
  const alpha = fg[3] ?? 1
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
    1,
  ]
}

/**
 * 计算 IDE 用的不透明配色：
 * 皮肤（例如 liang-intensity-skin）会把 --dsw-alias-bg-* 改成半透明/透明以透出壁纸，
 * 这里把主题 token 依次合成到不透明页面底色上，得到 bg/layer/layer2/overlay/sidebar 实色。
 * @param {HTMLElement|null} container 用于探测计算样式的挂载点（须在文档内）
 * @returns {{bg:string, layer:string, layer2:string, overlay:string, sidebar:string}}
 */
G.resolveSolidPalette = function resolveSolidPalette(container) {
  const dark = G.theme() === 'dark'
  const fallbackPage = dark ? [26, 27, 31, 1] : [250, 250, 252, 1]
  const fallbackSurface = dark ? [45, 46, 51, 1] : [255, 255, 255, 1]
  const toRgb = (color) => `rgb(${color[0]}, ${color[1]}, ${color[2]})`
  const usable = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && container !== null && container !== undefined
  if (!usable) {
    const bg = fallbackPage
    const layer = G.compositeColor(fallbackSurface, bg)
    const layer2 = G.compositeColor(fallbackSurface, layer)
    return { bg: toRgb(bg), layer: toRgb(layer), layer2: toRgb(layer2), overlay: toRgb(layer2), sidebar: toRgb(layer), text: toRgb(dark ? [236, 238, 241, 1] : [24, 26, 30, 1]), textDim: toRgb(dark ? [166, 170, 176, 1] : [92, 98, 106, 1]), accent: toRgb(dark ? [65, 118, 230, 1] : [181, 43, 36, 1]), isDark: dark }
  }
  let page = fallbackPage
  const probe = document.createElement('div')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;pointer-events:none;opacity:0'
  let palette = null
  try {
    container.appendChild(probe)
    const read = (token) => {
      probe.style.backgroundColor = ''
      probe.style.backgroundColor = `var(${token})`
      return window.getComputedStyle(probe).backgroundColor
    }
    const bodyColor = G.parseCssColor(window.getComputedStyle(document.body).backgroundColor)
    if (bodyColor !== null && bodyColor[3] >= 0.999) page = bodyColor
    const token = (name, fallback) => {
      const parsed = G.parseCssColor(read(name))
      return parsed === null ? fallback : parsed
    }
    const bg = G.compositeColor(token('--dsw-alias-bg-base', page), page)
    const layer = G.compositeColor(token('--dsw-alias-bg-layer-1', fallbackSurface), bg)
    const layer2 = G.compositeColor(token('--dsw-alias-bg-layer-2', fallbackSurface), layer)
    const overlayShade = dark ? [255, 255, 255, 0.08] : [0, 0, 0, 0.05]
    const overlay = G.compositeColor(overlayShade, layer2)
    const sidebar = G.compositeColor(token('--dsw-specific-sidebar-fill', [0, 0, 0, 0]), bg)
    const text = G.compositeColor(token('--dsw-alias-label-primary', dark ? [236, 238, 241, 1] : [24, 26, 30, 1]), layer2)
    const textDim = G.compositeColor(token('--dsw-alias-label-secondary', dark ? [166, 170, 176, 1] : [92, 98, 106, 1]), layer2)
    const accentToken = token('--dsw-alias-state-business-primary', token('--dsw-alias-brand-primary', dark ? [65, 118, 230, 1] : [181, 43, 36, 1]))
    const accent = G.compositeColor(accentToken, bg)
    const isDark = G.luminance(bg) < 0.5
    palette = { bg: toRgb(bg), layer: toRgb(layer), layer2: toRgb(layer2), overlay: toRgb(overlay), sidebar: toRgb(sidebar), text: toRgb(text), textDim: toRgb(textDim), accent: toRgb(accent), isDark }
  } catch {
    palette = null
  } finally {
    try {
      probe.remove()
    } catch {
      /* ignore */
    }
  }
  if (palette !== null) return palette
  const bg = fallbackPage
  const layer = G.compositeColor(fallbackSurface, bg)
  const layer2 = G.compositeColor(fallbackSurface, layer)
  return { bg: toRgb(bg), layer: toRgb(layer), layer2: toRgb(layer2), overlay: toRgb(layer2), sidebar: toRgb(layer), text: toRgb(dark ? [236, 238, 241, 1] : [24, 26, 30, 1]), textDim: toRgb(dark ? [166, 170, 176, 1] : [92, 98, 106, 1]), accent: toRgb(dark ? [65, 118, 230, 1] : [181, 43, 36, 1]), isDark: dark }
}

/** IDE 根错误边界：渲染异常时显示可读错误并允许退回经典模式（同时写入诊断日志）。 */
const IDE_COMPONENT_BASE = typeof React !== 'undefined' && React !== null && typeof React.Component === 'function' ? React.Component : class {}
G.IdeErrorBoundary = class IdeErrorBoundary extends IDE_COMPONENT_BASE {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    try {
      const detail = `${String(error && error.stack ? error.stack : error).slice(0, 1500)} | componentStack=${String(info && info.componentStack ? info.componentStack : '').slice(0, 600)}`
      void G.api('dev.log', { message: `ide-app-error ${detail}` }).catch(() => {})
    } catch {
      /* ignore */
    }
  }

  render() {
    const error = this.state.error
    if (error === null || error === undefined) return this.props.children
    return React.createElement(
      'div',
      { className: 'ide-error-fallback' },
      React.createElement('div', { className: 'ide-error-fallback-title' }, G.t('error.renderFailed')),
      React.createElement('pre', { className: 'ide-error-fallback-detail' }, String(error && error.message ? error.message : error).slice(0, 1200)),
      React.createElement('div', { className: 'ide-error-fallback-actions' },
        React.createElement(G.Button, { onClick: () => { try { G.mode.set(false) } catch { /* ignore */ } } }, G.t('app.exit')),
        React.createElement(G.Button, { onClick: () => { this.setState({ error: null }) } }, G.t('common.retry')),
      ),
    )
  }
}

/* ── 调色板 store（供 Monaco 等需要实时配色的组件订阅） ───────────────── */
const idePaletteListeners = new Set()
G.paletteStore = {
  value: null,
  set(next) {
    if (this.value === next) return
    try {
      if (this.value !== null && JSON.stringify(this.value) === JSON.stringify(next)) return
    } catch {
      /* 比较失败则照常发布 */
    }
    this.value = next
    try {
      if (window.__ideStoreLogs === undefined) window.__ideStoreLogs = 20
      if (window.__ideStoreLogs > 0) {
        window.__ideStoreLogs -= 1
        void G.api('dev.log', { message: `palette-store set listeners=${idePaletteListeners.size} isDark=${next !== null && next !== undefined && next.isDark === true} bg=${next !== null && next !== undefined ? String(next.bg) : '?'}` }).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    for (const listener of [...idePaletteListeners]) {
      try {
        listener(next)
      } catch (error) {
        console.error('[ide-code] palette listener failed', error)
      }
    }
  },
  subscribe(listener) {
    idePaletteListeners.add(listener)
    // 迟到的订阅者（组件挂载顺序晚于首次发布）立即拿到当前配色，否则会一直停留在 null
    if (this.value !== null && this.value !== undefined) {
      try {
        listener(this.value)
      } catch (error) {
        console.error('[ide-code] palette subscriber failed', error)
      }
    }
    return () => idePaletteListeners.delete(listener)
  },
}

/** 按扩展名推断 Monaco language（Git Graph 打开提交内文件时用，覆盖常用类型）。 */
G.languageOfPath = function languageOfPath(path) {
  const name = String(path ?? '').split(/[\\/]/).pop() ?? ''
  const lower = name.toLowerCase()
  if (/^(?:dockerfile|containerfile)(?:$|[._-])/.test(lower)) return 'dockerfile'
  if (lower === 'makefile') return 'makefile'
  if (lower.endsWith('.blade.php')) return 'blade'
  if (lower.endsWith('.html.liquid')) return 'liquid'
  if (lower.endsWith('.j2.html')) return 'jinja'
  if (/^\.?gitignore$/i.test(lower) || /^\.env(?:\.|$)/i.test(lower)) return 'plaintext'
  /* 以点开头的 JSON/INI/R 配置文件名（Monaco/json 默认支持这些） */
  if (/^\.(?:babelrc|eslintrc|jshintrc|jscsrc|bowerrc)$/i.test(lower)) return 'json'
  if (/^\.gitconfig$/i.test(lower)) return 'ini'
  if (/^\.rprofile$/i.test(lower)) return 'r'
  const dot = lower.lastIndexOf('.')
  if (dot <= 0) return 'plaintext'
  /* 复用 shared/languages.js 的单一来源（构建时内联进客户端），不再每次调用重建 233 键映射 */
  return IDE_EXTENSION_LANGUAGE[lower.slice(dot + 1)] ?? 'plaintext'
}

/* ── 编辑器问题标记（语法错误/警告），供资源管理器 / 标签页 / 状态栏显示 ── */
const ideProblemListeners = new Set()
G.problemsStore = {
  value: {},
  set(next) {
    const value = next !== null && typeof next === 'object' ? next : {}
    try {
      if (JSON.stringify(this.value) === JSON.stringify(value)) return
    } catch {
      /* 比较失败照常发布 */
    }
    this.value = value
    for (const listener of [...ideProblemListeners]) {
      try {
        listener(value)
      } catch (error) {
        console.error('[ide-code] problems listener failed', error)
      }
    }
  },
  subscribe(listener) {
    ideProblemListeners.add(listener)
    if (this.value !== null && this.value !== undefined) {
      try {
        listener(this.value)
      } catch (error) {
        console.error('[ide-code] problems subscriber failed', error)
      }
    }
    return () => ideProblemListeners.delete(listener)
  },
}

/** 订阅当前编辑器的问题集合：{ [相对路径]: { errors, warnings } }。 */
G.useProblems = function useProblems() {
  const [problems, setProblems] = useState(() => G.problemsStore.value)
  useEffect(() => G.problemsStore.subscribe(setProblems), [])
  return problems
}

/* ── 保存流水线（本地热补丁，见 docs/KNOWN-PITFALLS.md 0.24） ──────────────
   显式 ⌘S 时依次「整理 → 自检」，任一 error 就短路写盘（不落盘、跳到第一处）。
   自动保存（700ms）与 AI/外部刷新**永不**经过这里：否则 AI 写进来的半成品会被
   整篇重排甚至被拦下，两边互相打架。
   三段各自独立开关，默认「整理开 / 自检开 / 快修关（尚未实现）」。 */
const IDE_PIPELINE_KEY = 'ide-code:save-pipeline:v1'
const IDE_PIPELINE_PREVIEW_KEY = 'ide-code:save-pipeline:previewed:v1'
const IDE_EDITOR_PREFS_KEY = 'ide-code:editor-prefs:v1'

/**
 * 编辑器显示偏好：字号 / 自动换行 / Tab 宽度。
 * tabSize 为 null 表示「自动」——沿用原来的行为（按语言默认 + 文件内容探测）；
 * 显式给了 2/4/8 才强制，探测随之关掉。
 */
G.editorPrefs = {
  normalize(raw) {
    const sizeRaw = raw?.fontSize
    const size = sizeRaw === undefined || sizeRaw === null || sizeRaw === '' ? NaN : Number(sizeRaw)
    const tabRaw = raw?.tabSize
    return {
      fontSize: Number.isFinite(size) ? Math.min(24, Math.max(10, Math.round(size))) : 13,
      wordWrap: raw?.wordWrap === true,
      tabSize: tabRaw === 2 || tabRaw === 4 || tabRaw === 8 ? tabRaw : null,
    }
  },
  read() {
    try {
      const raw = localStorage.getItem(IDE_EDITOR_PREFS_KEY)
      return G.editorPrefs.normalize(raw === null || raw === '' ? null : JSON.parse(raw))
    } catch {
      return G.editorPrefs.normalize(null)
    }
  },
  write(next) {
    const prefs = G.editorPrefs.normalize(next)
    try {
      localStorage.setItem(IDE_EDITOR_PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* 隐私模式忽略 */
    }
    return prefs
  },
  /** 换算成 Monaco updateOptions 片段：字号变了要同步 lineHeight，否则行距不跟。 */
  toOptions(prefs) {
    const p = G.editorPrefs.normalize(prefs)
    const options = {
      fontSize: p.fontSize,
      lineHeight: Math.round(p.fontSize * 1.55),
      wordWrap: p.wordWrap === true ? 'on' : 'off',
    }
    if (p.tabSize !== null) {
      options.tabSize = p.tabSize
      options.insertSpaces = true
      options.detectIndentation = false
    }
    return options
  },
}
const IDE_PIPELINE_PREVIEW_LIMITS_KEY = 'ide-code:save-pipeline:limits:v1'
/* 整理会改动这么多行以上的文件，第一次先让用户看一眼再落盘：
   老项目没按 Prettier 排过，首次保存能把整篇重排成上千行 diff，淹掉真实改动。
   实测 161 个真实 PHP 文件：只按「改动 ≥40 行」判定会命中 111 个（69%），等于每次保存都弹窗；
   改成「改动 ≥200 行且 ≥全文 30%」后是 32 个（20%），首次重排照样弹，日常小改不再打扰。 */
const IDE_PIPELINE_PREVIEW_LINES = 200
const IDE_PIPELINE_PREVIEW_RATIO = 0.3
/* 自检不拦的文件：IDE 元数据文件（本来就不是可执行代码，实测 48 条全是
   `Undefined function 'PHPSTORM_META\override'` 这类噪声）、依赖目录、测试夹具。
   拦截的目的是「别把坏代码写进磁盘」，这些文件写进去也不会伤到运行中的站点。 */
const IDE_PIPELINE_SKIP_PATTERNS = [
  /\.phpstorm\.meta\.php$/i,
  /* IDE 元数据与桩文件：不是可执行代码，静态分析必然报「未定义函数/类型」，
     拦进来只会逼用户关掉整个自检。 */
  /\.meta\.php$/i,
  /_ide_helper\w*\.php$/i,
  /\.stub\.php$/i,
  /^vendor\//,
  /^node_modules\//,
  /^test\//,
  /^tests\//,
  /\/vendor\//,
  /\/node_modules\//,
  /\/test\//,
  /\/tests\//,
]
/* 保存流水线与编辑器共用 shared/languages.js 的能力矩阵（构建时已内联到同一作用域）。 */
const IDE_PIPELINE_FORMAT_LANGUAGES = IDE_FORMAT_LANGUAGE_SET
const IDE_PIPELINE_LINT_LANGUAGES = IDE_LINT_LANGUAGE_SET
const IDE_PIPELINE_EMBEDDED_LANGUAGES = IDE_EMBEDDED_LANGUAGE_SET
const IDE_PIPELINE_LSP_LANGUAGES = IDE_LSP_LANGUAGE_SET

/** 行级粗比对：行数差 + 同行内容不同。不是 LCS，只用于「改动量够不够大」的判定。 */
function ideChangedLineCount(before, after) {
  if (before === after) return 0
  const a = before.split('\n')
  const b = after.split('\n')
  let changed = Math.abs(a.length - b.length)
  const common = Math.min(a.length, b.length)
  for (let index = 0; index < common; index += 1) {
    if (a[index] !== b[index]) changed += 1
  }
  return changed
}

let ideDockerHintPromise = null

/** 相对路径是否在「自检不拦」名单里。 */
function idePipelineSkips(path) {
  return IDE_PIPELINE_SKIP_PATTERNS.some((pattern) => pattern.test(path))
}

/**
 * 错误指纹：**只用 message，不带行号**。
 *
 * 带行号看起来更精确，实测在真实项目里根本行不通：整理会把整篇重排，一条本来就有的
 * `Undefined property '$params'.` 从第 120 行挪到 137 行，行号一变就被判成「本次引入」。
 * 全项目 162 个文件里仍会拦掉 8 个，全是这种行号漂移造成的假阳性。
 *
 * 同一条消息出现多次（`resource/Channels/index.php` 有 15 条 `':' expected.`）按**条数**比：
 * 原文有几条就放行几条，多出来的才算新引入 —— 既不怕行号漂移，也不会因为「这个文件以前
 * 就有一条同类错误」而漏掉真正新增的那些。
 */
function ideErrorKey(error) {
  return String(error.message)
}

/* intelephense 在内嵌 JS/CSS 里的解析噪声：php -l 已经确认语法没问题时这类消息不可信。 */
/* `expected\b` 而不是 `expected[.,]`：intelephense 的纯语法错常常就收在消息末尾（`` `{ expected` ``、
   `':' expected` 不带句点），只认标点会漏掉一半。`Unexpected` / `unexpected token` 单独列，是因为
   case-insensitive 的 `expected\b` 匹配不到 `unexpected`（前面没有词边界）。 */
const IDE_PIPELINE_SYNTAX_NOISE = /expected\b|Unexpected|unexpected token|Parse error|syntax error|Declaration or statement|Unterminated/i

/** 用「计数差集」算出真正新增的错误：baseline 里出现过 N 次的消息，前 N 条都放行。 */
function ideFreshErrors(current, baseline) {
  const budget = new Map()
  for (const item of baseline) {
    const key = ideErrorKey(item)
    budget.set(key, (budget.get(key) ?? 0) + 1)
  }
  const fresh = []
  for (const item of current) {
    const key = ideErrorKey(item)
    const left = budget.get(key) ?? 0
    if (left > 0) budget.set(key, left - 1)
    else fresh.push(item)
  }
  return fresh
}

/**
 * 基线诊断缓存：`磁盘原文 → 整套自检结果`。
 *
 * 每次保存都要对磁盘原文跑一遍基线（用来算「本次引入」），而磁盘原文在连续保存之间
 * 通常**一个字都没变** —— 实测连按三次 ⌘S，`lsp.diagnostics` 对基线各花 1100/1093/1098ms，
 * 三次都在重复分析同一份文本（intelephense 只保留每个文档「最后一次」推送，
 * 正文与基线交替调用会互相顶掉，所以命中不了它自己的缓存）。
 * 客户端自己记住就够，键里带上路径、语言与 Docker 可用性，避免跨项目串味。
 */
const IDE_BASELINE_CACHE_LIMIT = 40
const ideBaselineCache = new Map()

/* 缓存键里塞整份原文会让每条约 PDF 大小；用长度 + 前 64 字符 + 后 32 字符做指纹，
   真撞了也只是把基线算成「上次那份文件的结果」，命中率与正确性都够用。 */
function createHashHint(text) {
  if (typeof text !== 'string') return '0'
  return `${text.length}:${text.slice(0, 64)}:${text.slice(-32)}`
}

function ideBaselineKey(root, path, language, text, lintOn, dockerOn) {
  return `${root}\u0000${path}\u0000${language}\u0000${lintOn === true ? 1 : 0}${dockerOn === true ? 1 : 0}\u0000${createHashHint(text)}`
}

function ideBaselineGet(key) {
  return ideBaselineCache.get(key)
}

function ideBaselineSet(key, errors) {
  if (ideBaselineCache.size >= IDE_BASELINE_CACHE_LIMIT) {
    /* 淘汰最旧一条而不是全清：全清会让「刚好都写满」的瞬间掉到零命中 */
    const oldest = ideBaselineCache.keys().next()
    if (oldest.done !== true) ideBaselineCache.delete(oldest.value)
  }
  ideBaselineCache.set(key, errors)
}

G.savePipeline = {
  read() {
    try {
      const raw = localStorage.getItem(IDE_PIPELINE_KEY)
      if (raw === null || raw === '') return { format: true, lint: true, auto: false }
      const parsed = JSON.parse(raw)
      return {
        format: parsed?.format !== false,
        lint: parsed?.lint !== false,
        auto: parsed?.auto === true,
      }
    } catch {
      return { format: true, lint: true, auto: false }
    }
  },
  write(next) {
    try {
      localStorage.setItem(IDE_PIPELINE_KEY, JSON.stringify({ format: next?.format !== false, lint: next?.lint !== false, auto: next?.auto === true }))
      /* 自检开关变了，缓存里的基线结果就不再代表当前口径 */
      ideBaselineCache.clear()
    } catch {
      /* 隐私模式忽略 */
    }
  },
  autoEnabled() {
    return this.read().auto === true
  },
  formatEnabled() {
    return this.read().format === true
  },
  lintEnabled() {
    return this.read().lint === true
  },
  enabled() {
    const prefs = this.read()
    return prefs.format === true || prefs.lint === true
  },
  previewKey(root, path) {
    return path === undefined ? String(root ?? '') : `${String(root ?? '')}\u0000${String(path ?? '')}`
  },
  /** 本会话是否已为「整理将产生大改动」的文件展示过预览（按工作区根 + 相对路径隔离）。 */
  previewed(root, path) {
    try {
      const legacy = path === undefined
      const target = legacy ? String(root ?? '') : String(path ?? '')
      const legacyRoot = legacy && typeof G.projectRoot === 'string' && G.projectRoot !== '' ? G.projectRoot : undefined
      const key = legacyRoot === undefined ? this.previewKey(root, path) : this.previewKey(legacyRoot, target)
      const raw = localStorage.getItem(IDE_PIPELINE_PREVIEW_KEY)
      if (raw === null || raw === '') return false
      const list = JSON.parse(raw)
      return Array.isArray(list) && (list.includes(key) || list.includes(target))
    } catch {
      return false
    }
  },
  markPreviewed(root, path) {
    try {
      const legacy = path === undefined
      const target = legacy ? String(root ?? '') : String(path ?? '')
      const legacyRoot = legacy && typeof G.projectRoot === 'string' && G.projectRoot !== '' ? G.projectRoot : undefined
      const key = legacyRoot === undefined ? this.previewKey(root, path) : this.previewKey(legacyRoot, target)
      const raw = localStorage.getItem(IDE_PIPELINE_PREVIEW_KEY)
      const list = raw === null || raw === '' ? [] : JSON.parse(raw)
      const next = Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item !== key && item !== target) : []
      next.push(key)
      /* 只留最近 300 个，避免 localStorage 无限增长 */
      localStorage.setItem(IDE_PIPELINE_PREVIEW_KEY, JSON.stringify(next.slice(-300)))
    } catch {
      /* ignore */
    }
  },
  /** PHP 语法检查靠 Docker 里的 `php -l`；镜像缺失时 Host 会静默返回空诊断，
     保存拦截就形同虚设。这里每会话最多探测一次 `lsp.status` 并在缺镜像时提示。 */
  async dockerHint() {
    if (ideDockerHintPromise === null) {
      ideDockerHintPromise = (async () => {
        try {
          const status = await G.api('lsp.status', {})
          const image = typeof status?.docker?.image === 'string' ? status.docker.image : ''
          if (status?.docker?.available === false) return image === '' ? 'php:8.1-cli' : image
          return null
        } catch {
          return null
        }
      })()
    }
    return ideDockerHintPromise
  },
  /**
   * 显式保存前的「整理 + 自检」。
   * 返回 { content, original, errors: [{line,column,message}], changedLines, preview }。
   * preview 非 null 表示改动过大且这个文件还没预览过，调用方应先弹预览、不要落盘。
   * 格式化本身失败（缺 parser 等）只跳过整理，不拦写盘；只有诊断 error 才拦。
   *
   * 拦截口径是「**本次引入**的 error」，不是「这个文件有任何 error」：
   * 实测真实项目 162 个 PHP 文件，按「有 severity=1 就拦」会拦掉 24 个（14.8%），
   * 其中绝大多数是文件本来就有的 —— `.phpstorm.meta.php` 的 `PHPSTORM_META\override()`
   * 未定义（48 条）、模板里由 `include` 注入的变量（`P1008 Undefined variable`）、
   * Swoft 的注解与魔术属性。拦这些等于逼用户关掉整个功能。
   * 所以对磁盘原文也跑一遍同一套诊断，两边都有的错误不拦。
   */
  async prepare(input) {
    const root = typeof input?.root === 'string' ? input.root : ''
    const path = typeof input?.path === 'string' ? input.path : ''
    const language = typeof input?.language === 'string' ? input.language : ''
    const original = typeof input?.content === 'string' ? input.content : ''
    /* 基线 = **磁盘上的原文**，不是编辑器缓冲。
       缓冲里已经包含用户刚敲的改动，拿它当基线等于拿自己跟自己比：
       手打一个语法错、整理又失败回落原文时，`content` 与 `original` 完全相同，
       差集把「本次引入」的错全当成既有错误放行 —— 流水线在该拦的时候反而不拦。
       调用方传 `tab.savedContent`（上次落盘内容）；取不到时退回缓冲（至少不比以前差）。 */
    const baseline = typeof input?.baseline === 'string' ? input.baseline : original
    if (root === '' || path === '') return null
    let content = original
    if (this.formatEnabled() && IDE_PIPELINE_FORMAT_LANGUAGES.has(language)) {
      try {
        const result = await G.api('format.document', { root, path, content: original })
        if (typeof result?.content === 'string' && result.content !== '') content = result.content
      } catch (error) {
        /* 该扩展名没有 parser / 语法错误：本次不整理，但不影响保存 */
        try {
          void G.api('dev.log', { message: `pipeline-format-skip path=${path} reason=${String(error?.message ?? error)}` }).catch(() => {})
        } catch {
          /* ignore */
        }
      }
    }
    /* 跑一遍三路自检，返回 [{line,column,message}]（只收 severity === 1）。 */
    /* 语义通道没给出可信结论（超时 / 索引中 / 缺服务）时置位：空列表不能当「干净」上报。 */
    let unchecked = false
    const collect = async (text) => {
      const found = []
      /* 每次 collect 自己记录通道是否不可信；只有「当前内容」那次结果影响保存提示，
         拿磁盘基线做对比那次失败不能把当前内容的结论改成未检查。 */
      let channelUnchecked = false
      const severityErrors = (list, source) => {
        if (!Array.isArray(list)) return
        for (const item of list) {
          if (item === null || typeof item !== 'object') continue
          if (Number(item.severity) !== 1) continue
          found.push({
            line: Number(item.line) || 1,
            column: Number(item.column) || 1,
            message: String(item.message ?? ''),
            code: String(item.code ?? ''),
            source,
          })
        }
      }
      /* php -l 是否跑成功、跑成功时有没有错：用来判断 intelephense 的纯语法错可不可信 */
      let phpLintOk = false
      let phpLintErrors = 0
      if (language === 'php' || language === 'javascript' || language === 'typescript') {
        try {
          const result = await G.api('lint.javascript', { root, path, language, content: text })
          if (language === 'php') {
            /* Docker 不可用时 `lint.javascript` 会静默返回空诊断，看起来和「php -l 通过」一模一样。
               必须问一次 docker 状态，否则会把 intelephense 报的真语法错当噪声放行。 */
            const missing = await this.dockerHint()
            phpLintOk = missing === null
            phpLintErrors = Array.isArray(result?.diagnostics) ? result.diagnostics.filter((item) => Number(item?.severity) === 1).length : 0
          }
          severityErrors(result?.diagnostics, 'php-lint')
        } catch {
          /* 诊断通道不可用不拦保存 */
        }
      }
      if (IDE_PIPELINE_LSP_LANGUAGES.has(language)) {
        try {
          const result = await G.api('lsp.diagnostics', { root, path, language, content: text })
          if (result?.checked === false) channelUnchecked = true
          const list = Array.isArray(result?.diagnostics) ? result.diagnostics : []
          /* php -l 通过时，intelephense 的「纯语法错」一律不可信：它解析整篇时会把
             `<script>` 里的 JS 一起读，遇到 `{list:"<?php … ?>"}` 这种对象字面量就报
             `':' expected.`（实测格式化把 PHP 调用拆成多行后必现，php -l 却是干净的）。
             语义错（Undefined variable/property、未知类型）照收，那些是真信号。 */
          const usable = language === 'php' && phpLintOk === true && phpLintErrors === 0
            ? list.filter((item) => IDE_PIPELINE_SYNTAX_NOISE.test(String(item?.message ?? '')) !== true)
            : list
          severityErrors(usable, 'lsp')
        } catch {
          /* 通道不可用（缺服务 / 索引中 503）：没有结论，标未检查 */
          channelUnchecked = true
        }
      }
      if (IDE_PIPELINE_EMBEDDED_LANGUAGES.has(language)) {
        try {
          const result = await G.api('embedded.diagnostics', { root, path, language, content: text })
          severityErrors(result?.diagnostics, 'embedded')
        } catch {
          /* ignore */
        }
      }
      return { found, unchecked: channelUnchecked }
    }
    let errors = []
    let existing = 0
    /* skipLint 只给「用户点了仍然保存」用：这一次不要因为自检再拦一遍 */
    if (input?.skipLint !== true && this.lintEnabled() && IDE_PIPELINE_LINT_LANGUAGES.has(language) && idePipelineSkips(path) !== true) {
      const currentResult = await collect(content)
      const current = currentResult.found
      unchecked = currentResult.unchecked
      if (current.length > 0) {
        /* 只有真的查出东西才多跑一遍基线：干净文件不该为了对比白付一次 intelephense */
        const dockerOn = (await this.dockerHint()) === null
        const cacheKey = ideBaselineKey(root, path, language, baseline, true, dockerOn)
        let baselineErrors = ideBaselineGet(cacheKey)
        if (baselineErrors === undefined) {
          baselineErrors = (await collect(baseline)).found
          ideBaselineSet(cacheKey, baselineErrors)
        }
        errors = ideFreshErrors(current, baselineErrors)
        existing = current.length - errors.length
      }
    }
    /* 改动量按「磁盘 → 将写入」算：预览要提示的是这次落盘会让文件变多少，
       不是「整理把用户刚敲的几行重排了多少」。 */
    const changedLines = ideChangedLineCount(baseline, content)
    const total = baseline.split('\n').length
    /* 界面写明「行数填 0 表示永不预览」；0 不能再当作「任意改动都预览」。 */
    const preview = this.previewLines() > 0
      && changedLines >= this.previewLines()
      && changedLines >= Math.ceil(total * this.previewRatio())
      && this.previewed(root, path) !== true
      ? { changedLines, total }
      : null
    return { content, original, errors, existing, changedLines, preview, unchecked }
  },
  /** 预览阈值：行数绝对量与占全文比例，都可在 localStorage 里覆盖（0 表示关掉预览）。 */
  previewLines() {
    return this.previewPrefs().lines
  },
  previewRatio() {
    return this.previewPrefs().ratio
  },
  previewPrefs() {
    try {
      const raw = localStorage.getItem(IDE_PIPELINE_PREVIEW_LIMITS_KEY)
      if (raw === null || raw === '') return { lines: IDE_PIPELINE_PREVIEW_LINES, ratio: IDE_PIPELINE_PREVIEW_RATIO }
      const parsed = JSON.parse(raw)
      const lines = Number(parsed?.lines)
      const ratio = Number(parsed?.ratio)
      return {
        lines: Number.isFinite(lines) && lines >= 0 ? lines : IDE_PIPELINE_PREVIEW_LINES,
        ratio: Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : IDE_PIPELINE_PREVIEW_RATIO,
      }
    } catch {
      return { lines: IDE_PIPELINE_PREVIEW_LINES, ratio: IDE_PIPELINE_PREVIEW_RATIO }
    }
  },
  writePreviewPrefs(next) {
    try {
      const lines = Number(next?.lines)
      const ratio = Number(next?.ratio)
      const value = {
        lines: Number.isFinite(lines) && lines >= 0 ? lines : IDE_PIPELINE_PREVIEW_LINES,
        ratio: Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : IDE_PIPELINE_PREVIEW_RATIO,
      }
      localStorage.setItem(IDE_PIPELINE_PREVIEW_LIMITS_KEY, JSON.stringify(value))
      return value
    } catch {
      return { lines: IDE_PIPELINE_PREVIEW_LINES, ratio: IDE_PIPELINE_PREVIEW_RATIO }
    }
  },
}
/* 测试入口：只暴露纯函数与常量，不暴露网络调用。 */
G.savePipeline.internals = Object.freeze({
  changedLineCount: ideChangedLineCount,
  errorKey: ideErrorKey,
  freshErrors: ideFreshErrors,
  syntaxNoise: IDE_PIPELINE_SYNTAX_NOISE,
  baselineCache: ideBaselineCache,
  baselineLimit: IDE_BASELINE_CACHE_LIMIT,
  resetBaselineCache: () => ideBaselineCache.clear(),
  baselineKey: ideBaselineKey,
  skips: idePipelineSkips,
  previewLines: IDE_PIPELINE_PREVIEW_LINES,
  previewRatio: IDE_PIPELINE_PREVIEW_RATIO,
  skipPatterns: IDE_PIPELINE_SKIP_PATTERNS,
  formatLanguages: IDE_PIPELINE_FORMAT_LANGUAGES,
  lintLanguages: IDE_PIPELINE_LINT_LANGUAGES,
  embeddedLanguages: IDE_PIPELINE_EMBEDDED_LANGUAGES,
})

/** 按语言给默认缩进（detectIndentation 会优先跟随文件内容）。 */
G.indentForLanguage = function indentForLanguage(language) {
  const id = typeof language === 'string' ? language.toLowerCase() : ''
  if (id === 'makefile') return { tabSize: 4, insertSpaces: false }
  if (id === 'go' || id === 'rust' || id === 'c' || id === 'cpp' || id === 'csharp' || id === 'java' || id === 'kotlin' || id === 'swift' || id === 'scala' || id === 'php' || id === 'python') {
    return { tabSize: 4, insertSpaces: true }
  }
  if (id === 'ruby' || id === 'lua' || id === 'shell') return { tabSize: 2, insertSpaces: true }
  return { tabSize: 2, insertSpaces: true }
}

/** 订阅当前实色调色板（随滑动变祖档位 / 明暗切换实时更新）。 */
G.usePalette = function usePalette() {
  const [palette, setPalette] = useState(() => G.paletteStore.value)
  useEffect(() => G.paletteStore.subscribe(setPalette), [])
  return palette
}

/** 纯函数暴露（测试/控制台排查）。 */
G.__palette = { parseCssColor: G.parseCssColor, compositeColor: G.compositeColor, resolveSolidPalette: G.resolveSolidPalette, luminance: G.luminance, store: G.paletteStore }

/* ── 小工具 ───────────────────────────────────────────────────────────── */
G.cls = (...values) => values.filter(Boolean).join(' ')
G.basename = (path) => String(path ?? '').split(/[\\/]/).filter(Boolean).at(-1) ?? ''
G.dirname = (path) => {
  const parts = String(path ?? '').split('/')
  parts.pop()
  return parts.join('/')
}
/**
 * 文件路径的父目录，保留盘符根与 POSIX 根。
 * 不能直接用 lastIndexOf('/')：`D:\notes.txt` 会切成 `D:`（Windows 上不是绝对路径），
 * `/notes.txt` 的斜杠在索引 0，旧写法会把文件本身当目录。
 */
G.parentDirOf = (value, win = false) => {
  const text = String(value ?? '')
  const normalized = win ? text.replace(/\\/g, '/') : text
  const index = normalized.lastIndexOf('/')
  if (index < 0) return text
  if (index === 0) return normalized.slice(0, 1)
  if (win && index === 2 && /^[A-Za-z]:\//.test(normalized)) return text.slice(0, 3)
  return text.slice(0, index)
}
G.joinPath = (base, name) => {
  if (!base) return name
  if (!name) return base
  return `${base.replace(/\/+$/, '')}/${name.replace(/^\/+/, '')}`
}
/** 标签被移出（删文件 / 还原改动 / 文件消失）时该丢哪些缓冲区：目标路径本身 + 目录下已打开的标签。 */
G.bufferPathsToDrop = (tabs, removedPath) => {
  const dropped = []
  for (const tab of tabs ?? []) {
    if (tab === null || typeof tab !== 'object' || typeof tab.path !== 'string') continue
    if (tab.path === removedPath || tab.path.startsWith(`${removedPath}/`)) dropped.push(tab.path)
  }
  return dropped
}
G.shortPath = (path, max = 42) => {
  const value = String(path ?? '')
  return value.length > max ? `…${value.slice(-(max - 1))}` : value
}
/** 尝试从错误里取出人类可读信息。 */
G.errorText = (error) => {
  if (error === null || error === undefined) return ''
  if (typeof error === 'string') return error
  if (typeof error.message === 'string') return error.message
  return String(error)
}

/* ── 样式 ─────────────────────────────────────────────────────────────── */
G.CSS = `
.ide-overlay-root{position:fixed;inset:0;z-index:1;display:flex;box-sizing:border-box;background:var(--ide-solid-bg, var(--dsw-alias-bg-base));pointer-events:auto;overflow:hidden}
.ide-backdrop{position:absolute;inset:0;z-index:0;overflow:hidden;pointer-events:none}

/* 终端面板：IDE编程（带皮肤背景）时和编辑器区域一样透出背景 */
.ide-termpane{background:var(--ide-bg)}
.ide-termhead{background:var(--ide-layer)}
.ide-termbody,
.ide-termview{background:transparent!important}
.ide-root[data-backdrop="on"] .ide-termpane{background:color-mix(in srgb, var(--ide-bg) 46%, transparent)}
.ide-root[data-backdrop="on"] .ide-termhead{background:color-mix(in srgb, var(--ide-layer) 64%, transparent)}
/* xterm 自带的黑色底（xterm.css 默认 .xterm-viewport{background:#000}）必须清掉，
   否则IDE编程里的终端内容区永远是黑的（外层透明也没用） */
.ide-termview .xterm,
.ide-termview .xterm .xterm-viewport,
.ide-termview .xterm .xterm-screen{background-color:transparent!important;background-image:none!important}
/* 桌宠提到覆盖层之上：同时兼容 @linxin666/dsh-pet（data-dsh-pet-root）与官方 dsh-pet（.dsh-pet-root） */
/* IDE覆盖层打开时，DSH 右侧栏被覆盖却仍参与 layout/paint；
   myrta 这类会话会给右侧栏渲染 7000+ 节点，导致编辑器滚动每帧 style/layout 50ms。 */
html[data-ide] [class*="rightbarCol"]{display:none!important}
/* 官方左侧栏折叠后仍会露出底部「更多/设置」条（class 名带构建哈希，按后缀匹配） */
html[data-ide] div[class*="_footArea"]{display:none!important}

html[data-ide] .dsh-pet-root{z-index:2147483050!important}
/* 聊天栏收起时，把覆盖层下面的官方会话（可能几千个 DOM 节点）真正隐藏，
   避免编辑器滚动时整页 layout/paint 把它一起算进去。 */
/* IDE模式下皮肤自身的粒子 canvas 不参与绘制（防止 WebGL/rAF 在覆盖层下面持续跑） */
html[data-ide] .liang-ambient{display:none!important}
/* 外部弹窗（DSH 设置等）打开时：停靠会话、IDE portal、桌宠全部降到官方弹窗之下 */
html[data-ide-external-modal] [data-ide-dock]{z-index:2!important}
html[data-ide-external-modal] #ide-portal-root{z-index:1!important}
html[data-ide-external-modal] .dsh-pet-root{z-index:2!important}
html[data-ide-external-modal] div[data-dsh-pet-root]{z-index:2!important}
/* 桌宠（@linxin666/dsh-pet）在 IDE 模式提到覆盖层之上，避免被IDE编程面板遮住 */
html[data-ide] div[data-dsh-pet-root]{position:fixed;inset:0;z-index:2147483050;pointer-events:none}
html[data-ide] div[data-dsh-pet-root] *{pointer-events:auto}
.ide-backdrop-page{position:absolute;inset:0;transition:background-color 200ms linear}
.ide-backdrop-glow{position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(ellipse 58% 72% at 78% 44%, rgba(205,142,82,0.32), rgba(120,72,42,0.12) 55%, transparent 76%),
    radial-gradient(ellipse 60% 50% at 92% 88%, rgba(150,88,52,0.22), transparent 70%),
    linear-gradient(90deg, transparent 52%, rgba(70,44,28,0.28) 100%)}
.ide-backdrop-particles{position:absolute;inset:0;pointer-events:none;width:100%;height:100%}
.ide-backdrop-portrait{position:absolute;top:50%;right:0;display:block;height:100%;width:auto;max-width:none;object-fit:contain;object-position:right center;
  transform-origin:100% 50%;pointer-events:none;transition:opacity 180ms linear;
  -webkit-mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.18) 7%, rgba(0,0,0,.6) 18%, #000 34%, #000 100%);
  mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.18) 7%, rgba(0,0,0,.6) 18%, #000 34%, #000 100%)}
.ide-backdrop-fade{position:absolute;inset:0;pointer-events:none;
  background:linear-gradient(90deg,
    var(--ide-solid-bg, #17191e) 0%,
    color-mix(in srgb, var(--ide-solid-bg, #17191e) 88%, transparent) 24%,
    color-mix(in srgb, var(--ide-solid-bg, #17191e) 46%, transparent) 48%,
    color-mix(in srgb, var(--ide-solid-bg, #17191e) 12%, transparent) 72%,
    transparent 100%)}
.ide-backdrop-portrait[data-leaving]{transition:opacity 520ms ease}
.ide-strength{display:flex;align-items:center;gap:6px;height:26px;padding:0 8px;border-radius:7px;border:1px solid var(--ide-border);
  background:var(--ide-layer2);color:var(--ide-text-dim);-webkit-app-region:no-drag;flex:0 0 auto}
/* IDE 模式下：官方 MenuSurface/Menu 弹层通过 portal 挂到 body 且自身没有 z-index，
   会被全屏覆盖层（shell.overlay 的层叠上下文）盖住——表现为弹窗被聊天框/覆盖层遮挡。
   给这些语义节点一个高于覆盖层的层级（覆盖层 z-index 20、浮动会话 2147483040）。 */
html[data-ide-usage] .ide-sidepanel .ide-panel-body{padding-bottom:calc(var(--ide-usage-height, 0px) + 4px)}
[data-ide-usage-dock="1"]{pointer-events:auto!important}
/* 停靠的侧栏 footer 里隐藏我们自己的「返回经典模式」按钮，避免与标题栏重复 */
[data-ide-foot-dock="1"] .ide-footer-action{display:none!important}
[data-ide-foot-dock="1"]{padding:0 2px!important}
html[data-ide] [data-menu-material],
html[data-ide] [role="menu"],
html[data-ide] [role="listbox"],
html[data-ide] [role="tooltip"],
html[data-ide] [role="dialog"] {
  z-index: 2147483060 !important;
}
.ide-kbd{display:inline-flex;align-items:center;justify-content:center;min-width:38px;height:22px;padding:0 7px;border-radius:6px;
  border:0.5px solid var(--ide-border-strong);background:var(--ide-solid-layer, rgba(255,255,255,0.06));
  color:var(--ide-solid-text, var(--dsw-alias-label-primary));font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ide-shortcuts-dialog{width:min(540px,94vw)}
.ide-shortcuts-dialog .ide-modal-body{max-height:min(60vh,520px);overflow:auto;padding:6px 14px}
.ide-session-backdrop{position:absolute;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;padding:20px;
  background:color-mix(in srgb, #000 42%, transparent)}
.ide-session-dialog{width:min(520px,92vw);color:var(--ide-solid-text, var(--dsw-alias-label-primary));
  background:linear-gradient(160deg, var(--ide-solid-layer2, var(--dsw-alias-bg-layer-2)) 0%, var(--ide-solid-layer, var(--dsw-alias-bg-layer-1)) 100%)}
.ide-session-dialog .ide-modal-body{max-height:min(52vh,460px);overflow:auto;gap:4px;padding:10px 12px}
.ide-session-row{display:flex;align-items:center;gap:8px;width:100%;min-width:0;height:34px;padding:0 10px;border:0;border-radius:8px;
  background:transparent;color:inherit;cursor:pointer;font-size:12.5px;text-align:left;white-space:nowrap;flex:0 0 auto}
.ide-session-row:hover{background:color-mix(in srgb, var(--ide-solid-text, #888) 9%, transparent)}
.ide-session-row[data-current]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-session-group{display:flex;flex-direction:column;padding:2px 4px}
.ide-session-group-head{display:flex;align-items:center;gap:6px;width:100%;padding:6px 8px;border:0;border-radius:7px;
  background:transparent;color:var(--ide-text-dim);cursor:pointer;font:inherit;font-size:11.5px;text-align:left}
.ide-session-group-head:hover{background:var(--ide-hover)}
.ide-session-group-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ide-text);font-weight:600}
.ide-session-group-count{font-size:10.5px;opacity:.6;font-variant-numeric:tabular-nums}
.ide-session-group[data-current] .ide-session-group-head{color:var(--ide-text)}
.ide-session-group .ide-session-row{margin-left:10px}
/* 官方同款 body 级 portal 容器（弹窗渲染到这里，天然在停靠会话之上） */
/* 层级契约（见 docs/KNOWN-PITFALLS.md）：
   1 = IDE覆盖层；2147483040 = 右侧停靠会话；2147483060 = 官方 DSH 菜单/弹窗；
   2147483100 = IDE portal（所有弹窗/菜单）；2147483200 = toast。 */
#ide-portal-root{position:fixed;inset:0;z-index:2147483100;pointer-events:none;
  /* portal 在 body 层，拿不到 .ide-root 上的主题变量；这里补齐一套（固色变量由 60-dock 同步写入 inline） */
  --ide-accent:#c0392b;--ide-accent-soft:color-mix(in srgb, var(--ide-accent) 16%, transparent);
  --ide-bg:var(--ide-solid-bg, var(--dsw-alias-bg-base, #17181c));--ide-layer:var(--ide-solid-layer, var(--dsw-alias-bg-layer-1, #1d1f24));
  --ide-layer2:var(--ide-solid-layer2, var(--dsw-alias-bg-layer-2, #23262c));
  --ide-solid-overlay-bg:var(--ide-solid-overlay, var(--dsw-alias-bg-overlay, #2a2d34));
  --ide-border:var(--dsw-alias-border-l1, rgba(255,255,255,0.1));--ide-border-strong:var(--dsw-alias-border-l2, rgba(255,255,255,0.18));
  --ide-text:var(--ide-solid-text, var(--dsw-alias-label-primary, #f4f1e8));--ide-text-dim:var(--ide-solid-text-dim, var(--dsw-alias-label-secondary, rgba(244,241,232,0.66)));
  --ide-hover:color-mix(in srgb, var(--ide-text) 7%, transparent);--ide-active:color-mix(in srgb, var(--ide-text) 11%, transparent);
  color:var(--ide-text);font-size:13px;line-height:1.45}
/* DSH(macOS) 会给 body>:not(#root) 统一加 -webkit-app-region:no-drag；
   这个全屏 portal 容器即使是空的，也会把整窗拖拽区挖掉。空的时候直接不渲染盒子。 */
#ide-portal-root:empty{display:none!important}
#ide-portal-root>*{pointer-events:auto}
/* macOS 的 MenuSurface 会在 body 追加一块同尺寸的不透明原生毛玻璃底（data-menu-backing），
   DOM 顺序在菜单表面之后；它必须始终低于菜单表面，否则同层级会盖住整个菜单内容，只剩空白底板。 */
html[data-ide] [data-menu-backing]{z-index:2147483059!important}
.ide-session-workspace-btn{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--ide-border);background:var(--ide-layer2);
  color:var(--ide-text-dim);border-radius:7px;padding:2px 8px;font:inherit;font-size:11.5px;cursor:pointer;max-width:260px}
.ide-session-workspace-btn:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-session-workspace-btn span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-session-workspace-picker{display:flex;flex-direction:column;gap:2px;padding:6px 10px;max-height:220px;overflow:auto;
  border-top:1px solid var(--ide-border);border-bottom:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-session-workspace-option{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:7px;
  background:transparent;color:var(--ide-text);font:inherit;font-size:12px;cursor:pointer;text-align:left}
.ide-session-workspace-option:hover{background:var(--ide-hover)}
.ide-session-workspace-option[data-current]{background:var(--ide-active)}
.ide-session-workspace-option-title{flex:0 0 auto;font-weight:550}
.ide-session-workspace-option-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--ide-text-dim);font-size:10.5px;text-align:right}
.ide-session-workspace{font-size:11px;color:var(--ide-text-dim);max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-session-row-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis}
.ide-session-row-when{flex:0 0 auto;font-size:10.5px;color:var(--ide-solid-text-dim, var(--dsw-alias-label-secondary));font-variant-numeric:tabular-nums}
.ide-session-row-status{width:16px;height:16px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center}
.ide-session-state-dot{position:relative;display:inline-block;width:16px;height:16px;color:var(--dsw-alias-state-idle-primary,var(--ide-solid-text-dim, #8b949e))}
.ide-session-state-dot::after{content:"";position:absolute;inset:30%;border-radius:50%;background:currentColor}
.ide-session-state-dot[data-state="done"]{color:var(--dsw-alias-state-success-primary,#3fb950)}
.ide-session-state-dot[data-state="warning"]{color:var(--dsw-alias-state-warn-primary,#d29922)}
.ide-session-state-spinner{display:inline-block;width:13px;height:13px;border-radius:50%;border:1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--ide-accent)) 22%, transparent);border-top-color:var(--dsw-alias-state-business-primary, var(--ide-accent));animation:ide-session-spin 1s linear infinite}
@keyframes ide-session-spin{to{transform:rotate(360deg)}}
.ide-strength-range{-webkit-appearance:none;appearance:none;width:86px;height:3px;border-radius:2px;margin:0;cursor:pointer;outline:none;
  background:color-mix(in srgb, var(--ide-text) 22%, transparent)}
/* 以下 3 条为其余注入点各自独有的尾巴规则；公共规则已在上面保留一份，避免整段重复注入。 */
.ide-strength-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:11px;height:11px;border-radius:50%;
  background:var(--ide-accent);border:2px solid var(--ide-layer);box-shadow:0 1px 3px color-mix(in srgb, #000 30%, transparent);cursor:grab}
.ide-strength-range:active::-webkit-slider-thumb{cursor:grabbing}
.ide-strength-value{font-size:10.5px;min-width:30px;text-align:right;font-variant-numeric:tabular-nums}
.ide-strength-range{
  -webkit-mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.12) 6%, rgba(0,0,0,.55) 16%, #000 34%, #000 100%);
  mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.12) 6%, rgba(0,0,0,.55) 16%, #000 34%, #000 100%)}
.ide-blame-inline{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--ide-text-dim);opacity:0.55;pointer-events:none;margin-left:18px}
.ide-backdrop-scrim{position:absolute;inset:0;
  background:linear-gradient(90deg, var(--liang-mask-strong, transparent) 0%, var(--liang-mask-soft, transparent) 38%, transparent 66%),
             linear-gradient(var(--liang-mask-base, transparent), var(--liang-mask-base, transparent))}
.ide-shell{position:relative;z-index:1;flex:1 1 auto;display:flex;flex-direction:column;height:100%;min-height:0;width:100%;min-width:0}
.ide-markdown-toggle{position:absolute;top:8px;right:12px;z-index:6;display:inline-flex;align-items:center;gap:5px;
  padding:4px 10px;border:1px solid var(--ide-border);border-radius:6px;background:var(--ide-layer);color:var(--ide-text);
  font:inherit;font-size:12px;line-height:18px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.18)}
.ide-markdown-toggle:hover{background:var(--ide-hover);border-color:var(--ide-border-strong)}
.ide-markdown-preview{position:absolute;inset:0;overflow:auto;background:var(--ide-bg)}
.ide-markdown-body{max-width:900px;margin:0 auto;padding:40px 32px 64px;color:var(--ide-text);font-size:14px;line-height:1.7;word-wrap:break-word}
.ide-markdown-body h1,.ide-markdown-body h2,.ide-markdown-body h3,.ide-markdown-body h4,.ide-markdown-body h5,.ide-markdown-body h6{margin:1.3em 0 .55em;line-height:1.3;font-weight:650}
.ide-markdown-body h1{font-size:1.8em;padding-bottom:.25em;border-bottom:1px solid var(--ide-border)}
.ide-markdown-body h2{font-size:1.4em;padding-bottom:.2em;border-bottom:1px solid var(--ide-border)}
.ide-markdown-body h3{font-size:1.18em}.ide-markdown-body h4{font-size:1.05em}
.ide-markdown-body p{margin:.65em 0}
.ide-markdown-body a{color:var(--ide-accent);text-decoration:underline;text-underline-offset:2px}
.ide-markdown-body code{padding:.12em .35em;border-radius:4px;background:var(--ide-layer2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}
.ide-markdown-body pre{margin:.8em 0;padding:12px 14px;overflow:auto;border:1px solid var(--ide-border);border-radius:6px;background:var(--ide-layer)}
.ide-markdown-body pre code{padding:0;background:transparent;font-size:12.5px;line-height:1.55}
.ide-markdown-body blockquote{margin:.8em 0;padding:.15em 0 .15em 1em;border-left:3px solid var(--ide-border-strong);color:var(--ide-text-dim)}
.ide-markdown-body ul,.ide-markdown-body ol{margin:.5em 0;padding-left:1.7em}
.ide-markdown-body li{margin:.25em 0}.ide-markdown-body li>p{margin:.25em 0}
.ide-markdown-body img{max-width:100%;height:auto;border-radius:4px;vertical-align:middle}
.ide-markdown-body table{margin:.8em 0;border-collapse:collapse;display:block;max-width:100%;overflow:auto}
.ide-markdown-body th,.ide-markdown-body td{padding:6px 12px;border:1px solid var(--ide-border);text-align:left}
.ide-markdown-body th{background:var(--ide-layer);font-weight:600}
.ide-markdown-body hr{margin:1.2em 0;border:0;border-top:1px solid var(--ide-border)}
.ide-markdown-body input[type=checkbox]{margin:0 .35em 0 -.1em;vertical-align:middle}
html[data-windows-titlebar] .ide-overlay-root{padding-top:var(--dsh-windows-titlebar-height,0px)}
.ide-root{--ide-accent:#c0392b;--ide-accent-soft:color-mix(in srgb, var(--ide-accent) 16%, transparent);
  --ide-bg:var(--ide-solid-bg, var(--dsw-alias-bg-base));--ide-layer:var(--ide-solid-layer, var(--dsw-alias-bg-layer-1));--ide-layer2:var(--ide-solid-layer2, var(--dsw-alias-bg-layer-2));
  --ide-solid-overlay-bg:var(--ide-solid-overlay, var(--dsw-alias-bg-overlay));
  --ide-border:var(--dsw-alias-border-l1);--ide-border-strong:var(--dsw-alias-border-l2);
  --ide-text:var(--dsw-alias-label-primary);--ide-text-dim:var(--dsw-alias-label-secondary);
  --ide-hover:color-mix(in srgb, var(--ide-text) 7%, transparent);
  --ide-active:color-mix(in srgb, var(--ide-text) 11%, transparent);
  position:relative;display:flex;flex-direction:column;height:100%;min-height:0;width:100%;overflow:hidden;
  /* DSH(macOS) 把窗口顶部设为原生拖拽区；不显式 no-drag 时，activity bar 第一个按钮的点击会被拖拽区吞掉。
     窗口拖动仍由子元素 .ide-titlebar 的 drag 负责。 */
  -webkit-app-region:no-drag;
  background:var(--ide-bg);color:var(--ide-text);font-size:13px;line-height:1.45}
.ide-root *{box-sizing:border-box}
.ide-root button{font:inherit;color:inherit}
.ide-titlebar{display:flex;align-items:center;gap:10px;height:44px;padding:0 10px 0 14px;flex:0 0 auto;
  border-bottom:1px solid var(--ide-border);background:var(--ide-layer);-webkit-app-region:drag}
html[data-platform=darwin] .ide-titlebar{height:48px;padding-left:86px}
html[data-platform=darwin][data-fullscreen] .ide-titlebar{height:44px;padding-left:16px}
.ide-titlebar button,.ide-titlebar input,.ide-titlebar .ide-project,.ide-titlebar-action{-webkit-app-region:no-drag}
.ide-brand{display:flex;align-items:center;gap:8px;min-width:0}
.ide-brand-logo{width:24px;height:24px;flex:0 0 auto}
.ide-brand-name{font-weight:650;font-size:14px;letter-spacing:.02em;white-space:nowrap}
.ide-build-tag{font-size:9.5px;color:var(--ide-text-dim);opacity:.6;letter-spacing:.3px;flex:0 0 auto}
.ide-brand-sub{font-size:10px;letter-spacing:.18em;color:var(--ide-text-dim);white-space:nowrap}
.ide-project{appearance:none;border:0;background:transparent;font:inherit;color:inherit;cursor:pointer}
.ide-project:hover{background:var(--ide-hover)}
.ide-workspace-row{height:auto;min-height:38px;padding:5px 8px}
.ide-workspace-title{display:block;font-size:12px;line-height:1.3}
.ide-workspace-path{display:block;font-size:10.5px;color:var(--ide-text-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-project{display:flex;align-items:center;gap:6px;min-width:0;margin-left:6px;padding:3px 9px;border-radius:7px;
  border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text-dim);font-size:12px}
.ide-project-name{color:var(--ide-text);font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.ide-titlebar-spacer{flex:1 1 auto}
.ide-titlebar-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.ide-body{flex:1 1 auto;display:flex;min-height:0;min-width:0;position:relative}
.ide-activity{flex:0 0 48px;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 0;
  border-right:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-activity-btn{width:38px;height:38px;border:0;border-radius:9px;background:transparent;color:var(--ide-text-dim);
  display:flex;align-items:center;justify-content:center;cursor:pointer;position:relative}
.ide-activity-btn:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-activity-btn[data-active]{background:var(--ide-active);color:var(--ide-text)}
.ide-activity-btn[data-active]:before{content:"";position:absolute;left:-5px;top:9px;bottom:9px;width:3px;border-radius:2px;background:var(--ide-accent)}
.ide-activity-fill{flex:1 1 auto}
.ide-sidepanel{flex:0 0 auto;display:flex;flex-direction:column;min-width:0;border-right:1px solid var(--ide-border);background:var(--ide-bg)}
.ide-panel-head{display:flex;align-items:center;gap:6px;height:34px;padding:0 6px 0 12px;flex:0 0 auto;
  font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ide-text-dim);border-bottom:1px solid var(--ide-border)}
.ide-panel-head-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-panel-body{flex:1 1 auto;overflow:auto;min-height:0}
.ide-iconbtn{width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--ide-text-dim);
  display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 auto}
.ide-iconbtn:hover:not([aria-disabled="true"]){background:var(--ide-hover);color:var(--ide-text)}
.ide-iconbtn[data-active]{background:var(--ide-active);color:var(--ide-text)}
.ide-iconbtn:disabled,.ide-iconbtn[aria-disabled="true"]{opacity:.4;cursor:default}
.ide-btn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 11px;border-radius:7px;cursor:pointer;
  border:1px solid var(--ide-border-strong);background:var(--ide-layer2);color:var(--ide-text);font-size:12px;white-space:nowrap}
.ide-btn:hover{border-color:var(--ide-accent);color:var(--ide-text)}
.ide-btn[data-primary]{background:var(--ide-accent);border-color:var(--ide-accent);color:#fff}
.ide-btn[data-primary]:hover{background:color-mix(in srgb, var(--ide-accent) 86%, #000)}
.ide-btn:disabled{opacity:.5;cursor:default}
.ide-main{flex:1 1 auto;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ide-bg)}
.ide-main-row{flex:1 1 auto;display:flex;min-height:0;min-width:0}
.ide-editor-area{flex:1 1 auto;display:flex;flex-direction:column;min-width:0;min-height:0}
.ide-tabs{display:flex;align-items:stretch;height:36px;flex:0 0 auto;overflow-x:auto;overflow-y:hidden;
  border-bottom:1px solid var(--ide-border);background:var(--ide-layer);scrollbar-width:none}
.ide-tabs::-webkit-scrollbar{display:none}
.ide-nav-btns{display:flex;align-items:center;gap:2px;padding:0 4px;border-right:1px solid var(--ide-border);
  flex:0 0 auto;position:sticky;left:0;z-index:1;background:var(--ide-layer)}
.ide-nav-btn{width:24px;height:24px}
.ide-nav-btn:disabled{opacity:.3;cursor:default}
.ide-tab{display:flex;align-items:center;gap:7px;padding:0 8px 0 12px;border:0;border-right:1px solid var(--ide-border);
  background:transparent;color:var(--ide-text-dim);cursor:pointer;font-size:12px;white-space:nowrap;max-width:220px;flex:0 0 auto}
.ide-tab:hover{background:var(--ide-hover)}
.ide-tab[data-active]{background:var(--ide-bg);color:var(--ide-text);box-shadow:inset 0 2px 0 var(--ide-accent)}
.ide-tab-name{overflow:hidden;text-overflow:ellipsis}
/* VS Code 式「临时打开/预览」标签：斜体；双击/编辑后转正体 */
.ide-tab[data-preview] .ide-tab-name{font-style:italic}
.ide-tab-dot{width:7px;height:7px;border-radius:50%;background:var(--ide-accent);flex:0 0 auto}
.ide-tab-close{width:18px;height:18px;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;
  display:flex;align-items:center;justify-content:center;opacity:.65;flex:0 0 auto}
.ide-tab-close:hover{background:var(--ide-active);opacity:1}
.ide-breadcrumb{display:flex;align-items:center;gap:4px;height:26px;padding:0 12px;flex:0 0 auto;font-size:11.5px;color:var(--ide-text-dim);
  border-bottom:1px solid var(--ide-border);overflow:hidden;white-space:nowrap}
.ide-breadcrumb b{font-weight:500;color:var(--ide-text)}
.ide-editor-host{flex:1 1 auto;position:relative;min-height:0;min-width:0;overflow:hidden}
.ide-def-link{text-decoration:underline;text-decoration-color:var(--ide-accent);text-decoration-thickness:1px;text-underline-offset:2px;cursor:pointer}
/* Cmd 悬停：只变正经链接蓝，不下划线、不弹框 */
.ide-def-link-color{color:#4aa8ff!important;text-decoration:none!important;cursor:pointer}
.monaco-editor.ide-def-hover .view-lines{cursor:pointer}
.ide-editor-fallback{position:absolute;inset:0;overflow:auto;margin:0;padding:14px 18px;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;tab-size:2}
.ide-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;height:100%;padding:28px;
  color:var(--ide-text-dim);text-align:center}
.ide-empty-title{font-size:14px;font-weight:600;color:var(--ide-text)}
.ide-empty-hint{font-size:12px;max-width:340px;line-height:1.6}
.ide-seal{width:54px;height:54px;opacity:.85}
.ide-chatpane{flex:0 0 auto;display:flex;flex-direction:column;min-width:0;border-left:1px solid var(--ide-border);background:var(--ide-bg);position:relative}
.ide-root[data-backdrop="on"] .ide-chatpane:before{content:"";position:absolute;inset:0;pointer-events:none;z-index:0;
  background:linear-gradient(90deg, color-mix(in srgb, var(--ide-bg) 62%, transparent) 0%, color-mix(in srgb, var(--ide-bg) 18%, transparent) 46%, transparent 100%)}
.ide-root[data-backdrop="on"] .ide-chatdock{position:relative;z-index:1}
.ide-statusbar{flex:0 0 auto;display:flex;align-items:center;gap:14px;height:24px;padding:0 12px;
  border-top:1px solid var(--ide-border);background:var(--ide-layer);color:var(--ide-text-dim);font-size:11px}
.ide-status-item{display:inline-flex;align-items:center;gap:5px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-status-fill{flex:1 1 auto}
.ide-splitter{flex:0 0 5px;cursor:col-resize;background:transparent;position:relative;z-index:2}
.ide-splitter:after{content:"";position:absolute;top:0;bottom:0;left:2px;width:1px;background:var(--ide-border)}
.ide-splitter:hover:after,.ide-splitter[data-dragging]:after{background:var(--ide-accent);width:2px;left:1.5px}
.ide-hsplitter{flex:0 0 5px;cursor:row-resize;position:relative}
.ide-hsplitter:after{content:"";position:absolute;left:0;right:0;top:2px;height:1px;background:var(--ide-border)}
.ide-hsplitter:hover:after{background:var(--ide-accent);height:2px;top:1.5px}
.ide-tree{display:flex;flex-direction:column;padding:4px 0}
.ide-tree-row{display:flex;align-items:center;gap:5px;height:24px;padding:0 8px 0 8px;border:0;background:transparent;
  color:var(--ide-text);cursor:pointer;text-align:left;font-size:12.5px;white-space:nowrap;min-width:0;width:100%}
.ide-tree-row:hover{background:var(--ide-hover)}
.ide-tree-row[data-selected]{background:var(--ide-active)}
.ide-tree-row[data-drop]{background:color-mix(in srgb, var(--ide-accent) 18%, transparent);outline:1px dashed var(--ide-accent);outline-offset:-1px;border-radius:6px}
.ide-panel-body[data-drop-root]{box-shadow:inset 0 0 0 2px color-mix(in srgb, var(--ide-accent) 55%, transparent)}
.ide-tree-row[data-kind="dir"]{color:var(--ide-text)}
.ide-tree-row[data-drop]{background:color-mix(in srgb, var(--ide-accent) 22%, transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--ide-accent) 60%, transparent)}
.ide-tree-name{overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
.ide-explorer-notice{margin:4px 10px 0;padding:3px 8px;border-radius:6px;font-size:11px;line-height:1.5;color:var(--ide-text);
  background:color-mix(in srgb, var(--ide-accent) 14%, transparent);border:0.5px solid color-mix(in srgb, var(--ide-accent) 40%, transparent);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* ── 搜索面板（全局文本搜索） ───────────────────────────────────────── */
.ide-search-bar{display:flex;flex-direction:column;gap:6px;padding:6px 8px;border-bottom:1px solid var(--ide-border);flex:0 0 auto}
.ide-search-input-wrap{display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border-radius:7px;border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text-dim)}
.ide-search-input-wrap:focus-within{border-color:var(--ide-accent)}
.ide-search-input{flex:1 1 auto;min-width:0;height:100%;border:0;background:transparent;color:var(--ide-text);font-size:12px;outline:none}
.ide-search-input::placeholder{color:var(--ide-text-dim)}
.ide-search-toggles{display:flex;align-items:center;gap:5px;min-height:22px}
.ide-search-toggle{height:22px;min-width:25px;padding:0 5px;border-radius:5px;border:1px solid var(--ide-border);background:transparent;color:var(--ide-text-dim);font:600 11px ui-monospace,Menlo,Consolas,monospace;cursor:pointer}
.ide-search-toggle:hover{color:var(--ide-text);background:var(--ide-hover)}
.ide-search-toggle[data-active]{background:var(--ide-accent);border-color:var(--ide-accent);color:#fff}
.ide-search-summary{margin-left:auto;font-size:11px;color:var(--ide-text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-search-file{margin:0 6px}
.ide-search-file-head{display:flex;align-items:center;gap:5px;width:100%;height:24px;padding:0 6px;border:0;background:transparent;color:var(--ide-text);border-radius:5px;cursor:pointer;text-align:left}
.ide-search-file-head:hover{background:var(--ide-hover)}
.ide-search-file-name{flex:0 0 auto;max-width:55%;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-search-file-dir{flex:1 1 auto;min-width:0;font-size:10.5px;color:var(--ide-text-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-search-file-count{flex:0 0 auto;font-size:10.5px;color:var(--ide-text-dim);border:1px solid var(--ide-border);border-radius:999px;padding:0 6px;line-height:15px}
.ide-search-match{display:flex;align-items:baseline;gap:8px;width:100%;padding:2px 6px 2px 24px;border:0;background:transparent;color:var(--ide-text-dim);cursor:pointer;border-radius:5px;text-align:left}
.ide-search-match:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-search-line{flex:0 0 auto;min-width:24px;text-align:right;font:11px ui-monospace,Menlo,Consolas,monospace;opacity:.65}
.ide-search-text{flex:1 1 auto;min-width:0;font:11.5px ui-monospace,Menlo,Consolas,monospace;white-space:pre;overflow:hidden;text-overflow:ellipsis}
.ide-search-hit{background:rgba(192,57,43,.38);color:var(--ide-text);border-radius:2px;padding:0 1px}
.ide-search-replace-row{margin-top:0}
.ide-search-actions{display:flex;align-items:center;gap:6px;margin-top:6px}
.ide-search-action{height:24px;padding:0 9px;border-radius:6px;border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text);font-size:11.5px;cursor:pointer}
.ide-search-action:hover:not(:disabled){border-color:var(--ide-accent)}
.ide-search-action:disabled{opacity:.5;cursor:default}
.ide-search-action[data-primary]{background:var(--ide-accent);border-color:var(--ide-accent);color:#fff}
.ide-search-confirm{margin:6px 8px 0;padding:7px 9px;border-radius:7px;border:1px solid var(--ide-accent);background:color-mix(in srgb, var(--ide-accent) 12%, transparent);font-size:11.5px;line-height:1.55;color:var(--ide-text)}
.ide-search-confirm-actions{display:flex;justify-content:flex-end;gap:6px;margin-top:6px}
.ide-search-error{margin:6px 8px 0;padding:5px 9px;border-radius:7px;font-size:11.5px;color:var(--dsw-alias-state-error-primary);border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)}
.ide-search-file-replace{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-left:2px;border-radius:4px;color:var(--ide-text-dim);cursor:pointer}
.ide-search-file-replace:hover{background:var(--ide-active);color:var(--ide-text)}
.ide-search-file-replace{opacity:0;transition:opacity .12s ease}
.ide-search-file-head:hover .ide-search-file-replace,.ide-search-file-head:focus-within .ide-search-file-replace{opacity:1}
.ide-search-match{min-height:23px;align-items:center}
.ide-search-match-actions{display:none;flex:0 0 auto;align-items:center;gap:4px;margin-left:auto}
.ide-search-match:hover .ide-search-match-actions,.ide-search-match:focus-within .ide-search-match-actions{display:flex}
.ide-search-row-action{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:4px;color:var(--ide-text-dim);cursor:pointer}
.ide-search-row-action:hover{background:var(--ide-active);color:var(--ide-text)}
.ide-search-filter{display:flex;flex-direction:column;gap:3px;margin-top:5px}
.ide-search-filter-label{font-size:10.5px;color:var(--ide-text-dim)}
.ide-search-filter-input{width:100%;height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--ide-border);background:var(--ide-layer2);color:var(--ide-text);font-size:11.5px;outline:none}
.ide-search-filter-input:focus{border-color:var(--ide-accent)}
.ide-search-filter-input::placeholder{color:var(--ide-text-dim)}
.ide-search-summarybar{display:flex;align-items:center;gap:8px}
.ide-search-summarybar .ide-search-summary{flex:1 1 auto;margin-left:0}
.ide-search-summarybar .ide-search-link{flex:0 0 auto}
.ide-tip{position:fixed;z-index:2147483600;max-width:320px;padding:4px 8px;border-radius:5px;background:#2c2f36;color:#f2f2f2;border:1px solid rgba(255,255,255,.18);font-size:11px;line-height:1.45;white-space:normal;pointer-events:none;box-shadow:0 4px 14px rgba(0,0,0,.4)}
.ide-hover-tip{overflow-wrap:anywhere;word-break:break-word}
.ide-search-file-dismiss{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-left:2px;border-radius:4px;color:var(--ide-text-dim);cursor:pointer;opacity:0;transition:opacity .12s ease}
.ide-search-file-head:hover .ide-search-file-dismiss,.ide-search-file-head:focus-within .ide-search-file-dismiss{opacity:1}
.ide-search-file-dismiss:hover{background:var(--ide-active);color:var(--ide-text)}
.ide-search-link{border:0;background:transparent;color:var(--ide-accent);font-size:11px;cursor:pointer;padding:0}
.ide-search-link:hover{text-decoration:underline}
.ide-problems-count{flex:0 0 auto;font-size:11px;font-weight:600;padding:0 4px}
.ide-problems-file{margin:2px 6px 6px}
.ide-problems-file-head{display:flex;align-items:center;gap:5px;height:22px;padding:0 4px;border-radius:5px;color:var(--ide-text-dim)}
.ide-problems-file-name{flex:0 0 auto;max-width:55%;font-size:12px;font-weight:600;color:var(--ide-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-problems-file-dir{flex:1 1 auto;min-width:0;font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-problems-item{display:flex;align-items:center;gap:6px;width:100%;min-height:23px;padding:2px 6px 2px 18px;border:0;background:transparent;color:var(--ide-text-dim);cursor:pointer;border-radius:5px;text-align:left}
.ide-problems-item:hover{background:var(--ide-hover);color:var(--ide-text)}
.ide-problems-line{flex:0 0 auto;font-size:10.5px;font-variant-numeric:tabular-nums;min-width:22px;text-align:right;opacity:.75}
.ide-problems-message{flex:1 1 auto;min-width:0;font-size:11.5px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.ide-tree-chevron{width:14px;flex:0 0 auto;opacity:.7;display:flex;align-items:center;justify-content:center}
.ide-tree-icon{width:15px;flex:0 0 auto;opacity:.85;display:flex;align-items:center;justify-content:center}
.ide-tree-badge{font-size:10px;color:var(--ide-accent);flex:0 0 auto;font-weight:600}
.ide-panel-section{display:flex;flex-direction:column;padding:8px 10px;gap:8px}
.ide-row{display:flex;align-items:center;gap:8px;min-width:0}
.ide-input{width:100%;min-width:0;height:28px;padding:0 9px;border-radius:7px;border:1px solid var(--ide-border-strong);
  background:var(--ide-layer);color:var(--ide-text);font:inherit;font-size:12px;outline:none}
.ide-input:focus{border-color:var(--ide-accent)}
.ide-input::placeholder{color:var(--ide-text-dim)}
.ide-textarea{width:100%;min-height:64px;resize:vertical;padding:7px 9px;border-radius:7px;border:1px solid var(--ide-border-strong);
  background:var(--ide-layer);color:var(--ide-text);font:inherit;font-size:12px;outline:none}
.ide-textarea:focus{border-color:var(--ide-accent)}
.ide-git-change{display:flex;align-items:center;gap:7px;height:26px;padding:0 8px;border-radius:6px;min-width:0}
.ide-git-open{display:flex;align-items:center;gap:7px;flex:1 1 auto;height:100%;min-width:0;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ide-git-open:focus-visible{outline:2px solid var(--ide-accent);outline-offset:-2px}
.ide-git-change:hover{background:var(--ide-hover)}
.ide-git-status{width:15px;flex:0 0 auto;text-align:center;font-weight:700;font-size:11px;color:var(--ide-accent)}
.ide-git-status[data-kind="D"]{color:var(--dsw-alias-state-error-primary)}
.ide-git-status[data-kind="U"],.ide-git-status[data-kind="??"]{color:var(--dsw-alias-state-success-primary)}
.ide-git-path{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;direction:rtl;text-align:left}
.ide-git-repos{border-bottom:1px solid var(--ide-border);padding:4px 6px 6px;flex:0 0 auto}
.ide-git-repos-head{display:flex;align-items:center;justify-content:space-between;padding:2px 4px 4px;font-size:11px;font-weight:600;color:var(--ide-text-dim)}
.ide-git-repos-list{display:flex;flex-direction:column;gap:1px;max-height:min(30vh,220px);overflow:auto}
.ide-git-repo-row{display:flex;align-items:center;gap:7px;width:100%;height:30px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:var(--ide-text);font:inherit;font-size:12px;cursor:pointer;text-align:left;min-width:0}
.ide-git-repo-row:hover{background:var(--ide-hover)}
.ide-git-repo-row[data-active]{background:var(--ide-active)}
.ide-git-repo-meta{display:flex;flex-direction:column;min-width:0;flex:1 1 auto;line-height:1.25}
.ide-git-repo-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.ide-git-repo-branch{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--ide-text-dim)}
.ide-git-repo-sync{flex:0 0 auto;font-size:10.5px;color:var(--ide-text-dim);font-variant-numeric:tabular-nums}
.ide-badge{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 5px;border-radius:9px;
  background:var(--ide-accent);color:#fff;font-size:10px;font-weight:700}
.ide-ssh-host{display:flex;align-items:center;gap:8px;height:30px;padding:0 10px;cursor:pointer;border-radius:6px;min-width:0}
.ide-ssh-host:hover{background:var(--ide-hover)}
.ide-ssh-alias{font-weight:600;font-size:12px;white-space:nowrap}
.ide-ssh-hostname{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ide-text-dim);font-size:11px;direction:rtl;text-align:left}
.ide-hint{font-size:11px;color:var(--ide-text-dim);line-height:1.6}
.ide-error-fallback{position:absolute;inset:0;z-index:130;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:40px;
  background:var(--ide-solid-bg, #17191e);color:var(--ide-solid-text, #e8eaed);text-align:center}
.ide-error-fallback-title{font-size:14px;font-weight:600}
.ide-error-fallback-detail{max-width:min(720px,90vw);max-height:40vh;overflow:auto;margin:0;padding:10px 12px;border-radius:8px;border:1px solid var(--ide-border-strong);
  background:var(--ide-solid-layer2, #23252a);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;text-align:left;white-space:pre-wrap}
.ide-error-fallback-actions{display:flex;gap:10px}
/* Monaco diff 的红绿兜底：直接覆盖差异行/字符的 class，不依赖主题 token（皮肤可能覆盖变量）。 */
.ide-root .monaco-diff-editor .line-insert{background-color:rgba(46,160,67,0.42)!important}
.ide-root .monaco-diff-editor .line-delete{background-color:rgba(248,81,73,0.42)!important}
.ide-root .monaco-diff-editor .char-insert{background-color:rgba(63,185,80,0.62)!important;border-radius:2px}
.ide-root .monaco-diff-editor .char-delete{background-color:rgba(248,81,73,0.62)!important;border-radius:2px}
.ide-root .monaco-diff-editor .gutter-insert{background-color:rgba(46,160,67,0.85)!important}
.ide-root .monaco-diff-editor .gutter-delete{background-color:rgba(248,81,73,0.85)!important}
.ide-root .monaco-diff-editor .inline-deleted-margin-view-zone{background-color:rgba(248,81,73,0.28)!important}
.ide-root .monaco-diff-editor .inline-deleted-text{background-color:rgba(248,81,73,0.42)!important}
.ide-graph-view{position:absolute;inset:0;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ide-bg,#111)}
.ide-graph-head{display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;flex:0 0 auto;border-bottom:0.5px solid var(--ide-border);font-size:12px}
.ide-graph-branch{display:inline-flex;align-items:center;gap:4px;color:var(--ide-text-dim);font-size:11.5px}
.ide-graph-loading{display:flex;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--ide-text-dim);font-size:12px}
.ide-graph-detail{display:flex;align-items:center;gap:10px;flex:0 0 auto;padding:6px 12px;border-bottom:0.5px solid var(--ide-border);font-size:11.5px;background:var(--ide-solid-layer, rgba(255,255,255,0.04))}
.ide-graph-detail-hash{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ide-accent)}
.ide-graph-detail-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-graph-split{flex:1 1 auto;min-height:0;display:flex;align-items:stretch}
.ide-graph-body{flex:1 1 auto;min-width:0;min-height:0;overflow:auto}
.ide-graph-aside{flex:0 0 340px;min-width:0;border-left:0.5px solid var(--ide-border);display:flex;flex-direction:column;min-height:0;overflow:auto}
.ide-graph-aside-empty{padding:16px 14px;color:var(--ide-text-dim);font-size:12px}
.ide-graph-commit{padding:10px 12px 8px;border-bottom:0.5px solid var(--ide-border);display:flex;flex-direction:column;gap:6px}
.ide-graph-commit-subject{font-size:13px;line-height:1.4;word-break:break-word}
.ide-graph-commit-meta{display:flex;flex-wrap:wrap;gap:8px;font-size:11px;color:var(--ide-text-dim)}
.ide-graph-commit-meta code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ide-accent)}
.ide-graph-commit-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ide-graph-files-head{display:flex;align-items:center;gap:6px;padding:8px 12px 4px;font-size:11.5px;color:var(--ide-text-dim)}
.ide-graph-files-count{padding:0 6px;border-radius:8px;background:color-mix(in srgb, var(--ide-accent) 18%, transparent);color:var(--ide-accent);font-size:10.5px}
.ide-graph-files{display:flex;flex-direction:column;padding:2px 6px 10px}
.ide-graph-file{display:flex;align-items:center;gap:8px;appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;
  font:inherit;font-size:12px;padding:4px 6px;border-radius:6px;text-align:left;min-width:0}
.ide-graph-file:hover{background:var(--ide-hover, rgba(255,255,255,0.06))}
.ide-graph-file-status{flex:0 0 16px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--ide-text-dim)}
.ide-graph-file-status[data-kind="A"]{color:#3fb950}
.ide-graph-file-status[data-kind="D"]{color:#f85149}
.ide-graph-file-status[data-kind="M"]{color:#e5c07b}
.ide-graph-file-status[data-kind="R"]{color:#61afef}
.ide-graph-file-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-graph-row{display:flex;align-items:center;gap:8px;height:26px;padding:0 10px;cursor:pointer;font-size:12px;white-space:nowrap}
.ide-graph-row:hover{background:var(--ide-hover, rgba(255,255,255,0.05))}
.ide-graph-row[data-selected]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-graph-svg{flex:0 0 auto;display:inline-flex;height:26px}
.ide-graph-refs{display:inline-flex;gap:4px;flex:0 0 auto;max-width:40%;overflow:hidden}
.ide-graph-ref{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;font-size:10.5px;
  border:0.5px solid color-mix(in srgb, var(--ide-accent) 45%, transparent);color:var(--ide-accent);white-space:nowrap}
.ide-graph-ref[data-current]{background:color-mix(in srgb, var(--ide-accent) 18%, transparent)}
.ide-graph-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ide-graph-meta{flex:0 0 auto;font-size:11px;color:var(--ide-text-dim)}
.ide-history-view{position:absolute;inset:0;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ide-bg,#111)}
.ide-history-head{display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;flex:0 0 auto;
  border-bottom:0.5px solid var(--ide-border);font-size:12px;min-width:0}
.ide-history-path{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ide-text-dim);font-size:11.5px}
.ide-history-body{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;padding:4px 0 10px}
.ide-history-loading{display:flex;align-items:center;justify-content:center;gap:8px;height:100%;color:var(--ide-text-dim);font-size:12px}
.ide-history-item{display:flex;flex-direction:column;gap:4px;appearance:none;border:0;border-bottom:0.5px solid var(--ide-border);
  background:transparent;color:inherit;cursor:pointer;font:inherit;text-align:left;padding:8px 12px;min-width:0}
.ide-history-item:hover{background:var(--ide-hover, rgba(255,255,255,0.05))}
.ide-history-item-head{display:flex;align-items:center;gap:8px;min-width:0}
.ide-history-item code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--ide-accent);flex:0 0 auto}
.ide-history-item-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}
.ide-history-item-meta{display:flex;gap:8px;font-size:11px;color:var(--ide-text-dim);min-width:0}
.ide-history-patch{margin:0;padding:6px 8px;border-radius:6px;background:var(--ide-solid-layer, rgba(255,255,255,0.04));
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.45;white-space:pre;overflow-x:auto;max-height:160px;color:var(--ide-text-dim)}
.ide-history-line{display:block;white-space:pre}
.ide-history-line[data-kind="add"]{color:var(--ide-add, #4ec97a);background:color-mix(in srgb, var(--ide-add, #4ec97a) 12%, transparent)}
.ide-history-line[data-kind="del"]{color:var(--ide-del, #e5646b);background:color-mix(in srgb, var(--ide-del, #e5646b) 12%, transparent)}
.ide-history-line[data-kind="hunk"]{color:var(--ide-accent);opacity:.85}
.ide-history-note{padding:6px 12px 0;font-size:11px;color:var(--ide-text-dim)}
.ide-branch-dialog-backdrop{position:fixed;inset:0;z-index:2147483200;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.42);backdrop-filter:blur(2px)}
.ide-branch-dialog{width:min(380px,92vw);max-height:min(72vh,560px);display:flex;flex-direction:column;
  border-radius:12px;border:1px solid var(--ide-border-strong);background:var(--ide-solid-overlay-bg);
  box-shadow:0 24px 60px rgba(0,0,0,.45);overflow:hidden}
.ide-branch-dialog-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:0.5px solid var(--ide-border)}
.ide-branch-dialog-current{font-size:11px;color:var(--ide-text-dim);margin-left:4px}
.ide-branch-dialog-list{flex:1 1 auto;min-height:0;overflow:auto;padding:6px}
.ide-branch-row{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:7px;
  background:transparent;color:var(--ide-text);cursor:pointer;font-size:12px;text-align:left}
.ide-branch-row:hover{background:var(--ide-hover)}
.ide-branch-item{display:flex;align-items:center;gap:2px;padding-right:4px;border-radius:7px}
.ide-branch-item:hover{background:var(--ide-hover)}
.ide-branch-item>.ide-branch-row{flex:1 1 auto;min-width:0}
.ide-branch-item>.ide-branch-row:hover{background:transparent}
.ide-branch-actions{display:flex;align-items:center;gap:2px;flex:0 0 auto;opacity:.6}
.ide-branch-item:hover .ide-branch-actions,.ide-branch-item:focus-within .ide-branch-actions{opacity:1}
.ide-branch-group{padding:8px 10px 3px;font-size:10.5px;font-weight:600;letter-spacing:.03em;color:var(--ide-text-dim);text-transform:uppercase}
.ide-branch-row[data-remote]{color:var(--ide-text-dim)}
.ide-branch-row[data-remote]:hover{color:var(--ide-text)}
.ide-branch-tag[data-kind="remote"]{color:var(--ide-text-dim);border:0.5px solid var(--ide-border);background:transparent}
.ide-branch-row[data-current]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-branch-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ide-branch-tag{font-size:10px;padding:1px 6px;border-radius:8px;color:var(--ide-accent);
  background:color-mix(in srgb, var(--ide-accent) 18%, transparent)}
.ide-branch-dialog-new{display:flex;gap:6px;padding:10px 12px;border-top:0.5px solid var(--ide-border)}
.ide-branch-menu .ide-menu-item[data-current]{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
/* IDE 模式下第三方皮肤（滑动变祖等）的背景层会持续跑 canvas 动画；IDE 自己已渲染背景，直接隐藏以省性能 */
/* IDE 模式下第三方皮肤背景层拿不到稳定渲染（停靠/层级问题），统一隐藏，由我们的背景层+粒子复刻 */
html[data-ide] .liang-skin-backdrop{display:none!important}
/* 右侧 AI 面板会挡住皮肤原位置的人像：IDE 模式下把人像往中间挪，让编辑区也能看到 */
.ide-root[data-backdrop="on"] .ide-backdrop-portrait{right:0;left:26%;width:74%;height:108%;opacity:.9;
  object-fit:cover;object-position:58% 40%;
  -webkit-mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.28) 10%, rgba(0,0,0,.8) 28%, #000 42%, #000 100%);
  mask-image:linear-gradient(90deg, transparent 0%, rgba(0,0,0,.28) 10%, rgba(0,0,0,.8) 28%, #000 42%, #000 100%)}
.ide-hunk-action{display:inline-flex;align-items:center;gap:6px;padding:1px 0 3px;}
.ide-hunk-btn{appearance:none;border:0.5px solid color-mix(in srgb, var(--ide-accent) 55%, var(--ide-border));background:var(--ide-solid-layer,var(--ide-bg));color:var(--ide-accent);cursor:pointer;font:inherit;font-size:11px;line-height:18px;padding:1px 8px;border-radius:5px;box-shadow:0 1px 4px rgba(0,0,0,.18)}
.ide-hunk-btn:hover{background:color-mix(in srgb, var(--ide-accent) 16%, transparent)}
.ide-hunk-btn.ide-hunk-discard{border-color:color-mix(in srgb, var(--ide-del) 62%, var(--ide-border));color:var(--ide-del)}
.ide-hunk-btn.ide-hunk-discard:hover{background:color-mix(in srgb, var(--ide-del) 16%, transparent)}
.ide-diff-toolbar{position:absolute;top:0;left:0;right:0;height:30px;z-index:6;display:flex;align-items:center;gap:4px;
  padding:0 8px;border-bottom:0.5px solid var(--ide-border);background:var(--ide-solid-layer, var(--ide-bg))}
.ide-sync{appearance:none;border:0;background:transparent;color:var(--ide-accent);cursor:pointer;font:inherit;font-size:11.5px;
  padding:1px 5px;border-radius:5px;font-variant-numeric:tabular-nums}
.ide-sync:hover:not(:disabled){background:color-mix(in srgb, var(--ide-accent) 14%, transparent)}
.ide-sync:disabled{opacity:.5;cursor:default}
.ide-git-sync{display:inline-flex;align-items:center;gap:2px;appearance:none;border:0;background:transparent;color:var(--ide-text-dim);
  cursor:pointer;font:inherit;height:22px;padding:0 4px;border-radius:6px}
.ide-git-sync:hover:not(:disabled){background:var(--ide-hover);color:var(--ide-text)}
.ide-git-sync:disabled{opacity:.5;cursor:default}
.ide-git-sync[data-active]{color:var(--ide-accent)}
.ide-git-sync-count{font-size:10.5px;font-variant-numeric:tabular-nums;min-width:8px;text-align:center}
.ide-git-sync[data-active] .ide-git-sync-count{font-weight:700}
/* 资源管理器：Git 改动状态颜色（M/A/D/R/??） */
.ide-tree-row[data-git-status="M"] .ide-tree-name{color:#e5c07b}
.ide-tree-row[data-git-status="A"] .ide-tree-name{color:#3fb950}
.ide-tree-row[data-git-status="D"] .ide-tree-name{color:#f85149;text-decoration:line-through}
.ide-tree-row[data-git-status="R"] .ide-tree-name{color:#61afef}
.ide-tree-row[data-git-status="?"] .ide-tree-name,.ide-tree-row[data-git-status="??"] .ide-tree-name{color:#3fb950;font-style:italic}
.ide-tree-row[data-git-status] .ide-tree-icon{opacity:.95}
.ide-tree-problem{display:inline-block;width:6px;height:6px;border-radius:50%;background:#f85149;margin-left:5px;flex:0 0 auto}
.ide-tree-problem[data-level="warning"]{background:#e5c07b}
.ide-tree-problem[data-level="dir"]{background:color-mix(in srgb, var(--ide-accent) 80%, transparent)}
.ide-tab-problem{display:inline-block;width:6px;height:6px;border-radius:50%;background:#f85149;margin-left:4px}
.ide-tab-problem[data-level="warning"]{background:#e5c07b}
.ide-success-banner{display:flex;align-items:center;gap:6px;flex:0 0 auto;margin:8px 10px 0;padding:5px 9px;border-radius:6px;font-size:12px;
  color:var(--dsw-alias-state-success-primary, #3fa66f);border:1px solid color-mix(in srgb, currentColor 45%, transparent);
  background:color-mix(in srgb, currentColor 12%, transparent)}
.ide-error-banner{display:flex;align-items:center;gap:8px;margin:8px 10px;padding:8px 10px;border-radius:8px;font-size:12px;
  border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent);
  background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);color:var(--dsw-alias-state-error-primary)}
.ide-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--ide-border-strong);border-top-color:var(--ide-accent);
  animation:ide-spin .7s linear infinite;flex:0 0 auto}
@keyframes ide-spin{to{transform:rotate(360deg)}}
.ide-modal-backdrop{position:absolute;inset:0;background:color-mix(in srgb, #000 42%, transparent);display:flex;align-items:center;
  justify-content:center;z-index:120;padding:20px calc(var(--ide-dock-width,0px) + 20px) 20px 20px}
.ide-modal{width:min(460px,92vw);max-height:80vh;display:flex;flex-direction:column;border-radius:12px;overflow:hidden;
  border:1px solid var(--ide-border-strong);background:var(--ide-solid-overlay-bg);color:var(--ide-solid-text, var(--dsw-alias-label-primary));
  box-shadow:0 18px 48px color-mix(in srgb, #000 34%, transparent)}
.ide-modal-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);font-weight:600;font-size:13px}
.ide-modal-body{padding:14px;display:flex;flex-direction:column;gap:10px;overflow:auto;font-size:12.5px}
.ide-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l1)}
.ide-modal-close{margin-left:auto}
.ide-more-entry{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;text-align:left}
.ide-more-entry:hover{background:var(--dsw-alias-interactive-bg-hover, var(--ide-hover))}
.ide-more-entry-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 经典模式聊天右上角工具区的「IDE编程」入口：只加一个显眼边框，其余保持原生 link 样式 */
.ide-header-entry{min-height:28px;flex:none;display:inline-flex;align-items:center;padding:3px 9px;border:1.5px solid var(--ide-accent, #b13a2b);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary, var(--ide-text-dim));font:500 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer;white-space:nowrap;transition:background .15s ease,color .15s ease}
.ide-header-entry:hover{color:var(--dsw-alias-label-primary, var(--ide-text));background:var(--dsw-alias-interactive-bg-hover, var(--ide-hover))}
.ide-header-entry:focus-visible{outline:2px solid var(--dsw-focus-ring-color, var(--ide-accent));outline-offset:2px}
.ide-header-entry-label{white-space:nowrap}
.ide-menu{position:absolute;z-index:2147483000;min-width:150px;padding:5px;border-radius:9px;border:1px solid var(--ide-border-strong);
  background:var(--ide-solid-overlay-bg);box-shadow:0 12px 30px color-mix(in srgb, #000 28%, transparent)}
.ide-menu-item{display:flex;align-items:center;gap:8px;width:100%;height:28px;padding:0 9px;border:0;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;text-align:left;white-space:nowrap}
.ide-menu-item:hover{background:var(--ide-hover)}
.ide-menu-item[data-danger]{color:var(--dsw-alias-state-error-primary)}
.ide-menu-item:disabled,.ide-iconbtn:disabled{opacity:.4;cursor:not-allowed}
.ide-menu-item:disabled:hover{background:transparent}
.ide-scroll::-webkit-scrollbar{width:9px;height:9px}
.ide-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb, var(--ide-text) 22%, transparent);border-radius:6px;border:2px solid transparent;background-clip:content-box}
.ide-scroll::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb, var(--ide-text) 34%, transparent);background-clip:content-box;border:2px solid transparent}
.ide-scroll::-webkit-scrollbar-track{background:transparent}
/* 皮肤背景模式：各面板半透明，让右侧人像与渐变透出来（背景层在覆盖层内部，不会露出 DSH 原界面） */
.ide-root[data-backdrop="on"] .ide-titlebar{background:color-mix(in srgb, var(--ide-layer) 76%, transparent)}
.ide-root[data-backdrop="on"] .ide-activity{background:color-mix(in srgb, var(--ide-layer) 58%, transparent)}
.ide-root[data-backdrop="on"] .ide-sidepanel{background:color-mix(in srgb, var(--ide-bg) 72%, transparent)}
.ide-root[data-backdrop="on"] .ide-main{background:color-mix(in srgb, var(--ide-bg) 58%, transparent)}
.ide-root[data-backdrop="on"] .ide-editor-area{background:color-mix(in srgb, var(--ide-bg) 46%, transparent)}
.ide-root[data-backdrop="on"] .ide-tabs{background:color-mix(in srgb, var(--ide-layer) 64%, transparent)}
.ide-root[data-backdrop="on"] .ide-chatpane{background:color-mix(in srgb, var(--ide-bg) 46%, transparent)}
.ide-root[data-backdrop="on"] .ide-dock-host{background:transparent}
.ide-root[data-backdrop="on"] .ide-chatdock{background:transparent}
.ide-root[data-backdrop="on"] .ide-statusbar{background:color-mix(in srgb, var(--ide-layer) 70%, transparent)}
.ide-root[data-backdrop="on"] .ide-dock-toolbar{background:color-mix(in srgb, var(--ide-layer) 62%, transparent)}
.ide-root[data-backdrop="on"] .ide-empty{background:transparent}
/* 皮肤背景模式下：编辑区保持半透明（Monaco 主题背景是实色，会盖住背景层，这里覆盖成透明） */
.ide-root[data-backdrop="on"] .ide-editor-host{background:transparent}
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-editor,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-editor .margin,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-editor-background,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-diff-editor .editor.original,
.ide-root[data-backdrop="on"] .ide-editor-host .monaco-diff-editor .editor.modified{background:transparent!important}
.ide-root[data-backdrop="on"] .ide-editor-host .ide-empty,
.ide-root[data-backdrop="on"] .ide-editor-host .ide-editor-fallback{background:transparent!important}
.ide-chatdock{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;width:100%;position:relative}
.ide-dock-sessions{position:absolute;top:34px;right:calc(100% + 10px);z-index:60;min-width:250px;max-width:320px;max-height:min(380px,60vh);
  display:flex;flex-direction:column;padding:5px;border-radius:10px;border:1px solid var(--ide-border-strong);
  background:var(--ide-solid-overlay-bg);box-shadow:0 14px 36px color-mix(in srgb, #000 30%, transparent)}
.ide-dock-session{display:flex;align-items:center;gap:8px;width:100%;min-width:0;height:30px;padding:0 9px;border:0;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;text-align:left;white-space:nowrap}
.ide-dock-session:hover{background:var(--ide-hover)}
.ide-dock-session[data-current]{background:var(--ide-active)}
.ide-dock-session-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis}
.ide-dock-session-when{flex:0 0 auto;font-size:10.5px;color:var(--ide-text-dim)}
.ide-dock-sep{height:1px;margin:4px 6px;background:var(--ide-border)}
.ide-dock-toolbar{display:flex;align-items:center;gap:6px;height:32px;padding:0 6px 0 10px;flex:0 0 auto;
  border-bottom:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-dock-title{display:flex;align-items:center;gap:6px;min-width:0;flex:0 1 auto;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-dock-sub{font-size:10.5px;font-weight:400;color:var(--ide-text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ide-dock-fill{flex:1 1 auto}
.ide-dock-live{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:0 0 auto;box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 20%, transparent)}
.ide-dock-host{flex:1 1 auto;min-height:0;min-width:0;position:relative;background:var(--ide-bg);display:flex;flex-direction:column}
.ide-dock-fallback{display:flex;flex-direction:column;height:100%;min-height:0}
.ide-dock-notice{display:flex;align-items:center;gap:6px;padding:6px 10px;font-size:11px;color:var(--ide-text-dim);border-bottom:1px solid var(--ide-border);background:var(--ide-layer)}
.ide-dock-mismatch{display:flex;align-items:center;gap:6px;padding:5px 8px;font-size:11px;color:#e5c07b;border-bottom:1px solid var(--ide-border);background:var(--ide-layer);flex:0 0 auto}
.ide-dock-missing{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;padding:10px}
[data-ide-dock="1"] [class*="headerCorner"]{display:none!important}
[data-ide-dock="1"] [class*="widthHandle"]{display:none!important}
[data-ide-dock="1"]{box-sizing:border-box!important;border-left:1px solid var(--dsw-alias-border-l1)!important;
  box-shadow:-10px 0 28px color-mix(in srgb, #000 14%, transparent)!important;border-radius:0!important}
.ide-footer-action{display:flex;align-items:center;gap:8px;width:100%;min-width:0;height:32px;padding:0 10px;border:0;border-radius:8px;
  background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12.5px;white-space:nowrap}
.ide-footer-action:hover{background:var(--dsw-alias-bg-layer-2)}
.ide-footer-action-label{overflow:hidden;text-overflow:ellipsis}
.ide-panel-icon{border-radius:6px}
.ide-firstrun-wrap{flex:1 1 auto;min-height:0;display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto}
.ide-firstrun{position:relative;width:min(720px,100%);display:flex;flex-direction:column;align-items:center;gap:8px;padding:26px 24px 22px;border:1px solid var(--ide-border);border-radius:14px;background:var(--ide-layer);box-shadow:0 18px 48px color-mix(in srgb,#000 12%,transparent)}
.ide-firstrun-close{position:absolute;top:8px;right:8px}
.ide-firstrun-title{font-size:17px;font-weight:600;margin-top:2px}
.ide-firstrun-hint{font-size:12.5px;color:var(--ide-text-dim);text-align:center;max-width:560px;line-height:1.55}
.ide-firstrun-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;width:100%;margin-top:12px}
.ide-firstrun-card{display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-height:132px;padding:13px 13px 11px;border:1px solid var(--ide-border);border-radius:10px;background:var(--ide-layer2);color:var(--ide-text);cursor:pointer;font:inherit;text-align:left;transition:border-color .15s,transform .15s,background .15s}
.ide-firstrun-card:hover,.ide-firstrun-card:focus-visible{border-color:var(--ide-accent);background:var(--ide-hover);transform:translateY(-1px);outline:none}
.ide-firstrun-card-icon{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:8px;color:var(--ide-accent);background:color-mix(in srgb,var(--ide-accent) 15%,transparent)}
.ide-firstrun-card-title{font-size:13px;font-weight:600}
.ide-firstrun-card-desc{flex:1 1 auto;font-size:11.5px;line-height:1.5;color:var(--ide-text-dim)}
.ide-composer-attention{animation:ide-composer-flash 1.1s ease-out;border-radius:10px}
@keyframes ide-composer-flash{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ide-accent) 0%,transparent)}20%{box-shadow:0 0 0 3px color-mix(in srgb,var(--ide-accent) 55%,transparent)}100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--ide-accent) 0%,transparent)}}
.ide-modal-tabs{display:flex;gap:4px;padding:8px 12px 0;border-bottom:1px solid var(--ide-border)}
.ide-modal-tab{border:0;border-bottom:2px solid transparent;background:transparent;color:var(--ide-text-dim);cursor:pointer;font:inherit;font-size:12.5px;padding:6px 10px 7px}
.ide-modal-tab:hover{color:var(--ide-text)}
.ide-modal-tab[data-active]{color:var(--ide-text);border-bottom-color:var(--ide-accent);font-weight:600}
.ide-guide-intro{font-size:12px;color:var(--ide-text-dim);padding:8px 2px 4px;line-height:1.55}
.ide-guide-step{display:flex;align-items:flex-start;gap:10px;padding:9px 2px;border-bottom:0.5px solid var(--ide-border)}
.ide-guide-step:last-child{border-bottom:0}
.ide-guide-num{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:color-mix(in srgb,var(--ide-accent) 16%,transparent);color:var(--ide-accent);font-size:11px;font-weight:600}
.ide-guide-step-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;font-weight:600}
.ide-guide-step-desc{font-size:11.5px;line-height:1.55;color:var(--ide-text-dim);margin-top:3px}
.ide-picker-group{padding:7px 9px 3px;font-size:10.5px;font-weight:600;letter-spacing:.03em;color:var(--ide-text-dim)}
.ide-lsp-guide{width:min(540px,92vw);color:var(--ide-solid-text,var(--dsw-alias-label-primary))}
.ide-lsp-guide-body{display:flex;flex-direction:column;gap:7px;padding:13px 14px;overflow:auto;font-size:12px;line-height:1.55}
.ide-lsp-guide-current{font-weight:600;font-size:12.5px}
.ide-lsp-guide-text{color:var(--ide-text-dim)}
.ide-lsp-guide-step{font-size:12px;font-weight:600;margin-top:4px}
.ide-lsp-guide-code{margin:0;padding:9px 10px;border:1px solid var(--ide-border);border-radius:8px;background:var(--ide-layer2);color:var(--ide-text);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all}
.ide-empty.ide-empty-with-guide{height:auto;padding-bottom:6px}
`

/** 注入插件样式（幂等；unmount 时移除）。 */
G.injectStyles = function injectStyles() {
  const id = 'ide-code/styles'
  if (document.querySelector(`style[data-ide="${id}"]`) !== null) return () => {}
  const style = document.createElement('style')
  style.dataset.ide = id
  style.textContent = G.CSS
  document.head.append(style)
  return () => style.remove()
}

/**
 * 计算悬浮提示位置：默认在目标下方居中，左右夹在视口内，底部放不下时翻到上方。
 * 纯函数，方便无浏览器测试；返回视口坐标（px）。
 */
G.hoverTipPosition = function hoverTipPosition(rect, size, viewport) {
  const margin = 8
  const gap = 6
  const width = Math.max(0, Number(size?.width) || 0)
  const height = Math.max(0, Number(size?.height) || 0)
  const vw = Math.max(0, Number(viewport?.width) || 0)
  const vh = Math.max(0, Number(viewport?.height) || 0)
  const left = Number(rect?.left) || 0
  const top = Number(rect?.top) || 0
  const rectWidth = Number(rect?.width) || 0
  const rectHeight = Number(rect?.height) || 0
  const bottom = Number.isFinite(Number(rect?.bottom)) ? Number(rect.bottom) : top + rectHeight
  const maxLeft = Math.max(margin, vw - width - margin)
  const x = Math.max(margin, Math.min(left + rectWidth / 2 - width / 2, maxLeft))
  let y = bottom + gap
  if (y + height > vh - margin) {
    const above = top - gap - height
    y = above >= margin ? above : Math.max(margin, vh - height - margin)
  }
  return { left: Math.round(x), top: Math.round(y) }
}

/**
 * 全局图标/按钮悬浮提示：事件委托到 document，覆盖 .ide-root 与 body 级 IDE portal。
 * 显示时暂存 title 到 data-ide-tip 以关闭慢速原生提示，隐藏时还原，避免破坏 React 的 title 属性。
 */
G.installHoverTips = function installHoverTips() {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof document.addEventListener !== 'function' || typeof document.createElement !== 'function') {
    return () => {}
  }
  const doc = document
  const win = window
  let tip = null
  let target = null
  let savedTitle = null
  let savedDescribedBy = null
  let timer = null
  let pending = null
  let visible = false
  let lastPointerAt = 0

  const inIdeScope = (node) => {
    if (node === null || node === undefined || typeof node.closest !== 'function') return false
    try {
      return node.closest('.ide-root, #ide-portal-root') !== null
    } catch {
      return false
    }
  }
  const findTarget = (node) => {
    if (!inIdeScope(node)) return null
    if (typeof node.matches === 'function' && node.matches('.ide-tip')) return null
    let el = null
    try {
      el = node.closest('[title], [data-ide-tip]')
    } catch {
      return null
    }
    if (el === null || !inIdeScope(el)) return null
    const raw = el.getAttribute('title') ?? el.getAttribute('data-ide-tip')
    if (typeof raw !== 'string' || raw.trim() === '') return null
    return { el, text: raw.trim() }
  }
  const titleAtPoint = (x, y) => {
    try {
      const direct = findTarget(doc.elementFromPoint(x, y))
      if (direct !== null) return direct
    } catch {
      /* ignore */
    }
    try {
      const stack = typeof doc.elementsFromPoint === 'function' ? doc.elementsFromPoint(x, y) : []
      for (const node of stack) {
        const found = findTarget(node)
        if (found !== null) return found
      }
    } catch {
      /* ignore */
    }
    return null
  }
  const ensureTip = () => {
    if (tip !== null && tip.isConnected !== false) return tip
    tip = doc.createElement('div')
    tip.className = 'ide-tip ide-hover-tip'
    tip.id = 'ide-hover-tip'
    tip.setAttribute('role', 'tooltip')
    tip.setAttribute('aria-hidden', 'true')
    tip.style.display = 'none'
    doc.body.appendChild(tip)
    return tip
  }
  const clearTimer = () => {
    if (timer !== null) {
      win.clearTimeout(timer)
      timer = null
    }
  }
  const restoreTitle = () => {
    if (target === null || savedTitle === null || target.isConnected === false) return
    target.removeAttribute('data-ide-tip')
    if (!target.hasAttribute('title')) target.setAttribute('title', savedTitle)
    /* 可见 tooltip 与控件的无障碍关联只在显示期间存在，隐藏后恢复原状。 */
    if (savedDescribedBy === null) target.removeAttribute('aria-describedby')
    else target.setAttribute('aria-describedby', savedDescribedBy)
  }
  const hide = () => {
    clearTimer()
    pending = null
    restoreTitle()
    target = null
    savedTitle = null
    savedDescribedBy = null
    visible = false
    if (tip !== null) {
      tip.style.display = 'none'
      tip.setAttribute('aria-hidden', 'true')
      tip.textContent = ''
    }
  }
  const show = (found) => {
    clearTimer()
    pending = null
    if (target !== found.el) {
      restoreTitle()
      target = found.el
      const described = target.getAttribute('aria-describedby')
      savedDescribedBy = described
      const current = target.getAttribute('title')
      savedTitle = current !== null && current.trim() !== '' ? current.trim() : (target.getAttribute('data-ide-tip') ?? found.text).trim()
    } else {
      const current = target.getAttribute('title')
      if (current !== null && current.trim() !== '') savedTitle = current.trim()
    }
    if (savedTitle === null || savedTitle === '') {
      hide()
      return
    }
    target.setAttribute('data-ide-tip', savedTitle)
    if (target.hasAttribute('title')) target.removeAttribute('title')
    const node = ensureTip()
    node.textContent = savedTitle
    node.style.display = 'block'
    node.setAttribute('aria-hidden', 'false')
    /* 只在没有既有描述时建立关联；已有描述时不覆盖，避免破坏 aria-describedby 的其它引用。 */
    if (savedDescribedBy === null || savedDescribedBy.trim() === '') {
      target.setAttribute('aria-describedby', node.id)
    }
    visible = true
    let rect = { left: 0, top: 0, width: 0, height: 0, bottom: 0 }
    try {
      rect = target.getBoundingClientRect()
    } catch {
      /* ignore */
    }
    const pos = G.hoverTipPosition(
      rect,
      { width: node.offsetWidth || 0, height: node.offsetHeight || 0 },
      { width: win.innerWidth || 1024, height: win.innerHeight || 768 },
    )
    node.style.left = `${pos.left}px`
    node.style.top = `${pos.top}px`
  }
  const schedule = (found) => {
    if (found === null) {
      if (pending !== null || timer !== null || visible || target !== null) hide()
      return
    }
    if (visible && target === found.el) {
      show(found)
      return
    }
    if (pending === found.el && timer !== null) return
    if (pending !== null || timer !== null || visible || target !== null) hide()
    pending = found.el
    timer = win.setTimeout(() => {
      timer = null
      const el = pending
      pending = null
      if (el === null || el === undefined || el.isConnected === false) return
      const raw = el.getAttribute('title')
      if (typeof raw !== 'string' || raw.trim() === '') return
      show({ el, text: raw.trim() })
    }, 180)
  }
  const onPointerMove = (event) => {
    if (event.pointerType === 'touch') return
    const inside = inIdeScope(event.target)
    if (!inside && !visible && timer === null) return
    schedule(inside ? titleAtPoint(event.clientX, event.clientY) : null)
  }
  const onPointerDown = () => {
    lastPointerAt = Date.now()
    hide()
  }
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && (visible || timer !== null || target !== null)) hide()
  }
  const onFocusIn = (event) => {
    if (Date.now() - lastPointerAt < 500) return
    const found = findTarget(event.target)
    if (found !== null) show(found)
  }
  const onFocusOut = () => {
    if (target !== null) hide()
  }
  const onScroll = () => {
    if (visible || timer !== null || target !== null || pending !== null) hide()
  }
  doc.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  win.addEventListener('scroll', onScroll, true)
  win.addEventListener('resize', onScroll)
  return () => {
    hide()
    doc.removeEventListener('pointermove', onPointerMove, true)
    doc.removeEventListener('pointerdown', onPointerDown, true)
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onFocusOut, true)
    win.removeEventListener('scroll', onScroll, true)
    win.removeEventListener('resize', onScroll)
    if (tip !== null) {
      if (typeof tip.remove === 'function') tip.remove()
      else if (typeof tip.parentNode?.removeChild === 'function') tip.parentNode.removeChild(tip)
    }
    tip = null
  }
}

/* ── 基础控件（React 元素，无第三方依赖） ───────────────────────────────── */
/** 小图标按钮。 */
G.IconButton = function IconButton(props) {
  /* 软禁用：需要让键盘/读屏用户知道「为什么不可用」时，不用原生 disabled（它不可聚焦、
     读屏也不会读出原因），改为 aria-disabled + tabIndex，点击仍走守卫逻辑。 */
  const softDisabled = props.disabled === true && typeof props.disabledReason === 'string' && props.disabledReason !== ''
  const title = softDisabled ? props.disabledReason : props.title
  return h(
    'button',
    {
      type: 'button',
      className: G.cls('ide-iconbtn', props.className),
      title,
      'aria-label': title,
      'aria-disabled': softDisabled ? 'true' : undefined,
      disabled: softDisabled ? undefined : props.disabled,
      tabIndex: softDisabled ? 0 : props.tabIndex,
      onClick: softDisabled ? undefined : props.onClick,
      style: props.style,
    },
    props.children,
  )
}

/** 常规按钮。 */
G.Button = function Button(props) {
  return h(
    'button',
    {
      type: 'button',
      className: G.cls('ide-btn', props.className),
      'data-primary': props.primary ? '' : undefined,
      disabled: props.disabled,
      title: props.title,
      onClick: props.onClick,
      style: props.style,
    },
    props.icon ? h(G.Icon, { name: props.icon, size: 14 }) : null,
    props.children,
  )
}

G.Spinner = function Spinner() {
  return h('span', { className: 'ide-spinner', role: 'status', 'aria-label': G.t('common.loading') })
}

/** 空状态。 */
G.Empty = function Empty(props) {
  return h(
    'div',
    { className: `ide-empty${typeof props.className === 'string' && props.className !== '' ? ` ${props.className}` : ''}` },
    props.icon === 'seal' ? h(G.Seal, { className: 'ide-seal' }) : props.icon ? h(G.Icon, { name: props.icon, size: 30 }) : null,
    props.title ? h('div', { className: 'ide-empty-title' }, props.title) : null,
    props.hint ? h('div', { className: 'ide-empty-hint' }, props.hint) : null,
    props.children ?? null,
  )
}

/** 首次进入引导只记一个本地标记；读写失败（隐私模式等）当作未关闭。 */
G.ONBOARDING_KEY = 'ide-code:onboarding:v1'
G.onboarding = {
  dismissed() {
    try {
      return localStorage.getItem(G.ONBOARDING_KEY) === '1'
    } catch {
      return false
    }
  },
  dismiss() {
    try {
      localStorage.setItem(G.ONBOARDING_KEY, '1')
    } catch {
      /* 隐私模式忽略 */
    }
  },
  reset() {
    try {
      localStorage.removeItem(G.ONBOARDING_KEY)
    } catch {
      /* ignore */
    }
  },
}

/** 首次空编辑器引导：三张卡片分别打开文件、引导选区发给 AI、打开快捷键与上手指南。 */
G.FirstRunGuide = function FirstRunGuide(props) {
  const t = G.useT()
  const keyOf = (action) => {
    const entry = Array.isArray(G.SHORTCUTS) ? G.SHORTCUTS.find((item) => item.action === action) : null
    return entry === undefined || entry === null ? '' : G.shortcutKeyText(entry)
  }
  const card = (id, icon, title, desc, keyHint, onClick) =>
    h(
      'button',
      { type: 'button', className: 'ide-firstrun-card', 'data-card': id, onClick },
      h('span', { className: 'ide-firstrun-card-icon' }, h(G.Icon, { name: icon, size: 18 })),
      h('span', { className: 'ide-firstrun-card-title' }, title),
      h('span', { className: 'ide-firstrun-card-desc' }, desc),
      keyHint === '' ? null : h('kbd', { className: 'ide-kbd' }, keyHint),
    )
  return h(
    'div',
    { className: 'ide-firstrun-wrap' },
    h(
      'div',
      { className: 'ide-firstrun' },
      h(
        G.IconButton,
        { className: 'ide-firstrun-close', title: t('onboarding.dismiss'), onClick: props.onDismiss },
        h(G.Icon, { name: 'close', size: 13 }),
      ),
      h(G.Seal, { size: 44 }),
      h('div', { className: 'ide-firstrun-title' }, t('onboarding.title')),
      h('div', { className: 'ide-firstrun-hint' }, t('onboarding.hint')),
      h(
        'div',
        { className: 'ide-firstrun-cards' },
        card('open', 'file', t('onboarding.open.title'), t('onboarding.open.desc'), keyOf('quickOpen'), props.onOpenFile),
        card('ai', 'code', t('onboarding.ai.title'), t('onboarding.ai.desc'), keyOf('insertSelectionRef'), props.onAi),
        card('shortcuts', 'keyboard', t('onboarding.shortcuts.title'), t('onboarding.shortcuts.desc'), keyOf('shortcuts'), props.onShortcuts),
      ),
    ),
  )
}

/** LSP 缺失引导：按平台给出安装位置、配置路径和可直接照抄的 JSON 片段。 */
G.LspGuideDialog = function LspGuideDialog(props) {
  const t = G.useT()
  const info = props.info !== null && typeof props.info === 'object' ? props.info : {}
  const mac = typeof G.isMacPlatform === 'function' && G.isMacPlatform() === true
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const language = String(info.language ?? '')
  const server = String(info.server ?? '')
  const command = String(info.command ?? '').trim() || server || 'language-server'
  const base = command.split(/[\\/]/).pop() || command
  const configPath = String(info.configPath ?? '')
  const bundled = info.kind === 'bundled'
  /* 渲染进程拿不到 Node 的 process.arch；不猜 Homebrew 前缀，macOS 示例用 PATH 里的命令名，安装说明同时列出两种前缀。 */
  const exampleCommand = win ? `C:\\Tools\\${base}.exe` : mac ? base : `/usr/local/bin/${base}`
  const snippet = JSON.stringify({ [language || 'language']: { command: exampleCommand } }, null, 2)
  const close = () => props.onClose?.()
  const copyPath = () => {
    try {
      if (configPath !== '' && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(configPath).then(
          () => { if (typeof G.refToast === 'function') G.refToast(t('lspGuide.copied'), 'ok') },
          () => { if (typeof G.refToast === 'function') G.refToast(t('ref.copyFailed'), 'err') },
        )
        return
      }
    } catch {
      /* ignore */
    }
    if (typeof G.refToast === 'function') G.refToast(t('lspGuide.noConfigPath'), 'err')
  }
  return h(
    'div',
    { className: 'ide-branch-dialog-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) close() } },
    h(
      'div',
      { className: 'ide-branch-dialog ide-lsp-guide', role: 'dialog', 'aria-modal': 'true', 'aria-label': t(info.unsupported === true ? 'lspGuide.titleUnsupported' : 'lspGuide.title'), onMouseDown: (event) => event.stopPropagation() },
      h(
        'div',
        { className: 'ide-branch-dialog-head' },
        h(G.Icon, { name: 'warn', size: 15 }),
        h('span', { style: { flex: '1 1 auto' } }, t(info.unsupported === true ? 'lspGuide.titleUnsupported' : 'lspGuide.title')),
        h(G.IconButton, { title: t('common.close'), onClick: close }, h(G.Icon, { name: 'close', size: 13 })),
      ),
      h(
        'div',
        { className: 'ide-lsp-guide-body' },
        h('div', { className: 'ide-lsp-guide-current' }, t('lspGuide.current', { language: info.label ? `${info.label} (${language})` : language })),
        info.unsupported === true
          ? h('div', { className: 'ide-lsp-guide-text' }, t('lspGuide.unsupported'))
          : [
              h('div', { key: 'missing', className: 'ide-lsp-guide-text' }, t(bundled ? 'lspGuide.missingBundled' : 'lspGuide.missing', { server })),
              bundled ? null : h('div', { key: 'install-step', className: 'ide-lsp-guide-step' }, t('lspGuide.install')),
              bundled ? null : h('div', { key: 'install-text', className: 'ide-lsp-guide-text' }, t(mac ? 'lspGuide.installMac' : win ? 'lspGuide.installWin' : 'lspGuide.installOther', { command })),
              h('div', { key: 'config-step', className: 'ide-lsp-guide-step' }, t(bundled ? 'lspGuide.configBundled' : 'lspGuide.config')),
              h('div', { key: 'config-path', className: 'ide-lsp-guide-text' }, t('lspGuide.configPath', { path: configPath || t('lspGuide.noConfigPath') })),
              h('pre', { key: 'snippet', className: 'ide-lsp-guide-code' }, snippet),
              h('div', { key: 'note', className: 'ide-lsp-guide-text' }, t(bundled ? 'lspGuide.configNoteBundled' : 'lspGuide.configNote')),
            ],
      ),
      h(
        'div',
        { className: 'ide-modal-foot' },
        info.unsupported === true ? null : h(G.Button, { onClick: copyPath }, t('lspGuide.copyPath')),
        h(G.Button, { onClick: close }, t('lspGuide.gotIt')),
      ),
    ),
  )
}

/** 面板小标题。 */
G.SectionHeader = function SectionHeader(props) {
  return h(
    'div',
    { className: 'ide-panel-head' },
    h('span', { className: 'ide-panel-head-title' }, props.title),
    props.children ?? null,
  )
}

/** 弹窗（Escape 关闭、焦点管理尽量贴近 Harness 风格）。 */
G.Modal = function Modal(props) {
  const [value, setValue] = useState(props.initialValue ?? '')
  const inputRef = useRef(null)
  useLayoutEffect(() => {
    if (inputRef.current !== null) {
      inputRef.current.focus()
      if (typeof inputRef.current.select === 'function') inputRef.current.select()
    }
  }, [])
  useEffect(() => {
    const onKey = (event) => {
      /* 中文等输入法确认候选时也会发 Escape；关掉弹窗会丢掉正在重命名的输入。 */
      if (event.isComposing === true || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        props.onCancel()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [value, props])
  return h(
    'div',
    { className: 'ide-modal-backdrop', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onCancel() } },
    h(
      'div',
      { className: 'ide-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
      h(
        'div',
        { className: 'ide-modal-head' },
        props.title,
        h(G.IconButton, { className: 'ide-modal-close', title: G.t('common.close'), onClick: props.onCancel }, h(G.Icon, { name: 'close', size: 14 })),
      ),
      h(
        'div',
        { className: 'ide-modal-body' },
        props.description ? h('div', { className: 'ide-hint' }, props.description) : null,
        props.children?.({ value, setValue, inputRef }) ??
          (props.multiline
            ? h('textarea', {
                className: 'ide-textarea',
                ref: inputRef,
                value,
                placeholder: props.placeholder,
                onChange: (event) => setValue(event.target.value),
              })
            : h('input', {
                className: 'ide-input',
                ref: inputRef,
                value,
                placeholder: props.placeholder,
                onChange: (event) => setValue(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && props.onSubmit !== undefined) {
                    if (G.isImeEnter(event)) return
                    event.preventDefault()
                    props.onSubmit(value)
                  }
                },
              })),
        props.error ? h('div', { className: 'ide-error-banner', style: { margin: 0 } }, props.error) : null,
      ),
      h(
        'div',
        { className: 'ide-modal-foot' },
        h(G.Button, { onClick: props.onCancel }, G.t('common.cancel')),
        props.secondary !== undefined && props.secondary !== null
          ? h(G.Button, { disabled: props.pending === true || props.secondary.disabled === true, onClick: () => props.secondary.onClick() }, props.secondary.label)
          : null,
        h(G.Button, { primary: true, disabled: props.pending, onClick: () => props.onSubmit(value) }, props.pending ? h(G.Spinner) : null, props.submitLabel ?? G.t('common.confirm')),
      ),
    ),
  )
}
