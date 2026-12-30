/**
 * Issue #1576: the production DI graph never contains test doubles, and each node/edge is stored once.
 *
 * Drives the analyzer end to end over a fixture project (real tsconfig, real ts.Program) whose specs
 * provide fakes — exactly the shape that made a consumer's design.json 74 MB — and asserts on the
 * three files that leave the generator: design.json, design.md and design.html.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { writeDesignFiles } from '../../executors/di-graph-generate/executor';
import { DiEdge, DiGraph, DiNode, DiRoot } from '../di-graph/model';
import { Fixture } from './di-graph-testkit';

const TOKEN_STORE = `
import { Injectable } from '@angular/core';
@Injectable({ providedIn: 'root' })
export class TokenStore { currentUserId(): string { return ''; } }
`;

function page(name: string): string {
    return `
import { Component, inject } from '@angular/core';
import { TokenStore } from '../token-store';
@Component({ selector: 'app-${name}', template: '' })
export class ${name}Component {
  private tokens = inject(TokenStore);
}
`;
}

/** A spec that provides a fake TokenStore — before #1576 this became a node every page pointed at. */
function fakeSpec(name: string): string {
    return `
import { TestBed } from '@angular/core/testing';
import { TokenStore } from '../token-store';
import { ${name}Component } from './${name.toLowerCase()}.component';
TestBed.configureTestingModule({
  providers: [{ provide: TokenStore, useValue: { currentUserId: (): string => 'learner-1' } }],
});
export const subject = ${name}Component;
`;
}

const PAGES = ['Home', 'Lesson', 'Profile'];

function angularFixture(): Record<string, string> {
    const files: Record<string, string> = {
        'token-store.ts': TOKEN_STORE,
        'app.routes.ts': `
import { Routes } from '@angular/router';
${PAGES.map((p: string) => `import { ${p}Component } from './${p.toLowerCase()}/${p.toLowerCase()}.component';`).join('\n')}
export const routes: Routes = [
${PAGES.map((p: string) => `  { path: '${p.toLowerCase()}', component: ${p}Component },`).join('\n')}
];
`,
        // A spec-support kit and a __tests__ fixture that ALSO provide fakes.
        'testing/fakes.spec-support.ts': `
import { TokenStore } from '../token-store';
export const FAKE_PROVIDERS = [{ provide: TokenStore, useValue: { currentUserId: (): string => 'kit' } }];
`,
        '__tests__/fixture.ts': `
import { TokenStore } from '../token-store';
export const MORE_PROVIDERS = [{ provide: TokenStore, useValue: { currentUserId: (): string => 'fixture' } }];
`,
    };
    for (const p of PAGES) {
        files[`${p.toLowerCase()}/${p.toLowerCase()}.component.ts`] = page(p);
        files[`${p.toLowerCase()}/${p.toLowerCase()}.component.spec.ts`] = fakeSpec(p);
    }
    return files;
}

const TEST_FILE = /\.(spec|test)(-support)?\.ts$|\/__tests__\//;

describe('di-graph — test-source providers never enter the graph (#1576)', () => {
    let fixture: Fixture;
    let graph: DiGraph;
    let outDir: string;

    beforeAll(() => {
        fixture = new Fixture(angularFixture());
        graph = fixture.buildAngular();
        outDir = path.join(fixture.workspaceRoot, fixture.projectRoot);
        writeDesignFiles(outDir, fixture.projectRoot, graph);
    });

    afterAll(() => fixture.cleanup());

    function read(name: string): string {
        return fs.readFileSync(path.join(outDir, name), 'utf-8');
    }

    it('has no node whose binding comes from a test file, and no edge to one', () => {
        const json = JSON.parse(read('design.json')) as { nodes: DiNode[]; edges: DiEdge[]; roots: DiRoot[] };
        expect(json.nodes.filter((n: DiNode) => TEST_FILE.test(n.file))).toEqual([]);
        expect(json.nodes.filter((n: DiNode) => n.kind === 'constant')).toEqual([]);
        const ids = new Set(json.nodes.map((n: DiNode) => n.id));
        expect(json.edges.filter((e: DiEdge) => !ids.has(e.to) || !ids.has(e.from))).toEqual([]);
    });

    it('resolves every page to the ONE production TokenStore', () => {
        expect(graph.nodes.filter((n: DiNode) => n.className === 'TokenStore').map((n: DiNode) => n.id)).toEqual(['TokenStore']);
        for (const p of PAGES) {
            expect(graph.edges.filter((e: DiEdge) => e.from === `${p}Component`).map((e: DiEdge) => e.to)).toEqual(['TokenStore']);
        }
    });

    it('stores the shared service once: N roots, N+1 nodes, N edges', () => {
        const json = JSON.parse(read('design.json')) as { schemaVersion: number; nodes: DiNode[]; edges: DiEdge[]; roots: DiRoot[] };
        expect(json.schemaVersion).toBe(3);
        expect(json.roots.map((r: DiRoot) => r.root)).toEqual(['HomeComponent', 'LessonComponent', 'ProfileComponent']);
        expect(json.roots.map((r: DiRoot) => r.maxLevel)).toEqual([1, 1, 1]);
        expect(json.nodes).toHaveLength(PAGES.length + 1);
        expect(json.edges).toHaveLength(PAGES.length);
    });

    it('design.md and design.html name no test file and list TokenStore once', () => {
        for (const name of ['design.md', 'design.html']) {
            const text = read(name);
            // (design.md's legend names the excluded PATTERNS; no actual test FILE may appear.)
            expect(text).not.toMatch(/proj\/src\/[^\s)`"]*(\.spec|__tests__)/);
            expect(text).not.toContain('learner-1');
        }
        const md = read('design.md');
        expect(md.match(/^- `TokenStore` /gm)).toHaveLength(1);
        expect(md).toMatch(/^- `HomeComponent` \(component, Level 0…1, proj\/src\/home\/home\.component\.ts\) → `TokenStore`$/m);
    });
});
