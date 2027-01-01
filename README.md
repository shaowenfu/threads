# Threads

[简体中文](README.zh-CN.md) · [User guide](docs/guide.md) · [Desktop preview](docs/desktop.md) · [Contributing](CONTRIBUTING.md)

**One local workbench for your coding agents.**

Tell the Coordinator what you want to accomplish and keep talking while members work in parallel. Open a member on the right to ask a follow-up in its own conversation. The Coordinator organizes the work, checks the evidence it can access and brings the results back to the main chat.

Threads is an independent project recreating the Project Coordinator workflow of Claude Code Projects across local Codex, Claude Code and Antigravity environments.

[![Threads workbench showing the Coordinator and a member conversation](docs/media/threads-demo-en.gif)](docs/media/threads-demo-en.mp4)

**[Why does dark mode reset on reload?](docs/blog/README.md)** The walkthrough uses simulated replies. Two members investigate in parallel while you add a new requirement about syncing tabs. Switch one member’s model and follow up in the same chat.

In the [English walkthrough](docs/media/threads-demo-en.mp4), two members work in parallel while the user continues the main chat and follows up with a member. Model and member responses are simulated. [Scenario and recording instructions](docs/media/README.md)

## Run locally

Already running Threads? Keep the old directory and its dependencies intact. [Back up before upgrading](docs/backup.md). To try this version alongside the old one, [unpack it separately and use the isolated preview](docs/desktop.md).

Use npm and the latest Node.js 24 patch release (24.2.0 or later) on Linux or WSL.

```sh
npm ci --ignore-scripts
npm start
```

Open [127.0.0.1:4317](http://127.0.0.1:4317). Keep the service running while you work. Use `PORT` to choose another loopback port.

The **Threads Desktop** preview is optional. Linux x64 includes a local workbench and can reuse a compatible service. On Windows x64, the unsigned per-user `ThreadsSetup.exe` sets up the client and the workbench in WSL Ubuntu. The archive builds remain available for manual setup. Verify the SHA-256 checksum and back up existing data before switching. [Windows installer](docs/desktop.md#install-on-windows) · [Desktop setup](docs/desktop.md) · [Backup and recovery](docs/backup.md)

**Interface language** · Choose **中文 / English** on the welcome screen, in **设置 → 界面语言** (Settings → Interface language), or in the desktop menu. Threads remembers your choice on this device. Project names, messages, code and model replies stay in their original language.

<a name="try-a-first-task"></a>

## Start a conversation

1. Choose **New project** and start with an empty project or open a local checkout. Set up a Coordinator with OpenRouter or ChatGPT, choose an available model and confirm what the account may receive.
2. Tell the Coordinator what you want, in your own words. Try “I need a short checklist for checking the date, confirming the owner and recording the result.” Add details or change direction in the same chat.
3. If you want members to help, install and sign in to a supported executor as the Linux or WSL user running the service, then open the menu above the chat and choose **Model settings → Add or manage members**. Follow progress in the main chat or ask a member directly on the right. Confirm actions that require approval in the conversation where they appear.

## Desktop and CLI adapters

<a name="continue-a-codex-desktop-conversation"></a>

| Adapter | What you can do | Local setup |
| --- | --- | --- |
| Codex Desktop | Continue a project conversation as Coordinator, or invite it as a resident member | Compatible local Codex App Server and original session. [Setup](docs/guide.md#continue-a-codex-desktop-conversation) |
| Claude Desktop | Invite a registered Desktop session and exchange messages | Original Claude Code session, cross-session messaging and project hooks. [Setup](docs/guide.md#connect-an-existing-claude-desktop-conversation) |
| Antigravity Desktop | Invite or bind an existing conversation | Local Antigravity sidecar and project Stop hook. [Setup](docs/guide.md#connect-an-existing-antigravity-conversation) |
| Codex managed member | Dispatch and resume a local member through the App Server | Local Codex App Server with the required capabilities. [Setup](docs/guide.md#dispatch-a-codex-member-or-use-a-task-workspace) |
| Claude Code CLI | Dispatch and resume managed members | Installed and signed-in CLI. [Setup](docs/guide.md#delegate-a-review-to-claude-code-cli) |
| Antigravity CLI | Dispatch and resume managed members | Installed CLI and separate CLI sign-in. [Setup](docs/guide.md#start-an-antigravity-cli-member) |

Open **Invite** in the right pane to find existing sessions across Codex Desktop, Claude Desktop and Antigravity. Results are grouped by working directory. Verify the full ID when names match, and open the owning project for sessions in another directory. [Invite a resident desktop member](docs/guide.md#invite-a-resident-desktop-member)

With Codex Desktop as Coordinator and an invited Antigravity session, choose **Discuss together**. Codex answers first. Antigravity sees your question and that answer, responds once, then waits for you. Click **Discuss one more round** or send **Execute the agreed plan** to split the work, run both parts in parallel and review the results once. [How rounds and private chats work](docs/guide.md#discuss-together)

The built-in Coordinator uses its own model account. Managed Claude Code CLI members can select a MiniMax preset such as `MiniMax-M4` for the next turn when the configured account or gateway supports it. Account access, quotas and model availability are checked in the relevant service. [Model and gateway configuration](docs/guide.md#delegate-a-review-to-claude-code-cli)

## Data and permissions

The workbench stores projects, task records and evidence in local SQLite and listens on loopback. Use it only in a trusted local environment. Messages and authorized context can go to your selected model or executor. Keep secrets out of prompts, attachments and shared material.

Choose what to share in **Model settings**. CLI work can run automatically within the permissions you confirm, or require approval each time. Desktop assignments, shared attachments and unapproved project tests still require separate confirmation. The workbench keeps dispatch records and evidence. Development tasks use separate working copies, and a person decides whether to apply or merge changes. [Coordinator records and CLI commands](docs/guide.md#coordinator-records-and-cli-commands) · [Shared context](docs/guide.md#share-context-by-assignment)

This setup connects to local sessions with compatible clients. [Codex Cloud integration notes](docs/codex-cloud.zh-CN.md)

## Contribute

New here? Pick one interaction from the demo. Tell us what you expected and what happened in [issue #20](https://github.com/shaowenfu/threads/issues/20). Synthetic examples, clearer setup steps and improvements for the agent you use are all welcome.

Run `npm run check` for type checks and local tests. The browser smoke suite exercises the actual workbench with simulated providers and sessions. [Contributing](CONTRIBUTING.md) · [中文贡献指南](docs/contributing.zh-CN.md) · [Architecture](docs/architecture.md) · [Offline browser tests](docs/ui-smoke.zh-CN.md) · [Desktop CI](.github/workflows/desktop.yml)

Threads is distributed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
