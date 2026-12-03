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
| client → daemon | `acquire` | `id`, `repo` (MAIN repo root), `ticket`, `pid`, `stage`, `tree`, `branch`, `hotfix`, `enqueuedMs`, `running`, `startedMs`, `preemptions`, and (#1504) `kind`, `weight`, `rejectable` — see below |
| daemon → client | `wait` | `id`, `position`, `length`, `reason` — sent again whenever it changes |
| daemon → client | `admit` | `id` — start (or re-start) the build now |
| daemon → client | `preempt` | `id`, `reason` — stop the build now; it stays in line, at the front. Only ever sent to kind `build` |
| daemon → client | `reject` | (#1504) `id`, `reason` — refused at admission: `maxWaitingBuilds` builds already wait. Only sent for a `rejectable` build |
| client → daemon | `prioritize` | (#1504) `id` (or a unique prefix of a WAITING entry), `priority` (lower starts sooner), `first` (true: go to the very front) |
| daemon → client | `prioritize` | `id` (the full id), `priority` (now in effect), `first`, `error` — why nothing changed, '' when it did |
| client → daemon | `release` | `id` — the build ended |
| daemon → client | `release` | `id`, `peakMb` — the observed process-tree peak, for the ledger |
| client → daemon | `status` | — |
| daemon → client | `status` | `text` — the rendered `wp-build-queue` view |
| daemon → daemon | `takeover` | `version`; the reply carries `accepted` — a NEWER daemon asks the running one to hand over |

**Kinds, slots and refusal (#1504).** Every field is optional, so a 0.4.1030 client and daemon keep
working with this release in either direction.

| `acquire` field | absent (an older client) | meaning |
|---|---|---|
| `kind` | `build` | `build` \| `deploy` \| `terraform`. Only a `build` is ever pre-empted or refused; any other kind — including one this release does not know — is never stopped and never refused, only queued. |
| `weight` | the kind's price: `deploy` 2, else 1 | slots it occupies in admission (`maxConcurrentBuilds` counts slots) and in the status view. The head of the line waits until its whole weight fits; with nothing running it is admitted whatever its weight. |
| `rejectable` | `false` — never refused | true only on a client's FIRST `acquire`, from a client that understands `reject`; a re-announce after a daemon restart sends false, because that work was already in line. |

A new `build` is refused when `maxWaitingBuilds` (`~/.webpieces/config.json`, default 1) BUILDS already wait;
waiting deploy / terraform work does not count. The waiting line is ordered by each entry's `priority=` (lower
first, FIFO among equals): a priority set by hand with `prioritize`, else 1 for a pre-empted build, 2 for a
hotfix, then 10 per place in `kindPriority` (default `deploy`, `terraform`, `build`) plus 5 for a repo NOT in
`priorityRepos`. A hand-set priority lives in the daemon only: a daemon restart or upgrade drops it. Order only
decides who starts next — it never pre-empts or stops anything running.

**Rules that keep it frozen.**

1. Fields are only ever ADDED, and every added field is optional. A reader ignores a field it does not
   know and a message type it does not know; a missing field reads as its empty value.
2. `protocol` is bumped only for a BREAKING change, and a daemon keeps serving every older protocol.
3. Priority lanes are derived by the daemon from `repo` and `~/.webpieces/config.json` — not a field.
4. Stateless: everything the daemon knows, its clients told it. After a restart or an upgrade each client
   reconnects and re-announces (`running: true` with its `startedMs`, or still waiting since `enqueuedMs`).
5. One daemon: `~/.webpieces/buildd.lock` holds `{pid, version, startedMs}`; the socket bind is the second
   guard. A newer daemon takes over with `takeover`; an older one never replaces a newer one.
6. If no daemon can be started or reached, a waiting build FAILS. It never runs unqueued.
