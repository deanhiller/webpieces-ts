/**
 * DI Design HTML Visualizer
 *
 * Builds one HTML page per project showing EVERY root's tree as its own
 * Graphviz graph (rendered client-side with viz.js, same pipeline as the
 * architecture visualization). The page embeds the normalized graph once and
 * computes each root's DOT in the browser (design-graph-script.ts). It is the
 * committed <projectRoot>/design.html and the tmp/webpieces/ view alike.
 */

import * as fs from 'fs';
import * as path from 'path';
import { DiEdge, DiGraph, DiNode, DiRoot } from './model';
import { sortGraph } from './serializer';
import { DesignGraphScript } from './design-graph-script';
import { GraphNodeMenu } from '../graph-node-menu';

/** Node's handle on the one levels/DOT implementation the browser also runs. */
const GRAPH_SCRIPT = new DesignGraphScript();

/** The ONE floating-node-menu implementation, shared with architecture/dependencies.html. */
const NODE_MENU = new GraphNodeMenu();

export class DesignVisualizationPaths {
    constructor(
        public readonly dotPath: string,
        public readonly htmlPath: string
    ) {}
}

function htmlEscape(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function pageStyles(): string {
    return `
        body { margin: 0; padding: 20px; font-family: Arial, sans-serif; background: #f5f5f5; }
        h1 { text-align: center; color: #333; }
        .back { max-width: 95%; margin: 0 auto 8px; }
        .back a { color: #1565C0; text-decoration: none; }
        .back a:hover { text-decoration: underline; }
        .hint { text-align: center; color: #555; margin: 0 0 16px; }
        h2 { color: #333; margin-bottom: 4px; }
        .meta { color: #777; font-family: monospace; font-size: 13px; margin-bottom: 10px; }
        .section { background: white; padding: 20px; border-radius: 8px;
                   box-shadow: 0 2px 4px rgba(0,0,0,0.1); margin: 20px auto; max-width: 95%; }
        .graph { text-align: center; overflow-x: auto; }
        .legend { margin: 20px auto; max-width: 700px; padding: 15px; background: white;
                  border-radius: 8px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
        .legend-item { margin: 8px 0; }
        .legend-box { display: inline-block; width: 20px; height: 20px;
                      border: 1px solid #ccc; margin-right: 10px; vertical-align: middle; }
        ${NODE_MENU.styles()}
        ${NODE_MENU.dimStyles('.graph')}
    `;
}

function pageLegend(): string {
    return `<div class="legend">
        <h2>Legend</h2>
        <div class="legend-item"><span class="legend-box" style="background: #E3F2FD;"></span>
            <strong>Design root</strong> — level 0, the @DocumentDesign entry class of the tree
        <div class="legend-item"><span class="legend-box" style="background: #F5F5F5;"></span>
            <strong>Class</strong> — injectable class (constructor injection)</div>
        <div class="legend-item"><span class="legend-box" style="background: #FFF3E0;"></span>
            <strong>Constant / dynamic</strong> — toConstantValue / toDynamicValue leaf</div>
        <div class="legend-item"><span class="legend-box" style="background: #FCE4EC; border-style: dashed;"></span>
            <strong>Unresolved</strong> — token the analyzer could not resolve</div>
        <div class="legend-item"><span class="legend-box" style="background: #EDE7F6; border: 3px double #5e35b1;"></span>
            <strong>External</strong> — class from a published package outside this workspace; shown as a boundary, not expanded</div>
        <div class="legend-item"><span class="legend-box" style="background: #E1F5FE; border: 3px double #0277bd;"></span>
            <strong>API client</strong> — generated <code>createApiClient</code> proxy (service/network boundary); shown as a boundary, not expanded</div>
        <div class="legend-item"><span class="legend-box" style="background: #F5F5F5; margin-left: 12px; box-shadow: -5px -5px 0 -1px #fff, -5px -5px 0 0 #ccc, -10px -10px 0 -1px #fff, -10px -10px 0 0 #ccc;"></span>
            <strong>Stack of boxes</strong> — a TRANSIENT class: every arrow into it resolves its OWN
            instance. A single box is a singleton, whose arrows all share one instance.</div>
        <div class="legend-item" style="margin-top: 15px;">
            <em>One graph per controller/root; a shared dependency appears in each root's tree.
            Edge labels are injection tokens; unlabeled edges are inject-by-type.</em></div>
    </div>`;
}

/**
 * Paint the "many instances" glyph: for each transient node, clone its outline twice and offset
 * the copies up-and-left BEHIND the real box, so you see a stack of three whose back two show only
 * their top and left edges.
 *
 * Graphviz has no offset-stack primitive, so we do it on the SVG viz.js hands back before it is
 * attached. That costs nothing in review stability — the committed design.html holds only this
 * static script plus a sorted id list; the SVG itself is produced in the browser at view time.
 *
 * Nodes are matched by their <title>, which Graphviz always emits as the node id. (Its `class`
 * attribute arrived in Graphviz 2.40 and is not verified to survive viz.js@2.1.2.)
 */
// webpieces-disable no-function-outside-class -- pure emitter helper, matching every sibling in this file
function stackScript(): string {
    return `
        function paintStacks(element, stackedIds) {
            const nodes = element.querySelectorAll('g.node');
            const byTitle = new Map();
            nodes.forEach(n => {
                const title = n.querySelector('title');
                if (title) byTitle.set(title.textContent, n);
            });
            for (const id of stackedIds) {
                const node = byTitle.get(id);
                if (!node) continue;
                const outline = node.querySelector('polygon, polyline, path');
                if (!outline) continue;
                // We insertBefore(firstChild), so the LAST inserted paints furthest back. Insert
                // nearest (-5) first then farthest (-10): final paint order is -10, -5, original —
                // a clean 3-card stack where all three cards are visible. (The reverse order hid
                // the -5 card entirely behind the -10 one, so only 2 boxes showed.)
                for (const offset of [-5, -10]) {
                    const ghost = outline.cloneNode(false);
                    ghost.setAttribute('transform', 'translate(' + offset + ',' + offset + ')');
                    ghost.setAttribute('fill', '#ffffff');
                    node.insertBefore(ghost, node.firstChild);
                }
            }
        }
    `;
}

/**
 * Wire the shared floating menu onto every box of one rendered design graph.
 *
 * A class box has no design page of its own (design.html is per PROJECT, and this IS one), so no
 * "View Design" item is ever built here — the item is absent, never dead. The bottom item is the
 * lock: this page has no dropdown and no responsibilities list, so locking dims every other box in
 * this graph and lights the locked one. Each graph on the page locks independently.
 */
// webpieces-disable no-function-outside-class -- pure emitter helper, matching every sibling in this file
function menuWiringScript(): string {
    return `
        function wireNodeMenu(element) {
            const lock = new WpNodeLock(element);
            WpNodeMenu.wire(element, function (name, node) {
                return [new WpNodeMenuItem(lock.isLocked(name) ? 'Unlock' : 'Lock', function () {
                    lock.toggle(name, node);
                })];
            });
        }
    `;
}

/** A node as the page needs it — only the fields wpDesignDot reads. Data-only. */
class PageNode {
    constructor(
        public readonly id: string,
        public readonly className: string,
        public readonly kind: string,
        public readonly scope: string,
        public readonly api: string | undefined,
    ) {}
}

/** An edge as the page needs it: just the arrow (tokens/param names stay in design.json). */
class PageEdge {
    constructor(
        public readonly from: string,
        public readonly to: string,
    ) {}
}

class PageRoot {
    constructor(
        public readonly root: string,
        public readonly rootKind: string,
    ) {}
}

/** The slice of the normalized graph the page draws from. Data-only. */
class PageGraph {
    constructor(
        public readonly nodes: PageNode[],
        public readonly edges: PageEdge[],
        public readonly roots: PageRoot[],
    ) {}
}

/**
 * The normalized graph, embedded ONCE as a JSON literal — trimmed to what drawing needs, so the page
 * is no bigger than the per-root DOT it replaced even for a single-root server. `<` is escaped so no
 * string inside it can close the surrounding <script> element.
 */
// webpieces-disable no-function-outside-class -- pure emitter helper, matching every sibling in this file
function graphLiteral(graph: DiGraph): string {
    const page = new PageGraph(
        graph.nodes.map((n: DiNode) => new PageNode(n.id, n.className, n.kind, n.scope, n.api)),
        graph.edges.map((e: DiEdge) => new PageEdge(e.from, e.to)),
        graph.roots.map((r: DiRoot) => new PageRoot(r.root, r.rootKind)),
    );
    return JSON.stringify(page).replace(/</g, '\\u003c');
}

/**
 * Each root's graph is drawn at VIEW time from the one embedded copy of the normalized graph, by the
 * same wpRootTree / wpDesignDot code node runs (design-graph-script.ts) — the page never carries one
 * pre-rendered DOT digraph per root, which repeated every shared service once per root (#1576).
 */
// webpieces-disable no-function-outside-class -- pure emitter helper, matching every sibling in this file
function renderScript(graph: DiGraph): string {
    return `
        const designGraph = ${graphLiteral(graph)};
        ${GRAPH_SCRIPT.source()}
        ${stackScript()}
        ${menuWiringScript()}
        const viz = new Viz();
        designGraph.roots.forEach(function (root, index) {
            const id = 'graph-' + index;
            const stackedIds = wpRootTree(designGraph, root.root).nodes.filter(wpIsStacked).map(function (n) { return n.id; });
            viz.renderSVGElement(wpDesignDot(designGraph, root))
                .then(element => {
                    paintStacks(element, stackedIds);
                    document.getElementById(id).appendChild(element);
                    wireNodeMenu(element);
                })
                .catch(err => {
                    console.error(err);
                    document.getElementById(id).innerHTML = '<pre>' + err + '</pre>';
                });
        });
    `;
}

/**
 * Build the full HTML page for a project's DI designs — one section (heading
 * + meta + rendered graph) per controller/root design.
 *
 * `backHref`, when given, renders a "back to architecture" link at the top —
 * used by the committed per-project design.html so a reader who clicked in from
 * dependencies.html can click back out. Omitted for the tmp view.
 */
export function generateDesignHTML(graph: DiGraph, backHref?: string): string {
    sortGraph(graph);
    const title = `DI Designs — ${graph.project}`;
    const backLink = backHref
        ? `<p class="back"><a href="${htmlEscape(backHref)}">← Back to architecture graph</a></p>`
        : '';

    const sections = graph.roots.map(
        (root: DiRoot, index: number) => `<div class="section">
        <h2>${htmlEscape(root.root)} — ${root.rootKind}, Level 0…${root.maxLevel}</h2>
        <div class="meta">${htmlEscape(root.file)}</div>
        <div id="graph-${index}" class="graph"></div>
    </div>`,
    );

    const body =
        sections.length > 0
            ? sections.join('\n    ')
            : '<div class="section"><em>No DI-registered classes found in this project.</em></div>';

    return `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>${htmlEscape(title)}</title>
    <script src="https://cdn.jsdelivr.net/npm/viz.js@2.1.2/viz.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/viz.js@2.1.2/full.render.js"></script>
    <style>${pageStyles()}</style>
</head>
<body>
    ${backLink}
    <h1>${htmlEscape(title)}</h1>
    <p class="hint">💡 <strong>Click any box</strong> for its menu — <strong>Lock</strong> dims every other box in that graph so one class stands alone; <strong>Unlock</strong> restores it.</p>
    ${pageLegend()}
    ${body}
    <script>${NODE_MENU.script()}</script>
    <script>${renderScript(graph)}</script>
</body>
</html>`;
}

/**
 * Write tmp/webpieces/design-<project>.html (+ .dot with all digraphs
 * concatenated, for debugging) and return the paths.
 */
export function writeDesignVisualization(
    graph: DiGraph,
    workspaceRoot: string
): DesignVisualizationPaths {
    sortGraph(graph);

    const outputDir = path.join(workspaceRoot, 'tmp', 'webpieces');
    if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
    }

    const allDot = graph.roots.map((root: DiRoot) => GRAPH_SCRIPT.designDot(graph, root)).join('\n');
    const dotPath = path.join(outputDir, `design-${graph.project}.dot`);
    fs.writeFileSync(dotPath, allDot, 'utf-8');

    const htmlPath = path.join(outputDir, `design-${graph.project}.html`);
    fs.writeFileSync(htmlPath, generateDesignHTML(graph), 'utf-8');

    return new DesignVisualizationPaths(dotPath, htmlPath);
}
