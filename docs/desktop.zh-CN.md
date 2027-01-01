# Threads 桌面版

## 选择运行位置

| 环境 | 下载和启动 | 工作台在哪里运行 |
| --- | --- | --- |
| Linux / WSL Ubuntu x64，无图形环境 | 解压 `Threads-linux-x64.tar.gz`，运行 `./Threads-linux-x64/threads-workbench` | 终端独立运行工作台，浏览器或 Windows 客户端连接 |
| Linux x64，或已启用 WSLg 的 Ubuntu x64 | 解压 `Threads-linux-x64.tar.gz`，运行 `./Threads-linux-x64/Threads` | 优先连接当前本机工作台。端口确认空闲后，使用包内 Node.js 24 和 SQLite 启动服务 |
| Windows x64，项目在 WSL | 解压 `Threads-win32-x64.zip`，运行整个目录中的 `Threads.exe` | 仅连接已运行的工作台。项目文件、SQLite、CLI、桌面桥接和权限均由 WSL 侧管理 |

保留完整解压目录。请从可信来源取得压缩包，核对 SHA-256 后再启动。当前构建未签名，无安装程序和自动升级。Linux 图形版需要图形会话、Chromium 所需系统库和可用的进程沙箱。若系统策略阻止沙箱，请改用浏览器访问已运行的工作台。暂未提供 macOS、ARM 或原生 Windows 后端。

### Windows 连接 WSL

已有兼容的工作台时，保留原服务，直接转到第 2 步。首次使用请下载同一版本的 Linux 和 Windows 压缩包。Windows 客户端不会替你运行 WSL 命令或更改系统配置。

1. 把 Linux 压缩包放在 WSL Ubuntu 的主目录，在 Ubuntu 终端执行以下命令。保持终端打开。无需 WSLg、仓库源码、系统 Node.js 或 npm。

   ```sh
   cd ~
   tar -xzf Threads-linux-x64.tar.gz
   ./Threads-linux-x64/threads-workbench
   ```

   再次启动只需运行 `~/Threads-linux-x64/threads-workbench`。若终端提示端口或目录已占用，请核对现有服务。升级请先阅读下方的数据和退出说明，勿在运行期间解压覆盖原目录。

