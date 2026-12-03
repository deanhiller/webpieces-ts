# Where the build's output is — read the printed path, never a remembered one

`pnpm wp-build <tracker> <number>` and the PR gate's build stages send the build's **entire** stdout and stderr to a FILE.
Your terminal gets a heartbeat and a summary; it normally never gets the build output. The deliberate
exception is a human answering Y to the build prompt in `wp-human-post-pr`: that interactive command
follows the same durable `build.log` live until `wp-build` completes. So every later question about a
build ("what failed", "did the tests run", "what was that warning") is answered by reading a file — never
by running the build again.

## THE RULE

**Read the log at the absolute path the `FullLog :` line of THIS run printed.**

Every run prints that line FIRST, before it does any work:

```
FullLog : /abs/path/to/build.log
```

and — success or failure — ends with it again:

```
FullLog : /abs/path/to/build.log
(a second line, naming that log's `.bak` — the previous run is rotated aside on every build)
```

`pnpm wp-review-upsert-pr <tracker> <number>` and `pnpm wp-finish-upsert-pr <tracker> <number>` open the same way, with the path of the log
their own console goes to, and print the build's `FullLog :` line again when their build starts.

Running one of these commands in the background is fine. If you do, read the path from that first line
and grep that file — never your harness's own captured output, which you may not be allowed to read.

Copy that path. `grep -n error "<the FullLog path>"` always works. A path typed from memory does not:
it either greps a file from some other tree or greps nothing at all and reports "no matches", which
reads exactly like a clean build.

## WHY A REMEMBERED PATH IS WRONG MORE OFTEN THAN IT IS RIGHT

The logs land inside the checkout the command ran in, in its own gitignored state directory:

| where you are standing | where `wp-build` writes |
|---|---|
| the primary clone | `logs/build.log` in the primary clone's state directory |
| a linked worktree (the normal case for a subagent) | `logs/build.log` in that WORKTREE's own state directory — inside the worktree, so an agent confined to it can read it |

A path remembered from another tree, or from an older release, points at somebody else's build or at
nothing. Those two rows are an illustration of why you read the printed path — they are not a lookup
table to memorise, and the layout is webpieces' to change.

The PR gate's own build stages use a different name again — `build-gate-<stage>-<branch>-<sha>.log`,
beside it — precisely because two stages can build the same commit and neither may overwrite the other's
evidence. Nobody types those names either. Each run prints its own.

## WHAT THE CONSOLE GIVES YOU WHILE IT RUNS

A heartbeat every few seconds: `<log> size <n> lines`, with the word `still` appended when the count has
not moved since the last tick. `still` is the load-bearing word — a build that is linking, or waiting on
a cold nx cache, produces no output for minutes, and without it you cannot tell a stalled BUILD from a
stalled reporter. Neither one is a reason to start a second build.

## ON A RED BUILD

The failure summary already echoes the last lines of the log, so the immediate cause usually needs no
second command. For anything more, `grep` the FILE.

**Never re-run the build to see a different slice of its output.** That is the whole reason the file
exists: one measured session spent 23.9 minutes across nine builds, five of them with no code change in
between, walking `| tail -50` → `> /tmp/file` → `| grep` → `| sed -n '1100,1230p'` over output that had
already scrolled past. Every one of those is a `grep` of the `FullLog :` file now — and the run before it
is still on disk as `.bak`.

If you read that file and find no failure in it, something upstream is wrong (a runner that died without
printing, a truncated redirect). Report that contradiction to the human and stop. Do not guess, and do
not rebuild.

## WHAT TO RUN, AND WHAT NOT TO

One command: **`pnpm wp-build <tracker> <number>`**. It runs `commands.pr-gate.buildCommand` from `webpieces.config.json`
verbatim, through the same resolver the PR gate's build stage uses, and prints the command it resolved
before running it — so a green result locally is evidence about the gate.

Do not hand-compose a verify chain of your own, and do not add a leg to `wp-build`. Anything that must
run on every build belongs *inside* `buildCommand`, where the gate runs it too. For the inner loop, run
the one spec file you are changing.

