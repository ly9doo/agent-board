# 原生客户端可见性：一次性手动验收

日期：2026-12-01（验收步骤定稿；结论栏留空，由验收人填写）
对应设计：`docs/superpowers/specs/2026-12-01-multi-primary-agent-native-dispatch-design.md` §8、§10

## 为什么要手动验收

自动化测试全部跑在**假的原生协议服务器**和**假的 HOME** 上，证明的是「协议返回什么，看板就按什么如实报告」：拿不到原生会话 ID、确认不了客户端列表、协议不可用时都会在发送前阻断，不会假报成功。它证明不了的是真实客户端的行为——派发出来的会话是否真的出现在 Codex / ZCode / Gemini 客户端自己的列表里。这一条只能由人在真实客户端里看一次。

本文给出这样一次性的步骤和预期结果。每一步都只用一个可丢弃的只读任务，不改任何文件，不需要也不会读取任何密码、Token 或 API Key。

## 边界

- 全程只读：任务说明只要求「列目录 + 回复一行固定文字」。验收过程中不要给 `--write`。
- 不读取凭据：看板只读各端日志与索引库的结构列；验收人也不需要打开任何含账号信息的文件。
- 不改真实配置：Gemini 的 MCP 注册（如果要做）由验收人自己在客户端里操作，看板只展示一段可审阅的启动配置。
- 任何一步与预期不符，就停在那一步，把实际输出（退出码、标准错误里的原因码）记进最后的结论表，不要为了「通过」而改用 `--board-visible`。

## 准备

1. 源码目录：`node --test test/` 全绿（Windows 专用用例按平台跳过是正常的）。
2. 在「记忆配置」里：`1. 环境扫描` 能看到目标端；`2. 选择主 Agent` 已选定；`6. 安装技能包` 已装**本版本**的派发技能包（派发脚本必须带 `--primary`；从旧版升级的要勾选「覆盖已有自定义文件」重装一次）。
3. 目标端已经登录，并且**至少打开过一次桌面客户端**——桌面端的会话索引库是客户端自己第一次运行时建立的，没有它看板无法确认列表，会按 `client_visibility_unconfirmed` 阻断。
   A / B / C 的目标必须与当前主 Agent 不同；派给自己会走 `self-executed`，不创建原生会话，不能用于验收目标客户端列表。A / B 的真实接入尚未确认，成功与发送前阻断都应按实际情况记录。
4. 准备任务说明文件（任意位置，例如 `/tmp/native-visibility-prompt.txt`），内容只有这两行：

   ```
   只读验收：列出当前工作区根目录下的文件名，不要修改任何文件。
   完成后只回复一行：NATIVE-VISIBILITY-ACCEPTANCE-DONE
   ```

下面命令里的 `<主 Agent>` 换成「2. 选择主 Agent」里当前选定的那一端（`antigravity` / `codex` / `zcode` / `gemini`），`<仓库>` 换成一个可以只读访问的 Git 仓库目录。入口身份是本机的编排约定，不是操作系统级鉴权：它由调用方自己声明，再与分工路由核对。

## A. 派给 Codex（通过条件；也可能发送前阻断）

1. 在仓库根目录运行：

   ```
   node native-dispatch-cli.mjs dispatch --primary <主 Agent> --target codex --task review --workspace <仓库> --prompt-file /tmp/native-visibility-prompt.txt --json
   ```

   预期：退出码 `0`；标准错误里有 `会话：<线程 ID> · 已在目标客户端的列表里确认`；标准输出的 JSON 里 `targetAgent` 为 `codex`、`nativeSessionKind` 为 `thread`、`nativeSessionId` 非空、`clientVisibility` 为 `confirmed`、`taskSent` 为 `true`、`status` 为 `completed`（或 `running`，随后用第 3 步查到 `completed`）。
   若退出码为 `6` 且 `taskSent` 为 `false`，记录原因并停止本项：这表示发送前安全阻断，不能记成桌面接入已通过。仅在已发送且已确认时继续第 2、3 步。
2. 打开 Codex 桌面端，在历史 / 任务列表里找到工作区为 `<仓库>` 的新线程，点进去能看到最后一条回复是 `NATIVE-VISIBILITY-ACCEPTANCE-DONE`。
3. 再查一次记录：`node native-dispatch-cli.mjs result --dispatch-id <第 1 步 JSON 里的 dispatchId> --json`，预期与第 1 步一致。

## B. 派给 ZCode（通过条件；也可能发送前阻断）

1. 同 A，把 `--target codex` 换成 `--target zcode`。预期：退出码 `0`；标准错误里 `会话：<会话 ID> · 已在目标客户端的列表里确认`；JSON 里 `nativeSessionKind` 为 `session`、`clientVisibility` 为 `confirmed`、`taskSent` 为 `true`。
2. 打开 ZCode 桌面端，在任务列表里按工作区找到这个会话，最后一条回复是 `NATIVE-VISIBILITY-ACCEPTANCE-DONE`。
3. 如果当前主 Agent 是 Codex 或 Antigravity，也可以改用技能脚本走一遍（身份按你所在的客户端填）；任务全文经标准输入传递，不进入命令行参数：

   ```bash
   cat /tmp/native-visibility-prompt.txt | ~/.agents/skills/delegate-to-zcode/scripts/zcode-dispatch.sh exec --primary <主 Agent> --task review --cwd <仓库>
   ```

   通过条件同 A；退出码 `6` 且未发送时记录阻断原因，不能回退到普通 CLI。

