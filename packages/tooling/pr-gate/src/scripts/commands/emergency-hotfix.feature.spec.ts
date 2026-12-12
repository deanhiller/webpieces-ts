import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { specTempDirs } from '@webpieces/tooling-testkit';
import { PrGateFeature } from '../../__tests__/feature-harness';
import { ScriptedRepo } from '../../__tests__/scripted-repo';
import { PrGateCliApp } from '../pr-gate-cli-app';
import {
    PrGateCliExit,
    PrGateCliInvocation,
    PrGateCliOutput,
    PrGateCliStdin,
} from '../pr-gate-cli-invocation';

class Input extends PrGateCliStdin {
    read(): string {
        return '';
    }
}
class Output extends PrGateCliOutput {
    text = '';
    write(bytes: string): void {
        this.text += bytes;
    }
}
class Exit extends PrGateCliExit {
    code: number | null = null;
    exit(code: number): void {
        this.code = code;
    }
}
class Result {
    constructor(
        readonly code: number | null,
        readonly out: string,
        readonly error: string,
    ) {}
}

class EmergencyFixture {
    readonly root = specTempDirs.makeReal('wp-emergency-');
    readonly branch = 'dean/hotfix/broken-gates';
    readonly pr = 'https://github.com/example/repo/pull/17';
    readonly followUp = 'https://github.com/example/repo/pull/18';
    readonly authorization = path.join(this.root, '.webpieces/authorization.json');
    readonly dir = path.join(this.root, '.webpieces/emergency-hotfix/dean-hotfix-broken-gates');
    readonly repo: ScriptedRepo;
    readonly base: string;
    head: string;
    approved = false;
    merged = false;
    constructor(readonly feature: PrGateFeature) {
        this.repo = ScriptedRepo.init(this.root, 'main', feature.git);
        this.repo.write('base.ts', 'base');
        this.base = this.repo.commitAll('production');
        this.repo.checkoutNewBranch(this.branch);
        this.repo.write('fix.ts', 'fix');
        this.head = this.repo.commitAll('hotfix');
        // Deliberately broken: no usable config, work record, design, receipt or build command.
        fs.writeFileSync(path.join(this.root, 'webpieces.config.json'), 'BROKEN CONFIG');
        feature.git.respond(['rev-parse', '--show-toplevel'], feature.git.ok(this.root));
        feature.git.respond(['status', '--porcelain'], feature.git.ok());
        feature.git.respond(
            ['remote', 'get-url', 'origin'],
            feature.git.ok('git@github.com:example/repo.git'),
        );
        feature.git.respond(
            ['rev-parse', '--verify', `${this.base}^{commit}`],
            feature.git.ok(this.base),
        );
        feature.git.respondToPrefix(['merge-base', '--is-ancestor'], feature.git.ok());
        feature.git.respondToPrefix(['diff', '--binary'], feature.git.ok('complete hotfix diff'));
        feature.git.respondToPrefix(['push'], feature.git.ok());
        const gh = feature.processes;
        gh.respondToPrefix('gh', ['pr', 'view', this.branch], gh.ok(this.pr));
        gh.respondToPrefix('gh', ['pr', 'merge'], gh.ok());
        gh.respond(
            'gh',
            ['pr', 'view', this.pr, '--json', 'body', '--jq', '.body'],
            gh.ok('Prior PR evidence'),
        );
        gh.respondToPrefix('gh', ['pr', 'edit'], gh.ok());
        gh.respondToPrefix(
            'gh',
            ['pr', 'view', this.pr],
            (): ReturnType<typeof gh.ok> =>
                gh.ok(
                    JSON.stringify({
                        state: 'MERGED',
                        headRefOid: this.head,
                        mergedAt: '2026-12-12T01:00:00Z',
                    }),
                ),
        );
        gh.respondToPrefix('gh', ['pr', 'comment'], gh.ok());
        gh.respondToPrefix(
            'gh',
            ['pr', 'view', this.followUp],
            (): ReturnType<typeof gh.ok> =>
                gh.ok(
                    JSON.stringify({
                        state: this.merged ? 'MERGED' : 'OPEN',
                        baseRefName: 'main',
                        author: { login: 'author' },
                        body: `Independent findings, fixes and tests for ${this.pr}`,
                        reviews: this.approved
                            ? [
                                  {
                                      state: 'APPROVED',
                                      author: { login: 'independent' },
                                      submittedAt: '2026-12-12T02:00:00Z',
                                  },
                              ]
                            : [],
                    }),
                ),
        );
    }
    async cli(args: string[]): Promise<Result> {
        const out = new Output();
        const error = new Output();
        const exit = new Exit();
        await this.feature.container
            .get(PrGateCliApp)
            .run(
                new PrGateCliInvocation(
                    'wp-upsert-hotfix-pr',
                    ['gh', '1548', ...args],
                    this.root,
                    new Input(),
                    out,
                    error,
                    exit,
                ),
            );
        return new Result(exit.code, out.text, error.text);
    }
    async page(): Promise<void> {
        const result = await this.cli(['--emergency', 'page', '--base', this.base]);
        expect(result.error).toBe('');
        const html = fs.readFileSync(path.join(this.dir, 'hotfix.html'), 'utf8');
        expect(html).toContain('Designers OFF');
        expect(html).toContain('PR reviewers OFF');
        expect(html).toContain('Authorize this hotfix');
        const scope = JSON.parse(
            html.match(/<pre id="scope">([\s\S]*?)<\/pre>/)![1].replace(/&quot;/g, '"'),
        );
        fs.mkdirSync(path.dirname(this.authorization), { recursive: true });
        fs.writeFileSync(
            this.authorization,
            JSON.stringify({
                ...scope,
                action: 'deliver-all-normal-gates-skipped',
                operator: 'fixture human',
                reason: 'normal gates are broken',
                authorizedAt: '2026-12-12T00:00:00Z',
            }),
        );
    }
    action(name: string, args: string[] = []): Promise<Result> {
        return this.cli(['--emergency', name, '--authorization', this.authorization, ...args]);
    }
}

