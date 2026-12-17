// A fake mail server for trying the newsletter locally: `bun run smtp-sink`, then in the local CMS set
// Newsletter → Settings to host 127.0.0.1, port 2525, security None, no username.
// Every message is saved to .wrangler/smtp-sink/ as an .eml file (open it in any mail app).
// To test failures: recipients containing "+reject" get a permanent 550, "+later" a temporary 451.

import { mkdirSync, writeFileSync } from 'node:fs'

const port = Number(process.env.PORT ?? 2525)
const dir = '.wrangler/smtp-sink'
mkdirSync(dir, { recursive: true })

interface State {
  buf: string
  data: string | null // collecting a message after DATA
  from: string
  to: string[]
}

let count = 0

Bun.listen<State>({
  hostname: '127.0.0.1',
  port,
  socket: {
    open(s) {
      s.data = { buf: '', data: null, from: '', to: [] }
      s.write('220 localhost smtp-sink ready\r\n')
    },
    data(s, chunk) {
      const st = s.data
      st.buf += chunk.toString('utf8')
      for (;;) {
        if (st.data !== null) {
          const end = st.buf.indexOf('\r\n.\r\n')
          if (end < 0) return
          const message = (st.data + st.buf.slice(0, end)).replace(/\r\n\.\./g, '\r\n.')
          st.buf = st.buf.slice(end + 5)
          st.data = null
          const id = `${Date.now()}-${++count}`
          writeFileSync(`${dir}/${id}.eml`, message + '\r\n')
          console.log(`saved ${id}.eml  from=${st.from} to=${st.to.join(',')}  ${message.length} bytes`)
          s.write(`250 OK queued as ${id}\r\n`)
          continue
        }
        const i = st.buf.indexOf('\r\n')
        if (i < 0) return
        const line = st.buf.slice(0, i)
        st.buf = st.buf.slice(i + 2)
        const cmd = line.slice(0, 4).toUpperCase()
        if (cmd === 'EHLO' || cmd === 'HELO') s.write('250-localhost\r\n250-SIZE 10485760\r\n250 8BITMIME\r\n')
        else if (cmd === 'MAIL') { st.from = line.slice(10).trim(); st.to = []; s.write('250 OK\r\n') }
        else if (cmd === 'RCPT') {
          const to = line.slice(8).trim()
          if (to.includes('+reject')) s.write('550 5.1.1 No such user here\r\n')
          else if (to.includes('+later')) s.write('451 4.3.0 Mailbox busy, try again later\r\n')
          else { st.to.push(to); s.write('250 OK\r\n') }
        }
        else if (cmd === 'DATA') { st.data = ''; s.write('354 End data with <CR><LF>.<CR><LF>\r\n') }
        else if (cmd === 'RSET') { st.from = ''; st.to = []; s.write('250 OK\r\n') }
        else if (cmd === 'NOOP') s.write('250 OK\r\n')
        else if (cmd === 'QUIT') { s.write('221 Bye\r\n'); s.end() ; return }
        else s.write('502 Command not implemented\r\n')
      }
    },
  },
})

console.log(`smtp-sink listening on 127.0.0.1:${port}; messages go to ${dir}/`)
