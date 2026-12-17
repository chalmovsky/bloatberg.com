// Bloatberg CMS — newsletter pages. Everything works without this script; it adds the live email
// preview while typing, unsaved-changes warnings, and the mail service presets in Settings.

(() => {
  const $ = (id) => document.getElementById(id)

  // ---------- Issue editor ----------
  const form = $('nl-form')
  if (form) {
    const subject = $('nl-subject')
    const preheader = $('nl-preheader')
    const body = $('nl-body')
    const frame = $('nl-preview')
    const state = $('nl-preview-state')

    let dirty = false
    form.addEventListener('input', () => { dirty = true })
    form.addEventListener('submit', (e) => { if (!e.defaultPrevented) dirty = false })
    window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = '' } })

    // Rendered on the server, so the preview is exactly the email.
    let timer = 0
    let inflight = null
    const update = async () => {
      inflight?.abort()
      inflight = new AbortController()
      state.textContent = 'Updating…'
      try {
        const res = await fetch(form.dataset.preview, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subject: subject.value, preheader: preheader.value, body_md: body.value }),
          signal: inflight.signal,
        })
        if (!res.ok) throw new Error(String(res.status))
        const html = await res.text()
        // Keep the reader's place while the preview refreshes.
        const y = frame.contentWindow?.scrollY ?? 0
        frame.addEventListener('load', () => frame.contentWindow?.scrollTo(0, y), { once: true })
        frame.srcdoc = html
        state.textContent = ''
      } catch (err) {
        if (err.name !== 'AbortError') state.textContent = 'Preview unavailable'
      }
    }
    for (const el of [subject, preheader, body]) {
      el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 400) })
    }
  }

  // ---------- Settings: filling in a mail service's SMTP details ----------
  const preset = $('f-preset')
  if (preset) {
    const presets = JSON.parse(preset.dataset.presets || '[]')
    const hint = $('f-preset-hint')
    preset.addEventListener('change', () => {
      const p = presets.find((x) => x.key === preset.value)
      if (!p) { hint.textContent = 'Any service that offers SMTP works. Your service’s help pages list its host and port.'; return }
      $('f-host').value = p.host
      $('f-port').value = String(p.port)
      $('f-security').value = p.security
      $('f-user').value = p.user
      $('f-service').value = p.service
      hint.textContent = p.hint
    })
  }
})()
