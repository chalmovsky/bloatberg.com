// A small SMTP client on Cloudflare's TCP sockets. Works with any email service that offers SMTP
// (Resend, Brevo, Amazon SES, Mailgun, Gmail…): implicit TLS (465), STARTTLS (587), AUTH PLAIN/LOGIN.
// One connection sends many messages; each message is MAIL FROM → RCPT TO → DATA.

import { connect } from 'cloudflare:sockets'
import type { Security } from '../db/settings'

export interface SmtpConfig {
  host: string
  port: number
  security: Security
  user: string
  pass: string
}

/** `code` is the server's reply code, or 0 when the connection itself failed. */
export class SmtpError extends Error {
  constructor(message: string, readonly code: number, readonly stage: string) {
    super(message)
  }
  /** Worth trying again later: network trouble or a 4xx ("try again later") reply. */
  get transient() {
    return this.code === 0 || (this.code >= 400 && this.code < 500)
  }
}

interface Reply {
  code: number
  lines: string[]
  text: string
}

const enc = new TextEncoder()
const b64 = (s: string) => btoa(String.fromCharCode(...enc.encode(s)))

async function withTimeout<T>(p: Promise<T>, ms: number, message: string, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SmtpError(message, 0, stage)), ms) }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** Lines in "." at the start get a second "." (SMTP's dot-stuffing), and the body ends with CRLF.CRLF. */
const dotStuff = (data: string) => data.replace(/\r\n\./g, '\r\n..').replace(/^\./, '..') + (data.endsWith('\r\n') ? '' : '\r\n') + '.\r\n'

class Conn {
  private buf = ''
  private decoder = new TextDecoder()
  readonly reader: ReadableStreamDefaultReader<Uint8Array>
  readonly writer: WritableStreamDefaultWriter<Uint8Array>

  constructor(readonly socket: Socket, private timeoutMs: number) {
    this.reader = socket.readable.getReader()
    this.writer = socket.writable.getWriter()
  }

  private async line(stage: string, timeoutMs: number): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf('\n')
      if (i >= 0) {
        const l = this.buf.slice(0, i).replace(/\r$/, '')
        this.buf = this.buf.slice(i + 1)
        return l
      }
      const { value, done } = await withTimeout(this.reader.read(), timeoutMs, 'The mail server stopped responding.', stage)
      if (done) throw new SmtpError('The mail server closed the connection.', 0, stage)
      this.buf += this.decoder.decode(value, { stream: true })
    }
  }

  /** One reply, which may span several "250-…" lines. */
  async reply(stage: string, timeoutMs = this.timeoutMs): Promise<Reply> {
    const lines: string[] = []
    for (;;) {
      const l = await this.line(stage, timeoutMs)
      const m = /^(\d{3})([ -]?)(.*)$/.exec(l)
      if (!m) throw new SmtpError(`Unexpected answer from the mail server: ${l.slice(0, 200)}`, 0, stage)
      lines.push(m[3]!)
      if (m[2] !== '-') return { code: Number(m[1]), lines, text: `${m[1]} ${lines.join(' ')}`.trim() }
    }
  }

  write(s: string) {
    return this.writer.write(enc.encode(s))
  }

  release() {
    this.reader.releaseLock()
    this.writer.releaseLock()
  }
}

export class SmtpSession {
  private constructor(private conn: Conn, public greeting: string) {}

