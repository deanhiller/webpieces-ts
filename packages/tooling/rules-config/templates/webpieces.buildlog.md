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

When a linked worktree's PR is posted (`wp-finish-upsert-pr`, `wp-human-post-pr`), and again just before
the worktree is removed, its logs are MOVED into the primary clone's archive for that worktree — the
command prints where. A path printed before then no longer exists in the tree.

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
run on every build belongs *inside* `buildCommand`, where the gate runs it too.

### A smaller build: `pnpm wp-build <tracker> <number> -- <nx or vitest command>`

Anything narrower than the gate's build — one project, a few, a directory of specs — goes through the SAME
command, with your own nx or vitest command after `--`:

```bash
pnpm wp-build <tracker> <number> -- nx run <project>:ci          # one project
pnpm wp-build <tracker> <number> -- nx run-many -t test -p a b   # a couple of projects
pnpm wp-build <tracker> <number> -- nx affected -t test          # webpieces adds the fork-point --base
pnpm wp-build <tracker> <number> -- vitest run <directory>       # a directory of specs
```

- **Your command runs VERBATIM** — webpieces does not rewrite nx's or vitest's flags — through the same
  build daemon, with the same `wp-<tracker>-<number>` process name and ledger rows, into the same `build.log`
  (the previous run kept as `build.log.bak`) with the same `FullLog :` line. Only `nx` and `vitest` are
  accepted after `--`.
- **One addition, announced:** a `nx affected` with no `--base` gets the `--base` that
  `commands.pr-gate.buildCommand` uses (its `$(git …)` expanded — your branch's fork point) plus
  `--head=HEAD`, so "affected" means what the PR gate means. The run prints the final command and the line
  `webpieces added --base=<sha> --head=HEAD …` — do NOT add a `--base` yourself. When the configured build has
  no `--base` either, the run refuses and invents none.
- A scoped run is never the PR gate's verification: `wp-review-upsert-pr` still builds.

**ONE spec file is the only build that runs bare:** `pnpm exec vitest run <path/to/one.spec.ts>` — the
inner loop, small enough not to need the daemon. A bare `nx run <project>:ci`, `nx test <project>`,
`nx run-many … -p …`, `nx affected … --base=…` or `vitest run <directory>` is refused by `unqueued-build-guard`, whose
cure is exactly the wrapped command above.

---

# The MACHINE-WIDE ledger: `~/.webpieces/builds.log`

The file above is *this build's output*. This one is a different question: **what is this whole computer
building right now, and what has it been building?** Several agents run here at once, across several
clones and worktrees of several repos, and every one of them can fire the same `buildCommand`.

Every build — `wp-build`, both PR-gate stages, the dev build and the hotfix build — appends its rows to
one append-only file:

```
QUEUED        id=<uuid>  t=<iso>  ms=<epoch>  by=…  kind=…  weight=<n>  priority=<NORMAL|HIGH|HOTFIX|EMERGENCY>  [attested=human|agent]  repo=…  tree=…  branch=…  ticket=<tracker-number|none>  position=<n>  length=<n>  pid=…
START         id=<uuid>  t=<iso>  ms=<epoch>  by=<build|review|finish|…>  kind=…  weight=<n>  priority=<NORMAL|HIGH|HOTFIX|EMERGENCY>  [attested=human|agent]  repo=…  tree=…  cwd=…  branch=…  ticket=<tracker-number|none>  pid=…  wp=<version>  waited=<ms>
DONE-SUCCESS  id=<uuid>  …  took=<ms>  pid=…  total=<ms>  peakMb=<n>
DONE-FAIL     id=<uuid>  …  took=<ms>  exit=<n>  rawExit=<n>  signal=<name>  reason=<why>  pid=…  total=<ms>  peakMb=<n>
MEM           t=<iso>  ms=<epoch>  running=<n>  queued=<n>  max=<n>  band=<OPEN|COOLING|REFUSING|KILLING|UNKNOWN>  refuseMb=<n>  resumeMb=<n>  killMb=<n>  totalMb=…  usedMb=…  availMb=…  swapUsedMb=…  swapOutMbps=<n|unknown>  swapInMbps=<n|unknown>  compressorMb=<n|unknown>  pressure=<NORMAL|WARN|CRITICAL|UNKNOWN>  pid=…  builds=<id8:mb,…>
```

Tab-separated, one line each, deliberately short. `id` is what pairs the rows of one build; `pid` is what
says whether an unpaired START is a build still running or one that died without writing its DONE row.
`QUEUED` is written only when the build daemon (below) made the build wait; `kind=`, `weight=` and `priority=`
appear on the QUEUED and START rows of everything that went through the daemon (`priority=` is the level the
work joined with; an `EMERGENCY` row adds `attested=human` — a person typed `human` at the prompt — and a `HOTFIX`
row adds who asked for it: `attested=agent` when an AI harness ran the command, `attested=human` otherwise); `waited=`, `total=` and
`peakMb=` appear on every build that went through the daemon; `took=` is always the BUILD's time alone,
never the wait. `MEM` is written by the daemon alone, ONE row per 10-second tick while any build runs or
waits. A `MEM` row whose probe gave no answer carries `probe=unavailable` instead of the memory fields.

`swapOutMbps=` / `swapInMbps=` are how fast the machine is writing pages to swap and reading them back, in
MB per second since the previous tick — macOS `vm_stat`'s `Swapouts:` / `Swapins:` page counters, Linux
`/proc/vmstat`'s `pswpout` / `pswpin`. `compressorMb=` is the memory the macOS compressor occupies ("Pages
occupied by compressor"). A value that cannot be measured is `unknown`, never `0`: the first tick after the
daemon starts has no previous reading, a counter that went backwards (a wrap or a reboot) has no honest
delta, and Linux has no compressor figure. They are MEASURED ONLY: the band, the marks and admission are
still decided by used memory alone. A sustained swap-out rate while `usedMb=` sits below the refuse mark is
the machine thrashing in a way the used-memory marks cannot see.

`peakMb=` is the build's OWN peak memory: the memory of the build process and every process under it (nx, its
workers, vitest/tsc/eslint), as the daemon's one sampler saw it every ~10 seconds; only the maximum is kept.
On macOS each process counts its phys_footprint — what Activity Monitor shows, COMPRESSED memory included
(one `top -l 1 -stats pid,mem` per tick); on Linux, and for any process `top` did not report, its RSS. It is
missing when no sample was taken — a build shorter than ten seconds, or a machine whose `ps` gave no answer.
Shared pages count once per process, so it reads high.

