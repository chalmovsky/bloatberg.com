// Keeps public pages in Cloudflare's cache (per data center) for a short while, so a story going viral costs
// a few database queries a minute instead of several per reader. Views are still counted on every visit:
// a cached page carries what it counts as ("article:12", "page:home"), and a hit records that.
// Editors signed in to the CMS always get a fresh page. Edits reach everyone else within PAGE_TTL seconds.

import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../env'
import { isCountable, recordPageView, recordView, sourceOf } from '../db/views'
import { nowSeconds } from './dates'

export const PAGE_TTL = 60
/** Set by a route: what a view of this page counts as. */
export const COUNT_HEADER = 'X-Count'
/** Set by a route that wants a shorter cache time (live coverage). */
export const TTL_HEADER = 'X-Cache-TTL'

const isEditor = (req: Request) => /(?:^|;\s*)CF_Authorization=/.test(req.headers.get('Cookie') ?? '')

/** The response as the reader gets it: without our internal headers or the cache's max-age. */
function forReader(res: Response, state: 'HIT') {
  const out = new Response(res.body, res)
  out.headers.delete(COUNT_HEADER)
  out.headers.delete(TTL_HEADER)
  out.headers.delete('Cache-Control')
  out.headers.set('X-Page-Cache', state)
  return out
}

export const pageCache = createMiddleware<AppEnv>(async (c, next) => {
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default
  if (!cache || c.req.method !== 'GET' || isEditor(c.req.raw)) return next()

  // The query string is left out: these pages don't use it, and shared links add tracking junk (?fbclid=…).
  const url = new URL(c.req.url)
  const key = `${url.origin}${url.pathname}`

  const hit = await cache.match(key).catch(() => undefined)
  if (hit) {
    const tag = hit.headers.get(COUNT_HEADER)
    if (tag && isCountable(c.req.raw)) {
      const [kind, id] = tag.split(':')
      const db = c.env.DB
      const source = sourceOf(c.req.raw)
      const counting = kind === 'article' ? recordView(db, Number(id), source, nowSeconds())
        : kind === 'page' && id ? recordPageView(db, id, source, nowSeconds())
        : null
      if (counting) c.executionCtx.waitUntil(counting.catch(() => {}))
    }
    return forReader(hit, 'HIT')
  }

  await next()
  if (c.res.status !== 200) return
  const ttl = Number(c.res.headers.get(TTL_HEADER)) || PAGE_TTL
  const stored = new Response(c.res.clone().body, c.res)
  stored.headers.set('Cache-Control', `public, max-age=${ttl}`)
  c.executionCtx.waitUntil(cache.put(key, stored).catch(() => {}))
  // Edited in place: assigning a new c.res would copy these headers back onto it.
  c.res.headers.delete(COUNT_HEADER)
  c.res.headers.delete(TTL_HEADER)
  c.res.headers.set('X-Page-Cache', 'MISS')
})
