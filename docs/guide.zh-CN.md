# Threads 使用指南

[首页](../README.zh-CN.md) · [English](guide.md) · [架构](architecture.md) · [贡献指南](contributing.zh-CN.md) · [许可证](../LICENSE)

Threads 希望把 Claude Code Projects 的 Project Coordinator 体验带给不同的本地编程工具。告诉主会话你的目标，多位成员各自工作时，你仍能继续交流，也能进入成员会话查看依据。

首次使用可点「中文 / English」，也能从「设置 → 界面语言」或桌面菜单切换。界面会重新加载，选择只保存在本机浏览器或桌面客户端。切换前请先处理待发图片并结束听写。项目名、聊天正文、代码及模型设置保持原样，听写仍使用本机中文语音包。部分上游报错按原文显示。

**[桌面版](desktop.zh-CN.md)** · Windows x64 配合 WSL Ubuntu 时，从 [Actions](https://github.com/shaowenfu/threads/actions/workflows/desktop.yml) 下载 `ThreadsSetup.exe` 并核对 SHA-256 后安装。点击 Threads 图标即可启动 4317 工作台并打开桌面窗口。退出且没有任务在运行或排队时会自动安装已验证的正式更新。安装包尚未签名。Linux x64 压缩包内置 Node 24 和 SQLite。

升级前请[备份工作台数据库和粘贴图片](backup.zh-CN.md)，另行保留原数据目录、工作副本和项目文件。桌面端登录订阅时，在本机确认后由系统浏览器继续。

## 目录

- [本地启动](#本地工作台)、[自建 Coordinator](#自建-coordinator)、[需求澄清](#先说清楚再决定是否执行)
- [成员对话](#直接与成员对话)、[Codex Desktop](#连接已有的-codex-desktop-对话)、[Claude Code CLI](#由-coordinator-向-claude-code-cli-派发评审)、[Antigravity CLI](#由-coordinator-新建-antigravity-cli-会话)
- [任务工作副本](#派发-codex-成员或使用任务工作副本)、[Coordinator 记录与 CLI 命令](#coordinator-记录与-cli-命令)、[共享资料](#按任务共享上下文)、[主会话交接](#交接原主会话)
- [工作模式与问答](#创造模式工作模式与成员问答)、[独立复核](#并行代码交付与独立复核)、[常驻桌面成员](#邀请常驻桌面成员)
- [子会话进度](#查看子会话执行过程)、[Antigravity 原会话](#接入已有的-antigravity-会话)、[Claude Desktop 原会话](#接入已有的-claude-desktop-会话)、[项目检查](#检查项目)

## 本地工作台

使用 Node.js 24 最新补丁版（最低 24.2.0）和 npm，在仓库根目录启动。

```sh
npm ci --ignore-scripts
npm start
```

打开 [localhost:4317](http://localhost:4317) 或 [127.0.0.1:4317](http://127.0.0.1:4317)。网页、数据接口和实时更新由同一个进程提供，只监听本机 IPv4 回环地址。使用时保持进程运行，也可以用当前用户的服务管理器常驻运行。用 `PORT` 可以更换端口。

在左栏选择「新建项目」。可以建空白项目、浏览本机目录或从 GitHub 导入。空白项目在创建 Coordinator 时分配私有目录。中栏默认进入自建 Coordinator 的草稿框。通过「设置自建 Coordinator」连接模型。设置成功后草稿仍留在当前标签页，等待你点发送。也可以只记本地笔记。成员在右栏，**Ctrl+K** 可搜索本地记录。

导入 GitHub 仓库时，可粘贴 HTTPS 链接或输入 `owner/repo`。本机已登录 GitHub CLI 时也可在最近列出的 100 个仓库中筛选。克隆使用本机 Git 的非交互 HTTPS 权限，在所选父目录下创建新子目录，留空则使用工作台私有目录。已有目录不会被覆盖。

打开项目旁的「… → 删除项目」，输入完整项目名确认。工作台会拒绝删除仍有任务执行或排队的项目。删除会清除该项目在工作台中的会话、任务、计划和共享资料。源码、任务副本、磁盘上的附件、原软件会话和 GitHub 仓库均保留。

拖动两侧分隔线调整栏宽。双击分隔线或选中后按 Home 恢复默认。浏览器会记住比例，窗口缩小时自动调整，窄屏改用侧滑面板。

自建 Coordinator 按 **Enter** 发送或排队。原 Codex 直连按 **Enter** 优先向当前轮插话，其他进程持有该轮时会提示改为排队。工作模式和右栏按 **Enter** 排队。**Shift+Enter** 换行。排队消息可以撤回。

自建 Coordinator 和右栏 CLI 支持快速连续发送文字。输入框清空后可立刻写下一条，当前标签页依次提交。遇到连接中断、绑定变化或发送失败，未发的文字可以逐条取回。结果待核对时先查看原会话，刷新不会自动重发。

在同一标签页切换模型账号后，再切回原账号也会开启新的主对话。如果之前还有未发送或结果不明的文字，点击「核对原会话草稿」可只读查看。只列出能核实属于同一项目、同一 Coordinator 和同一模型账号的旧稿，按需手动复制。旧稿不会进入新对话。关闭标签页可能丢失本地草稿。

以下插话操作适用于 Codex 直接担任主会话时。「插话」或 **Ctrl+Enter**（Mac 用 ⌘+Enter）只发给当前轮。工作台创建的 Coordinator 直接复用启动该轮的连接。绑定已有 Desktop 对话时，只有当前连接的服务持有该轮，才能用 [turn/steer](https://developers.openai.com/codex/app-server/#steer-an-active-turn) 追加输入。若由其他进程单独运行，草稿留在网页，可在 Desktop 原窗口插话或点「排队」。投递结果不明时不会自动重发，请先在原会话核对。Claude 和 Antigravity 在空闲时接收排队消息。

自建 Coordinator 所选模型的目录确认支持图片输入时，可在主对话粘贴截图或图片。发送前可预览、移除，也可单独发送图片。每条最多 4 张不同的 PNG、JPEG、WebP 或 GIF，合计不超过 5 MiB。每张的最长边为 8192 像素，总像素不超过 16,777,216。

图片草稿保存在当前标签页的原项目、原会话和原模型下。发送失败时，可以点 **取回草稿** 恢复图文。回执不确定时，在同一配置下手动重发同一条图文会沿用原请求编号。刷新会清除未发送的图片。已发送的图片可在本机历史查看，只随当前轮及该轮工具续接发给所选模型，后续轮次只接收文本历史。带图这一轮拟出的派单会先显示待发送的正文供核对，图片本身不会自动发送给成员。

右栏已接入的桌面成员继续支持粘贴图片，收到本机文件路径后需要有权限读取。Codex 直连主会话和 CLI 成员会在尝试粘贴图片时提示当前输入不支持。

### 自建 Coordinator

[第五阶段设计与验收](phase5.zh-CN.md) 说明何时复用原成员、改需求后怎样重新核对，以及实机与模拟各自验证了什么。运行 `node scripts/phase5-comparison.mjs` 离线比较三种分工，运行 `node scripts/phase5-soak.mjs` 加速回放持续工作与恢复。

[第四阶段设计与验收](phase4.zh-CN.md) 记录了单、双成员对照、恢复检查和未验证项。运行 `node scripts/phase4-member-benchmark.mjs` 可在本地离线回放合成题。可选的 `--live` 会使用选定成员的真实账号和额度。两种方式都使用预设分工，不调用订阅主模型。

1. 为自建 Coordinator 连接 OpenRouter 或在本机登录 ChatGPT。选择可用模型，确认该账号可以接收的内容，就能开始聊天。需要成员帮忙时，从主对话上方的菜单打开「模型设置 → 添加或管理协作成员」。
2. 用自己的话说你想做什么。在同一对话里补充约束、调整目标或询问进展。Coordinator 整理任务、跟进成员、核对可用证据，再把结果汇总到主对话。也可以在右侧点开某位成员，在原会话里追问。
3. 当 Threads 需要你的授权时，在相关对话确认具体动作。桌面成员派单、共享附件、未授权的项目测试，以及你明确要求先暂停的工作，都需要确认。也可以设置为每项派单先确认。普通聊天回复不会登记授权。开发任务从已提交快照建立独立工作副本，由人决定是否应用或合并改动。

**账号能看到的内容。** 在「模型设置」选择可共享的项目背景和已存资料。你可以选择项目名、简短说明，或从本地预览中勾选 README、项目规则、架构说明、文件标记、Git 提交号和共享资料摘录。也可自行提供 Notion 摘录并标注出处。Threads 不会打开链接或浏览 Notion。常规对话前会在本机复核已选摘录，变更或缺失的内容需重新确认。清空背景会撤回依赖该背景、尚未投递的工作，后续也不再回放原助手答复。撤权可阻止后续查询，已发出的内容无法收回。

**成员能收到的内容。** CLI 可在授权内自动执行文本评审、只读调研和隔离开发。有背景说明或摘录时，按任务类型分别授权自动使用。旧项目沿用已选派单策略，切换策略不会放行旧建议。现有 CLI 成员标识、共享资料索引和桌面成员主动来信分别授权。每次把资料附给 CLI 成员都需确认。主模型必须同时获准读取任务详情和资料正文，才能查阅当前附件。共享资料有版本，更新后旧引用过期。项目背景不会自动附给成员。

**查证代码。** 可以请 Coordinator 核查一条业务规则，并说明边界情况。若要求先确认调研，就在对话里核对范围和提交号。新只读成员只接收已提交代码的筛选快照，其中排除未提交改动、隐藏文件、已识别的凭据路径和本地依赖。分享前请检查该提交。启动前 HEAD 变化会停止任务，向原成员追问会沿用原提交。只读调研不能执行项目测试或交付补丁。需要改代码或跑测试时，另行派发开发任务。新工作副本可申请回放 `node --test` 或 `npm test`，可在模型设置里预先授权其中一项。

**看懂结果。** 形如 `src/stock.js:12 | 该行的原文片段` 的引用命中只确认文字出处。结论和覆盖范围需要其他证据。Coordinator 分别记录成员回报、项目测试、独立核验及已有判定。缺少结果的部分保留为未验证。主对话可引用最近三份符合当前要求、已验收且引用匹配的调研摘要，并附提交号和摘录。普通回复无需签收。只有后续任务确实依赖某条回复时，点「使用这条回复继续」才能看到将启动的任务。如涉及文件，请先检查改动。文件和报告仍保留在原任务。更换上游交付后，原有依赖结果需重新核对。

**对话记录。** 每个项目的主模型一次处理一轮，成员可并行工作。用户输入和成员回报各自保持顺序。主对话最多保留 48 轮排队或运行中的请求。回报最多占 4 批，每批至多 6 条，多余回报在本机等待补入。用户消息隔开前后的回报批次。发给模型的近期上下文为最多八轮已完成用户对话和四次汇总保留空间，后续要求优先于首条请求摘录。「全部历史」保留早期记录。与成员直接聊天不会进入主模型输入。更换服务或账号会开启新上下文，并清空原有共享选择。已有 Desktop 绑定仍可使用。

**中断和恢复。** 若 Coordinator 中断前已保存操作，可请求只读核对原回执。没有保存操作时，可以确认是否重试。多个标签页不会重试同一轮两次。投递结果不明时，先到成员原会话核对。重新汇总可能使用模型额度，但不会重派原任务。模型下线或限流造成队列暂停时，可在模型设置里选同一账号的可用选项，确认后继续处理待办。暂停期间已启动的成员可继续工作。

模型较多时可按名称或 ID 搜索。工作台会排除 OpenRouter 目录中明确不支持文本输入或输出、Responses 或工具调用的条目。旧目录可能缺少能力字段。`~` 别名的实际模型可能变化，以每轮回执为准。目录列出模型不保证账号可调用。

账号令牌和 OpenRouter 密钥只在服务进程内存中使用。重启后需重新登录原账号，或重新输入同一 OpenRouter 密钥。仅保存订阅注册元数据、本地账号标识及工作记录。中断且结果不明的调用不会自动重放。退出前请先处理未结任务。

登录失败时请查看具体校验步骤。若提示时间异常，请同步设备时钟。工作台只在核验身份时，参考当次 OpenAI 授权响应的时间校正最多三分钟的本机时钟滞后。不会修改系统时间或延长已过期身份的有效期。

自建路径不需要 CC Switch 或常驻的 Codex 主会话。Codex 成员仍需本机 App Server。订阅使用 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) 的个人本地授权流程，目录和推理是不同步骤。服务资格、配额和实际费用取决于提供方，尚未确认 MITNC 发行适用性。不会读取 Desktop 登录或自动改用其他账号。

### 先说清楚，再决定是否执行

在自建 Coordinator 输入框选择 **复述确认** 或 **找术语**，也可以用以下指令开头。

- `/in-your-own-words` 让主模型复述目标、问题和任务范围，列出待确认事项。继续输入会补充这份讨论稿。勾选「替换全文」可重写。点「确认并继续」后，检查或修改最终要求，再点「确认并发送」才按项目权限进入普通执行流程。
- `/reframe` 列出 8 到 12 个相关概念，逐项解释含义和区别。多选后点「带入复述」，文字会放入可编辑的输入框，仍需主动发送。

讨论会调用所选主模型，内容仅包括讨论稿与明确补充。讨论轮禁用所有工具，不派任务，不改变之前已启动的工作。草稿上限为 32,000 个字符。「结束讨论」保留记录。早先排队的讨论稿被补充或替换后，只提交最新累计稿。已经发往模型的内容无法收回。若项目要求或模型设置已改变，请重新复述。切换账号或交接原主会话前，先结束当前讨论。

点击麦克风可尝试中文本地听写。浏览器须支持并确认本机 `zh-CN` 语音包可用，下载需单独点击。等待时仍可发送文字，准备完成后需再次点击麦克风。结束后确认的文字追加到草稿，校对后自行发送。取消、切换项目或变更绑定会丢弃本次听写。Threads 不收集音频，也不会自动改用远程识别。当前 [ChatGPT 登录方式](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) 不含语音转写。浏览器和系统的支持情况可能不同。

<a name="选成员和验收结果"></a>

### 成员与核验设置

下面几项只对当前项目生效。在 Coordinator 的「模型设置」里按需开启。

- **选择成员。** 允许按任务难度选择已授权的 CLI。主模型会看到可填的型号和本项目每种 CLI 最近最多 64 次派单的汇总。指定过的执行器和已有会话不会被换掉。未指定 Claude 的模型或推理等级时省略相应参数。使用网关仍须单独配置。
- **查询目录和额度。** 另行勾选后，主模型才能看到本机 Codex 的可见型号和账号用量。目录中的型号不保证能调用，缺少数据时显示未知。自动选择会避开已用尽且尚未重置的窗口。这两项授权都不含成员私聊。
- **自动核验。** 处理成员回报可能使用模型额度。汇总默认只读。要让 Coordinator 自动登记判定，先允许自动派发 CLI 任务并查阅完整要求和回报，再单独授权自动核验。仅适用于新派发、符合条件的文本评审和引用可核对的只读调研。工作台保留判定和依据。通过后，已经获得授权的依赖任务可以启动。改代码、引用矛盾、私聊、中断、要求已变或需另外确认的任务均不会自动通过。合并由人决定。
- **项目测试。** 已授权的固定命令仅在隔离副本中运行。先对照基线和候选结果。若两边都失败，先核查环境和原版本，再决定是否返工。

### 直接与成员对话

在右栏打开 CLI 成员即可在原会话中对话。成员忙时最多排队 12 条文字消息，开始前可以撤回。成员沿用自己的工作副本，每轮开始时读取最新的模型与推理等级。直聊可能修改这份副本。回复只进入成员时间线，既有任务证据和补丁保留，直聊不会自动提交新的补丁供验收。停止结果不明或执行中断时，要先核对再继续排队的消息。

中栏和右栏默认折叠成员间的往来。展开可核对来源、原文、状态和关联任务，也可跳转到另一栏。系统按回执编号匹配，用户发送相同文字仍会单独显示。对已直连的 Codex Desktop，桥接来信在原软件中仍是原生输入。向上滚动时暂停跟随新消息，点向下箭头回到最新消息。

### 连接已有的 Codex Desktop 对话

在 WSL 中，点击中间输入框下方的模式按钮，选择同一项目目录中的已有对话。保持原会话打开。按 Enter 会把消息交给该会话，使用它的模型和额度。切回「本地记录」即可只在网页中保存。用 **@** 指定的记录只保存在本地。

在 WSL 中，以运行工作台的同一用户保持 Desktop [App Server](https://developers.openai.com/codex/app-server/) 运行。Threads 连接 `CODEX_HOME`（默认 `~/.codex`）下的本机 Unix 接口。工作台创建的 Coordinator 和 Codex 成员也使用这个服务。连接已有的 Desktop 会话需要支持 [Codex 消息队列](https://developers.openai.com/codex/cli/reference/#codex-queue)和消息编号。消息还在排队时可以撤回。若一直排队，请在 Desktop 中打开原会话。

中栏也会显示你在 Desktop 发送的消息和 Codex 的最终回复。首次同步所选会话最近 10 轮，页面打开时每 3 秒检查一次更新，中断后最多补齐最近 100 轮。需要 Desktop 支持读取对话摘要。相同内容发两次会保留两条，从网页发送的消息只显示一次。

执行中，工作台自动展开 Desktop 的进度说明，把文件操作、命令、应用调用和子会话状态归纳成短句。结束后，点击最终回复上方的耗时即可回看。只要 Desktop 提供执行记录，从网页或 Desktop 发起的对话都支持此功能。工作台在本机保存进度说明和操作摘要，不保存内部推理、命令原文或工具的原始输出。执行时查看过的图片仍在项目目录、Codex 附件目录或当前用户的临时文件中时，可以点击预览。

绑定信息和同步的消息保存在本机。更换或解除绑定会清除从 Desktop 导入的消息，修改项目目录也会解除绑定。网页发出的消息、对应回复和本地记录仍保留在原项目。请在可信的本机环境使用。

你发的消息和本地记录默认按原文显示，保留换行和 Markdown 符号。超过三行的文字默认收起，复制时保留全文。图片附件仍可预览。助手回复和进度说明支持 Markdown 表格、列表、引用、链接、公式和代码高亮。可以复制代码、文稿或原始 Markdown。点击项目内的图片或支持的 Desktop 图片附件可放大预览。支持 5 MiB 以内的 PNG、JPEG、GIF 和 WebP。外部图片显示为链接，渲染所需的库全部由本机提供。

不同标签页会自动同步。项目、消息和任务状态默认保存在 `~/.threads-local/workbench/workbench.sqlite`，重启后仍保留。可通过 `THREADS_HOME` 指定其他私有目录的绝对路径。输入中的草稿只保留在当前浏览器标签页。

### 由 Coordinator 向 Claude Code CLI 派发评审

以下命令由已绑定的 Coordinator 运行，会话需提供 `CODEX_THREAD_ID`。在 Threads 仓库执行命令，或使用客户端的绝对路径。若自定义了 `THREADS_HOME`，客户端和工作台须用同一目录。本机通信信任同一操作系统用户的进程。在工作台服务所在环境安装并登录 [Claude Code](https://code.claude.com/docs/en/cli-reference)。`start` 默认选择 Claude。文字评审和限定文件的代码交付禁用工具，每轮最长五分钟。真实派单会使用所选服务商的额度。结果接口保留 10 万个 UTF-16 单元的节选上限。新产生的托管 CLI 回复在右栏显示完整正文和公开进度，长文分段加载。旧节选无法还原。

如果你已把 Claude Code 切到 MiniMax，可在成员页点模型，勾选「使用本机 Claude Code 用户设置」，选「沿用 CLI 配置」或具体型号，再保存。这个选项默认关闭，仅影响当前 CLI 成员。在 Linux 或 WSL 中，它让 Claude Code 在后续请求中加载服务用户的 `~/.claude/settings.json`。请先确认你信任该文件和服务商，续接会话时可能会发送之前的上下文。等待该成员的任务和待发消息处理完再切换网关。仅改模型和推理等级时可在执行中保存。工作台数据库只记开关，不存储该文件内容。符号链接、硬链接、可被其他用户写入的设置或自定义配置目录不支持此开关。

如果需要为整个工作台指定网关，在工作台服务中将 `THREADS_CLAUDE_SETTINGS` 设为可信 Claude 设置文件的绝对路径，确保服务能访问该 JSON 文件，然后重启服务。服务指定的设置优先，此时不显示成员开关。Threads 通过 `--settings` 和 `--restricted` 把路径交给 Claude Code。网关可能将界面上的模型别名映射到其他模型。请勿把密钥写进任务或仓库。

要给已有 **Claude Code CLI** 成员换模型，打开子会话，点输入框附近的模型名。选「沿用 CLI 配置」会省略模型参数，也可选择 MiniMax 或填写兼容的 Claude、MiniMax 模型 ID。推理等级可独立调整，下一轮沿用原会话。需要提前在工作台环境配置好网关和账号，选择模型本身不会切换账户。是否可用以服务实际返回为准，可在成员页核对上轮回执。[MiniMax 模型说明](https://platform.minimax.io/docs/guides/text-generation)中 M4 Highspeed 为按量计费。

```sh
printf '%s' 'Review the supplied acceptance criteria for ambiguities.' | node apps/client/src/team.ts start 'Review' sonnet medium
node apps/client/src/team.ts result MESSAGE_ID
node apps/client/src/team.ts archive THREAD_ID
node apps/client/src/team.ts restore THREAD_ID
printf '%s' 'Which item needs clarification?' | node apps/client/src/team.ts follow THREAD_ID
```

用返回的 `threadId` 和 `messageId` 替换命令中的编号。收据丢失时，复用命令报出的 `THREADS_REQUEST_ID` 和完全相同的参数，避免重复执行。结果和失败通知显示在工作台中栏，原 Coordinator 可用 `result` 查询，不会自动消耗另一轮模型调用。

右栏持续显示公开文字，结束时只折叠工具摘要。Agent 固定，用户可修改下一轮的模型和推理等级，实际可用选项取决于账号。归档保留原编号。恢复仅重新打开记录，下一次追问才按原编号继续。请保留原工作目录和 Claude 的本地会话文件。重启不重发执行结果不明的任务。核实后，Coordinator 可用 `node apps/client/src/team.ts resolve THREAD_ID MESSAGE_ID` 结束待核对的派单，不会将其标为成功。电脑重启后点击 Threads 图标即可。使用压缩包时需手动启动服务。本版不设置 Windows 登录自启。

### 由 Coordinator 新建 Antigravity CLI 会话

在工作台所在的 WSL 用户下安装 [Antigravity CLI](https://antigravity.google/docs/cli/headless/)，用 `agy login` 登录，`agy login --status` 核对。已绑定的桌面会话独立保留，不能据此判断 CLI 登录状态。

```sh
printf '%s' 'Review these two constraints.' | node apps/client/src/team.ts start 'Review' --agy
node apps/client/src/team.ts result MESSAGE_ID
printf '%s' 'What is the first constraint?' | node apps/client/src/team.ts follow THREAD_ID
```

`--agy` 后可选模型和推理等级，省略或使用 `default` 时沿用 CLI 默认值。右栏可改下一轮设置。首次执行时等待 CLI 报告原生会话编号，追问只按完整编号续接。归档、恢复和中断核对沿用上方命令。归档只关闭 Threads 中的记录。未确认编号时不能续聊，结果不明时须先核对，不自动重发。

文字评审和限定文件的代码交付通过标准输入派发。请使用可信的本机环境，现有本机扩展和钩子仍由各自的客户端管理。

### 派发 Codex 成员或使用任务工作副本

使用 Codex 工作模式时，在中栏直接说明目标。例如，请它实现一个小模块并用 `node --test` 验证边界。Coordinator 可以要求在独立环境重跑 Node 或 npm 测试、核对成员最近的交付，并让原成员继续工作。回报直接显示到中栏，不会为显示回报再启动一轮模型。检查未通过时，最多自动退回原成员一次。与源目录冲突时停止打包，保留两边改动。

Codex 工作模式需要本机 Codex App Server 支持动态工具和按名称指定权限。Claude Code 的隔离命令执行还需要 `socat`。收到回信并不代表补丁通过验收。

`start TITLE --codex` 通过运行中的 Desktop App Server 选择 Codex 成员。`--agy` 选择 Antigravity CLI，两者都省略时使用 Claude Code CLI。`start` 创建成员的原生会话并立即返回回执。用成员编号执行 `follow` 可继续原会话。用 `capabilities` 查看 App Server 提供的 Codex 模型、推理等级和可用的额度信息。

已授权的本机 Coordinator 也可用 `start 标题 --research` 派发只读调研。默认选 Claude Code，加 `--agy` 选 Antigravity。命令行在准备任务时固定提交，网页自建 Coordinator 按项目派单策略执行。Claude Code 和 Antigravity 使用 Linux 只读挂载、工具限制和结束时的副本复核。两者接收任务后才回报初始权限，回执不符时会中止并拒收结果。Codex 需要 App Server 明确确认读取范围、禁网与外部工具停用状态，通过专用的 `threads_research` 工具限量查询内存中的副本。此路径只用模拟服务验证过。版本不兼容时会在发送任务前停止。

在 `start` 加 `--workspace`，允许成员修改私有工作副本。副本以已提交的 Git `HEAD` 为基线，空目录和刚初始化的空 Git 仓库也可作为起点。项目已有文件但还没有提交时，先初始化 Git 并提交。副本排除未提交的文件、隐藏配置和已知凭据路径。基线不能含符号链接或 Git 子模块。请在原项目安装所需依赖，工作台会复制支持的本地依赖。每位成员有独立副本，追问沿用原副本。工作副本成员使用直接派单。`develop` 批次和 `--ask` 成员问答使用文字成员。

```sh
printf '%s' '实现导出并覆盖空行。' | node apps/client/src/team.ts start '导出' --codex --workspace --acceptance /absolute/path/accept-export.mjs --test npm
node apps/client/src/team.ts capabilities
node apps/client/src/team.ts evidence MESSAGE_ID
node apps/client/src/team.ts cancel MESSAGE_ID
```

`--acceptance` 固定一份由 Coordinator 提供的 JavaScript 文件，文件须在项目和任务目录之外。它可以相对导入项目模块。`--test node` 使用 Node 测试运行器，`--test npm` 使用复制的依赖运行 `npm test`。两项都需要 `--workspace`。同一份独立断言须在基线失败，候选须通过验收脚本和指定的项目测试。仅跑项目测试时会保留测试证据。工作副本需要本机执行工具和相应隔离条件。Claude 和 Antigravity 的工作副本另需 Linux 或 WSL2 的 Bubblewrap 和嵌套用户命名空间。独立重放需要 Linux x64 或 arm64、`prlimit`、Bubblewrap 和可用的命名空间。无法隔离重放时，补丁会标为待核对。

`evidence` 查询派单已有的用量、变动路径、验收结果和本机补丁位置。`cancel` 请求中断正在执行的派单，重试前先用 `result` 确认结果。在右栏打开「文件变更」，可查看检查状态和下载补丁。在目标工作目录执行 `git apply --check /path/to/threads.patch` 核对。补丁的应用和合并由你手动完成。

<a name="项目简报与验收"></a>

### Coordinator 记录与 CLI 命令

右栏列出成员及其状态。成员交付后通常空闲，任务另有验收状态。Coordinator 优先用 `follow` 继续同一工作，运行 `node apps/client/src/team.ts list` 可获得成员编号、状态和原因。待决定时可运行 `printf '%s' '请确认导入范围' | node apps/client/src/team.ts state THREAD_ID waiting_user`。另有 `waiting_peer`、`blocked` 和无需原因的 `idle`。派发新任务会清除手动标记。CLI 自动策略下，Coordinator 可说明原因并归档已验收的空闲成员。优先续接有用的会话，只对独立且无需复用的任务标记 `oneShot`。验收或重新设为空闲时，若无未结工作、待处理依赖或问题，可自动归档。恢复已归档的成员会重新打开原会话，不会自动发消息。

工作台本地数据库按项目保存消息和绑定。工作计划、任务及共享资料还区分 Coordinator。工作台新建的 Codex 主会话每轮收到最多 12 名当前成员的状态及 6 项近期任务摘要。绑定已有 Desktop 会话时可用 `brief`、`list` 按需查询。自建 Coordinator 接收有长度上限的任务与成员索引，可按需翻页。各成员使用自己的原生上下文，不会自动得到其他成员的完整对话。开发成员续接原工作副本，主目录后续改动不会自动同步。

每次派发都会记录负责人、要求版本、执行次数和原始回执。Coordinator 用这些记录追踪任务、核对回报。你可以在主对话里问进展依据，也可以在右侧看成员的原会话。

下面的命令供已绑定的 Coordinator 使用。`brief` 返回未结任务、各状态数量、最近验收结果和未完成的主动来信。`brief AFTER` 只返回指定序号后的变化、游标和当前模式。从 0 开始可查历史，若 `more` 为真，下一页使用 `next`。可用 `task` 核对完整要求和验收记录，用 `result` 查询原回信。

```sh
node apps/client/src/team.ts brief
node apps/client/src/team.ts task TASK_ID
printf '%s' 'Review the export including empty rows.' | node apps/client/src/team.ts revise TASK_ID 1
printf '%s' 'Check the second fixture.' | node apps/client/src/team.ts follow THREAD_ID TASK_ID 2
node apps/client/src/team.ts result MESSAGE_ID
printf '%s' 'Verified the second fixture on the requested revision.' | node apps/client/src/team.ts review TASK_ID 2 MESSAGE_ID accept
```

用户改变要求时，Coordinator 用 `revise` 登记完整的新要求。登记后旧结果立即标为过期，正在进行的工作不会中断，也不会自动重派。系统不自行猜测聊天内容是否修改了任务。Coordinator 核对原始证据后，用 `accept` 通过或用 `return` 退回，必须填写依据。过期结果不能通过验收，验收也不会触发合并、执行命令或下一轮模型调用。

修订、退回或确认失败后，明确执行 `follow THREAD_ID TASK_ID VERSION` 才会沿用原任务和原绑定重派。对方将收到当前要求和本次补充说明。需要对方知道的反馈请写进补充说明，本机验收记录不会自动转发。结果不明须先核对。省略任务编号和版本时，`follow` 在同一成员下另开任务。实际派发会消耗服务商额度。

### 按任务共享上下文

只有绑定当前项目的 Coordinator 能通过本机桥接发布和引用资料。选取必要的规则、接口、已确认的决定、验收条件和文件引用，写成一份 Markdown。工作台将其版本保存在本机数据库。可从标准输入读入已核对的文件内容，工作台不会扫描仓库、Notion、凭据或其他会话。

```sh
printf '%s' '导出接口保留零值，并按时间升序排列。' | node apps/client/src/team.ts publish export 0
node apps/client/src/team.ts context export 1
printf '%s' '检查排序规则。' | node apps/client/src/team.ts start '排序评审' --agy --context export 1
printf '%s' '设计边界用例。' | node apps/client/src/team.ts start '用例评审' --context export 1
```

- 首次发布填 `0`，更新时填当前版本。相同版本并发修改只能有一个成功。省略 `context` 后的版本号读取最新版。名称在当前项目及 Coordinator 内有效。从主对话上方的菜单打开「共享资料 → 管理资料」可查看和管理已存资料。
- `--context 名称 版本` 放在 `start` 或 `follow` 末尾，明确给本次派发附上一份资料。工作台仅发送指定版本的正文，不自动附加其他会话或未选资料。复用原生会话时，该会话仍保有自己的历史。资料不能扩大权限。请勿发布凭据或私人记录。
- 资料最多 12000 个 UTF-16 单元。任务和资料编码后合计最多 32000 个单元，超出则派发失败，需先精简。引用路径只作为文字，不能代替需要提供给只读成员的内容。
- 资料更新只影响引用旧版的任务。旧回信和验收依据保留，禁止按旧版验收。工作台不会打断、唤醒或重派。用 `follow THREAD_ID TASK_ID TASK_VERSION --context export 2` 指定同一份资料的最新版。任务版本和资料版本各自独立。用 `task TASK_ID` 查看各次引用。

### 交接原主会话

升级会保留项目当前的接收方式。已有 Codex Desktop 项目启用自建模式时，请核对账号，并单独确认把原主会话移到右栏。工作台会检查原项目、原编号及空闲状态。若有结果不明的旧消息，请在原会话核对。确认交接仅解除这次交接的限制，原记录仍显示未知。原会话保留上下文，交回项目管理权限，默认无派单授权。

遇到故障可选择「临时恢复原 Codex」。先处理排队的工作和待决定事项。原 Desktop 重新取得主会话权限和原项目记录，右栏原会话此时只读。工作台记录恢复位置，跳过成员期间的私聊。无法确认位置时停止回补。选择「回到自建 Coordinator」可继续原模型对话，原主会话需要重新授权才能接单。旧版托管 Codex 仅可恢复已记录的原生会话。纯自建项目切换工作方式时不会另启 Codex。

### 创造模式、工作模式与成员问答

工作方式按项目保存。创造模式优先即时交流。Coordinator 可把已经授权的独立工作分别交给成员，取回派发编号后继续交流。工作模式优先推进计划，关键步骤由 Coordinator 亲自负责。工作台在发送到 Desktop 时附加简短的模式说明，网页保留原文。直接在 Desktop 输入时，Coordinator 通过 `brief` 获取当前模式。自建 Coordinator 在下一轮采用新的工作方式，成员工作时也能切换。账号、对话、授权、队列和验收结果保持不变。

- `team.ts brief 0 OFFSET` 分页读取记录，其中未结任务、资料目录和待处理来信每类 12 条。按 `nextOffset` 翻页。`brief AFTER` 的事件游标独立使用 `next`。任务预览最多 160 个字符。复核时按编号读取原文。
- `node apps/client/src/team.ts plan 0` 从标准输入读取下例。以后用当前计划版本代替 0，提交完整新计划。`brief` 返回的 `plan.ready` 列出可以开始的步骤。每步明确负责人、依赖和是否关键。状态为 `pending`、`running`、`blocked`、`review`、`done`。受阻或完成必须提供 `evidence`。计划记录进度，任务证据仍需分别核对。重启后先用 `brief` 核实中断任务，避免重复派发。
- 在 CLI 的 `start` 或 `follow` 末尾加 `--ask THREAD_ID` 授权一次定向问答。只选择同一项目下已确认身份的另一位托管成员。提问方返回单一 JSON 对象 `{"question":"…"}` 后，平台等对方空闲，送出问题和已指定的共享资料，再将答复交回原会话继续原任务。任务版本或身份有变即停止转发。问答可在右栏回看，不能再触发新问答。仅对已允许双方看到的内容使用这项功能。每次模型调用可能计费。

```json
{"goal":"核对并发领取","steps":[{"id":"test","title":"独立复现","owner":"Antigravity","critical":false,"status":"pending"},{"id":"check","title":"复核结果","owner":"Coordinator","critical":true,"status":"pending","dependsOn":["test"]}]}
```

### 并行代码交付与独立复核

这条路径只处理小范围的纯 JavaScript 回归修复。Coordinator 先用 `team.ts list` 选择同一项目内两位已经确认身份的空闲 CLI 成员，分别给出实现和测试的文件范围。工作台只从指定的当前 Git 提交读取授权文件。成员返回完整文件内容，工作台在私有数据目录生成独立副本和候选副本，不改项目文件、暂存区或分支。

将下列结构通过标准输入传给 `node apps/client/src/team.ts develop "$(git rev-parse HEAD)"`，替换两个成员编号。需要共同约定时，在顶层加 `"context":{"name":"约定","version":1}` 指向已发布的版本。只用允许双方看到的资料。请求重试时复用同一个 `THREADS_REQUEST_ID`。

```json
{"members":[
  {"threadId":"CODE_ID","role":"code","paths":["tests/fixtures/coordination/claim.mjs"],"text":"修复并发领取，只允许第一位成功。"},
  {"threadId":"TEST_ID","role":"test","paths":["tests/fixtures/coordination/claim.test.mjs"],"text":"从 ./claim.mjs 导入 Claim，并发调用 take，断言第一位成功且 owner 保持不变。"}
]}
```

1. 派发返回 `batchId` 和每项任务编号。不同成员只能交付各自获准的文件。文件冲突、无效成员或资料过期会取消整批派发。用 `brief` 查看状态，右栏可看源码和当前交付。
2. 全部回信后执行 `node apps/client/src/team.ts verify BATCH_ID`。用相同的独立测试分别检查原提交和候选实现。只有旧版断言失败且候选通过，才允许 Coordinator 核对源码、测试和证据后逐项 `review`。校验返回本机候选目录与摘要。成员回复、需求、资料和基线的有效性会再次核对。不会自动合并或发布。
3. 原版也通过、缺少文件、未执行断言、运行异常或环境不支持均不能通过。需要返工时用 `review … return` 退回，必要时 `revise` 修订，然后在新批次的成员项带上原 `taskId` 和最新 `version`。重启后先用 `brief` 核对任务。中断的工作不会自动重放。
4. 限 2 至 8 位成员，现有纯 `.mjs` 实现和一位独立成员的一份 `*.test.mjs`。仅支持批内相对导入、`test(name, fn)`、`node:assert/strict` 常用相等及真假断言。运行环境需要 Linux x86-64、Node 24、`prlimit` 和支持 Landlock、seccomp 的 `setpriv`。不开放外部依赖、文件访问或联网。测试目录中故意保留有并发缺陷的示例，便于在固定提交上复现。

### 查看子会话执行过程

托管 CLI 成员的公开进度在每段完成后显示，最终正文保持展开，工具摘要在完成后收起。成员以 `【待回复】` 提问时，可以点「回复此问题」在原会话续接。Coordinator 收到任务状态，问题、回答和续接正文留在右栏。普通私聊也留在原会话，但不会解除挂起的提问。

托管成员提供模型和 token 用量时会显示相关数据，工作副本交付也会显示检查状态和补丁。对于绑定的桌面会话，执行时每秒检查本机记录。Claude 按项目钩子提供的提问编号匹配，Antigravity 按从 Threads 发出的消息编号匹配。每轮最多保存最近 100 条摘要，解除绑定时清除。不保存内部推理、工具参数、命令原文或工具输出。

### 邀请常驻桌面成员

在右栏「子会话」旁点击「邀请」，或展开**项目设置 → 邀请已有会话**。工作台自动查找 Codex Desktop、Claude Desktop 和 Antigravity，按实际工作目录分组。可按名称、编号或目录搜索。同名会话请核对完整编号，也可以粘贴完整 UUID 后点击「核验编号」，向客户端查询该会话。可见范围取决于客户端连接和发现能力。

可邀请当前目录下可用的会话，已加入的成员可以直接打开。其他 Threads 项目的会话可通过「打开所属项目」定位。当前项目保留的原 Codex 会话有单独的「恢复主持」操作。邀请立即生效，保留原软件的对话上下文，不导入历史或发送消息。

如果 Antigravity 仅提供原生项目编号，请先在原客户端核对目录，再点一次「确认目录」，把原生项目关联到当前 Threads 项目目录。每次邀请仍会核验原会话编号。已知目录不同或项目关联冲突时，无法邀请。[Antigravity 配置](#接入已有的-antigravity-会话)

从右栏直接对话。重启后，本地待发消息会等原会话恢复并空闲后再发送。必要时请重新打开原软件，Threads 不会另建替代会话。在项目设置解除绑定会撤回本地未发消息并保留对话记录。

邀请后如需派单，在自建 Coordinator 设置中逐个勾选常驻成员。主模型可见本地代号、Threads 编号、状态及派单回报。确认窗口在本机显示真实名称与编号尾号。用户或成员提供的文字仍可能提及身份。Threads 不将右栏私聊送给主模型。成员自身保留原上下文，回报可能引用先前的对话。即使开启文本任务自动执行，每次桌面派单和重试也要核对目标和完整正文后确认。系统另附来源和关联标识。任务沿用原客户端的权限，没有单独工作副本。调整模型、停止已经交给客户端的任务，请在原软件操作。

重启后，已确认的桌面派单会等主账号恢复后再投递。撤销成员授权会撤回尚未发出的派单，保留直接对话。修订要求也会撤回受影响的本地待发派单。投递结果不明时，先在原软件核对，再决定是否结束等待或重试。

### 一起讨论

将已有的 Codex Desktop 会话设为主会话，邀请同目录下的 Antigravity 会话。在中栏选**一起讨论**。如果有多个候选，请核对会话编号。Antigravity 的连接程序和 Stop 回调要与工作台版本一致。

1. 你说一句，Codex 先答。Antigravity 读到你的原话和 Codex 的公开答复后再答一次，随后等你。两人都使用原客户端的账号和额度。
2. 输入新问题或点**再讨论一轮**。Codex 会先读到 Antigravity 的上次意见。中途补充的文字留到下一轮。随时可以返回普通主对话或打开右侧私聊。
3. 可以跳过待回复者。点**停止本轮**会撤回尚未发出的步骤。原客户端可能还会完成已收到的工作，迟到的答复只记在原轮。点**发送排队补充**可继续，也可直接问新问题，原补充会保留为未发送。

这里只转发讨论中新发的公开文字和答复。两人仍保留原生记忆，回复可能提及过去的内容。平台不会自动转发普通对话、私聊、进度、附件或工具记录。同一轮混入私聊时暂停转发。断线后，待发消息等原会话恢复。Codex Desktop 已连接但主持会话尚未加载时，工作台会核对队列。只有待发项仅含本次讨论消息时，才会加载同一个会话，不重复发问。重启后仍能核对迟到的公开答复。投递结果不明时请核对原会话。若公开原文超出长度限制，工作台会暂停并提示。

**要让两人一起干活时**

- 完整讨论一轮后，单独发**按刚才方案做**。也可以在新任务的末尾另起一行写**讨论一轮后直接做**。快捷按钮只填入草稿，点发送才生效。提问、引用示例和讨论途中排队的补充都不能批准执行。
- Codex 提出两项独立分工。工作台先检查文件范围，分工不清或范围冲突就暂停。两人在原目录里并行工作，沿用原客户端的权限。文件范围是双方约定，无法限制客户端实际能访问的文件。文件列表为空代表只读。
- 如需帮手，在执行指令后加**，允许临时助手**，仅本次有效。两人各能申请一次纯文字核对，使用已连接的 Codex 账号，相同问题共用结果。助手只收到核对问题，原答复只回给提出问题的成员。成员可以在公开汇报中引用结论。客户端无法限制助手权限时，由原成员自行核对。
- 两人交付后，Antigravity 复核，Codex 汇总一次，再等你发言。停止讨论会撤回尚未发出的步骤。要中止已经送达的工作，请在原客户端操作。

### 接入已有的 Antigravity 会话

使用同一个 4317 工作台。从右栏「邀请」查找 Antigravity 会话，也可核验完整编号。若要绑定已有子会话，点击其输入框下方的模式按钮。绑定本身不会发消息。用右侧输入框发送时，工作台会唤起空闲的目标会话，使用它的账号和额度。对方忙碌或断开时，消息在工作台排队，等待原会话恢复空闲。点击模式按钮可解除绑定。

在可信的 WSL 环境中，让 Antigravity 用 Node.js 24 运行[客户端脚本](../apps/client/src/antigravity.ts)，填写脚本的绝对路径。每个项目的 Sidecar 参数为 `sidecar --project-id=<Antigravity 原生项目编号>`。已核对项目实际目录时，可追加 `--project-cwd=<项目绝对路径>`。Stop 钩子参数为 `hook antigravity-stop --project-id=<同一原生项目编号>`。两者使用同一个工作台私有目录。自定义目录时，分别追加 `--home=<绝对路径>`。Sidecar 使用宿主提供的连接和 `agentapi`。有待处理请求时，钩子从本机记录中查找对应的最终回复。无需安装全局通信 MCP。

使用新版客户端重新加载已运行的 Sidecar 后，即可使用新的会话目录。可发现哪些项目取决于 Antigravity 本机服务返回的范围。限定在单个项目的 Sidecar 可展示服务返回的其他项目供定位，投递到其他项目则使用它们自己的 Sidecar。若只有一个未登记项目编号的旧 Sidecar，显式关联项目后，仍可在原生服务核验会话及项目编号时投递。同一项目登记了多个连接时，投递暂停，直到只剩一个连接。

在绑定的 Codex 主会话中，运行 `node apps/client/src/antigravity.ts list` 查看已绑定的子会话标题和 Threads 编号。用 `node apps/client/src/antigravity.ts status <子会话编号>` 查看原会话状态。将消息从标准输入传给 `node apps/client/src/antigravity.ts ask <子会话编号>` 即可发送一次并等待回复。回信延迟时，用 `node apps/client/src/antigravity.ts result <消息编号>` 查询，避免重复发信。右侧会标出处理状态，等待时可以继续写草稿。投递超时不会自动重发，原绑定下最近一次请求仍能接收迟到的回信。普通回信不会自动触发新一轮 Codex 对话。此功能信任同一操作系统账号下的本机进程。不同版本的 Antigravity 接口可能有差异。

### 接入已有的 Claude Desktop 会话

在同一 WSL 环境打开项目的 Claude Code 会话，启用跨会话消息。从右栏「邀请」查找原 Desktop 会话，也可以从已有子会话的选择器中选择「Claude Desktop」。发现需要有效的 Desktop 登记、唯一存活的进程，以及归同一 WSL 用户所有的私有本机消息接口。绑定不会发送消息或导入旧对话。发送消息会使用所选会话的账号和额度。需要批准时，请在 Claude 中操作。

原进程退出时，请在 Claude Desktop 重新打开原会话。工作台会保留绑定，有排队消息时每 3 秒查找同一项目内的原会话编号。工作台不会自行启动 Claude。换绑或标记完成会撤回尚未投递的子会话消息。

要同步回复和之后在 Desktop 直接发起的对话，在项目的 Claude 本地设置里为 `SessionStart`、`UserPromptSubmit`、`Stop` 和 `SessionEnd` 配置钩子。四项均使用 Node.js 24 运行[客户端脚本](../apps/client/src/claude.ts)的绝对路径，后接参数 `hook`。`THREADS_HOME` 与工作台保持一致。只有已绑定会话的新消息会同步，回复按提问编号匹配。漏掉的事件不会从历史记录补录。

上面的 Coordinator 命令也适用于 Claude 子会话。在已绑定的 Claude 会话中，可以把正文通过标准输入交给 `node apps/client/src/claude.ts report`，主动联系主会话。此功能要求客户端提供 `CLAUDE_CODE_SESSION_ID`。普通回复只显示在子会话中。

### 从 Antigravity 子会话主动联系主会话

在原 Codex 会话中，可把任务从标准输入传给 `node apps/client/src/antigravity.ts send <子会话编号>`，发出后立即返回。在已绑定的 Antigravity 会话中，可独立发送消息并查询投递状态。

```sh
printf '%s' '审查完成。' | node apps/client/src/antigravity.ts report
node apps/client/src/antigravity.ts report-result <消息编号>
```

客户端使用宿主提供的 `ANTIGRAVITY_CONVERSATION_ID`，工作台只允许发给同项目已绑定的 Coordinator。回执只提供投递状态，不开放主会话内容。如果连接中断，没有拿到消息编号，可用原文和打印出的请求编号执行 `report <请求编号>`，避免重复投递。

同一 Coordinator 可同时接收多条主动来信，重启后仍保留。用户消息优先于尚在本地等待的来信，已提交到 Desktop 的消息不会被抢占。中栏可以撤回，投递前关闭子会话或更换任一绑定会取消待发消息。工作台等当前轮结束、原生队列为空后才提交。状态 `waiting` 表示仍在本地等待，`queued` 表示 Desktop 已接收，匹配到对应轮次后才会显示 `running` 或 `answered`。请保持 Desktop 打开，未加载的会话可能需要手动打开。此功能信任同一系统账号下的本地程序，无需全局 MCP。

## 代码放在哪里

| 目录 | 计划职责 |
| --- | --- |
| [apps/server](../apps/server) | 注册会话、维护在线状态、转发消息 |
| [apps/client](../apps/client) | 连接会话、收发消息、断线重连 |
| [apps/web](../apps/web) | 供用户查看和管理项目与会话 |
| [packages/protocol](../packages/protocol) | 定义会话编号、消息、回执和错误格式 |
| [packages/adapters](../packages/adapters) | 分别处理 Codex 和 Antigravity 的会话信息 |
| [packages/mcp](../packages/mcp) | 向 AI 会话提供通信工具 |
| [packages/coordinator](../packages/coordinator) | 分配任务、汇总结果 |
| [tests](../tests) | 检查模块结构和本地工作台 |

## 检查项目

使用 Node.js 24 和 npm，在仓库根目录运行以下命令。

```sh
npm ci
npm run check
```

检查包括 TypeScript 类型检查和本地测试，不启动模型或连接账号。

## 历史版本

[旧版 v0.2 使用说明](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/README.zh-CN.md) 中的运行方法仅适用于该历史版本。
