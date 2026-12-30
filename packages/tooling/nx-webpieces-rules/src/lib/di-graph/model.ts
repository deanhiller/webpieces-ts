/**
 * DI Graph Model
 *
 * Data classes for the per-project Inversify/Angular dependency DAG that is generated into
 * <projectRoot>/design.json, design.md and design.html on every build.
 *
 * design.json is NORMALIZED (schemaVersion 3, issue #1576): every node and every edge is stored
 * exactly ONCE, at the top level, and `roots` lists the entry classes. A root's tree is everything
 * reachable from `roots[].root` over `edges`. The previous shape stored one complete copy of the
 * subgraph per root, so a service shared by ~100 Angular pages was written out ~100 times.
 *
 * A node's LEVEL depends on which root you look from, so it is not stored: readers compute it on
 * read (see design-graph-script.ts — the one implementation, shared by node and the browser).
 *
 * All structures are classes (not interfaces) per the repo convention for data-only structures.
 */

import type * as ts from 'typescript';

/** design.json format version. 3 = normalized nodes/edges/roots (#1576); 2 was one tree per root. */
export const DI_GRAPH_SCHEMA_VERSION = 3;

export type DiNodeKind =
    | 'controller'
    | 'apiImplementation'
    | 'component'
    | 'class'
    | 'constant'
    | 'dynamic'
    | 'unresolved'
    | 'external'
    // A generated API-client proxy (`createApiClient(SomeApi, ...)` over an
    // @ApiPath contract) — a service/network boundary. Rendered as a leaf; the
    // walk stops here (the remote impl lives in another process, and the client's
    // own transport config, e.g. ClientConfig, is not app architecture).
    | 'api';

export type DiInjectionKind = 'token' | 'type' | 'multiInject';

/**
 * There is no 'unknown'. A class with no explicit `inSingletonScope()` IS transient at runtime:
 * inversify's `DEFAULT_DEFAULT_SCOPE` is Transient and no `new Container(...)` in this workspace
 * overrides `defaultScope`. Reporting 'unknown' hid that fact — and the difference matters,
 * because two arrows into a singleton share one instance while two arrows into a transient do not.
 * Renderers draw transient nodes as a STACK of boxes for exactly that reason.
 */
export type DiScope = 'singleton' | 'transient';

export type BindingKind = 'to' | 'toSelf' | 'toConstantValue' | 'toDynamicValue' | 'decorator';

/**
 * A node in the DI graph — a class, a constant/dynamic binding leaf, or an
 * unresolved token placeholder.
 */
export class DiNode {
    id: string;
    className: string;
    kind: DiNodeKind;
    scope: DiScope;
    file: string;
    /**
     * Secondary detail for constant/dynamic/unresolved leaves whose box is now
     * labeled by the declared param type (see B0): the bound expression text
     * (`toConstantValue`/`toDynamicValue`/`.to(X)` source) or resolving token.
     * Omitted (undefined → not serialized) for class/controller/component nodes.
     */
    detail?: string;
    /**
     * The declared API/interface type this class was injected AS, when it differs
     * from the impl class name — e.g. injected `FirestoreAdminApi`, resolved
     * `.to(FirestoreAdminClient)`. Renderers show it as the primary box label with
     * `className` in parens beneath. Set on first reach in the project-wide walk (roots in name order); omitted (not serialized)
     * for inject-by-type nodes (declared type == class) and leaves.
     */
    api?: string;

    constructor(
        id: string,
        className: string,
        kind: DiNodeKind,
        scope: DiScope,
        file: string,
        detail?: string,
    ) {
        this.id = id;
        this.className = className;
        this.kind = kind;
        this.scope = scope;
        this.file = file;
        if (detail !== undefined && detail !== '') this.detail = detail;
    }
}

/**
 * A constructor-injection edge: `from` class injects `to` node.
 */
export class DiEdge {
    from: string;
    to: string;
    injection: DiInjectionKind;
    token: string;
    tokenKey: string;
    paramName: string;
    paramType: string;

