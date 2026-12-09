# L2 — branch state

**Goal: may I work here, and is what I read current?**

**Config key: `branch-state-guard`.** ONE key for the whole policy. It used to be FOUR —
`feature-branch-guard`, `read-stale-guard`, `stale-main-bash-guard`, `merged-branch-bash-guard` —
and three of them carried nothing but `mode` plus the two escape hatches. Four keys made HALF a
policy representable: `read-stale-guard: OFF` beside `merged-branch-bash-guard: ON` is "read the
file, yes; `cat` the same file, no" — the same information, opposite verdicts, chosen by nobody.
One key makes that unconstructible. The four class NAMES are unchanged and still appear as `rule=`
on every decision-log line, so `grep rule=stale-main-bash-guard` keeps working; only the switch
merged. The four old keys are rejected by name with this destination — see `retired-config-keys.ts`.

**Code:** `agent-workflow-rules/src/core/rules/{feature-branch,read-stale,stale-main-bash,merged-branch-bash}-guard.ts` ·
the rows in `agent-workflow-rules/src/core/l2-rows.ts` · the shared cache in
`rules-config/src/main-sync-status.ts` + `main-sync-file.ts` · the refresher in
`agent-workflow-rules/src/core/sync-main.ts`.

## The four classes, and why there are four

| | Write/Edit | Read | Bash |
|---|---|---|---|
| **state A** — stale `main` | `feature-branch-guard` | `read-stale-guard` | `stale-main-bash-guard` |
| **state B** — merged branch | `feature-branch-guard` | `read-stale-guard` | `merged-branch-bash-guard` |

The split is TOOL WIRING, not policy. A Read names exactly one file; a Bash command is opaque; a
Write is neither.

**The two Bash guards used to differ in polarity, and no longer do.** merged-branch was
default-DENY + allowlist; stale-main was default-ALLOW + blocklist of content readers, so
`pnpm build` was denied by one and allowed by the other for the same reason — "you should not be
working in this tree". A blocklist of readers structurally cannot catch an installer, a formatter
or a codegen step, so both states now use default-DENY plus one shared `RecoveryAllowlist` (the
row 4 skip list). Two skip lists drift, and the half that drifts is the half that wedges a session
on its own cure.

**What is gated is WHEN that polarity applies, not the polarity.** stale-main asks the cache
whether cached `commitsBehind` exceeds `branch-state-guard.maxCommitsBehind` (rows 6/7) and
default-denies only then; a current or tolerated `main` — which is
exactly where `pnpm wp-sync-main` leaves you — is not this guard's business at all.

They remain separate CLASSES because the states they detect are different — one reads the branch
name, the other the cached merged flag — and because each carries its own message.

## The cache

the main-sync status file in the primary clone's state directory, written by a **detached single-flight
refresher**. It is fire-and-forget: it populates the cache for the NEXT call, never the current
one — so the first tool call of every session sees no cache and takes row 11. That is intended,
and it is why the on-main write block (row 5) must not depend on the cache.
That refresh also computes `commitsBehind`; guards never count on the hot path, and missing counts fail open.

The file holds a **map of branch → status**, so every worktree's guards stay armed. Before that it
held one branch's snapshot, so with N worktrees at most one tree was armed at any instant and the
rest abstained, thrashing as the lock changed hands.

**There is no TTL.** `timestamp` is logged and never enforced; an hours-old cache whose branch
matches is trusted to block. State A is mitigated by a live ancestry check (`git merge-base
--is-ancestor`, not hash equality, so a pull takes effect instantly); state B trusts the cached
merged flag, which is safe only because "merged" is monotonic.

**`hangTimeoutMinutes` is ONE knob** — `branch-state-guard.hangTimeoutMinutes` — because there is
one refresher writing one cache. It used to be declared four times and read four times, which,
with the refresher's at-most-once-per-process latch and two config-blind callers ahead of the
guards, meant at most one of the four values could ever reach a spawn.

