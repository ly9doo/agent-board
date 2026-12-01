# 多主 Agent 原生会话派发实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 Gemini 接入 Agent Board，并把 Gemini、Antigravity、Codex、ZCode 统一成可互换的主 Agent；所有主 Agent 的跨端派发都必须创建目标客户端可见的原生会话。

**Architecture:** 以统一 Agent 注册表和 `DispatchRequest/DispatchResult` 为边界，主 Agent 只负责路由与编排，目标端通过各自原生协议适配器创建持久会话。Gemini 使用本地 `agy` 持久项目/会话或可证明持久化的 ACP，Codex 使用 `codex app-server`，ZCode 复用现有 `app-server --stdio`；在 `client-required` 模式下不允许普通 CLI 静默回退。

**Tech Stack:** Node.js ESM、Node 内置模块、Node `node:test`、本地 stdio JSON-RPC/MCP、现有原生 HTML/CSS/JS；不新增 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-01-multi-primary-agent-native-dispatch-design.md`

## Global Constraints

- 监听和网络边界继续只允许 `127.0.0.1`，不引入远程任务队列。
- 只读采集元数据；严禁读取或输出密码、Token、OAuth 凭证、完整 API Key、对话正文、思考过程和完整工具参数。
- Gemini 与 Antigravity 即使模型同名，也必须按独立 Agent、独立会话和独立额度维度统计。
- 只有根会话中的当前主 Agent 可以派发；`AGENT_BOARD_DISPATCHED` 继续阻止二次派发。
- `visibility: "client-required"` 没有原生会话 ID 或无法确认客户端可见时必须阻断，不能回退为普通 CLI 成功。
- 保持零第三方 npm 依赖、macOS/Linux 和现有 Windows 生成脚本兼容。
- 不启动真实 Agent 会话做自动化测试；真实客户端列表验收由用户使用一次可丢弃任务完成。
- 不运行真实 LaunchAgent、不安装或覆盖用户桌面应用，不重启正式服务，除非用户另行明确要求。
- 每个任务完成后运行对应测试并提交独立 commit；提交前做敏感信息扫描。

---

### Task 1: 建立统一 Agent 注册表与派发数据模型

**Files:**
- Create: `agent-registry.mjs`
- Create: `native-dispatch.mjs`
- Modify: `server.mjs`
- Modify: `setup-wizard.mjs`
- Modify: `memory-config.mjs`
- Modify: `skills-installer.mjs`
- Test: `test/agent-registry.test.mjs`
- Test: `test/native-dispatch.test.mjs`

**Interfaces:**
- `agent-registry.mjs) exports `AGENT_KEYS`, `AGENT_LABELS`, `AGENT_CAPABILITIES`, `normalizeAgentKey(value)`, `isKnownAgent(value)`.
- `native-dispatch.mjs) exports `createDispatchRequest(input)`, `createDispatchResult(input)`, `dispatchWithAdapter(request, adapters)`, `CLIENT_REQUIRED`.
- `DispatchRequest` 必须包含 `primaryAgent`、`targetAgent`、`taskType`、`title`、`prompt`、`workspace`、`visibility`。
- `DispatchResult` 必须包含 `dispatchId`、`nativeSessionId`、`nativeSessionKind`、`clientVisibility`、`status`。

- [ ] **Step 1: Write failing tests**：覆盖四个已知 Agent、非法 Agent 拒绝、主 Agent 自己执行不创建派发、缺少 `nativeSessionId` 时 `client-required` 变为 `blocked`。
- [ ] **Step 2: Run focused tests**：`node --test test/agent-registry.test.mjs test/native-dispatch.test.mjs`，预期因新模块和导出不存在而失败。
- [ ] **Step 3: Implement registry and validation**：将现有散落的 `AGENT_KEYS`、标签、能力判断迁移到注册表；`gemini` 加入合法集合，但保留 `memory` 作为数据源而非 Agent。
- [ ] **Step 4: Implement dispatch boundary**：适配器只通过统一请求/结果交互；在 `client-required` 下无原生 ID 或可见性确认不得返回成功。
- [ ] **Step 5: Run focused tests and full syntax checks**：`node --test test/agent-registry.test.mjs test/native-dispatch.test.mjs`、`node --check agent-registry.mjs`、`node --check native-dispatch.mjs`。
- [ ] **Step 6: Commit**：`git add agent-registry.mjs native-dispatch.mjs server.mjs setup-wizard.mjs memory-config.mjs skills-installer.mjs test/agent-registry.test.mjs test/native-dispatch.test.mjs && git commit -m "feat: add unified agent dispatch model"`。

### Task 2: 增加 Gemini 定位、模型目录和独立采集器

**Files:**
- Modify: `locate.mjs`
- Modify: `model-catalog.mjs`
- Modify: `server.mjs`
- Create: `gemini-collector.mjs`
- Test: `test/locate.test.mjs`
- Test: `test/model-catalog.test.mjs`
- Test: `test/gemini-collector.test.mjs`

**Interfaces:**
- `locate.mjs) exports `locator.geminiCli()`，返回 `{ app, path, source, ready }`，macOS 优先定位 `Gemini.app/Contents/Helpers/agy)，允许环境变量 `AGENT_BOARD_GEMINI_APP` 覆盖；Windows/Linux 找不到时返回未就绪，不猜测路径。
- `gemini-collector.mjs) exports `createGeminiCollector({ home, locator, readGuard })`，只返回 `finishAgent` 所需的结构元数据。
- 采集器禁止读取 auth、会话正文和凭据；日志只解析组件名、模型标记、额度事件时间和稳定的数值字段。