    constructor(
        from: string,
        to: string,
        injection: DiInjectionKind,
        token: string,
        tokenKey: string,
        paramName: string,
        paramType: string,
    ) {
        this.from = from;
        this.to = to;
        this.injection = injection;
        this.token = token;
        this.tokenKey = tokenKey;
        this.paramName = paramName;
        this.paramType = paramType;
    }
}

/**
 * One entry point of the graph: a @DocumentDesign class, an Angular entry component, or a library
 * top-of-DAG class. Its tree is not copied here — it is everything reachable from `root` over the
 * graph's `edges`.
 */
export class DiRoot {
    /** Node id of this root (level 0 of its own tree). */
    root: string;
    rootKind: DiNodeKind;
    /** Workspace-relative posix path of the root class's file. */
    file: string;
    /** Deepest level reached from this root (0 when the root has no injections). */
    maxLevel: number;
    /** Unresolved tokens/types reachable from this root, sorted and de-duplicated. */
    unresolved: string[];

    constructor(root: string, rootKind: DiNodeKind, file: string) {
        this.root = root;
        this.rootKind = rootKind;
        this.file = file;
        this.maxLevel = 0;
        this.unresolved = [];
    }
}

/**
 * The full per-project DI graph, serialized to design.json — each node and edge once, plus the
 * list of roots.
 */
export class DiGraph {
    schemaVersion: number;
    project: string;
    nodes: DiNode[];
    edges: DiEdge[];
    roots: DiRoot[];

    constructor(project: string) {
        this.schemaVersion = DI_GRAPH_SCHEMA_VERSION;
        this.project = project;
        this.nodes = [];
        this.edges = [];
        this.roots = [];
    }
}

/**
 * Canonical identity of a DI token — the key links `Symbol.for('X')` token
 * definitions to their bind() sites even across packages; display is what a
 * human reads in design.md edge labels (e.g. "TYPES.Counter").
 */
export class TokenRef {
    key: string;
    display: string;

    constructor(key: string, display: string) {
        this.key = key;
        this.display = display;
    }
}

/**
 * One binding discovered in pass 1 — either a ContainerModule bind() call or a
 * @provideSingleton/@provideSingletonDefaultForApi/@provideTransient decorator.
 */
export class Binding {
    tokenKey: string;
    tokenDisplay: string;
    kind: BindingKind;
    scope: DiScope;
    /** Implementation class for to/toSelf/decorator bindings; null for constant/dynamic. */
    implClass: ts.ClassDeclaration | null;
    /** Source text of the bound expression for constant/dynamic leaves; '' otherwise. */
    valueText: string;
    /** Workspace-relative posix path of the file the binding appears in. */
    file: string;
    /**
     * Angular `useFactory` deps: the declared `deps: [A, B]` tokens. The walker
     * emits an edge from the dynamic leaf to each dep so a factory's true DI
     * boundary is visible (e.g. ClientConfig's factory → EnvironmentConfig +
     * MutableContextStore). Empty for every Inversify binding.
     */
    factoryDeps: TokenRef[];
    /**
     * True when the bound expression is a `createApiClient(SomeApi, ...)` proxy
     * over an @ApiPath contract. The walker renders this as an `api` boundary
     * leaf and STOPS — it does not expand the factory's `deps` (which are only
     * the client's own transport config, e.g. ClientConfig), matching the way
     * {@link isExternalClass} stops at a published-package boundary.
     */
    isApiBoundary: boolean;

    constructor(
        tokenKey: string,
        tokenDisplay: string,
        kind: BindingKind,
        scope: DiScope,
        implClass: ts.ClassDeclaration | null,
        valueText: string,
        file: string,
        factoryDeps: TokenRef[] = [],
        isApiBoundary = false,
    ) {
        this.tokenKey = tokenKey;
        this.tokenDisplay = tokenDisplay;
        this.kind = kind;
        this.scope = scope;
        this.implClass = implClass;
        this.valueText = valueText;
        this.file = file;
        this.factoryDeps = factoryDeps;
        this.isApiBoundary = isApiBoundary;
    }
}
