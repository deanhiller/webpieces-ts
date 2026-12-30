/**
 * Tests for the per-root DOT emitter + level computation (design-graph-script.ts — the one
 * implementation node and the browser share) and the per-project design.html page.
 */

import * as vm from 'vm';
import { describe, it, expect } from 'vitest';
import { DiEdge, DiGraph, DiNode, DiRoot } from '../di-graph/model';
import { DesignGraphScript } from '../di-graph/design-graph-script';
import { generateDesignHTML } from '../di-graph/design-visualizer';

/** Node's handle on the one levels/DOT implementation the browser also runs. */
const GRAPH_SCRIPT = new DesignGraphScript();

function graphOf(roots: DiRoot[], nodes: DiNode[], edges: DiEdge[]): DiGraph {
    const graph = new DiGraph('helper-portal-svr');
    graph.roots = roots;
    graph.nodes = nodes;
    graph.edges = edges;
    return graph;
}

function agentGraph(): DiGraph {
    return graphOf(
        [new DiRoot('AgentController', 'controller', 'src/controllers/AgentController.ts')],
        [
            new DiNode('AgentController', 'AgentController', 'controller', 'singleton', 'src/controllers/AgentController.ts'),
            new DiNode('AgentHandler', 'AgentHandler', 'class', 'singleton', 'src/AgentHandler.ts'),
            new DiNode('FirestoreConfig', 'FirestoreConfig', 'constant', 'singleton', 'src/config.ts'),
            new DiNode('MysteryToken', 'MysteryToken', 'unresolved', 'transient', ''),
        ],
        [
            new DiEdge('AgentController', 'AgentHandler', 'type', '', '', 'handler', 'AgentHandler'),
            new DiEdge('AgentHandler', 'FirestoreConfig', 'token', 'TYPES.FirestoreConfig', 'FirestoreConfig', 'config', 'Config'),
            new DiEdge('AgentHandler', 'MysteryToken', 'multiInject', 'TYPES.Mystery', 'Mystery', 'mysteries', 'Mystery[]'),
        ],
    );
}

function dotOf(graph: DiGraph, rootIndex = 0): string {
    return GRAPH_SCRIPT.designDot(graph, graph.roots[rootIndex]);
}

