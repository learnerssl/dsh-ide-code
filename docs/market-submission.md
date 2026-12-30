# 上架到 DSH 插件市场

市场（插件页「发现」/ dshmarket）只认精选列表 [awesome-dsh-plugin](https://awesome-dsh-plugin.com) 里的来源，其他地址一律拒绝。一次投稿，市场与 Discover 索引同时生效。

## 顺序

1. **建仓库并推送**：GitHub 建空仓库 `learnerssl/dsh-ide-code`（public），加 topic `dsh-plugin`，然后

   ```sh
   git remote add origin git@github.com:learnerssl/dsh-ide-code.git
   git push -u origin master --tags
   ```

2. **发 npm**（推荐）：`npm publish --registry=https://registry.npmjs.org`（本机默认 registry 是 npmmirror 只读镜像，直接 publish 会 `ENEEDAUTH`）。Discover 条目因此带版本号，安装与更新走 registry。包名 `dsh-ide-code` 已确认未被占用。

3. **仓库根加 `index.json`**（format 1，仓库里已有）：用户可在 Discover 添加 `https://raw.githubusercontent.com/learnerssl/dsh-ide-code/master/index.json` 直接装。推送后用官方校验器复验。

4. **给精选列表提 PR**（仓库 2026-12-14T06:39:17Z 创建，已满 1 天）：只加一个文件
   `data/plugins/learnerssl__dsh-ide-code.yml`，**不改 README**（由脚本生成）。fork 到
   `learnerssl/awesome-dsh-plugin`，分支 `add-dsh-ide-code`，PR
   [#23282](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/23282)（2026-12-15 已提交，等待维护者合并与 CI 结果）。

   条目内容：

   ```yaml
   url: https://github.com/learnerssl/dsh-ide-code
   name: learnerssl/dsh-ide-code
   category: dev
   icon: https://raw.githubusercontent.com/learnerssl/dsh-ide-code/master/docs/icon-180.png
   description:
     en: "IDE mode for DeepSeek Harness: turns the main panel into a VS Code-style Monaco editor workbench with a file tree, Git panel, SSH, real terminal and project-wide search, while the official chat stays docked on the right. Language services and formatting for JavaScript/TypeScript, PHP, Python and more (external LSPs for Go, Java, Rust, C/C++)."
     zh: 给 DeepSeek Harness 的 IDE 模式：把主面板变成 VS Code 风格的 Monaco 编辑器工作台，带文件树、Git 面板、SSH、真实终端与全项目搜索，右侧保留官方会话。支持 JavaScript/TypeScript、PHP、Python 的语言服务与格式化，Go / Java / Rust / C/C++ 等接入本机语言服务器。
   ```

   本地预检（跑的是 CI 同一套校验）：

   ```sh
   git clone https://github.com/awesome-dsh-plugin/awesome-dsh-plugin /tmp/awesome-dsh-plugin
   cd /tmp/awesome-dsh-plugin && npm ci && node scripts/generate-readme.mjs
   ```

## 硬性条件（已满足 / 待满足）

- ✅ `package.json` 声明 `dsh.bundle` → `cordis.patch.yml` 在仓库根
- ✅ 无原生构建依赖，不会因 `ERR_PNPM_IGNORED_BUILDS` 卡住用户 profile
- ✅ `docs/icon-180.png` 为 GitHub 图床可用的位图
- ✅ 已发布 npm `dsh-ide-code`，最新 1.19.15
- ✅ 仓库创建满 1 天（2026-12-14T06:39:17Z）
- ✅ 仓库已加 `dsh-plugin` topic
- ⏳ PR [#23282](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/23282) 等待 CI 与维护者合并

## 坑

- `dsh plugin add dsh-ide-code` 不会装 24 小时内发布的版本，要写死当前版本（如 `dsh-ide-code@1.19.15`）。
- 描述会被维护者对着代码核对，不写无法验证的数量与 API 名，也不写营销词。
- 条目的 `category` 选偏了维护者会直接改，不会打回。
