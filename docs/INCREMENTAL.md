# Preparing a release

Use Node 22 or newer and your project's pinned VibeUbi binary. Work in a trusted
checkout. VibeUbi loads executable project configuration. Keep `.vibeubi/` and
build outputs in `.gitignore`. The
[example](../examples/incremental.config.mjs) is a build-only project with two
independent suites. It deliberately has no deployment target.

## While coding and merging

```sh
vibeubi acceptance-sync --base "$DEPLOYED_SHA" --watch
vibeubi checklist --since "$DEPLOYED_SHA" --watch
```

Use either watcher. The first works with acceptance declarations alone. The
second also plans `delivery.features` and expands newly discovered test files.
Use the last deployed commit or let the delivery baseline supply it. A moving
branch such as HEAD can lose the range of an incoming merge. For CI run the
first command once without `--watch` on the checked-out integration commit,
with the base commit present in local history. Use a trusted checkout without
production credentials. Neither watcher fetches a remote branch or installs Git hooks.

- The watcher polls every two seconds (`--interval-ms`, minimum 200). It
  coalesces changes, reloads config in a fresh process and periodically
  refreshes external config. Conflicts require resolution. A failed refresh
  leaves the previous snapshot on disk. Always use the current command's
  exit status and verify the base and head in its report.
- `acceptance-sync` combines the net Git diff, staged edits, unstaged edits
  and untracked files. It writes `.vibeubi/acceptance-sync/report.json`
  and draft text in the adjacent `drafts/` directory. The report is the
  current index. Older drafts may remain on disk. Its `evidence` is false.
  Inspect `focusIds` for specific single-owner matches and `selectedIds` for all
  candidate IDs, including prerequisites and broad directory matches.
  The project keeps its actual gate policy. A matching string in a script
  does not establish that a browser exercised a feature.
- Review `review` for broad or shared claims, deleted or moved files and uncertain
  matches. Turn drafts into assertions and run them. No real test or
  acknowledgment is written automatically. With `--fail-on-uncovered all`
  gaps give exit 1. `foreign` gates only gaps attributed to outside or
  unknown authors. The sync view never consumes historical acknowledgments.
  Bad base arguments give exit 2 and other errors give exit 3.
- With `coverageGap` and a base configured, CLI `checklist`, `prepare`
  and incremental `ship` refresh the advisory list before planning.
  `--since` and the deployed baseline take precedence in this path.
  For a custom runner call `syncAcceptance({ root, config, base })` from
  `vibeubi/acceptance-sync`. Keep existing human approvals and blocking
  coverage rules. Delivery still refuses unclaimed paths.

## On each merge into the integration branch

Use the [push workflow](../examples/acceptance-sync.yml) for a trusted
integration branch. Adjust the branch, runtime and installation for your
project. Set the repository variable `DEPLOYED_SHA` to the last verified
deployment and advance it only after successful promotion. The job has no
deployment step. It cancels superseded work because each new head compares
the whole range against the same base. Run in a private repository if file
names and acceptance IDs are sensitive.

For local merges without a long-running watcher, the optional
[post-merge hook](../examples/post-merge) uses the project's installed binary.
Install it only in a trusted clone with a deployed baseline or configured
default base. Inspect `git config --get core.hooksPath` and existing hooks
first. Integrate with an existing hook instead of overwriting it. The hook
runs after Git has merged and cannot reject a merge. Use the watcher for
edits, new commits, rebases and other changes between merges.

In the trusted push job, check out the merged commit with enough Git history,
install the pinned package, and supply the last deployed SHA from the release
record. Run the following step even when a previous job already tested the PR.

```sh
set -eu
: "${DEPLOYED_SHA:?need the last deployed commit}"
./node_modules/.bin/vibeubi acceptance-sync --base "$DEPLOYED_SHA" --fail-on-uncovered all
```

