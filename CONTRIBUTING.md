# Contributing to Threads

English and Chinese are both welcome. A small, reproducible example of lost context is as useful as a patch. Please read the [license](LICENSE), including Section 2, before submitting work. Submit only material you have the right to contribute under those terms.

欢迎中文反馈和 PR。可以只提交一个可复现的例子，例如「保存了新的项目决策，但子会话仍按旧要求继续派单」。请先阅读[许可证](LICENSE)第 2 节，确保你有权按该许可提交内容。

## Starter tasks

These are proposals. Check [existing issues](https://github.com/shaowenfu/threads/issues) and the current code before starting. Each row can stand alone.

| Task | Start here | How to tell it works |
| --- | --- | --- |
| Test the context boundary · 上下文边界测试 | `engine.mjs`, `test.mjs` | Put a unique marker in a worker reply with a separate safe summary. Confirm the marker stays out of the coordinator and sibling contexts until explicitly forwarded. |
| Explain where a turn goes · 执行器提示 | `index.html` | With demo selected for the coordinator and a real executor selected for workers, show a clear warning before dispatch. Verify both-demo use stays quiet. |
| Add a memory conflict test · 过期结果测试 | `test.mjs` | Change memory while a delayed fake coordinator is running. Return a proposed child action and assert that no child starts. |
| Improve keyboard navigation · 键盘切换会话 | `index.html` | Switch between two threads using the keyboard. Preserve each draft and leave IME composition intact. |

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
