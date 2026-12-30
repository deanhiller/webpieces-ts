# Build verification

Moved verbatim out of `CLAUDE.md`. Read this before you run a build, when a build failed and you need
its log, when a build is WAITING for the machine-wide build daemon, or when you are tempted to add a leg to the verify
chain.

## Build Verification (CRITICAL)

The RULE itself — verify with `pnpm wp-build <tracker> <number>`, never build the whole monorepo, never hand-compose a
verify chain — is stated once, in `CLAUDE.md`. The index owns it, so a second copy here would be free to
drift out of step with it. What follows is the reasoning and the detail behind it.

```bash
pnpm wp-build <tracker> <number>
```

That runs `commands.pr-gate.buildCommand` from `webpieces.config.json` **verbatim** — through the same
resolver the PR gate's own build stage uses, so a green result locally is evidence about the gate. It
prints the command it resolved before running it, so you always know what actually ran. A
whole-workspace build is a *different, wider* command whose green tells you nothing extra — it only also
compiles projects your change cannot reach.

**The build's output goes to a log FILE, not to your terminal.** The console gets a heartbeat (`… size
100 lines`, plus `still` when the count has not moved) and then one summary — `Build success` or
`Build Failed:`, the absolute `FullLog :` path, and a note that the previous run is kept beside it as
`build.log.bak`. Both are gitignored with the rest of `.webpieces/`.

**Read the log at the absolute `FullLog :` path THIS run printed — never type a path from memory.**
`grep -n error "<the FullLog path>"` always works; a remembered relative path silently greps nothing,
which reads exactly like a clean build.

Where that file actually lands — primary clone vs linked worktree, `wp-build` vs the PR gate's stages —
is **`.webpieces/instruct-ai/webpieces.buildlog.md`**, regenerated on every `wp-*` command. Read it
there rather than here: the namespacing is webpieces' to change, this file is hand-written, and a path
copied into a hand-written file is exactly the thing that goes stale under us (see the corollary in
`.claude/rules/no-backwards-compat.md`).

**So read the FILE; never re-run the build to see a different slice of it.** That is the whole reason
the log exists: one measured session spent 23.9 minutes across nine builds, five of them with no code
change in between, walking `| tail -50` → `> /tmp/file` → `| grep` → `| sed -n '1100,1230p'` over
output that had already scrolled past. Every one of those is a `grep` of the `FullLog :` file now, and
the run before it is still on disk as `.bak`.

`wp-build` ships from `@webpieces/pr-gate`, so like every other `wp-*` bin it arrives with a RELEASE —
see `.claude/rules/published-vs-local-source.md`. If `pnpm wp-build <tracker> <number>` says *command not found* in this
repo, the pin in `pnpm-workspace.yaml` is simply older than the release that added it; run the resolved command it
wraps (`commands.pr-gate.buildCommand`) until the next publish + `pnpm install`. That is the ordinary
one-release lag, not a broken install.

**Do not assemble your own verify chain.** `wp-build` deliberately runs one command and adds no
format/lint/test leg of its own, because that composition is exactly what drifts: a sibling repo's
`ci:local` grew into `prettier --check .` + `wp-ci` + `nx affected -t test` with no `--base` — three
whole-world passes on every inner loop, none of them the command the gate runs. If something must run on
every build, it belongs *inside* `buildCommand`, where the gate runs it too.

Tighter loops, for while you are actually writing code:

```bash
pnpm exec vitest run <path/to/one.spec.ts>                    # ONE spec file — the inner loop, runs bare
pnpm wp-build <tracker> <number> -- nx run <project>:test     # one project's tests
pnpm wp-build <tracker> <number> -- nx run <project>:ci       # one project, full gate
pnpm wp-build <tracker> <number> -- nx run-many -t ci -p a b  # a couple of projects, named explicitly
pnpm wp-build <tracker> <number> -- vitest run <directory>    # a directory of specs
```

Everything but the single spec file goes through `wp-build -- <command>` (issue #1577): your nx or vitest
command runs verbatim, admitted by the machine-wide build daemon and logged to the same `build.log`. A
`nx affected` with no `--base` gets the gate's own fork point added, and the run says so. The bare forms are
refused by `unqueued-build-guard`, whose cure is the wrapped command — the bare `nx run <project>:ci` this
file used to recommend is how ~20 GB of builds the daemon never saw ended up on one machine.

`pnpm run build-all` (and `nx run-many` with no `-p`, `nx affected` with no `--base`, and a bare
`pnpm exec vitest run`) is what `whole-repo-build-guard` refuses, naming `pnpm wp-build <tracker> <number>` in its place.
That guard is **always on**, for every machine, with no switch anywhere: it used to be an experiment
behind `experimental.whole-repo-build-guard` in `~/.webpieces/config.json`, and a human ended that
experiment on issue #1494 (Dean, 2026-12-03). A machine whose file still carries the key gets a one-line
notice that it can be deleted, never a rejection. There is no `webpieces.config.json` entry for it
either. The `build-all` script
stays in `package.json` on purpose — a human running it once is fine; an agent running it in a loop is
the problem, and a PreToolUse hook only ever sees the agent.

### Does `affected` cover the workspace-global validators?

**Yes — verified, not assumed.** The architecture / dependency-graph / nx-wiring / versions-locked /
runtime-architecture validators all hang off `architecture:validate-complete`, and **every project's
`ci` target `dependsOn` it** (see `createCiTarget` in the nx plugin). So the moment *any* project is
affected, one `nx affected --target=ci` run schedules the whole `architecture:validate-*` set. A
tooling-only change on this branch scheduled 47 tasks across 7 projects, including all eleven
`architecture:*` validators. There is no class of check that only a whole-workspace run reaches.

The one thing that is genuinely repo-wide and does NOT ride on a project's `ci` is the
"regenerated design files are committed" check — and that runs in `pnpm wp-review-upsert-pr <tracker> <number>`, so the
gated flow covers it for you.

### What actually makes builds slow (it is not the target list)

Do not expect `affected` to be fast just because it is narrower — measured honestly:

- For a change in a **base** package (`core-util`, `core-context`), `affected` can select **nearly
  everything**: on one measured `core-util` change it selected the identical 20 projects / 104 tasks
  the whole-workspace build did. Nothing sits below it in the graph, so nothing prunes. The pruning
  win is real for **leaf** projects and roughly zero for base ones.
- The long builds people blamed on scope were **cold nx cache** and **CPU contention between agents
  running full sweeps at the same time** — measured at ~3.2x total test time under contention, with
  individual suites 3x slower than the same suite minutes later on an idle box. A narrower target
  list does not fix either.

Practical consequence: a full `pnpm exec vitest run packages apps` sweep is expensive under
contention. Run it **once**, before you post the PR — not after every edit. During the edit loop, run
the one spec file you are changing.

**Contention is now MEASURED, not guessed at, and one machine-wide build daemon acts on it** (issue
#1495). Every `wp-*` build — `wp-build`, both PR-gate stages, the dev and hotfix builds — is admitted by
`wp-buildd` against the machine's used memory: it admits freely below a refuse mark, makes builds wait once
used memory reaches it until memory cools to a resume mark, and at a kill mark stops the newest build, which
then re-runs by itself, first in line. Nothing refuses on memory; a waiting build is not a hung one, and it starts by itself in the same command — waiting on that
one call is the efficient option. `ci:local` and a hand-typed `nx affected` bypass the daemon: they never
wait, and the daemon never stops them, but it names them `NOT admitted` in its status and alert and counts
them toward admission (#1578). **`.webpieces/instruct-ai/webpieces.buildlog.md` has the ledger's location, its
row format, the grep recipes, the daemon's settings and status file, and the `--priority HIGH|EMERGENCY` escalation (HIGH open to agents; EMERGENCY asks "are you a human?", #1516)** — read it there, not here, for the reason in the corollary in
`.claude/rules/no-backwards-compat.md`: a path copied into this hand-written file is exactly what goes
stale on the next release.

**A green build is NOT the finish line.** None of those greens mean the work is ready for review.
When the feature is actually complete, proceed to `.claude/rules/finishing-a-feature.md` — do not stop
at a green build.
