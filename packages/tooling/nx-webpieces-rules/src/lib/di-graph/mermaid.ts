/**
 * design.md Emitter
 *
 * Renders the DI graph as design.md — the design document AI and reviewers read. It must fit in a
 * model's context (#1576: the previous one-Mermaid-tree-per-root form reached 14 MB for a 100-page
 * Angular app, because every shared service was redrawn under every root). So:
 *
 *   - `## Roots`    — one line per root naming what it injects directly;
 *   - `## Services` — every other node ONCE, with what it injects directly;
 *   - `## Diagram`  — one Mermaid `graph TD` of the whole graph, only while the graph is small
 *                     enough to read (MERMAID_MAX_NODES / MERMAID_MAX_EDGES); design.html draws the
 *                     per-root pictures at any size.
 *
 * Emitted in the same sorted order as design.json so diffs are equally stable.
 */

import { DiGraph, DiNode, DiRoot } from './model';
import { DesignGraphScript } from './design-graph-script';
import { sortGraph } from './serializer';

/** Node's handle on the one levels/DOT implementation the browser also runs. */
const GRAPH_SCRIPT = new DesignGraphScript();

/** Above either bound the Mermaid diagram is omitted — it would be unreadable and only add bulk. */
export const MERMAID_MAX_NODES = 200;
export const MERMAID_MAX_EDGES = 400;

/** The pieces design.md is assembled from. */
class DesignMarkdownParts {
    /** Mermaid node ids must be simple identifiers — map graph ids to safe ids. */
    mermaidId(id: string): string {
        return id.replace(/[^A-Za-z0-9_]/g, '_');
    }

    /** Escape text destined for a quoted mermaid label. */
    label(text: string): string {
        return text.replace(/"/g, '#quot;');
    }

    nodeStatement(node: DiNode): string {
        const id = this.mermaidId(node.id);
        // Injected as an API → contract on top, impl class in parens (leaves never set `api`).
        const text = node.api ? `${this.label(node.api)}<br/>(${this.label(node.className)})` : this.label(node.className);
        if (node.kind === 'controller') return `    ${id}["${text}"]:::controller`;
        if (node.kind === 'apiImplementation') return `    ${id}["${text}"]:::apiImpl`;
        if (node.kind === 'component') return `    ${id}["${text}"]:::component`;
        if (node.kind === 'constant' || node.kind === 'dynamic') return `    ${id}(["${text}"])`;
        if (node.kind === 'unresolved') return `    ${id}{{"${text} ?"}}:::unresolved`;
        // External boundary — subroutine box (double vertical bars) + distinct class.
        if (node.kind === 'external') return `    ${id}[["${text}"]]:::external`;
        // API-client proxy boundary — stadium subroutine (rounded) + distinct class.
        if (node.kind === 'api') return `    ${id}[["${text}"]]:::api`;
        // Transient (1-to-many). A plain box with a dashed accent, NOT mermaid's `@{ shape: procs }`
        // stack: that needs mermaid >= 11.3 and design.md is rendered by whatever version the viewer
        // ships (GitHub, an IDE preview) — this repo pins none. design.html draws the real stack.
        if (GRAPH_SCRIPT.isStacked(node)) return `    ${id}["${text}"]:::many`;
        return `    ${id}["${text}"]`;
    }

    diagram(graph: DiGraph): string[] {
        const lines: string[] = ['```mermaid', 'graph TD'];
        for (const node of graph.nodes) {
            lines.push(this.nodeStatement(node));
        }
        for (const edge of graph.edges) {
            // Unlabeled — the arrow alone shows the dependency; the param/field
            // name and token stay in design.json for tooling that wants them.
            lines.push(`    ${this.mermaidId(edge.from)} --> ${this.mermaidId(edge.to)}`);
        }
        lines.push('    classDef controller fill:#1f6feb,color:#ffffff,stroke:#0d419d');
        lines.push('    classDef apiImpl fill:#0d9488,color:#ffffff,stroke:#0f766e');
        lines.push('    classDef component fill:#2da44e,color:#ffffff,stroke:#1a7f37');
        lines.push('    classDef unresolved fill:#f0ad4e,color:#000000,stroke:#b8860b,stroke-dasharray: 5 5');
        lines.push('    classDef external fill:#b39ddb,color:#000000,stroke:#5e35b1,stroke-width:3px');
        lines.push('    classDef api fill:#4fc3f7,color:#000000,stroke:#0277bd,stroke-width:3px');
        // TRANSIENT: every arrow in resolves its own instance (a singleton's arrows share one).
        lines.push('    classDef many fill:#eceff1,color:#000000,stroke:#546e7a,stroke-width:2px,stroke-dasharray: 4 2');
        lines.push('```');
        return lines;
    }

    /** Direct dependencies of every node id, each target listed once, in sorted edge order. */
    directDeps(graph: DiGraph): Map<string, string[]> {
        const deps = new Map<string, string[]>();
        for (const edge of graph.edges) {
            const list = deps.get(edge.from) ?? [];
            if (!list.includes(edge.to)) list.push(edge.to);
            deps.set(edge.from, list);
        }
        return deps;
    }

    depsText(deps: string[] | undefined): string {
        if (!deps || deps.length === 0) return ' — no injections';
        return ` → ${deps.map((id: string) => `\`${id}\``).join(', ')}`;
    }

    rootKindLabel(root: DiRoot): string {
        if (root.rootKind === 'controller') return 'controller';
        if (root.rootKind === 'apiImplementation') return 'api-impl';
        if (root.rootKind === 'component') return 'component';
        return 'root';
    }

    rootLine(root: DiRoot, deps: Map<string, string[]>): string {
        const unresolved = root.unresolved.length > 0 ? ` ⚠ unresolved: ${root.unresolved.join(', ')}` : '';
        return (
            `- \`${root.root}\` (${this.rootKindLabel(root)}, Level 0…${root.maxLevel}, ${root.file})` +
            this.depsText(deps.get(root.root)) +
            unresolved
        );
    }

    /**
     * `- \`Id\` [tags] → deps`. Only what differs from the common case is tagged — a plain `class` that is
     * a `singleton` carries no tag — so the list stays short enough to read whole.
     */
    serviceLine(node: DiNode, deps: Map<string, string[]>): string {
        const tags: string[] = [];
        if (node.kind !== 'class') tags.push(node.kind);
        if (node.scope !== 'singleton' && node.kind !== 'unresolved') tags.push(node.scope);
        if (node.api) tags.push(`as ${node.api}`);
        const tagText = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
        return `- \`${node.id}\`${tagText}${this.depsText(deps.get(node.id))}`;
    }
}


