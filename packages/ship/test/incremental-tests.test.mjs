import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { deliver, checklist, changedFiles, inputFingerprint } from '../src/delivery.mjs'

const passing = "import test from 'node:test'; test('example', () => {})"
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'vibeubi-offline-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim()
  const edit = (path, text) => writeFile(join(root, path), text)
  await mkdir(join(root, 'checks'))
  await edit('.gitignore', '.vibeubi/\n')
  await edit('source', 'a')
  await edit('other', 'other')
  await edit('checks/a.test.mjs', passing)
  git('init'); git('add', '.'); git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial')
  const suite = { id: 'suite', phase: 'offline-test', expectsTests: true, reuseTests: true,
    inputs: ['source'], testFiles: ['checks/**/*.test.mjs'], cmd: [process.execPath, '--test', '--test-reporter=tap'] }
  const config = { recordBaseline: false,
    features: [{ id: 'x', covers: ['source'], steps: ['suite'] }, { id: 'other', covers: ['**'], steps: ['live'] }],
    steps: [suite, { id: 'live', phase: 'acceptance', live: true, cmd: [process.execPath, '-e', 'console.log("fresh")'] }] }
  const run = async (options = {}) => {
    const r = await deliver({ root, config, ...options })
    assert.equal(r.status, 'passed', JSON.stringify([r.error, r.steps]))
    return r
  }
  return { root, suite, config, run, edit, git }
}

test('unchanged offline suite rechecks its evidence while the live step always runs', async t => {
  const f = await fixture(t)
  const a = await f.run()
  assert.equal(a.steps.suite.execution, 'ran')
  assert.equal(a.steps.suite.offlineTest.passed, 1)
  await f.edit('other', 'unrelated')
  const b = await f.run()
  assert.equal(b.steps.suite.fromRun, a.runId)
  assert.equal(b.steps.suite.execution, 'reused')
  assert.equal(b.steps.live.execution, 'ran')
  await writeFile(a.steps.suite.offlineTest.log, '# pass 2\n')
  const c = await f.run()
  assert.equal(c.steps.suite.execution, 'ran')
  await rm(c.steps.suite.offlineTest.log)
  assert.equal((await f.run()).steps.suite.execution, 'ran')
  assert.equal((await f.run({ full: true })).steps.suite.execution, 'ran')
})

test('source, command, context, lockfile and discovered tests invalidate offline receipts', async t => {
  const f = await fixture(t)
  await f.run()
  for (const change of [
    () => f.edit('source', 'b'),
    () => { f.suite.env = { MODE: 'other' } },
    () => { f.config.context = { compiler: 'next' } },
    () => f.edit('package-lock.json', '{}'),
    () => f.edit('checks/a.test.mjs', passing + '\n// edited'),
  ]) {
    await change()
    assert.equal((await f.run()).steps.suite.execution, 'ran')
  }
  await f.edit('checks/n ew.test.mjs', passing)
  const r = await f.run()
  assert.equal(r.steps.suite.execution, 'ran')
  assert.equal(r.steps.suite.offlineTest.passed, 2)
  assert.deepEqual(r.plan.steps[0].tests, ['checks/a.test.mjs', 'checks/n ew.test.mjs'])
  await rm(join(f.root, 'checks/a.test.mjs'))
  assert.equal((await f.run()).steps.suite.offlineTest.passed, 1)
})

test('an incoming test selects its own suite independently and the runner actually executes it', async t => {
  const f = await fixture(t)
  const baseline = f.git('rev-parse', 'HEAD')
  assert.equal((await checklist({ ...f, baseline })).steps[0].selected, false)
  await f.edit('checks/new.test.mjs', "import test from 'node:test'; test('bad', () => {throw Error('new test ran')})")
  const r = await deliver({ ...f, baseline })
  assert.equal(r.status, 'failed')
  assert.equal(r.steps.suite.status, 'fail')
  assert.match(await readFile(r.steps.suite.logPath, 'utf8'), /new test ran/)
  f.git('add', '.')
  f.git('mv', 'checks/new.test.mjs', 'checks/renamed.test.mjs')
  assert.ok((await changedFiles(f.root, baseline)).includes('checks/renamed.test.mjs'))
  f.git('mv', 'checks/a.test.mjs', 'checks/b.test.mjs')
  const changes = await changedFiles(f.root, baseline)
  for (const p of ['checks/a.test.mjs', 'checks/b.test.mjs']) assert.ok(changes.includes(p))
})

