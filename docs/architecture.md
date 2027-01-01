# Threads workbench architecture

[English README](../README.md) · [简体中文](../README.zh-CN.md) · [Contributing](../CONTRIBUTING.md) · [Prototype history](architecture-legacy.md)

Threads is a local workbench for coordinating independent coding sessions. One Node.js process serves the browser, owns the delivery queues and publishes state changes to open tabs. Each project can have one active Coordinator. The user describes the goal in the main chat and can follow up directly with any member. Members retain their own conversations and can work in parallel.

```mermaid
flowchart LR
    U["Browser or bound Coordinator"] -->|"Send or dispatch"| W["Local workbench"]
    W <-->|"State and receipts"| S[("SQLite")]
    W -->|"Turn or report summary"| C["Built-in Coordinator model"]
    C -->|"Proposed action"| W
    W -->|"Authorized delivery"| M["CLI member or desktop session"]
    M -->|"Matched reply"| W
```

中文概要　用户在主对话说明目标，也可以直接与右侧成员沟通。Coordinator 组织工作、核对证据并汇总结果。需要授权的动作在相关对话中确认。工作台在本机保留会话绑定、派单回执、证据和判定。启动与配置见[中文使用指南](guide.zh-CN.md)。

## Start here

| Entry point | Read it to understand |
| --- | --- |
| [Workbench server](../apps/web/src/index.ts) and [browser client](../apps/web/src/app.js) | HTTP actions, state snapshots, live refresh and the three workbench panes. |
| [Desktop client](../apps/desktop/src/main.mjs) and [Linux terminal launcher](../apps/desktop/src/threads-workbench) | Protocol checks, client isolation, service startup and shutdown. |
| [Workbench store](../apps/web/src/workbench-store.ts) | Projects, bindings, messages, durable delivery receipts and transaction boundaries. |
| [Coordinator client](../apps/client/src/team.ts) and [local bridge](../apps/web/src/antigravity-bridge.ts) | Commands issued from a bound native Coordinator, including `brief`, `start`, `follow` and `review`. |
| [Coordinator runtime](../apps/web/src/lead-runtime.ts), [turn store](../apps/web/src/lead-store.ts) and [order scheduler](../apps/web/src/lead-orders.ts) | Built-in Coordinator queues, report batches, dispatch permissions and dependencies. |
| [Coordinator tool protocol](../packages/coordinator/src/commands.ts) and [model accounts](../apps/web/src/model-accounts.ts) | Model-visible commands and the workbench's own authenticated model connection. |
| [CLI runner](../apps/web/src/cli-tasks.ts) and [direct member chat](../apps/web/src/member-chat.ts) | Starting, identifying, resuming and talking to managed members. |
| [Codex Desktop](../apps/web/src/codex-desktop.ts), [Claude Desktop](../apps/web/src/claude-desktop.ts) and [Antigravity](../packages/adapters/src/antigravity-session.ts) | Integration-specific session discovery, delivery and reply handling. |
| [Task records](../apps/web/src/project-brief.ts), [shared context](../apps/web/src/shared-context.ts) and [workspace verification](../apps/web/src/task-workspace.ts) | Task requirements and attempts, versioned material, work copies and evidence. |

## Coordinator and members

The **built-in Coordinator** sends a bounded turn to its configured OpenRouter or ChatGPT account. The workbench validates model tool calls against current permissions and translates approved orders into deliveries. When an action needs approval, the workbench presents it in the relevant conversation and waits for the recorded confirmation. Report batches can start a read-only model turn for summarization. The same scheduler manages the workbench's pending orders.

A **bound Codex Coordinator** runs in its native Codex conversation. Its messages and local `team.ts` commands refer to that binding. The bridge resolves the Coordinator's project before using the same workbench records and delivery machinery. The original client owns model execution.

