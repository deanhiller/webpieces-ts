import { specTempDirs } from '@webpieces/tooling-testkit';
/**
 * Tests for the AI metadata enrichment of architecture/dependencies.json:
 * shortDescription extraction, framework resolution, and enrichGraph()
 * aggregate validation against a temp fixture workspace.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { EnhancedGraph, GraphEntry } from '../graph-sorter';
import { ProjectInfo } from '../project-info';
import { resolveFramework } from '../framework-resolver';
import {
    extractShortDescription,
    validateShortDescription,
    MAX_SHORT_DESCRIPTION_LENGTH,
} from '../responsibilities';
import { enrichGraph, MetadataValidationError, validateLibraryTypesMatch, validateRoleDependencies } from '../graph-metadata';
import { resolveRole } from '../role-resolver';
import { toError } from '../../toError';


describe('extractShortDescription', () => {
    it('takes the first paragraph after the heading', () => {
        const md = '# Responsibilities — http-routing\n\nMatches filters to routes.\n\n## Detail\nMore text.\n';
        expect(extractShortDescription(md)).toBe('Matches filters to routes.');
    });

    it('collapses a multi-line paragraph to single spaces', () => {
        const md = '# Title\n\nLine one\nline two\nline three.\n\nSecond paragraph.\n';
        expect(extractShortDescription(md)).toBe('Line one line two line three.');
    });

    it('skips multiple leading headings and blank lines', () => {
        const md = '# A\n\n## B\n\n\nThe summary.\n';
        expect(extractShortDescription(md)).toBe('The summary.');
    });

    it('returns empty string for a file with only headings', () => {
        expect(extractShortDescription('# Only a heading\n\n## And another\n')).toBe('');
    });

    it('works without any heading', () => {
        expect(extractShortDescription('Just a summary.\n\n## Detail\n')).toBe('Just a summary.');
    });
});

describe('validateShortDescription', () => {
    it('accepts a normal summary', () => {
        expect(validateShortDescription('A fine summary.', 'x/responsibilities.md')).toBeNull();
    });

    it('rejects an empty summary', () => {
        const problem = validateShortDescription('', 'x/responsibilities.md');
        expect(problem).toContain('no summary paragraph');
    });

    it('rejects a summary over the max length', () => {
        const long = 'a'.repeat(MAX_SHORT_DESCRIPTION_LENGTH + 1);
        const problem = validateShortDescription(long, 'x/responsibilities.md');
        expect(problem).toContain(`max ${MAX_SHORT_DESCRIPTION_LENGTH}`);
    });
});

let tmpRoot: string;

beforeAll(() => {
    tmpRoot = specTempDirs.make('wp-framework-');
});

afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeProject(name: string, pkgJson: object | null): ProjectInfo {
    const root = path.join('projects', name);
    fs.mkdirSync(path.join(tmpRoot, root), { recursive: true });
    if (pkgJson !== null) {
        fs.writeFileSync(path.join(tmpRoot, root, 'package.json'), JSON.stringify(pkgJson), 'utf-8');
    }
    return new ProjectInfo(name, root, []);
}

describe('resolveFramework', () => {
    it('explicit framework tag wins over inference (single-element env set)', () => {
        const info = writeProject('tagged', { dependencies: { react: '18.0.0' } });
        const tagged = new ProjectInfo(info.name, info.root, ['framework:angular']);
        const resolution = resolveFramework(tagged, tmpRoot);
        expect(resolution.frameworks).toEqual(['angular']);
        expect(resolution.problem).toBeNull();
    });

    it('resolves MULTIPLE framework tags to an env set', () => {
        const info = new ProjectInfo('multi', 'projects/multi', ['framework:browser', 'framework:node']);
        const resolution = resolveFramework(info, tmpRoot);
        expect(resolution.frameworks).toEqual(['browser', 'node']);
        expect(resolution.problem).toBeNull();
    });

    it('de-duplicates repeated framework tags', () => {
        const info = new ProjectInfo('dupe', 'projects/dupe', ['framework:node', 'framework:node']);
        expect(resolveFramework(info, tmpRoot).frameworks).toEqual(['node']);
    });

    it('reports a problem for an empty framework value', () => {
        const info = new ProjectInfo('blank', 'projects/blank', ['framework:']);
        const resolution = resolveFramework(info, tmpRoot);
        expect(resolution.frameworks).toBeNull();
        expect(resolution.problem).toContain('empty value');
    });

    it('infers angular from @angular/core', () => {
        const info = writeProject('ng', { dependencies: { '@angular/core': '20.0.0' } });
        expect(resolveFramework(info, tmpRoot).frameworks).toEqual(['angular']);
    });

    it('infers react from react dependency', () => {
        const info = writeProject('rx', { devDependencies: { react: '18.0.0' } });
        expect(resolveFramework(info, tmpRoot).frameworks).toEqual(['react']);
    });

    it('infers react-native (not react) when both react and react-native are dependencies', () => {
        const info = writeProject('rn', { dependencies: { react: '19.0.0', 'react-native': '0.80.0' } });
        expect(resolveFramework(info, tmpRoot).frameworks).toEqual(['react-native']);
    });

    it('infers express from express dependency', () => {
        const info = writeProject('ex', { dependencies: { express: '5.0.0' } });
        expect(resolveFramework(info, tmpRoot).frameworks).toEqual(['express']);
    });

    it('is a PROBLEM (no silent "all") when nothing is inferable from package.json', () => {
        const info = writeProject('lib', { dependencies: { inversify: '7.0.0' } });
        const resolution = resolveFramework(info, tmpRoot);
        expect(resolution.frameworks).toBeNull();
        expect(resolution.problem).toContain('no');
    });

    it('is a PROBLEM when there is no framework tag and no package.json', () => {
        const info = writeProject('bare', null);
        const resolution = resolveFramework(info, tmpRoot);
        expect(resolution.frameworks).toBeNull();
        expect(resolution.problem).toContain('declare the env set');
    });
});

function graphOf(entries: Record<string, { framework?: string[]; dependsOn: string[] }>): EnhancedGraph {
    const graph: EnhancedGraph = {};
    for (const [name, entry] of Object.entries(entries)) {
        graph[name] = { level: 0, dependsOn: entry.dependsOn, framework: entry.framework };
    }
    return graph;
}

describe('validateLibraryTypesMatch (up-set lattice on env sets)', () => {
    it('lets react consume its own browser ancestor (react → browser)', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ web: { framework: ['react'], dependsOn: ['lib'] }, lib: { framework: ['browser'], dependsOn: [] } }),
            problems
        );
        expect(problems).toEqual([]);
    });

    it('allows same-env dependencies', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ svr: { framework: ['express'], dependsOn: ['http'] }, http: { framework: ['express'], dependsOn: [] } }),
            problems
        );
        expect(problems).toEqual([]);
    });

    it('lets both express and react depend on a browser+node lib', () => {
        const dual = { web: { framework: ['react'], dependsOn: ['shared'] }, api: { framework: ['express'], dependsOn: ['shared'] }, shared: { framework: ['browser', 'node'], dependsOn: [] } };
        const problems: string[] = [];
        validateLibraryTypesMatch(graphOf(dual), problems);
        expect(problems).toEqual([]);
    });

    it('rejects an express app depending on a browser-only lib', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ api: { framework: ['express'], dependsOn: ['ui'] }, ui: { framework: ['browser'], dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("'api' [express] must not depend on 'ui' [browser]");
    });

    it('rejects a react app depending on a node-only lib', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ web: { framework: ['react'], dependsOn: ['svc'] }, svc: { framework: ['node'], dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("'web' [react] must not depend on 'svc' [node]");
    });

    it('rejects a browser+node consumer when the dep only covers one env', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ dual: { framework: ['browser', 'node'], dependsOn: ['b'] }, b: { framework: ['browser'], dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        // the node env is unsatisfiable by a browser-only dep
        expect(problems[0]).toContain('node');
    });

    it('refuses a react-native consumer depending on a browser-only lib — react-native is not a browser (#1064 D6)', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ shell: { framework: ['react-native'], dependsOn: ['idb'] }, idb: { framework: ['browser'], dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("'shell' [react-native] must not depend on 'idb' [browser]");
        expect(problems[0]).toContain('react-native→react-native only');
    });

    it('refuses a react-native consumer depending on a react (web) lib', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ shell: { framework: ['react-native'], dependsOn: ['web'] }, web: { framework: ['react'], dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
    });

    it('lets a react-native consumer depend on a universal (browser+node+react-native) lib and a browser+react-native lib', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({
                shell: { framework: ['react-native'], dependsOn: ['universal', 'rnBrowser'] },
                universal: { framework: ['browser', 'node', 'react-native'], dependsOn: [] },
                rnBrowser: { framework: ['browser', 'react-native'], dependsOn: [] },
            }),
            problems
        );
        expect(problems).toEqual([]);
    });

    it('skips edges where either endpoint has no resolved framework', () => {
        const problems: string[] = [];
        validateLibraryTypesMatch(
            graphOf({ a: { dependsOn: ['b'] }, b: { framework: ['angular'], dependsOn: [] } }),
            problems
        );
        expect(problems).toEqual([]);
    });
});

function roleGraphOf(entries: Record<string, { role?: string; dependsOn: string[] }>): EnhancedGraph {
    const graph: EnhancedGraph = {};
    for (const [name, entry] of Object.entries(entries)) {
        graph[name] = { level: 0, dependsOn: entry.dependsOn, role: entry.role };
    }
    return graph;
}

describe('validateRoleDependencies', () => {
    const graphOf = roleGraphOf;

    it('allows depending on lib and designed-lib', () => {
        const problems: string[] = [];
        validateRoleDependencies(
            graphOf({
                svr: { role: 'server', dependsOn: ['plain', 'designed'] },
                plain: { role: 'lib', dependsOn: [] },
                designed: { role: 'designed-lib', dependsOn: [] },
            }),
            problems
        );
        expect(problems).toEqual([]);
    });

    it('flags a lib depending on a server (inverted direction)', () => {
        const problems: string[] = [];
        validateRoleDependencies(
            graphOf({ a: { role: 'lib', dependsOn: ['svr'] }, svr: { role: 'server', dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("'a' (role:lib) must not depend on 'svr' (role:server)");
    });

    it('allows a server to depend on another server (e2e/orchestrator)', () => {
        const problems: string[] = [];
        validateRoleDependencies(
            graphOf({
                e2e: { role: 'server', dependsOn: ['svr1', 'svr2'] },
                svr1: { role: 'server', dependsOn: [] },
                svr2: { role: 'server', dependsOn: [] },
            }),
            problems
        );
        expect(problems).toEqual([]);
    });

    it('flags anything depending on a client (fully terminal)', () => {
        const problems: string[] = [];
        validateRoleDependencies(
            graphOf({ a: { role: 'server', dependsOn: ['ng'] }, ng: { role: 'client', dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("'ng' (role:client)");
    });

    it('skips edges whose target has no resolved role', () => {
        const problems: string[] = [];
        validateRoleDependencies(graphOf({ a: { role: 'lib', dependsOn: ['b'] }, b: { dependsOn: [] } }), problems);
        expect(problems).toEqual([]);
    });
});

describe('validateRoleDependencies — bundle role', () => {
    it('allows a bundle to depend on apps (it aggregates them)', () => {
        const problems: string[] = [];
        validateRoleDependencies(
            roleGraphOf({
                plugin: { role: 'bundle', dependsOn: ['toolA', 'toolB', 'svr'] },
                toolA: { role: 'app', dependsOn: [] },
                toolB: { role: 'app', dependsOn: [] },
                svr: { role: 'server', dependsOn: [] },
            }),
            problems
        );
        expect(problems).toEqual([]);
    });

    it('still flags a non-bundle lib depending on an app', () => {
        const problems: string[] = [];
        validateRoleDependencies(
            roleGraphOf({ a: { role: 'lib', dependsOn: ['tool'] }, tool: { role: 'app', dependsOn: [] } }),
            problems
        );
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("'a' (role:lib) must not depend on 'tool' (role:app)");
    });
});

describe('resolveRole', () => {
    function infoOf(tags: string[]): ProjectInfo {
        return new ProjectInfo('proj', 'packages/proj', tags);
    }

    it('reads the explicit role: tag', () => {
        expect(resolveRole(infoOf(['framework:express', 'role:server'])).role).toBe('server');
        expect(resolveRole(infoOf(['role:designed-lib'])).role).toBe('designed-lib');
    });

    it('defaults to lib when no role tag is present', () => {
        const res = resolveRole(infoOf(['framework:all']));
        expect(res.role).toBe('lib');
        expect(res.problem).toBeNull();
    });

    it('flags more than one role tag', () => {
        const res = resolveRole(infoOf(['role:server', 'role:lib']));
        expect(res.role).toBeNull();
        expect(res.problem).toContain('at most one');
    });

    it('flags an empty role value', () => {
        const res = resolveRole(infoOf(['role:']));
        expect(res.role).toBeNull();
        expect(res.problem).toContain('empty value');
    });
});

class FixtureProject {
    constructor(
        public readonly name: string,
        public readonly responsibilitiesMd: string | null,
        public readonly hasProjectJson: boolean,
        public readonly tags: string[] = [],
        // Raw design.json contents to write (when hasProjectJson). null → no file.
        public readonly designJson: string | null = null
    ) {}
}

let enrichTmpRoot: string;

function setupWorkspace(prefix: string, projects: FixtureProject[]): Map<string, ProjectInfo> {
    const infos = new Map<string, ProjectInfo>();
    for (const project of projects) {
        const root = path.join(prefix, project.name);
        fs.mkdirSync(path.join(enrichTmpRoot, root), { recursive: true });
        if (project.responsibilitiesMd !== null) {
            fs.writeFileSync(
                path.join(enrichTmpRoot, root, 'responsibilities.md'),
                project.responsibilitiesMd,
                'utf-8'
            );
        }
        if (project.hasProjectJson) {
            fs.writeFileSync(
                path.join(enrichTmpRoot, root, 'project.json'),
                JSON.stringify({ name: project.name }),
                'utf-8'
            );
        }
        if (project.designJson !== null) {
            fs.writeFileSync(path.join(enrichTmpRoot, root, 'design.json'), project.designJson, 'utf-8');
        }
        infos.set(project.name, new ProjectInfo(project.name, root, project.tags));
    }
    return infos;
}

function enrichAndCatch(graph: EnhancedGraph, infos: Map<string, ProjectInfo>): MetadataValidationError {
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        enrichGraph(graph, infos, enrichTmpRoot);
    } catch (err: unknown) {
        const error = toError(err);
        expect(error).toBeInstanceOf(MetadataValidationError);
        return error as MetadataValidationError;
    }
    throw new Error('expected enrichGraph to throw MetadataValidationError');
}

describe('enrichGraph', () => {
    beforeAll(() => {
        enrichTmpRoot = specTempDirs.make('wp-enrich-');
    });

    afterAll(() => {
        fs.rmSync(enrichTmpRoot, { recursive: true, force: true });
    });

    it('fills all metadata fields on a valid workspace', () => {
        // Non-empty roots[] → a real generated design → designFile set (clickable).
        const alphaDesign = JSON.stringify({ schemaVersion: 3, project: 'alpha', roots: [{ root: 'A' }], nodes: [], edges: [] });
        const infos = setupWorkspace('good', [
            new FixtureProject('alpha', '# Responsibilities — alpha\n\nDoes alpha things.\n', true,
                ['framework:node'], alphaDesign),
            new FixtureProject('beta', '# Responsibilities — beta\n\nDoes beta things.\n', false, [
                'framework:express',
            ]),
        ]);
        const graph: EnhancedGraph = {
            alpha: { level: 0, dependsOn: [] },
            beta: { level: 1, dependsOn: ['alpha'] },
        };

        enrichGraph(graph, infos, enrichTmpRoot);

        expect(graph['alpha'].framework).toEqual(['node']);
        expect(graph['alpha'].shortDescription).toBe('Does alpha things.');
        expect(graph['alpha'].responsibilitiesFile).toBe('good/alpha/responsibilities.md');
        expect(graph['alpha'].designFile).toBe('good/alpha/design.json');

        expect(graph['beta'].framework).toEqual(['express']);
        // no project.json → no generated design.json → no designFile
        expect(graph['beta'].designFile).toBeUndefined();
    });

    it('records the webpieces runtime packages a project declares, and omits the field otherwise', () => {
        const infos = setupWorkspace('runtime', [
            new FixtureProject('serves', '# R — serves\n\nServes routes.\n', true, ['framework:node']),
            new FixtureProject('legacy', '# R — legacy\n\nLegacy NestJS service.\n', true, [
                'framework:express',
            ]),
        ]);
        fs.writeFileSync(
            path.join(enrichTmpRoot, 'runtime/serves/package.json'),
            JSON.stringify({ dependencies: { '@webpieces/http-routing': 'catalog:' } }),
            'utf-8'
        );
        // core-context is NOT a marker — this is the orders-manager case, and it must stay absent.
        fs.writeFileSync(
            path.join(enrichTmpRoot, 'runtime/legacy/package.json'),
            JSON.stringify({ dependencies: { '@webpieces/core-context': 'catalog:', express: '4' } }),
            'utf-8'
        );
        const graph: EnhancedGraph = {
            serves: { level: 0, dependsOn: [] },
            legacy: { level: 0, dependsOn: [] },
        };

        enrichGraph(graph, infos, enrichTmpRoot);

        expect(graph['serves'].webpiecesRuntime).toEqual(['@webpieces/http-routing']);
        expect(graph['legacy'].webpiecesRuntime).toBeUndefined();
    });

    it('aggregates ALL problems across projects into one error', () => {
        const infos = setupWorkspace('bad', [
            new FixtureProject('missing', null, true, ['framework:node']),
            new FixtureProject('empty', '# Heading only\n', true, ['framework:node']),
            new FixtureProject(
                'toolong',
                '# T\n\n' + 'x'.repeat(MAX_SHORT_DESCRIPTION_LENGTH + 50) + '\n',
                true,
                ['framework:node']
            ),
        ]);
        const graph: EnhancedGraph = {
            missing: { level: 0, dependsOn: [] },
            empty: { level: 0, dependsOn: [] },
            toolong: { level: 0, dependsOn: [] },
        };

        const thrown = enrichAndCatch(graph, infos);

        expect(thrown.problems).toHaveLength(3);
        expect(thrown.message).toContain('missing required bad/missing/responsibilities.md');
        expect(thrown.message).toContain('no summary paragraph');
        expect(thrown.message).toContain('max ' + MAX_SHORT_DESCRIPTION_LENGTH);
    });

    it('#1179/#1216: products are exactly the declared product:<name> tags, and entry points are pinned to the top row', () => {
        const md = (name: string): string => `# R — ${name}\n\nDoes ${name} things.\n`;
        const infos = setupWorkspace('products', [
            new FixtureProject('lang-angular', md('lang-angular'), true, ['framework:angular', 'role:client', 'product:lang']),
            new FixtureProject('lang-server', md('lang-server'), true, ['framework:node', 'role:server', 'product:lang']),
            new FixtureProject('helper-server', md('helper-server'), true, ['framework:node', 'role:server', 'product:helper']),
            new FixtureProject('lang-apis', md('lang-apis'), true, ['framework:browser', 'framework:node', 'role:api-lib']),
            new FixtureProject('core', md('core'), true, ['framework:browser', 'framework:node', 'role:lib']),
            new FixtureProject('orphan', md('orphan'), true, ['framework:node', 'role:lib']),
        ]);
        const graph: EnhancedGraph = {
            core: { level: 0, dependsOn: [] },
            orphan: { level: 0, dependsOn: [] },
            'lang-apis': { level: 1, dependsOn: ['core'] },
            'helper-server': { level: 1, dependsOn: ['core'] },
            'lang-server': { level: 2, dependsOn: ['lang-apis'] },
            'lang-angular': { level: 2, dependsOn: ['lang-apis'] },
        };

        enrichGraph(graph, infos, enrichTmpRoot);

        expect(graph['lang-server'].products).toEqual(['lang']);
        expect(graph['helper-server'].products).toEqual(['helper']);
        // #1216: an untagged library is in no product, however many tagged projects depend on it.
        expect(graph['lang-apis'].products).toBeUndefined();
        expect(graph['core'].products).toBeUndefined();
        expect(graph['orphan'].products).toBeUndefined();
        // top = 1 + the highest library (lang-apis at L1) = 2; helper-server was L1.
        expect(graph['helper-server'].level).toBe(2);
        expect(graph['lang-server'].level).toBe(2);
        expect(graph['lang-angular'].level).toBe(2);
    });

    it('#1179: a workspace with no product tag writes no products field anywhere', () => {
        const infos = setupWorkspace('noproducts', [
            new FixtureProject('svc', '# R — svc\n\nServes.\n', true, ['framework:node', 'role:server']),
            new FixtureProject('lib', '# R — lib\n\nLibs.\n', true, ['framework:node', 'role:lib']),
        ]);
        const graph: EnhancedGraph = { lib: { level: 0, dependsOn: [] }, svc: { level: 1, dependsOn: ['lib'] } };
        enrichGraph(graph, infos, enrichTmpRoot);
        expect(Object.values(graph).some((entry: GraphEntry): boolean => 'products' in entry)).toBe(false);
    });

    it('#1179: a malformed product tag fails generation, naming the project', () => {
        const infos = setupWorkspace('badproduct', [
            new FixtureProject('svc', '# R — svc\n\nServes.\n', true, ['framework:node', 'role:server', 'product:Lang']),
            new FixtureProject('empty', '# R — empty\n\nEmpty.\n', true, ['framework:node', 'role:server', 'product:']),
        ]);
        const graph: EnhancedGraph = { svc: { level: 0, dependsOn: [] }, empty: { level: 0, dependsOn: [] } };
        const thrown = enrichAndCatch(graph, infos);
        expect(thrown.message).toContain("svc: product tag 'product:Lang' is malformed");
        expect(thrown.message).toContain("empty: product tag 'product:' is malformed");
    });

    it('reports projects absent from the nx project graph', () => {
        const graph: EnhancedGraph = { ghost: { level: 0, dependsOn: [] } };
        expect(() => enrichGraph(graph, new Map(), enrichTmpRoot)).toThrow(/ghost: not found/);
    });
});

describe('enrichGraph designFile gating', () => {
    beforeAll(() => {
        enrichTmpRoot = specTempDirs.make('wp-enrich-gate-');
    });
    afterAll(() => {
        fs.rmSync(enrichTmpRoot, { recursive: true, force: true });
    });

    /**
     * The invariant di-graph-generate relies on to STOP writing empty design files.
     *
     * A project with a project.json but no design.json must read exactly like one whose design.json
     * has an empty `designs[]` — both are "no design", neither is clickable. If these two ever
     * diverge, not writing the file stops being a no-op and the architecture viz starts lying.
     */
    it('treats a MISSING design.json identically to an empty one — the not-written case', () => {
        const infos = setupWorkspace('nodesignfile', [
            new FixtureProject('delta', '# Responsibilities — delta\n\nDoes delta things.\n', true,
                ['framework:node'], null),
        ]);
        const graph: EnhancedGraph = { delta: { level: 0, dependsOn: [] } };

        enrichGraph(graph, infos, enrichTmpRoot);

        expect(graph['delta'].designFile).toBeUndefined();
    });

    it('leaves designFile unset for a legacy design.json whose designs[] is empty', () => {
        // Pre-existing empty files linger until the next build reaps them, so this must keep working.
        const emptyDesign = JSON.stringify({ schemaVersion: 2, project: 'gamma', designs: [] });
        const infos = setupWorkspace('plainlib', [
            new FixtureProject('gamma', '# Responsibilities — gamma\n\nDoes gamma things.\n', true,
                ['framework:node'], emptyDesign),
        ]);
        const graph: EnhancedGraph = { gamma: { level: 0, dependsOn: [] } };

        enrichGraph(graph, infos, enrichTmpRoot);

        expect(graph['gamma'].designFile).toBeUndefined();
    });
});
