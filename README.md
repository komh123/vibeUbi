# VibeUbi

**A deploy gate that removes the need to remember.**

Not a cheaper way to run tests. A fix for a structural problem: in a codebase
nobody — no human, and certainly no agent — holds in their head, **coverage
decays silently.** Features decay. So does the security surface.

```bash
npx vibeubi plan        # what a run would do; touches nothing
npx vibeubi orphans     # everything discovered that nobody claimed
npx vibeubi diagnose    # every verify step past every red — find ALL that is broken in one run (never evidence)
npx vibeubi checklist --since <deployed-sha> --watch  # refresh on edits and merges
npx vibeubi prepare     # prebuild opted-in artifacts and run deterministic offline suites
npx vibeubi ship        # run the selected graph including the adapter's deployment and proof
npx vibeubi timings     # inspect durations and the longest dependency chain
```

---

For the incremental path see [preparing a release](docs/INCREMENTAL.md).
For a legacy target without a delivery graph, use `ship --full`.

## Why "remembering" is the real problem

Automating tests lowers the price per run. It does not stop coverage from
decaying, because *what to test* still lives in someone's head. Feature #847
ships and nothing anywhere says it is untested.

People do not remember "everything that exists". They remember "what they
touched recently". So coverage is a function of **who happened to remember
what, last week** — and that function does not scale with codebase size.

Three things make this worse the moment an agent is writing the code:

- New surface appears faster than any mental model updates.
- **The author has no memory at all.** A fresh session recalls nothing about
  last week. "Remembering" is not merely unreliable for an agent — it is
  structurally absent.
- The model that wrote the code is the model that reviews it. The blind spots
  are correlated, so the judge must not be a model. **VibeUbi's kernel
  contains zero lines of LLM.**

## Three axioms

| | replaces memory with | governs | examples |
|---|---|---|---|
| **A** | **discovery** | *existence* | walk the tree for pages, routes, tools; `ss -ltnp` for open ports |
| **B** | **declaration** | *meaning* | area, role, priority, probes — and **absence is an error** |
| **C** | **evidence** | *outcome* | never trust a report of success; observe a fact from outside |

C is the part other tools do not have. Argo Rollouts, Flagger and Checkly watch
*metrics*. VibeUbi watches a **feature matrix and an exposure map**, and for
"did this deploy happen" it demands an independent fact.

## The one rule that will not bend

```
deployProof:
  1. the evidence is fetched from OUTSIDE the process being deployed
  2. the evidence can contain the artifact id
```

Not the build's exit code. Not `systemctl restart` returning 0. Not HTTP 200.
Not the pipeline's own report. A restart can succeed while the swap silently
did not — and then *every* signal except this one says the deploy worked.

| stack | a proof | not a proof |
|---|---|---|
| Next.js | `BUILD_ID` in the served page's asset paths | the build's exit code |
| any HTTP service | `/version` echoing the git sha | 200 from `/health` |
| Kubernetes | in-pod file hash **+ pod age** | `kubectl rollout status` exit 0 |
| container | the running container's image digest | `docker compose up` exit 0 |

## Security is the same axioms, a second coordinate system

`S4`'s exposure map is the security version of the feature registry: a listener
reachable from anywhere that needs no auth **is an orphan**.

`S5` covers what SAST and SCA structurally cannot see — the agent surface:

- **`S5.mcp.rug_pull`** — a tool definition whose bytes changed *after* it was
  approved. MCP clients inherit trust once and never re-verify; a hash taken at
  approval time is the only thing that notices.
- **`S5.mcp.orphan` / `shadowed`** — a reachable tool nobody declared; two
  servers serving the same tool name.
- **`S5.mcp.poison.*`** — zero-width characters, bidi overrides, Unicode tag
  characters, `<IMPORTANT>` blocks, instruction overrides, exfiltration URLs
  with template slots, auto-fetched markdown images, *"do not mention this to
  the user"*.
