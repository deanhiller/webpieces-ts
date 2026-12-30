/**
 * DI Graph Analyzer (pass 2)
 *
 * Walks constructor injection from a project's root classes down to leaves:
 *
 *   - @inject(TOKEN) params    → token lookup in the binding table → bound impl
 *   - @multiInject(TOKEN)      → fan-out edge to EVERY binding of that token
 *   - bare typed params        → checker resolves the type to a class (inject-by-type)
 *   - toConstantValue/toDynamicValue bindings → leaf nodes, no recursion
 *   - unresolvable tokens/types → kind "unresolved" nodes (generation never fails)
 *
 * Roots: @DocumentDesign() classes when the project has any; otherwise every
 * DI-registered class in the project that no other project class injects
 * (the tops of the local DAG).
 */

import * as ts from 'typescript';
import * as path from 'path';
import { Binding, DiEdge, DiGraph, DiNode, DiNodeKind, DiRoot, DiScope, TokenRef } from './model';
import { DesignGraphScript } from './design-graph-script';
import {
    BindingTable,
    classDecorators,
    collectBindings,
    decoratorCall,
    decoratorName,
    isExternalClass,
    resolveClassDeclaration,
} from './bindings';
import { classTokenKey, relativeFile, resolveTokenKey } from './token-resolver';
import { TestSourceFilter } from './test-sources';

/** Node's handle on the one levels/DOT implementation the browser also runs. */
const GRAPH_SCRIPT = new DesignGraphScript();

const DI_DECORATORS = new Set([
    'provideSingleton',
    'provideTransient',
    'provideSingletonDefaultForApi',
    'provideFrameworkSingleton',
    'provideFrameworkSingletonDefaultForApi',
    'provideFrameworkTransient',
    'injectable',
]);

export class ParamInjection {
    expr: ts.Expression | null;
    multi: boolean;
    optional: boolean;
    unmanaged: boolean;

    constructor(expr: ts.Expression | null, multi: boolean, optional: boolean, unmanaged: boolean) {
        this.expr = expr;
        this.multi = multi;
        this.optional = optional;
        this.unmanaged = unmanaged;
    }
}

export function readParamDecorators(param: ts.ParameterDeclaration): ParamInjection {
    let expr: ts.Expression | null = null;
    let multi = false;
    let optional = false;
    let unmanaged = false;
    for (const decorator of ts.getDecorators(param) ?? []) {
        const name = decoratorName(decorator);
        const call = decoratorCall(decorator);
        if (name === 'inject' && call?.arguments[0]) {
            expr = call.arguments[0];
        } else if (name === 'multiInject' && call?.arguments[0]) {
            expr = call.arguments[0];
            multi = true;
        } else if (name === 'optional') {
            optional = true;
        } else if (name === 'unmanaged') {
            unmanaged = true;
        }
    }
    return new ParamInjection(expr, multi, optional, unmanaged);
}

function hasDecoratorNamed(cls: ts.ClassDeclaration, names: Set<string>): boolean {
    for (const decorator of classDecorators(cls)) {
        const name = decoratorName(decorator);
        if (name && names.has(name)) return true;
    }
    return false;
}

/** A `@DocumentDesign` class — the explicit DI-design root (server controller or designed-lib impl). */
export function isDocumentDesignClass(cls: ts.ClassDeclaration): boolean {
    return hasDecoratorNamed(cls, new Set(['DocumentDesign']));
}

/**
 * The node kind for a `@DocumentDesign` root, chosen by the analyzer's root mode
 * rather than the decorator (a single `@DocumentDesign` marks both). `server` →
 * `controller`, `designed-lib` → `apiImplementation`.
 */
export type DiRootMode = 'controller' | 'apiImplementation';

export function rootKindForMode(mode: DiRootMode): DiNodeKind {
    return mode === 'apiImplementation' ? 'apiImplementation' : 'controller';
}

function isDiRegisteredClass(cls: ts.ClassDeclaration): boolean {
    return hasDecoratorNamed(cls, DI_DECORATORS);
}

export function findConstructor(cls: ts.ClassDeclaration): ts.ConstructorDeclaration | null {
    for (const member of cls.members) {
        if (ts.isConstructorDeclaration(member) && member.body) return member;
        if (ts.isConstructorDeclaration(member)) return member;
    }
    return null;
}

