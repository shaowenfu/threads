# Threads

[简体中文](README.zh-CN.md) · [User guide](docs/guide.md) · [Desktop preview](docs/desktop.md) · [Contributing](CONTRIBUTING.md)

Threads recreates the Project Coordinator workflow of Claude Code Projects for local projects with different coding agents and models. Give the Coordinator a goal, keep talking while members work, and open their own conversations to follow progress, answer questions, or review a delivery.

[![Threads workbench showing the Coordinator and a member conversation](docs/media/threads-demo.gif)](docs/media/threads-demo.mp4)

This short [screen recording](docs/media/threads-demo.mp4) uses the real workbench with simulated members and model responses. See [how to reproduce it](docs/media/README.md).

## Run locally

Already running Threads? Keep the old directory and its dependencies intact. [Back up before upgrading](docs/backup.zh-CN.md). To try this version alongside the old one, [unpack it separately and use the isolated preview](docs/desktop.md).
Use npm and the latest Node.js 24 patch release (24.2.0 or later) on Linux or WSL.

```sh
npm ci --ignore-scripts
npm start
```

Open [127.0.0.1:4317](http://127.0.0.1:4317). Keep the service running while you work. Use `PORT` to choose another loopback port.

The **Threads Desktop** preview is optional. Linux x64 includes a local workbench and can also reuse a compatible running service. The Windows x64 client connects to an existing WSL workbench. Desktop clients require a compatible service. Upgrade older services before connecting, and back up your data first. Preview archives are unsigned. Verify the matching SHA-256 checksum and keep the extracted directory together. [Desktop setup and limits](docs/desktop.md) · [Backup and recovery](docs/backup.zh-CN.md)

**Interface language** · Choose **中文 / English** on the welcome screen, in **设置 → 界面语言** (Settings → Interface language), or in the desktop menu. Threads remembers your choice on this device. Project names, messages, code and model replies stay in their original language.

## Try a first task

1. Choose **New project** and start with an empty project. Open **Set up a dedicated Coordinator**, connect OpenRouter or sign in to ChatGPT, and select a model available to your account.
2. For chat only, save without selecting a member and start talking to the Coordinator. To try a dispatch, install and sign in to one executor as the Linux or WSL user running the service. Select that agent, choose **Confirm each task** for per-task approval, review the consent and save.
3. Ask for a text review with a clear deliverable. Try “Propose a member task to write a checklist for checking the date, confirming the owner, and recording the result. Ask me before starting.”
4. When the proposal arrives, open **Project brief → Dispatch details**, check the task and choose **Start**. Read the member's progress and full reply in the right pane. Use **Answer this question** if the member asks for a decision. Review the result before accepting it.

## Desktop and CLI adapters

<a name="continue-a-codex-desktop-conversation"></a>

| Adapter | What you can do | Local setup |
| --- | --- | --- |
| Codex Desktop | Continue a project conversation as Coordinator, or invite it as a resident member | Compatible local Codex App Server and original session. [Setup](docs/guide.md#continue-a-codex-desktop-conversation) |
| Claude Desktop | Exchange messages with a bound conversation | Original Claude Code session, cross-session messaging and project hooks. [Setup](docs/guide.md#connect-an-existing-claude-desktop-conversation) |
| Antigravity Desktop | Invite or bind an existing conversation | Local Antigravity sidecar and project Stop hook. [Setup](docs/guide.md#connect-an-existing-antigravity-conversation) |
| Codex managed member | Dispatch and resume a local member through the App Server | Local Codex App Server with the required capabilities. [Setup](docs/guide.md#dispatch-a-codex-member-or-use-a-task-workspace) |
| Claude Code CLI | Dispatch and resume managed members | Installed and signed-in CLI. [Setup](docs/guide.md#delegate-a-review-to-claude-code-cli) |
| Antigravity CLI | Dispatch and resume managed members | Installed CLI and separate CLI sign-in. [Setup](docs/guide.md#start-an-antigravity-cli-member) |

The built-in Coordinator uses its own model account. Managed Claude Code CLI members can select a MiniMax preset such as `MiniMax-M4` for the next turn when the configured account or gateway supports it. Account access, quotas and model availability are checked in the relevant service. [Model and gateway configuration](docs/guide.md#delegate-a-review-to-claude-code-cli)

## Data and permissions

The workbench stores projects, task records and evidence in local SQLite and listens on loopback. Use it only in a trusted local environment. Messages and authorized context can go to your selected model or executor. Keep secrets out of prompts, attachments and shared material.

New built-in Coordinator setups offer automatic CLI dispatch within the permissions you confirm. Choose per-task approval for closer control. Confirm Desktop assignments, shared attachments and unapproved project tests separately. Development tasks use separate working copies. Inspect the evidence and apply or merge changes yourself. [Task review](docs/guide.md#project-briefing-and-task-review) · [Shared context](docs/guide.md#share-context-by-assignment)

This setup connects to local sessions with compatible clients. [Codex Cloud integration notes](docs/codex-cloud.zh-CN.md)

## Contribute

Report a reproducible collaboration issue or propose an adapter using synthetic data. Run `npm run check` for type checks and local tests. The browser smoke suite exercises the actual workbench with simulated providers and sessions. [Contributing](CONTRIBUTING.md) · [中文贡献指南](docs/contributing.zh-CN.md) · [Architecture](docs/architecture.md) · [Offline browser tests](docs/ui-smoke.zh-CN.md) · [Desktop CI](.github/workflows/desktop.yml)

Threads is distributed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
