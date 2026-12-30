/**
 * Test-Source Filter
 *
 * The production DI graph never contains test doubles. A spec's
 * `{ provide: TokenStore, useValue: { … } }` used to become a graph node, and every production root
 * that depends on `TokenStore` then got an edge to each of those alternative bindings — so every new
 * spec that provided a fake grew every production page's design. In one consumer Angular app 94% of
 * the stored nodes and 89% of the stored edges came from spec files (issue #1576).
 *
 * So a file that is test source contributes nothing to the graph: no binding, no provider, no root,
 * no class. The check sits at every place the analyzer walks source files (binding collection,
 * Angular providers, Angular roots, project classes), since a project's tsconfig often includes its
 * specs and a test file can also enter the program through another project's path mapping.
 */

/** Matches `x.spec.ts`, `x.test.ts`, `x.spec-support.ts` (and their `.tsx` forms). */
const TEST_FILE_PATTERN = /\.(spec|test)(-support)?\.tsx?$/;
/** Any file under a `__tests__` directory is test scaffolding (fixtures, kits, specs). */
const TEST_DIR_SEGMENT = '/__tests__/';

export class TestSourceFilter {
    /** True when `fileName` (absolute or relative, either separator) is test source. */
    isTestSource(fileName: string): boolean {
        const posix = fileName.replace(/\\/g, '/');
        return TEST_FILE_PATTERN.test(posix) || posix.includes(TEST_DIR_SEGMENT);
    }
}