- **`S5.approval`** — does the human approve the **raw action**, or a summary
  the model wrote? That is `deployProof` wearing different clothes.

Full model: [`docs/SECURITY.md`](docs/SECURITY.md).

## Built for agents to drive

Steps 1 (wire) and 2 (adopt) are meant to be run *by* an agent. Which makes one
rule load-bearing:

> **An agent may widen what gets checked. It may not move the pass mark.**

| automatic | needs a human, every time |
|---|---|
| write declarations, probes, journeys | `ignored` — exempt a feature |
| pin a tool definition | `publicApi` — declare a route unauthenticated |
| wire a test file into a suite | `--without` — skip a layer |
| write build / swap / sessionFor | `accept-debt` — absorb a finding |
| | unpin a tool · lower a P0 |
| | `coverage-gap --ack` — acknowledge commits nobody wrote a test for |

Everything in the right column makes a red light disappear **without fixing
anything** — the cheapest move available to a model optimising for "the command
succeeded". `vibeubi guard --action <a>` enforces the split, and
`packages/kernel/**` is read-only to agents.

## Install

**Claude Code / Copilot CLI** — this repo is a plugin:

```
/plugin marketplace add komh123/VibeUbi
/plugin install vibeubi
```

**Anything else** — `AGENTS.md` at the root, plus the CLI:

```bash
npm i -D vibeubi && npx vibeubi init
```

Skills: `vibeubi` · `vibeubi-adopt` · `vibeubi-security` · `vibeubi-diagram`.

## Extending it

Plugins are shaped like DSH/cordis plugins — the smallest contract that works
in every host:

```js
export const name = "vibeubi-fastapi"
export function apply(ctx, config = {}) {
  if (!config.root) return                 // not configured → silent no-op
  ctx.discover("route", async () => [...]) // A
  ctx.target({ proofClaim, proof })        // C
  ctx.on("dispose", () => {})
}
```

**A plugin never throws into the host loop.** A capability that dies becomes an
`error` cell — it cannot silently delete a check, and it cannot abort a run.

## Layout

```
packages/kernel      every decision, zero I/O — the product
packages/registry    discovery + declaration + the orphan rule
packages/security    S0–S4 rules (S5 is the roster in the kernel; S6/S7 are documented, not implemented)
packages/ship        the pipeline and incremental delivery: I/O and order, no decisions
packages/adapters    per-stack plugins
packages/viz         registry → diagram IR (archify · mermaid · neutral)
bin/vibeubi.mjs     the CLI every harness can fall back to
```

```bash
npm test          # the unit tests (node --test, TAP); the count is whatever it prints
npm run verify    # typecheck + unit tests + the end-to-end smoke checks
```

### What is implemented today

```
init · orphans · adopt · plan · scan · roster · viz · find · probe
checklist · prepare · deliver · status · ship · diagnose · rollback · guard · coverage-gap · acceptance-sync · timings · help
```

`vibeubi help` lists them; `docs/COMMANDS.md` describes each. `ship` and
`rollback` run against a target adapter (`proofClaim`), `deliver`/`checklist`/
`status` are the incremental delivery path (`docs/COMMANDS.md`, `docs/EVIDENCE-CONTRACT.md`).

Not written as CLI subcommands: `add`, `intent`, `why`, and a stand-alone
`verify` (verification is a phase of `ship`, and `diagnose` runs the same steps
without stopping at the first red). Where a document describes them, it is
describing the design, not the current binary.

MIT.

---

## Reading

