# Threads

[简体中文](README.zh-CN.md) · [Architecture](docs/architecture.md) · [Contribute](CONTRIBUTING.md) · [MITNC-1.0](LICENSE)

One project, one conversation for coordination, and a separate thread for each task. Threads is a local-first implementation of the **Coordinator + Threads** workflow from Claude Code Projects, designed to work across coding agents and model providers. It is an independent project.

Ask the coordinator to review a change and design tests in parallel. Keep talking in the main conversation while both workers run. Open either thread to steer it, forward a message between threads, or save a decision to project memory. The coordinator receives a short report with a link back to each result.

## Try v0.1 locally

Use [Node.js 24](https://nodejs.org/). No package install or API key is needed for the demo.

```sh
git clone https://github.com/shaowenfu/threads.git
cd threads
node server.mjs
```

Open [127.0.0.1:4317](http://127.0.0.1:4317). On Windows you can also run `Start.cmd`. The current interface and agent prompts are in Chinese.

1. With the coordinator on **离线演示** (offline demo), try the parallel sample or type `并行：A；B`. The sample always creates demo workers. Manually creating a worker uses the displayed default executor and may send data to a real service.
2. Send a follow-up in the main conversation while the two workers are busy. Each thread has its own queue.
3. Click **打开会话** to inspect a result. Use **转发** to send text to another conversation, or **记入项目** to edit and save shared memory.
4. Stop the server with Ctrl+C. Start it again to reopen the saved conversations.

## Choose an executor

| Executor | What it does in v0.1 |
| --- | --- |
| Offline demo | Simulates dispatch and replies locally. No inference. |
| Codex CLI | Starts a fresh, read-only `codex exec` for each turn. Requires a recent authenticated CLI. Set `THREADS_REPO` to the absolute path of a trusted checkout for code inspection. |
| Chat Completions | Connects to one compatible text endpoint. Set `CHAT_URL` to its full URL and `CHAT_MODEL` to the model ID before starting. Supply `CHAT_KEY` in the environment if required. No file tools. |

Choose the current executor below the composer. Set the default for **new** workers under **记忆**. You can switch an idle thread to another executor. The new executor receives selected text from the same local conversation. Native tool state and provider sessions do not transfer.

**Privacy and cost.** Run only on a trusted machine. The server listens on IPv4 loopback without authentication. It saves plaintext in `~/.threads-local/project.json`. Set `THREADS_HOME` to a separate directory per project and run only one process per directory. Do not expose this server to the network. A real executor can receive shared memory, thread titles, selected history and task content. Child titles may contain the start of a prompt. Automatic delegation can trigger multiple paid calls. Check the worker default before dispatching.

## Help build v0.2

[Coordination tracker](https://github.com/shaowenfu/threads/issues/1) · [Claude Projects research](docs/claude-projects.md) · [Gaps, priorities and acceptance tests](docs/v0.2.md)

The first priority is predictable message delivery and control over what each executor receives. The next step is for workers to exchange an answer, retain a shared decision and continue a task on a different executor. These are planned improvements. The current prototype is v0.1.

We welcome issues and pull requests in English or Chinese. [Pick a starter task](CONTRIBUTING.md#starter-tasks) or [report a reproducible problem](https://github.com/shaowenfu/threads/issues/new/choose). We especially want examples where a worker lost an important decision or received too much history.

Run `node --test test.mjs` to check the engine and mock API adapter. Tests use no paid services.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) is a **source-available** license with specific exclusions in Section 2. It is not standard MIT or OSI-approved open source. Section 2(c) addresses independent users' choice of tools. Read the full terms before contributing or redistributing.

[Upstream license text](https://github.com/the-shop/mitnc/blob/v1.1/versions/MITNC-1.0/LICENSE)