  static async open(cfg: SmtpConfig, opts: { heloName: string; timeoutMs?: number }): Promise<SmtpSession> {
    const timeoutMs = opts.timeoutMs ?? 30_000
    const where = `${cfg.host}:${cfg.port}`
    let socket: Socket
    try {
      socket = connect(
        { hostname: cfg.host, port: cfg.port },
        { secureTransport: cfg.security === 'tls' ? 'on' : cfg.security === 'starttls' ? 'starttls' : 'off', allowHalfOpen: false },
      )
      await withTimeout(socket.opened, 15_000, `Couldn’t connect to ${where} (timed out).`, 'connect')
    } catch (err) {
      if (err instanceof SmtpError) throw err
      throw new SmtpError(`Couldn’t connect to ${where}: ${(err as Error).message}`, 0, 'connect')
    }

    let conn = new Conn(socket, timeoutMs)
    const session = new SmtpSession(conn, '')
    try {
      // No greeting usually means the security setting doesn't match the port (TLS spoken to a plain port, or the reverse).
      const hello = await conn.reply('connect', 10_000).catch((err: unknown) => {
        if (err instanceof SmtpError && err.code === 0) {
          throw new SmtpError(`${where} didn’t answer. Check the port and security: 465 usually means SSL/TLS, 587 STARTTLS.`, 0, 'connect')
        }
        throw err
      })
      if (hello.code !== 220) throw new SmtpError(`The mail server refused the connection: ${hello.text}`, hello.code, 'connect')
      let caps = await session.ehlo(opts.heloName)

      if (cfg.security === 'starttls') {
        if (!caps.some((c) => /^STARTTLS\b/i.test(c))) {
          throw new SmtpError(`${where} doesn’t offer STARTTLS. Try SSL/TLS (usually port 465).`, 0, 'STARTTLS')
        }
        await session.command('STARTTLS', [220], 'STARTTLS')
        conn.release()
        conn = new Conn(socket.startTls(), timeoutMs)
        session.conn = conn
        caps = await session.ehlo(opts.heloName)
      }

      if (cfg.user) await session.login(cfg.user, cfg.pass, caps)
      session.greeting = hello.text
      return session
    } catch (err) {
      await session.close()
      throw err
    }
  }

  private async ehlo(name: string) {
    const r = await this.command(`EHLO ${name}`, [250], 'EHLO')
    return r.lines.slice(1) // the extensions it supports
  }

  private async login(user: string, pass: string, caps: string[]) {
    const auth = caps.find((c) => /^AUTH[ =]/i.test(c))?.toUpperCase().split(/[ =]+/).slice(1) ?? []
    const refused = (r: SmtpError) =>
      new SmtpError(`The mail server didn’t accept the username or password: ${r.message}`, r.code, 'login')
    try {
      if (auth.length === 0 || auth.includes('PLAIN')) {
        await this.command(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, [235], 'login', `AUTH PLAIN ***`)
      } else if (auth.includes('LOGIN')) {
        await this.command('AUTH LOGIN', [334], 'login')
        await this.command(b64(user), [334], 'login', '***')
        await this.command(b64(pass), [235], 'login', '***')
      } else {
        throw new SmtpError(`The mail server only offers login methods this site doesn’t support (${auth.join(', ')}).`, 0, 'login')
      }
    } catch (err) {
      throw err instanceof SmtpError && err.code ? refused(err) : err
    }
  }

  /** Sends a command and checks the reply code. `shown` replaces the command in errors (for secrets). */
  private async command(line: string, expect: number[], stage: string, shown = line): Promise<Reply> {
    await this.conn.write(line + '\r\n')
    const r = await this.conn.reply(stage)
    if (!expect.includes(r.code)) throw new SmtpError(r.text || `${shown} failed`, r.code, stage)
    return r
  }

  /** Sends one message. Returns the server's acceptance line ("250 OK id=…"). */
  async send(from: string, to: string, data: string): Promise<string> {
    // Sign-up already rejects these, but an address must never be able to smuggle in its own SMTP command.
    for (const [addr, stage] of [[from, 'MAIL FROM'], [to, 'RCPT TO']] as const) {
      if (!addr || /[\s<>]/.test(addr)) throw new SmtpError(`Refused an invalid address: ${JSON.stringify(addr.slice(0, 80))}`, 550, stage)
    }
    await this.command(`MAIL FROM:<${from}>`, [250], 'MAIL FROM')
    await this.command(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO')
    await this.command('DATA', [354], 'DATA')
    await this.conn.write(dotStuff(data))
    const r = await this.conn.reply('DATA')
    if (r.code !== 250) throw new SmtpError(r.text, r.code, 'DATA')
    return r.text
  }

  /** After a failed message, before the next one. */
  async reset() {
    await this.command('RSET', [250], 'RSET')
  }

  async close() {
    try {
      await withTimeout(this.command('QUIT', [221], 'QUIT'), 3_000, 'QUIT timed out', 'QUIT')
    } catch {}
    try {
      await this.conn.socket.close()
    } catch {}
  }
}
