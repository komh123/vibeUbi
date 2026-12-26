/**
 * A worktree view of acceptance ownership. This is a to-do list. Nothing here
 * executes a check, writes an acceptance script or acknowledges a gap.
 */
import { isUtf8 } from "node:buffer"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  classifyFile, compileGlobs, computeGaps, draftFor, testPlan,
  DEFAULT_BROAD_THRESHOLD, DEFAULT_EXEMPT_CLASSES,
} from "../../kernel/src/index.mjs"
import { claimsOf, commitsSince, CoverageGapUsageError, DEFAULT_EVIDENCE } from "./coverage-gap.mjs"
import { atomicJson } from "./delivery.mjs"

export const SYNC_REPORT = ".vibeubi/acceptance-sync/report.json"
const scope = ["--", ".", ":(exclude).vibeubi"]
const run = promisify(execFile)
const unique = values => [...new Set(values)]
const digest = value => createHash("sha256").update(JSON.stringify(value,
  (_, v) => v instanceof RegExp ? [v.source, v.flags] : v)).digest("hex")
const utf8 = (bytes, what) => {
  if (!isUtf8(bytes)) throw Error(`${what} is not UTF-8`)
  return bytes.toString("utf8")
}
const git = async (root, ...args) => (await run("git", ["--no-optional-locks", "-C", root, ...args],
  { encoding: "buffer", maxBuffer: 512 << 20 })).stdout
const words = async (root, ...args) => utf8(await git(root, ...args), "Git paths").split("\0").filter(Boolean)

async function revision(root, ref) {
  if (typeof ref !== "string" || !ref.trim()) throw new CoverageGapUsageError("acceptance sync needs --base, coverageGap.defaultBase or a delivery baseline")
  try {
    return (await git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}")).toString().trim()
  } catch { throw new CoverageGapUsageError(`Cannot resolve commit: ${ref}`) }
}

async function readSource(root, path) {
  const file = resolve(root, path)
  if (!file.startsWith(root + "/") || (await realpath(file)) !== file || !(await lstat(file)).isFile()) {
    throw Error(`Cannot inspect non-regular file or symlink: ${path}`)
  }
  return readFile(file)
}

// The commit binds the clean part of the tree. Hash dirty files, including
// untracked scripts, even if Git's XY flags, size and modification time repeat.
async function snapshot(root, headSha) {
  const [prefix, current] = (await git(root, "rev-parse", "--show-prefix", "HEAD")).toString().split("\n")
  if (prefix || current !== headSha) throw new CoverageGapUsageError("Worktree sync requires the repository root and the checked-out HEAD")
  const entries = await words(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", ...scope)
  const dirty = new Map()
  for (const row of entries) {
    const xy = row.slice(0, 2), path = row.slice(3)
    if (xy.includes("U") || xy === "AA" || xy === "DD") throw Error(`Unresolved merge: ${path}`)
    // A staged deletion followed by an untracked replacement has two rows.
    if (xy.includes("D") && dirty.has(path)) continue
    const bytes = xy.includes("D") ? null : await readSource(root, path)
    const blob = bytes && createHash(headSha.length === 40 ? "sha1" : "sha256")
      .update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
    dirty.set(path, { xy, blob, bytes })
  }
  return { dirty, key: digest([...dirty].map(([path, { xy, blob }]) => [path, xy, blob])) }
}

// Git emits NUL-delimited raw paths and patches in the same order. Pair them
// by position: a quoted path, tab, or a line starting with "++" is not a header.
async function changes(root, baseSha, dirty) {
  const raw = await git(root, "diff", "--raw", "--no-abbrev", "-z", "-p", "-U0", "-M",
    "--no-ext-diff", "--no-textconv", "--no-color", baseSha, ...scope)
  const split = raw.indexOf("\0\0")
  if (raw.length && split < 0) throw Error("Incomplete Git change listing")
  const parts = raw.length ? utf8(raw.subarray(0, split), "Changed paths").split("\0") : []
  const patches = raw.length ? raw.subarray(split + 2).toString().split(/^diff --git /m).slice(1) : []
  const files = new Map()
  let index = 0
  for (let i = 0; i < parts.length;) {
    const [, , before, , code] = parts[i++].split(" ")
    const status = code[0], oldPath = status === "R" ? parts[i++] : undefined, path = parts[i++]
    const patch = patches[index++]
    if (!path || !"ADMR".includes(status) || !patch) throw Error(`Unsupported Git change: ${code} ${path}`)
    const hunk = patch.indexOf("\n@@ ")
    const addedText = hunk < 0 ? "" : patch.slice(hunk).split("\n").filter(s => s.startsWith("+")).map(s => s.slice(1)).join("\n")
    files.set(path, { path, status, before, ...(oldPath ? { oldPath } : {}), addedText })
  }
  if (index !== patches.length) throw Error("Git patch and path counts disagree")
  // Git diff cannot see a file that has not entered the index. Match exact
  // moves by blob; ambiguous or edited moves remain a visible deletion + add.
  const deleted = new Map()
  for (const f of files.values()) {
    if (f.status === "D" && !dirty.get(f.path)?.bytes) deleted.set(f.before, deleted.has(f.before) ? null : f.path)
  }
  for (const [path, { xy, blob }] of dirty) {
    if (xy !== "??") continue
    const prior = files.get(path)
    if (prior?.status === "D") {
      files.set(path, { path, status: "M" })
      continue
    }
    const oldPath = deleted.get(blob)
    if (oldPath) { files.delete(oldPath); deleted.delete(blob) }
    files.set(path, { path, status: oldPath ? "R" : "A", ...(oldPath ? { oldPath } : {}) })
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path))
}

