import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { prepare, deliver } from '../src/delivery.mjs'
import { validateOfflineStep, observeTestLog } from '../src/offline-receipt.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ubi-pr-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim()
  const edit = (p, s) => writeFile(join(root, p), s)
  await edit('.gitignore', '.vibeubi/\n')
  await edit('index.mjs','export default true')
  await edit('check.test.mjs', "import test from 'node:test';test('cart',()=>{})")
  git('init');git('add','.');git('-c','user.name=test','-c','user.email=t@example.com','commit','-m','base')
  const command = code => [process.execPath, '-e', code]
  const preflight = { id:'preflight', phase:'preflight', always:true, cmd:command('console.log("ready")') }
  const build = { id:'build', prepare:true, phase:'build', outputs:['.vibeubi/app'], reuse:true,
    cmd:command("const fs = require('fs'); fs.copyFileSync('index.mjs','.vibeubi/app')") }
  const check = { id:'cart.test', prepare:true, phase:'offline-test', expectsTests:true, reuseTests:true,
    testFiles:['**/*.test.mjs'], cmd:[process.execPath,'--test','--test-reporter=tap'], after:['build'] }
  const live = { id:'deploy', phase:'deploy', mutates:true, after:['cart.test'],
    cmd:command("require('fs').writeFileSync('.vibeubi/promoted','changed')") }
  const config = { testInputs:['**/*.test.mjs'], steps:[preflight,build,check,live],
    features:[{id:'web',always:true,covers:['**'],steps:['deploy']}] }
  return {root,config,preflight,build,check,live,edit,git}
}

test('prepare warms a real pinned build and offline tests without publishing a deployment or moving the baseline', async t => {
  const f = await fixture(t)
  const home = join(f.root,'.vibeubi/delivery')
  await mkdir(home,{recursive:true})
  await f.edit('.vibeubi/delivery/status.json','previous')
  await f.edit('.vibeubi/checklist.json','previous')
  const a = await prepare(f)
  assert.equal(a.status,'passed',a.error)
  assert.equal(a.kind,'preparation')
  assert.equal(a.evidence,false)
  assert.equal(a.steps.deploy,undefined)
  assert.equal(a.steps.preflight.execution,'ran')
  assert.equal(a.steps['cart.test'].offlineTest.passed,1)
  assert.equal(await readFile(join(home,'status.json'),'utf8'),'previous')
  assert.equal(await readFile(join(f.root,'.vibeubi/checklist.json'),'utf8'),'previous')
  await assert.rejects(readFile(join(home,'baseline.json')),{code:'ENOENT'})
  await assert.rejects(readFile(join(f.root,'.vibeubi/promoted')),{code:'ENOENT'})
  const b = await deliver(f)
  assert.equal(b.status,'passed')
  assert.equal(b.steps.build.execution,'reused')
  assert.equal(b.steps['cart.test'].execution,'reused')
  assert.equal(b.steps.deploy.execution,'ran')
  assert.equal(b.steps.preflight.execution,'ran')
  assert.equal(JSON.parse(await readFile(join(home,'baseline.json'))).runId,b.runId)
  await f.edit('another.test.mjs',"import test from 'node:test';test('new',()=>{})")
  const c = await prepare(f)
  assert.equal(c.steps.build.execution,'reused')
  assert.equal(c.steps['cart.test'].execution,'ran')
  assert.equal(c.steps['cart.test'].offlineTest.passed,2)
  assert.equal(JSON.parse(await readFile(join(home,'baseline.json'))).runId,b.runId)
  await f.edit('.vibeubi/app','corrupted')
  assert.equal((await deliver(f)).steps.build.execution,'ran')
})

test('prepare refuses unsafe steps and never drops dependencies to make an offline plan runnable',async t=>{
  const f = await fixture(t)
  for (const [step,field,value] of [[f.check,'mutates',true],[f.build,'prepare',false],[f.preflight,'live',true],[f.live,'prepare',true],[f.build,'reuse',false]]) {
    const original=step[field]
    step[field]=value
    const r=await prepare(f)
    assert.equal(r.status,'failed',field)
    assert.deepEqual(r.steps,{})
    step[field]=original
  }
  assert.equal((await prepare({...f,full:true})).status,'failed')
  assert.equal((await prepare({...f,major:'breaking'})).status,'failed')
  assert.equal((await prepare(f)).status,'passed')
})

test('CLI prepare and ship share offline receipts, preserve live checks and report timings',async t=>{
  const f=await fixture(t)
  const file=resolve(import.meta.dirname,'../../../bin/vibeubi.mjs')
  await f.edit('vibeubi.config.mjs','export default '+JSON.stringify({delivery:f.config}))
  const cli = (...args) => execFileSync(process.execPath,[file,...args],{cwd:f.root,encoding:'utf8'})
  assert.match(cli('prepare'),/preparation: passed/)
  assert.match(cli('ship'),/delivery: passed/)
  const report=JSON.parse(cli('timings','--format','json'))
  assert.equal(report.totals.reused,2)
  assert.equal(report.totals.measured,4)
  assert.equal(report.steps.find(s=>s.id==='deploy').execution,'ran')
})

test('offline reuse refuses live/P0/invalid configs and log path traversal',async t=>{
  const f=await fixture(t)
  for(const override of [{severity:'P0'},{phase:'acceptance'},{live:true},{expectsTests:false},{mutates:true},{scope:'build'},{reuse:true},{fullOnly:true}])
    assert.throws(()=>validateOfflineStep({...f.check,...override}))
  await assert.rejects(observeTestLog({root:f.root,runId:'../bad',step:f.check}))
})
