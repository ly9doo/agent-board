# Agent Board · 多 Agent 实时进度监控看板

本机轻量看板：把 **Antigravity / Codex / ZCode（智谱）/ Gemini** 四个 Agent 的任务进度与 `~/.ai-memory` 共享记忆聚合到一个页面，SSE 秒级推送（Gemini 那一列目前只有客户端活动元数据，没有会话卡片；四端都可以当主 Agent，见「四个 Agent 的主 Agent 规则」）。
每张运行中的卡片顶部实时显示它此刻在做什么（正在思考 / 正在修改文件 / 正在执行命令 / 等待用户输入 …）、这一阶段已经持续了多久、日志最近一次写入是多久之前，耗时过长会提醒，见「实时阶段」。
纯 Node.js 内置模块 + 原生 HTML/CSS/JS，**零第三方 npm 依赖**；监控用到的数据源**始终只读**。

另有三项配套能力：**「用量」面板**（各 Agent / 模型的生成速度、今日消耗、上下文余量与限额重置，数据全部取自本机日志）、**「记忆配置」面板**（换新机器时按 1 → 7 把多 Agent 协作配起来：扫描本机装了哪些 Agent、推荐并选定主 Agent、给出模型分工建议并按任务调配执行 Agent 与模型、建立共享记忆、让各端遵循同一套规则）与 **macOS 后台托管**（登录自启、退出后自动拉起）。
「记忆配置」面板带来的写入范围严格限定在白名单内，见「安全模型」。

看板里没有写死的用户目录：各端的数据目录、指令文件、记忆目录、可执行文件的位置都由当前用户的主目录拼出来，装没装、装在哪都是启动后现查的。把整个目录拷到另一台机器上，打开「记忆配置」按 1 → 7 走一遍即可，见「换新机器」。

```
agent-board/
├── server.mjs            # 采集 + HTTP/SSE 服务（仅监听 127.0.0.1）
├── processes.mjs         # 本机 Agent 命令行进程识别：只读 ps 的 pid / 启动时间 / 进程名，用于「刚启动」占位卡片与纠错
├── usage.mjs             # 用量采集：从各端日志只读提取速度、今日消耗、轮次、上下文与限额重置
├── memory-config.mjs     # 记忆配置：路径白名单、状态检测、标记块幂等替换、标准模板
├── setup-wizard.mjs      # 新机器向导：环境扫描、主 Agent 推荐、各 Agent 可用的模型与分工建议（只读）
├── model-catalog.mjs     # 各 Agent 自带的模型目录：Codex 客户端缓存的清单、ZCode 与 Antigravity 应用包内置的清单（只读，只取模型名一类元数据）
├── locate.mjs            # 可执行文件定位：各端的命令行入口与 Node（只做存在性检查，不执行任何命令；macOS 找应用包，Windows 找安装目录）
├── skills-installer.mjs  # 技能包：共享记忆规则、同步技能与派发技能的生成、检测与安装（派发技能装两处；派发脚本有 bash 与 PowerShell 两版）
├── start.sh              # 启动 / 后台托管 / 状态查看 / 平滑重启
├── README.md
├── test/                 # 模块自测：node --test test/
│   ├── locate.test.mjs
│   ├── model-catalog.test.mjs
│   ├── processes.test.mjs
│   ├── setup-wizard.test.mjs
│   ├── memory-config.test.mjs
│   ├── skills-installer.test.mjs
│   └── usage.test.mjs    # 只用合成日志，不读真实目录
└── public/
    ├── index.html        # 页面骨架 + SVG 图标精灵
    ├── style.css         # 设计 Token（深色 / 浅色）与响应式布局
    ├── app.js            # 渲染与 SSE 客户端
    └── config-panel.js   # 「记忆配置」弹窗（1 → 7 七个 tab：左 tab、右内容）
```

## 启动

```bash
./start.sh                              # 前台启动，Ctrl+C 停止
./start.sh --open                       # 就绪后用默认浏览器打开
AGENT_BOARD_PORT=18800 ./start.sh       # 换端口
# 等价的直接启动方式（PATH 上有任何 ≥ 22.13 的 node 都可以）：
node server.mjs
```

启动后访问 **http://127.0.0.1:18765**（或 http://localhost:18765）。
若端口上已有本服务实例，`start.sh` 会直接提示「已在运行」并退出。

环境要求：Node ≥ 22.13（自带 `node:sqlite`）；本机为 v26.9.0。若 `node:sqlite` 不可用，会自动回退到系统 `sqlite3 -readonly`。
`start.sh` 找 Node 的顺序与派发脚本一致：`AGENT_BOARD_NODE` → `~/.local/bin/node` → `PATH` 上的 `node`；找不到时按提示装到其中一处或用变量指定。

### 后台托管（macOS）

前台启动的实例会随终端窗口一起退出。装成 LaunchAgent 之后，登录即启动，进程退出或崩溃后由 launchd 自动拉起：

```bash
./start.sh --install-launchd        # 安装并立即启动（端口上有前台实例时先请它退出，再由 launchd 接管）
./start.sh --status                 # 运行方式、进程、在线页面数、待生效的代码更新、后台服务状态
./start.sh --restart                # 平滑重启：已打开的页面自动重连
./start.sh --uninstall-launchd      # 停止并卸载
```

- 配置文件：`~/Library/LaunchAgents/com.local.agent-board.plist`（权限 `600`）。再次执行 `--install-launchd` 会用当前的环境变量重新生成，旧文件备份为 `.bak`。
- 日志：`~/Library/Logs/agent-board/server.log`。
- 端口被**其他程序**占用时拒绝安装；要先把它关掉。
- 这是当前用户的 LaunchAgent（登录后启动），不是系统守护进程，不需要管理员密码。
- 托管实例的环境变量取自安装时的快照：改了 `AGENT_BOARD_PORT`、`AGENT_BOARD_TICK_MS` 等，需要重新执行一次 `--install-launchd`。

### 当作独立桌面窗口使用

服务在后台运行后，可以把看板从浏览器里「摘」出来，变成一个有自己的窗口和程序坞图标的独立应用：

- **Chrome / Edge**：打开 http://127.0.0.1:18765，点地址栏右侧的「安装」图标；或菜单 →「保存和分享」→「将页面作为应用安装」。旧版本是「更多工具 → 创建快捷方式」，勾选「在窗口中打开」。
- **Safari**：菜单「文件 → 添加到程序坞」。

安装后它出现在「应用程序」文件夹里，可拖到程序坞；配合上一节的后台托管，开机登录后点一下图标就能用。菜单名称随浏览器版本略有差异。
独立窗口与浏览器标签页访问的是同一个本机地址，安全模型不变。

### 更新代码后

服务启动时会记录代码指纹，之后每次采集都会比对：

- 只改了 `public/` 下的页面文件：页面顶部出现提示条，点「刷新页面」即生效。刷新后提示条自动消失；之后才打开的页面也不会看到它（页面只和自己加载时的文件指纹比对，而不是和服务启动时比）。所以服务重启之后，重启前就打开、且落后于文件的页面照样会提示刷新，不会因为新进程回答「启动以来没变」而漏掉。
- 改了服务端模块（`server.mjs`、`processes.mjs`、`usage.mjs`、`memory-config.mjs`、`setup-wizard.mjs`、`model-catalog.mjs`、`locate.mjs`、`skills-installer.mjs`）：提示条出现「重启服务」按钮，点击后平滑重启（托管时由 launchd 重新拉起，独立进程时先拉起新进程再让出端口），页面自动重连。命令行里对应 `./start.sh --restart`。
- `./start.sh --status` 也会列出有没有待生效的改动。

## 换新机器：记忆配置 1 → 7

打开顶栏的「记忆配置」，左侧是 1 → 7 七个 tab，点一个，右侧显示该步的内容，每个 tab 下有一行该步的状态（如「已安装 3/3」「尚未选择」），照着走一遍即可。每一步的依据都来自只读检测，页面上写明；只有点「保存 / 写入 / 安装」类按钮并确认后才会改动文件。

| 步骤 | 做什么 | 依据（全部只读） |
| :--- | :--- | :--- |
| **1. 环境扫描** | 各端一张卡片：数据目录、桌面应用（仅 macOS）、命令行入口、有没有历史会话；并写明这一端能把任务派给谁、能不能被派发；装了但找不到命令行的端，卡片下方写明怎么让它能被找到（按这台机器的平台：装在哪、用哪个环境变量指定） | 目录与文件的存在性检查。可执行文件按「环境变量指定 → 应用包内置 → 用户目录 → `PATH`」查找（Windows 上 Codex 在 `PATH` 之后还补查 npm 全局目录与 WinGet 的 Links 目录），找不到如实显示「未找到」 |
| **2. 选择主 Agent** | 推荐一个主 Agent 并列出理由，也可以自己选；点「保存为主 Agent」生效，随时可改 | 上一步的结果：能不能派发、可派发的对象有几个、用过没有、有没有桌面应用。四端（Antigravity、Codex、ZCode、Gemini）都能当主 Agent；Antigravity 可派发的对象最多（它自己没有可调用的原生建会话协议，不能被派发），所以通常推荐它；Gemini 当主 Agent 走本地 MCP 工具，桌面端能否注册未验证 |
| **3. 模型与分工** | 顶部徽章显示「使用默认推荐」或「已自定义分工（N 项）」。四张任务步骤卡片：①理解需求 · 拆分任务 · 验收结果 · 写回共享记忆——固定由主 Agent 执行（虚线卡片，不能换执行 Agent，但用的模型与推理强度可以自己选，选的写进分工路由供主 Agent 参考）；②实现类任务；③查问题 · 解决 bug；④只读排查 · 代码评审——后三步各有「执行 Agent / 使用模型 / 推理强度」三个下拉，可按任务调配：执行 Agent 可选主 Agent 亲自执行或可被派发的目标（不可选的原因分三种写明：本机没有可派发的对象、这一端没有命令行不能被派发、这一端的命令行不可用，后两种附「怎么让命令行能被找到」的办法），模型随所选端联动（近期用过的带速度 / 次数 / 强度元数据，目录里没有的单独标注），推理强度只在模型有多个档位时出现。改完点「保存分工配置」；与默认推荐不同的步骤标「已调配」并可单独「恢复默认」 | 各 Agent 自带的模型目录，加上本机日志里出现过的模型元数据：模型名、推理强度、次数、速度、最近使用时间（见下方「模型清单是怎么来的」）；默认推荐按固定规则计算并写明依据 |
| **4. 建立共享记忆** | 检测记忆目录（默认 `~/.ai-memory`：`MEMORY.md` + `projects/`）是否就绪，缺了点「初始化标准模板」；也可以改成主目录内的其它目录 | 目录存在性 |
| **5. Agent 接入** | 五张卡片（Antigravity、Codex、ZCode、Gemini、Claude Code）：除 Gemini 外同一种样式：状态 → 生效的文件 → 需要你做的事；Gemini 不走指令文件接入，它的卡片只说明当主 Agent 时的本地 MCP 派发入口（状态如实写「未验证」：桌面端注册与额度归属都未验证，看板不写它的任何配置）。按钮只有四种：写入约定 / 追加托管块 / 更新托管块 / 更新规则文件。Claude Code 只在这一步接入约定：全局指令文件是 `~/.claude/CLAUDE.md`，没有这个文件时显示「未接入」；它不能选作主 Agent，也不参与分工与派发，看板不监控它的会话。卡片下方的「首页展示」用来勾选哪些 Agent 在首页占一栏（至少留一个）：只改看板自己的 `config.json`，点「保存首页展示」即生效，不需要确认 | 指令文件里有没有约定、托管块与当前模板是否一致；Antigravity 另看技能包里的规则文件；Claude Code 只看 `~/.claude/CLAUDE.md` 这一个文件，`~/.claude` 下的其它文件不读 |
| **6. 安装技能包（可选）** | 把共享记忆规则、同步技能、Codex / ZCode 派发技能装进 Antigravity 的插件目录；两个派发技能同时装进 Codex 与 ZCode 读取技能的 `~/.agents/skills/`，这样无论主 Agent 选哪一端，都能把任务直接派给其它 Agent 的命令行。派发只允许一层，被派发出去的会话不能再派发 | 技能包里的文件与模板比对（派发技能包的两个安装位置分别显示）；派发脚本要用的 Codex / ZCode 命令行与 Node 是否找得到 |
| **7. 按项目接入（可选）** | 需要按项目写入时，把约定写进项目根目录的 `AGENTS.md`（可选 `CLAUDE.md`） | 最近项目取自 ZCode 设置与任务索引（只取路径），也可手动添加 |

