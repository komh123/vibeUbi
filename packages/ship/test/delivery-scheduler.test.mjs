import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { planOutcome } from '../../kernel/src/index.mjs'
import { scheduleDelivery } from '../src/delivery-scheduler.mjs'

const step = (id, fields) => ({ id, parallel: true, ...fields })

// Give each callback a manually controlled finish. No timing comparison is
// needed to prove overlap, a free slot being refilled, or an exclusive barrier.
function controlled(steps, options = {}) {
  const statuses = {}, started = [], active = new Set()
  const gates = new Map(steps.map(s => [s.id, Promise.withResolvers()]))
  const done = scheduleDelivery({
    steps, statuses, ...options,
    async runStep({ id }) {
      started.push(id)
      active.add(id)
      try { statuses[id] = await gates.get(id).promise }
      finally { active.delete(id) }
    },
  })
  return {
    statuses, started, active, done,
    finish: (id, status = 'pass') => gates.get(id).resolve({ status }),
    reject: (id, error) => gates.get(id).reject(error),
  }
}

test('default concurrency preserves serial topological order even with parallel flags', async () => {
  const run = controlled([step('second', { after: ['first'] }), step('first'), step('third')])
  for (const id of ['first', 'second', 'third']) {
    await tick()
    assert.deepEqual([...run.active], [id])
    run.finish(id)
  }
  await run.done
})

test('resource contention leaves slots for independent steps and releases every lock on failure', async () => {
  const steps = [
    step('a', { resources: ['db', 'port'] }), step('b', { resources: ['port'] }),
    step('c', { resources: ['db'] }), step('d'), step('e'),
  ]
  const run = controlled(steps, { concurrency: 2 })
  await tick()
  assert.deepEqual([...run.active], ['a', 'd'])
  run.finish('a', 'fail')
  await tick()
  assert.deepEqual([...run.active], ['d', 'b'])
  run.finish('d')
  await tick()
  assert.deepEqual([...run.active], ['b', 'c'])
  for (const id of ['b', 'c', 'e']) run.finish(id)
  await run.done
  assert.equal(planOutcome(steps, run.statuses).items.filter(s => s.status === 'pass').length, 4)
})

test('a serial step fences both sides even when a later step has no dependencies', async () => {
  const barriers = [
    { parallel: undefined }, { parallel: 'true' }, { parallel: false },
    { mutates: true }, { live: true }, { deployment: true },
    ...['stage', 'deploy', 'deployment', 'promote', 'swap', 'proof', 'live', 'rollback', 'cleanup'].map(phase => ({ phase })),
  ]
  for (const fields of barriers) {
    const run = controlled([step('a'), step('b'), step('barrier', fields), step('d')], { concurrency: 4 })
    run.finish('a')
    await tick()
    assert.deepEqual(run.started, ['a', 'b'], JSON.stringify(fields))
    run.finish('b')
    await tick()
    assert.deepEqual([...run.active], ['barrier'])
    run.finish('barrier')
    run.finish('d')
    await run.done
    assert.deepEqual(run.started, ['a', 'b', 'barrier', 'd'])
  }
})

test('expanded preflight and full-only dependencies gate ordinary work and retain root failures', async () => {
  const steps = [
    step('publish', { mutates: true, after: ['build'] }),
    step('build', { after: ['a', 'b', 'full', 'other'] }),
    step('full', { fullOnly: true, after: ['a', 'b'] }),
    step('other', { fullOnly: true, after: ['a', 'b'] }),
    step('a', { phase: 'preflight' }), step('b', { phase: 'preflight' }),
  ]
  const run = controlled(steps, { concurrency: 4 })
  run.finish('b')
  await tick()
  assert.deepEqual(run.started, ['a', 'b'])
  run.finish('a')
  await tick()
  assert.deepEqual([...run.active], ['full', 'other'])
  run.finish('full', 'fail')
  run.finish('other')
  await run.done
  assert.deepEqual(run.started, ['a', 'b', 'full', 'other'])
  const result = planOutcome(steps, run.statuses)
  assert.deepEqual(result.items.find(s => s.id === 'publish').blockedBy, ['full'])
})

