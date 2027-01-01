# 离线浏览器冒烟测试

在 Linux 或 WSL 上使用 Node.js 24，从仓库根目录运行下面四条命令。

```sh
npm ci --ignore-scripts
npm ci --prefix scripts/ui-smoke --ignore-scripts
npm --prefix scripts/ui-smoke run install-browser
npm --prefix scripts/ui-smoke test
```

浏览器测试依赖锁定在 [scripts/ui-smoke](../scripts/ui-smoke/package.json)。首次安装 npm 依赖和下载测试浏览器需要网络。冒烟运行使用合成数据，只访问拦截的页面请求或临时工作台的本机连接。测试会创建并移除临时状态、项目目录和 IPC 接口，无需登录 Threads、Codex、Claude、Antigravity 或模型账户。

已有 Chromium 时，提供浏览器可执行文件的绝对路径即可跳过下载步骤。

```sh
THREADS_UI_CHROMIUM=/absolute/path/to/chromium npm --prefix scripts/ui-smoke test
```

已有 Playwright 或 Playwright Core 时，也可通过 `THREADS_UI_PLAYWRIGHT_MODULE` 指向它的模块入口文件（例如 `/absolute/path/to/playwright-core/index.mjs`），跳过冒烟目录的 npm 安装。建议使用锁定版本及其配套的 Chromium。Linux 系统缺少 Chromium 运行库时，可在可安装系统软件的测试机上改用 `npm --prefix scripts/ui-smoke run install-browser:ci`。

测试覆盖以下界面流程。

| 检查 | 覆盖 |
| --- | --- |
| [静态博文](../scripts/check-blog.mjs) | 断网阅读、两种语言互换、浅色和深色、宽窄屏及录屏资源 |
| [中英切换](../scripts/check-localization.mjs) | 切换语言、刷新、保留草稿与原文、保护项目删除和窄屏布局 |
| [成员模型](../scripts/check-cli-model-switch.mjs) | 同一成员下轮切换 MiniMax、排队时保护网关、逐份验收与恢复 |
| [CLI 权限](../scripts/check-cli-permissions-ui.mjs) | 限定授权、单独审批、聊天继续、停止、验收、归档和恢复 |
| [自动核验](../scripts/check-lead-automation.mjs) | 逐项目授权、按证据验收文本、保留待核对结果、继续依赖任务与撤回授权 |
| [成员模型与额度](../scripts/check-worker-resources.mjs) | 显示预设、可见型号、未知或已用额度、项目统计及撤销授权 |
| [聊天与模型](../scripts/check-handoff-ui.mjs) | 切换模型与会话角色时保留草稿和上下文 |
| [贴图](../scripts/check-lead-images.mjs) | 粘贴、预览、移除、发送和找回草稿 |
| [成员对话](../scripts/check-member-conversation.mjs) | 进入原会话、显示完整进度、回复任务提问和刷新续接 |
| [邀请成员](../scripts/check-resident-ui.mjs) | 在模拟桌面端按原会话编号邀请、恢复连接和查看回信 |
| [时间线](../scripts/check-timeline-ui.mjs) | 区分协作记录和可见回复、复制原文以及保留阅读位置 |

GitHub Actions 的 Linux runner 可在安装根项目依赖后，为 `scripts/ui-smoke` 执行独立的 `npm ci`，使用 `install-browser:ci` 准备配套浏览器和运行库，然后执行 `npm --prefix scripts/ui-smoke test`。运行器只执行上表的固定列表，并以非零退出码报告失败。
