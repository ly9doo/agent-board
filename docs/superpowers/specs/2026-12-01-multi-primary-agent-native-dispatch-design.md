# Agent Board 多主 Agent 原生会话派发设计

日期：2026-12-01
状态：设计已获用户批准，待文档审阅后进入实施计划
目标版本：下一版本（基于 main `b66180d`）

## 1. 背景与目标

Agent Board 当前按固定数据源聚合 Antigravity、Codex 和 ZCode。已有分工路由和部分 CLI 派发能力，但 CLI rollout 或看板卡片可见，不等于任务已经进入目标 Agent 客户端的会话列表。

本次改动解决三个问题：

1. 将 Gemini 作为独立 Agent 接入。Gemini 与 Antigravity 可以使用相同名称的模型，但额度池、客户端会话和数据源分别统计。
2. 统一“主 Agent”语义。Gemini、Antigravity、Codex、ZCode 任一端都可以被选为主 Agent；主 Agent 负责理解需求、拆解、派发、跟踪和汇总，不为 Gemini 设置特殊规则。
3. 强制目标客户端会话可见。一次派发只有在目标端原生创建出持久会话并拿到原生会话 ID 后才算成功；不能用普通 CLI rollout 或 Agent Board 卡片替代这一保证。

本设计只处理本机客户端和本机原生协议，不引入云端任务中转服务，不读取凭据、API Key、对话正文或思考过程。

## 2. 已验证事实与未验证边界

已验证：

- Agent Board 当前的 Agent 注册、首页采集器和分工路由仍以 `antigravity / codex / zcode` 为固定集合。
- ZCode 桌面端提供 `app-server --stdio`，已有实现可以用 `session/create`、`session/setModel`、`session/subscribe`、`session/send` 创建和跟踪桌面会话。
- Codex CLI 提供实验性的 `app-server`，协议包含 `thread/start`、`turn/start`、`thread/list` 和 `thread/started` 等方法/通知，可作为原生线程适配器。
- Gemini.app 内置 `/Applications/Gemini.app/Contents/Helpers/agy`，支持模型、项目、会话、交互式会话、ACP 和本地 MCP 管理。
- Gemini 诊断日志存在独立的额度相关组件；当前不能据此假定已经有稳定的剩余额度、重置时间或 token 数值格式。

未验证、必须在实现后验收：

- Gemini 使用 `agy` 的哪条持久会话路径可以稳定出现在 Gemini 客户端会话列表中。
- 当前安装版本的 Gemini ACP 是否会把通过 stdio 创建的会话持久化到桌面客户端列表。
- Codex app-server 创建的线程是否在当前桌面版本的历史/任务列表中即时可见。
- 各客户端升级后原生协议字段是否变化。

因此，适配器必须有能力探测和报告“原生会话已创建”“客户端可见性未确认”“协议不可用”三种状态，不能把未验证当成成功。

## 3. 方案概览

采用“统一主 Agent + 原生会话适配器”的架构。

```
用户
  ↓
当前 primaryAgent
  ↓ 统一 DispatchRequest
Agent Board 本地派发桥
  ├─ Gemini Adapter   → agy 持久项目/会话或 ACP
  ├─ Codex Adapter    → codex app-server
  ├─ ZCode Adapter    → zcode app-server --stdio
  └─ 现有 Antigravity 路径（保留）
  ↓
目标客户端原生会话
```

Agent Board 不直接替某个 Agent 充当主 Agent。它提供统一的路由、能力发现、派发结果和状态关联；具体模型调用和任务执行仍由目标客户端负责。

## 4. 统一主 Agent 协议

配置模型统一为：

```json
{
  "primaryAgent": "gemini | antigravity | codex | zcode"
}
```

当前主 Agent 的职责：

1. 接收用户任务和必要上下文；
2. 按 `effective` 分工决定由自己执行还是交给其他 Agent；
3. 生成目标 Agent 可执行的任务说明；
4. 通过目标适配器创建原生会话并发送任务；
5. 保存派发关系、原生会话 ID 和工作区；
6. 根据目标 Agent 的状态返回进度；
7. 汇总目标结果并向用户回复。

