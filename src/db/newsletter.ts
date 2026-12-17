// Newsletter issues and their delivery log. See migrations/0011_newsletter_sending.sql.

export type IssueStatus = 'draft' | 'sending' | 'sent' | 'stopped'
export type DeliveryStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'skipped'

export interface Issue {
  id: number
  subject: string
  preheader: string
  body_md: string
  status: IssueStatus
  html: string
  text: string
  last_error: string
  created_by: number | null
  created_at: number
  updated_at: number
  send_started_at: number | null
  send_finished_at: number | null
}

export interface Counts {
  total: number
  sent: number
  failed: number
  pending: number // queued or being sent right now
  skipped: number
}

export type IssueRow = Pick<Issue, 'id' | 'subject' | 'status' | 'last_error' | 'created_at' | 'updated_at' | 'send_started_at' | 'send_finished_at'> & Counts

export interface Delivery {
  id: number
  issue_id: number
  subscriber_id: number | null
  email: string | null // null once the subscriber was deleted
  status: DeliveryStatus
  attempts: number
  next_attempt_at: number
  detail: string
  updated_at: number
}

const COUNT_COLUMNS = `
  COUNT(d.id) AS total,
  COALESCE(SUM(d.status = 'sent'), 0) AS sent,
  COALESCE(SUM(d.status = 'failed'), 0) AS failed,
  COALESCE(SUM(d.status IN ('queued', 'sending')), 0) AS pending,
  COALESCE(SUM(d.status = 'skipped'), 0) AS skipped`

export async function listIssues(db: D1Database, limit = 100) {
  const { results } = await db
    .prepare(
      `SELECT i.id, i.subject, i.status, i.last_error, i.created_at, i.updated_at, i.send_started_at, i.send_finished_at, ${COUNT_COLUMNS}
       FROM newsletter_issues i LEFT JOIN newsletter_deliveries d ON d.issue_id = i.id
       GROUP BY i.id ORDER BY COALESCE(i.send_started_at, i.created_at) DESC LIMIT ?`,
    )
    .bind(limit)
    .all<IssueRow>()
  return results
}

export function getIssue(db: D1Database, id: number) {
  return db.prepare('SELECT * FROM newsletter_issues WHERE id = ?').bind(id).first<Issue>()
}

export async function issueCounts(db: D1Database, id: number): Promise<Counts> {
  const row = await db
    .prepare(`SELECT ${COUNT_COLUMNS} FROM newsletter_deliveries d WHERE d.issue_id = ?`)
    .bind(id)
    .first<Counts>()
  return row ?? { total: 0, sent: 0, failed: 0, pending: 0, skipped: 0 }
}