---

# The MACHINE-WIDE ledger: `~/.webpieces/builds.log`

The file above is *this build's output*. This one is a different question: **what is this whole computer
building right now, and what has it been building?** Several agents run here at once, across several
clones and worktrees of several repos, and every one of them can fire the same `buildCommand`.

Every build — `wp-build`, both PR-gate stages, the dev build and the hotfix build — appends its rows to
one append-only file:

```
QUEUED        id=<uuid>  t=<iso>  ms=<epoch>  by=…  repo=…  tree=…  branch=…  position=<n>  length=<n>  pid=…  detail=<file>  ahead=<ids>
START         id=<uuid>  t=<iso>  ms=<epoch>  by=<build|review|finish|…>  repo=…  tree=…  cwd=…  branch=…  pid=…  wp=<version>  waited=<ms>
DONE-SUCCESS  id=<uuid>  …  took=<ms>  pid=…  total=<ms>  peakMb=<n>
DONE-FAIL     id=<uuid>  …  took=<ms>  exit=<n>  signal=<name>  reason=<why>  pid=…  total=<ms>  peakMb=<n>
MEM           t=<iso>  ms=<epoch>  event=<START|DONE|TICK>  id=<uuid|->  running=<n>  queued=<n>  max=<n>  totalMb=…  availMb=…  swapUsedMb=…  swapTotalMb=…  pressure=<NORMAL|WARN|CRITICAL|UNKNOWN>  pid=…  ids=<running ids>
HOLD          t=<iso>  ms=<epoch>  id=<uuid>  running=<n>  queued=<n>  max=<n>  totalMb=…  availMb=…  swapUsedMb=…  swapTotalMb=…  pressure=…  pid=…  reason=<why>  ids=<running ids>
```

Tab-separated, one line each, deliberately short. `id` is what pairs the rows of one build; `pid` is what
says whether an unpaired START is a build still running or one that died without writing its DONE row.
`QUEUED`, `MEM`, `waited=`, `total=` and `peakMb=` appear only while the build queue below is ON, and
`HOLD` only while its memory guard is ON too; `took=` is always the BUILD's time alone, never the wait. A
`MEM` row whose probe gave no answer carries `probe=unavailable` instead of the memory fields.

`peakMb=` is the build's OWN peak memory: the resident memory of the build process and every process under
it (nx, its workers, vitest/tsc/eslint), sampled every ~10 seconds while it ran, of which only the maximum
is kept. The samples themselves are never written anywhere. It is missing when no sample was taken — a
build shorter than ten seconds, or a machine whose `ps` gave no answer. RSS counts shared pages once per
process, so it reads high; that is fine for what it is used for, below.

**`exit=` is the build process's raw exit code, and it does NOT tell you whether the build was
interrupted.** Read `reason=` for that. `nx` exits **130** — the shell's "terminated by SIGINT" number —
on an ordinary red build whenever a failed task leaves a dependent task unrun, and `pnpm` and `sh` pass
that 130 through unchanged. So `exit=130` alone means nothing was necessarily killed:

| `reason=` | meaning |
|---|---|
| `tasks-failed` | a check FAILED: non-zero exit, no signal, and the build log has nx's `Failed tasks:` block. Not an interrupt, whatever `exit=` says. |
| `signal` | the build process was ENDED by a signal, named in `signal=` (`SIGINT` is a Ctrl-C, `SIGTERM` a kill). The only reason that means interrupted. |
| `not-started` | the build command never ran — it could not be spawned, or the gate failed before launching it. |
| `exit-code` | non-zero exit with no signal and no `Failed tasks:` block; only the code is known. Read the build's own log. |

`signal=` appears only when a signal ended the process; `reason=` appears on every `DONE-FAIL`.

## Grep recipes

