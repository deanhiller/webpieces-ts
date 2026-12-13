# Hook and worktree experiment authority

Research checked 2026-12-13 against installed Codex CLI0.177.3 and Claude Code2.1.346.
Managed hook registrations and existing command bytes are unchanged by this feature.
The primary agent upgrades the main installation/managed registrations; a linked worktree may have
its own frozen install at the same pinned release. Local TypeScript source tests exercise new owners;
an installed bin before publish does not exercise unreleased source.

| Boundary | Claude Code | Codex |
| --- | --- | --- |
| Registration source | Project settings/hooks can load from original/main project | Trusted linked project layers can load main `.codex` hooks |
| Binary | Existing registered shim resolves installed `@webpieces` bin | Same release boundary; registration path does not establish target policy |
| Payload directory | Hook JSON `cwd` follows active worktree; `CLAUDE_PROJECT_DIR` can remain original | Common hook JSON `cwd` is session directory; command hooks run at session cwd |
| Actual target | File target, or leading literal shell `cd`/`pushd` | Same EffectiveTree/TargetTree resolver |
| Config for new experiments | Target worktree's own `webpieces.config.json` | Same target policy, including redirected shell work |
| State | Target tree `.webpieces`; work association in Git common config | Same; actual harness identities remain distinct |

The source path is `agent-workflow-rules/src/adapters/hook-core.ts` (payload cwd preferred), then
`core/runner.ts` and `TargetExperimentPolicy`, with config discovery in
`rules-config/src/config-file.ts`. Existing `hook-runtime/src/core/effective-tree.ts` distinguishes:

- `shellCwd`: hook payload's starting directory.
- `effectiveCwd`: directory after the command's leading literal `cd`/`pushd`.
- `root`: actual target Git worktree.
- `governedRoot`: existing configuration owner walked up from the payload directory.
- `mainRoot`: primary clone/install authority from Git common directory.

Those fields remain distinct. Only the new experiment start-work settings explicitly follow the
target config, matching a CLI invoked from that target. Existing unrelated rule/exclusion authority
is not silently moved to every target. Config repair remains writable even if target config is
invalid. A missing target config cannot borrow main's active experiment. Worktree identity uses
Git's common-dir association, never directory nesting. Diagnostics print actual config path,
original branch, state directory, capacities and separately advancing pool limits/counters.

Official [Claude worktree documentation](https://code.claude.com/docs/en/worktrees) and
[hook reference](https://code.claude.com/docs/en/hooks) describe original-project registration paths
versus active payload cwd. The [Codex hooks reference](https://learn.chatgpt.com/docs/hooks)
documents main-checkout project layers, session cwd and subagent identity fields. The historical
[upstream worktree hook report](https://github.com/openai/codex/issues/23996) remains supporting
history, not a source of authority to bypass a guard.

Newer Desktop environment-setup support includes `CODEX_SOURCE_TREE_PATH` and
`CODEX_WORKTREE_PATH` in the installed app; the setup editor uses the latter. This confirms setup
support, not delivery to every command hook/subagent. The current CLI session had neither set.
The [local environment lifecycle](https://learn.chatgpt.com/docs/environments/local-environment)
and [Desktop user report](https://github.com/openai/codex/issues/45508) should be read at that scope.
No universal hook/subagent worktree-root environment variable has been established here.

Native `spawn_agent` in the actual session still has no cwd/worktree selector. CLI `--worktree`
support does not change that API. Keep the existing real shared-tree guard. The supported transport
is a genuine top-level session rooted with `codex exec --cd <registered-worktree>`, as used for this
source owner; ordinary reviewer subagents remain distinct actual contexts in the rooted session.
No foreground desktop activation or live consumer trust experiment was required by these source tests.

`wp-start-work --worktree` creates the target from `origin/main`; local or uncommitted primary
configuration edits do not propagate there. Before writing a new phase/receipt/work association,
start-work reloads the actual target configuration and compares only active new experimental
behavior and selected design limits/capacity with the caller's requested policy. A mismatch names both config
paths, target branch and inherited base, preserves the created empty branch/worktree, and writes no
new work record. Upgrade the primary installation first; configure the actual target file to the
intended policy, or commit/sync that policy before creation. Retry from the preserved target without
`--worktree`; use `--adopt` only when adopting existing implementation commits. Inactive or nonmatching experiments create no new comparison gate; equivalent active global/exact
selectors use the target policy. No unrelated primary rules are copied into a target. Subsequent hooks and CLI commands use that target's actual policy.