| | |
|---|---|
| [`docs/WHY.html`](docs/WHY.html) | the full argument — ten kinds of remembering, three axioms, the security model, the commercial split. Open it in a browser. |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | rings, statuses, why judging early is provably safe |
| [`docs/SECURITY.md`](docs/SECURITY.md) | the S0–S7 design (S0–S4 implemented), the agent surface, ASI mapping |
| [`docs/COMMANDS.md`](docs/COMMANDS.md) | every command, and which ones need a human |
| [`docs/PLUGINS.md`](docs/PLUGINS.md) | the DSH-shaped extension contract |
| [`docs/INIT.md`](docs/INIT.md) | what `ubi init` works out on its own, and the one field it refuses to invent |
| [`docs/PORTING.md`](docs/PORTING.md) | wiring a new project, and the porting checklist |
| [`docs/DIAGRAMS.md`](docs/DIAGRAMS.md) | archify and any other diagram skill |

## A note on the name

`vibeubi` is **taken** on npm (2025) and there are 11+ public
`vibeubi-*` repositories under one owner — including `vibeubi-scanner`, a
security scanner, and `vibeubi-optimizer`, a rollback-friendly optimisation
workflow. Both overlap this project's positioning. `vibeubi.dev` and
`vibeubi.com` both resolve.

Fine for a private repo. Worth revisiting before any public release — not for
legal reasons, but because the first page of results for the name belongs to
someone else.

## Runtimes

```
engines: ">=22.0.0"
```

| | status on 2026-11-05 | tests | typecheck | smoke | CLI |
| --- | --- | --- | --- | --- | --- |
| Node 18.19 | **EOL 2025-04-30** | refused at startup | — | — | refused |
| Node 20 | **EOL 2026-04-30** | not run | | | |
| **Node 22.22** | supported to 2027-04-30 | 551 pass | ✓ | 5/5 | ✓ |
| **Node 24.21** | supported to 2028-04-30 | 551 pass | ✓ | 5/5 | ✓ |

The floor is 22 and not 18, even though everything passes on 18, because **a
security gate should not declare support for a runtime that stopped receiving
security fixes eighteen months ago.** 20 went end-of-life in April 2026 as well.

The floor is 22 and not 24 for the opposite reason: 24 entered maintenance on
2026-10-20 and 26 became LTS eight days later, so a 24 floor would be pinned to
a version on its way out while excluding every team on a currently supported
LTS. VibeUbi runs other people's pipelines; raising the floor costs them and
buys nothing here.

`engines` is a declaration, and this project's own rule is that a declaration
nobody checks is a decoration — `>=18.17` claimed 19, 20, 21, 23 and 25, none of
which has ever been run. `>=22.0.0` with 22 and 24 verified is a claim about the
range's ends with nothing invented in between.

Two runtime differences have actually bitten, both invisible to reading the code:

- `node --test <directory>` walks directories on 18 and does not on 22. The
  whole suite was 5/5 red on 22 until a shell glob replaced it.
- **Node 24's default test reporter is no longer TAP**, so a first run there
  looks like it produced no counts at all. `--test-reporter=tap` restores them.

**The floor is enforced at run time, not only declared.** `engines` is read by
npm at install time and by nothing afterwards, so a tool installed once and
invoked for a year never checks again. The CLI now refuses below its own floor,
and `ship` checks which node the *steps* will get — a different question from
which one the pipeline is running on.

That distinction was not theoretical. A peer's machine has `type -P node`
pointing at a wrapper hard-locked to v18.19.1 which also makes nvm ineffective.
Within a minute of reading that, this project's own smoke test was found
spawning the string `"node"` — so every "Node 22 · 5/5" and "Node 24 · 5/5" it
had reported was testing the same **v18.19.1** CLI. The parent version changed;
the thing under test never did. Fixed to `process.execPath`, and the numbers
above are from after that fix.

No API removed in 20/22/24 is used: no `url.parse`, no `util.isArray`, no
`new Buffer()`, no `process.binding`.

## What belongs here, and what belongs in your project

This repository is **the architecture and the flow**. It is deliberately not a
package that tries to fit every codebase, because the interesting part of
adopting it is exactly the part that differs: an agent probing a project,
guessing at the wiring, being told it guessed wrong, and trying again. That
loop belongs to the project, not to the library.

