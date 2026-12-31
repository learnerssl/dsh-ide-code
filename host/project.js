/**
 * 项目：打开 / 新建 / 校验。只有这里登记过的目录，fs/git/terminal 才允许访问。
 */
import { realpathSync } from 'node:fs'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { ApiError, badRequest, missingArgument } from './context.js'
import { debugLog } from './dev.js'
import { assertNoWindowsReservedSegment } from './fs.js'
import { disposeTerminalsForRoot } from './terminal.js'

/** 工作区注册表路径与打开路径可能分隔符/尾斜杠不同；win32 大小写不敏感，macOS 以 realpath 实际大小写为准。 */
export function sameWorkspacePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left === '' || right === '') return false
  const win32 = process.platform === 'win32'
  const normalize = (value) => {
    const text = win32 ? value.replace(/\\/g, '/') : value
    return text.replace(/\/+$/u, '')
  }
  const a = normalize(left)
  const b = normalize(right)
  if (win32) return a.toLowerCase() === b.toLowerCase()
  if (process.platform === 'darwin') {
    /* APFS 可格式化为大小写敏感；realpath 归一到磁盘实际大小写，失败也不给不存在的路径开折叠后门。 */
    try {
      return realpathSync.native(a) === realpathSync.native(b)
    } catch {
      return a === b
    }
  }
  return a === b
}

async function describeDirectory(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') throw missingArgument('path')
  if (!isAbsolute(rawPath)) throw badRequest('path must be absolute')
  const absolute = resolve(rawPath)
  let canonical
  try {
    canonical = await realpath(absolute)
  } catch {
    throw new ApiError('not-found', `目录不存在：${absolute}`, 404)
  }
  const info = await stat(canonical)
  if (!info.isDirectory()) throw new ApiError('not-directory', `不是目录：${canonical}`, 400)
  return { canonical, info }
}

