# How a turn runs · v0.2 development

This page preserves the architecture of the earlier v0.2 prototype. Its code links point to the historical snapshot. See the [current workbench architecture](architecture.md) for the running service, SQLite schema and member integrations.

[English overview](../README.md) · [中文使用说明](../README.zh-CN.md) · [Research](claude-projects.md) · [Acceptance scenarios](v0.2.md) · [Tracker](https://github.com/shaowenfu/threads/issues/1)

A project owns its conversations, notes and delivery receipts. The coordinator is thread 0. Each thread has its own queue and at most one active turn. A user can address a worker directly while the coordinator is busy.

```mermaid
flowchart TD
    U["User"] --> C["Coordinator"]
    U -->|Direct follow-up| A["Worker A"]
    C -->|Delegate| A
    C -->|Delegate| B["Worker B"]
    A -->|Question ID| B
    B -->|Linked answer| A
    A -->|Report and link| C
    B -->|Report and link| C
```

## Code map

| File | Responsibility |
| --- | --- |
| [index.html](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/index.html) | Shows status, draft text per thread, direct controls, links to turns and the handoff preview. |
| [server.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/server.mjs) | Serves the local UI and routes `/act` and `/state` by the tab’s explicit project ID. Omitting the ID selects the original project. |
| [projects.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/projects.mjs) | Opens one engine per project. Keeps the original `project.json`, generates IDs for new files under `projects/` and replaces each file through a temporary file. Unknown IDs fail. |
| [engine.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/engine.mjs) | Admits and queues requests, builds context, handles replies, checks versions and coordinates executor switches. |
| [notes.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/notes.mjs) | Stores project notes and resolves the exact versions selected for a task. |
| [handoff.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/handoff.mjs) | Validates checkpoint text, source IDs and versions before use. |
| [adapters.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/adapters.mjs) | Runs one turn through the demo, role-specific Codex CLI or a Chat Completions endpoint. |

## Delivery and replies

A request ID identifies one delivery. A message ID identifies a specific entry in a thread. Repeating a request ID with the same payload returns the existing receipt. Reusing that ID with different content fails. The engine saves accepted work before calling the adapter. A full queue (12 waiting requests) or invalid destination produces a rejection. A manual retry is a new request.

Direct follow-ups enter the target queue without a coordinator model call. The sidebar shows progress and outstanding questions. Reports link to their original turn. Selecting Stop cancels that thread's pending work and signals its active executor. Work interrupted by a server restart stays in the log for manual retry.

`run(engine, context, signal)` returns a required `reply` and optional routing fields. For example, worker A can ask B for a detail.

```json
{
  "reply": "I need to verify how the export handles zero.",
  "summary": "Checking the export format.",
  "actions": [{"type": "ask", "to": 2, "text": "Does the CSV preserve zero?"}]
}
```

When B receives the question, a separate `answer` field can release an answer to A. Without one, the UI offers a manual reply. Only the addressed thread can answer the open question. Stopping the asker or changing its executor withdraws its outstanding questions, including those still queued elsewhere. An accepted answer queues one continuation on A with the original question and linked answer. Further automatic routing stops there.

The coordinator can suggest up to three actions. Only it can create workers automatically. A worker can suggest one action, subject to the two-hop limit. Reports enter the main conversation without invoking its model. A regular worker report uses an explicit summary capped at 360 characters or a generic status if none was provided. Raw worker replies and exception details stay in the original thread by default.

## Context boundary

The engine builds the outgoing context **when a turn starts**. Lengths below are JavaScript string units, not model tokens.

| Scope | Included material |
| --- | --- |
| Project | Project name, shared rules and version, up to 40 recent thread IDs with generic labels and busy flags. Display titles stay local. |
| Task | Goal, acceptance criteria and up to 20 pinned note IDs and versions. Selected titles and bodies share a 6,000-character budget. The engine skips whole notes that are missing, deleted, changed or too large and records warnings on the input. |
| History | A worker's first eligible input, up to 3,000 characters, and up to 24 recent eligible messages. Recent history has a 4,000-character cap per message and 12,000 overall. Cancelled, failed, interrupted, pending and explicitly stale messages are excluded. |
| Current turn | Request, sender, routing permission and any linked question or answer. |
| Checkpoint | Reviewed text and source IDs from this thread, subject to version checks. |

The coordinator can delegate only note references loaded in its own turn. Saving unchanged rules leaves their version intact. A rule change advances the project version. A brief change or an edit to a referenced note advances the affected thread's brief version. A result that arrives after either version changed stays locally visible as stale and cannot dispatch new work.

These checks limit automatic context assembly. The local UI can read the entire project. Shared summaries, task briefs, forwarded text and answers can contain sensitive material. Changing a note cannot retract text already shared.

## Handoff and recovery

1. The user saves the goal, decisions, progress, open questions and next step. Each field holds up to 2,000 characters, with 6,000 total. Up to 16 source message IDs link to eligible completed messages in this thread. Source bodies are omitted from the handoff history. A stale or invalid checkpoint stays available locally for review.
2. An idle thread previews the context for a target executor. The user can edit the checkpoint or exclude pre-switch history. That history cutoff persists on later turns. The confirmation token binds the preview to its thread, executor and context. A changed preview requires confirmation again.
3. Confirming a switch preserves the logical thread and starts no model request. Only the first turn on the confirmed switch has rollback protection. If it fails, the prior executor and history cutoff are restored, and queued follow-ups are cancelled without replay. A successful first reply ends that protection.

A handoff carries reviewed text and references. Provider processes, caches and tool state stay outside the project. The v0.2 scope excludes [long-result excerpt references](https://github.com/shaowenfu/threads/issues/11) and [a second native coding executor](https://github.com/shaowenfu/threads/issues/12).

The [cross-app Coordinator study](coordinator-apps.md) explores how Codex and Antigravity App could exchange selected task updates. Its [offline probe](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/docs/coordinator-probe.mjs) exercises the existing engine with simulated roles.

The [Threads Realtime experiment](realtime.md) was retired. The [current workbench](guide.md#continue-a-codex-desktop-conversation) connects directly to Codex Desktop. It does not require the legacy MCP server.

Run `node --test test.mjs *.test.mjs` with Node.js 24. The tests use synthetic data, simulated adapters and local HTTP fixtures. They do not verify live model behavior.

## Codex execution roles

The caller passes the checkout and permissions separately from the prompt. Ordinary turns and the Coordinator use read-only CLI processes. An implementation turn requires a positive worker ID, an explicit checkout and a server-side write grant. It uses `workspace-write`, with ten minutes for edits and local tests. A separate review call stays read-only and returns only a verdict and explanation. A reply cannot turn on a permission or grant itself a commit. Cancellation signals the CLI process group on Unix or uses taskkill on Windows. Local commands, temporary files and account access still depend on the installed CLI and OS.

## Development and acceptance

[repository.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/repository.mjs) validates a local Git root. [worktrees.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/worktrees.mjs) creates a linked checkout at the source HEAD and validates its registration, owner record, branch and ancestry on reuse. A server-side project setting authorizes writes. The engine passes the source ID and routing depth separately from the prompt. Direct tasks and coordinator assignments can write. Relays from peers, questions and linked continuations stay read-only.

[verification.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/verification.mjs) receives explicit UI actions outside the model routing protocol. The user first previews a patch, then requests local tests and a separate read-only Codex review. Test files run directly under the server account. Only run trusted code. A worker under review declines new work while the Coordinator and other workers remain available. A restart interrupts pending verification. A changed task, rules, history cutoff or Git snapshot invalidates approval.

[changes.mjs](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/changes.mjs) uses a temporary index to preview new files without staging them in the working index. The approval token covers the checkout, branch, HEAD, status and patch. On confirmation the server checks the snapshot and repository hooks before updating only the worker ref conditional on its expected HEAD. No remote push or integration runs from the web UI.
