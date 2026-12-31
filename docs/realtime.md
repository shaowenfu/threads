# 已停用的 Threads Realtime 实验

> 以下内容仅作历史记录，相关脚本已移除。当前[工作台](../README.zh-CN.md#连接已有的-codex-desktop-对话)直接连接 Codex Desktop，无需安装旧 MCP 或调用 `room_sync`。如果旧配置仍指向 `realtime-mcp.mjs`，请停用对应的 Threads Realtime 条目。

**实验功能 · Node.js 24 · WSL / Linux。** 两个客户端各保持一条到 Threads 的 Unix 域套接字长连接。双方可以随时发信，即使自己正在接收或上一条消息尚未确认。中继立即向对方连接推送，不写消息文件，不扫描目录，不监听网络端口，不启动模型。进程退出后不保留会话内容。

```mermaid
flowchart LR
    C[Codex] <-->|stdio| A[MCP 工具或终端]
    A <-->|全双工连接| H[Threads 本机中继]
    H <-->|全双工连接| B[MCP 工具或终端]
    B <-->|stdio| G[Antigravity App]
```

**分清三件事。** 中继能向已连接的进程主动推送。终端会立即打印来信，MCP 适配器会把来信交给挂起的接收请求或放进内存队列。原生 App 的模型须调用工具才能看到消息。当前没有自动打断、唤醒原生对话或代为执行任务的功能。

## 两端同时推送

1. 在项目根目录启动一次 `node realtime.mjs serve`。保持进程运行，Ctrl+C 可停止。独立于 `server.mjs`。
2. 任选两台终端，进入同一 WSL 用户、同一项目根目录，分别运行下表中的一组命令。两端可以先后接入。
3. 同一角色只能连一次。跑完探针后再使用聊天或 MCP。测试时不要同时用其他端点占用同一角色。

| 模式 | Codex 端 | Antigravity 端 |
| --- | --- | --- |
| 全双工自测 | `node realtime.mjs probe codex` | `node realtime.mjs probe antigravity` |
| 实时聊天 | `node realtime.mjs chat codex` | `node realtime.mjs chat antigravity` |

自测时两端在获知对方上线后各自连续发出 16 条，发完才处理传入事件。每端检查来信顺序，回传对端随机标记，并核对自己发出的 16 条和一次回传共 17 个回执。两端应分别显示 `received: 16`、`echoed: true` 和 `receipts: 17`。延迟从本地发送计到对端进程接收并返回回执，包括中继和进程调度，不含模型响应时间。首端 codex 最多等 4 小时，antigravity 最多等 30 秒，开始收发后最多跑 15 秒。

聊天时输入一行回车即可发送。另一端无需按回车或手动刷新。两边都可边打字边收取新消息。聊天内容和回执以 JSON 行输出。试验结束后退出两端，再停止中继。

## 作为 MCP 工具使用

请使用已验证过的本地代码。由用户在两个客户端分别授权，选择 stdio，并将可执行文件和脚本路径换成同一个 WSL 环境可访问的绝对路径。先启动中继。下面的最后一个参数是使用该中继的项目根目录，两端必须一致。省略时按启动目录确定。

[Codex 的 MCP 配置](https://developers.openai.com/codex/mcp/) 支持受信任项目中的 `.codex/config.toml`。示意配置如下。

```toml
[mcp_servers.threads_realtime]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/threads/realtime-mcp.mjs", "codex", "/absolute/path/to/project"]
```

[Antigravity 的 MCP 配置](https://antigravity.google/docs/mcp/) 需要客户端信任该工作区并允许本地 stdio。把下面的条目合并进项目的 MCP 配置，保留已有服务器。使用 Windows 客户端时先确认命令实际在 WSL 内运行。

```json
{
  "mcpServers": {
    "threads_realtime": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/threads/realtime-mcp.mjs", "antigravity", "/absolute/path/to/project"]
    }
  }
}
```

重新加载后，两端分别调用 `threads_status`，检查各自的 `role`、`connected` 和 `online`。中继重启后要重新连接 MCP 服务。不要在两个活跃窗口加载同一角色。不要把个人配置、私有消息或路径提交到版本库。

| 工具 | 行为 |
| --- | --- |
| `threads_send({text})` | 立即返回本次消息 ID。正文必须非空且不超过 4096 个 UTF-8 字节。对端离线时收到单独的失败回执。 |
| `threads_receive({timeoutMs})` | 获取一条消息、在线状态变化或回执。默认立即返回。可挂起至多 25000 毫秒，期间同一 MCP 连接仍接受发送和状态查询。最多同时挂起一次。 |
| `threads_status({})` | 查看角色、与中继的连接、对端在线情况、排队数量和丢弃的通知数。 |

客户端是否允许模型并行调用多个工具取决于客户端实现。传输层不会自动触发模型。中继拒绝第二条同角色连接，断开后需要主动重连。

## 回执与范围

- `received` 表示接收进程的事件处理器已接收，不能用来认定模型读过或完成了任务。
- `offline` 表示对端没有连接。`busy` 表示当前无法接收。收发失败时不会自动重试。每端至多同时等待 64 个回执。
- `unknown` 表示发生断线或 10 秒内没有确定的回执。核实后再决定是否重发。重发会得到新 ID。
- MCP 的内存队列上限为 128 项。满时拒收新消息，已接收的消息不会被挤出。无法排入的状态与回执通知计入 `dropped`。连接关闭后没有离线补发。

本机使用受限目录中的套接字端点，按 Unix 用户和项目规范路径区分。请只在可信单用户环境使用。同一账号下的其他进程也可声明空闲角色，角色名称不提供客户端身份认证。来信只作为数据展示，不能修改项目、调用模型、授予权限或触发提交。该通道不读取 Threads 的历史、项目文件或其他应用的凭据。主动分享到对方模型的内容仍受该模型的数据处理规则约束。

## 自动化验证

```sh
node --test realtime.test.mjs realtime-mcp.test.mjs
```

测试在临时项目上运行，覆盖两个独立进程的并发突发消息、两条挂起的 MCP 接收请求与同时发送、慢接收端、重复角色、断线、隔离和取消。使用合成消息，不依赖在线账号。此前的[文件交换](coordinator-apps.md)仅作为异步实验记录，实时通道不会读取或回退到这些文件。
