# Design checklist: release lag and backwards compatibility

This is a DESIGN checklist (`commands.start-work.checklists`, reviewed by `pnpm wp-review-design`). You are
reviewing a PLAN — `design.json` and the files and projects it says it will change — before any code is
written. The cheapest moment to catch the two mistakes below is now: once the code exists, each one costs a
red PR review and a rewrite.

Judge the design against both questions. Cite the design's own words in `output`.

## 1. Does the plan ship a config key and its read path in the same PR?

This repo runs the PUBLISHED `@webpieces/*` packages, one release behind the source
(`.claude/rules/published-vs-local-source.md`). The running validator therefore does not know a key that
this PR adds, and a `webpieces.config.json` entry for it would be rejected as unknown — blocking every Bash
and Edit in the repo.

- 🔴 The design adds a rule, a `commands.*` block or any new config key AND edits this repo's
  `webpieces.config.json` to use it. Name the split: the source PR ships first, and a follow-up PR adds the
  live config entry after the release.
- 🔴 The design's test plan proves the feature by running a `wp-*` bin, a hook or an nx executor in this
  repo. Those run the published copy and cannot see the change; the proof is the package's own vitest
  suite (`RepoConfigFixture` for a config the live file does not have yet).
- 🟢 The design names the follow-up PR, or needs no new key.

## 2. Does the plan keep an old spelling alive?

`.claude/rules/no-backwards-compat.md`: when a webpieces surface changes, the old spelling stops compiling
and the error names the new one.

- 🔴 The design keeps the old API, option, flag or config key "for compatibility", adds an optional
  parameter or overload so existing callers keep compiling, adds a `?? legacyKey` fallback, or marks
  something `@deprecated` instead of deleting it. Name what should be deleted instead.
- 🔴 The design renames or retires a config key without saying where the retirement is recorded
  (`RETIRED_CONFIG_KEYS`) and that the old shape is rejected with an error naming the new one.
- 🔴 The design adds a rule whose read path supplies a default that lets an unconfigured rule run
  (`.claude/rules/no-rule-defaults.md`).
- 🟢 Every changed surface has one spelling after the change, and the design says which call sites,
  barrels and docs are migrated in the same PR.

## Not this checklist's job

Whether the design is a good idea, whether its list of files is complete (it is best effort by design),
or code style. Say nothing about those.
