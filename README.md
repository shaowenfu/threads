# Threads

> **Rebuild in progress.** This branch has no runnable application. The guide below describes the [archived v0.2 implementation](https://github.com/shaowenfu/threads/tree/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97).

[简体中文](README.zh-CN.md) · [Architecture](docs/architecture.md) · [Contribute](CONTRIBUTING.md) · [MITNC-1.0](LICENSE)

**v0.2 · Development build.** Threads is an independent, local-first implementation of the **Coordinator + Threads** workflow from Claude Code Projects. Keep one conversation for coordination and a separate thread for each task. Choose an executor per thread.

Ask one worker to check an export format and another to design tests. While they run, you can keep talking to the coordinator, send a correction directly to either worker, or stop one task. The right column shows which threads need attention. A report links to the exact turn that produced it.

## Try v0.2 locally

Use [Node.js 24](https://nodejs.org/). The offline demo needs no package install or API key. The interface and agent prompts are in Chinese.

```sh
git clone https://github.com/shaowenfu/threads.git
cd threads
node server.mjs
```

Open [127.0.0.1:4317](http://127.0.0.1:4317) or [localhost:4317](http://localhost:4317). On Windows you can also run `Start.cmd`. Press Ctrl+C to stop the server.

### Three-column workspace

- **Projects and environments** on the left. Use ＋ to create a project. Switching projects leaves running tasks active. Select an environment to preview and confirm a Coordinator switch. Project settings control the default for new workers.
- **Coordinator** in the center. Follow a report to its source on the right while keeping the main conversation open.
- **Worker threads** on the right. Open a task to reply, ask a peer or stop it. Use the arrow beside the title to return to the list. Drafts stay in the current page until reload.

On smaller screens, open projects from the menu. On phones, use 子会话 to show workers and the top-left arrow to return to the Coordinator.

![Three-column workspace with synthetic demo data](docs/workspace.png)

### Try the demo

1. With the coordinator on **离线演示** (offline demo), type `并行：检查导出字段；设计回归测试`. The command always creates demo workers. The demo simulates replies locally without model inference.
2. From the main panel, use **定向** to address an existing thread by number. Use **定位原文** on a report to open that turn, or **直接跟进** to follow up there. **停止** also cancels that thread's queued requests. A busy target processes follow-ups in order.
3. In worker A, select **提问**, choose worker B and ask a question. In B use **回复原问题** to send a linked answer. A can continue once. Use **转发** to edit and forward a message without requesting an answer.
4. Write common rules under **记忆**. Under **引用**, set a task goal, acceptance criteria and selected project notes. Expand **本轮引用** on an input to check which note versions were used or skipped.

## Connect a real executor

| Executor | Configuration |
| --- | --- |
| Codex CLI | Install and authenticate a recent CLI. By default each turn starts a temporary, read-only `codex exec` with `--ignore-user-config`. CLI login is required, since server API keys are excluded from the child environment. Select Codex at project creation to use it for the coordinator and new workers. |
| Chat Completions | Before startup, set `CHAT_URL` to the full endpoint and `CHAT_MODEL` to its model ID. Set `CHAT_KEY` in the environment if required. Use HTTPS for remote endpoints. This adapter supports one text endpoint with no file tools. |

**记忆** controls the default for new workers. Manual creation can call a real service even with a demo coordinator. Check the recipient before sending. Delegation, forwarding and a linked answer can trigger paid requests.

**Switch without losing the thread.** Use **交接** to save your goal, decisions, progress, open questions and next step with up to 16 source message IDs. When the thread is idle, select another executor below the composer. Review the preview, optionally exclude earlier history, then confirm. Confirming a switch withdraws outstanding questions sent by this thread and starts no new task. If the first request on that confirmed switch fails, Threads restores the previous executor, cancels queued follow-ups and does not replay them. Inspect the thread before retrying. Handoffs carry text and references, with no native process or tool state.

## Real-time duplex messaging (WSL / Linux experiment)

Run `node realtime.mjs serve` from the project root. In two other terminals in the same directory, run `node realtime.mjs chat codex` and `node realtime.mjs chat antigravity`. Both ends can send while receiving. The local relay uses persistent Unix domain sockets and keeps messages in memory. Only use it with trusted processes under the same account.

The [duplex guide](docs/realtime.md) covers concurrent probes, delivery receipts and optional MCP stdio tools. Desktop clients need their own configuration. Delivery to a client does not wake its model. This relay is independent of the web UI and cannot trigger coding tasks.

## Develop in a Git worktree

Bind a trusted repository with a commit. Keep the Threads data directory outside that repository. Choose Codex for the Coordinator and new workers. Confirm **启用开发模式** on the left. This setting persists until disabled. Codex may run commands and modify files. Use only trusted code and tasks.

The Coordinator stays read-only. Direct user tasks and Coordinator assignments run in separate Codex worker checkouts under `THREADS_HOME/worktrees`, on branches named `threads/<project>/<thread>`. They start at committed HEAD and never import unstaged changes from the source checkout. Click the branch to see its directory and base. Peer questions and linked replies are read-only. Switching off development preserves files and branches. Git worktrees share repository metadata and do not isolate credentials or the OS.

### Review and commit a worker branch

1. Ask the Coordinator to create a worker for a fix and regression test. Continue the same task on that worker. Start a new thread for unrelated work. Existing branches do not sync to the source automatically.
2. Open the worker on the right and choose **查看改动** beside the branch. Inspect the patch before choosing **测试并复核**. **Tests run directly under the local server account with access to files and the network. Only run trusted code.** Node.js 24 runs root-level `test.mjs` and `*.test.mjs` files, with a separate focused run for changed tests.
3. On success a fresh read-only Codex call receives the task, patch and test evidence. Closing the dialog leaves verification running. Follow up in the worker to address requested changes, then verify again.
4. After approval, enter a message and confirm the commit. Git 2.36+ and a configured Git identity are required. The UI commits only to the worker branch without pushing or merging. Changes to the patch, staging, branch or task context require a fresh review.

The preview limit is 48 KiB. Partial staging, sensitive files, binary data, links and submodules may require manual handling in Git. Check for secrets yourself.

![Test evidence and independent review using a synthetic fixture](docs/review.png)

## Local data and limits

The server listens on IPv4 loopback without authentication. Keep it on a trusted machine and never expose it to the network. The default project keeps `~/.threads-local/project.json`. Additional projects use separate plaintext files under `projects/` in the same directory. Set `THREADS_HOME` to change the root and run only one server per directory. Projects have separate messages, rules, notes and queues. Set a trusted absolute Git root in **新建项目** or **绑定仓库**. Each project keeps its binding. Create another project to use a different checkout. Existing projects without a binding retain the legacy `THREADS_REPO` fallback. New projects without a binding use a temporary folder. Stop the server and back up the directory before upgrading. A restart marks unfinished work interrupted. Retry manually if needed.

Real services can receive project rules, selected notes, task content, shared messages and history. Read-only repository access still allows code to reach a model. Keep secrets out of prompts. A [live Codex CLI trial](https://github.com/shaowenfu/threads/issues/13) exercised delegation, a linked reply, cancellation and checkpoint recovery on WSL2. Other environments and models remain unverified. Long-result excerpts and a second native coding executor are outside v0.2.

## Contribute

[Tracker](https://github.com/shaowenfu/threads/issues/1) · [Claude Projects research](docs/claude-projects.md) · [Scope and acceptance scenarios](docs/v0.2.md)

Run `node --test test.mjs *.test.mjs` for the offline suite. [Contributions](CONTRIBUTING.md#starter-tasks) and [issue reports](https://github.com/shaowenfu/threads/issues/new/choose) are welcome in English or Chinese. Please use synthetic examples.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) is a **source-available** license with exclusions in Section 2. Those restrictions rule out OSI open-source classification. Section 2(c) addresses independent users' choice of tools. Read the [full terms](LICENSE) before contributing or redistributing.

[Upstream license text](https://github.com/the-shop/mitnc/blob/v1.1/versions/MITNC-1.0/LICENSE)
