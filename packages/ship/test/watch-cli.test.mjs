import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
const cli = resolve(import.meta.dirname, '../../../bin/vibeubi.mjs')
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ubi watch '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim()
  const write = (file, bytes) => writeFile(join(root, file), bytes)
  await mkdir(join(root, 'app'))
  await write('custom.mjs', "export default {coverageGap:{broadThreshold:0}, delivery:{features:[{id:'web', covers:['app/**'],steps:['test']}],steps:[{id:'test',cmd:['node','-v']}]}}")
  await write('.gitignore','.vibeubi/\n')
  git('init', '-b', 'main'); git('config','user.name','Example'); git('config','user.email','example@example.org')
  git('add','.'); git('commit','-m','seed')
  const base = git('rev-parse','HEAD')
  const args = [cli, 'acceptance-sync','--config',join(root,'custom.mjs'),'--base',base,'--root',root]
  return { root, git, write, args, base }
}

function startWatch(root, args, file = '.vibeubi/acceptance-sync/report.json') {
  const proc = spawn(process.execPath,[...args,'--watch','--interval-ms','200'], {stdio:['ignore','pipe','pipe']})
  const exit = once(proc, 'exit')
  let errors = ''
  proc.stderr.on('data',s=>{ errors += s })
  proc.stdout.resume()
  async function until(condition) {
    for(let i=0;i<80;i++) {
      const report = await readFile(join(root,file),'utf8').then(JSON.parse).catch(()=>null)
      if (condition(report, errors)) return report
      if (proc.exitCode !== null) break
      await delay(80)
    }
    assert.fail('watch did not refresh ' + errors)
  }
  return { until, stop: async () => { proc.kill('SIGTERM'); await exit } }
}

test('watch picks up an actual merge, untracked changes and a second edit without changing the index', {timeout:30000}, async t => {
  const {root, args, git, write, base} = await fixture(t)
  git('checkout','-b','pr')
  await write('app/page.tsx','<div data-testid="new-page" />')
  git('add','.'); git('commit','-m','new'); git('checkout','main')
  const { until, stop } = startWatch(root, args)
  try {
    await until(r=>r?.headSha === base)
    git('merge','--no-ff','pr','-m','merged PR')
    const merged = await until(r=>r?.summary.merges === 1)
    assert.deepEqual(merged.selectedIds,['web'])
    await write('app/Other.tsx', 'export function Other(){return 1}')
    const first = await until(r=>r?.summary.worktree === 1)
    await write('app/Other.tsx', 'export function Other(){return 2}')
    await until(r=>r && r.fingerprint !== first.fingerprint)
    assert.equal(git('status','--porcelain'),'?? app/Other.tsx')
  } finally { await stop() }
})

test('watch uses the configured default even when a stale delivery commit is unavailable', {timeout:30000}, async t => {
  const { root, write, base } = await fixture(t)
  await mkdir(join(root, '.vibeubi/delivery'), {recursive:true})
  await write('.vibeubi/delivery/baseline.json', JSON.stringify({ commit: 'no-longer-in-history' }))
  await write('custom.mjs', `export default {coverageGap:{defaultBase:async () => '${base}'}}`)
  const { until, stop } = startWatch(root, [cli, 'acceptance-sync', '--config', join(root, 'custom.mjs'), '--root', root])
  try {
    await until(r => r?.baseSha === base)
    await write('app/profile.tsx', 'export function Profile() {}')
    await until(r => r?.gaps.some(g => g.path === 'app/profile.tsx'))
  } finally { await stop() }
})

test('checklist watch retries malformed locks, waits for a live owner and leaves a dead lock intact', {timeout:30000}, async t => {
  const { root, write, base } = await fixture(t)
  const lock = '.vibeubi/delivery/lock.json', file = '.vibeubi/checklist.json'
  await mkdir(join(root, '.vibeubi/delivery'), {recursive:true})
  await write(lock, '{')
  const args = [cli, 'checklist', '--since', base, '--config', join(root, 'custom.mjs'), '--root', root]
  const { until, stop } = startWatch(root, args, file)
  try {
    await until((_, errors) => errors.includes('lock.json: invalid JSON'))
    await write(lock, JSON.stringify({pid:process.pid}))
    await write('app/profile.tsx', 'export function Profile() {}')
    await delay(700)
    assert.equal(JSON.parse(await readFile(join(root, lock))).pid, process.pid)
    await write(lock, '{"pid":0}')
    await until((_, errors) => errors.includes('Invalid PID in delivery lock'))
    await assert.rejects(readFile(join(root, file)), {code:'ENOENT'})
    const exited = spawnSync(process.execPath, ['--version'], {stdio:'ignore'})
    assert.equal(exited.status, 0)
    const stale = JSON.stringify({pid:exited.pid})
    await write(lock, stale)
    await until(r => r?.changed.includes('app/profile.tsx'))
    assert.equal(await readFile(join(root, lock), 'utf8'), stale)
  } finally { await stop() }
})

