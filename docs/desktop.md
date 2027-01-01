# Threads Desktop preview

[简体中文](desktop.zh-CN.md) · [Run from source](../README.md#run-locally)

The default language is Simplified Chinese. Open **界面语言 → English** in the desktop menu to change the workbench, menus and local login prompts together. The application remembers the preference on this device.

## Choose where to run the workbench

| Environment | How to start | Where your work runs |
| --- | --- | --- |
| Linux x64 or WSL Ubuntu x64 without a graphical session | `./Threads-linux-x64/threads-workbench` | A foreground service for a browser or Windows client |
| Linux x64 with a graphical session, including Ubuntu with WSLg | `./Threads-linux-x64/Threads` | Reuses a compatible local service or starts the bundled Node.js 24 and SQLite service on a free port |
| Windows x64 with projects in WSL Ubuntu | Run `ThreadsSetup.exe` for per-user setup or use the extracted `Threads-win32-x64` client | The workbench runs in WSL, which manages project files, SQLite, command-line tools, session bridges and permissions |

Preview builds are unsigned. Keep extracted archives intact. The Linux graphical app needs Chromium's system libraries and a working process sandbox. If your system blocks the sandbox, use the terminal service and a browser. There are no macOS, ARM or native Windows service builds.

**Already running Threads?** Keep a compatible service running and connect to it. If you need to upgrade, read [Data, shutdown and upgrades](#data-shutdown-and-upgrades) before changing files or starting a new version.

## Download and verify

`ThreadsSetup.exe` bundles both archives. For manual Windows setup, download both archives from the same build. For Linux alone, download the Linux archive.

- **Published releases.** When available, download `ThreadsSetup.exe` and `ThreadsSetup.exe.sha256`, or the platform archives and `SHA256SUMS`. [Releases](https://github.com/shaowenfu/threads/releases)
- **Preview builds.** Sign in to GitHub with read access. Open a successful Desktop run for a trusted commit on `main`. Download `desktop-setup`, `desktop-linux-x64` or `desktop-win32-x64` from **Artifacts**. Unzip the outer download to get the installer or archive and its matching `.sha256` file. [Desktop runs](https://github.com/shaowenfu/threads/actions/workflows/desktop.yml) · [Download artifacts](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

Verify the platform archive before extracting it. On Linux or WSL, run the command that matches your download from the directory containing the archive and checksum file.

```sh
# Preview artifact
sha256sum --check Threads-linux-x64.tar.gz.sha256

# Published release, checking the archives present in this directory
sha256sum --check --ignore-missing SHA256SUMS
```

Check that each expected archive reports `OK`. In Windows PowerShell, run the command for the file you downloaded and compare its **Hash** with the matching checksum entry.

```powershell
Get-FileHash -Algorithm SHA256 .\ThreadsSetup.exe
Get-FileHash -Algorithm SHA256 .\Threads-win32-x64.zip
```

Stop if the values differ. A matching checksum verifies file integrity against the supplied list. Choose a trusted source for both files.

## Install on Windows

The unsigned x64 installer runs for the current Windows user without administrator rights. It requires .NET Framework 4.8 and an installed WSL distribution named `Ubuntu`, with systemd user services and `curl` available. The workbench uses localhost port `4317`.

Finish or resolve active and queued work and save any unsent drafts before switching. Stop a separately launched workbench on port 4317. The installer keeps the same Ubuntu user's default SQLite database at `~/.threads-local/workbench/workbench.sqlite`. Before switching an existing workbench, it backs up the data under `~/.local/share/threads-desktop/backups` in Ubuntu and rehearses the migration offline on a copy. Sign in to ChatGPT again if the service needs to renew the subscription session after restarting.

Run the verified `ThreadsSetup.exe`. The **Threads** shortcuts on the desktop and Start menu start WSL and the workbench service, then open the Windows client. Closing the client leaves the service running.

To check the embedded files without installing, run this in Windows PowerShell and confirm the exit code is `0`.

```powershell
(Start-Process .\ThreadsSetup.exe -ArgumentList '--verify-only' -Wait -PassThru).ExitCode
```

### Automatic updates

At launch, the installed app checks GitHub in the background for a newer public stable `vX.Y.Z` release. It downloads `ThreadsSetup.exe` only when GitHub supplies a SHA-256 digest for the asset and verifies the file against that digest. A verified update applies automatically after the client exits, once the workbench has no pending work. Restarting the service may require renewing an in-memory sign-in. The tagged release and a live automatic update have yet to be verified.

## Preview alongside a running workbench

On Linux or WSL, run this from the parent of the extracted directory. Open the temporary URL printed in the terminal in a browser. This uses a separate port and data directory with no inherited account configuration.

```sh
p=$(mktemp -d) &&
  env -i HOME="$p" THREADS_HOME="$p" PATH=/usr/bin:/bin PORT=0 \
  ./Threads-linux-x64/threads-workbench
```

Press Ctrl+C to stop this preview. Treat the temporary directory as disposable. Changing the data directory alone can still connect an Electron window to the existing service. For two graphical sessions, also give the second app its own `--user-data-dir` and the corresponding `THREADS_DESKTOP_PORT`.

## Connect Windows to WSL

Use the archives for manual setup or to connect the portable Windows client to an existing workbench. If a compatible workbench is already running, skip to step 2.

1. Put `Threads-linux-x64.tar.gz` in your Ubuntu home directory. Run these commands in Ubuntu and leave the terminal open. This setup works without WSLg, a source checkout, system Node.js or npm.

   ```sh
   cd ~
   tar -xzf Threads-linux-x64.tar.gz
   ./Threads-linux-x64/threads-workbench
   ```

   Next time, run just `~/Threads-linux-x64/threads-workbench`. If the port or directory is busy, check the existing service before continuing.

2. Open [the workbench](http://127.0.0.1:4317) from Windows. Extract `Threads-win32-x64.zip` and open `Threads.exe`. If the connection fails, check WSL localhost forwarding, the service version and the port, then select **Retry**. Keep the port private to this computer.
3. **Connected** in the title bar means the window is using an existing service. Closing this window leaves the service running. If the connection drops, restore the original service and let the window reconnect. Review pending messages and the original session before resending anything.

The client uses IPv4 loopback at `127.0.0.1:4317` by default. For a custom service `PORT`, fully exit the client and set `THREADS_DESKTOP_PORT` to the same number before relaunching it. The client checks the application name, protocol version and response headers at `GET /api/desktop`. It rejects incompatible services, redirects and timeouts. The check identifies a compatible protocol. It cannot authenticate another local process. Use Threads only on a trusted machine.

## Data, shutdown and upgrades

The default database is `~/.threads-local/workbench/workbench.sqlite`, shared with the web workbench under the same Linux user. To change it, set `THREADS_HOME` before starting the service to a short, private, writable absolute path on the Linux filesystem. Leave room for the local bridge socket. When connecting to an existing service, that service determines the data directory.

- Wait for tasks to finish and save unsent drafts. Press **Ctrl+C** in the terminal to stop a standalone workbench.
- **Built-in service** in the title bar means the Linux desktop window started the service. Closing that window stops the service for all connected clients. Use the standalone launcher if you want the service to outlive the window.
- Project records persist in SQLite. Expect to reconnect accounts and temporary sessions after a restart. Save drafts separately.

### Before upgrading or rolling back

1. Review pending work, pause affected projects and save unfinished working copies. Queued deliveries may resume when a restored service starts.
2. Stop every service using the directory before replacing files. Keep a private copy of the entire stopped data directory and preserve project files separately. Never extract a new build over a running installation or update its source checkout in place.
3. From a Linux or WSL source checkout, the [backup tool](backup.md) can also create a consistent SQLite snapshot with referenced pasted images. It excludes project files, member working copies, native chat histories and account credentials. The following example uses the default data directory. Choose a new output directory outside it. Both paths must be absolute and the output parent must already exist.

   ```sh
   node scripts/backup-workbench.mjs \
     --home "$HOME/.threads-local/workbench" \
     --out "$HOME/threads-before-upgrade"
   ```

   This snapshot can run while the service is live. It includes only committed records at the snapshot point. Keep the final stopped copy as well.

4. Start one version at a time against a given data directory. New versions can migrate the database as soon as they open it. Older versions may ignore the directory lock. **To roll back, restore the pre-upgrade copy first.** Never open a migrated database with an older service. Check projects, messages, attachments, paths, account bindings and pending deliveries before resuming work.

## Tools and permissions

The Linux package includes Node.js 24 and SQLite. Authorized `npm test` checks in working copies need a separate trusted system npm installation recognized by the workbench. Working-copy verification also requires Linux namespaces, Bubblewrap and `prlimit`.

The renderer has no Node.js access. It blocks external navigation, pop-ups and device permissions. The focused workbench can write sanitized clipboard content. It has no clipboard read permission or microphone dictation. Install and authorize external tools and accounts separately. Existing controls for dispatch, sharing, commits and merges still apply.

### Sign in to ChatGPT

Select **Sign in to ChatGPT** or reauthorize an account in the focused desktop window. Choose **Continue** at the native confirmation prompt. Verify the account in your system browser, finish authorization and return to Threads. The settings view updates automatically. Canceling the prompt leaves the browser closed.

Signing in from Windows also requires access to a temporary loopback port in WSL. Forwarding port 4317 alone can open the UI while leaving the callback unreachable. If needed, use a browser in the service's environment or a configured OpenRouter account. Never share callback URLs or expose the service to the network.

The desktop and web service both need the login integration. A service without `/api/desktop` cannot connect. Back up the original service before upgrading. With an older compatible service, open the local address shown in the title bar in your system browser and sign in there. The desktop checks the main frame, focus and protocol before opening a one-time local `/api/lead/login/<UUID>` link. The workbench handles the redirect. Keep this link private. If login times out or the browser fails to open, check the service, default browser and WSL forwarding before retrying.

## Build and test locally

Use a Git checkout and the latest official Node.js 24 x64 patch release. The service entry point requires [`import.meta.main`](https://nodejs.org/download/release/latest-v24.x/docs/api/esm.html#importmetamain), available from Node.js 24.2.0 in that series. Linux packaging copies the active Node binary and its license. Run these commands from the repository root.

```sh
npm ci --ignore-scripts
npm ci --prefix apps/desktop/build --ignore-scripts
npm test --prefix apps/desktop/build
npm run package --prefix apps/desktop/build
```

Find the output in `apps/desktop/dist/`. Linux can also build the Windows client with `npm run package --prefix apps/desktop/build -- win32`. The development version defaults to `0.6.0`. Set `THREADS_DESKTOP_VERSION` to three decimal components, each from 0 to 65535 without leading zeros. The [packager](../apps/desktop/build/package.mjs) pins Electron and verifies its downloads against platform-specific SHA-256 values. Update both checksums when changing Electron. Review the ASAR glob dependency override in the [build manifest](../apps/desktop/build/package.json) and refresh its separate lockfile when upgrading build tools.

- **Linux terminal.** Run `node scripts/check-desktop-headless.mjs` to check startup without system development tools, duplicate launches, interruption and restart. Optionally pass the path to an extracted `Threads-linux-x64` directory.
- **Native language checks on Linux.** With Xvfb, dbus, at-spi2-core and python3-dbus, run `xvfb-run -a dbus-run-session -- node scripts/check-desktop.mjs --check-native --check-clipboard` in an isolated test environment. This checks the native title, menus and language after a restart.
- **Linux graphical app.** Run `node scripts/check-desktop.mjs` in a graphical session or `xvfb-run -a node scripts/check-desktop.mjs --check-clipboard` on an isolated virtual display. The clipboard option overwrites that display's clipboard. Tests cover the three panes, renderer isolation, service reuse, SQLite persistence and shutdown.
- **Windows client.** Run `node scripts/check-desktop-client.mjs` on Windows or in a Linux graphical session. It uses a synthetic local service to test the packaged window, permission boundaries and exit. It does not exercise real WSL forwarding.

These checks use synthetic data. Live accounts, native session bridges and Windows-to-WSL forwarding require separate verification.

## GitHub Actions

The Desktop workflow tests and builds both platforms on pushes to `main`, pull requests and manual runs. Linux uses tar.gz to preserve executable permissions. After both platform jobs succeed, a Windows job checks their SHA-256 values, runs the update tests, builds `ThreadsSetup.exe` and checks it with `--verify-only`. The `desktop-setup` artifact contains the installer and `ThreadsSetup.exe.sha256`. The installer and both archive artifacts are retained for seven days. [Desktop workflow](../.github/workflows/desktop.yml)

Pushing a version tag such as `v0.6.0` can create a draft after verification, both platform jobs and the installer job succeed. The draft job checks the tag against the triggering commit and verifies the checksums before attaching both archives, `ThreadsSetup.exe`, its `.sha256` file and `SHA256SUMS`. Only the draft job receives repository contents write access. A maintainer reviews and publishes the release manually. Review the licenses, signatures and real-device test results before publishing. [Draft releases](https://cli.github.com/manual/gh_release_create) · [Project license](../LICENSE)
