# Why does dark mode reset on reload?

You switch to dark mode, reload the page and find it back in light mode. You want two things from the team. One member can suggest where the preference might be getting lost. The other can turn the symptoms into checks you can run in the browser.

[![Threads showing the theme recommendations in the main chat and both member conversations on the right](../media/threads-demo-en-cover.png)](../media/threads-demo-en.mp4)

*Silent English walkthrough of parallel member conversations in the workbench. Model and member replies are simulated offline.*

## Keep talking while both members work

Start in the main chat and describe what you saw.

> Dark mode resets on reload. Can one member suggest a cause and the other propose regression checks?

Claude Code looks at the possible cause while Antigravity drafts checks. Both have already been authorized for this demo. While they work, add the second case in the main chat.

> One more thing. Theme changes should sync across two open tabs.

The Coordinator acknowledges the new case. You can keep talking while both members finish their work.

## Follow up with the member

Open Claude Code’s conversation on the right to read its full reply. In the recording, the user selects the MiniMax-M4 preset for the next turn and asks a question in the same session.

> When another tab sees the theme change, should it save that preference again?

The member suggests updating the second tab’s display and saving the preference only when the user changes the theme. That avoids writes bouncing between tabs.

## Bring the results back to the main chat

Ask the Coordinator to summarize the possible fix and the checks to try. The demo recommends saving the theme preference and reading it before the first paint. It also suggests switching themes while two tabs are open to check whether they stay in sync.

| Scenario | What to check |
| --- | --- |
| Reload in dark mode | The first paint uses the saved theme |
| Change the theme with two tabs open | The other tab updates to match |
| A tab hears about a change from another tab | It updates the page without saving the preference again |

The recording ends with a possible fix and a test plan. It uses a synthetic example and runs no checks against a real app.

## Try a small first contribution

[Threads](https://github.com/shaowenfu/threads) brings project-level coordination to local Codex, Claude Code and Antigravity sessions. The workbench runs on Linux or WSL and keeps its records in local SQLite. Authorized requests use the providers you select. You decide which changes to merge.

When you watch the demo, see whether you can tell which conversation will receive your next message. If a step is unclear, tell us what you did, what you expected and what you saw. Use a synthetic example and keep real conversations, credentials and local paths private. [Demo and recording instructions](../media/README.md) · [Issue #20](https://github.com/shaowenfu/threads/issues/20) · [Contribution guide](../../CONTRIBUTING.md)

[简体中文](zh-CN.md) · [Get started](../../README.md) · [Desktop preview](../desktop.md) · [MITNC-1.0 license](../../LICENSE)