Retain `.vibeubi/acceptance-sync/` as a private CI artifact even on failure.
Use the report for the current head only. For an advisory rollout, omit
`--fail-on-uncovered all`. The job never needs production credentials.
Do not share a mutable worktree with an in-progress release.

## Moving work ahead of the release

```sh
vibeubi prepare --since "$DEPLOYED_SHA"
vibeubi ship --since "$DEPLOYED_SHA"
vibeubi timings
```

1. Set `prepare: true` on pinned reusable builds without embedded tests and deterministic
   `offline-test` steps that may run ahead of release. The prepare command
   runs selected opt-ins and their read-only preflight barriers. It refuses
   an omitted prerequisite, a live step, a full or major run and an empty
   selection. It never fills in a deploy command. Correct declarations are
   essential because arbitrary commands can have side effects.
2. Keep the same worktree, runtime, dependency installation and artifacts.
   Preparation shares the delivery lock and receipt cache. It writes
   `.vibeubi/delivery/prepare.json`, `.vibeubi/prepare-checklist.json` and
   its own run directory. It leaves the deployed baseline, delivery status
   and release checklist untouched. A preparation is never release evidence.
3. Run the normal delivery command. Preflight runs again. Every declared
   output or identity is re-observed before reuse. A changed input, command,
   runtime, context, dependency or output invalidates the corresponding receipt.
   `--full` and major runs always execute selected work afresh. The adapter
   remains responsible for promotion, proof, acceptance and rollback.
4. Inspect `vibeubi timings [--run ID] [--format json]` for a delivery.
   Wall time is distinct from the sum of concurrent durations. New step rows
   measure source checks, key computation, execution and observations.
   `sourceChecks` counts guard requests, actual byte scans and total scan
   time after the initial source snapshot. Requests waiting together share
   a scan. A request arriving during a scan always waits for a new one.
   For historical reports log timestamps are estimates only. The longest
   dependency chain ignores contention and serial fences.

## Selecting and reusing tests

- `testFiles` accepts repository-relative globs on a step with
  `expectsTests: true`. Its command must accept trailing file arguments.
  Each matching file is appended once, including newly added files.
  Use a command such as `[process.execPath, '--test', '--test-reporter=tap']`.
  Deletions and additions select the associated suite, subject to full-only
  declarations. The plan lists exact files. Empty selections and symlinked
  tests are refused for a selected suite. Keep test paths in feature covers
  and make promotion depend on every required check via `after`.
- Leave ordinary acceptance, databases, network probes, P0 checks and
  production observations fresh. Only use `reuseTests: true` on an
  explicitly deterministic, side-effect-free `phase: 'offline-test'`.
  The built-in runner checks a successful exit and a nonzero test count.
  A cache hit requires re-reading the original log, matching its SHA-256
  and count, and matching the step key. It reports `execution: 'reused'`
  and `fromRun`. Logs and receipts are trusted local state. Never import
  untrusted CI caches into an authorized release. Reuse is disabled for
  an injected executor, unpinned build dependencies and P0 dependencies
  that require fresh results.
- Offline keys additionally bind the process environment digest, platform,
  architecture, mandatory build files and discovered tests. Without
  `testFiles` they include the entire Git-visible tree. With discovery
  `inputs` defaults to the whole tree. Only narrow inputs if all transitive
  dependencies, runner scripts, fixtures and helpers are included. Pin
  external toolchain versions in `delivery.context`. Split independent
  suites when a change to one should leave the others reusable.
- `delivery.concurrency` defaults to 1. Start at 2 with `parallel: true`
  on independent steps only. Shared resources such as a port, database,
  output directory or memory-intensive compiler need the same
  `resources: ['web-builder']` label. Concurrency is per delivery process.
  The scheduler honors the dependency graph and the original serial
  boundaries. Use `mutates: true` and `live: true` for those operations.
  A failure blocks dependents, while other work may finish. Previously
  recorded runtime deadlines and source checks remain in force.
