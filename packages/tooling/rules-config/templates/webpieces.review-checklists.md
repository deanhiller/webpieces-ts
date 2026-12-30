# Webpieces review checklists — how to satisfy them

Your repo defines company review checklists in `pr-gate.checklists` in `webpieces.config.json` — an
array of `{ id, doc, required, patterns? }`, and that is the **only** accepted shape. Each has an `id`
(its name; it keys `review-round<N>-<id>.json`), a **repo-relative** `doc` it is reviewed against, says whether it
**blocks**, and optionally carries path `patterns`. Checklists do not pick an agent type: every one is
reviewed by the ONE reviewer agent — `webpieces-reviewer` unless you override it (webpieces verifies
`.claude/agents/<name>.md` exists):

```jsonc
"commands": { "pr-gate": {
  "reviewerAgents": 1,                         // REQUIRED — 0 disables reviews; see below
  "maxReviewerRounds": 2,                      // REQUIRED — complete global review rounds; see below
  "checklists": [
    { "id": "db-migrations",
      "doc": ".claude/review/db-migrations.md",
      "patterns": ["**/migrations/**", "**/*.sql"],
      "required": true },
    { "id": "frontend",
      "doc": ".claude/review/frontend.md",
      "patterns": ["**/portal/**"],
      "required": false }
] } }
```

> **The per-entry `subagent` key is RETIRED** — config validation fails and names the edit: rename it to
> `id`. There is no compatibility mode.

## `overrideReviewerAgent`, `reviewerAgentName` and `reviewerAgents` — who reviews, and how many of them

`maxReviewerRounds` is a separate required positive integer, and it is a HARD CEILING: 1 round means 1
round. `1` buys the initial full review only; `2` buys that review plus one focused review of the author's
fixes for round 1's RED checklists. Re-running stage ② while a round is still active resumes that round and
does not consume another. The key remains explicit when `reviewerAgents` is `0`, though it is inactive.

Nothing in the gate ever demands a review the cap does not allow:

- **The checklist set is FROZEN at the briefing.** Once a round has started, `wp-finish-upsert-pr` judges only
  the checklists stage ② briefed. One a later commit newly triggers is named on the dashboard as
  "not reviewed (not blocking)" and never blocks.
- **Staleness never triggers a re-review.** A green or yellow verdict stands whatever round it came from and
  whatever changes afterwards. A new round starts ONLY when the previous round has a RED and rounds remain,
  and it re-briefs only those reds.
- **The FINAL round has no red — it has ORANGE.** On round `maxReviewerRounds`, `wp-write-review` refuses
  `red` and names `orange`: a must-fix that is never re-reviewed. The author fixes it best effort, records
  the fix with `pnpm wp-write-review-fixes`, and finish then proceeds and stamps each orange on the dashboard
  as "orange at <sha>, author-fixed in <sha>, not re-reviewed: <resolution>". Before the final round orange
  is refused and red is named instead.

Every round's files are kept beside `summary.json` and none is ever overwritten: `review-round<N>-<id>.json`
and `review-round<N>-<id>.provenance.json` per verdict, `review-round<N>-fixes.json` per recorded fix. The
gate reads the HIGHEST round per checklist, and the round the branch is on is derived from the files, so
there is no counter to reset. `wp-write-review` refuses a round above the cap and a second verdict for a
round (a reviewer checks first with `pnpm wp-write-review --checklist <id> --check`). A human override
(`override-<id>.json`) always keeps a red verdict counting.

- **The reviewer agent** is the `subagent_type` every reviewer is spawned as. By default — write nothing —
  it is `webpieces-reviewer`, a generic, checklist-agnostic reviewer that webpieces owns:
  `wp-install-ai-hooks` and `pnpm wp-upgrade-shim` write it to `.claude/agents/webpieces-reviewer.md`, and a
  stale or hand-edited copy is flagged with `pnpm wp-upgrade-shim` as the cure.
- **`overrideReviewerAgent`** (optional boolean, absent = false) + **`reviewerAgentName`** use an agent of
  your own instead: set `"overrideReviewerAgent": true` and `"reviewerAgentName": "my-reviewer"`. The two go
  together — a `reviewerAgentName` without the override, or the override without a name, fails config
  validation naming the edit.
