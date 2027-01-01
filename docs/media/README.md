# Threads in under a minute · Threads 操作实录

[Play the recording / 播放录屏](threads-demo.mp4) · [Animated preview / 动图](threads-demo.gif) · [Still image / 静态截图](threads-demo-cover.png)

What should happen when a user retries a request to create an issue? This demo sends the API review and test design to different members. While they work, the user adds a constraint, selects a model for the next turn and asks a member a follow-up. After both reports arrive, the user checks and accepts each one before asking for a summary.

The interface, task routing, queue, review steps and local storage run in a temporary Threads project. A script supplies the model and member responses. The result is a test plan. The demo makes no provider request and runs no tests against a real issue tracker. The clip is silent. A cursor and chapter captions highlight the actions. Long waits may be shortened. The GIF starts with a still from the end.

这个例子讨论「创建 Issue 的请求超时，重试会不会重复创建」。两位成员分别评审接口、设计测试。用户同时补充要求、调整下一轮模型并单独追问。两份报告分别验收后，主对话汇总建议。

录屏使用临时项目和真实工作台，模型与成员的回复由脚本提供。实际交付是一份测试方案。录制不会访问真实账号或对真实 Issue 系统执行测试。视频无声，附有鼠标位置和步骤提示，等待时间可能缩短。动图以最后的实拍画面作为封面。

## Reproduce locally · 本地重录

Use Linux or WSL, Node.js 24, npm, FFmpeg with libx264 and ffprobe, and fonts with Chinese glyphs. From a separate clean checkout, run the following commands. The final command writes to a new output directory. Omit its last argument only when you intend to replace the checked-in files.

请在干净的独立目录运行，准备 Node.js 24、npm、支持 libx264 的 FFmpeg、ffprobe 和中文字体。以下命令生成独立副本。省略最后的输出目录会覆盖仓库中的录屏。

```sh
npm ci --ignore-scripts
npm ci --prefix scripts/ui-smoke --ignore-scripts
npm --prefix scripts/ui-smoke run install-browser
out=$(mktemp -d)
THREADS_UI_PLAYWRIGHT_MODULE="$PWD/scripts/ui-smoke/node_modules/playwright-core/index.mjs" \
  node scripts/record-demo.mjs "$out"
```

[Recording script / 录制脚本](../../scripts/record-demo.mjs) · [Example project / 示例项目](../../scripts/demo/workbench.mjs)