主 Agent 的选择不改变协议。Gemini 作为主 Agent 时与 Codex、ZCode、Antigravity 完全同级。主 Agent 的规划、派发、跟踪和汇总所产生的模型 Token 由当前主 Agent 的额度池承担；目标 Agent 的执行 Token 由目标 Agent 自己承担。

防循环规则继续沿用 `AGENT_BOARD_DISPATCHED`：被派发会话只能执行当前任务，不得再派发下一层任务。只有根会话中的主 Agent 可以发起派发。

## 5. 统一派发接口

新增内部统一接口，适配器实现不得向调用方暴露各客户端的私有字段差异。

### 请求

```ts
type DispatchRequest = {
  primaryAgent: AgentKey;
  targetAgent: AgentKey;
  taskType: "implement" | "debug" | "review";
  title: string;
  prompt: string;
  workspace: string;
  model?: string;
  effort?: string;
  visibility: "client-required";
};
```

### 返回

```ts
type DispatchResult = {
  dispatchId: string;
  targetAgent: AgentKey;
  nativeSessionId: string;
  nativeSessionKind: "conversation" | "thread" | "session";
  workspace: string;
  status: "created" | "running" | "completed" | "blocked" | "failed";
  clientVisibility: "created" | "confirmed" | "unconfirmed";
  model?: string;
  errorCode?: string;
  errorMessage?: string;
};
```

`visibility: "client-required"` 时，适配器必须返回原生会话标识；不能返回只有 rollout 文件、临时 Markdown 文件或 Agent Board 内部卡片 ID 的“伪会话”。

## 6. 各客户端适配器

### 6.1 Gemini

适配器优先使用 `agy` 的持久项目/会话能力，候选路径按能力探测结果选择：

1. 复用或创建指定项目；
2. 创建带标题的持久会话；
3. 将任务发送到该会话；
4. 读取会话 ID、状态和最终回复；
5. 通过只读列表查询确认该会话进入 Gemini 客户端可见范围。

ACP 仅在它能证明会话会持久化到 Gemini 客户端列表时启用。若 ACP 只提供临时 stdio 会话，则只能标记为不满足 `client-required`，不能作为成功路径。

Gemini 额度采集首版只接入独立的客户端元数据和可稳定解析的额度事件；不能因为模型名称与 Antigravity 相同而合并统计。

### 6.2 Codex

使用 Codex app-server 的原生线程协议：

1. 初始化 app-server；
2. 调用 `thread/start` 创建线程；
3. 调用 `turn/start` 发送任务；
4. 订阅线程/turn 生命周期通知；
5. 记录 thread ID、turn ID、模型和工作区；
6. 使用 `thread/list` 或客户端可见的本地索引确认线程存在。

普通 `codex exec` 作为兼容性诊断路径保留，但在 `client-required` 模式下不能作为成功回退。

### 6.3 ZCode

复用现有 `zcode-protocol-dispatch.mjs` 的桌面协议能力：

1. `session/create`；
2. `session/setModel`；
3. `session/subscribe`；
4. `session/send`；
5. 等待 `turn.completed`；
6. 记录 session ID、任务状态和最终回复。

现有无头 CLI 回退只允许用于明确选择“看板可见”模式；本次默认和主 Agent 派发模式使用 `client-required`，协议失败必须阻断。

### 6.4 Antigravity

保留现有主 Agent 和看板采集能力。若当前客户端没有可调用的原生创建会话协议，则它可以继续作为主 Agent，但不能被虚构成已经满足目标客户端派发可见性的目标端。

## 7. MCP 与 CLI 入口

Gemini 主 Agent 需要有本地工具入口，因此提供一个本地 stdio MCP 服务，暴露统一的 `dispatch_agent`、`get_dispatch_status` 和 `get_dispatch_result` 工具。

