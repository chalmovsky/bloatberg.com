import { sectionName, site } from '../../config'
import { articlePath, type PublishedStory } from '../../db/articles'
import { dateParts, isoDate } from '../../lib/dates'
import { Layout } from '../Layout'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const AP = ['Jan.', 'Feb.', 'March', 'April', 'May', 'June', 'July', 'Aug.', 'Sept.', 'Oct.', 'Nov.', 'Dec.']

/** Every published story, newest first, one block per month (site timezone). */
export function Archive({ siteUrl, stories }: { siteUrl: string; stories: PublishedStory[] }) {
  const months: { key: string; label: string; stories: PublishedStory[] }[] = []
  for (const s of stories) {
    const [y, m] = dateParts(s.published_at)
    const key = `${y}-${m}`
    let month = months.at(-1)
    if (!month || month.key !== key) {
      month = { key, label: `${MONTHS[Number(m) - 1]} ${y}`, stories: [] }
      months.push(month)
    }
    month.stories.push(s)
  }

  return (
    <Layout siteUrl={siteUrl} meta={{ title: 'Archive', path: '/archive', description: `Every story ${site.name} has published, newest first.` }}>
      <div class="wrap archive">
        <header class="stream-head">
          <h1 class="stream-title">Archive</h1>
          <p class="stream-sub">Every story we’ve published, newest first.</p>
        </header>
        {months.length === 0 ? (
          <p class="empty">Nothing here yet.</p>
        ) : (
          months.map((month) => (
            <section class="archive-month" aria-labelledby={`m-${month.key}`}>
              <h2 class="archive-month-h" id={`m-${month.key}`}>
                {month.label}
                <span class="archive-count">{month.stories.length} {month.stories.length === 1 ? 'story' : 'stories'}</span>
              </h2>
              <ol class="archive-list">
                {month.stories.map((s) => {
                  const [, m, d] = dateParts(s.published_at)
                  return (
                    <li class="archive-item">
                      <time class="archive-date" datetime={isoDate(s.published_at)}>{AP[Number(m) - 1]} {Number(d)}</time>
                      <a class="archive-sec kicker" href={s.format === 'brief' ? '/briefs' : `/section/${s.section}`}>{s.format === 'brief' ? 'In Brief' : sectionName(s.section)}</a>
                      <a class="archive-title" href={articlePath(s)}>{s.title}</a>
                    </li>
                  )
                })}
              </ol>
            </section>
          ))
        )}
      </div>
    </Layout>
  )
}
