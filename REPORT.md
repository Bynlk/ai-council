# AI Council 0.5.0 · 收尾报告（手动点名 + 富媒体）

日期：2026-12-16（0.4.0 主体完成于 2026-12-15）
状态：0.4.0 的手动点名、提示词去玩法化、Markdown 增强与上架准备已完成；0.5.0 在此基础上补齐全站富媒体回复（生图、视频、交互式 HTML / 3D 预览），测试 `node --test` 59/59、UI 冒烟 57 项全部通过，并完成三家真实网页抓取与面板渲染验证（含豆包异步视频从「确认」到面板原生播放的完整链路）。详见第 8 节。

---

## 1. 方案

v0.3.0 是「侧栏表单 + 手动复制粘贴」。0.4.0 改成群聊式多 AI 讨论面板，并放弃外部 Chrome 方案，改为**驱动 Orca 自带浏览器**。

- 插件本身是 Orca 插件：`trusted-worker` 主进程 + 无构建原生 HTML 面板，权限只有 `secrets:own`，与 0.3.0 相同。
- 网页模式：worker 调用 `ORCA_CLI_COMMAND`，在 Orca 内置浏览器标签页里 `tab create / tab switch / fill / keypress / click / eval / screenshot`，读回页面文字。
- 零 npm 依赖、零构建、零外部浏览器进程；登录态留在 Orca 的持久分区 `persist:orca-browser`，插件**不读取 Cookie**（Orca 的 `cookie get` 刻意不用）。
- API 模式：OpenAI 兼容 / Gemini / 火山方舟三条官方接口，Key 只进 Orca secrets。

**2026-12-15 改为手动点名模式**（按用户要求）：彻底删掉自动连发、轮数、继续讨论、静音 UI、`@` 补全菜单和「允许互相质疑」开关。一次点击只驱动一家；首次发言必须手动选一家；每次点某家时可以（可选）写一句「这次想问什么」；总结由用户指定。执行模型、权限（`trusted-worker` + `secrets:own`）、零依赖、零构建均不变。

为什么放弃外部 Chrome（上一版的真实教训）：
1. 面板无法访问网络，也拿不到其它窗口，只能外部起浏览器；
2. 外部 Chrome 必须借同一个 `--user-data-dir`，登录窗口一开就锁；关它才能探测；
3. Playwright 默认带 `--use-mock-keychain --password-store=basic`，会绕开 macOS 钥匙串，导致已有加密 Cookie 解不开、被当成无效清掉——本轮实测中该 profile 的三家登录 Cookie 就这样消失了（`Cookies` 库里只剩 20 条匿名 Cookie，无 `__Secure-next-auth.session-token` / `__Secure-1PSID` / `sessionid`）。这是我的操作造成的，方案已整体废弃。
4. 用 Orca 内嵌浏览器后，上述三个问题全部不存在。

---

## 2. 真实可行性探测

条件：三家用**各自账号**在 Orca 内置浏览器里登录（ChatGPT `fs wang Plus`、Gemini `fs wang`、豆包 `明月松间照`），然后每站只发一次固定问题「用一句中文说明：为什么水在 4°C 密度最大」。被 Cloudflare / 人机验证挡住就记 `blocked`，不绕过、不重试。

| 站点 | 是否已登录 | 是否拿到真实回复 | 截图路径 | 原始输出 |
| --- | --- | --- | --- | --- |
| ChatGPT | 是（`fs wang Plus`） | 是 | `spike/out/chatgpt.png` | `SITE=chatgpt STATUS=logged-in REPLY=因为水在降温时热收缩与氢键形成疏松结构所引起的膨胀效应在约 4°C 达到平衡，使水的体积最小、密度最大。` |
| Gemini | 是（`fs wang`） | 是 | `spike/out/gemini.png` | `SITE=gemini STATUS=logged-in REPLY=水在 4°C 时密度最大，是因为随着温度降至 4°C，热运动减弱使水分子靠得更近导致密度增大，而继续降温时氢键促使分子形成疏松的四面体结构使体积膨胀、密度反降，两股相反趋势在 4°C 达到平衡。` |
| 豆包 | 是（`明月松间照`） | 是 | `spike/out/doubao.png` | `SITE=doubao STATUS=logged-in REPLY=4℃时水分子间氢键缔合与热运动膨胀达到平衡，空隙最少、堆积最紧密，因此密度最大。` |

结论：**三家在登录态下都能由插件自动填字、发送、读回真实回复**，没有出现 `blocked`，也没有触发人机验证。三张截图里都能直接看到账号名、提问和回答。

### 探测过程中的真实故障与修正（都记下来）

1. **ChatGPT 回复读不到**：新版 ChatGPT 的 DOM 已经不用 `[data-message-author-role]`，`article` 也为 0，旧选择器拿到空数组。改成 `[data-chatgpt-assistant-response]` 后立刻读到全文。
2. **Gemini 被误判成未登录**：`a:has-text('登录')` 匹配到了侧栏一条历史会话标题「电脑谷歌登录超时排查」。改成只认 `accounts.google.com/ServiceLogin|v3/signin|SignUp` 链接，并用 `a[href*='SignOutOptions']` 作为已登录铁证。
3. **豆包填不进字**：`[data-testid='chat_input_input']` 是个容器 div，`fill` 直接报 `not a text field or editable element`。改成 `[data-testid='chat_input_input'] [contenteditable='true']`（tiptap）后正常；这次没有发出任何消息，所以不算重复试探。
4. **`matches()` 只看第一个节点**：同一选择器命中多个元素时（侧栏常留一份隐藏的账号入口），只检查第一个可见性会把已登录判成 `selector-missing`。改为「任一节点可见即命中」，并补了回归测试。

第 1 条里的 ChatGPT 提问是上一轮被中断的那次 `npm run probe` 已经发出去的，所以本轮**没有重发**，直接读取页面上已有的回复并重新截图；Gemini 和豆包各发一次。

### 早前那次的记录（保留，作为对照）

- 上一轮（三家未登录时）的探测输出：

```
SITE=chatgpt STATUS=not-logged-in REPLY=
SITE=gemini  STATUS=not-logged-in REPLY=
SITE=doubao  STATUS=not-logged-in REPLY=
```

