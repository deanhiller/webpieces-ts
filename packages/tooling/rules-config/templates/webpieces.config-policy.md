# webpieces.config.json — how upgrades work (read this before you edit the file)

> Written by `wp-install-ai-hooks`. Do not hand-edit; edit the template in `@webpieces/rules-config`.

## The one rule

**webpieces.config.json is never released backwards-compatible.** When a config key moves, is renamed,
or is removed, the loader **rejects** the old shape and hands you an error naming the destination:

```
[commands] "upsertPr" is a RETIRED webpieces.config.json key. It moved to
"commands.guardHints.prCreationOrPush". Move the value to "guardHints": { "prCreationOrPush": <value> }
inside the same "commands" section, then delete "upsertPr".
```

That error IS the migration. Apply the edit it describes and re-run your command.

## Why it works this way

Every reader of this file is a coding agent. The config is validated on startup, you are handed the exact
edit, and you apply it in one pass — so upgrades are seamless **without** webpieces shipping a
compatibility layer for every old shape.

The alternative — quietly accepting both shapes — is worse than it looks. Two accepted shapes mean two code
paths, two sets of defaults and two sets of error messages to keep honest forever. Worse, an accepted shape
is **never migrated**: nothing ever forces the edit, so the dead shape lives in the config indefinitely and
the compatibility code can never be deleted.

## You cannot get stuck

A rejected config is always repairable from inside the failure:

- **Editing `webpieces.config.json` is always allowed**, even while the config is invalid.
- **`pnpm install` is always allowed** (installer bypass).

## What to do when the config fails to load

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

For an intended, current target, **edit the config files named by the errors and apply every error
literally.** Editing `webpieces.config.json` and declared files under `.webpieces-config/` is always
allowed, including while the config is invalid.

- **An UNKNOWN key: delete it.** A key the running validator has no schema for controls nothing — every
  code path that would read it is keyed off that schema — so leaving it is dead config that reads as live
  config to the next reader. When the key is RETIRED, deleting it is the *whole* fix.
  `pnpm wp-prune-unknown-config` strips every unknown key for you, and it is on the guard's cure allowlist,
  so it runs even while the invalid config is blocking everything else.
- **A RETIRED key with a destination: apply the move.** A rename carries its value over, so delete-and-move
  on is wrong there — the error tells you which case you are in.
- **A MACHINE-LOCAL setting does not belong in this file.** Those live in `~/.webpieces/config.json` under
  `experimental` — an optional file tracked by no repo, whose absence is the default behaviour.

**Do NOT run `pnpm install` for a validation error.** It cannot help: the guards only run once package.json
and node_modules already agree, so there is nothing out of date to install.

The one case that *is* a stale install — your pinned `@webpieces` being a release BEHIND this config, so the
running validator does not recognise a legitimately newer key — never reaches this banner. The
version-drift guard compares the pin against the installed version *before* the validator runs, and denies
every tool call with its own message and its own cure. So if you are reading a validation error, no drift
was detected.

## Documentation lives outside JSON

The first entry in `webpieces.config.json` must be exactly:

<!-- webpieces-disable no-state-paths-in-templates -- This example documents the exact required literal config value, not a resolved runtime state path. -->
```json
"webpiecesConfigJsonDocumentation": ".webpieces/instruct-ai/webpieces.config-policy.md"
```

This path is required and validated literally. The loader regenerates this guide before validating the
config, including when validation fails, so the link has a real destination on a fresh checkout.
`wp-install-ai-hooks` also writes it. Do not hand-edit the generated guide.

Inline `*Why` keys, including `upgradePolicyWhy`, are rejected at every config section.
Remove them from JSON. Keep repository-specific decisions in tracked Markdown in the repository;
put reusable config instructions in this guide's source template. Generated files are overwritten.

## The dev-deploy build: `commands.push-dev.buildCommand`

`wp-build-push-dev` first runs `commands.pr-gate.buildCommand` on your branch alone (the code rules judge it
against main, exactly as the PR gate will), then merges `origin/dev` into a throwaway branch, runs
`pnpm install`, and runs this command on the merged tree; `wp-finish-push-dev` publishes only the copy it
verified. It has NO default — which
build vouches for a dev publish is this repo's decision. The section is optional (a repo that never
publishes to a shared dev server needs none), but `wp-build-push-dev` refuses without it, and a present
`push-dev` section must carry a non-empty `buildCommand`:

```json
"commands": { "push-dev": { "buildCommand": "pnpm nx affected -t build test --base=origin/dev --head=HEAD" } }
```

