import {
    ReviewIdentityStamp,
    ReviewIdentityStampService,
    reviewIdentityStamps,
    REVIEW_AUTHOR_CONTEXT,
    WorkRecordReader,
} from '@webpieces/repo-workflow-core';

import { AgentHookEvent, EffectiveTreeResolver, TargetTreeResolver } from '@webpieces/hook-runtime';
import { gitCheckout } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { ReviewContractSelection, ReviewPoolContract, loadAndValidate, summaryJsonPath } from '@webpieces/rules-config';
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
        const targets = new Set<string>();
        for (const file of event.files) {
            const target = new TargetTreeResolver().resolve(file.input.filePath, cwd);
            if (target.kind !== 'foreign' && path.resolve(target.root) !== path.resolve(cwd)) {
                const repair = path.resolve(file.input.filePath) === path.join(target.root, 'webpieces.config.json');
                const config = repair ? undefined : loadAndValidate(target.root);
                if (repair || config?.prGate.uxReview || config?.commands.startWork.experiment || config?.commands.startWork.uxReview) {
                    targets.add(target.root);
                    continue;
                }
            }
            targets.add(cwd);
        }
        for (const target of targets) this.observeInTree(event, target);
    }

    private observeInTree(event: AgentHookEvent, cwd: string): void {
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
        const config = loadAndValidate(cwd);
        for (const anchor of anchors) {
            if (!fs.existsSync(reader.file(path.dirname(anchor), 1))) continue;
            const original = reader.receipt(anchor, 1);
            const pools = new ReviewPoolContract().read(original['pools']);
            const design = record !== null && anchor === record.designPath();
            const current = design ? config.commands.startWork.uxReview : config.prGate.uxReview;
            const inactivePool = pools !== undefined && (
                current?.mode === 'OFF' ||
                (design && (!config.commands.startWork.enabled || record?.phase === 'IMPLEMENT')));
            if (Object.values(reader.policiesFrom(original)).some((policy): boolean =>
                policy.reviewerAssignment === 'dedicated' && (!inactivePool || policy.reviewerPool !== 'ux')))
                return true;
        }
        const start = config.commands.startWork.checklists.filter((entry): boolean =>
            entry.reviewerPool !== 'ux' || (config.commands.startWork.enabled && record?.phase !== 'IMPLEMENT'));
        return [...config.prGate.checklists, ...start].some(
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
