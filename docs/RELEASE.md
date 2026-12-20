# 发布流程（维护者）

## 发布规则

- **只有用户明确说「发布 / 发版」时才发布 npm**。日常改 bug、跑测试、构建本地 client/helper 都不发布。
- 用户未要求发布时：本地 commit / push 可以，但**不要**打新 tag、不要发布 npm。
- 用户要求发布时：按下面的「发布步骤」执行。

## 发布步骤（本仓库实际走的路径）

仓库里**没有** `.github/workflows`，也没有 trusted publishing / OIDC：GitHub 上建 Release 不会触发任何发布。npm 包由维护者在本机直接发布。

1. **改版本号**：`package.json` 与 `index.json`（顶层 `version` 与 `plugins[0].versions[0].version`）一起改；`index.json` 的 `publishTimestamp` 在新包上传后回填（秒级 epoch）。
2. **写更新日志**：`CHANGELOG.md` 加新版本段（中文正文，标题形如 `## 1.9.7（2026-12-14）`）。
3. **验证**：
   ```sh
   npm run build:client                     # 重建 client.js（改了 src/client/* 才需要）
   npm test                                 # 九套全量自测（含 LSP 回归）
   npm pack                                 # 产出 dsh-ide-code-<version>.tgz
   ```
4. **本地先验装**（可选但推荐）：把 `~/.dsh/profiles/desktop/package.json` 里 `dsh-ide-code` 的 `file:` 指向新 tgz，然后 `pnpm install`，核对 `node_modules/dsh-ide-code/package.json` 的版本。
5. **提交并打 tag**：
   ```sh
   git add -A && git commit -m "chore(1.9.x)：..."
   git tag -a v1.9.x -m "1.9.x：..."
   git push origin HEAD --tags
   ```
6. **发布到 npm**（本机 `npm config get registry` 指向 npmmirror 只读镜像，直接 `npm publish` 会 `ENEEDAUTH`，必须显式打官方源）：
   ```sh
   npm publish --registry=https://registry.npmjs.org
   ```
7. **验证**（元数据约 2–3 分钟才传播，`npm view` 短暂显示旧版属正常）：
   ```sh
   curl -s https://registry.npmjs.org/dsh-ide-code \
     | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j['dist-tags'].latest, Boolean(j.versions['1.9.x']))})"
   ```

## 发布前检查

- `npm run build:client` 与 `node --check client.js` 通过；
   - `npm test` 九套全绿（当前计数 267 / 479 / 18 / 103 / 29 / 84 / 48 / 19 + LSP 回归）；
- `npm pack --dry-run` 的清单里有 `icon.svg`、`docs/icon-180.png`、`index.json`、`client.js`、`host/`；
- README 顶部的 npm 徽章与测试徽章数字和实际一致。
