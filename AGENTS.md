# Working on Threads

Threads recreates the Coordinator and Threads collaboration pattern across coding executors and models. Keep the main conversation responsive while independent tasks run. Prefer a small change that preserves the one-panel workflow.

- Read [README.md](README.md) and [docs/architecture.md](docs/architecture.md) before changing routing or persistence.
- Run `node --test test.mjs *.test.mjs` with Node.js 24. For manual tests, use a temporary `THREADS_HOME` and demo executors. Avoid live accounts and paid requests unless the user explicitly asks.
- Keep model-specific behavior in `adapters.mjs`. Keep queue ownership, cancellation, routing depth and memory-version checks in `engine.mjs`.
- Preserve the user's project data. Test storage changes on a copy with synthetic conversations. Never commit local state, API keys, transcripts, or private paths.
- Keep both README files aligned when startup, runtime settings or supported capabilities change. Describe any unverified behavior in your handoff.