function declarations(claims) {
  const deps = new Map(), rules = []
  for (const claim of claims) {
    const id = typeof claim === "string" ? null : claim.id ?? claim.name ?? null
    const fields = typeof claim === "string" ? [[claim]] : [claim.covers ?? [], claim.selfPaths ?? [], claim.globs ?? []]
    const after = claim.after ?? []
    if (id !== null && (typeof id !== "string" || !id.trim()) || ![...fields, after].every(list =>
      Array.isArray(list) && list.every(s => typeof s === "string" && s.trim()))) throw Error("Invalid acceptance claim or after list")
    if (id) deps.set(id, unique([...(deps.get(id) ?? []), ...after]))
    const patterns = unique(fields.flat())
    const negatives = patterns.filter(p => p.startsWith("!"))
    for (const glob of patterns) if (!glob.startsWith("!")) {
      rules.push({ id, glob, matches: compileGlobs([glob, ...negatives]) })
    }
  }
  return { deps, rules }
}

function selectedChecks(items, deps) {
  const paths = new Map()
  for (const item of items) for (const id of item.claimIds) {
    if (!paths.has(id)) paths.set(id, [])
    paths.get(id).push(item.path)
  }
  const wanted = new Set(paths.keys())
  for (const id of wanted) for (const dep of deps.get(id) ?? []) if (deps.has(dep)) wanted.add(dep)
  const plan = testPlan([...wanted].map(id => ({ id, after: deps.get(id) })))
  if (!plan.ok) throw Error(plan.violations.join("\n"))
  return plan.order.map(id => ({ id, after: deps.get(id), paths: paths.get(id) ?? [], prerequisite: !paths.has(id) }))
}

// Match both ends of a move for reruns, but only claims on the destination
// can explain the new surface. Broad claims always stay visible for review.
function inventory(files, tracked, claims, cfg) {
  const { deps, rules } = declarations(claims)
  const threshold = cfg.broadThreshold ?? DEFAULT_BROAD_THRESHOLD
  if (!Number.isInteger(threshold) || threshold < 0) throw Error("Invalid coverageGap.broadThreshold")
  const ignored = compileGlobs(cfg.ignored ?? [])
  const breadth = new Map()
  const matches = path => {
    const grouped = new Map()
    for (const rule of rules) {
      if (!rule.matches(path)) continue
      const { id, glob } = rule
      if (!breadth.has(glob)) breadth.set(glob, tracked.filter(compileGlobs([glob])).length)
      if (!grouped.has(glob)) grouped.set(glob, { glob, breadth: breadth.get(glob), ids: [] })
      const { ids } = grouped.get(glob)
      if (id && !ids.includes(id)) ids.push(id)
    }
    return [...grouped.values()]
  }
  const items = files.map(({ path, oldPath, status, worktree, binary }) => {
    const claimedBy = matches(path), previousClaims = oldPath ? matches(oldPath) : []
    const claimIds = unique([...claimedBy, ...previousClaims].flatMap(c => c.ids))
    const broadOnly = claimedBy.length > 0 && claimedBy.every(c => c.breadth > threshold)
    const cls = classifyFile(path, cfg.classifier)
    const exempt = ignored(path) || (cfg.exemptClasses ?? DEFAULT_EXEMPT_CLASSES).includes(cls)
    const needsReview = status === "D" || !!oldPath || binary || (!ignored(path) && cls !== "docs" &&
      (broadOnly || !claimIds.length || claimedBy.some(c => c.ids.length > 1) || claimedBy.every(c => /[*?]/.test(c.glob))))
    return { path, ...(oldPath ? { oldPath, previousClaims } : {}), status, worktree, class: cls,
      claimedBy, claimIds, broadOnly, exempt, needsReview }
  })
  return { items, selected: selectedChecks(items, deps) }
}

