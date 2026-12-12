# Structured visual review evidence

GUI inspection is available to BOTH designers and PR reviewers. A client may ask either reviewer
to render, inspect or compare its GUI in its checklist without selecting a structural contract.
Omit `evidenceContract` to opt out of structural artifacts; ordinary verdict/provenance remains
required. Webpieces does not decide whether a client's change needs GUI inspection. Each client
owns its checklist instructions, hooks, contract selection and applicability policy. Two clients
can use different policies on identical source changes. Opting out of `visual-v1` does not disable
browser tools or excuse an inspection that the client's reviewer requires.

`visual-v1` is one optional structural contract, with the artifact requirements documented below.
Select it only when that client wants those requirements. Under this contract the reviewer declares
`visual` or `no-visible-change` applicability with an independent rationale; it may reject a false
context classification. Nonvisible changes do not invent a GUI artifact requirement for a checklist
that selected none. A client needing a different evidence policy should keep its ordinary review
hook/checklist rather than silently imposing `visual-v1` on existing work.

## Historical selection and legacy recovery

Briefing freezes selection separately for each round and stage. `evidenceContracts: {}` explicitly
means none. Later config, main or tooling updates cannot add/remove that round's contract, alter the
original reviewed SHA/scope/provenance, or spend another round. New briefings store an immutable
`review-selection-round<N>.json`; older explicit selections use their original matching-round receipt.
Final-round ORANGE author fixes remain author-only and are never relabelled as independently reviewed.
Finish, submission, design finish and recovery use the same selection semantics.

An existing rejected verdict is distinct from an absent review. A missing originally selected
supporting contract still blocks. Malformed selection, provenance or evidence still blocks.
Absent legacy selection is UNKNOWN, never silently converted to `{}` or inferred from today's config.
Preserve all original files and recover the original authenticated archive. For a published PR:

```sh
pnpm wp-recover-review --from /path/to/original-review \
  --pr 123 --migrate-selection
pnpm wp-recover-review --from /path/to/original-review \
  --pr 123 --migrate-selection --apply
```

This deliberate single-round legacy migration verifies the original reviewed Git configuration,
briefing, scope, materialized diff, published PR identity/lineage and independent verdict provenance.
It writes an audited selection snapshot while preserving the original receipt/verdict bytes and
invalidating old build approval. A config/briefing contradiction refuses. Malformed metadata and
unknown earlier rounds require their real per-round archives; they cannot be migrated by guessing.
Unpublished legacy state without that authentication remains blocked pending authentic original
selection evidence; never fabricate visual files or reset receipts to escape the cap.

A legitimate policy change applies to newly briefed work. Completed capped work remains historical;
track additional review under a separately registered follow-up, preserving the original evidence.
Do not simultaneously retain a completed round and demand its replay. Use the supported
[emergency hotfix page](hotfix-recovery.md) only after an operator explicitly authorizes that scope.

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
