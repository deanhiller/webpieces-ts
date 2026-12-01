import 'reflect-metadata';
import express from 'express';
import { Server, request as nodeRequest, IncomingMessage } from 'node:http';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { ContainerModule, ContainerModuleLoadOptions } from 'inversify';
import { RequestContext } from '@webpieces/core-context';
import {
    HeaderRegistry,
    Logger,
    LoggerFactory,
    LogLevel,
    LogManager,
    Mcp,
    McpHttpLogInfo,
} from '@webpieces/core-util';
import { JWT_HOOK, WebpiecesRouterFactory } from '@webpieces/http-routing';
import { McpApiBinding } from './McpApiBinding';
import { McpAccessTokenFormat, mcpOAuth, WpMcpServerConfig } from './McpAuth';
import { McpBindOptions } from './McpBindOptions';
import { McpListChangeNotificationsOn } from './McpListChangeNotifications';
import { McpDeployment } from './McpDeployment';
import { McpToolset } from './McpToolset';
import { WpMcpServer } from './WpMcpServer';
import { McpHttpTestHarness, TestServers } from './__tests__/McpHttpTestHarness';
import { LegacyMcpHttpTestHarness } from './__tests__/LegacyMcpHttpTestHarness';
import {
    ENDPOINT_PATH,
    MODERN_VERSION,
    SearchApi,
    SearchController,
    SEARCH_API_CATALOG,
    TestJwtHook,
    TestTokenAuthority,
    USER_ID,
} from './__tests__/WpMcpServerTestFixtures';

class LifecycleLine {
    constructor(
        readonly message: string,
        readonly fields: Map<string, string | object>,
    ) {}
    get mcp(): McpHttpLogInfo {
        return this.fields.get('mcp') as McpHttpLogInfo;
    }
}

/** Output edge: captures what either real structured logging backend would emit. */
class LifecycleLogs implements LoggerFactory {
    readonly lines: LifecycleLine[] = [];
    private readonly waiting = new Map<string, () => void>();
    getLogger(name: string): Logger {
        return new LifecycleLogger(name, this);
    }
    record(name: string, level: LogLevel, message: string): void {
        if (name !== 'McpHttpLifecycle' || level !== 'info') return;
        const line = new LifecycleLine(message, RequestContext.buildStructuredLogFields());
        this.lines.push(line);
        const id = line.fields.get('requestId');
        if (typeof id === 'string' && line.mcp.phase === 'end') {
            this.waiting.get(id)?.();
            this.waiting.delete(id);
        }
    }
    forRequest(id: string): LifecycleLine[] {
        return this.lines.filter((line: LifecycleLine) => line.fields.get('requestId') === id);
    }
    ended(id: string): Promise<void> {
        if (this.forRequest(id).some((line: LifecycleLine) => line.mcp.phase === 'end'))
            return Promise.resolve();
        return new Promise<void>((resolve: () => void) => this.waiting.set(id, resolve));
    }
    phases(id: string): string[] {
        return this.forRequest(id).map((line: LifecycleLine) => line.mcp.phase);
    }
    serialized(id: string): string {
        return JSON.stringify(this.forRequest(id).map((line: LifecycleLine) => [...line.fields]));
    }
}

class LifecycleLogger implements Logger {
    constructor(
        private readonly name: string,
        private readonly sink: LifecycleLogs,
    ) {}
    trace(message: string): void {
        this.sink.record(this.name, 'trace', message);
    }
    debug(message: string): void {
        this.sink.record(this.name, 'debug', message);
    }
    info(message: string): void {
        this.sink.record(this.name, 'info', message);
    }
    warn(message: string): void {
        this.sink.record(this.name, 'warn', message);
    }
    error(message: string): void {
        this.sink.record(this.name, 'error', message);
    }
}

