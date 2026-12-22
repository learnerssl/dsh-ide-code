/**
 * Git 子进程环境：剔除会重定向仓库/index/对象的继承变量。
 *
 * 宿主从 GUI 或另一个 Git 上下文启动时，process.env 可能带入 GIT_DIR / GIT_WORK_TREE 等；
 * 不剔除时，UI 里的 commit/add 或 ls-files 会静默指向另一个仓库或外部 index。
 * 所有 git 调用（host/git.js、host/turns.js、host/fs.js、host/code.js）统一走这里，
 * 保证显式 root 真正决定目标仓库。
 */
const GIT_REDIRECT_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]

export function gitEnv() {
  const env = { ...process.env }
  for (const key of GIT_REDIRECT_KEYS) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '1'
  env.LC_ALL = 'C'
  return env
}
