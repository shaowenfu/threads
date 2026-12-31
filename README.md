# Threads

[简体中文](README.zh-CN.md) · [Project structure](docs/structure.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)

Threads aims to let people and AI sessions communicate across coding tools. Each conversation needs its own identity, even when several run in the same app.

## Local workbench

Run these commands at the repository root with Node.js 24 and npm.

```sh
npm ci
npm start
```

Open [localhost:4317](http://localhost:4317) or [127.0.0.1:4317](http://127.0.0.1:4317). One process serves the page, local API and live updates. It listens only on IPv4 loopback. Keep it running while you work, or run the same command under your user service manager. Set `PORT` to change the port.

Threads opens its own repository first. Choose a project on the left, enter one task per line in the center and click **拆分任务** to create up to 12 conversations. Open one on the right, save a note, mark it complete or reopen it. Use **@** to direct a note to a specific conversation and **Ctrl+K** to search. Environment labels group projects. They do not connect to remote machines.

### Continue a Codex Desktop conversation

In WSL, click the mode button below the center input and select an existing Codex Desktop conversation for the project directory. Keep the original conversation open. Enter submits to that conversation using its model and quota. Switch back to **本地记录** to keep notes locally. Child threads and manual task splitting remain local.

Threads connects only to the existing Codex [App Server](https://developers.openai.com/codex/app-server/) Unix socket under `CODEX_HOME` (default `~/.codex`). It requires support for the [Codex queue](https://developers.openai.com/codex/cli/reference/#codex-queue) and matching user message IDs. Threads never starts another Codex process or resumes the conversation in a second process. A queued message can be withdrawn while waiting. If it stays queued, open the conversation in Desktop. Delivery to an unloaded conversation and automatic wake-up are not guaranteed.

The center column also shows messages sent from Desktop and final replies. The first sync reads the last 10 turns of the selected conversation. While the page is open, Threads checks for updates every three seconds. After a pause it can catch up on up to 100 turns. This requires Desktop support for turn summaries. Sending the same text twice preserves both messages, and a message sent from the web appears only once.

During a turn, the workbench expands the progress shown in Desktop. It groups file operations, commands, app calls and agent updates into short summaries. After the turn finishes, click the elapsed time above the reply to review the steps. This works for messages sent from either interface when Desktop provides the turn items. The workbench saves progress notes and summaries locally. It omits private reasoning, command text and raw tool output. An image viewed during a turn can be previewed while the local file remains available in the project, Codex attachments or the current user’s temporary files.

Threads stores the binding and synced messages locally. Changing or removing the binding clears the imported messages. Changing the project directory also removes the binding. Web submissions, their replies and local notes stay in the project. Use the workbench on a trusted local machine.

Your messages and local notes display as plain text, preserving line breaks and Markdown characters. Attached images remain available for preview. Assistant replies and progress updates render Markdown tables, lists, quotes, links, math and highlighted code. Copy code, a writing block or the original Markdown. Click a project image or supported Desktop attachment to enlarge it. Image previews support PNG, JPEG, GIF and WebP up to 5 MiB. External images appear as links. All rendering libraries are served locally.

Tabs update automatically. Saved records survive restarts in `~/.threads-local/workbench/workbench.sqlite`. Set `THREADS_HOME` to an absolute private directory to choose a different location. Drafts stay in the current browser tab.

## Where the code belongs

| Directory | Planned responsibility |
| --- | --- |
| [apps/server](apps/server) | Register sessions, track availability and route messages |
| [apps/client](apps/client) | Connect a session, receive messages and reconnect |
| [apps/web](apps/web) | Let people view and manage projects and conversations |
| [packages/protocol](packages/protocol) | Define identifiers, messages, receipts and errors |
| [packages/adapters](packages/adapters) | Handle Codex and Antigravity session details separately |
| [packages/mcp](packages/mcp) | Expose communication tools to AI sessions |
| [packages/coordinator](packages/coordinator) | Assign tasks and collect results |
| [tests](tests) | Verify workspaces and the local workbench |

## Check the project

Run from the repository root with Node.js 24 and npm.

```sh
npm ci
npm run check
```

The check runs TypeScript and local tests. It does not start a model or connect to an account.

## Previous version

The [archived v0.2 guide](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/README.md) applies to that revision only.