**托管块**是全局指令文件里由看板维护的一小段文字，用 `<!-- ai-memory:start -->` 和 `<!-- ai-memory:end -->` 两行标记包住；各端的托管块内容完全一样：开始任务前先读共享记忆目录里的 `MEMORY.md`，完成里程碑后把进展写回对应项目档案的「交接日志」，v1.6.3 起还有一条「按分工路由派活」（见下方「主 Agent 怎么知道该派发」）。所以无论在哪个 Agent 里做了任务，记录都落在同一个地方。

| 按钮 | 什么时候出现 | 做什么 |
| :--- | :--- | :--- |
| 写入约定 | 全局指令文件还不存在 | 新建文件并写入托管块 |
| 追加托管块 | 文件里已有你手写的记忆约定，但还没有托管块 | 原文一字不改，只在末尾追加托管块 |
| 更新托管块 | 托管块还在，但与当前模板不一致（切换了记忆目录，或看板升级了模板） | 只替换两个标记之间的内容 |
| 更新规则文件 | 仅 Antigravity 经技能包接入，且技能包里的规则与模板不一致 | 用当前模板覆盖技能包里的 `rules/shared-memory.md` 这一个文件 |

每次改动前都在同一目录留一份 `.bak` 备份；托管块两个标记以外的内容永远不会被改写。

### 模型清单是怎么来的

「3. 模型与分工」的模型下拉与折叠参考区里每个 Agent 一组清单，由两部分合并：**各 Agent 自带的模型目录**（这一端「可用」的模型）和**本机近期实际用过的模型**。目录里没有、但日志里出现过的模型也列出，并标注「不在自带清单」；用过的排前面。

| 自带目录 | 读什么 | 取什么 | 口径 |
| :--- | :--- | :--- | :--- |
| Codex | `~/.codex/models_cache.json`（Codex 客户端从服务端拉取后缓存的模型清单） | 模型名、显示名、默认与可选的推理强度档位、上下文窗口、优先级；清单的更新时间一并显示 | 标记为隐藏的不列出；文件里其余字段（含账号标识）解析后即丢弃，不输出 |
| ZCode | ZCode 应用包内置的提供方模板清单（macOS：`ZCode.app/Contents/Resources/config/provider/zcode-builtin.json`；Windows：安装目录下的 `resources\config\provider\zcode-builtin.json`） | 模型名、提供它的模板名、清单版本 | 这是安装包自带的全量清单，不是你在 ZCode 里实际配置的提供方——那份配置含凭据，看板不读；清单里停用的不列出 |
| Antigravity | 没有清单文件：从应用包的程序文件（macOS：`Contents/Resources/bin/language_server`；Windows：安装目录下的 `resources\bin\language_server.exe`）里取「模型显示名（档位）」，按命名规则推出模型名 | 模型名、档位 | 分段读取，每次只在内存里放一小段；程序文件里确实存在这个模型名才列出。应用包找不到时只列近期用过的模型 |

看板不读取任何模型或凭据配置（见「安全模型」），所以目录里有某个模型，不等于当前账号一定能用，以各 Agent 自己的界面为准。你自己添加的提供方（例如中转）的模型不在自带目录里，用过之后才会出现。

近期用过的模型来自三处，口径不同，页面上分别标注：

| 来源 | 读什么 | 给出什么 | 口径 |
| :--- | :--- | :--- | :--- |
| ZCode 任务索引 | `tasks` 表按模型分组计数 | 模型名、提供方标签、任务数、最近使用 | 全部历史 |
| 用量登记簿 | 今天的日志（见「用量面板」） | 今日次数、生成速度 | 仅今天；刚启动或重启后要读一会儿才补全，期间页面会提示 |
| 近 7 天会话日志 | Codex `rollout*.jsonl` 里的 `turn_context` 行、Antigravity `transcript.jsonl` 里的规划回复行；只读每个文件尾部（≤8MB），总量有上限 | 模型名、推理强度、次数、最近使用 | 近 7 天，只少不多 |

分工建议的默认推荐按固定规则计算：主 Agent 负责理解需求、拆分任务、验收结果、写回共享记忆；可派发的两端里，有速度数据且最快的一端去做实现类任务，另一端负责查问题 · 解决 bug 与只读评审（在本机近期用过的模型里挑推理最强的那个）。「哪些模型适合做什么」另行给出：推理强度高的模型 → 复杂任务；轻量任务优先用有速度数据里最快的，没有速度数据就用得最多的；用得多 → 加分。每条建议都写明依据，最终由你决定。

「3. 模型与分工」里按任务调配并保存后（`set-dispatch-plan`，存在看板 `config.json` 的 `dispatchPlan` 字段，只含调配过的任务）：向导把已保存且当前主 Agent 下合法可用的调配套用到对应步骤上（标记「已调配」），目标 CLI 不可用或主 Agent 换成不可派发端时安全回退到默认推荐并写明原因；与默认推荐一致的步骤不写入（等于恢复默认推荐）。装了技能包时，看板还会把路由镜像到各安装位置：Antigravity 插件根目录一份 `dispatch-plan.json`，`~/.agents/skills/` 里每个派发技能包的 `scripts/` 下各一份（只有主 Agent 与各任务派给哪端、用什么模型，绝无凭据）。派发脚本先找脚本同目录的那份，没有再找插件根：Codex 派发脚本带 `--task <implement|debug|review>` 时按它选模型与推理强度（`-m` / `-c model_reasoning_effort=…`），ZCode 的派发脚本带 `--task` 时由派发助手按同一路由给被派发的会话指定模型与推理强度（ZCode 命令行本身没有指定模型的参数，走的是 ZCode 自带的应用协议，见下方「按路由给 ZCode 会话指定模型」）。没有可派发的对象时（其它 Agent 未安装或命令行不可用），三个任务的 Agent 下拉禁用（由主 Agent 自己执行），但仍可调配它用的模型；Antigravity 没有命令行，只能当派发方，不会出现在执行 Agent 的可选项里。

四端都能当主 Agent 发起派发：Antigravity 从插件目录读取派发技能，Codex 与 ZCode 从用户级技能目录 `~/.agents/skills/` 读取，所以两个派发技能在两处各装一份；Gemini 走 Agent Board 的本地 stdio MCP 服务（`agent-board-mcp.mjs`，见「四个 Agent 的主 Agent 规则」）。

**从 Codex 里派发**：Codex 默认的沙箱（只读，或工作区可写但不联网）不允许被派发的命令行联网、也不允许它写自己的会话目录（`~/.zcode` / `~/.codex`），派生命令会被拦（实测报错是 `Operation not permitted` 与 `can't create temp file for here document`）。这时需要在 Codex 里批准这一条命令在沙箱外运行，或以允许联网与写入的权限启动 Codex；派发技能说明里写了让主 Agent 这样申请。

**主 Agent 怎么知道该派发**（v1.6.3 起）：分工不只是画在看板上。`dispatch-plan.json` 里多了一段 `effective`——当前主 Agent 下四步的**实际执行者**（含默认推荐，与「3. 模型与分工」面板上一致；`customized` 标出哪些是你手动调配的）：看板启动 15 秒后写第一次，之后每 5 分钟刷新一次（默认推荐会随日志变化），保存主 Agent / 分工、安装技能包时也会同步。三处说明告诉主 Agent 去读它并照做：

1. 各端全局指令文件的托管块多了一条「按分工路由派活」——Codex / ZCode / Claude 当主 Agent 时只有这一条常驻指令会说「按路由派」（此前只有 Antigravity 的插件规则有）。
2. 两个派发技能的说明多了一节「什么时候该用本技能」，`description` 也写明「分工路由把这类任务派给 X、而你是主 Agent 时也使用」，不再只靠你说「让 ZCode 干」才触发。
3. Antigravity 的共享记忆规则同样改成按 `effective` 路由（此前没调配的任务一律「按主 Agent 当场的判断」）。

规则是：`primaryAgent` 是你、且环境里没有 `AGENT_BOARD_DISPATCHED` 时才是主 Agent；路由给别的 Agent 的任务用派发技能派出去，路由给自己的自己做；你当面指定了谁来做的听你的。这只是写给主 Agent 的说明，不是强制：它仍可能自己做（尤其是派发命令被沙箱拦住又没获批时），要确定性就当面说一句「让 ZCode 干」。

**按路由给 ZCode 会话指定模型**（v1.6.4 起）：面板上给每一步配的模型，派出去的会话会真的用它。Codex 一侧派发脚本本来就按路由传 `-m` 与推理强度（v1.6.4 起默认推荐也算数，不再只认手动调配过的）；ZCode 一侧命令行没有指定模型的参数，所以派发技能包里多了一个零依赖的派发助手 `zcode-dispatch.mjs`：主 Agent 派发时带 `--task <implement|debug|review>`，脚本从 `dispatch-plan.json` 的 `effective` 取这个任务的模型与推理强度，交给助手走 ZCode 自带的 `app-server --stdio` 协议——建会话、`session/setModel` 切到路由里的模型、发任务、等 `turn.completed`，把最终回复打印到标准输出（`--out` 照常写文件）。本机实测（ZCode 0.18.0）：路由默认推荐 `glm-5.4`，派出去的会话日志里记录的模型就是 `glm-5.4`，而 ZCode 自己的默认模型是 `glm-5.3`。几条边界：

- 只有任务**发出之前**的失败才退回原来的无头方式（用 ZCode 默认模型照常派发）：模型在 ZCode 里不可选（退出码 3）、协议不可用或会话没建起来（4）、没有要指定的模型（5）。任务发出后只报成功或失败，不会跑两遍。
- 模型名要与 ZCode 里可选的名字一致（如 `glm-5.4`，或带提供方的全名 `new-provider/glm-5.4`）；同一个名字在两个提供方下都有时取当前默认模型所在的提供方，不跨提供方猜（另一个提供方下可能是另一套计费）。
- 路由里没写推理强度、或写的档位这个模型没有时，用这个模型的默认档位（ZCode 要求带推理档位的模型必须指定档位）。
- `resume --last`、`--max-turns` 不能与指定模型同时用，脚本会提示并照旧不指定模型；续跑要指定模型用 `resume --session <ID>`。
- 只改这一个会话的模型（`persistAsWorkspaceLastUsed: false`），不动你在 ZCode 里上次用的模型。
- 这走的是 ZCode 内部协议，没有公开文档，ZCode 升级后可能变；变了的后果是每次都退回无头方式并在标准错误里说明，派发本身不会断。