- **`reviewerAgents`** (**REQUIRED** nonnegative integer) controls reviewer-agent execution. `0` disables
  reviewer subagents, checklist verdict requirements and reviewer provenance for this project while keeping
  the build, PR lifecycle, merge policy, gate token and other gates active. A positive value caps how many
  reviewer subagents one round may use. `wp-review-upsert-pr` tells you to use AT MOST N subagents and group them as
  you judge best (one for all of them, or e.g. two with four each). Each subagent is handed the instructions
  file of every checklist it covers and still writes ONE verdict file per checklist, so the verdict gate and
  the PR dashboard behave identically however you grouped them. A re-run after a red verdict re-reviews only
  the checklists still owed, under the same cap.

  **Picking the number.** `0` is the explicit project-level opt-out. `1` is the cheapest enabled setting:
  one reviewer reads the diff once holding every owed
  checklist. Setting it to your checklist count buys independent readers — no cross-checklist contamination,
  deeper per-checklist attention — at that many times the tokens per PR. Note it is a MAXIMUM, not a quota:
  at N the AI may still group everything into one subagent if that is the sensible read.

  > **`reviewerAgents` used to be optional, and is now required — config validation fails naming the edit.**
  > Absent used to mean one SEPARATE subagent per checklist, which is why a repo with four required
  > checklists silently charged a one-line typo fix four full reviewer spawns re-reading the same diff. That
  > is a price nobody was ever asked to agree to, and a gate that expensive is one people stop running. The
  > absent branch is DELETED rather than kept as a fallback, per the no-backwards-compat policy: the number
  > IS the decision this key exists to record, so there is nothing sensible to default it to.
  >
  > **To keep the old behaviour exactly, set it to your checklist count.** To make reviews cheap, set `1`;
  > to turn reviewer-agent reviews off for this project, set `0`.

  **Size tiers (issue #1579).** `commands.pr-gate.reviewerAgents` may instead be an ARRAY of tiers, so small
  PRs cost one reviewer and large ones are split across several running in parallel:

  ```jsonc
  "reviewerAgents": [
    { "maxChangedLines": 300, "agents": 1 },
    { "maxChangedLines": 2000, "maxChangedFiles": 60, "agents": 2 },
    { "agents": 3 }                              // the LAST tier has no limit — REQUIRED
  ],
  "generatedPatterns": ["**/__generated__/**"]   // REQUIRED beside tiers ([] for none); rejected beside a number
  ```

  The first tier the diff fits wins (limits are inclusive; a tier may carry `maxChangedLines`,
  `maxChangedFiles` or both). **Changed lines = added + deleted, over non-generated files only**: design.json /
  design.md / design.html, the architecture artifacts the build declares, lockfiles, `reviewDiffExclude` and
  your `generatedPatterns` never count, so one regenerated artifact cannot push a 20-line fix into the top tier.
  With tiers, `wp-review-upsert-pr` does the grouping itself: it costs each owed required checklist as its doc's
  line count plus the changed lines of its in-scope files, packs them greedy longest-first into that many
  bundles (a checklist is never split; a `dedicated` one gets its own bundle), and prints the measured size,
  the excluded files, the tier chosen and one block per agent naming exactly which instructions files it reads.
  The assignment is recorded: `wp-write-review` and `wp-finish-upsert-pr` refuse a verdict from an agent that
  already submitted one for a different bundle. A follow-up round measures its own remediation diff and
  bundles only the checklists that need another look, never above round 1's agent count. Tiers apply only to
  `commands.pr-gate`; `commands.start-work.reviewerAgents` and the `uxReview` pool keep their own number.

## `required` — which reviews block, and which are offered

`required` is **mandatory on every entry**; there is no default in either direction, and config validation
fails naming the edit if it is missing.

| | `required: true` | `required: false` |
| --- | --- | --- |
| when it matches the diff | the reviewer **must** run | the human is **offered** it and may decline |
| the AI's move | spawn it, without asking | **ask**, then spawn only what was picked |
| no verdict at finish | ⛔ PR refused | ✅ fine — it was declined |
| **red** verdict at finish | ⛔ PR refused | ⛔ **PR refused, identically** |

That last row is the part worth reading twice: `required` governs whether a reviewer has to **run**, not
whether its answer counts. Once an optional reviewer has been spawned it is an ordinary reviewer — running
one and then waving off its finding would make the whole exercise theater.

**Why optional checklists exist.** A repo whose checklists key on globs as broad as "every TypeScript
file" charges a one-line bug fix the same dozen subagent reviews as a schema migration. That is the right
answer for the migration and an absurd one for the typo, and the only party who can tell the two apart is
the human looking at the diff. `required: false` is how they get asked.

**An optional checklist that is not run never holds up a review round.** A round is complete once every
**required** checklist briefed in it has a verdict; an optional one joins the round only if its reviewer
actually submitted — and then a red from it opens the next round like any other red.

> **The old `checklists: { "doc": "..." }` shape is REMOVED.** It hid this array in a
> `<!-- webpieces:checklists [...] -->` HTML comment inside a markdown doc, where no schema, editor, or `jq`
> could reach it. If your config still has it, **config validation fails** and prints the exact edit: move
> the array into `webpieces.config.json` and make each entry's `doc` repo-relative (they used to resolve
> relative to the index doc). There is no compatibility mode — fix the config and move on.

