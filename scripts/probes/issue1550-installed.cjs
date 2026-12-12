#!/usr/bin/env node
// Installed-release acceptance only. Runs public owner modules and the public guards CLI in a disposable
// fixture. Never imports repository source, patches packages, or writes to the supplied evidence/consumer.
// Usage: node scripts/probes/issue1550-installed.cjs <installed-root> <frozen-evidence>
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const [installed, evidence] = process.argv.slice(2).map((p) => path.resolve(p));
if (!installed || !evidence) throw new Error('Pass installed-root and frozen-evidence');
const req = createRequire(path.join(installed, 'package.json'));
const workflow = req('@webpieces/agent-workflow-rules/rule-pack').rulePackManifest;
const rules = req('@webpieces/rules-config');
const packs = ['code-rules', 'ai-hook-rules', 'agent-workflow-rules', 'nx-webpieces-rules'].map(
    (p) => req(`@webpieces/${p}/rule-pack`).rulePackManifest,
);
const registry = new rules.RulePackRegistry(packs);
const config = rules.prepareLegacyUpgrade({}, registry).config;
const version = req('@webpieces/agent-workflow-rules/package.json').version;
const fixed = workflow.ownedRules.some((r) => r.id === 'work-phase-guard');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp1550-installed-'));
fs.mkdirSync(path.join(root, '.git/objects'), { recursive: true });
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src/a.ts'), 'original\n');
fs.symlinkSync(path.join(installed, 'node_modules'), path.join(root, 'node_modules'), 'dir');
const pkg = { private: true, devDependencies: { '@webpieces/webpieces-tooling': version } };
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
config.rulePacks = packs.map((pack) => {
    const file = `.webpieces-config/rules/${pack.packageName.split('/')[1]}.json`;
    const entries = Object.fromEntries(
        pack.ownedRules.map((r) => [r.id, { ...r.recommendedSeed, mode: 'OFF' }]),
    );
    if (pack.packageName === workflow.packageName && fixed)
        entries['work-phase-guard'] = {
            mode: 'ON',
            unregisteredWork: 'BLOCK',
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
        };
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), JSON.stringify(entries));
    return { package: pack.packageName, config: file };
});
delete config.rulesDir;
config.webpiecesConfigJsonDocumentation = '.webpieces/instruct-ai/webpieces.config-policy.md';
delete config.rules;
delete config.hookGuards;
config.commands['start-work'] = {
    maxDesignRounds: 1,
    designReviewMinFiles: 4,
    reviewerAgents: 1,
    prompts: { common: 'Read architecture', bug: 'Reproduce', feature: 'Design first' },
};
config.commands['pr-gate'].reviewerAgents = 1;
config.commands['pr-gate'].maxReviewerRounds = 2;
config.commands['pr-gate'].buildCommand = 'fixture-build-never-executed';
config.commands['pr-gate'].checklists = [
    { id: 'quality', required: true, doc: '.claude/quality.md' },
];
fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
fs.writeFileSync(path.join(root, '.claude/quality.md'), 'Fixture required independent review');
fs.writeFileSync(path.join(root, 'webpieces.config.json'), JSON.stringify(config));
const commandBytes = JSON.stringify(config.commands);
const associations = fs.readFileSync(path.join(evidence, 'work-associations.config'));
fs.writeFileSync(path.join(root, '.git/config'), associations);
const snapshot = path.join(evidence, 'angular-billing-launch/.webpieces');
fs.cpSync(snapshot, path.join(root, '.webpieces'), { recursive: true });
const home = path.join(root, '.webpieces/merge-info/staged/dean-5105-angular-billing-launch');
const run = path.join(home, 'merge-2');
const markerPath = path.join(run, 'merge-in-progress.json');
const markerBytes = fs.readFileSync(markerPath);
const marker = JSON.parse(markerBytes);
// Git evidence is EXPLICIT FIXTURE STATE derived from the frozen marker, not an assertion that the
// evolving live consumer still has these refs. Parent may separately reconcile captured live git facts.
for (const [branch, sha] of [
    [marker.currentBranch, marker.featureHead],
    [marker.backupBranch, marker.featureHead],
    [marker.squashBranch, marker.mainHead],
]) {
    const ref = path.join(root, '.git/refs/heads', branch);
    fs.mkdirSync(path.dirname(ref), { recursive: true });
    fs.writeFileSync(ref, sha + '\n');
}
fs.writeFileSync(path.join(root, '.git/HEAD'), `ref: refs/heads/${marker.squashBranch}\n`);
fs.writeFileSync(path.join(root, '.git/ORIG_HEAD'), marker.mainHead + '\n');
fs.writeFileSync(path.join(root, '.git/SQUASH_MSG'), 'Squashed commit fixture replay\n');
const cli = req.resolve('@webpieces/agent-workflow-rules/claude-code-guards');
const payload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: 'installed-probe',
    cwd: root,
    tool_name: 'Edit',
    tool_input: {
        file_path: path.join(root, 'src/a.ts'),
        old_string: 'original',
        new_string: 'resolved',
    },
});
function hook() {
    const result = spawnSync(process.execPath, [cli], {
        cwd: root,
        input: payload,
        encoding: 'utf8',
        timeout: 30000,
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert(!/hook crashed|unexpectedly|invalid configuration|L0_/i.test(output), output);
    const denied = /"permissionDecision"\s*:\s*"deny"/.test(output);
    return { denied, status: result.status, output };
}
const recovery = hook();
assert.equal(recovery.denied, !fixed, recovery.output);
assert.deepEqual(fs.readFileSync(path.join(root, '.git/config')), associations);
assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
const results = {
    version,
    fixed,
    root,
    publicOwner: workflow.packageName,
    fixtureGitState: true,
    associationHash: createHash('sha256').update(associations).digest('hex'),
    markerHash: createHash('sha256').update(markerBytes).digest('hex'),
    recovery,
};
if (fixed) {
    // Genuine DESIGN still blocks on the exact same trusted merge context.
    fs.writeFileSync(
        path.join(root, '.git/config'),
        associations.toString().replace('phase = IMPLEMENT', 'phase = DESIGN'),
    );
    results.design = hook();
    assert.equal(results.design.denied, true, results.design.output);
    fs.writeFileSync(path.join(root, '.git/config'), associations);
    fs.writeFileSync(path.join(root, '.git/ORIG_HEAD'), 'd'.repeat(40));
    results.stale = hook();
    assert.equal(results.stale.denied, true, results.stale.output);
    fs.writeFileSync(path.join(root, '.git/ORIG_HEAD'), marker.mainHead + '\n');
    const policyFile = path.join(
        root,
        config.rulePacks.find((p) => p.package === workflow.packageName).config,
    );
    const entries = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
    fs.writeFileSync(path.join(root, '.git/HEAD'), 'ref: refs/heads/dean/unregistered\n');
    results.migrationBlock = hook();
    assert.equal(results.migrationBlock.denied, true, results.migrationBlock.output);
    entries['work-phase-guard'].unregisteredWork = 'ALLOW';
    fs.writeFileSync(policyFile, JSON.stringify(entries));
    results.migrationAllow = hook();
    assert.equal(results.migrationAllow.denied, false, results.migrationAllow.output);
    fs.writeFileSync(path.join(root, '.git/HEAD'), `ref: refs/heads/${marker.squashBranch}\n`);
    fs.writeFileSync(
        path.join(root, '.git/config'),
        associations.toString().replace('phase = IMPLEMENT', 'phase = DESIGN'),
    );
    entries['work-phase-guard'].mode = 'OFF';
    fs.writeFileSync(policyFile, JSON.stringify(entries));
    results.independentOff = hook();
    assert.equal(results.independentOff.denied, false, results.independentOff.output);
    entries['work-phase-guard'].mode = 'ON';
    fs.writeFileSync(policyFile, JSON.stringify(entries));
    results.restoredOn = hook();
    assert.equal(results.restoredOn.denied, true, results.restoredOn.output);
    assert.equal(
        JSON.stringify(
            JSON.parse(fs.readFileSync(path.join(root, 'webpieces.config.json'), 'utf8')).commands,
        ),
        commandBytes,
    );
    results.preservedCommands = config.commands;
}
console.log(JSON.stringify(results, null, 2));