**防循环派发**：派发只在「主 Agent → 执行者」这一层生效。派发脚本启动被派发的会话时设置环境变量 `AGENT_BOARD_DISPATCHED`（值是调用方经 `--primary` 声明、并已与分工路由核对过的入口身份）与 `AGENT_BOARD_DISPATCH_DEPTH`，并在任务说明前加一段「你是被派发的执行者，只完成本任务，不要再派发」的前言；环境里已经有 `AGENT_BOARD_DISPATCHED` 的会话再调用任何派发脚本都会被直接拒绝（只读的 `list-*` 除外）。技能说明与共享记忆规则里也写明「只有主 Agent 发起派发」。 PowerShell 版派发脚本（仅 Windows 安装）同样有这道拦截与环境标记；前言在 Windows 上对单行的任务说明用空格接上、多行的空一行。PowerShell 版已在 Windows 上用假的 `codex` / `node` 桩验证通过（Windows 10、Windows PowerShell 5.1）；真实的派发仍没有在 Windows 上跑过。

**入口身份 `--primary`（必填）**：派发脚本（Codex / ZCode 两个技能包，bash 与 PowerShell 版一样）都必须带 `--primary <codex|zcode|gemini|antigravity>`，按**调用方当前所在的客户端**固定填写——从 Codex 里调用填 `codex`，从 ZCode 里填 `zcode`，从 Gemini 里填 `gemini`，从 Antigravity 里填 `antigravity`；技能说明里的示例也是这么写的。脚本把它原样透传给统一入口（`native-dispatch-cli.mjs dispatch --primary …`）或派发助手（`zcode-dispatch.mjs … --primary …`），由入口与分工路由里的 `primaryAgent` 核对，一致才发出。身份**不从路由文件里读、不由任务说明自报、也不从 Agent Board MCP 的工具参数里接收**——同一个技能包可以由不同的主 Agent 读取，只有调用方自己知道自己在哪一端；Agent Board 的 MCP 服务（`agent-board-mcp.mjs`）同理，注册命令里固定带 `--primary <身份>`，缺失或不合法时服务不起。缺失或不合法 → 参数错误（退出码 2），什么都不启动（ZCode 版在这之前也不建入口软链接、不写 `~/.zcode`）；与路由里的主 Agent 不一致 → 阻断（退出码 6），任务不发出。显式 `--board-visible` 的旧无头方式不经过入口，脚本自己核对：路由文件读不到或没选主 Agent 时同样阻断（退出码 6），不再静默回落。这是本机的编排约定，不是操作系统级鉴权：它约束的是本机路由与「只派一层」，不是对调用方的系统级认证。

**四个 Agent 的主 Agent 规则**：Agent 注册表里四端 `antigravity | codex | zcode | gemini` 完全同级，都可以在「2. 选择主 Agent」里选为主 Agent，没有给 Gemini 单独定的规则；差别只在「能不能作为派发目标」和「当主 Agent 时从哪个入口派发」：

| Agent | 能当主 Agent | 能被派发 | 原生会话协议（会话类型） | 当主 Agent 时的派发入口 |
| --- | --- | --- | --- | --- |
| Antigravity | 是 | **否**（没有可调用的原生建会话协议，不能被虚构成已满足 `client-required` 的目标端） | — | 插件目录里的派发技能 |
| Codex | 是 | 是 | Codex 自带的 `app-server`（thread） | `~/.agents/skills/` 里的派发技能 |
| ZCode | 是 | 是 | ZCode 自带的 `app-server --stdio`（session） | `~/.agents/skills/` 里的派发技能 |
| Gemini | 是 | 协议上可以（Gemini.app 内置 `agy` 的 ACP，conversation），但 `client-required` 要的桌面侧会话列表当前没有，派给它的任务会在发送前阻断 | 同左 | Agent Board 的本地 stdio MCP 服务 `agent-board-mcp.mjs`（工具 `dispatch_agent` / `get_dispatch_status` / `get_dispatch_result`）；Gemini 桌面端能否注册本地 MCP **未验证** |

主 Agent 负责理解需求、拆分任务、按 `effective` 分工派发、跟踪与汇总；规划、派发说明、状态跟踪和汇总消耗的是**主 Agent 自己的额度**，目标 Agent 执行任务消耗的是**目标 Agent 自己的额度**；Agent Board 的本地路由、MCP 通信和会话 ID 传递本身不产生模型 Token。防循环规则对四端一样：只有根会话里的主 Agent 能发起派发，被派发出来的会话只是执行者（`AGENT_BOARD_DISPATCHED`）。所有入口都要带调用方固定的入口身份 `--primary`（见上一段），这是本机的编排约定，不是操作系统级鉴权。

**入口命令**（都要求 `--primary`，缺失 / 不合法 → 退出码 2，什么都不启动）：

- Codex / ZCode 当主 Agent：`~/.agents/skills/delegate-to-<目标>/scripts/<目标>-dispatch.sh exec --primary <你的身份> [--task implement|debug|review] [--cwd DIR] [--write] [--out FILE] [PROMPT|-]`（Windows 是同名 `.ps1`；技能说明里的示例按你所在的客户端填好了身份）。
- 统一派发入口（技能脚本内部转到的就是它）：`node native-dispatch-cli.mjs dispatch --primary <身份> --target <codex|zcode|gemini> --task <implement|debug|review> --prompt-file FILE [--workspace DIR] [--model 模型] [--effort 档位] [--json]`，以及 `status` / `result --dispatch-id ID`。任务说明只走 `--prompt-file` 或标准输入，不进命令行参数。
- Gemini 当主 Agent：`node agent-board-mcp.mjs --primary gemini`（stdio MCP；缺 `--primary` 时服务不起）。看板只给一段可审阅的启动配置，不读、不改 Gemini 的任何配置；`agy mcp add` 管理的是 Antigravity CLI 的配置，不能据此说已注册到 Gemini 桌面。

**原生会话可见性（缺省 `client-required`）**：一次派发只有在目标端**原生创建出持久会话、拿到原生会话 ID，并在目标客户端自己的列表里确认收录**之后才算成功。状态分两层：`clientVisibility` 取 `created`（协议已返回会话 ID）/ `confirmed`（客户端列表里确认到了）/ `unconfirmed`（建了但当前版本确认不了列表，只能展示为「待客户端确认」，不能报成功）；派发结果 `status` 取 `created` / `running` / `completed` / `blocked` / `failed`。各端「客户端列表」的可信依据只读结构列、不读标题与正文：Codex 是 `~/.codex/sqlite/codex.db` 的 `local_thread_catalog` 加 `~/.codex/state_5.sqlite` 的 `threads`（目录行的 host 与 hosts 表都标为本机——`host_kind = local`，缺 hosts 行不算；未归档、没有父线程、来源在桌面列表范围内、工作区一致），ZCode 是 `~/.zcode/v2/tasks-index.sqlite` 的 `tasks`（未归档、未删除、工作区一致）；Gemini 当前没有可信的桌面侧列表（Gemini.app 的本地数据库含账号信息，看板不读）。库不存在、结构不认识、ID 不在列表里，一律按「确认不了」处理。

阻断（退出码 6，任务不发出、不回退）的原因码是封闭集合，页面与 MCP 按码给下一步提示：`request_invalid` 请求不合法 · `not_primary_agent` 不是主 Agent 或已在被派发的会话里 · `adapter_missing` 没有这一端的适配器 · `cli_missing` 目标端的命令行或应用包不存在 · `protocol_unsupported` 原生协议不可用 · `auth_unavailable` 目标端未登录 · `model_unavailable` 指定模型不可选 · `conversation_not_persisted` 原生会话没有进入目标客户端的会话列表 · `native_session_missing` 适配器没有返回原生会话 ID · `client_visibility_unconfirmed` 无法确认出现在目标客户端的列表里（桌面索引库不存在、结构不兼容、读不了等）· `dispatch_failed` 任务发送或执行失败 · `timeout` 等待超时 · `cancelled` 被中止 · `adapter_error` 适配器内部错误。此外：派发记录目录写不进去、路由给自己的任务（不创建派发，由主 Agent自己做）、派给 Antigravity（它不是派发目标）也都在发送前拦下。

**普通 CLI 不满足强保证**：`codex exec` 建的线程、ZCode 无头命令行的 rollout、Agent Board 的看板卡片、临时 Markdown 文件，都只证明「命令行 / 看板看得见」，不等于任务进了目标客户端的会话列表；app-server 自己的 `thread/list` / `session/list` 也只证明它自己的存储。所以 `client-required` 下这些路径不能作为成功回退：原生协议不可用、拿不到原生会话 ID、确认不了客户端列表，都在发送前阻断。只有显式选择看板可见模式（派发脚本加 `--board-visible`，统一入口 `--visibility board-visible`）才用旧的命令行方式，并明确不确认客户端列表。派给 Gemini 不建议用它绕过：Gemini 的 ACP 流程只用假的协议服务验证过，真实环境下能否建会话并执行没有验收过，能力提示里的下一步是让主 Agent 自己做或把这一步切换给 Codex / ZCode。

**Gemini 与 Antigravity 的独立额度**：两端即使显示同名模型，`agent` 维度与额度统计也各自独立、不合并——Gemini 首版只读 Gemini.app 诊断日志里的元数据（额度 / 会话相关组件的事件次数、日志文件个数与时间），不产生会话卡片；诊断日志里没有稳定的 token 用量与额度数值，所以用量面板的 Gemini 一栏如实标「用量未提供」、不计入速率样本，不拿 0 冒充统计结果。Antigravity 只在触发过「额度用尽」时显示触发与预计重置时刻；中转 / 自定义提供方查不到余量时标「未提供」。Gemini.app 内置 `agy` 跑了任务，不等于用的是 Gemini 桌面端的额度，归属**未验证**。

**已实现 / 未确认 / 阻断范围**（自动化测试只用假的原生协议服务器，不启动真实 Agent 会话）：

- 已实现（假协议下回归通过）：四端注册表与统一派发接口；Codex / ZCode / Gemini 适配器都能解析原生会话 ID；缺原生会话 ID、协议不可用、模型不可用、认证不可用均阻断；`client-required` 不调用普通 CLI 回退；MCP 工具返回统一结果；Gemini 与 Antigravity 的额度与状态不合并；所有入口的 `--primary` 身份与防循环。
- 未确认（需要你用一次可丢弃的任务在真实客户端里验收，步骤见 [`docs/superpowers/acceptance/native-client-visibility.md`](docs/superpowers/acceptance/native-client-visibility.md)）：Codex app-server 建的线程是否在当前桌面版本的历史 / 任务列表里即时可见；ZCode 桌面端任务列表是否出现派发的会话；Gemini 的 ACP 会话是否会持久化到 Gemini 客户端列表、Gemini 桌面端能否注册本地 stdio MCP、`agy` 任务的额度归属；各客户端升级后原生协议字段是否变化。
- 当前确定阻断：派给 Gemini（没有可信的桌面侧列表）；派给 Antigravity（不是派发目标）；目标端的桌面索引库不存在 / 结构不兼容 / ID 不在列表 / 目录行不属于本机（Codex 的 hosts 行缺失或 `host_kind` 不是 local）/ 已归档 / 子线程 / 工作区不一致；记录目录不可写；不是主 Agent 或已在被派发的会话里；路由给自己的任务；同一派发 ID 重复进来（不重发，也不改写先到那次的记录）。
- 只传必要的上下文：适配器发给目标端的是任务说明加一段执行者前言（指向共享记忆文件的路径，不复制日志）；持久会话的历史上下文会让目标端后续轮次的输入 Token 变多。