/** All class declarations in files under the project root. */
export function projectClasses(
    program: ts.Program,
    workspaceRoot: string,
    projectRoot: string,
): ts.ClassDeclaration[] {
    const prefix = projectRoot.endsWith('/') ? projectRoot : projectRoot + '/';
    const classes: ts.ClassDeclaration[] = [];
    for (const sourceFile of program.getSourceFiles()) {
        if (sourceFile.isDeclarationFile) continue;
        if (new TestSourceFilter().isTestSource(sourceFile.fileName)) continue;
        const rel = relativeFile(workspaceRoot, sourceFile);
        if (!rel.startsWith(prefix)) continue;
        const visit = (node: ts.Node): void => {
            if (ts.isClassDeclaration(node) && node.name) classes.push(node);
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);
    }
    return classes;
}

/**
 * One normalized injection site, framework-agnostic — produced by a builder's
 * `collectInjections(cls)` hook and processed by the shared base. Inversify
 * emits `token`/`type` from constructor params; Angular emits `angularToken`
 * from constructor params AND `inject()` field initializers.
 *
 * Modes:
 *   - `token`        Inversify `@inject`/`@multiInject`: table lookup; an unbound
 *                    token becomes an `unresolved` node (no class fallback).
 *   - `type`         Inversify bare typed param: resolve the declared TYPE to a
 *                    class (inject-by-type); no table lookup.
 *   - `angularToken` Angular `inject(T)` / `@Inject(T)` / bare typed ctor param:
 *                    table lookup FIRST (provider table), then fall back to
 *                    resolving the token expression as a class, else unresolved.
 */
export class Injection {
    mode: 'token' | 'type' | 'angularToken';
    /** Token/type expression (modes `token`/`angularToken`, or the type identifier for `type`). */
    expr: ts.Expression | ts.Identifier | null;
    multi: boolean;
    optional: boolean;
    paramName: string;
    paramType: string;

    constructor(
        mode: 'token' | 'type' | 'angularToken',
        expr: ts.Expression | ts.Identifier | null,
        paramName: string,
        paramType: string,
        multi = false,
        optional = false,
    ) {
        this.mode = mode;
        this.expr = expr;
        this.paramName = paramName;
        this.paramType = paramType;
        this.multi = multi;
        this.optional = optional;
    }
}

/**
 * Builds a project's WHOLE DI graph — every root walked into ONE shared set of nodes and edges
 * (design.json schemaVersion 3, #1576). Node ids, the visited set and the class/leaf/unresolved maps
 * are project-wide, so a dependency shared by many roots is walked and stored once and every root
 * names it by the same id. A root's tree is what is reachable from it over the edges.
 *
 * Framework-agnostic base: subclasses implement {@link collectInjections} (and
 * override {@link rootKindOf} for Angular components); everything else — node
 * ids, leaf/unresolved labeling, token→binding resolution, factory-dep edges —
 * is shared so Inversify and Angular render identically.
 */
export abstract class DiGraphBuilder {
    protected readonly checker: ts.TypeChecker;
    protected readonly table: BindingTable;
    protected readonly workspaceRoot: string;
    protected readonly graph: DiGraph;
    private readonly classIds = new Map<ts.ClassDeclaration, string>();
    private readonly leafIds = new Map<Binding, string>();
    private readonly unresolvedIds = new Map<string, string>();
    private readonly usedIds = new Set<string>();
    private readonly visited = new Set<ts.ClassDeclaration>();
    /** Each root class (as resolved through its binding) → the kind its box takes. */
    private readonly rootKinds = new Map<ts.ClassDeclaration, DiNodeKind>();

    constructor(checker: ts.TypeChecker, table: BindingTable, workspaceRoot: string, graph: DiGraph) {
        this.checker = checker;
        this.table = table;
        this.workspaceRoot = workspaceRoot;
        this.graph = graph;
    }

    /** Collect the injection sites for one class (constructor params, field inject(), ...). */
    protected abstract collectInjections(cls: ts.ClassDeclaration): Injection[];

    /**
     * Node kind for a root/reached class. Default: a ROOT box takes its root's
     * `rootKind` (`controller`/`apiImplementation`, chosen by root mode); every
     * reached dependency is a plain `class`. Angular overrides this to render
     * component classes as `component`.
     */
    protected rootKindOf(cls: ts.ClassDeclaration): DiNodeKind {
        return this.rootKinds.get(cls) ?? 'class';
    }

