import 'reflect-metadata';
import { Client } from '@modelcontextprotocol/client';
import { ContainerModule, ContainerModuleLoadOptions, injectable } from 'inversify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
    ApiJsonSchema,
    ApiPath,
    ApiType,
    AuthorizationType,
    Endpoint,
    HeaderRegistry,
    jwt,
    LoggerFactory,
    LogManager,
    MCP,
    Mcp,
    McpToolCatalogFile,
    McpToolDefinition,
    ObjectSchemaBuilder,
    oidcSvcs,
    POST,
    READ,
    RPC,
    SVC_TO_SVC,
    WebpiecesCoreHeaders,
    WpAuth,
    WpAuthorization,
    WpMcpTool,
    WpMcpToolHints,
} from '@webpieces/core-util';
import { JWT_HOOK, WebpiecesRouterFactory } from '@webpieces/http-routing';
import { McpApiBinding } from './McpApiBinding';
import { McpToolCatalog } from './McpToolCatalog';
import { McpToolset } from './McpToolset';
import { WpMcpInMemory } from './WpMcpInMemory';
import { TransportJwtHook, VerifiedCaller } from './__tests__/McpTransportFixtures';
import { RecordedLogLine, RecordingLoggerFactory } from './__tests__/WpMcpServerTestFixtures';

/**
 * #1525: a REMOTE binding's result is read tolerantly. The remote service deploys on its own schedule,
 * so its response may carry a field this MCP server's build does not declare yet; the server drops
 * every such key (at every depth, inside arrays too), logs each dropped path ONCE per process, and
 * still refuses everything else a strict reader refuses. A LOCAL binding stays strict.
 *
 * Driven end to end: the real `McpToolset` behind the official SDK `Client` over the in-memory
 * transport. The remote service is the EDGE, so it is a scripted double of the contract — exactly
 * what `McpApiBinding.remote`'s provider hands back in production (a webpieces HTTP client).
 */

const CALLER = new VerifiedCaller('alice', []);

class OrdersRequest {
    /** The store to read. */
    storeId!: string;
}

class OrdersResponse {
    /** What the remote service answered. */
    payload!: object;
}

@ApiPath('/remote-orders')
@ApiType(SVC_TO_SVC, MCP)
abstract class RemoteOrdersApi {
    /**
     * Reads a store's orders from the orders service.
     *
     * @summary Remote orders
     */
    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/fetch', READ, RPC)
    @WpMcpTool('remote_orders')
    fetch(_request: OrdersRequest): Promise<OrdersResponse> {
        throw new Error('contract only');
    }
}

/** The remote service (the edge): answers whatever the test scripted, as its HTTP client would. */
class ScriptedRemoteOrders extends RemoteOrdersApi {
    static answer: object = {};

    override async fetch(_request: OrdersRequest): Promise<OrdersResponse> {
        // A fresh copy per call, as a freshly deserialized HTTP body would be.
        return JSON.parse(JSON.stringify(ScriptedRemoteOrders.answer)) as OrdersResponse;
    }
}

@ApiPath('/local-orders')
@ApiType(SVC_TO_SVC, MCP)
abstract class LocalOrdersApi {
    /**
     * Reads a store's orders in this process.
     *
     * @summary Local orders
     */
    @WpAuth([jwt()])
    @WpAuthorization({ authType: AuthorizationType.ALL_USERS })
    @Endpoint(POST, '/fetch', READ, RPC)
    @WpMcpTool('local_orders')
    fetch(_request: OrdersRequest): Promise<OrdersResponse> {
        throw new Error('contract only');
    }
}

@injectable()
class LocalOrdersController extends LocalOrdersApi {
    override async fetch(_request: OrdersRequest): Promise<OrdersResponse> {
        return { ...declaredAnswer(), internalShard: 7 } as object as OrdersResponse;
    }
}

function stringSchema(): ApiJsonSchema {
    return new ApiJsonSchema('string');
}

/**
 * The compiled output schema both tools declare: `orders` (an array of closed objects with an enum
 * `status`), a nested closed `summary`, a typed map `labels` and an explicitly open `payload`.
 */
function ordersOutputSchema(): ApiJsonSchema {
    const status = stringSchema();
    status.enum = ['placed', 'done'];
    const order = new ObjectSchemaBuilder()
        .required('id', stringSchema())
        .required('status', status)
        .build();
    const orders = new ApiJsonSchema('array');
    orders.items = order;
    const summary = new ObjectSchemaBuilder()
        .required('total', new ApiJsonSchema('integer'))
        .build();
    const labels = new ApiJsonSchema('object');
    labels.additionalProperties = stringSchema();
    const payload = new ApiJsonSchema('object');
    payload.additionalProperties = true;
    return new ObjectSchemaBuilder()
        .required('orders', orders)
        .required('summary', summary)
        .optional('labels', labels)
        .optional('payload', payload)
        .build();
}

function tool(name: string, title: string): McpToolDefinition {
    return new McpToolDefinition(
        name,
        title,
        'fetch',
        "Reads a store's orders.",
        new WpMcpToolHints(true, false, true, false),
        new ObjectSchemaBuilder().required('storeId', stringSchema()).build(),
        ordersOutputSchema(),
        [Mcp.DEFAULT],
    );
}

function catalog(contract: string, definition: McpToolDefinition): McpToolCatalog {
    return new McpToolCatalog(
        new McpToolCatalogFile(contract, [definition]),
        '(built in memory by the spec)',
    );
}

