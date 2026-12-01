import 'reflect-metadata';
import { InMemoryServerEventBus } from '@modelcontextprotocol/server';
import { Server } from 'node:http';
import express from 'express';
import { ContainerModule, ContainerModuleLoadOptions } from 'inversify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HeaderRegistry, Mcp } from '@webpieces/core-util';
import { RequestContext } from '@webpieces/core-context';
import { JWT_HOOK, WebpiecesRouter, WebpiecesRouterFactory } from '@webpieces/http-routing';
import { McpApps, McpAppCsp, McpAppResource, McpAppResourceProvider, McpAppTool } from './McpApps';
import { McpApiBinding } from './McpApiBinding';
import { McpAccessTokenFormat, mcpOAuth, WpMcpServerConfig } from './McpAuth';
import { McpBindOptions } from './McpBindOptions';
import { McpDeployment } from './McpDeployment';
import {
    McpListChangeNotifications,
    McpListChangeNotificationsOff,
    McpListChangeNotificationsOn,
} from './McpListChangeNotifications';
import { McpToolset } from './McpToolset';
import { WpMcpServer } from './WpMcpServer';
import { McpHttpTestHarness, TestServers } from './__tests__/McpHttpTestHarness';
import { LegacyMcpHttpTestHarness } from './__tests__/LegacyMcpHttpTestHarness';
import {
    LEGACY_VERSION,
    MODERN_VERSION,
    SearchApi,
    SearchController,
    SEARCH_API_CATALOG,
    TestJwtHook,
    TestTokenAuthority,
    USER_ID,
} from './__tests__/WpMcpServerTestFixtures';

const UI_URI = 'ui://test/player.html';

class HtmlProvider implements McpAppResourceProvider {
    async read(): Promise<string> {
        return `<html>${RequestContext.getTrusted(USER_ID)}</html>`;
    }
}

/** One real HTTP mount of a `WpMcpServer`, bound in the notification mode under test. */
class Mount {
    constructor(
        readonly bridge: WpMcpServer,
        readonly http: Server,
        readonly bus: InMemoryServerEventBus,
        readonly modern: McpHttpTestHarness,
        readonly legacy: LegacyMcpHttpTestHarness,
    ) {}

    /** POSTs `subscriptions/listen` like a real client and returns the open response. */
    async listen(notifications: Record<string, unknown> | undefined): Promise<Response> {
        const params = notifications === undefined ? {} : { notifications };
        return fetch(`${this.modern.baseUrl}/mcp`, {
            method: 'POST',
            headers: {
                authorization: 'Bearer mcp-user',
                accept: 'text/event-stream',
                'content-type': 'application/json',
                'mcp-protocol-version': MODERN_VERSION,
                'mcp-method': 'subscriptions/listen',
            },
            body: JSON.stringify(this.modern.request('subscriptions/listen', params)),
        });
    }

    async close(): Promise<void> {
        await this.bridge.close();
        await TestServers.close(this.http);
    }
}

