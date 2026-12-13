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
Reviews started before contract metadata existed use the legacy identity/output review protocol
automatically. No migration, archive, published PR or reviewer replay is required. An unversioned
legacy receipt without `evidenceContracts` means that protocol selected no structured visual contract;
today's configuration cannot retroactively add one. Existing verdicts, independent provenance,
original reviewed SHA/scope, round limits and final ORANGE fix records keep their original meaning.
Legacy workflows already on later rounds also carry earlier authenticated reviews without requiring
selection snapshots that the original release never wrote. Continuing a permitted later round keeps
that workflow on the legacy protocol; it does not opt it into current configuration requirements.

New briefings carry `reviewContractVersion: 1` and explicit `evidenceContracts` selection. Existing
explicit contract selections also remain authoritative. A versioned/policy-bearing receipt missing
its required selection, malformed metadata or a missing originally selected visual artifact still
refuses. Restore the original tool-written evidence for damaged new-format work; the ordinary legacy
path never requires `wp-recover-review`.

`wp-recover-review --from <original-review-directory> --pr <number> [--apply]` remains available
for relocating an authentic published archive; it is not a prerequisite for continuing legacy work.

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

## Dedicated context and independent repair acceptance

These are separate, optional per-checklist capabilities in the SAME checklist arrays:

```json
{
    "id": "ux-fidelity",
    "doc": ".claude/review/ux-fidelity.md",
    "patterns": ["src/ui/**"],
    "required": true,
    "evidenceContract": "visual-v1",
    "reviewerAssignment": "dedicated",
    "repairAcceptance": "independent"
}
```

`dedicated` reserves an exclusive actual reviewer context for that checklist,
separate from implementation authors and every other checklist context. Ordinary
checklists may still share an engineering reviewer. Two dedicated checklists need
two distinct contexts; compose related UX checks into one document to assign them
together. Labels, model names and the number of verdict files do not establish
separation. `repairAcceptance: "independent"` requires both dedicated assignment
and visual-v1. Omitting the new options preserves ordinary grouping/author fixes.

For legacy single-pool engineering plus dedicated UX, choose at least `reviewerAgents: 2` in the
applicable stage BEFORE new work. Both design and PR commands diagnose required
selected groups before expensive work. Offered optional checklists do not count
as selected until run; their reviewers must check budget/assignment before review.
Submission and publication validate observed identities and the frozen agent cap.
Use exactly the required contexts the gate names, with no optional upstream reviews.

The hook must attest the implementation owner as well as reviewers. New hooks
stamp author-purpose lifecycle calls and observe allowed source-edit attempts
inside the owning worktree, keyed by work ticket/branch. Foreign temporary verdict
inputs, another worktree, `.git` and `.webpieces` artifacts are not source authorship.
An observed source editor cannot independently accept its own implementation.
The supported implementation owner runs the lifecycle commands; arbitrary shell
writes are not a complete forensic authorship channel. Missing author stamps,
unstamped harness calls and unidentified terminal contexts cannot satisfy selected
dedicated assignment. A source test's mocked harness payload is never live identity.

New round snapshots retain versioned `reviewPolicies`, author identities, agent cap
and evidence selection. Independent provenance binds that policy. An authentic old
schema that predates these capabilities remains unselected; missing or malformed
new-version policy is rejected. This does not change evidenceContracts' existing
UNKNOWN-versus-explicit-none distinction. Current configuration cannot select new
requirements for an old completed round, or remove originally selected requirements.

## Client-authoritative expected composition and application

Independent acceptance requires `visual-expectations.json` beside the original
design.json BEFORE briefing. It has the existing `VisualReviewScope` shape and is
the client-authoritative inventory independent of submitted scope/verdict. The
independent design reviewer verifies it against the full live ticket/comments and
approval decisions. The submitted scope must match it exactly. Removing an extra
browser reference from both scope and verdict still fails even when browser and
mobile minimum coverage remains. Its path/hash is frozen, retained in the original
design resolution, and carried into implementation/focused review.

Every selected reference additionally declares `authority: "composition"` or
`"theme-controls"`, and `availability: "accessible"` or `"inaccessible"`.
Availability is separate from the existing approval lifecycle role: an approved
required reference remains required when inaccessible, with its reason visible.
It cannot receive positive acceptance. Theme/control inspection never replaces
the ticket's composition reference. Scoped `VisualDecision` approvals remain the
only declared deviation evidence; authors cannot waive missing artwork or hierarchy
with a theme rationale. Approval metadata remains evidence for reviewer inspection,
not an engine-authenticated human decision.

