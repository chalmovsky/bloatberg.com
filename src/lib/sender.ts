// Sends queued newsletter deliveries over SMTP. Runs right after "Send" is pressed and then every
// minute from the cron trigger (wrangler.jsonc) until the queue is empty. Small batches keep each run
// well inside the Workers limits; claims are atomic, so overlapping runs never send the same email twice.

import { site } from '../config'
import type { Bindings } from '../env'
import {
  anyDue, claimDue, clearIssueError, failStale, finishIssues, issuesById, markDelivery, pauseIssue, subscribersById, type Claimed,
} from '../db/newsletter'
import { getMailSettings, mailMissing, type MailSettings } from '../db/settings'
import { nowSeconds } from './dates'
import { UNSUBSCRIBE_URL } from './email'
import { buildMessage } from './mime'
import { unseal } from './secrets'
import { SmtpError, SmtpSession, type SmtpConfig } from './smtp'

export const BATCH_SIZE = 20
const LEASE_SECONDS = 300
/** Tries per email, and the wait after each failed try (minutes). About a day in all, enough to ride out a daily quota. */
const MAX_ATTEMPTS = 6
const BACKOFF_MINUTES = [5, 15, 60, 180, 600]
/** This many failures in a row look like a problem with the server, not the addresses: pause the batch. */
const MAX_FAILS_IN_A_ROW = 5

type Env = Pick<Bindings, 'DB' | 'SITE_URL' | 'IP_HASH_SALT' | 'ENVIRONMENT'>

export type Transport = { settings: MailSettings; smtp: SmtpConfig; heloName: string }

/** The saved settings, ready to connect with, or what's wrong with them. */
export async function loadTransport(env: Env, settings?: MailSettings): Promise<Transport | { error: string }> {
  const s = settings ?? (await getMailSettings(env.DB))
  const missing = mailMissing(s)
  if (missing.length) return { error: `The mail server isn’t set up yet (missing: ${missing.join(', ')}). See Newsletter → Settings.` }
  if (s.security === 'none' && env.ENVIRONMENT !== 'development') {
    return { error: 'Unencrypted connections are only allowed for local testing. Choose SSL/TLS or STARTTLS.' }
  }
  let pass = ''
  if (s.passSealed) {
    if (!env.IP_HASH_SALT) return { error: 'IP_HASH_SALT isn’t set, so the saved password can’t be decrypted.' }
    const p = await unseal(env.IP_HASH_SALT, s.passSealed)
    if (p === null) return { error: 'The saved password can’t be read anymore (the site’s secret key changed). Enter it again in Settings.' }
    pass = p
  }
  return {
    settings: s,
    smtp: { host: s.host, port: s.port, security: s.security, user: s.user, pass },
    heloName: new URL(env.SITE_URL).hostname,
  }
}

export function unsubscribeUrl(siteUrl: string, token: string) {
  return `${siteUrl.replace(/\/$/, '')}/newsletter/unsubscribe?t=${encodeURIComponent(token)}`
}

