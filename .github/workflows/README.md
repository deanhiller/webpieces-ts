# GitHub Actions Workflows

This directory contains automated workflows for the webpieces-ts repository.

## Workflows

### ci.yml
Runs on every PR and push to main:
- Tests on Node 18, 20, 22
- Builds all packages
- Uploads code coverage

### release.yml
Publishes packages to npm when code is merged to main:
- Reads VERSION file (e.g., 0.2)
- Appends GitHub run number (e.g., 1234)
- Creates version 0.2.1234
- Publishes all 7 packages to npm
- Creates git tag

### auto-approve.yml
Auto-approves and enables auto-merge for PRs from @deanhiller:
- Approves using webpieces-bot account
- Enables auto-merge
- Only for repo owner PRs
- Other contributors require manual approval

**Why the trigger is `pull_request`, not `pull_request_target`** ([#1484](https://github.com/deanhiller/webpieces-ts/issues/1484)):
since 2026-12-03 GitHub restricts `pull_request_target` on public repositories by default, so every
run ended in `startup_failure` with the annotation *"GitHub restricts `pull_request_target` on public
repositories by default. To allow the event trigger, configure an Actions policy."*
([GitHub docs](https://gh.io/securely-using-pull_request_target#default-policy-for-pull_request_target)).
With no bot approval, `main`'s `require_last_push_approval` left every PR BLOCKED.

`pull_request` needs no Actions-policy exception and is strictly safer on a public repo:
- Same-repo branch PRs (all of the owner's) still receive repository secrets, so `BOT_PAT` works.
- Fork PRs receive no secrets, and are already skipped by the
  `github.event.pull_request.user.login == 'deanhiller'` check — everyone else still needs a human approval.
- The workflow runs from the PR branch's own copy, so a PR that edits this file is approved by its edited version.
