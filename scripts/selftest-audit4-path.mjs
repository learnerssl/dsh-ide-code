import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep, win32 } from 'node:path'
import vm from 'node:vm'

// 抽取被测源码，剥掉静态 import/export，把 readdir 换成注入的假实现。
const src = readFileSync(new URL('../host/path-identity.js', import.meta.url), 'utf8')
const code = src
  .split('\n')
  .filter((line) => !/^\s*import\b/.test(line))
  .map((line) => line.replace(/^export\s+/, ''))
  .join('\n')

let passed = 0

async function runCases(label, pathApi, separator, root, outside, outsideShort) {
  // 假磁盘：项目根下存在小写 ..env 与 README.md。
  const disk = { [root]: ['..env', 'README.md'] }
  const readdir = async (dir) => {
    const items = disk[dir]
    if (items === undefined) {
      const err = new Error(`ENOENT: ${dir}`)
      err.code = 'ENOENT'
      throw err
    }
    return items
  }
  const sandbox = {
    readdir,
    isAbsolute: pathApi.isAbsolute,
    join: pathApi.join,
    relative: pathApi.relative,
    sep: separator,
  }
  vm.runInNewContext(code, sandbox)
  const canonicalProjectPath = sandbox.canonicalProjectPath
  assert.equal(typeof canonicalProjectPath, 'function', `${label}: 未能从源码抽取 canonicalProjectPath`)

  const cases = [
    [
      '项目内首段以 .. 开头的文件名应归一到磁盘真实大小写',
      root,
      pathApi.join(root, '..ENV'),
      pathApi.join(root, '..env'),
    ],
    ['越界绝对路径应原样返回', root, outside, outside],
    ['越界 ../x 应原样返回', root, outsideShort, outsideShort],
  ]
  for (const [name, caseRoot, absolute, expected] of cases) {
    const actual = await canonicalProjectPath(caseRoot, absolute)
    assert.equal(actual, expected, `[${label}] ${name}: 期望 ${expected}，实得 ${actual}`)
    passed += 1
  }
}

const nativeRoot = join(sep === '\\' ? 'C:\\' : '/', 'proj')
await runCases('native', { isAbsolute, join, relative }, sep, nativeRoot, join(sep === '\\' ? 'C:\\' : '/', 'elsewhere'), join(sep === '\\' ? 'C:\\' : '/', 'x'))
await runCases('win32', win32, '\\', 'C:\\proj', 'C:\\elsewhere', 'C:\\x')

console.log(`PASS ${passed}`)