/** One reader's copy: their unsubscribe link in the body and in the List-Unsubscribe headers (one-click, RFC 8058). */
export function messageFor(
  t: Transport,
  email: { subject: string; html: string; text: string },
  to: string,
  unsubUrl: string,
) {
  const host = new URL(unsubUrl).hostname
  return buildMessage({
    from: { email: t.settings.fromEmail, name: t.settings.fromName },
    to,
    replyTo: t.settings.replyTo || undefined,
    subject: email.subject,
    html: email.html.replaceAll(UNSUBSCRIBE_URL, unsubUrl.replace(/&/g, '&amp;')),
    text: email.text.replaceAll(UNSUBSCRIBE_URL, unsubUrl),
    headers: {
      'List-Unsubscribe': `<${unsubUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'List-Id': `${site.newsletter} <newsletter.${host}>`,
    },
  })
}

/** Connects, logs in and disconnects, to check the settings. */
export async function checkConnection(env: Env, settings?: MailSettings) {
  const t = await loadTransport(env, settings)
  if ('error' in t) return { ok: false as const, error: t.error }
  try {
    const session = await SmtpSession.open(t.smtp, { heloName: t.heloName })
    const greeting = session.greeting
    await session.close()
    return { ok: true as const, detail: greeting, loggedIn: !!t.smtp.user }
  } catch (err) {
    return { ok: false as const, error: (err as Error).message }
  }
}

/** Sends one copy to `to` (test emails). Returns the server's answer. */
export async function sendOne(env: Env, email: { subject: string; html: string; text: string }, to: string) {
  const t = await loadTransport(env)
  if ('error' in t) return { ok: false as const, error: t.error }
  let session: SmtpSession | undefined
  try {
    session = await SmtpSession.open(t.smtp, { heloName: t.heloName })
    const data = messageFor(t, email, to, unsubscribeUrl(env.SITE_URL, 'test'))
    const reply = await session.send(t.settings.fromEmail, to, data)
    return { ok: true as const, detail: reply }
  } catch (err) {
    return { ok: false as const, error: (err as Error).message }
  } finally {
    await session?.close()
  }
}

// ---------- The queue ----------

async function retryOrFail(db: D1Database, row: Claimed, message: string, now: number) {
  if (row.attempts >= MAX_ATTEMPTS) {
    await markDelivery(db, row.id, 'failed', `Gave up after ${row.attempts} tries. ${message}`, now)
  } else {
    const wait = BACKOFF_MINUTES[Math.min(row.attempts, BACKOFF_MINUTES.length) - 1]! * 60
    await markDelivery(db, row.id, 'queued', `Try ${row.attempts} didn’t go through; trying again. ${message}`, now, now + wait)
  }
}

/** A problem that would hit every email (can't connect, login refused…): put these back and pause their issues. */
async function holdBack(db: D1Database, rows: Claimed[], message: string, now: number) {
  for (const row of rows) await retryOrFail(db, row, message, now)
  const attempts = Math.max(...rows.map((r) => r.attempts))
  const wait = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length) - 1]! * 60
  for (const issueId of new Set(rows.map((r) => r.issue_id))) await pauseIssue(db, issueId, message, now + wait, now)
}

export interface RunResult {
  claimed: number
  sent: number
  failed: number
  retrying: number
  skipped: number
  error?: string
}

/** Sends one batch of whatever is due. Cheap when there's nothing to do. */
export async function processQueue(env: Env): Promise<RunResult> {
  const db = env.DB
  const result: RunResult = { claimed: 0, sent: 0, failed: 0, retrying: 0, skipped: 0 }
  const now = nowSeconds()
  if (!(await anyDue(db, now))) return result

  await failStale(db, now)
  const claimed = await claimDue(db, now, BATCH_SIZE, LEASE_SECONDS)
  result.claimed = claimed.length
  if (claimed.length === 0) {
    await finishIssues(db, now)
    return result
  }

  const t = await loadTransport(env)
  if ('error' in t) {
    await holdBack(db, claimed, t.error, now)
    return { ...result, retrying: claimed.length, error: t.error }
  }

  const [issues, subs] = await Promise.all([
    issuesById(db, [...new Set(claimed.map((r) => r.issue_id))]),
    subscribersById(db, claimed.flatMap((r) => (r.subscriber_id ? [r.subscriber_id] : []))),
  ])

  let session: SmtpSession
  try {
    session = await SmtpSession.open(t.smtp, { heloName: t.heloName })
  } catch (err) {
    const message = (err as Error).message
    await holdBack(db, claimed, message, now)
    return { ...result, retrying: claimed.length, error: message }
  }

  let failsInARow = 0
  const succeeded = new Set<number>()
  const held = new Set<number>() // issues paused during this run keep their error
  try {
    for (let i = 0; i < claimed.length; i++) {
      const row = claimed[i]!
      const issue = issues.get(row.issue_id)
      const sub = row.subscriber_id ? subs.get(row.subscriber_id) : undefined
      const skip = !issue || issue.status === 'stopped' ? 'Stopped before it was sent'
        : !sub ? 'The subscriber was deleted before it was sent'
        : sub.status === 'unsubscribed' ? 'Unsubscribed before it was sent'
        : ''
      if (skip) {
        await markDelivery(db, row.id, 'skipped', skip, nowSeconds())
        result.skipped++
        continue
      }

      try {
        const data = messageFor(t, issue!, sub!.email, unsubscribeUrl(env.SITE_URL, sub!.token))
        const reply = await session.send(t.settings.fromEmail, sub!.email, data)
        await markDelivery(db, row.id, 'sent', reply, nowSeconds())
        result.sent++
        succeeded.add(row.issue_id)
        failsInARow = 0
      } catch (err) {
        const e = err instanceof SmtpError ? err : new SmtpError((err as Error).message, 0, 'send')
        // The connection broke, or the server refused the sender: nothing else in this batch will work either.
        if (e.code === 0 || e.stage === 'MAIL FROM') {
          for (const r of claimed.slice(i)) held.add(r.issue_id)
          await holdBack(db, claimed.slice(i), e.message, nowSeconds())
          result.retrying += claimed.length - i
          result.error = e.message
          break
        }
        if (e.transient) {
          await retryOrFail(db, row, e.message, nowSeconds())
          if (row.attempts >= MAX_ATTEMPTS) result.failed++
          else result.retrying++
        } else {
          await markDelivery(db, row.id, 'failed', e.message, nowSeconds())
          result.failed++
        }
        failsInARow++
        const rest = claimed.slice(i + 1)
        let stop = failsInARow >= MAX_FAILS_IN_A_ROW ? `Paused after ${failsInARow} failures in a row. Last one: ${e.message}` : ''
        if (!stop) {
          try {
            await session.reset()
          } catch (resetErr) {
            stop = (resetErr as Error).message
          }
        }
        if (stop) {
          for (const r of rest) held.add(r.issue_id)
          if (rest.length) await holdBack(db, rest, stop, nowSeconds())
          result.retrying += rest.length
          result.error = stop
          break
        }
      }
    }
  } finally {
    await session.close()
  }

  for (const issueId of succeeded) if (!held.has(issueId)) await clearIssueError(db, issueId)
  await finishIssues(db, nowSeconds())
  return result
}
