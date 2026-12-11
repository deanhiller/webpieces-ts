import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { DeclaredProject } from './design-doc';

/** The generated project graph every webpieces repo commits; its entries name each project's folder. */
export const DEPENDENCIES_JSON = path.join('architecture', 'dependencies.json');

/**
 * Expands a design's declared PROJECTS into path globs (#1529): `<project dir>/**`, so a design checklist's
 * `patterns` match a project exactly as they match a file inside it. The project's directory is the folder
 * of its `responsibilitiesFile` in `architecture/dependencies.json` — the one place that maps an nx project
 * name to where it lives, without running nx.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class ProjectPaths {
    /** One `<dir>/**` glob per project, in declaration order. Refuses a name the graph does not know. */
    globs(repoRoot: string, projects: readonly DeclaredProject[]): string[] {
        if (projects.length === 0) return [];
        const dirs = this.projectDirs(repoRoot);
        const unknown = projects.filter((p: DeclaredProject): boolean => !dirs.has(p.project)).map((p: DeclaredProject): string => p.project);
        if (unknown.length > 0) {
            throw new InformAiError(`design.json names project(s) ${unknown.map((n: string): string => `"${n}"`).join(', ')} that `
                + `${DEPENDENCIES_JSON} does not list. Use the nx project name exactly as it appears there, or name the `
                + 'files under "filesToChange" instead.');
        }
        return projects.map((p: DeclaredProject): string => `${dirs.get(p.project) as string}/**`);
    }

    // project name → repo-relative directory (forward slashes), from each project's responsibilitiesFile.
    private projectDirs(repoRoot: string): Map<string, string> {
        const file = path.join(repoRoot, DEPENDENCIES_JSON);
        if (!fs.existsSync(file)) {
            throw new InformAiError(`design.json names projects, but this repo has no ${DEPENDENCIES_JSON} to find them in. `
                + 'Name the files under "filesToChange" instead.');
        }
        const out = new Map<string, string>();
        // webpieces-disable no-any-unknown -- the generated graph is opaque JSON; only projects[*].responsibilitiesFile is read
        const projects = this.parse(file)['projects'] as Record<string, Record<string, unknown>> | undefined;
        for (const [name, entry] of Object.entries(projects ?? {})) {
            const responsibilities = entry['responsibilitiesFile'];
            if (typeof responsibilities === 'string' && responsibilities !== '') {
                out.set(name, path.posix.dirname(responsibilities.replace(/\\/g, '/')));
            }
        }
        return out;
    }

    // webpieces-disable no-any-unknown -- parsed JSON is opaque until narrowed by the caller
    private parse(file: string): Record<string, unknown> {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: an unreadable graph becomes the AI-facing refusal
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- parsed JSON is opaque until narrowed
            return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        } catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(`${file} is not readable JSON (${error.message}). Name the files under "filesToChange" instead.`, { cause: error });
        }
    }
}
