# Threads

[English](README.md) · [使用指南](docs/guide.zh-CN.md) · [桌面预览版](docs/desktop.zh-CN.md) · [贡献指南](docs/contributing.zh-CN.md)

**一个本地工作台，协调多个编程 Agent。**

在中间的对话里告诉 Coordinator 你想做什么。成员并行工作时，你可以继续聊，也可以在右侧打开某位成员的原会话追问。Coordinator 组织工作、核对获准查看的证据，并在主对话汇总结果。

Threads 是独立项目，目标是复刻 Claude Code Projects 的 Project Coordinator 协作体验，接入本机的 Codex、Claude Code 和 Antigravity。

[![Threads 工作台中的 Coordinator 和成员会话](docs/media/threads-demo.gif)](docs/media/threads-demo.mp4)

**[为什么深色模式一刷新就重置？](docs/blog/zh-CN.md)** 录屏使用模拟回复。两位成员同时排查时，你可以补充「两个标签页也要同步」，再给其中一位换模型，接着追问。

[中文操作实录](docs/media/threads-demo.mp4)展示两位成员并行工作时，怎样继续主对话并直接追问成员。成员和模型回复为离线模拟。[示例和录制说明](docs/media/README.md)

## 本地启动

已有工作台在运行时，请保留原目录和依赖，先[备份](docs/backup.zh-CN.md)。如需并排试用，请[另行解压并用独立目录启动](docs/desktop.zh-CN.md)。

在 Linux 或 WSL 的仓库目录使用 Node.js 24 最新补丁版（最低 24.2.0）和 npm。

```sh
npm ci --ignore-scripts
npm start
```

打开 [127.0.0.1:4317](http://127.0.0.1:4317)。工作期间保持服务运行，可用 `PORT` 更换本机端口。

也可以使用 **Threads 桌面预览版**。Linux x64 内置工作台，也能复用兼容服务。Windows x64 的未签名安装程序 `ThreadsSetup.exe` 为当前用户配置客户端和 WSL Ubuntu 工作台。仍可下载压缩包手动安装。切换前请核对 SHA-256 并备份已有数据。[Windows 安装程序](docs/desktop.zh-CN.md#在-windows-安装) · [桌面安装说明](docs/desktop.zh-CN.md) · [备份和恢复](docs/backup.zh-CN.md)

**界面语言**　首次使用可点「中文 / English」。之后在「设置 → 界面语言」或桌面菜单切换，选择保存在本机。项目名、消息、代码和模型回复保留原文。

<a name="试做第一个任务"></a>

## 开始对话

1. 点「新建项目」，创建空项目或打开本机工作目录。为自建 Coordinator 连接 OpenRouter 或登录 ChatGPT，选择可用模型并确认可以发给该账号的内容。
2. 直接说你想做什么，例如「帮我整理一份简短清单，涵盖检查日期、确认负责人和记录结果。」可以在同一对话里随时补充或调整方向。
3. 需要成员帮忙时，用运行服务的 Linux 或 WSL 用户安装并登录受支持的执行器，再从主对话上方的菜单打开「模型设置 → 添加或管理协作成员」。可以在主对话跟进，也可以在右侧直接追问成员。需要你授权的具体动作就在相关对话确认。

## Desktop 与 CLI 适配

<a name="连接已有的-codex-desktop-对话"></a>

| 适配 | 能做什么 | 本机要求 |
| --- | --- | --- |
| Codex Desktop | 继续原项目会话作为 Coordinator，也可邀请为常驻成员 | 兼容的本机 Codex App Server 和原会话。[配置](docs/guide.zh-CN.md#连接已有的-codex-desktop-对话) |
| Claude Desktop | 邀请已登记的 Desktop 会话并收发消息 | 原 Claude Code 会话、跨会话消息和项目钩子。[配置](docs/guide.zh-CN.md#接入已有的-claude-desktop-会话) |
| Antigravity Desktop | 邀请或绑定已有会话 | 本机 Antigravity Sidecar 和项目 Stop hook。[配置](docs/guide.zh-CN.md#接入已有的-antigravity-会话) |
| Codex 托管成员 | 通过 App Server 派单并续接本机成员 | 提供相应能力的本机 Codex App Server。[配置](docs/guide.zh-CN.md#派发-codex-成员或使用任务工作副本) |
| Claude Code CLI | 派单并续接托管成员 | 已安装并登录 CLI。[配置](docs/guide.zh-CN.md#由-coordinator-向-claude-code-cli-派发评审) |
| Antigravity CLI | 派单并续接托管成员 | 已安装 CLI 并单独登录。[配置](docs/guide.zh-CN.md#由-coordinator-新建-antigravity-cli-会话) |

打开右栏「邀请」，可同时查找 Codex Desktop、Claude Desktop 和 Antigravity 的已有会话。结果按工作目录分组。同名会话请核对完整编号，其他目录下的会话可定位到所属项目。[邀请常驻桌面成员](docs/guide.zh-CN.md#邀请常驻桌面成员)

由 Codex Desktop 主持，邀请 Antigravity 后，在中栏选**一起讨论**。你说一句，Codex 先答，Antigravity 读完问题和答复后再答，然后等你接话。想继续就点**再讨论一轮**。发一句**按刚才方案做**，两人就会分工并行执行，最后一起复盘一次。[讨论和私聊的区别](docs/guide.zh-CN.md#一起讨论)

自建 Coordinator 使用单独连接的模型账号。Claude Code CLI 成员可为下一轮选择 `MiniMax-M4` 等预设，是否可用取决于已配置的账号或网关。请到对应服务核对权限、额度和模型可用性。[模型及网关配置](docs/guide.zh-CN.md#由-coordinator-向-claude-code-cli-派发评审)

## 数据与权限

<a name="项目简报与验收"></a>
<a name="按任务共享上下文"></a>

项目、任务记录和验收证据保存在本机 SQLite。工作台只监听本机回环地址，请在可信的本机环境中使用。消息和已授权的上下文可发送给你选择的模型或执行器。请勿在提示、附件或共享资料中放入凭据。

在「模型设置」选择可以共享的内容。CLI 可以在授权内自动工作，也可要求逐项确认。桌面成员派单、共享附件和未授权的项目测试仍需单独确认。工作台保留派单记录和证据。开发任务使用独立工作副本，由人决定是否应用或合并改动。[Coordinator 记录与 CLI 命令](docs/guide.zh-CN.md#coordinator-记录与-cli-命令) · [按任务共享上下文](docs/guide.zh-CN.md#按任务共享上下文)

当前接入使用兼容客户端的本机会话。[Codex 云端接入说明](docs/codex-cloud.zh-CN.md)

## 参与贡献

第一次参与，可以从录屏里挑一个操作，告诉我们哪一步让你犹豫。欢迎在 [Issue #20](https://github.com/shaowenfu/threads/issues/20) 分享合成示例、预期和实际结果，也欢迎为你熟悉的本机 Agent 补充适配或文档。

在仓库根目录执行 `npm run check` 可运行类型检查和本地测试。浏览器冒烟测试使用模拟模型和成员会话，覆盖真实工作台。[贡献指南](docs/contributing.zh-CN.md) · [架构](docs/architecture.md) · [离线浏览器测试](docs/ui-smoke.zh-CN.md) · [桌面 CI](.github/workflows/desktop.yml)

Threads 采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。
