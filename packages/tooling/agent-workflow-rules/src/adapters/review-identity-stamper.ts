import {
    ReviewIdentityStamp,
    ReviewIdentityStampService,
    reviewIdentityStamps,
    REVIEW_AUTHOR_CONTEXT,
    WorkRecordReader,
} from '@webpieces/repo-workflow-core';

import { AgentHookEvent, EffectiveTreeResolver } from '@webpieces/hook-runtime';
import { gitCheckout } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { ReviewContractSelection, loadAndValidate, summaryJsonPath } from '@webpieces/rules-config';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Tells `pnpm wp-write-review` WHO invoked it (issue #863).
 *
 * The bin runs inside the Bash call, and a Bash child sees only its environment — which in neither harness
 * distinguishes a reviewer subagent from its coordinator (see ReviewIdentityStamp for the detail). This
 * hook, by contrast, is handed the harness's own `agent_id` for the very call that is about to run the bin.
 * So for every checklist a command submits, it writes one stamp the bin consumes a moment later. The bin
 * then REFUSES a stamp that names the coordinating agent — closing the forgery path a Codex coordinator
 * took on two merged PRs — and records the subagent's identity in the verdict's provenance.
 *
 * Called ONLY for a Bash call the guards have already ALLOWED: a denied command never runs the bin, and a
 * stamp it left behind would be an identity waiting to be borrowed.
 */
export class ReviewIdentityStamper {
    constructor(private readonly stamps: ReviewIdentityStampService = reviewIdentityStamps) {}

    stamp(event: AgentHookEvent, command: string, cwd: string): void {
        const checklists = this.stamps.invokedChecklists(command);
        if (this.stamps.authorCommand(command)) checklists.push(REVIEW_AUTHOR_CONTEXT);
        if (checklists.length === 0) return;
        // Match the Bash guards: payload cwd is the session directory, before any leading cd.
        const commandCwd = new EffectiveTreeResolver().effectiveCwd(command, cwd);
        const now = new Date().toISOString();
        for (const checklistId of checklists) {
            this.stamps.write(
                commandCwd,
                new ReviewIdentityStamp(
                    checklistId,
                    event.aiType,
                    event.sessionId,
                    event.agentId,
                    event.agentType,
                    commandCwd,
                    now,
                ),
            );
        }
    }

    observeEdit(event: AgentHookEvent, cwd: string): void {
        if (!event.sessionId) return;
        const root = gitCheckout.facts(cwd).toplevel;
        if (root === null) return;
        const sourceEdit = event.files.some((file): boolean => {
            const relative = path.relative(root, path.resolve(cwd, file.input.filePath));
            return (
                relative !== '' &&
                relative !== '..' &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative) &&
                !/^(?:\.webpieces|\.git)(?:[\\/]|$)/.test(relative)
            );
        });
        if (!sourceEdit) return;
        // webpieces-disable no-unmanaged-exceptions -- optional observation must not become a global edit gate; selected work still fails closed and original corrupt state is retained
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            this.observeAuthor(event, cwd);
        } catch (err: unknown) {
            const error = toError(err);
            const configRepair = event.files.every((file): boolean => {
                const relative = path.relative(root, path.resolve(cwd, file.input.filePath));
                return (
                    relative === 'webpieces.config.json' ||
                    relative.startsWith(`.webpieces-config${path.sep}`)
                );
            });
            if (!configRepair && this.selected(cwd)) throw error;
            // Never delete/rewrite failed evidence. Selected CLI enforcement reads it strictly,
            // including after current opt-out; allowing config repair cannot certify publication.
        }
    }

    private selected(cwd: string): boolean {
        const branch = gitCheckout.branch(cwd) ?? '';
        const record = new WorkRecordReader().forBranch(cwd, branch);
        const anchors = [summaryJsonPath(cwd, branch.replace(/\//g, '-'))];
        if (record !== null) anchors.push(record.designPath());
        const reader = new ReviewContractSelection();
        for (const anchor of anchors)
            if (
                fs.existsSync(reader.file(path.dirname(anchor), 1)) &&
                Object.values(reader.policies(anchor, 1)).some(
                    (policy): boolean => policy.reviewerAssignment === 'dedicated',
                )
            )
                return true;
        const config = loadAndValidate(cwd);
        return [...config.prGate.checklists, ...config.commands.startWork.checklists].some(
            (entry): boolean => entry.reviewerAssignment === 'dedicated',
        );
    }

    private observeAuthor(event: AgentHookEvent, cwd: string): void {
        this.stamps.observeAuthor(
            cwd,
            new ReviewIdentityStamp(
                REVIEW_AUTHOR_CONTEXT,
                event.aiType,
                event.sessionId,
                event.agentId,
                event.agentType,
                cwd,
                new Date().toISOString(),
            ),
        );
    }
}