/** Exactly the declared shape — what the client must receive. */
function declaredAnswer(): Record<string, object> {
    return {
        orders: [
            { id: 'o-1', status: 'placed' },
            { id: 'o-2', status: 'done' },
        ],
        summary: { total: 2 },
        labels: { tier: 'vip', region: 'eu' },
        payload: { anything: { nested: [1, 2] }, goes: 'here' },
    };
}

/** The NEWER remote contract: the declared shape plus a key at the top, in a nested object and in every array element. */
function newerRemoteAnswer(): object {
    return {
        ...declaredAnswer(),
        nextFrom: '2026-12-01',
        orders: [
            { id: 'o-1', status: 'placed', externalId: 'x-1' },
            { id: 'o-2', status: 'done', externalId: 'x-2' },
        ],
        summary: { total: 2, currency: 'EUR' },
    };
}

const DROPPED = 'dropped undeclared key';

function messagesOf(lines: RecordedLogLine[]): string[] {
    return lines.map((line: RecordedLogLine) => line.message);
}

describe('a REMOTE MCP binding drops undeclared response keys instead of failing (#1525)', () => {
    let client: Client;
    let logs: RecordingLoggerFactory;
    let originalFactory: LoggerFactory;

    beforeAll(async () => {
        HeaderRegistry.configure(WebpiecesCoreHeaders.ALL_HEADERS, true);
        originalFactory = LogManager.getFactory();
        logs = new RecordingLoggerFactory();
        LogManager.setFactory(logs);
        const router = await WebpiecesRouterFactory.create({
            appBindings: [
                new ContainerModule((options: ContainerModuleLoadOptions) => {
                    options.bind(JWT_HOOK).toConstantValue(new TransportJwtHook());
                }),
            ],
        });
        router.addRoutes(LocalOrdersApi, LocalOrdersController);
        client = await WpMcpInMemory.connect(
            new McpToolset(
                [
                    McpApiBinding.remote(RemoteOrdersApi, () => new ScriptedRemoteOrders()),
                    McpApiBinding.local(LocalOrdersApi, router),
                ],
                [
                    catalog('RemoteOrdersApi', tool('remote_orders', 'Remote orders')),
                    catalog('LocalOrdersApi', tool('local_orders', 'Local orders')),
                ],
                router.authorizationService(),
                [Mcp.DEFAULT],
            ),
        );
    });

    afterAll(async () => {
        await client.close();
        LogManager.setFactory(originalFactory);
    });

    beforeEach(() => {
        ScriptedRemoteOrders.answer = declaredAnswer();
    });

    async function call(name: string): Promise<Awaited<ReturnType<Client['callTool']>>> {
        return CALLER.run(() => client.callTool({ name, arguments: { storeId: 's-1' } }));
    }

    it('succeeds with the declared shape only, logging each dropped path exactly once across two identical calls', async () => {
        ScriptedRemoteOrders.answer = newerRemoteAnswer();

        const first = await call('remote_orders');
        const second = await call('remote_orders');

        for (const result of [first, second]) {
            expect(result.isError).not.toBe(true);
            expect(result.structuredContent).toEqual(declaredAnswer());
        }
        const lines = messagesOf(logs.fromLogger('McpToolset', DROPPED));
        expect(lines).toHaveLength(3);
        for (const path of ['$.nextFrom', '$.orders[].externalId', '$.summary.currency']) {
            const forPath = lines.filter((message: string) => message.includes(` ${path} `));
            expect(forPath).toHaveLength(1);
            expect(forPath[0]).toContain('remote_orders (RemoteOrdersApi.fetch)');
            expect(forPath[0]).toContain('the remote contract is newer than this MCP server');
        }
    });

    it('keeps every key of a typed map and of an additionalProperties:true object', async () => {
        const result = await call('remote_orders');
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as Record<string, object>;
        expect(structured['labels']).toEqual({ tier: 'vip', region: 'eu' });
        expect(structured['payload']).toEqual({ anything: { nested: [1, 2] }, goes: 'here' });
    });

    it('still fails a remote result missing a required field', async () => {
        const answer = declaredAnswer();
        delete answer['summary'];
        ScriptedRemoteOrders.answer = answer;
        const result = await call('remote_orders');
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(logs.containing('$.summary is required')).not.toHaveLength(0);
    });

    it('still fails a remote result holding a wrong type', async () => {
        ScriptedRemoteOrders.answer = { ...declaredAnswer(), summary: { total: 'two' } };
        const result = await call('remote_orders');
        expect(result.isError).toBe(true);
        expect(logs.containing('$.summary.total must be a number')).not.toHaveLength(0);
    });

    it('still fails a remote result holding null in a required field', async () => {
        ScriptedRemoteOrders.answer = { ...declaredAnswer(), summary: null };
        const result = await call('remote_orders');
        expect(result.isError).toBe(true);
        expect(logs.containing('$.summary is required in the DTO but holds null')).not.toHaveLength(
            0,
        );
    });

    it('still fails a remote enum value this build does not know (an MCP server deploys first for a new enum value)', async () => {
        ScriptedRemoteOrders.answer = {
            ...declaredAnswer(),
            orders: [{ id: 'o-1', status: 'refunded' }],
        };
        const result = await call('remote_orders');
        expect(result.isError).toBe(true);
        expect(logs.containing('$.orders[0].status must be one of: placed, done')).not.toHaveLength(
            0,
        );
    });

    it('a LOCAL binding still refuses its own undeclared key as an implementation error', async () => {
        const result = await call('local_orders');
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(
            logs.containing(
                'MCP output schema violation for LocalOrdersApi.fetch: $.internalShard is not allowed',
            ),
        ).toHaveLength(1);
        expect(messagesOf(logs.fromLogger('McpToolset', DROPPED)).join('\n')).not.toContain(
            'local_orders',
        );
    });
});