let f: EmergencyFixture;
beforeEach(async () => {
    f = new EmergencyFixture(await PrGateFeature.create());
});
afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
});

describe('operator hotfix CLI with broken normal gates', () => {
    it.each(['{', 'null', '[]'])(
        'rejects malformed authorization JSON %s with artifact context before delivery',
        async (bytes: string) => {
            await f.page();
            fs.writeFileSync(f.authorization, bytes);
            const run = await f.action('deliver');
            expect(run.code).toBe(1);
            expect(run.error).toContain('Invalid JSON artifact');
            expect(run.error).toContain(f.authorization);
            expect(f.feature.git.callsStartingWith(['push'])).toHaveLength(0);
        },
    );
    it('delivers explicitly selected scope, restores gates, and keeps independent follow-up pending until approved AND merged', async () => {
        await f.page();
        expect(f.feature.git.callsStartingWith(['push'])).toHaveLength(0);
        const delivered = await f.action('deliver');
        expect(delivered.error).toBe('');
        expect(delivered.out).toContain('SKIPPED');
        expect(delivered.out).toContain('PENDING');
        expect(f.feature.git.callsStartingWith(['push'])[0].args).toEqual([
            'push',
            '-u',
            'origin',
            `HEAD:${f.branch}`,
        ]);
        expect(f.feature.processes.callsStartingWith('gh', ['pr', 'merge'])[0].args).toContain(
            '--match-head-commit',
        );
        expect(fs.readFileSync(path.join(f.dir, 'pr-body.md'), 'utf8')).not.toContain('GREEN');
        expect(fs.readFileSync(path.join(f.dir, 'pr-body.md'), 'utf8')).toContain(
            'Prior PR evidence',
        );
        expect((await f.action('complete')).code).toBe(1);
        const restored = await f.action('restore', [
            '--delivery',
            'https://deploy.example/verified',
            '--follow-up',
            f.followUp,
        ]);
        expect(restored.error).toBe('');
        expect(restored.out).toContain('Normal gates restored');
        expect((await f.action('deliver')).code).toBe(1);
        expect((await f.action('complete')).code).toBe(1);
        f.merged = true;
        expect((await f.action('complete')).code).toBe(1);
        f.approved = true;
        expect((await f.action('complete')).code).toBeNull();
        expect(fs.readFileSync(path.join(f.root, 'webpieces.config.json'), 'utf8')).toBe(
            'BROKEN CONFIG',
        );
    });
    it.each([
        'root',
        'repo',
        'branch',
        'ticket',
        'head',
        'diffHash',
        'action',
        'operator',
        'reason',
    ])('refuses changed %s authorization before delivery', async (field: string) => {
        await f.page();
        const auth = JSON.parse(fs.readFileSync(f.authorization, 'utf8'));
        auth[field] = field === 'reason' || field === 'operator' ? '' : 'wrong';
        fs.writeFileSync(f.authorization, JSON.stringify(auth));
        expect((await f.action('deliver')).code).toBe(1);
        expect(f.feature.git.callsStartingWith(['push'])).toHaveLength(0);
    });
    it('has no default bypass and requires explicit operator authorization', async () => {
        expect((await f.action('deliver')).code).toBe(1);
        expect(f.feature.git.callsStartingWith(['push'])).toHaveLength(0);
    });
});