- [ ] **Step 1: Write locator and collector tests**：用假 HOME 和假日志覆盖 agy 定位、应用缺失、日志增量、敏感路径拒绝、Gemini 与 Antigravity 不合并。
- [ ] **Step 2: Run focused tests**：`node --test test/locate.test.mjs test/model-catalog.test.mjs test/gemini-collector.test.mjs`，预期新 Gemini 断言失败。
- [ ] **Step 3: Implement `agy` locator**：只记录可执行路径，不执行命令，不读取 Gemini 凭据。
- [ ] **Step 4: Implement independent catalog/collector**：模型来源和额度状态使用 `agent: "gemini"`，不能复用 Antigravity 采集器的统计 key。
- [ ] **Step 5: Register source**：将 `gemini` 加入 `AGENT_KEYS)、`COLLECTORS)、健康状态和 `/api/state`，确保读取失败显示原因而不是伪造用量。
- [ ] **Step 6: Run tests and commit**：运行上述聚焦测试和 `node --check server.mjs)，提交 `feat: add independent gemini collector`。

### Task 3: 实现 Gemini 原生持久会话适配器

**Files:**
- Create: `gemini-protocol-dispatch.mjs`
- Modify: `native-dispatch.mjs`
- Modify: `locate.mjs`
- Test: `test/gemini-protocol-dispatch.test.mjs`
- Test: `test/native-dispatch.test.mjs`

**Interfaces:**
- `gemini-protocol-dispatch.mjs) exports `createGeminiAdapter(options)`，提供 `capabilities()`、`dispatch(request)`、`status(nativeSessionId)`。
- 适配器内部只允许调用 `agy` 的持久项目/会话或 ACP；不得把单次 `--prompt` rollout 当作客户端可见会话。
- 成功返回 `nativeSessionKind: "conversation"`、非空 `nativeSessionId` 和 `clientVisibility`。
- 能力探测失败返回结构化 `blocked` 错误，至少区分 `cli_missing`、`protocol_unsupported`、`conversation_not_persisted`、`auth_unavailable`。

- [ ] **Step 1: Build fake agy/ACP server tests**：模拟项目创建、会话创建、任务发送、会话列表确认和协议不支持，断言每种路径的统一结果。
- [ ] **Step 2: Run tests to verify failure**：`node --test test/gemini-protocol-dispatch.test.mjs`。
- [ ] **Step 3: Implement capability probe**：先通过帮助/只读列表判断可用能力；不创建真实会话，不把未验证路径标记为 confirmed。
- [ ] **Step 4: Implement persistence gate**：只有能拿到持久会话 ID 且列表确认成功时才允许 `client-required` 成功；否则返回 `blocked` 或 `unconfirmed`。
- [ ] **Step 5: Implement status/result parsing**：只提取会话 ID、状态、模型、时间和最终摘要元数据，过滤正文与工具参数。
- [ ] **Step 6: Run tests and commit**：`node --test test/gemini-protocol-dispatch.test.mjs test/native-dispatch.test.mjs`，提交 `feat: add gemini native session adapter`。