**The refresher STARTS at most once every 10 minutes per repo** (`MIN_REFRESH_INTERVAL_MINUTES`).
The guard decides before it launches anything: one read of `lastRefreshStartedMs` in the status
file. Inside the interval nothing is spawned and no git runs; past it, the guard creates
`main-sync.lock.json` exclusively (so of several hook processes firing at once exactly one
launches), and the detached child adopts that lock rather than creating its own. The lock is only a
mutex (`pid`, `startedMs`): the child writes the status file and its stamp FIRST and deletes the
lock LAST. A failed run still records its start, so it is retried after the interval rather than on
every call; a hung or crashed one leaves its lock, which is reclaimed once past `hangTimeoutMinutes`,
its holder killed. Every command the refresher runs is bounded by a timeout. Commands that act on
`main` (`pnpm wp-sync-main`, the `wp-*` PR flow) fetch for themselves, so the interval never makes
a gate decision stale.

**A branch the cache has never seen skips the interval, not the lock** (#1377). The interval
applies only while the judged branch already has an entry in the status file. A branch created
after the last refresh goes straight to the exclusive create, so the next refresh covers it
instead of its guards failing open (`no-sync-cache`) for up to 10 minutes. Still one refresher at
a time per clone, and one extra refresh per NEW branch, not per call: a refresh records every
worktree's branch. A detached HEAD (never recorded) and any branch after a FAILED refresh keep
the interval, so neither can launch a refresh on every call.

## Table — one table, ordered, first match wins

**Tools:** `B` Bash · `R` Read · `E` Write/Edit

When `commands.start-work.maxDesignRounds ≥ 1`, every `git checkout -b <new> origin/main` cure below is `pnpm wp-start-work <tracker> <number> --branch <new> --kind bug|feature` instead.

| # | tools | state | act | cure |
|---|---|---|---|---|
| 1 | `B R E` | on the **global allowlist** (inert command, or a universal cure such as reading/editing `webpieces.config.json`) | 1 allow | — |
| 2 | `B` | bare `git checkout main`, with no `git pull` chained into the same command | 4 block | `pnpm wp-sync-main` |
| 3 | `B R E` | **merge in progress** — L4 owns this state | 2 exempt | finish the merge: `pnpm wp-finish-upsert-pr <tracker> <number>` |
| 4 | `B` | on the **skip list** — it gets you OUT, or tells you where you are | 1 allow | — |
| 5 | `E` | on `main` | 4 block | `git checkout -b <new> origin/main` |
| 14 | `B R E` | on a `/hotfix/` branch — its name carries the exact, case-sensitive `/hotfix/` segment | 2 exempt | — |
| 11 | `B R E` | **the state could not be established** — branch undeterminable, no cache yet, the cache holds another branch, `origin/main` unknown, or the forge unreachable | 1 allow (fail-open) | — (nothing to fix; the refresher populates the cache for the next call) |
| 12 | `B` | on `main`, behind `origin/main`, and the command STARTS with a refresh-main cure joined to the work by `&&` | 1 allow | — |
| 13 | `B` | on `main`, behind `origin/main`, and the cure is joined to the work by `;` (or `||`, `&`, a newline) — the work runs even if the cure fails | 4 block | `pnpm wp-sync-main && <your command>` |
| 6 | `B R` | on `main`, farther behind `origin/main` than `maxCommitsBehind` | 4 block | `pnpm wp-sync-main`, or `git checkout -b <new> origin/main` |
| 7 | `B R` | on `main`, current or within `maxCommitsBehind` | 1 allow | — |
| 8 | `B R E` | on a branch whose PR is **already merged** | 4 block | `git fetch origin main && git checkout -b <new> origin/main` |
| 9 | `B R E` | no fork point with `origin/main`, or `origin/main` moved and collided with your files | 4 block | `pnpm wp-start-update`, or `pnpm wp-start-upsert-pr` when a PR is open |
| 15 | `E` | on a feature branch farther behind `origin/main` than `featureBranchMaxCommitsBehind` | 4 block | `pnpm wp-start-update`, or `pnpm wp-start-upsert-pr` when a PR is open |
| 10 | `B R E` | healthy feature branch | 1 allow | — |

Rows 1-5 need **no cache** and fire on call #1: rows 1, 2 and 4 are text matches, row 3 is a
marker-file scan, and row 5 is one `git rev-parse`. Row 11 is the divider: everything below it
reads the main-sync cache, so if the branch is undeterminable, the cache is absent, it holds
another branch, or the forge could not be reached, evaluation STOPS at row 11 and ALLOWS.

Row 11 is numbered after row 10 and PRINTED between 5 and 6, and that is not a mistake. Row
numbers are identity — they are logged as `row=` and cited here — so renumbering 6-10 to slot it in
would silently re-point every reference. L1 does the same with its row 8.

Row 15 is the FEATURE-branch twin of rows 6/7 (issue #1431): the refresher caches how far the
branch tip is behind `origin/main` (`headCommitsBehind`), and above the REQUIRED
`branch-state-guard.featureBranchMaxCommitsBehind` (seeded 20) Write/Edit are blocked — Read and
Bash stay open so the cure runs. Unknown distance allows; a `/hotfix/` branch is exempt by row 14,
an unvalidated merge marker by row 3, and `main` itself belongs to rows 5-7.

### The one rule that explains the tool column

**`B` tracks `E` everywhere except on `main`, where `B` tracks `R` instead — rows 5, 6 and 7.**

The hazards differ. A WRITE on `main` lands work somewhere unreviewable and unrevertable at ANY
freshness, so row 5 is `E` only and is judged from the branch alone, above the cache divider. A
READ or a BUILD on a CURRENT `main` harms nothing, and blocking it strands the agent immediately
after `pnpm wp-sync-main` — the command this repo prescribes — put it there. So `B` joins
`R` on the freshness-gated pair: row 6 (behind) blocks, row 7 (current) allows, and "cannot tell"
fails open at row 11 by construction.

Inside row 6 they still differ in SHAPE: a Read names exactly one file and is evaluated precisely;
a Bash command is opaque and gets the conservative answer, default-deny plus the row 4 skip list.

### Why the order of row 5 is the most load-bearing thing here

L2 is armed **from the second tool call onward**, because the refresher populates the cache for the
NEXT call. That is deliberate — it keeps the blocking path free of network git — and it is fine in
practice, because the agent discovers the problem within a command or two.

Row 5 is the exception that must not be relaxed. Put "on `main`" BELOW row 11 and WRITES on `main`
are permitted for the whole first call of every session — and permanently in a multi-worktree repo,
where another tree can hold the refresh lock indefinitely. That is why row 5 is `E` only: the Bash
half asks a question the cache CAN answer late without harm ("is `main` behind?"), so it belongs
below the divider, where not knowing means allowing.

### Why row 9 can block reads without trapping you

Blocking reads on a broken fork point looks like it traps the agent away from the files it must
read to resolve the conflict. It does not, because **row 3 comes first**:

blocked → `pnpm wp-start-update` (row 4, skip list) → now merge-in-progress → **row 3 exempts
everything** → read and write freely to resolve → finish. The exemption row is what lets row 9 be
strict.

### Why row 8 can block reads on a dirty tree

`git checkout -b <new> origin/main` **carries uncommitted changes onto the new branch**. The work
comes with you, so nothing needs reading first and nothing is trapped. Residual: if `origin/main`
changed the same files you edited, git refuses the switch — `git stash` is on the skip list and
clears it.

Row 6 looked like the one place the dirty argument had teeth, because its FIRST cure pulls, and a
pull genuinely is not a clean fast-forward on a dirty tree. But row 6 has always carried a SECOND
cure — `git checkout -b <new> origin/main` — and that one works dirty for exactly the reason above.
The teeth were in the MESSAGE, which printed only the pull; it now prints both, labelled, so the
cure an agent reads is always one it can run. **So there is no dirty row anywhere, and no dirty
valve in the code either** — both were closed, and "Not done" is empty as a result.

### Rows 12 and 13 — the cure may be COMPOSED with the work, but only with `&&`

`pnpm wp-sync-main && cat src/app.ts` is ALLOWED. `pnpm wp-sync-main ; cat
src/app.ts` is REFUSED, and the refusal names the operator you typed.

The difference belongs to the shell, not to this guard. `&&` short-circuits: the work cannot run
when the cure exits non-zero, which is exactly the property the row 6 block exists to guarantee.
Refusing that bought nothing and cost a round trip. `;` discards the cure's exit code and runs the
work regardless — measured with `>/dev/null 2>&1` on the cure in 7 of 9 observed cases, so the
failure was invisible as well as ignored. The two-step is genuinely safer there, because the NEXT
tool call is a fresh evaluation that recomputes `localMain` against `originMain`: a failed pull
re-blocks. An allowed `;` compound never gets that second look.

`git fetch` may LEAD the prefix (`git fetch --prune origin main && git pull --ff-only origin main`
is the shape agents type) but never satisfies it alone: a fetch moves the remote-tracking ref and
leaves local `main` exactly as far behind, so there is nothing for the `&&` to protect.

## L2 use cases

Same row shape as L0 and L1: the **Fix** is literal or it is not a fix. Each case is attached IN
CODE to the row that judges it (`useCases` on `L2Row`), so this table cannot describe a row that no
longer exists and a row cannot quietly acquire behaviour nothing documents.

**This table is how the layer LEARNS.** When a new situation comes up in a session, the change is
one more `new L2UseCase(...)` on the row that judged it — not a paragraph added here, which the
byte-lock spec would reject anyway. Every case also carries the exact `reason` string the guard
logs, and a spec pushes that back through `l2RowForReason` to assert it lands on the row it is filed
under. So a case whose row is wrong fails the build rather than misinforming a reader.

| # | what you SEE (exact symptom) | state | verdict | Fix |
|---|---|---|---|---|
| 1 | You are blocked by some other L2 row, and need to turn the policy off to get anything done | any state — this row is ahead of every block | ALLOW: reading and editing `webpieces.config.json` is never blocked, so the mode-OFF cure is always reachable | Edit `webpieces.config.json` → `hookGuards` → `branch-state-guard` → `"mode": "OFF"` |
| 2 | A Write to `webpieces.config.json` while on `main`, which row 5 would otherwise block | on `main`, editing the one file that can disable the guard | ALLOW: the hook adapter bypasses feature-branch-guard for this path before any guard runs | None needed — the edit proceeds |
| 3 | `git checkout main` after a merge, to start the next piece of work | about to land on whatever local `main` you last had — 157 commits behind, in the incident | BLOCK: decided from command TEXT alone, before the checkout, because the only `main` this could measure is the one it is about to leave | `pnpm wp-sync-main` — checkout, pull, reap dead branches/worktrees, sweep orphan directories, in one command (hand-rolled, the pull must be in the SAME command as the checkout) |
| 4 | The same command inside a linked worktree, where `git checkout main` fatals anyway | linked worktree — `main` is already checked out in the primary clone | BLOCK, and the message prints the worktree form rather than a cure git would refuse | `git fetch origin main`, then work off `origin/main` |
| 5 | Reading and editing conflicted files during a 3-point merge, on a branch row 9 would block | merge markers on disk — `pnpm wp-start-update` has run and not finished | EXEMPT: everything is permitted, which is exactly what lets row 9 be strict | Resolve the conflicts, then `pnpm wp-finish-upsert-pr <tracker> <number>` |
| 35 | Editing conflicted files during the update that row 15 demanded, while the branch is still counted far behind `origin/main` | merge marker unvalidated in this tree, and cached `headCommitsBehind` above `featureBranchMaxCommitsBehind` | EXEMPT, logged `ALLOW_EXEMPT`: the update row 15 asks for is the thing in progress, so blocking its edits would wedge the cure | Resolve the conflicts, then finish the merge |
| 6 | `git status` / `gh pr view` while blocked, to work out where you are | any state — orientation is never "working here" | ALLOW: metadata tells you where you are without putting stale file CONTENT in context | None needed |
| 7 | `git stash` when `git checkout -b <new> origin/main` refuses because `origin/main` touched the same files you edited | on a stale `main` or a merged branch, dirty tree, with an overlapping upstream change | ALLOW: the cure for the row that blocked you must itself never be blocked — and this is the residual step that makes rows 6 and 8 safe to block on a dirty tree | None needed — then re-run the checkout and `git stash pop` |
| 28 | `gh pr close 123`, `gh pr comment`, `gh api …` or a `curl` while parked on a stale `main` or a merged branch | blocked state, running something that touches GitHub or a URL and nothing in this tree | ALLOW: the skip list asks one question — does this read or write repo CONTENT? `gh` talks to GitHub and `curl`/`wget` talk to a network, so the branch state has nothing to say about them. The forms that write a local file (`gh repo clone`, `gh pr checkout`, `curl -o`, any `> file`) are excluded, and `gh pr create`/`merge` remain governed by their own guards | None needed |
| 8 | `pnpm wp-start-upsert-pr` on a branch whose fork point is broken | row 9 state, running the tool row 9 prescribes | ALLOW: every `wp-*` bin is on the skip list, so no row can block its own remedy | None needed |
| 9 | An Edit or Write to any tracked file while `git rev-parse --abbrev-ref HEAD` says `main` | on `main`, any freshness | BLOCK: decided by one `git rev-parse`, with NO cache read, so it fires on the first tool call of the session | `git checkout -b <new> origin/main` — uncommitted work comes with you |
| 25 | The FIRST edit of a session, on `main`, before any cache exists | on `main`, cache absent — row 11 would fail open | BLOCK anyway: row 5 is ABOVE the cache divider and reads only `git rev-parse`, so it is armed on call #1. This is why the row is `E` only and must never be gated on the cache | `git checkout -b <new> origin/main` |
| 32 | An Edit on `prod/dean/hotfix/2026-10-22/ONE-3461-test-log-line` after `origin/main` changed the same file (issue #1371) | a branch cut from the PRODUCTION sha — main is always ahead of it, and must never be merged in: that would ship unpromoted main to production | EXEMPT: no L2 row applies — not stale `main`, not merged, not the fork-point or collision rows — because every one of their cures merges or branches off main. The audit trail of `pnpm wp-upsert-hotfix-pr <tracker> <number>` (`hotfix-ci`, the bannered PR) is the control here, not this layer | None needed — publish with `pnpm wp-upsert-hotfix-pr <tracker> <number>` |
| 11 | The very first tool call of a session is allowed even on a badly stale `main` | no cache — the refresher is fire-and-forget and populates it for the NEXT call | ALLOW (fail-open), logged as `ALLOW_FAIL_OPEN` so abstentions stay countable | None — the second call is judged normally |
| 12 | Guards quietly stand down on a plane, or when `gh` is unauthenticated or rate-limited | the forge could not be asked whether the PR is merged | ALLOW (fail-open) logged as `no-forge` — distinct from "asked, and it is not merged", which used to look identical in the trail | None — restore network/`gh auth` to re-arm the merged-branch policy |
| 27 | A build, a `cat` or a `curl` on `main`, on the first Bash call of a session | on `main`, cache absent — so whether `main` is behind is UNKNOWN | ALLOW (fail-open), logged `ALLOW_FAIL_OPEN`. `B` on `main` is judged by rows 6/7 and therefore lands here when the cache cannot answer; the WRITE half is not, which is why row 5 sits above this divider | None — the second call is judged normally |
| 14 | Mid-rebase, every guard abstains | detached HEAD — there is no branch name to judge | ALLOW (fail-open), logged LOUDLY when the branch is unresolvable rather than merely detached | None — finish or abort the rebase |
| 29 | `git fetch --prune origin main -q && git pull --ff-only origin main 2>&1 | tail -1 && sed -n '30,75p' src/app.ts` — the agent cures and reads in one call | on `main`, behind `origin/main`, cure first, `&&` between | ALLOW: `&&` short-circuits, so the `sed` never runs if the pull fails — the guard was refusing a safety property the shell already enforces. Measured fleet-wide as `cure_bundled_and`, and filed as a TOOLING defect, not an agent one | None needed |
| 30 | `pnpm wp-sync-main >/dev/null 2>&1; git log --oneline -1; sed -n '598,612p' eslint.config.mjs` — and the agent then quotes an eslint rule out of a file 15 commits stale | on `main`, behind `origin/main`, cure first, `;` between | BLOCK: `;` discards the cure's exit code, so a conflict, a dirty tree or no network leaves the `sed` reading still-stale content — and 7 of the 9 observed cases also silenced the cure with `>/dev/null 2>&1`, so the failure was invisible too. The two-step is safer because the NEXT tool call re-computes `localMain` against `originMain`, so a failed pull re-blocks; an allowed `;` compound never gets that second look | Swap the `;` for `&&` — `pnpm wp-sync-main && <your command>` — or run the cure alone and re-issue the command in the next call |
| 13 | The Read tool refuses a file on a stale `main` while you have UNCOMMITTED edits | on `main`, beyond `maxCommitsBehind`, dirty tree | BLOCK. This used to fail open, on the argument that the prescribed `git pull` is not a clean fast-forward when the tree is dirty. That was true of the MESSAGE, not the row: the cure cell always offered a second form, and it works dirty | `git checkout -b <new> origin/main` — uncommitted changes come with you onto the new branch. If git refuses because `origin/main` touched the same files, `git stash` first (never blocked), then retry, then `git stash pop` |
| 15 | The Read tool refuses a file that exists, on a `main` 18 commits behind | on `main`, beyond `maxCommitsBehind`, clean tree | BLOCK: judged by live ancestry (`git merge-base --is-ancestor`), not hash equality, so a pull takes effect instantly | `pnpm wp-sync-main`, or `git checkout -b <new> origin/main` |
| 16 | Read is blocked, so the session reaches for `cat`, `grep` and `ls` instead — and describes a CI workflow set missing a whole workflow that existed upstream | the SIDE DOOR: same tree, same staleness, different tool | BLOCK: `B` is judged here beside `R`, so closing the Read tool no longer opens a shell-shaped hole. The log used to read "read-stale-guard handled", which is worse than no guard — it looks covered | `git checkout -b <new> origin/main` |
| 10 | A Bash command that WRITES tracked files as a side effect — `npx expo install`, a formatter, codegen, `sed -i`, a `>` redirect | on a `main` known to be beyond `maxCommitsBehind`, and the write is incidental to a command whose stated purpose is something else | BLOCK: inside this row `B` is default-DENY plus row 4's skip list, never a blocklist of readers — a command nobody thought to enumerate is caught by not being on the list, which is the only shape that could have caught this one | `git checkout -b <new> origin/main` BEFORE running anything that may write |
| 17 | Reading files on a `main` you just pulled | on `main`, and `origin/main` is an ancestor of HEAD | ALLOW: ancestry, not hash equality, so the allow arrives the instant the pull lands rather than when the detached refresher next runs | None needed |
| 24 | `curl`, `gh pr close` or a test run, immediately after `pnpm wp-sync-main` landed you on a perfectly current `main` | on `main`, current — no staleness anywhere | ALLOW. This used to BLOCK, from the branch alone: the tool the repo prescribes put the agent here, and the guard whose name says STALE then refused everything off a narrow allowlist for a reason that had nothing to do with staleness. WRITES here are still blocked, by row 5 — that hazard is real at any freshness | None needed |
| 31 | Reading or running Bash while local `main` is five commits behind and the configured maximum is five | on `main`, cached `commitsBehind` is at or below `maxCommitsBehind` | ALLOW: the detached refresher computed the distance; the guard hot path only reads the cache | None needed |
| 18 | You keep working on the branch after its PR merged, and the next PR reopens code review already landed | branch whose PR is merged — `merged` is monotonic, so the cached flag is trusted with no TTL | BLOCK across all three tools | `git fetch origin main && git checkout -b <new> origin/main` |
| 26 | You have uncommitted edits on a branch whose PR just merged | merged branch, dirty tree | BLOCK. This used to fail open too, and that valve never had an argument behind it — row 8's cure carries uncommitted work onto the fresh branch, so nothing was ever trapped. It was drift from the documented design, which `read-stale-guard`'s own class comment still described correctly | `git fetch origin main && git checkout -b <new> origin/main` — your edits come with you |
| 19 | A shell-only session sails through on a merged branch | merged branch, Bash only — both FILE guards are file-scoped, so Bash reached neither | BLOCK: `merged-branch-bash-guard` exists because `branchAlreadyMerged` was being computed and logged on that very path, then thrown away | `git fetch origin main && git checkout -b <new> origin/main` |
| 20 | Your branch and `origin/main` share no merge base — usually a branch cut from a squashed-away tip | no fork point | BLOCK: nothing built on this branch can be reasoned about relative to main | `pnpm wp-start-update`, or `pnpm wp-start-upsert-pr` when a PR is open |
| 21 | `origin/main` moved and changed the same files you edited | main-moved collision | BLOCK — and row 3 then exempts everything once the merge starts, which is what makes this safe | `pnpm wp-start-update`, resolve, `pnpm wp-finish-upsert-pr <tracker> <number>` |
| 33 | An Edit on a branch cut weeks ago, 40 commits behind `origin/main`, with no PR yet | feature branch, cached `headCommitsBehind` above `featureBranchMaxCommitsBehind` (seeded 20), no open PR | BLOCK Write/Edit only: building and testing against old pins, old generated graphs and old neighbouring code is how a branch meets main at PR time with the largest possible merge. An unknown distance allows | `pnpm wp-start-update` |
| 34 | The same Edit on a branch whose PR is already open | feature branch beyond the threshold, an open PR tracks it | BLOCK, and the message prints ONLY the PR flow, because `pnpm wp-start-update` refuses when a PR tracks the branch | `pnpm wp-start-upsert-pr` |
| 22 | Ordinary work on a branch cut from a current `origin/main` | healthy feature branch | ALLOW — the state every other row exists to push you back into | None needed |
| 23 | `stale-main-bash-guard` sees a feature branch and hands off | not on `main` — state B belongs to `merged-branch-bash-guard` | ALLOW: the same verdict about the same tree, logged by the guard that is not responsible for it | None needed |

The incidental-write case under row 6 is the one to read first: `npx expo install` on `main`, in
another repo on this toolchain, modified two tracked files and no guard fired. It is filed under row
6 rather than row 5 because that is the row that judges Bash on `main` today — a command's stated
purpose never says whether it also writes, which is why the shape there is default-deny plus the row
4 skip list rather than a blocklist of readers anybody could have enumerated.

## How a log line joins to a row

Every L2 decision is written to the L2-decisions log (one file per writer) with `layer=L2` and
`row=<n>`, where `<n>` is a row number from the table above. So `row=8` means "this call was judged
by row 8" and you read the state, the verdict and the cure straight off this page.

**The join is by REASON, not by dispatch, and the difference is worth knowing.** L1 takes the first
matching row and switches on it, so deleting an L1 row deletes a block. L2's four classes each own
their own ladder (see "The four classes" above for why they cannot be one function), and
`L2_ROW_FOR_REASON` in `l2-rows.ts` maps each ladder exit to the row it is an instance of. A unit
test reads the four guard sources and asserts every reason literal resolves to a row, so a new exit
with no row fails the build rather than logging `row=-` forever.

## The skip list (row 4)

Principle: **these get you OUT or tell you where you are.** They are not "working here".

| group | commands |
|---|---|
| get out | `git checkout -b <new> origin/main` · `git switch -c <new> origin/main` · `git switch <other>` · `git worktree add … -b <new> origin/main` |
| make `main` current | `pnpm wp-sync-main` *(the prescribed form — also reaps dead branches/worktrees and sweeps orphan directories)* · `git pull` · `git fetch` · `git checkout main && git pull origin main` *(paired only; still allowed, and still the L0 recovery cure, where no `pnpm` bin can be trusted)* |
| orient | `git status\|log\|diff\|branch` · `gh` generally (`pr view`, `pr close`, `pr comment`, `api`, `run watch` — it talks to GitHub, not to this tree) |
| talk to the network | `curl` · `wget` — a URL is not this repo. NOT the forms that write a local file: `curl -o`, `wget -O`, `gh repo clone`, `gh pr checkout`, `gh run download`, or any `> file` redirect |
| park work | `git stash` |
| repair / tooling | `pnpm wp-start-update` · `pnpm wp-start-upsert-pr` · the `wp-*` bins |

**NOT on it:** `git commit` `add` `push` `merge` `rebase` `reset` `restore` `clean` `cherry-pick` ·
`git grep` `show <rev>:<path>` `cat-file` `ls-files` (those read tracked content). **`pnpm build` /
`pnpm test` are not on it either** — there is no point running them on `main` or on a dead branch.

## Cannot tell — everything that lands on row 11

| state | expected? | treatment |
|---|---|---|
| cache absent | **yes** — the refresher populates for the NEXT call, so this fires on the first tool call of every session | fail open, log |
| detached HEAD | **yes** — mid-rebase, `git checkout <sha>` | fail open, log |
| forge unreachable | **yes** — `gh` missing, unauthenticated, rate-limited or offline | fail open, log as `no-forge` |
| branch unresolvable | **no** — not a repo, git broken | fail open, log LOUDLY |
| cache for another branch | **no** — unreachable since the cache became branch-keyed | fail open, log LOUDLY |

**Do NOT block to capture these cases.** `cache-absent` fires on every session's first call;
blocking there deadlocks every session behind a network fetch. And if a guard cannot establish
state, blocking means a *broken* guard wedges the session — the exact failure this family exists to
avoid.

`ALLOW_FAIL_OPEN` is a TYPED VERDICT, not a string suffix on the reason, so abstentions are
countable. `no-forge` is the newest member: `branchAlreadyMerged: false` used to be produced both by
"this branch has no merged PR" and by "we could not ask", and both logged a plain ALLOW — so from
the trail you could not tell whether the merged-branch policy was protecting anything or quietly
standing down.

## Not done — rows the guards do not yet honour

**Nothing. Every row in the table above is a row the guards actually honour today.**

That has not always been true, and the section stays here for when it stops being true again:
a row the code cannot yet honour is listed here rather than rendered as if it were live, the
same way L1 lists its unreachable `o` row. The three entries this section used to carry were
row 5's Bash half (shipped, then moved: Bash on `main` is judged on FRESHNESS at rows 6/7, while
row 5 keeps the unconditional WRITE block) and the DIRTY-TREE
valves on rows 6 and 8 — both closed, because each of those rows cures with
`git checkout -b <new> origin/main`, which carries uncommitted changes onto the new branch. A
dirty tree never trapped anyone; the row 6 message just printed the one cure that could not run
dirty, and the fix was to print both.

This section is generated from `NOT_DONE` in `l2-rows.ts`, so closing a gap means deleting its entry
and the doc follows — it cannot rot into a list of things that were fixed years ago.

## Incidents these guards exist because of

- **The 157-commit checkout.** An agent ran `git checkout main` in a clone whose local `main` was
  157 commits behind. That checkout reverted the `@webpieces` pin, reverted the guard shim — **the
  drift guard itself** — to a copy whose message stated the drift backwards, and so reverted the
  agent's judgment: it ran the `pnpm install` that message named and downgraded `node_modules`.
  Lesson, quoted from the code: *a guard a stale checkout can revert cannot be relied on to catch a
  stale checkout.* Hence row 2, which is preventive, matches on command TEXT only, and asks git
  nothing — deliberately, because the only `main` it could measure is the one it is about to leave.
- **The side door.** An agent on a `main` 18 commits behind (108 files, +8069/−3692 upstream) had
  its Read tool blocked exactly as designed, then spent the session `ls`-ing, `grep`-ing and
  `cat`-ing the same stale tree, and described a CI workflow set missing a 186-line workflow that
  existed upstream. *The logs read "read-stale-guard handled", which is worse than no guard: it
  looks covered.*
- **Computed and thrown away.** Both file guards are file-scoped, so Bash reached neither. An agent
  that only ran shell sailed through on a merged branch **even though `branchAlreadyMerged` was
  loaded and logged on that very path.**

---


## Code anchors

| section | file | symbol |
|---|---|---|
| the rows + the reason→row join | `agent-workflow-rules/src/core/l2-rows.ts` | `L2_ROWS`, `l2RowForReason`, `NOT_DONE` |
| write policy | `agent-workflow-rules/src/core/rules/feature-branch-guard.ts` | `check` |
| read policy | `agent-workflow-rules/src/core/rules/read-stale-guard.ts` | `checkStaleMain`, `checkMergedBranch` |
| stale-main Bash | `agent-workflow-rules/src/core/rules/stale-main-bash-guard.ts` | `checkFreshness`, `bareCheckoutOfMain` |
| the shared freshness predicate | `agent-workflow-rules/src/core/rules/main-freshness.ts` | `containsOriginMain`, `summarize` |
| merged-branch Bash | `agent-workflow-rules/src/core/rules/merged-branch-bash-guard.ts` | `isFullyRecovery`, `ALLOWED_GIT_SUBCOMMANDS` |
| the cache | `rules-config/src/main-sync-status.ts`, `main-sync-file.ts` | `readMainSyncStatus`, `MainSyncStatusFile`, `forgeReachable` |
| the refresher | `agent-workflow-rules/src/core/sync-main.ts` | `refreshMainSync` |
| command scanning | `agent-workflow-rules/src/core/rules/content-read-scan.ts`, `shell-segment-scan.ts` | `readsStaleContent`, `classify` |
| the config key | `agent-workflow-rules/src/configs/main-sync-guard-configs.ts`, `policy-keys.ts` | `BranchStateGuardConfig`, `BRANCH_STATE_GUARD_KEY` |