    /**
     * Walk every root into the graph and record one {@link DiRoot} per root, in the given order.
     *
     * All roots are REGISTERED before any is walked, so a root that another root also injects still
     * gets its root kind no matter which is walked first.
     */
    addRoots(roots: RootSpec[]): void {
        const resolved = roots.map((spec: RootSpec) => this.resolveRoot(spec));
        resolved.forEach((target: ts.ClassDeclaration, i: number) => this.rootKinds.set(target, roots[i].rootKind));
        roots.forEach((spec: RootSpec, i: number) => {
            const target = resolved[i];
            const id =
                target !== spec.cls
                    ? this.classNode(target, 'singleton', spec.cls.name?.text ?? '')
                    : this.classNode(target);
            this.walkClass(target);
            const file = relativeFile(this.workspaceRoot, spec.cls.getSourceFile());
            this.graph.roots.push(new DiRoot(id, spec.rootKind, file));
        });
        this.finishRoots();
    }

    /**
     * Fill in each root's `maxLevel` and `unresolved` from its tree — computed by the same script the
     * browser runs (design-graph-script.ts), so the stored maxLevel always matches what the page draws.
     */
    private finishRoots(): void {
        for (const root of this.graph.roots) {
            const tree = GRAPH_SCRIPT.rootTree(this.graph, root.root);
            root.maxLevel = tree.maxLevel;
            const unresolved = tree.nodes
                .filter((n: DiNode) => n.kind === 'unresolved')
                .map((n: DiNode) => n.detail ?? n.className);
            root.unresolved = [...new Set(unresolved)].sort();
        }
    }

    /**
     * A @DocumentDesign root that is itself a bound token (an abstract API + a *DefaultForApi
     * impl) resolves THROUGH its binding — the same token→impl table child @injects use — so the
     * root box reads `Api (Impl)` and the walk descends the impl's ctor, not the empty abstract
     * one. A self-binding (implClass === the root) is ignored, so concrete roots are unaffected.
     */
    private resolveRoot(spec: RootSpec): ts.ClassDeclaration {
        const token = classTokenKey(spec.cls, this.workspaceRoot);
        const impl = this.table
            .lookup(token.key)
            .find((b: Binding) => b.implClass && b.implClass !== spec.cls)?.implClass;
        return impl ?? spec.cls;
    }

    /**
     * Register (or fetch) the node for a class, returning its stable id.
     * `scopeHint` carries the scope of the module binding the class was reached
     * through (e.g. bind(TOKEN).to(X).inSingletonScope() where X is not self-bound).
     * `apiType` is the declared param/field type the class was injected as; when it
     * differs from the impl class name it becomes the node's `api` (rendered as the
     * primary box label, with the impl class in parens). Set on first reach.
     */
    protected classNode(cls: ts.ClassDeclaration, scopeHint: DiScope = 'transient', apiType = ''): string {
        const existing = this.classIds.get(cls);
        if (existing) return existing;

        const className = cls.name ? cls.name.text : '<anonymous>';
        const file = relativeFile(this.workspaceRoot, cls.getSourceFile());
        const id = this.claimId(className, file);
        this.classIds.set(cls, id);

        // The class's OWN binding wins; otherwise the scope of the module binding it was reached
        // through; otherwise transient (inversify's default scope).
        const scope = this.classScope(cls) ?? scopeHint;
        // A class from a published package (resolved to a .d.ts under node_modules)
        // is a boundary leaf: shown so the dependency is visible, but never expanded
        // (walkClass stops there). Roots are always project classes, so this never
        // relabels a root.
        const kind: DiNodeKind = isExternalClass(cls) ? 'external' : this.rootKindOf(cls);
        const node = new DiNode(id, className, kind, scope, file);
        // Injected AS an API/interface that resolves to a differently-named impl —
        // record the contract (strip a trailing `[]` from multiInject array params).
        const api = apiType.replace(/\[\]$/, '');
        if (api !== '' && api !== className) node.api = api;
        this.graph.nodes.push(node);
        return id;
    }

    private claimId(preferred: string, file: string): string {
        if (!this.usedIds.has(preferred)) {
            this.usedIds.add(preferred);
            return preferred;
        }
        const disambiguated = `${preferred}@${path.posix.dirname(file)}`;
        let id = disambiguated;
        let n = 2;
        while (this.usedIds.has(id)) {
            id = `${disambiguated}~${n}`;
            n++;
        }
        this.usedIds.add(id);
        return id;
    }

    /** Scope from the class's own decorator/module binding, or undefined if it has none. */
    private classScope(cls: ts.ClassDeclaration): DiScope | undefined {
        const token = classTokenKey(cls, this.workspaceRoot);
        for (const binding of this.table.lookup(token.key)) {
            return binding.scope;
        }
        return undefined;
    }

