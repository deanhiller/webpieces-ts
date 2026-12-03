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
     * (the build daemon admitted it at once, or `wp-build --force` skipped it). Non-null adds `waited=` to START and `total=`
     * to DONE; null leaves both rows byte-for-byte what they were before the queue existed.
     */
    waitedMs: number | null = null;

    /** Process-tree peak in MB, as the build daemon observed it (#1495); null if never sampled. Adds `peakMb=` to DONE. */
    peakMb: number | null = null;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(id: string, by: string, repo: string, startedMs: number, workTicket: string) {
        this.id = id;
        this.by = by;
        this.repo = repo;
        this.startedMs = startedMs;
        this.workTicket = workTicket;
    }
}
