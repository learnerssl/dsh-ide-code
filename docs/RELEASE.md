# 发布流程（维护者）

## 发布规则

- **只有用户明确说「发布 / 发版」时才发布 npm**。日常改 bug、跑测试、构建本地 client/helper 都不发布。
- 用户未要求发布时：本地 commit / push 可以，但**不要**打新 tag、不要发布 npm。
- 用户要求发布时：按下面的「发布步骤」执行。

## 发布步骤（本仓库实际走的路径）

仓库有 `.github/workflows/test.yml`：CI 仅跑测试、不发版（push / pull_request 在 macOS + Windows 上跑 `npm test` 与 `npm pack --dry-run` 包清单校验）；没有 trusted publishing / OIDC，GitHub 上建 Release 不会触发发布，npm 包由维护者在本机直接发布。

1. **写未发布小节**：在 `CHANGELOG.md` 顶部加 `## 未发布`，把本次改动写进去（中文正文）。README 安装命令、懒装起始版本与 tarball 文件名里的版本号由 release 脚本一起推进，不用手改；README「更新日志」列表与 `docs/market-submission.md` 的「最新 <版本>」「如 `dsh-ide-code@<版本>`」是手写内容，发布前要一起改到目标版本（脚本不刷新这两处）。
2. **一条命令做本地部分**：
   ```sh
   node scripts/release.mjs patch      # 纯修复 patch；新功能 minor；也可直接写 X.Y.Z
   ```
   脚本按顺序：校验工作区干净 → `npm test`（含 lint 与版本一致性）→ 改 `package.json` / `package-lock.json` / `index.json`（顶层版本 + `versions` 追加一项，`publishTimestamp` 打包前写当前秒级 epoch）→ 把 `## 未发布` 标题改成 `## <version>（<date>）` → 用实测计数刷新 README 徽章、`docs/PERFORMANCE.md`、`docs/RELEASE.md` → 重建 `client.js` 并校验 → `lint` → `npm pack` 核对版本 → 本地提交。
3. **复核产物**：`npm pack` 的 tgz 名与版本一致；`index.json` 的 `publishTimestamp` **发布后不要回填**（回填会让源码与已发布 tarball 字节不一致，1.19.6 就是这么坏的）。改完源码只允许「升新版本」，同版本号绝不再改动。
4. **不可逆步骤逐条执行**：脚本结尾会打印 `git push origin HEAD`、`git tag -f v<version>`、`npm publish <tgz> --registry=https://registry.npmjs.org`、发布后 `check-release` 的具体命令，照抄执行。

5. **发布到 npm**（本机 `npm config get registry` 指向 npmmirror 只读镜像，直接 `npm publish` 会 `ENEEDAUTH`，必须显式打官方源）：
   ```sh
   npm publish dsh-ide-code-<version>.tgz --registry=https://registry.npmjs.org   # 发刚才 npm pack 出的那一份，不要再由 npm 打包
   ```
6. **验证发布**（元数据约 2–3 分钟才传播，`npm view` 短暂显示旧版属正常）：
   ```sh
   curl -s https://registry.npmjs.org/dsh-ide-code \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j['dist-tags'].latest, Boolean(j.versions[require('./package.json').version]))})"
   node scripts/check-release.mjs     # 本地 tgz 与 npm 上同版本的 integrity 必须一致，不一致说明源码被事后改过
   ```
   不做任何回填；发布后源码与 npm 包字节一致即完成。
7. **更新本机 profile**（发布后按目标版本安装；24 小时内的新版本写死版本号，避免市场等待期）：
   ```sh
   dsh plugin --profile <profile> add dsh-ide-code@<version>
   ```
   核对 `~/.dsh/profiles/<profile>/package.json`、`node_modules/dsh-ide-code/package.json` 均为目标版本，再重启或重载 DSH 使新插件入口生效。Electron 独占管理的 `desktop` profile 会拒绝 CLI 改写，需要在应用内升级；本地 tgz 验装时先备份该 profile 的 `package.json` 与 `pnpm-lock.yaml`，把依赖路径切到新 tgz，在 profile 目录用应用自带 pnpm 安装并核对版本，失败则恢复备份。

## 发布前检查

- `npm run build:client` 与 `node --check client.js` 通过；
- `npm test` 运行 `package.json scripts.test` 中全部自测脚本且全绿（前三条为 `sync-language-docs --check`、`scripts/lint.mjs` 与 `build-client --check`；主计数由 release 脚本实测写回，当前主计数 `selftest-client` 424 / `selftest-host` 546 / `selftest-languages` 24 / `test-editor` 129，其余回归套件全部通过）；
- `npm pack --dry-run` 的清单里有 `icon.svg`、`docs/icon-180.png`、`index.json`、`client.js`、`host/fs.js`、`cordis.patch.yml`（CI 已强制这几项）；
- README 顶部的 npm 徽章与测试徽章数字和实际一致。