切换执行 Agent 时，模型下拉会自动预选该端在这一任务下的推荐模型（服务端按「实现取最快、查问题取推理最强、评审取用得最多」计算），可继续改选。旧版按 Agent 勾选的「派发偏好」（`dispatchModels`）仍被读取：默认推荐里的模型按偏好给出（实现用偏好里最快的、查问题用推理最强的、评审与主 Agent 自己执行用默认的），并继续镜像到各派发技能包的 `scripts/dispatch-models.json`。

## 安全模型

| 约束 | 实现 |
| :--- | :--- |
| 仅本机访问 | 只监听 `127.0.0.1`；`start.sh` 与服务都只认 `AGENT_BOARD_PORT` |
| 防 DNS 重绑定 | 每个请求校验 `Host`（仅 `127.0.0.1:PORT` / `localhost:PORT`），拒绝陌生 `Origin` 与 `Sec-Fetch-Site: cross-site`，否则 403 |
| 严格 CSP | `default-src 'self'`，无内联脚本 / 样式；`frame-ancestors 'none'`、`X-Frame-Options: DENY`、`nosniff`、`no-referrer` |
| 防 XSS | 前端所有动态内容经 `textContent` 写入，不拼接 `innerHTML` |
| 监控数据源只读 | SQLite 以只读 / immutable 方式打开；文件只做 `stat` 与有界读取；采集链路没有任何写入、删除操作 |
| 不碰凭据 | 读取入口统一经 `assertSafeToRead()`：拒绝 `provider_config.json`、`auth.json`、`config.toml`、`.env*`、`credentials*`、`secrets*`、`id_rsa`、`*.pem\|p12\|pfx\|key` |
| 输出脱敏 | 发往前端的全部字符串经 `redact()`：`sk-…`、JWT、`AKIA…`、`AIza…`、GitHub / Slack Token、`Bearer …`、URL userinfo、`api_key\|token\|secret\|password\|cookie=…`、中文「密码 / 口令 / 密钥 / 令牌 / 凭证」以及 ≥40 位字母数字长串 |
| 敏感日志最小化读取 | 各端日志都只增量解析**结构元数据**，用完即丢弃，不向前端输出原文：ZCode `rollout/model-io-*.jsonl`（含请求头与完整对话）只取每次模型调用的完成原因、时间、工具名、token 用量；Codex `rollout*.jsonl` 只取工具调用 / 工具输出事件的类型、时间、工具名与轮次生命周期事件；Antigravity `logs/transcript*.jsonl` 只取每步记录的类型、时间，以及规划回复里工具调用的名称与个数。提示词、请求头、思考过程、回复正文、工具参数与工具输出都不保留。Antigravity `steps/*/output.txt` 只读文件大小与修改时间，不读内容 |
| 用量数据同样只取元数据 | 用量面板（见「用量面板」）在上述日志里另取：ZCode rollout 里每次模型调用的耗时、token 用量、模型名与完成原因，以及响应头中**限额类字段**（`x-ratelimit-*`、`anthropic-ratelimit-*`、`retry-after`）的名字与数值；Codex rollout 里 `token_count`（用量、上下文窗口、限额快照）、模型 / 推理强度 / 提供方与轮次起止事件；Antigravity transcript 里规划回复的 token 用量与模型名；`~/Library/Logs/Antigravity/language_server.log` 尾部里「额度用尽 … Resets in …」错误行的时间戳与时长。超过 64KB 的 Codex 记录只解码开头用于判定类型，不整体解码。提示词、请求头的其余字段、回复与推理正文、工具参数与工具输出一律不读 |
| 不查余额、不发起外部请求 | 限额、余量与重置时间只来自日志里已有的字段。中转 / 自定义提供方不返回时，面板标注「未提供」并写明原因；服务端与页面都不读取任何密钥，也不向模型提供方发起请求 |
| 进程列表只取元数据 | 看板最多每 2 秒执行一次 `ps -axo pid,ppid,etime,command`，用来识别本机的 Agent 命令行进程（ZCode CLI 一启动就把进程名改成 `zcode-cli`，其余进程的命令行里可能带着提示词等参数）。解析结果只保留 pid、父进程、启动时间与进程名，命令行其余部分解析完即丢弃，不输出。Windows 上不做这项检查 |
| 向导只做存在性检查与元数据统计 | 「记忆配置」的环境扫描只做目录 / 文件的存在性检查，不执行任何命令。模型清单只统计任务索引里的模型名，以及近 7 天会话日志里 `turn_context` / 规划回复行的模型名、推理强度与时间：这几类行里同时带着的指令正文与提示词不做解析，取完这几个字段整行即丢弃。各 Agent 自带的模型目录另读三个不含凭据的文件（见「模型清单是怎么来的」），读取前同样经过 `assertSafeToRead()`：Codex 客户端缓存的模型清单只取模型名、推理档位、上下文窗口与优先级，含账号标识的其余字段解析后即丢弃；ZCode 与 Antigravity 应用包内置的清单只取模型名、提供方模板名与档位。ZCode 的 provider 配置不在读取范围内 |

### 记忆配置带来的写入

「记忆配置」面板是全服务唯一的写入口。它不读取、也不写入任何 API Key、Token、密码或 ZCode 的 provider 配置，只改动下面列出的几类文件：

| 约束 | 实现 |
| :--- | :--- |
| 写接口只有两个 | `POST /api/memory-config/apply`（应用记忆配置）与 `POST /api/restart`（平滑重启）。除此之外没有写操作；`/api/refresh` 只清空服务内的缓存。唯一不经写接口的自动写入是分工路由镜像的定时刷新（看板启动 15 秒后与之后每 5 分钟各一次）：只重写看板自己维护的 `dispatch-plan.json`，路径与属主保护与保存时完全相同，内容没变就不写 |
| 写接口防跨站 | 与读请求一样先过 `Host` 校验；另外要求 `Origin` 是本服务地址，或 `Sec-Fetch-Site: same-origin`，两者都没有即 403。`Content-Type` 必须是 `application/json`（否则 415），请求体上限 64 KB（否则 413），并且要带上 `GET /api/memory-config` 下发的进程级令牌（否则 403；令牌随进程重启作废） |
| 写入路径白名单 | 只能写：记忆目录（默认 `~/.ai-memory`，可改）、四个全局指令文件 `~/.gemini/GEMINI.md`、`~/.codex/AGENTS.md`、`~/.zcode/AGENTS.md`、`~/.claude/CLAUDE.md`、Antigravity 的技能包目录 `~/.gemini/config/plugins/shared-memory/`（仅「6. 安装技能包」）、Codex 与 ZCode 读取技能的用户级技能目录 `~/.agents/skills/`（仅「6. 安装技能包」，且只能写 `delegate-to-codex/`、`delegate-to-zcode/` 两个文件夹）、主目录内合法项目目录下的 `AGENTS.md` / `CLAUDE.md`，以及看板目录里记录记忆目录、主 Agent 选择、派发偏好、分工配置与首页展示的 `config.json`。路径先解析成真实路径再校验：必须在主目录内、不含 `..`，经符号链接指到主目录外也会被拒绝 |
| 敏感目录不可选 | 记忆目录与项目目录不能落在 `.ssh`、`.aws`、`.gnupg`、`.zcode`、`.codex`、`.gemini`、`.config`、`Library`、`node_modules` 等路径段之下。三个全局指令文件（`~/.gemini/GEMINI.md`、`~/.codex/AGENTS.md`、`~/.zcode/AGENTS.md`）与 Antigravity 技能包目录是记忆配置在敏感目录里会写的全部位置，单独放行；`~/.agents/skills/` 不属于敏感目录；ZCode 的模型与凭据配置不在读写范围内 |
| 技能包怎么装 | 共享记忆规则、同步技能与派发技能写 `~/.gemini/config/plugins/shared-memory/` 之下的文件（含清单 `plugin.json`）；两个派发技能另写 `~/.agents/skills/delegate-to-codex/`、`~/.agents/skills/delegate-to-zcode/` 之下的 `SKILL.md` 与 `scripts/`，这个目录里别的一律不写。已存在且与模板不同的文件视为「已有自定义」，默认不覆盖；勾选「覆盖已有自定义文件」后先备份为 `.bak` 再覆盖。两个目录或它们到主目录之间的任一级是符号链接时拒绝安装 |
| 分工配置怎么存 | 「3. 模型与分工」按任务保存的分工配置（每个任务派给哪端、用什么模型与推理强度，只是路由元信息）存在看板目录的 `config.json`（`dispatchPlan`）里；装了技能包时镜像 `dispatch-plan.json`（只有主 Agent 与 `tasks` 路由，带 `maintainedBy: "agent-board"` 标识，绝无凭据）：Antigravity 插件根目录一份，`~/.agents/skills/` 里每个已安装的派发技能包的 `scripts/` 下各一份。Codex 派发脚本带 `--task` 时读它取模型与推理强度（先找脚本同目录的那份，没有再找插件根），ZCode 的派发技能把它当参考。保存或切换主 Agent 时原子写入：内容已是最新就不写；已有同名文件不是看板维护的不覆盖。已安装的技能文件是旧版时它不读这个文件，面板会提示重新安装（勾选覆盖）。v1.6.3 起同一个文件里还有 `effective`（当前主 Agent 下四步的实际执行者，含默认推荐，由向导按面板同一套规则算出）与一句 `effectiveNote`，供主 Agent 开始任务前决定自己做还是派发。两个派发脚本取模型与推理强度时先看 `tasks`（手动调配过的），没有再看 `effective`（默认推荐），所以面板上配的模型就是派出去的会话实际用的；ZCode 这一步由派发助手 `zcode-dispatch.mjs` 完成，它装在 `delegate-to-zcode/scripts/` 下（两个安装位置各一份，内容与看板里的 `zcode-protocol-dispatch.mjs` 一致） |
| 派发偏好怎么存 | 旧版按 Agent 勾选的模型名清单，存在看板目录的 `config.json`（`dispatchModels`）里；Codex / ZCode 的派发技能包装好后，各自的 `scripts/dispatch-models.json` 里镜像一份（只有模型名、Agent 名与一句说明），Codex 派发脚本在路由没给当前任务时读它定默认模型。内容已是最新就不写；已有同名文件不是看板维护的不覆盖 |
| 项目目录的认定 | 来自 ZCode 最近项目、任务工作区的目录直接认可；手动填写的目录须在根目录或一级子目录带有 `.git`、`package.json`、`go.mod`、`AGENTS.md`、`.claude` 等项目标志之一 |
| 指令文件怎么改 | 只替换 `<!-- ai-memory:start -->` 与 `<!-- ai-memory:end -->` 之间的内容，标记之外的原文一字不动；文件里没有标记块时追加到末尾。首次修改前备份为 `.bak`（已存在则不覆盖）；写入走临时文件加改名，中途失败不会留下半截文件 |
| 哪些情况不写 | 标记不成对（中止并提示手工修复）、文件是符号链接、不是普通文件、超过 2 MB、无法读取：一律跳过，并在面板上写明原因 |
| ZCode 设置只取项目路径 | 列出最近项目时读取 `~/.zcode/v2/setting.json` 的 `recentProjects` 与 `lastWorkspaceSession[].workspacePath`，其余字段解析后即丢弃，不向前端输出 |
| Claude Code 只认一个文件 | 只把 `~/.claude/CLAUDE.md` 当作全局指令文件来检测与写入（规则与另外三个全局指令文件相同：只替换两个标记之间的内容，首次修改前留 `.bak`）；`~/.claude` 下的会话记录、凭据等其它文件一律不读。写入前同样要走确认块 |
| 首页展示怎么存 | 「首页展示」勾选的结果存在看板目录的 `config.json`（`hiddenAgents`：首页不展示的 Agent 名数组，整份替换）。只改这一个文件，不碰任何 Agent 的文件，所以不需要确认块；至少保留一个 Agent。隐藏只是不显示：采集照常进行，已打开的首页（含其它标签页）随 SSE 立即跟着变。启动时读到不合法的值（不是数组、或不是这四个 Agent 的名字）静默按全部展示处理；全部 Agent 都被设成隐藏时回退到全部展示，并在面板上写明原因 |