- 更早一次 Gemini 返回过真实回复，但页面显示「登录即可保存活动记录」，属于**未登录匿名会话**，当时被误判为 `logged-in`。这一版把判定顺序固定为 阻塞 → 未登录 → 已登录，正是为了避免这种误判。

---

## 2.5 实机加载与真机联调（2026-12-15）

按用户「开始」的指令，把 `ai-council/` 作为**开发目录**加载进 Orca（`orca plugin dev load . --approve ap1-…`，权限仍是 `trusted-worker` + `secrets:own`），面板出现在右侧栏，全部真机验证：

1. `plugin.validate` / `inspect` 通过：`local.ai-council 0.4.0 (trusted-worker)`，1 个面板，35 个文件。
2. `orca plugin shot` 能按 Orca 真实渲染截图（`/tmp/council-*.png`），面板 420px 宽无溢出。
3. 真实讨论：议题「我们要不要现在把这一版 AI 智囊团插件给团队试用？」1 轮 → 三家各回一段真实内容（约 85 秒），无 blocked。
4. 立即总结：由 ChatGPT 产出完整五节，并自动导出 `~/Downloads/ai-council-这版插件先给团队试用吗-20261215-1041.md`（7.5 KB）。
5. 第二轮「继续讨论」：三家互相 @ 点名、引用上轮观点、明确表示「接受建议 / 不认同」，状态条三家全部变绿（网页已登录）。

### 这一轮真机联调发现并修掉的问题

| 问题 | 现象 | 处理 |
| --- | --- | --- |
| 回复会接在旧对话后面 | 直接往你正在用的那条会话里追加，带着旧上下文 | 每场讨论的第一次发言前先 `open <新对话地址>` 回到干净页面（`fresh`），第 2 轮起留在同一会话 |
| ChatGPT 回复带「ChatGPT 说：」 | 该节点里有一个 `sr-only` 标题也被读进来 | 选择器支持 `stripPrefix`，去掉站点自带的名字前缀 |
| 生成过程可能被截断 | 新版 ChatGPT 没有可用的停止按钮选择器，等到 2.5 秒文字不变就当完成，偶尔抓到仍带 `**` 的中间态 | ChatGPT `settleMs` 提到 5 秒；第二轮实测完整 |
| 明明跑通了却显示「未确认」 | 连接状态只靠手动探测，跑通一轮也不更新，登录卡一直挂着 | 网页模式真正拿到回复（或总结）就把该家标记为「已登录」并落盘 |
| 面板冷启动读不到状态 | worker 比面板晚就绪，一次失败后再不重试 | 启动重试 3 次；每轮结束/总结后再刷一次状态 |

## 2.6 手动点名重构与再验证（2026-12-15）

按「点谁就发给谁、节奏由我掌握」的要求，把 0.4.0 从自动群聊重构为手动点名，并重新验证：

1. **真机点一次**：`orca plugin dev request . council:session:new` 新建空讨论 → `council:ask {memberId:"gemini", text:"用一句话回答：1+1 等于几？不要解释。"}` 返回 `started=true`；约 18 秒后轮询 `council:status` 得到 `running=false`、`messages=2`，最后一条为 Gemini 的真实回复（摘录）：
   > 1+1 等于 2。
   >
   > 核心判断与边界说明（遵循智囊团规范）…
   三家连接状态仍为 `web-logged-in`；`asked` 统计 `{chatgpt:0, gemini:1, doubao:0}`，`preselect=gemini`。`orca plugin logs` 无新增错误。
2. **开发面板截图**：`orca plugin shot local.ai-council --panel council --width 380` 返回 `errors: []`；面板能容忍并渲染旧会话（旧消息没有 `to`/`kind` 字段，显示为普通「你」，不计入已问次数），新输入区三个胶囊、推荐标签、「只记录我说的」、总结按钮都在。
3. **测试**：`tests/council.test.mjs` 重写为 19 条手动模式用例（含提示词去玩法化与匿名换家背景）；`tests/worker.test.mjs` 重写为 13 条（新 RPC、新会话第一问改标题、BUSY、停止、单家失败、只记录、总结指定不回退、历史、密钥、登录、探测、网页单家驱动）；`node --test` 合计 47/47 通过。`tests/ui.mjs` 改为手动模式真实交互，41 项全部通过，320px 无横向溢出，console 无报错。
4. **旧数据兼容**：`council.js` 的 `currentRound` 忽略 `kind:'note'`，`preselect` 对未知/旧会话返回 null，面板对缺失 `to`/`kind` 的旧消息按普通用户消息显示；旧 `settings.rounds` / `allowChallenge` / `muted` / `mention` 字段不再被使用也不会导致崩溃。
5. **真机截图发现的又一处问题**：`council:session:new` 新建的空讨论标题是「新讨论」，第一问发出去后标题没有跟着改成那句话（真实截图里显示「新讨论 · 已问 1 次」）。已修：worker、面板离线演示都在「空会话 + 默认标题」时用第一问作标题；补了 worker 单测和 UI 断言，重跑通过。
6. **试用时真面板又报错并修掉**：用户在同一会话里发第二问时报「发送失败：input: Invalid input」。原因是 Orca 的 `plugin.request` 只接受 JSON 值，而面板在不需要改标题时仍传了 `title: undefined`（第一次问需带标题所以没事）。已修：`remoteBridge` 发送前递归去掉 `undefined` 字段，`council:ask` 的 payload 也只带需要的字段；`tests/ui.mjs` 增加一条用假 bridge 验证清洗结果的回归断言。
7. **诚实边界**：手动模式的真实网页只点过 Gemini 这一家一次；ChatGPT / 豆包的手动模式新提示词与计数由 mock 测试覆盖，重构后未再逐一真机复测；真机面板内的完整「点胶囊 → 只看这一家回答」点击流由离线演示 UI 测试与 worker RPC 分别覆盖，尚未在 Orca 面板里用鼠标逐家点一遍。

## 2.7 提示词去玩法化（2026-12-15）

试用中用户发现：只问过 Gemini 时，它却回复「目前讨论记录中还没有 ChatGPT 或豆包的发言」。原因是提示词无条件写着「AI 智囊团 / 你是 Gemini / 还有 ChatGPT、豆包参与 / 请 @ 引用」。这把多 AI 编排玩法直接暴露给站点，会增加风控和封号风险。按对齐后的方案重做：

