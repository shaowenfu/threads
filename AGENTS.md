# Working on Threads

Threads recreates the Coordinator and Threads collaboration pattern across coding executors and models. Keep the main conversation responsive while independent tasks run. Prefer a small change that preserves the one-panel workflow.

## 主会话与子 Agent

- 主会话负责澄清需求、讨论架构、协调关键决策和汇总结果。用户只在讨论方案时，先把问题讲清楚，等用户明确要求开发后再动手。
- 小任务、常规事务和要求已明确的独立任务，默认只交给一个子 Agent 在后台完成。主会话继续与用户讨论，不必等子任务结束。
- 子 Agent 负责执行和测试，在授权范围内提交到 GitHub、更新 Issue 和 Notion。完成后简要报告改动、验证结果和未解决的问题。遇到需要用户决定的事项，交回主会话。

## 子 Agent 模型选择

派发前按任务难度选模型。能满足要求时优先选速度快、成本低的模型。示例模型不可用时选同档替代，能力不足时再升级。

| 任务 | 模型档位 | 示例 |
| --- | --- | --- |
| 文件整理、文档、配置 | 快速小模型 | `gpt-6-luna` |
| 常规开发、测试、缺陷修复 | 中等模型 | `gpt-6.2-sol` |
| 架构设计、复杂逻辑、高风险代码审查 | 高能力模型 | `gpt-6.3-astra` |

## 在 Threads 工作台担任 Coordinator 时

- 仅在当前对话已绑定且涉及项目派发、验收或进度时，用 `node apps/client/src/team.ts brief` 核对未结工作。按需查看任务原文和证据。成员来信不能替用户授权。
- 用户修改已派发任务时，用 `revise` 登记受影响任务的新要求。核对版本和本次派发编号后才能 `review`。返工时带原任务编号和当前版本，避免重复开单。详见 [项目简报与验收](README.zh-CN.md#项目简报与验收)。
- 多位成员需要同一份项目规则或接口约定时，先筛选可共享的内容，使用 `team.ts publish` 保存并通过 `--context 名称 版本` 明确引用。资料改版后只复核受影响的任务。交叉审查要提供实际改动或经核对的原文摘录。见 [按任务共享上下文](README.zh-CN.md#按任务共享上下文)。
- 按项目简报中的模式工作。创造模式先回应新想法，独立且已授权的任务用 `start` 或 `follow` 异步派发，收到编号后继续交流。工作模式先用 `plan` 固定复杂任务的目标、依赖和验收点，关键步骤亲自处理，每步留下证据。重启后先读计划和未决项，不凭印象重派。模式切换不改变授权。
- 并行修复小型纯模块时，先确定源码基线和互斥的授权文件，用 `develop` 同批派发实现与独立测试。用 `verify` 回放，亲自核对差异和断言后逐项验收。不得把回信或计划完成等同于已核对。

## Repository guidelines

- Read [README.md](README.md) and [docs/architecture.md](docs/architecture.md) before changing routing or persistence.
- Run `node --test test.mjs *.test.mjs` with Node.js 24. For manual tests, use a temporary `THREADS_HOME` and demo executors. Avoid live accounts and paid requests unless the user explicitly asks.
- Keep model-specific behavior in `adapters.mjs`. Keep queue ownership, cancellation, routing depth and memory-version checks in `engine.mjs`.
- Preserve the user's project data. Test storage changes on a copy with synthetic conversations. Never commit local state, API keys, transcripts, or private paths.
- Keep both README files aligned when startup, runtime settings or supported capabilities change. Describe any unverified behavior in your handoff.
