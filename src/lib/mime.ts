// Builds an RFC 5322 email (multipart/alternative: plain text + HTML), ready for SMTP's DATA command.
// Bodies are quoted-printable, which never produces "=_", so the boundary can't appear inside them.

const enc = new TextEncoder()
const hex = (b: number) => '=' + b.toString(16).toUpperCase().padStart(2, '0')
const randomHex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('')

/** No CR/LF in header values: they'd let text inject headers. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim()

/** Quoted-printable (RFC 2045): lines of at most 76 characters, CRLF line ends. */
export function quotedPrintable(text: string): string {
  const out: string[] = []
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const bytes = enc.encode(line)
    const tokens: string[] = []
    bytes.forEach((b, i) => {
      const last = i === bytes.length - 1
      const plain =
        (b >= 33 && b <= 126 && b !== 61) || // printable, except "="
        ((b === 32 || b === 9) && !last) // spaces, unless trailing
      // A leading "." is encoded too, so no line of the body can look like SMTP's end-of-data marker.
      tokens.push(plain && !(i === 0 && b === 46) ? String.fromCharCode(b) : hex(b))
    })
    let cur = ''
    for (const t of tokens) {
      if (cur.length + t.length > 75) {
        out.push(cur + '=') // soft line break
        cur = ''
      }
      cur += t
    }
    out.push(cur)
  }
  return out.join('\r\n')
}

/** A header value, as RFC 2047 encoded words if it isn't plain ASCII. Long values are folded. */
export function encodeWords(s: string): string {
  s = oneLine(s)
  if (/^[\x20-\x7e]*$/.test(s)) return s
  const words: string[] = []
  let chunk = ''
  for (const ch of s) {
    // ~45 bytes of UTF-8 per word keeps each "=?UTF-8?B?…?=" under 75 characters.
    if (enc.encode(chunk + ch).length > 45) {
      words.push(chunk)
      chunk = ''
    }
    chunk += ch
  }
  if (chunk) words.push(chunk)
  return words.map((w) => `=?UTF-8?B?${btoa(String.fromCharCode(...enc.encode(w)))}?=`).join('\r\n ')
}

/** `Name <addr>`, quoting or encoding the name as needed. */
export function formatAddress(email: string, name = ''): string {
  email = oneLine(email)
  name = oneLine(name)
  if (!name) return email
  if (/^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]+$/.test(name)) return `${name} <${email}>`
  if (/^[\x20-\x7e]*$/.test(name)) return `"${name.replace(/(["\\])/g, '\\$1')}" <${email}>`
  return `${encodeWords(name)} <${email}>`
}

/** RFC 5322 date: "Thu, 17 Dec 2026 11:20:17 +0000". */
export function rfc5322Date(d = new Date()): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const p = (n: number) => String(n).padStart(2, '0')
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`
}

export interface Message {
  from: { email: string; name?: string }
  to: string
  replyTo?: string
  subject: string
  text: string
  html: string
  /** Extra headers, e.g. List-Unsubscribe. Values are made single-line. */
  headers?: Record<string, string>
  date?: Date
}

export function buildMessage(m: Message): string {
  const domain = m.from.email.split('@')[1] ?? 'localhost'
  const boundary = `=_bloat_${randomHex(12)}`
  const headers: [string, string][] = [
    ['From', formatAddress(m.from.email, m.from.name)],
    ['To', formatAddress(m.to)],
    ...(m.replyTo ? [['Reply-To', formatAddress(m.replyTo)] as [string, string]] : []),
    ['Subject', encodeWords(m.subject)],
    ['Date', rfc5322Date(m.date)],
    ['Message-ID', `<${randomHex(16)}@${domain}>`],
    ['MIME-Version', '1.0'],
    ...Object.entries(m.headers ?? {}).map(([k, v]) => [k, oneLine(v)] as [string, string]),
    ['Content-Type', `multipart/alternative; boundary="${boundary}"`],
  ]
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: quoted-printable', '', quotedPrintable(body)].join('\r\n')
  return [
    ...headers.map(([k, v]) => `${k}: ${v}`),
    '',
    'This is a multipart message in MIME format.',
    part('text/plain', m.text),
    part('text/html', m.html),
    `--${boundary}--`,
    '',
  ].join('\r\n')
}
