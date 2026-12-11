import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { DETACHED_HEAD, GitCheckout, InformAiError } from '@webpieces/tooling-common';
import { WorkRecord, WorkRecordReader } from '@webpieces/repo-workflow-core';
import { WorkTicket } from './work-ticket';

/** The checkout a command stands in, and the branch it is on. Data-only. */
class CheckoutPosition {
    constructor(
        readonly tree: string,
        readonly branch: string,
    ) {}
}

/** Where one piece of work's design lives, and the record that put it there. Data-only. */
export class DesignLocation {
    constructor(
        readonly tree: string,
        readonly branch: string,
        readonly record: WorkRecord,
    ) {}

    get designDir(): string {
        return this.record.designDir;
    }

    get designPath(): string {
        return this.record.designPath();
    }

    /** Where the per-checklist reviewer instructions for this design go. */
    get instructionsDir(): string {
        return path.join(this.record.designDir, 'instructions');
    }
}

/**
 * Finds the design a `wp-*-design` command (or `wp-write-review --stage design`) is about (#1529), from the
 * work record `wp-start-work` wrote into the common `.git/config` — read with no git process. The record
 * names the design directory ABSOLUTELY, so a joined helper in another worktree reaches the same design.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class DesignLocator {
    constructor(
        private readonly checkout: GitCheckout,
        private readonly reader: WorkRecordReader,
    ) {}

    /** The design of `ticket`'s work, judged from `cwd`. */
    forTicket(cwd: string, ticket: WorkTicket, command: string): DesignLocation {
        if (ticket.isNone()) {
            throw new InformAiError(`${command} needs the ticket the work was started with (\`<tracker> <number>\`) — `
                + 'a design is recorded against its ticket, so `none` has no design to review.');
        }
        const at = this.where(cwd, command);
        const record = this.reader.read(at.tree, ticket.label);
        if (record === null) {
            throw new InformAiError(`${command}: no work is recorded for ${ticket.label}. A design exists only for work started with `
                + `pnpm wp-start-work ${ticket.args} --branch <name> --kind bug|feature.`);
        }
        return new DesignLocation(at.tree, at.branch, record);
    }

    /** The design of the work the CURRENT branch is tagged with. */
    forBranch(cwd: string, command: string): DesignLocation {
        const at = this.where(cwd, command);
        const record = this.reader.forBranch(at.tree, at.branch);
        if (record === null) {
            throw new InformAiError(`${command}: branch ${at.branch} is not recorded against any work, so it has no design. `
                + 'Run this from the checkout whose work was started with pnpm wp-start-work.');
        }
        return new DesignLocation(at.tree, at.branch, record);
    }

    private where(cwd: string, command: string): CheckoutPosition {
        const tree = this.checkout.facts(cwd).toplevel;
        if (tree === null) throw new InformAiError(`${command}: ${cwd} is not inside a git checkout.`);
        const branch = this.checkout.branch(tree);
        if (branch === null || branch === DETACHED_HEAD) throw new InformAiError(`${command}: ${tree} is on a detached HEAD.`);
        return new CheckoutPosition(tree, branch);
    }
}