/**
 * Render the design.md content for a project's DI graph: roots and services each listed once with
 * their direct dependencies, plus a whole-graph Mermaid diagram when the graph is small.
 */
export function toDesignMarkdown(graph: DiGraph): string {
    const parts = new DesignMarkdownParts();
    sortGraph(graph);

    const header = [
        `# DI Design Graph — ${graph.project}`,
        '',
        `> GENERATED by \`nx run ${graph.project}:di-graph-generate\` — do not edit by hand.`,
        `> Machine-readable version: [design.json](./design.json) · per-root pictures: [design.html](./design.html)`,
        '',
        'Each class appears ONCE with what it injects directly (`→`); untagged = a singleton class.',
        'A root\'s tree is everything reachable from it; its Level is the longest path down.',
        '',
    ];

    if (graph.roots.length === 0) {
        return header.concat(['No DI-registered classes found in this project.', '']).join('\n');
    }

    const deps = parts.directDeps(graph);
    const rootIds = new Set(graph.roots.map((root: DiRoot) => root.root));
    const services = graph.nodes.filter((node: DiNode) => !rootIds.has(node.id));

    const sections = [
        `## Roots (${graph.roots.length})`,
        '',
        ...graph.roots.map((root: DiRoot) => parts.rootLine(root, deps)),
        '',
        `## Services (${services.length})`,
        '',
        ...services.map((node: DiNode) => parts.serviceLine(node, deps)),
        '',
        '## Diagram',
        '',
    ];

    const small = graph.nodes.length <= MERMAID_MAX_NODES && graph.edges.length <= MERMAID_MAX_EDGES;
    const picture = small
        ? parts.diagram(graph)
        : [
              `Omitted: ${graph.nodes.length} nodes / ${graph.edges.length} edges is over the ` +
                  `${MERMAID_MAX_NODES}-node / ${MERMAID_MAX_EDGES}-edge limit for a readable diagram. ` +
                  'Open design.html for one picture per root.',
          ];

    const legend = [
        '',
        'Kinds: `constant`/`dynamic` = value/factory leaves; `unresolved` = token not resolved; `external`',
        '(published package) and `api` (`createApiClient` proxy) = boundaries, not expanded. Param names and',
        'tokens are in design.json. Test-file providers (`*.spec.ts`, `*.test.ts`, `*.spec-support.ts`,',
        '`__tests__/`) are never part of the graph.',
        '',
    ];

    return header.concat(sections, picture, legend).join('\n');
}
