# Threads

[English](README.md) · [使用指南](docs/guide.zh-CN.md) · [桌面预览版](docs/desktop.zh-CN.md) · [贡献指南](docs/contributing.zh-CN.md)

**一个本地工作台，协调多个编程 Agent。**

把目标交给中间的 Coordinator，让右侧的成员并行处理。你可以继续讨论需求，也可以直接打开某位成员的原会话追问细节，核对他们之间的消息，再逐份验收交付。

Threads 是独立项目，目标是复刻 Claude Code Projects 的 Project Coordinator 协作体验，接入本机的 Codex、Claude Code 和 Antigravity。

[![Threads 工作台中的 Coordinator 和成员会话](docs/media/threads-demo.gif)](docs/media/threads-demo.mp4)

**[创建 Issue 超时了，还能再点一次吗？](docs/blog/zh-CN.md)** 这个例子展示了两位成员怎么分工，以及用户中途补充的一句话怎样改变验收标准。

[39 秒自制录屏](docs/media/threads-demo.mp4)使用真实工作台，成员和模型回复为离线模拟。[如何重录](docs/media/README.md)

## 本地启动

已有工作台在运行时，请保留原目录和依赖，先[备份](docs/backup.zh-CN.md)。如需并排试用，请[另行解压并用独立目录启动](docs/desktop.zh-CN.md)。

在 Linux 或 WSL 的仓库目录使用 Node.js 24 最新补丁版（最低 24.2.0）和 npm。

```sh
npm ci --ignore-scripts
npm start
```

打开 [127.0.0.1:4317](http://127.0.0.1:4317)。工作期间保持服务运行，可用 `PORT` 更换本机端口。

也可以使用 **Threads 桌面预览版**。Linux x64 内置工作台，也能复用正在运行的兼容服务。Windows x64 客户端连接 WSL 中已运行的工作台。两端连接旧版服务前，先备份数据并升级服务。预览版压缩包尚未签名，启动前请核对对应的 SHA-256，并保留完整解压目录。[桌面安装与限制](docs/desktop.zh-CN.md) · [备份和恢复](docs/backup.zh-CN.md)

**界面语言**　首次使用可点「中文 / English」。之后在「设置 → 界面语言」或桌面菜单切换，选择保存在本机。项目名、消息、代码和模型回复保留原文。

## 试做第一个任务

1. 点「新建项目」，先建一个空项目。打开「设置自建 Coordinator」，连接 OpenRouter 或登录 ChatGPT，再选择账号可用的模型。
2. 只想聊天，可以不选成员，保存后直接开始对话。想派第一单，请先在运行服务的 Linux 或 WSL 环境下，用同一用户安装并登录一个执行器。勾选这个 Agent，选择「逐项确认」，核对授权内容并保存。
3. 发送一个有明确交付物的文字评审请求。可以试试「请提议一项成员任务，把检查日期、确认负责人、记录结果写成三项清单。开始前先让我确认。」
4. 等提议出现，打开「项目简报 → 派单详情」，核对后点「启动」。右栏可以查看成员进度和完整回复。成员提问时可点「回复此问题」，看过交付再验收。

## Desktop 与 CLI 适配

<a name="连接已有的-codex-desktop-对话"></a>

| 适配 | 能做什么 | 本机要求 |
| --- | --- | --- |
| Codex Desktop | 继续原项目会话作为 Coordinator，也可邀请为常驻成员 | 兼容的本机 Codex App Server 和原会话。[配置](docs/guide.zh-CN.md#连接已有的-codex-desktop-对话) |
| Claude Desktop | 与已绑定的原会话收发消息 | 原 Claude Code 会话、跨会话消息和项目 hooks。[配置](docs/guide.zh-CN.md#接入已有的-claude-desktop-会话) |
| Antigravity Desktop | 邀请或绑定已有会话 | 本机 Antigravity Sidecar 和项目 Stop hook。[配置](docs/guide.zh-CN.md#接入已有的-antigravity-会话) |
| Codex 托管成员 | 通过 App Server 派单并续接本机成员 | 提供相应能力的本机 Codex App Server。[配置](docs/guide.zh-CN.md#派发-codex-成员或使用任务工作副本) |
| Claude Code CLI | 派单并续接托管成员 | 已安装并登录 CLI。[配置](docs/guide.zh-CN.md#由-coordinator-向-claude-code-cli-派发评审) |
| Antigravity CLI | 派单并续接托管成员 | 已安装 CLI 并单独登录。[配置](docs/guide.zh-CN.md#由-coordinator-新建-antigravity-cli-会话) |

自建 Coordinator 使用单独连接的模型账号。Claude Code CLI 成员可为下一轮选择 `MiniMax-M4` 等预设，是否可用取决于已配置的账号或网关。请到对应服务核对权限、额度和模型可用性。[模型及网关配置](docs/guide.zh-CN.md#由-coordinator-向-claude-code-cli-派发评审)

## 数据与权限

<a name="项目简报与验收"></a>
<a name="按任务共享上下文"></a>

项目、任务记录和验收证据保存在本机 SQLite。工作台只监听本机回环地址，请在可信的本机环境中使用。消息和已授权的上下文可发送给你选择的模型或执行器。请勿在提示、附件或共享资料中放入凭据。

初次配置自建 Coordinator 时，可确认指定 CLI 在授权内自动派单，也可选择逐项确认。桌面成员派单、共享附件和未授权的项目测试需要单独确认。开发任务使用单独的工作副本。由你检查证据并决定是否应用或合并改动。[项目简报与验收](docs/guide.zh-CN.md#项目简报与验收) · [按任务共享上下文](docs/guide.zh-CN.md#按任务共享上下文)

当前接入使用兼容客户端的本机会话。[Codex 云端接入说明](docs/codex-cloud.zh-CN.md)

## 参与贡献

第一次参与，可以从录屏里挑一个操作，告诉我们哪一步让你犹豫。欢迎在 [Issue #20](https://github.com/shaowenfu/threads/issues/20) 分享合成示例、预期和实际结果，也欢迎为你熟悉的本机 Agent 补充适配或文档。

在仓库根目录执行 `npm run check` 可运行类型检查和本地测试。浏览器冒烟测试使用模拟模型和成员会话，覆盖真实工作台。[贡献指南](docs/contributing.zh-CN.md) · [架构](docs/architecture.md) · [离线浏览器测试](docs/ui-smoke.zh-CN.md) · [桌面 CI](.github/workflows/desktop.yml)

Threads 采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。
