import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { countsAsEvidence } from "../../kernel/src/index.mjs"
import { syncAcceptance, SYNC_REPORT } from "../src/acceptance-sync.mjs"

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vibeubi-sync-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  function git(...args) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  }
  const path = p => join(root, p)
  const write = async (p, body) => {
    await mkdir(dirname(path(p)), { recursive: true })
    await writeFile(path(p), body)
  }
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Team")
  git("config", "user.email", "team@example.test")
  await write("app/a/page.tsx", "export default function First() {}\n")
  await write("app/b/page.tsx", "export default function Second() {}\n")
  await write("app/c/page.tsx", "export default function Third() {}\n")
  await write("lib/feature.ts", "const enabled = true\n")
  await write("tests/smoke.spec.ts", "before\n")
  git("add", ".")
  git("commit", "-qm", "base")
  const base = git("rev-parse", "HEAD")
  const config = { coverageGap: {
    broadThreshold: 2, ownAuthors: ["team@example.test"],
    claims: [{ id: "smoke", covers: ["app/**"] }],
  } }
  return { root, config, git, base, write, path, sync: (options = {}) => syncAcceptance({ root, base, config, ...options }) }
}

test("merge and edits to the same file produce one current draft, preserving PR authors and the index", async t => {
  const { git, sync, write, path } = await fixture(t)
  git("checkout", "-qb", "feature")
  const page = "app/settings/page.tsx"
  await write(page, '<div data-testid="before-edit" />\n')
  git("add", page)
  git("commit", "-qm", "settings", "--author=Teammate <review@example.test>")
  git("checkout", "-q", "main")
  git("merge", "-q", "--no-ff", "-m", "Merge PR #1", "feature")
  await write(page, '<div data-testid="after-edit" />\n')
  const index = await readFile(path(".git/index"))
  const report = await sync()
  assert.equal(report.summary.merges, 1)
  assert.equal(report.summary.foreignCommits, 1)
  assert.equal(report.summary.files, 1)
  assert.equal(report.summary.broadOnly, 1)
  assert.equal(report.summary.worktree, 1)
  assert.deepEqual(report.selectedIds, ["smoke"])
  assert.equal(report.gaps.length, 1)
  const [gap] = report.gaps
  assert.equal(gap.severity, "red")
  assert.equal(gap.kind, "new-surface")
  assert.equal(gap.commits[0].subject, "settings")
  assert.deepEqual(gap.surface.testIds, ["after-edit"])
  assert.equal(await readFile(path(gap.draftPath), "utf8"), gap.draft.source)
  assert.deepEqual(await readFile(path(".git/index")), index)
  assert.equal(countsAsEvidence(report).ok, false)
  await assert.rejects(readFile(path(".vibeubi/coverage-ack.json")), { code: "ENOENT" })
})

test("staged, unstaged, deleted, moved and untracked paths pick both sides and the prerequisite closure once", async t => {
  const { git, config, sync, write, path } = await fixture(t)
  config.coverageGap.claims = async () => [
    { id: "access", after: ["session"] }, { id: "session" },
    { id: "before-move", covers: ["app/a/**"], after: ["access"] },
    { id: "after-move", covers: ["app/profile/**"], after: ["access"] },
    { id: "after-move", covers: ["app/profile/**"] },
    { id: "remove", covers: ["app/b/**"] },
    { id: "irrelevant", covers: ["unrelated/**"] },
  ]
  config.acceptance = { items: [{ id: "test-edits", selfPaths: ["tests/**"] }] }
  config.delivery = { features: [{ id: "engine", covers: ["lib/**"] }] }
  git("mv", "app/a", "app/profile")
  await rm(path("app/b/page.tsx"))
  await write("tests/smoke.spec.ts", "updated")
  git("add", "tests")
  await write("lib/feature.ts", "const enabled = false\n")
  await write("lib/extra.ts", "export const value = 1\n")
  await write("app/new page/page.tsx", "export function NewPage() {}\n")
  const { summary, items, review, selected, selectedIds, gaps } = await sync()
  assert.equal(summary.files, 6)
  assert.equal(summary.deleted, 1)
  const moved = items.find(i => i.oldPath === "app/a/page.tsx")
  assert.equal(moved.status, "R")
  assert.deepEqual(moved.claimIds.sort(), ["after-move", "before-move"])
  assert.deepEqual(gaps.map(g => g.path), ["app/new page/page.tsx"])
  assert.ok(review.includes("app/b/page.tsx"))
  assert.ok(review.includes("app/profile/page.tsx"))
  assert.deepEqual(new Set(selectedIds), new Set(["session", "access", "before-move", "after-move", "remove", "test-edits", "engine"]))
  assert.equal(selectedIds.length, 7)
  assert.ok(selectedIds.indexOf("session") < selectedIds.indexOf("access"))
  assert.ok(selectedIds.indexOf("access") < selectedIds.indexOf("before-move"))
  assert.equal(selected.find(i => i.id === "session").prerequisite, true)
  assert.equal(selected.find(i => i.id === "engine").paths.length, 2)
})

