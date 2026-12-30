/**
 * DI Graph Serializer
 *
 * Deterministic serialization for design.json: every collection sorted, no
 * timestamps, workspace-relative posix paths only — so the committed file is
 * byte-identical across regenerations of an unchanged graph.
 *
 * Compact, one entry per line (#1576): each node, edge and root is a single-line JSON object on its
 * own line. There is no indentation (on a large graph indentation alone was ~40% of the file), but a
 * change still diffs as the lines of the entries that changed rather than as one rewritten line.
 */

import { DiEdge, DiGraph, DiNode, DiRoot } from './model';

function compareNodes(a: DiNode, b: DiNode): number {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function edgeKey(edge: DiEdge): string {
    return `${edge.from} ${edge.to} ${edge.tokenKey} ${edge.paramName}`;
}

function compareEdges(a: DiEdge, b: DiEdge): number {
    const keyA = edgeKey(a);
    const keyB = edgeKey(b);
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

// webpieces-disable no-function-outside-class -- pure comparator, matching compareNodes/compareEdges beside it
function compareRoots(a: DiRoot, b: DiRoot): number {
    return a.root < b.root ? -1 : a.root > b.root ? 1 : 0;
}

/** Sort all graph collections in place (stable output order). */
export function sortGraph(graph: DiGraph): DiGraph {
    graph.nodes.sort(compareNodes);
    graph.edges.sort(compareEdges);
    graph.roots.sort(compareRoots);
    for (const root of graph.roots) {
        root.unresolved = [...new Set(root.unresolved)].sort();
    }
    return graph;
}

/** `"key":[` + one compact entry per line + `]`. */
// webpieces-disable no-function-outside-class -- pure formatter helper, matching the sibling serializer functions
function entryLines(key: string, entries: object[]): string {
    if (entries.length === 0) return `"${key}":[]`;
    return `"${key}":[\n${entries.map((entry: object) => JSON.stringify(entry)).join(',\n')}\n]`;
}

/** Serialize a (sorted) graph to the design.json file content. */
export function toDesignJson(graph: DiGraph): string {
    sortGraph(graph);
    const head = `{"schemaVersion":${JSON.stringify(graph.schemaVersion)},"project":${JSON.stringify(graph.project)},`;
    const body = [
        entryLines('roots', graph.roots),
        entryLines('nodes', graph.nodes),
        entryLines('edges', graph.edges),
    ].join(',\n');
    return `${head}\n${body}}\n`;
}
