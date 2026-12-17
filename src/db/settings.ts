import { site } from '../config'

// Mail server settings, edited in CMS → Newsletter → Settings. Stored as one JSON value under 'mail'.
// The password is stored encrypted (lib/secrets.ts); it is never sent back to the browser.

export type Security = 'tls' | 'starttls' | 'none'
export const SECURITY: Security[] = ['tls', 'starttls', 'none']
export const isSecurity = (v: unknown): v is Security => SECURITY.includes(v as Security)

export interface MailSettings {
  fromName: string
  fromEmail: string
  replyTo: string
  host: string
  port: number
  security: Security
  user: string
  /** Encrypted with seal(); '' when no password is saved. */
  passSealed: string
  /** The email service's name, shown in the privacy policy ("We send it through Resend"). */
  service: string
}

/** Set up for Resend out of the box: only the sender address and API key are missing. */
export const defaultMail: MailSettings = {
  fromName: site.newsletter,
  fromEmail: '',
  replyTo: '',
  host: 'smtp.resend.com',
  port: 465,
  security: 'tls',
  user: 'resend',
  passSealed: '',
  service: 'Resend',
}

export async function getMailSettings(db: D1Database): Promise<MailSettings> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = 'mail'`).first<{ value: string }>()
  if (!row) return { ...defaultMail }
  try {
    return { ...defaultMail, ...(JSON.parse(row.value) as Partial<MailSettings>) }
  } catch {
    return { ...defaultMail }
  }
}

export async function saveMailSettings(db: D1Database, s: MailSettings) {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('mail', ?, unixepoch())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(JSON.stringify(s))
    .run()
}

/** What's still missing before the newsletter can be sent; empty when ready. */
export function mailMissing(s: MailSettings): string[] {
  const missing: string[] = []
  if (!s.fromEmail) missing.push('sender address')
  if (!s.host || !s.port) missing.push('mail server')
  if (s.user && !s.passSealed) missing.push('password or API key')
  return missing
}

/** The name the privacy policy gives for the email service, once sending is set up. */
export async function mailServiceName(db: D1Database): Promise<string> {
  try {
    const s = await getMailSettings(db)
    return mailMissing(s).length === 0 ? s.service.trim() : ''
  } catch {
    return '' // before the settings table exists
  }
}
