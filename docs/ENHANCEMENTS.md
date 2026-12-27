# 本分支改动地图

逐条实现说明在 [`CHANGELOG.md`](../CHANGELOG.md) 的 1.0.0 段（README 只保留最近几版要点）。这里只回答「哪些文件是我们的、为什么动它」。

## 新增文件

| 文件 | 作用 | 为什么放 Host 侧 |
| --- | --- | --- |
| `host/format.js` | Prettier 文档格式化 / 选区格式化 / 内嵌块格式化 | 浏览器里塞 Prettier standalone 要 ~1.1MB 产物，Host 侧已有 `lint.js` 的按需动态 import 先例 |
| `host/emmet.js` | Emmet 缩写展开（HTML/CSS/SCSS/Less/JSX/TSX/Vue/Svelte）与包裹选区 | `emmet` 包 173KB，只复用纯函数，不占 client.js 体积 |
| `host/assist.js` | 快速修复（code action）与代码折叠区间 | intelephense 的 codeAction / foldingRange 在付费墙后，Monaco 对 PHP 也不给折叠，只能自研 |
| `host/embedded.js` | `<style>` / `<script>` 内嵌块的语言服务（CSS / JS / HTML） | `.php` 视图文件里 Monaco 只有高亮、没有语言服务；intelephense 会把内层当 PHP |
| `host/segments.js` | 内嵌块切段工具（纯字符串） | emmet 与 embedded 都要判断「光标在哪一段」，单独拆出来避免两边互相依赖语言服务 |
| `host/write-lock.js`（1.18.1） | 项目写入的共享串行队列（保存、重命名、新建、删除、复制、粘贴、上传、回收站与回合撤销） | 独立于带 `?ide=` 热加载入口，保证入口与静态加载的 `turns.js` 使用同一份锁，不出现 ESM 实例分裂 |
| `src/client/62-workbench.js` | ⌘P / ⌘⇧P / ⌥⇧T 共用的选择器弹层，以及模糊匹配、冲突文本合并、任务清单解析、终端链接解析等纯函数 | 三个选择器只差数据源，UI 与键盘行为共用一份；纯函数放在能直接被自测加载的模块里 |
| `src/client/05-i18n.js` | `G.t` / `G.translate`、翻译开关、词典注册与默认中英文案 | 字典曾内联在 `00-core.js` 里，单文件过重；独立成 part 后 `00-core.js` 从 3812 行降到 2331 行，构建脚本按 `PART_SOURCES` 顺序拼回，行为不变 |
| `scripts/render-icon.py`（1.9.6） | 用 Pillow 按 `icon.svg` 的同一份几何重画 `docs/icon-180.png` / `icon-512.png` | 本机没有 cairosvg / rsvg，4 倍超采样再降采样，保证位图与矢量一致可重复生成 |
| `host/git-env.js`（1.19.0） | 统一的 `gitEnv`：所有 git 子进程共享同一环境并剔除 `GIT_DIR` 等重定向变量 | 裁剪逻辑曾分散在 `git.js` 与 `turns.js`，漏一处就让快照指向错误仓库；抽到 Host 侧单点，两条链路同时复用 |

## 改过的既有文件

| 文件 | 改了什么 |
| --- | --- |
| `host/context.js` | 鉴权降级（`admit` 抛错即放行，保留 0.2 `requestRejection` 回退）、`/tmp/ide-host.log` 诊断日志、`guarded()` 包装 api/asset handler、`webserver/request` 观察器 |
| `host/lint.js` | `php -l` 走常驻容器、ESLint、基线诊断缓存（保存流水线的自检端） |
| `host/lsp.js` | PHP 语义层（intelephense 启停、预热、未使用 `use` 假阳性过滤） |
| `host/fs.js` | 写盘接口与 Docker 可用性判定（保存流水线依赖） |
| `host/git.js`、`host/project.js`、`host/terminal.js`、`host/ts-definition.js` | 针对本轮发现的缺陷做的小修补（详见 README 1.0.0 节各条） |
| `src/client/00-core.js` | 保存流水线（`G.savePipeline`）、格式化/Emmet/assist/embedded 的客户端接线；默认文案与 `G.t` 委托 `05-i18n.js` |
| `src/client/20-editor.js`、`46-gitgraph.js`、`50-panels.js`、`58b-drag-ref.js`、`85-shortcuts.js`、`90-app.js` | 编辑器与面板接线、Git 图、拖拽引用、快捷键、问题面板 |
| `src/client/89-app-helpers.js`（未发布） | 从 `90-app.js` 拆出的顶层助手：`G.api` 封装与请求竞态守卫、`gitStatusCache`、`useSplitter` / `useModalFocus`、`reopenHistory`、工作区会话序列化与导航历史 |
| `src/client/99-main.js` | `inject` 补 `uiSession.sessionStatus`（DSH 0.2.2-rc.2 起必需）、入口与面板标题 |
| `locale/en.json`、`locale/zh.json` | 文案补齐与品牌文案统一 |
| `scripts/selftest-client.mjs`、`scripts/selftest-host.mjs`、`scripts/test-editor.mjs` | 为上述改动补的断言（当前 412 / 540 / 24 / 129；另有 59 个回归套件，`npm test` 共 63 组） |
| `docs/KNOWN-PITFALLS.md` | 补上本轮踩到的坑与排查入口 |
| `package.json` | 新增依赖与脚本（`build:client`、`test`） |
| `host/fs.js`、`host/git.js`（1.8.0） | `fs.files` 文件清单路由（⌘P，30 秒缓存）；`isConflictStatus()` 冲突判定被两个 porcelain 解析器共用，`git.status` 的改动项新增 `conflict` 字段 |
| `src/client/30-terminal.js`（1.8.0） | xterm 链接提供器：把输出里的 `文件:行[:列]` 经 `editor:open-at` 事件交给 App 打开 |
| `src/client/20-editor.js`（1.8.0） | 主编辑器与 diff 编辑器的控制器补 `selectionRef()`（当前选区行号，供 `⌥⌘↵` 用） |
| `src/client/50-panels.js`（1.8.0） | 冲突徽标 `C`、行尾「解决冲突」入口与三选一弹层（合并后自动 `git add`） |
| `src/client/85-shortcuts.js`、`src/client/90-app.js`（1.8.0） | 键位映射（⌘P / ⌘⇧P / ⌘⇧O / ⌥⇧T / ⌥⌘↵）、`G.COMMAND_ENTRIES` 动作表、选择器状态与三个数据加载器 |
| `host/fs.js`、`host/context.js`、`src/client/00-core.js`、`src/client/20-editor.js`（1.9.0） | 二进制资源预览：`router.asset('project')` 复用 `resolveProjectPath` 只服务已登记项目根（`?root=` 必填，`no-cache`），`mimeOf` 补图片/PDF 类型；客户端 `G.previewKindOf` 按扩展名分流 `<img>` / `<iframe>`，`G.projectAssetUrl` 拼 root + 短 revision 防旧缓存 |

## 生成物

`client.js` 由 `scripts/build-client.mjs` 把 `src/client/*.js` 按文件名顺序拼成，**不要手改**；改完源码必须 `npm run build:client` 并提交重建结果（仓库里跟踪 `client.js`，保证本地目录安装即开即用）。

## 测试

```sh
npm test        # 63 组：selftest-client + selftest-host + 各回归套件
```

断言都是 `assert` 式的纯 Node 脚本，不引框架；跑不绿就别提交 `client.js`。
