import { specTempDirs } from '@webpieces/tooling-testkit';
/**
 * Shared scaffolding for the DI-graph analyzer specs.
 *
 * Fixture projects are written to a temp directory at runtime (NOT checked in
 * under src/ — the lib build would try to compile them). Each fixture is a mini
 * workspace: <tmp>/proj/tsconfig.json + src/*.ts. This kit is imported by both
 * di-graph.spec.ts and di-graph-external.spec.ts so the Fixture + node/edge
 * finders live in exactly one place.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createProjectProgram } from '../di-graph/program';
import { buildDiGraph } from '../di-graph/analyzer';
import { buildAngularDiGraph } from '../di-graph/angular-analyzer';
import { DiGraph, DiEdge, DiNode, DiRoot } from '../di-graph/model';
import { DesignGraphScript } from '../di-graph/design-graph-script';

/** Node's handle on the one levels/DOT implementation the browser also runs. */
const GRAPH_SCRIPT = new DesignGraphScript();


export const TSCONFIG = JSON.stringify({
    compilerOptions: {
        target: 'ES2022',
        module: 'commonjs',
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        moduleResolution: 'node',
    },
    include: ['src/**/*.ts'],
});

export class Fixture {
    workspaceRoot: string;
    projectRoot = 'proj';

    constructor(files: Record<string, string>) {
        this.workspaceRoot = specTempDirs.make('di-graph-spec-');
        const projDir = path.join(this.workspaceRoot, this.projectRoot);
        fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(projDir, 'tsconfig.json'), TSCONFIG);
        for (const name of Object.keys(files)) {
            const filePath = path.join(projDir, 'src', name);
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, files[name]);
        }
    }

    private program(): import('typescript').Program {
        const program = createProjectProgram(path.join(this.workspaceRoot, this.projectRoot));
        if (!program) throw new Error('program not created');
        return program;
    }

    build(includeLibraryRoots = false): DiGraph {
        return buildDiGraph(this.program(), this.workspaceRoot, this.projectRoot, 'proj', includeLibraryRoots);
    }

    buildAngular(): DiGraph {
        return buildAngularDiGraph(this.program(), this.workspaceRoot, this.projectRoot, 'proj');
    }

    /** Build a designed-lib graph: @DocumentDesign roots rendered as apiImplementation kind. */
    buildApiImpl(): DiGraph {
        return buildDiGraph(this.program(), this.workspaceRoot, this.projectRoot, 'proj', false, 'apiImplementation');
    }

    cleanup(): void {
        fs.rmSync(this.workspaceRoot, { recursive: true, force: true });
    }
}

/** A graph node as seen from one root: the node's fields plus its level in that root's tree. */
export class LeveledNode extends DiNode {
    level = 0;
}

/**
 * One root's tree, computed on read the way every design reader does (design.json stores each
 * node and edge once; a root's tree is what it reaches). The specs assert against this view.
 */
export class DesignView {
    constructor(
        public readonly root: string,
        public readonly rootKind: DiRoot['rootKind'],
        public readonly file: string,
        public readonly maxLevel: number,
        public readonly unresolved: string[],
        public readonly nodes: LeveledNode[],
        public readonly edges: DiEdge[],
    ) {}
}

export function designFor(graph: DiGraph, root: string): DesignView | undefined {
    const entry = graph.roots.find((r: DiRoot) => r.root === root);
    if (!entry) return undefined;
    const tree = GRAPH_SCRIPT.rootTree(graph, entry.root);
    const nodes = tree.nodes.map((n: DiNode) =>
        Object.assign(new LeveledNode(n.id, n.className, n.kind, n.scope, n.file), n, {
            level: tree.levels.get(n.id) ?? 0,
        }),
    );
    return new DesignView(entry.root, entry.rootKind, entry.file, entry.maxLevel, entry.unresolved, nodes, tree.edges);
}

export function rootNames(graph: DiGraph): string[] {
    return graph.roots.map((r: DiRoot) => r.root);
}

export function allEdges(graph: DiGraph): DiEdge[] {
    return graph.edges;
}

export function allNodes(graph: DiGraph): DiNode[] {
    return graph.nodes;
}

export function allUnresolved(graph: DiGraph): string[] {
    return graph.roots.flatMap((r: DiRoot) => r.unresolved);
}

/** Find an edge anywhere in the graph. */
export function edge(graph: DiGraph, from: string, to: string): DiEdge | undefined {
    return allEdges(graph).find((e: DiEdge) => e.from === from && e.to === to);
}

/** Find a node anywhere in the graph. */
export function node(graph: DiGraph, id: string): DiNode | undefined {
    return allNodes(graph).find((n: DiNode) => n.id === id);
}

/** Find a node within one root's tree, with its level from that root. */
export function nodeIn(design: DesignView | undefined, id: string): LeveledNode | undefined {
    return design?.nodes.find((n: LeveledNode) => n.id === id);
}
