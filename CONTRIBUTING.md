# Contributing to Threads

English and Chinese are both welcome. A small, reproducible example of lost context is as useful as a patch. Please read the [license](LICENSE), including Section 2, before submitting work. Submit only material you have the right to contribute under those terms.

欢迎中文反馈和 PR。可以只提交一个可复现的例子，例如「保存了新的项目决策，但子会话仍按旧要求继续派单」。请先阅读[许可证](LICENSE)第 2 节，确保你有权按该许可提交内容。

## Starter tasks

[v0.2 tracker](https://github.com/shaowenfu/threads/issues/1) · [Research](docs/claude-projects.md) · [Acceptance scenarios](docs/v0.2.md)

[Browse open issues](https://github.com/shaowenfu/threads/issues?q=is%3Aissue+is%3Aopen) and leave a short note about the change you intend to make. The next experiments are [sharing selected excerpts with a source link](https://github.com/shaowenfu/threads/issues/11) and [testing a second native coding executor](https://github.com/shaowenfu/threads/issues/12). To start small, try a synthetic two-worker scenario and add a regression test for a failure you can reproduce.

可以先用模拟数据复现一次跨会话协作，再补一条失败场景的回归测试。参与后续候选功能前，请在对应 Issue 说明打算验证的场景。

## Working locally

1. Fork and clone the repository. Use Node.js 24. No dependencies to install.
2. Create a branch and run `node --test test.mjs *.test.mjs` before changing code.
3. Start `node server.mjs` with a fresh `THREADS_HOME` outside the checkout. Select demo for both coordinator and workers. Try the [parallel example](README.md#try-v02-locally).
4. Make one focused change. For new adapters, use a fake executable or a loopback HTTP server in tests. Keep live accounts and paid model calls out of the test suite.
5. Run the tests again. In the pull request describe what changed, how you checked it and what you could not test. Include a screenshot for visible changes using synthetic data.

For a new provider, storage migration or UI redesign, describe the user scenario in an issue first so contributors can agree on the smallest useful change.

## What to share

Use synthetic prompts. Remove personal paths, credentials, private repositories and conversation history from logs and screenshots. Keep security-sensitive reproductions out of public issues. If private vulnerability reporting is available, use the repository's Security tab.

The most useful reports include a short sequence of messages, which executor ran each turn, and which text or decision should have crossed the thread boundary.