// Track authors across renames, from the current destination back through the
// net diff and each commit. Unknown authorship remains visible to the kernel.
function provenance(files, commits) {
  const history = new Map()
  for (const c of commits.slice().reverse()) {
    if (c.isMerge) continue
    for (const f of c.files) {
      const prior = history.get(f.oldPath ?? f.path) ?? []
      history.set(f.path, [...prior, c])
    }
  }
  return new Map(files.map(f => [f.path, history.get(f.path) ?? history.get(f.oldPath) ?? []]))
}

// Kernel claims are individual positive globs. Preserve each declaration's
// exclusions by grouping files with the same effective owners before judging.
function effectiveGaps(files, claims, byPath, inputs) {
  const excludes = claims.some(c => (typeof c === "string" ? [c] :
    [...(c.covers ?? []), ...(c.globs ?? []), ...(c.selfPaths ?? [])]).some(p => p.startsWith("!")))
  if (!excludes) return computeGaps({ ...inputs, files, claims })
  const groups = new Map()
  for (const file of files) {
    const owners = byPath.get(file.path).claimedBy
    const key = JSON.stringify(owners)
    if (!groups.has(key)) groups.set(key, { files: [], claims: owners.flatMap(({ glob, ids }) =>
      (ids.length ? ids : ["(claim)"]).map(id => ({ id, covers: [glob] }))) })
    groups.get(key).files.push(file)
  }
  const result = computeGaps({ ...inputs, files: [], claims: [] })
  for (const group of groups.values()) {
    const { stats, gaps } = computeGaps({ ...inputs, ...group })
    for (const [key, value] of Object.entries(stats)) result.stats[key] += value
    result.gaps.push(...gaps)
  }
  result.gaps.sort((a, b) => Number(b.foreign) - Number(a.foreign) || a.path.localeCompare(b.path))
  return result
}

