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

test('watch picks up an actual merge, untracked changes and a second edit without changing the index', {timeout:30000}, async t => {
  const {root, args, git, write, base} = await fixture(t)
  git('checkout','-b','pr')
  await write('app/page.tsx','<div data-testid="new-page" />')
  git('add','.'); git('commit','-m','new'); git('checkout','main')
  const proc = spawn(process.execPath,[...args,'--watch','--interval-ms','200'], {stdio:['ignore','pipe','pipe']})
  const exit = once(proc, 'exit')
  let errors = ''
  proc.stderr.on('data',s=>{ errors += s })
  proc.stdout.resume()
  async function until(condition) {
    for(let i=0;i<80;i++) {
      const report = await readFile(join(root,'.vibeubi/acceptance-sync/report.json'),'utf8').then(JSON.parse).catch(()=>null)
      if (report && condition(report)) return report
      if (proc.exitCode !== null) break
      await delay(80)
    }
    assert.fail('watch did not refresh ' + errors)
  }
  try {
    await until(r=>r.headSha === base)
    git('merge','--no-ff','pr','-m','merged PR')
    const merged = await until(r=>r.summary.merges === 1)
    assert.deepEqual(merged.selectedIds,['web'])
    await write('app/Other.tsx', 'export function Other(){return 1}')
    const first = await until(r=>r.summary.worktree === 1)
    await write('app/Other.tsx', 'export function Other(){return 2}')
    await until(r=>r.fingerprint !== first.fingerprint)
    assert.equal(git('status','--porcelain'),'?? app/Other.tsx')
  } finally { proc.kill('SIGTERM'); await exit }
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
