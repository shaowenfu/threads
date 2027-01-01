# Threads 桌面版

[English](desktop.md) · [从源码启动](../README.zh-CN.md)

工作台默认使用简体中文。桌面菜单「界面语言」同时切换工作台、菜单和本机登录提示，重启后仍使用上次的语言。

## 选择运行位置

| 环境 | 下载和启动 | 工作台在哪里运行 |
| --- | --- | --- |
| Linux / WSL Ubuntu x64，无图形环境 | 解压 `Threads-linux-x64.tar.gz`，运行 `./Threads-linux-x64/threads-workbench` | 终端独立运行工作台，浏览器或 Windows 客户端连接 |
| Linux x64，或已启用 WSLg 的 Ubuntu x64 | 解压 `Threads-linux-x64.tar.gz`，运行 `./Threads-linux-x64/Threads` | 优先连接当前本机工作台。端口确认空闲后，使用包内 Node.js 24 和 SQLite 启动服务 |
| Windows x64，项目在 WSL | 解压 `Threads-win32-x64.zip`，运行整个目录中的 `Threads.exe` | 仅连接已运行的工作台。项目文件、SQLite、CLI、桌面桥接和权限均由 WSL 侧管理 |

保留完整解压目录。请从可信来源取得压缩包，核对 SHA-256 后再启动。当前构建未签名，无安装程序和自动升级。Linux 图形版需要图形会话、Chromium 所需系统库和可用的进程沙箱。若系统策略阻止沙箱，请改用浏览器访问已运行的工作台。暂未提供 macOS、ARM 或原生 Windows 后端。