async function buildReport({ root, base, head, baseSha, headSha, fingerprint, cfg, claims, templates, dirty }) {
  const ownAuthors = cfg.ownAuthors ?? []
  const [files, commits, paths] = await Promise.all([
    changes(root, baseSha, dirty), commitsSince(baseSha, headSha, { root, ownAuthors }),
    words(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z", ...scope),
  ])
  const tracked = unique(paths).filter(path => dirty.get(path)?.bytes !== null)
  const evidence = [], isEvidence = compileGlobs(cfg.evidence ?? DEFAULT_EVIDENCE)
  const read = path => dirty.get(path)?.bytes ?? readSource(root, path)
  for (const path of tracked.filter(isEvidence)) evidence.push({ path, text: utf8(await read(path), path) })
  const blobs = new Map()
  for (const f of files) {
    f.worktree = dirty.has(f.path) || dirty.has(f.oldPath)
    f.binary = false
    if (f.status === "D") continue
    const bytes = await read(f.path)
    f.binary = bytes.includes(0) || !isUtf8(bytes)
    if (f.status !== "M" || f.addedText === undefined) f.addedText = f.binary ? "" : bytes.toString()
    blobs.set(f.path, createHash(headSha.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"))
  }
  const { items, selected } = inventory(files, tracked, claims, cfg)
  const touching = provenance(files, commits)
  const authorsByFile = Object.fromEntries([...touching].map(([p, cs]) => [p, cs.map(c => c.author)]))
  const inputs = { authorsByFile, ownAuthors, tracked, evidence, ignored: cfg.ignored,
    classifier: cfg.classifier, exemptClasses: cfg.exemptClasses, broadThreshold: cfg.broadThreshold }
  // A moved page can introduce an entirely new route without adding a line.
  const live = files.filter(f => f.status !== "D").map(f => f.oldPath ? { ...f, status: "A" } : f)
  const byPath = new Map(items.map(item => [item.path, item]))
  const { gaps: found, stats } = effectiveGaps(live, claims, byPath, inputs)
  const specific = new Set(items.flatMap(i => [...i.claimedBy, ...(i.previousClaims ?? [])]
    .filter(c => c.ids.length === 1 && c.breadth <= (cfg.broadThreshold ?? DEFAULT_BROAD_THRESHOLD)).flatMap(c => c.ids)))
  const focusIds = selected.filter(s => specific.has(s.id)).map(s => s.id)
  const gaps = found.map(g => {
    const item = byPath.get(g.path)
    item.needsReview = true
    item.gap = g.kind
    const gap = { ...g, status: item.status, blob: blobs.get(g.path), worktree: item.worktree,
      commits: touching.get(g.path).map(c => ({ sha: c.sha, author: c.author.name, subject: c.subject })) }
    const draft = draftFor(gap, templates)
    const name = `${draft.id.slice(0, 60)}-${digest([gap.path, draft.source]).slice(0, 20)}.mjs.txt`
    return { ...gap, draft, draftPath: ".vibeubi/acceptance-sync/drafts/" + name }
  })
  const review = items.filter(i => i.needsReview).map(i => i.path)
  const red = gaps.filter(g => g.severity === "red").length
  return {
    kind: "acceptance-sync", evidence: false, base, head, baseSha, headSha, tree: "worktree",
    fingerprint, reportPath: SYNC_REPORT, ack: { status: "none" },
    summary: { ...stats, files: files.length, commits: commits.length, merges: commits.filter(c => c.isMerge).length,
      foreignCommits: commits.filter(c => !c.isMerge && !c.own).length, deleted: files.length - live.length,
      worktree: items.filter(i => i.worktree).length, broadOnly: items.filter(i => i.broadOnly).length,
      red, warn: gaps.length - red, selected: selected.length, review: review.length },
    commits: commits.map(({ sha, author, own, isMerge, subject }) => ({ sha, author: `${author.name} <${author.email}>`, own, isMerge, subject })),
    items, selected, focusIds, selectedIds: selected.map(s => s.id), review, gaps,
  }
}

async function ensureOutput(root) {
  let path = root
  for (const dir of [".vibeubi", "acceptance-sync", "drafts"]) {
    path = join(path, dir)
    await mkdir(path, { recursive: true })
    if (!(await lstat(path)).isDirectory()) throw Error(`Unsafe acceptance output directory: ${path}`)
  }
}

async function cachedReport(root, fingerprint) {
  try {
    const { checksum, ...report } = JSON.parse(await readSource(root, SYNC_REPORT))
    if (report.fingerprint !== fingerprint || digest(report) !== checksum) return null
    for (const gap of report.gaps) {
      if ((await readSource(root, gap.draftPath)).toString() !== gap.draft.source) return null
    }
    return report
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null
    throw err
  }
}

export async function syncAcceptance({ root, config, base, head = "HEAD" }) {
  root = await realpath(root)
  const cfg = config.coverageGap ?? {}
  base ||= typeof cfg.defaultBase === "function" ? await cfg.defaultBase({ root }) : cfg.defaultBase
  if (!base) {
    try { base = JSON.parse(await readSource(root, ".vibeubi/delivery/baseline.json")).commit }
    catch (err) { if (err.code !== "ENOENT") throw err }
  }
  const [baseSha, headSha] = await Promise.all([revision(root, base), revision(root, head)])
  const claims = [...await claimsOf(config, { root }), ...(config.acceptance?.items ?? [])]
  const templates = { ...cfg.templates }
  for (const [cls, path] of Object.entries(cfg.templateFiles ?? {})) templates[cls] = utf8(await readSource(root, path), path)
  const { key, dirty } = await snapshot(root, headSha)
  const fingerprint = digest(["sync-v3", base, head, baseSha, headSha, key, claims, templates,
    cfg.classifier, cfg.ignored, cfg.evidence, cfg.exemptClasses, cfg.broadThreshold, cfg.ownAuthors])
  await ensureOutput(root)
  // Custom classifiers may close over state that JSON cannot capture.
  const cached = !cfg.classifier?.classify && await cachedReport(root, fingerprint)
  if (cached) return { ...cached, unchanged: true }

  const report = await buildReport({ root, base, head, baseSha, headSha, fingerprint, cfg, claims, templates, dirty })
  if ((await snapshot(root, headSha)).key !== key) throw Error("Worktree changed during acceptance sync; retry")
  for (const gap of report.gaps) {
    try { await writeFile(join(root, gap.draftPath), gap.draft.source, { flag: "wx" }) }
    catch (err) {
      if (err.code !== "EEXIST" || (await readSource(root, gap.draftPath)).toString() !== gap.draft.source) throw err
    }
  }
  await atomicJson(join(root, SYNC_REPORT), { ...report, checksum: digest(report) })
  return { ...report, unchanged: false }
}

// Cheap polling: no configuration imports, claim expansion or evidence scan.
// A force push, a changed base or a second edit to the same dirty path counts.
export async function acceptanceWatchKey({ root, base }) {
  root = await realpath(root)
  const head = await revision(root, "HEAD")
  // Only the child knows whether the project's defaultBase takes precedence.
  // Observe the fallback file for changes without requiring it to resolve.
  let ref = base ? await revision(root, base) : null
  if (!base) {
    try { ref = digest(await readSource(root, ".vibeubi/delivery/baseline.json")) }
    catch (e) { if (e.code !== "ENOENT") throw e }
  }
  return digest([head, ref, (await snapshot(root, head)).key])
}