### Task 4: 抽取并接入 Codex 原生线程适配器

**Files:**
- Create: `codex-protocol-dispatch.mjs`
- Modify: `native-dispatch.mjs`
- Modify: `locate.mjs`
- Test: `test/codex-protocol-dispatch.test.mjs`
- Test: `test/native-dispatch.test.mjs`

**Interfaces:**
- `codex-protocol-dispatch.mjs) exports `createCodexAdapter(options)`，提供 `capabilities())、`dispatch(request)`、`status(nativeSessionId)`。
- 使用 Codex app-server 的 `initialize`、`thread/start`、`turn/start`、`thread/list`；成功返回 `nativeSessionKind: "thread"`。
- `codex exec` 只作为显式“看板可见”模式的旧兼容入口，不能在 `client-required` 下回退。

- [ ] **Step 1: Write fake JSON-RPC server tests**：覆盖线程创建、turn 启动、thread/list 确认、服务断开、缺少 thread ID。
- [ ] **Step 2: Run focused tests**：`node --test test/codex-protocol-dispatch.test.mjs`，确认新适配器尚不存在。
- [ ] **Step 3: Implement stdio JSON-RPC client**：处理 initialize 握手、通知、请求超时和结构化错误；不读取 Codex auth/config 文件。
- [ ] **Step 4: Implement visibility gate**：thread/start 成功但 thread/list 未确认时不报告 confirmed；client-required 下不执行 exec 回退。
- [ ] **Step 5: Run tests and commit**：提交 `feat: add codex native thread adapter`。

### Task 5: 将现有 ZCode 协议纳入统一适配器

**Files:**
- Modify: `zcode-protocol-dispatch.mjs`
- Create: `zcode-adapter.mjs`
- Modify: `native-dispatch.mjs`
- Modify: `skills-installer.mjs`
- Test: `test/zcode-protocol-dispatch.test.mjs`
- Test: `test/zcode-adapter.test.mjs`

**Interfaces:**
- `zcode-adapter.mjs) exports `createZcodeAdapter(options)`，把现有 `session/create`、`session/setModel`、`session/subscribe`、`session/send` 结果转换成统一 `DispatchResult`。
- `zcode-protocol-dispatch.mjs) 保留现有 CLI 入口兼容性，但增加 `client-required` 开关，禁止协议失败后的无头回退。
- 所有模型选择仍优先取 Agent Board `effective) 路由，不读取用户 provider 配置。

- [ ] **Step 1: Add adapter contract tests**：确认 ZCode 原生 session ID、模型和完成事件被正确映射；协议失败时返回 blocked。
- [ ] **Step 2: Implement adapter wrapper**：不改变现有零依赖协议客户端的安全边界，补齐统一字段和可见性状态。
- [ ] **Step 3: Update generated skill scripts**：让 Codex/ZCode 技能在 `client-required` 模式下调用统一入口，保留显式兼容模式说明。
- [ ] **Step 4: Run ZCode tests and commit**：`node --test test/zcode-protocol-dispatch.test.mjs test/zcode-adapter.test.mjs`，提交 `refactor: expose zcode native dispatch adapter`。

### Task 6: 接入本地 MCP 服务与任意主 Agent 路由

**Files:**
- Create: `agent-board-mcp.mjs`
- Modify: `memory-config.mjs`
- Modify: `setup-wizard.mjs`
- Modify: `skills-installer.mjs`
- Modify: `server.mjs`
- Modify: `public/config-panel.js`
- Modify: `public/index.html`
- Modify: `public/style.css`
- Test: `test/agent-board-mcp.test.mjs`
- Test: `test/setup-wizard.test.mjs`
- Test: `test/memory-config.test.mjs`

**Interfaces:**
- MCP 工具 `dispatch_agent` 输入 `targetAgent)、`taskType)、`title)、`prompt)、`workspace)、可选 `model/effort`，固定设置 `visibility: "client-required"`。
- MCP 工具 `get_dispatch_status` 输入 `dispatchId`，返回统一状态和客户端可见性。
- MCP 工具 `get_dispatch_result` 输入 `dispatchId`，只返回摘要、产物路径和状态元数据。
- 主 Agent 路由从 `dispatch-plan.json.effective` 读取，所有 Agent 使用同一套“自己执行 / 派给其他端”的判断。
- Gemini 配置面板显示为独立 Agent，可选择为主 Agent；模型目录和额度卡片按独立 key 显示。

