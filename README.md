# Threads

[简体中文](README.zh-CN.md) · [Project structure](docs/structure.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)

Threads aims to let people and AI sessions communicate across coding tools. Each conversation needs its own identity, even when several run in the same app.

**Rebuild status** — The repository contains the TypeScript project layout and checks. Registration, messaging, desktop integrations and the web interface are still planned. There is no application to launch yet.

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
| [tests](tests) | Verify the workspace layout and local dependencies |

## Check the project

Run from the repository root with Node.js 24 and npm.

```sh
npm ci
npm run check
```

The check runs TypeScript and seven workspace tests. It does not start a model or connect to an account.

## Previous version

The [archived v0.2 guide](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/README.md) applies to that revision only.