describe('designDot', () => {
    it('ranks the controller at level 0 (top) with rank=same layers', () => {
        const dot = dotOf(agentGraph());
        expect(dot).toContain('rankdir=TB');
        expect(dot).toContain('{ rank=same; "AgentController"; }');
        expect(dot).toContain('{ rank=same; "FirestoreConfig"; "MysteryToken"; }');
        // level layers emitted in ascending order → controller layer first
        expect(dot.indexOf('"AgentController"; }')).toBeLessThan(dot.indexOf('"AgentHandler"; }'));
        expect(dot).toContain('label="AgentController\\n(controller, Level 0-2)"');
    });

    it('colors nodes by kind and labels with level + scope', () => {
        const dot = dotOf(agentGraph());
        expect(dot).toContain('"AgentController" [fillcolor="#E3F2FD", style="filled", label="AgentController\\n(L0, singleton)", penwidth=2];');
        expect(dot).toContain('"FirestoreConfig" [fillcolor="#FFF3E0", style="filled,rounded"');
        expect(dot).toContain('"MysteryToken" [fillcolor="#FCE4EC", style="filled,dashed"');
    });

    it('renders an external boundary node with a bold double border, distinct from unresolved', () => {
        const graph = agentGraph();
        graph.nodes.push(new DiNode('ExternalClient', 'ExternalClient', 'external', 'singleton', 'node_modules/@sdk/index.d.ts'));
        graph.edges.push(new DiEdge('AgentController', 'ExternalClient', 'type', '', '', 'client', 'ExternalClient'));
        expect(dotOf(graph)).toContain(
            '"ExternalClient" [fillcolor="#EDE7F6", style="filled,bold", label="ExternalClient\\n(L1, singleton)", penwidth=2, peripheries=2];',
        );
    });

    it('labels an API-backed class as "api\\n(impl)\\n(L#, scope)"', () => {
        const graph = agentGraph();
        // Injected as FirestoreAdminApi, resolved .to(FirestoreAdminClient).
        graph.nodes.push(
            Object.assign(new DiNode('FirestoreAdminClient', 'FirestoreAdminClient', 'class', 'singleton', 'src/fs.ts'), {
                api: 'FirestoreAdminApi',
            }),
        );
        graph.edges.push(new DiEdge('AgentController', 'FirestoreAdminClient', 'token', '', '', 'fs', 'FirestoreAdminApi'));
        expect(dotOf(graph)).toContain('label="FirestoreAdminApi\\n(FirestoreAdminClient)\\n(L1, singleton)"');
    });

    it('emits unlabeled edges (the arrow alone shows the dependency)', () => {
        const dot = dotOf(agentGraph());
        expect(dot).toContain('"AgentController" -> "AgentHandler";');
        expect(dot).toContain('"AgentHandler" -> "FirestoreConfig";');
        expect(dot).toContain('"AgentHandler" -> "MysteryToken";');
        expect(dot).not.toContain('[label=');
    });

    it('draws only what the root REACHES — another root\'s private subtree stays out', () => {
        const graph = agentGraph();
        graph.roots.push(new DiRoot('AuthController', 'controller', 'src/AuthController.ts'));
        graph.nodes.push(new DiNode('AuthController', 'AuthController', 'controller', 'singleton', 'src/AuthController.ts'));
        graph.nodes.push(new DiNode('TokenSigner', 'TokenSigner', 'class', 'singleton', 'src/TokenSigner.ts'));
        graph.edges.push(new DiEdge('AuthController', 'TokenSigner', 'type', '', '', 'signer', 'TokenSigner'));
        graph.edges.push(new DiEdge('AuthController', 'AgentHandler', 'type', '', '', 'handler', 'AgentHandler'));

        const agent = dotOf(graph, 0);
        expect(agent).not.toContain('TokenSigner');
        expect(agent).not.toContain('AuthController');

        const auth = dotOf(graph, 1);
        expect(auth).toContain('"AuthController" -> "TokenSigner";');
        // The shared handler (stored once) is part of BOTH trees.
        expect(auth).toContain('"AgentHandler" -> "FirestoreConfig";');
    });

    it('is deterministic', () => {
        expect(dotOf(agentGraph())).toBe(dotOf(agentGraph()));
    });
});

describe('rootTree — longest-path layering, computed on read', () => {
    // Diamond: a shared config is injected by BOTH a level-2 service and the
    // level-3 client that the service depends on. The config must land at L4
    // (one below its DEEPEST dependent), never at L3 alongside/above it.
    function diamond(): DiGraph {
        return graphOf(
            [new DiRoot('Controller', 'controller', 'src/Controller.ts')],
            ['Controller', 'Handler', 'Service', 'Client', 'Config'].map(
                (name: string) => new DiNode(name, name, name === 'Controller' ? 'controller' : 'class', 'singleton', `src/${name}.ts`),
            ),
            [
                new DiEdge('Controller', 'Handler', 'type', '', '', 'handler', 'Handler'),
                new DiEdge('Handler', 'Service', 'type', '', '', 'service', 'Service'),
                new DiEdge('Service', 'Client', 'type', '', '', 'client', 'Client'),
                new DiEdge('Service', 'Config', 'type', '', '', 'config', 'Config'),
                new DiEdge('Client', 'Config', 'type', '', '', 'config', 'Config'),
            ],
        );
    }

    it('puts a shared dependency one level below its deepest dependent', () => {
        const tree = GRAPH_SCRIPT.rootTree(diamond(), 'Controller');
        expect(tree.levels.get('Controller')).toBe(0);
        expect(tree.levels.get('Handler')).toBe(1);
        expect(tree.levels.get('Service')).toBe(2);
        expect(tree.levels.get('Client')).toBe(3);
        // Reached at depth 3 via Service AND depth 4 via Client → deepest wins.
        expect(tree.levels.get('Config')).toBe(4);
        expect(tree.maxLevel).toBe(4);
    });

    it('measures levels from whichever root you look from', () => {
        const tree = GRAPH_SCRIPT.rootTree(diamond(), 'Service');
        expect(tree.levels.get('Service')).toBe(0);
        expect(tree.levels.get('Config')).toBe(2);
        expect(tree.nodes.map((n: DiNode) => n.id)).toEqual(['Service', 'Client', 'Config']);
    });

    it('keeps the root at level 0 even if a cycle points back to it', () => {
        const graph = graphOf(
            [new DiRoot('A', 'controller', 'src/A.ts')],
            [new DiNode('A', 'A', 'controller', 'singleton', 'src/A.ts'), new DiNode('B', 'B', 'class', 'singleton', 'src/B.ts')],
            [new DiEdge('A', 'B', 'type', '', '', 'b', 'B'), new DiEdge('B', 'A', 'type', '', '', 'a', 'A')],
        );
        const tree = GRAPH_SCRIPT.rootTree(graph, 'A');
        expect(tree.levels.get('A')).toBe(0);
        expect(tree.levels.get('B')).toBe(1);
    });
});

