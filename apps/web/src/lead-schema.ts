import type {DatabaseSync} from 'node:sqlite'
import {installClarifications} from './lead-clarifications.ts'
import {installWork} from './lead-work.ts'
import {installGuides} from './lead-guides.ts'

// Each project can have one active model binding. Its identity is separate
// from both the CLI owner and native Desktop conversation. An account change
// starts a fresh conversation. Earlier turns remain readable on this device.
export function installLead(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_settings (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, local INTEGER NOT NULL, conversation TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL, config TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_versions (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, version INTEGER NOT NULL
    ) STRICT;
    -- Keep the ledger owner stable. In particular, do not replace coordinators:
    -- its children include the user's Desktop timeline and managed native ID.
    CREATE TABLE IF NOT EXISTS lead_control (
      project_id TEXT PRIMARY KEY REFERENCES coordinators(project_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('member','coordinator')),
      kind TEXT NOT NULL CHECK(kind IN ('legacy','local','managed','desktop')),
      thread_id TEXT UNIQUE, resume_after TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_handoff_checks (
      message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id) ON DELETE CASCADE,
      checked_at INTEGER NOT NULL
    ) STRICT;
    -- Freeze the pre-upgrade route once. Changing the work style must never
    -- cause a login, an implicit demotion, or a switch of recipient.
    INSERT OR IGNORE INTO lead_control(project_id,role,kind)
      SELECT s.project_id, CASE WHEN m.mode='work' THEN 'coordinator' ELSE 'member' END, 'legacy'
      FROM lead_settings s JOIN coordinators c ON c.project_id=s.project_id AND c.session_id=s.owner
      LEFT JOIN project_modes m ON m.project_id=s.project_id;
    CREATE TABLE IF NOT EXISTS lead_pauses (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      conversation TEXT UNIQUE NOT NULL, reason TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_turns (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, conversation TEXT NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('user','reports')),
      input TEXT, status TEXT NOT NULL CHECK(status IN ('queued','running','completed','cancelled','failed','unknown')),
      output TEXT, error TEXT, model TEXT, provider TEXT, revision INTEGER,
      created INTEGER NOT NULL, updated INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS lead_turn_queue ON lead_turns(project_id,conversation,status,seq);
    CREATE UNIQUE INDEX IF NOT EXISTS one_running_lead ON lead_turns(project_id) WHERE status='running';
    -- Pasted images belong to exactly one turn, and through it to one project
    -- and conversation. The file name is never supplied by the browser. A
    -- retried turn points at the same stored files instead of copying them.
    CREATE TABLE IF NOT EXISTS lead_turn_images (
      turn_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      digest TEXT NOT NULL,
      model TEXT NOT NULL,
      PRIMARY KEY(turn_id, name)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_calls (
      id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE, trace TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS lead_calls_by_turn ON lead_calls(turn_id);
    CREATE TABLE IF NOT EXISTS lead_background_checks (
      turn_id TEXT PRIMARY KEY REFERENCES lead_turns(id) ON DELETE CASCADE,
      receipt TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_orders (
      id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE,
      conversation TEXT NOT NULL, task_key TEXT NOT NULL, revision INTEGER NOT NULL,
      spec TEXT NOT NULL, priority INTEGER NOT NULL, state TEXT NOT NULL
        CHECK(state IN ('suggested','queued','starting','sent','failed','withdrawn','unknown')),
      reason TEXT, retry TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      UNIQUE(conversation,task_key,revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_assessments (
      message_id TEXT PRIMARY KEY REFERENCES task_attempts(message_id) ON DELETE CASCADE,
      order_id TEXT UNIQUE NOT NULL REFERENCES lead_orders(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE,
      verdict TEXT NOT NULL CHECK(verdict IN ('accept','hold')),evidence TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS lead_orders_by_turn ON lead_orders(turn_id);
    CREATE INDEX IF NOT EXISTS lead_order_queue ON lead_orders(state,created);
    CREATE TABLE IF NOT EXISTS lead_proposals (
      id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE,
      order_id TEXT NOT NULL REFERENCES lead_orders(id) ON DELETE CASCADE, action TEXT NOT NULL,
      reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'suggested',
      UNIQUE(turn_id,order_id,action)
    ) STRICT;
    -- A provider trace is written before tool validation. Only this
    -- transactionally recorded effect makes a user turn unsafe to replay.
    CREATE TABLE IF NOT EXISTS lead_effects (
      turn_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE,
      order_id TEXT NOT NULL REFERENCES lead_orders(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK(action IN ('dispatch','cancel','archive')),
      PRIMARY KEY(turn_id,order_id,action)
    ) STRICT;
    INSERT OR IGNORE INTO lead_effects SELECT turn_id,id,'dispatch' FROM lead_orders WHERE revision=1;
    INSERT OR IGNORE INTO lead_effects SELECT turn_id,order_id,action FROM lead_proposals;
    CREATE TABLE IF NOT EXISTS lead_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      conversation TEXT NOT NULL, message_id TEXT NOT NULL,
      kind TEXT NOT NULL, order_id TEXT, created INTEGER NOT NULL,
      turn_id TEXT REFERENCES lead_turns(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS lead_inbox_queue ON lead_inbox(project_id,conversation,turn_id,seq);
    CREATE INDEX IF NOT EXISTS lead_inbox_by_turn ON lead_inbox(turn_id,seq);
    -- A user turn can bypass a long receipt backlog. Keep the last event
    -- before it as a durable batch boundary, even across a process restart.
    CREATE TABLE IF NOT EXISTS lead_report_boundaries (
      seq INTEGER PRIMARY KEY REFERENCES lead_inbox(seq) ON DELETE CASCADE
    ) STRICT;
    -- A deliberate re-summary reuses the original receipts, never the jobs.
    -- Each failed attempt may have only one successor, even across tabs.
    CREATE TABLE IF NOT EXISTS lead_report_retries (
      turn_id TEXT PRIMARY KEY REFERENCES lead_turns(id) ON DELETE CASCADE,
      previous_id TEXT UNIQUE NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES lead_turns(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_receipts (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL
    ) STRICT;

    -- The CLI receipt is written before execution. Even if the workbench
    -- exits before a UI notification, this event commits with the delivery.
    -- A resident acknowledgement only ends local waiting. It is not a
    -- cancellation report from the remote app. Preserve the CLI stop flow.
    DROP TRIGGER IF EXISTS lead_terminal;
    CREATE TRIGGER lead_terminal AFTER UPDATE OF delivery ON deliveries
    WHEN OLD.delivery<>NEW.delivery AND NEW.delivery IN ('answered','failed','cancelled','unknown','waiting_user')
      AND NOT (NEW.provider IN ('codex-desktop','antigravity') AND OLD.delivery='unknown' AND NEW.delivery='cancelled')
    BEGIN
      INSERT OR IGNORE INTO lead_inbox(event_id,project_id,conversation,message_id,kind,order_id,created)
        SELECT NEW.message_id||':'||NEW.delivery,t.project_id,t.conversation,NEW.message_id,NEW.delivery,o.id,
          CAST(unixepoch('subsec')*1000 AS INTEGER)
        FROM coordinator_requests c JOIN receipts r ON r.result_id=c.message_id
        JOIN lead_orders o ON o.id=r.request_id JOIN lead_turns t ON t.id=o.turn_id AND t.owner=c.coordinator_id
        WHERE c.message_id=NEW.message_id;
    END;
    CREATE INDEX IF NOT EXISTS receipts_by_result ON receipts(result_id);
    -- An approved desktop message may still be waiting locally while the
    -- member is offline. Withdraw that exact revision and its dependents
    -- in the revision transaction, including revisions from the team CLI.
    CREATE TRIGGER IF NOT EXISTS lead_withdraw_outdated AFTER UPDATE OF version ON project_tasks
    WHEN OLD.version<>NEW.version AND EXISTS (SELECT 1 FROM deliveries WHERE delivery='scheduled')
    BEGIN
      UPDATE deliveries SET delivery='withdrawn',error='任务或前置要求已修订，原派单已撤回，请重新核对。'
        WHERE delivery='scheduled' AND message_id IN (
          WITH RECURSIVE affected(conversation,task_key) AS (
            SELECT o.conversation,o.task_key FROM task_attempts a
              JOIN receipts r ON r.result_id=a.message_id JOIN lead_orders o ON o.id=r.request_id
              WHERE a.task_id=NEW.id AND a.attempt=NEW.attempt
            UNION
            SELECT o.conversation,o.task_key FROM affected p JOIN lead_orders o ON o.conversation=p.conversation
              JOIN json_each(o.spec,'$.after') dep ON dep.value=p.task_key
          )
          SELECT r.result_id FROM affected a JOIN lead_orders o USING (conversation,task_key)
            JOIN receipts r ON r.request_id=o.id
        );
    END;
    -- Next-turn model changes do not change the resource already in use.
    CREATE TABLE IF NOT EXISTS member_launch (
      message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id) ON DELETE CASCADE,
      model TEXT NOT NULL, effort TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS member_launch_new AFTER INSERT ON deliveries
    WHEN NEW.delivery='running' AND NEW.provider IN ('claude-cli','agy-cli','codex-cli')
    BEGIN
      INSERT OR IGNORE INTO member_launch
      SELECT m.id,x.model,x.effort FROM messages m JOIN cli_members x ON x.thread_id=m.thread_id
      WHERE m.id=NEW.message_id;
    END;
    CREATE TRIGGER IF NOT EXISTS member_launch_queue AFTER UPDATE OF delivery ON deliveries
    WHEN NEW.delivery='running' AND OLD.delivery<>'running' AND NEW.provider IN ('claude-cli','agy-cli','codex-cli')
    BEGIN
      INSERT OR IGNORE INTO member_launch
      SELECT m.id,x.model,x.effort FROM messages m JOIN cli_members x ON x.thread_id=m.thread_id
      WHERE m.id=NEW.message_id;
    END;
  `)
  installClarifications(db)
  installGuides(db)
  installWork(db)
}
