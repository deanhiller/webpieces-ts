import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';

import { WorkflowFeature } from './__tests__/workflow-feature';
import { PHASE_DESIGN, PHASE_IMPLEMENT, WorkRecord, WorkRecordReader, WorkRecordService } from './work-record';

// The work record (#1529): written through git config, read back from the FILE with zero processes.

const CONFIG = [
    '[core]',
    '\trepositoryformatversion = 0',
    '[wpwork "gh-1529"]',
    '\tphase = DESIGN',
    '\tkind = feature',
    '\tstartedAt = 2026-12-09T14:02:11Z',
    '\tdesignDir = "/repo/.claude/worktrees/agent-a1/.webpieces/design-review/dean-1529-x"',
    '[branch "dean/1529-x"]',
    '\tremote = origin',
    '\twpticket = gh-1529 ; a comment git may leave',
    '',
].join('\n');

describe('WorkRecordService', () => {
    it('reads the record and a branch\'s ticket from <commonDir>/config — from a linked worktree too — with no git process', async () => {
        const feature = await WorkflowFeature.create();
        const primary = specTempDirs.make('wp-work-record-');
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-a1');
        checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/1529-x');
        fs.writeFileSync(path.join(primary, '.git', 'config'), CONFIG);
        const records = feature.container.get(WorkRecordReader);

        const record = records.read(worktree, 'gh-1529');
        expect(record).toEqual(new WorkRecord('gh-1529', PHASE_DESIGN, 'feature', '2026-12-09T14:02:11Z',
            '/repo/.claude/worktrees/agent-a1/.webpieces/design-review/dean-1529-x'));
        expect(records.ticketOfBranch(worktree, 'dean/1529-x')).toBe('gh-1529');
        expect(records.ticketOfBranch(primary, 'main')).toBeNull();
        expect(records.read(primary, 'gh-9')).toBeNull();
        expect(records.forBranch(worktree, 'dean/1529-x')?.designPath())
            .toBe('/repo/.claude/worktrees/agent-a1/.webpieces/design-review/dean-1529-x/design.json');
        expect(records.forBranch(primary, 'main')).toBeNull();
        expect(feature.git.calls).toEqual([]);
    });

    it('moves the work to another phase with one git config write', async () => {
        const feature = await WorkflowFeature.create();
        feature.git.respondToPrefix(['config'], feature.git.ok());
        await feature.container.get(WorkRecordService).setPhase('/repo', 'gh-1529', PHASE_IMPLEMENT);
        expect(feature.git.commandLines()).toEqual(['git config wpwork.gh-1529.phase IMPLEMENT']);
    });

    it('writes every key with git config, in the tree it was given', async () => {
        const feature = await WorkflowFeature.create();
        feature.git.respondToPrefix(['config'], feature.git.ok());
        const records = feature.container.get(WorkRecordService);
        await records.write('/repo', new WorkRecord('gh-1529', PHASE_DESIGN, 'bug', '2026-12-09T00:00:00Z', '/repo/.webpieces/design-review/x'));
        await records.tagBranch('/repo', 'dean/x', 'gh-1529');
        expect(feature.git.commandLines()).toEqual([
            'git config wpwork.gh-1529.phase DESIGN',
            'git config wpwork.gh-1529.kind bug',
            'git config wpwork.gh-1529.startedAt 2026-12-09T00:00:00Z',
            'git config wpwork.gh-1529.designDir /repo/.webpieces/design-review/x',
            'git config branch.dean/x.wpTicket gh-1529',
        ]);
    });

    it('retries a locked config file through the timer, then succeeds', async () => {
        const feature = await WorkflowFeature.create();
        const key = ['config', 'branch.dean/x.wpTicket', 'gh-1'];
        feature.git.respond(key, feature.git.fail(255, 'error: could not lock config file .git/config: File exists'));
        feature.git.respond(key, feature.git.ok());
        const records = feature.container.get(WorkRecordService);
        const pending = records.tagBranch('/repo', 'dean/x', 'gh-1');
        await new Promise<void>((resolve: () => void): void => { setImmediate(resolve); });
        const tasks = feature.timer.getScheduledTasks();
        expect(tasks).toHaveLength(1);
        tasks[0].run();
        await pending;
        expect(feature.git.calls).toHaveLength(2);
    });

    it('refuses with the git error when the write fails for any other reason', async () => {
        const feature = await WorkflowFeature.create();
        feature.git.respondToPrefix(['config'], feature.git.fail(1, 'fatal: not in a git directory'));
        const records = feature.container.get(WorkRecordService);
        await expect(records.tagBranch('/repo', 'dean/x', 'gh-1')).rejects.toThrow('fatal: not in a git directory');
    });
});
