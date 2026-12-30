# Contributing to Threads

English and Chinese are both welcome. A small, reproducible example of lost context is as useful as a patch. Please read the [license](LICENSE), including Section 2, before submitting work. Submit only material you have the right to contribute under those terms.

欢迎中文反馈和 PR。可以只提交一个可复现的例子，例如「保存了新的项目决策，但子会话仍按旧要求继续派单」。请先阅读[许可证](LICENSE)第 2 节，确保你有权按该许可提交内容。

## Starter tasks

[v0.2 tracker](https://github.com/shaowenfu/threads/issues/1) · [Research](docs/claude-projects.md) · [Acceptance scenarios](docs/v0.2.md)

Pick an open issue and leave a short note about the change you intend to make. These four tasks have no prerequisites. Search for [available starter issues](https://github.com/shaowenfu/threads/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) if one has already been completed.

| Task | Start here | What to check |
| --- | --- | --- |
| [#6 · Offline demo / 离线演示](https://github.com/shaowenfu/threads/issues/6) | `index.html`, `adapters.mjs` | Simulate real worker defaults. The offline sample must not call a real executor. |
| [#2 · Context boundary / 上下文边界](https://github.com/shaowenfu/threads/issues/2) | `engine.mjs`, `test.mjs` | Try a task with a private marker and no summary. Inspect the inputs of the coordinator and another worker. |
| [#5 · Memory conflicts / 记忆冲突](https://github.com/shaowenfu/threads/issues/5) | `engine.mjs`, `index.html` | Separate harmless settings changes from real memory updates while a task is running. |
| [#3 · Delivery receipts / 投递回执](https://github.com/shaowenfu/threads/issues/3) | `engine.mjs`, `server.mjs` | Propose an ID and receipt example first. Check duplicates, restarts and a full queue. |

## Working locally

1. Fork and clone the repository. Use Node.js 24. No dependencies to install.
2. Create a branch and run `node --test test.mjs` before changing code.
3. Start `node server.mjs` with a fresh `THREADS_HOME` outside the checkout. Select demo for both coordinator and workers. Try the [parallel example](README.md#try-v01-locally).
4. Make one focused change. For new adapters, use a fake executable or a loopback HTTP server in tests. Keep live accounts and paid model calls out of the test suite.
5. Run the tests again. In the pull request describe what changed, how you checked it and what you could not test. Include a screenshot for visible changes using synthetic data.

For a new provider, storage migration or UI redesign, describe the user scenario in an issue first so contributors can agree on the smallest useful change.

## What to share

Use synthetic prompts. Remove personal paths, credentials, private repositories and conversation history from logs and screenshots. Keep security-sensitive reproductions out of public issues. If private vulnerability reporting is available, use the repository's Security tab.

The most useful reports include a short sequence of messages, which executor ran each turn, and which text or decision should have crossed the thread boundary.
