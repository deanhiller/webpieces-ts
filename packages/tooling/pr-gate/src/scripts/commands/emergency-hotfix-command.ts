import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { injectable, bindingScopeValues } from 'inversify';
import { InformAiError, NativeProcessApi } from '@webpieces/tooling-common';
import { GitExec } from '../workflow/git-exec';
import { HotfixPage } from '../workflow/hotfix-page';
import { WorkTicket } from '../workflow/work-ticket';
import { ArtifactJsonReader } from '@webpieces/rules-config';

export class EmergencyHotfixOptions {
    constructor(
        readonly action: string,
        readonly authorization: string,
        readonly base: string,
        readonly delivery: string,
        readonly followUp: string,
        readonly cwd: string,
        readonly ticket: WorkTicket,
    ) {}
}

/** The existing hotfix command's explicit disaster-recovery entry. Never reads normal gate/config state. */
@injectable(bindingScopeValues.Singleton)
export class EmergencyHotfixCommand {
    constructor(
        private readonly git: GitExec,
        private readonly processes: NativeProcessApi,
    ) {}

    async run(options: EmergencyHotfixOptions, write: (text: string) => void): Promise<void> {
        const root = await this.query(options.cwd, ['rev-parse', '--show-toplevel']);
        const branch = await this.query(root, ['branch', '--show-current']);
        if (!branch.includes('/hotfix/'))
            throw new InformAiError(
                'Emergency recovery requires the exact /hotfix/ branch segment. Nothing changed.',
            );
        const directory = path.join(
            root,
            '.webpieces',
            'emergency-hotfix',
            branch.replace(/[^\w-]/g, '-'),
        );
        fs.mkdirSync(directory, { recursive: true });
        const operation = new HotfixOperation(root, branch, directory, options, write);
        if (options.action === 'page') return this.page(operation);
        if (!['deliver', 'restore', 'complete'].includes(options.action))
            throw new InformAiError('Emergency actions: page, deliver, restore, complete.');
        const auth = await this.authorize(operation);
        if (options.action === 'deliver') return this.deliver(operation, auth);
        const delivered = path.join(directory, 'delivered.json');
        if (!fs.existsSync(delivered)) throw new InformAiError('No recorded emergency landing.');
        const delivery = this.read(delivered);
        if (options.action === 'restore') return this.restore(operation, delivery);
        return this.complete(operation, delivery);
    }

    private async page(operation: HotfixOperation): Promise<void> {
        const root = operation.root;
        const branch = operation.branch;
        const directory = operation.directory;
        const options = operation.options;
        const write = operation.write;
        const command = `pnpm wp-upsert-hotfix-pr ${options.ticket.args}`;
        if (!options.base || options.base.startsWith('-'))
            throw new InformAiError('Select the deployed base with --base <sha>.');
        const base = await this.query(root, ['rev-parse', '--verify', `${options.base}^{commit}`]);
        const head = await this.query(root, ['rev-parse', 'HEAD']);
        const repo = await this.query(root, ['remote', 'get-url', 'origin']);
        await this.query(root, ['merge-base', '--is-ancestor', base, head]);
        const diff = await this.query(root, ['diff', '--binary', `${base}..${head}`]);
        const scope = new HotfixScope(
            root,
            repo,
            branch,
            base,
            head,
            this.hash(diff),
            options.ticket.args,
        );
        const file = path.join(directory, 'hotfix.html');
        fs.writeFileSync(
            file,
            new HotfixPage().render(JSON.stringify(scope, null, 2), diff, command),
        );
        write(
            `HOTFIX PAGE: ${file}\nOpen it without activating another desktop. No gates are disabled until its explicit scoped action.\n`,
        );
        return;
    }

    // webpieces-disable no-any-unknown -- opaque authorization/audit fields are narrowed before scope decisions
    private async authorize(operation: HotfixOperation): Promise<Record<string, unknown>> {
        const root = operation.root;
        const branch = operation.branch;
        const options = operation.options;
        const auth = this.read(options.authorization);
        for (const field of ['operator', 'reason', 'authorizedAt', 'base', 'head', 'diffHash'])
            this.text(auth, field);
        if (
            auth['root'] !== root ||
            auth['branch'] !== branch ||
            auth['ticket'] !== options.ticket.args ||
            auth['repo'] !== (await this.query(root, ['remote', 'get-url', 'origin'])) ||
            auth['action'] !== 'deliver-all-normal-gates-skipped'
        )
            throw new InformAiError(
                'Authorization is outside this repository/branch/ticket/action.',
            );
        return auth;
    }

