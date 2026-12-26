/** Incremental delivery orchestration. Kernel verdicts remain unchanged.
 * A successful scoped delivery is evidence for its listed steps, never a full
 * verify report. Checks are selected before execution; failures never shrink it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { batchSourceChecks } from './source-checks.mjs'
import { preparationSteps } from './prepare.mjs'
import { matchTestFiles, suiteFiles, withTestFiles } from './test-discovery.mjs'
import { validateOfflineStep, observeTestLog, reusableTestIds } from './offline-receipt.mjs'
import { hasSerialEffects, scheduleDelivery, validateScheduling } from './delivery-scheduler.mjs'
import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile, rename, lstat, readdir, readlink, realpath, rm } from 'node:fs/promises'
import { join, resolve, relative, sep, isAbsolute } from 'node:path'
import { testPlan, compileGlobs, ALWAYS_BUILD_INPUTS, planOutcome, testRanVerdict, stripAnsi, globMatches, inputClass, splitInputs } from '../../kernel/src/index.mjs'
import { runStep } from './run.mjs'
/** An executor's explicit opt-in: this step could not run because of the environment. Never a pass. */
class StepSkipped extends Error {
  constructor(reason, category) { super(reason); this.category = category }
}
const digest = value => createHash('sha256').update(value).digest('hex')
const json = value => JSON.stringify(value, (_key, v) => typeof v === 'function' ? v.toString() : v)
// Globs and path APIs use strings. Refuse undecodable names rather than observe
// a different file with the Unicode replacement character in its name.
const utf8 = (bytes, what) => {
  if (!isUtf8(bytes)) throw Error(`${what} is not valid UTF-8; cannot identify filesystem paths without loss`)
  return bytes.toString('utf8')
}
const git = (root, args) => utf8(execFileSync('git', args, { cwd: root, maxBuffer: 32 << 20 }), 'Git output')
const observedRealpath = async file => utf8(await realpath(file, { encoding: 'buffer' }), 'Resolved path')
// The glob matcher lives in the kernel now (inputs.mjs); this export keeps the old import path working.
export const matches = globMatches
export function deliveryMode({ full = false, major = '', majorChanges = [] } = {}) {
  const reasons = [major, ...majorChanges].filter(s => typeof s === 'string' && s.trim())
  return { mode: full || reasons.length ? 'full' : 'incremental', reasons: full ? ['Owner requested --full', ...reasons] : reasons.length ? reasons : ['Ordinary changes, including engine changes, start at build; selected post-build checks still required'] }
}
export async function atomicJson(file, data) {
  await mkdir(resolve(file, '..'), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n'); await rename(temp, file)
}
export async function sourceFiles(root) {
  return [...new Set(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))].sort()
}
/** The encoding every path/output fingerprint uses. Rows record it as `outputHashVersion`. */
export const OUTPUT_HASH_VERSION = 'vibeubi-paths-v2'
// Hash.update boundaries are not encoded by crypto. Frame every field with its
// type and byte length so arbitrary file bytes cannot impersonate a path, mode
// or the next file. The version separates old ambiguous receipts. This is the
// ONLY place the framing is written: hashPaths and fileOutputIdentity share it.
function framedHash() {
  const hash = createHash('sha256')
  hash.update(OUTPUT_HASH_VERSION + '\0')
  const field = (kind, value = '') => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
    hash.update(kind + '\0' + bytes.length + '\0')
    hash.update(bytes)
  }
  return { field, digest: () => hash.digest('hex') }
}
// Repeated source scans use short bursts of local reads. Yield between bursts
// for timers, signals and parallel commands. Never trust file times or the Git
// index as evidence of working-tree bytes. Keep large reads async.
async function hashPaths(root, paths, { required = false, batch = false } = {}) {
  let nextYield = performance.now() + 8
  const { field, digest: finish } = framedHash()
  const outputRoot = required ? await observedRealpath(root) : null
  const outside = path => path === '..' || path.startsWith('..' + sep) || isAbsolute(path)
  async function visit(name, ancestors = new Set()) {
    const file = resolve(root, name)
    if (outside(relative(root, file))) throw Error(`Path outside root: ${name}`)
    if (batch && performance.now() >= nextYield) {
      await yieldTurn()
      nextYield = performance.now() + 8
    }
    let stat
    try { stat = batch ? lstatSync(file) : await lstat(file) }
    catch (e) { if (e.code !== 'ENOENT' || required) throw e }
    field('path', name)
    if (!stat) { field('missing'); return }
    field('mode', stat.mode)
    const actual = required ? utf8(realpathSync.native(file, { encoding: 'buffer' }), 'Resolved path') : file
    if (required && outside(relative(outputRoot, actual))) throw Error(`Output resolves outside root: ${name}`)
    if (stat.isSymbolicLink()) {
      field('link', await readlink(file, { encoding: 'buffer' }))
      // Source pins describe the tracked link. Output pins additionally prove
      // the bytes it resolves to; a link name alone cannot establish an artifact.
      if (required) await visit(relative(outputRoot, actual), ancestors)
    } else if (stat.isDirectory()) {
      field('directory')
      if (ancestors.has(actual)) throw Error(`Output directory cycle: ${name}`)
      const lineage = new Set(ancestors).add(actual)
      const children = (await readdir(file, { encoding: 'buffer' })).map(child => utf8(child, 'Directory entry')).sort()
      for (const child of children) await visit(join(name, child), lineage)
      field('end-directory')
    }
    else field('file', batch && stat.isFile() && stat.size < 1048576 ? readFileSync(file) : await readFile(file))
  }
  for (const name of [...new Set(paths)].sort()) await visit(name)
  return finish()
}
/**
 * The identity of declared build outputs, exactly as `deliver()` records it in a
 * row's `outputHash` (and re-observes before reusing a receipt). Consumers that
 * verify an artifact against a row import this instead of re-deriving the hash.
 *
 * Output rules apply: every path must exist, links must resolve to bytes inside
 * `root` (an outside-root link throws `Output resolves outside root`), cycles
 * throw, and path names must be valid UTF-8. Order and duplicates do not matter.
 * @param {string} root project root the output paths are relative to
 * @param {readonly string[]} paths the step's `outputs`, as declared (relative to `root`)
 * @returns {Promise<string>} hex sha256, `OUTPUT_HASH_VERSION` encoding
 */