| here | in your project |
| --- | --- |
| the kernel — what "passed", "rolled back", "proved" mean | your `vibeubi.config.mjs` |
| the pipeline and its steps | your declarations: priority, role, probes |
| adapters for a stack — Express, Next.js, k8s | your `gateTokens`, your `versionPath` |
| the rules, and what they refuse to gate on | your accepted debt, with reasons and dates |
| the contracts: proof, admission, skill step | anything that names your hosts, routes or secrets |

Two consequences worth stating plainly, because both were violated before this
line was drawn:

- **A finding about somebody's codebase is not an example.** A config carrying
  real absolute paths, real leaked-key fingerprints and real accepted debt is
  that project's file that happens to be sitting in a library. It moved out.
- **A demo built from one project's recorded run is not a feature.** It is a
  good way to show what the pipeline does and a bad thing to ship as though any
  project could use it. It moved out too.

`examples/example.config.mjs` is a template. Every value in it is a placeholder,
and it is annotated with *why* each field exists rather than what one project
happened to put there.

When you improve something, the question that decides where it goes is: **would
this be true for a project I have never seen?** If yes, it belongs here. If it
is true because of how one codebase is built, it belongs with that codebase.

## Proven on a project it had never seen

VibeUbi was pointed at an **Express + React + k8s** application — a completely
different stack from the Next.js one it was extracted from — with a config kept
OUTSIDE that repository, so zero files were written into it.

```bash
npx vibeubi scan --root ../their-project --config ./their-project.config.mjs --layer S0,S2,S4
```

First run, nothing declared by hand:

- **66 API routes and 7 pages discovered** — including routes that exist only as
  `router.get('/x')` joined to the prefix its router is mounted at. Counting
  those halves separately gets the registry wrong in both directions.
- **61 of 66 routes had no auth gate**, several of them destructive, behind a
  public TLS ingress.
- The project's own auth helper was written, exported and documented — and
  referenced **exactly once, inside its own doc comment.** Zero call sites.
- A private key in the working tree **and in git history**, so deleting the file
  would not have un-leaked it.
- Grade **F**.

*(The findings are summarised without naming the codebase or its routes. They
belong to that team, and a public repository is not where another project's
unpatched exposure gets listed.)*

It also caught VibeUbi lying about itself: the Express adapter returned
`{external: true, carriesArtifactId: true}` unconditionally while putting
"NOT WIRED" in the human-readable field, so `plan` printed a green tick next to
the words NOT WIRED. Fixed — the claim now describes what the adapter can
actually do, and `plan` refuses.

### And the scan failed its own precision rule first

The secret-in-logs rule initially matched the *word* "token" or "secret"
anywhere in a `console.log`. Nine hits on the real project; one was real. About
**11% precision**.

`textRuleFitness` in the kernel refuses to let a rule under 90% gate anything,
and `baselineAdmission` refuses to absorb the noise. So the rule was rewritten
with a lexer, not excused — and `token`/`tokens` were deliberately dropped from
the credential-name list, because in that codebase they are a *unit of
measurement*. That costs one real finding and removes nine false ones: a hole
instead of a statement somebody signs for as real debt.

Default incremental delivery: declare `config.delivery`, run `vibeubi checklist` then `vibeubi ship`. Use `--full` only when requested, or `--major "reason"` for a major change. See [delivery commands](docs/COMMANDS.md#incremental-delivery-default-for-declared-delivery-projects). Steps key on their own inputs: declare `delivery.testInputs` (acceptance scripts, fixtures, docs, ledgers) and a test-only edit reuses the build against its pinned artifact identity instead of rebuilding; unlisted files, lockfiles, Dockerfiles and config always count as build inputs. See [build vs test inputs](docs/COMMANDS.md#build-inputs-vs-test-inputs-a-steps-cache-key-hashes-only-its-own-inputs).
