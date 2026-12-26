/** Read one delivery snapshot. No project config, log contents, commands or new evidence. */
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { testPlan } from '../../kernel/src/index.mjs'

const fields = ['fingerprint', 'sourceCheck', 'execute', 'observe']
const logName = id => `step-${id.replace(/[^\w.-]/g, '_')}.out`
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN
const duration = (start, end) => Number.isFinite(end - start) && end >= start ? end - start : null
const validRun = id => typeof id === 'string' && /^[a-zA-Z0-9][\w.-]*$/.test(id)

// runStep opens the file immediately before spawn. Last write can precede exit
// by minutes. Never subtract the span from elapsed time and label it hashing.
async function logWindow(file, start, end) {
  const stat = await lstat(file).catch(() => null)
  if (!stat?.isFile() || !stat.size || !(stat.birthtimeMs > 0)) return null
  const first = Math.trunc(stat.birthtimeMs), last = Math.trunc(stat.mtimeMs)
  if (!(start <= first && first <= last && last <= end)) return null
  return { before: first - start, span: last - first, after: end - last }
}

function summarize(rows) {
  const timed = rows.filter(s => s.elapsedMs !== null)
  const measured = rows.filter(s => s.timingMs)
  const logged = rows.filter(s => s.logWindowMs)
  const reused = timed.filter(s => s.execution === 'reused')
  const sum = group => group.length ? group.reduce((n, s) => n + s.elapsedMs, 0) : null
  const sums = (group, key, names) => group.length ? Object.fromEntries(
    names.map(name => [name, group.reduce((n, s) => n + s[key][name], 0)])) : null
  return {
    count: rows.length, timed: timed.length, stepMs: sum(timed),
    reused: reused.length, reusedMs: sum(reused),
    measured: measured.length, timingMs: sums(measured, 'timingMs', fields),
    logged: logged.length, logWindowMs: sums(logged, 'logWindowMs', ['before', 'span', 'after']),
  }
}

// Longest chain in the selected graph, weighted by observed step durations.
// Missing costs or edges would make a partial plan look deceptively cheap.
function criticalPath(selected, rows) {
  const plan = testPlan(selected)
  if (!plan.ok || !plan.order.length) return null
  const elapsed = new Map(rows.map(s => [s.id, s.elapsedMs]))
  const after = new Map(selected.map(s => [s.id, s.after ?? []]))
  const costs = new Map(), parent = new Map()
  const longest = ids => ids.reduce((best, id) => !best || costs.get(id) > costs.get(best) ? id : best, null)
  for (const id of plan.order) {
    if (elapsed.get(id) == null) return null
    const prev = longest(after.get(id))
    parent.set(id, prev)
    costs.set(id, elapsed.get(id) + (prev ? costs.get(prev) : 0))
  }
  const end = longest(plan.order), ids = []
  for (let id = end; id; id = parent.get(id)) ids.push(id)
  return { ids: ids.reverse(), elapsedMs: costs.get(end) }
}

