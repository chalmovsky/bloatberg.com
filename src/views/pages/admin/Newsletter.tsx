import { site } from '../../../config'
import type { Author } from '../../../db/authors'
import type { Counts, Delivery, Issue, IssueRow } from '../../../db/newsletter'
import type { MailSettings, Security } from '../../../db/settings'
import { dateTimeET, shortDate } from '../../../lib/dates'
import { AdminLayout, Flash, Notice } from '../../AdminLayout'

const fmt = (n: number) => n.toLocaleString('en-US')
const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0)

export function NewsletterTabs({ active, subscribers }: { active: 'issues' | 'subscribers' | 'settings'; subscribers?: number }) {
  const tab = (key: typeof active, href: string, label: string, n?: number) => (
    <a href={href} class={active === key ? 'active' : undefined}>
      {label}{n !== undefined && <> <span class="tab-count">{fmt(n)}</span></>}
    </a>
  )
  return (
    <nav class="tabs">
      {tab('issues', '/admin/newsletter', 'Issues')}
      {tab('subscribers', '/admin/subscribers', 'Subscribers', subscribers)}
      {tab('settings', '/admin/newsletter/settings', 'Settings')}
    </nav>
  )
}

const STATUS: Record<Issue['status'], [string, string]> = {
  draft: ['Draft', 'status-draft'],
  sending: ['Sending', 'status-sending'],
  sent: ['Sent', 'status-published'],
  stopped: ['Stopped', 'status-stopped'],
}
const IssueStatus = ({ status }: { status: Issue['status'] }) => <span class={`status ${STATUS[status][1]}`}>{STATUS[status][0]}</span>

/** Sent / failed / waiting / skipped as one bar. */
function Progress({ c }: { c: Counts }) {
  if (!c.total) return null
  const seg = (n: number, cls: string, label: string) =>
    n > 0 && <span class={cls} style={`width:${(n / c.total) * 100}%`} title={`${fmt(n)} ${label}`}></span>
  return (
    <div class="progress" role="img" aria-label={`${fmt(c.sent)} of ${fmt(c.total)} sent`}>
      {seg(c.sent, 'p-sent', 'sent')}
      {seg(c.failed, 'p-failed', 'failed')}
      {seg(c.pending, 'p-pending', 'waiting')}
      {seg(c.skipped, 'p-skipped', 'skipped')}
    </div>
  )
}

function NotReady({ missing }: { missing: string[] }) {
  if (missing.length === 0) return null
  return (
    <div class="notice notice-err" role="status">
      Sending isn’t set up yet. Add the {missing.join(', ')} in <a href="/admin/newsletter/settings">Settings</a>.
    </div>
  )
}

// ---------- The list ----------

