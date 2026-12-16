# 数据与权限

## 摘要

AI Council 0.5.0 没有遥测，不上传会话。讨论内容只发给你选择的服务（三家网页或你自己填的 API）。所有记录和设置都存在本机。

## 存在哪里

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 会话记录 | `~/Library/Application Support/AI-Council/sessions/*.json` | 明文 JSON，含议题、各家回复、总结，以及网页模式生成的图片/视频 base64 和交互式 HTML 源码；由你自行管理/删除 |
| 设置 | `~/Library/Application Support/AI-Council/config.json` | 模式、模型 ID、上次探测状态；**不含**密钥 |
| API Key | Orca secrets（`api-chatgpt` / `api-gemini` / `api-doubao`） | 由 Orca 加密存储；插件不写日志、不写配置、不写入导出文件 |
| 网页登录态 | Orca 内置浏览器的持久分区（`persist:orca-browser`） | 由 Orca 和站点自己管理；插件**不读取、不导出、不复制** Cookie 或 token |
| 导出的 Markdown | `~/Downloads` | 由你决定是否分享 |
| 探测截图 | `spike/out/*.png`（仅 `npm run probe`） | 只截可见页面，不额外提取数据 |

## 关于「复用登录态」

网页模式的做法是：调用 Orca 的命令行，在 Orca 内置浏览器的标签页里填字、按回车、读页面文字。登录态从来没有离开浏览器——插件拿不到也不需要拿到 Cookie。

Orca 本身提供 `cookie get` 这类命令，本项目刻意不使用；代码里也没有任何读取 Cookie、密码或本地存储的语句。

## 发到哪里

- 网页模式：内容发给 ChatGPT / Gemini / 豆包各自的网站，走你在 Orca 标签页里已登录的会话。每次点击只发给一家，不会自动同时发给多家。
- 换一家提问时，前面别家的回答会先清掉成员称呼和 `@` 痕迹、匿名整理成用户自己的参考材料，再发给当前这一家；同一家追问不会重复发送前面回答。
- API 模式：内容发给对应官方接口，固定为 `api.openai.com`、`generativelanguage.googleapis.com`、`ark.cn-beijing.volces.com`（见 `adapters/api.mjs`）。
- 离线演示：不联网，回复由本地 mock 生成。
- 富媒体下载：网页模式会从你正在使用的站点（或其 CDN，例如豆包图片/视频的 `byteimg.com` / `doubao.com` 地址）把回复里的图片、视频下载到本机会话；交互式 HTML 预览在面板内的沙箱 iframe 中打开（不授予 `allow-same-origin`），其中的脚本和外链 CDN 资源由该沙箱页面自行加载。

各服务商的保留策略、训练用途和费用以它们自己的协议为准。不要把机密材料放进讨论。

## 权限

插件使用 `trusted-worker`（工作进程有完整 Node 权限，用于调用 Orca CLI、读写本地会话文件和导出 Markdown）和 `secrets:own`（读写自己的密钥）。源码可直接检查。

## 删除

- 删单个会话：面板「历史」里的删除按钮。
- 全部删除：退出 Orca 后删除 `~/Library/Application Support/AI-Council/sessions/`。
- 清除密钥：设置里每家的「清除」，或移除插件时在 Orca 中清理 secrets。
- 退出网页登录：在对应的 Orca 浏览器标签页里逐站退出登录。

导出的 Markdown 独立于插件，需要你自己删除。
