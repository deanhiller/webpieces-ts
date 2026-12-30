/**
 * Design Graph Script — the ONE implementation of "a root's tree" and of its Graphviz DOT.
 *
 * design.json is normalized (#1576): nodes and edges are stored once and a root's tree is computed
 * on read. Two readers need that computation:
 *   - node (design.md's root levels, the tmp/webpieces `.dot` debug file, the specs), and
 *   - the browser (design.html embeds the normalized graph ONCE and draws each root's graph at view
 *     time, instead of embedding one pre-rendered DOT digraph per root — which re-copied every
 *     shared service into every root and is what made a 100-page Angular app's design.html 20 MB).
 *
 * So the code is written once, as browser-safe JavaScript in a string (the same pattern as
 * graph-node-menu.ts), and node runs those exact bytes through `vm`. The page and the specs
 * therefore exercise the same code; there is no TypeScript twin that could drift from it.
 *
 * Functions it defines (globals in the page):
 *   wpRootTree(graph, rootId) → { nodes, edges, levels: {id: level}, maxLevel }
 *   wpIsStacked(node)         → true for a transient class (drawn as a stack of instances)
 *   wpDesignDot(graph, root)  → the DOT digraph for one root (root = a design.json `roots[]` entry)
 */

import * as vm from 'vm';
import { DiEdge, DiGraph, DiNode, DiRoot } from './model';

/*
 * Written with String.raw so a DOT escape like '\\n' reaches the evaluated JavaScript exactly as
 * typed. The script uses no template literals of its own (a backtick would end this one).
 */
const SCRIPT = String.raw`
var WP_KIND_COLORS = {
    controller: '#E3F2FD',
    apiImplementation: '#E0F2F1',
    component: '#E8F5E9',
    'class': '#F5F5F5',
    constant: '#FFF3E0',
    dynamic: '#FFF3E0',
    unresolved: '#FCE4EC',
    external: '#EDE7F6',
    api: '#E1F5FE'
};

/*
 * A root's tree: the nodes reachable from rootId over graph.edges, the edges among them, and each
 * node's LONGEST-path depth from the root (root = 0). A node reached from several parents takes its
 * DEEPEST depth, so it always sits below everything that depends on it. Depths come from edge
 * relaxation bounded by the reachable count, which terminates even on a cycle; the root is pinned
 * at 0.
 */
function wpRootTree(graph, rootId) {
    var outgoing = {};
    for (var i = 0; i < graph.edges.length; i++) {
        var e = graph.edges[i];
        (outgoing[e.from] = outgoing[e.from] || []).push(e);
    }
    var reachable = {};
    var count = 0;
    var queue = [rootId];
    for (var q = 0; q < queue.length; q++) {
        var id = queue[q];
        if (reachable[id]) continue;
        reachable[id] = true;
        count++;
        var outs = outgoing[id] || [];
        for (var o = 0; o < outs.length; o++) {
            if (!reachable[outs[o].to]) queue.push(outs[o].to);
        }
    }
    var edges = [];
    for (var j = 0; j < graph.edges.length; j++) {
        if (reachable[graph.edges[j].from]) edges.push(graph.edges[j]);
    }
    var levels = {};
    for (var key in reachable) levels[key] = 0;
    for (var pass = 0; pass < count; pass++) {
        var changed = false;
        for (var k = 0; k < edges.length; k++) {
            var edge = edges[k];
            if (edge.to === rootId) continue;
            var candidate = levels[edge.from] + 1;
            if (candidate > levels[edge.to]) {
                levels[edge.to] = candidate;
                changed = true;
            }
        }
        if (!changed) break;
    }
    var nodes = [];
    var maxLevel = 0;
    for (var n = 0; n < graph.nodes.length; n++) {
        var node = graph.nodes[n];
        if (!reachable[node.id]) continue;
        nodes.push(node);
        if (levels[node.id] > maxLevel) maxLevel = levels[node.id];
    }
    return { nodes: nodes, edges: edges, levels: levels, maxLevel: maxLevel };
}

/*
 * A transient node is 1-to-many: EVERY arrow into it resolves its own instance, unlike a singleton
 * whose arrows all share one. Leaves (constant/dynamic) and unresolved boxes are never instances.
 */
function wpIsStacked(node) {
    if (node.kind === 'constant' || node.kind === 'dynamic' || node.kind === 'unresolved') return false;
    return node.scope === 'transient';
}

function wpDotEscape(text) {
    return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function wpDotNode(node, level) {
    var color = WP_KIND_COLORS[node.kind] || '#F5F5F5';
    var name = node.api
        ? wpDotEscape(node.api) + '\\n(' + wpDotEscape(node.className) + ')'
        : wpDotEscape(node.className);
    var label = name + '\\n(L' + level + ', ' + node.scope + ')';
    var styles = ['filled'];
    if (node.kind === 'constant' || node.kind === 'dynamic') styles.push('rounded');
    if (node.kind === 'unresolved') styles.push('dashed');
    if (node.kind === 'api') styles.push('rounded');
    if (node.kind === 'external' || node.kind === 'api') styles.push('bold');
    var isRootKind = node.kind === 'controller' || node.kind === 'apiImplementation' || node.kind === 'component';
    var isBoundary = node.kind === 'external' || node.kind === 'api';
    var penwidth = isRootKind || isBoundary ? ', penwidth=2' : '';
    var peripheries = isBoundary ? ', peripheries=2' : '';
    return '  "' + wpDotEscape(node.id) + '" [fillcolor="' + color + '", style="' + styles.join(',') +
        '", label="' + label + '"' + penwidth + peripheries + '];\n';
}

/*
 * One root's digraph: rankdir=TB with one { rank=same } layer per level, so the root sits on top and
 * injections fan downward. Edges are unlabeled — the arrow alone shows the dependency. Transient
 * nodes stay plain boxes here; the page paints the stack of instances over the SVG.
 */
function wpDesignDot(graph, root) {
    var tree = wpRootTree(graph, root.root);
    var dot = 'digraph "' + wpDotEscape(root.root) + '" {\n';
    dot += '  rankdir=TB;\n';
    dot += '  node [shape=box, fontname="Arial"];\n';
    dot += '  edge [fontname="Arial", fontsize=11];\n\n';
    for (var i = 0; i < tree.nodes.length; i++) dot += wpDotNode(tree.nodes[i], tree.levels[tree.nodes[i].id]);
    dot += '\n';
    var layers = {};
    var order = [];
    for (var j = 0; j < tree.nodes.length; j++) {
        var level = tree.levels[tree.nodes[j].id];
        if (!layers[level]) {
            layers[level] = [];
            order.push(level);
        }
        layers[level].push('"' + wpDotEscape(tree.nodes[j].id) + '"');
    }
    order.sort(function (a, b) { return a - b; });
    for (var l = 0; l < order.length; l++) dot += '  { rank=same; ' + layers[order[l]].join('; ') + '; }\n';
    dot += '\n';
    for (var k = 0; k < tree.edges.length; k++) {
        dot += '  "' + wpDotEscape(tree.edges[k].from) + '" -> "' + wpDotEscape(tree.edges[k].to) + '";\n';
    }
    dot += '\n  labelloc="t";\n';
    dot += '  label="' + wpDotEscape(root.root) + '\\n(' + root.rootKind + ', Level 0-' + tree.maxLevel + ')";\n';
    dot += '  fontsize=16;\n';
    dot += '}\n';
    return dot;
}
`;

