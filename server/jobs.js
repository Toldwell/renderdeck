// What the dashboard and the side panel agree on. Looks belong in their own files.

const source = app => ({ 'DaVinci Resolve': 'Resolve', 'After Effects': 'AE' })[app] || app

function status(j) {
  if (j.stage) return j.stage
  if (j.state === 'queued') return 'Waiting to start'
  return j.app === 'Agent' ? 'Running' : 'Rendering'
}

// Every live job once, running ones first. A render that a supervised job is running (`covers`) is
// folded into that job: with one, the job takes on whatever it doesn't know itself; with several,
// they are listed under it as `parts`.
function liveJobs(machines) {
  const jobs = machines.flatMap(m => m.jobs.filter(j => ['queued', 'rendering', 'stalled'].includes(j.state))
    .map(j => ({ ...j, machine: m.machine, app: m.app, apps: [m.app], age_s: m.age_s, parts: [] })))
  const key = (machine, id) => machine + '\n' + id
  const others = new Map(jobs.filter(j => j.app !== 'Agent').map(j => [key(j.machine, j.id), j]))
  for (const j of jobs) {
    if (j.app !== 'Agent') continue
    for (const id of j.covers || []) {
      const k = key(j.machine, id)
      if (others.has(k)) j.parts.push(others.get(k))
      others.delete(k)
    }
    j.apps.push(...new Set(j.parts.map(p => p.app)))
    if (j.parts.length !== 1) continue
    const [p] = j.parts
    if (j.percent == null) for (const f of ['percent', 'frames_done', 'frames_total', 'eta_s']) j[f] = p[f]
    j.stage ||= status(p)
    if (p.state === 'stalled') j.state = 'stalled'
    j.parts = []
  }
  const rank = j => j.state === 'queued' ? 2 : j.percent || j.elapsed_s ? 0 : 1
  return jobs.filter(j => j.app === 'Agent' || others.has(key(j.machine, j.id))).sort((a, b) => rank(a) - rank(b))
}