```bash
grep START      ~/.webpieces/builds.log     # every build this machine has started
grep DONE-FAIL  ~/.webpieces/builds.log     # every RED build, with its exit code and reason=
grep 'reason=signal' ~/.webpieces/builds.log # only the builds that were actually killed or interrupted
grep <uuid>     ~/.webpieces/builds.log     # one build's whole life: QUEUED, START and DONE together
grep 'by=build' ~/.webpieces/builds.log     # ad-hoc wp-build runs, vs by=review / by=finish
grep QUEUED     ~/.webpieces/builds.log     # every build that joined the queue, with its position
grep '^MEM'     ~/.webpieces/builds.log     # machine memory at every queued START/DONE, and once a minute while full
grep '^MEM' ~/.webpieces/builds.log | grep -w 'running=4'   # memory and swap whenever exactly 4 builds ran
grep '^HOLD'    ~/.webpieces/builds.log     # every free slot the memory guard left untaken, and why
grep -o 'peakMb=[0-9]*' ~/.webpieces/builds.log   # every queued build's own peak memory
cat ~/.webpieces/build-memory.json          # the per-repo+stage memory profiles admission uses (below)
```

`pnpm wp-build-queue` prints the MEM rows already grouped by `running=` — median and worst available
memory and swap in use at each concurrency — which is the table to pick `maxConcurrentBuilds` from.

A `START` with no matching `DONE-` is a build that is **still running, or that died**. Rotation is 1 MB
across five generations (`builds.log.1` … `.5`), so an older window is `grep … ~/.webpieces/builds.log.*`.

---

# The MACHINE-WIDE build queue: `~/.webpieces/build-queue.json`

**OFF unless this machine opts in.** The queue exists only while `experimental.maxConcurrentBuilds` is set
in the optional, untracked `~/.webpieces/config.json`:

```json
{ "experimental": { "maxConcurrentBuilds": 3 } }
```

With the key ABSENT nothing changes: no queue file, no waiting, and `pnpm wp-build <tracker> <number>` keeps the refusal
described at the end of this file.

With the key PRESENT, **every build waits its turn and nothing refuses.** `wp-build`, `wp-review-upsert-pr`,
`wp-finish-upsert-pr`, `wp-build-push-dev` and `wp-upsert-hotfix-pr` all join one first-in-first-out queue
of `maxConcurrentBuilds` slots:

- **A free slot is taken at once.** A quiet machine costs a build nothing.
- **A full machine queues.** The command prints `queued at position N of M`, then every ~30 seconds a
  status line — its position, the builds ahead of it (repo, worktree, branch, stage, and for a running
  build its queue wait and its build time as two separate figures) and an estimated wait — and finally `slot acquired after Xm Ys`. That same line is at the top of
  the build's `build.log`, so the wait is never read as build time.
- **A production hotfix (`wp-upsert-hotfix-pr`) goes to the head of the queue**, ahead of every other
  waiting build, first-in-first-out among hotfixes. It takes the next free slot; running builds are never
  interrupted.
- **A killed build never wedges the queue.** Every entry carries its process id, and the next build to
  touch the queue drops every entry whose process is gone — including a pid the OS has since given to a
  process started AFTER the build's row, which cannot be that build.
- **A build's processes are named `wp-<repo>` in Activity Monitor** (the main repo's directory name, so
  every worktree of one repo shares it), through a hard link of node under `~/.webpieces/bin/<repo>/`.
  When that link cannot be made the build runs as plain `node` and says so in one line.

The estimate is the median `took=` of the recent DONE rows for the same repo and stage, times the queue
position divided by `maxConcurrentBuilds` — "unknown" until such a row exists.

**A waiting build is not a hung build.** It starts by itself when a slot frees: keep waiting on the same
command. Re-running it, or starting another build, only adds one more build to the same queue. To see
where you are without asking every few seconds, read the status file or run the read-only command:

```bash
cat ~/.webpieces/build-queue.status.md      # rewritten on every change: running builds, then the queue with ETAs
pnpm wp-build-queue                         # prints the same view; read-only, allowed in every branch state
pnpm wp-build-queue --release <id>          # a build that died without its DONE row: write it (DONE-FAIL exit=137)
ls ~/.webpieces/logs/builds/                # one detail file per queued build: <startedAt>-<id>.log
```

