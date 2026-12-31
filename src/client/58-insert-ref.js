/**
 * 58-insert-ref：把系统剪贴板里的文件粘贴进对话输入框时，插入 `@相对路径` 引用。
 *
 * 浏览器/Electron 的剪贴板只给 File 内容、不给磁盘路径，所以流程是：
 * File → 名称/size/sha256 → Host(fs.matchFiles) 在项目内匹配同名同内容文件 → 插入 @引用。
 * 图片保持 DSH 默认的附件行为（不拦截）。
 */

/** 轻量提示条（复用 drag-ref 的观感）。 */
G.refToast = function refToast(text, kind) {
  try {
    /* 挂在 IDE 覆盖层内：退出 IDE 时覆盖层销毁，提示条立即随之消失，不残留到经典模式。 */
    const parent = typeof document.querySelector === 'function'
      ? (document.querySelector('.ide-overlay-root') ?? document.body)
      : document.body
    let host = document.getElementById('ide-ref-toast')
    if (host === null) {
      host = document.createElement('div')
      host.id = 'ide-ref-toast'
      host.style.cssText = 'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:2147483000;max-width:70vw;padding:7px 14px;border-radius:999px;font:12px/1.5 system-ui,sans-serif;box-shadow:0 6px 20px rgba(16,24,40,.18);pointer-events:none;white-space:pre-wrap;-webkit-app-region:none'
      parent.appendChild(host)
    } else if (host.parentNode !== parent) {
      parent.appendChild(host)
    }
    /* 覆盖层里居中在右侧主区（编辑器 + AI 面板），不是整个窗口；经典模式无主区时回落视口中心。 */
    const mainRow = typeof document.querySelector === 'function' ? document.querySelector('.ide-main-row') : null
    const rect = mainRow !== null && mainRow !== undefined && typeof mainRow.getBoundingClientRect === 'function' ? mainRow.getBoundingClientRect() : null
    host.style.left = rect !== null && rect !== undefined && rect.width > 0 ? `${Math.round(rect.left + rect.width / 2)}px` : '50%'
    host.textContent = String(text)
    host.style.background = kind === 'err' ? 'rgba(180,35,24,.92)' : kind === 'ok' ? 'rgba(6,118,71,.92)' : 'rgba(28,30,38,.92)'
    host.style.color = '#fff'
    host.setAttribute('role', kind === 'err' ? 'alert' : 'status')
    host.setAttribute('aria-live', kind === 'err' ? 'assertive' : 'polite')
    clearTimeout(G.refToast.timer)
    G.refToast.timer = window.setTimeout(() => {
      if (host.parentNode !== null) host.parentNode.removeChild(host)
    }, 3200)
  } catch {
    /* ignore */
  }
}