2. 从 Windows 核对 [本机工作台](http://127.0.0.1:4317) 可访问，再打开 Windows 客户端。首次连接失败时，检查 WSL 本机端口转发、服务版本和端口，然后选择「重试」。无需向局域网开放端口。
3. 标题栏「已连接」表示复用服务。关闭客户端不停止原服务。需要结束独立工作台时，先等任务结束并保存草稿，再回到启动它的终端按 Ctrl+C。若中途断开，恢复原服务后窗口会重新检查连接。重发前先核对原会话和待发记录。

桌面版默认使用 `127.0.0.1:4317`，仅接受 IPv4 本机地址。若服务通过 `PORT` 使用其他端口，启动桌面版前将 `THREADS_DESKTOP_PORT` 设为相同数字。切换配置前先完全退出应用。启动时检查 `GET /api/desktop` 返回的协议版本、应用标识和响应头。旧服务、重定向、超时或不兼容响应都会停止加载。这个检查用于识别兼容版本，无法认证同机进程身份。仅在可信的本机环境中运行。

## 数据和退出

Linux 标题栏「内置服务」表示桌面窗口启动了工作台。默认数据库为 `~/.threads-local/workbench/workbench.sqlite`，与同一用户的网页工作台共用。需要其他数据目录时，在启动 Linux 服务之前将 `THREADS_HOME` 设为当前用户私有、可写的绝对路径。目录应足够短以容纳本机桥接套接字。连接已有服务时，实际数据目录由该服务决定。

关闭托管服务的窗口会结束内置服务，也会影响连接该服务的其他客户端。先等任务结束，保留未发送的草稿，再关闭。需要长期后台运行时，请独立启动网页服务。持久记录保存在数据库中，页面草稿、授权令牌及临时连接不承诺跨重启保留。升级前退出所有使用同一数据目录的服务，备份整个目录。勿让多个服务同时写入同一份数据。

Linux 包包含 Node.js 24 和 SQLite，不捆绑 npm。经授权的工作副本 `npm test` 需要另行安装工作台能识别的受信系统 npm。缺少该运行时，请先配置系统开发工具。工作副本验证还需要 Linux 命名空间、Bubblewrap 和 prlimit。

桌面窗口不开放 Node 接口，拒绝外部导航、弹窗和设备权限。仅允许前台工作台写入已清理的剪贴板内容，不授予读取权限。桌面版不提供麦克风听写。外部工具和账号仍需自行安装、连接和授权。提交、合并、共享内容和成员派单沿用工作台现有权限。

### 使用 ChatGPT 登录

在前台桌面窗口点击「登录 ChatGPT」或重新登录，在系统提示中选择「继续登录」。系统浏览器会打开当前工作台的一次性登录入口。核对账号并完成授权后返回桌面版，设置窗口会自动更新。取消确认不会发起登录。桌面版和网页服务均需支持该入口，旧版本可在系统浏览器访问标题栏中的本机工作台地址后登录。

桌面窗口只能请求登录或重新授权已登记的账号，无法指定网址。主进程核对主页面、前台状态和服务协议，只交给浏览器当前本机地址下的 `/api/lead/login/<UUID>`。浏览器随后由本机服务引导至授权页面。请勿转发登录链接。若工作台离线、请求超时或系统浏览器未打开，先恢复原服务、检查默认浏览器和 WSL 本机转发，待本次登录结束后再试。

## 本地构建和测试

使用 Git 检出的仓库及官方 Node.js 24 x64 发行版，Linux 构建会复制当前 Node 二进制及其发行版 LICENSE。以下命令从仓库根目录运行。

```sh
npm ci --ignore-scripts
npm ci --prefix apps/desktop/build --ignore-scripts
npm test --prefix apps/desktop/build
npm run package --prefix apps/desktop/build
```

输出在 `apps/desktop/dist/`。Linux 上可追加 `npm run package --prefix apps/desktop/build -- win32` 构建 Windows 客户端。默认开发版本为 `0.6.0`，可用 `THREADS_DESKTOP_VERSION` 指定三段数字版本。构建时从官方发行库下载固定版本 Electron，并按 [构建脚本](../apps/desktop/build/package.mjs) 中的 SHA-256 校验。更新 Electron 时须同时核对两个平台的校验和。独立构建锁将 ASAR 的 glob 依赖固定在已修复的版本，升级打包工具时需重新检查。

- Linux 无图形环境运行 `node scripts/check-desktop-headless.mjs`，验证成品入口在没有系统开发工具时可用、重复启动保护、中断和重启恢复。可附加解压后的 `Threads-linux-x64` 目录路径来核对压缩包。
- Linux 图形会话中运行 `node scripts/check-desktop.mjs`，无显示设备时运行 `xvfb-run -a node scripts/check-desktop.mjs --check-clipboard`。该选项会覆盖测试显示的剪贴板，请仅在独立虚拟显示中使用。它使用独立临时目录、随机端口及私有调试管道，验证三栏界面、渲染隔离、数据库重启、外部服务复用与关闭。
- Windows 上运行 `node scripts/check-desktop-client.mjs`。它使用临时模拟服务验证打包窗口、权限隔离和退出，未覆盖真实 WSL 转发。Linux 图形会话也可运行此检查。
- 以上检查均不连接模型。实际账号、原生会话桥接及 WSL 转发需另行授权验证。

## GitHub Actions

[Desktop 工作流](../.github/workflows/desktop.yml) 在推送到 main、提交拉取请求或手动运行时构建两个平台，分别在 Linux 和 Windows 运行桌面检查。压缩包和对应的 `.sha256` 文件作为构建产物保留七天。Linux 使用 tar.gz 保留执行权限。

推送三段数字版本标签（如 `v0.6.0`）会在两个构建均通过、标签仍指向本次提交、文件校验一致时创建含两个压缩包和 `SHA256SUMS` 的 GitHub Release 草稿。只有该步骤所在的独立任务获得仓库内容写权限。请维护者限制版本标签创建权限，并在公开发布之前人工复核代码、[项目许可](../LICENSE)、第三方许可、签名和实机验证结果。工作流不会自动公开发布。
