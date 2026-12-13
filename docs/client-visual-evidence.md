# Client-owned visual-v1 preparation

`evidenceContract: "visual-v1"` selects Webpieces' built-in structure. It is not a client callback.
Client scripts own live collection, complete paginated issue/comments, independently authoritative
references/pages/decisions, real browser/mobile renders and application shell/style/asset/source
inventories. Webpieces checks completeness, identity and retained hashes. Independent reviewers
open the actual images, judge pixels, verify the live issue/approvals and submit their own verdicts.
A hash or client script cannot certify human approval or inspection.

The portable [collector example](examples/visual-evidence-client.mts) runs in the **client** repo. Copy
it to `scripts/visual-evidence-client.mts`; install Playwright and its Chromium browser there. It uses
public GitHub CLI and browser automation, never personal fixture paths, embedded identities or mock
receipts. Its mobile capture is a real mobile-browser viewport; native apps must supply an actual
client device collector and disclose platform limitations. Configure authenticated application routes
and session setup in the client script when needed. The example is headless and does not steal desktop
focus. A client with dynamic app readiness should replace networkidle with its own readiness signal.

Install the client's browser dependency once:

```sh
pnpm add -D playwright
pnpm exec playwright install chromium
```

Maintain a separate client-authoritative `visual-policy.json` before preparing a candidate comparison:

```json
{
  "issueUrl": "https://github.com/your-org/your-app/issues/123",
  "pages": [
    {
      "id": "setup-browser", "platform": "browser", "screen": "setup",
      "state": "empty", "theme": "dark", "locale": "en", "width": 1440, "height": 900
    },
    {
      "id": "setup-mobile", "platform": "mobile", "screen": "setup",
      "state": "empty", "theme": "dark", "locale": "en", "width": 390, "height": 844
    }
  ],
  "references": [
    {
      "id": "browser-approved", "locator": "design/setup-browser.html",
      "sourcePath": "design/setup-browser.html", "pageId": "setup-browser",
      "role": "approved", "reason": "Ticket-approved browser composition",
      "approvalUrl": "https://github.com/your-org/your-app/issues/123#issuecomment-1",
      "authority": "composition", "availability": "accessible"
    },
    {
      "id": "mobile-approved", "locator": "design/setup-mobile.html",
      "sourcePath": "design/setup-mobile.html", "pageId": "setup-mobile",
      "role": "approved", "reason": "Ticket-approved mobile composition",
      "approvalUrl": "https://github.com/your-org/your-app/issues/123#issuecomment-1",
      "authority": "composition", "availability": "accessible"
    }
  ],
  "decisions": [],
  "application": {
    "shellId": "customer-app",
    "shell": "src/index.html",
    "sourcePaths": ["src/setup.ts"],
    "globalStyles": ["src/styles.css"],
    "assets": ["public/logo.svg"]
  },
  "routes": {
    "setup-browser": "http://localhost:3000/setup",
    "setup-mobile": "http://localhost:3000/setup"
  }
}
```

Retain **every** locator in the complete live issue and comments, including proposals, superseded
sources and incident context with explicit reasons. The two references above are a minimal example,
not permission to omit other references. Real approval URLs and the precise page/state inventory
come from the client; a collector must not invent them. Shared-theme controls are separate
`theme-controls` references and never replace approved ticket-specific composition. Include scoped
conflict decisions and their actual approval URLs. Keep authoritative source paths and retained
reference bytes readable after task-worktree cleanup; local HTML needing adjacent assets should be
retained together or served through the client's reference server rather than copied in isolation.

Use the design/review directories **printed by the sanctioned commands**. Store long-lived inputs in
an ignored audit directory outside disposable task worktrees. Prepare once before design briefing;
audit-dir and review-dir below are explicit client paths, not Webpieces identities:

```sh
node --experimental-strip-types scripts/visual-evidence-client.mts \
  prepare visual-policy.json /stable/audit/task123 \
  /actual/printed/design-review-directory
pnpm wp-visual-evidence \
  --scope /stable/audit/task123/visual-scope.json \
  --expectations /stable/audit/task123/visual-expectations.json \
  --design /actual/printed/design-review-directory/design.json
```

The public CLI and `VisualEvidencePreflight` library owner validate the same built-in structure.
A nonzero exit names missing inventory, unreadable retained source, wrong issue identity, missing
browser/mobile page, changed scope or stale application/source hashes. No review receipt or verdict
is created by preflight. Then use `wp-review-design`; each required reviewer independently opens the
sources/images and submits with `wp-write-review --stage design`. Design finish authenticates and
carries the original design resolution into PR review.

For implementation capture, keep the original scope/expectations and independent design artifacts.
Recapture actual application pages after committed fixes, retaining each capture generation:

```sh
node --experimental-strip-types scripts/visual-evidence-client.mts \
  capture visual-policy.json /stable/audit/task123 \
  /actual/printed/pr-review-directory
pnpm wp-visual-evidence \
  --scope /stable/audit/task123/visual-scope.json \
  --expectations /stable/audit/task123/visual-expectations.json \
  --design /actual/printed/design-review-directory/design.json \
  --manifest /actual/printed/pr-review-directory/visual-application.json \
  --head "$(git rev-parse HEAD)" \
  --captures /stable/audit/task123/capture-GENERATION/capture-index.json
```

Use the real capture generation path printed by the collector. `--captures` validates complete
reference/actual image pairs and exact input/HEAD/page identity without asserting inspection.
The manifest hashes every authoritative source input and shell/style/asset identity. A wrong HEAD,
wrong app shell or modified source refuses. The capture index deliberately lacks `inspected`,
`fullPage`, `sourceInventoryVerified`, observations, acceptance and verdict fields. Independent
reviewers fill their own evidence after inspection. Positive submission/finish validates all required
reference/actual pairs, images, input hashes, page coverage, work identity, style/assets and original
design handoff. Missing pairs, fabricated source-only images and stale/wrong evidence refuse there.
Do not set inspected flags in a collection script or manufacture tool identity/provenance receipts.

A focused UX follow-up uses existing independent-repair/focused-validation owners and original finite
pool budget. Keep the original expectations byte-stable. Changed human scope/approval needs an
explicit client decision and honest incompletion, not a rehashed proof or hidden reset.