Choose a command that **compiles and tests only** what differs from `origin/dev`, so it finishes in a minute
or two — and that runs **no code rules** (not an nx `ci` target, which runs `architecture:validate-code`).
The merged tree holds every other developer's published copy, so rules run there judge their code as your
change: one copy's oversized method would fail everybody else's publish. The rules already ran against main
in the first build.

## How work starts: `commands.start-work`

REQUIRED, with no default. A config without it fails to load and prints the entry to paste, seeded OFF:

```json
"commands": { "start-work": { "maxDesignRounds": 0 } }
```

`maxDesignRounds` is the one switch. **`0` = OFF**: every guard prints exactly what it printed before this
block existed, and `pnpm wp-start-work` is available but optional. **`≥ 1` = ON**:

- branches are created only by `pnpm wp-start-work <tracker> <number> --branch <name> --kind bug|feature`
  — `branch-creation-guard` refuses `git checkout -b`, `git switch -c/--create`, `git branch <name>`,
  `git branch -c/-C/--copy`, `git checkout --orphan` and `git worktree add -b`, and every guard that used
  to prescribe `git checkout -b … origin/main` prescribes `wp-start-work` instead (a `/hotfix/` branch and
  the `git branch <name> <sha>` restore stay open);
- a ticket is required (`none` is refused) — create it in your ticketing system first; webpieces never
  calls a ticketing system;
- the work starts in the DESIGN phase, and the number is the design-review round ceiling.

While ON these keys are required too: `designReviewMinFiles` (a design declaring this many files or more is
reviewed; `0` or `1` reviews every design), `reviewerAgents` (the most design-reviewer subagents per round),
and `prompts` with non-empty `common`, `bug` and `feature` (what `wp-start-work` prints: `common`, then the
one matching `--kind`). `checklists` is optional, the same shape as `commands.pr-gate.checklists`, and its
`patterns` match the files a design DECLARES:

```json
"commands": {
  "start-work": {
    "maxDesignRounds": 1,
    "designReviewMinFiles": 4,
    "reviewerAgents": 1,
    "prompts": {
      "common": "Before designing, read the responsibilities.md of every project you will touch.",
      "bug": "Reproduce the bug first and name the failing path.",
      "feature": "State the user-visible behaviour, including offline and on a slow network."
    },
    "checklists": []
  }
}
```

This is an explicit commands opt-in, not an `experimental.*` flag.

## Merge automation and existing authorization

`commands.pr-gate.mergeMode` controls only what `wp-finish-upsert-pr` does:

- `AUTO`: attempt to squash-merge; if necessary and available, queue GitHub auto-merge.
- `NONE`: publish/update the PR without attempting to merge it.

This setting does not require extra merge authorization and does not override user instructions.
When the user has requested landing, including through `$full-cycle` or `/full-cycle`, continue with
`pnpm wp-land-pr` after the required checks. That command works with either value. GitHub permissions
and merge requirements still apply.


## Explicit branch/global design and UX experiments

No new experiment activates on upgrade. `commands.start-work.experiment` is optional:
`{"mode":"ON","onWhileOnBranch":"exact/original-task-branch"}`. The selector is REQUIRED
when the block is present; `null` explicitly selects all attached Git branches. OFF wins over
both selectors. `maxDesignRounds` remains an explicit positive design budget while ON; the
existing seed of0 remains OFF. No glob or caller branch environment authorizes activation.

Both `commands.start-work.uxReview` and `commands.pr-gate.uxReview` accept that same
mode/selector plus explicit positive `reviewerAgents` and `maxReviewerRounds`. Assign only chosen
checklists with `reviewerPool:"ux"` and `reviewerAssignment:"dedicated"`. Independent visual repair
also selects the existing `repairAcceptance:"independent"` and `evidenceContract:"visual-v1"`.
Ordinary engineering reviewerAgents/maxReviewerRounds remain separate. Engineering1/UX1 contexts
with engineering1/UX2 rounds are supported without setting engineering capacity2. Follow the
generated required counts/caps and do not add optional reviewers in a required-only workflow.

Frozen pool counters count participating reviews, while event numbers only address immutable
files. GREEN engineering carries its original SHA/identity through UX-only repairs. OFF releases
only new experiment-specific gating and audits disabled/incomplete; it never asserts independent
acceptance, rewrites past failures or resets consumed counters on ON. Legacy frozen selections,
explicit-none, completed work and ordinary engineering/build gates retain their semantics.

Client scripts collect evidence; `pnpm wp-visual-evidence --help` exposes structure-only preflight.
It never writes inspected flags or reviewer verdicts. Public adoption examples and full hook/tree
boundaries: https://github.com/deanhiller/webpieces-ts/blob/main/docs/branch-ux-experiments.md and
https://github.com/deanhiller/webpieces-ts/blob/main/docs/client-visual-evidence.md .