/** 把相对路径变成 @ 引用文本（含空格的路径加引号）。 */
G.mentionOfPath = function mentionOfPath(path) {
  const raw = String(path ?? '')
  /* 只有 Windows 才把反斜杠当分隔符；macOS/Linux 文件名可含字面反斜杠，不能改。 */
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  const rel = win ? raw.replace(/\\/g, '/') : raw
  if (rel === '') return ''
  /* 只有空格/引号/控制字符才需要加引号；字面反斜杠（macOS/Linux 合法文件名）本身不触发，
     一旦加引号才用 JSON 转义其中的引号/反斜杠/控制字符。 */
  const needsQuote = /\s/u.test(rel) || /["\u0000-\u001f]/u.test(rel)
  return needsQuote ? `@"${JSON.stringify(rel).slice(1, -1)}"` : `@${rel}`
}

/** 两个工作区路径是否指向同一目录（只有 Windows 大小写不敏感，尾斜杠不算差异）。 */
G.sameWorkspacePath = function sameWorkspacePath(left, right) {
  const win = typeof G.isWindowsPlatform === 'function' && G.isWindowsPlatform() === true
  /* 宿主已用 realpath 规范化项目根；macOS APFS 可区分大小写，不能对 macOS 折叠大小写。 */
  const norm = (value) => {
    const text = String(value ?? '').trim()
    const path = (win ? text.replace(/\\/g, '/') : text).replace(/\/+$/u, '')
    return win ? path.toLowerCase() : path
  }
  const a = norm(left)
  const b = norm(right)
  if (a === '' || b === '') return false
  return a === b
}

/** 选区引用附带当前编辑器缓冲里的文本，未保存修改也能准确交给 AI；超长截断。 */
G.selectionContextText = function selectionContextText(reference, text) {
  const prefix = String(reference ?? '')
  const raw = String(text ?? '').replace(/\r\n?/gu, '\n')
  if (raw.trim() === '') return prefix
  const limit = 4000
  const body = raw.length > limit ? raw.slice(0, limit) : raw
  const longestRun = Math.max(0, ...(body.match(/`+/gu) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  const truncated = raw.length > limit ? G.t('ctx.selectionTruncated', { limit, total: raw.length }) : ''
  return `${prefix.trimEnd()}\n${truncated}${fence}text\n${body}\n${fence}\n`
}

/** 把 Problems 快照压成引用给 AI 的纯文本：错误优先、带 @文件与行列、最多 50 条。 */
G.problemsContextText = function problemsContextText(problems, onlyPath) {
  if (problems === null || typeof problems !== 'object') return ''
  const entries = []
  for (const [path, entry] of Object.entries(problems)) {
    if (typeof onlyPath === 'string' && onlyPath !== '' && path !== onlyPath) continue
    const items = Array.isArray(entry?.items) ? entry.items : []
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      entries.push({
        path,
        line: Number(item.line) || 1,
        column: Number(item.column) || 1,
        severity: Number(item.severity),
        message: String(item.message ?? '').replace(/\s+/gu, ' ').trim(),
      })
    }
  }
  if (entries.length === 0) return ''
  const rank = (severity) => (severity === 1 ? 0 : severity === 0 ? 1 : 2)
  const label = (severity) => (severity === 1 ? 'error' : severity === 0 ? 'warning' : 'info')
  entries.sort((a, b) => (rank(a.severity) - rank(b.severity)) || a.path.localeCompare(b.path) || (a.line - b.line) || (a.column - b.column))
  const shown = entries.slice(0, 50)
  const lines = shown.map((item) => `${G.mentionOfPath(item.path)} L${item.line}:${item.column} [${label(item.severity)}] ${item.message}`)
  const hidden = entries.length - shown.length
  if (hidden > 0) lines.push(G.t('ctx.problemsMore', { count: hidden }))
  return `${lines.join('\n')}\n`
}

/** 终端选区 → 对话上下文：只取选中文本（调用方保证非空），保留缩进，超出 20000 字符截断并标注。 */
G.terminalContextText = function terminalContextText(selection) {
  const raw = String(selection ?? '').replace(/\r\n?/gu, '\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/gu, '')
  if (raw.trim() === '') return ''
  let body = raw
  let truncated = ''
  if (body.length > 20000) {
    truncated = G.t('ctx.terminalTruncated', { limit: 20000, total: body.length })
    body = body.slice(0, 20000)
  }
  const longestRun = Math.max(0, ...(body.match(/`+/gu) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${G.t('ctx.terminalHeading')}${truncated}${fence}text\n${body}\n${fence}\n`
}

/**
 * 最近一次任务的终端缓冲区末尾 → 对话上下文。
 * 只把命令名、标签和末尾输出交给 AI，不判断任务是否成功，也不自动发送。
 */
G.terminalTaskOutputContext = function terminalTaskOutputContext(task, output, status) {
  const command = task !== null && typeof task === 'object' && typeof task.id === 'string' ? task.id.replace(/[\r\n]+/g, ' ').trim() : ''
  if (command === '') return ''
  const label = typeof task.label === 'string' && task.label.trim() !== '' ? task.label.trim() : command
  const raw = String(output ?? '')
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001B[@-_]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
  if (raw.trim() === '') return ''
  const limit = 12000
  let body = raw
  let truncated = ''
  if (body.length > limit) {
    truncated = G.t('ctx.taskOutputTruncated', { limit, total: body.length })
    body = body.slice(-limit)
  }
  const longestRun = Math.max(0, ...(body.match(/`+/gu) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  const title = label === command ? G.t('ctx.taskTitleCommand', { command }) : G.t('ctx.taskTitleLabel', { label, command })
  let stateText = ''
  if (status !== null && typeof status === 'object') {
    if (status.started === false) stateText = G.t('ctx.taskStateQueued')
    else if (status.exited !== true) stateText = G.t('ctx.taskStateRunning')
    else if (Number.isInteger(status.exitCode)) stateText = G.t('ctx.taskExitCode', { code: status.exitCode })
    else stateText = G.t('ctx.taskStateNoCode')
  }
  return `${G.t('ctx.taskOutputHeading')}${title}\n${stateText}${truncated}${fence}text\n${body}\n${fence}\n`
}

/** 取文件 sha256（hex）。 */
G.sha256OfFile = async function sha256OfFile(file) {
  const buffer = await file.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 让当前对话输入框短暂高亮，提示内容已插入。 */
G.flashComposer = function flashComposer() {
  try {
    const editor = document.querySelector('[data-conversation-region="composer"] [contenteditable="true"]') || document.querySelector('[data-conversation-region="composer"]')
    if (editor === null) return false
    editor.classList.remove('ide-composer-attention')
    void editor.offsetWidth
    editor.classList.add('ide-composer-attention')
    clearTimeout(G.flashComposer.timer)
    G.flashComposer.timer = window.setTimeout(() => editor.classList.remove('ide-composer-attention'), 1400)
    return true
  } catch {
    return false
  }
}

/** 聚焦当前对话输入框。 */
G.focusComposer = function focusComposer() {
  try {
    const editor = document.querySelector('[data-conversation-region="composer"] [contenteditable="true"]') || document.querySelector('[data-conversation-region="composer"]')
    if (editor === null) return false
    editor.focus()
    /* 容器命中（composer 是 div 而非可编辑子节点）时 focus() 是空操作，不能报告已聚焦 */
    return editor.contains(document.activeElement)
  } catch {
    return false
  }
}

/** 把文本插入当前对话输入框：优先官方 input 服务，失败退回 contenteditable 插入。 */
G.insertIntoComposer = function insertIntoComposer(text) {
  if (typeof text !== 'string' || text === '') return false
  try {
    const sessionEl = document.querySelector('[data-conversation-session]')
    const sessionId = sessionEl === null ? '' : String(sessionEl.getAttribute('data-conversation-session') ?? '')
    const sessions = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('sessions')
    const conversation = G.ctx === null || G.ctx === undefined ? undefined : G.ctx.get('conversation')
    if (sessionId !== '' && sessions !== undefined && conversation !== undefined && typeof sessions.scope === 'function') {
      const actx = sessions.scope(sessionId)
      if (actx !== undefined) {
        const input = conversation.input.for(actx)
        const snapshot = input?.state?.getSnapshot?.()
        if (snapshot !== undefined && input !== null && input !== undefined) {
          const end = String(snapshot.draft ?? '').length
          let offset = end
          try {
            if (typeof input.caretSpan === 'function') {
              const caret = input.caretSpan()
              const caretEnd = caret ? Number(caret.end) : NaN
              if (Number.isFinite(caretEnd)) offset = Math.min(Math.max(0, caretEnd), end)
            }
          } catch {
            /* ignore */
          }
          const span = { start: offset, end: offset, draftRev: snapshot.draftRev }
          if (typeof input.insertText === 'function' && input.insertText(text, span) === true) {
            G.flashComposer()
            return true
          }
          const refText = text.replace(/^@/, '')
          const pathLike = text.startsWith('@') || /[\\/]/.test(refText) || /\.[A-Za-z0-9_]+$/.test(refText)
          if (typeof input.insertReference === 'function' && pathLike) {
            const mention = G.mentionOfPath(refText)
            if (mention !== '' && input.insertReference({ source: 'reference', ref: mention, label: refText, appearance: 'file', clipboardText: mention }, span) === true) {
              G.flashComposer()
              return true
            }
          }
        }
      }
    }
  } catch {
    /* fall through */
  }
  try {
    const editor = document.querySelector('[data-conversation-region="composer"] [contenteditable="true"]') || document.querySelector('[data-conversation-region="composer"]')
    if (editor === null) return false
    editor.focus()
    /* execCommand 会落到当前焦点元素：聚焦失败时退回输入框就会把 @路径 写进 Monaco 等编辑器 */
    if (!editor.contains(document.activeElement)) return false
    if (document.execCommand('insertText', false, text)) {
      G.flashComposer()
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}

/**
 * Git 提交区的 AI 提示词：只带仓库与已暂存文件范围，不把未暂存改动混进来。
 * 不自动发送、不自动暂存/提交/改文件。
 */
G.aiCommitPrompt = function aiCommitPrompt(kind, repoPath, files) {
  const list = (Array.isArray(files) ? files : []).map((item) => String(item ?? '')).filter((item) => item !== '')
  if (list.length === 0) return ''
  const scope = G.t('ai.commitScope', { repo: String(repoPath ?? ''), count: list.length, list: list.map((path) => `- ${path}`).join('\n') })
  if (kind === 'commit-message') {
    return G.t('ai.commitMessagePrompt', { scope })
  }
  return G.t('ai.reviewStagedPrompt', { scope })
}

/** Git 冲突弹窗的 AI 提示词：只给仓库和冲突文件路径，不自动解冲突、暂存或提交。 */
G.aiConflictPrompt = function aiConflictPrompt(repoPath, filePath) {
  const file = String(filePath ?? '').trim()
  if (file === '') return ''
  return G.t('ai.conflictPrompt', { repo: String(repoPath ?? ''), file })
}

/**
 * 安装「粘贴文件 → @引用」监听。
 * @param {object} ctx client 根 context
 * @returns {() => void} 卸载器
 */
G.installChatFilePaste = function installChatFilePaste(ctx) {
  if (typeof document === 'undefined') return () => {}
  let disposed = false

  const handleFiles = async (files) => {
    const list = Array.from(files)
    if (list.length === 0) return
    const root = typeof G.projectRoot === 'string' ? G.projectRoot : ''
    if (root === '') {
      G.refToast(G.t('ref.noWorkspace'), 'err')
      return
    }
    const payloads = []
    for (const file of list) {
      try {
        payloads.push({ name: file.name !== '' ? file.name : 'file', size: file.size, sha256: await G.sha256OfFile(file) })
      } catch {
        /* 读取失败的文件跳过 */
      }
    }
    if (disposed) return
    if (G.projectRoot !== root) {
      G.refToast(G.t('ref.workspaceSwitched'), 'err')
      return
    }
    if (payloads.length === 0) {
      G.refToast(G.t('ref.readFailed'), 'err')
      return
    }
    let matches = []
    try {
      const result = await G.api('fs.matchFiles', { root, files: payloads })
      matches = Array.isArray(result?.matches) ? result.matches : []
    } catch (error) {
      G.refToast(G.t('ref.matchFailed', { error: G.errorText(error) }), 'err')
      return
    }
    if (disposed) return
    if (G.projectRoot !== root) {
      G.refToast(G.t('ref.workspaceSwitched'), 'err')
      return
    }
    const refs = []
    const missing = []
    for (const match of matches) {
      if (typeof match?.path === 'string' && match.path !== '') refs.push(G.mentionOfPath(match.path))
      else missing.push(String(match?.name ?? ''))
    }
    if (refs.length > 0) {
      /* 逐个插入：合成一整串传进去时，路径识别分支会把它当「一个路径」解析，
         多个引用就既不是合法 mention 也拿不到各自的 chip。 */
      const inserted = refs.filter((ref) => G.insertIntoComposer(`${ref} `) === true).length
      if (inserted === refs.length) G.refToast(G.t('ref.insertedFiles', { n: refs.length }), 'ok')
      else if (inserted === 0) G.refToast(G.t('ref.insertFailed'), 'err')
      else G.refToast(G.t('ref.insertedPartial', { n: inserted, m: refs.length - inserted }), 'err')
    }
    if (missing.length > 0) {
      G.refToast(G.t('ref.notInWorkspace', { names: missing.join(G.t('common.listSep')) }), 'err')
    }
  }

  const onPaste = (event) => {
    const files = event.clipboardData === null || event.clipboardData === undefined ? undefined : event.clipboardData.files
    if (files === undefined || files === null || files.length === 0) return
    const target = event.target
    const inConversation = target instanceof Element && (target.closest('[data-conversation-region="composer"]') !== null || target.closest('[data-conversation-content]') !== null)
    if (!inConversation) return
    /* 没打开项目时插不进引用：必须放行给 DSH 原生附件处理，否则经典模式里非图片文件粘贴被吞成一条报错。 */
    if (typeof G.projectRoot !== 'string' || G.projectRoot === '') return
    const list = Array.from(files)
    /* 含图片时整次粘贴保留 DSH 默认附件行为；只有纯非图片文件才转成引用。 */
    if (list.some((file) => typeof file.type === 'string' && file.type.startsWith('image/'))) return
    event.preventDefault()
    event.stopPropagation()
    void handleFiles(list)
  }

  document.addEventListener('paste', onPaste, true)
  return () => {
    disposed = true
    document.removeEventListener('paste', onPaste, true)
  }
}