**`exit=` is the build's exit code; `reason=` is what says whether it was interrupted.** A `released` or
`client-gone` row has NO `exit=` at all: nobody saw how that process ended. A `reason=tasks-failed` row
always says `exit=1`. `nx` exits **130** — the shell's "terminated by SIGINT" number — on an ordinary red
build whenever a failed task leaves a dependent task unrun, and `pnpm` and `sh` pass it through, so webpieces
records that failed check as `exit=1` and keeps nx's own code only as `rawExit=130`. **`rawExit=` is a
diagnostic, NOT a signal and NOT an interruption**; it appears only on a `tasks-failed` row whose child did
not return 1. A `DONE-FAIL exit=130 reason=tasks-failed` row was written by a release older than #1541 and
is the same failed check:

| `reason=` | meaning |
|---|---|
| `tasks-failed` | a check FAILED: non-zero exit, no signal, and the build log has nx's `Failed tasks:` block. `exit=1`; nx's own code, when it was not 1, is in `rawExit=`. Never an interrupt. |
| `signal` | the build process was ENDED by a signal, named in `signal=` (`SIGINT` is a Ctrl-C, `SIGTERM` a kill). The only reason that means interrupted. |
| `preempted` | the build daemon stopped it because used memory reached the kill mark. It is re-run automatically, first in line, under a NEW id — that later START/DONE pair is its real result. |
| `not-started` | the build command never ran — it could not be spawned, the daemon could not be reached, or the gate failed before launching it. |
| `exit-code` | non-zero exit with no signal and no `Failed tasks:` block; only the code is known. Read the build's own log. |
| `released` | not written by the build: `pnpm wp-build-queue --release <id>` closed a build that died without its DONE row. No `exit=`: nobody saw how it ended. |
| `client-gone` | not written by the build: the build daemon saw the build's `wp-*` process disconnect mid-build with no DONE row (a killed process group) and wrote it — no `exit=` (nobody saw how it ended), `took=` runs from admission, `peakMb=` is the daemon's own sample. |
| `rejected-while-waiting` | a NORMAL deploy that had already QUEUED was rejected by the build daemon because used memory was at or above the deploy admit mark on a later tick — `deployAdmitMarkGb` was lowered, or memory rose, while it waited. It did NOT run; the next deploy carries its changes. |

`signal=` appears only when a signal ended the process; `rawExit=` only on a `tasks-failed` row whose child
did not return 1; `reason=` appears on every `DONE-FAIL`.

