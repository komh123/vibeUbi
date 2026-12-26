import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliver } from '../src/delivery.mjs'

const step = (id, fields) => ({ id, parallel: true, ...fields })
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const timeout = { timeout: 30000 }

async function fixture(t, steps, concurrency = 2) {
  const root = await mkdtemp(join(tmpdir(), 'ubi-parallel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim()
  await writeFile(join(root, '.gitignore'), '.vibeubi/\n')
  await writeFile(join(root, 'source'), 'initial')
  git('init')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture')
  const features = [{ id: 'app', covers: ['**'], steps: steps.map(s => s.id) }]
  return { root, config: { concurrency, steps, features }, home: join(root, '.vibeubi/delivery'), git }
}

// Both callbacks must be inside execute before either may return. The timeout
// guards against a deadlock, never decides whether the steps actually overlap.
function rendezvous(action = () => {}) {
  const gate = Promise.withResolvers()
  let arrivals = 0
  return () => {
    if (++arrivals === 2) gate.resolve(Promise.resolve().then(action))
    return gate.promise
  }
}

async function checkpoints({ root, home }) {
  const latest = await readJson(join(home, 'status.json'))
  const saved = await readJson(join(home, latest.runId, 'report.json'))
  const checklist = await readJson(join(root, '.vibeubi/checklist.json'))
  assert.deepEqual(latest, saved)
  assert.deepEqual(checklist.execution, latest.steps)
  assert.equal(checklist.status, latest.status)
  return latest
}

test('parallel builds checkpoint both running rows, timing fields and independently reusable evidence', timeout, async t => {
  const builds = ['client', 'server']
  const f = await fixture(t, [
    ...builds.map(id => step(id, { phase: 'build', outputs: ['.vibeubi/' + id], reuse: true })),
    step('accept', { after: builds }),
  ])
  const together = rendezvous(async () => {
    const mid = await checkpoints(f)
    for (const id of builds) assert.equal(mid.steps[id].status, 'running')
  })
  const report = await deliver({ ...f, execute: async s => {
    if (builds.includes(s.id)) {
      await together()
      await writeFile(join(f.root, s.outputs[0]), 'built ' + s.id)
    }
    return { ok: true }
  } })
  assert.equal(report.status, 'passed', JSON.stringify(report.steps))
  const final = await checkpoints(f)
  assert.equal(final.status, 'passed')
  for (const id of [...builds, 'accept']) {
    const row = final.steps[id]
    assert.equal(row.status, 'pass')
    for (const key of ['fingerprint', 'sourceCheck', 'execute', 'observe']) {
      assert.ok(Number.isFinite(row.timingMs[key]) && row.timingMs[key] >= 0, id + ' ' + key)
    }
  }
  const calls = []
  const resumed = await deliver({ ...f, changed: ['source'], execute: async s => {
    calls.push(s.id)
    return { ok: true }
  } })
  assert.equal(resumed.status, 'passed')
  assert.deepEqual(calls, ['accept'])
  for (const id of builds) {
    assert.equal(resumed.steps[id].execution, 'reused')
    assert.equal(resumed.steps[id].outputHash, report.steps[id].outputHash)
    assert.equal(resumed.steps[id].timingMs.execute, 0)
  }
})

test('parallel failure blocks only dependents, preserves independent progress and never advances baseline', timeout, async t => {
  const f = await fixture(t, [
    step('bad'), step('good'), step('dependent', { after: ['bad'] }),
    step('another', { after: ['good'] }), step('promote', { after: ['dependent'], mutates: true }),
  ])
  const together = rendezvous(), calls = []
  const report = await deliver({ ...f, execute: async s => {
    calls.push(s.id)
    if (['bad', 'good'].includes(s.id)) await together()
    if (s.id === 'bad') throw Error('failed check')
    return { ok: true }
  } })
  assert.equal(report.status, 'failed')
  assert.deepEqual(calls.sort(), ['another', 'bad', 'good'])
  const saved = await checkpoints(f)
  assert.equal(saved.steps.bad.status, 'fail')
  assert.equal(saved.steps.another.status, 'pass')
  for (const id of ['dependent', 'promote']) assert.deepEqual(saved.steps[id].blockedBy, ['bad'])
  await assert.rejects(readFile(join(f.home, 'baseline.json')), { code: 'ENOENT' })
})

test('delivery respects shared resources and live fences while unrelated work overlaps', timeout, async t => {
  const f = await fixture(t, [
    step('first', { resources: ['browser'] }), step('second', { resources: ['browser'] }),
    step('independent'), step('live', { live: true }), step('later'),
  ], 4)
  const finished = new Set()
  const together = rendezvous(async () => {
    const mid = await checkpoints(f)
    assert.equal(mid.steps.first.status, 'running')
    assert.equal(mid.steps.independent.status, 'running')
    for (const id of ['second', 'live', 'later']) assert.equal(mid.steps[id]?.startedAt, undefined)
  })
  const report = await deliver({ ...f, execute: async s => {
    if (s.id === 'first' || s.id === 'independent') await together()
    if (s.id === 'second') assert.ok(finished.has('first'))
    if (s.id === 'live') assert.deepEqual(finished, new Set(['first', 'second', 'independent']))
    if (s.id === 'later') assert.ok(finished.has('live'))
    finished.add(s.id)
    return { ok: true }
  } })
  assert.equal(report.status, 'passed', JSON.stringify(report.steps))
  assert.equal(finished.size, 5)
})

test('source edits during concurrent execution invalidate both results before promotion and preserve the prior baseline', timeout, async t => {
  const f = await fixture(t, [
    step('left'), step('right'), step('promote', { after: ['left', 'right'], mutates: true }),
  ])
  const path = join(f.home, 'baseline.json')
  const prior = { runId: 'previous', commit: f.git('rev-parse', 'HEAD'), mode: 'incremental' }
  await mkdir(f.home, { recursive: true })
  await writeFile(path, JSON.stringify(prior))
  await writeFile(join(f.root, 'source'), 'candidate')
  const edit = rendezvous(() => writeFile(join(f.root, 'source'), 'drift'))
  const calls = []
  const report = await deliver({ ...f, execute: async s => {
    calls.push(s.id)
    await edit()
    return { ok: true }
  } })
  assert.equal(report.status, 'failed')
  assert.deepEqual(calls.sort(), ['left', 'right'])
  for (const id of calls) {
    assert.equal(report.steps[id].status, 'fail')
    assert.match(report.steps[id].reason, /source changed/i)
  }
  assert.equal(report.steps.promote.status, 'blocked')
  assert.deepEqual(await readJson(path), prior)
})

test('pinned outputs cannot make deployment, live observation or rollback reusable', timeout, async t => {
  const phases = ['deploy', 'live-proof', 'rollback']
  const f = await fixture(t, phases.map(id => step(id, { phase: id, reuse: true, outputs: ['.vibeubi/' + id] })))
  const calls = []
  const execute = async s => {
    calls.push(s.id)
    await writeFile(join(f.root, s.outputs[0]), s.id)
    return { ok: true }
  }
  for (let i = 0; i < 2; i++) {
    const report = await deliver({ ...f, changed: ['source'], execute })
    assert.equal(report.status, 'passed')
    for (const id of phases) assert.equal(report.steps[id].execution, 'ran')
  }
  assert.deepEqual(calls, [...phases, ...phases])
})

test('independent steps share waiting guards with a separate final source scan', timeout, async t => {
  const { deliveryTimings, formatTimings } = await import('../src/timings.mjs')
  const f = await fixture(t, [step('one'), step('two')])
  const together = rendezvous()
  const report = await deliver({ ...f, execute: async () => { await together(); return {ok:true} } })
  assert.equal(report.status, 'passed')
  assert.equal(report.sourceChecks.requests, 5, 'two before, two after, one before baseline')
  assert.equal(report.sourceChecks.scans, 3, 'one scan per group of waiting callers')
  const timing = await deliveryTimings({ root: f.root })
  assert.deepEqual(timing.sourceChecks, report.sourceChecks)
  assert.match(formatTimings(timing), /5 requests · 3 scans/)
  const next = await deliver({ ...f, changed: ['source'], config: { ...f.config, concurrency: 1 }, execute: async () => ({ok:true}) })
  assert.equal(next.sourceChecks.requests, 5)
  assert.equal(next.sourceChecks.scans, 5)
})