1. **对站点只说人话**：首问只发用户原话；同一家追问也只发用户原话（站点自己的会话已有上文）。不再出现「智囊团 / 群聊 / 成员 / 第 N 问 / @ / 要求 1.2.3.」等字眼。
2. **换家默认带匿名背景**：把前面别家的回答清掉 `@某家` 等痕迹，整理成「以下是我目前收集到的一些内容，供你参考：…… 我的问题：……」；用户备注作为「补充说明」；不出现任何成员名。切回先前问过的一家时，只带期间别家的回答，不重复贴它自己的旧回答。
3. **总结同样匿名普通口吻**：旧版总结接口仍保留匿名口吻（面板已不再暴露总结按钮，见 2.10）。
4. **每家本场第一次被点名都回新对话页**：避免换到某家时把它标签页里的旧对话串进来；同一家追问留在同一会话。
5. **测试覆盖**：新增/改写 7 条 council 用例（首问原话、同家追问、换家匿名背景、切回不重复、备注、总结匿名、每家 fresh），worker 用例同步更新；`node --test` 47/47 通过，`node tests/ui.mjs` 当时 38 项通过。真机面板截图 `errors: []`。
6. **诚实边界**：改完提示词后没有再次真机调用三家站点（避免多余请求）；提示词内容由单测断言保证，离线 UI 交互通过，真实站点上的新口吻留待下一轮试用确认。

## 2.8 前端重设计（2026-12-15）

针对「丑 + 操作还能优化」，在保留手动点名玩法的前提下重做面板（纯原生、零依赖、无构建）：

1. **视觉系统**：统一 Orca 原生风格的纸张白/墨黑、圆角与细边框；顶栏加品牌标与线性 SVG 图标，窄屏按钮收成图标；消息区与输入区统一 760px 轨道，底部状态条去重（总数只在底栏显示，胶囊不再带计数，状态条只显示连接与当前进度）。
2. **消息区**：新增安全的小型 Markdown 渲染（粗体、斜体、行内代码、代码块、标题、列表、引用、分隔线，全部用 DOM API 创建，不拼接 HTML），AI 回答不再是 `**` 裸文本；每条消息可一键复制；总结卡片改为独立的「决策摘要」卡，五节内有列表渲染，标题显示「由 X 整理」，并提示「有新内容，建议重新总结一次」。
3. **输入区**：输入框 + 三个发送胶囊的悬浮 dock；按用户「太复杂，要非常简化」的反馈，胶囊最后只保留「头像 + 名字」和预选高亮，去掉已问次数、发送箭头和推荐角标；输入框默认单行、placeholder 固定为「写一句问题…」；「只记录」「总结」(带 `▾` 三选一) 改成纯文字按钮；运行中固定显示停止按钮；空输入点胶囊会选中并立即刷新样式（修掉之前看似没反应的 bug）。
4. **空状态 / 引导**：价值说明 + 三步提示（写问题 → 点名字发送 → 指定一家总结）+ 3 个带箭头的示例问题卡；登录引导压成一条紧凑提示并精确列出待登录的家数/名字；Toast 改成可关闭、短时消失，不再长时间挡内容。
5. **抽屉**：历史项显示当前会话高亮与「已总结」小标，删除按钮弱化；设置改为三行可展开的 `<details>` 摘要卡（保留模式/模型/密钥字段），清除密钥增加确认。
6. **验证**：`tests/ui.mjs` 覆盖 Markdown 多格式与安全过滤、总结过期判定（旧数据）、空输入点图标选中且不发送、输入区极简化、页面所有按钮回归、设置页检查结果、输入法回车保护、滚动位置保持等 51 项断言，全部通过；`node --test` 48/48 通过；`orca plugin shot` 真面板 `errors: []`，320px 无横向溢出、console 无报错。截图更新在 `tests/ui-out/`。
7. **输入区二次极简化**：用户反馈胶囊/箭头/次数/推荐标签/「由 X 总结」仍太复杂，于是胶囊只留头像+名字，动作只留「只记录」「总结」，输入框 placeholder 固定「写一句问题…」；测试相应去掉次数/推荐断言并新增极简化断言。

## 2.9 上架准备（2026-12-15）

1. **聊天记录美化与更多格式**：`renderMarkdown` 扩展为标题、粗体/斜体/删除线、行内代码、带语言标识与复制按钮的代码块、引用、有序/无序/嵌套列表、任务列表（只读复选框）、GFM 表格（支持对齐与横向滚动）、`[文字](链接)`（仅 http/https/mailto）；所有 HTML 以文本节点输出，`javascript:`/`data:` 链接被降级为纯文字。消息气泡增加悬停复制、引用/代码块/表格样式，AI 回答阅读更舒展。
2. **页面所有按钮回归**：`tests/ui.mjs` 扩到 51 项，逐一点击并断言：顶栏「新讨论 / 历史 / 导出 / 设置」、空状态示例 chip、三个图标按钮（在输入框上方、只有头像与选中态）、`⌘1`、消息复制、Toast 关闭、抽屉关闭 / 遮罩关闭、历史标签 / 设置标签、设置卡片展开、设置里的「打开登录页 / 检查连接」即时反馈与结果列表、历史条目打开、历史删除、「停止」按钮；320px 无横向溢出且 console 无报错。
3. **上架资产**：
   - `assets/icon.png`：256×256 PNG，约 49 KB（≤256 KB）
   - `assets/cover.jpg`：1600×1000 JPEG，约 182 KB（≤1024 KB）
   - `assets/screenshots/01-conversation.png`、`02-settings.png`：均为 1600×1000 PNG，单张 ≤281 KB，合计 <0.5 MB（≤8 MB）
   - `orca-plugin.json` 增加 `icon` / `cover` / `screenshots` 字段，版本保持 0.4.0，权限仍为 `trusted-worker` + `secrets:own`。