export async function outputIdentityOf(root, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !p)) throw Error('outputIdentityOf needs at least one output path')
  return hashPaths(root, paths, { required: true, batch: true })
}
/**
 * `outputIdentityOf` for ONE regular file whose bytes and mode the caller has
 * already read (for example to also copy it), without touching the filesystem.
 * Equals `outputHash` of a row whose `outputs` is `[path]` and names a regular file.
 * @param {{ path: string, mode: number, bytes: Buffer | Uint8Array }} file
 *   `path` as declared in `outputs`; `mode` from `lstat` (type bits included); `bytes` the file contents
 */
export function fileOutputIdentity({ path, mode, bytes } = {}) {
  if (typeof path !== 'string' || !path) throw Error('fileOutputIdentity needs the declared output path')
  if (!Number.isInteger(mode)) throw Error('fileOutputIdentity needs the lstat mode (an integer)')
  if (!(bytes instanceof Uint8Array)) throw Error('fileOutputIdentity needs the file bytes (Buffer or Uint8Array)')
  const { field, digest: finish } = framedHash()
  field('path', path); field('mode', mode); field('file', Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  return finish()
}
/** `keep` optionally narrows the matched files further (a step that keys on buildInputs only). */
export async function inputFingerprint(root, patterns, salt = '', keep) {
  if (!patterns?.length) throw Error('Declare nonempty inputs; missing inputs cannot be reused')
  const match = compileGlobs(patterns)
  return fingerprint(await hashPaths(root, (await sourceFiles(root)).filter(f => match(f) && (!keep || keep(f)))), patterns, salt)
}
function fingerprint(hash, patterns, salt) {
  return digest(hash + json({ patterns, salt }))
}
// Injected observers get the same cancellation/deadline contract as commands.
// A callback must cooperate with its signal to stop side effects; a late return
// can never become evidence even if the callback ignores cancellation.
async function boundedObserver(observe, { signal, timeoutMs }) {
  const controller = new AbortController()
  let timer, onAbort
  try {
    return await new Promise((resolve, reject) => {
      const stop = reason => { controller.abort(reason); reject(reason) }
      onAbort = () => stop(new Error('Delivery interrupted during identity observation'))
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => stop(new Error('Identity observation timed out')), timeoutMs)
      Promise.resolve().then(() => observe(controller.signal)).then(resolve, reject)
    })
  } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
}
/** Observe a step's artifact identity (image digest, BUILD_ID, ...) from its declared `identity` command. */
async function observeIdentity(root, s, identify, { outDir, signal, timeoutMs }) {
  if (signal.aborted) throw Error('Delivery interrupted before identity observation')
  timeoutMs = Math.min(60000, timeoutMs)
  if (!(timeoutMs > 0)) throw Error('Identity observation has no remaining budget')
  let raw
  if (identify) raw = await boundedObserver(abortSignal => identify(s, { root, signal: abortSignal, timeoutMs }), { signal, timeoutMs })
  else {
    // Separate attempts retain their own stdout/stderr logs; failed reuse output
    // must not be prepended to the fresh identity after a legitimate rebuild.
    const logs = join(outDir, 'identity', s.id, randomUUID())
    await mkdir(logs, { recursive: true })
    const result = await runStep('probe', s.identity[0], s.identity.slice(1), {
      cwd: root, outDir: logs, timeoutMs, signal, env: s.env ?? {}, heapMb: s.heapMb, captureStdout: true,
    })
    if (signal.aborted) throw Error('Delivery interrupted during identity observation')
    if (result.timedOut || result.code !== 0) throw Error(`${s.id}: identity ${result.timedOut ? 'timed out' : `exited ${result.code}`}`)
    raw = result.stdout
  }
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id) throw Error(`${s.id}: identity probe returned nothing; an artifact with no observable identity cannot be pinned`)
  return id
}
export async function changedFiles(root, baseline) {
  const working = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0').filter(Boolean)
  // --name-only includes both sides of a rename; status also includes untracked.
  const unstaged = git(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD']).split('\0').filter(Boolean)
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  void working // status errors are not silently interpreted as a clean tree.
  const committed = baseline ? git(root, ['diff', '--name-only', '--no-renames', '-z', baseline, 'HEAD']).split('\0').filter(Boolean) : await sourceFiles(root)
  return [...new Set([...committed, ...unstaged, ...untracked])].sort()
}
function withAfter(step, after) {
  const declared = step.after ?? []
  return after.length === declared.length && after.every((id, i) => id === declared[i]) ? step : { ...step, after }
}
// Barriers are prerequisites, not a second scheduler hidden from the plan.
// Compile selected steps only: full-only checks are absent in incremental runs.
function deliveryPlanSteps(steps) {
  const preflight = steps.filter(s => s.phase === 'preflight').map(s => s.id)
  const full = steps.filter(s => s.fullOnly).map(s => s.id)
  return steps.map(s => s.phase === 'preflight' ? s : withAfter(s,
    [...new Set([...(s.after ?? []), ...preflight, ...(s.fullOnly ? [] : full)])]))
}
export async function checklist({ root, config, full = false, major = '', baseline, changed, preparing = false }) {
  const policy = deliveryMode({ full, major, majorChanges: config.majorChanges })
  const files = changed ?? await changedFiles(root, baseline)
  const steps = config.steps ?? [], features = config.features ?? []
  for (const step of steps) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(step.id)) throw Error('Step ids must be safe filenames')
    validateOfflineStep(step)
    if (step.reuseTests && features.some(f => f.steps?.includes(step.id) && [f.priority, f.severity].includes('P0'))) {
      throw Error(`${step.id}: a P0 feature requires fresh tests`)
    }
    if (step.phase === 'preflight' && (step.mutates || (step.after ?? []).some(id => steps.find(s => s.id === id)?.phase !== 'preflight'))) throw Error('Preflight must be read-only and depend only on preflight steps')
  }
  validateScheduling(steps, config.concurrency)
  const validity = testPlan(steps)
  if (!validity.ok) throw Error(validity.violations.join('\n'))
  if (!steps.length || !features.length) throw Error('Declare delivery steps and features before shipping')
  const ids = new Set(steps.map(s => s.id))
  for (const feature of features) {
    if (!feature.id || !feature.covers?.length || !feature.steps?.length || feature.steps.some(id => !ids.has(id))) throw Error(`Incomplete feature declaration: ${feature.id}`)
  }
  const claims = new Map(features.map(f => [f, compileGlobs(f.covers)]))
  const selectedFeatures = features.filter(f => policy.mode === 'full' || (!f.excludedReason && (!baseline || f.always || files.some(claims.get(f)))))
  const selected = new Set(steps.filter(s => s.always || (s.fullOnly && policy.mode === 'full')).map(s => s.id))
  // A newly added test must enter the plan even when its source feature
  // did not change. Ownership checks still apply to every changed path.
  for (const step of steps) if (step.testFiles !== undefined) {
    const match = matchTestFiles(step)
    if (!step.fullOnly && files.some(match)) selected.add(step.id)
  }
  for (const f of selectedFeatures) for (const id of f.steps) if (!steps.find(s => s.id === id).fullOnly || policy.mode === 'full') selected.add(id)
  if (policy.mode === 'full') for (const s of steps) selected.add(s.id)
  const visit = id => { for (const dep of steps.find(s => s.id === id).after ?? []) if (!selected.has(dep)) { selected.add(dep); visit(dep) } }
  for (const id of selected) visit(id)
  // Full-only prerequisites must not accidentally drag full verify into normal builds.
  if (policy.mode !== 'full' && steps.some(s => s.fullOnly && selected.has(s.id))) throw Error('Ordinary delivery depends on a full-only step; correct the dependency declaration')
  const planned = deliveryPlanSteps(steps.filter(s => selected.has(s.id)))
  const effective = testPlan(planned)
  if (!effective.ok) throw Error(`Invalid delivery barriers: ${effective.violations.join('\n')}`)
  const plannedById = new Map(planned.map(s => [s.id, s]))
  const suites = new Map()
  let sources
  for (const step of planned) if (step.testFiles !== undefined) {
    sources ??= await sourceFiles(root)
    suites.set(step.id, await suiteFiles(root, sources, step))
  }
  const uncovered = files.filter(p => !features.some(f => claims.get(f)(p)))
  const result = { kind: 'delivery-checklist', ...policy, baseline: baseline ?? null, changed: files, uncovered,
    features: features.map(f => ({ ...f, selected: selectedFeatures.includes(f), status: selectedFeatures.includes(f) ? 'pending' : f.excludedReason ? 'excluded' : 'not-selected' })),
    steps: steps.map(s => ({ id: s.id, ...(suites.has(s.id) ? { tests: suites.get(s.id) } : {}), after: (plannedById.get(s.id) ?? s).after ?? [], selected: selected.has(s.id), phase: s.phase ?? 'acceptance', fullOnly: !!s.fullOnly })),
    updatedAt: new Date().toISOString() }
  if (preparing) {
    const keep = preparationSteps(result, steps)
    result.kind = 'preparation-checklist'
    for (const row of result.steps) row.selected = keep.has(row.id)
    for (const feature of result.features) {
      if (feature.selected && feature.steps.some(id => !keep.has(id))) {
        feature.selected = false
        feature.status = 'not-selected'
      }
    }
  }
  await atomicJson(join(root, '.vibeubi', preparing ? 'prepare-checklist.json' : 'checklist.json'), result)
  return result
}
export const deliver = options => runDelivery(options, false)
export const prepare = options => runDelivery(options, true)

