/**
 * 聚焦自检：macOS 大小写敏感卷不得无条件折叠路径（workspace 比较与写锁键）。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { sameWorkspacePath } from '../host/project.js'
import { withPathLock } from '../host/write-lock.js'

const root = '/Users'
assert.equal(sameWorkspacePath(root, `${root}/`), true)
assert.equal(sameWorkspacePath(root, root), true)
assert.equal(sameWorkspacePath('', root), false)
assert.equal(sameWorkspacePath(root, ''), false)
assert.equal(sameWorkspacePath(null, root), false)

/* 不存在的路径：realpath 失败时只比较精确归一化串，不退回小写折叠（APFS 敏感卷同此路径） */
assert.equal(sameWorkspacePath('/Users/NoSuchRepo-AbC', '/users/nosuchrepo-abc'), false)
assert.equal(sameWorkspacePath('/Users/NoSuchRepo-AbC', '/Users/NoSuchRepo-AbC/'), true)
console.log('ok   sameWorkspacePath（realpath 归一，失败不折叠）')

/* 写锁键：不存在的大小写不同路径在 darwin 上必须是两个独立键，否则并发任务会被串行化死锁 */
if (process.platform === 'darwin') {
  const upper = join('/tmp', 'dsh-casefold-probe-ABC', 'file.txt')
  const lower = upper.replace('-ABC', '-abc')
  let entered = 0
  const release = []
  const wait = (path) => withPathLock(path, () => new Promise((done) => {
    entered += 1
    release.push(done)
  }))
  const first = wait(upper)
  const second = wait(lower)
  for (let i = 0; i < 50 && entered < 2; i += 1) await new Promise((r) => setTimeout(r, 5))
  assert.equal(entered, 2, '大小写不同的不存在路径应各自持锁')
  release.forEach((done) => done())
  await Promise.all([first, second])
  console.log('ok   withPathLock（darwin 不折叠大小写键）')
} else {
  console.log('skip withPathLock（仅 darwin）')
}