describe('generateDesignHTML', () => {
    function twoRootGraph(): DiGraph {
        const graph = agentGraph();
        graph.roots.push(new DiRoot('AuthController', 'controller', 'src/AuthController.ts'));
        graph.roots.forEach((root: DiRoot) => (root.maxLevel = 2));
        graph.nodes.push(new DiNode('AuthController', 'AuthController', 'controller', 'singleton', 'src/AuthController.ts'));
        graph.edges.push(new DiEdge('AuthController', 'AgentHandler', 'type', '', '', 'handler', 'AgentHandler'));
        return graph;
    }

    it('renders one section per root (every controller shows up)', () => {
        const html = generateDesignHTML(twoRootGraph());
        expect(html).toContain('DI Designs — helper-portal-svr');
        expect(html).toContain('AgentController — controller, Level 0…2');
        expect(html).toContain('AuthController — controller, Level 0…2');
        expect(html).toContain('id="graph-0"');
        expect(html).toContain('id="graph-1"');
        expect(html).toContain('viz.js');
    });

    it('embeds the normalized graph ONCE and builds each root\'s DOT in the page', () => {
        const html = generateDesignHTML(twoRootGraph());
        // The shared handler node appears once in the page, not once per root.
        expect(html.split('"id":"AgentHandler"')).toHaveLength(2);
        // No pre-rendered digraph per root — the page calls the shared script instead.
        expect(html).not.toContain('digraph "AgentController"');
        expect(html).toContain('function wpDesignDot(graph, root)');
        expect(html).toContain('wpDesignDot(designGraph, root)');
    });

    it('escapes "<" in embedded data so a label cannot close the <script>', () => {
        const graph = agentGraph();
        // A leaf is labeled by its bound expression when it has no declared type — any text at all.
        graph.nodes[2].className = '</script><b>x</b>';
        const html = generateDesignHTML(graph);
        expect(html).not.toContain('</script><b>');
        expect(html).toContain('\\u003c/script>');
    });

    it('renders an empty-state page when there are no roots', () => {
        const html = generateDesignHTML(new DiGraph('empty-lib'));
        expect(html).toContain('No DI-registered classes found in this project.');
    });
});

/**
 * A design page's boxes are clickable too, through the very same shared menu the architecture graph
 * uses (graph-node-menu.ts) — not a second copy of it.
 */
