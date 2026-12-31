# Contributing to Threads

English and Chinese are both welcome. A small, reproducible example of lost context is as useful as a patch. Please read the [license](LICENSE), including Section 2, before submitting work. Submit only material you have the right to contribute under those terms.

欢迎中文反馈和 PR。可以只提交一个可复现的例子，例如「保存了新的项目决策，但子会话仍按旧要求继续派单」。请先阅读[许可证](LICENSE)第 2 节，确保你有权按该许可提交内容。

## Starter tasks

[Project structure](docs/structure.md) · [Open issues](https://github.com/shaowenfu/threads/issues?q=is%3Aissue+is%3Aopen)

The rebuild currently provides the workspace layout and structure checks. Check which version an issue refers to and describe the intended change before starting.

当前重建版只包含项目框架与结构检查。请先确认 Issue 针对的版本，再简述准备做的改动。

## Working locally

1. Fork and clone the repository. Use Node.js 24 and run `npm ci` at the repository root.
2. Create a branch and run `npm run check` before changing code.
3. Make one focused change. Keep live accounts and paid model calls out of the test suite.
4. Run `npm run check` again. In the pull request describe what changed, how you checked it and what you could not test.

For a new provider, storage migration or UI redesign, describe the user scenario in an issue first so contributors can agree on the smallest useful change.

## What to share

Use synthetic prompts. Remove personal paths, credentials, private repositories and conversation history from logs and screenshots. Keep security-sensitive reproductions out of public issues. If private vulnerability reporting is available, use the repository's Security tab.

The most useful reports include a short sequence of messages, which executor ran each turn, and which text or decision should have crossed the thread boundary.
