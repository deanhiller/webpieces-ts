import 'reflect-metadata';
import { Client } from '@modelcontextprotocol/client';
import { ContainerModule, ContainerModuleLoadOptions, injectable } from 'inversify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    ApiJsonSchema,
    ApiPath,
    ApiType,
    AuthorizationType,
    Endpoint,
    HeaderRegistry,
    LoggerFactory,
    LogManager,
    MCP,
    Mcp,
    McpToolCatalogFile,
    McpToolDefinition,
    mcpHintsForOperation,
    ObjectSchemaBuilder,
    POST,
    READ,
    RPC,
    SVC_TO_SVC,
    WebpiecesCoreHeaders,
    WpAuth,
    WpAuthorization,
    WpMcpTool,
    jwt,
} from '@webpieces/core-util';
import { JWT_HOOK, WebpiecesRouterFactory } from '@webpieces/http-routing';
import { McpApiBinding } from './McpApiBinding';
import { McpToolCatalog } from './McpToolCatalog';
import { McpToolset } from './McpToolset';
import { WpMcpInMemory } from './WpMcpInMemory';
import { TransportJwtHook, VerifiedCaller } from './__tests__/McpTransportFixtures';
import { RecordedLogLine, RecordingLoggerFactory } from './__tests__/WpMcpServerTestFixtures';

/**
 * #1496: an implementation that returns JSON `null` for an OPTIONAL DTO field.
 *
 * A row mapper copying a SQL `NULL` into `organizationId?: string` compiles, and every
 * `createApiClient` caller accepts the reply — but the MCP tool call used to fail WHOLE with
 * `$.brands[8].organizationId must not be null`, on whichever row held the NULL. The server now sends
 * that field ABSENT, so the agent reads the same document whether the source held NULL or omitted the
 * field; the published schema still says "absent, not null". A null in a REQUIRED field still fails,
 * with a message that names the fix.
 *
 * Driven end to end: the real `McpToolset` over the official SDK `Client` on the in-memory transport,
 * which also validates `structuredContent` against the published `outputSchema` as a real client does.
 */
const CALLER = new VerifiedCaller('alice', []);

class HistoryRequest {
    /** Which answer the fixture controller should return. */
    query!: string;
}

class BrandDto {
    /** The brand id. */
    id!: string;
    /** The organization owning the brand, when it has one. */
    organizationId?: string;
}

class HistoryResponse {
    /** Every brand at the location. */
    brands!: BrandDto[];
    /** A free-text note, when there is one. */
    note?: string;
}

@ApiPath('/optional-null-spec')
@ApiType(SVC_TO_SVC, MCP)
abstract class LocationHistoryApi {
    /**
     * Reads a location's brand history.
     *
     * @summary Location history
     */
    @WpAuth([jwt()])
    @WpAuthorization({ authType: AuthorizationType.ALL_USERS })
    @Endpoint(POST, '/history', READ, RPC)
    @WpMcpTool('location_history')
    history(_request: HistoryRequest): Promise<HistoryResponse> {
        throw new Error('contract');
    }
}

/** What a loosely typed row mapper hands back: `null` where the DTO declares an optional field. */
class LooseBrand {
    constructor(
        readonly id: string | null,
        readonly organizationId: string | null,
    ) {}
}

class LooseResponse {
    constructor(
        readonly brands: LooseBrand[],
        readonly note: string | null,
    ) {}
}

@injectable()
class LocationHistoryController extends LocationHistoryApi {
    /** The last object handed to the framework, to prove the framework did not rewrite it. */
    static lastReturned: LooseResponse | undefined;

    override async history(request: HistoryRequest): Promise<HistoryResponse> {
        const brands = [new LooseBrand('b-1', 'org-1'), new LooseBrand('b-2', null)];
        let response = new LooseResponse(brands, 'kept');
        if (request.query === 'top-level-null') response = new LooseResponse([], null);
        if (request.query === 'required-null') {
            response = new LooseResponse([new LooseBrand('b-1', 'org-1'), new LooseBrand(null, 'org-2')], 'kept');
        }
        LocationHistoryController.lastReturned = response;
        return response as HistoryResponse;
    }
}

