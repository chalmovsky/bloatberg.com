// CMS → Newsletter (owner only): write issues, send them to every subscriber, see what went out,
// and set up the mail server. Mounted at /admin/newsletter, behind the admin middleware.

import { Hono, type Context } from 'hono'
import { site } from '../config'
import { listMostRead } from '../db/articles'
import {
  createIssue, deleteDraft, getIssue, issueCounts, listDeliveries, listIssues, retryFailed, startSending, stopIssue, updateDraft,
  finishIssues,
} from '../db/newsletter'
import { getMailSettings, isSecurity, mailMissing, saveMailSettings, type MailSettings } from '../db/settings'
import { isEmail, normalizeEmail, subscriberCounts } from '../db/subscribers'
import type { AppEnv } from '../env'
import { nowSeconds } from '../lib/dates'
import { UNSUBSCRIBE_URL, renderEmail, topStoriesMarkdown } from '../lib/email'
import { seal, unseal } from '../lib/secrets'
import { checkConnection, processQueue, sendOne } from '../lib/sender'
import { IssueEditor, IssueReport, IssuesPage, MailSettingsPage, type IssueValues } from '../views/pages/admin/Newsletter'

type C = Context<AppEnv>

export const newsletterAdmin = new Hono<AppEnv>()

newsletterAdmin.use('*', async (c, next) => {
  if (c.get('author').role !== 'owner') return c.redirect('/admin?msg=forbidden', 303)
  await next()
})

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '')
const oneLine = (v: unknown, max: number) => str(v, max).replace(/\s+/g, ' ')
const msgOf = (c: C) => c.req.query('msg')
const activeCount = async (db: D1Database) => {
  const n = await subscriberCounts(db)
  return n.pending + n.confirmed
}
/** Where test emails go unless you type another address. */
const defaultTestTo = (c: C) => (c.env.OWNER_EMAIL || c.get('author').email).trim().toLowerCase()

/** Keeps the sender going after the response is sent; the cron trigger picks up whatever's left. */
const kick = (c: C) => c.executionCtx.waitUntil(processQueue(c.env).catch((err) => console.error('newsletter send', err)))

/** For previews: links open in a new tab, and the unsubscribe link goes nowhere. */
const forPreview = (html: string) => html.replace('<head>', '<head>\n<base target="_blank">').replaceAll(UNSUBSCRIBE_URL, '#')

// ---------- Issues ----------

newsletterAdmin.get('/', async (c) => {
  const db = c.env.DB
  const [issues, subscribers, settings] = await Promise.all([listIssues(db), activeCount(db), getMailSettings(db)])
  return c.html(
    <IssuesPage author={c.get('author')} issues={issues} subscribers={subscribers} missing={mailMissing(settings)}
      service={settings.service} msg={msgOf(c)} />,
  )
})

/** A new issue starts with the week's five most-read stories. */
newsletterAdmin.post('/issues', async (c) => {
  const top = await listMostRead(c.env.DB, c.env.SITE_URL, 5, 7)
  const id = await createIssue(c.env.DB, c.get('author').id, {
    subject: top[0] ? `${site.newsletter}: ${top[0].title}`.slice(0, 200) : site.newsletter,
    preheader: top[1] ? `Plus: ${top[1].title}`.slice(0, 200) : '',
    body_md: topStoriesMarkdown(top, c.env.SITE_URL),
  })
  return c.redirect(`/admin/newsletter/${id}`, 303)
})

async function editorPage(c: C, issueId: number, v?: IssueValues, flash?: { kind: 'ok' | 'err'; text: string }, testTo?: string) {
  const db = c.env.DB
  const [issue, subscribers, settings] = await Promise.all([getIssue(db, issueId), activeCount(db), getMailSettings(db)])
  if (!issue) return c.notFound()
  return c.html(
    <IssueEditor author={c.get('author')} issue={issue} values={v ?? issue} subscribers={subscribers} missing={mailMissing(settings)}
      testTo={testTo ?? defaultTestTo(c)} flash={flash} msg={msgOf(c)} />,
    flash?.kind === 'err' ? 422 : 200,
  )
}

newsletterAdmin.get('/:id{[0-9]+}', async (c) => {
  const db = c.env.DB
  const id = Number(c.req.param('id'))
  const issue = await getIssue(db, id)
  if (!issue) return c.notFound()
  if (issue.status === 'draft') return editorPage(c, id)
  const [counts, deliveries] = await Promise.all([issueCounts(db, id), listDeliveries(db, id)])
  return c.html(<IssueReport author={c.get('author')} issue={issue} counts={counts} deliveries={deliveries} msg={msgOf(c)} />)
})