async function runDelivery({ root, config, full = false, major = '', baseline, changed, emit = () => {}, execute, identify }, preparing) {
  const home = join(root, '.vibeubi', 'delivery'); await mkdir(home, { recursive: true })
  const lock = join(home, 'lock.json')
  try { await writeFile(lock, json({ pid: process.pid }), { flag: 'wx' }) }
  catch (e) {
    if (e.code !== 'EEXIST') throw e
    const old = JSON.parse(await readFile(lock, 'utf8'))
    let alive = true; try { process.kill(old.pid, 0) } catch (err) { if (err.code === 'ESRCH') alive = false; else throw err }
    if (alive) throw Error(`Delivery already running (pid ${old.pid})`)
    await rm(lock); return runDelivery({ root, config, full, major, baseline, changed, emit, execute, identify }, preparing)
  }
  const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
  const outDir = join(home, runId); await mkdir(outDir)
  const report = { ...(preparing ? { kind: 'preparation', evidence: false } : { kind: 'delivery' }), countsAsFullVerification: false, runId, outDir, status: 'planning', steps: {}, startedAt: new Date().toISOString() }
  // One writer: a slow earlier checkpoint must never overwrite a later one.
  // Simultaneous steps may publish their rows in one pending checkpoint.
  // A caller arriving after a write starts always waits for the next one.
  let writer = Promise.resolve(), queued
  const save = () => {
    if (queued) return queued
    queued = writer.then(() => {
      queued = undefined
      return writeCheckpoint()
    })
    writer = queued.catch(() => {})
    return queued
  }
  async function writeCheckpoint() {
    if (report.plan) {
      const selectedIds = new Set(report.plan.steps.filter(s => s.selected).map(s => s.id))
      for (const feature of report.plan.features) {
        if (!feature.selected) continue
        const relevant=feature.steps.filter(id => selectedIds.has(id))
        feature.status=relevant.some(id=>report.steps[id]?.status==='fail')?'fail':relevant.length&&relevant.every(id=>report.steps[id]?.status==='pass')?'pass':report.status==='failed'?'blocked':'pending'
      }
      await atomicJson(join(root,'.vibeubi', preparing ? 'prepare-checklist.json' : 'checklist.json'),{...report.plan,execution:report.steps,status:report.status})
    }
    report.updatedAt = new Date().toISOString(); await atomicJson(join(outDir, 'report.json'), report); await atomicJson(join(home, preparing ? 'prepare.json' : 'status.json'), report); emit({ kind: 'status', report }) }
  const activeSteps = new Set()
  let beat
  const controller=new AbortController()
  const interrupted=signal=>{ report.interruptedBy=signal;controller.abort(new Error(signal)) }
  const onTerm=()=>interrupted('SIGTERM'),onInt=()=>interrupted('SIGINT')
  process.once('SIGTERM',onTerm);process.once('SIGINT',onInt)
  try {
    const previous = await readFile(join(home, 'baseline.json'), 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; return null })
    const plan = await checklist({ root, config, full, major, baseline: baseline ?? previous?.commit, changed, preparing })
    Object.assign(report, { plan, mode: plan.mode, status: 'running', configHash: digest(json(config)) })
    await save()
    if (plan.uncovered.length) throw Error(`Update feature checklist for uncovered paths: ${plan.uncovered.join(', ')}`)
    const selected = new Set(plan.steps.filter(s => s.selected).map(s => s.id))
    const plannedById = new Map(plan.steps.map(s => [s.id, s]))
    const steps = config.steps.filter(s => selected.has(s.id)).map(s => withAfter(s, plannedById.get(s.id).after))
      .map(s => withTestFiles(s, plannedById.get(s.id).tests))
    const reusableTests = reusableTestIds(steps, config.features)
    const generated = compileGlobs(config.generated ?? [])
    const files = (await sourceFiles(root)).filter(f => !generated(f))
    const hashSource = names => hashPaths(root, names, { batch: true })
    const sourceBefore = await hashSource(files)
    for (const step of steps) if (step.testFiles !== undefined) {
      const planned = plannedById.get(step.id).tests
      if (json(await suiteFiles(root, files, step)) !== json(planned)) throw Error(`${step.id}: test inventory changed during planning`)
    }
    // Group only requests made BEFORE a scan begins. A step finishing mid-scan
    // always waits for a new observation of the entire frozen source tree.
    const checks = report.sourceChecks = { requests: 0, scans: 0, scanMs: 0 }
    const scan = async () => {
      checks.scans++
      const start = performance.now()
      try {
        const paths = await sourceFiles(root)
        if (sourceBefore !== await hashSource(paths.filter(f => !generated(f)))) throw Error('Source changed during delivery; evidence invalidated')
        return paths
      } finally { checks.scanMs += performance.now() - start }
    }
    const observeSource = config.concurrency > 1 ? batchSourceChecks(scan) : scan
    const checkSource = () => { checks.requests++; return observeSource() }
    // No split means the hashes describe exactly the same bytes. A declared
    // subset keeps the v2 framing and sort order of the standalone public API.
    const rules = { testInputs: config.testInputs ?? [], buildInputs: config.buildInputs ?? [] }
    const split = splitInputs(files, rules)
    const buildFiles = new Set(split.build)
    Object.assign(report, { sourceTree: sourceBefore, buildInputsHash: split.test.length ? await hashSource(split.build) : sourceBefore,
      testInputsHash: split.build.length ? await hashSource(split.test) : sourceBefore })
    const mustInclude = compileGlobs(ALWAYS_BUILD_INPUTS)
    const extraInputs = compileGlobs(rules.buildInputs)
    const stepKey = async (paths, patterns, salt, buildScoped, tests) => {
      if (!patterns.length) throw Error('Declare nonempty inputs; missing inputs cannot be reused')
      const match = compileGlobs(patterns)
      // Generated paths are excluded from the drift guard but can still be
      // explicit step inputs. Never substitute a frozen hash for those files.
      const requiredTests = new Set(tests)
      const inputs = paths.filter(f => requiredTests.has(f) || (salt.offline && (!tests || mustInclude(f) || extraInputs(f))) || match(f) && (!buildScoped ||
        (generated(f) ? inputClass(f, rules) === 'build' : buildFiles.has(f))))
      const frozen = buildScoped ? split.build : files
      const same = inputs.length === frozen.length && inputs.every((f, i) => f === frozen[i])
      const hash = same ? (buildScoped ? report.buildInputsHash : sourceBefore) : await hashSource(inputs)
      return fingerprint(hash, patterns, salt)
    }
    await save()
    const cacheDir = join(home, 'cache'); await mkdir(cacheDir, { recursive: true })
    const statuses = {}, keys = {}
    const t0 = Date.now(), budget = config.totalBudgetMs ?? 3 * 60 * 60 * 1000
    const assertDeliveryActive = () => {
      if (controller.signal.aborted) throw Error('Delivery interrupted')
      if (Date.now() - t0 >= budget) throw Error('Total delivery budget exceeded')
    }
    const run = execute ?? (async (s, context) => {
      if (!Array.isArray(s.cmd) || !s.cmd.length) throw Error(`Missing command for ${s.id}`)
      // The full output is already on disk; a failure names it (`logPath`) because
      // `reason` carries only the last 1200 characters.
      const logPath = join(outDir, `step-${s.id.replace(/[^\w.-]/g, '_')}.out`)
      const fail = message => Object.assign(Error(message), { logPath })
      const r = await runStep(s.id, s.cmd[0], s.cmd.slice(1), { cwd: root, outDir, timeoutMs: context.timeoutMs, env: s.env ?? {}, heapMb: s.heapMb, signal:controller.signal })
      if (controller.signal.aborted) throw Error('Delivery interrupted')
      if (r.code !== 0 || r.timedOut) throw fail(`${s.id}: ${r.timedOut ? 'timed out' : `exit ${r.code}`} — ${stripAnsi(r.out).slice(-1200)}`)
      if (s.expectsTests) { const v = testRanVerdict(s.id, r.out); if (!v.ok) throw fail(v.reason) }
      return { ok: true, log: logPath }
    })
    // One validated graph controls execution, cache dependencies and outcomes.
    beat = setInterval(() => {
      const active = [...activeSteps]
      if (active.length) atomicJson(join(home, 'heartbeat.json'), { runId, pid: process.pid,
        step: active[0], steps: active, at: new Date().toISOString() }).catch(() => {})
    }, 15000)
    async function runSelected(s) {
      const id = s.id
      const timingMs = { fingerprint: 0, sourceCheck: 0, execute: 0, observe: 0 }
      const measure = async (name, fn) => {
        const start = performance.now()
        try { return await fn() } finally { timingMs[name] += performance.now() - start }
      }
      const assertSourceUnchanged = () => measure('sourceCheck', checkSource)
      const row = report.steps[id] = { status: 'running', phase: s.phase ?? 'acceptance', startedAt: new Date().toISOString(), timingMs }
      activeSteps.add(id)
      const deadline = Date.now() + (s.timeoutMs ?? 30 * 60 * 1000)
      const remaining = () => Math.min(deadline - Date.now(), budget - (Date.now() - t0))
      const assertActive = () => {
        assertDeliveryActive()
        if (Date.now() >= deadline) throw Error(`${id}: step budget exceeded`)
      }
      let evidenceLog // where this attempt's output went, once it has run
      const identity = () => observeIdentity(root, s, identify, { outDir, signal: controller.signal, timeoutMs: remaining() })
      await save(); emit({ kind: 'step', id, state: 'run' })
      try {
        const observedPaths = await assertSourceUnchanged()
        assertActive()
        // A build-type step keys on buildInputs only; every other step keys on build + test inputs.
        const buildScoped = rules.testInputs.length > 0 && s.scope !== 'all' && (s.phase === 'build' || s.scope === 'build')
        // Only the built-in runner observes both exit status and actual TAP.
        // Injected executors never read or write offline test receipts.
        const offline = reusableTests.has(s.id) && !execute
        const salt = { step: s, deps: (s.after ?? []).map(d => keys[d]), runtime: process.version, context: config.context ?? {},
          ...(rules.testInputs.length ? { inputRules: rules } : {}),
          ...(offline ? { offline: { version: 1, platform: process.platform, arch: process.arch,
            environment: digest(json(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)))) } } : {}) }
        const key = await measure('fingerprint', () => stepKey(observedPaths, s.inputs ?? ['**'], salt, buildScoped, plannedById.get(id).tests))
        const cacheFile = join(cacheDir, digest(id) + '.json')
        const cached = await readFile(cacheFile, 'utf8').then(JSON.parse).catch(e => { if (e.code !== 'ENOENT') throw e; return null })
        // Reuse needs a pin: output bytes and/or an observed artifact identity. No pin, no reuse.
        const pinned = !!(s.outputs?.length || s.identity?.length)
        const artifactReuse = pinned && !s.expectsTests && !hasSerialEffects(s) && s.phase !== 'preflight'
        const reusable = plan.mode !== 'full' &&
          (offline || (s.reuse === true && artifactReuse)) && cached?.key === key && cached?.status === 'pass'
        const testLog = runId => measure('observe', () => observeTestLog({ root, runId, step: s }))
        let proof
        let reused = false, outputHash = null, artifactId = null
        if (reusable) {
          // Every declared pin must be re-observed and equal to the receipt; anything unverifiable rebuilds.
          try {
            reused = true
            if (offline) {
              proof = await testLog(cached.runId)
              reused = proof.hash === cached.testLogHash && proof.passed === cached.passed
            }
            if (s.outputs?.length) { outputHash = await measure('observe', () => outputIdentityOf(root, s.outputs)); reused = outputHash === cached.outputHash }
            if (reused && s.identity?.length) { artifactId = await measure('observe', identity); reused = artifactId === cached.artifactId }
          } catch { reused = false /* missing artifacts / unreachable probe must be rebuilt */ }
          if (!reused) { outputHash = null; artifactId = null }
        }
        if (reusable && !reused) {
          // A failed/mismatching probe may also have overlapped a source edit.
          // That is not permission to build against the already-computed key.
          assertActive()
          await assertSourceUnchanged()
          assertActive()
        }
        if (!reused) {
          assertActive()
          // A failed, interrupted or full rerun must supersede the previous
          // offline result even when the input key did not change.
          if (s.reuseTests) await rm(cacheFile, { force: true })
          const result = await measure('execute', () => run(s, { root, outDir, report, signal:controller.signal, timeoutMs: remaining(), emit }))
          assertActive()
          if (typeof result?.log === 'string') evidenceLog = result.log
          if (result?.status === 'skipped') {
            // Opt-in only: `{ ok: false, status: 'skipped', reason, category? }`. Anything ambiguous is a failure.
            if (result.ok === true) throw Error(`${id}: a result with ok: true cannot also be skipped; the two contradict`)
            if (typeof result.reason !== 'string' || !result.reason.trim()) throw Error(`${id}: a skipped step must say why (a non-empty reason)`)
            throw new StepSkipped(result.reason, typeof result.category === 'string' && result.category ? result.category : undefined)
          }
          if (result?.ok !== true) throw Object.assign(Error(`${id} produced no affirmative execution evidence`), typeof result?.log === 'string' ? { logPath: result.log } : {})
          // With no output or identity to observe, the publication guard
          // immediately below is already the post-execution byte check.
          if (pinned) await assertSourceUnchanged()
          if (s.outputs?.length) outputHash = await measure('observe', () => outputIdentityOf(root, s.outputs))
          if (s.identity?.length) artifactId = await measure('observe', identity)
          if (offline) proof = await testLog(runId)
          row.evidence = result
        }
        // Both fresh execution and reuse converge here AFTER every output/identity
        // observation. Only stable observations may publish a receipt or a pass.
        await assertSourceUnchanged()
        assertActive()
        if (!reused && s.reuse === true && artifactReuse) await atomicJson(cacheFile, { key, outputHash, ...(artifactId ? { artifactId } : {}), status: 'pass', runId })
        if (offline) {
          if (!reused) await atomicJson(cacheFile, { key, testLogHash: proof.hash, passed: proof.passed, status: 'pass', runId })
          row.offlineTest = proof
        }
        Object.assign(row, { status: 'pass', execution: reused ? 'reused' : 'ran', ...(reused ? { fromRun: cached.runId } : {}), key, outputHash, ...(outputHash ? { outputHashVersion: OUTPUT_HASH_VERSION } : {}), ...(artifactId ? { artifact: artifactId } : {}), ...(rules.testInputs.length ? { scope: buildScoped ? 'build' : 'all' } : {}) })
        keys[id] = s.phase === 'preflight' ? digest(json(s)) : digest(key + (outputHash ?? '') + (artifactId ?? ''))
      } catch (error) {
        const logPath = [error.logPath, evidenceLog].find(p => typeof p === 'string' && p)
        if (error instanceof StepSkipped) {
          // Not a pass and not a fault in the change: no receipt, dependents blocked, never evidence.
          Object.assign(row, { status: 'skipped', reason: error.message, ...(error.category ? { category: error.category } : {}), ...(logPath ? { logPath } : {}) })
          emit({ kind: 'skipped', id, reason: error.message, ...(error.category ? { category: error.category } : {}) })
        } else {
          // A failed row keeps pointing at its full evidence, so it can still be found after a rollback.
          Object.assign(row, { status: 'fail', reason: error.message, ...(logPath ? { logPath } : {}) })
          emit({ kind: 'failure', id, reason: error.message })
        }
      }
      finally { activeSteps.delete(id); row.finishedAt = new Date().toISOString(); statuses[id] = row; await save() }
    }
    await scheduleDelivery({ steps, statuses, concurrency: config.concurrency, signal: controller.signal,
      deadline: t0 + budget, runStep: runSelected })
    const outcome = planOutcome(steps, statuses, { skipped: true })
    report.outcome = outcome
    for (const { id, ...row } of outcome.items) if (!report.steps[id]) report.steps[id] = row
    const passed = steps.length > 0 && steps.every(s => report.steps[s.id].status === 'pass')
    const assertSourceUnchanged = checkSource
    if (passed) await assertSourceUnchanged()
    if (passed) assertDeliveryActive()
    report.status = passed ? 'passed' : 'failed'
    report.finishedAt = new Date().toISOString()
    if (!preparing && report.status === 'passed' && config.recordBaseline !== false) await atomicJson(join(home, 'baseline.json'), { commit: git(root, ['rev-parse', 'HEAD']).trim(), runId, mode: report.mode })
    await save(); return report
  } catch (error) { report.status = 'failed'; report.error = error.message; report.finishedAt = new Date().toISOString(); await save(); return report }
  finally { clearInterval(beat); process.removeListener('SIGTERM',onTerm);process.removeListener('SIGINT',onInt);await rm(lock, { force: true }) }
}

/** A promotion must include the currently published source. Adapters supply
 * their source graph (for Git: merge-base --is-ancestor published candidate).
 * Check before expensive work and again immediately before mutating production.
 * Explicit rollback is a separate operation, never an implicit promotion. */
export async function assertPromotionLineage({ candidate, published, isAncestor }) {
  if (typeof candidate !== 'string' || !candidate.trim() || typeof published !== 'string' || !published.trim()) throw Error('Both candidate and published source identities are required')
  if (typeof isAncestor !== 'function') throw Error('A source ancestry verifier is required')
  if (await isAncestor(published, candidate) !== true) throw Error(`Candidate ${candidate} does not include published source ${published}; merge the live changes before promotion`)
  return { candidate, published, includesPublished: true }
}
