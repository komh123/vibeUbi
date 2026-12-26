import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { testRanVerdict } from '../../kernel/src/index.mjs'

export function validateOfflineStep(step) {
  if (step.reuseTests === undefined || step.reuseTests === false) return
  if (step.reuseTests !== true || step.phase !== 'offline-test' || step.expectsTests !== true ||
      !Array.isArray(step.cmd) || !step.cmd.length || [...step.cmd].some(arg => typeof arg !== 'string') || !step.cmd[0].trim() ||
      step.mutates || step.live || step.deployment || step.fullOnly || step.reuse || step.scope === 'build' ||
      step.outputs || step.identity || [step.priority, step.severity].includes('P0')) {
    throw Error(`${step.id}: reuseTests requires a non-P0 offline-test command with expectsTests: true and no live effects or artifact reuse`)
  }
}

// Receipt paths are reconstructed locally, never taken from a saved JSON path.
export async function observeTestLog({ root, runId, step }) {
  for (const name of [runId, step.id]) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw Error('Invalid test log identity')
  }
  const log = join(await realpath(root), '.vibeubi', 'delivery', runId, 'step-' + step.id + '.out')
  if (!(await lstat(log)).isFile() || await realpath(log) !== log) throw Error('Expected a local test log')
  const bytes = await readFile(log)
  const verdict = testRanVerdict(step.id, bytes.toString())
  if (!verdict.ok) throw Error(verdict.reason)
  if (!Number.isSafeInteger(verdict.passed) || verdict.passed < 1) throw Error('Invalid recorded test count')
  return { hash: createHash('sha256').update(bytes).digest('hex'), passed: verdict.passed, log }
}

// An offline check cannot reuse evidence across an unpinned prerequisite.
// Preflight barriers only admit the run; they are always performed afresh.
export function reusableTestIds(steps, features) {
  const byId = new Map(steps.map(s => [s.id, s]))
  const fresh = new Set(features.filter(f => [f.priority, f.severity].includes('P0')).flatMap(f => f.steps))
  for (const s of steps) if ([s.priority, s.severity].includes('P0')) fresh.add(s.id)
  for (const id of fresh) for (const dep of byId.get(id)?.after ?? []) fresh.add(dep)
  const eligible = new Set()
  const check = s => {
    if (s.phase === 'preflight') return true
    if (eligible.has(s.id)) return true
    if (s.live || s.deployment || s.mutates || fresh.has(s.id)) return false
    if (!(s.phase === 'build' && (s.outputs?.length || s.identity?.length)) && !s.reuseTests) return false
    if ((s.after ?? []).some(id => !check(byId.get(id)))) return false
    eligible.add(s.id)
    return true
  }
  return new Set(steps.filter(s => s.reuseTests && check(s)).map(s => s.id))
}