test('sync and checklist share a base, refresh diagnostics and surface an uncovered page before shipping', async t => {
  const {root, args, write, base} = await fixture(t)
  await write('app/page.tsx','<div data-testid="new-page" />')
  const r = spawnSync(process.execPath,[...args,'--format','json','--fail-on-uncovered'],{encoding:'utf8'})
  assert.equal(r.status,1,r.stdout + r.stderr)
  assert.equal(JSON.parse(r.stdout).evidence,false)
  const plan = JSON.parse(execFileSync(process.execPath,[cli,'checklist','--since',base,'--config',join(root,'custom.mjs'),'--root',root]))
  assert.equal(plan.acceptance.gaps,1)
  assert.equal(plan.acceptance.baseSha,base)
  assert.equal(plan.steps[0].selected,true)
})

test('the shipped example reuses prepared steps and reruns exactly the suite that gains a file', async t => {
  const { root, git, write } = await fixture(t)
  const example = resolve(import.meta.dirname, '../../../examples/incremental.config.mjs')
  await write('vibeubi.config.mjs', await readFile(example))
  await write('.gitignore', '.vibeubi/\ndist/\n')
  for (const dir of ['src/cart', 'tests/cart', 'tests/search', 'scripts']) {
    await mkdir(join(root, dir), {recursive:true})
  }
  await write('src/cart/app.mjs', 'export default 1')
  await write('scripts/build.mjs', "import fs from 'node:fs';fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('src/cart/app.mjs','dist/app.mjs')")
  const passing = "import test from 'node:test';test('example',()=>{})"
  for (const area of ['cart', 'search']) await write('tests/' + area + '/one.test.mjs', passing)
  git('add', '.')
  git('commit', '-qm', 'example')
  const base = git('rev-parse','HEAD')
  const run = cmd => execFileSync(process.execPath, [cli, cmd, '--since', base, '--root', root], { encoding: 'utf8' })
  await write('src/cart/app.mjs', 'export default 2')
  assert.match(run('prepare'), /ran \(3\) · web, cart, search/)
  assert.match(run('ship'), /reused \(3\) · web, cart, search/)
  await write('tests/cart/two.test.mjs', passing)
  const log = run('ship')
  assert.match(log, /ran \(1\) · cart/)
  assert.match(log, /reused \(2\) · web, search/)
  const report = JSON.parse(await readFile(join(root,'.vibeubi/delivery/status.json')))
  assert.equal(report.steps.cart.offlineTest.passed, 2)
})

test('post-merge integration updates the inventory without a watcher or changing existing work', async t => {
  const { root, git, write, base } = await fixture(t)
  const { copyFile, chmod } = await import('node:fs/promises')
  await write('.gitignore', '.vibeubi/\nnode_modules/\n')
  await write('vibeubi.config.mjs', "export {default} from './custom.mjs'")
  git('add', '.'); git('commit','-qm','configure')
  await mkdir(join(root,'node_modules/.bin'), {recursive:true})
  await write('node_modules/.bin/vibeubi', '#!/bin/sh\nexec "$UBI_NODE" "$UBI_CLI" "$@"\n')
  await chmod(join(root,'node_modules/.bin/vibeubi'), 0o755)
  const hook = join(root, '.git/hooks/post-merge')
  await mkdir(join(root,'.git/hooks'), {recursive:true})
  await copyFile(resolve(import.meta.dirname,'../../../examples/post-merge'), hook)
  await chmod(hook,0o755)
  git('config','core.hooksPath',join(root,'.git/hooks'))
  git('checkout','-b','feature')
  await write('app/cart.tsx','export function Cart() {}')
  git('add', '.'); git('commit','-qm','feature'); git('checkout','main')
  execFileSync('git',['merge','--no-ff','-m','merge feature','feature'], {cwd:root, stdio:'pipe',
    env:{...process.env, DEPLOYED_SHA:base, UBI_NODE:process.execPath, UBI_CLI:cli}})
  const report = JSON.parse(await readFile(join(root,'.vibeubi/acceptance-sync/report.json')))
  assert.equal(report.headSha,git('rev-parse','HEAD'))
  assert.equal(report.baseSha,base)
  assert.equal(report.summary.merges,1)
  assert.ok(report.items.some(row => row.path === 'app/cart.tsx'))
  assert.equal(report.evidence, false)
  assert.equal(git('status','--porcelain'),'')
})
