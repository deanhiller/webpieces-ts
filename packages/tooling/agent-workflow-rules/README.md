# @webpieces/agent-workflow-rules

Workflow guard policy and hook installation for AI coding agents, contributed independently to the shared hook runtime.

## In Scope

- Branch creation, branch state and PR lifecycle rule registration, plus fixed Bash guards.
- Guard pipeline, logging, main-sync refresh and version synchronization.
- Codex shared-tree protection, read parity enforcement and review identity stamping.
- `wp-ai-guards-hook`, hook installation, shim renderers and upgrade commands.
- Guard golden fixtures and L0 shell regression tests.

## Out of Scope

- Source rule implementations and their registry (ai-hook-rules).
- Generic protocol and rule evaluation (hook-runtime).
- Git/worktree primitives and state paths (repo-workflow-core and tooling-common).
- Generic config loading and validation (rules-config), PR orchestration (pr-gate), and aggregate packaging (nx-webpieces-rules).

The public source and guard hooks keep their existing binary names. Import shared rule contracts from `@webpieces/hook-runtime`, pure schema/value contracts from `@webpieces/rules-sdk` and concrete configuration types from their owner package, and errors from `@webpieces/tooling-common`. Workflow APIs previously imported from `ai-hook-rules` now belong to `agent-workflow-rules`. OpenClaw composition is provided by the umbrella package.

The committed dispatcher is upgraded from the installed published release; this extraction does not regenerate it from unreleased source.

This pack owns its concrete policy schemas, mode enums, optional tuning, and reviewed seeds. Workflow rule/field retirements and keyless safeguard metadata are published by the workflow owner.

## Reviewer submissions from linked worktrees

The guards hook writes the one-use reviewer identity stamp in the command's effective tree,
using the same leading `cd`/`pushd` resolver as the Bash guards. Session and agent identity
still come from the genuine hook payload. Submit with a literal absolute path:

```sh
cd '/absolute/reviewed-worktree' && pnpm wp-write-review --checklist checklist-id --file /absolute/verdict.json
```

A native Codex CLI 0.160.0 capture on 2026-10-03 showed that `exec_command` with
`cmd: "pwd"` and `workdir: "/private/tmp/wp-1105-probe/target"` executes in the target,
but PreToolUse receives `cwd: "/private/tmp/wp-1105-probe/session"` and
`tool_input: {"command": "pwd"}`. The execution workdir is absent. The captured envelope
is in `src/adapters/__fixtures__/codex-workdir-pre-tool-use.json`. `workdir` alone cannot
route a stamp; use the leading `cd` form even when also setting the tool's `workdir`.
[Official hook documentation](https://learn.chatgpt.com/docs/hooks) likewise defines
`cwd` as the session directory and normalizes unified exec to `Bash`.

On a missing/expired stamp, `wp-write-review` names the submission cwd and expected
worktree stamp path. Check hook delivery and tree selection before reinstalling hooks.
Never copy stamps between trees or substitute coordinator identity. This source change
takes effect in consumers after publication and upgrade of `@webpieces/agent-workflow-rules`.

## Rolling out design phases on an existing repository

`work-phase-guard` is an explicit policy of this pack, independent of
`commands.start-work` and the PR build/review gates. After installing the release
that owns this schema, add this entry to this pack's file declared in `rulePacks`:

```json
"work-phase-guard": {
  "mode": "ON",
  "turnOffRuleUntilEpoch": 0,
  "turnOffRuleWhileOnBranch": null,
  "unregisteredWork": "ALLOW"
}
```

Choose `ALLOW` for a prospective rollout: existing unregistered feature work can
continue without synthesized work, design or review records. New branches still
start through `wp-start-work` when start-work is enabled. Registered DESIGN and
DESIGN_REVIEW work still blocks code edits. This choice applies to unregistered
work, not to a broken association referencing a missing record, or to reserved
merge/backup branch names.

Choose `BLOCK` when every original feature branch must be registered. On an
original branch already in flight, use its actual ticket, branch and kind:

```sh
pnpm wp-start-work gh 123 \
  --branch dean/123-feature \
  --kind feature --adopt
```

Adoption records the explicit migration to IMPLEMENT, or joins the ticket's
existing phase. It preserves existing records and review provenance. It does not
create design approvals or replay PR reviews. Do not adopt a Squash/PreMerge/wp
branch: those names belong to the merge tooling.

Sanctioned update and PR merges carry the original ticket to the temporary
branch and preserve it at finish. Already-stranded conflict merges from an older
release resolve the original association read-only while the guard remains ON.
Recovery requires the latest staged run's marker and hash record to agree with
the original, backup and Squash refs, plus git's ORIG_HEAD and squash state.
Stale, mismatched, malformed and suffix-only contexts are refused. The original
record still decides the phase, so a DESIGN merge cannot become IMPLEMENT.

For deliberate rollback or an unrecoverable local merge context, set only this
rule's `mode` to `OFF` in its owner file. That file remains editable even when the
guard or config validation blocks source edits. Complete the sanctioned merge
using its recorded command, then restore `ON`. Keep `commands.start-work`,
`commands.pr-gate`, required reviewers and build settings unchanged. The
work-record write guard remains active while start-work is enabled.

Publish the source/schema first, install the released package, then add the new
owner entry. Adding it while an older validator is running produces an unknown
rule error; remove the premature entry until the fixed release is installed.
Each client chooses its own rollout and reviewer policy. No consumer pins or
live policy are changed by this source correction.
