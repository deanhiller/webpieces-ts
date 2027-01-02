/**
 * What one piece of work weighs in the build daemon's line (#1504): its kind (`build`, `deploy`, `terraform`),
 * how many of the daemon's slots it occupies, and (#1508) the priority level it joined with (`NORMAL`, `HIGH`,
 * `HOTFIX`, `EMERGENCY`). Recorded as `kind=`, `weight=` and `priority=` on the QUEUED and START rows of work that went
 * through the daemon. Data-only.
 */
export class WorkSize {
    /**
     * `attested` (#1516) is who vouched for an EMERGENCY — `human` once a person typed it at the prompt — or (#1584)
     * who asked for a HOTFIX — `agent` when an AI harness ran the command, else `human` — recorded as `attested=` on
     * the rows; '' for NORMAL and HIGH, which writes no field.
     */
    constructor(readonly kind: string, readonly weight: number, readonly priority: string, readonly attested: string) {}
}

/**
 * The handle a START row hands back, and the ONLY thing `finish()` accepts. Data-only (a class, per
 * CLAUDE.md), carrying exactly the fields the DONE row needs to pair itself with its START: the uuid,
 * the caller, the repo, and when it began (so `took=` is computed from one clock, not two).
 */
export class BuildTicket {
    id: string;
    by: string;
    repo: string;
    startedMs: number;
    /**
     * The ticket this build is for (#1491) — `gh-1491`, `linear-one-5705`, or `none` — recorded as `ticket=`
     * on the QUEUED and START rows so the ledger and `pnpm wp-build-queue` say which piece of work it is.
     */
    workTicket: string;

    /**
     * How long this build waited in the machine-wide queue before its START, or null when it never queued
     * (the build daemon admitted it at once, or it never went through the daemon). Non-null adds `waited=` to START and `total=`
     * to DONE; null leaves both rows byte-for-byte what they were before the queue existed.
     */
    waitedMs: number | null = null;

    /** Process-tree peak in MB, as the build daemon observed it (#1495); null if never sampled. Adds `peakMb=` to DONE. */
    peakMb: number | null = null;

    /**
     * Its kind and slot weight in the build daemon's line (#1504), or null for work that never went through the
     * daemon (a bare `start()`). Non-null adds `kind=`, `weight=` and (#1508) `priority=` to QUEUED and START.
     */
    work: WorkSize | null;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(id: string, by: string, repo: string, startedMs: number, workTicket: string, work: WorkSize | null) {
        this.work = work;
        this.id = id;
        this.by = by;
        this.repo = repo;
        this.startedMs = startedMs;
        this.workTicket = workTicket;
    }
}