test("working scripts and claims invalidate cached gaps without manufacturing a pass or overwriting an ack", async t => {
  const { config, sync, write, path } = await fixture(t)
  const page = "app/new/page.tsx"
  await write(page, '<i data-testid="first-control"/>')
  await write(".vibeubi/coverage-ack.json", "human-owned")
  let narrow = false
  config.coverageGap.claims = () => [{ id: "item", covers: [narrow ? page : "app/**"] }]
  const first = await sync()
  const mtime = (await stat(path(SYNC_REPORT))).mtimeMs
  assert.equal(first.unchanged, false)
  assert.equal(first.gaps.length, 1)
  const second = await sync()
  assert.equal(second.unchanged, true)
  assert.equal((await stat(path(SYNC_REPORT))).mtimeMs, mtime)
  assert.equal(second.fingerprint, first.fingerprint)
  const testPath = "tests/new.spec.ts"
  await write(testPath, "// first-control")
  const mention = await sync()
  assert.equal(mention.unchanged, false)
  assert.equal(mention.gaps.length, 0)
  assert.ok(mention.review.includes(page), "text-only mentions keep broad ownership under review")
  assert.equal(mention.evidence, false)
  await write(page, '<i data-testid="other-control"/>')
  const changed = await sync()
  assert.equal(changed.gaps.length, 1, "same status, length and name, different content")
  assert.notEqual(changed.gaps[0].blob, first.gaps[0].blob)
  narrow = true
  const claimed = await sync()
  assert.equal(claimed.unchanged, false)
  assert.equal(claimed.gaps.length, 0)
  assert.equal(claimed.ack.status, "none")
  assert.equal(await readFile(path(".vibeubi/coverage-ack.json"), "utf8"), "human-owned")
  assert.equal(await readFile(path(testPath), "utf8"), "// first-control")
  assert.equal(JSON.parse(await readFile(path(SYNC_REPORT))).fingerprint, claimed.fingerprint)
})

test("unstaged moves become a new surface, changed files only scan additions and deletions stay visible", async t => {
  const { sync, write, path } = await fixture(t)
  await rename(path("app/b/page.tsx"), path("app/b/layout.tsx"))
  await write("app/c/page.tsx", "export default function Third() {}\n// copy edit\n")
  const first = await sync()
  assert.equal(first.items.length, 2)
  assert.equal(first.gaps.length, 1)
  assert.equal(first.gaps[0].oldPath, "app/b/page.tsx")
  assert.ok(first.review.includes("app/c/page.tsx"))
  await write("app/c/page.tsx", 'export default function Third() {}\n++ <i data-testid="more-control"/>\n')
  const changed = await sync()
  assert.equal(changed.gaps.length, 2)
  assert.deepEqual(changed.gaps.find(g => g.path === "app/c/page.tsx").surface.testIds, ["more-control"])
})

test("duplicate draft IDs on different paths never collide or become acceptance evidence", async t => {
  const { sync, write, path } = await fixture(t)
  await write("x/Menu.tsx", 'export function Menu() {}')
  await write("y/Menu.tsx", 'export function Menu() {}')
  const report = await sync()
  assert.equal(report.gaps.length, 2)
  assert.notEqual(report.gaps[0].draftPath, report.gaps[1].draftPath)
  await rm(path(report.gaps[0].draftPath))
  const restored = await sync()
  assert.equal(restored.unchanged, false)
  assert.equal(await readFile(path(report.gaps[0].draftPath), "utf8"), report.gaps[0].draft.source)
  assert.equal((await sync()).unchanged, true)
})

test("fails closed on a stale checkout, missing baseline, unresolved prerequisites and unsafe paths", async t => {
  const { git, base, config, sync, path, write } = await fixture(t)
  await assert.rejects(sync({ base: undefined }), /needs --base/)
  await assert.rejects(sync({ base: "not-a-branch" }), /Cannot resolve/)
  await write(".vibeubi/delivery/baseline.json", JSON.stringify({ commit: base }))
  assert.equal((await sync({ base: undefined })).baseSha, base)
  await write("app/c/page.tsx", "new")
  git("add", "app")
  git("commit", "-qm", "change")
  await assert.rejects(sync({ head: base }), /checked-out HEAD/)
  config.coverageGap.claims[0].after = ["missing"]
  await assert.rejects(sync(), /unknown item/)
  config.coverageGap.claims[0].after = ["smoke"]
  await assert.rejects(sync(), /itself/)
  config.coverageGap.claims[0].after = []
  await symlink(path("app/c/page.tsx"), path("tests/alias.spec.ts"))
  await assert.rejects(sync(), /symlink/)
})

test("negated paths cannot leak back through a broad claim and narrow matches are prioritised separately", async t => {
  const { config, sync, write } = await fixture(t)
  config.coverageGap.claims = [
    { id: "broad", covers: ["app/**", "!app/skip/**"] },
    { id: "direct", covers: ["app/b/page.tsx"] },
  ]
  await write("app/skip/page.tsx", "export default function Page(){}")
  await write("app/b/page.tsx", "export default function NewB(){}")
  const r = await sync()
  assert.equal(r.gaps.length, 1)
  assert.equal(r.gaps[0].kind, "unclaimed")
  assert.equal(r.summary.files, 2)
  assert.deepEqual(r.focusIds, ["direct"])
  assert.deepEqual(new Set(r.selectedIds), new Set(["direct", "broad"]))
})

test("shared narrow matches remain selected and visible for review without dominating focus", async t => {
  const { config, sync, write } = await fixture(t)
  config.coverageGap.claims = ["one", "two"].map(id => ({ id, covers: ["app/b/page.tsx"] }))
  await write("app/b/page.tsx", "export default function NewB(){}")
  const r = await sync()
  assert.deepEqual(r.focusIds, [])
  assert.deepEqual(r.review, ["app/b/page.tsx"])
  assert.deepEqual(new Set(r.selectedIds), new Set(["one", "two"]))
})