export async function createIssue(db: D1Database, authorId: number, v: { subject: string; preheader: string; body_md: string }) {
  const row = await db
    .prepare('INSERT INTO newsletter_issues (subject, preheader, body_md, created_by) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(v.subject, v.preheader, v.body_md, authorId)
    .first<{ id: number }>()
  return row!.id
}

/** Drafts only: once sending starts, the issue is frozen. */
export async function updateDraft(db: D1Database, id: number, v: { subject: string; preheader: string; body_md: string }) {
  const r = await db
    .prepare(`UPDATE newsletter_issues SET subject = ?, preheader = ?, body_md = ?, updated_at = unixepoch() WHERE id = ? AND status = 'draft'`)
    .bind(v.subject, v.preheader, v.body_md, id)
    .run()
  return r.meta.changes > 0
}

export async function deleteDraft(db: D1Database, id: number) {
  const r = await db.prepare(`DELETE FROM newsletter_issues WHERE id = ? AND status = 'draft'`).bind(id).run()
  return r.meta.changes > 0
}

/**
 * Freezes the email and queues one delivery per current subscriber, in one transaction.
 * `started` is false if the issue wasn't a draft any more (a double click, say).
 */
export async function startSending(db: D1Database, id: number, frozen: { html: string; text: string }, now: number) {
  const [update, insert] = await db.batch([
    db
      .prepare(
        `UPDATE newsletter_issues SET status = 'sending', html = ?, text = ?, last_error = '',
           send_started_at = ?, send_finished_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'draft'`,
      )
      .bind(frozen.html, frozen.text, now, now, id),
    db
      .prepare(
        `INSERT OR IGNORE INTO newsletter_deliveries (issue_id, subscriber_id, next_attempt_at, updated_at)
         SELECT ?, s.id, ?, ? FROM subscribers s
         WHERE s.status != 'unsubscribed'
           AND EXISTS (SELECT 1 FROM newsletter_issues WHERE id = ? AND status = 'sending' AND send_started_at = ?)`,
      )
      .bind(id, now, now, id, now),
  ])
  return { started: update!.meta.changes > 0, queued: insert!.meta.changes }
}

/** Everything not sent yet is skipped. Copies already handed to the mail server can't be recalled. */
export async function stopIssue(db: D1Database, id: number, now: number) {
  await db.batch([
    db
      .prepare(`UPDATE newsletter_deliveries SET status = 'skipped', detail = 'Stopped before it was sent', updated_at = ? WHERE issue_id = ? AND status = 'queued'`)
      .bind(now, id),
    db
      .prepare(`UPDATE newsletter_issues SET status = 'stopped', send_finished_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'`)
      .bind(now, now, id),
  ])
}

/** Puts failed deliveries back in the queue, as if new. Returns how many. */
export async function retryFailed(db: D1Database, id: number, now: number) {
  const [r] = await db.batch([
    db
      .prepare(`UPDATE newsletter_deliveries SET status = 'queued', attempts = 0, next_attempt_at = ?, detail = '', updated_at = ? WHERE issue_id = ? AND status = 'failed'`)
      .bind(now, now, id),
    db
      .prepare(
        `UPDATE newsletter_issues SET status = 'sending', last_error = '', send_finished_at = NULL, updated_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM newsletter_deliveries WHERE issue_id = ? AND status = 'queued')`,
      )
      .bind(now, id, id),
  ])
  return r!.meta.changes
}

export async function listDeliveries(db: D1Database, issueId: number, limit = 2000) {
  const { results } = await db
    .prepare(
      `SELECT d.*, s.email FROM newsletter_deliveries d LEFT JOIN subscribers s ON s.id = d.subscriber_id
       WHERE d.issue_id = ?
       ORDER BY CASE d.status WHEN 'failed' THEN 0 WHEN 'sending' THEN 1 WHEN 'queued' THEN 2 WHEN 'skipped' THEN 3 ELSE 4 END, d.id
       LIMIT ?`,
    )
    .bind(issueId, limit)
    .all<Delivery>()
  return results
}

// ---------- The sending queue (used by lib/sender.ts) ----------

export interface Claimed {
  id: number
  issue_id: number
  subscriber_id: number | null
  attempts: number
}

/** Atomically takes up to `limit` due deliveries, so two runs never send the same email. */
export async function claimDue(db: D1Database, now: number, limit: number, leaseSeconds: number) {
  const { results } = await db
    .prepare(
      `UPDATE newsletter_deliveries SET status = 'sending', attempts = attempts + 1, lease_until = ?, updated_at = ?
       WHERE id IN (
         SELECT id FROM newsletter_deliveries WHERE status = 'queued' AND next_attempt_at <= ? ORDER BY issue_id, id LIMIT ?
       )
       RETURNING id, issue_id, subscriber_id, attempts`,
    )
    .bind(now + leaseSeconds, now, now, limit)
    .all<Claimed>()
  return results
}

/**
 * A run that died mid-batch (crash, CPU limit) leaves rows in 'sending'. We can't know whether the mail
 * server got those, so they're marked failed with a note rather than silently sent twice.
 */
export async function failStale(db: D1Database, now: number) {
  await db
    .prepare(
      `UPDATE newsletter_deliveries SET status = 'failed', updated_at = ?,
         detail = 'Sending was interrupted. It may or may not have been delivered.'
       WHERE status = 'sending' AND lease_until < ?`,
    )
    .bind(now, now)
    .run()
}

export async function anyDue(db: D1Database, now: number) {
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM newsletter_deliveries
       WHERE (status = 'queued' AND next_attempt_at <= ?) OR (status = 'sending' AND lease_until < ?) LIMIT 1`,
    )
    .bind(now, now)
    .first()
  return !!row
}

export function markDelivery(db: D1Database, id: number, status: DeliveryStatus, detail: string, now: number, nextAttemptAt = 0) {
  return db
    .prepare('UPDATE newsletter_deliveries SET status = ?, detail = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?')
    .bind(status, detail.slice(0, 500), nextAttemptAt, now, id)
    .run()
}

/** Holds back the rest of an issue's queue after a problem that would hit every email (bad login, server down). */
export async function pauseIssue(db: D1Database, issueId: number, error: string, until: number, now: number) {
  await db.batch([
    db
      .prepare(`UPDATE newsletter_deliveries SET next_attempt_at = MAX(next_attempt_at, ?) WHERE issue_id = ? AND status = 'queued'`)
      .bind(until, issueId),
    db.prepare('UPDATE newsletter_issues SET last_error = ?, updated_at = ? WHERE id = ?').bind(error.slice(0, 500), now, issueId),
  ])
}

export function clearIssueError(db: D1Database, issueId: number) {
  return db.prepare(`UPDATE newsletter_issues SET last_error = '' WHERE id = ? AND last_error != ''`).bind(issueId).run()
}

/** Issues with nothing left to send are done. */
export async function finishIssues(db: D1Database, now: number) {
  await db
    .prepare(
      `UPDATE newsletter_issues SET status = 'sent', send_finished_at = ?, updated_at = ?
       WHERE status = 'sending' AND NOT EXISTS (
         SELECT 1 FROM newsletter_deliveries WHERE issue_id = newsletter_issues.id AND status IN ('queued', 'sending')
       )`,
    )
    .bind(now, now)
    .run()
}

export async function issuesById(db: D1Database, ids: number[]) {
  if (ids.length === 0) return new Map<number, Pick<Issue, 'id' | 'subject' | 'status' | 'html' | 'text'>>()
  const { results } = await db
    .prepare(`SELECT id, subject, status, html, text FROM newsletter_issues WHERE id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids)
    .all<Pick<Issue, 'id' | 'subject' | 'status' | 'html' | 'text'>>()
  return new Map(results.map((r) => [r.id, r]))
}

export async function subscribersById(db: D1Database, ids: number[]) {
  type Row = { id: number; email: string; token: string; status: string }
  if (ids.length === 0) return new Map<number, Row>()
  const { results } = await db
    .prepare(`SELECT id, email, token, status FROM subscribers WHERE id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids)
    .all<Row>()
  return new Map(results.map((r) => [r.id, r]))
}