## Grep recipes

```bash
grep START      ~/.webpieces/builds.log     # every build this machine has started
grep DONE-FAIL  ~/.webpieces/builds.log     # every RED build, with its exit code and reason=
grep 'reason=signal' ~/.webpieces/builds.log # only the builds that were actually killed or interrupted
grep 'reason=preempted' ~/.webpieces/builds.log # builds the daemon stopped for memory (each re-ran)
grep 'reason=client-gone' ~/.webpieces/builds.log # builds whose wp-* process was killed mid-build
grep <uuid>     ~/.webpieces/builds.log     # one build's whole life: QUEUED, START and DONE together
grep 'by=build' ~/.webpieces/builds.log     # ad-hoc wp-build runs, vs by=review / by=finish
grep QUEUED     ~/.webpieces/builds.log     # every build the daemon made wait, with its position
grep '^MEM'     ~/.webpieces/builds.log     # used memory, the band and every build's memory, every 10 s while busy
grep '^MEM' ~/.webpieces/builds.log | grep -w 'running=4'   # memory whenever exactly 4 builds ran
grep '^MEM' ~/.webpieces/builds.log | grep -E 'swapOutMbps=([0-9]{2,}|[5-9])(\.|\s)'   # swap storms: ticks writing 5+ MB/s to swap
grep '^MEM' ~/.webpieces/builds.log | grep -o '^MEM.t=[^[:space:]]*\|swapOutMbps=[^[:space:]]*\|swapInMbps=[^[:space:]]*\|compressorMb=[^[:space:]]*' | paste - - - -   # swap rate and compressor over time
grep -o 'peakMb=[0-9]*' ~/.webpieces/builds.log   # every build's own peak memory
```

A `START` with no matching `DONE-` is a build that is **still running** — or one that died before the
build daemon existed, or while it was down (`pnpm wp-build-queue --release <id>` closes those). A build
whose process is killed while the daemon runs gets its `reason=client-gone` row from the daemon. Rotation is 1 MB
across five generations (`builds.log.1` … `.5`), so an older window is `grep … ~/.webpieces/builds.log.*`.

---

# The MACHINE-WIDE build daemon: `wp-buildd`

**Every `wp-*` build goes through one machine-wide daemon** — `wp-build`, `wp-review-upsert-pr`,
`wp-finish-upsert-pr`, `wp-build-push-dev` and `wp-upsert-hotfix-pr`. Nothing to opt into and nothing to
run by hand: the first build that finds no daemon starts one, and it exits by itself after half an hour
with nothing running or waiting. The daemon DECIDES and never RUNS: every build stays a child of the
command that asked for it, so restarting or upgrading the daemon never kills a build.

It admits builds by the machine's USED memory (total − free − inactive − purgeable; swap is not counted),
read once every 10 seconds, against three marks:

| mark (64 GB machine) | band | what the daemon does |
|---|---|---|
| below the REFUSE mark (56 GB), from cold | `OPEN` | admits waiting builds, no pacing, up to `maxConcurrentBuilds` (20) at once |
| used memory reaches the REFUSE mark (56 GB) | `REFUSING` | stops admitting: new builds WAIT (they are not turned away) |
| after a refusal, until it cools to the RESUME mark (45 GB) | `COOLING` | still not admitting; admission opens again once used memory is at or below 45 GB, so it does not flap around one line |
| used memory reaches the KILL mark (62 GB) | `KILLING` | PRE-EMPTS the most recently started BUILD (never a deploy or terraform run) — at most one every 20 seconds, never the last one running, never one already pre-empted 3 times, and never when stopping it would not bring used memory under the kill mark (the memory is then held by something else) — and raises the desktop alert below |

A machine at 50 GB that never reached 56 GB admits freely; one that reached 56 GB waits until 45 GB.

- **A pre-empted build is stopped, and re-runs by itself** — first in line, once used memory plus the size
  it was observed at stays under the refuse mark. Its stopped attempt is a `DONE-FAIL reason=preempted` row,
  and nx's cache makes the re-run cheap.