4. **校验**：`orca plugin validate . --json` → `ok: true, valid: true, errors: []`；`orca plugin inspect . --json` → 64 个文件 / 约 6.7 MB，权限未增加。另生成 `PUBLISHING.md` 列出仓库、tag、topic 与 catalog release-entry 步骤。
5. **试用反馈修复（设置页按钮）**：用户反馈设置里的「打开登录页 / 检查连接」点击后没有任何反馈。根因是面板把抽屉状态记成 `ui.drawer = 'open'`，但新提示的渲染条件却写成 `ui.drawer === 'settings'`，所以提示虽然发了 toast，设置页内的持久状态从不刷新；同时原实现要等 worker 返回才提示。已修为正确判断 `ui.drawer === 'open' && ui.drawerTab === 'settings'`，按钮点击立即显示「正在…」和设置页内的状态条，完成后更新为成功/失败；按钮在请求期间禁用，避免重复打开。worker 也补了 login/probe 日志。
6. **检查连接的二次修复**：用户反馈点「检查连接」后等几秒会跳到对话框，而且结果看不到。现在检查只使用**已打开的标签页**（`status/screenshot/send` 传 `create:false`），不新建、不切换标签页；没有标签页时直接返回 `not-open` 并提示先打开登录页。结果不再只靠 toast，而是逐条显示在设置页的「连接检查」列表里（状态 + 回复摘录 + 时间），`tests/worker.test.mjs` 新增「没有标签页不新建/不切换」用例，UI 新增三行结果断言。
7. **诚实边界**：商店展示截图来自离线演示数据（不含真实账号内容），用于展示真实面板 UI；本地已提交发布 commit 并打 `v0.4.0` tag，`orca plugin release-entry . --json` 已能输出完整条目（含两张截图与封面）。当前仓库未配置 remote、未推送也未实际发布；上架前需由你创建公开 Git 仓库、加 `orca-plugin` topic 并 push 分支与 tag。

## 2.10 输入区再次精简：只保留图标发送（2026-12-15）

按用户最终反馈，去掉「只记录」和「总结」两个按钮，输入区只留最核心的「写一句 → 点谁发给谁」：

1. **移除按钮**：删掉输入区的「只记录」「总结 ▾」、总结者菜单、相关事件监听；想总结时直接手动打字让某家 AI 总结，顶栏「导出」仍可导出整段对话。后端 council:note / council:summarize 仅保留兼容旧会话，面板不再暴露入口。
2. **三个 AI 上移并图标化**：从输入框下方的带名字胶囊，改成输入框上方的三个小号圆角矩形图标按钮（30×30、圆角 9px、内置 18px 头像）；只显示头像与选中态（彩色描边 + 淡淡底色），名字和快捷键放在 aria-label / title；空输入点图标只选中不发送。
3. **停止按钮**：嵌入输入框右侧，只在运行中出现。
4. **状态清理**：底部进度不再显示「未总结」，空状态步骤改为「写一句问题 → 点图标发送 → 继续追问或导出」；旧会话遗留的 summary 卡片仍只读显示。
5. **商店资产更新**：assets/cover.jpg 改为新的图标发送 UI 与文案；删除旧的决策摘要截图，只保留 01-conversation.png 和 02-settings.png（均 1600×1000）；orca-plugin.json 描述与 screenshots 同步。
6. **验证**：node --test 48/48；node tests/ui.mjs 50 项通过（断言输入框上方只有三个小号圆角矩形图标按钮、无只记录/总结按钮、输入法 Enter 不误发送、320px 无溢出、console 无报错）；orca plugin validate 通过。

## 2.11 中文输入法兼容修复（2026-12-15）

用户反馈有时在输入框里打不出汉字，需要把光标移到别的输入框再回来才能恢复。针对面板里可能打断 IME 的三处做了加固：

1. **输入法组合期间不碰 DOM**：监听 `compositionstart` / `compositionend`，组合过程中跳过 `autoGrow()` 的高度改写和回车发送；`keydown` 同时识别 `isComposing`、`composing` 和 `keyCode/which === 229`，避免中文候选确认被误当成发送。
2. **恢复 iframe 的键盘焦点**：新增 `focusInput()`，延后一拍调用 `window.focus()` + `input.focus({ preventScroll: true })`；输入框 `pointerdown` / `focus` 时也调用 `window.focus()`，避免 Orca 面板 iframe 看起来有光标却拿不到输入法焦点。
3. **验证**：UI 测试新增「输入法组合中的回车（keyCode 229）不会误发送」，`tests/ui.mjs` 50 项全通过；`node --test` 48/48；插件已重载，真面板截图 `errors: []`。
4. **诚实边界**：自动化里无法真实模拟 macOS 中文输入法组合过程，修复针对的是已定位的 DOM/焦点问题，最终仍需要你在真实面板里连续打一段中文确认。


**进一步查证（用户反馈仍会变英文后）**：
- Orca 仓库的同类问题：PR #6417 / #43235 / commit 7dd3a3d 记录了 macOS+Chromium 在切换窗口或从浏览器页面/其他文本框回到终端时留下旧 NSTextInputContext，表现为输入法卡在 ASCII；Orca 的修复是 blur → 下一帧 refocus。PR #43235 明确只覆盖终端。
- Electron #34952 / #32307 以及 Orca #45043 记录了窗口重新激活后 IME 卡在英文；macOS 系统设置「Automatically switch to a document's input source」也可能让每个文档记住英文输入源（本机 defaults 未发现该项开启，已启用输入源是 ABC + 简体拼音）。
- IntelliJ JCEF 的公开报告指出 macOS 上跨域 iframe 里的 input/textarea 可能无法正常用中文输入法；插件 HTML 面板正好运行在 Orca 的 iframe 里，这属于宿主/Chromium 层的已知风险。
- 本次在面板里补齐了终端同款重建逻辑：记录窗口 blur/focus 与焦点来源，必要时 blur → 下一帧 refocus（保留选区、避免抢其他控件焦点）；输入框已聚焦时再点一下也会重建；新增 `pointerup` / `visibilitychange` 兜底。

## 2.12 停止按钮样式修复（2026-12-15）

用户反馈运行中的「停止」按钮太粗糙（默认灰底方框）。原因是前面精简输入区时把旧的 .stop-btn 样式块一起删掉了，按钮退化成浏览器默认样式。已补回并重做：
- 胶囊形小按钮，高度与输入框居中对齐；左边 7px 红色小方块 +「停止」，淡红色底与细描边，悬停加深，不再是生硬的方框。
- 仍只在运行中出现于输入框右侧，`title/aria-label` 为「停止当前回答」，`tests/ui-out/stop-preview.png` 已人工检查。
- `node --test` 48/48，`orca plugin validate` 通过，插件已重载、真面板截图 `errors: []`。UI 冒烟 50 项在样式改动前全绿；本次重跑时 Orca 提示用户正在用输入法打字，自动点击被保护拦截，待空闲后可再跑。

