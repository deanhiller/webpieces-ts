import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/**
 * The shape of `design.json` (#1529), printed by `wp-start-work` when work starts in DESIGN and by
 * `wp-review-design` when the file does not parse. ONE copy, so the two can never describe different files.
 */
export const DESIGN_SCHEMA =
    '{\n' +
    '  "kind": "bug | feature",\n' +
    '  "title": "…",\n' +
    '  "problem": "…",\n' +
    '  "design": "markdown: data flow, failure modes, offline and slow-network behaviour, alternatives rejected",\n' +
    '  "projectsToChange": [ { "project": "<nx project>", "why": "…" } ],\n' +
    '  "filesToChange": [ { "path": "<repo-relative>", "change": "add | modify | delete", "why": "…" } ],\n' +
    '  "testPlan": "feature tests (.claude/rules/feature-testing.md)"\n' +
    '}\n' +
    'Either list may be empty, but not both; a project counts as one file.';

const KINDS: readonly string[] = ['bug', 'feature'];
const CHANGES: readonly string[] = ['add', 'modify', 'delete'];
const TEXT_FIELDS: readonly string[] = ['title', 'problem', 'design', 'testPlan'];
const KNOWN_KEYS: readonly string[] = ['kind', ...TEXT_FIELDS, 'projectsToChange', 'filesToChange'];

/** One file the design expects to change. Data-only. */
export class DeclaredFile {
    constructor(
        readonly path: string,
        readonly change: string,
        readonly why: string,
    ) {}
}

/** One nx project the design expects to change, as a whole. Data-only. */
export class DeclaredProject {
    constructor(
        readonly project: string,
        readonly why: string,
    ) {}
}

/** A parsed, validated design.json. Data-only. */
export class DesignDoc {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly kind: string,
        readonly title: string,
        readonly problem: string,
        readonly design: string,
        readonly testPlan: string,
        readonly projects: DeclaredProject[],
        readonly files: DeclaredFile[],
    ) {}

    /** What `designReviewMinFiles` is compared against: every declared file, and each project as one. */
    declaredCount(): number {
        return this.files.length + this.projects.length;
    }
}

/**
 * Reads and validates `design.json` (#1529). The declared lists are BEST EFFORT — nothing later checks the
 * diff against them, and drift is fine — so validation is only about whether the file says anything a
 * reviewer can review: the prose fields present, each entry well-formed, and at least one declared path.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class DesignDocReader {
    /** The parsed design, or an InformAiError listing EVERY problem with the schema to write instead. */
    read(designPath: string): DesignDoc {
        if (!fs.existsSync(designPath)) {
            throw new InformAiError(`There is no design yet: write ${designPath} in this shape:\n${DESIGN_SCHEMA}`);
        }
        const raw = this.parseObject(designPath);
        const problems: string[] = [];
        const unknown = Object.keys(raw).filter((k: string): boolean => !KNOWN_KEYS.includes(k));
        if (unknown.length > 0) problems.push(`unknown field(s) ${unknown.map((k: string): string => `"${k}"`).join(', ')}`);
        const kind = this.text(raw, 'kind');
        if (!KINDS.includes(kind)) problems.push(`"kind" must be one of ${KINDS.join(' | ')}`);
        for (const field of TEXT_FIELDS) {
            if (this.text(raw, field) === '') problems.push(`"${field}" must be a non-empty string`);
        }
        const projects = this.projects(raw['projectsToChange'], problems);
        const files = this.files(raw['filesToChange'], problems);
        if (projects.length === 0 && files.length === 0 && problems.length === 0) {
            problems.push('"projectsToChange" and "filesToChange" are both empty — name at least one file or project');
        }
        if (problems.length > 0) {
            throw new InformAiError(`${designPath} is not a reviewable design:\n`
                + problems.map((p: string): string => `  • ${p}`).join('\n')
                + `\nThe shape:\n${DESIGN_SCHEMA}`);
        }
        return new DesignDoc(kind, this.text(raw, 'title'), this.text(raw, 'problem'), this.text(raw, 'design'),
            this.text(raw, 'testPlan'), projects, files);
    }

    /**
     * The design's REVISION: a sha256 of its bytes. A design round is judged against this the way a PR
     * round is judged against a commit — a fix is a design.json whose hash moved.
     */
    hash(designPath: string): string {
        if (!fs.existsSync(designPath)) return '';
        return crypto.createHash('sha256').update(fs.readFileSync(designPath)).digest('hex');
    }

    // webpieces-disable no-any-unknown -- one entry list of the opaque design object, narrowed here
    private projects(value: unknown, problems: string[]): DeclaredProject[] {
        return this.entries(value, 'projectsToChange', problems).map((e: Record<string, unknown>, i: number): DeclaredProject => {
            const project = this.text(e, 'project');
            if (project === '') problems.push(`projectsToChange[${i}].project must be a non-empty string`);
            return new DeclaredProject(project, this.text(e, 'why'));
        });
    }

    // webpieces-disable no-any-unknown -- one entry list of the opaque design object, narrowed here
    private files(value: unknown, problems: string[]): DeclaredFile[] {
        return this.entries(value, 'filesToChange', problems).map((e: Record<string, unknown>, i: number): DeclaredFile => {
            const file = this.text(e, 'path').replace(/\\/g, '/');
            if (file === '') problems.push(`filesToChange[${i}].path must be a non-empty string`);
            else if (path.isAbsolute(file) || file.split('/').includes('..')) problems.push(`filesToChange[${i}].path "${file}" must be repo-relative`);
            const change = this.text(e, 'change');
            if (!CHANGES.includes(change)) problems.push(`filesToChange[${i}].change must be one of ${CHANGES.join(' | ')}`);
            return new DeclaredFile(file, change, this.text(e, 'why'));
        });
    }

    // webpieces-disable no-any-unknown -- the opaque list is narrowed to objects here
    private entries(value: unknown, field: string, problems: string[]): Record<string, unknown>[] {
        if (value === undefined) return [];
        if (!Array.isArray(value)) {
            problems.push(`"${field}" must be an array`);
            return [];
        }
        // webpieces-disable no-any-unknown -- each element is checked before use
        return value.filter((e: unknown, i: number): boolean => {
            const ok = typeof e === 'object' && e !== null && !Array.isArray(e);
            if (!ok) problems.push(`${field}[${i}] must be an object`);
            return ok;
        // webpieces-disable no-any-unknown -- narrowed to plain objects by the filter above
        }) as Record<string, unknown>[];
    }

    // webpieces-disable no-any-unknown -- one field of the opaque design object, narrowed to a trimmed string
    private text(raw: Record<string, unknown>, key: string): string {
        const value = raw[key];
        return typeof value === 'string' ? value.trim() : '';
    }

    // webpieces-disable no-any-unknown -- design.json is opaque until read() narrows every field
    private parseObject(designPath: string): Record<string, unknown> {
        // webpieces-disable no-any-unknown -- parsed JSON is opaque until narrowed
        let parsed: unknown = null;
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: a JSON syntax error becomes the AI-facing refusal
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            parsed = JSON.parse(fs.readFileSync(designPath, 'utf8'));
        } catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(`${designPath} is not valid JSON (${error.message}). The shape:\n${DESIGN_SCHEMA}`, { cause: error });
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new InformAiError(`${designPath} must be ONE JSON object. The shape:\n${DESIGN_SCHEMA}`);
        }
        // webpieces-disable no-any-unknown -- narrowed to a plain object just above
        return parsed as Record<string, unknown>;
    }
}