export function IssuesPage({ author, issues, subscribers, missing, service, msg }: {
  author: Author
  issues: IssueRow[]
  subscribers: number
  missing: string[]
  service: string
  msg?: string
}) {
  return (
    <AdminLayout title="Newsletter" author={author} active="newsletter" script>
      <div class="admin-head">
        <div>
          <h1>{site.newsletter}</h1>
          <p class="admin-sub">
            {fmt(subscribers)} {subscribers === 1 ? 'subscriber' : 'subscribers'}
            {missing.length === 0 && service ? ` · Sent through ${service}` : ''}
          </p>
        </div>
        <form method="post" action="/admin/newsletter/issues">
          <button type="submit" class="btn">New issue</button>
        </form>
      </div>
      <NewsletterTabs active="issues" subscribers={subscribers} />
      <Notice msg={msg} />
      <NotReady missing={missing} />
      {issues.length === 0 ? (
        <p class="empty">No issues yet. <strong>New issue</strong> starts one with this week’s five most-read stories.</p>
      ) : (
        <div class="table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>Subject</th>
                <th>Status</th>
                <th>Date</th>
                <th>Sent</th>
                <th class="num">Failed</th>
              </tr>
            </thead>
            <tbody>
              {issues.map((i) => (
                <tr>
                  <td class="col-title">
                    <a href={`/admin/newsletter/${i.id}`}>{i.subject || 'Untitled'}</a>
                    {i.status === 'sending' && i.last_error && <p class="nl-row-err">Paused: {i.last_error}</p>}
                  </td>
                  <td><IssueStatus status={i.status} /></td>
                  <td class="col-date">{shortDate(i.send_started_at ?? i.updated_at)}</td>
                  <td class="nl-col-sent">
                    {i.total > 0 ? (
                      <>
                        <span>{fmt(i.sent)} of {fmt(i.total)}</span>
                        <Progress c={i} />
                      </>
                    ) : (
                      <span class="muted">—</span>
                    )}
                  </td>
                  <td class={`num${i.failed ? ' nl-failed' : ''}`}>{i.total > 0 ? fmt(i.failed) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AdminLayout>
  )
}

// ---------- Writing an issue ----------

export interface IssueValues {
  subject: string
  preheader: string
  body_md: string
}

export function IssueEditor({ author, issue, values: v, subscribers, missing, testTo, flash, msg }: {
  author: Author
  issue: Issue
  values: IssueValues
  subscribers: number
  missing: string[]
  testTo: string
  flash?: { kind: 'ok' | 'err'; text: string }
  msg?: string
}) {
  const ready = missing.length === 0
  const canSend = ready && subscribers > 0
  return (
    <AdminLayout title={`Newsletter: ${v.subject || 'Untitled'}`} author={author} active="newsletter" script="newsletter">
      <form class="editor nl-editor" method="post" action={`/admin/newsletter/${issue.id}`} id="nl-form" data-preview="/admin/newsletter/preview">
        <div class="editor-status">
          <a href="/admin/newsletter" class="back">← All issues</a>
          <IssueStatus status={issue.status} />
          <span class="muted">Last saved {dateTimeET(issue.updated_at)}</span>
        </div>
        <Notice msg={msg} />
        <Flash kind={flash?.kind ?? 'ok'} text={flash?.text} />
        <NotReady missing={missing} />

        <label class="field">
          <span class="field-label">Subject</span>
          <input type="text" name="subject" id="nl-subject" class="field-subject" value={v.subject} maxlength={200} required
            placeholder={`${site.newsletter}: …`} />
        </label>
        <label class="field">
          <span class="field-label">Preview text <span class="muted">— shown after the subject in most inboxes</span></span>
          <input type="text" name="preheader" id="nl-preheader" value={v.preheader} maxlength={200} placeholder="Optional" />
        </label>

        <div class="field-body">
          <div class="body-pane">
            <div class="pane-head">
              <span class="field-label">Body</span>
              <span class="muted">Markdown</span>
            </div>
            <div class="insert-bar">
              <span class="muted">Insert:</span>
              <button type="submit" name="intent" value="top5" formnovalidate title="Adds the five most-read stories of the last 7 days at the end">
                This week’s top 5
              </button>
            </div>
            <textarea name="body_md" id="nl-body" class="field-md" placeholder="Write the issue in Markdown…" spellcheck>{v.body_md}</textarea>
          </div>
          <div class="body-pane">
            <div class="pane-head">
              <span class="field-label">Email preview</span>
              <span class="muted" id="nl-preview-state"></span>
            </div>
            <iframe class="email-frame" id="nl-preview" title="Email preview" src={`/admin/newsletter/${issue.id}/email.html`}
              sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"></iframe>
          </div>
        </div>

        <div class="editor-actions">
          <div class="editor-actions-inner">
            <button type="submit" name="intent" value="save" class="btn btn-secondary">Save draft</button>
            <span class="nl-test">
              <label class="visually-hidden" for="nl-test-to">Send a test to</label>
              <input type="email" name="test_to" id="nl-test-to" value={testTo} placeholder="you@example.com" />
              <button type="submit" name="intent" value="test" class="btn btn-ghost" disabled={!ready}>Send test</button>
            </span>
            <button type="submit" name="intent" value="send" class="btn" disabled={!canSend}
              data-confirm={`Send this issue to ${fmt(subscribers)} ${subscribers === 1 ? 'subscriber' : 'subscribers'} now? It can’t be unsent.`}>
              Send to {fmt(subscribers)} {subscribers === 1 ? 'subscriber' : 'subscribers'}
            </button>
            <button type="submit" class="btn btn-danger" formaction={`/admin/newsletter/${issue.id}/delete`} formnovalidate
              data-confirm="Delete this draft?">
              Delete
            </button>
          </div>
        </div>
      </form>
    </AdminLayout>
  )
}

// ---------- How a send went ----------

const DELIVERY: Record<Delivery['status'], [string, string]> = {
  queued: ['Waiting', 'status-draft'],
  sending: ['Sending', 'status-sending'],
  sent: ['Sent', 'status-published'],
  failed: ['Failed', 'status-failed'],
  skipped: ['Skipped', 'status-stopped'],
}

export function IssueReport({ author, issue, counts: c, deliveries, msg }: {
  author: Author
  issue: Issue
  counts: Counts
  deliveries: Delivery[]
  msg?: string
}) {
  const sending = issue.status === 'sending'
  return (
    <AdminLayout title={`Newsletter: ${issue.subject}`} author={author} active="newsletter" script refresh={sending ? 10 : undefined}>
      <p class="crumbs"><a href="/admin/newsletter">← All issues</a></p>
      <div class="admin-head">
        <div>
          <h1 class="stats-title">{issue.subject}</h1>
          <p class="admin-sub">
            <IssueStatus status={issue.status} />
            {issue.send_started_at && <> · Started {dateTimeET(issue.send_started_at)}</>}
            {issue.send_finished_at && <> · Finished {dateTimeET(issue.send_finished_at)}</>}
            {' · '}<a href={`/admin/newsletter/${issue.id}/email.html`} target="_blank">View the email</a>
          </p>
        </div>
        <div class="nl-report-actions">
          {c.failed > 0 && !sending && (
            <form method="post" action={`/admin/newsletter/${issue.id}/retry`}>
              <button type="submit" class="btn btn-secondary">Retry {fmt(c.failed)} failed</button>
            </form>
          )}
          {sending && (
            <form method="post" action={`/admin/newsletter/${issue.id}/stop`}>
              <button type="submit" class="btn btn-ghost" data-confirm="Stop sending? Emails already sent stay sent; the rest are skipped.">
                Stop sending
              </button>
            </form>
          )}
        </div>
      </div>
      <Notice msg={msg} />
      {sending && issue.last_error && (
        <div class="notice notice-err" role="status">
          Sending is paused: {issue.last_error}{/[.!?]$/.test(issue.last_error) ? '' : '.'} It will try again by itself.{' '}
          <a href="/admin/newsletter/settings">Check the settings</a>.
        </div>
      )}

      <div class="kpis">
        <div class="kpi">
          <p class="kpi-label">Recipients</p>
          <p class="kpi-value">{fmt(c.total)}</p>
          <p class="kpi-delta">Subscribers when sending started</p>
        </div>
        <div class="kpi">
          <p class="kpi-label">Sent</p>
          <p class="kpi-value">{fmt(c.sent)}</p>
          <p class="kpi-delta">{pct(c.sent, c.total)}% accepted by the mail service</p>
        </div>
        <div class="kpi">
          <p class="kpi-label">Failed</p>
          <p class={`kpi-value${c.failed ? ' nl-failed' : ''}`}>{fmt(c.failed)}</p>
          <p class="kpi-delta">{c.failed ? 'See the reasons below' : 'None'}</p>
        </div>
        <div class="kpi">
          <p class="kpi-label">{sending ? 'Still to send' : 'Skipped'}</p>
          <p class="kpi-value">{fmt(sending ? c.pending : c.skipped)}</p>
          <p class="kpi-delta">{sending ? `${fmt(c.skipped)} skipped` : 'Unsubscribed, deleted or stopped'}</p>
        </div>
      </div>
      <Progress c={c} />
      <p class="muted nl-note">
        “Sent” means the mail service accepted the email for delivery. Opens and clicks aren’t tracked.
      </p>

      <div class="table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Status</th>
              <th>Updated</th>
              <th class="num">Tries</th>
              <th>Mail server’s answer</th>
            </tr>
          </thead>
          <tbody>
            {deliveries.map((d) => (
              <tr>
                <td>{d.email ?? <span class="muted">Deleted subscriber</span>}</td>
                <td><span class={`status ${DELIVERY[d.status][1]}`}>{DELIVERY[d.status][0]}</span></td>
                <td class="col-date">{dateTimeET(d.updated_at)}</td>
                <td class="num">{d.attempts}</td>
                <td class="nl-detail">
                  {d.detail}
                  {d.status === 'queued' && d.next_attempt_at > d.updated_at && (
                    <span class="muted"> Next try {dateTimeET(d.next_attempt_at)}.</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminLayout>
  )
}

// ---------- Mail server settings ----------

/** Filled in by the Preset menu (public/admin/newsletter.js). Username blank = it's your own account name. */
export const PRESETS: { key: string; label: string; host: string; port: number; security: Security; user: string; service: string; hint: string }[] = [
  { key: 'resend', label: 'Resend', host: 'smtp.resend.com', port: 465, security: 'tls', user: 'resend', service: 'Resend',
    hint: 'Username is “resend”. Password is an API key (starts with re_).' },
  { key: 'brevo', label: 'Brevo', host: 'smtp-relay.brevo.com', port: 587, security: 'starttls', user: '', service: 'Brevo',
    hint: 'Username is your SMTP login and password is an SMTP key, both under SMTP & API in Brevo.' },
  { key: 'ses', label: 'Amazon SES', host: 'email-smtp.us-east-1.amazonaws.com', port: 465, security: 'tls', user: '', service: 'Amazon SES',
    hint: 'Change the region in the host to yours. Use SMTP credentials made in the SES console, not your AWS keys.' },
  { key: 'mailgun', label: 'Mailgun', host: 'smtp.mailgun.org', port: 465, security: 'tls', user: '', service: 'Mailgun',
    hint: 'Username and password are your domain’s SMTP credentials (for EU domains, smtp.eu.mailgun.org).' },
  { key: 'gmail', label: 'Gmail', host: 'smtp.gmail.com', port: 465, security: 'tls', user: '', service: 'Google',
    hint: 'Username is your Gmail address and password an app password. Fine for testing, not for real sending.' },
]

const SECURITY_LABEL: Record<Security, string> = {
  tls: 'SSL/TLS (usually port 465)',
  starttls: 'STARTTLS (usually port 587)',
  none: 'None (local testing only)',
}

export function MailSettingsPage({ author, s, hasPass, passUnreadable, missing, subscribers, isDev, testTo, flash, msg }: {
  author: Author
  s: MailSettings
  hasPass: boolean
  passUnreadable: boolean
  missing: string[]
  subscribers: number
  isDev: boolean
  testTo: string
  flash?: { kind: 'ok' | 'err'; text: string }
  msg?: string
}) {
  const preset = PRESETS.find((p) => p.host === s.host)?.key ?? 'other'
  return (
    <AdminLayout title="Newsletter settings" author={author} active="newsletter" script="newsletter">
      <div class="admin-head">
        <div>
          <h1>{site.newsletter}</h1>
          <p class="admin-sub">{missing.length === 0 ? 'Ready to send' : 'Not set up yet'}</p>
        </div>
      </div>
      <NewsletterTabs active="settings" subscribers={subscribers} />
      <Notice msg={msg} />
      <Flash kind={flash?.kind ?? 'ok'} text={flash?.text} />
      {passUnreadable && (
        <div class="notice notice-err" role="status">
          The saved password can’t be read anymore (the site’s secret key changed). Enter it again.
        </div>
      )}

      <div class="nl-settings">
        <form method="post" action="/admin/newsletter/settings" id="mail-form" class="nl-settings-form">
          <section class="panel">
            <h2 class="panel-h">Sender</h2>
            <div class="field-row">
              <label class="field grow">
                <span class="field-label">From name</span>
                <input type="text" name="from_name" value={s.fromName} maxlength={100} placeholder={site.newsletter} />
              </label>
              <label class="field grow">
                <span class="field-label">From address</span>
                <input type="email" name="from_email" value={s.fromEmail} maxlength={254} placeholder="newsletter@bloatberg.com" />
              </label>
            </div>
            <label class="field">
              <span class="field-label">Reply-to <span class="muted">— optional; where replies go</span></span>
              <input type="email" name="reply_to" value={s.replyTo} maxlength={254} placeholder="hello@bloatberg.com" />
            </label>
            <p class="muted">The from address must be on a domain you’ve verified with your email service.</p>
          </section>

          <section class="panel">
            <h2 class="panel-h">Mail server (SMTP)</h2>
            <label class="field">
              <span class="field-label">Email service</span>
              <select name="preset" id="f-preset" data-presets={JSON.stringify(PRESETS)}>
                {PRESETS.map((p) => <option value={p.key} selected={preset === p.key}>{p.label}</option>)}
                <option value="other" selected={preset === 'other'}>Other</option>
              </select>
            </label>
            <p class="muted" id="f-preset-hint">{PRESETS.find((p) => p.key === preset)?.hint ?? 'Any service that offers SMTP works.'}</p>
            <div class="field-row">
              <label class="field grow">
                <span class="field-label">Host</span>
                <input type="text" name="host" id="f-host" value={s.host} maxlength={253} placeholder="smtp.example.com" />
              </label>
              <label class="field">
                <span class="field-label">Port</span>
                <input type="text" name="port" id="f-port" value={String(s.port)} inputmode="numeric" pattern="[0-9]{1,5}" size={6} />
              </label>
              <label class="field">
                <span class="field-label">Security</span>
                <select name="security" id="f-security">
                  {(['tls', 'starttls', 'none'] as Security[]).filter((k) => k !== 'none' || isDev || s.security === 'none').map((k) => (
                    <option value={k} selected={s.security === k}>{SECURITY_LABEL[k]}</option>
                  ))}
                </select>
              </label>
            </div>
            <div class="field-row">
              <label class="field grow">
                <span class="field-label">Username</span>
                <input type="text" name="user" id="f-user" value={s.user} maxlength={254} autocomplete="off" />
              </label>
              <label class="field grow">
                <span class="field-label">Password or API key</span>
                <input type="password" name="pass" maxlength={500} autocomplete="new-password"
                  placeholder={hasPass && !passUnreadable ? 'Saved. Leave empty to keep it.' : ''} />
              </label>
            </div>
            <label class="field">
              <span class="field-label">Service name <span class="muted">— named in the privacy policy</span></span>
              <input type="text" name="service" id="f-service" value={s.service} maxlength={60} placeholder="Resend" />
            </label>
            <p class="muted">The password is stored encrypted and never shown again.</p>
          </section>

          <div class="nl-settings-actions">
            <button type="submit" class="btn">Save settings</button>
            <button type="submit" class="btn btn-secondary" formaction="/admin/newsletter/settings/check">Save and check connection</button>
            <span class="nl-test">
              <label class="visually-hidden" for="f-test-to">Send a test to</label>
              <input type="email" name="test_to" id="f-test-to" value={testTo} placeholder="you@example.com" />
              <button type="submit" class="btn btn-secondary" formaction="/admin/newsletter/settings/test">Save and send a test</button>
            </span>
          </div>
        </form>

        <aside class="panel nl-help">
          <h2 class="panel-h">Setting up Resend</h2>
          <ol>
            <li>Sign up at <a href="https://resend.com" target="_blank" rel="noopener">resend.com</a>.</li>
            <li>
              Under <strong>Domains</strong>, add <code>bloatberg.com</code>. Copy the DNS records it shows into Cloudflare
              (bloatberg.com → DNS → Records). Leave the orange cloud off for them. Wait for Resend to say “Verified”.
            </li>
            <li>Under <strong>API Keys</strong>, create a key with “Sending access” and paste it into <em>Password or API key</em>.</li>
            <li>Set the from address to something on that domain, like <code>newsletter@bloatberg.com</code>.</li>
            <li>Save, then send yourself a test.</li>
          </ol>
          <p class="muted">
            Resend’s free plan sends up to 100 emails a day and 3,000 a month. Emails the service turns away for now
            are tried again later by themselves; anything that still fails can be retried from the issue’s page.
          </p>
          <h2 class="panel-h">Another service</h2>
          <p class="muted">
            Pick it under <em>Email service</em> (or choose Other) and enter its SMTP details. Change the service name too,
            so the privacy policy stays right.
          </p>
        </aside>
      </div>
    </AdminLayout>
  )
}
