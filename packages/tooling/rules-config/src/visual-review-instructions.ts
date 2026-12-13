import { VisualReviewScope } from './visual-review-data';

/** Generated instructions for the existing optional visual contract. */
export class VisualReviewInstructions {
    // webpieces-disable no-any-unknown -- owner validated frozen record before rendering
    render(file: string, stage: string, frozen: Record<string, unknown>): string[] {
        return [
            '## REQUIRED structured visual evidence — visual-v1',
            '',
            `Frozen expected source/design scope: ${file}`,
            `scopeHash: ${String(frozen['scopeHash'])}`,
            `Tool-owned repository/ticket/design identity: ${JSON.stringify(frozen['workIdentity'])}`,
            ...(frozen['independentAcceptance'] === true
                ? [
                      `Client-authoritative independent expected inventory: ${JSON.stringify(frozen['expectations'])}. Compare every expected reference/page/decision; do not derive completeness from your submitted manifest.`,
                      `Expected application shell/style/asset/source inventory: ${JSON.stringify((frozen['scope'] as VisualReviewScope).expectedApplication)}. This client-authoritative expected inventory is not actual runtime evidence. Each PR comparison.application must equal scope.expectedApplication. Include observations.actions.`,
                      ...(stage === 'pr'
                          ? [
                                `Actual implementation runtime capture manifest artifact: ${JSON.stringify(frozen['applicationManifest'])}. actualRender.inputSha256 must match this frozen application manifest.`,
                            ]
                          : []),
                      'Reference authority and availability are explicit: composition and theme-controls are separate. An inaccessible required approved reference is incomplete; never downgrade it to context. Final ORANGE cannot close by author self-certification under this selected independent policy.',
                  ]
                : []),
            ...(frozen['designResolution'] === null
                ? []
                : [
                      `Resolved independent design handoff: ${JSON.stringify(frozen['designResolution'])}. Open it and preserve every original verdict/provenance identity, ORANGE finding and unresolved gap; author changes do not recertify that design.`,
                  ]),
            '',
            'Read the captured LIVE issue BODY AND EVERY COMMENT, the entire reference inventory and every page/platform scope. Verify inventory completeness independently; silently reclassifying an approved mock as context is a false verdict.',
            'Render every approved HTML reference, including base64 documents, in a background browser and actually open the retained images. Raw/truncated HTML, source-only reads or shared-theme-only checks cannot pass.',
            stage === 'design'
                ? 'Before coding, inspect BOTH browser and mobile proposed compositions against shared theme/components. Explicitly resolve conflicts; preserve ticket composition authority and scoped live human approvals.'
                : 'Compare every approved mock with final ACTUAL application full-shell renders at matching browser/mobile screen/state/viewport/theme/locale. Record HEAD, dirty state, global styles/assets and fixture limitations.',
            'Add visualEvidence to the verdict: {contract:"visual-v1",scopeHash,stage,applicability:"visual"|"no-visible-change",rationale,sourceInventoryVerified:true,comparisons:[],unresolved:[]}.',
            'Each comparison has referenceId,page (exact frozen page),referenceRender:{path,sha256,inputSha256,inspected:true,fullPage:true},actualRender (same render shape for pr),themeReferences,observations:{geometry,background,copy,hierarchy,artwork,borders,focusSelection,back},fullShell,headSha,dirty,globalStyles,assets,fixtureLimitations,decisionIds.',
            'Record concrete observations, not only image paths. Source/render files must be accessible and match hashes. Metadata validates identity/completeness, never pixel truth or human approval validity.',
            'Missing/inaccessible references, one absent platform, mismatch, conflict or incomplete full-shell comparison MUST be red before the cap, ORANGE on the final round. Never GREEN/YELLOW. Use unresolved gaps and output for the concrete fix; do not invent a new round.',
            'no-visible-change requires explicit independent rationale and an expected scope with no approved references/pages; every source locator still needs its context-classification rationale.',
            '',
        ];
    }
}
