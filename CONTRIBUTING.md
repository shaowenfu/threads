# Contributing to Threads

[简体中文](docs/contributing.zh-CN.md) · [Architecture](docs/architecture.md) · [Desktop builds](docs/desktop.md) · [MITNC-1.0 license](LICENSE)

We welcome issues and pull requests in English or Chinese. A small example of a lost decision, a duplicate dispatch, or a reply delivered to the wrong session is useful on its own. Read Section 2 of the license and submit only material you have the right to contribute under its terms.

## Report a bug

Check [open issues](https://github.com/shaowenfu/threads/issues?q=is%3Aissue+is%3Aopen), then use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md). Include the commit or release, OS and Node.js version, the affected executor and mode, and the shortest steps you can reproduce. Describe what you expected and what happened. For a routing issue, name the intended sender and recipient and include the point at which the result changed, such as after a restart.

Use synthetic messages and a disposable project. Before posting logs or screenshots, remove credentials, absolute personal paths, private repository names, session IDs, databases and conversation history. Use the [security reporting guidance](SECURITY.md) for potential vulnerabilities.

## Reproduce locally

Work in a fresh Linux or WSL checkout. Use the latest Node.js 24 patch release (minimum 24.2.0) and npm. Leave any running service and its checkout untouched. From the repository root, install the pinned dependencies and run the offline smoke tests.

```sh
npm ci
node --test tests/workbench.test.mjs tests/coordinator.test.mjs
```

These tests run with synthetic data and local fixtures. They cover behavior through the workbench and coordinator. Verify compatibility with a real model account or desktop client separately when needed.

For a manual browser check from a POSIX shell, run the workbench with a disposable data directory and a port chosen by the OS.

```sh
fixture_dir="$(mktemp -d)" &&
  HOME="$fixture_dir" CODEX_HOME="$fixture_dir/codex" CLAUDE_CONFIG_DIR="$fixture_dir/claude" \
  THREADS_HOME="$fixture_dir" PORT=0 npm start
```

Open the loopback URL printed at startup. Create a dummy project, select **本地记录** and save a note. Refresh the page, then press Ctrl+C in the terminal. To check persistence, rerun only the last two lines in the same shell and open the newly printed URL. Use a separate browser tab and synthetic data. Leave provider accounts and real sessions disconnected. Run the scripted fixtures when your change needs model replies or desktop events.

## Propose a feature or adapter

Start with the [feature or adapter template](.github/ISSUE_TEMPLATE/proposal.md) for a new integration or a change to routing, storage, or the workbench layout. Describe the workflow you want to enable and the smallest change another contributor can verify.

For an adapter, identify the native interface and tested host version. Explain how it finds the intended project and exact session, what actions are possible when that session is busy or offline, and how a reply is matched to its request. Describe which messages and files cross the boundary, when user confirmation is needed, and how a restart or uncertain delivery is handled. Link the relevant upstream documentation and use sanitized or synthetic events in fixtures. See the [CLI event parser tests](tests/agy-cli.test.mjs) and [desktop member fixtures](tests/resident-members.test.mjs) for examples.

## Improve the walkthrough

Edit the [English](docs/blog/README.md) and [Chinese](docs/blog/zh-CN.md) articles together. After installing dependencies, run `mkdir -p .threads-local` followed by `node scripts/build-blog.mjs .threads-local/blog-preview` with a **new** output folder inside an existing directory. Open `index.html` or `zh-CN.html` directly. The optional [recording guide](docs/media/README.md) shows how to recreate the footage without a model account. The desktop workflow attaches the two static pages and local video in the `threads-blog` artifact.

## Submit a pull request

Keep the patch focused and run `npm run check` for the TypeScript checks and test suite. For routing, binding or storage changes, show the relevant behavior before and after the change. Include the targeted commands and results, any checks you skipped, and remaining limitations. Label simulated checks and live checks separately. Include the host version for any live check you performed in an authorized disposable project.

Use the [pull request checklist](.github/PULL_REQUEST_TEMPLATE.md). Keep local state out of the patch. When setup, runtime settings or supported features change, update both README files and the [English](docs/guide.md) and [Chinese](docs/guide.zh-CN.md) user guides together.
