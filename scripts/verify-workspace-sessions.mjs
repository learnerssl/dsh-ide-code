#!/usr/bin/env node
/**
 * 离线验证 host/project.js 的 workspaces.sessions 可见性规则：
 * 正常列表、标题服务异常时不丢列表、新建 blank 会话作为当前会话可见。
 * 使用自建临时数据（不依赖本机 ~/.dsh 的真实工作区），可移植到任意机器/CI。
 * 用法：node scripts/verify-workspace-sessions.mjs
 */
import { register } from '../host/project.js'

const TARGET = '/repo'
const WORKSPACE_ID = 'ws-fixture'
const NEW_ID = 'session-newblank-0000'
const sessions = [
  { id: 'session-a', title: 'Alpha' },
  { id: 'session-b', title: 'Beta' },
  { id: 'session-c', title: 'Gamma' },
  { id: 'session-archived', title: 'Archived' },
  { id: 'session-child', title: 'Child' },
  { id: 'session-blank', title: '' },
]
const workspaces = [{ workspaceId: WORKSPACE_ID, path: TARGET, title: 'Repo', sessionIds: ['session-a', 'session-b', 'session-c', 'session-archived', 'session-child', 'session-blank'] }]
const archivedSessionIds = ['session-archived']
const cache = new Map(sessions.map((item, index) => [item.id, { title: item.title, updatedAt: 1000 + index }]))

function makeRouter(workspaceList, { failTitles = false } = {}) {
  const router = { methods: new Map(), method(name, fn) { router.methods.set(name, fn) } }
  const records = sessions.map((item) => ({ header: { id: item.id, cwd: TARGET, createdAt: cache.get(item.id).updatedAt, parentSession: item.id === 'session-child' ? 'session-a' : undefined } }))
  const env = {
    projects: {},
    ctx: {
      get(name) {
        if (name === 'workspaceController') {
          return {
            async *follow() {
              yield { type: 'baseline', value: { items: workspaceList, archivedSessionIds, pinnedSessionIds: [] } }
            },
          }
        }
        if (name === 'workspaceRegistry') return { list: () => [] }
        if (name === 'sessionQuery') {
          return {
            listSessions: async () => records,
            async readTitleSnapshots(ids) {
              if (failTitles) throw new Error('simulated title failure')
              const out = {}
              for (const id of ids) {
                const entry = cache.get(id)
                if (entry === undefined || entry.title === '') continue
                out[id] = entry
              }
              return out
            },
            async readTitle(id) {
              if (failTitles) throw new Error('simulated title failure')
              return cache.get(id)
            },
          }
        }
        if (name === 'sessions') return { get: () => undefined }
        if (name === 'sessionTitle') return { get: () => undefined }
        return undefined
      },
    },
  }
  register(router, env)
  return router
}

let allOk = true

const router = makeRouter(workspaces)
const value = await router.methods.get('workspaces.sessions')({ path: TARGET, currentSessionId: '' })
const titles = (value.sessions ?? []).map((row) => row.title).sort()
const ok1 = JSON.stringify(titles) === JSON.stringify(['Alpha', 'Beta', 'Gamma'])
allOk = allOk && ok1
console.log(`normal    rows=${titles.length} expect=3 ${ok1 ? 'PASS' : 'FAIL'}`)
if (!ok1) console.log(' got=', JSON.stringify(titles))

/* Windows 下同一目录可能以不同大小写/分隔符出现在项目根与工作区注册表里，仍须命中同一工作区。 */
const winWorkspaces = workspaces.map((workspace) => ({ ...workspace, path: 'C:\\Repo' }))
const savedPlatform = process.platform
let winValue
try {
  Object.defineProperty(process, 'platform', { value: 'win32' })
  winValue = await makeRouter(winWorkspaces).methods.get('workspaces.sessions')({ path: 'c:/repo/', currentSessionId: '' })
} finally {
  Object.defineProperty(process, 'platform', { value: savedPlatform })
}
const winTitles = (winValue?.sessions ?? []).map((row) => row.title).sort()
const okWin = JSON.stringify(winTitles) === JSON.stringify(['Alpha', 'Beta', 'Gamma']) && winValue?.workspaceId === WORKSPACE_ID
allOk = allOk && okWin
console.log(`win-path  rows=${winTitles.length} expect=3 ${okWin ? 'PASS Windows 路径归一后命中工作区' : 'FAIL'}`)
if (!okWin) console.log(' got=', JSON.stringify(winTitles))

const failValue = await makeRouter(workspaces, { failTitles: true }).methods.get('workspaces.sessions')({ path: TARGET, currentSessionId: '' })
const failCount = (failValue.sessions ?? []).length
// 标题失败时无法判断 blank，列表不能丢：除归档/子会话外全部保留（含 blank）
const ok2 = failCount === 4
allOk = allOk && ok2
console.log(`failover  rows=${failCount} expect=4 ${ok2 ? 'PASS 标题异常时不丢列表' : 'FAIL'}`)

const newWorkspaces = workspaces.map((workspace) => ({ ...workspace, sessionIds: [...workspace.sessionIds, NEW_ID] }))
const newRows = (await makeRouter(newWorkspaces).methods.get('workspaces.sessions')({ path: TARGET, currentSessionId: NEW_ID })).sessions ?? []
const ok3 = newRows.length === 4 && newRows.some((row) => row.id === NEW_ID)
allOk = allOk && ok3
console.log(`new-session rows=${newRows.length} expect=4 ${ok3 ? 'PASS blank 当前会话可见' : 'FAIL'}`)

if (allOk) console.log('\nALL PASS')
process.exit(allOk ? 0 : 1)
