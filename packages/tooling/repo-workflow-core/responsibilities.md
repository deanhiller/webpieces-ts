# Responsibilities — repo-workflow-core

Repository mechanics shared by workflow guards and PR gate: sync state, merged-branch classification, worktree discovery/locks, branch identity and reaping, and identity stamps.

## In Scope

- The work record (`WorkRecordService`, #1529): `[wpwork "<ticket>"]` + `branch.<b>.wpTicket` in the common `.git/config`, written through `GitProcessApi`, read from the file with zero processes.

- Original task-branch association and phase vocabulary, including explicit disabled/incomplete design states; policy decisions remain in the workflow/PR owners.

## Out of Scope

Hook policy, reviewer/checklist models, gate tokens, build ledgers, home configuration, and orphan sweeps stay with their existing owners.
