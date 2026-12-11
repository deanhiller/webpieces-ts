# Webpieces design review — the DESIGN phase of a piece of work

This applies only when `commands.start-work.maxDesignRounds` is `≥ 1` in `webpieces.config.json`. At `0`
there is no design phase, and nothing below runs.

## Repository scope

Confirm the repository targeted by the command before changing policy. A validation refusal's
absolute target repository and config path identify only that checkout; another repository's valid
configuration is unaffected. If the target is unintended, return to the intended checkout instead of
editing its config. If it is stale, current main may already contain the policy: use the supported
repository recovery/synchronization workflow before inventing another config change. Validation
remains enforced; recovery is not a bypass.

Choose policy in the target repository's owning primary checkout. A worktree agent coordinates policy
changes with its owning coordinator. Do not copy another repository's policy or disable design review
automatically. Client design review uses the client's installed Webpieces tooling and its own config;
it requires no upstream Webpieces source checkout.

## The lifecycle

| phase | how you get there | what is allowed |
|---|---|---|
| DESIGN | `pnpm wp-start-work <tracker> <number> --branch <name> --kind bug\|feature` | writing the design; code edits are refused |
| DESIGN_REVIEW | `pnpm wp-review-design <tracker> <number>` briefed reviewers | reviewing the design; code edits are refused |
| IMPLEMENT | `wp-review-design` skipped the review, or `pnpm wp-finish-design <tracker> <number>` | everything |

`work-phase-guard` holds the lock. It reads the phase from the work record in the repository's shared
`.git/config`, so a joined helper in another worktree is held by the same phase. The design directory
(the one `wp-start-work` prints, including its `spike/` directory for throwaway experiments) stays
writable in every phase. A hand-written `git config` of the record (`wpwork.*`, `branch.<b>.wpTicket`) is
refused by `work-phase-bash-guard`; reading it (`git config --get-regexp wpwork`) is fine.

## 1. Write `design.json`

`wp-start-work` prints its path and its shape. `filesToChange` and `projectsToChange` say which files and
nx projects you EXPECT to change; a project counts as one file and matches design checklists as
`<its directory>/**` (from `architecture/dependencies.json`). The lists are best effort: nothing later
checks your diff against them.

## 2. `pnpm wp-review-design <tracker> <number>`

- Fewer declared paths than `commands.start-work.designReviewMinFiles`, no required design checklist
  matching them, or `reviewerAgents: 0` → no review: the work moves to IMPLEMENT and `design.md` is
  written.
- Otherwise it briefs every required checklist in `commands.start-work.checklists` whose `patterns` match
  a declared path, writes one instructions file per checklist beside the design, and prints how many
  reviewer subagents to spawn. Each reviewer submits with
  `pnpm wp-write-review --checklist <id> --stage design`.

Re-run it after a round: it reports owed verdicts, asks you to revise `design.json` after a red, then
to record the fixes with `pnpm wp-write-review-fixes --stage design`, and re-briefs ONLY the red
checklists — up to `maxDesignRounds` rounds. The final round has no red: a must-fix finding there is
orange, and it never blocks.

## 3. `pnpm wp-finish-design <tracker> <number>`

It checks every verdict came through `wp-write-review` unedited, refuses while a red has a round left,
and otherwise renders `design.md` (the design, the declared paths and the verdicts), moves the work to
IMPLEMENT, and prints any orange finding to apply while you implement.

## The ticket gets the design

webpieces never calls a ticketing system. Both commands end by printing one instruction: update your
ticket in your ticketing system with the design in `design.md`. That is how the design outlives the branch.

## The audit trail

Every transition is one line in this tree's `work-phases.log` (beside its build logs), stamped `cfg=` with the
`commands.start-work` settings it was decided under: START / JOIN (`wp-start-work`), DESIGN_SKIPPED,
DESIGN_REVIEW (per round briefed), DESIGN_VERDICTS (per round judged), and IMPLEMENT.