MCP 服务只负责：

- 校验当前主 Agent 和防循环标记；
- 读取 Agent Board 路由；
- 调用目标适配器；
- 返回统一的派发结果；
- 不读取或转发凭据。

Gemini 通过 `agy mcp add` 注册该服务，但安装/写入真实 Gemini 配置仍必须走 Agent Board 的显式确认流程。Codex、ZCode、Antigravity 继续使用现有技能入口，内部转到同一套统一派发接口。

## 8. 可见性和失败处理

派发状态必须区分：

- `created`：目标原生协议已返回会话 ID；
- `confirmed`：目标端只读列表或客户端索引确认会话存在；
- `unconfirmed`：会话已创建，但当前版本无法确认客户端列表；
- `blocked`：目标端不支持原生持久会话、模型不可用、认证不可用或协议版本不兼容；
- `failed`：任务发送或执行失败。

在 `client-required` 模式下：

- `created` 但未达到确认条件时，只能展示为“待客户端确认”，不能报告为成功；
- 原生协议不可用时直接阻断；
- 不允许静默降级到普通 CLI；
- 错误消息必须说明目标 Agent、协议阶段和下一步处理方式；
- Agent Board 卡片不能伪造客户端会话状态。

## 9. Token、数据和安全边界

- Agent Board 本地路由、MCP 通信和会话 ID 传递不产生模型 Token。
- 当前主 Agent 的规划、派发说明、状态跟踪和汇总会消耗当前主 Agent 额度。
- 目标 Agent 执行任务的 Token 由目标 Agent 自己承担。
- 持久会话的历史上下文可能增加后续输入 Token；适配器只传递完成任务所需的上下文，不复制完整日志。
- 采集器只输出结构元数据、生命周期、模型名、状态和可稳定解析的用量字段。
- 禁止读取或输出密码、Token、OAuth 凭证、完整 API Key、对话正文、思考过程和完整工具参数。
- Gemini 与 Antigravity 即使显示同名模型，也必须保留独立的 `agent` 和额度统计维度。

## 10. 测试与验收

自动化测试使用假的原生协议服务器，不启动真实 Agent 会话：

1. Agent 注册表包含四个 Agent，主 Agent 可任意切换；
2. 路由给自己的任务不派发，路由给其他 Agent 的任务走对应适配器；
3. 防循环标记阻止二次派发；
4. Codex、ZCode、Gemini 适配器均能解析原生会话 ID；
5. 缺少原生会话 ID、协议不可用、模型不可用时均阻断；
6. `client-required` 模式不允许调用普通 CLI 回退；
7. MCP 工具返回统一结果；
8. 不读取敏感配置文件；
9. Gemini 与 Antigravity 的额度和状态不会合并；
10. 现有 Agent Board 只读采集、Host 校验、写接口保护和回归测试保持通过。

真实客户端可见性需要在实现后由用户使用一次可丢弃的测试任务验收，分别确认 Gemini、Codex、ZCode 的客户端列表出现任务；自动化测试不能替代这个客户端级验收。

## 11. 分阶段实施

1. 先建立统一 Agent 注册表、派发请求/结果模型和能力探测；
2. 抽取现有 ZCode 派发逻辑为适配器；
3. 接入 Codex app-server 线程适配器；
4. 接入 Gemini 持久会话适配器和独立采集器；
5. 增加本地 MCP 服务和 Gemini 注册说明；
6. 接入主 Agent 通用路由与失败阻断；
7. 完成模拟协议测试、敏感信息扫描和文档；
8. 由用户执行真实客户端列表验收后，再决定是否将对应 Agent 标记为可用。

## 12. 非目标

本次不做：

- 合并 Gemini 与 Antigravity 的额度池；
- 读取 Gemini 或其他客户端的凭据和完整对话；
- 建立远程任务队列或云端中转；
- 通过 GUI 自动点击替代原生协议；
- 在无法保证客户端可见时用看板卡片冒充客户端会话。
