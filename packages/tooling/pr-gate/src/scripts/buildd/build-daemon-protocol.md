# The build daemon contract (`wp-buildd`, #1495)

The source of truth is `build-daemon-protocol.ts` — one file, every message a class. This page is the short
version. Every message has a feature test in `build-daemon.spec.ts` ("the contract: one feature test per
message").

**Transport.** `~/.webpieces/buildd.sock`, a unix socket. One JSON object per line. Only
`BuildDaemonClient` talks to it: every `wp-*` build path goes through `BuildAffected`, which goes
through that client, and `wp-build-queue` asks it for `status`.

| direction | message | fields |
|---|---|---|
| client → daemon | `hello` | `protocol`, `version` — the first line on every connection |
| daemon → client | `hello` | `protocol`, `version`, `upgrade` — `upgrade.latest` only when the client is OLDER |
| client → daemon | `acquire` | `id`, `repo` (MAIN repo root), `ticket`, `pid`, `stage`, `tree`, `branch`, `hotfix`, `enqueuedMs`, `running`, `startedMs`, `preemptions` |
| daemon → client | `wait` | `id`, `position`, `length`, `reason` — sent again whenever it changes |
| daemon → client | `admit` | `id` — start (or re-start) the build now |
| daemon → client | `preempt` | `id`, `reason` — stop the build now; it stays in line, at the front |
| client → daemon | `release` | `id` — the build ended |
| daemon → client | `release` | `id`, `peakMb` — the observed process-tree peak, for the ledger |
| client → daemon | `status` | — |
| daemon → client | `status` | `text` — the rendered `wp-build-queue` view |
| daemon → daemon | `takeover` | `version`; the reply carries `accepted` — a NEWER daemon asks the running one to hand over |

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
