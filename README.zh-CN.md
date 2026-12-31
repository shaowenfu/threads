# Threads

[English](README.md) · [项目结构](docs/structure.md) · [贡献指南](CONTRIBUTING.md) · [许可证](LICENSE)

Threads 希望让人和不同编程工具里的 AI 会话互相通信。即使在同一个软件里，每个会话也需要自己的身份。

**重建进度**　已搭好 TypeScript 项目目录和检查工具。会话注册、消息收发、桌面软件接入和网页界面尚未实现，目前没有可启动的应用。

## 代码放在哪里

| 目录 | 计划职责 |
| --- | --- |
| [apps/server](apps/server) | 注册会话、维护在线状态、转发消息 |
| [apps/client](apps/client) | 连接会话、收发消息、断线重连 |
| [apps/web](apps/web) | 供用户查看和管理项目与会话 |
| [packages/protocol](packages/protocol) | 定义会话编号、消息、回执和错误格式 |
| [packages/adapters](packages/adapters) | 分别处理 Codex 和 Antigravity 的会话信息 |
| [packages/mcp](packages/mcp) | 向 AI 会话提供通信工具 |
| [packages/coordinator](packages/coordinator) | 分配任务、汇总结果 |
| [tests](tests) | 检查项目目录和模块之间的依赖 |

## 检查项目

使用 Node.js 24 和 npm，在仓库根目录运行以下命令。

```sh
npm ci
npm run check
```

检查包括 TypeScript 类型检查和七项模块结构测试，不启动模型或连接账号。

## 历史版本

[旧版 v0.2 使用说明](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/README.zh-CN.md) 中的运行方法仅适用于该历史版本。
