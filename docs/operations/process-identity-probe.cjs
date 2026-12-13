#!/usr/bin/env node
// Retained manual macOS integration probe, not a source spec. Loads only public package owners/ports.
// Usage: node process-identity-probe.cjs <exact installed prefix> <empty disposable cache root>
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { once } = require('node:events');

const worker = process.argv[2] === '--worker';
const offset = worker ? 3 : 2;
const prefix = path.resolve(process.argv[offset]);
const cache = path.resolve(process.argv[offset + 1]);
const fromPrefix = createRequire(path.join(prefix, 'package.json'));
const ownerRequire = createRequire(fromPrefix.resolve('@webpieces/rules-config'));
const commonRequire = createRequire(fromPrefix.resolve('@webpieces/tooling-common'));
const me = fs.realpathSync(__filename);
const DAY = 24 * 60 * 60 * 1000;

function digest(file) {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function acquire(name, source, unknown = false) {
    commonRequire('reflect-metadata');
    const { Container } = ownerRequire('inversify');
    const { NodeProcessName } = fromPrefix('@webpieces/rules-config');
    const { MachineApi, MachineClient, ProcessBindings } = fromPrefix('@webpieces/tooling-common');
    // Existing machine filesystem port injects ONLY this disposable naming cache. HOME is untouched.
    class ProbeMachine extends MachineClient {
        homeDir() {
            return cache;
        }
        nodeExecPath() {
            return source;
        }
        referencedPaths(candidates) {
            return unknown ? null : super.referencedPaths(candidates);
        }
    }
    const container = new Container({ autobind: true });
    new ProcessBindings().bind(container);
    (await container.rebind(MachineApi)).toConstantValue(new ProbeMachine());
    const result = container.get(NodeProcessName).ensure(name, 'build');
    assert.equal(result.failure, '', result.failure);
    return path.join(result.dir, name);
}

function workerArgs(name, source, unknown = false) {
    return [...process.execArgv, me, '--worker', prefix, cache, name, source, String(unknown)];
}

function ensure(name, source, unknown = false) {
    const result = spawnSync(process.execPath, workerArgs(name, source, unknown), {
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).binary;
}

async function concurrentEnsure(name, source) {
    const child = spawn(process.execPath, workerArgs(name, source), {
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '',
        err = '';
    child.stdout.on('data', (chunk) => {
        out += chunk;
    });
    child.stderr.on('data', (chunk) => {
        err += chunk;
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, err);
    return JSON.parse(out).binary;
}

const children = [];
let ownsCache = false;
async function hold(binary) {
    const code = `const {spawnSync}=require('child_process');
        console.log(JSON.stringify({pid:process.pid,execPath:process.execPath}));
        process.stdin.on('data',()=>{const r=spawnSync(process.execPath,
        ['-e','console.log(process.execPath)'],{encoding:'utf8'});
        console.log(JSON.stringify({child:r.stdout.trim(),status:r.status,error:r.stderr}));});`;
    const child = spawn(binary, ['-e', code], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    const line = await nextLine(child);
    const info = JSON.parse(line);
    assert.equal(info.execPath, binary);
    return { child, info, binary };
}

function nextLine(child) {
    return new Promise((resolve, reject) => {
        let text = '';
        function data(chunk) {
            text += chunk;
            if (!text.includes('\n')) return;
            child.stdout.off('data', data);
            resolve(text.split('\n')[0]);
        }
        child.stdout.on('data', data);
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`child exited ${code}: ${text}`)));
    });
}

function kernelPaths(held) {
    const python = `import ctypes,json,sys
lib=ctypes.CDLL('/usr/lib/libproc.dylib')
lib.proc_pidpath.argtypes=[ctypes.c_int,ctypes.c_void_p,ctypes.c_uint32]
out={}
for p in sys.argv[1:]:
 b=ctypes.create_string_buffer(4096)
 n=lib.proc_pidpath(int(p),b,4096)
 assert n>0,p
 out[p]=b.value.decode()
print(json.dumps(out))`;
    const got = JSON.parse(
        execFileSync('python3', ['-c', python, ...held.map((p) => String(p.info.pid))], {
            encoding: 'utf8',
        }),
    );
    for (const p of held)
        assert.equal(got[String(p.info.pid)], p.binary, `proc_pidpath ${p.info.pid}`);
    return got;
}

function age(binary) {
    const entry = path.dirname(path.dirname(binary));
    const old = new Date(Date.now() - 6 * DAY);
    fs.utimesSync(entry, old, old);
}

function signature(file) {
    const r = spawnSync('codesign', ['--verify', '--verbose=2', file], { encoding: 'utf8' });
    return { status: r.status, text: r.stderr.replaceAll(file, '<binary>') };
}

function freeKB() {
    const rows = execFileSync('df', ['-k', cache], { encoding: 'utf8' }).trim().split('\n');
    return Number(rows.at(-1).trim().split(/\s+/)[3]);
}

async function main() {
    assert.equal(process.platform, 'darwin', 'manual kernel-path acceptance requires macOS');
    assert.ok(
        !fs.existsSync(cache) || fs.readdirSync(cache).length === 0,
        'cache must be empty/disposable',
    );
    fs.mkdirSync(cache, { recursive: true });
    ownsCache = true;
    commonRequire('reflect-metadata');
    const source = fs.realpathSync(process.execPath);
    const before = {
        hash: digest(source),
        mode: fs.statSync(source).mode,
        inode: fs.statSync(source).ino,
        signature: signature(source),
    };
    // Keep actual source byte/mode/inode/signature assertions above and below. Its kernel vnode
    // path may already be polluted by installed legacy hardlinks, so normal-Node OS assertions use
    // an independent disposable baseline, just as the original issue's isolated reproduction did.
    const referenceBin = path.join(cache, 'reference', 'bin');
    fs.mkdirSync(referenceBin, { recursive: true });
    const reference = path.join(referenceBin, 'node');
    execFileSync('/bin/cp', ['-c', '-p', source, reference]);
    const realLib = path.join(path.dirname(path.dirname(source)), 'lib');
    if (fs.existsSync(realLib)) fs.symlinkSync(realLib, path.join(cache, 'reference', 'lib'));
    assert.notEqual(fs.statSync(reference).ino, before.inode);
    assert.equal(digest(reference), before.hash);
    assert.equal(fs.statSync(reference).mode, before.mode);
    assert.deepEqual(signature(reference), before.signature);
    const a = ensure('wp-probe-a', source);
    const b = ensure('wp-probe-b', source);
    const inode = fs.statSync(a).ino;
    assert.notEqual(inode, before.inode);
    assert.notEqual(inode, fs.statSync(reference).ino);
    assert.notEqual(fs.statSync(b).ino, inode);
    assert.notEqual(fs.statSync(b).ino, before.inode);
    assert.equal(ensure('wp-probe-a', source), a);
    assert.equal(fs.statSync(a).ino, inode);
    // Provisioning called from an already named runtime must recover the same immutable identity.
    assert.equal(ensure('wp-probe-b', a), b);
    const same = await Promise.all([
        concurrentEnsure('wp-probe-a', source),
        concurrentEnsure('wp-probe-a', source),
    ]);
    assert.deepEqual(same, [a, a]);
    const cold = await Promise.all([
        concurrentEnsure('wp-probe-cold', source),
        concurrentEnsure('wp-probe-cold', source),
    ]);
    assert.equal(cold[0], cold[1]);
    assert.equal(digest(a), before.hash);
    assert.equal(fs.statSync(a).mode, before.mode);
    assert.deepEqual(signature(a), before.signature);
    assert.deepEqual(signature(b), before.signature);
    const held = await Promise.all([hold(reference), hold(a), hold(b)]);
    const firstPaths = kernelPaths(held);
    ensure('wp-probe-c', source);
    ensure('wp-probe-a', source);
    kernelPaths(held);
    // Real descendant/absolute-execPath behavior with a simulated aged filesystem timestamp.
    age(a);
    ensure('wp-prune-live', source);
    assert.ok(fs.existsSync(a), 'aged live executable must remain');
    const reply = nextLine(held[1].child);
    held[1].child.stdin.write('child\n');
    const launched = JSON.parse(await reply);
    assert.equal(launched.status, 0, launched.error);
    assert.equal(launched.child, a);
    kernelPaths(held);
    // Unknown OS inspection is explicitly simulated at the external MachineApi boundary.
    age(a);
    ensure('wp-prune-unknown', source, true);
    assert.ok(fs.existsSync(a));
    // Migration uses disposable hardlinks only; never the developer's wrappers or original source inode.
    const local = path.join(cache, 'local-node');
    fs.copyFileSync(source, local);
    const migration = path.join(cache, 'migration');
    const sibling = path.join(cache, 'sibling');
    fs.linkSync(local, migration);
    fs.linkSync(local, sibling);
    const { MachineClient } = fromPrefix('@webpieces/tooling-common');
    const machine = new MachineClient();
    const localBefore = {
        hash: digest(local),
        mode: fs.statSync(local).mode,
        ino: fs.statSync(local).ino,
        signature: signature(local),
    };
    assert.equal(
        machine.ensureExecutableCopy(local, migration, machine.executableIdentity(local)),
        '',
    );
    assert.notEqual(fs.statSync(migration).ino, localBefore.ino);
    assert.equal(fs.statSync(sibling).ino, localBefore.ino);
    assert.deepEqual(
        {
            hash: digest(local),
            mode: fs.statSync(local).mode,
            ino: fs.statSync(local).ino,
            signature: signature(local),
        },
        localBefore,
    );
    assert.deepEqual(signature(migration), localBefore.signature);
    // No staging alias was executed. First execution after migration must report its intended final path.
    const migrated = await hold(migration);
    kernelPaths([migrated]);
    const normal = path.join(cache, 'normal-copy');
    const clone = path.join(cache, 'cow-copy');
    const freeBefore = freeKB();
    fs.copyFileSync(source, normal);
    const freeNormal = freeKB();
    const cloneResult = spawnSync(
        'python3',
        [
            '-c',
            "import ctypes,sys; l=ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True); " +
                'r=l.clonefile(sys.argv[1].encode(),sys.argv[2].encode(),0); ' +
                'print(ctypes.get_errno()); sys.exit(0 if r==0 else 1)',
            source,
            clone,
        ],
        { encoding: 'utf8' },
    );
    const cloneSupported = cloneResult.status === 0;
    if (!cloneSupported) fs.copyFileSync(source, clone);
    const freeClone = freeKB();
    const disk = {
        bytes: fs.statSync(source).size,
        normalAllocated: fs.statSync(normal).blocks * 512,
        cloneAllocated: fs.statSync(clone).blocks * 512,
        cloneSupported,
        cloneErrno: cloneResult.stdout.trim(),
        normalVolumeDeltaKB: freeBefore - freeNormal,
        cloneVolumeDeltaKB: freeNormal - freeClone,
    };
    // Inactive cleanup after the last genuine dependent exits, with no pin to this probe's parent shell.
    for (const p of held.slice(1)) {
        p.child.stdin.end();
        await once(p.child, 'exit');
    }
    age(a);
    age(b);
    ensure('wp-prune-inactive', source);
    assert.equal(fs.existsSync(a), false, 'inactive executable must be reclaimed');
    assert.equal(fs.existsSync(b), false, 'inactive executable must be reclaimed');
    assert.deepEqual(
        {
            hash: digest(source),
            mode: fs.statSync(source).mode,
            inode: fs.statSync(source).ino,
            signature: signature(source),
        },
        before,
    );
    console.log(
        JSON.stringify(
            {
                prefix,
                package: fromPrefix.resolve('@webpieces/rules-config'),
                kernelPaths: firstPaths,
                agedAbsoluteChild: launched,
                unknownInspection: 'simulated external edge',
                disk,
                inactiveReclaimed: true,
                unchangedSource: before,
            },
            null,
            2,
        ),
    );
}

(async () => {
    try {
        if (worker) {
            const binary = await acquire(
                process.argv[5],
                process.argv[6],
                process.argv[7] === 'true',
            );
            console.log(JSON.stringify({ binary }));
        } else await main();
    } catch (err) {
        console.error(err.stack);
        process.exitCode = 1;
    } finally {
        for (const child of children) if (child.exitCode === null) child.kill();
        if (!worker && ownsCache && fs.existsSync(cache))
            fs.rmSync(cache, { recursive: true, force: true });
    }
})();