describe('MCP HTTP lifecycle evidence at the bound SDK boundary', () => {
    let bridge: WpMcpServer;
    let server: Server;
    let url: string;
    let client: McpHttpTestHarness;
    let original: LoggerFactory;
    const logs = new LifecycleLogs();
    beforeAll(async () => {
        HeaderRegistry.configure([USER_ID], true);
        original = LogManager.getFactory();
        LogManager.setFactory(logs);
        const bindings = new ContainerModule((options: ContainerModuleLoadOptions) => {
            options.bind(JWT_HOOK).toConstantValue(new TestJwtHook());
        });
        const router = await WebpiecesRouterFactory.create({ appBindings: [bindings] });
        router.addRoutes(SearchApi, SearchController);
        const config = new WpMcpServerConfig()
            .setName('lifecycle-test')
            .setTitle('Lifecycle test')
            .setDescription('MCP lifecycle feature test')
            .setWebsiteUrl('https://example.test')
            .setVersion('1.0.0')
            .setResource(`https://example.test${ENDPOINT_PATH}`)
            .setAuth([
                mcpOAuth(
                    new TestTokenAuthority(),
                    ['https://login.example.test'],
                    ['tools'],
                    McpAccessTokenFormat.everyBearer(),
                ),
            ]);
        bridge = new WpMcpServer(
            config,
            new McpToolset(
                [McpApiBinding.local(SearchApi, router)],
                [SEARCH_API_CATALOG],
                router.authorizationService(),
                [Mcp.DEFAULT],
            ),
        );
        const app = express();
        bridge.bind(app, new McpBindOptions(ENDPOINT_PATH, McpDeployment.singleProcess(), new McpListChangeNotificationsOn()));
        server = await TestServers.listen(app);
        url = TestServers.urlOf(server);
        client = new McpHttpTestHarness(url, ENDPOINT_PATH);
    });
    afterAll(async () => {
        await bridge.close();
        await TestServers.close(server);
        LogManager.setFactory(original);
    });

    it('records one HTTP completion with correlation, not argument/result/credential data', async () => {
        const body = client.request('tools/call', {
            name: 'account_search',
            arguments: { query: 'SECRET-argument-and-result' },
        });
        const response = await client.post(
            body,
            'mcp-user',
            {
                'x-request-id': 'lifecycle-tool',
                'user-agent': 'Claude-User',
                cookie: 'SECRET-cookie',
            },
            `${ENDPOINT_PATH}?token=SECRET-query`,
        );
        expect(response.response.status).toBe(200);
        const lines = logs.forRequest('lifecycle-tool');
        expect(logs.phases('lifecycle-tool')).toEqual(['begin', 'end']);
        expect(lines[0].mcp).toMatchObject({
            rpcMethod: 'tools/call',
            toolName: 'account_search',
            rpcId: body['id'],
            endpoint: ENDPOINT_PATH,
            requestedProtocol: MODERN_VERSION,
            untrustedUserAgentFamily: 'claude-user',
        });
        expect(lines[1].mcp).toMatchObject({
            status: 200,
            outcome: 'response_finished',
            boundaryRejected: false,
            durationMs: expect.any(Number),
        });
        expect(lines[1].mcp.durationMs).toBeGreaterThanOrEqual(0);
        expect(lines[0].fields.get('requestPath')).toBe(ENDPOINT_PATH);
        expect(logs.serialized('lifecycle-tool')).not.toContain('SECRET');
        expect(logs.serialized('lifecycle-tool')).not.toContain('Bearer');
    });

    it('records tools/list and legacy initialize separately without changing either response', async () => {
        const listed = await client.post(client.request('tools/list'), 'mcp-user', {
            'x-request-id': 'lifecycle-list',
        });
        expect(listed.response.status).toBe(200);
        expect(
            logs.forRequest('lifecycle-list').map((line: LifecycleLine) => line.mcp.rpcMethod),
        ).toEqual(['tools/list', 'tools/list']);
        const legacy = new LegacyMcpHttpTestHarness(url, ENDPOINT_PATH);
        const response = await fetch(`${url}${ENDPOINT_PATH}`, {
            method: 'POST',
            headers: {
                authorization: 'Bearer mcp-user',
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
                'x-request-id': 'lifecycle-init',
            },
            body: JSON.stringify(legacy.initialize('2025-11-25')),
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('protocolVersion');
        expect(logs.phases('lifecycle-init')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-init')[0].mcp).toMatchObject({
            rpcMethod: 'initialize',
            requestedProtocol: '2025-11-25',
        });
    });

    it('records begin while a subscription is open and exactly one end on client disconnect', async () => {
        const abort = new AbortController();
        const response = await fetch(`${url}${ENDPOINT_PATH}`, {
            method: 'POST',
            signal: abort.signal,
            headers: {
                authorization: 'Bearer mcp-user',
                accept: 'text/event-stream',
                'content-type': 'application/json',
                'mcp-protocol-version': MODERN_VERSION,
                'mcp-method': 'subscriptions/listen',
                'x-request-id': 'lifecycle-listen',
                'user-agent': 'openai-mcp/1.0.0',
            },
            body: JSON.stringify(
                client.request('subscriptions/listen', {
                    notifications: { toolsListChanged: true },
                }),
            ),
        });
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain(
            'notifications/subscriptions/acknowledged',
        );
        expect(logs.phases('lifecycle-listen')).toEqual(['begin']);
        expect(logs.forRequest('lifecycle-listen')[0].mcp).toMatchObject({
            rpcMethod: 'subscriptions/listen',
            untrustedUserAgentFamily: 'openai-mcp',
        });
        // A second request finishes first on another async chain; its identity must not overwrite
        // the long response's eventual close record, and the OpenAI Codex UA stays distinguishable.
        const other = await client.post(client.request('tools/list'), 'mcp-user', {
            'x-request-id': 'lifecycle-concurrent',
            'user-agent': 'openai-mcp/1.0.0 (Codex)',
        });
        expect(other.response.status).toBe(200);
        expect(logs.phases('lifecycle-concurrent')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-concurrent')[1].mcp.untrustedUserAgentFamily).toBe(
            'openai-mcp-codex',
        );
        abort.abort();
        await logs.ended('lifecycle-listen');
        expect(logs.phases('lifecycle-listen')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-listen')[1].mcp.outcome).toBe('connection_closed');
    });

    it('preserves progress streaming and records HTTP completion after its terminal result', async () => {
        const body = client.request('tools/call', {
            name: 'account_search',
            arguments: { query: 'progress' },
        });
        const params = body['params'] as Record<string, Record<string, unknown>>;
        params['_meta']['progressToken'] = 'SECRET-progress-token';
        const response = await fetch(`${url}${ENDPOINT_PATH}`, {
            method: 'POST',
            headers: {
                authorization: 'Bearer mcp-user',
                accept: 'text/event-stream',
                'content-type': 'application/json',
                'mcp-protocol-version': MODERN_VERSION,
                'mcp-method': 'tools/call',
                'mcp-name': 'account_search',
                'mcp-param-query': 'progress',
                'x-request-id': 'lifecycle-progress',
            },
            body: JSON.stringify(body),
        });
        const text = await response.text();
        expect(text).toContain('notifications/progress');
        expect(text).toContain('"result":"progress"');
        expect(logs.phases('lifecycle-progress')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-progress')[1].mcp.outcome).toBe('response_finished');
        expect(logs.serialized('lifecycle-progress')).not.toContain('SECRET');
    });

    it('records auth/body rejections and 405 without duplicating error details', async () => {
        const unauthorized = await client.post(client.request('tools/list'), 'invalid', {
            'x-request-id': 'lifecycle-auth',
        });
        expect(unauthorized.response.status).toBe(401);
        const malformed = await client.post('{"SECRET-body":', 'mcp-user', {
            'x-request-id': 'lifecycle-body',
        });
        expect(malformed.response.status).toBe(400);
        for (const id of ['lifecycle-auth', 'lifecycle-body']) {
            expect(logs.phases(id)).toEqual(['begin', 'end']);
            expect(logs.forRequest(id)[1].mcp.boundaryRejected).toBe(true);
            expect(logs.serialized(id)).not.toContain('SECRET');
        }
        const response = await fetch(`${url}${ENDPOINT_PATH}`, {
            headers: { 'x-request-id': 'lifecycle-method' },
        });
        expect(response.status).toBe(405);
        await response.text();
        expect(logs.phases('lifecycle-method')).toEqual(['begin', 'end']);
    });

    it('bounds unrecognized caller-controlled fields without copying raw values', async () => {
        const response = await client.post(
            {
                jsonrpc: '2.0',
                id: 'SECRET-id.with.query?',
                method: 'SECRET-method',
                params: { name: 'SECRET-tool', protocolVersion: 'SECRET-version' },
            },
            'mcp-user',
            {
                'x-request-id': 'lifecycle-unsafe',
                'user-agent': 'SECRET-agent',
                'mcp-protocol-version': 'SECRET-version',
            },
        );
        expect(response.response.status).toBeGreaterThanOrEqual(400);
        expect(logs.forRequest('lifecycle-unsafe')[0].mcp).toMatchObject({
            rpcMethod: 'unclassified',
            untrustedUserAgentFamily: 'other',
        });
        expect(logs.serialized('lifecycle-unsafe')).not.toContain('SECRET');
    });

    it('records one bounded batch observation instead of serializing its elements', async () => {
        const response = await fetch(`${url}${ENDPOINT_PATH}`, {
            method: 'POST',
            headers: {
                authorization: 'Bearer mcp-user',
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
                'x-request-id': 'lifecycle-batch',
            },
            body: JSON.stringify([{ jsonrpc: '2.0', id: 10, method: 'SECRET-batch-method' }]),
        });
        await response.text();
        expect(logs.phases('lifecycle-batch')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-batch')[0].mcp.rpcMethod).toBe('batch');
        expect(logs.serialized('lifecycle-batch')).not.toContain('SECRET');
    });

    it('records an already-aborted upload when body parsing reports failure after disconnect', async () => {
        await new Promise<void>((resolve: () => void) => {
            const upload = nodeRequest(`${url}${ENDPOINT_PATH}`, {
                method: 'POST',
                headers: {
                    authorization: 'Bearer mcp-user',
                    'content-type': 'application/json',
                    'content-length': '10000',
                    'x-request-id': 'lifecycle-upload',
                },
            });
            server.once('request', (incoming: IncomingMessage): void => {
                incoming.once('data', (): void => upload.destroy());
            });
            upload.once('error', (): void => resolve());
            upload.once('close', (): void => resolve());
            upload.write('{"SECRET-aborted":');
        });
        await logs.ended('lifecycle-upload');
        expect(logs.phases('lifecycle-upload')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-upload')[1].mcp.outcome).toBe('request_aborted');
        expect(logs.serialized('lifecycle-upload')).not.toContain('SECRET');
    });

    it('records shutdown only when the SDK actually finishes the listener', async () => {
        const response = await fetch(`${url}${ENDPOINT_PATH}`, {
            method: 'POST',
            headers: {
                authorization: 'Bearer mcp-user',
                accept: 'text/event-stream',
                'content-type': 'application/json',
                'mcp-protocol-version': MODERN_VERSION,
                'mcp-method': 'subscriptions/listen',
                'x-request-id': 'lifecycle-shutdown',
            },
            body: JSON.stringify(
                client.request('subscriptions/listen', {
                    notifications: { toolsListChanged: true },
                }),
            ),
        });
        const reader = response.body!.getReader();
        await reader.read();
        await bridge.close();
        await logs.ended('lifecycle-shutdown');
        expect(logs.phases('lifecycle-shutdown')).toEqual(['begin', 'end']);
        expect(logs.forRequest('lifecycle-shutdown')[1].mcp.outcome).toBe('server_shutdown');
        await reader.cancel();
    });
});
