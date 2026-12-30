# Claude Code Projects 协作研究

[版本计划](v0.2.md) · [v0.1 实现](architecture.md) · [GitHub 总览](https://github.com/shaowenfu/threads/issues/1)

**Research note · 2026-12-29** — Project threads share durable decisions and work independently. The coordinator receives reports and routes follow-ups. We distinguish documented Projects behavior from adjacent Claude Code features and our own design for portable handoffs.

**调研结论**　复现这种体验需要保留三个边界。项目保存长期决策，线程保存具体工作，消息说明这次究竟把什么交给了谁。只要一次追问能回到原线程、一次改口能影响后续任务、一个结果能追溯到原文，用户就不必充当各会话之间的传话人。

本文对照公开资料与 [Threads v0.1 源码](https://github.com/shaowenfu/threads/tree/28dec8b12dae509f2134b1af7c6aa69d7e220eae)。Claude 侧依据产品文档，未登录实际账户测量。下文分别标明官方行为、工程参考和 Threads 的设计选择。未公开的系统提示、记忆排序、消息存储、重试算法和缓存复用方式均保持未知。

## 1. 在主面板持续工作

假设用户说「检查 CSV 导出字段，再列出回归测试」。随后补充「空值保持为空」，最后问「哪些工作还等我决定？」。这三句话分别考验任务拆分、定向跟进和项目状态汇总。

| 用户动作 | Projects 公开行为 | 设计含义 |
| --- | --- | --- |
| 询问小问题 | 主会话可以直接回答 | 普通答疑无需启动 Worker |
| 一次给出多项工作 | 协调器能拆成独立线程，也能将后续任务路由回已有线程 | 任务需要长期稳定的身份，标题仅用于显示 |
| 用户中途改变要求 | 主会话需要匹配到对应线程，进入子会话则能直接指导它 | 让用户确认“发到了哪里”，并保留确定性的定向入口 |
| 一项工作完成 | 线程向主会话报告，详细结果在原线程，产出文件可从项目中找到 | 摘要、原文、文件可以分开传递 |
| 用户回到项目 | Overview 区分工作中、等待用户、准备审查等状态 | 让用户优先看到需要自己决策的任务 |

依据 [Projects 技术文档 · Work in a project](https://code.claude.com/docs/en/claude-projects#work-in-a-project) 和 [产品介绍](https://claude.com/resources/articles/projects-redesigned)。典型云端代码线程有独立执行环境和分支。并行编辑同一处仍可能引起合并冲突。v0.1 中的独立队列只隔离消息执行，当前 Codex 路径为只读。

**怎样理解“主会话不阻塞”**　主会话无需等待所有子任务完成。官方没有承诺协调器自身的每次请求都即时返回。文档还区分了重启协调器和暂停整个项目。Threads 应优先让用户在主模型繁忙时仍能查状态、定向追问或停止某个任务。让两个模型回合同时改写同一条对话会增加顺序歧义。

## 2. 为什么它们看起来知道同一件事

| 信息 | 何时、谁能看到 | 跨执行器需要保留的含义 |
| --- | --- | --- |
| 项目指令 | 主会话和新线程收到统一要求 | 短、稳定、明确的工作约束 |
| 项目记忆 | 开启记忆后，云端线程启动时读 `MEMORY.md` 索引，需要时再打开其他笔记 | 可引用、可核实的决定，附版本和来源 |
| 仓库与文件 | 云端线程取得所选仓库、仓库指令和项目文件。权限、连接器及环境配置另有作用范围 | 知道存在某个文件与能读取它是两种能力 |
| 线程历史 | 线程各自维护窗口并自动压缩。主会话依据近期消息、近期线程、报告和项目记忆协调工作 | 不必广播每一步。需要细节时能回到具体证据 |
| 用户纠正 | 可以要求保存为项目记忆。指令、仓库或环境的变更对新线程生效 | 不应假定已经运行的请求会实时切换到新规则 |

两条容易漏掉的限制：

- 通过 Remote Control 在用户电脑上运行的项目线程，启动时带有项目指令，但不会自动预载云端项目记忆文件。跨执行器时应显式检查实际提供了什么。
- Coordinator 和工作线程都会消耗额度。长时间空闲后复用很长的对话可能需要重读。新任务是否值得开新线程，取决于它还需要多少旧信息。并行本身不会保证节省费用。

依据 [项目记忆与指令](https://code.claude.com/docs/en/claude-projects#give-a-project-standing-context)、[本地线程](https://code.claude.com/docs/en/claude-projects#run-a-thread-on-your-own-computer)、[项目设置](https://code.claude.com/docs/en/claude-projects#project-settings-reference) 与 [用量说明](https://code.claude.com/docs/en/claude-projects#usage-and-cost)。

## 3. 四种协作机制的证据边界

| 机制 | 公开支持 | 对 Threads 的启发 |
| --- | --- | --- |
| [Projects](https://code.claude.com/docs/en/claude-projects) | 一个长期入口协调多条完整会话，用户可进入任一线程。另有需要用户授权的跨项目消息 | 以项目组织工作，进入线程无需重新交代背景 |
| [Subagents](https://code.claude.com/docs/en/sub-agents) | 在现有会话内委派局部任务，结果回传调用方 | 临时分析可以只交付结论。不要把每个工具调用都展示成一个长期会话 |
| [Agent Teams](https://code.claude.com/docs/en/agent-teams) | 组长、队友、共享任务列表和队友之间的直接通信 | 从中借鉴点对点提问与回信 |
| [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) | 支持给其他会话发消息。可在空闲时唤醒、在工具调用之间接收。跨机器和云端回信存在限制 | 区分进入队列、已处理和已答复。只承诺执行器实际具备的介入时机 |

没有找到 Projects 内所有兄弟线程都可任意互发消息、自动共享完整历史或无损切换供应商的官方保证。**定向问答与跨厂商接管是 Threads 的独立设计目标。**

## 4. 把研究落到一条可验证的协作流程

下图描述 v0.2 的目标。用户确认的决定才进入共享记忆。对话原文默认保存在本机，模型只收到该轮获准使用的内容。

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as 主会话
    participant A as 实现分析
    participant B as 测试设计
    U->>C: 确认导出规则 v1，分派两项工作
    C->>A: 任务和相关规则
    C->>B: 测试目标和相关规则
    A->>B: 问题 Q，空值如何断言
    B-->>A: 关联 Q 的可分享答复
    U->>C: 更新规则到 v2
    A-->>C: v1 旧结果，保留但不触发派发
    C->>A: 指定原线程，按 v2 继续
    A-->>C: 当前结果摘要和原文位置
```

一次交接应回答四个问题：

1. **任务是什么？** 保留目标、验收条件与最近有效进展。任务归属本地线程 ID，执行器 ID 可以改变。
2. **哪些约束仍有效？** 固定规则和选中的笔记版本进入请求，旧版结果与取消的指令留在本地审计记录中。引用缺失时告知用户。
3. **谁在等谁？** 消息 ID 标识本次请求，答复引用原问题。状态回执不消耗模型调用，自动往返设上限。
4. **换执行器后还能验证什么？** 用户先检查要发送的文字和来源，再开始新请求。失败时能回退；不能假定模型私有缓存、原生工具或后台进程可迁移。

## 5. v0.1 可重复实验

在 [基线版本](https://github.com/shaowenfu/threads/commit/28dec8b12dae509f2134b1af7c6aa69d7e220eae) 根目录，将下列代码临时保存为 `probe.mjs`，运行 `node probe.mjs`。只用内存和模拟执行器，不读取个人项目或调用模型。A、B 分别是编号 1、2 的子会话。

```js
import { createEngine } from './engine.mjs'
import { setImmediate as flush } from 'node:timers/promises'
const state = { threads: [], worker: 'fake', version: 0, memory: '' }
const inputs = []
const { act } = createEngine(state, () => {}, async (_, ctx) => {
  inputs.push(ctx)
  if (ctx.request === 'ASK_B') {
    return { reply: 'sent', summary: 'sent', actions: [{ to: 2, text: 'QUESTION' }] }
  }
  if (ctx.request === 'QUESTION') return { reply: 'ANSWER', summary: 'ANSWER' }
  return { reply: ctx.id === 1 ? 'A_BODY' : 'ok' }
}, ['demo', 'fake'])
for (const text of ['A_TITLE', 'B']) {
  act({ op: 'new', text })
  await flush()
}
act({ op: 'send', id: 0, text: 'status' })
await flush()
act({ op: 'send', id: 1, text: 'ASK_B' })
await flush()
const has = (value, token) => JSON.stringify(value).includes(token)
console.log({
  siblingSawTitle: has(inputs[1].threads, 'A_TITLE'),
  mainSawBody: has(inputs[2].recent, 'A_BODY'),
  mainGotAnswer: has(state.threads[0].messages, 'ANSWER'),
  senderGotAnswer: has(state.threads[1].messages, 'ANSWER')
})
```

| 观察值 | v0.1 实测 | 解释 |
| --- | --- | --- |
| `siblingSawTitle` | true | B 看到了从 A 首句生成的标题 |
| `mainSawBody` | true | A 没有单独提供摘要，正文被截取给主会话 |
| `mainGotAnswer` | true | B 的报告到达主会话 |
| `senderGotAnswer` | false | A 没有关联到自己的问题的答复 |

这些布尔值描述当前实现，不是新版应照搬的断言。新的边界测试应分别检查本地留档、每次实际发送的模型输入和调用次数。具体改进与验收见 [v0.2 规划](v0.2.md)。

## 6. 可继续阅读的实现资料

以下是可借鉴的实现或设计方法，不能据此推断 Claude Projects 的内部源码。

| 资料 | 值得核对的问题 |
| --- | --- |
| [Anthropic · Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) | 哪些信息预载，哪些仅保留引用？何时需要压缩和结构化笔记？ |
| [Anthropic · Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system) | 如何分拆工作、把长成果写到外部存储并回传轻量引用？ |
| [T3 Code · Delegation](https://github.com/pingdotgg/t3code/blob/1017fcf747f99ef8a5840b992bf2e4a7181bd5ce/docs/user/subagents.md) · [Coordinator 插件](https://github.com/Zeus-Deus/t3code-coordinator/blob/09383606a96e84bad4ccdf38befca76d36e11ff3/lib/coordinator.mjs) | 工作台委派与供应商原生子任务的可交互性有何不同？任务说明应携带什么？ |
| [AWS Labs CAO · Memory](https://github.com/awslabs/cli-agent-orchestrator/blob/3071963f22c059a4b1744b80ee09ddaaeec7587e/docs/memory.md) · [Inbox delivery](https://github.com/awslabs/cli-agent-orchestrator/blob/3071963f22c059a4b1744b80ee09ddaaeec7587e/docs/inbox-delivery.md) | 如何限定记忆范围、启动时注入资料、延迟投递和处理忙碌状态？ |
| [Happier · Continue with another agent](https://docs.happier.dev/sessions/continue-with-another-agent) | 同一逻辑会话换执行器时，文本交接与原生恢复的界限在哪里？ |
| [Codex App Server](https://developers.openai.com/codex/app-server) · [OpenCode API](https://opencode.ai/docs/build/api) | 如何分别验证创建线程、任务受理和执行结束？新接口与 v0.1 的临时 CLI 调用应分开测试。 |
