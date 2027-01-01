# Threads walkthrough · Threads 操作实录

| Language · 语言 | Video · 视频 | Animation · 动图 | Still · 截图 |
| --- | --- | --- | --- |
| English | [Play](threads-demo-en.mp4) | [GIF](threads-demo-en.gif) | [Cover](threads-demo-en-cover.png) |
| 简体中文 | [播放](threads-demo.mp4) | [动图](threads-demo.gif) | [封面](threads-demo-cover.png) |

Why does dark mode reset after a reload? One member investigates the cause while another suggests checks. The user adds a request to sync two tabs, switches an existing member to the MiniMax-M4 preset and asks a follow-up. The Coordinator brings the proposed fix and checks back to the main chat.

Both recordings use the real workbench in a temporary project with scripted replies. No model service was called and no live app was tested for the proposed fix. The videos are silent and may shorten waits. Each GIF starts with a still from its recording.

为什么刷新页面后深色模式会重置？两位成员分头排查原因、设计测试。用户中途补充了两个标签页同步的要求，再把一位成员切到 MiniMax-M4 预设，在原会话追问。Coordinator 回到主对话汇总修复建议和检查步骤。

两份录屏均使用真实工作台和临时项目。回复由脚本提供，未调用模型服务，也未对真实应用验证修复建议。视频无声，等待时间可能缩短。动图以本次录制的画面作为封面。

## Reproduce locally · 本地重录

Use Linux or WSL, Node.js 24, npm, FFmpeg with libx264 and ffprobe, and fonts with Chinese glyphs. Use a separate clean checkout. The two recording commands below write different files to the same temporary directory. Use `--en` for the English workbench and scenario. Chinese is the default. Omit `"$out"` only when you intend to replace the corresponding files in the checkout.

请在干净的独立目录运行，准备 Node.js 24、npm、支持 libx264 的 FFmpeg、ffprobe 和中文字体。下面两条录制命令在同一临时目录生成不同文件。`--en` 使用英文界面和英文示例，默认录制中文。省略 `"$out"` 会覆盖仓库里对应语言的录屏。

```sh
npm ci --ignore-scripts
npm ci --prefix scripts/ui-smoke --ignore-scripts
npm --prefix scripts/ui-smoke run install-browser
out=$(mktemp -d)
export THREADS_UI_PLAYWRIGHT_MODULE="$PWD/scripts/ui-smoke/node_modules/playwright-core/index.mjs"
node scripts/record-demo.mjs --en "$out"
node scripts/record-demo.mjs "$out"
```

[Recording script / 录制脚本](../../scripts/record-demo.mjs) · [Example project / 示例项目](../../scripts/demo/workbench.mjs)