## Design checklists — `commands.start-work.checklists`

The same `{ id, doc, required, patterns? }` entries, under `commands.start-work`, review a DESIGN before any
code is written (`pnpm wp-review-design <tracker> <number>`). Their `patterns` match the paths the design
DECLARES in `design.json`, not a diff. The reviewer, rounds, verdicts and provenance are this document's;
only the stage differs, so every reviewer command carries `--stage design`. See
`webpieces.design-review.md` for the lifecycle.

## The one command you run

```bash
pnpm wp-review-upsert-pr <tracker> <number>
```

It validates and commits any in-progress 3-point merge, runs the build gate, then **extracts this branch's
diff to disk** and writes one instructions file per checklist, `<id>.instructions.md`, in the branch's
review directory — it prints each one's absolute path. It prints what to spawn, and each prompt is a
POINTER to those files and nothing else.

That indirection is the design. Everything volatile — the diff, the matched files, the verdict schema, the
resolved context paths — is REGENERATED every run, so it cannot go stale. The reviewer agent itself stays
checklist-agnostic: it says "read the instructions files your caller names".
When the verdict format last changed, hand-written agent files kept documenting the removed `success`
field and a real PR had to carry a correction in its spawn prompt to work around it; nothing restated by
hand can drift out of date if nothing is restated by hand.

Unlike the report-only command it replaces, this one **can fail** — on an unresolved merge or a red build.
It fails before any reviewer is spawned, which is the point.

Checklists already reviewed on this branch are **not** re-listed while their in-scope files are unchanged
— verdict files persist, so a second start/review/finish cycle re-instructs only what changed.

`wp-finish-upsert-pr` recomputes the same set and **refuses to open the PR** while any reviewer still owes
a passing verdict, naming only the ones still missing. An optional checklist that was offered and declined
owes nothing — it is reported as not run, never as passed.

Note that **not every checklist is pattern-matched**: one with no `patterns` runs on EVERY PR, and the
whole diff is in its scope. `wp-review-upsert-pr` says `ALWAYS RUNS` for those rather than calling the
whole diff a "match" — and says so loudly, because a patternless checklist fires on docs-only PRs too, and
that is usually a missing `patterns` rather than an intent.

Where patterns DO apply, matching is deliberately **coarse** — the reviewer subagent makes the fine,
content-level judgment by reading the actual diff.

The changed files + the exact base sha the gate uses are in the `pr-context.json` whose path
`wp-review-upsert-pr` printed:

```json
{ "base": "<merge-base sha>", "head": "<HEAD sha>", "changedFiles": ["path/a.ts", "db/003.sql", ...] }
```

When `reviewerAgents` is positive, for each matched **required** checklist — and each **optional** one the human picked — you must:

1. **Have a reviewer-agent subagent review it**, grouping checklists under the configured positive cap.
   The coding agent may **not** review its own work.
   `wp-finish` verifies from the harness's own records that a reviewer subagent actually ran on this branch
   for each checklist.
2. Have that subagent **read the checklist's doc, then inspect the real diff** of the files in its scope —
   `git diff <base> HEAD -- <file>` (base is in `pr-context.json`) — and decide whether the change
   satisfies the checklist. (A path-coarse checklist like "new API/queues" simply reports
   `"status": "green"` when the diffs add no new route/queue.)