test('no runnable tests and symlinked tests refuse planning before execution', async t => {
  const f = await fixture(t)
  await rm(join(f.root, 'checks/a.test.mjs'))
  await assert.rejects(checklist(f), /no runnable/)
  await symlink('../source', join(f.root, 'checks/link.test.mjs'))
  await assert.rejects(checklist(f), /invalid test file/)
})

test('a failed explicit rerun revokes the earlier green even when its key is unchanged', async t => {
  const f = await fixture(t)
  await f.edit('checks/a.test.mjs', "import fs from 'node:fs'; if (fs.existsSync('.vibeubi/fail')) throw Error('red');" + passing)
  await f.run()
  await f.edit('.vibeubi/fail', 'stop')
  const failed = await deliver({ ...f, full: true })
  assert.equal(failed.steps.suite.status, 'fail')
  assert.equal((await deliver(f)).steps.suite.status, 'fail')
})

test('preflight and artifact identity participate in the offline key and injected executors cannot consume a receipt', async t => {
  const f = await fixture(t)
  f.config.steps.unshift({id: 'env', phase: 'preflight', always: true, cmd: [process.execPath, '-v']},
    {id:'build', phase:'build', cmd:[process.execPath, '-v'], identity:['observed'], inputs:['source']})
  f.suite.after = ['build']
  let artifact = 'v1'
  const options = { identify: async () => artifact }
  await f.run(options)
  assert.equal((await f.run(options)).steps.suite.execution, 'reused')
  artifact = 'v2'
  assert.equal((await f.run(options)).steps.suite.execution, 'ran')
  f.config.steps[0].env = { CHANGED: 'true' }
  assert.equal((await f.run(options)).steps.suite.execution, 'ran')
  assert.equal((await f.run({ ...options, execute: async () => ({ok:true}) })).steps.suite.execution, 'ran')
})

test('fast byte checks detect same-length edits with restored timestamps and preserve v2 keys for generated inputs', async t => {
  const f = await fixture(t)
  f.config.steps = [{id:'example',cmd:[process.execPath, '-v']}]
  f.config.features = [{ id: 'all', covers: ['**'], steps: ['example'] }]
  f.config.generated = ['other']
  const a = await f.run()
  const reference = await inputFingerprint(f.root, ['**'], { step: f.config.steps[0], deps: [], runtime: process.version, context: {} })
  assert.equal(a.steps.example.key, reference)
  await f.edit('other', 'another')
  const b = await f.run()
  assert.equal(a.sourceTree, b.sourceTree)
  assert.notEqual(a.steps.example.key, b.steps.example.key)
  const stamp = new Date(1000)
  await utimes(join(f.root, 'source'), stamp, stamp)
  const r = await deliver({ ...f, execute: async () => {
    await f.edit('source', 'b')
    await utimes(join(f.root, 'source'), stamp, stamp)
    return {ok:true}
  } })
  assert.match(r.steps.example.reason, /Source changed/)
})

test('offline steps without discovery conservatively cover all files and lockfile exclusions never override mandatory inputs', async t => {
  const f = await fixture(t)
  f.config.buildInputs = ['!package-lock.json']
  await f.run()
  await f.edit('package-lock.json','{}')
  assert.equal((await f.run()).steps.suite.execution,'ran')
  delete f.suite.testFiles
  f.suite.cmd.push('checks/a.test.mjs')
  await f.run()
  await f.edit('checks/a.test.mjs',passing + '\n// actual change')
  assert.equal((await f.run()).steps.suite.execution,'ran')
})

test('indirect P0 prerequisites and unpinned build dependencies stay fresh', async t => {
  const f = await fixture(t)
  f.config.steps.push({ id: 'build', phase: 'build', cmd: [process.execPath, '-v'] })
  f.suite.after = ['build']
  await f.run()
  assert.equal((await f.run()).steps.suite.execution, 'ran')
  f.suite.after = []
  f.config.steps[1].after = ['suite']
  f.config.features = [{id:'core', covers:['**'], priority:'P0', steps:['live']}]
  await f.run()
  assert.equal((await f.run()).steps.suite.execution, 'ran')
})

test('a pinned artifact never makes a test command eligible for artifact-only reuse', async t => {
  const f = await fixture(t)
  Object.assign(f.suite, { reuseTests: false, reuse: true, phase: 'acceptance', outputs: ['source'] })
  await f.run()
  assert.equal((await f.run()).steps.suite.execution, 'ran')
})