- **Builds are never refused** — they only wait, for memory and slots.
- **A deploy is admitted only while used memory is BELOW the deploy admit mark** (`deployAdmitMarkGb`, default
  the resume mark, 45 GB on a 64 GB box). At or above it a NORMAL deploy is REJECTED at once, naming used
  memory and the mark — retry later; the next deploy carries the same changes too. Below it the deploy queues
  like anything else (2 slots, never pre-empted). A NORMAL deploy already WAITING is held to the same mark on
  every tick (~10 s): lower `deployAdmitMarkGb` (`1` stops every NORMAL deploy) and the waiting ones are
  rejected too, with the same text, their DONE-FAIL rows saying `reason=rejected-while-waiting`. Running work
  and HIGH, HOTFIX or EMERGENCY deploys are never touched. Terraform work is never rejected: it always queues.
- **The waiting line** is: `HOTFIX` and `EMERGENCY` work (admitted at once), then `HIGH` work, then pre-empted builds, then hotfixes (`wp-upsert-hotfix-pr`), then by
  `kindPriority` (default builds, then terraform, then deploys), then `priorityRepos` within a kind, then
  everyone else — first-come first-served within each. Order never pre-empts anything and never bypasses the
  memory marks — only `HOTFIX` and `EMERGENCY` do (below).
- **`--priority NORMAL|HIGH|HOTFIX|EMERGENCY`** is the same four words for a build and a deploy —
  `pnpm wp-build <tracker> <number> --priority HIGH`, the gate commands, the public `QueuedWorkRequest`, or
  `pnpm wp-build-queue --priority <id> <LEVEL>` for work already waiting. `HIGH` goes to the front of the line
  and a HIGH deploy is never rejected for memory; it still waits for memory and slots and never pre-empts.
  `EMERGENCY` is admitted at once, whatever the band or the slot count, is never rejected or pre-empted, and
  raises a desktop alert naming who escalated it and what it bypassed; past the kill mark the daemon pre-empts
  the newest OTHER build (never a deploy, never another EMERGENCY). **`HIGH` is open to anyone, an AI agent
  included.** **`EMERGENCY` is a human's word, and it is ASKED for:** the command prints `EMERGENCY bypasses every
  memory guard and may stop other builds. Are you a human? Type 'human' to continue:` and runs only on the exact
  answer `human`. With no terminal on stdin (a piped or agent-run command) or any other answer it is refused and
  nothing runs; the refusal names the command for the human to run in their own terminal, or `--priority HIGH`.
  The public `QueuedWorkRequest` never prompts — a consumer's CLI that offers EMERGENCY asks its own human first.
- **`HOTFIX` is for hotfixes, and an AI agent may ask for it with no prompt** — but only from a branch carrying
  the exact `/hotfix/` segment (the `wp-upsert-hotfix-pr` convention). From any other branch `wp-build`, the gate
  commands and the public `QueuedWorkRequest` refuse it before anything runs, naming `--priority HIGH` instead,
  and `pnpm wp-build-queue --priority <id> HOTFIX` is refused for an entry on any other branch. A HOTFIX is
  admitted at once, whatever the memory band; when its slots are not free the daemon pre-empts running builds,
  the newest first, until they are — each stopped build is requeued at the FRONT and re-runs by itself (its
  attempt a `DONE-FAIL reason=preempted` row). A HOTFIX is never rejected or pre-empted itself, and its
  admission raises a desktop alert naming who asked for it (agent or human) and every build it stopped.
- **With nothing running, one build is admitted anywhere below the kill mark**, so a machine that is just
  busy with other programs still makes progress.
- **A desktop alert** (macOS, stays until dismissed, at most once per 30 minutes, only at the KILL mark)
  states the three marks in plain words — "You hit 56 GB of memory, so new builds are waiting. We start
  admitting again once memory cools down to 45 GB. If memory reaches 62 GB we will stop builds to avoid
  swapping." — then which build it is stopping (or why it cannot stop one), used/total memory, how many
  builds wait, the biggest memory users, and every build the daemon did not admit — "Open Activity Monitor"
  is one click away.
- **The biggest memory users are process TREES**, one line each with that tree's OWN age: an admitted build
  by its ticket, anything else by the command at its root (the highest ancestor below a shell — the command
  somebody typed), an app by its name. A Claude session and its MCP servers are one tree; the agent builds it
  ran are trees of their own.
- **A build's processes are named `wp-<repo>` in Activity Monitor** (the main repo's directory name, so
  every worktree of one repo shares it), through an independent copy/COW clone of Node under
  `~/.webpieces/process-names-v2/<runtime>/<name>/<generation>/bin`. Runtime content keys immutable paths;
  cleanup requires four-day inactivity plus liveness checks, preserving live absolute `process.execPath`
  children. Legacy `bin` pruners cannot reach this namespace.
  When that link cannot be made the build runs as plain `node` and says so in one line.
- **If no daemon can be started or reached, the build FAILS** and says so — it never runs unqueued.

**A waiting build is not a hung build.** It starts by itself the moment it is admitted, in the same
command; re-running it, or starting another build, only joins the line again. Waiting on that one call is
the efficient option — checking every few seconds only spends tokens. To see where things stand:

```bash
cat ~/.webpieces/build-queue.status.md      # rewritten on every change by the daemon
pnpm wp-build-queue                         # the same view, from the daemon; never starts one
pnpm wp-build-queue --release <id>          # a LEDGER build that died without its DONE row: write it (DONE-FAIL reason=released)
pnpm wp-build-queue --priority <id> HIGH    # re-level one WAITING entry: NORMAL | HIGH | HOTFIX (/hotfix/ branches) | EMERGENCY (asks "are you a human?")
cat ~/.webpieces/logs/buildd.log            # the daemon's own log: every admit, pre-empt, takeover and alert
```

The view shows every running build with its wait and build time as two figures and its live memory, the
waiting line in order with `[HOTFIX]` / `[PRIORITY]` / `[HIGH]` / `[EMERGENCY]` (`[HOTFIX]` marks a hotfix build and HOTFIX-level work alike), the three marks, the band in plain words ("used 57.1 GB
≥ 56 GB refuse mark — not admitting until it cools to 45 GB", "cooling: 50.2 GB, admitting again at 45 GB")
and current used memory, pre-emption counts,
and the real reason the next build is not admitted. `--release` writes nothing for a build that is still
running, for an id with no START row, or for one that already has its DONE row — each says which. The
daemon itself needs no release: a dead client's connection closes, that frees its slot, and the daemon
writes the build's `DONE-FAIL reason=client-gone` row when the client did not write one.

**Settings** — all optional, top-level in `~/.webpieces/config.json`, read live on every decision:

```json
{ "maxConcurrentBuilds": 20, "buildMemoryRefuseMarkGb": 56, "buildMemoryResumeMarkGb": 45, "buildMemoryKillMarkGb": 62,
  "deployAdmitMarkGb": 45, "priorityRepos": ["monorepo-nx1"], "kindPriority": ["build", "terraform", "deploy"] }
