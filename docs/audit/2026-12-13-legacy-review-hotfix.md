# Independent review after emergency hotfix #1560

The independent reviewer assessed merged commit
`15cbe78928f628cb42bf68a9283fe7b959e12081`, using all five checklists configured
in `webpieces.config.json` and one independent context (`reviewerAgents: 1`).
The reviewer did not author the hotfix or edit its source or review records.
These are post-delivery findings, not manufactured historical gate approvals.

The initial assessment found a remaining legacy workflow deadlock: a live
unversioned round-2 receipt and genuine carried GREEN from round 1 still required
an earlier selection snapshot that the old tooling never wrote. Both the scanner
finish gate and assignment-policy gate independently reproduced the refusal.
The error-output checklist failed on that unreachable recovery instruction.
Compatibility, experiments and config defaults passed. Ticket traceability had
one concern: the PR's `Fixes #1559` reference was absent from the actual emergency
squash commit body, leaving the issue open.

The corrective change lets an existing legacy workflow identify its earlier
rounds within its recorded finite budget. This identifies only the legacy
protocol; original verdict/provenance files still own each reviewed SHA, scope,
identity and verdict hash. No receipt for an earlier round is invented or written.
Continuing the normal review command keeps that workflow on the legacy protocol.
New-format receipts still require their original matching-round selections.

Regression coverage includes a completed legacy round 2 with carried round-1
GREEN, unchanged verdict/provenance/fix bytes, rejection of edited verdicts,
refusal of missing modern history, and the actual normal review-stage command
advancing an old workflow to its originally permitted final round. The corrective
PR must carry `Fixes #1559` into its actual squash body. The normal gate also
caught incidental formatting in the emergency diff that pushed an existing
recovery test over the method-length limit; its original formatting is restored.

Independent verification of the correction is recorded separately by the same
reviewer after the corrective build and briefing. The emergency incident's formal
GitHub approval/restoration requirements remain distinct from this local report.
