# One timeout, two reviews. Is it safe to click Retry?

You click **Create issue**. The spinner stops, the request times out, and there’s no issue number. Maybe the server never wrote the record. Maybe it saved the issue and lost the response. Either way, the next click could leave you with a duplicate.

We used that question to try out a specific way of working in Threads. Give one member the API contract and ask another to find a test that could prove it wrong.

[![The Threads workbench with the review checklist in the center and a follow-up about conflicting titles on the right](../media/threads-demo-en-cover.png)](../media/threads-demo-en.mp4)

*Silent walkthrough in English. The workbench runs locally with real dispatch, queues and review controls. Member and model replies are simulated offline.*

## Add the constraint while the reviews are running

Pick a project on the left. In the center, ask the Coordinator for two parallel reviews.

> Creating an issue timed out. How do we prevent duplicates on retry? Have one member review the API rules and another design the regression tests.

Two conversations appear on the right. Claude Code takes the contract for `POST /issues`. Antigravity takes the test design. While both are working, add one more requirement in the main chat.

> What if the requests arrive at the same time? We need to know how many records were actually created.

That last sentence changes the test. Imagine both callers get the same cached response, but two writes went through. Comparing the IDs would miss the duplicate. Count the new rows too.

## Ask the member who knows the contract

Open the API review on the right. In the recording, the user selects a model for the next turn and asks a follow-up in the same conversation.

> If I retry with the same key but change the title, should the server overwrite the original issue?

The key identifies a single submission across retries. For this example, the reviewer recommends keeping the original title and returning `409` to signal a conflict. If the intent is to open another issue, use a fresh key.

You can expand the messages between agents to check what they passed along. Review each delivery separately. Once both are accepted, ask the Coordinator for a single checklist.

| Scenario | What to verify |
| --- | --- |
| The first write succeeds but the response times out | A retry with the same key and body returns the original ID |
| Two identical submissions arrive together | The IDs match and the database gains exactly one row |
| The same key arrives with a different title | The API returns 409 and preserves the original title |

This is a proposed contract. The next step on a real service would be to run the tests and inspect the records.

## Try a small first contribution

[Threads](https://github.com/shaowenfu/threads) is an independent project recreating the Project Coordinator workflow of Claude Code Projects across local Codex, Claude Code and Antigravity environments. The workbench runs on Linux or WSL and stores state in local SQLite. Authorized requests go to the providers you select. You decide what to merge.

Start with the [demo and recording instructions](../media/README.md). Find one moment that could be clearer. When the reviewer’s model changes, for example, can you tell which turn will use it? Tell us what you did, what you expected and what appeared in [issue #20](https://github.com/shaowenfu/threads/issues/20), or use the [contribution guide](../../CONTRIBUTING.md) to propose a fix. Use synthetic examples and keep real conversations, credentials and local paths private.

[简体中文](zh-CN.md) · [Get started](../../README.md) · [Desktop preview](../desktop.md) · [MITNC-1.0 license](../../LICENSE)
