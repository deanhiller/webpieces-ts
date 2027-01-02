# The build daemon contract (`wp-buildd`, #1495)

The source of truth is `build-daemon-protocol.ts` — one file, every message a class. This page is the short
version. Every message has a feature test in `build-daemon.spec.ts` ("the contract: one feature test per
message").

**Transport.** `~/.webpieces/buildd.sock`, a unix socket. One JSON object per line. Only
`BuildDaemonClient` talks to it: every `wp-*` build path goes through `BuildAffected`, which goes
through that client; `wp-build-queue` asks it for `status` and sends `prioritize`; and deploy / terraform
work joins through the PUBLIC `BuildDaemonQueue` (#1504, exported from `@webpieces/pr-gate`), which wraps it.

| direction | message | fields |
|---|---|---|
| client → daemon | `hello` | `protocol`, `version` — the first line on every connection |
| daemon → client | `hello` | `protocol`, `version`, `upgrade` — `upgrade.latest` only when the client is OLDER |
| client → daemon | `acquire` | `id`, `repo` (MAIN repo root), `ticket`, `pid`, `stage`, `tree`, `branch`, `hotfix`, `enqueuedMs`, `running`, `startedMs`, `preemptions`, (#1504) `kind`, `weight`, `rejectable`, (#1508) `priority` and (#1584) `attested` — see below |
| daemon → client | `wait` | `id`, `position`, `length`, `reason` — sent again whenever it changes |
| daemon → client | `admit` | `id` — start (or re-start) the build now |
| daemon → client | `preempt` | `id`, `reason` — stop the build now; it stays in line, at the front. Only ever sent to kind `build` — at the kill mark, and (#1584) to make room for a HOTFIX |
| daemon → client | `reject` | (#1504, #1508) `id`, `reason` — refused at admission: used memory is at or above the deploy admit mark. Only sent for a `rejectable` NORMAL deploy — a build is never refused |
| client → daemon | `prioritize` | (#1508) `id` (or a unique prefix of a WAITING entry), `level` (`NORMAL` \| `HIGH` \| `EMERGENCY` \| (#1584) `HOTFIX` — HOTFIX only for an entry whose own `branch` carries `/hotfix/`), (#1584) `attested` — who asked (`human` \| `agent` \| '') |
| daemon → client | `prioritize` | `id` (the full id), `level` (now in effect), `error` — why nothing changed, '' when it did — and (#1584) `attested`. A #1504 numeric message (no `level`) gets an `error` |
| client → daemon | `release` | `id` — the build ended |
| daemon → client | `release` | `id`, `peakMb` — the observed process-tree peak, for the ledger |
| client → daemon | `status` | — |
| daemon → client | `status` | `text` — the rendered `wp-build-queue` view |
| daemon → daemon | `takeover` | `version`; the reply carries `accepted` — a NEWER daemon asks the running one to hand over |

**Kinds, slots, priority and deploy rejection (#1504, #1508).** Every field is optional, so a 0.4.1030 client and daemon keep
working with this release in either direction.

| `acquire` field | absent (an older client) | meaning |
|---|---|---|
| `kind` | `build` | `build` \| `deploy` \| `terraform`. Only a `build` is ever pre-empted, and only a `deploy` is ever refused; any other kind — including one this release does not know — is never stopped and never refused, only queued. |
| `weight` | the kind's price: `deploy` 2, else 1 | slots it occupies in admission (`maxConcurrentBuilds` counts slots) and in the status view. The head of the line waits until its whole weight fits; with nothing running it is admitted whatever its weight. |
| `rejectable` | `false` — never refused | true only on a client's FIRST `acquire`, from a client that understands `reject`; a re-announce after a daemon restart sends false, because that work was already in line. |
| `priority` | `NORMAL` | (#1508) `NORMAL` \| `HIGH` \| `EMERGENCY` — HIGH is open to any caller (#1516). EMERGENCY is a HUMAN's word: `wp-build`, the gate commands and `wp-build-queue --priority <id> EMERGENCY` ask "are you a human?" on the terminal first, and refuse without the exact answer `human` or without a terminal. The public `QueuedWorkRequest` NEVER prompts — a consumer's CLI that offers EMERGENCY asks its own human before passing it. EMERGENCY ledger rows and the alert record `attested=human`. HIGH goes to the front of the line and a HIGH deploy is never refused, but it still waits for memory and slots. EMERGENCY is admitted at once whatever the band or slots, is never refused or pre-empted, and raises a desktop alert. (#1584) `HOTFIX` is open to any caller with no prompt, but only for work on a branch with the exact `/hotfix/` segment: `wp-build`, the gate commands and `QueuedWorkRequest` refuse it from any other checkout, the daemon refuses a `prioritize` to HOTFIX for an entry on any other branch, and an `acquire` carrying HOTFIX from any other branch is read as NORMAL. A HOTFIX is admitted at once whatever the band; when its weight does not fit the free slots the daemon pre-empts running builds, the newest first, until it does (or none is left — it is admitted anyway). It is never refused or pre-empted itself, and raises a desktop alert naming who asked and what it stopped. |
| `attested` | '' | (#1584) who asked for the level: `human` for an EMERGENCY (typed at the prompt); for a HOTFIX `agent` when an AI harness ran the command, else `human`; '' for NORMAL and HIGH. The same word the ledger's `attested=` records. |

A build is never refused (#1508): it only waits for memory and slots. A new NORMAL `deploy` is refused when used
memory is at or above `deployAdmitMarkGb` (`~/.webpieces/config.json`, default the resume mark) — the next deploy
carries its changes too. Terraform is never refused. The waiting line is ordered by each entry's `priority=` (lower
first, FIFO among equals): -1 for EMERGENCY and HOTFIX, 0 for HIGH, else 1 for a pre-empted build, 2 for a hotfix, then 10
per place in `kindPriority` (default `build`, `terraform`, `deploy`) plus 5 for a repo NOT in `priorityRepos`. A
level set by hand with `prioritize` lives in the daemon only: a daemon restart or upgrade drops it. Order only
decides who starts next — it never pre-empts or stops anything running; only an admitted HOTFIX does, for its slots.
Past the kill mark the daemon pre-empts the newest build that is not EMERGENCY or HOTFIX; a deploy, terraform, an
EMERGENCY and a HOTFIX are never pre-empted.

**Rules that keep it frozen.**

1. Fields are only ever ADDED, and every added field is optional. A reader ignores a field it does not
   know and a message type it does not know; a missing field reads as its empty value.
2. `protocol` is bumped only for a BREAKING change, and a daemon keeps serving every older protocol.
3. Priority lanes are derived by the daemon from `repo` and `~/.webpieces/config.json`; the one field that moves
   work is the human-set `priority` level (#1508).
4. Stateless: everything the daemon knows, its clients told it. After a restart or an upgrade each client
   reconnects and re-announces (`running: true` with its `startedMs`, or still waiting since `enqueuedMs`).
5. One daemon: `~/.webpieces/buildd.lock` holds `{pid, version, startedMs}`; the socket bind is the second
   guard. A newer daemon takes over with `takeover`; an older one never replaces a newer one.
6. If no daemon can be started or reached, a waiting build FAILS. It never runs unqueued.
