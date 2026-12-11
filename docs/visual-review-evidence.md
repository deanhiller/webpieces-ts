# Structured visual review evidence

Select `"evidenceContract": "visual-v1"` on each relevant entry in
`commands.start-work.checklists` and `commands.pr-gate.checklists`. Selection is explicit and
independent at each stage; nonvisual checklists retain the ordinary identity/output contract.
Do not add the field to a consumer until the supporting release is installed.

Before briefing, write `visual-scope.json` beside the task's design.json (design stage) or
summary.json (PR stage). The exact public classes live in `@webpieces/rules-config`:
`VisualReviewScope`, `VisualReference`, `VisualPage`, `VisualDecision`, `VisualReviewEvidence`,
`VisualComparison`, `VisualRender`. JSON has the same fields as these data classes.

The scope contains `contract: "visual-v1"`, `source`, `references`, `pages`, and `decisions`.
`source` contains the live issue URL, capture timestamp, absolute retained JSON capture path and
SHA256. The capture itself contains `url`, `capturedAt`, the complete original `body`, `comments`
as `{url, body}` entries, `commentCount`, and `commentsComplete: true`. The tracker reader must
paginate all comments; a summary is not the capture. No tool claims a capture is live merely because
its metadata says so: reviewers independently check the live issue, comment coverage and approvals.

Every absolute/relative HTML/image locator from that body AND every comment must remain in the reference inventory.
Each reference has `id`, `locator`, retained `sourcePath`, original `sha256`, `approvalUrl`, `role`,
`reason`, and `pageId`. Approved references require accessible hash-verified source bytes and explicit
approval, plus independently declared page scope (`id`, `platform`, `screen`, `state`, `theme`,
`locale`, `width`, `height`). Retain proposals, superseded artifacts and incident context under their
explicit `proposal`, `superseded` or `context` role with a reason; do not silently drop them. Reviewers
must refuse false context reclassification. Every declared visual page requires an APPROVED reference,
and visual scope requires BOTH browser and mobile compositions. Theme references are additional context,
never substitutes for ticket-specific composition.

The tool derives repository/ticket/design-path identity from the current `wp-start-work` work record
(`--adopt` for an existing branch) and includes it in the opaque scope digest. Captured issue URLs must
name that work ticket. Do not reconstruct the digest from scope alone.

The tool snapshots expected scope to `visual-round<N>-<checklist>.json` before generating instructions.
The snapshot records exact scope hash, stage, reviewed HEAD/design revision, dirty state and resolved
design identity. Scope changes inside a briefed immutable round refuse. Missing expected data refuses
before briefing; an incomplete review must use red before the cap or orange on the final round.

Positive verdicts add `visualEvidence` with `contract`, frozen `scopeHash`, `stage`, `applicability`,
independent `rationale`, `sourceInventoryVerified: true`, complete `comparisons`, and empty `unresolved`.
Each approved reference needs a comparison naming `referenceId`, its exact frozen `page`,
`referenceRender`, `actualRender` for PR review, `themeReferences`, concrete `observations`, `fullShell`,
`headSha`, `dirty`, `globalStyles`, `assets`, explicit `fixtureLimitations` and `decisionIds`.
Each render records absolute image `path`, exact image `sha256`, exact `inputSha256`, `inspected: true`
and `fullPage: true`. Reference render input must equal the approved retained source hash. A retained
PNG cannot hide deleted or modified original HTML. Rendered PNG/JPEG/WebP bytes are required;
raw/truncated HTML or source-only reading does not qualify as visual inspection. Minimum raster
structure checks reject signature-only/truncated artifacts (including PNG chunk bounds/CRC);
independent reviewers still open decoded images and judge the actual render.

Observations cover geometry, background, copy, hierarchy, artwork, borders, focusSelection and back.
A list of paths is not a comparison. Actual PR render metadata must match reviewed HEAD/dirty state and
full shell/global stylesheet/asset provenance. Explicit design/theme decisions contain `id`, affected
`referenceIds`, `conflict`, `resolution`, scoped live `approvalUrl`, and `attributes`; comparisons must
retain every applicable decision. Unknown decision IDs refuse. Neither these strings nor hash matching
prove pixel fidelity or legitimate human approval: those remain independent reviewer judgments.

Design finish writes `visual-design-resolved.json` and a pointer/hash in design.md. Implementation
briefing finds that immutable resolution through the task's work record and carries its original
scope and decisions; approved visual pages cannot proceed without this independent design handoff.
Handoff loading authenticates the original complete latest-verdict roster, canonical verdict/provenance
hashes, frozen work identity/scope and source/render artifacts. Rehashing a wrapper or even the original
frozen scope cannot bypass the independently hashed verdict. Foreign/replayed work and omitted ORANGE
findings refuse. These original artifacts are checked again at positive PR submission/loading/finish.
Final-round ORANGE and later author fixes remain visible as author-only, not independently recertified.
The PR audit publishes the original frozen source/page/decision inventory, reviewed and current
HEAD, scope/manifest/render hashes and unresolved evidence. Later changes are explicitly author-only;
not independently recertified. No extra reviewer round is created. Reviewers inspect current live issue changes as well as the frozen
design; changed approvals/scope are an explicit incomplete finding rather than an implied blessing.

For a process-only task whose issue includes historical UI incident artifacts, retain those as context
with an explicit scope rationale. `applicability: "no-visible-change"` is accepted only when the expected
scope has no approved references/pages, comparisons is empty, and independent rationale is present.
It cannot discard an approved page. A pre-contract finalized ORANGE design is not reset or re-reviewed:
its historical status remains disclosed and a process-only PR supplies its current scope separately.

Use the public `new ReviewVerdictHash().canonical(verdict)` for provenance and recovery. Its fixed identity/output
prefix preserves existing nonvisual hashes; selected structured evidence is recursively key-canonicalized
and included in the same hash. Do not reproduce a five-field hash in a consumer. Persisted read, submission
and recovery use this owner. Evidence tampering rejects the provenance; source/scope/hash/coverage checks
also run when an existing positive verdict is loaded for finish. Retain captures, original sources,
images and original design review artifacts in stable audit paths outside task worktrees that cleanup
will remove. Recovery preserves original absolute identities; it does not silently relocate them.

Source feature coverage drives the real CLI application container with only external process/clock/machine
edges mocked. It exercises configured design/PR briefing, reviewer submission, both finish paths and
the previously false shared-theme-only acceptance. A published CLI before this feature's release is
not proof of the unreleased source; consumer acceptance runs again against the actual installed release.