    /**
     * Leaf box for a constant/dynamic binding. B0: the box is labeled by the
     * DECLARED param TYPE (e.g. `FirestoreConfig`, `ClientConfig`) — the DI
     * contract — while the bound expression (`buildConfigFromEnv(...)` /
     * `TOKEN (dynamic)`) is kept as `detail`. A dynamic leaf also fans out to
     * each of its `useFactory` `deps` (Angular; empty for Inversify).
     */
    private leafNode(binding: Binding, kind: DiNodeKind, paramType: string): string {
        const existing = this.leafIds.get(binding);
        if (existing) return existing;

        const detail =
            kind === 'api'
                ? `${binding.tokenDisplay} (api client)`
                : kind === 'dynamic'
                  ? `${binding.tokenDisplay} (dynamic)`
                  : binding.valueText;
        const className = paramType !== '' ? paramType : detail !== '' ? detail : binding.tokenDisplay;
        const id = this.claimId(className, binding.file);
        this.leafIds.set(binding, id);
        this.graph.nodes.push(new DiNode(id, className, kind, binding.scope, binding.file, detail));
        // An `api` boundary is a service/network edge — stop here, exactly like an
        // external class. Only a plain dynamic leaf fans out to its factory deps.
        if (kind === 'dynamic') this.expandFactoryDeps(id, binding);
        return id;
    }

    /** Edges from a `useFactory` leaf to each declared `deps: [...]` token (Angular). */
    private expandFactoryDeps(leafId: string, binding: Binding): void {
        for (const dep of binding.factoryDeps) {
            const bindings = this.table.lookup(dep.key);
            if (bindings.length > 0) {
                for (const depBinding of bindings) {
                    // The dep token IS the declared type — label the box with it.
                    const toId = this.bindingTarget(depBinding, dep.display);
                    this.graph.edges.push(new DiEdge(leafId, toId, 'type', dep.display, dep.key, dep.display, dep.display));
                }
            } else {
                const toId = this.unresolvedNode(dep.display, binding.file, '');
                this.graph.edges.push(new DiEdge(leafId, toId, 'type', dep.display, dep.key, dep.display, dep.display));
            }
        }
    }

    /**
     * `unresolved` placeholder box. B0: labeled by the declared param TYPE
     * (`className`) with the resolving token expression kept as `detail` (and
     * surfaced in each reaching root's `unresolved` for diagnostics).
     */
    private unresolvedNode(className: string, file: string, detail: string): string {
        const key = `${className}|${detail}|${file}`;
        const existing = this.unresolvedIds.get(key);
        if (existing) return existing;

        const id = this.claimId(className, file);
        this.unresolvedIds.set(key, id);
        this.graph.nodes.push(new DiNode(id, className, 'unresolved', 'transient', file, detail !== className ? detail : ''));
        return id;
    }

    protected walkClass(cls: ts.ClassDeclaration): void {
        if (this.visited.has(cls)) return;
        this.visited.add(cls);

        // External boundary: the node is already registered by the caller's
        // classNode() (kind 'external'); we intentionally do NOT descend into a
        // published package's internals (e.g. an SDK Client's ClientOptions/impl).
        if (isExternalClass(cls)) return;

        const fromId = this.classNode(cls);
        for (const injection of this.collectInjections(cls)) {
            this.processInjection(fromId, cls, injection);
        }
    }

    /** Resolve one injection to a node and record the edge(s). Never throws. */
    private processInjection(fromId: string, cls: ts.ClassDeclaration, injection: Injection): void {
        if (injection.mode === 'type') {
            this.processTypeInjection(fromId, cls, injection);
        } else {
            this.processTokenInjection(fromId, cls, injection);
        }
    }