export function register(router, env) {
  router.method('project.open', async (body) => {
    const project = await env.projects.open(body.path)
    return project
  })

  router.method('project.validate', async (body) => {
    const { canonical, info } = await describeDirectory(body.path)
    const isGit = await stat(resolve(canonical, '.git')).then(() => true, () => false)
    return { root: canonical, name: canonical.split(sep).filter(Boolean).at(-1) ?? canonical, isGit, mtimeMs: info.mtimeMs }
  })

  router.method('project.create', async (body) => {
    if (typeof body.name !== 'string' || body.name.trim() === '') throw badRequest('项目名不能为空')
    if (/[\x00-\x1f<>:"|?*]/.test(body.name) || /[. ]$/.test(body.name)) throw badRequest('项目名包含非法字符')
    const name = body.name.trim()
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw badRequest('项目名包含非法字符')
    assertNoWindowsReservedSegment(name)
    if (typeof body.parent !== 'string' || !isAbsolute(body.parent)) throw badRequest('parent must be an absolute path')
    const { canonical: parentCanonical } = await describeDirectory(body.parent)
    const target = resolve(parentCanonical, name)
    const targetParent = dirname(target)
    const sameParent = process.platform === 'win32'
      ? targetParent.toLowerCase() === parentCanonical.toLowerCase()
      : targetParent === parentCanonical
    if (!sameParent) throw badRequest('项目名包含非法字符')
    try {
      await mkdir(target)
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'EEXIST') throw new ApiError('exists', '同名目录已存在', 409)
      throw error
    }
    return await env.projects.open(target)
  })

  router.method('project.list', async () => ({ projects: env.projects.list() }))

  router.method('project.forget', async (body) => {
    if (typeof body.root === 'string') {
      const canonical = env.projects.forget(body.root)
      /* 语言服务按项目常驻（intelephense 约 158MB / pyright 约 28MB），项目被忘记后
         不能再让它们挂着。动态 import 是为了避免与 lsp.js 形成加载顺序依赖。 */
      try {
        const lsp = await import('./lsp.js')
        lsp.dropSessions(canonical)
      } catch {
        /* lsp 模块不可用时忽略：收尾失败不影响项目本身被忘记 */
      }
      try {
        await disposeTerminalsForRoot(canonical)
      } catch {
        /* 终端收尾失败不影响项目本身被忘记 */
      }
    }
    return { projects: env.projects.list() }
  })

  /** 在 Host 上下文中惰性取服务（兼容 ctx.get 与属性两种访问方式）。 */
  function serviceOf(name) {
    const ctx = env.ctx
    if (ctx === null || ctx === undefined) return undefined
    try {
      if (typeof ctx.get === 'function') {
        const value = ctx.get(name)
        if (value !== undefined && value !== null) return value
      }
    } catch {
      /* 未注入时 ctx.get 可能抛错，继续尝试属性 */
    }
    try {
      return ctx[name]
    } catch {
      return undefined
    }
  }

  /** DSH 原生工作区列表（与经典模式同一份 workspaceRegistry 数据）。 */
  router.method('workspaces.list', async () => {
    const registry = serviceOf('workspaceRegistry')
    if (registry === undefined || registry === null || typeof registry.list !== 'function') {
      return { available: false, workspaces: [] }
    }
    let list = []
    try {
      list = registry.list()
    } catch {
      list = []
    }
    const workspaces = (Array.isArray(list) ? list : [])
      .map((item) => {
        const value = item !== null && typeof item === 'object' ? item : {}
        /* workspaceRegistry.list() 返回的是原始 Workspace 实体，没有 path；
           主目录由 environments.mainDirectory(defaultEnvironmentId) 派生（与 DSH 的 workspaceView 同口径）。 */
        let path = typeof value.path === 'string' ? value.path : ''
        const environments = registry.environments
        if (environments !== undefined && environments !== null
          && typeof environments.mainDirectory === 'function'
          && typeof value.defaultEnvironmentId === 'string' && value.defaultEnvironmentId !== '') {
          try {
            path = String(environments.mainDirectory(value.defaultEnvironmentId) ?? '')
          } catch {
            /* 环境不可用则保留原 path */
          }
        }
        return {
          id: typeof value.id === 'string' ? value.id : '',
          path,
          title: typeof value.title === 'string' && value.title !== '' ? value.title : '',
        }
      })
      .filter((item) => item.id !== '')
    return { available: true, workspaces }
  })

  /** 当前工作区的会话列表（标题/时间），复刻经典侧边栏的可见性规则：
   *  工作区 sessionIds 成员 → 排除归档 → 排除 subagent 子会话 → 隐藏 blank（空会话，当前会话除外）
   *  → 标题取自 sessionQuery.readTitleSnapshots / sessionTitle → 按更新时间倒序。 */
  router.method('workspaces.sessions', async (body) => {
    try {
      const controller = serviceOf('workspaceController')
      const registry = serviceOf('workspaceRegistry')
      const query = serviceOf('sessionQuery')
      const sessions = serviceOf('sessions')
      const titles = serviceOf('sessionTitle')

      let views = []
      let archivedSessionIds = []
      let source = 'controller'

      if (controller !== undefined && controller !== null && typeof controller.follow === 'function') {
        const abort = new AbortController()
        try {
          const iterator = controller.follow(abort.signal)[Symbol.asyncIterator]()
          const first = await iterator.next()
          try {
            await iterator.return?.()
          } catch {
            /* ignore */
          }
          const frame = first?.value
          if (frame !== null && typeof frame === 'object' && (frame.type === 'baseline' || frame.type === 'replace') && frame.value !== null && typeof frame.value === 'object') {
            if (Array.isArray(frame.value.items)) views = frame.value.items
            if (Array.isArray(frame.value.archivedSessionIds)) archivedSessionIds = frame.value.archivedSessionIds
          }
        } catch {
          views = []
        } finally {
          abort.abort()
        }
      }
      if (views.length === 0 && registry !== undefined && registry !== null && typeof registry.list === 'function') {
        source = 'registry'
        try {
          views = registry.list().map((item) => ({
            workspaceId: item.id,
            path: item.path,
            title: item.title,
            sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds : [],
          }))
        } catch {
          views = []
        }
      }

      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
      const path = typeof body.path === 'string' ? body.path : ''
      const currentSessionId = typeof body.currentSessionId === 'string' ? body.currentSessionId : ''
      const target = views.find((item) => (workspaceId !== '' ? item.workspaceId === workspaceId : sameWorkspacePath(item.path, path)))
      const membership = target !== undefined && Array.isArray(target.sessionIds) ? target.sessionIds.filter((id) => typeof id === 'string') : []
      const archivedSet = new Set(archivedSessionIds)

      /* 记录元信息：父子关系（subagent）与创建时间 */
      let records = []
      try {
        if (query !== undefined && query !== null && typeof query.listSessions === 'function') {
          records = await query.listSessions(new AbortController().signal)
        }
      } catch {
        records = []
      }
      const metaById = new Map()
      for (const record of Array.isArray(records) ? records : []) {
        if (record === null || typeof record !== 'object') continue
        const header = record.header !== null && typeof record.header === 'object' ? record.header : null
        const id = typeof header?.id === 'string' ? header.id : typeof record.id === 'string' ? record.id : ''
        if (id === '') continue
        const parentRaw = header?.parentSession ?? record.parentSession ?? record.parentSessionId ?? record.parentId
        const parent = typeof parentRaw === 'string' ? parentRaw : parentRaw !== null && typeof parentRaw === 'object' && typeof parentRaw.id === 'string' ? parentRaw.id : ''
        const depth = typeof header?.delegationDepth === 'number' ? header.delegationDepth : 0
        const createdAt = (() => {
          for (const value of [header?.createdAt, record.updatedAt, record.createdAt]) {
            if (typeof value === 'number' && Number.isFinite(value)) return value
            if (typeof value === 'string') {
              const parsed = Date.parse(value)
              if (Number.isFinite(parsed)) return parsed
            }
          }
          return 0
        })()
        metaById.set(id, { parent, depth, createdAt })
      }

      /* 标题：批量快照 → 逐个 readTitle → 会话服务兜底；记录哪些是"解析到了" */
      const titleById = new Map()
      const updatedAtById = new Map()
      const titleKnown = new Set()
      let titleError = ''
      let batchResolved = false
      /* 批量观察里被拒绝的会话（不存在/读失败）：既不是「有标题」，也不是「空会话」 */
      const titleRejected = new Set()
      try {
        if (query !== undefined && query !== null && typeof query.readTitleSnapshots === 'function' && membership.length > 0) {
          const snapshots = await query.readTitleSnapshots(membership, new AbortController().signal)
          /* DSH 0.4 返回 [{ sessionId, status, value: { session, title? } }]；0.3 返回以 id 为键的 map。
             只按 map 处理时数组上取不到任何项，批量结果零命中→退化成逐会话 readTitle（N+1 次读），
             且 rejected 会被当成空会话隐藏。两种形状都接受。 */
          if (Array.isArray(snapshots) && snapshots.length > 0) {
            batchResolved = true
            for (const result of snapshots) {
              if (result === null || typeof result !== 'object') continue
              const id = typeof result.sessionId === 'string' ? result.sessionId : ''
              if (id === '') continue
              if (result.status === 'rejected') {
                titleRejected.add(id)
                continue
              }
              const snapshot = result.value ?? null
              if (snapshot === null || snapshot === undefined) continue
              titleKnown.add(id)
              if (typeof snapshot.title === 'string') titleById.set(id, snapshot.title)
              const updated = typeof snapshot.updatedAt === 'number'
                ? snapshot.updatedAt
                : (typeof snapshot.session?.updatedAt === 'number' ? snapshot.session.updatedAt : undefined)
              if (updated !== undefined) updatedAtById.set(id, updated)
            }
          } else if (snapshots !== null && typeof snapshots === 'object' && Object.keys(snapshots).length > 0) {
            batchResolved = true
            for (const id of membership) {
              const snapshot = snapshots[id] ?? snapshots.get?.(id)
              if (snapshot === null || snapshot === undefined) continue
              titleKnown.add(id)
              if (typeof snapshot.title === 'string') titleById.set(id, snapshot.title)
              if (typeof snapshot.updatedAt === 'number') updatedAtById.set(id, snapshot.updatedAt)
            }
          }
        }
      } catch (error) {
        titleError = error instanceof Error ? error.message : String(error)
      }
      if (titleKnown.size === 0 && batchResolved !== true && query !== undefined && query !== null && typeof query.readTitle === 'function') {
        for (const id of membership) {
          try {
            const snapshot = await query.readTitle(id, new AbortController().signal)
            if (snapshot === null || snapshot === undefined) continue
            titleKnown.add(id)
            if (typeof snapshot.title === 'string') titleById.set(id, snapshot.title)
            if (typeof snapshot.updatedAt === 'number') updatedAtById.set(id, snapshot.updatedAt)
          } catch (error) {
            titleError = titleError === '' ? (error instanceof Error ? error.message : String(error)) : titleError
          }
        }
      }
      for (const id of membership) {
        if (titleById.get(id) !== undefined && titleById.get(id) !== '') continue
        try {
          if (sessions !== undefined && sessions !== null && typeof sessions.get === 'function') {
            const session = sessions.get(id)
            if (session !== null && session !== undefined) {
              if (titles !== undefined && titles !== null && typeof titles.get === 'function') {
                const snapshot = titles.get(session)
                if (snapshot !== null && snapshot !== undefined && typeof snapshot.title === 'string') titleById.set(id, snapshot.title)
              }
              if (titleById.get(id) === undefined && typeof session.title === 'string') titleById.set(id, session.title)
              if (updatedAtById.get(id) === undefined && typeof session.updatedAt === 'number') updatedAtById.set(id, session.updatedAt)
            }
          }
        } catch {
          /* ignore */
        }
      }

      const rows = []
      for (const id of membership) {
        if (archivedSet.has(id)) continue
        const meta = metaById.get(id)
        if (meta !== undefined && (meta.parent !== '' || meta.depth > 0)) continue
        const title = titleById.get(id) ?? ''
        const known = titleKnown.has(id)
        // blank 会话不会出现在标题快照结果里：批量解析成功但缺少该项 = blank；当前会话例外
        const blank = (known && title.trim() === '') || (batchResolved && !known && !titleRejected.has(id))
        if (blank && id !== currentSessionId) continue
        rows.push({
          id,
          title,
          updatedAt: updatedAtById.get(id) ?? meta?.createdAt ?? 0,
        })
      }
      rows.sort((a, b) => b.updatedAt - a.updatedAt)

      debugLog(`sessions path=${path} membership=${membership.length} visible=${rows.length} titleKnown=${titleKnown.size} batch=${batchResolved} titleError=${titleError === '' ? '-' : titleError.slice(0, 120)} rows=${rows.map((row) => `${row.id.slice(8, 12)}:${String(row.title).slice(0, 10)}`).join('|')}`)
      return {
        available: true,
        source: source + '+membership',
        workspaceId: target !== undefined && typeof target.workspaceId === 'string' ? target.workspaceId : workspaceId,
        title: target !== undefined && typeof target.title === 'string' ? target.title : '',
        path: target !== undefined && typeof target.path === 'string' ? target.path : path,
        sessionIds: membership,
        archivedSessionIds,
        sessions: rows,
        groups: [{ workspaceId: target !== undefined && typeof target.workspaceId === 'string' ? target.workspaceId : workspaceId, title: target !== undefined && typeof target.title === 'string' ? target.title : '', path: target !== undefined && typeof target.path === 'string' ? target.path : path, sessions: rows }],
        debug: { membership: membership.length, visible: rows.length, archived: archivedSessionIds.length, records: Array.isArray(records) ? records.length : 0 },
      }
    } catch (error) {
      return { available: false, error: error instanceof Error ? error.message : String(error), sessions: [], groups: [], sessionIds: [], archivedSessionIds: [] }
    }
  })

  /** 新建工作区时的默认目录（用于选择器起点）。 */
  router.method('workspaces.defaultDirectory', async () => {
    let directory = ''
    try {
      const working = serviceOf('workingDirectory')
      if (working !== undefined && working !== null && typeof working.defaultDirectory === 'string') directory = working.defaultDirectory
    } catch {
      directory = ''
    }
    if (directory === '') {
      try {
        directory = (await import('node:os')).homedir()
      } catch {
        directory = ''
      }
    }
    return { directory }
  })

  router.method('project.home', async () => {
    const home = (await import('node:os')).homedir()
    return { home }
  })
}