    // webpieces-disable no-any-unknown -- opaque authorization/audit fields are narrowed before scope decisions
    private async deliver(
        operation: HotfixOperation,
        auth: Record<string, unknown>,
    ): Promise<void> {
        const root = operation.root;
        const directory = operation.directory;
        const write = operation.write;
        const restored = path.join(directory, 'restored.json');
        if (fs.existsSync(restored))
            throw new InformAiError(
                'Emergency scope ended. Create a new hotfix branch for a new emergency.',
            );
        await this.git.assertCleanTree(root);
        const head = await this.query(root, ['rev-parse', 'HEAD']);
        const base = this.text(auth, 'base');
        if (!/^[a-f0-9]{40}$/.test(base) || head !== auth['head'])
            throw new InformAiError(
                'Authorized HEAD/base mismatch. Reopen the page for the current diff.',
            );
        const diff = await this.query(root, ['diff', '--binary', `${base}..${head}`]);
        if (this.hash(diff) !== auth['diffHash'])
            throw new InformAiError('Authorized diff mismatch.');
        // Write authorization BEFORE any external side effect; never overwrite an existing scope.
        this.once(path.join(directory, 'authorization.json'), auth);
        const bodyFile = path.join(directory, 'pr-body.md');
        fs.writeFileSync(
            bodyFile,
            '# EMERGENCY HOTFIX — ALL NORMAL GATES SKIPPED\n\n' +
                'Designers, reviewers, build, config, publication and merge checks: SKIPPED.\n' +
                'Independent review AFTER DELIVERY and a follow-up PR are PENDING.\n\n' +
                JSON.stringify(auth, null, 2) +
                '\n',
        );
        const delivery = await this.land(operation, head, bodyFile);
        this.once(path.join(directory, 'delivered.json'), delivery);
        write(
            `Emergency landed: ${delivery.pr}\nAll normal gates SKIPPED. Delivery verification, restoration and independent follow-up remain PENDING.\n`,
        );
    }

    private async land(
        operation: HotfixOperation,
        head: string,
        bodyFile: string,
    ): Promise<HotfixDelivery> {
        const root = operation.root;
        const branch = operation.branch;
        const options = operation.options;
        await this.query(root, ['push', '-u', 'origin', `HEAD:${branch}`]);
        let pr = await this.processes.run(
            'gh',
            ['pr', 'view', branch, '--json', 'url', '--jq', '.url'],
            root,
        );
        if (!pr.ok) {
            await this.gh(root, [
                'pr',
                'create',
                '--head',
                branch,
                '--base',
                'main',
                '--title',
                `Emergency hotfix ${options.ticket.args}`,
                '--body-file',
                bodyFile,
            ]);
            pr = await this.processes.run(
                'gh',
                ['pr', 'view', branch, '--json', 'url', '--jq', '.url'],
                root,
            );
        }
        if (!pr.ok)
            throw new InformAiError(
                'Could not resolve emergency PR; authorization remains recorded.',
            );
        const url = pr.stdout.trim();
        await this.bannerExisting(root, url, bodyFile);
        await this.gh(root, [
            'pr',
            'merge',
            url,
            '--squash',
            '--admin',
            '--match-head-commit',
            head,
            '--body-file',
            bodyFile,
        ]);
        const landed = this.parse(
            await this.gh(root, ['pr', 'view', url, '--json', 'state,headRefOid,mergedAt']),
        );
        if (
            landed['state'] !== 'MERGED' ||
            landed['headRefOid'] !== head ||
            typeof landed['mergedAt'] !== 'string'
        )
            throw new InformAiError(
                'Emergency merge is not observed at the authorized HEAD. Delivery remains PENDING.',
            );
        return new HotfixDelivery(url, head, landed['mergedAt']);
    }

    private async bannerExisting(root: string, pr: string, bodyFile: string): Promise<void> {
        const original = await this.gh(root, ['pr', 'view', pr, '--json', 'body', '--jq', '.body']);
        const body = fs.readFileSync(bodyFile, 'utf8');
        if (original !== body.trim())
            fs.writeFileSync(
                bodyFile,
                body +
                    '\n## Prior PR body — historical evidence, not emergency gate approval\n\n' +
                    original +
                    '\n',
            );
        await this.gh(root, ['pr', 'edit', pr, '--body-file', bodyFile]);
    }

    // webpieces-disable no-any-unknown -- opaque authorization/audit fields are narrowed before scope decisions
    private async restore(
        operation: HotfixOperation,
        delivery: Record<string, unknown>,
    ): Promise<void> {
        const root = operation.root;
        const directory = operation.directory;
        const options = operation.options;
        const write = operation.write;
        const pr = this.text(delivery, 'pr');
        const restored = path.join(directory, 'restored.json');
        const repositoryPr = pr.slice(0, pr.lastIndexOf('/') + 1);
        if (
            !/^https:\/\//.test(options.delivery) ||
            !options.followUp.startsWith(repositoryPr) ||
            !/^\d+$/.test(options.followUp.slice(repositoryPr.length)) ||
            options.followUp === pr
        )
            throw new InformAiError(
                'Restore requires --delivery <verification URL> and a distinct --follow-up <PR URL>.',
            );
        const event = new HotfixRestoration(options.delivery, options.followUp);
        await this.audit(root, pr, directory, 'restored', event);
        this.once(restored, event);
        write(
            'Normal gates restored: this emergency authorization is consumed. Independent review/follow-up PR PENDING.\n',
        );
        return;
    }