## 2.13 聊天记录滚动位置修复（2026-12-15）

用户反馈聊天记录在切换页面时经常上下滑动。排查出三个叠加原因并一起修掉：

1. **重新渲染把滚动重置到顶部/底部**：renderMessages 每次先 replaceChildren 再按旧的 nearBottom 决定是否滚到底，用户向上翻看时任何状态事件/抽屉开关都会让 scrollTop 归零或跳到底。现在先记录 prevTop 与是否贴底，再重建 DOM 后恢复原位置；只有原本就在底部（<48px）或切换会话时才贴底，且用直接赋值 + `scroll-behavior: auto`、`overflow-anchor: none`，不再平滑滚动抖动。
2. **隐藏面板被销毁重载**：插件面板默认 `whenHidden: close`，切换到别的页面/侧栏标签再回来会重新加载，阅读位置丢失。manifest 面板现在设置 `whenHidden: "keep"`，并把 `engines.orca` 提到 `>=1.4.291`（该字段的最低版本）。
3. **切回会话/页面重开的位置**：按会话记录滚动位置（内存 + localStorage 兜底，不可用时静默忽略），切回旧会话或重载面板时恢复上次位置；历史会话切换不再强制跳到底部。
4. **验证**：`tests/ui.mjs` 新增「重新渲染时保持聊天记录滚动位置」断言（检查 scrollTop 不变且 scrollBehavior 为 auto），共 51 项全部通过；`node --test` 48/48；`orca plugin validate` 通过；真面板截图 `errors: []`。

## 3. 已完成

**手动点名面板（纯原生、无构建，320px ～ 整页）**
- 顶栏：可改标题、新讨论 / 历史 / 导出 / 设置（不再有头像静音入口）。
- 消息区：头像 + 名字的气泡（AI 左、用户右）、每家一色、每次提问前「第 N 问」分隔线、用户消息标注「你 → X」、打字指示器、失败标红并可单条重试；旧会话遗留的总结卡片只读渲染。
- 空状态：3 个示例 chip。
- 输入区：输入框上方三个圆形图标按钮（只有头像和选中态），**点图标＝立刻只发给这一家**；保留预选（发完仍停在这家，回车继续发给它）；`⌘1/2/3`（Windows `Ctrl+1/2/3`）直接发对应一家；新会话无预选时回车不误发、提示先点一家；运行中输入框右侧出现「停止」。
- 底部状态条：每家连接状态圆点 + 文案、总已问次数。
- 历史抽屉：标题 / 已问次数 / 条数 / 参与方 / 时间，打开、删除；设置抽屉：模式、模型、密钥、登录与隐私说明。
- 未登录时的登录引导卡（调用 `council:login`）。
- 无 `window.orca` 时自动进入离线演示（同一份 `council.js` + mock 适配器），便于预览与 UI 自动化。
- 320px 窄屏下顶栏按钮收成图标、三个胶囊保持一行可点，无横向溢出。

**流程逻辑 `council.js`**
- 手动点名统计与推荐：`askStats`（按家统计问/答/失败次数与最近时间）、`recommendTarget`（没问过 → 问得最少 → 最久没问）、`preselect`（新会话为 null，之后保留上一家）。
- `runTurn`：一次只调一家适配器；写一条 `kind:'ask'` 用户消息（带 `to`）→ 调该家 → 写回答（带 `to`/`replyTo`）；单家失败只留错误气泡，不自动换人也不重发；每家在本场第一次被点名时 `fresh=true` 回到它自己的新对话页，同一家追问留在当前网页会话。
- `runNote`：只写一条 `kind:'note'` 用户消息，不发任何请求，下一家的提示词里能看到。
- `retryMember`：删掉失败气泡，用回原来那一问/同一问号重试，不新增提问。
- `runSummary`：固定五节「共识 / 分歧 / 推荐方案 / 风险与待验证 / 下一步」；用户指定哪家就只问哪家（失败直接报错不回退）；未指定按推荐顺序回退；缺节可检测。
- 提示词去玩法化：`promptFor` 首问/同家追问只返回用户原话；换家才拼匿名背景（别家回答 + 新备注 + 当前问题），不出现成员名、`@`、智囊团/群聊/成员等字眼；`summaryPrompt` 用普通用户口吻且材料匿名；旧回答里的 `@某家` 先经 `sanitizeForHandoff` 清理。
- 停止立即中断且不写半截回答；导出 Markdown 到 `~/Downloads`，同名自动加 `-2`、`-3`；旧会话字段容错。

**主进程 `worker.mjs`**
- RPC：`council:session:new` / `council:ask` / `council:note` / `council:retry` / `council:summarize` / `council:stop` / `council:status` / `council:history:list|get|delete` / `council:login` / `council:probe` / `council:config` / `council:export`。
- 一次只跑一件（问 / 重试 / 总结），正在跑时再请求返回 `BUSY`，不会并发驱动两个标签页；`council:session:new` 会先中止当前任务再换新会话。
- 长任务后台跑 + 事件流（`message` / `member-start` / `member-done` / `member-error` / `summary-start` / `summary` / `summary-error` / `done` / `stopped` / `error` / `session` / `state` / `probe` / `export`），handler 立即返回，避免 30s 请求超时。
- `status` 返回 `asking` / `summarizing` / `preselect` / `recommend`；`members` 返回每家 `asked` 与 `lastAskedAt`。
- 会话存 `~/Library/Application Support/AI-Council/sessions/<id>.json`，写入串行排队 + 原子 rename，避免并发覆盖旧快照。
- `council:login` 打开三家标签页并**切到前台**（`tab switch --page … --focus`）；`council:probe` 用同一适配器。
- 设置与密钥：模式/模型进 config.json（不含密钥），Key 只进 Orca secrets；日志不出现 Key，测试有断言。

