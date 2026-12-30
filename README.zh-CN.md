# Threads

[English](README.md) · [协作架构](docs/architecture.md) · [参与贡献](CONTRIBUTING.md) · [许可证](LICENSE)

**v0.2 开发版。** Threads 是一个本地优先的单人工作台，独立实现 Claude Code Projects 的 **Coordinator + Threads** 协作模式。用一个主会话协调项目，把每项任务交给独立的子会话，每个会话都能选择自己的执行器。

例如，让 A 检查导出字段，B 设计回归测试。它们工作时，你可以继续和主会话讨论需求，也可以直接提醒 A 保留旧字段。侧栏显示进行中、等待答复、失败或已完成的任务。点回报就能定位到原来的那一轮。

## 本地运行

安装 [Node.js 24](https://nodejs.org/)，无需安装 npm 依赖。离线演示无需密钥。

```sh
git clone https://github.com/shaowenfu/threads.git
cd threads
node server.mjs
```

打开 [127.0.0.1:4317](http://127.0.0.1:4317) 或 [localhost:4317](http://localhost:4317)。Windows 也可以双击 `Start.cmd` 并保持窗口打开。按 Ctrl+C 停止服务。

### 三分钟试用

1. 主会话选「离线演示」，输入 `并行：检查导出字段；设计回归测试`。该示例始终创建演示子会话。演示只识别这一类并行命令并模拟回复，不调用模型。
2. 在主面板点「定向」，按编号给已有会话补充要求。目标繁忙时，消息依序排队。在回报下点「定位原文」查看具体轮次，或点「直接跟进」追问。「停止」会同时取消该会话的排队请求，其他会话继续工作。
3. 在 A 点「提问」，选 B 并发送问题。在 B 点「回复原问题」，答复会回到 A 并触发一次续办。如果只想分享一段文字，用「转发」并编辑要发送的内容。
4. 在「记忆」中写所有会话都要遵守的规则。在「引用」里填写本任务目标和验收条件，勾选要共享的笔记。展开输入消息的「本轮引用」，查看实际采用的版本和未载入的原因。

## 接入真实执行器

| 执行器 | 配置 |
| --- | --- |
| Codex CLI | 安装新版 CLI 并登录。每轮启动新的只读临时 `codex exec`，忽略用户 `config.toml`。如需检查代码，把 `THREADS_REPO` 设为可信仓库的绝对路径。 |
| Chat Completions | 启动前设置完整的 `CHAT_URL` 和模型名 `CHAT_MODEL`。如需认证，在进程环境中提供 `CHAT_KEY`。远程服务使用 HTTPS。当前支持一个文本端点，没有文件工具。 |

例如，使用本机已启动的兼容服务时，可在 PowerShell 中运行以下命令。

```powershell
$env:CHAT_URL = "http://127.0.0.1:11434/v1/chat/completions"
$env:CHAT_MODEL = "替换为已安装模型名"
$env:THREADS_HOME = "$HOME\.threads-work"
node server.mjs
```

在「记忆」里设置新子会话的默认执行器。即使主会话处于演示模式，手动新建仍可能使用真实服务。派发、转发和收到答复后的续办都可能产生费用，请先核对接收方。

### 换执行器继续任务

点「交接」记录目标、已确认的决策、当前进度、未解决的问题和下一步，最多可附 16 条来源消息的 ID。等会话空闲后，在输入框下方选择另一个执行器，预览将交接的上下文，可以排除切换前的历史。确认切换会撤回本会话尚未得到答复的提问，不会发起新任务。

确认切换后的首轮执行失败或中断时，系统回退至原执行器，取消后续排队请求，不自动重放。请核对记录后再手动重试。交接包含文本和引用，无法迁移供应商原生会话、进程或工具状态。

## 数据与限制

- 服务只监听 IPv4 回环地址，未设置登录验证。仅在可信电脑上运行，请勿暴露到外网。真实执行器可能收到共享规则、选中笔记、任务内容、共享消息和部分历史。只读模式也可能把代码发送给模型。请勿填入密钥或隐私信息。
- 数据默认以明文保存在 `~/.threads-local/project.json`。用 `THREADS_HOME` 为不同项目指定独立目录，每个目录只运行一个实例。升级前请停服备份。重启后未完成任务会标为中断，必要时手动重试。
- 已在 WSL2 上用 [Codex CLI 实测](https://github.com/shaowenfu/threads/issues/13)派发、定向答复、取消与检查点恢复。其他环境和模型仍待验证。 长结果选段引用和第二种原生编程执行器属于后续候选，未纳入 v0.2。

## 参与开发

[版本总览](https://github.com/shaowenfu/threads/issues/1) · [Claude Projects 研究与参考资料](docs/claude-projects.md) · [体验差距、优先级与验收步骤](docs/v0.2.md)

执行 `node --test test.mjs *.test.mjs` 运行离线测试。欢迎用中文或英文[反馈问题](https://github.com/shaowenfu/threads/issues/new/choose)或按[贡献指南](CONTRIBUTING.md)提交 PR。请使用合成示例。

## 许可证

本项目采用 [MITNC-1.0（MIT + NO CLAUDE）](LICENSE)。这是带有特定排除条款的源码可用许可，区别于标准 MIT，不符合 OSI 开源定义。第 2(c) 节说明独立用户选择工具的适用条件。请在参与或再分发前阅读[完整条文](LICENSE)。

[上游许可原文](https://github.com/the-shop/mitnc/blob/v1.1/versions/MITNC-1.0/LICENSE)