/** Omit runId for status.json. A saved snapshot can also be inspected after moving the tree. */
export async function deliveryTimings({ root, runId }) {
  if (runId !== undefined && !validRun(runId)) throw Error('Invalid delivery run id')
  const home = join(root, '.vibeubi', 'delivery')
  const file = runId ? join(home, runId, 'report.json') : join(home, 'status.json')
  // Ignore embedded absolute paths (outDir, evidence.log and logPath).
  for (const dir of [join(root, '.vibeubi'), home, ...(runId ? [join(home, runId)] : [])]) {
    if (!(await lstat(dir)).isDirectory()) throw Error('Expected a local delivery directory')
  }
  if (!(await lstat(file)).isFile()) throw Error('Expected a local delivery report')
  const report = JSON.parse(await readFile(file, 'utf8'))
  if (report?.kind !== 'delivery' || !validRun(report.runId) || (runId && runId !== report.runId) ||
      !report.steps || typeof report.steps !== 'object' || Array.isArray(report.steps)) {
    throw Error('Invalid or mismatched delivery report')
  }
  const dir = join(home, report.runId)
  const canReadLogs = await lstat(dir).then(s => s.isDirectory(), () => false)
  const selected = Array.isArray(report.plan?.steps) ? report.plan.steps.filter(s => s?.selected) : []
  const phase = new Map(selected.map(s => [s.id, s.phase]))
  const collisions = new Map()
  for (const id of Object.keys(report.steps)) {
    const name = logName(id)
    collisions.set(name, (collisions.get(name) ?? 0) + 1)
  }
  const steps = []
  for (const [id, row] of Object.entries(report.steps)) {
    const start = timestamp(row?.startedAt), end = timestamp(row?.finishedAt)
    const elapsedMs = duration(start, end)
    let timingMs = null, logWindowMs = null
    if (elapsedMs !== null && fields.every(k => Number.isFinite(row.timingMs?.[k]) && row.timingMs[k] >= 0)) {
      timingMs = Object.fromEntries(fields.map(k => [k, row.timingMs[k]]))
    } else if (elapsedMs !== null && canReadLogs && row.execution !== 'reused' && collisions.get(logName(id)) === 1) {
      logWindowMs = await logWindow(join(dir, logName(id)), start, end)
    }
    steps.push({ id, phase: row?.phase ?? phase.get(id) ?? 'unknown', status: row?.status,
      execution: row?.execution ?? null, elapsedMs, timingMs, logWindowMs })
  }
  const phases = Array.from(Map.groupBy(steps, s => s.phase), ([phase, group]) => ({ phase, ...summarize(group) }))
  const { requests, scans, scanMs } = report.sourceChecks ?? {}
  const sourceChecks = Number.isSafeInteger(requests) && Number.isSafeInteger(scans) && requests >= scans &&
    scans >= 0 && Number.isFinite(scanMs) && scanMs >= 0 ? { requests, scans, scanMs } : null
  return {
    ...(sourceChecks && { sourceChecks }),
    kind: 'diagnostic', runId: report.runId, mode: report.mode, status: report.status,
    wallMs: duration(timestamp(report.startedAt), timestamp(report.finishedAt)),
    totals: summarize(steps), phases, criticalPath: criticalPath(selected, steps), steps,
  }
}

function time(ms) {
  if (ms === null) return 'unknown'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(2)}min`
}
export function formatTimings(result) {
  const { runId, mode, status, wallMs, totals, phases, criticalPath, steps } = result
  const lines = [
    `Delivery timings · ${runId} · ${mode ?? 'unknown'} · ${status} · diagnostic only`,
    `Wall ${time(wallMs)} · step sum ${time(totals.stepMs)} · timed ${totals.timed}/${totals.count} · reused ${totals.reused}` +
      (totals.reused ? ` (${time(totals.reusedMs)})` : ''),
    ...phases.map(p => `  ${p.phase}  ${time(p.stepMs)}  (${p.timed}/${p.count} timed)`),
  ]
  if (result.sourceChecks) {
    const { requests, scans, scanMs } = result.sourceChecks
    lines.push(`Source checks · ${requests} requests · ${scans} scans · ${time(scanMs)} scanning`)
  }
  if (totals.measured) {
    lines.push(`Measured (${totals.measured} steps)  ${fields.map(k => `${k} ${time(totals.timingMs[k])}`).join(' · ')}`)
  }
  if (totals.logged) {
    const { before, span, after } = totals.logWindowMs
    lines.push(`Log estimates (${totals.logged} steps)  before open ${time(before)} · open to last write ${time(span)} · after last write ${time(after)}`,
      'Log timestamps cannot isolate command or hashing time. A command can continue after its last write.')
  }
  if (steps.some(s => s.elapsedMs !== null && !s.timingMs && !s.logWindowMs && s.execution !== 'reused')) {
    lines.push('Some steps have only elapsed times.')
  }
  if (criticalPath) lines.push(`Longest dependency chain ${time(criticalPath.elapsedMs)}  ${criticalPath.ids.join(' → ')}`)
  const slow = steps.filter(s => s.elapsedMs !== null).sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 5)
  if (slow.length) lines.push('Slowest steps', ...slow.map(s => `  ${time(s.elapsedMs)}  ${s.id}  ${s.execution ?? s.status}`))
  return lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
}