- [ ] **Step 1: Write MCP and route tests**：覆盖主 Agent 自己执行、路由给其他端、被派发会话拒绝、目标无能力阻断、Gemini 主 Agent 的路由镜像。
- [ ] **Step 2: Implement stdio MCP server**：只处理本地 JSON-RPC，调用统一派发核心，不暴露文件内容和凭据。
- [ ] **Step 3: Generalize wizard/config**：把 Agent 选项、默认推荐、effective 镜像、模型与推理强度逻辑改成读取注册表，不再硬编码三端。
- [ ] **Step 4: Update UI**：增加 Gemini 标签、状态、模型和能力提示；在无法满足 client-required 时显示阻断原因。
- [ ] **Step 5: Update skill installer**：生成 Gemini 的本地 MCP 注册说明和统一派发规则；真实 `agy mcp add` 仍只能通过显式确认流程执行。
- [ ] **Step 6: Run focused tests and commit**：提交 `feat: route any primary agent through native dispatch`。

### Task 7: 文档、全量测试和验收门禁

**Files:**
- Modify: `README.md`
- Modify: `package.json`（仅当现有脚本确实需要新增测试入口）
- Modify: `test/*.mjs`（仅补充已有测试边界）
- Create: `docs/superpowers/acceptance/native-client-visibility.md`

**Interfaces:**
- README 必须说明四个 Agent 的主 Agent 规则、原生会话可见性状态、Gemini 与 Antigravity 的独立额度、普通 CLI 不满足强保证。
- 验收文档必须给出用户手动执行的一次性测试步骤和预期结果，不包含任何凭据。

- [ ] **Step 1: Add documentation tests/grep checks**：确认 README 含 `client-required)、Gemini 独立额度和阻断规则。
- [ ] **Step 2: Run full test suite**：`node --test test/`；预期现有测试与新增测试全部通过，Windows 专用用例仍按平台跳过。
- [ ] **Step 3: Run static checks**：`node --check server.mjs`、`node --check setup-wizard.mjs`、`node --check memory-config.mjs`、`node --check skills-installer.mjs`，并运行 `git diff --check`。
- [ ] **Step 4: Run sensitive scan**：只扫描本次追踪文件，检查 `sk-`、`ghp_`、`gho_`、`AIza`、`AKIA`、JWT、私钥和完整连接串，预期 0 个真实凭据命中。
- [ ] **Step 5: Review client-visible acceptance**：不由自动化测试启动真实 Agent；把 Gemini/Codex/ZCode 的一次性客户端列表验收留给用户，记录“已确认 / 未确认 / 阻断”。
- [ ] **Step 6: Commit**：提交 `docs: document native client visibility acceptance`。

## 完成标准

- Agent Board 可把 Gemini 作为独立 Agent 展示和统计。
- Gemini、Antigravity、Codex、ZCode 任一端都可以作为主 Agent，路由规则一致。
- Codex、ZCode、Gemini 的目标派发都返回原生会话 ID。
- `client-required` 下任何不能保证目标客户端列表可见的路径都会阻断，不会假报成功。
- MCP/CLI 入口、看板卡片和技能说明使用统一字段。
- 新增和现有测试通过，敏感信息扫描无真实凭据命中。
- 用户可以按验收文档在各客户端列表中看到派发出来的任务。