`GET /api/memory-config` 是纯只读的检测接口，可在不写入任何文件的前提下查看各端状态、环境扫描、各 Agent 可用的模型、已保存的派发偏好、分工配置、首页展示及建议。

## 数据源与状态判定

| 栏位 | 读取内容 | 状态推断 |
| :--- | :--- | :--- |
| **ZCode（智谱）** | `~/.zcode/v2/tasks-index.sqlite` 的 `tasks` / `task_groups`（只读）；`~/.zcode/cli/rollout/model-io-<会话>.jsonl` 的状态元数据（见「安全模型」）；本机进程列表的 pid / 启动时间 / 进程名 | 任务索引的 `running / completed / error` 只作参考（一轮进行中它仍是 completed）；rollout 最近一条记录是「请求工具调用」或刚做过上下文压缩时判为运行中并显示本轮进度；已结束任务摘录 `searchable_text` 尾部作为「最终回复」，出错任务显示 `lastError`。被派发的 ZCode CLI 进程一启动就先占一张「ZCode CLI 会话 · 刚启动」卡片（约 2 秒内出现，不等日志），日志里出现它的记录后换成正式卡片；进程已退出而日志里没有结束标记的会话不再算运行中 |
| **Codex** | `~/.codex/session_index.jsonl`（等价于 `codex-dispatch.sh list-threads`）；`~/.codex/sessions/**/rollout*.jsonl`（首尾各 ≤256KB 取摘要；运行中的线程另从尾部回看 ≤8MB、之后每拍只读新增的字节，用于实时阶段）；`~/.codex/memories_v2/rollout_summaries/*.md`；`/tmp/codex-*.md` 派发结果。整棵 `sessions` 目录每 15 秒重列一次，另外每拍只看「今天」的日期目录，新会话文件一出现就立即纳入 | 轮次有 `task_started` 未结束 → 运行中；`task_complete` → 完成（取 `last_agent_message`）；被中断 → 空闲；其余空闲 |
| **Antigravity** | `~/.gemini/antigravity/brain/<会话>/.system_generated/messages/*.json`、`subagents/*.json`、可选的 `task.md`、产物文件名；`logs/transcript*.jsonl` 增量解析步骤元数据（用于实时阶段）；`steps/` 仅取修改时间 | 日志在 2 分钟窗口内有写入 → 运行中；否则取最近一次子 Agent 上报码（`COMPLETED` / `BLOCKED` / `FAILED` …）；后台任务通知显示完成 / 取消 / 超时与退出码 |
| **共享记忆** | 记忆目录（默认 `~/.ai-memory`，可在「记忆配置」里改）里的 `MEMORY.md` 与 `projects/*.md` | 解析项目索引、`## 当前状态…` / `## 下一步待办…` 各节，以及「交接日志」中 `` `- 日期 [工具]：…` `` 形式的记录 |

每张卡片的「依据」一行会写明该状态是由什么信号得出的，便于区分「已验证」与「推断」。

## 实时阶段

运行中的卡片，正文第一行是它此刻在做什么、这一阶段已经持续了多久、日志最近一次写入是多久之前：

```
● 正在修改文件、执行命令 等    已 04:12    耗时较长
  推断 · 日志 4 分钟前有写入 · 模型请求了 Read、Write、Bash
```

- **计时逐秒跳动**：服务端每秒推一次 `tick`，页面按本阶段的开始时刻自行累加，不依赖数据变化；阶段变化时这一行原地更新，卡片不重建。
- **两处时间对照着看**：「已 04:12」是当前阶段持续了多久，「日志 … 有写入」是日志最近一次写入距今多久。阶段计时一直在涨而日志长时间不动，才是卡住的迹象；日志还在写就说明它还在干活。
- **提醒分级**（只对「正在进行」的阶段计时，阈值是代码里的常量 `PHASE_LIMITS`）：

| 阶段 | 耗时较长：黄色「耗时较长」 | 疑似卡住：红色「疑似卡住」，整张卡片转为出错色 |
| :--- | :--- | :--- |
| 正在思考 | ≥ 3 分钟 | ≥ 10 分钟，且日志已 ≥ 3 分钟没有写入 |
| 正在修改文件 / 执行命令 / 读取文件 / 搜索代码 / 运行子 Agent … | ≥ 10 分钟 | ≥ 30 分钟，且日志已 ≥ 10 分钟没有写入 |
| 正在压缩上下文（仅 ZCode） | ≥ 2 分钟 | ≥ 10 分钟，且日志已 ≥ 2 分钟没有写入 |

  「等待用户输入」「已输出回复」「已出错」是停住的状态，不做超时提醒：等待输入恒为黄色，已回复为蓝色，出错为红色。阶段行上有悬停说明（这一阶段是怎么判出来的），计时上有开始时刻。

### 各端的判定依据与准确度

| 栏位 | 依据 | 准确度 |
| :--- | :--- | :--- |
| **Codex** | rollout 把「工具调用」与「工具输出」分成两条事件落盘。调用已发出、输出还没返回 = 执行工具（多个并行时注明「N 个工具并行执行中」）；一个都没有 = 等待模型回复；`request_user_input` = 等待用户输入；工具调用等待批准 = 等待确认；向运行中的命令追加输入（`write_stdin`）按执行命令计；轮次结束 = 已输出回复，出错 = 已出错 | **精确** |
| **Antigravity** | transcript 每完成一步追加一条记录。规划回复列出的工具数 − 其后已完成的步骤数 = 还没完成的工具数（「本步工具 1/3」），此时是执行工具；减到 0 = 正在思考；不带工具的规划回复 = 已输出回复；一个规划回复带多个工具时标签取前两个，「更新任务清单」排在最后、不占首位；`ask_user` = 等待用户输入；系统报错 = 已出错 | **精确到步骤**。单个工具执行期间 transcript 不写记录，所以执行工具的计时从这一步开始算 |
| **ZCode（智谱）** | rollout 只在每次模型调用**结束**时写一条记录，调用进行中没有记录，只能按最后一条记录的完成原因与工具类型推断：请求了 Edit / Read / Grep 这类快工具，头 1.5 秒算执行工具；请求了 Bash、联网、外部工具，头 8 秒算执行工具；只请求了子 Agent 时一直是执行工具，直到它返回。过了窗口算等待模型回复。`AskUserQuestion` = 等待用户输入；正常结束 = 已输出回复；出错 = 已出错；刚做过上下文压缩 = 正在压缩上下文 | **推断**。按工具类型推断出来的阶段带「推断」标记，详见「已知限制」 |

## 用量面板

顶栏的「用量」按钮展开一个覆盖在页面上方的面板（顶栏之下、视口之内），按 Antigravity ｜ Codex ｜ ZCode（智谱）三栏列出每个模型的**生成速度、今日消耗、本轮与上一轮、上下文余量、限额与重置时间**。数据全部来自本机日志里已有的字段：日志里没有的项如实标注「未提供」并写明原因，看板不会用密钥去查询余额，也不向模型提供方发起任何请求。

- **顶部四格**：今日调用（次数、涉及的模型数、出错次数）、今日输出（附今日输入与缓存命中率）、近 5 分钟产出（附近 30 分钟平均）、进行中的会话数。一个速度样本都还没有时（刚过零点、还在统计、日志读不了）写明原因，不显示「平均 0.0」。
- **每个 Agent 一张卡片**：今日调用（附压缩、出错次数）、今日输入（附缓存命中率）、今日输出，右上角一枚状态胶囊（运行中 · N 个会话 / 今天有调用 / 今天无调用 / 正在统计今日记录… / 读取失败）。某个来源读不了时只有这一栏显示错误原因，不影响另外两栏。Antigravity 触发过「额度用尽」时，卡片顶部另起一行写明触发时刻、预计重置时刻与倒计时。
- **每个模型一张卡片**：
  - 标题行是模型名，后面依次是提供方、推理强度（Codex）、「速度 · 精确 / 估算」这类标签，以及「最近调用 …」。
  - **速度**：大号数字是最近一次调用的生成速度（tok/s），右侧折线是最近 24 次调用，下方柱状图是近 30 分钟每分钟的产出，附「近 5 分钟 X tok/min」。ZCode 为**精确值**（输出 tokens ÷ 调用耗时），Codex 为**估算值**（按请求发出到回复落盘，卡片上标「估算」）；Antigravity 日志只有分钟级用量，不算单次速度，只给「近 5 分钟产出」（tok/min）。
  - **今日**：调用次数（附压缩、出错次数）、输入（附缓存命中率）、输出。
  - **本轮 / 上一轮**：本轮已用时逐秒跳动，附调用次数与输出；上一轮给出耗时、首字延迟（仅日志里有这一项的来源）、结束时刻、调用次数与输出。
  - **上下文**：最近一次请求的上下文 token 数；日志里带窗口大小时显示「已用 N%」与进度条（≥70% 转黄、≥85% 转红），不带时注明「日志不记窗口大小，占用比例未提供」。
  - **限额 / 重置**：日志里有限额快照时，按请求数、tokens、输入 / 输出 tokens 等窗口逐行显示已用比例（≥75% 转黄、≥90% 转红）、剩余 / 总量、窗口时长与重置倒计时（逐秒跳动）；另有点数（Codex 官方订阅）与「已达到消费上限」两行。没有时显示「未提供」与这一栏的原因。