test('a pass awaiting its final checkpoint cannot unblock a dependent', async () => {
  const steps = [step('a'), step('child', { after: ['a'] }), step('b')]
  const statuses = {}, started = [], checkpoint = Promise.withResolvers()
  const done = scheduleDelivery({ steps, statuses, concurrency: 3, async runStep({ id }) {
    started.push(id)
    statuses[id] = { status: 'pass' }
    if (id === 'a') await checkpoint.promise
  } })
  await tick()
  assert.deepEqual(started, ['a', 'b'])
  checkpoint.resolve()
  await done
  assert.deepEqual(started, ['a', 'b', 'child'])
})

test('orchestration errors stop dispatch and drain other in-flight callbacks before rejecting', async () => {
  const run = controlled([step('a'), step('b'), step('c')], { concurrency: 2 })
  let settled = false
  const rejected = assert.rejects(run.done, /checkpoint failed/).then(() => { settled = true })
  run.reject('a', Error('checkpoint failed'))
  await tick()
  assert.deepEqual([...run.active], ['b'])
  assert.equal(settled, false)
  run.reject('b', Error('second failure'))
  await rejected
  assert.deepEqual(run.started, ['a', 'b'])
})

test('a synchronous callback exception stops even the initial dispatch loop', async () => {
  const started = []
  await assert.rejects(scheduleDelivery({
    steps: [step('a'), step('b')], statuses: {}, concurrency: 2,
    runStep(s) { started.push(s.id); throw Error('cannot save') },
  }), /cannot save/)
  assert.deepEqual(started, ['a'])
})

test('abort drains work, marks ready items not-run, and preserves blocked attribution', async () => {
  const controller = new AbortController()
  const steps = [step('a'), step('b'), step('c'), step('child', { after: ['c'] }), step('d', { mutates: true })]
  const run = controlled(steps, { concurrency: 2, signal: controller.signal })
  controller.abort()
  run.finish('a')
  run.finish('b')
  await run.done
  assert.deepEqual(run.started, ['a', 'b'])
  for (const id of ['c', 'd']) assert.deepEqual(run.statuses[id], { status: 'not-run', reason: 'Delivery interrupted' })
  assert.deepEqual(planOutcome(steps, run.statuses).items.find(s => s.id === 'child').blockedBy, ['c'])
})

test('an expired delivery budget prevents even the first dispatch', async () => {
  const run = controlled([step('a'), step('b')], { concurrency: 2, deadline: 0 })
  await run.done
  assert.deepEqual(run.started, [])
  assert.deepEqual(run.statuses.b, { status: 'not-run', reason: 'Total delivery budget exceeded' })
})

test('a slot freed at the deadline cannot start another step', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const run = controlled([step('a'), step('b'), step('c')], { concurrency: 2, deadline: 2000 })
  now = 2000
  run.finish('a')
  run.finish('b')
  await run.done
  assert.deepEqual(run.started, ['a', 'b'])
  assert.deepEqual(run.statuses.c, { status: 'not-run', reason: 'Total delivery budget exceeded' })
})

test('invalid limits, lock names, and graph edges are rejected before execution', async () => {
  const validate = options => scheduleDelivery({ steps: [step('a')], statuses: {}, runStep: assert.fail, ...options })
  for (const concurrency of [0, -1, 1.5, '2', NaN, Infinity, null]) await assert.rejects(validate({ concurrency }), /concurrency/)
  for (const resources of ['db', null, [''], [' db'], [1]]) {
    await assert.rejects(validate({ steps: [step('a'), step('b', { resources })] }), /resources/)
  }
  await assert.rejects(validate({ steps: [step('a', { after: ['unknown'] })] }), /unknown item/)
})
