// @webpieces/pr-gate — gated PR system.
//
// Now published to npm via the release workflow (OIDC trusted publishing).
// Public surface is intentionally small for now. The package mainly ships bin
// commands (wp-start-update, wp-finish-update, wp-finish-upsert-pr, wp-human-post-pr, wp-start-upsert-pr, wp-upsert-hotfix-pr).
// The build gate and 3-point merge-info gathering are internal `workflow/` library functions
// (BuildAffected.runBuildGate, gatherInfo), not bins. Shared library exports (dashboard gate
// computation, etc.) back the dashboard those commands render.
//
// `runBuildGate` is the ONLY way to run a build — the `runBuildAffected` / `runConfiguredBuildGate`
// side doors it used to sit beside are gone, folded into one private spawn, because each of them
// executed `buildCommand` with no caller identity and no `~/.webpieces/builds.log` row. One spelling,
// and an unlogged build no longer compiles.

export {
    GateResult,
    DisableCounts,
    ChecklistRow,
    DashboardInput,
    Dashboard,
    DETAIL_COMMENT_MARKER,
} from './dashboard/dashboard';
// The 2nd PR comment's renderer — its own surface, its own class. A barrel is the surface too, so this
// is exported alongside Dashboard rather than left reachable only by deep import.
export {
    ChecklistCommentRenderer,
    CHECKLIST_COMMENT_MARKER,
} from './dashboard/checklist-comment-renderer';
export {
    PrCommentUpserter,
    PrCommentRequest,
    PrCommentResult,
} from './scripts/workflow/pr-comment-upserter';
// Pins the two server-side GitHub settings the git-log body depends on. Exported because a consumer may
// want to assert them in its own CI — they are the one part of this design no config can express.
export {
    SquashSettingsEnforcer,
    SquashSettings,
    SQUASH_TITLE_REQUIRED,
    SQUASH_MESSAGE_REQUIRED,
} from './scripts/workflow/squash-settings-enforcer';
export { ChecklistDetector, TriggeredChecklist } from './scripts/workflow/checklist-detector';
export { PrGateApp } from './scripts/pr-gate-app';
// The machine-wide build daemon's PUBLIC client (#1504): how a deploy pipeline or a terraform apply joins
// `wp-buildd`'s line, so the daemon counts it when it admits builds. A deploy occupies 2 slots; neither kind is
// ever pre-empted. A NORMAL deploy is rejected at or above the deploy admit mark (#1508); `QueuePriority` is the
// NORMAL | HIGH | HOTFIX (#1584, `/hotfix/` checkouts only) | EMERGENCY. Consumers import it from here — never from `src/scripts/buildd/*`.
export {
    BuildDaemonQueue,
    BuildDaemonBindings,
    QueuedWorkRequest,
    QueuedWork,
} from './scripts/buildd/build-daemon-queue';
export type { QueuedWorkKind } from './scripts/buildd/build-daemon-queue';
export { WORK_KIND_DEPLOY, WORK_KIND_TERRAFORM, DEPLOY_WEIGHT, QueuePriority } from './scripts/buildd/build-daemon-protocol';
