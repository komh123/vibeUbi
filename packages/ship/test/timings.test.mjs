import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countsAsEvidence } from '../../kernel/src/index.mjs'
import { deliver } from '../src/delivery.mjs'
import { deliveryTimings, formatTimings } from '../src/timings.mjs'

const iso = ms => new Date(ms).toISOString()
const row = (start, end) => ({ status: 'pass', execution: 'ran', startedAt: iso(start), finishedAt: iso(end) })
const plan = (id, ...after) => ({ id, after, selected: true, phase: 'build' })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ubi-timings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, '.vibeubi', 'delivery'), dir = join(home, 'run-1')
  await mkdir(dir, { recursive: true })
  const report = { kind: 'delivery', runId: 'run-1', mode: 'incremental', status: 'passed', steps: {} }
  const save = () => writeFile(join(home, 'status.json'), JSON.stringify(report))
  return { root, home, dir, report, save }
}

test('separates wall time, summed costs, observed breakdowns and the heaviest dependency chain', async t => {
  const { root, report, save } = await fixture(t)
  report.startedAt = iso(0)
  report.finishedAt = iso(1100)
  report.plan = { steps: [plan('publish', 'verify', 'build'), plan('setup'), plan('build', 'setup'),
    plan('verify', 'setup'), { id: 'other', selected: false }] }
  const timingMs = { fingerprint: 20, sourceCheck: 30, execute: 100, observe: 10 }
  report.steps = {
    setup: { ...row(0, 100), execution: 'reused', timingMs: { ...timingMs, execute: 0 } },
    verify: { ...row(100, 300), phase: 'acceptance', timingMs },
    build: { ...row(100, 880), timingMs },
    publish: { ...row(880, 1050), phase: 'deploy', timingMs },
  }
  await save()
  const result = await deliveryTimings({ root })
  assert.equal(result.wallMs, 1100)
  assert.equal(result.totals.stepMs, 1250)
  assert.equal(result.totals.reused, 1)
  assert.equal(result.totals.reusedMs, 100)
  assert.equal(result.totals.measured, 4)
  assert.deepEqual(result.totals.timingMs, { fingerprint: 80, sourceCheck: 120, execute: 300, observe: 40 })
  assert.equal(result.phases.find(p => p.phase === 'build').stepMs, 880)
  assert.deepEqual(result.criticalPath, { ids: ['setup', 'build', 'publish'], elapsedMs: 1050 })
  assert.equal(countsAsEvidence({ ...result, ok: true }).ok, false)
  assert.match(formatTimings(result), /sourceCheck 120ms/)
  assert.match(formatTimings(result), /setup → build → publish/)
})

test('old reports use only local file metadata, never report paths, log contents, or a hashing estimate', async t => {
  const { root, home, dir, report } = await fixture(t)
  const log = join(dir, 'step-test_one.out')
  await writeFile(log, 'private step output')
  const first = Math.trunc((await lstat(log)).birthtimeMs)
  await utimes(log, new Date(), new Date(first + 2000))
  const last = Math.trunc((await lstat(log)).mtimeMs)
  const file = join(dir, 'report.json')
  report.outDir = '/stale-location'
  report.steps = { 'test/one': { ...row(first - 1000, last + 5000), evidence: { log: '/stale-location/log' } } }
  const original = JSON.stringify(report)
  await writeFile(file, original)
  const result = await deliveryTimings({ root, runId: 'run-1' })
  assert.deepEqual(result.totals.logWindowMs, { before: 1000, span: last - first, after: 5000 })
  assert.equal(result.totals.timingMs, null)
  assert.equal(result.totals.logged, 1)
  assert.doesNotMatch(JSON.stringify(result), /private|stale-location/)
  assert.match(formatTimings(result), /Log timestamps cannot isolate/)
  assert.equal(await readFile(file, 'utf8'), original)
  assert.deepEqual(await readdir(home), ['run-1'])
})

