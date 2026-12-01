import 'reflect-metadata';
import { Resource } from '@modelcontextprotocol/server';
import { Server } from 'node:http';
import express from 'express';
import { ContainerModule, ContainerModuleLoadOptions } from 'inversify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HeaderRegistry, Mcp } from '@webpieces/core-util';
import { RequestContext } from '@webpieces/core-context';
import { JWT_HOOK, WebpiecesRouterFactory } from '@webpieces/http-routing';
import { McpApps, McpAppCsp, McpAppResource, McpAppResourceProvider, McpAppTool } from './McpApps';
import { McpApiBinding } from './McpApiBinding';
import { McpAccessTokenFormat, mcpOAuth, WpMcpServerConfig } from './McpAuth';
import { McpBindOptions } from './McpBindOptions';
import { McpListChangeNotificationsOff } from './McpListChangeNotifications';
import { McpDeployment } from './McpDeployment';
import { McpToolset } from './McpToolset';
import { WpMcpServer } from './WpMcpServer';
import { WpMcpInMemory } from './WpMcpInMemory';
import { VerifiedCaller } from './__tests__/McpTransportFixtures';
import { McpHttpTestHarness, TestServers } from './__tests__/McpHttpTestHarness';
import { LegacyMcpHttpTestHarness } from './__tests__/LegacyMcpHttpTestHarness';
import {
    LEGACY_VERSION,
    SearchApi,
    SearchController,
    SEARCH_API_CATALOG,
    TestJwtHook,
    TestTokenAuthority,
    USER_ID,
} from './__tests__/WpMcpServerTestFixtures';

class HtmlProvider implements McpAppResourceProvider {
    constructor(private readonly fail: boolean = false) {}

    async read(): Promise<string> {
        if (this.fail) throw new Error('SECRET-resource-provider-detail');
        return `<html>${RequestContext.getTrusted(USER_ID)}</html>`;
    }
}

