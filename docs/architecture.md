# How a turn runs · v0.1

[English overview](../README.md) · [中文使用说明](../README.zh-CN.md)

The project owns the conversation history. An executor receives a bounded view of it for one turn. A coordinator and each worker have separate queues, so a slow worker does not hold up a new coordinator turn. Two turns in the same conversation still run in order.

```mermaid
flowchart TD
    U["User"] --> C["Coordinator · thread 0"]
    U -->|Direct follow-up| A["Thread A"]
    C -->|Task brief| A
    C -->|Task brief| B["Thread B"]
    A -->|Targeted message| B
    A -->|Report and link| C
    B -->|Report and link| C
    M["Project memory"] --> C
    M --> A
    M --> B
    U -->|Save decision| M
```

## Code map

| File | Responsibility |
| --- | --- |
| [index.html](../index.html) | Renders one conversation at a time. Sends commands to `/act` and polls `/state` for changes. |
| [server.mjs](../server.mjs) | Serves the local interface, checks the request origin for writes, and replaces the project JSON via a temporary file. |
| [engine.mjs](../engine.mjs) | Owns the queues, cancellation, memory versions, routing limits and reports. |
| [adapters.mjs](../adapters.mjs) | Converts a single turn to a demo, CLI or HTTP request. Returns text and optional routing suggestions. |
| [test.mjs](../test.mjs) | Exercises the engine with simulated workers and the HTTP adapter with a local mock. |

## Context boundary

When a queued turn starts, the engine builds its context from the **current** project memory and version, project title, up to 40 recent thread headers, the current request and selected local history. The worker also gets the first 3,000 characters of its opening message. History is limited to the latest 24 eligible messages with at most 4,000 characters each and 12,000 total. These are JavaScript string lengths, not model token counts.

Workers do not automatically inherit the coordinator transcript. A task brief must carry the relevant background. Other threads can see titles and receive explicitly forwarded text. Titles can reveal part of a task. The coordinator also sees child reports, up to 360 characters each, with a local link to the full thread. This is a context boundary, not access control. The UI can read the whole local project.

Saving shared memory increments its version. A reply to an older snapshot stays visible with a warning, but its routing actions are ignored. This check does not undo a request already sent or remove old messages from future history.

**Known gaps in v0.1.** When a worker omits its summary, the report falls back to the beginning of its full answer. Cancelled inputs can reappear in recent history. Automatic sends to full queues can be skipped without a receipt. See the [baseline reproduction](claude-projects.md) and [v0.2 plan](v0.2.md) for proposed changes.

## Adapter contract

`run(engine, context, signal)` resolves to a response like this one.

```json
{
  "reply": "I will check the migration separately.",
  "actions": [
    {"to": "new", "title": "Migration", "text": "Check that the existing settings file still loads. Report any incompatible fields."}
  ]
}
```

Only the coordinator can create workers automatically. It can suggest up to three actions in a reply. A worker can address one other existing worker by numeric ID. The engine stops routing at depth two. Manually relayed messages cannot trigger further routing. A report is appended to the coordinator history without starting another paid turn.

## Recovery and limits

- Switching an idle conversation changes the next executor. It does not resume a native provider process or copy tool state.
- Stop clears queued work for one thread and requests cancellation of the active adapter. Other threads continue. A restart records interrupted work and requires manual resubmission.
- There is no background reconciliation, automatic failover, writable coding sandbox or semantic memory retrieval in v0.1.
- For an adapter change, verify that an unavailable provider leaves history readable, cancellation does not affect siblings, and an old memory version cannot dispatch follow-up work.