**已有工作台时，请先确认版本。** 使用兼容服务时直接连接。需要升级时，先看[数据和退出](#数据和退出)，再更新文件或启动新版本。

## 下载和校验

Windows 配合 WSL 使用时，下载同一次构建的 Linux 和 Windows 压缩包。仅在 Linux 上使用时，下载 Linux 包即可。

- **公开版本**。有正式发布时，从 [Releases](https://github.com/shaowenfu/threads/releases) 下载平台压缩包和 `SHA256SUMS`。
- **预览构建**。用[有仓库读取权限的账号](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)登录 GitHub。在 [Desktop 工作流](https://github.com/shaowenfu/threads/actions/workflows/desktop.yml) 中选择主分支可信提交的成功记录，在 **Artifacts** 下下载 `desktop-linux-x64` 或 `desktop-win32-x64`。先解压外层下载包，取出平台压缩包和对应的 `.sha256` 文件。

在 Linux 或 WSL 中，将校验文件与平台压缩包放在同一目录，按下载来源选择一条命令。

```sh
# 预览构建
sha256sum --check Threads-linux-x64.tar.gz.sha256

# 公开版本，仅检查当前目录已有的压缩包
sha256sum --check --ignore-missing SHA256SUMS
```

逐一确认需要使用的压缩包都显示 `OK`。在 Windows PowerShell 中运行以下命令，将 **Hash** 一栏与对应校验文件中 `Threads-win32-x64.zip` 的值核对。

```powershell
Get-FileHash -Algorithm SHA256 .\Threads-win32-x64.zip
```

发现不一致时请勿解压运行。校验值能核对文件是否与清单一致，压缩包和清单都应来自可信来源。

## 在运行旧版时单独试用

解压后，在 Linux 或 WSL 的解压目录外层运行以下命令。用浏览器打开它打印的临时网址。这个临时工作台有独立的数据目录和端口，不连接旧服务，也不继承账号配置。

```sh
p=$(mktemp -d) &&
  env -i HOME="$p" THREADS_HOME="$p" PATH=/usr/bin:/bin PORT=0 \
  ./Threads-linux-x64/threads-workbench
```

按 Ctrl+C 停止试用。目录位于临时空间，仅用于体验。仅改数据目录仍可能复用原服务或桌面窗口。如需同时运行两个图形窗口，还要指定独立的 `--user-data-dir` 和对应的 `THREADS_DESKTOP_PORT`。

## Windows 连接 WSL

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

关闭托管服务的窗口会结束内置服务，也会影响连接该服务的其他客户端。先等任务结束，保留未发送的草稿，再关闭。需要长期后台运行时，请独立启动网页服务。持久记录保存在数据库中，页面草稿、授权令牌及临时连接不承诺跨重启保留。

### 升级和回退

1. 核对未完成的任务，暂停相关项目，另存尚未交付的工作副本。恢复副本后，待发记录可能继续投递。
2. 停止所有使用该目录的工作台和连接工具，完整保留停机时的数据目录，单独保管项目文件。运行期间请勿覆盖安装目录或更新服务使用的源码和依赖。
3. 有 Linux 或 WSL 源码检出时，还可以使用[备份工具](backup.zh-CN.md)创建 SQLite 一致快照和引用的粘贴图片副本。项目文件、成员工作副本、原生会话历史和授权凭据需要另行保管。下例使用默认工作台目录和一个新备份目录，两处路径都必须为绝对路径，且输出目录的上级需已存在。

   ```sh
   node scripts/backup-workbench.mjs \
     --home "$HOME/.threads-local/workbench" \
     --out "$HOME/threads-before-upgrade"
   ```

   工具可在服务运行时创建快照，保留当时已提交的记录。仍请保留最终停机时的完整副本。

4. 同一数据目录只允许一个服务运行。新版打开数据库时可能立即升级，旧版可能不识别目录锁。**回退前请先还原升级前的副本。** 切勿用旧版重开已升级的数据库。恢复后先核对项目、消息、附件、路径、账号绑定和未处理的回执，再继续任务。

## 工具和权限

Linux 包包含 Node.js 24 和 SQLite，不捆绑 npm。经授权的工作副本 `npm test` 需要另行安装工作台能识别的受信系统 npm。缺少该运行时，请先配置系统开发工具。工作副本验证还需要 Linux 命名空间、Bubblewrap 和 prlimit。

桌面窗口不开放 Node 接口，拒绝外部导航、弹窗和设备权限。仅允许前台工作台写入已清理的剪贴板内容，不授予读取权限。桌面版不提供麦克风听写。外部工具和账号仍需自行安装、连接和授权。提交、合并、共享内容和成员派单沿用工作台现有权限。

### 使用 ChatGPT 登录

在前台桌面窗口点击「登录 ChatGPT」或重新登录，在系统提示中选择「继续登录」。系统浏览器会打开当前工作台的一次性登录入口。核对账号并完成授权后返回桌面版，设置窗口会自动更新。取消确认不会发起登录。桌面版和网页服务均需支持该入口。旧服务若已通过桌面连接检查，可以用系统浏览器访问标题栏中的本机工作台地址后登录。若服务没有 `/api/desktop`，客户端无法接入，请先备份并升级。

登录还要求 Windows 浏览器能访问 WSL 分配的临时本机端口。单独转发 4317 只能保证工作台页面可达。如果浏览器无法完成授权，改用与服务同一环境的浏览器或已配置的 OpenRouter。请勿公开端口或转发授权回调链接。

桌面窗口只能请求登录或重新授权已登记的账号，无法指定网址。主进程核对主页面、前台状态和服务协议，只交给浏览器当前本机地址下的 `/api/lead/login/<UUID>`。浏览器随后由本机服务引导至授权页面。请勿转发登录链接。若工作台离线、请求超时或系统浏览器未打开，先恢复原服务、检查默认浏览器和 WSL 本机转发，待本次登录结束后再试。

## 本地构建和测试

使用 Git 检出的仓库和最新修补版的官方 Node.js 24 x64 发行版。服务入口依赖 [`import.meta.main`](https://nodejs.org/download/release/latest-v24.x/docs/api/esm.html#importmetamain)，在 24 系列中最低为 24.2.0。Linux 构建会复制当前 Node 二进制及其发行版 LICENSE。以下命令从仓库根目录运行。

```sh
npm ci --ignore-scripts
npm ci --prefix apps/desktop/build --ignore-scripts
npm test --prefix apps/desktop/build
npm run package --prefix apps/desktop/build
```

输出在 `apps/desktop/dist/`。Linux 上可追加 `npm run package --prefix apps/desktop/build -- win32` 构建 Windows 客户端。默认开发版本为 `0.6.0`，可用 `THREADS_DESKTOP_VERSION` 指定三段数字版本，每段为 0 至 65535，不能带前导零。构建时从官方发行库下载固定版本 Electron，并按 [构建脚本](../apps/desktop/build/package.mjs) 中的 SHA-256 校验。更新 Electron 时须同时核对两个平台的校验和。升级打包工具时，请复核[构建配置](../apps/desktop/build/package.json)中 ASAR 对 glob 的依赖覆盖，并更新独立的构建锁文件。

- Linux 无图形环境运行 `node scripts/check-desktop-headless.mjs`，验证成品入口在没有系统开发工具时可用、重复启动保护、中断和重启恢复。可附加解压后的 `Threads-linux-x64` 目录路径来核对压缩包。
- 核对原生菜单和标题时，先准备 Xvfb、dbus、at-spi2-core 和 python3-dbus，在隔离测试环境运行 `xvfb-run -a dbus-run-session -- node scripts/check-desktop.mjs --check-native --check-clipboard`。此检查包含重启后的语言偏好。
- Linux 图形会话中运行 `node scripts/check-desktop.mjs`，无显示设备时运行 `xvfb-run -a node scripts/check-desktop.mjs --check-clipboard`。该选项会覆盖测试显示的剪贴板，请仅在独立虚拟显示中使用。它使用独立临时目录、随机端口及私有调试管道，验证三栏界面、渲染隔离、数据库重启、外部服务复用与关闭。
- Windows 上运行 `node scripts/check-desktop-client.mjs`。它使用临时模拟服务验证打包窗口、权限隔离和退出，未覆盖真实 WSL 转发。Linux 图形会话也可运行此检查。
- 以上检查均不连接模型。实际账号、原生会话桥接及 WSL 转发需另行授权验证。

## GitHub Actions

[Desktop 工作流](../.github/workflows/desktop.yml) 在推送到 main、提交拉取请求或手动运行时构建两个平台，分别在 Linux 和 Windows 运行桌面检查。压缩包和对应的 `.sha256` 文件作为构建产物保留七天。Linux 使用 tar.gz 保留执行权限。

推送三段数字版本标签（如 `v0.6.0`）会在项目验证和两个构建均通过、标签仍指向本次提交、文件校验一致时创建含两个压缩包和 `SHA256SUMS` 的 [GitHub Release 草稿](https://cli.github.com/manual/gh_release_create)。只有该步骤所在的独立任务获得仓库内容写权限。请维护者限制版本标签创建权限，并在公开发布之前人工复核代码、[项目许可](../LICENSE)、第三方许可、签名和实机验证结果。工作流不会自动公开发布。
