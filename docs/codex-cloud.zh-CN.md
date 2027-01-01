# Threads 接入 Codex Cloud 的可行性

截至 2027-01-01，可以通过官方 CLI 新建 Codex Cloud 会话，也可以按完整 UUID 向有权访问的已有 Cloud 会话发起新一轮。Threads 适合先支持手动绑定和逐单派发。自动发现全部网页会话、持续同步原软件中的操作，以及自动回收补丁，需要各自验证。本文核对了官方文档、0.175.0 发布记录和当前稳定版 0.180.0 的公开源码，未用真实账号联机。[0.175.0 发布记录](https://github.com/openai/codex/releases/tag/rust-v0.175.0#new-features) · [0.180.0 发布记录](https://github.com/openai/codex/releases/tag/rust-v0.180.0)

## 已确认的入口

| 场景 | 可用入口与范围 |
| --- | --- |
| 已有网页或桌面 Cloud 会话 | 在原软件中可重开同一任务，保留原有会话上下文和可恢复的工作区。若能从原客户端核对 Cloud 线程 UUID，且当前 CLI 登录具有访问权限，可用该 ID 续聊。官方对默认 VM 保存状态给出的恢复期限是上次开始一轮或恢复任务后最多七天。普通 ChatGPT 聊天、本地 Codex 线程和旧版集成任务分别核实，勿按链接或标题推定兼容。 [Cloud 任务文档](https://learn.chatgpt.com/docs/environments/cloud-environments#run-and-return-to-a-task) · [UUID 续接实现](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/remote.rs#L152-L174) |
| Threads 发起云端文字任务 | 官方 0.175.0 发布了 `codex exec --cloud` 和 JSONL 回报，已移除旧 `codex cloud`、`codex apply`。旧版 Cloud 仍用于 Code Review 及 GitHub、Linear 等集成。 [发布记录](https://github.com/openai/codex/releases/tag/rust-v0.175.0#chores) · [旧版 Cloud 文档](https://learn.chatgpt.com/docs/environments/cloud-environment) |
| 发现和列出会话 | 官方终端的 Agent Command Center 可以浏览已连接的 Cloud 会话。App Server 的 `thread/list` 读取所连接服务的线程，Threads 目前的本机桌面连接没有全账户云端发现能力。Cloud 客户端源码有分页读取和订阅，但没有由公开测试验证的第三方公网入口。公开问题也记录了 CLI 会话可按 UUID 打开、却没出现在某些列表的情况。 [官方终端发布说明](https://learn.chatgpt.com/docs/changelog?date=2026-12-04) · [App Server 列表](https://learn.chatgpt.com/docs/app-server#list-threads-with-pagination-filters) · [Cloud 客户端说明](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cloud-client/README.md) · [发现问题报告](https://github.com/openai/codex/issues/65731) |

以下是已核对的命令形态，参数以用户已授权的环境和会话为准。

```sh
codex exec --cloud --env "$THREADS_CLOUD_ENV_ID" --json "核对示例仓库的测试入口"
codex exec --cloud --json resume "$THREADS_CLOUD_THREAD_ID" "在同一会话说明核对结果"
codex resume --cloud "$THREADS_CLOUD_THREAD_ID"
```

使用官方 CLI 的 ChatGPT 登录及有权访问目标的工作区，仓库访问由所选云环境和已连接的仓库账号决定。新线程可指定已发布环境的 ID，省略时 CLI 可以通过当前目录对应的 GitHub.com `origin` 选择项目。云端工作区独立于 WSL，CLI 项目映射只提交仓库元数据，WSL 中未提交的改动不会随之上传。续聊沿用原线程环境和模型，不能用 `--env` 或 `--model` 覆盖。云端配置由服务决定，本地权限、工作树和配置档参数无法赋予云端对应权限。 [官方认证](https://learn.chatgpt.com/docs/auth?surface=cli) · [Cloud 环境](https://learn.chatgpt.com/docs/environments/cloud-environments) · [仓库映射](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-client/src/cloud_backend/cloud_project.rs) · [参数校验](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/utils/cli/src/cloud_options.rs)

## Threads 首版建议

1. 每个项目明确关联一个仓库和环境。已有会话先由用户从原客户端核对 UUID 并授权绑定，新会话在 JSONL 出现 `thread.started` 时登记 UUID。这个事件表示线程已打开，后续消息可能尚未提交。凭据留在官方 CLI，仅持久化必要的绑定和派发回执。 [启动与提交顺序](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/remote.rs#L280-L328)
2. 向同一云线程逐单发送。已有活动轮时脚本会拒绝继续，需要批准或输入时由原软件处理。以 `turn.started`、`turn.completed` 或 `turn.failed` 和已匹配的公开结果更新状态。断线或提交结果不明时标为待核对，保留线程编号和已收到的回执，在原客户端确认后再决定下一步。仅挑选本轮公开正文和必要摘要，不保存历史全量、内部推理或原始工具输出。 [运行状态处理](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/lib.rs#L1780-L1809) · [JSONL 事件](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/exec_events.rs)
3. 先验收只读或文字派单。JSONL 的文件变更只含路径、变动类型和状态。需要交付代码时在官方 Cloud 会话查看差异、测试和候选分支，或由用户授权创建 PR。Threads 可记录仓库、基线提交、候选提交及 PR 链接，在独立副本复验该版本。正式验收和合并继续由用户做决定。 [文件变更事件](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/exec_events.rs#L182-L209) · [官方 Cloud 交付流程](https://learn.chatgpt.com/docs/environments/cloud-environments#run-and-return-to-a-task)