describe('MCP Apps over the authenticated MCP server', () => {
    let http: Server;
    let bridge: WpMcpServer;
    let modern: McpHttpTestHarness;
    let legacy: LegacyMcpHttpTestHarness;
    let toolset: McpToolset;
    const authority = new TestTokenAuthority();
    const publicUri = 'ui://test/player.html';
    const adminUri = 'ui://test/admin.html';

    beforeAll(async () => {
        HeaderRegistry.configure([USER_ID], true);
        const router = await WebpiecesRouterFactory.create({
            appBindings: [
                new ContainerModule((options: ContainerModuleLoadOptions): void => {
                    options.bind(JWT_HOOK).toConstantValue(new TestJwtHook());
                }),
            ],
        });
        router.addRoutes(SearchApi, SearchController);
        toolset = new McpToolset(
            [McpApiBinding.local(SearchApi, router)],
            [SEARCH_API_CATALOG],
            router.authorizationService(),
            [Mcp.DEFAULT],
        );
        const before = toolset.revision;
        toolset.setApps(
            new McpApps(
                [
                    new McpAppTool('account_search', publicUri, ['model', 'app']),
                    new McpAppTool('admin_search', adminUri, ['app']),
                ],
                [
                    new McpAppResource(
                        publicUri,
                        'Player',
                        new HtmlProvider(),
                        new McpAppCsp([], ['https://media.example.test']),
                        'https://widgets.example.test',
                        ['https://visit.example.test'],
                    ),
                    new McpAppResource(
                        adminUri,
                        'Admin',
                        new HtmlProvider(true),
                        new McpAppCsp([], []),
                    ),
                ],
            ),
        );
        expect(toolset.revision).not.toBe(before);
        const config = new WpMcpServerConfig()
            .setName('app-test')
            .setTitle('App test')
            .setDescription('MCP Apps test')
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
        bridge = new WpMcpServer(config, toolset);
        const app = express();
        bridge.bind(app, new McpBindOptions('/mcp', McpDeployment.singleProcess(), new McpListChangeNotificationsOff()));
        http = await TestServers.listen(app);
        modern = new McpHttpTestHarness(TestServers.urlOf(http), '/mcp');
        legacy = new LegacyMcpHttpTestHarness(TestServers.urlOf(http), '/mcp');
    });

    afterAll(async () => {
        await bridge.close();
        await TestServers.close(http);
    });

    it('advertises resources in legacy initialization and publishes standard UI metadata', async () => {
        const initialized = await legacy.post(legacy.initialize(LEGACY_VERSION));
        expect(legacy.resultOf(initialized.payload)['capabilities']).toMatchObject({
            resources: {},
        });
        for (const client of [modern, legacy]) {
            const listed = await client.post(client.request('tools/list'), 'mcp-admin');
            expect(client.resultOf(listed.payload)['tools']).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        name: 'account_search',
                        _meta: expect.objectContaining({
                            ui: { resourceUri: publicUri, visibility: ['model', 'app'] },
                        }),
                    }),
                    expect.objectContaining({
                        name: 'admin_search',
                        _meta: expect.objectContaining({
                            ui: { resourceUri: adminUri, visibility: ['app'] },
                        }),
                    }),
                ]),
            );
        }
    });

    it('lists and reads only authorized resources in both wire eras with one verification per POST', async () => {
        for (const client of [modern, legacy]) {
            const before = authority.verificationCount;
            const listed = await client.post(client.request('resources/list'));
            expect(client.resultOf(listed.payload)['resources']).toEqual([
                { uri: publicUri, name: 'Player', mimeType: 'text/html;profile=mcp-app' },
            ]);
            const read = await client.post(client.request('resources/read', { uri: publicUri }));
            expect(client.resultOf(read.payload)['contents']).toEqual([
                expect.objectContaining({
                    text: '<html>user-7</html>',
                    _meta: {
                        'openai/widgetCSP': { redirect_domains: ['https://visit.example.test'] },
                        ui: {
                            csp: {
                                connectDomains: [],
                                resourceDomains: ['https://media.example.test'],
                            },
                            domain: 'https://widgets.example.test',
                        },
                    },
                }),
            ]);
            expect(authority.verificationCount - before).toBe(2);
            const denied = await client.post(client.request('resources/read', { uri: adminUri }));
            const missing = await client.post(
                client.request('resources/read', { uri: 'ui://test/absent' }),
            );
            expect(denied.payload.error?.code).toBe(-32602);
            expect(denied.payload.error?.message).toBe(missing.payload.error?.message);
        }
    });

    it('refuses unauthenticated resources and does not leak provider errors', async () => {
        for (const client of [modern, legacy]) {
            const anonymous = await client.post(
                client.request('resources/read', { uri: publicUri }),
                null,
            );
            expect(anonymous.response.status).toBe(401);
            const failure = await client.post(
                client.request('resources/read', { uri: adminUri }),
                'mcp-admin',
            );
            expect(failure.payload.error?.code).toBe(-32603);
            expect(JSON.stringify(failure.payload)).not.toContain('SECRET');
        }
    });

    it('keeps visibility separate from endpoint authorization and preserves ordinary calls', async () => {
        const denied = await modern.callTool('admin_search', { query: 'hidden' });
        expect(denied.error?.code).toBe(-32602);
        const allowed = await modern.callTool('account_search', { query: 'hello' });
        expect(modern.structuredOf(allowed)).toMatchObject({ userId: 'user-7', result: 'hello' });
        expect(() => toolset.setApps(new McpApps([], []))).toThrow(/once before serving/);
    });

    it('uses the same authorized resources through the in-memory transport', async () => {
        const client = await WpMcpInMemory.connect(toolset);
        const user = new VerifiedCaller('memory-user', []);
        const admin = new VerifiedCaller('memory-admin', ['admin']);
        const userResources = await user.run(() => client.listResources());
        expect(userResources.resources.map((resource: Resource) => resource.uri)).toEqual([
            publicUri,
        ]);
        const adminResources = await admin.run(() => client.listResources());
        expect(adminResources.resources.map((resource: Resource) => resource.uri)).toEqual([
            publicUri,
            adminUri,
        ]);
        await expect(user.run(() => client.readResource({ uri: adminUri }))).rejects.toThrow(
            /Unknown resource/,
        );
        await client.close();
    });

    it('refuses duplicate or dangling UI wiring before any server starts', () => {
        const tool = new McpAppTool('account_search', publicUri, ['app']);
        const resource = new McpAppResource(
            publicUri,
            'Player',
            new HtmlProvider(),
            new McpAppCsp([], []),
        );
        expect(() => new McpApps([tool, tool], [resource])).toThrow(/Duplicate MCP App tool/);
        expect(() => new McpApps([tool], [resource, resource])).toThrow(
            /Duplicate MCP App resource/,
        );
        expect(() => new McpApps([tool], [])).toThrow(/unknown resource/);
        expect(() => new McpApps([], [resource])).toThrow(/no authorizing tool/);
    });
});