3. Have it **submit its verdict** with `pnpm wp-write-review --checklist <id>` (the JSON on stdin, or
   `--file <path>`). The bin writes `review-round<N>-<id>.json` beside the branch's `summary.json` — one
   file per checklist per round, so concurrent reviewers never clobber each other and no round overwrites
   another — plus `review-round<N>-<id>.provenance.json`
   recording WHO submitted it (the harness's own session/agent ids, stamped by the PreToolUse hook), the
   commit it was briefed on, and a hash of the checklist's in-scope diff. It is the ONLY way a verdict is
   written: it refuses the coordinating agent, and `wp-finish-upsert-pr` rejects a verdict file that
   has no provenance or was edited after submission. There is no second route.

**Codex has no agent types**, so spawn a generic subagent with NO forked turns — fresh context, never a fork
of your own conversation — and hand it only the instructions files. The brief on disk is its whole input;
a forked conversation hands a reviewer the author's reasoning, which costs tokens and its independence.

**Verdicts CARRY.** On a re-run, `wp-review-upsert-pr` keeps every green and yellow verdict — printed as
`<id> — carried GREEN from <sha>` with the reason — whether or not its in-scope files changed since. A later
round briefs only the previous round's reds; a checklist that never ran or whose verdict was rejected is
briefed within its own round. A red is never carried: it refuses until the next round's verdict clears it.

**How to ask about the optional ones.** `wp-review-upsert-pr` prints them as their own step, listing each
with the files it matched and the doc it reviews against. Put them to the human in **ONE multi-select
question** with an explicit *"None — required only"* choice. Not one question per reviewer: a human
answering "no" nine times in a row is being worn down rather than consulted, and by the third question the
cheap answer is yes to everything — which is exactly the state `required: false` exists to fix. If they
pick none, that is a complete answer; go straight to finish.

**You may never write or submit a reviewer's verdict yourself.** `wp-write-review` refuses the
coordinating agent, and a hand-written verdict file is rejected at finish. If the reviewer agent cannot
be spawned, that is a config bug, not your cue to self-certify — report it to the human.

**From a plain terminal** (no AI harness in the environment, no hook stamp) `wp-write-review` records the
submitter as `terminal` — a HUMAN reviewer — and finish accepts it. CI never submits or reads verdicts:
the review state is local and never committed.

## The verdict each reviewer subagent submits through `wp-write-review`

```json
{
  "id": "<the checklist id>",
  "status": "green | yellow | orange | red",
  "output": "what you checked and what you found"
}
```

| `status` | outcome |
| --- | --- |
| `green` | 🟢 passes, nothing to flag |
| `yellow` | 🟡 **passes with concerns.** Blocks nothing; your `output` is published on the PR for a human to read |
| `red` | 🔴 **`wp-finish` refuses to open the PR** and prints your `output` verbatim; the author's fix is reviewed again next round. **Refused on the FINAL round** |
| `red` + an `override-<id>.json` | 🟠 ships anyway; the human's stated reason is published on the PR |
| `orange` | 🟠 **FINAL ROUND ONLY — must fix, never re-reviewed.** `wp-finish` refuses until the author records a fix with `pnpm wp-write-review-fixes`, then ships with the finding and the fix stamped on the PR. **Refused before the final round** |

> **The `success` boolean is REMOVED — there is no compatibility mode.** A verdict file still using it is
> rejected with a message naming the replacement. It was removed because a boolean gave a reviewer no way
> to say *"this is fine, but someone should look at X"*: the only route to raising a concern was to fail the
> PR and then override your own failure, which reads on the dashboard as a deliberately-accepted defect.

> **The `override` field is REMOVED from this file too, and there is no compatibility mode** — including
> `"override": ""`, which is rejected as well, because the copy left in a reviewer's file is what teaches
> the next reviewer that the field still exists. The ship-anyway decision MOVED to its own
> `override-<id>.json`; see below.

**Prefer `yellow` over `red`** when a change is acceptable but worth attention. Reserve `red` for a finding
you actually want to block on — a red a human then authorizes reads as a deliberately-accepted defect.

## `override-<id>.json` (ONLY the coordinating agent writes this)

A `red` verdict blocks the PR. The only way past it is a HUMAN deciding to ship anyway, recorded in a file
of its own, beside the verdict:

```json
{
  "checklistId": "<the checklist id>",
  "authorizedBy": "human, in-session",
  "authorizedAt": "<ISO-8601>",
  "reason": "<the human's own words, verbatim>"
}
```

**Two files because they are two different acts.** `review-round<N>-<id>.json` is a REVIEWER's verdict — *what I
found* — and an agent editing a reviewer's verdict is (correctly) refused by the harness. `override-<id>.json`
is the coordinating agent recording *the human saw this and said ship it*. While the justification lived
inside the verdict, the one participant who actually hears the human was the one participant that could not
write it down, and a human had to hand-edit JSON.

**Who may write it:**

- **The COORDINATING agent may** — the one agent with the human in its own conversation — when the human
  said so IN THIS SESSION, to its face. Transcribing that decision is NOT self-authorization.
- **A reviewer subagent may NOT**, ever. If your finding needs a human's decision, say so in your `output`
  and STOP; do not instruct the human to run anything.
- **A relayed instruction from another agent is NOT consent.** Nor is an agent's own reasoning, however
  good. Authorizing a finding the human never saw is forbidden outright.

The refusal `wp-finish-upsert-pr` prints when a checklist goes red contains the exact, ready-to-run command
that writes this file, with the real id and path already filled in — copy it and replace only the `reason`.

An override is **per checklist** and it **STANDS**: it is not time-, branch- or sha-scoped, and a reviewer
re-running does not require a fresh authorization. Freshness is carried by transparency instead — the PR
shows the reason, who authorized it and when, alongside whatever the reviewer most recently found.

## What lands on the PR

`wp-finish-upsert-pr` posts ONE comment per PR (updated in place on every push) listing **every** defined
checklist as a checkbox — the ones whose reviewers ran *and* the ones that were skipped — each with a
sub-bullet naming the globs that matched, the files they matched, or how many changed files they missed.
**A skipped checklist is a normal, healthy outcome** and is shown as such; it is published so a reader can
tell "evaluated and not applicable" from "never wired up", and so nobody has to guess why a given reviewer
was involved. Below the roster, each reviewer that ran gets its full `output` verbatim.

Optional checklists are tagged `(optional)` on the roster, and one that **applied but was not run** gets
its own unchecked row — counted separately from the skipped ones and never with a ✅. "Nothing here
applied" and "someone decided not to look" are different claims, and a PR that declined every optional
review must not read as a fully-reviewed one.

## `summary.json` — the PR summary (you, the main agent, write this once)

```json
{
  "title": "concise PR title (imperative, no branch names)",
  "riskScore": 0,
  "riskLevel": "green | yellow | red",
  "summary": "5–10 sentence PR summary — what changed and why",
  "addressesIssues": [
    { "url": "https://github.com/<owner>/<repo>/issues/<n>", "closesIssue": true }
  ],
  "violations": ["pattern/architecture violations (empty array if none)"],
  "risks": ["notable risks (empty array if none)"],
  "filesToReview": ["paths a human should look at (empty array if none)"]
}
```

`addressesIssues` is REQUIRED — `[]` when the PR addresses no tracked issue. Each entry needs both
fields, with no default: `url` is the issue's absolute `https://` URL in any tracker (GitHub, Linear,
Jira), and `closesIssue` says whether merging should close it. The gate renders each entry into the PR
body, which is also the squash-commit body:

| `closesIssue` | rendered line | on merge |
|---|---|---|
| `true` | `Fixes <url>` | the issue is CLOSED; finish prints `⚠ Merging this PR will CLOSE <url> (closesIssue: true)` |
| `false` | `Part of <url>` | linked, left open — for a ticket more PRs are still owed on |

Keep closing keywords out of `summary`. Any `close/closes/closed`, `fix/fixes/fixed` or
`resolve/resolves/resolved` followed by `#N`, `owner/repo#N` or a URL that no `closesIssue: true` entry
backs REFUSES finish — "Partially fixes #N" still closes #N on GitHub, which is how a four-PR ticket got
closed by its first PR. Re-running finish re-renders the one block; it never appends a second.

Then run `pnpm wp-finish-upsert-pr <tracker> <number>`. It re-computes the matched checklists, requires a well-formed,
passing (or overridden, or author-fixed orange) verdict for each briefed checklist — its highest
`review-round<N>-<id>.json`, submitted through `wp-write-review` and unedited — verifies a reviewer subagent
ran for each, and
only then opens/updates the PR.

> Provenance is verified from Claude Code's own subagent records — it is not tamper-proof (a determined
> agent could forge a record), and outside a Claude Code session (plain terminal / CI) it can only warn,
> not verify. It raises the bar from "trust the model's word" to "deliberate, auditable forgery."

## `provenance.json` (the tooling writes this; you never do)