**Managed CLI members** run through provider-specific adapters. The CLI runner records the native session identity before allowing follow-ups to reuse it. Direct member chat has its own queue and uses the existing session. Those direct turns stay in the member conversation. **Bound desktop members** keep execution and context in their original client. Threads targets the exact project and native session ID and uses the delivery methods each integration supports.

### Desktop discussion

A discussion pins one Codex Desktop Coordinator, one invited Antigravity session and their project directory. The room remembers the last public entry each participant has seen. A new question goes to Codex first. A correlated final answer releases the next step. An ordinary round ends after the Antigravity reply. The store keeps the current room, public entries, delivery steps and optional text checks in SQLite. A version check serializes competing browser actions. Private chat, late deliveries and temporary checks do not advance public turns.

Only a user execution instruction can turn two opinions into work. Both assignments enter the existing queues in one transaction. Each original client remains responsible for its own permissions. A temporary check, when authorized, uses an ephemeral [Codex App Server](https://developers.openai.com/codex/app-server/) session rooted in an empty directory with a restricted [configuration](https://developers.openai.com/codex/config-reference/). The workbench verifies the effective permissions and tool settings before sending the question. An uncertain check is never replayed. After both assignments finish, Antigravity reviews once and Codex closes the round. See the [discussion guide](guide.md#discuss-together).

## State and permissions

The browser submits actions to `/api/action`, `/api/send` or `/api/lead`. Its live connection is a refresh signal. After a change, the browser reads `/api/state` again. SQLite in `THREADS_HOME/workbench.sqlite` is the workbench record for bindings, messages, receipts, requirements, attempts and review decisions. Production startup binds the HTTP port, checks for a legacy bridge and locks the data directory before opening the workbench database. See [upgrades and rollback](desktop.md#before-upgrading-or-rolling-back). The running queue owner handles recovery on startup. A repeated request ID with the same action returns its prior receipt. Interrupted sends with uncertain outcomes stay available for review.

The service listens on loopback, checks request Host and Origin, and uses a same-user local bridge. Project ownership, native session identity and current grants are checked at the workbench boundary. A task's shared material is explicit and versioned. Model output and member messages are treated as data. A model request includes the current turn and the bounded history, background and task evidence permitted for that account. The built-in Coordinator keeps live model credentials in memory. Native clients manage their own sign-in.

## Worker selection and receipts

[Project-scoped resources](../apps/web/src/lead-resources.ts) summarize up to 64 recent dispatches per enabled CLI. Reading Codex models and account usage requires a second grant. Findings stay in a short-lived local cache. The main model receives a bounded summary on regular user turns. [Routing](../apps/web/src/worker-routing.ts) selects only permitted new CLI members. Existing members, fixed choices and previous dispatch IDs keep their assigned executor. An unspecified model or reasoning level leaves the corresponding CLI argument unset.

[Automatic assessment](../apps/web/src/automatic-review.ts) is a separate opt-in. A qualifying report can propose a verdict for its own delivery ID. Commit checks run with the same transaction as the completed summary, matching the original order, current grants, evidence, upstream runs and requirements. The process discards proposals after cancellation, account revocation or a stale report. An approved text or supported research result may release previously authorized work. Code changes remain subject to human review.

## Repository work and acceptance

Repository tasks run against a committed snapshot. Research members use a restricted read-only copy. Development members use a separate work copy. A valid follow-up reuses the member's original copy and snapshot. Workspace verification records a candidate patch and the results of any authorized checks, with independent acceptance checks and project tests identified separately.

A report links to the delivery that produced it. The workbench compares evidence against the current task version and attempt. Dependencies wait for acceptance of the required version. A dependency orders execution and carries an approval reference. Each member receives the files or excerpts specifically supplied to its own task. A recorded decision is traceable to the corresponding delivery. A person reviews the patch and decides whether to merge it.

For local verification, use the latest Node.js 24 patch release (minimum 24.2.0) and `npm run check`. Tests use temporary workbench directories and simulated clients. The [contribution guide](../CONTRIBUTING.md) has a smaller smoke test and reporting instructions.