- **展开与收起**：点击顶栏「用量」按钮展开；Esc、右上角「收起」或点击面板外的页面区域收起，收起后焦点回到按钮，再次展开时焦点落在「收起」按钮上。展开状态记在浏览器里，刷新后保持。面板展开时顶栏的其它按钮（主题、刷新、记忆配置）照常可用，不会收起面板；「记忆配置」弹窗打开时按 Esc 只关弹窗。近 5 分钟内有模型被调用过时，按钮的边框与图标转为运行色。
- **刷新节奏**：与看板共用 1 秒一拍的采集。每个来源今天的日志第一次纳入时分拍读取（每拍有字节与时间预算），**没有任何页面连着时不读取**；所以刚打开页面时今日数字会从小到大补齐，读完之前标注「正在统计今日记录…」。跨零点自动清空重来。

### 各栏的数据来源与能取到什么

| 栏位 | 用量数据的来源 | 速度 | 限额 / 余量 / 重置时间 |
| :--- | :--- | :--- | :--- |
| **ZCode（智谱）** | `~/.zcode/cli/rollout/model-io-<会话>.jsonl`：每次模型调用的耗时、token 用量（输入 / 缓存命中 / 输出）、模型名、完成原因、上下文压缩；响应头里的限额类字段 | **精确** | 提供方在响应头里返回 `x-ratelimit-*` / `anthropic-ratelimit-*` 时才展示。中转与多数第三方提供方不返回，显示「未提供」 |
| **Codex** | `~/.codex/sessions/**/rollout*.jsonl`：`token_count`（用量、上下文窗口、限额快照）、模型 / 推理强度 / 提供方、轮次起止 | **估算** | rollout 里带有 `rate_limits` 快照时才展示（官方订阅登录时才有，含点数余额与消费上限）；自定义提供方 / 中转的快照为空，显示「未提供」 |
| **Antigravity** | `~/.gemini/antigravity/brain/<会话>/.system_generated/logs/transcript.jsonl` 里规划回复的 token 用量与模型名；`~/Library/Logs/Antigravity/language_server.log` 尾部里「额度用尽 … Resets in …」的错误行 | 只有每分钟产出 | 本地不缓存额度摘要，只在触发「额度用尽」后才有预计重置时间与倒计时 |

## 页面结构

- **顶部状态栏**：服务在线状态（在线 / 重连中 / 数据延迟）、最近刷新时间、深浅色切换、手动刷新、「用量」入口、「记忆配置」入口。
- **四栏**：Antigravity ｜ Codex ｜ ZCode（智谱）｜ Gemini（只有客户端活动元数据与额度事件，没有会话卡片）；在「记忆配置 → 5. Agent 接入 → 首页展示」里取消勾选的端不占栏（采集照常，只是不显示）。每张卡片：状态徽章（运行中 / 受阻 / 出错 / 空闲 / 完成）、更新时间、标题、最新结论 / 上报内容、所属项目目录、模型或步骤数等元信息。
- **运行中的卡片**：整圈 2px 流光描边（与边框留 1px 间隙）+ 淡绿底色与外发光，流光顺时针 3.2 秒绕一圈，多张卡片按「所在栏 + 栏内序号」错开相位；状态同时由徽章文字表达，不只靠颜色。正文第一行是实时阶段（正在思考 / 正在修改文件 / 等待用户输入 …）与本阶段已用时，逐秒跳动；有这一行时不再显示「轮次进行中 / 等待续跑」这类重复的胶囊，耗时过长变黄、疑似卡住变红并把整张卡片转为出错色，详见「实时阶段」。ZCode 运行中的卡片右上角显示本轮已用时（逐秒跳动），并以胶囊展示模型 / 工具调用次数、上下文压缩次数、最近请求的工具、上下文与本轮输出 token 数。系统开启「减弱动态效果」或浏览器不支持 `@property` 时保留静态描边、不做动画。
- **共享记忆**：「全部」页签给出各项目概览与跨项目最近交接；点项目页签查看该项目的当前状态、下一步待办与交接记录。
- **用量面板**：顶栏「用量」按钮展开，覆盖在页面上方（顶栏之下、视口之内），面板内部滚动；宽屏三栏并排，≤600px 单栏、四格统计变两列。深浅色都适配，Esc 或点击面板外收起，详见「用量面板」。
- **记忆配置（弹窗）**：顶栏按钮打开，Esc 或「完成」关闭，关闭后焦点回到入口按钮，再次打开停在上次的 tab。七个功能区块各是一个 tab，换新机器时按 1 → 7 走一遍（步骤与依据见「换新机器」）：
  - **布局（左 tab、右内容）**：≥760px 时 tab 竖排在左（216px），右侧只显示当前 tab 的内容并自己滚动，tab 列表不跟着滚；弹窗宽 `min(1040px, 100vw - 32px)`、高 `min(88vh, 1000px)`，切换 tab 时高度不变。<760px 时 tab 排在上方按网格换行，只留标题（图标、「（可选）」与状态行隐藏），内容在下方；≤600px 弹窗占满整屏。区块内部的多列网格按右侧内容区的实际宽度排布，不会出现横向滚动。
  - **tab 上的状态行**：每个 tab 标题下有一行该步的状态（「已安装 N/3」「当前：X / 尚未选择」「使用默认推荐 / 已自定义分工（N 项）」「已接入 N/4」「命令行依赖 N/3 就绪」等），与区块标题上的徽章是同一份文字和颜色，不点进去也能看到哪一步还差什么。
  - **键盘**：Tab 键进入 tab 列表后只有当前 tab 一个停靠点；↑ ↓ ← → 在 tab 间移动并直接选中，Home / End 跳到首尾，焦点跟着走；再按 Tab 进入右侧内容。
  - **1. 环境扫描**：各端一张卡片（数据目录、桌面应用、命令行、历史记录），下面写明这一端能把任务派给谁、能不能被派发；另写明看板与派发脚本用的 Node 在哪。
  - **2. 选择主 Agent**：每台检测到的 Agent 一张单选卡片（最多四张：Antigravity、Codex、ZCode、Gemini），推荐的带「推荐」徽章并列出理由；选定后点「保存为主 Agent」。
  - **3. 模型与分工**：顶部徽章显示「使用默认推荐」或「已自定义分工（N 项）」。四张任务步骤卡片：第 1 步「理解需求 · 拆分任务 · 验收结果 · 写回共享记忆」固定由主 Agent 执行（虚线卡片 +「主 Agent 固定」徽章：没有执行 Agent 的下拉，但有「使用模型 / 推理强度」下拉；选的存进分工配置的 `orchestrate` 并镜像到分工路由，供主 Agent 做统筹时参考——看板无法代切模型）；第 2–4 步（实现类任务 / 查问题 · 解决 bug / 只读排查 · 代码评审）顶行是标题、状态标签（「默认推荐」或「已调配」）与行内「恢复默认」按钮，下面是「执行 Agent / 使用模型 / 推理强度」三个下拉：执行 Agent 可选主 Agent 亲自执行或可被派发的目标（推荐项带「推荐」，不可用的端禁用并写明原因，没有命令行的 Antigravity 显示「没有命令行，不能被派发」；没有可派发的对象时整个下拉禁用、由主 Agent 自己执行，并写明真实原因）；模型随所选端联动，近期用过的带速度 / 次数 / 推理强度元数据，已选但不在目录的单独一组防止静默丢失；推理强度只在模型有多个可选档位时出现。修改后卡片带高亮边框、重新渲染时焦点回到触发变更的下拉；底部「保存分工配置 / 恢复全部默认 / 撤销未保存修改」。原先占满屏幕的三张「各 Agent 可用的模型」复选框卡片改为默认折叠的参考区（各端可用模型概览、「哪些模型适合做什么」、近期用过的模型与统计口径）。
  - **4. 建立共享记忆**：检测目录、`MEMORY.md`、`projects/` 是否就绪；缺什么可点「初始化标准模板」补齐，已有文件不会被覆盖。可改为自定义目录（须在主目录内、不在敏感路径下），保存后立即按新目录重新检测。
  - **5. Agent 接入**：各端用同一种卡片——状态 → 生效的文件 → 需要你做的事，同一种状态在各端的含义和颜色都一样。按钮随状态变化：「写入约定」（文件不存在）、「追加托管块」（文件里已有手写的约定，原文保留，只在末尾追加）、「更新托管块」（托管块过期，只替换两个标记之间的内容）；Antigravity 经技能包接入时是「更新规则文件」。卡片下方的折叠面板解释「什么是托管块」，再往下的折叠块可预览将写入的约定（标记块内容）。第四张卡片是 Claude Code（全局指令文件 `~/.claude/CLAUDE.md`，本机没有这个文件时显示「未接入」，点「写入约定」并确认后新建；它只在这里接入约定，不能选作主 Agent，也不参与分工与派发，看板不监控它的会话）。Gemini 的卡片不涉及文件：标题状态如实写「未验证」，正文是当主 Agent 时本地 MCP 派发入口的说明（服务名与工具、可审阅的启动配置；桌面端注册与额度归属都标「未验证」，看板不替任何客户端写配置）。卡片下方的「首页展示」是四个带 Agent 标识的复选框（Antigravity、Codex、ZCode、Gemini）加「保存首页展示」：勾选的端在首页各占一栏，取消勾选的从任务看板、快捷跳转与用量看板里摘掉，至少留一个；状态行写明已保存的是什么、保存后会变成什么，全部勾选或与已保存的一致时按钮禁用。它只改看板自己的 `config.json`，不走确认块。
  - **6. 安装技能包（可选）**：把共享记忆规则、同步技能、Codex / ZCode 派发技能装进 Antigravity 的插件目录，两个派发技能同时装进 Codex 与 ZCode 读取技能的 `~/.agents/skills/`；逐项显示状态（派发技能包的两个安装位置分别显示），依赖的命令行找不到时写明是哪一个。安装时会把「3. 模型与分工」的分工路由镜像到各安装位置的 `dispatch-plan.json`。已安装的技能文件是升级前的旧版时，写明它不会读取派发偏好文件与 `dispatch-plan.json`，需要勾选「覆盖已有自定义文件」重新安装。
  - **7. 按项目接入（可选）**：列出最近项目与任务工作区（取自 ZCode 设置与任务索引，只取路径），也可手动添加路径（须带项目标志）。勾选项目、选择 `AGENTS.md` 和 / 或 `CLAUDE.md`，点「写入所选项目」；每个项目旁显示两个文件各自的状态。
  - 每次写入前都有一步行内确认，写明将改动的文件与改动方式；确认块和写入后的结果块都留在发起操作的那个 tab 里（请求进行中不能切换 tab；中途关掉弹窗再打开，也会回到那个 tab），结果块出现后焦点落在它上面并通过 `aria-live` 播报。确认块只对它出现时的选项负责：之后又改了下拉、勾选或目录（或点了「重新检测」），确认块自动撤销并播报原因，要写入得重新点一次「保存 / 写入 / 安装」。除此之外面板不做任何写入，唯一不走确认块的是「首页展示」——它只改看板自己的 `config.json`，点「保存首页展示」即生效。
- **代码更新提示条**：服务启动后代码文件有改动时出现在页面顶部，提供「重启服务」或「刷新页面」按钮（见「更新代码后」）。
- **自适应**：≥1440px 时共享记忆固定在右侧；900–1439px 为多栏 + 底部记忆区（栏宽随窗口自适应，四栏排不下时自动折行；隐藏的栏不占位，剩下的栏平分整行，只剩一栏时最宽 640px）；<900px（分屏窄窗口）变为单列，顶栏出现跳转胶囊（空间不足时自动换行），可一键跳到对应 Agent；≤420px 时顶栏只保留品牌图标，刷新 / 用量 / 记忆配置按钮只留图标（主题按钮本来就是图标），保证状态栏不折行；≤359px 时这些按钮再收窄一档（32px）。