/** One root's tree, as computed by the shared script. Data-only. */
export class RootTree {
    constructor(
        /** Reachable nodes, in the graph's (sorted) node order. */
        public readonly nodes: DiNode[],
        /** Edges whose `from` is reachable, in the graph's (sorted) edge order. */
        public readonly edges: DiEdge[],
        /** Longest-path depth of every reachable node from the root. */
        public readonly levels: Map<string, number>,
        public readonly maxLevel: number,
    ) {}
}

/** The script's functions as node sees them after evaluating it in a `vm` context. */
class ScriptFunctions {
    constructor(
        public readonly rootTree: (graph: DiGraph, rootId: string) => {
            nodes: DiNode[];
            edges: DiEdge[];
            levels: Record<string, number>;
            maxLevel: number;
        },
        public readonly isStacked: (node: DiNode) => boolean,
        public readonly designDot: (graph: DiGraph, root: DiRoot) => string,
    ) {}
}

/**
 * Node's handle on the script. Evaluates it in a `vm` context on first use; every method is the
 * script's own function, so node computes exactly what the page computes.
 */
export class DesignGraphScript {
    private loaded: ScriptFunctions | null = null;

    /** The browser-safe JavaScript source, inlined verbatim into design.html. */
    source(): string {
        return SCRIPT;
    }

    private fns(): ScriptFunctions {
        if (this.loaded === null) {
            const exported = vm.runInNewContext(
                `${SCRIPT}\n({ rootTree: wpRootTree, isStacked: wpIsStacked, designDot: wpDesignDot })`,
            );
            this.loaded = new ScriptFunctions(exported.rootTree, exported.isStacked, exported.designDot);
        }
        return this.loaded;
    }

    /** The tree reachable from `rootId`, with each node's level from that root. */
    rootTree(graph: DiGraph, rootId: string): RootTree {
        const raw = this.fns().rootTree(graph, rootId);
        const levels = new Map<string, number>(Object.entries(raw.levels));
        return new RootTree(Array.from(raw.nodes), Array.from(raw.edges), levels, raw.maxLevel);
    }

    /** True for a transient class — drawn as a stack of instances. */
    isStacked(node: DiNode): boolean {
        return this.fns().isStacked(node);
    }

    /** The Graphviz DOT digraph for one root of a (serializer-sorted) graph. */
    designDot(graph: DiGraph, root: DiRoot): string {
        return this.fns().designDot(graph, root);
    }
}
