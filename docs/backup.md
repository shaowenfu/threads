# Back up the Threads workbench before upgrading

[简体中文](backup.zh-CN.md)

From the Threads repository root on Linux or WSL, run the backup tool with Node.js 24. Set `--home` to the workbench directory in use and `--out` to a new backup directory. Both paths must be absolute, the destination's parent must already exist, and neither directory may contain the other.

```sh
node scripts/backup-workbench.mjs \
  --home /absolute/path/to/workbench \
  --out /absolute/path/to/backups/threads-before-upgrade
```

You can run the backup while the workbench is active. The tool uses SQLite's online backup API to capture a consistent snapshot of committed data. It runs `integrity_check` on the copy and copies saved pasted images referenced in that snapshot. It rejects an existing destination, symbolic links in the paths it uses, and hard-linked database or image files. A missing or invalid referenced image, or a main conversation image that fails its stored content check, causes the command to fail. Wait for the success message beginning with **备份完成** before using the destination. The output directory is private to your user, and the database and images are readable and writable only by that user.

## What the backup includes

The backup contains `workbench.sqlite` and the referenced pasted images that passed validation. The database contains projects, conversations and records already imported into Threads, tasks, review evidence, and identifiers and paths used for local bindings. Private text pasted into Threads is included in the database. Protect the backup as you would the original workbench directory.

Keep project source files, member working copies, and delivery files separately. Native conversation histories stay in their original clients. Manage account authorization, OAuth credentials, and environment configuration separately. When moving to a different location or machine, reconnect model accounts, native conversations, and project paths as needed.

## Verify and restore

1. Review pending tasks in the original workbench and pause affected projects. Queued work and local bindings are saved in the snapshot, so pending deliveries may resume after restoration. Stop the workbench and any connected tools that write to the same directory. Keep a private copy of the complete stopped directory and separately save unfinished working copies.
2. Copy the completed backup into a separate, new directory. Preserve the image filenames and owner-only permissions. Point `THREADS_HOME` at the copy, then start the workbench. Use one service per data directory.
3. Check projects, conversations, pasted images, and receipts for pending work. Verify project paths and account bindings before continuing tasks.
4. Keep the original directory until you have verified the recovery copy and decided which directory to use. A new version may upgrade the database as soon as it opens the directory. To return to an older version, start it with a separate copy of the pre-upgrade data. The backup tool creates a directory, and you choose which directory the service opens.

### Rehearse with a test backup

Use a completed backup from an idle workbench with sample data and no pending deliveries. From a Threads source checkout with dependencies installed, replace the sample backup path and open the loopback URL printed in the terminal. This starts a copy on an available port with a temporary home and no inherited account environment.

```sh
node_binary=$(command -v node) &&
  rehearsal=$(mktemp -d) &&
  mkdir -m 700 "$rehearsal/workbench" &&
  cp -pR -- /absolute/path/to/test-backup/. "$rehearsal/workbench"/ &&
  env -i HOME="$rehearsal" THREADS_HOME="$rehearsal/workbench" PATH=/usr/bin:/bin PORT=0 \
    "$node_binary" apps/web/src/index.ts
```

Use Node.js 24 for the rehearsal. Verify a known conversation, both the main and member pasted-image history if present, and the pending-work view. Press **Ctrl+C** to stop the rehearsal. See the [Node.js 24 SQLite backup documentation](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html#sqlitebackupsource-db-path-options) for online backup behavior.
