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

Threads stores only the selected conversation ID and name, prompts from this workbench and their matched final replies. It does not mirror Desktop history. Project bindings are cleared if the project directory changes. Use the workbench on a trusted local machine.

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
