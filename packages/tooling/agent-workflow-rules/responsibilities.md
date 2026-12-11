# Responsibilities — agent-workflow-rules

Workflow guard policy and hook installation for AI coding agents, contributed independently to the shared hook runtime.

## In Scope

- Branch creation, branch state and PR lifecycle rule registration, plus fixed Bash guards.
- The DESIGN-phase lock (#1529): `work-phase-guard` (keyless file rule) and `work-phase-bash-guard`, constructed only while `commands.start-work.maxDesignRounds ≥ 1`, reading the work record from `.git/config` with no git process.
- Guard pipeline, logging, main-sync refresh and version synchronization.
- Codex shared-tree protection, read parity enforcement and review identity stamping.
- `wp-ai-guards-hook`, hook installation, shim renderers and upgrade commands.
- Guard golden fixtures and L0 shell regression tests.

## Out of Scope

- Source rule implementations and their registry (ai-hook-rules).
- Generic protocol and rule evaluation (hook-runtime).
- Git/worktree primitives and state paths (repo-workflow-core and tooling-common).
- Generic config loading and validation (rules-config), PR orchestration (pr-gate), and aggregate packaging (nx-webpieces-rules).

This pack owns its concrete policy schemas, mode enums, optional tuning, and reviewed seeds. Workflow rule/field retirements and keyless safeguard metadata are published by the workflow owner.
