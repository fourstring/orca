// Inspect live daemon generation records under <userDataDir>/daemon (and relay) on Windows SSH hosts.
const text = JSON.stringify

export const ORCAD_DAEMON_INVENTORY_DONE = 'ORCAD_DAEMON_INVENTORY_DONE'
export const ORCAD_DAEMON_INVENTORY_INCOMPLETE = 'INCOMPLETE'

export type OrcadWindowsHostDaemonOp = 'live-daemon-generations'

/** Inject after the host script defines fs, path, answer and ops. */
export const ORCAD_WINDOWS_HOST_DAEMON_OPS = `
Object.assign(ops, {
  'live-daemon-generations'(userDataDir) {
    const dirs = [path.join(userDataDir, 'daemon'), path.join(userDataDir, 'daemon', 'relay')]
    const lines = []
    for (const dir of dirs) {
      let stats
      try { stats = fs.lstatSync(dir) } catch (error) {
        if (error.code === 'ENOENT') continue
        return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)})
      }
      if (!stats.isDirectory()) return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)})
      let names
      try { names = fs.readdirSync(dir) } catch { return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)}) }
      const gens = new Set()
      for (const name of names) {
        const match = /^daemon-v(\\d+)\\.(?:pid|token|sock)$/.exec(name)
        if (match) gens.add(match[1])
      }
      for (const gen of [...gens].sort((a, b) => Number(a) - Number(b))) {
        const pidFile = path.join(dir, 'daemon-v' + gen + '.pid')
        if (!fs.existsSync(pidFile)) {
          if (fs.existsSync(path.join(dir, 'daemon-v' + gen + '.sock'))) {
            return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)})
          }
          continue
        }
        let raw
        try { raw = fs.readFileSync(pidFile, 'utf8') } catch { return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)}) }
        let pid = null
        try {
          const parsed = JSON.parse(raw.trim())
          if (parsed && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) pid = parsed.pid
        } catch {
          if (/^[1-9]\\d*$/.test(raw.trim())) pid = Number(raw.trim())
        }
        if (pid === null) return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)})
        try {
          process.kill(pid, 0)
          lines.push('LIVE_RECORD ' + raw.replace(/[\\r\\n]+/g, ' ').trim())
        } catch (error) {
          if (error.code !== 'ESRCH') return answer(${text(`${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`)})
        }
      }
    }
    lines.push(${text(ORCAD_DAEMON_INVENTORY_DONE)})
    answer(lines.join('\\n') + '\\n')
  }
})
`
