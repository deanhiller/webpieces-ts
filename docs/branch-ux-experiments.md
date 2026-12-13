# Branch experiments and separate UX reviewers

Install the supporting release before configuring these fields. They are optional client choices;
absence preserves the existing start-work and grouped-review behavior. No GUI policy activates on
upgrade. A visual contract, a dedicated reviewer, and a UX pool are separate choices.

Both `commands.start-work.experiment` and `uxReview` use the same explicit selector:

| Setting | Behavior |
| --- | --- |
| block absent | Existing behavior; no new experiment selected |
| `mode: "OFF"` | Experiment off, regardless of selector or positive budget |
| `mode: "ON", onWhileOnBranch: "dean/task"` | Only that exact original task branch |
| `mode: "ON", onWhileOnBranch: null` | Explicit global adoption on attached Git branches |
| selector absent, glob, empty, or detached HEAD | Invalid selector, or no activation |

These are case-sensitive exact strings, unlike checklist path patterns. The existing universal
`turnOffRuleWhileOnBranch` remains an exact string/null negative selector; its meaning is unchanged.
The original branch comes from Git HEAD and the sanctioned work record, never `GITHUB_HEAD_REF`,
`WEBPIECES_BRANCH`, or a caller's claimed fork branch. A detached CI checkout does not activate a
positive experiment. Ordinary build/engineering policy still applies.

Example additions to an existing client configuration (keep its other required fields):

```json
{
  "commands": {
    "start-work": {
      "maxDesignRounds": 1,
      "designReviewMinFiles": 1,
      "reviewerAgents": 1,
      "prompts": {
        "common": "Read package responsibilities and the ticket.",
        "bug": "Reproduce the observed failure.",
        "feature": "Describe observable acceptance."
      },
      "experiment": {
        "mode": "ON",
        "onWhileOnBranch": "dean/task"
      },
      "uxReview": {
        "mode": "ON",
        "onWhileOnBranch": "dean/task",
        "reviewerAgents": 1,
        "maxReviewerRounds": 2
      },
      "checklists": [
        {
          "id": "engineering",
          "doc": ".claude/review/engineering.md",
          "required": true
        },
        {
          "id": "ux",
          "doc": ".claude/review/ux.md",
          "required": true,
          "reviewerPool": "ux",
          "reviewerAssignment": "dedicated",
          "repairAcceptance": "independent",
          "evidenceContract": "visual-v1"
        }
      ]
    },
    "pr-gate": {
      "mode": "ON",
      "buildCommand": "pnpm test",
      "mergeMode": "NONE",
      "reviewerAgents": 1,
      "maxReviewerRounds": 1,
      "uxReview": {
        "mode": "ON",
        "onWhileOnBranch": "dean/task",
        "reviewerAgents": 1,
        "maxReviewerRounds": 2
      },
      "checklists": [
        {
          "id": "engineering",
          "doc": ".claude/review/engineering.md",
          "required": true
        },
        {
          "id": "ux",
          "doc": ".claude/review/ux.md",
          "required": true,
          "reviewerPool": "ux",
          "reviewerAssignment": "dedicated",
          "repairAcceptance": "independent",
          "evidenceContract": "visual-v1"
        }
      ]
    }
  }
}
```

`start-work.experiment` bounds the design phase, including the meaning of positive
`maxDesignRounds`. `maxDesignRounds: 0` still disables design; experiment ON requires a positive
budget. The prospective `wp-start-work --branch` is selected before creation even when invoked on
main. Sanctioned start/update/Squash association retains the original task branch. A suffix alone
provides no authority. Unselected branches keep ordinary engineering review and omit only checklists
explicitly assigned to this UX experiment. Use `null` rather than a wildcard for global adoption.

Each stage has its own UX budget: design UX rounds never spend PR UX rounds. Engineering settings
retain their meaning. In the example, each stage requires **two actual reviewer contexts**: one
engineering plus one UX, with independent capacities of one each. Several ordinary engineering
checklists can share their engineering context. Each dedicated UX checklist needs a separate context;
combine related checks in one document if they should use one reviewer. Two required UX checklists
with UX capacity one refuse before the build. Optional checklists remain optional and never authorize
additional capacity. Follow the generated required roster exactly; never add optional reviewers in
an unattended required-only run.

Engineering `reviewerAgents: 0` can leave a selected UX-only review active: UX still briefs, enforces
its own required identity/evidence, and advances only its own counter. An unmatched ordinary
checklist cannot suppress that UX review. A matched required engineering checklist with zero
engineering capacity is a configuration conflict; its error names the target config, original branch,
stage and pool limits. Without a selected UX pool, legacy zero-capacity suppression is unchanged.

The author, engineering reviewer and UX reviewer must be different actual harness contexts.
Names, model labels, verdict counts and terminal labels do not establish this. The existing hook
stamps and provenance enforce actual identity. One reviewer can submit several engineering verdicts;
that remains one context. Selected `dedicated`/`independent` semantics are the existing visual-v1
mechanism, not another review system. UX assignment alone requires dedicated separation; choosing
independent repair additionally requires visual-v1. Omitting these options on ordinary checklists
preserves their existing engineering behavior.

Receipts freeze the original pool assignments, capacities, finite limits and separately advancing
counters. Round-numbered filenames are immutable review **events**, not either pool's counter.
Engineering GREEN at engineering round1/limit1 keeps its original SHA/identity while UX RED can
advance UX round1 to round2/limit2 after committed remediation and `wp-write-review-fixes`.
Only participating pools advance. An unresolved engineering finding never borrows UX rounds.
Submission uses the checklist's pool counter for final-round colors. Final independent ORANGE is
incomplete, even after author repair; no author certification or extra review round can close it.
Source and input changes still require the normal build and honest current evidence; carried GREEN
is historical evidence, not a claim that a reviewer saw later changes.

Set the original experiment block's `mode` to `OFF` when it is not working. For a new pool experiment,
this releases UX blocking even with pending/RED/ORANGE UX findings; ordinary engineering/build gates
remain. For a new design experiment, `wp-finish-design` records DESIGN_DISABLED/incomplete and allows
implementation edits while OFF. ON resumes the original design requirements and counters. A design UX-only OFF records DESIGN_UX_DISABLED after its engineering design requirements complete;
implementation edits are allowed while that UX pool is OFF. ON resumes the original UX findings and
consumed counters. The audit retains original contracts, failures, prior verdicts and provenance, and states
`independentlyAccepted: false`. Publication must disclose that status. Changing/deleting a selector
is not OFF and cannot silently discard an in-progress frozen requirement. Setting ON again resumes
original consumed counters and findings; it never resets round1 or raises frozen limits. These
experimental deactivations do not weaken legitimate legacy1552 frozen contracts, explicit-none,
completed work or historical opt-out handling.

See [client evidence preparation](client-visual-evidence.md) and
[hook and worktree authority](hook-worktree-experiments.md).
