// What the dashboard, the side panel and the OpenCode plugin agree on. Looks belong in their own
// files. opencode-plugin/jobs.js is a copy of this file: `cp server/jobs.js opencode-plugin/`.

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

// Every running job has a bar. `percent` is null when nobody has measured the job: draw something
// that can't be read as an amount. `still` means it may not be moving, so don't animate it.
const LATE = 60       // seconds without a report before a machine's numbers stop counting as current
const OLD = 60        // same, for a percent the reporter is only relaying
const barOf = j => ({
  percent: j.percent ?? null,
  still: j.state === 'stalled' || j.stage === 'Paused' || j.age_s > LATE || j.progress_age_s > OLD,
})

// Successes in a row with the same name, on the same machine and from the same source, as one entry:
// the newest, with `times` and the total time. Another machine's jobs in between don't matter.
function foldHistory(history) {
  const FULL = 25     // the server sends this many per source, so a longer run is cut off
  const BREAK = 1800  // seconds of nothing between two that makes them separate runs
  const out = [], open = new Map(), rows = new Map()
  for (const h of history) {
    const from = h.machine + '\n' + h.app, last = open.get(from)
    rows.set(h.app, (rows.get(h.app) || 0) + 1)
    if (last && last.state === 'complete' && h.state === 'complete' && last.name === h.name && last.since - h.ts < BREAK) {
      last.times++
      last.elapsed_s = (last.elapsed_s || 0) + (h.elapsed_s || 0)
      last.since = h.ts - (h.elapsed_s || 0)
      last.more = rows.get(h.app) >= FULL
      continue
    }
    const entry = { ...h, times: 1, more: false, since: h.ts - (h.elapsed_s || 0) }
    open.set(from, entry)
    out.push(entry)
  }
  return out
}
const foldedName = h => h.times > 1 ? `${h.name}, ${h.times}${h.more ? '+' : ''} ${h.app === 'Agent' ? 'runs' : 'renders'}` : h.name

const duration = s => {
  s = Math.max(0, Math.round(s))
  if (s >= 172800) return `${Math.floor(s / 86400)} days`
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`
}

// `age` is how old the numbers on screen are, or null when there are none.
const feedAlert = (problem, age) => (problem || 'The status feed has stopped updating.') +
  (age == null ? '' : ` Showing what was true ${duration(age)} ago.`)

// The side panel's sections as plain data. `when` turns a time in seconds into words, and `stale`
// says the whole feed is out of date. A card is { key, name, right, bad, bar, rows, parts, after };
// `bar` is null or { percent, still } (see barOf), and a row is { left, right, tone }, with tone '',
// 'faint', 'attention' or 'bad'.
function panelView(state, when, stale = false) {
  const DONE = { complete: 'Finished', failed: 'Failed', cancelled: 'Stopped' }
  const about = s => s < 60 ? 'under 1m' : s < 3600 ? `${Math.round(s / 60)}m` : duration(s)
  const row = (left, right = '', tone = '') => ({ left, right, tone })
  const card = (key, name, rest) => ({ key, name, right: '', bad: false, bar: null, rows: [], parts: [], after: [], ...rest })

  // Name and percent, bar, what it's doing and how long is left.
  function work(j, name, part) {
    const key = `${j.machine}/${j.app}/${j.id}`
    if (j.state === 'queued') return card(key, name, { rows: [row(status(j))] })
    const old = j.age_s > LATE || j.progress_age_s > OLD
    const doing = [status(j), j.detail, j.frames_total ? `${j.frames_done || 0} of ${j.frames_total} frames` : ''].filter(Boolean).join(', ')
    const left = !old && j.eta_s != null ? `est. ${about(j.eta_s)} left` : ''
    const rows = [row(doing, left || (part && j.percent == null && j.elapsed_s ? `${duration(j.elapsed_s)} so far` : ''))]
    const bar = barOf(j)
    if (j.state === 'stalled') rows.push(row('Looks stuck', '', 'attention'))
    if (j.progress_age_s > OLD) rows.push(row(`Progress last reported ${duration(j.progress_age_s)} ago`, '', 'attention'))
    return card(key, name, { bar: { ...bar, still: bar.still || stale }, right: j.percent != null ? `${Math.floor(j.percent)}%` : '', rows })
  }
  function live(j) {
    const c = work(j, j.name)
    c.rows.push(row(`${j.machine}, ${j.apps.map(source).join(' + ')}`, j.elapsed_s ? `${duration(j.elapsed_s)} so far` : '', 'faint'))
    c.parts = j.parts.map(p => work(p, `${source(p.app)}: ${p.name}`, true))
    if (j.age_s > LATE) c.after.push(row(`${j.machine} last reported ${duration(j.age_s)} ago`, '', 'attention'))
    else if (j.quiet_s > 60) c.after.push(row(`Last output ${duration(j.quiet_s)} ago`, '', 'faint'))
    return c
  }
  function done(j) {
    const failed = j.state === 'failed'
    const rows = [row(`${j.machine}, ${source(j.app)}${j.elapsed_s ? `, took ${duration(j.elapsed_s)}${j.times > 1 ? ' in all' : ''}` : ''}`, when(j.ts), 'faint')]
    if (failed && j.error) rows.push(row(String(j.error).slice(0, 300), '', 'bad'))
    return card(`${j.machine}/${j.app}/${j.name}/${j.ts}`, foldedName(j), { right: DONE[j.state] || (j.error ? `Ended, ${j.error}` : 'Ended'), bad: failed, rows })
  }
  function offline(name) {
    const all = state.machines.filter(m => m.machine === name), off = all.filter(m => !m.online)
    return card(name, off.length === all.length ? name : `${name}, ${off.map(m => source(m.app)).join(' and ')}`,
      { rows: [row(`Not heard from in ${duration(Math.min(...off.map(m => m.age_s)))}`, '', 'faint')] })
  }
  const jobs = liveJobs(state.machines)
  return {
    running: jobs.filter(j => j.state !== 'queued').map(live),
    next: jobs.filter(j => j.state === 'queued').map(live),
    recent: foldHistory(state.history.filter(j => !j.covered)).slice(0, 10).map(done),
    offline: [...new Set(state.machines.filter(m => !m.online).map(m => m.machine))].map(offline),
  }
}

if (typeof module === 'object') module.exports = { liveJobs, foldHistory, duration, feedAlert, panelView }
