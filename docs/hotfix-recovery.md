# Emergency HOTFIX page

Use the existing `wp-upsert-hotfix-pr` entry. No competing global OFF flag is introduced.
Normal client OFF modes are `commands.start-work.maxDesignRounds: 0`,
`commands.pr-gate.reviewerAgents: 0`, and gate-specific OFF settings. Those are persistent client
policy choices. An emergency should use a bounded hotfix action instead of changing those settings.

The existing exact `/hotfix/` branch route turns designers and reviewers off for that branch,
still runs `hotfix-ci`, and publishes an audit PR without merging main into the fix. Use the
normal hotfix command when build/config machinery works:

```sh
pnpm wp-upsert-hotfix-pr gh 123
```

When normal gates themselves prevent delivery, the same command supplies a dedicated local page:

```sh
pnpm wp-upsert-hotfix-pr gh 123 \
  --emergency page --base <deployed-sha>
```

Open the printed `hotfix.html` path in a background browser tab. The page uses the docs site's
light/dark palette, system typography, continuous input boxes and labels above fields. It shows
repository, root, branch, base, head and complete diff. It has an obvious **Designers OFF · PR
reviewers OFF** section, the normal hotfix command, and a distinct **Authorize this hotfix** action
for ALL normal gates. This explicit operator action downloads authorization bound to that exact
scope and reason. It introduces no designer/reviewer approval loop for turning those gates off.

Run the generated delivery command with the downloaded file:

```sh
pnpm wp-upsert-hotfix-pr gh 123 --emergency deliver \
  --authorization /path/to/hotfix-authorization.json
```

This route does not load client config, work registration, design/review receipts, normal builds,
dashboard scanners, gate tokens or the normal landing gate. It fast-forward pushes the authorized
clean committed HEAD, creates an audit PR and requests a SHA-matched administrative squash merge.
GitHub repository permissions still apply. It verifies MERGED at the authorized head before
recording landing; queued, denied or failed delivery stays pending. This intentionally skips normal
design, review, build, config, publication and merge checks. They are labelled **SKIPPED**, never
passed. The operator retains responsibility for production promotion and verification; a main merge
alone is not a claim that production changed. If an AI hook itself is broken, the operator runs this
explicit command in their own terminal; the tool does not disable or rewrite hooks.

The command records authorization before remote writes and preserves original reviews and evidence.
Audit files are under `.webpieces/emergency-hotfix/<branch>/`; the PR body carries the authorization
and skipped-gate record, and subsequent restoration/completion events are posted as PR comments.
Retain that directory in durable incident storage before deleting the checkout. No machine-wide or
client configuration is modified and authorization cannot transfer to another repo/branch/head/diff.

After actual delivery verification, register a distinct follow-up PR in the same repository and
consume the emergency action:

```sh
pnpm wp-upsert-hotfix-pr gh 123 --emergency restore \
  --authorization /path/to/hotfix-authorization.json \
  --delivery https://incident.example/verified-delivery \
  --follow-up https://github.com/owner/repo/pull/124
```

Normal client gates apply to the follow-up. Its body links the emergency PR and records independent
findings, fixes and tests. The restored authorization refuses further delivery. Review after delivery
remains PENDING until the follow-up has merged to main with an independent APPROVED review submitted
after emergency landing. Finish the tracked incident with:

```sh
pnpm wp-upsert-hotfix-pr gh 123 --emergency complete \
  --authorization /path/to/hotfix-authorization.json
```

Completion checks GitHub evidence, posts the completion event and records the follow-up URL.
Never manufacture a green verdict, claim post-delivery review happened before delivery, or close the
incident while independent review/follow-up is pending. A new emergency needs a new branch and scope.
This capability is tested with mocked git/GitHub edges and intentionally broken normal infrastructure;
implementing it does not authorize using it to deliver Webpieces itself or an active consumer branch.