/** Every JSON-RPC message carried by an SSE body, in order. */
function messagesOf(sse: string): Array<Record<string, unknown>> {
    return sse
        .split('\n')
        .filter((line: string) => line.startsWith('data: '))
        .map((line: string) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
}

describe('MCP list-change notifications ON vs OFF over real HTTP (#1472)', () => {
    const authority = new TestTokenAuthority();
    let router: WebpiecesRouter;
    let off: Mount;
    let on: Mount;
    const onNotifications = new McpListChangeNotificationsOn();

    async function mount(notifications: McpListChangeNotifications): Promise<Mount> {
        const toolset = new McpToolset(
            [McpApiBinding.local(SearchApi, router)],
            [SEARCH_API_CATALOG],
            router.authorizationService(),
            [Mcp.DEFAULT],
        );
        toolset.setApps(
            new McpApps(
                [new McpAppTool('account_search', UI_URI, ['model', 'app'])],
                [
                    new McpAppResource(
                        UI_URI,
                        'Player',
                        new HtmlProvider(),
                        new McpAppCsp([], []),
                    ),
                ],
            ),
        );
        const config = new WpMcpServerConfig()
            .setName('notify-test')
            .setTitle('Notify test')
            .setDescription('List-change notification modes')
            .setWebsiteUrl('https://example.test')
            .setVersion('1')
            .setResource('https://api.example.test/mcp')
            .setAuth([
                mcpOAuth(
                    authority,
                    ['https://login.example.test'],
                    ['tools'],
                    McpAccessTokenFormat.everyBearer(),
                ),
            ]);
        const bridge = new WpMcpServer(config, toolset);
        const deployment = McpDeployment.singleProcess();
        const app = express();
        bridge.bind(app, new McpBindOptions('/mcp', deployment, notifications));
        const http = await TestServers.listen(app);
        const url = TestServers.urlOf(http);
        return new Mount(
            bridge,
            http,
            deployment.bus as InMemoryServerEventBus,
            new McpHttpTestHarness(url, '/mcp'),
            new LegacyMcpHttpTestHarness(url, '/mcp'),
        );
    }

    beforeAll(async () => {
        HeaderRegistry.configure([USER_ID], true);
        router = await WebpiecesRouterFactory.create({
            appBindings: [
                new ContainerModule((options: ContainerModuleLoadOptions): void => {
                    options.bind(JWT_HOOK).toConstantValue(new TestJwtHook());
                }),
            ],
        });
        router.addRoutes(SearchApi, SearchController);
        off = await mount(new McpListChangeNotificationsOff());
        on = await mount(onNotifications);
    });

    afterAll(async () => {
        await off.close();
        await on.close();
    });

    describe('OFF', () => {
        it('server/discover advertises listChanged false and no resource subscribe', async () => {
            const reply = await off.modern.post(off.modern.request('server/discover'));
            const capabilities = off.modern.resultOf(reply.payload)['capabilities'] as Record<
                string,
                Record<string, unknown>
            >;
            expect(capabilities['tools']).toEqual({ listChanged: false });
            expect(capabilities['resources']).toEqual({ listChanged: false });
            expect(JSON.stringify(capabilities)).not.toContain('subscribe');
        });

        it('legacy initialize advertises listChanged false and no resource subscribe', async () => {
            const reply = await off.legacy.post(off.legacy.initialize(LEGACY_VERSION));
            const capabilities = off.legacy.resultOf(reply.payload)['capabilities'];
            expect(capabilities).toEqual({
                tools: { listChanged: false },
                resources: { listChanged: false },
            });
        });

        it('answers a stale listen with an EMPTY acknowledgment then graceful completion, holding nothing', async () => {
            const response = await off.listen({ toolsListChanged: true });
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toContain('text/event-stream');
            // The body ENDS: text() resolving at all is the "no parked stream" assertion.
            const messages = messagesOf(await response.text());
            expect(messages).toHaveLength(2);
            const [ack, completion] = messages;
            expect(ack['method']).toBe('notifications/subscriptions/acknowledged');
            const ackParams = ack['params'] as Record<string, unknown>;
            expect(ackParams['notifications']).toEqual({});
            const id = completion['id'];
            expect(completion['result']).toEqual({
                resultType: 'complete',
                _meta: {
                    'io.modelcontextprotocol/subscriptionId': id,
                    'io.modelcontextprotocol/serverInfo': expect.objectContaining({
                        name: 'notify-test',
                    }),
                },
            });
            expect(
                (ackParams['_meta'] as Record<string, unknown>)[
                    'io.modelcontextprotocol/subscriptionId'
                ],
            ).toBe(id);
            expect(off.bus.listenerCount).toBe(0);
        });

        it('answers a stale client asking for resource/prompt notifications the same empty way', async () => {
            const response = await off.listen({
                promptsListChanged: true,
                resourcesListChanged: true,
                resourceSubscriptions: [UI_URI],
            });
            const messages = messagesOf(await response.text());
            expect(messages.map((message: Record<string, unknown>) => message['method'])).toEqual(
                ['notifications/subscriptions/acknowledged', undefined],
            );
            expect((messages[0]['params'] as Record<string, unknown>)['notifications']).toEqual(
                {},
            );
            expect((messages[1]['result'] as Record<string, unknown>)['resultType']).toBe(
                'complete',
            );
            expect(off.bus.listenerCount).toBe(0);
        });

        it('keeps the SDK protocol errors for a malformed listen and the 401 for an anonymous one', async () => {
            const malformed = await off.listen(undefined);
            const body = (await malformed.json()) as Record<string, Record<string, unknown>>;
            expect(body['error']['code']).toBe(-32602);
            const anonymous = await off.modern.post(
                off.modern.request('subscriptions/listen', {
                    notifications: { toolsListChanged: true },
                }),
                null,
            );
            expect(anonymous.response.status).toBe(401);
        });

        it('still serves tools/list, tools/call and the MCP App UI resource', async () => {
            expect(await off.modern.toolNames()).toContain('account_search');
            const called = await off.modern.callTool('account_search', { query: 'hi' });
            expect(off.modern.structuredOf(called)).toMatchObject({
                userId: 'user-7',
                result: 'hi',
            });
            const read = await off.modern.post(
                off.modern.request('resources/read', { uri: UI_URI }),
            );
            expect(off.modern.resultOf(read.payload)['contents']).toEqual([
                expect.objectContaining({ text: '<html>user-7</html>' }),
            ]);
            const legacyList = await off.legacy.post(off.legacy.request('tools/list'));
            expect(JSON.stringify(off.legacy.resultOf(legacyList.payload))).toContain(
                'account_search',
            );
        });
    });

    describe('ON', () => {
        it('server/discover and legacy initialize advertise tools.listChanged', async () => {
            const discovered = await on.modern.post(on.modern.request('server/discover'));
            expect(on.modern.resultOf(discovered.payload)['capabilities']).toMatchObject({
                tools: { listChanged: true },
            });
            const initialized = await on.legacy.post(on.legacy.initialize(LEGACY_VERSION));
            expect(on.legacy.resultOf(initialized.payload)['capabilities']).toMatchObject({
                tools: { listChanged: true },
            });
        });

        it('holds the stream, delivers toolsChanged(), and completes it gracefully on close', async () => {
            const second = await mount(new McpListChangeNotificationsOn());
            const response = await second.listen({ toolsListChanged: true });
            const reader = response.body!.getReader();
            const decoder = new TextDecoder();
            const ack = messagesOf(decoder.decode((await reader.read()).value));
            expect((ack[0]['params'] as Record<string, unknown>)['notifications']).toEqual({
                toolsListChanged: true,
            });
            expect(second.bus.listenerCount).toBe(1);
            // A publisher bound to ANOTHER server never reaches this one's bus.
            onNotifications.toolsChanged();
            const fresh = new McpListChangeNotificationsOn();
            fresh.toolsChanged();
            await second.close();
            const rest = await new Response(
                new ReadableStream<Uint8Array>({
                    pull: async (
                        controller: ReadableStreamDefaultController<Uint8Array>,
                    ): Promise<void> => {
                        const chunk = await reader.read();
                        if (chunk.done) controller.close();
                        else controller.enqueue(chunk.value);
                    },
                }),
            ).text();
            const tail = messagesOf(rest);
            expect(tail.map((message: Record<string, unknown>) => message['method'])).not.toContain(
                'notifications/tools/list_changed',
            );
            expect((tail[tail.length - 1]['result'] as Record<string, unknown>)['resultType']).toBe(
                'complete',
            );
        });

        it('delivers notifications/tools/list_changed from the bound publisher', async () => {
            const response = await on.listen({ toolsListChanged: true });
            const reader = response.body!.getReader();
            const decoder = new TextDecoder();
            expect(decoder.decode((await reader.read()).value)).toContain(
                'notifications/subscriptions/acknowledged',
            );
            onNotifications.toolsChanged();
            expect(decoder.decode((await reader.read()).value)).toContain(
                'notifications/tools/list_changed',
            );
            await reader.cancel();
        });
    });
});