## 配置项

| 环境变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `AGENT_BOARD_PORT` | `18765` | 监听端口 |
| `AGENT_BOARD_TICK_MS` | `1000` | 采集与 SSE 推送间隔（250–60000） |
| `AGENT_BOARD_ACTIVE_WINDOW_MS` | `120000` | 判定「运行中」的写入时间窗（≥1000，毫秒） |
| `AGENT_BOARD_ZCODE_LIMIT` / `AGENT_BOARD_CODEX_LIMIT` / `AGENT_BOARD_ANTIGRAVITY_LIMIT` | `10 / 8 / 8` | 每栏最多展示的卡片数（统计数字仍按全部记录计算） |
| `AGENT_BOARD_ZCODE_CLI_PENDING_MAX_MS` | `300000` | 被派发的 ZCode CLI 启动后多久之内算「刚启动」（显示为运行中）；超过后仍没有模型调用记录的改判为空闲（10000–1800000，毫秒） |
| `AGENT_BOARD_NODE` | 未设置 | 运行 ZCode 命令行要用的 Node（`start.sh`、环境扫描与派发技能包共用）。不设置时依次找 `~/.local/bin/node`、`PATH` 上的 `node`（Windows 上没有扩展名的文件执行不了，只找 `PATH` 上的 `node.exe` / `.cmd` / `.bat`） |
| `CODEX_BIN` | 未设置 | Codex 命令行（环境扫描与派发技能包使用）。不设置时 macOS 先找 ChatGPT.app 内置的那份，再找 `PATH` 上的 `codex`；Windows 先找 `PATH` 上的 `codex`（`.exe` / `.cmd` / `.bat`），再找 npm 全局目录（`%APPDATA%\npm`）与 WinGet 的 Links 目录（`%LOCALAPPDATA%\Microsoft\WinGet\Links`）。Codex 桌面版（商店应用）自带的引擎不是独立安装的命令行，不在自动查找范围内，需要时用这个变量指定 |
| `AGENT_BOARD_ZCODE_APP` | 未设置 | ZCode 桌面应用的位置。macOS 指 `ZCode.app`（命令行入口在它的 `Contents/Resources/glm/zcode.cjs`），不设置时在 `/Applications`、`~/Applications` 下找；Windows 指安装根目录（含 `resources\` 的那一层，入口在 `resources\glm\zcode.cjs`），不设置时在 `%LOCALAPPDATA%\Programs\ZCode`、`%ProgramFiles%\ZCode` 下找 |
| `AGENT_BOARD_LAUNCHD_LABEL` | `com.local.agent-board` | 仅 `start.sh` 使用：LaunchAgent 的服务名与 plist 文件名（沙箱测试时用来区分，平时不用改） |
| `AGENT_BOARD_MANAGED` | 未设置 | 由 `--install-launchd` 写进 plist，标记进程由 launchd 托管；此时「重启」= 退出后由 launchd 拉起。不需要手动设置 |

托管实例的环境变量取自安装时的快照，会写进 plist 的有：`AGENT_BOARD_PORT`、`AGENT_BOARD_TICK_MS`、`AGENT_BOARD_ACTIVE_WINDOW_MS`、`AGENT_BOARD_ZCODE_CLI_PENDING_MAX_MS`、三个 `*_LIMIT`，启动服务用的 Node 路径（写成 `AGENT_BOARD_NODE`），以及安装时 shell 里设了的 `CODEX_BIN`、`AGENT_BOARD_ZCODE_APP`。改动后重新执行 `./start.sh --install-launchd` 即可更新。

## 接口

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/state` | 当前完整快照（JSON）。运行中的条目另带 `phase: { key, label, sinceMs, level, aliveMs, detail, inferred, note }`：阶段键与名称、本阶段开始时刻、提醒级别（0 无 / 1 耗时较长 / 2 疑似卡住）、日志最近写入时刻、补充说明、是否为推断、判定依据；只有结构元数据，不含对话内容。另带 `usage`：各 Agent / 模型的用量（速度样本、今日消耗、本轮与上一轮、上下文、限额窗口），同样只有时间、token 数、模型名与限额数字。另带 `hiddenAgents`：首页不展示的 Agent（见「5. Agent 接入」的「首页展示」） |
| `GET /api/events` | SSE：连接即推 `snapshot`，数据变化推 `update`，用量变化推 `usage`（内容不变时不重复推），每tick 推 `tick`，15s 心跳 |
| `GET /api/health` | 健康检查：版本、运行方式（`standalone` / `launchd`）、已运行秒数、在线客户端数、各数据源 ok / error |
| `POST /api/refresh` | 清空增量缓存与用量采集进度（今日数字随后重新分拍补齐）并返回最新快照 |
| `GET /api/memory-config` | **只读检测**：记忆目录状态、各端接入状态、最近项目（取自 ZCode 设置与任务索引）及各自指令文件的状态、将要写入的约定内容预览、环境扫描与模型分工建议（`wizard`），以及本次进程的写入令牌 `nonce`；另带已保存的首页展示（`hiddenAgents`，值不合法、已回退到全部展示时带说明 `hiddenAgentsError`）。可用重复的 `project=<路径>` 参数追加要检测的项目 |
| `POST /api/memory-config/apply` | 应用配置，JSON 请求体 `{"nonce":"…","action":"…"}`。`action` 取值：`set-memory-dir`（另带 `dir`）、`init-memory`、`set-primary-agent`（另带 `agent`：`antigravity` / `codex` / `zcode` / `gemini`）、`set-dispatch-models`（旧版按 Agent 勾选的派发偏好，另带 `models`：`{ "antigravity": ["模型名", …], "codex": […], "zcode": […] }`，整份替换；每个清单最多 12 个，第一个是默认模型）、`set-dispatch-plan`（另带 `plan`：`{ "implement": { "agent": "codex", "model": "gpt-6.1-sol", "effort": "high" }, "debug": …, "review": … }`，整份替换已保存的分工配置；任务只认 `implement` / `debug` / `review` 与 `orchestrate`（理解需求与统筹：`agent` 记保存时的主 Agent，只有模型与推理强度有意义；换了主 Agent 后这一项不再适用、按默认推荐显示），未知任务 / Agent、不合法的模型名或推理强度都会被拒绝；`model` / `effort` 为空串表示不指定、沿用该端默认，空对象等于全部恢复默认推荐；保存后同时镜像到插件根的 `dispatch-plan.json`）、`write-global`（另带 `target`：`antigravity` / `codex` / `zcode` / `claude`）、`set-hidden-agents`（首页展示：另带 `agents`，取值为首页**不展示**的 Agent 名数组，只能是 `antigravity` / `codex` / `zcode` / `gemini` 的子集，整份替换，存在看板 `config.json` 的 `hiddenAgents`；全部隐藏、出现别的名字或不是数组都会被拒绝）、`write-projects`（另带 `projects` 路径数组与 `files`，取值为 `agents` 即 `AGENTS.md`、`claude` 即 `CLAUDE.md`）、`install-skills`（另带 `items` 技能包 id 数组与 `overwrite`）。返回每个文件的结果 |
| `POST /api/restart` | 平滑重启，JSON 请求体 `{"nonce":"…"}`；返回 202 与运行方式 |
| `node server.mjs --dump` | 不启动服务，只打印一次快照 JSON（调试用） |
| `node --test test/` | 模块自测（在临时主目录里运行，不触碰真实的 `~/.codex`、`~/.gemini`、`~/.claude`、`~/.ai-memory`） |

两个 `POST` 接口的校验见「安全模型」。

## 已知限制

- **Antigravity 会话标题是推断的**：`brain/` 不保存标题元数据，标题按 `task.md` → 首条用户指令 → 子 Agent 角色 → 后台任务名 → 产物文件名 → 会话 ID 的顺序回退，卡片上会标注来源。
- **Antigravity 主会话的工作区未知**：`brain/` 内只有子 Agent 描述符带 `workspaceUris`，主会话卡片显示「工作区未知」。
- `~/.gemini/antigravity/conversation_summaries.db` 不在 `brain/` 目录内，本工具未读取；若需要更准确的标题，可在确认后另行接入。
- 脱敏规则会把 ≥40 位的字母数字串整体替换为 `[已脱敏:长串]`，完整 git SHA 也会被遮住（7 位短 SHA 不受影响）。
- 「运行中」均为基于本地文件与索引的推断，不代表远端服务状态；ZCode 的 `rollout` 增长速度按 ≥20 秒的窗口估算，需运行约 20 秒后才出现。
- **实时阶段只在「运行中」的卡片上显示**，并且只读结构元数据、不读对话内容，由此带来几点限制：
  - ZCode 的阶段是**推断**（行上带「推断」标记）：模型调用进行中时 rollout 没有记录，看到的只是上一次调用请求了什么工具，工具实际跑了多久无从得知；工具执行中弹出的权限确认、命令行里的交互提问也看不出来，都会显示成「正在思考」。判断它是否卡住，以「日志最近写入时间」为准。
  - Antigravity 的日志超过 2 分钟没有写入，会话就被判为空闲，阶段行随之消失，哪怕它可能正停在等待输入上；Codex 的工具调用超过 30 分钟仍没有输出时，不再算执行中（`request_user_input` 除外），回到等待模型回复。
  - 看板启动或手动刷新时只从日志尾部回看有限一段（Codex 8MB、Antigravity 4MB）。最后一条相关记录比这更早、或单行超过 256KB 时，要等下一条记录写入才会出现阶段。
  - 「等待用户输入」「已输出回复」「已出错」是停住的状态，不做超时提醒：一个 Agent 停在等待输入上多久都不会变红。
- **ZCode 任务索引判断不了运行状态**：一轮进行中 `task_status` 也仍是 `completed`，`updated_at` 只在每次模型调用结束和工具执行期间更新（2026-11-29 起观察到如此），都不能说明这一轮有没有结束。看板只靠 rollout 记录判定：最后一条记录是「请求工具调用」、且超时之内有过记录，就算运行中。由此带来几点限制：
  - 本轮进度只统计 rollout 里已完成的模型调用，正在进行的那一次要等它结束才计入。
  - 最后一条记录是「请求工具调用」时，最多 30 分钟没有新记录才认定本轮已结束（工具长时间执行、在工具执行途中点停止、应用中途崩溃都会表现为继续「运行中」，直到超时）；刚做过上下文压缩时最多等 5 分钟。
    - 派发出来的 CLI 会话不等这个窗口：看板记着它认领的那个派发进程（按 pid 跟踪），进程一退出就转成「已结束」，最多晚一两秒。此前在开着 ZCode 桌面端的机器上，这类会话结束后还要显示 2 分钟「运行中」。
  - 看板启动时本轮已在进行、或 ZCode 把超过 64MB 的日志清空重写时，本轮起点早于可见日志，已用时与次数都带「≥」，只是下限。
  - 仅凭任务索引判为运行中、首次模型调用尚未写完时，只有已用时，没有次数统计。
