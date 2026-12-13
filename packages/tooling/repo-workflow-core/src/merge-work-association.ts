import * as fs from 'fs';
import * as path from 'path';
import { gitCheckout } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { WorkRecordReader } from './work-record';

/** Read-only recovery for conflict merges created before temporary branches carried wpTicket.
 * A suffix is only a candidate: the latest run, all three refs and git's own squash state must agree.
 * No work/design/review record is synthesized or changed. Every lookup is filesystem-only.
 */
export class MergeWorkAssociation {
    originalBranch(root: string, branch: string): string | null {
        return this.ticket(root, branch) === null ? null : branch.slice(0, -'Squash'.length);
    }

    ticket(root: string, branch: string): string | null {
        if (!branch.endsWith('Squash')) return null;
        const original = branch.slice(0, -'Squash'.length);
        const facts = gitCheckout.facts(root);
        if (facts.commonDir === null || facts.gitDir === null) return null;
        const home = path.join(
            root,
            '.webpieces',
            'merge-info',
            'staged',
            original.replace(/\//g, '-'),
        );
        if (!fs.existsSync(home)) return null;
        const slots = fs
            .readdirSync(home)
            .filter((entry: string): boolean => /^merge-[1-9]\d*$/.test(entry))
            .map((entry: string): number => Number(entry.slice(6)));
        if (slots.length === 0) return null;
        const n = Math.max(...slots);
        const run = path.join(home, `merge-${n}`);
        const marker = this.json(path.join(run, 'merge-in-progress.json'));
        const hashes = this.json(path.join(run, 'updatemain-hashes.json'));
        if (marker === null || hashes === null) return null;
        if (
            marker['currentBranch'] !== original ||
            marker['squashBranch'] !== branch ||
            marker['backupBranch'] !== `${original}PreMerge${n}` ||
            marker['validated'] !== false ||
            !Array.isArray(marker['conflictedFiles']) ||
            marker['conflictedFiles'].length === 0
        )
            return null;
        for (const pair of [
            ['forkPoint', 'hashForkPoint'],
            ['featureHead', 'hashFeatureHead'],
            ['mainHead', 'hashMainHead'],
        ]) {
            const field = pair[0];
            const hashField = pair[1];
            if (
                typeof marker[field] !== 'string' ||
                !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(marker[field]) ||
                marker[field] !== hashes[hashField]
            )
                return null;
        }
        if (
            this.ref(facts.commonDir, original) !== marker['featureHead'] ||
            this.ref(facts.commonDir, `${original}PreMerge${n}`) !== marker['featureHead'] ||
            this.ref(facts.commonDir, branch) !== marker['mainHead'] ||
            this.text(path.join(facts.gitDir, 'ORIG_HEAD')) !== marker['mainHead'] ||
            !this.text(path.join(facts.gitDir, 'SQUASH_MSG'))
        )
            return null;
        return new WorkRecordReader().ticketOfBranch(root, original);
    }

    private ref(common: string, branch: string): string | null {
        const ref = `refs/heads/${branch}`;
        // Ref names are never paths supplied by a marker. Still reject traversal from a malformed HEAD.
        if (branch.split('/').some((part: string): boolean => part === '..' || part === '.'))
            return null;
        const loose = this.text(path.join(common, ref));
        if (loose !== null) return loose;
        const packed = this.text(path.join(common, 'packed-refs'));
        return (
            packed
                ?.split('\n')
                .find((line: string): boolean => line.endsWith(` ${ref}`))
                ?.split(' ')[0] ?? null
        );
    }

    // webpieces-disable no-any-unknown -- external merge JSON is validated field by field before use
    private json(file: string): Record<string, unknown> | null {
        const text = this.text(file);
        if (text === null) return null;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- reject malformed/untrusted local merge context
            const value: unknown = JSON.parse(text);
            return typeof value === 'object' && value !== null && !Array.isArray(value)
                ? (value as Record<string, unknown>)
                : null;
        } catch (err: unknown) { // webpieces-disable catch-must-propagate -- corrupt context is no trusted association, never permission
            const error = toError(err);
            void error;
            return null;
        }
    }

    private text(file: string): string | null {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.readFileSync(file, 'utf8').trim();
        } catch (err: unknown) { // webpieces-disable catch-must-propagate -- missing git/context evidence must reject recovery
            const error = toError(err);
            void error;
            return null;
        }
    }
}
