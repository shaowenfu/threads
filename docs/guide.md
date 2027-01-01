# Threads user guide

[Home](../README.md) · [简体中文](guide.zh-CN.md) · [Architecture](architecture.md) · [Contributing](../CONTRIBUTING.md) · [License](../LICENSE)

Threads brings the project-level Coordinator experience to local coding agents. Give the Coordinator a goal, keep talking while independent members work, and inspect the evidence in their own conversations.

**[Desktop](desktop.md)** · On Windows x64 with WSL Ubuntu, verify `ThreadsSetup.exe` from [Actions](https://github.com/shaowenfu/threads/actions/workflows/desktop.yml) against its SHA-256 checksum, then run it. The Threads shortcut starts the workbench on port 4317 and opens the window. Stable updates install after exit when no work is pending. Builds are unsigned. The Linux x64 archive includes Node 24 and SQLite.

Before upgrading, see [backing up your database and pasted images](backup.md). Keep project files, active workspaces and the original data directory separately. Desktop subscription sign-in opens the system browser after a local confirmation.

## Interface language

The default language is Simplified Chinese. Choose **中文 / English** on the welcome screen or open **设置 → 界面语言 → English**. You can also use the desktop menu. The workbench reloads and remembers the preference locally. Finish dictation and handle unsent images first. Each browser profile and desktop client has its own preferences. This does not change the Coordinator's language, translate conversation content, change model settings or add English speech recognition. Some messages from external tools appear as received.

## Contents

- [Local setup](#local-workbench), [built-in Coordinator](#built-in-coordinator) and [clarification](#clarify-before-execution)
- [Member chat](#talk-to-a-member), [Codex Desktop](#continue-a-codex-desktop-conversation), [Claude CLI](#delegate-a-review-to-claude-code-cli) and [Antigravity CLI](#start-an-antigravity-cli-member)
- [Task workspaces](#dispatch-a-codex-member-or-use-a-task-workspace), [Coordinator records and CLI commands](#coordinator-records-and-cli-commands), [shared context](#share-context-by-assignment) and [handoff](#switching-the-original-coordinator)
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

1. Set up the Coordinator by connecting OpenRouter or signing in to ChatGPT on this machine. Choose an available model and confirm what the selected account may receive. You can start chatting right away. Open the menu above the chat and choose **Model settings → Add or manage members** when you want help.
2. Describe what you want to accomplish in your own words. Add a constraint, change the goal or ask how the work is going in the same chat. The Coordinator prepares assignments, follows up, checks the available evidence and summarizes the result. Open any member on the right to ask about its work in its own conversation.
3. Confirm an action in its conversation when Threads needs your approval. Desktop assignments, shared attachments, unapproved project tests and work you explicitly ask to hold require confirmation. You can also require approval for every task. An ordinary chat reply does not record approval. Repository work starts from a committed snapshot in a separate copy. A person decides whether to apply or merge the changes.

**What the account can see.** In **Model settings**, choose which background and saved material the model can see. You can share the project name, a brief description and selected excerpts from a local preview of the README, project rules, architecture notes, file markers, Git revision and shared documents. You can also supply a Notion excerpt and its source. Threads does not open the link or browse Notion. Selected excerpts are checked locally before regular turns. Changed and missing excerpts are withheld until reconfirmed. Clearing background withdraws unsent work based on that material and excludes previous assistant replies from replay. Revoking access blocks future lookups. Information already sent remains with the recipient.

**What members can receive.** CLI work can run automatically within your grant, including text review, read-only research and isolated development. With a background note or excerpts, separately grant automatic use for each applicable kind of work. Existing projects keep their dispatch policy until you change it. Pending proposals still need confirmation. Sharing existing CLI member labels, the shared document index and unsolicited Desktop reports requires opt-in. A CLI attachment requires approval for that dispatch. The model needs both task-detail and source access to read the current attached text. Each shared document has a version. An update makes old references stale. Background is never automatically attached to members.

**Investigating code.** Ask the Coordinator to check a specific rule and explain any edge cases. If you want to approve the research first, check the scope and commit in the conversation. New read-only members receive a filtered snapshot of committed files. Uncommitted changes, hidden files, recognized credential paths and installed dependencies are excluded. Review the commit before sharing it. If HEAD changes before launch, the task stops. Follow-ups reuse the original snapshot. Research cannot run project tests or deliver a patch. For changes or tests, use a separate development task. A new workspace can request a replay of `node --test` or `npm test`. You can preapprove one of these in model settings.

**Reading results.** A matched citation such as `src/stock.js:12 | literal text from that line` establishes where the text appears. Conclusions and coverage use separate evidence. The Coordinator tracks member reports, repository tests, independent checks and recorded decisions separately. Missing results stay unverified. Up to three current, accepted research summaries with matching citations can be recalled with their commits and excerpts. Ordinary replies need no sign-off. If a follow-up depends on a specific answer, **Use this reply** shows which tasks would proceed. Check any proposed changes first. Files and reports stay with their original task. If a prerequisite is replaced, previously dependent results need to be checked against the replacement.

**Conversation history.** Each project handles one main model turn at a time while members can run in parallel. User turns and member reports keep their order. Each project admits up to 48 queued or active main turns. Reports take up to four batches of six events, and extra reports wait locally until there is room. A user message separates report batches. Recent model input reserves space for up to eight completed user turns and four summaries. Later user instructions take precedence over the opening request excerpt. Full history preserves earlier records. Direct member chats remain separate from main-model input. Switching account or provider opens a fresh model context and resets sharing choices. Existing Desktop bindings remain available.

**Interruptions.** If a Coordinator turn ends after saving an action, ask for a read-only check of the original receipt. A retry can be confirmed if no action was saved. Concurrent tabs cannot retry the same turn twice. Check uncertain deliveries in the original member conversation before retrying. Resummarizing an interrupted report can use model quota without repeating the assignment. If model availability or rate limits pause the queue, choose an available option on the same account in model settings and confirm resuming the pending work. Started member work can continue while the queue is paused.

Search large model lists by name or ID. Threads excludes OpenRouter entries that explicitly lack text input or output, Responses or tools. Older entries can lack capability metadata. A `~` alias may change over time. Check the returned model on each receipt. A listing alone does not guarantee access.

The service keeps tokens and OpenRouter keys in memory. After restart, sign in again with the original account or reenter the same OpenRouter key. Only subscription registration metadata, local account identifiers and work records persist. No uncertain request is replayed automatically. Review pending work before signing out.

If login fails, check the named step. A time error calls for synchronizing the device clock. Only for identity checks, Threads can account for up to three minutes of local lag using the current OpenAI token response time. This never sets the system clock or extends an expired identity.

The built-in path runs independently of CC Switch and Codex Desktop. Codex members still require a local App Server. The subscription adapter uses the [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) personal local flow. Catalog access and inference are separate. Provider eligibility, limits and charges vary. MITNC distribution eligibility is unconfirmed. There is no Desktop credential import or automatic account fallback.

### Clarify before execution

In the built-in Coordinator, choose **Confirm understanding** or **Find terminology** in the composer, or start a message with either command.

- `/in-your-own-words` asks the model to restate the objective, problem, scope and open questions. Follow-ups append to the draft. Use **Replace full text** to rewrite it. Select **Confirm and continue**, review or edit the final request, then choose **Confirm and send** to submit it under the project's normal permissions.
- `/reframe` lists 8 to 12 related concepts, their meanings and differences. Select one or more and choose **Add to restatement** to put them in the editable composer. Send when ready.

A discussion uses the selected model with only the draft and explicit corrections. All tools and dispatch are disabled for these turns. Previously started work continues. Drafts are limited to 32,000 characters. **End discussion** keeps the record. Only the latest accumulated draft is submitted when it replaces an earlier queued draft. Requests already sent upstream cannot be recalled. Ask for a new restatement after changing the guide or model settings. Finish the discussion before switching accounts or handing control back to the original coordinator.

The microphone offers on-device Chinese dictation when the browser confirms support for a local `zh-CN` pack. Downloads require a separate click. You can keep sending typed messages while the pack downloads. Click the microphone again once it is ready. Only finalized text goes into the draft for editing and manual submission. Canceling, switching projects or changing bindings discards the current recording. Threads never receives the audio or falls back to a remote recognition service. The current [ChatGPT sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) does not include transcription. Support varies by browser and operating system.

<a name="choosing-workers-and-accepting-their-results"></a>

### Member and verification settings

These options apply to one project. Enable only those you need in the Coordinator’s model settings.

- **Selection.** Let the Coordinator choose among the CLI agents you enabled. It can use the task difficulty, model presets and totals for up to 64 recent dispatches per agent in this project. A fixed choice or existing session keeps its agent. Unspecified Claude model and effort arguments are omitted. An existing gateway still needs to be configured.
- **Model and usage lookup.** A second opt-in lets the main model see the local Codex model catalog and account usage windows. A visible model may still reject a call. Missing usage stays unknown. An exhausted window rules out automatic selection until its reset. Neither setting shares private member messages.
- **Assessment.** Processing member reports can use model quota. Summaries are read-only by default. To record automatic assessments, enable automatic CLI dispatch and access to full task requirements and reports, then opt in separately. Only new, eligible text reviews and read-only research with verifiable references qualify. The workbench records the decision and its evidence. An accepted result can start already authorized dependent work. Code changes, conflicting citations, private replies, interruptions, changed requirements and tasks requiring separate approval are ineligible for automatic acceptance. Merging always requires a person.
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

Public member text stays visible after completion. The workbench shows complete public progress blocks as they arrive. Tool summaries fold. Click **Answer this question** on a reply starting with `【待回复】` to answer in the same session. The assigned task stays at **Waiting for your reply** until the member finishes the follow-up. The Coordinator receives status updates for the assigned task. The question, your answer and the member's follow-up text stay in the member pane. Regular direct chat stays private and leaves the task waiting.

The user can change the model alias and effort for the next turn, subject to account support. The agent stays fixed. Archive preserves the native session ID. Restore reopens the record. Follow-up resumes that exact session in the original working directory. Keep its local session file. A restart does not replay interrupted work. After checking the outcome, the Coordinator can run `node apps/client/src/team.ts resolve THREAD_ID MESSAGE_ID` to close an uncertain request without a retry. This does not approve a result. After a reboot, open the Threads shortcut or start the service manually if you used the archive. Installation does not add a Windows sign-in task.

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

<a name="project-briefing-and-task-review"></a>

### Coordinator records and CLI commands

The right pane lists members and their availability. Finishing a task normally leaves the member idle, with a separate task review status. Prefer `follow` for related work. The Coordinator can run `node apps/client/src/team.ts list` for member IDs, states and reasons, or `printf '%s' 'Confirm import scope' | node apps/client/src/team.ts state THREAD_ID waiting_user`. Other states are `waiting_peer`, `blocked` and `idle` (no reason required). A new assignment clears manual state. Under automatic CLI dispatch the Coordinator can archive an accepted idle member with a reason. It should reuse relevant sessions and mark only independent, disposable tasks with `oneShot`. Acceptance or returning to idle can then archive the member if no unresolved work, dependent task or question remains. Restoring an archived member reopens the original session without sending a message.

The local database scopes messages and bindings by project. Plans, tasks and shared context also belong to the Coordinator. Workbench-created Codex leads receive up to 12 current member entries and 6 recent task summaries per turn. Bound Desktop leads can query `brief` and `list` on demand. The built-in Coordinator receives a bounded task and member index and can request more pages. Members keep separate native conversations. Full transcripts are never automatically shared with peers. Continuing a development member reuses its working copy, which does not automatically include later changes to the source directory.

Each dispatch records its owner, requirement version, attempt and original delivery. The Coordinator uses these records to track work and reconcile reports without asking you to maintain them. You can ask what an update is based on in the main chat or inspect the original conversation on the right.

The commands below are for the bound Coordinator. `brief` shows open tasks, counts, recent acceptances and outstanding notices. `brief AFTER` returns only changes and cursor information with the current mode. Start at 0 for history. While `more` is true, use `next` for the next page. Use `task` for the requirements and review history and `result` for the original reply.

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

- Publish with `0` to create, or the current version to update. Only one concurrent edit can win. Omit the version from `context` to read the latest. Names are scoped to the current project and Coordinator. Open **Shared sources → Manage sources** from the menu above the chat to manage saved material.
- End a `start` or `follow` command with `--context NAME VERSION` to include one document in that dispatch. Only the selected version is appended. Native conversations you resume retain their own history. References cannot extend permissions. Keep private records and credentials out of shared material.
- The document limit is 12,000 UTF-16 units. If the encoded task and context exceed 32,000 units, shorten them before dispatch. Paths are text references. Supply relevant excerpts to text-only reviewers.
- Updating a document invalidates only tasks using older versions. Previous replies and evidence remain available. Stale results cannot pass review. Updates do not interrupt, wake or retry members. Use `follow THREAD_ID TASK_ID TASK_VERSION --context export 2` to retry with the latest version of the same document. Task and document versions advance independently. Inspect references by attempt with `task TASK_ID`.

### Switching the original coordinator

An upgrade preserves the current route. When adopting an existing Codex Desktop project, check the account, confirm moving the original session to the right and wait for an idle, uniquely identified session. Manually check any uncertain messages in the original conversation. Acknowledging them permits the handoff without changing the recorded delivery outcome. The original session keeps its context but loses its project control tools. Its dispatch permission is off by default.

**Temporarily restore original Codex** is an explicit recovery action. Resolve queued work and pending decisions first. Desktop resumes as the only project Coordinator, with its original project records, while its right pane becomes read-only. The app records a history boundary and skips member turns. If the boundary cannot be found, the mirror stops instead of importing the original transcript. **Return to custom Coordinator** restores the same model conversation. Dispatch to the former lead needs new permission. An older managed Codex can only resume its existing native identity. A project created with just a model never starts a replacement Codex during a switch.

### Creative mode, work mode and member questions

Threads saves a mode per project. In creative mode the Coordinator can dispatch independent, authorized tasks and continue the discussion as soon as it has their IDs. Work mode favors a durable plan with critical steps owned by the Coordinator. Threads prefixes Desktop submissions with a short mode reminder and keeps the original web text. For direct Desktop input the Coordinator reads the mode with `brief`. For the built-in Coordinator a style change applies on the next turn, even when a job is running. The account, conversation, permissions, pending work and reviews stay in place.

- `team.ts brief 0 OFFSET` pages through the full summary, with 12 open tasks, context names and pending notices per list. Follow `nextOffset` for these lists. `brief AFTER` uses the separate event cursor `next`. Task previews are capped at 160 characters. Fetch originals by ID for review.
- Pipe the example below to `node apps/client/src/team.ts plan 0`. To replace the plan supply its current version in place of 0. `brief` returns available steps in `plan.ready`. Each step names its owner, dependencies and criticality. Valid states are `pending`, `running`, `blocked`, `review` and `done`. Blocked and completed steps require `evidence`. The plan tracks progress and task evidence still needs separate review. Run `brief` after a restart and check interrupted work before retrying.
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
3. A green baseline, missing input, absent assertions, runtime errors or unsupported host all block acceptance. For rework, use `review … return`, optionally `revise`, then supply the original `taskId` and current `version` per member in a new batch. Run `brief` after restarting. Interrupted work is never replayed automatically.
4. Use 2–8 members, existing pure `.mjs` implementations and one independent `*.test.mjs` file. The runner supports relative imports within the batch, `test(name, fn)` and common equality and truth assertions from `node:assert/strict`. It requires Linux x86-64, Node 24, `prlimit` and `setpriv` with Landlock and seccomp support. External packages, file I/O and networking are unavailable. The fixture intentionally retains a race so the baseline remains reproducible.

### Follow child activity

The right pane expands the current turn with elapsed time, public progress notes and tool summaries. When the reply arrives, click the elapsed time to review the collapsed steps. For managed members, the pane also shows the reported model and token counts when available, plus the check and patch for workspace deliveries. For bound desktop conversations, Threads checks the local log every second during a tracked turn. Claude requires a matching prompt ID from the project hooks. Antigravity requires the message ID of a request sent through Threads. The workbench stores up to 100 summary steps per turn and discards them on unbind. It omits private reasoning, tool inputs, command text and tool output.

### Invite a resident desktop member

Click **Invite** beside **Member conversations**, or expand **Project settings → Invite existing session**. Threads automatically checks Codex Desktop, Claude Desktop and Antigravity and groups results by their resolved working directories. Search by name, ID or directory. For sessions with the same name, check the full ID. Paste a full UUID and choose **Verify ID** to check that exact session with the clients. Results depend on each client's connection and discovery support.

Invite an available session in the current directory. Existing members can be opened from the results. For a session belonging to another Threads project, choose **Open linked project** to locate it. A retained original Codex session in the current project has a separate **Restore Coordinator** action. An invitation keeps the original conversation context and takes effect immediately, without importing earlier messages or sending a greeting.

If Antigravity supplies a native project ID but no working directory, verify the folder in the original client, then choose **Confirm folder** once to link that native project to the current Threads directory. Each invitation still checks the exact native session. A known different directory or a conflicting project link blocks the invitation. [Antigravity setup](#connect-an-existing-antigravity-conversation)

Use the right pane to chat. After restart, pending local messages wait for the original session to become available and idle. Reopen the original app if necessary. Threads never launches a replacement. Removing the binding withdraws unsent local messages and keeps the conversation records.

An invitation alone does not authorize dispatch. In the custom Coordinator settings, select individual resident members. The main model receives local aliases, Threads IDs, availability and assignment reports. You see the actual names and ID suffixes in the confirmation. Text from a person or a worker can still identify a session. Direct chats are excluded from the main model's input. The underlying agent still has its original history and may refer to it in its answer. Every desktop assignment and retry requires confirmation of the destination and full message, even when text reviews run automatically. The app adds a sender and correlation marker. The original client's permissions apply, without a separate working copy. Model changes and stopping a task already handed off are managed in that client.

After restart, reconnect the Coordinator account before its scheduled assignments can leave the local queue. Revoking permission cancels unsent assignments for that binding while preserving direct chats. Revising a requirement withdraws affected desktop assignments still waiting locally. For uncertain delivery, check the original session before closing the receipt or retrying.

### Discuss together

Use an existing Codex Desktop conversation as Coordinator. Invite an Antigravity conversation in the same folder. Choose **Discuss together** in the middle pane. If there is more than one candidate, select the exact conversation. Keep the Antigravity connector and Stop hook on the same version as the workbench.

1. Ask a question. Codex replies, then Antigravity reads your original text and Codex’s public answer and replies once. Both clients use their own accounts. The round ends there.
2. Type a follow-up or click **Discuss one more round**. Codex reads the latest public feedback first. Text sent during a round is saved for the next round. You can return to the regular chat or use the right-hand chat at any time.
3. Skip a waiting participant or stop the round to withdraw unsent steps. An in-flight turn may still finish. Late answers stay with the original round. Resume queued notes explicitly or ask a new question to leave the old notes unsent.

Only public text entered here and public answers are forwarded. Each client retains its native memory and may mention it in its reply. Private conversations, progress updates, attachments and tool logs are excluded from forwarding. When a private input mixes with a public turn, Threads pauses sharing. If the original client disconnects, queued steps wait for the same session. When Codex Desktop is connected but the host is unloaded, Threads can load that exact conversation if the only item in its queue is the matching discussion prompt. No extra copy is submitted. Threads can match a delayed public reply after restart. Check the original client if delivery is uncertain. Oversized public context pauses the round before a partial prompt can be sent.

**When you want both members to work**

- After a full round, send **Execute the agreed plan** on its own. For a new task, write the goal and put **Discuss once, then execute** on a separate line at the end. Shortcuts only fill the draft. Review it before sending. A question, a quoted example or a correction queued during the discussion cannot approve execution.
- Codex proposes two distinct assignments. Threads checks the proposed file scopes before releasing the work. Conflicts or an unclear split pause the round. Both clients work in the original project under their existing permissions. File boundaries describe the agreement and cannot limit what the native clients can access. An empty file list means read-only work.
- Optionally append **, Allow temporary assistants** to the instruction. This applies once. Each member can ask for one text check using the connected Codex account. Identical questions share a result. Only the question goes to the assistant. Threads returns its answer to the requester, who may include findings in the public report. Missing support for a restricted session leaves the check to the original member.
- After both reports, Antigravity checks the results and Codex summarizes them once. The discussion waits for you again. Waiting for a reply, stopping the round or disconnecting does not revoke instructions already delivered to a client. Stop work already in progress in that client.

### Connect an existing Antigravity conversation

Keep the same workbench running on port 4317. Use **Invite** in the right pane to find or verify an Antigravity conversation by its exact ID. To bind an existing child thread, open its mode button below the input. Binding alone sends nothing. The right input sends to the selected idle conversation using its account and quota. While busy or disconnected, messages wait in the workbench queue for the same conversation. Click the mode button to unbind.

In the trusted WSL environment, configure Antigravity to run [the client](../apps/client/src/antigravity.ts) with Node.js 24 and the script's absolute path. Configure the sidecar for its own native project using `sidecar --project-id=<native-project-id>`. If you know that project's actual folder, append `--project-cwd=<absolute-project-folder>`. Set the Stop hook to `hook antigravity-stop --project-id=<the-same-native-project-id>`. Both use the same private workbench directory. Append `--home=<absolute-directory>` to both if you override the default. The sidecar uses the connection supplied by Antigravity and `agentapi`. The hook reads the local record for a pending request and returns only its matching final reply. No global messaging MCP is required.

Reload running sidecars with the updated client to enable the new directory view. The available projects depend on what Antigravity exposes to the local conversation service. A project-scoped sidecar can show other projects returned by that service for discovery. Sending to those projects uses their own sidecar connections. A single legacy sidecar without a project ID can still serve an explicitly linked project when the native service verifies the exact session and its project ID. Duplicate connections for the same project pause delivery until there is a unique connection.

From the bound Codex Coordinator, run `node apps/client/src/antigravity.ts list` to find its bound children by title and Threads ID. Use `node apps/client/src/antigravity.ts status <thread-id>` to check the native session. Pipe text to `node apps/client/src/antigravity.ts ask <thread-id>` to send one request and wait for its reply. For a delayed reply, use `node apps/client/src/antigravity.ts result <message-id>` without resending. The right panel shows when a request is pending and lets you draft the next one. If delivery is uncertain, a late reply can still complete the latest request while the same child is bound. Threads never resends on timeout. An ordinary reply does not start a new Codex turn. The bridge trusts local processes running under your OS account. The native Antigravity interfaces may vary across versions.

### Connect an existing Claude Desktop conversation

Open the project's Claude Code conversation in the same WSL environment with cross-session messaging enabled. Use **Invite** in the right pane to find the existing Desktop session, or select **Claude Desktop** in an existing thread's session picker. Discovery needs a valid Desktop registration with one live process and a private local messaging socket owned by the same WSL user. Binding sends nothing and imports no earlier history. Sending a message uses the selected account and quota. Approve held requests in Claude.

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