`--release` writes nothing for a build that is still running, for an id that has no START row, or for one
that already has its DONE row — each says which.

The QUEUED row names that build's detail file (`detail=`): its position over time, who was ahead of it,
and a pointer to its `build.log`. The newest 200 are kept.

**Memory is logged while the queue is ON** (#1477): a `MEM` row at every queued build's START and DONE,
and at most one a minute machine-wide while every slot is busy or a build waits (whichever queued build
finds the last sample a minute old takes it; the others do not). Nothing else about the queue changes.

**The limits are read LIVE.** Every waiting build re-reads `maxConcurrentBuilds` and
`buildQueueMemoryGuard` from `~/.webpieces/config.json` on every poll (cheaply: only when the file's
modification time or size changed), under the queue's lock, so every build decides with the same values.
Raising or lowering the limit, or turning the guard on or off, applies to builds that are already waiting,
on their next poll — no build has to finish first. A waiting build that sees a change prints
`Build queue: ~/.webpieces/config.json changed while this build waited — …` and writes it to its detail
file. `maxConcurrentBuilds` is always a hard ceiling; memory only ever decides whether a free slot is used.

**The memory guard is a SECOND opt-in, OFF unless written** — a minimum available MB:

```json
{ "experimental": { "maxConcurrentBuilds": 5, "buildQueueMemoryGuard": 2048 } }
```

With it, a build that could take a free slot first reads memory and, while the machine is under memory
pressure (WARN or CRITICAL), while swap in use has risen 256 MB or more since the last `MEM` row, or while
the PROJECTED available memory would not stay above that many MB, **leaves the slot untaken and keeps its
place** — its status line reads `slot free but holding: <reason>`, and a `HOLD` row records it. The
projection is

```
projected = available now
          − Σ over running builds of max(0, expectedPeak − its current memory)
          − this build's expectedPeak
```

so a build admitted seconds ago counts at its full expected size before it has grown, and several builds
can no longer each see the same free memory and all start. A build's `expectedPeak` comes from
`~/.webpieces/build-memory.json`: per repo and stage, the last 20 `peakMb=` values, and the MAXIMUM of
them — deliberately the max, as a buffer, and a window, so one unusually large branch stops counting once
20 newer builds have run. A repo and stage with no history yet is expected to be as large as the LARGEST
known profile; with no profile at all the expectation is 0. `pnpm wp-build-queue` and the status file show
each running build's current and expected memory, each waiting build's expected memory, and the profile
table. A hotfix keeps its place at the head
and obeys the same hold. **With no build running, a build always starts**, whatever the memory, so a box
that is simply short of RAM still makes progress.

`pnpm wp-build <tracker> <number> --force` skips the queue — and only the queue; the command it runs is byte-for-byte the
same. It still shows in the ledger, so it still counts against the slots for everybody else.

**Builds outside webpieces bypass the queue.** A repo's own `ci:local` script, or a plain
`nx affected` / `nx run-many` typed by hand, never goes through a `wp-*` command, so it neither waits for
a slot nor holds one. Only the `wp-*` build commands are counted and queued.

## The refusal you may meet (queue OFF)

With no `maxConcurrentBuilds` key, when this machine is already running its limit of builds (3 by
default), **`pnpm wp-build <tracker> <number>` refuses** and lists them, with age, tree and branch. That is not a bug and it is
not a reason to retry — a fourth concurrent build makes all four slower (contention was measured at ~3.2x
total test time).

Do what the refusal's first cure says: **run the gate you were going to run anyway.**
`pnpm wp-start-upsert-pr` → `pnpm wp-review-upsert-pr <tracker> <number>` runs the *same* `commands.pr-gate.buildCommand`,
so its green is the same evidence — and it posts the PR at the end. The gate stages are never refused.

Setting the key (above) replaces the refusal with the queue. `pnpm wp-build <tracker> <number> --force` skips the concurrency
check — and *only* that check; the command it then runs is byte-for-byte the same. It is the LAST option
for a reason: reach for it when you genuinely cannot use a gate, not to get past a wait.
