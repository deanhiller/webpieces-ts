/**
 * WHICH review a verdict belongs to (#1529). The PR flow's stage ② reviews a branch's DIFF; `wp-review-design`
 * reviews a DESIGN (design.json) before any code is written. Both run the same rounds, verdict files and
 * provenance — only where they live and what the reviewer reads differ — so every command that submits or
 * judges a verdict names its stage, and a design's commands carry `--stage design`.
 */
export type ReviewStageName = 'pr' | 'design';

/** The PR flow's stage ②. */
export const PR_STAGE: ReviewStageName = 'pr';
/** A design review, under `.webpieces/design-review/<feature>/`. */
export const DESIGN_STAGE: ReviewStageName = 'design';
/** The flag a design's `wp-write-review` / `wp-write-review-fixes` call carries. */
export const DESIGN_STAGE_FLAG = '--stage design';