/** The email exactly as it goes out (drafts: as it would). */
newsletterAdmin.get('/:id{[0-9]+}/email.html', async (c) => {
  const issue = await getIssue(c.env.DB, Number(c.req.param('id')))
  if (!issue) return c.notFound()
  const html = issue.status === 'draft' ? renderEmail(issue, c.env.SITE_URL, nowSeconds()).html : issue.html
  return c.html(forPreview(html))
})

/** Live preview while typing (public/admin/newsletter.js). */
newsletterAdmin.post('/preview', async (c) => {
  const body = await c.req.json<Partial<IssueValues>>().catch(() => ({}) as Partial<IssueValues>)
  const v = { subject: oneLine(body.subject, 200), preheader: oneLine(body.preheader, 200), body_md: str(body.body_md, 100_000) }
  return c.html(forPreview(renderEmail(v, c.env.SITE_URL, nowSeconds()).html))
})

newsletterAdmin.post('/:id{[0-9]+}', async (c) => {
  const db = c.env.DB
  const id = Number(c.req.param('id'))
  const issue = await getIssue(db, id)
  if (!issue) return c.notFound()
  if (issue.status !== 'draft') return c.redirect(`/admin/newsletter/${id}?msg=not-draft`, 303)

  const form = await c.req.parseBody()
  const intent = str(form.intent, 10)
  const v: IssueValues = { subject: oneLine(form.subject, 200), preheader: oneLine(form.preheader, 200), body_md: str(form.body_md, 100_000) }
  if (intent === 'top5') {
    const top = topStoriesMarkdown(await listMostRead(db, c.env.SITE_URL, 5, 7), c.env.SITE_URL)
    v.body_md = v.body_md ? `${v.body_md.trimEnd()}\n\n${top}` : top
  }
  await updateDraft(db, id, v)
  const now = nowSeconds()

  if (intent === 'test') {
    const to = normalizeEmail(str(form.test_to, 254))
    if (!isEmail(to)) return editorPage(c, id, v, { kind: 'err', text: 'Enter the address to send the test to.' }, to)
    if (!v.subject || !v.body_md.trim()) return editorPage(c, id, v, { kind: 'err', text: 'Add a subject and some text first.' }, to)
    const email = renderEmail(v, c.env.SITE_URL, now)
    const r = await sendOne(c.env, { subject: `[Test] ${v.subject}`, ...email }, to)
    return editorPage(c, id, v, r.ok
      ? { kind: 'ok', text: `Test sent to ${to}. The mail server answered: ${r.detail}` }
      : { kind: 'err', text: `The test didn’t go out. ${r.error}` }, to)
  }

  if (intent === 'send') {
    if (!v.subject || !v.body_md.trim()) return c.redirect(`/admin/newsletter/${id}?msg=issue-empty`, 303)
    const [settings, subscribers] = await Promise.all([getMailSettings(db), activeCount(db)])
    if (mailMissing(settings).length) return c.redirect(`/admin/newsletter/${id}?msg=mail-not-ready`, 303)
    if (subscribers === 0) return c.redirect(`/admin/newsletter/${id}?msg=no-subscribers`, 303)
    const { started, queued } = await startSending(db, id, renderEmail(v, c.env.SITE_URL, now), now)
    if (!started) return c.redirect(`/admin/newsletter/${id}?msg=not-draft`, 303)
    if (queued === 0) await finishIssues(db, now)
    else kick(c)
    return c.redirect(`/admin/newsletter/${id}?msg=issue-sending`, 303)
  }

  return c.redirect(`/admin/newsletter/${id}?msg=issue-saved`, 303)
})

newsletterAdmin.post('/:id{[0-9]+}/delete', async (c) => {
  const id = Number(c.req.param('id'))
  if (!(await deleteDraft(c.env.DB, id))) return c.redirect(`/admin/newsletter/${id}?msg=not-draft`, 303)
  return c.redirect('/admin/newsletter?msg=issue-deleted', 303)
})

newsletterAdmin.post('/:id{[0-9]+}/stop', async (c) => {
  const id = Number(c.req.param('id'))
  await stopIssue(c.env.DB, id, nowSeconds())
  return c.redirect(`/admin/newsletter/${id}?msg=issue-stopped`, 303)
})

newsletterAdmin.post('/:id{[0-9]+}/retry', async (c) => {
  const id = Number(c.req.param('id'))
  if ((await retryFailed(c.env.DB, id, nowSeconds())) > 0) kick(c)
  return c.redirect(`/admin/newsletter/${id}?msg=retrying`, 303)
})

// ---------- Settings ----------