test('unknown, blocked and still-running durations are not zero-cost work', async t => {
  const { root, report, save } = await fixture(t)
  report.status = 'running'
  report.plan = { steps: [plan('a'), plan('b', 'a'), plan('c')] }
  report.steps = {
    a: { ...row(400, 200), status: 'fail' },
    b: { status: 'blocked' },
    c: { status: 'running', startedAt: iso(500) },
  }
  await save()
  const result = await deliveryTimings({ root })
  assert.equal(result.wallMs, null)
  assert.equal(result.criticalPath, null)
  assert.equal(result.totals.stepMs, null)
  assert.equal(result.totals.timed, 0)
  assert.match(formatTimings(result), /Wall unknown.*timed 0\/3/)
})

test('missing, ambiguous, stale, empty or symlinked logs never fill in missing measurements', async t => {
  const { root, dir, report, save } = await fixture(t)
  const shared = join(dir, 'step-a_b.out')
  await writeFile(shared, 'output')
  await symlink(shared, join(dir, 'step-link.out'))
  await writeFile(join(dir, 'step-empty.out'), '')
  await writeFile(join(dir, 'step-old.out'), 'unrelated')
  await writeFile(join(dir, 'step-reuse.out'), 'unrelated')
  const wide = row(0, Date.now() + 60000)
  report.steps = {
    'a/b': wide, a_b: wide, link: wide, empty: wide, old: row(0, 1), reuse: { ...wide, execution: 'reused' },
    missing: { ...wide, timingMs: { sourceCheck: -1, fingerprint: 10, observe: 10, execute: 10 } },
  }
  await save()
  const result = await deliveryTimings({ root })
  assert.equal(result.totals.logWindowMs, null)
  assert.equal(result.totals.timingMs, null)
  assert.match(formatTimings(result), /only elapsed times/)
})

test('refuses traversal, report symlinks and unrelated run identifiers', async t => {
  const { root, dir, report, save } = await fixture(t)
  await assert.rejects(deliveryTimings({ root, runId: '../outside' }), /Invalid delivery run id/)
  await writeFile(join(dir, 'report.json'), JSON.stringify({ ...report, runId: 'another' }))
  await assert.rejects(deliveryTimings({ root, runId: 'run-1' }), /mismatched/)
  await symlink(dir, join(dir, '..', 'another'))
  await assert.rejects(deliveryTimings({ root, runId: 'another' }), /local delivery directory/)
  report.runId = '..'
  await save()
  await assert.rejects(deliveryTimings({ root }), /Invalid/)
})

test('real delivery records execution on a fresh build and only observation and checks on reuse', async t => {
  const { root } = await fixture(t)
  execFileSync('git', ['init', '-q'], { cwd: root })
  await writeFile(join(root, '.gitignore'), '.vibeubi/\nbuild.bin\n')
  const config = {
    recordBaseline: false,
    features: [{ id: 'example', covers: ['**'], steps: ['compile'] }],
    steps: [{ id: 'compile', phase: 'build', reuse: true, outputs: ['build.bin'],
      cmd: [process.execPath, '-e', "require('node:fs').writeFileSync('build.bin', 'v1')"] }],
  }
  const first = await deliver({ root, changed: ['.gitignore'], config })
  assert.equal(first.status, 'passed')
  const second = await deliver({ root, changed: ['.gitignore'], config })
  assert.equal(second.status, 'passed')
  const fresh = await deliveryTimings({ root, runId: first.runId })
  const latest = await deliveryTimings({ root })
  assert.equal(latest.runId, second.runId)
  assert.equal(latest.totals.reused, 1)
  assert.ok(fresh.totals.timingMs.execute > 0)
  assert.equal(latest.totals.timingMs.execute, 0)
  for (const r of [fresh, latest]) {
    assert.ok(r.totals.timingMs.observe > 0)
    assert.ok(r.totals.timingMs.sourceCheck > 0)
    assert.ok(r.totals.timingMs.fingerprint > 0)
    assert.equal(r.totals.logged, 0)
  }
})