describe('generateDesignHTML node menu', () => {
    function pageHtml(): string {
        return generateDesignHTML(agentGraph());
    }

    it('inlines the shared menu and wires every rendered box to open it', () => {
        const html = pageHtml();
        expect(html).toContain('class WpNodeMenu');
        expect(html).toContain('class WpNodeMenuItem');
        expect(html).toContain('wireNodeMenu(element)');
        expect(html).toContain("querySelectorAll('g.node')");
        expect(html).toContain('wp-node-menu');
    });

    it('dismisses on an outside click and on Escape', () => {
        const html = pageHtml();
        expect(html).toContain("document.addEventListener('click'");
        expect(html).toContain("ev.key === 'Escape'");
    });

    it('omits View Design entirely — a class box has no design page of its own', () => {
        expect(pageHtml()).not.toContain('View Design');
    });

    it('makes the only item Lock or Unlock, by that box\'s current lock state', () => {
        const html = pageHtml();
        expect(html).toContain("lock.isLocked(name) ? 'Unlock' : 'Lock'");
        expect(html).toContain('class WpNodeLock');
        // Locking dims every other box: the shared dim CSS, scoped to this page's graph containers.
        expect(html).toContain('.graph svg.wp-dim .node');
        expect(html).toContain("this.svg.classList.add('wp-dim')");
    });
});

/**
 * A transient class is 1-to-many: every arrow into it resolves its OWN instance. design.html says
 * so with a real 3-box offset stack painted over the SVG. The DOT keeps a plain box — Graphviz's
 * box3d perspective glyph clashed with that flat stack and read as an extra "3D box" on top.
 */
describe('transient nodes render as a stack of instances', () => {
    function graphWithScopes(): DiGraph {
        return graphOf(
            [new DiRoot('ClientHttpFactory', 'apiImplementation', 'src/ClientHttpFactory.ts')],
            [
                new DiNode('ClientHttpFactory', 'ClientHttpFactory', 'apiImplementation', 'singleton', 'src/ClientHttpFactory.ts'),
                new DiNode('NodeProxyClient', 'NodeProxyClient', 'class', 'transient', 'src/NodeProxyClient.ts'),
                new DiNode('ProxyClientProvider', 'ProxyClientProvider', 'class', 'singleton', 'src/NodeProxyClient.ts'),
                // A transient-scoped LEAF is still a leaf: constants/dynamics are values, not instances.
                new DiNode('SomeConst', 'SomeConst', 'constant', 'transient', 'src/config.ts'),
            ],
            [
                new DiEdge('ClientHttpFactory', 'ProxyClientProvider', 'token', 'ProxyClientProvider', 'ProxyClientProvider', 'provider', 'ProxyClientProvider'),
                new DiEdge('ProxyClientProvider', 'NodeProxyClient', 'type', 'NodeProxyClient', 'NodeProxyClient', 'get()', 'NodeProxyClient'),
                new DiEdge('ProxyClientProvider', 'SomeConst', 'type', 'SomeConst', 'SomeConst', 'c', 'SomeConst'),
            ],
        );
    }

    it('never emits box3d — the DOT keeps plain boxes so the flat stack reads clean', () => {
        const dot = dotOf(graphWithScopes());
        // Regression guard for the "3D box on top" bug: no node gets Graphviz's box3d glyph.
        expect(dot).not.toContain('box3d');
        // The transient class is a plain box, same as the singletons/leaf; the stack is the SVG's job.
        expect(dot).not.toMatch(/"NodeProxyClient" \[[^\]]*shape=/);
    });

    it('the page stacks only the transient CLASS ids — computed by the inlined script', () => {
        const graph = graphWithScopes();
        const html = generateDesignHTML(graph);
        expect(html).toContain('paintStacks');
        // Two ghost outlines behind the real one => a stack of three. Nearest (-5) inserted first
        // so the farthest (-10) paints furthest back and all three cards stay visible.
        expect(html).toContain('[-5, -10]');

        // Run the page's own inlined script source over the embedded graph, as the browser does.
        const stacked = vm.runInNewContext(
            `${GRAPH_SCRIPT.source()}\nwpRootTree(g, 'ClientHttpFactory').nodes.filter(wpIsStacked).map(function (n) { return n.id; }).join(',')`,
            { g: JSON.parse(JSON.stringify(graph)) },
        );
        expect(stacked).toBe('NodeProxyClient');
    });
});
