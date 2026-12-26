import { readyToRun, testPlan } from '../../kernel/src/index.mjs'

// Opting in never makes a deployment or a live observation safe to overlap.
// The project must declare the semantics of arbitrary commands.
const serialPhase = /(?:^|[-_])(deploy|deployment|stage|promote|promotion|swap|rollback|proof|prove|live|cleanup)(?:$|[-_])/i
export const hasSerialEffects = s => !!(s.mutates || s.live || s.deployment || serialPhase.test(s.phase))
const canOverlap = s => s.parallel === true && !hasSerialEffects(s)

export function validateScheduling(steps, concurrency = 1) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw Error('delivery.concurrency must be a positive integer')
  }
  for (const s of steps) {
    if (s.resources === undefined) continue
    if (!Array.isArray(s.resources) || [...s.resources].some(r => typeof r !== 'string' || !r || r !== r.trim())) {
      throw Error(`${s.id}: resources must be an array of non-empty, trimmed strings`)
    }
  }
}

/**
 * Run the selected graph, including the checklist's expanded barrier edges.
 * runStep publishes a terminal row in statuses and enforces the signal and
 * deadline for in-flight work. Throwing here means orchestration itself failed.
 * Drain before returning so the caller can safely release the delivery lock.
 */
export async function scheduleDelivery({ steps, statuses, concurrency = 1, signal, deadline = Infinity, runStep }) {
  validateScheduling(steps, concurrency)
  const plan = testPlan(steps)
  if (!plan.ok) throw Error(plan.violations.join('\n'))
  const byId = new Map(steps.map(s => [s.id, s]))
  const ordered = plan.order.map(id => byId.get(id))
  const stopped = () => signal?.aborted ? 'Delivery interrupted'
    : Date.now() >= deadline ? 'Total delivery budget exceeded' : null

  // Each serial step fences both sides in the original topological order.
  // Within a parallel group a busy resource must not stall unrelated work.
  async function group(members) {
    const pending = new Set(members)
    const running = new Map()
    const held = new Set()
    let fatal
    async function invoke(s) {
      try { await runStep(s) } catch (error) { fatal ??= { error } }
      return s
    }
    while (pending.size || running.size) {
      for (const s of pending) {
        if (fatal || stopped() || running.size >= concurrency) break
        // A row may already say pass while its last checkpoint is still saving.
        if (s.after?.some(id => running.has(id)) || !readyToRun(s, statuses)) continue
        if (s.resources?.some(r => held.has(r))) continue
        pending.delete(s)
        for (const resource of s.resources ?? []) held.add(resource)
        running.set(s.id, invoke(s))
      }
      if (!running.size || fatal || stopped()) break
      const done = await Promise.race(running.values())
      running.delete(done.id)
      for (const resource of done.resources ?? []) held.delete(resource)
    }
    await Promise.all(running.values())
    if (fatal) throw fatal.error
    // Leave failed prerequisites to the kernel's planOutcome for attribution.
    const reason = stopped()
    if (reason) for (const s of pending) {
      if (readyToRun(s, statuses)) statuses[s.id] = { status: 'not-run', reason }
    }
  }

  for (let start = 0; start < ordered.length;) {
    let end = start + 1
    if (concurrency > 1 && canOverlap(ordered[start])) {
      while (end < ordered.length && canOverlap(ordered[end])) end++
    }
    await group(ordered.slice(start, end))
    start = end
  }
}
