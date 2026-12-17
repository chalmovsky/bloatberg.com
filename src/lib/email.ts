// Turns a newsletter issue (Markdown) into the email: inline-styled HTML (email clients ignore <style>
// and classes) plus a plain-text version. Each reader's unsubscribe link replaces UNSUBSCRIBE_URL at send time.

import { Marked, type Tokens } from 'marked'
import { sectionName, site } from '../config'
import { articlePath, type PublishedStory } from '../db/articles'
import { shortDate } from './dates'

export const UNSUBSCRIBE_URL = '%%UNSUBSCRIBE_URL%%'

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const SERIF = `Georgia,'Times New Roman',Times,serif`
const SANS = `-apple-system,'Helvetica Neue',Helvetica,Arial,sans-serif`
const MONO = `Menlo,Consolas,'Courier New',monospace`
const ACCENT = site.themeColor
const PAPER = '#f3f1ec'

/** Inline styles per tag. Marked's output has no attributes on these, apart from <a>, <img>, <ol start> and <code class>. */
const STYLES: Record<string, string> = {
  p: `margin:0 0 18px;font-family:${SERIF};font-size:17px;line-height:1.6;color:#1a1a1a;`,
  h1: `margin:30px 0 12px;font-family:${SERIF};font-size:28px;line-height:1.2;font-weight:700;color:#111;`,
  h2: `margin:30px 0 14px;padding-top:14px;border-top:1px solid #111;font-family:${SANS};font-size:12px;line-height:1.3;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#111;`,
  h3: `margin:24px 0 8px;font-family:${SERIF};font-size:20px;line-height:1.3;font-weight:700;color:#111;`,
  h4: `margin:20px 0 8px;font-family:${SERIF};font-size:17px;line-height:1.3;font-weight:700;color:#111;`,
  ul: `margin:0 0 18px;padding:0 0 0 22px;font-family:${SERIF};font-size:17px;line-height:1.55;color:#1a1a1a;`,
  ol: `margin:0 0 18px;padding:0 0 0 24px;font-family:${SERIF};font-size:17px;line-height:1.55;color:#1a1a1a;`,
  li: `margin:0 0 14px;`,
  blockquote: `margin:0 0 18px;padding:2px 0 2px 16px;border-left:3px solid ${ACCENT};color:#444;font-style:italic;`,
  hr: `border:0;border-top:1px solid #ddd;margin:28px 0;`,
  pre: `margin:0 0 18px;padding:12px 14px;background:#f4f4f2;font-family:${MONO};font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word;`,
  code: `font-family:${MONO};font-size:14px;`,
  strong: `font-weight:700;`,
  a: `color:${ACCENT};text-decoration:underline;`,
  img: `display:block;max-width:100%;height:auto;border:0;margin:0 0 18px;`,
  table: `border-collapse:collapse;margin:0 0 18px;font-family:${SANS};font-size:14px;`,
  th: `border:1px solid #ddd;padding:6px 10px;text-align:left;`,
  td: `border:1px solid #ddd;padding:6px 10px;`,
}

/** A linked bold line (`**[Headline](url)**`) is a headline: black, no underline, a little bigger. */
const HEADLINE_LINK = `color:#111;text-decoration:none;font-size:19px;line-height:1.3;`
/** Emphasis opening a list item (`1. *Dev*`) is a section label, as on the site. */
const KICKER = `font-style:normal;font-family:${SANS};font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:${ACCENT};`

function inlineStyles(html: string) {
  return html
    .replace(/<(p|h[1-4]|ul|ol|li|blockquote|hr|pre|code|strong|a|img|table|th|td)(\s[^>]*)?>/g, (_, tag: string, attrs = '') =>
      `<${tag} style="${STYLES[tag]}"${attrs}>`)
    .replace(/(<strong style="[^"]*">)<a style="[^"]*"/g, `$1<a style="${HEADLINE_LINK}"`)
    .replace(/(<li style="[^"]*">(?:<p style="[^"]*">)?)<em>/g, `$1<em style="${KICKER}">`)
    // The first section heading needs no rule above it: the masthead already has one.
    .replace(/^\s*<h2 style="[^"]*"/, `<h2 style="${STYLES.h2!.replace(/margin:[^;]+;padding-top:[^;]+;border-top:[^;]+;/, 'margin:0 0 16px;')}"`)
}

function absolute(href: string, siteUrl: string): string | null {
  const url = href.trim()
  if (/^(https?:|mailto:)/i.test(url)) return url
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null // javascript:, data: …
  if (url.startsWith('/')) return siteUrl.replace(/\/$/, '') + url
  return url.startsWith('#') ? null : url
}