**适配器**
- `adapters/browser.mjs`：Orca CLI 驱动；状态判定顺序 阻塞 → 未登录 → 已登录（避免「有输入框就算登录」的误判）；标签页按 origin 复用；页面被关掉自动重开重试一次；`text=登录` / `:has-text()` 自带小匹配器（`querySelector` 不支持按文字选）。
- `adapters/api.mjs`：三家端点、Bearer、401/403/404/429 中文提示、超时与空回复处理。
- `selectors/*.json`：只放数据（输入框、发送按钮、回复节点、登录标记、settle/timeout）。

**退役 / 删除**
- 本轮删除自动模式：`runDiscussion`、`runMentionReplies`、`mentionPrompt`、`@` 补全相关 UI/逻辑（`mentionState` / `mentionCandidates` / `insertMention` / `pendingUserMessages` / `consumeUserMessages` / `MAX_ROUNDS`）、轮数/继续讨论/允许互相质疑/静音按钮等界面。
- 更早退役：`engine.js`、`automatic.js`、旧测试 `engine.test.cjs` / `auto.test.mjs` / `panel.test.cjs`、`tests/ui.py`、`adapters/web.mjs`、`spike/login.mjs`、`playwright-core` 依赖与 `node_modules`。

**文档**：`README.md` 重写为手动点名版（点谁发给谁、只记录、推荐、切 API、封号风险、数据流向、开发与测试、试用步骤）、`REPORT.md` 增加第 2.6 节与手动模式说明、`PRIVACY.md` 补充「每次点击只发一家」、`orca-plugin.json` 与 `package.json` 更新描述（版本仍 0.4.0，`trusted-worker`、`secrets:own`、panels 不变）。

---

## 4. 未完成 / 未验证

- **手动模式真机全覆盖**：重构后真机只点过 Gemini 一家一次（见 2.6）；ChatGPT、豆包的手动模式提示词和计数由 mock 测试覆盖，未在真实站点逐一复测；真实面板里鼠标逐家点击、三问连贯、指定总结者的完整流程留给用户试用验收。
- **重启 Orca 后登录态是否保持**：分区是 `persist:orca-browser`，理论上持久，未实测。
- **富文本**：超长回复、代码块、表格这类富文本仍按纯文本读回（`innerText`），会丢失格式。
- **改发给别家 / 撤销发送**：点胶囊立即发送，没有「300ms 撤销」或「改发给另一家」重发功能（未做）。
- **Chrome/Orca 之外的兜底**：没有。插件只支持 Orca 内置浏览器或官方 API。
- **截流风险**：ChatGPT 新版页面在生成过程中没有可用的「停止」按钮选择器，只在文字连续 5 秒不变后才算完成；理论上仍可能在模型长时间思考时提前收尾（面板会显示「重试」）。

## 5. 测试（真实输出）

```
$ node --test
1..47
# tests 47
# suites 0
# pass 47
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1087.451833
```

覆盖：`tests/council.test.mjs`（19，问一家只驱动这一家、连问同一家与预选、新会话无预选、推荐顺序、每家首次点名开新对话、首问只发原话、同家追问不贴上文、换家匿名背景不含成员名/@/玩法字眼、切回不重复自家回答、备注作为补充说明、单家失败只留错误气泡、重试不重复提问、只记录不调 AI、总结指定不回退、未指定按推荐回退、总结提示词匿名无成员名、导出格式、旧会话兼容、mock 确定性）、`tests/browser.test.mjs`（15，状态优先级、页面脚本生成、多节点可见性、`stripPrefix`、三家选择器配置完整性、标签页复用、关闭重开、发送与稳定判定、新对话页、回车兜底、未登录/拦截/无输入框不发消息、超时、过程中被拦截、错误翻译、URL 匹配）、`tests/worker.test.mjs`（14，`council:ask` 只驱动被点一家并新建会话、新建空讨论第一问改标题、预选与统计、`council:note` 不调 AI、未知成员报错、BUSY 拒绝并发、停止保留提问、指定总结者+自动导出、历史增删读与磁盘恢复、密钥不进日志与配置、登录开标签页并切前台、探测状态映射、检查连接不新建/不切换标签页、网页模式只驱动被点标签页并自动标记已登录）。