async function settingsPage(c: C, s?: MailSettings, flash?: { kind: 'ok' | 'err'; text: string }, testTo?: string) {
  const db = c.env.DB
  const [saved, subscribers] = await Promise.all([getMailSettings(db), activeCount(db)])
  const shown = s ?? saved
  const passUnreadable = !!saved.passSealed && (!c.env.IP_HASH_SALT || (await unseal(c.env.IP_HASH_SALT, saved.passSealed)) === null)
  return c.html(
    <MailSettingsPage author={c.get('author')} s={shown} hasPass={!!saved.passSealed} passUnreadable={passUnreadable}
      missing={mailMissing(saved)} subscribers={subscribers} isDev={c.env.ENVIRONMENT === 'development'}
      testTo={testTo ?? defaultTestTo(c)} flash={flash} msg={msgOf(c)} />,
    flash?.kind === 'err' ? 422 : 200,
  )
}

newsletterAdmin.get('/settings', (c) => settingsPage(c))

/** Validates and saves the posted settings. Returns what was saved, or an error (nothing saved). */
async function saveSettings(c: C, form: Record<string, unknown>): Promise<{ s: MailSettings; error?: string }> {
  const cur = await getMailSettings(c.env.DB)
  const port = Number(str(form.port, 5))
  const security = str(form.security, 10)
  const s: MailSettings = {
    fromName: oneLine(form.from_name, 100) || site.newsletter,
    fromEmail: normalizeEmail(str(form.from_email, 254)),
    replyTo: normalizeEmail(str(form.reply_to, 254)),
    host: str(form.host, 253).toLowerCase(),
    port: Number.isInteger(port) ? port : 0,
    security: isSecurity(security) ? security : 'tls',
    user: str(form.user, 254),
    passSealed: cur.passSealed,
    service: oneLine(form.service, 60),
  }
  const fail = (error: string) => ({ s, error })
  if (s.fromEmail && !isEmail(s.fromEmail)) return fail('The from address doesn’t look like an email address.')
  if (s.replyTo && !isEmail(s.replyTo)) return fail('The reply-to address doesn’t look like an email address.')
  if (s.host && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(s.host)) return fail('The host should look like smtp.example.com.')
  if (s.port < 1 || s.port > 65535) return fail('The port should be a number like 465 or 587.')
  if (s.port === 25) return fail('Port 25 is blocked on Cloudflare. Use 465 (SSL/TLS) or 587 (STARTTLS).')
  if (s.security === 'none' && c.env.ENVIRONMENT !== 'development') return fail('Choose SSL/TLS or STARTTLS. Unencrypted is only for local testing.')

  const pass = typeof form.pass === 'string' ? form.pass.trim() : ''
  if (pass) {
    if (!c.env.IP_HASH_SALT) return fail('IP_HASH_SALT isn’t set, so the password can’t be stored safely.')
    s.passSealed = await seal(c.env.IP_HASH_SALT, pass.slice(0, 500))
  }
  await saveMailSettings(c.env.DB, s)
  return { s }
}

newsletterAdmin.post('/settings', async (c) => {
  const { s, error } = await saveSettings(c, await c.req.parseBody())
  if (error) return settingsPage(c, s, { kind: 'err', text: error })
  return c.redirect('/admin/newsletter/settings?msg=mail-saved', 303)
})

newsletterAdmin.post('/settings/check', async (c) => {
  const { s, error } = await saveSettings(c, await c.req.parseBody())
  if (error) return settingsPage(c, s, { kind: 'err', text: error })
  const r = await checkConnection(c.env)
  return settingsPage(c, undefined, r.ok
    ? { kind: 'ok', text: `Saved. Connected${r.loggedIn ? ' and logged in' : ''}. The server said: ${r.detail}` }
    : { kind: 'err', text: `Saved, but the connection didn’t work. ${r.error}` })
})

newsletterAdmin.post('/settings/test', async (c) => {
  const form = await c.req.parseBody()
  const to = normalizeEmail(str(form.test_to, 254))
  const { s, error } = await saveSettings(c, form)
  if (error) return settingsPage(c, s, { kind: 'err', text: error }, to)
  if (!isEmail(to)) return settingsPage(c, undefined, { kind: 'err', text: 'Saved. Enter the address to send the test to.' }, to)
  const email = renderEmail(
    {
      subject: `[Test] ${site.newsletter} is set up`,
      preheader: 'If you can read this, sending works.',
      body_md: `This is a test from the ${site.name} CMS.\n\nIf you can read this, ${site.newsletter} can be sent. Nothing else to do.`,
    },
    c.env.SITE_URL,
    nowSeconds(),
  )
  const r = await sendOne(c.env, { subject: `[Test] ${site.newsletter} is set up`, ...email }, to)
  return settingsPage(c, undefined, r.ok
    ? { kind: 'ok', text: `Saved. Test sent to ${to}. The mail server answered: ${r.detail}` }
    : { kind: 'err', text: `Saved, but the test didn’t go out. ${r.error}` }, to)
})
