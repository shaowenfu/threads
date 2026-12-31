# Threads 项目结构

[English overview](../README.md) · [中文说明](../README.zh-CN.md)

根目录的 [package.json](../package.json) 用 npm workspaces 管理三个应用和四个共享模块。每个目录都有自己的 `package.json` 和 `src/index.ts`。当前已提供本地工作台。

## 模块如何配合

- [本地工作台](../apps/web/src/index.ts) 用一个 Node.js 进程提供网页和接口。[浏览器](../apps/web/src/app.js) 提交操作后，[存储模块](../apps/web/src/workbench-store.ts) 在 SQLite 中记录变更，服务通知其他标签页重新读取数据。子会话是本地任务记录。当前没有接入模型执行。[工作台测试](../tests/workbench.test.mjs) 覆盖重启、重复请求、批量拆分、同源校验和多标签通知。

- 服务端、客户端和网页共同使用 [protocol](../packages/protocol/src/index.ts) 中约定的消息格式。
- 客户端还依赖 [adapters](../packages/adapters/src/index.ts) 和 [mcp](../packages/mcp/src/index.ts)。前者预留了 [Codex](../packages/adapters/src/codex.ts) 和 [Antigravity](../packages/adapters/src/antigravity.ts) 各自的接入文件，后者负责向 AI 提供工具。两个软件能否提供稳定的原生会话标识仍待核实。
- [coordinator](../packages/coordinator/src/index.ts) 只依赖通信格式。普通消息收发不需要先接入任务管理。

## 如何验证

安装依赖后运行 `npm run check`。[tsconfig.json](../tsconfig.json) 覆盖应用和共享模块的 TypeScript 源文件。[结构测试](../tests/workspaces.test.mjs) 检查各模块的名称、入口文件和本地依赖是否指向正确目录。

## 历史资料

[原架构](architecture.md)、[跨工具协作研究](coordinator-apps.md)和[早期通信实验](realtime.md)保留供参考。涉及旧实现的代码和命令可在 [v0.2 快照](https://github.com/shaowenfu/threads/tree/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97) 中查看。