    /** Inversify `@inject`/`@multiInject` and Angular `inject()`/`@Inject`/bare token. */
    private processTokenInjection(fromId: string, cls: ts.ClassDeclaration, injection: Injection): void {
        const expr = injection.expr;
        if (!expr) return;
        const token = resolveTokenKey(expr, this.checker, this.workspaceRoot);
        const kind = injection.multi ? 'multiInject' : 'token';

        if (this.processProviderInjection(fromId, token, injection)) {
            return;
        }

        const bindings = this.table.lookup(token.key);

        if (bindings.length > 0) {
            for (const binding of bindings) {
                const toId = this.bindingTarget(binding, injection.paramType);
                this.graph.edges.push(
                    new DiEdge(fromId, toId, kind, token.display, token.key, injection.paramName, injection.paramType),
                );
            }
            return;
        }

        // @multiInject @optional with zero bindings is legal — no edge, no error.
        if (injection.multi && injection.optional) return;

        // Angular: a token with no explicit provider may still be a bare @Injectable
        // class — resolve the token expression as a class and inject it by type.
        if (injection.mode === 'angularToken') {
            const target = resolveClassDeclaration(expr, this.checker);
            if (target) {
                const classToken = classTokenKey(target, this.workspaceRoot);
                const toId = this.classNode(target, 'transient', injection.paramType);
                this.walkClass(target);
                this.graph.edges.push(
                    new DiEdge(fromId, toId, 'type', classToken.display, classToken.key, injection.paramName, injection.paramType),
                );
                return;
            }
        }

        const file = relativeFile(this.workspaceRoot, cls.getSourceFile());
        const label = injection.paramType !== '' ? injection.paramType : token.display;
        const toId = this.unresolvedNode(label, file, token.display);
        this.graph.edges.push(
            new DiEdge(fromId, toId, kind, token.display, token.key, injection.paramName, injection.paramType),
        );
    }

    /**
     * `@inject(TOKEN) p: Provider<X>` draws `Consumer -> X`, NOT `Consumer -> Provider -> X`.
     *
     * A Provider is DI plumbing: it exists because `Provider<T>` is erased at runtime and needs a
     * token. Nobody reading the design wants a box for it. What they want to see is that the
     * consumer gets Xs — and because X's own binding supplies the scope, a transient X renders as
     * the stacked "one instance per get()" box.
     *
     * Returns true when the token was a registered provider and the edge has been drawn.
     */
    private processProviderInjection(fromId: string, token: TokenRef, injection: Injection): boolean {
        const target = this.table.providerTarget(token.key);
        if (!target) {
            return false;
        }

        // apiType '' so the box reads `X`, not the declared `Provider<X>`.
        const toId = this.classNode(target);
        this.walkClass(target);
        const targetToken = classTokenKey(target, this.workspaceRoot);
        this.graph.edges.push(
            new DiEdge(fromId, toId, 'type', targetToken.display, targetToken.key, injection.paramName, injection.paramType),
        );
        return true;
    }

    private bindingTarget(binding: Binding, paramType: string): string {
        if (binding.implClass) {
            const toId = this.classNode(binding.implClass, binding.scope, paramType);
            this.walkClass(binding.implClass);
            return toId;
        }
        if (binding.kind === 'toConstantValue') return this.leafNode(binding, 'constant', paramType);
        if (binding.kind === 'toDynamicValue')
            return this.leafNode(binding, binding.isApiBoundary ? 'api' : 'dynamic', paramType);
        // .to(X) where X did not resolve to a class declaration.
        const detail = binding.valueText !== '' ? binding.valueText : binding.tokenDisplay;
        const label = paramType !== '' ? paramType : detail;
        return this.unresolvedNode(label, binding.file, detail);
    }

    /** Inversify bare typed param — resolve the declared type directly to a class. */
    private processTypeInjection(fromId: string, cls: ts.ClassDeclaration, injection: Injection): void {
        const typeRef = injection.expr && ts.isIdentifier(injection.expr) ? injection.expr : null;
        const target = typeRef ? resolveClassDeclaration(typeRef, this.checker) : null;

        if (target) {
            const token = classTokenKey(target, this.workspaceRoot);
            const toId = this.classNode(target);
            this.walkClass(target);
            this.graph.edges.push(
                new DiEdge(fromId, toId, 'type', token.display, token.key, injection.paramName, injection.paramType),
            );
            return;
        }

        // Bare param whose type is not a resolvable class (interface, primitive, etc.).
        const file = relativeFile(this.workspaceRoot, cls.getSourceFile());
        const label = injection.paramType !== '' ? injection.paramType : injection.paramName;
        const toId = this.unresolvedNode(label, file, '');
        this.graph.edges.push(
            new DiEdge(fromId, toId, 'type', injection.paramType, `type:${injection.paramType}`, injection.paramName, injection.paramType),
        );
    }
}

/**
 * Inversify builder: injection sites are constructor params — `@inject`/
 * `@multiInject` tokens or bare typed (inject-by-type) params.
 */
