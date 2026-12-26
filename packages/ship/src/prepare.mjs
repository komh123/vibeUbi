// Project the actual incremental plan, preserving every dependency (including
// implicit barriers). Never turn a promotion into a build by filtering an edge.
export function preparationSteps(plan, steps) {
  if (plan.mode !== 'incremental') throw Error('prepare is incremental only; full or major changes require delivery')
  const targets = new Map(steps.map(s => [s.id, s]))
  const rows = plan.steps.filter(row => row.selected && targets.get(row.id).prepare === true)
  if (!rows.length) throw Error('No selected build or offline test opted into prepare')
  const keep = new Set(rows.map(row => row.id))
  for (const row of rows) {
    const step = targets.get(row.id)
    const build = step.phase === 'build' && !step.expectsTests && step.reuse === true && (step.outputs?.length || step.identity?.length)
    const offline = step.phase === 'offline-test' && step.reuseTests === true
    if ((!build && !offline) || step.live || step.mutates || step.deployment) {
      throw Error(`${step.id}: prepare requires a pinned reusable build or a reusable offline test`)
    }
  }
  for (const row of plan.steps) {
    if (!row.selected || row.phase !== 'preflight') continue
    const s = targets.get(row.id)
    if (s.mutates || s.live || s.deployment) throw Error(`${s.id}: cannot run a live preflight in prepare`)
    keep.add(row.id)
  }
  for (const row of plan.steps) if (keep.has(row.id)) {
    for (const id of row.after) if (!keep.has(id)) throw Error(`${row.id}: dependency ${id} is not eligible for prepare`)
  }
  return keep
}
