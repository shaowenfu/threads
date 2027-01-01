# 参与 Threads

[English](../CONTRIBUTING.md) · [工作台架构](architecture.md) · [桌面构建](desktop.zh-CN.md) · [MITNC-1.0 许可证](../LICENSE)

欢迎用中文或英文提交 Issue 和 PR。即使没有补丁，一段能复现决策丢失、重复派单或回复误投的小例子也可以帮助定位问题。提交前请阅读许可证第 2 节，确保你有权按许可条款提交材料。

## 报告问题

先查看[未关闭的 Issue](https://github.com/shaowenfu/threads/issues?q=is%3Aissue+is%3Aopen)，再填写[问题反馈模板](../.github/ISSUE_TEMPLATE/bug_report.md)。提供提交号或版本、系统和 Node.js 版本、涉及的执行器和模式、最短复现步骤、预期和实际结果。如果是路由问题，请说明谁发给谁，以及结果从何时开始有偏差，例如重启之后。

用合成消息和临时项目复现。发布日志或截图前请清除凭据、私人路径、私有仓库名称、会话编号、数据库和历史对话。潜在安全问题请按[安全报告说明](../SECURITY.md)处理。

## 本地复现与冒烟测试

在 Linux 或 WSL 上另行检出仓库，保留正在运行的服务和原检出目录。使用 Node.js 24 的最新修补版（最低 24.2.0）和 npm，在仓库根目录安装依赖并运行离线冒烟测试。

```sh
npm ci
node --test tests/workbench.test.mjs tests/coordinator.test.mjs
```

测试使用合成数据和本地模拟，覆盖工作台与协调流程。真实模型账号或桌面客户端的兼容性要单独验证。

用浏览器手动核对时，可在 Bash 等兼容 POSIX 的终端使用临时数据目录，并让系统分配端口。

```sh
fixture_dir="$(mktemp -d)" &&
  HOME="$fixture_dir" CODEX_HOME="$fixture_dir/codex" CLAUDE_CONFIG_DIR="$fixture_dir/claude" \
  THREADS_HOME="$fixture_dir" PORT=0 npm start
```

打开启动时打印的本机地址，新建示例项目，选择「本地记录」并保存一条笔记。刷新网页，再到终端按 Ctrl+C。只在同一终端重跑上面最后两行，打开新打印的地址，检查笔记是否仍在。另开浏览器标签页，只使用合成数据。需要模型回复或桌面事件时，运行相应的模拟测试，保持真实账号和会话断开。

## 提议功能或适配新执行器

新增适配、修改路由、存储或工作台布局前，先填写[功能或执行器提案](../.github/ISSUE_TEMPLATE/proposal.md)。说明你想完成的协作流程，以及其他贡献者可以验证的最小改动。

适配提案请给出原生接口和已核对的客户端版本。说明如何识别正确的项目和原会话，忙时或离线时能做什么，如何把回复与原请求对应起来。写清哪些消息或文件会传给对方，何时需要用户确认，以及遇到重启或状态不明怎样处理。附上游文档和脱敏或合成的事件示例。可参考[命令行事件解析测试](../tests/agy-cli.test.mjs)和[桌面成员模拟测试](../tests/resident-members.test.mjs)。

## 改进项目演示

请同步更新[中文博文](blog/zh-CN.md)与[英文博文](blog/README.md)。安装依赖后在项目根目录运行 `mkdir -p .threads-local`，然后运行 `node scripts/build-blog.mjs .threads-local/blog-preview`。输出目录必须是新目录。生成后可以离线打开 `zh-CN.html` 或 `index.html`。如需重录，请参考[合成演示说明](media/README.md)。桌面版自动构建会在 `threads-blog` 中附上两种语言的页面和本地视频。

## 提交和验收 PR

每个 PR 聚焦一项改动，再运行 `npm run check` 做 TypeScript 检查和完整测试。涉及路由、绑定或存储时，请说明改动前后的可见行为。列出定向测试命令、结果、跳过项和已知限制，分别标明模拟和真实联测。经授权在临时项目里做过真实联测时，请附客户端版本。

提交前过一遍 [PR 清单](../.github/PULL_REQUEST_TEMPLATE.md)，排除本机状态。启动方式、运行配置或支持能力变化时，同步更新两份 README 以及[英文](guide.md)和[中文](guide.zh-CN.md)使用指南。