export class InversifyGraphBuilder extends DiGraphBuilder {
    protected collectInjections(cls: ts.ClassDeclaration): Injection[] {
        const ctor = findConstructor(cls);
        if (!ctor) return [];

        const injections: Injection[] = [];
        for (const param of ctor.parameters) {
            const decorated = readParamDecorators(param);
            if (decorated.unmanaged) continue;

            const paramName = ts.isIdentifier(param.name) ? param.name.text : param.name.getText();
            const paramType = param.type ? param.type.getText() : '';

            if (decorated.expr) {
                injections.push(
                    new Injection('token', decorated.expr, paramName, paramType, decorated.multi, decorated.optional),
                );
            } else {
                const typeRef =
                    param.type && ts.isTypeReferenceNode(param.type) && ts.isIdentifier(param.type.typeName)
                        ? param.type.typeName
                        : null;
                injections.push(new Injection('type', typeRef, paramName, paramType));
            }
        }
        return injections;
    }
}

export function byClassName(a: ts.ClassDeclaration, b: ts.ClassDeclaration): number {
    const nameA = a.name ? a.name.text : '';
    const nameB = b.name ? b.name.text : '';
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    return a.getSourceFile().fileName < b.getSourceFile().fileName ? -1 : 1;
}

/**
 * Library-project roots: DI-registered classes in the project that no other
 * project class injects (tops of the local DAG).
 */
function findLibraryRoots(
    classes: ts.ClassDeclaration[],
    checker: ts.TypeChecker,
    table: BindingTable,
    workspaceRoot: string,
): ts.ClassDeclaration[] {
    const diClasses = classes.filter((cls: ts.ClassDeclaration) => isDiRegisteredClass(cls));
    const injected = new Set<ts.ClassDeclaration>();

    for (const cls of diClasses) {
        const ctor = findConstructor(cls);
        for (const param of ctor?.parameters ?? []) {
            const injection = readParamDecorators(param);
            if (injection.unmanaged) continue;
            if (injection.expr) {
                const token = resolveTokenKey(injection.expr, checker, workspaceRoot);
                for (const binding of table.lookup(token.key)) {
                    if (binding.implClass) injected.add(binding.implClass);
                }
            } else if (param.type && ts.isTypeReferenceNode(param.type) && ts.isIdentifier(param.type.typeName)) {
                const target = resolveClassDeclaration(param.type.typeName, checker);
                if (target) injected.add(target);
            }
        }
    }

    return diClasses.filter((cls: ts.ClassDeclaration) => !injected.has(cls));
}

/** One root to walk: its class and the kind its box takes. Data-only. */
export class RootSpec {
    constructor(
        public readonly cls: ts.ClassDeclaration,
        public readonly rootKind: DiNodeKind,
    ) {}
}

/**
 * Build the full Inversify DI graph for one project: one root per @DocumentDesign class, every node
 * and edge stored once. `projectRoot` is workspace-relative.
 *
 * Both `rootMode`s root on @DocumentDesign classes; the mode only sets the root
 * box kind (`'controller'` for server, `'apiImplementation'` for designed-lib).
 * `includeLibraryRoots` (default false) lets a project with NO @DocumentDesign
 * class fall back to top-of-DAG DI classes (rendered as plain `class` roots).
 */
export function buildDiGraph(
    program: ts.Program,
    workspaceRoot: string,
    projectRoot: string,
    projectName: string,
    includeLibraryRoots = false,
    rootMode: DiRootMode = 'controller',
): DiGraph {
    const checker = program.getTypeChecker();
    const table = collectBindings(program, checker, workspaceRoot);
    const graph = new DiGraph(projectName);

    const classes = projectClasses(program, workspaceRoot, projectRoot);
    const designRoots = classes.filter((cls: ts.ClassDeclaration) => isDocumentDesignClass(cls));
    // Both modes root on @DocumentDesign classes. In controller mode a project with
    // no explicit design root may fall back to top-of-DAG DI classes (those render
    // as plain `class` roots, preserving prior behaviour).
    const roots =
        designRoots.length > 0
            ? designRoots
            : rootMode === 'controller' && includeLibraryRoots
              ? findLibraryRoots(classes, checker, table, workspaceRoot)
              : [];

    const specs = [...roots]
        .sort(byClassName)
        .map(
            (root: ts.ClassDeclaration) =>
                new RootSpec(root, isDocumentDesignClass(root) ? rootKindForMode(rootMode) : 'class'),
        );
    new InversifyGraphBuilder(checker, table, workspaceRoot, graph).addRoots(specs);
    return graph;
}
