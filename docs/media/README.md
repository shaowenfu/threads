# Threads in under a minute · Threads 操作实录

| Language · 语言 | Video · 视频 | Animation · 动图 | Still · 截图 |
| --- | --- | --- | --- |
| English | [Play](threads-demo-en.mp4) | [GIF](threads-demo-en.gif) | [Cover](threads-demo-en-cover.png) |
| 简体中文 | [播放](threads-demo.mp4) | [动图](threads-demo.gif) | [封面](threads-demo-cover.png) |

What should happen when a user retries a request to create an issue? This demo sends the API review and test design to different members. While they work, the user adds a constraint, selects a model for the next turn and asks a member a follow-up. After both reports arrive, the user checks and accepts each one before asking for a summary.

The interface, task routing, queue, review steps and local storage run in a temporary Threads project. A script supplies the model and member responses. The result is a test plan. The demo makes no provider request and runs no tests against a real issue tracker. The clip is silent. A cursor and chapter captions highlight the actions. Long waits may be shortened. The GIF starts with a still from the end.

这个例子讨论「创建 Issue 的请求超时，重试会不会重复创建」。两位成员分别评审接口、设计测试。用户同时补充要求、调整下一轮模型并单独追问。两份报告分别验收后，主对话汇总建议。

录屏使用临时项目和真实工作台，模型与成员的回复由脚本提供。实际交付是一份测试方案。录制不会访问真实账号或对真实 Issue 系统执行测试。视频无声，附有鼠标位置和步骤提示，等待时间可能缩短。动图以最后的实拍画面作为封面。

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
