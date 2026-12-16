# 上架清单（Orca 插件）

本目录已经是可校验的 `trusted-worker` 插件。上架前只差把仓库推到公开 Git、打 tag，再把 release entry 交给 Orca 插件目录。

## 已准备好

- `orca-plugin.json`：`id: ai-council`，`version: 0.5.0`，`execution: trusted-worker`，权限仅 `secrets:own`
- `icon`：`assets/icon.png`（256×256 PNG，49 KB，限制 ≤256 KB）
- `cover`：`assets/cover.jpg`（1600×1000 JPEG，174 KB，限制 ≤1024 KB）
- `screenshots`：`assets/screenshots/01-conversation.png`、`02-settings.png`（每张 1600×1000 PNG，单张 ≤281 KB，合计 <0.5 MB，限制单张 ≤1536 KB、合计 ≤8 MB）
- `README.md`、`PRIVACY.md`、`LICENSE`（MIT）、`REPORT.md`
- 测试：`node --test` 59/59，`node tests/ui.mjs` 全项通过（含图片、视频、沙箱 HTML 预览与 console 无报错）

## 本地校验

```bash
cd ai-council
orca plugin validate . --json     # 必须 ok: true, valid: true, errors: []
orca plugin inspect . --json      # 确认 contributed panels 与权限只有 secrets:own
node --test
node tests/ui.mjs                 # 需要 Orca 正在运行
```

## 发布步骤（需要你操作 GitHub）

发布仓库：`https://github.com/diqibadao/ai-council`（公开仓库，插件位于仓库根目录）。

本地已经提交并打好 `v0.5.0` tag；发布时把本目录作为仓库根目录推到 `main`，再打 topic：

```bash
gh repo edit diqibadao/ai-council --add-topic orca-plugin
git push -u origin main --tags
```

状态页：`https://orca.dev/plugins/diqibadao/ai-council`（目录通常一小时内自动索引）。

3. 生成目录条目（release entry）：

   ```bash
   cd ai-council
   orca plugin validate . --json
   orca plugin release-entry . --json
   ```

   把输出的 entry 粘到 Orca 插件目录（提交 PR / 按 Orca 目录说明提交）。安装命令会是：

   ```bash
   orca plugin install diqibadao/ai-council@v0.5.0
   ```

4. 用户首次安装时需要批准 `trusted-worker` 和 `secrets:own`（与本地开发目录一致）。网页模式需要用户在 Orca 内置浏览器各自登录 ChatGPT / Gemini / 豆包一次；API 模式在设置里填 Key。

## 注意

- 不要提交 `tests/ui-out/`、`spike/out/`、`.orca/`（已在 `.gitignore`）。
- 商店截图由离线演示数据渲染真实面板得到，不含真实账号或私人会话。
- 如果之后想改版本号，请同时更新 `orca-plugin.json`、`package.json` 与 git tag（`v<version>`）。
- 商城仓库 `diqibadao/ai-council` 的根目录就是本插件目录（不是上层的开发工作树根目录）；推送时只同步 `ai-council/` 里的内容到商城仓库，不要提交 `tests/ui-out/`、`spike/out/`、`.orca/`。
