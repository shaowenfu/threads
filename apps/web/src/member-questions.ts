import type {DatabaseSync} from 'node:sqlite'

const current = `FROM member_questions q JOIN deliveries d ON d.message_id=q.run_id
  JOIN messages m ON m.id=d.message_id JOIN threads question_thread ON question_thread.id=m.thread_id
  JOIN child_bindings b ON b.thread_id=question_thread.id AND b.session_id=d.session_id AND b.provider=d.provider
  JOIN cli_members x ON x.thread_id=question_thread.id
  JOIN coordinators c ON c.project_id=question_thread.project_id AND c.session_id=x.coordinator_id
  LEFT JOIN coordinator_requests owner ON owner.message_id=d.message_id
  LEFT JOIN task_attempts a ON a.message_id=d.message_id LEFT JOIN project_tasks p ON p.id=a.task_id
  LEFT JOIN task_context ctx ON ctx.message_id=d.message_id
  WHERE question_thread.status='open' AND d.delivery='waiting_user' AND d.reply_id=q.message_id
    AND (owner.coordinator_id IS NULL OR owner.coordinator_id=c.session_id)
    AND a.version IS p.version AND a.attempt IS p.attempt AND ctx.version IS ctx.latest`

export const hasMemberQuestion = `EXISTS(SELECT 1 ${current} AND question_thread.id=t.id)`
export const memberQuestionNotice='成员等待用户在子会话直接回复。'
export const memberCompletionNotice='成员已在子会话完成后续，请打开成员会话核对交付。'
export const isUserQuestion=(text:string|undefined)=>!!text && /^【待回复】\s*\S/u.test(text.trimStart())

export function installMemberQuestions(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS member_questions (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES deliveries(message_id) ON DELETE CASCADE,
    report_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS member_questions_by_run ON member_questions(run_id);
  CREATE TABLE IF NOT EXISTS member_question_answers (
    message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES member_questions(message_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS member_answers_by_question ON member_question_answers(question_id);`)
}

export function memberQuestions(db:DatabaseSync) {
  const open=db.prepare(`SELECT q.run_id AS runId,q.message_id AS questionId,owner.coordinator_id IS NOT NULL AS assigned
    ${current} AND q.message_id=? AND m.project_id=? AND m.thread_id=? AND d.session_id=? AND d.provider=?`)
  const pending=db.prepare(`SELECT 1 FROM member_question_answers qa JOIN deliveries d ON d.message_id=qa.message_id
    WHERE qa.question_id=? AND d.delivery IN ('scheduled','running','unknown')`)
  const byThread=db.prepare(`SELECT 1 ${current} AND m.thread_id=? LIMIT 1`)
  const add=db.prepare('INSERT INTO member_questions(message_id,run_id) VALUES (?,?)')
  const link=db.prepare('INSERT INTO member_question_answers VALUES (?,?)')
  const report=db.prepare('UPDATE member_questions SET report_id=? WHERE message_id=?')
  const rows=db.prepare(`SELECT listed.message_id AS id,listed.report_id AS reportId,listed.run_id AS runId,original.provider,
    EXISTS(SELECT 1 ${current} AND q.message_id=listed.message_id)
      AND NOT EXISTS(SELECT 1 FROM member_question_answers qa JOIN deliveries answer ON answer.message_id=qa.message_id
        WHERE qa.question_id=listed.message_id AND answer.delivery IN ('scheduled','running','unknown')) AS active,
    (SELECT answer.reply_id FROM member_question_answers qa JOIN deliveries answer ON answer.message_id=qa.message_id
      WHERE qa.question_id=listed.message_id AND answer.delivery='answered' AND answer.reply_id IS NOT NULL
      ORDER BY answer.rowid DESC LIMIT 1) AS answerReplyId
    FROM member_questions listed JOIN deliveries original ON original.message_id=listed.run_id`)
  return {
    open:(id:string,projectId:string,threadId:string,sessionId:string,provider:string)=>
      open.get(id,projectId,threadId,sessionId,provider) as {runId:string;questionId:string;assigned:number}|undefined,
    pending:(id:string)=>!!pending.get(id),
    byThread:(id:string)=>!!byThread.get(id),
    add:(id:string,runId:string)=>add.run(id,runId),
    link:(id:string,questionId:string)=>link.run(id,questionId),
    report:(id:string,reportId:string)=>report.run(reportId,id),
    rows:()=>rows.all() as {id:string;runId:string;provider:string;reportId:string|null;active:number;answerReplyId:string|null}[],
  }
}