function markedFor(siteUrl: string) {
  return new Marked({
    gfm: true,
    breaks: false,
    renderer: {
      // Embeds (```thread, ```chat…) need the site's CSS, so in email they're plain text.
      code({ text }: Tokens.Code) {
        return `<pre>${esc(text)}</pre>\n`
      },
      html({ text }: Tokens.HTML | Tokens.Tag) {
        return esc(text)
      },
      link({ href, title, tokens }: Tokens.Link) {
        const text = this.parser.parseInline(tokens)
        const url = absolute(href, siteUrl)
        if (!url) return text
        return `<a href="${esc(url)}"${title ? ` title="${esc(title)}"` : ''}>${text}</a>`
      },
      image({ href, text }: Tokens.Image) {
        const url = absolute(href, siteUrl)
        if (!url || /^mailto:/i.test(url)) return esc(text)
        return `<img src="${esc(url)}" alt="${esc(text)}" width="536">`
      },
    },
  })
}

/** Markdown → plain text, for the text/plain part. */
function markdownToText(md: string, siteUrl: string): string {
  return md
    .replace(/\r\n?/g, '\n')
    .replace(/^```[^\n]*\n([\s\S]*?)\n```$/gm, '$1')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt: string) => (alt ? `[${alt}]` : ''))
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, text: string, href: string) => {
      const url = absolute(href, siteUrl)
      return url && url !== text ? `${text} (${url})` : text
    })
    .replace(/^#{1,2}\s+(.+)$/gm, (_, h: string) => h.toUpperCase())
    .replace(/^#{3,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^>\s?/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!>])/g, '$1')
    .replace(/ {2,}\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface IssueContent {
  subject: string
  preheader: string
  body_md: string
}

/** The email for an issue, with UNSUBSCRIBE_URL where each reader's own link goes. */
export function renderEmail(issue: IssueContent, siteUrl: string, date: number): { html: string; text: string } {
  const home = siteUrl.replace(/\/$/, '')
  const host = new URL(home).host
  const body = inlineStyles(markedFor(home).parse(issue.body_md, { async: false }) as string)
  const dateLine = shortDate(date)
  // Inboxes show the start of the email after the subject; the padding keeps body text out of that preview.
  const preheader = issue.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${PAPER};opacity:0;">${esc(issue.preheader)}${'&#8199;&#65279;&#847; '.repeat(60)}</div>`
    : ''

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(issue.subject)}</title>
</head>
<body style="margin:0;padding:0;background:${PAPER};">
${preheader}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PAPER};">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;">
<tr><td style="padding:30px 32px 0;text-align:center;">
<a href="${esc(home)}" style="font-family:'Old Standard TT',${SERIF};font-size:36px;line-height:1;font-weight:700;letter-spacing:5px;color:#111;text-decoration:none;">${esc(site.name.toUpperCase())}</a>
</td></tr>
<tr><td style="padding:14px 32px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:3px solid ${ACCENT};border-bottom:1px solid #111;">
<tr>
<td style="padding:8px 0;font-family:${SANS};font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#111;">${esc(site.newsletter)}</td>
<td align="right" style="padding:8px 0;font-family:${SANS};font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#666;">${esc(dateLine)}</td>
</tr>
</table>
</td></tr>
<tr><td style="padding:26px 32px 10px;">
${body}
</td></tr>
<tr><td style="padding:22px 32px 30px;border-top:1px solid #e5e5e5;font-family:${SANS};font-size:12px;line-height:1.7;color:#777;">
You’re getting ${esc(site.newsletter)} because you signed up at <a href="${esc(home)}" style="color:#777;text-decoration:underline;">${esc(host)}</a>.<br>
<a href="${UNSUBSCRIBE_URL}" style="color:#777;text-decoration:underline;">Unsubscribe</a> &middot;
<a href="${esc(home)}/terms#newsletter" style="color:#777;text-decoration:underline;">Terms</a> &middot;
<a href="${esc(home)}/privacy#newsletter" style="color:#777;text-decoration:underline;">Privacy</a>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`

  const text = [
    `${site.name.toUpperCase()} · ${site.newsletter} · ${dateLine}`,
    '',
    markdownToText(issue.body_md, home),
    '',
    '—',
    `You’re getting ${site.newsletter} because you signed up at ${host}.`,
    `Unsubscribe: ${UNSUBSCRIBE_URL}`,
    '',
  ].join('\n')

  return { html, text }
}

const escMd = (s: string) => s.replace(/([\\`*_[\]<>])/g, '\\$1')

/** The "most read" block an issue starts with: headline, link and dek for each story. */
export function topStoriesMarkdown(stories: PublishedStory[], siteUrl: string): string {
  if (stories.length === 0) return ''
  const home = siteUrl.replace(/\/$/, '')
  const items = stories.map((s, i) => {
    const lines = [`${i + 1}. *${sectionName(s.section)}*`, `   **[${escMd(s.title)}](${home}${articlePath(s)})**`]
    if (s.dek) lines.push(`   ${escMd(s.dek)}`)
    return lines.join('  \n')
  })
  return ['## This week’s most read', '', ...items].join('\n') + '\n'
}