```

`maxConcurrentBuilds` defaults to 20 slots; a deploy occupies 2. Deploy and terraform work is never
pre-empted. `kindPriority` orders the waiting line by kind (default: builds, terraform, then deploys); the
status view shows each entry's `priority=`. The marks default to 56/64 (refuse), 45/64 (resume) and
62/64 (kill) of this machine's RAM, and must be in order resume < refuse < kill < RAM — a file out of order is
rejected naming the three values. `deployAdmitMarkGb` defaults to the resume mark and must be at or below the
refuse mark.
`priorityRepos` lists repo directory names or absolute paths, matched against the MAIN repo root, so every
worktree of a priority repo is priority too. Older @webpieces releases sharing this file ignore keys they do
not know, with a notice.

**Upgrades are automatic.** A build from a NEWER @webpieces starts its own daemon, which takes the older
one over; the old one exits, and running builds are not affected. A build from an OLDER release is still
served, and prints once that a newer release is available — the build continues either way.

`pnpm wp-build <tracker> <number> --priority EMERGENCY` is the last resort: the command it runs is byte-for-byte
the same, it starts at once, and it stays visible in the line, the ledger and the memory accounting. It is a
human's decision, typed at the "are you a human?" prompt — never a way for an agent past a wait. An agent that
needs its build sooner uses `--priority HIGH` (or, for a hotfix on a `/hotfix/` branch, `--priority HOTFIX`).

**Builds the daemon did not admit.** A repo's own `ci:local` script, or a plain `nx run <project>:ci` /
`nx affected` / `vitest run` typed outside `wp-build`, never asked the daemon. The daemon still SEES it: a
process tree rooted at an nx build target, vitest, eslint, tsc, jest or an nx run-executor that is not under an
admitted build is listed in the status file and the alert as `NOT admitted: <root command> <GB> <age>`. Its
memory is already in the used memory every build is admitted against, and while it is younger than 2 hours it
also takes a slot, so the daemon never reads "2 running" while ten unqueued builds share the machine. **The
daemon NEVER stops a build it did not admit** — it pre-empts only its own. The cure is to run it through
`pnpm wp-build <tracker> <number> -- <command>` (above), which is also what `unqueued-build-guard` hands an
agent that tries the bare form.
