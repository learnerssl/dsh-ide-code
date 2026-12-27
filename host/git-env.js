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
  /* 命名空间会把 refs 写进 GIT_NAMESPACE，提交看似成功却脱离当前分支。 */
  'GIT_NAMESPACE', 'GIT_PREFIX',
  /* GIT_CONFIG* 可注入 core.worktree/index 配置；GIT_ASKPASS 会绕过 GIT_TERMINAL_PROMPT=0 拉弹窗。 */
  'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_ASKPASS',
  /* 仓库发现边界也能改变 rev-parse --show-toplevel 的结果，把真实仓库误判成非仓库。 */
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]

export function gitEnv() {
  const env = { ...process.env }
  for (const key of GIT_REDIRECT_KEYS) delete env[key]
  for (const key of Object.keys(env)) {
    /* GIT_CONFIG_PARAMETERS / GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM 与 *_KEY_/*_VALUE_ 同样
       可注入 core.worktree / core.hooksPath / core.sshCommand，必须一并剔除；
       GIT_CONFIG_NOSYSTEM 只是禁用系统配置，保留。 */
    if (key.startsWith('GIT_CONFIG_') && key !== 'GIT_CONFIG_NOSYSTEM') delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '1'
  env.LC_ALL = 'C'
  return env
}
