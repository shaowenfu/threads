# Threads user guide

[Home](../README.md) · [简体中文](guide.zh-CN.md) · [Architecture](architecture.md) · [Contributing](../CONTRIBUTING.md) · [License](../LICENSE)

Threads brings the project-level Coordinator experience to local coding agents. Give the Coordinator a goal, keep talking while independent members work, and inspect the evidence in their own conversations.

**[Desktop preview](desktop.md)** · Linux x64 includes Node 24 and the SQLite workbench. Windows x64 connects to an existing WSL workbench on port 4317. Use [Actions](https://github.com/shaowenfu/threads/actions/workflows/desktop.yml) to inspect builds. Preview archives are unsigned. Verify the matching SHA-256 checksum and keep the entire extracted directory together.

Before upgrading, see [backing up your database and pasted images](backup.zh-CN.md). Keep project files, active workspaces and the original data directory separately. Desktop subscription sign-in opens the system browser after a local confirmation.

## Interface language

The default language is Simplified Chinese. Choose **中文 / English** on the welcome screen or open **设置 → 界面语言 → English**. You can also use the desktop menu. The workbench reloads and remembers the preference locally. Finish dictation and handle unsent images first. Each browser profile and desktop client has its own preferences. This does not change the Coordinator's language, translate conversation content, change model settings or add English speech recognition. Some messages from external tools appear as received.

## Contents

- [Local setup](#local-workbench), [built-in Coordinator](#built-in-coordinator) and [clarification](#clarify-before-execution)
- [Member chat](#talk-to-a-member), [Codex Desktop](#continue-a-codex-desktop-conversation), [Claude CLI](#delegate-a-review-to-claude-code-cli) and [Antigravity CLI](#start-an-antigravity-cli-member)
- [Task workspaces](#dispatch-a-codex-member-or-use-a-task-workspace), [task review](#project-briefing-and-task-review), [shared context](#share-context-by-assignment) and [handoff](#switching-the-original-coordinator)
- [Work modes and questions](#creative-mode-work-mode-and-member-questions), [independent review](#parallel-code-delivery-and-independent-review) and [resident members](#invite-a-resident-desktop-member)
- [Child activity](#follow-child-activity), [Antigravity sessions](#connect-an-existing-antigravity-conversation), [Claude Desktop sessions](#connect-an-existing-claude-desktop-conversation) and [project checks](#check-the-project)

## Local workbench

Run these commands at the repository root with npm and the latest Node.js 24 patch release (minimum 24.2.0).

```sh
npm ci --ignore-scripts
npm start
```

Open [localhost:4317](http://localhost:4317) or [127.0.0.1:4317](http://127.0.0.1:4317). One process serves the page, local API and live updates. It listens only on IPv4 loopback. Keep it running while you work, or run the same command under your user service manager. Set `PORT` to change the port.

Choose **New project** on the left. Start empty, browse local directories, or import from GitHub. Empty projects get a private directory when you create the Coordinator. The center pane opens with a draft for the built-in Coordinator. Connect a model through **Set up a dedicated Coordinator**. Your draft stays in this tab until you press Send. You can also save a local note. Assigned members appear on the right. **Ctrl+K** searches local records.

Paste a GitHub HTTPS URL or enter `owner/repo`. If GitHub CLI is signed in, you can also filter up to 100 listed repositories. Cloning uses local Git with noninteractive HTTPS access. Choose a parent directory for a new checkout, or leave it blank for private workbench storage. Existing destinations are refused.

Choose **… → Delete project** next to a project and enter its exact name. Active or queued work prevents deletion. Deletion removes conversations, tasks, plans and shared context from the workbench database. Source files, work copies, attachments on disk, native conversations and GitHub repositories remain intact.

Drag a column divider to resize the workbench. Double-click it or press Home while focused to reset it. Widths adapt to the window and the browser remembers your choices. Narrow screens use slide-out panels.

With the built-in Coordinator, **Enter** sends or queues a turn. In the original direct Codex view, **Enter** tries to add input to the active Codex turn. If Desktop owns the turn in a different process, the web page queues the message and tells you. Use **Queue** for the next turn. In work mode and bound child conversations, **Enter** queues a message. **Shift+Enter** inserts a line break. Use **Withdraw** to withdraw a waiting message.

The built-in Coordinator and the CLI member pane accept consecutive text messages. Type the next message as soon as the box clears. The current tab submits them in order. If the connection fails or a binding changes, recover unsent drafts individually. Check the original conversation before resending an unconfirmed message. Reloading never submits it automatically.

Switching model accounts starts a fresh Coordinator conversation, even when returning to the original account. In the same tab, **Review drafts from original conversations** lets you review unsent text and uncertain sends from earlier conversations. Only drafts tied to the same project, Coordinator and provider account are eligible. Copy any text you need manually. The new conversation receives none of it automatically. Closing the tab may discard local drafts.

The following controls apply when Codex itself owns the center conversation. **Add to turn** or **Ctrl+Enter** (⌘+Enter on Mac) targets only the current turn. A workbench-created Coordinator uses the connection that started that turn. An existing Desktop chat can accept [turn/steer](https://developers.openai.com/codex/app-server/#steer-an-active-turn) only if the connected server controls that turn. If a separate Desktop process owns it, the draft stays in the browser. Use the original window for immediate input or choose **Queue**. Threads never retries an uncertain delivery. Check Desktop before sending it again. Claude and Antigravity wait for an idle session.

Paste screenshots or images into the main conversation when the built-in Coordinator's selected model lists image input. Preview or remove the attachments, then send with or without text. Each message supports up to four distinct PNG, JPEG, WebP or GIF images totaling 5 MiB. Each image can be up to 8192 pixels on either side and 16,777,216 pixels overall.

Images stay in the original project's conversation and model draft in the current tab. After a failed send, use **Recover draft** to recover the text and images. If the receipt is uncertain, resending the same text and images in the same configuration reuses the original request ID. Reloading clears unsent image bytes. Sent images appear in local history and are shared with the selected model for the current turn, including any tool continuations. Later turns receive text history only. An assignment proposed on an image turn shows its text for review before dispatch. The workbench does not attach that screenshot to the assignment.

The right pane still accepts pasted images for desktop members and sends them local file paths. Those sessions need read access. The direct Codex main view and CLI member inputs show a notice when you try to paste an image into them.

### Built-in Coordinator

The [Phase 5 report (Chinese)](phase5.zh-CN.md) explains when to reuse a member, how approval survives a change of requirements, and what was measured with real and simulated agents. For an offline comparison, run `node scripts/phase5-comparison.mjs`. Use `node scripts/phase5-soak.mjs` for the accelerated recovery check.

See the [Phase 4 design and verification report (Chinese)](phase4.zh-CN.md) for the two-member comparison, recovery checks and outstanding limits. Run `node scripts/phase4-member-benchmark.mjs` for a synthetic offline replay. The optional `--live` flag uses the selected member's real account and quota. Both paths use fixed assignments and skip subscription Coordinator inference.

1. Choose **Dedicated Coordinator**, then connect OpenRouter or sign in to ChatGPT separately on this machine. Check authorization, the returned catalog and inference separately. Keep secrets and callback URLs out of chat.
2. Select a model, a supported reasoning level, permitted agents and a concurrency limit. New setups default to automatic CLI dispatch. Confirm this grant only for trusted agents and project contents. It covers text review, read-only research on the committed snapshot at launch and isolated development copies. Existing projects keep their text-only or per-task policy until you change it. Pending proposals stay pending. Attachments, Desktop jobs, unapproved project tests and explicit holds require confirmation. When using a background note or excerpts, separately grant automatic text dispatch and, if needed, research and development. Existing CLI member names and shared resource labels, and unsolicited Desktop member reports, each need explicit opt-in.
3. Give the goal and acceptance criteria. Check queued and running cards separately. Approve any remaining suggestions individually or in a batch. Each project handles one main turn at a time. User messages and reports each keep their own order. Admitted turns run in sequence. Members run in parallel. Chat with any member and adjust its model for the next launch. Summaries may use extra model calls. Report processing is read-only unless you opt in to automatic assessment.
4. Use task cards to inspect originals, run IDs, status, errors and evidence. Accept or return a delivery after review. Dependencies wait for acceptance. Retrying retains old records. A missing session identity requires explicit replacement. Archived members can be restored. Repository work starts from a committed snapshot in a separate copy. A person decides whether to merge. A new workspace may request `node --test` or `npm test`. You can preapprove one of those two checks in Model settings. Any other requested check requires confirmation. Compare baseline and candidate results in the right pane and check acceptance separately.
5. Changing accounts or services opens a fresh context. **Full history** preserves previous records. The model gets bounded recent history, task state and excerpts from authorized deliveries. Direct member chat stays out of the main input. Existing Desktop bindings remain in place. Matching internal exchanges fold inside Threads only.

When connecting a new Coordinator, review **Project background**. The project name is selected by default and can be cleared. Choose **Preview local sources** to read a local preview of the root README, project rules, architecture notes, selected file and directory markers, a Git revision when available, and current shared document excerpts. Select only what this model account may see. You can add a short description with a source, including a Notion excerpt you supply. Threads does not open the link or browse Notion. Existing projects opt in from the center pane. A project with no files can start with just a name and a goal.

The service checks the selected excerpts locally before each regular turn, including report summaries. Changed or missing excerpts are withheld until reconfirmed. Expand a model request to see the source labels and checks for that turn. Changing accounts opens an empty background. Clearing it stops pending requests using the previous selection and excludes previous assistant replies from replay. This also withdraws unsent cards based on the removed material. The local record remains. It cannot retrieve information already sent. Background is separate from pinned requirements and is never automatically attached to a member. With a note or excerpts, even text assignments require confirmation unless you specifically allow automatic text tasks with this material. Linux and WSL support bounded file previews. Check the text yourself before sharing it.

**Investigating code.** Ask the Coordinator to check a specific business rule and report its edge cases. For a specific commit, request approval first and check the **Read-only research** preview. A new member sees a filtered copy of that Git commit. Uncommitted changes, hidden files, recognized credential paths and installed dependencies are excluded. Review what is committed before sharing it with a provider. A different HEAD at startup stops the task. A follow-up uses the original snapshot. Research cannot request project tests or deliver a patch. Use a separate development task for changes and tests.

In the right column, **Citation check** checks references in the form `src/stock.js:12 | literal text from that line`. The check confirms the text location only. Review the conclusion and any missing cases separately. The Coordinator can recall up to three current, accepted reports with matching citations, their original revisions and short excerpts. Member chat stays separate. A changed requirement, missing permission or failed check prevents automatic recall.

Recent context reserves space for the last eight completed user turns and four summaries. When the opening request leaves that window, a short excerpt of its beginning and end stays in the project snapshot as historical context. Later instructions take precedence. Use **Pinned project requirements** to pin goals, constraints and acceptance criteria to this model conversation. Each turn includes the current version. Editing it cancels unclaimed desktop orders and sends waiting work back for review. Active workers continue with the prior requirements. Confirm whether a previously accepted result still applies before its dependants can start. Older versions stay on this device. Changing accounts starts with an empty guide.

**Project brief → Shared sources** keeps named, versioned material on this device. The main model only sees the index if you opt in. Each CLI attachment requires explicit dispatch approval. Reading the current attachment via the model's tools additionally requires detail and source access. The model can ask for separate indicators for the delivery, repository tests, independent checks and the recorded verdict. A missing test result means it was not verified. Updating an attachment expires its old references. Revoking access blocks future lookup but cannot erase what a model or native session already saw.

**Progress** counts only the latest attempt per task. Expand it to see blockers, the next action and the original assignment. Closed work is counted separately. Replacing a prerequisite requires checking older dependent results against its new receipt. Dependencies control launch order. They do not share code or reports. Use **Ask the main model to review** for a read-only review within the current sharing permissions. This can use model quota. A manual review request always leaves the decision with you.

**Pause project** holds new main model requests and assignments. The current request can finish a text reply, but its pending tools will not run. Launched workers continue. New messages, private chats and manual review remain available. The pause survives restarts. **Review and resume** requires a fresh check of the waiting work. Account holds and sign-in still apply.

Search large model lists by name or ID. Threads excludes OpenRouter entries that explicitly lack text input or output, Responses or tools. Older entries can lack capability metadata. A `~` alias may change over time. Check the returned model on each receipt. A listing alone does not guarantee access.

Each project admits up to 48 running or queued main turns. Member reports take at most four of these batches with up to six events per batch. Excess reports stay in the local inbox and join the queue in arrival order. A user's message sets a durable boundary between batches. A long burst of reports does not have to drain before you can type.

If the main model is interrupted after saving an assignment or proposal, use **Read-only review** to check its status without replaying the request. **Ask again** is available after confirmation when the failed turn saved no such action. Only one retry of a given turn is allowed across all tabs. Check uncertain outcomes in the original member session. A superseded source can mark a card **Out of date** while its delivery is still running or unconfirmed. Use **Interrupted during review** only after checking the original receipt. This ends the wait without resending the assignment.

If the selected model or effort disappears or the queue pauses, you can choose another option on the same account. Confirm the unsent messages and reports separately in **Model settings**. Keep the agents, permissions and parallel limit unchanged. After saving, check pending work and click **Resume queue**. A changed queue needs fresh confirmation. Previously submitted requests stay untouched and active members continue running.

Each report has its own space in a batch. Reading beyond the excerpts by task key requires opting into full requirements and reports in **Model settings**. Switching accounts resets the sharing choices. After a failed summary, check the evidence and choose **Summarize again** to request another summary of that batch. This makes a new model request without dispatching the work again. A rate limit also requires **Resume queue** to resume the queue.

Look for task cards marked **Awaiting confirmation** before launching proposed work. A written plan alone creates no cards. A model can hold an individual task for review even with automatic dispatch enabled. Select **Confirm each task** to require approval every time.

The service keeps tokens and OpenRouter keys in memory. After restart, sign in again with the original account or reenter the same OpenRouter key. Only subscription registration metadata, local account identifiers and work records persist. No uncertain request is replayed automatically. Review pending work before signing out.

If login fails, check the named step. A time error calls for synchronizing the device clock. Only for identity checks, Threads can account for up to three minutes of local lag using the current OpenAI token response time. This never sets the system clock or extends an expired identity.

The built-in path runs independently of CC Switch and Codex Desktop. Codex members still require a local App Server. The subscription adapter uses the [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) personal local flow. Catalog access and inference are separate. Provider eligibility, limits and charges vary. MITNC distribution eligibility is unconfirmed. There is no Desktop credential import or automatic account fallback.

### Clarify before execution

In the built-in Coordinator, choose **Confirm understanding** or **Find terminology** in the composer, or start a message with either command.

- `/in-your-own-words` asks the model to restate the objective, problem, scope and open questions. Follow-ups append to the draft. Use **Replace full text** to rewrite it. Select **Confirm and continue**, review or edit the final request, then choose **Confirm and send** to submit it under the project's normal permissions.
- `/reframe` lists 8 to 12 related concepts, their meanings and differences. Select one or more and choose **Add to restatement** to put them in the editable composer. Send when ready.

A discussion uses the selected model with only the draft and explicit corrections. All tools and dispatch are disabled for these turns. Previously started work continues. Drafts are limited to 32,000 characters. **End discussion** keeps the record. Only the latest accumulated draft is submitted when it replaces an earlier queued draft. Requests already sent upstream cannot be recalled. Ask for a new restatement after changing the guide or model settings. Finish the discussion before switching accounts or handing control back to the original coordinator.

The microphone offers on-device Chinese dictation when the browser confirms support for a local `zh-CN` pack. Downloads require a separate click. You can keep sending typed messages while the pack downloads. Click the microphone again once it is ready. Only finalized text goes into the draft for editing and manual submission. Canceling, switching projects or changing bindings discards the current recording. Threads never receives the audio or falls back to a remote recognition service. The current [ChatGPT sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) does not include transcription. Support varies by browser and operating system.

### Choosing workers and accepting their results

These options apply to one project. Enable only those you need in the Coordinator’s model settings.

- **Selection.** Let the Coordinator choose among the CLI agents you enabled. It can use the task difficulty, model presets and totals for up to 64 recent dispatches per agent in this project. A fixed choice or existing session keeps its agent. Unspecified Claude model and effort arguments are omitted. An existing gateway still needs to be configured.
- **Model and usage lookup.** A second opt-in lets the main model see the local Codex model catalog and account usage windows. Check the project brief for the values and refresh them there. A visible model may still reject a call. Missing usage stays unknown. An exhausted window rules out automatic selection until its reset. Neither setting shares private member messages.
- **Assessment.** Enable automatic CLI dispatch and access to full task requirements and reports, then opt in to automatic assessment. Only new, eligible text reviews and read-only research with verifiable references qualify. An accepted result can start already authorized dependencies. Look in the project brief for the recorded decision and its evidence. Code changes, conflicting citations, private replies, interruptions, changed requirements and tasks that require separate approval remain subject to human review. No setting authorizes merging.
- **Tests.** A preapproved command runs only in an isolated workspace. Compare baseline and candidate results. If the same check fails on both, investigate the environment and the baseline before requesting a repair.

### Talk to a member

Open a CLI member in the right pane to chat with its original session. A busy member can queue up to 12 text messages. You can withdraw one before it starts. The member keeps its working copy and reads model and effort settings when it starts each turn. Direct chat can change that copy. Its replies stay in the member timeline and do not replace earlier task evidence or submit a patch for review. An unconfirmed stop or interrupted run requires a check before the queue can continue.

Correspondence between agents is collapsed in both timelines. Expand it to inspect the source, original message, status and linked task or jump to the other pane. Threads matches receipts by ID, even if a user sends the same text. An already connected Codex Desktop conversation still receives bridge reports as native input. Scrolling up pauses automatic following. The down arrow returns to the latest message.

### Continue a Codex Desktop conversation

In WSL, click the mode button below the center input and select an existing Codex Desktop conversation for the project directory. Keep the original conversation open. Enter submits to that conversation using its model and quota. Switch back to **Local notes** to keep notes locally. Notes addressed with **@** stay local.

Run the Desktop [App Server](https://developers.openai.com/codex/app-server/) as the same local user as the workbench in WSL. Threads connects to its Unix socket under `CODEX_HOME` (default `~/.codex`). A workbench-created Coordinator and Codex members use that same server. Connecting an existing Desktop conversation requires the [Codex queue](https://developers.openai.com/codex/cli/reference/#codex-queue) and matching user message IDs. A queued message can be withdrawn while waiting. If it stays queued, open the original conversation in Desktop.

The center column also shows messages sent from Desktop and final replies. The first sync reads the last 10 turns of the selected conversation. While the page is open, Threads checks for updates every three seconds. After a pause it can catch up on up to 100 turns. This requires Desktop support for turn summaries. Sending the same text twice preserves both messages, and a message sent from the web appears only once.

During a turn, the workbench expands the progress shown in Desktop. It groups file operations, commands, app calls and agent updates into short summaries. After the turn finishes, click the elapsed time above the reply to review the steps. This works for messages sent from either interface when Desktop provides the turn items. The workbench saves progress notes and summaries locally. It omits private reasoning, command text and raw tool output. An image viewed during a turn can be previewed while the local file remains available in the project, Codex attachments or the current user’s temporary files.

Threads stores the binding and synced messages locally. Changing or removing the binding clears the imported messages. Changing the project directory also removes the binding. Web submissions, their replies and local notes stay in the project. Use the workbench on a trusted local machine.

Your messages and local notes display as plain text, preserving line breaks and Markdown characters. Text longer than three lines starts collapsed. Copy always includes the full text. Attached images remain available for preview. Assistant replies and progress updates render Markdown tables, lists, quotes, links, math and highlighted code. Copy code, a writing block or the original Markdown. Click a project image or supported Desktop attachment to enlarge it. Image previews support PNG, JPEG, GIF and WebP up to 5 MiB. External images appear as links. All rendering libraries are served locally.

Tabs update automatically. Saved records survive restarts in `~/.threads-local/workbench/workbench.sqlite`. Set `THREADS_HOME` to an absolute private directory to choose a different location. Drafts stay in the current browser tab.

### Delegate a review to Claude Code CLI

The bound Coordinator can run these commands with `CODEX_THREAD_ID` supplied by the session. Run the client from the Threads checkout or use its absolute path. Use the same `THREADS_HOME` as the workbench if you override it. The bridge trusts local processes under the same OS user. Install and sign in to [Claude Code](https://code.claude.com/docs/en/cli-reference) in the workbench environment. Claude is the default member for `start`. Text reviews and scoped code deliveries run with tools disabled and a five-minute limit per turn. A dispatch uses the selected provider's quota. The result interface retains its 100,000 UTF-16 unit excerpt limit. New managed CLI replies open in full in the right pane, including public progress. Long messages load in pages. Earlier excerpts cannot be reconstructed.

If you already use MiniMax through Claude Code, open the CLI member's model picker. Enable **Use local Claude Code user settings** and choose the CLI default or an explicit model. On Linux and WSL this opt-in lets Claude Code load the service user's `~/.claude/settings.json` for future runs of that member. Only enable it if you trust that file and the configured provider. Resuming can send previous context to the provider. Wait for running work and queued messages to finish before changing the gateway. You can change just the model and effort while work is in progress. The workbench stores a flag, never the contents of the settings file. This switch rejects symlinks, hard links, files writable by others and custom configuration directories.

To pin a gateway for the whole workbench, set `THREADS_CLAUDE_SETTINGS` on the workbench service to an absolute path to a trusted Claude settings JSON file accessible from its environment. Restart the service. This setting takes precedence and hides the member switch. Threads passes the path to Claude Code with `--settings` and `--restricted`. The provider may map the displayed model alias to another model. Do not put credentials in tasks or the repository.

To change an existing **Claude Code CLI** member, open its thread and click the model next to the composer. Choose **Use CLI settings** to omit the model override, select a MiniMax preset, or enter a compatible Claude or MiniMax model ID. Effort is independent. Changes apply to the next turn in the same session. Setting a model ID does not install a gateway, sign in, or move an account. Check the last reported model in the thread. A preset is not proof of availability. The [MiniMax model catalog](https://platform.minimax.io/docs/guides/text-generation) lists M4 Highspeed as pay-as-you-go.

```sh
printf '%s' 'Review the supplied acceptance criteria for ambiguities.' | node apps/client/src/team.ts start 'Review' sonnet medium
node apps/client/src/team.ts result MESSAGE_ID
node apps/client/src/team.ts archive THREAD_ID
node apps/client/src/team.ts restore THREAD_ID
printf '%s' 'Which item needs clarification?' | node apps/client/src/team.ts follow THREAD_ID
```

Replace the IDs with the returned `threadId` and `messageId`. An ordinary dispatch starts one turn. An authorized question can add a peer turn and a continuation. To retry a lost receipt, reuse the printed `THREADS_REQUEST_ID` and identical inputs. A report appears in the web Coordinator timeline without triggering another model call. Use `result` to retrieve it from the original Coordinator.

Public member text stays visible after completion. The workbench shows complete public progress blocks as they arrive. Tool summaries fold. Click **Answer this question** on a reply starting with `【待回复】` to answer in the same session. The assigned task stays at **Waiting for your reply** until the member finishes the follow-up. The Coordinator receives status updates for the assigned task. The question, your answer and the member's follow-up text stay in the member pane. Regular direct chat stays private and leaves the task waiting. Review the completed follow-up before accepting its delivery.

The user can change the model alias and effort for the next turn, subject to account support. The agent stays fixed. Archive preserves the native session ID. Restore reopens the record. Follow-up resumes that exact session in the original working directory. Keep its local session file. A restart does not replay interrupted work. After checking the outcome, the Coordinator can run `node apps/client/src/team.ts resolve THREAD_ID MESSAGE_ID` to close an uncertain request without a retry. This does not approve a result. A workbench restart requires the service to be started again. Windows login startup is not installed.

### Start an Antigravity CLI member

Install [Antigravity CLI](https://antigravity.google/docs/cli/headless/) as the same WSL user running the workbench. Use `agy login` and check `agy login --status`. An existing desktop binding remains independent and does not confirm CLI sign-in.

```sh
printf '%s' 'Review these two constraints.' | node apps/client/src/team.ts start 'Review' --agy
node apps/client/src/team.ts result MESSAGE_ID
printf '%s' 'What is the first constraint?' | node apps/client/src/team.ts follow THREAD_ID
```

Optionally supply a model and effort after `--agy`. Omit them or use `default` for the CLI defaults. Change next-turn settings in the right pane. The first launch waits for a native conversation ID. Follow-ups resume that exact ID. Use the archive, restore and resolve commands above. Archiving closes the record in Threads only. Without a confirmed ID, the thread cannot resume. Check uncertain deliveries before retrying. Threads never resends them automatically.

Text reviews and scoped code deliveries receive prompts on standard input. Use trusted local environments. Existing hooks and extensions remain under the native clients' control.

### Dispatch a Codex member or use a task workspace

For a Codex work-mode Coordinator, describe the goal in the center pane. For example, ask for a small module and a boundary test using `node --test`. The Coordinator can request isolated Node or npm replay, inspect the latest member report, and assign follow-up work to the same member. The report appears in the center pane without starting another model turn. A failed check can return the task to the original member once. A conflict with the source directory blocks packaging and preserves both copies.

Codex work mode needs a local Codex App Server with dynamic tools and named permission profiles. Claude Code also needs `socat` for isolated terminal work. A returned message alone does not verify the patch.

`start TITLE --codex` selects a Codex member through the running Desktop App Server. `--agy` selects Antigravity CLI. Omitting both selects Claude Code CLI. `start` creates the member's native session and returns a receipt without waiting for completion. Use `follow` with the member's ID to continue in the same session. Run `capabilities` to read the Codex models, supported reasoning settings and any quota information the App Server exposes.

Use `start TITLE --research` to request the same read-only member from an authorized local Coordinator. Select Claude Code or add `--agy` for Antigravity. The CLI pins the commit when preparing the task. The web Coordinator uses the project dispatch policy. Claude Code and Antigravity use a Linux read-only mount, tool restrictions and a final snapshot check. Their permission receipts arrive after the initial prompt. A mismatched receipt invalidates the run. Codex requires an App Server that confirms the exact read scope, disabled network and no enabled external tools. A compatible server can use the bounded `threads_research` tool to query an in-memory snapshot without a shell. This route has only been tested with a simulated server. An incompatible version stops before sending the task.

Add `--workspace` to let a member edit a private working copy. Threads starts from the committed Git `HEAD` or an empty directory, including a newly initialized empty repository. For a nonempty project with no commit, initialize Git and commit the files before dispatching. The copy excludes uncommitted files, hidden configuration and known credential paths. The baseline must contain no symbolic links or Git submodules. Keep required dependencies installed in the original project so supported local packages can be copied. Each member keeps its own copy for follow-ups. Workspace members use direct dispatches. Use text members for `develop` batches and `--ask` exchanges.

```sh
printf '%s' 'Implement the export and cover empty rows.' | node apps/client/src/team.ts start 'Export' --codex --workspace --acceptance /absolute/path/accept-export.mjs --test npm
node apps/client/src/team.ts capabilities
node apps/client/src/team.ts evidence MESSAGE_ID
node apps/client/src/team.ts cancel MESSAGE_ID
```

`--acceptance` pins a Coordinator-supplied JavaScript file outside the project and task directories. It can import project modules by relative path. `--test node` runs the Node test runner and `--test npm` runs `npm test` with the copied dependencies. Both options require `--workspace`. An independent check passes when the pinned assertion fails on the baseline and the candidate passes the acceptance script and any selected project tests. Project tests alone provide test evidence. Workspace runs require a supported local provider and isolation. Claude and Antigravity workspace runs also require Bubblewrap and nested user namespaces on Linux or WSL2. Independent replay requires Linux x64 or arm64, `prlimit`, Bubblewrap and working namespaces. If replay cannot be isolated, the patch is marked unverified.

`evidence` returns the dispatch's reported token usage, changed paths, verification result and local patch location when available. `cancel` requests an interruption for an active dispatch. Check `result` for the outcome before retrying. In the right pane, open **Changed files** to see the check and download the patch. Inspect it and run `git apply --check /path/to/threads.patch` in the intended checkout. Applying or merging the patch is a manual step.

### Project briefing and task review

The right pane groups current members by working, needs attention and idle. Archives have their own tab. Finishing a task normally leaves the member idle, with a separate task review status. Prefer `follow` for related work. The Coordinator can run `node apps/client/src/team.ts list` for member IDs, states and reasons, or `printf '%s' 'Confirm import scope' | node apps/client/src/team.ts state THREAD_ID waiting_user`. Other states are `waiting_peer`, `blocked` and `idle` (no reason required). A new assignment clears manual state. Under automatic CLI dispatch the Coordinator can archive an accepted idle member with a reason. It should reuse relevant sessions and mark only independent, disposable tasks with `oneShot`. Acceptance or returning to idle can then archive the member if no unresolved work, dependent task or question remains. Inspect the reason in the timeline and select **Restore** on the task card to reopen the original session without sending a message.

The local database scopes messages and bindings by project. Plans, tasks and shared context also belong to the Coordinator. Workbench-created Codex leads receive up to 12 current member entries and 6 recent task summaries per turn. Bound Desktop leads can query `brief` and `list` on demand. The built-in Coordinator receives a bounded task and member index and can request more pages. Members keep separate native conversations. Full transcripts are never automatically shared with peers. Continuing a development member reuses its working copy, which does not automatically include later changes to the source directory.

Open **Project brief** in the center header to see tasks and incoming reports for the current Coordinator. Its badge counts tasks needing attention. Each new dispatch by the Coordinator to Codex, Claude Code CLI, Antigravity CLI or a connected desktop member starts a task. Each task tracks the owner, requirement version, attempt and original delivery. Existing history stays in place.

The commands below are for the bound Coordinator. `brief` shows open tasks, counts, recent acceptances and outstanding notices. `brief AFTER` returns only changes and cursor information with the current mode. Start at 0 for history. While `more` is true, use `next` for the next page. Web previews show up to 600 characters. Use `task` for the requirements and review history and `result` for the original reply.

```sh
node apps/client/src/team.ts brief
node apps/client/src/team.ts task TASK_ID
printf '%s' 'Review the export including empty rows.' | node apps/client/src/team.ts revise TASK_ID 1
printf '%s' 'Check the second fixture.' | node apps/client/src/team.ts follow THREAD_ID TASK_ID 2
node apps/client/src/team.ts result MESSAGE_ID
printf '%s' 'Verified the second fixture on the requested revision.' | node apps/client/src/team.ts review TASK_ID 2 MESSAGE_ID accept
```

A user change takes effect when the Coordinator records the full revised requirement with `revise`. Free-form chat does not change requirements automatically. This marks older results stale without cancelling a running turn or sending another prompt. The Coordinator must check the original evidence and record its own assessment using `accept` or `return`. Stale results cannot pass review. No merge, command or follow-up is triggered.

Only an explicit `follow THREAD_ID TASK_ID VERSION` retries an existing task on its original binding after a revision, return or confirmed failure. It sends the latest requirement and the supplied instructions. Include any feedback the recipient needs. Local review notes stay private. An unresolved delivery must be checked first. Without the task and version, `follow` starts a separate task on that child. Dispatches use the selected provider's quota.

### Share context by assignment

The bound Coordinator publishes a selected Markdown document through the local bridge. Include the relevant project rules, interfaces, confirmed decisions, acceptance criteria and file references. Versions live in the local database. You can pipe reviewed file contents through stdin. Threads does not scan repositories, Notion, credentials or other conversations for context.

```sh
printf '%s' 'Export zero values and sort by ascending timestamp.' | node apps/client/src/team.ts publish export 0
node apps/client/src/team.ts context export 1
printf '%s' 'Check the sort order.' | node apps/client/src/team.ts start 'Ordering' --agy --context export 1
printf '%s' 'Propose edge cases.' | node apps/client/src/team.ts start 'Tests' --context export 1
```

- Publish with `0` to create, or the current version to update. Only one concurrent edit can win. Omit the version from `context` to read the latest. Names are scoped to the current project and Coordinator. See previews under **Project brief → Shared sources**.
- End a `start` or `follow` command with `--context NAME VERSION` to include one document in that dispatch. Only the selected version is appended. Native conversations you resume retain their own history. References cannot extend permissions. Keep private records and credentials out of shared material.
- The document limit is 12,000 UTF-16 units. If the encoded task and context exceed 32,000 units, shorten them before dispatch. Paths are text references. Supply relevant excerpts to text-only reviewers.
- Updating a document invalidates only tasks using older versions. Previous replies and evidence remain available. Stale results cannot pass review. Updates do not interrupt, wake or retry members. Use `follow THREAD_ID TASK_ID TASK_VERSION --context export 2` to retry with the latest version of the same document. Task and document versions advance independently. Inspect references by attempt with `task TASK_ID`.

### Switching the original coordinator

An upgrade preserves the current route. When adopting an existing Codex Desktop project, check the account, confirm moving the original session to the right and wait for an idle, uniquely identified session. Manually check any uncertain messages in the original conversation. Acknowledging them permits the handoff without changing the recorded delivery outcome. The original session keeps its context but loses its project control tools. Its dispatch permission is off by default.

**Temporarily restore original Codex** is an explicit recovery action. Finish queued work and outstanding reviews first. Desktop resumes as the only project coordinator, with its original brief, while its right pane becomes read-only. The app records a history boundary and skips member turns. If the boundary cannot be found, the mirror stops instead of importing the original transcript. **Return to custom Coordinator** restores the same model conversation. Dispatch to the former lead needs new permission. An older managed Codex can only resume its existing native identity. A project created with just a model never starts a replacement Codex during a switch.

### Creative mode, work mode and member questions

The center header saves a mode per project. In creative mode the Coordinator can dispatch independent, authorized tasks and continue the discussion as soon as it has their IDs. Work mode favors a durable plan with critical steps owned by the Coordinator. Threads prefixes Desktop submissions with a short mode reminder and keeps the original web text. For direct Desktop input the Coordinator reads the mode from the brief. For the built-in Coordinator a style change applies on the next turn, even when a job is running. The account, conversation, permissions, pending work and reviews stay in place.

- `team.ts brief 0 OFFSET` pages through the full summary, with 12 open tasks, context names and pending notices per list. Follow `nextOffset` for these lists. `brief AFTER` uses the separate event cursor `next`. Task previews are capped at 160 characters. Fetch originals by ID for review.
- Pipe the example below to `node apps/client/src/team.ts plan 0`. To replace the plan supply its current version in place of 0. The brief returns available steps in `plan.ready`. Each step names its owner, dependencies and criticality. Valid states are `pending`, `running`, `blocked`, `review` and `done`. Blocked and completed steps require `evidence`. The plan tracks progress. Tasks still require separate review. Read the brief after a restart and check interrupted work before retrying.
- Append `--ask THREAD_ID` to a CLI `start` or `follow` to allow one question to another confirmed, managed member of the same project. If the sender returns only `{"question":"…"}`, Threads waits for the target to become idle, sends the question and any explicitly referenced context, then resumes the original assignment with the answer. A change of version or identity stops forwarding. See both turns in the right pane. Replies cannot start another exchange. Enable this only for content both members may see. Additional model calls can incur charges.

```json
{"goal":"Check concurrent claims","steps":[{"id":"test","title":"Reproduce","owner":"Antigravity","critical":false,"status":"pending"},{"id":"check","title":"Review","owner":"Coordinator","critical":true,"status":"pending","dependsOn":["test"]}]}
```

### Parallel code delivery and independent review

This path supports small, pure JavaScript regressions. Use `team.ts list` to select two idle, confirmed CLI members in the same project. Give the implementation and the test distinct file grants. The workbench reads only the assigned files at the specified current Git commit. Members return complete file contents. Their separate copies and the combined candidate stay in private workbench storage. Project files, the index and branches stay untouched.

Pipe this structure to `node apps/client/src/team.ts develop "$(git rev-parse HEAD)"`, substituting both member IDs. Optionally add a top-level `"context":{"name":"contract","version":1}` for an existing version both members may read. Reuse the same `THREADS_REQUEST_ID` when retrying a request.

```json
{"members":[
  {"threadId":"CODE_ID","role":"code","paths":["tests/fixtures/coordination/claim.mjs"],"text":"Allow only the first concurrent claimant to win."},
  {"threadId":"TEST_ID","role":"test","paths":["tests/fixtures/coordination/claim.test.mjs"],"text":"Import Claim from ./claim.mjs, call take concurrently and check the first owner wins and persists."}
]}
```

1. The command returns a `batchId` and task IDs. Each member may deliver only their assigned files. A conflicting path, invalid member or stale context rolls back the whole dispatch. Read `brief` for status and open the right pane to inspect files.
2. After all replies arrive, run `node apps/client/src/team.ts verify BATCH_ID`. The same independent test must fail an assertion on the original commit and pass on the candidate. The response includes a local candidate directory and digests. The Coordinator checks code, tests and evidence, then runs `review` for each task. The workbench rechecks the attempts, requirements, context and baseline. Nothing is merged or published automatically.
3. A green baseline, missing input, absent assertions, runtime errors or unsupported host all block acceptance. For rework, use `review … return`, optionally `revise`, then supply the original `taskId` and current `version` per member in a new batch. Check the brief after restarting. Interrupted work is never replayed automatically.
4. Use 2–8 members, existing pure `.mjs` implementations and one independent `*.test.mjs` file. The runner supports relative imports within the batch, `test(name, fn)` and common equality and truth assertions from `node:assert/strict`. It requires Linux x86-64, Node 24, `prlimit` and `setpriv` with Landlock and seccomp support. External packages, file I/O and networking are unavailable. The fixture intentionally retains a race so the baseline remains reproducible.

### Follow child activity

The right pane expands the current turn with elapsed time, public progress notes and tool summaries. When the reply arrives, click the elapsed time to review the collapsed steps. For managed members, the pane also shows the reported model and token counts when available, plus the check and patch for workspace deliveries. For bound desktop conversations, Threads checks the local log every second during a tracked turn. Claude requires a matching prompt ID from the project hooks. Antigravity requires the message ID of a request sent through Threads. The workbench stores up to 100 summary steps per turn and discards them on unbind. It omits private reasoning, tool inputs, command text and tool output.

### Invite a resident desktop member

Click **Invite** beside the right pane heading and select a desktop app. Search by name or part of a UUID, including conversations that have never joined Threads. Results depend on the app’s session list and project scope. Archived and unlisted conversations do not appear. Only the Coordinator creates new child sessions.

In **Project settings → Invite existing session**, select Codex Desktop or Antigravity and verify the ID. Codex lists Desktop sessions in the saved local directory. Antigravity uses the connected sidecar’s scope and also accepts an exact ID. Invitations take effect immediately. The original app keeps the conversation context. Threads does not copy the previous transcript or send a greeting.

Use the right pane to chat. After restart, pending local messages wait for the original session to become available and idle. Reopen the original app if necessary. Threads never launches a replacement. Removing the binding withdraws unsent local messages and keeps the conversation records.

An invitation alone does not authorize dispatch. In the custom Coordinator settings, select individual resident members. The main model receives local aliases, Threads IDs, availability and assignment reports. You see the actual names and ID suffixes in the confirmation. Text from a person or a worker can still identify a session. Direct chats are excluded from the main model's input. The underlying agent still has its original history and may refer to it in its answer. Every desktop assignment and retry requires confirmation of the destination and full message, even when text reviews run automatically. The app adds a sender and correlation marker. The original client's permissions apply, without a separate working copy. Model changes and stopping a task already handed off are managed in that client.

After restart, reconnect the Coordinator account before its scheduled assignments can leave the local queue. Revoking permission cancels unsent assignments for that binding while preserving direct chats. Revising a requirement withdraws affected desktop assignments still waiting locally. For uncertain delivery, check the original session before closing the receipt or retrying.

### Connect an existing Antigravity conversation

Keep the same workbench running on port 4317. In the right panel, open a child thread, click **Local notes** below the input and pick an Antigravity conversation. If discovery returns an empty list, paste its conversation ID. Binding alone sends nothing. The right input sends to the selected idle conversation using its account and quota. While busy or disconnected, messages wait in the workbench queue for the same conversation. Click the mode button to unbind.

For the WSL integration, configure Antigravity to launch Node.js 24 with the absolute path of [the client](../apps/client/src/antigravity.ts). The sidecar arguments after the script are `sidecar --project-id=<native-antigravity-project-id>`. The Stop hook arguments are `hook antigravity-stop`. Both must point to the same private workbench directory. Append `--home=<absolute-directory>` to both when overriding the default. The sidecar uses the host-provided connection and `agentapi`. The hook reads the local transcript for a pending request and returns only the matching final response. No global messaging MCP is required.

From the bound Codex Coordinator, run `node apps/client/src/antigravity.ts list` to find its bound children by title and Threads ID. Use `node apps/client/src/antigravity.ts status <thread-id>` to check the native session. Pipe text to `node apps/client/src/antigravity.ts ask <thread-id>` to send one request and wait for its reply. For a delayed reply, use `node apps/client/src/antigravity.ts result <message-id>` without resending. The right panel shows when a request is pending and lets you draft the next one. If delivery is uncertain, a late reply can still complete the latest request while the same child is bound. Threads never resends on timeout. An ordinary reply does not start a new Codex turn. The bridge trusts local processes running under your OS account. The native Antigravity interfaces may vary across versions.

### Connect an existing Claude Desktop conversation

Open the project's Claude Code conversation in the same WSL environment with cross-session messaging enabled. In a right-hand thread, use the session picker to select **Claude Desktop**. Threads lists live sessions in the project's directory. Binding sends nothing and imports no earlier history. Sending a message uses the selected account and quota. Approve held requests in Claude.

If the original process exits, reopen the same conversation in Claude Desktop. Threads keeps the binding and checks for the same session ID in the project every three seconds while a queue is pending. It does not launch Claude. Changing the binding or closing the child withdraws its unsent messages.

For replies and new Desktop turns, configure the project's local Claude hooks for `SessionStart`, `UserPromptSubmit`, `Stop` and `SessionEnd`. Each runs Node.js 24 with the absolute path to [the client](../apps/client/src/claude.ts) followed by `hook`. Use the same `THREADS_HOME` as the workbench. Hooks forward new text only for a bound session and match replies by prompt ID. Missing events are not recovered from transcripts.

The Coordinator commands above also work with Claude threads. To send a separate report from Claude, pipe text to `node apps/client/src/claude.ts report` in the bound conversation. This requires the host to supply `CLAUDE_CODE_SESSION_ID`. Ordinary replies stay in the child thread.

### Send a message from a bound Antigravity child

Run these commands in the original sessions. Use `node apps/client/src/antigravity.ts send <thread-id>` from Codex with the task on standard input to dispatch and return immediately. In Antigravity, send a separate message from the bound conversation.

```sh
printf '%s' 'The review is complete.' | node apps/client/src/antigravity.ts report
node apps/client/src/antigravity.ts report-result <message-id>
```

The client uses the host's `ANTIGRAVITY_CONVERSATION_ID`. The workbench routes only to the Coordinator bound to the same project. The receipt exposes delivery status, never the Coordinator's conversation. If the local connection fails before you receive a message ID, reuse the printed request ID with the same text and `report <request-id>` to prevent duplicates.

Several members can leave reports for one Coordinator, including across restarts. User messages go first while reports are waiting locally. A report already submitted to Desktop cannot be preempted. You can withdraw a waiting report in the center column. Closing the child or changing either binding before dispatch cancels it. Once the current turn finishes and the native queue is empty, Threads submits the message to the existing Desktop queue. `waiting` means held locally, `queued` means accepted by Desktop, and `running` or `answered` requires a matching turn. Keep Desktop open. An unloaded conversation may need to be opened manually. The two clients run under the same trusted OS user. No global MCP server is required.

## Where the code belongs

| Directory | Planned responsibility |
| --- | --- |
| [apps/server](../apps/server) | Register sessions, track availability and route messages |
| [apps/client](../apps/client) | Connect a session, receive messages and reconnect |
| [apps/web](../apps/web) | Let people view and manage projects and conversations |
| [packages/protocol](../packages/protocol) | Define identifiers, messages, receipts and errors |
| [packages/adapters](../packages/adapters) | Handle Codex and Antigravity session details separately |
| [packages/mcp](../packages/mcp) | Expose communication tools to AI sessions |
| [packages/coordinator](../packages/coordinator) | Assign tasks and collect results |
| [tests](../tests) | Verify workspaces and the local workbench |

## Check the project

Run from the repository root with Node.js 24 and npm.

```sh
npm ci
npm run check
```

The check runs TypeScript and local tests. It does not start a model or connect to an account.

## Previous version

The [archived v0.2 guide](https://github.com/shaowenfu/threads/blob/dc0d7abbcc4d4c4c3cfb9972a88acaa5de8cae97/README.md) applies to that revision only.