```
$ node tests/ui.mjs
  ok   离线演示模式已启用
  ok   发往主进程的输入会去掉 undefined 字段（避免 input: Invalid input）：{"name":"council:ask","input":{"memberId":"doubao","text":"你好","nested":{"keep":1},"list":[2]}}
  ok   Markdown 支持标题/粗斜体/删除线/代码/链接/任务列表/表格/引用，并过滤危险 HTML 与链接：{"text":"标题加粗 斜体 删除 行内代码 安全链接 坏链接)列表一 已完成 未完成第一第二引用一行列A列B甲乙js复制const a = 1;<img src=x onerror=alert(1)>","bold":1,"em":1,"del":1,"inlineCode":1,"li":5,"checkbox":2,"checked":1,"table":1,"th":2,"td":2,"quote":1,"pre":1,"codeCopy":1,"heading":1,"safeHref":"https://example.com/a","badLink":false,"img":0}
  ok   新内容会让旧总结标为过期：{"old":true,"fresh":false}
  ok   空状态显示
  ok   空状态有 3 个示例 chip
  ok   输入区三个 AI 图标按钮
  ok   输入区只剩三个图标按钮（在输入框上方）+ 输入框，没有只记录/总结：{"targets":3,"note":false,"summary":false,"icons":[{"text":"G","label":"点一下＝把这句话发给 ChatGPT（⌘1）"},{"text":"✦","label":"点一下＝把这句话发给 Gemini（⌘2）"},{"text":"豆","label":"点一下＝把这句话发给 豆包（⌘3）"}],"above":true}
  ok   图标按钮是较小的圆角矩形：{"w":30,"h":30,"radius":9}
  ok   示例 chip 按钮可点击填入问题
  ok   没有预选时回车不会误发
  ok   提示先点一家
  ok   点 Gemini 后出现打字指示器
  ok   提问靠右显示
  ok   只收到一条回答（只驱动被点的一家）
  ok   回答来自 Gemini：【Gemini】我倾向先算成本再决定：把每一步的
  ok   提问标注发给谁：你 → Gemini
  ok   图标按钮仍有可读的 aria-label：点一下＝把这句话发给 Gemini（⌘2）
  ok   发完预选留在 Gemini
  ok   复制回答按钮可用：已复制到剪贴板
  ok   回车发给预选的那家
  ok   收到第二条回答
  ok   每次提问有分隔线（2 条）
  ok   ⌘1 把问题发给第一家
  ok   ⌘1 后预选切到 ChatGPT
  ok   重新渲染时保持聊天记录滚动位置：{"before":120,"after":120,"scrollHeight":653,"clientHeight":226,"behavior":"auto"}
  ok   导出按钮可用：已导出：ai-council-这版插件要不要先给团队试用？-20261215-1704.md（离线演示：由浏览器下载）
  ok   Toast 关闭按钮可用
  ok   新讨论回到空状态
  ok   新讨论没有旧消息
  ok   新讨论没有预选
  ok   空输入点胶囊会选中并刷新样式
  ok   空输入点胶囊不会发送
  ok   输入法组合中的回车（keyCode 229）不会误发送：{"msgs":0,"value":"拼音半成品"}
  ok   新讨论的第一问成为标题
  ok   历史抽屉列出会话
  ok   历史摘要显示已问次数：已问 1 次 · 2 条 · ChatGPT、Gemini、豆包 | 12/15 17:04 | 已问 3 次 · 6 条 · ChatGPT、Gemini、豆包 | 12/15 17:04
  ok   点击历史条目可打开会话并关闭抽屉：{"closed":true,"msgs":2}
  ok   设置按钮可打开设置，三家各一块
  ok   设置卡片可展开：{"open":true,"fields":9}
  ok   打开登录页按钮有即时反馈：打开登录页失败：离线演示
  ok   检查连接按钮有即时反馈：检查完成：ChatGPT：离线演示；Gemini：离线演示；豆包：离线演示
  ok   检查结果直接显示在设置页：连接检查 | ChatGPT | 离线演示 | 17:04 | Gemini | 离线演示 | 17:04 | 豆包 | 离线演示 | 17:04
  ok   抽屉关闭按钮可用
  ok   设置标签页切换可用
  ok   历史标签页切换可用
  ok   点击遮罩关闭抽屉
  ok   320px 无横向溢出（scrollWidth=320）
  ok   停止按钮可用：提问保留、回答不落盘：{"right":1,"answers":0,"stopHidden":true}
  ok   历史删除按钮可用：3 → 2
  ok   没有页面 console 报错
```

截图：`tests/ui-out/01-empty.png` … `11-wide.png`（含 `09b-probe.png` 设置页检查结果）（320px 侧栏、整页、图标发送、历史/设置抽屉等），以及 Orca 真面板截图 `tests/ui-out/orca-real-panel-340.png`（`errors: []`）。

语法检查：`node --check` 覆盖全部 `.js/.mjs` 通过；`orca-plugin.json`、`package.json`、`selectors/*.json` 均为合法 JSON。

---

## 6. 试用步骤（不安装）

本仓库没有安装脚本，也没有覆盖 `~/Library/Application Support/BaiFox/AI-Council/0.3.0/`。

1. Orca → Settings → Plugins → Development folders，添加 `ai-council/` 目录（或用 CLI 加载开发目录）。
2. 批准 `trusted-worker` 与 `secrets:own`（与 0.3.0 一致）。
3. 打开面板 → 新讨论 → 写一句问题 → **点输入框上方的图标**（如 Gemini），只等这一家回答；再写一句点另一家或直接回车问同一家；需要总结就直接打字让某家 AI 总结，顶栏「导出」检查导出的 Markdown。
4. 想看界面不装也行：双击 `ai-council/panel.html` 进入离线演示（不联网）。
5. 命令行自查：`node --test`、`node tests/ui.mjs`（需 Orca 在运行）、`npm run probe`（需已登录）。

---

## 7. 遗留风险与建议

1. **封号/条款风险不会因换方案消失**：网页模式仍是在用户账号上自动发消息。手动点名一次一家、频率由人控制，显著低于自动连发，但风险不为零；想规避就把该家切到 API 模式或用小号。
2. **站点改版**：所有 DOM 依赖集中在 `selectors/*.json`，改版只改配置；`selector-missing` 会明确提示。
3. **依赖 Orca 窗口在线**：内嵌页面由 Orca 托管，关闭 Orca 即停；标签页被手动关掉时会自动重开。
4. **输入保护**：用户正在别的输入框打字时，Orca 可能拒绝自动输入（`browser_user_composing`），表现为该家失败可重试——这是防止抢键盘的保护，不建议绕。
5. **读回复靠文本**：`eval` 读 `innerText`，富文本/代码块/表格会退化为纯文本；需要结构化导出时后续可加 Markdown 节点提取。
6. **真机覆盖不完整**：手动模式真机只验证了 Gemini 一次点名（2.6）；ChatGPT / 豆包的真实网页手动点名、三问上下文互通、手动模式下的真实总结导出，以及重启 Orca 后登录态保持，建议作为第一轮试用验收项。
7. **功能未做项**：点胶囊即发没有撤销窗口；没有「改发给另一家」重发；`Tab` 换人未绑定（用鼠标点胶囊或 `⌘1..3`）。

---

## 8. 0.5.0 富媒体回复兼容（2026-12-16）

### 8.1 目标与调研

用户要求不只支持 ChatGPT 生图，还要兼容豆包视频/流程图、Gemini 交互式 HTML 和 3D 预览等。先在真实登录页里逐站检查 DOM 与产物路径：

| 站点 | 富媒体 | 真实页面里的形态 | 插件策略 |
| --- | --- | --- | --- |
| ChatGPT | 生图、代码生成的图表 | `generated-image-gallery` / `generated-image-preview` 里的 blob 图；Python/matplotlib 返回 `data:application/octet-stream;base64,...` | 页面内 fetch blob；data URL 按魔数嗅探 png/jpeg/webp/gif |
| Gemini | 生成图片、`inline-preview` 交互预览（流程图、3D 太阳系等） | 生成图是 `generated-image > single-image > img` 的 blob；预览源码在 Monaco 编辑器里，点「代码」后 `getModel().getValue()` 可读 | blob fetch 失败时把已加载的 `<img>` 画到 canvas 导出；预览点「代码」读源码、最多等约 3.75 秒，再切回「预览」 |
| 豆包 | 生图、生成视频、HTML/SVG 流程图、HTML 代码块 | 图片是 CDN 外链；视频先回「生成好后主动发送」，最终视频卡片点播放后才在右侧画布挂 `<video>`；HTML 是 `<pre data-code-language="html">` / 代码块 | 外链图片/视频在 Node 侧下载；视频卡片懒加载时自动点播放、取到签名 mp4 URL 后按 Esc 关画布；HTML 源码用面板内沙箱 iframe 自行渲染 |