The scope's `expectedApplication` is `VisualApplicationIdentity`: `shellId`, `shell`
as `{path,sha256}`, nonempty `globalStyles` and `assets` artifact inventories, and
`sourcePaths` listing authoritative runtime/component/bundle input paths. These
are client requirements, not values copied from the reviewer's screenshot verdict.
Before PR briefing, supply `visual-application.json` beside summary.json:

```json
{
    "headSha": "<reviewed Git HEAD>",
    "dirty": false,
    "application": "<the exact expectedApplication object>",
    "inputs": ["<path/sha256 artifacts for exactly sourcePaths>"]
}
```

The strings above stand for the full objects/arrays, not literal JSON input values.
The tool retains an immutable copy for that round. Each positive PR comparison
includes `application` equal to expectedApplication and actualRender.inputSha256
equal to the frozen runtime manifest SHA256. Runtime HEAD/dirty, shell/style/asset
inventories and every input artifact are checked. A well-formed foreign shell id
with fullShell:true, wrong source hash, dropped input or tampered artifact refuses.
Selected observations also include concrete `actions`, covering primary/secondary
actions and navigation alongside artwork/hierarchy/geometry/copy.

Matching metadata binds declared source and evidence identities. It cannot prove
the screenshot depicts those inputs or that artwork/layout/copy is faithful.
The independent reviewer opens the actual retained browser/mobile images and makes
the paired composition judgment. A build pass, capture count or deployment version
does not perform that judgment. Retain immutable audit artifacts outside disposable
worktrees and preserve original paths during authenticated recovery.

## Finite independent closure and adoption exercise

A complete independent initial comparison can pass immediately. With a finite
budget of two rounds, incomplete comparison or a required UX repair is RED in
round1. The author commits repairs and runs `wp-write-review-fixes`; stage2 then
briefs only RED checklists for round2. The dedicated UX reviewer may be the same
independent UX context as round1, but never the author/engineering context. It
compares corrected FINAL renders and submits its own positive verdict. Engineering
verdicts carry with their original provenance. Author repair and independent repair
validation are separate audit entries.

Final-round ORANGE remains incomplete under independent repairAcceptance, even
after a legitimate author fix record. Both design finish and PR publication refuse
with the exhausted budget/policy conflict. No extra review counter, cap increase,
receipt deletion or hidden round is available. Allocate repair capacity prospectively.
Ordinary and historically unselected final ORANGE retain existing author-only fixes.
Changed runtime artifacts after a positive verdict do not become a new independent
comparison: the original SHA/findings remain, and changed input hashes refuse.
Unchanged relevant inputs across sanctioned updates retain historical acceptance.

Source regression fixtures are at
`packages/tooling/pr-gate/src/__tests__/fixtures/trailpost/`: actual retained
approved/faulty/corrected desktop/phone renders, synthetic local artwork/source and
a concrete mismatch exercise. The faulty card preserves theme tokens while losing
the illustrated scene, application header, intro hierarchy and secondary action.
The required upstream gate reviewer inspects this exercise; CLI tests script the
external reviewer/harness responses and enforce the structure, without claiming
automated pixel judgment.

For installed acceptance after release, use a disposable separate clone/container
with the SAME released umbrella CLI and hooks in its isolated harness configuration.
An older hook that only stamps wp-write-review cannot attest the new author purpose;
running a new bin under it is insufficient. Never patch installed packages or forge
stamps. Start fresh author/engineering/UX contexts in that isolated environment,
exercise nonopted clientA and cap2/maxRounds2 clientB through real supported design,
review/write/fixes/finish commands. Use a separate max1 fixture for exhausted ORANGE.
Do not replay historical consumer reviews or silently change consumer/global pins.
# Optional author observation failures

Author observation remains optional for unselected clients: malformed observation state does not block ordinary edits or nonopted publication. Configuration repair remains reachable. The hook retains failed original evidence; it never clears it to make validation pass. Current or historically selected dedicated reviews still refuse source edits or publication when author evidence cannot be trusted, including after a current config opt-out. Recover authenticated original evidence before accepting selected work.

New clients can select [branch/global UX pools](branch-ux-experiments.md) with independent capacity
and round budgets. The legacy total-cap requirement above applies only without that explicit pool.
See the [public client preparation/preflight recipe](client-visual-evidence.md).
