import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { injectable, bindingScopeValues } from 'inversify';
import { MachineApi, TimerApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/** Four days since last acquisition, followed by proof of inactivity; never an age-only eviction. */
export const NAMED_NODE_MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000;
const PRUNE_LIMIT = 32;

/** An acquisition pins the executable through its launching process or the actual agent session. */
class RuntimeOwner {
    constructor(
        readonly pid: number,
        readonly start: number | null,
    ) {}
}

/**
 * Cache lifecycle shared by build and session callers. Acquisition registers owners BEFORE inspecting
 * retirement; retirement marks BEFORE inspecting owners. Neither can slip past the other's check.
 * A retired generation is never reused. Empty tombstones reserve generation numbers (tiny metadata,
 * no executable payload); this avoids ABA races even when a provisioner is suspended indefinitely.
 */
@injectable(bindingScopeValues.Singleton)
export class NamedNodeCache {
    constructor(
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
    ) {}

    /** Acquire a reusable generation. The caller writes/validates only after this registers its owners. */
    acquire(bucket: string, ownerPid: number): string {
        fs.mkdirSync(bucket, { recursive: true });
        for (let generation = 0; ; generation++) {
            const entry = path.join(bucket, String(generation));
            if (fs.existsSync(`${entry}.retired`)) continue;
            fs.mkdirSync(entry, { recursive: true });
            const token = path.join(entry, `owner-${String(ownerPid)}.json`);
            const stage = path.join(entry, `registration-${randomUUID()}.tmp`);
            const owners = [new RuntimeOwner(ownerPid, this.machine.processStartMs(ownerPid))];
            fs.writeFileSync(stage, JSON.stringify(owners), { flag: 'wx' });
            fs.renameSync(stage, token);
            if (fs.existsSync(`${entry}.retired`) || !fs.existsSync(token)) continue;
            const now = new Date(this.timer.now());
            fs.utimesSync(entry, now, now);
            return entry;
        }
    }

    refresh(entry: string): void {
        const now = new Date(this.timer.now());
        fs.utimesSync(entry, now, now);
    }

    /** At most 32 payloads per pass. Incomplete process inspection retains everything. */
    prune(root: string, inUse: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const candidates = this.agedEntries(root, inUse);
            if (candidates.length === 0) return;
            const referenced = this.machine.referencedPaths(candidates);
            if (referenced === null) return;
            for (const entry of candidates) this.retire(entry, referenced.includes(entry));
            // webpieces-disable catch-must-propagate -- optional cache cleanup never fails a build or session
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    private agedEntries(root: string, inUse: string): string[] {
        const entries: string[] = [];
        for (const runtime of fs.readdirSync(root)) {
            const runtimeDir = path.join(root, runtime);
            if (!fs.lstatSync(runtimeDir).isDirectory()) continue;
            for (const name of fs.readdirSync(runtimeDir)) {
                const bucket = path.join(runtimeDir, name);
                if (!fs.lstatSync(bucket).isDirectory()) continue;
                for (const generation of fs.readdirSync(bucket)) {
                    const entry = path.join(bucket, generation);
                    if (
                        !/^\d+(\.trash-[a-f0-9-]+)?$/.test(generation) ||
                        entry === inUse ||
                        !fs.lstatSync(entry).isDirectory()
                    )
                        continue;
                    if (this.timer.now() - fs.statSync(entry).mtimeMs > NAMED_NODE_MAX_AGE_MS)
                        entries.push(entry);
                }
            }
        }
        // Oldest first guarantees eventual progress even when many aged entries remain live.
        return entries
            .sort((a: string, b: string): number => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
            .slice(0, PRUNE_LIMIT);
    }

    private retire(entry: string, referenced: boolean): void {
        // A permanent, external tombstone also prevents a delayed acquisition from recreating this path.
        fs.writeFileSync(`${entry}.retired`, '', { flag: 'a' });
        if (referenced || this.hasOwners(entry)) {
            // Revisiting live entries at the back of the age queue prevents starvation of inactive ones.
            this.refresh(entry);
            return;
        }
        // Reinspect after reconciling dead owners: one could have launched a descendant and exited
        // during the first snapshot. The retirement marker already excludes all new acquisitions.
        const finalReferences = this.machine.referencedPaths([entry]);
        if (finalReferences === null || finalReferences.includes(entry)) return;
        // Never delete an entry by its reusable name: two pruners may both have checked this generation.
        const trash = `${entry}.trash-${randomUUID()}`;
        fs.renameSync(entry, trash);
        fs.rmSync(trash, { recursive: true, force: true });
    }

    private hasOwners(entry: string): boolean {
        for (const file of fs.readdirSync(entry)) {
            if (!file.startsWith('owner-')) continue;
            const owners: RuntimeOwner[] = JSON.parse(fs.readFileSync(path.join(entry, file), 'utf8'));
            if (!Array.isArray(owners)) return true;
            for (const value of owners) {
                if (typeof value !== 'object' || value === null) return true;
                const owner = value as RuntimeOwner;
                if (!Number.isInteger(owner.pid) || owner.pid <= 1) return true;
                if (
                    owner.start !== null &&
                    (typeof owner.start !== 'number' || !Number.isFinite(owner.start))
                )
                    return true;
                if (!this.machine.isAlive(owner.pid)) continue;
                const started = this.machine.processStartMs(owner.pid);
                if (owner.start === null || started === null || started === owner.start)
                    return true;
            }
            fs.unlinkSync(path.join(entry, file));
        }
        return false;
    }
}