- **记忆配置判断的是「文件里有没有约定」**，不代表对应工具当次会话一定读了它。面板只保证各端的指令文件里有一段指向同一记忆目录的约定。
- **换新机器向导的边界**：
  - 模型清单是「各 Agent 自带的模型目录 + 近期实际用过的模型」，不是账号可用的全部模型——看板不读模型与凭据配置（见「安全模型」）。目录里有不等于账号一定能用；你在 ZCode 里自己配置的提供方的模型，要用过之后才会出现在清单里。分工建议按固定规则计算，每条写明依据，只是建议。
  - 分工配置决定「每个任务派给哪端、用什么模型」：Codex 派发脚本按 `dispatch-plan.json` 的路由传 `-m` 与 `-c model_reasoning_effort=…`（命令行 `--model` / `--effort` 与环境变量可临时覆盖）；ZCode 的派发脚本带 `--task` 时按同一路由给被派发的会话指定模型与推理强度（走 ZCode 自带的应用协议，见「按路由给 ZCode 会话指定模型」）；Antigravity 的模型要在它自己的界面里切换，看板无法代切。第 1 步（理解需求与统筹）选的模型与推理强度只是给主 Agent 的建议（写进分工路由的 `orchestrate`，共享记忆规则里有一句提示），同样无法代切。已保存的调配在目标不可用或主 Agent 换成不可派发端时安全回退到默认推荐。
  - 「主 Agent 按分工自动派发」是写给主 Agent 的说明，不是强制：看板把四步的实际分工写进 `dispatch-plan.json` 的 `effective`，并在托管块、派发技能说明与 Antigravity 规则里让主 Agent 去读它，但主 Agent 仍可能自己做（尤其是派发命令被沙箱拦住又没获批时）。要确定性就当面说一句「让 ZCode 干」；派发到底有没有发生、用的哪个模型，以首页被派发的会话卡片为准（v1.6.4 起卡片上的模型取自 ZCode 日志里每次调用实际用的模型）。
  - **给 ZCode 会话指定模型走的是 ZCode 内部协议**：ZCode 命令行（`--prompt`）没有指定模型的参数，无头模式也不处理 `/model`，派发助手因此走 ZCode 桌面端驱动会话用的 `app-server --stdio` 协议（建会话 → `session/setModel` → 发任务 → 等这一轮结束）。这个协议没有公开文档，ZCode 升级后可能变；所以只有「任务发出之前」的失败才退回原来的无头方式（用 ZCode 自己的默认模型），任务一旦发出就只报成功或失败，不会跑两遍。`resume --last` 与 `--max-turns` 不能和指定模型同时用（脚本会提示并照旧不指定模型）。派发助手对 ZCode 反过来发的请求（运行偏好、权限确认、凭据加密等）一律回「不支持」：实测建会话、切模型、只读任务都不受影响，但用官方登录（需要桌面端代为加解密凭据）的提供方、或在 `build` / `edit` 档下需要确认的写操作没有验证过。Windows 上走这条路时任务说明经临时文件传给助手，不受 `.cmd` 包装截断多行参数的限制；这一段 PowerShell 改动没有在 Windows 上跑过。
  - 派发偏好（旧版按 Agent 勾选的模型清单）仍会被读取与镜像，但不再决定「哪一端负责哪类任务」。
  - 看板升级前安装的派发技能包不读偏好文件：面板会提示，在「6. 安装技能包」里勾选「覆盖已有自定义文件」重新安装后才生效。
  - Antigravity 日志里不带推理强度字段，面板上的强度取自模型名后缀（`-high`、`-medium` 等），并标注「取自模型名」；日志格式变了会取不到，届时只显示次数。
  - 可用模型的速度只在日志里带耗时时才有；没有任何速度数据时，分工按用得多不多排序。
  - 应用包查找：macOS 在 `/Applications`、`~/Applications` 下找应用包，Windows 在 `%LOCALAPPDATA%\Programs`、`%ProgramFiles%` 下找安装目录（ZCode 与 Antigravity 的内置模型清单也从安装目录里读）；「桌面应用」一栏只对 macOS 检测，Windows / Linux 显示「此系统不检测」。Linux 上派发技能包生成的是 bash 脚本，还没有验证过。
  - **Windows 上的派发用 PowerShell 脚本**：技能包里带 bash（macOS / Linux）与 PowerShell（`codex-dispatch.ps1` / `zcode-dispatch.ps1`，仅 Windows 安装）两版派发脚本，子命令、参数与取值优先级相同，都不依赖 python3。Windows 版只用假的 `codex` / `node` 桩做过测试，**真实的 Antigravity → Codex / ZCode 派发还没有在 Windows 上跑过**。与 bash 版的几点差异：
    - 经 `powershell -NoProfile -ExecutionPolicy Bypass -File` 调用时不要传单独的 `-`（宿主不接受这个参数），省略提示词即从标准输入读取；提示词含中文时建议作为参数传入——Windows PowerShell 5.1 往原生命令的管道默认按 ASCII 编码。
    - ZCode 派发不建软链接（Windows 上要管理员权限）：`zcode.cjs` 按入口文件的真实路径找不到内置提供方模板，脚本改为启动前设置 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 指向安装目录内置的模板；用户自己的提供方配置仍由 ZCode 自己读取，脚本不读也不传。
    - Codex 派发时任务说明（连同前言）不作为命令行参数，而是按 UTF-8 写进 Codex 的标准输入让它自己读。`CODEX_BIN` 是 npm 装出来的 `codex.cmd` 这类 `.cmd` / `.bat` 包装时，参数要经过 `cmd.exe` 重新解析：参数里的换行会被截断（多行的任务说明只剩下第一行）、`%变量%` 会被展开，而且命令行有约 32K 字符的上限；标准输入没有这些问题。
    - ZCode 的提示词只能经参数传给 `zcode.cjs`：Windows 命令行有约 32K 字符的上限，超过时脚本直接报错；`AGENT_BOARD_NODE` 指向 `.cmd` / `.bat` 包装的 Node（例如 ZCode 自己的 node-fallback）而任务说明又有多行时，同样会被 `cmd.exe` 在换行处截断，脚本直接报错而不是让任务悄悄丢掉——这时请把 `AGENT_BOARD_NODE` 指向 `node.exe`。
    - Antigravity 在 Windows 上用 PowerShell 执行命令（依据是其程序文件里只有 `powershell.exe` / `pwsh.exe` / `COMSPEC` 的字符串、没有 bash；没有在真实派发中验证）。
    - 派发技能在 Windows 上能否被 Antigravity 读到插件目录 `~/.gemini/config/plugins`：这个目录是 Antigravity 自己在首次运行时创建的，与 macOS 相同，但没有验证它是否加载了其中的技能。
  - 四端都能当主 Agent 发起派发：Antigravity 从插件目录读取派发技能，Codex 与 ZCode 从 `~/.agents/skills/` 读取，Gemini 走本地 MCP 服务 `agent-board-mcp.mjs`（桌面端能否注册未验证）。共享记忆规则与同步技能只有 Antigravity 的版本，Codex 与 ZCode 靠各自的全局指令文件遵循共享记忆。Antigravity 没有命令行，只能当派发方。派发只允许一层（见「防循环派发」）。
  - 刚启动或重启后，今天的使用次数与速度要等用量采集读完当天日志才补全，期间页面会提示「用量登记还在读取」。
- **「刚启动」占位卡片靠进程名识别**：ZCode CLI 一启动会把进程名改成 `zcode-cli`（旧版不改名的按入口脚本名识别）。被派发的 CLI 会话因此能在约 2 秒内出现在看板上，不用等第一条模型调用结束；卡片上写明「CLI 进程已启动，等待第一条模型调用记录」。ZCode 桌面端自己托管的会话、以及用别的方式启动的进程不在识别范围内，仍要等日志里出现记录。
- **用量面板是「日志里有什么就显示什么」**，不查询提供方接口，由此带来几点限制：
  - **中转 / 自定义提供方查不到余量与重置时间**：ZCode 的响应头、Codex rollout 里的 `rate_limits` 快照都不含限额字段，面板只能标注「未提供」并写明原因。点数余额与消费上限只有 Codex 官方订阅登录时才有；Antigravity 只在触发「额度用尽」后才记下预计重置时间。
  - 速度只有 ZCode 是精确值。Codex 日志不记单次回复的耗时，按「请求发出 → 回复落盘」估算，偏慢；Antigravity 只有分钟级产出，不算单次速度。
  - ZCode 日志不记上下文窗口大小，只给上下文 token 数（取最近一次请求的输入量），不给占用比例。
  - 今天的记录是分拍补齐的：页面连上后要过十几拍才读完（本机当天日志约 10 拍），期间今日数字偏小并标注「正在统计今日记录…」；本轮起点早于已读范围时，已用时与次数带「≥」。没有任何页面连着时不读取用量日志。
  - ZCode 单条记录超过 4MB 时跳过，不计入统计（实测单条不超过几 MB）。
- 从 v1.0.0 升级到带更新提示条的版本时，已打开的旧页面不会出现提示条，需要手动刷新一次。
- 从 v1.5.0 及更早的版本升级到 v1.6.0：已装过派发技能包的机器，需要在「记忆配置 → 6. 安装技能包」勾选「覆盖已有自定义文件」重装一次——技能说明与派发脚本都换了新版，Codex / ZCode 当主 Agent 时用的那一份要装进新位置 `~/.agents/skills/`。v1.6.1 的共享记忆规则多了一句「统筹阶段建议用第 1 步选的模型」，已装过的机器同样要覆盖重装一次；v1.6.2 的两个派发技能说明多了一条「在受限沙箱里怎么办」，也要重装一次。v1.6.4 让派出去的会话真的用面板上配的模型：ZCode 派发技能包多了一个派发助手 `zcode-dispatch.mjs`，两个派发脚本都改成按 `effective`（含默认推荐）取模型——升级后同样要在「6. 安装技能包」勾选覆盖重装（两个派发技能都变了），路由文件里的 `effective` 在重启后自动补上。v1.6.3 让主 Agent 按分工自动派发：托管块多了一条「按分工路由派活」，两个派发技能说明与 Antigravity 的共享记忆规则也换了——升级后到「5. Agent 接入」对 Codex、ZCode 点「更新托管块」（Claude 可选；Antigravity 经插件接入，走第 6 步），再到「6. 安装技能包」勾选覆盖重装；路由文件里的 `effective` 在看板重启后 15 秒内自动补上，不用手动操作。
- 升级到带多主 Agent 原生派发的版本：派发脚本与两个派发技能的说明都换了新版（入口身份 `--primary` 必填，缺省走目标端的原生会话协议），已装过派发技能包的机器同样要在「记忆配置 → 6. 安装技能包」勾选「覆盖已有自定义文件」重装一次，否则新的技能说明会配着旧脚本（旧脚本不认 `--primary`）；显式 `--board-visible` 的旧方式在分工路由读不到或没选主 Agent 时改为阻断（退出码 6），不再静默回落。给 Gemini 注册过本地 MCP 服务的，注册命令里要补上 `--primary gemini`（缺失时服务不起）。
- 后台托管与「添加到程序坞」都没有代为安装：`./start.sh --install-launchd` 会写入 `~/Library/LaunchAgents/`，是否启用由你决定。