## C. 派给 Gemini（预期：阻断）

1. 同 A，把 `--target` 换成 `--target gemini`。
2. 预期：退出码 `6`；标准错误里有 `阻断（client_visibility_unconfirmed）：Gemini`；JSON 里 `taskSent` 为 `false`、`errorCode` 为 `client_visibility_unconfirmed`、`nativeSessionId` 为空。**不**启动 `agy`，Gemini 客户端里不出现新会话。

   这不是故障：Gemini 当前没有看板能只读核对的桌面侧会话列表（`agy conversations list` 只是 CLI 自己的会话库），`client-required` 下不向它派发。要让这一步通过，需要先找到可信的桌面侧列表依据并改代码，而不是加参数绕过。

## D. Gemini 当主 Agent（预期：未验证 → 已确认或阻断）

Gemini 没有命令行派发技能，入口是 Agent Board 的本地 stdio MCP 服务。Gemini 桌面端能否注册本地 stdio MCP **没有可靠依据**，所以这一项先按「未验证」处理，由验收人确认：

1. 先在「记忆配置 → 2. 选择主 Agent」选择 Gemini 并保存，确认显示「当前：Gemini」；再到「5. Agent 接入」的 Gemini 卡片，展开「审阅 MCP 启动配置」：应是一段 `mcpServers` JSON，`command` 为 Node，`args` 里以 `agent-board-mcp.mjs` 的路径开头并带 `--primary gemini`。看板不会把它写进任何客户端。仅注册固定身份入口而未保存对应主 Agent 时，派发会因身份与路由不一致而阻断。
2. 如果你的 Gemini 客户端提供添加本地 stdio MCP 的入口，就按这段配置**自己**注册；没有这样的入口就到此为止，结论记「阻断：桌面端无法注册本地 MCP（未验证）」。
3. 注册成功后，在 Gemini 里说：「用 `dispatch_agent` 把一个只读评审派给 Codex，工作区是 `<仓库>`，任务说明是 `/tmp/native-visibility-prompt.txt` 的内容。」预期：工具返回的 JSON 里 `targetAgent` 为 `codex`、`clientVisibility` 为 `confirmed`，Codex 桌面端列表里出现该线程；随后 `get_dispatch_status` / `get_dispatch_result` 查到同一条记录。
4. `agy mcp add` 管理的是 Antigravity CLI 的配置（`~/.gemini/antigravity-cli`），**不能**当作「已注册到 Gemini 桌面」的依据。

## E. 入口身份与防循环（预期：阻断，什么都不启动）

1. 缺身份：`node native-dispatch-cli.mjs dispatch --target codex --task review --workspace <仓库> --prompt-file /tmp/native-visibility-prompt.txt` → 退出码 `2`，标准错误含「缺少 --primary」。
2. 身份与路由不一致：把 `--primary` 换成不是当前主 Agent 的那一端 → 退出码 `6`，标准错误含「not_primary_agent」或「调用方校验」；不起 app-server。
3. 被派发出来的会话里再派发：在 A / B 建出来的会话里让它调用任意 `delegate-to-*` 技能 → 被拒绝（环境里已有 `AGENT_BOARD_DISPATCHED`）。

## F. Gemini 与 Antigravity 的额度分开统计（预期：已确认「不合并」；归属未验证）

1. 「用量」面板：Gemini 卡片的状态胶囊写「用量未提供」，说明里写「诊断日志里也没有 token 用量与额度数值」；今日调用 / 输入 / 输出写「未提供」，不是 0，也不计入顶部四格与速率样本。
2. 检查采集结果与用量面板分别使用 `gemini`、`antigravity` 两个 Agent 标识，同名模型不跨端合并。这验证的是采集和展示隔离，不能证明服务端额度池归属。人工观察数字只能作为辅助：两端均无其它活动、仅操作 Gemini 桌面本身时记录前后变化；后台任务或内置 `agy` 的活动均不能用来推断独立额度。
3. Gemini.app 内置 `agy` 跑任务用的是哪一侧的额度，看板无法判断——「额度归属」如实写「未验证」，这一项保留为未确认。

## 结论表（由验收人填写）

| 项 | 预期 | 结论（已确认 / 未确认 / 阻断） | 日期 | 客户端版本 | 备注（退出码 / 原因码） |
| --- | --- | --- | --- | --- | --- |
| A 派给 Codex，线程在桌面端列表里可见 | 确认可见才通过；否则发送前阻断 |  |  | Codex 桌面端 / CLI： |  |
| B 派给 ZCode，会话在桌面端任务列表里可见 | 确认可见才通过；否则发送前阻断 |  |  | ZCode： |  |
| C 派给 Gemini 在发送前阻断 | 阻断（符合预期） |  |  | Gemini.app： |  |
| D Gemini 当主 Agent（本地 MCP） | 未验证 |  |  | Gemini.app： |  |
| E 缺失 / 不一致身份与防循环 | 阻断（符合预期） |  |  | — |  |
| F Gemini 与 Antigravity 额度不合并 | 已确认（不合并）；归属未验证 |  |  | — |  |

任一端在真实客户端里确认不了，就保持它在首页能力提示里的结论不变（「client-required 会在发送前阻断」），不要把假协议测试通过当作真实客户端已接通。
