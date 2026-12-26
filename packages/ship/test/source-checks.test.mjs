import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { batchSourceChecks } from '../src/source-checks.mjs'

test('waiting checks share one scan and a later check gets a fresh inventory', async () => {
  let scans = 0
  const paths = ['source', 'generated']
  const check = batchSourceChecks(() => { scans++; return [...paths] })
  const first = check()
  await Promise.resolve()
  const group = [first, check(), check()]
  assert.equal(scans, 0)
  assert.deepEqual(await Promise.all(group), [paths, paths, paths])
  assert.equal(scans, 1)
  paths.push('new-file')
  assert.deepEqual(await check(), paths)
  assert.equal(scans, 2)
})

test('a request after the first read cannot use an ongoing scan that missed its edit', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let source = 'original', scans = 0, late
  const check = batchSourceChecks(async () => {
    const observed = source
    if (++scans === 1) {
      source = 'modified'
      late = check() // Even a request in the synchronous part of scan is late.
      started.resolve()
      await release.promise
    }
    if (observed !== 'original') throw Error('Source changed')
    return observed
  })
  const first = check()
  await started.promise
  const failures = [late, check(), check()].map(p => assert.rejects(p, /Source changed/))
  await tick()
  assert.equal(scans, 1, 'a second scan must not overlap the first')
  release.resolve()
  assert.equal(await first, 'original')
  await Promise.all(failures)
  assert.equal(scans, 2, 'late arrivals form one new batch')
})

test('scan errors reach the entire batch without dropping queued work or caching a failure', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let scans = 0
  const check = batchSourceChecks(() => {
    scans++
    if (scans === 1) { started.resolve(); return release.promise }
    if (scans === 2) throw Error('unreadable file')
    return ['restored']
  })
  const first = [check(), check()].map(p => assert.rejects(p, /inventory failed/))
  await started.promise
  const next = [check(), check()].map(p => assert.rejects(p, /unreadable file/))
  release.reject(Error('inventory failed'))
  await Promise.all([...first, ...next])
  assert.deepEqual(await check(), ['restored'])
  assert.equal(scans, 3)
})

test('separate deliveries never share scans or wait on each other', async () => {
  const held = Promise.withResolvers()
  const left = batchSourceChecks(() => held.promise)
  const right = batchSourceChecks(() => ['right'])
  const waiting = left()
  assert.deepEqual(await right(), ['right'])
  held.resolve(['left'])
  assert.deepEqual(await waiting, ['left'])
})