function described(type: ConstructorParameters<typeof ApiJsonSchema>[0], text: string): ApiJsonSchema {
    const schema = new ApiJsonSchema(type);
    schema.description = text;
    return schema;
}

/** The catalog exactly as `wp-openapi` writes `?:` fields: optional = absent, never nullable. */
function catalog(): McpToolCatalog {
    const brand = new ObjectSchemaBuilder()
        .required('id', described('string', 'The brand id.'))
        .optional('organizationId', described('string', 'The organization owning the brand, when it has one.'))
        .build();
    const brands = described('array', 'Every brand at the location.');
    brands.items = brand;
    const output = new ObjectSchemaBuilder()
        .required('brands', brands)
        .optional('note', described('string', 'A free-text note, when there is one.'))
        .build();
    const tool = new McpToolDefinition(
        'location_history',
        'Location history',
        'history',
        "Reads a location's brand history.",
        mcpHintsForOperation(READ, false, false),
        new ObjectSchemaBuilder()
            .required('query', described('string', 'Which answer the fixture controller should return.'))
            .build(),
        output,
        [Mcp.DEFAULT],
    );
    const fileName = McpToolCatalogFile.fileNameFor('LocationHistoryApi');
    return new McpToolCatalog(
        McpToolCatalogFile.fromJsonText(fileName, JSON.stringify([tool])),
        '(optional null fixture)',
    );
}

describe('an OPTIONAL DTO field returned as null through an MCP tool (#1496)', () => {
    let client: Client;
    let logs: RecordingLoggerFactory;
    let originalLoggerFactory: LoggerFactory;

    beforeAll(async () => {
        HeaderRegistry.configure(WebpiecesCoreHeaders.ALL_HEADERS, true);
        originalLoggerFactory = LogManager.getFactory();
        logs = new RecordingLoggerFactory();
        LogManager.setFactory(logs);
        const router = await WebpiecesRouterFactory.create({
            appBindings: [
                new ContainerModule((options: ContainerModuleLoadOptions) => {
                    options.bind(JWT_HOOK).toConstantValue(new TransportJwtHook());
                }),
            ],
        });
        router.addRoutes(LocationHistoryApi, LocationHistoryController);
        client = await WpMcpInMemory.connect(
            new McpToolset(
                [McpApiBinding.local(LocationHistoryApi, router)],
                [catalog()],
                router.authorizationService(),
                [Mcp.DEFAULT],
            ),
        );
    });

    afterAll(() => {
        LogManager.setFactory(originalLoggerFactory);
    });

    async function call(query: string): Promise<Awaited<ReturnType<Client['callTool']>>> {
        return CALLER.run(() =>
            client.callTool({ name: 'location_history', arguments: { query } }),
        );
    }

    it('a null in an OPTIONAL top-level field succeeds, and the field is ABSENT from the result', async () => {
        const result = await call('top-level-null');

        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual({ brands: [] });
        expect('note' in (result.structuredContent as object)).toBe(false);
        const text = (result.content as Array<{ text: string }>)[0].text;
        expect(JSON.parse(text)).toEqual({ brands: [] });
    });

    it('a null in an OPTIONAL field of an ARRAY ELEMENT ($.brands[1]) succeeds, the field absent, siblings kept', async () => {
        const result = await call('nested-null');

        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual({
            brands: [{ id: 'b-1', organizationId: 'org-1' }, { id: 'b-2' }],
            note: 'kept',
        });
        // The implementation's own object is not rewritten — it may be shared or cached.
        expect(LocationHistoryController.lastReturned?.brands[1].organizationId).toBeNull();
    });

    it('a null in a REQUIRED field still fails the call, and the logged cause names the fix', async () => {
        const result = await call('required-null');

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        const cause = logs
            .fromLogger('McpToolset', 'MCP output schema violation')
            .map((line: RecordedLogLine) => line.rendered());
        expect(cause).toHaveLength(1);
        expect(cause[0]).toContain(
            'MCP output schema violation for LocationHistoryApi.history: $.brands[1].id is required in the DTO but holds null',
        );
        expect(cause[0]).toContain('supply a value, or declare the field optional');
        expect(cause[0]).not.toContain('must not be null');
    });
});