`wp-finish-upsert-pr` writes `provenance.json` beside it — the audit record of **how
the review was done**, as opposed to what it concluded. Per reviewer it links the verdict to the
transcript of the subagent that produced it, plus what that reviewer was *offered* (its instructions file,
the diff dir, its checklist doc) against what it demonstrably *read*, and its tool-call counts.

**Open this when auditing the review process itself** — e.g. "did the reviewer that passed this checklist
actually open the diff, or did it write a verdict having read nothing?" It is written on every finish,
including one that REFUSES for a missing reviewer, and copied to `old-provenance.json` beside
`old-summary.json` when a PR summary is consumed.

Never author or edit it. A reviewer subagent physically cannot know its own transcript path — the
environment exposes the *parent* session id and no agent id — so any AI-written link would be invented.
Every path in the file is derived by the tooling from Claude Code's own artifacts.

> The linked transcripts are a **wasting asset**: Claude Code deletes them after `cleanupPeriodDays`
> (default 30). `transcriptsExpireOn` records when the first link goes dead. The counters recorded
> alongside (`readDiff`, `readDoc`, `toolCallCount`, `offRepoSearches`) stay accurate forever, so an
> expired transcript costs you the raw conversation, not the finding.

### Review identity

New `summary.json` and `review-round<N>-<id>.json` files require non-empty string fields `agent` and `model`.
Use your harness (`claude` or `codex`) and readable model name (for example `opus` or `sonnet`).
Use the literal `unknown` when a value is unavailable; never guess or inherit the parent reviewer’s model.
These self-reported labels appear in the PR dashboard and each checklist review comment; they do not
replace independent harness provenance. Existing published reviews are not backfilled.

## Recovering an existing PR after checkout consolidation

Use `pnpm wp-recover-review --from <original-review-directory> --pr <number>` to validate a published historical review in another checkout or an extracted archive. Its default is a read-only dry run; `--apply` performs the validated tool-owned restoration. The source must be the original directory for this feature identity and contain the published PR body and stage contexts, receipt, verdicts/provenance, original diff/instructions and ORANGE author fixes. The source PR URL and published head must match the live open PR. Required contexts, manifest, combined/per-file diffs and every frozen-roster instructions file are validated before writes. Each artifact keeps its own SHA and must lie on the reviewed-to-published ancestry chain; later author-fix artifacts are not relabeled as the original review. The original scope is independently recomputed from immutable reviewed Git objects and the checklist configuration at that SHA, then compared to recorded canonical scope hashes. Conflicting destination files, symlinks, invalid hashes or incomplete required rosters refuse recovery.

This command preserves original reviewer identities, historical reviewed SHA, frozen roster, rounds and fixes. It does not create a review or reset an exhausted cap. Original context/diff/instructions are retained under recovered-original-state, preserving any current generated metadata. Original verdict/provenance bytes remain unchanged; only the active receipt's current-build fields are invalidated, with its original bytes preserved separately and a recovery audit manifest. Then run the normal `pnpm wp-review-upsert-pr <tracker> <number>` to build current source; historical build approval is never reused. Do not manually copy records or re-spawn exhausted reviewers. Recovery requires exclusive ownership of the target workflow; if interrupted, rerun the same recovery command before any gate.

## Explicit structured visual evidence

A checklist may select `"evidenceContract": "visual-v1"` in either design or PR configuration.
This requires a captured LIVE issue body AND all comments plus exhaustive expected reference/page scope
in `visual-scope.json` beside that stage's anchor. Generated reviewer instructions freeze this scope
and print the required `visualEvidence` schema. GREEN/YELLOW refuses missing browser/mobile pairs,
source-only/truncated reads, missing full-shell actual render provenance, source/scope/hash mismatches
and silently omitted design/theme decisions. Original approved HTML and retained rendered images both
remain accessible and hash-verified. Reviewers still judge pixels, complete live-source coverage and
human approval legitimacy; metadata cannot do that.

Design finish carries the immutable resolved visual scope into the implementation briefing. Existing
ORANGE author fixes stay author-only, not independently recertified; no extra round is introduced.
Nonvisual tasks require an explicit reviewer rationale and a scope containing no approved visual pages.
Historical incident references stay classified as context with a reason rather than silently disappearing.

The public `new ReviewVerdictHash().canonical(verdict)` exported by `@webpieces/rules-config` owns the
evidence-inclusive provenance hash. External recovery consumers must reuse it rather than retaining
a local five-field hash. See the installed `VisualReviewScope` and `VisualReviewEvidence` declarations
for the exact machine-readable fields.