### 8.2 统一数据模型

- 适配器 `reply()` 仍可返回纯文本；有富内容时返回 `{ text, images, videos, htmls }`，无内容的字段不出现（保持 0.4.0 图片-only 测试的 `deepEqual` 契约）。
- `images: [{ id, mime, data, alt }]`：png/jpeg/webp/gif，最多 4 张，单张 base64 ≤11MB（原始约 8MB）。
- `videos: [{ id, mime, data, alt }]`：mp4/webm/quicktime/ogg，最多 2 个，单个 base64 ≤32MB（原始约 24MB）。
- `htmls: [{ id, kind:'html', title, source }]`：最多 3 个，单个源码 ≤600KB；只接受 HTML/SVG 源码，不把任意脚本当 HTML 渲染。
- `council.js` 负责清洗、入库、事件、导出：`sanitizeVideos` / `sanitizeHtmls` 拒绝错误 MIME、非法 base64、超限内容；`roundAnswers` 会显示「回复了 N 个视频 / 包含 N 个交互预览」；`toMarkdown` 导出图片 data URL、`<video controls src="data:...">` 和 HTML 代码块。

### 8.3 桥接与面板

- 会话文件仍保留完整 base64 / HTML 源码；`panelSession` / `panelPayload` 只把元数据发给面板，事件里也不带正文，避免超过 1MiB 桥上限。
- 新增通用分片 RPC `council:asset`（每片 200000 字符，按 `id` 连续取到 `next < 0`），图片继续兼容原 `council:image`；视频和 HTML 源码都走新 RPC。
- 面板：图片支持点击放大；视频使用原生 `<video controls playsinline>`；HTML 预览用 `sandbox="allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups"` 的 iframe，**不授予 `allow-same-origin`**，预览脚本无法访问面板 DOM、桥和登录态；可「放大」进入全屏预览，Esc 或点遮罩关闭。
- 纯图片/视频/HTML 回复不再显示无效的「复制」按钮；文本 + 富媒体混排时正常显示复制。

### 8.4 真实抓取验证（2026-12-16）

| 场景 | 结果 |
| --- | --- |
| ChatGPT 生图 / Python 图表 | 图片抓取与 `{ text, images }` 返回正常；图表 data URL 通过魔数识别为 PNG |
| Gemini 生成图片 | blob fetch 被页面策略拦截后，canvas 兜底成功；真实图片 864×1152，base64 693544 字符 |
| Gemini `inline-preview`（登录流程图 / 3D 太阳系） | 自动读取 Monaco 源码成功：16205 字符 / 7937 字符；面板沙箱 iframe 可渲染 |
| 豆包 HTML/SVG 流程图 | 从回复 HTML 代码块抓到 3119 字符源码，面板预览正常 |
| 豆包视频 | 真实卡片默认只有封面；点播放后从画布面板取到签名 mp4（1280×720，约 5 秒），Node 下载成功，base64 1693312 字符 |
| 豆包异步视频完整链路 | 插件发送「确认」后先流式输出「我将为你生成…」、再回「大约需要 1-3 分钟」；`awaitingVideo` 两次都继续等待，约 2 分钟后拿到「你的视频生成好了。」+ 1 个 `video/mp4`，真实面板截图里是可原生播放的视频（0:05，1280×720） |
| 桥接尺寸 | `council:status` 只含元数据，视频/HTML 通过 `council:asset` 分片；每片低于 1MiB |

### 8.5 测试

```
$ node --test
1..59
# tests 59
# suites 0
# pass 59
# fail 0
```

新增覆盖：页面脚本识别视频/交互预览、跳过视频封面图、适配器返回视频与 HTML、异步视频（流式半句 + 1-3 分钟提示）继续等待、council 清洗/入库/事件/导出、worker 的 `council:asset` 分片与 1MiB 限制、UI 视频控件 + 沙箱 iframe + 放大/关闭。UI 冒烟共 57 项（`node tests/ui.mjs`，全部通过，含真实视频与沙箱 HTML 渲染）。

### 8.6 边界与已知限制

- API 模式仍只返回文本，不调用网页版的生图、视频、联网或 HTML 预览工具。
- 豆包「超级任务 / 写文件」式产物可能超过等待上限（ChatGPT/Gemini 4 分钟、豆包 6 分钟）；超时会标红，可在标签页里查看是否已生成后重试。只提取回复中的 HTML 代码块 / iframe，不解析超级任务的文件卡片。
- 豆包视频卡片需要点一次播放才能拿到真实地址，插件会自动点并随后关闭画布；这会短暂打开右侧画布面板。
- 交互式 HTML 的 CDN 资源需要联网；沙箱不授予同源权限，依赖同源存储或跨窗口能力的页面可能不完整。
- 站点改版仍可能影响选择器或懒加载播放器结构，富媒体失败时会跳过并在日志里记录，不会让整条文字回复失败。

### 8.7 清单与发布

- `orca-plugin.json` / `package.json` 版本升到 `0.5.0`，manifest 描述加入富媒体；按 Orca 提示移除了已废弃的 `publisher` 字段（`engines.orca` 已 ≥1.4.246，目录会从仓库 owner 推导 `diqibadao.ai-council`），清除商城页面上的「publisher is deprecated」作者提示。
- 本地 `orca plugin validate` / `inspect` 通过，开发插件（`local.ai-council`，由目录推导）重载后版本为 0.5.0；`orca plugin shot` 真面板 `errors: []`，截图见 `.orca/shots/local.ai-council-council.png`。
- 商城仓库 `https://github.com/diqibadao/ai-council` 根目录同步本次插件文件，提交并推送 `main` 与 `v0.5.0` tag；Orca 社区目录会按 tag 自动生成 `0.5.0` 发布条目。