    // webpieces-disable no-any-unknown -- opaque authorization/audit fields are narrowed before scope decisions
    private async complete(
        operation: HotfixOperation,
        delivery: Record<string, unknown>,
    ): Promise<void> {
        const root = operation.root;
        const directory = operation.directory;
        const write = operation.write;
        const pr = this.text(delivery, 'pr');
        const restored = path.join(directory, 'restored.json');
        const completed = path.join(directory, 'completed.json');
        if (!fs.existsSync(restored))
            throw new InformAiError(
                'Restore normal gates and record verified delivery before completing follow-up.',
            );
        const restoration = this.read(restored);
        const followUp = this.text(restoration, 'followUp');
        const result = await this.gh(root, [
            'pr',
            'view',
            followUp,
            '--json',
            'state,author,reviews,body,baseRefName',
        ]);
        // webpieces-disable no-any-unknown -- external GitHub response is narrowed before accepting review completion
        const review = this.parse(result);
        const author = review['author'];
        const authorLogin =
            author && typeof author === 'object' ? Reflect.get(author, 'login') : '';
        const reviews = review['reviews'];
        if (
            review['state'] !== 'MERGED' ||
            review['baseRefName'] !== 'main' ||
            typeof review['body'] !== 'string' ||
            !review['body'].includes(pr) ||
            !Array.isArray(reviews) ||
            !reviews.some(
                (r): boolean =>
                    r.state === 'APPROVED' &&
                    r.author?.login &&
                    r.author.login !== authorLogin &&
                    typeof r.submittedAt === 'string' &&
                    r.submittedAt > this.text(delivery, 'mergedAt'),
            )
        )
            throw new InformAiError(
                'Follow-up remains PENDING: require merged main PR linking emergency delivery and an independent APPROVED review.',
            );
        await this.audit(root, pr, directory, 'completed', restoration);
        this.once(completed, restoration);
        write(`Independent follow-up completed: ${followUp}\n`);
    }

    private async audit(
        root: string,
        pr: string,
        dir: string,
        event: string,
        value: object,
    ): Promise<void> {
        const file = path.join(dir, `${event}-comment.md`);
        fs.writeFileSync(file, `Emergency hotfix ${event}\n\n${JSON.stringify(value, null, 2)}\n`);
        await this.gh(root, ['pr', 'comment', pr, '--body-file', file]);
    }
    private hash(diff: string): string {
        return createHash('sha256').update(diff).digest('hex');
    }
    // webpieces-disable no-any-unknown -- JSON boundary preserves untrusted fields for explicit identity checks
    private read(file: string): Record<string, unknown> {
        if (!file || !fs.existsSync(file))
            throw new InformAiError('Provide --authorization <page-downloaded JSON>.');
        return new ArtifactJsonReader().read(file);
    }
    // webpieces-disable no-any-unknown -- narrow external JSON to an object before field validation
    private parse(bytes: string): Record<string, unknown> {
        return new ArtifactJsonReader().parse(bytes, 'emergency GitHub response');
    }
    // webpieces-disable no-any-unknown -- narrow one persisted authorization field
    private text(value: Record<string, unknown>, key: string): string {
        const text = value[key];
        if (typeof text !== 'string' || !text.trim())
            throw new InformAiError(`Missing emergency field: ${key}`);
        return text;
    }
    private once(file: string, value: object): void {
        const bytes = JSON.stringify(value, null, 2) + '\n';
        if (fs.existsSync(file)) {
            if (fs.readFileSync(file, 'utf8') !== bytes)
                throw new InformAiError(`Emergency audit conflict: ${file}`);
            return;
        }
        fs.writeFileSync(file, bytes, { flag: 'wx' });
    }
    private query(root: string, args: string[]): Promise<string> {
        return this.git.gitQuery(args, root, `Emergency git ${args[0]} failed`);
    }
    private async gh(root: string, args: string[]): Promise<string> {
        const result = await this.processes.run('gh', args, root);
        if (!result.ok)
            throw new InformAiError(`Emergency gh ${args[0]} ${args[1]} failed: ${result.stderr}`);
        return result.stdout.trim();
    }
}

class HotfixScope {
    constructor(
        readonly root: string,
        readonly repo: string,
        readonly branch: string,
        readonly base: string,
        readonly head: string,
        readonly diffHash: string,
        readonly ticket: string,
    ) {}
}
class HotfixDelivery {
    constructor(
        readonly pr: string,
        readonly head: string,
        readonly mergedAt: string,
    ) {}
}
class HotfixRestoration {
    constructor(
        readonly verification: string,
        readonly followUp: string,
    ) {}
}

class HotfixOperation {
    constructor(
        readonly root: string,
        readonly branch: string,
        readonly directory: string,
        readonly options: EmergencyHotfixOptions,
        readonly write: (text: string) => void,
    ) {}
}
