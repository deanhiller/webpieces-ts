// Copy into the CLIENT repository. Requires its own Playwright installation.
// This collector writes input artifacts, never reviewer verdicts/inspection or harness receipts.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';

const [command, policyFile, outputDir, targetDir] = process.argv.slice(2);
if (!['prepare', 'capture'].includes(command) || !targetDir) {
    throw new Error(
        'Usage: node visual-evidence-client.mts prepare|capture policy.json audit-dir review-dir',
    );
}
const output = path.resolve(outputDir);
const target = path.resolve(targetDir);
fs.mkdirSync(output, { recursive: true });
fs.mkdirSync(target, { recursive: true });
const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
const run = (bin: string, args: string[]): string =>
    execFileSync(bin, args, { encoding: 'utf8' }).trim();
const artifact = (file: string) => {
    const absolute = path.resolve(file);
    return {
        path: absolute,
        sha256: createHash('sha256').update(fs.readFileSync(absolute)).digest('hex'),
    };
};
const write = (file: string, value: unknown): void => {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
};
const scopeFile = path.join(output, 'visual-scope.json');
if (command === 'prepare') {
    // The client maintains this inventory independently of screenshots/comparisons.
    // Never derive approved pages, source references or decisions from a candidate verdict.
    const match = /^https:\/\/github.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(policy.issueUrl);
    if (!match) throw new Error('policy.issueUrl must be the complete GitHub issue URL');
    const api = `repos/${match[1]}/issues/${match[2]}`;
    const issue = JSON.parse(run('gh', ['api', api]));
    const pages = JSON.parse(
        run('gh', ['api', '--paginate', '--slurp', `${api}/comments?per_page=100`]),
    );
    const comments = pages.flat().map((comment: { html_url: string; body: string }) => ({
        url: comment.html_url,
        body: comment.body,
    }));
    // Detect pagination races rather than declaring partial coverage complete.
    const after = JSON.parse(run('gh', ['api', api]));
    if (
        issue.updated_at !== after.updated_at ||
        issue.comments !== comments.length ||
        after.comments !== comments.length
    )
        throw new Error(
            'Issue changed during paginated capture; use a fresh audit directory and retry',
        );
    const capturedAt = new Date().toISOString();
    const capture = path.join(output, 'issue.json');
    write(capture, {
        url: policy.issueUrl,
        capturedAt,
        body: issue.body ?? '',
        comments,
        commentCount: comments.length,
        commentsComplete: true,
    });
    const references = policy.references.map((reference: { sourcePath: string }) => {
        const retained = artifact(reference.sourcePath);
        const copy = path.join(output, `source-${retained.sha256}${path.extname(retained.path)}`);
        if (!fs.existsSync(copy)) fs.copyFileSync(retained.path, copy, fs.constants.COPYFILE_EXCL);
        return { ...reference, sourcePath: copy, sha256: retained.sha256 };
    });
    const app = policy.application;
    const scope = {
        contract: 'visual-v1',
        source: { ...artifact(capture), url: policy.issueUrl, capturedAt },
        references,
        pages: policy.pages,
        decisions: policy.decisions,
        expectedApplication: {
            shellId: app.shellId,
            sourcePaths: app.sourcePaths.map((file: string) => path.resolve(file)),
            shell: artifact(app.shell),
            globalStyles: app.globalStyles.map(artifact),
            assets: app.assets.map(artifact),
        },
    };
    write(scopeFile, scope);
    write(path.join(output, 'visual-expectations.json'), scope);
    // Preserve the independent inventory itself for reviewer verification.
    fs.copyFileSync(
        policyFile,
        path.join(output, 'client-policy.json'),
        fs.constants.COPYFILE_EXCL,
    );
}
const scope = JSON.parse(fs.readFileSync(scopeFile, 'utf8'));
// This is a new capture generation; never overwrite an earlier capture or original input manifest.
const captures = path.join(output, `capture-${Date.now()}`);
fs.mkdirSync(captures);
const headSha = run('git', ['rev-parse', 'HEAD']);
const dirty = run('git', ['status', '--porcelain', '--untracked-files=all']) !== '';
const manifest = path.join(captures, 'visual-application.json');
write(manifest, {
    headSha,
    dirty,
    application: scope.expectedApplication,
    inputs: scope.expectedApplication.sourcePaths.map(artifact),
});
const browser = await chromium.launch({ headless: true });
const pairs = [];
try {
    for (const page of scope.pages) {
        const context = await browser.newContext({
            viewport: { width: page.width, height: page.height },
            locale: page.locale,
            colorScheme: page.theme === 'dark' ? 'dark' : 'light',
            isMobile: page.platform === 'mobile',
            hasTouch: page.platform === 'mobile',
        });
        const tab = await context.newPage();
        // Real mobile-browser viewport capture. Native mobile screens require a client device collector.
        const actualUrl = policy.routes[page.id];
        if (!actualUrl) throw new Error(`Missing real application route for ${page.id}`);
        await tab.goto(actualUrl, { waitUntil: 'networkidle' });
        await tab.screenshot({
            path: path.join(captures, `actual-${page.id}.png`),
            fullPage: true,
        });
        for (const reference of scope.references.filter(
            (entry: { pageId: string; role: string }) =>
                entry.pageId === page.id && entry.role === 'approved',
        )) {
            await tab.goto(pathToFileURL(reference.sourcePath).href, { waitUntil: 'networkidle' });
            const referenceImage = path.join(captures, `reference-${reference.id}.png`);
            await tab.screenshot({ path: referenceImage, fullPage: true });
            pairs.push({
                referenceId: reference.id,
                page,
                referenceRender: { ...artifact(referenceImage), inputSha256: reference.sha256 },
                actualRender: {
                    ...artifact(path.join(captures, `actual-${page.id}.png`)),
                    inputSha256: artifact(manifest).sha256,
                },
                headSha,
                dirty,
            });
        }
        await context.close();
    }
} finally {
    await browser.close();
}
write(path.join(captures, 'capture-index.json'), pairs);
// Only input files are copied to the tool-printed review directory. No reviewed flags or attestations.
for (const name of ['visual-scope.json', 'visual-expectations.json']) {
    const destination = path.join(target, name);
    if (
        fs.existsSync(destination) &&
        !fs.readFileSync(destination).equals(fs.readFileSync(path.join(output, name)))
    )
        throw new Error(
            `Existing ${name} differs; preserve original and resolve the policy change explicitly`,
        );
    if (!fs.existsSync(destination))
        fs.copyFileSync(path.join(output, name), destination, fs.constants.COPYFILE_EXCL);
}
fs.copyFileSync(manifest, path.join(target, 'visual-application.json'));
process.stdout.write(
    `Collected ${pairs.length} real pairs at ${captures}. Run wp-visual-evidence, then have independent reviewers open the images. No inspection or acceptance has been asserted.\n`,
);
