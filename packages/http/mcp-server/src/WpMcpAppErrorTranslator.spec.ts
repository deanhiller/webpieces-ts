import { Mcp } from '@webpieces/core-util';
import { AuthorizationService } from '@webpieces/http-routing';
import { WpAuthorization, AuthorizationType, WpAuth, jwt as jwtAuth } from '@webpieces/core-util';
import 'reflect-metadata';
import { Server } from 'node:http';
import express, { Express } from 'express';
import { CallToolResult } from '@modelcontextprotocol/server';
import { ContainerModule, ContainerModuleLoadOptions, injectable } from 'inversify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
    ApiJsonSchema,
    ApiPath,
    ApiType,
    Endpoint,
    HeaderRegistry,
    LoggerFactory,
    LogManager,
    McpToolCatalogFile,
    McpToolDefinition,
    ObjectSchemaBuilder,
    WpMcpTool,
    WpMcpToolHints,
    MCP,
    POST,
    RPC,
    SVC_TO_SVC,
    WRITE_IDEMPOTENT,
} from '@webpieces/core-util';
import { JWT_HOOK, WebpiecesRouterFactory } from '@webpieces/http-routing';
import { McpApiBinding } from './McpApiBinding';
import {
    VerifiedMcpCredential,
    WpMcpServerConfig,
    McpAccessTokenFormat,
    mcpOAuth,
} from './McpAuth';
import { McpBindOptions } from './McpBindOptions';
import { McpListChangeNotificationsOff } from './McpListChangeNotifications';
import { McpToolset } from './McpToolset';
import { McpDeployment } from './McpDeployment';
import { McpToolCatalog } from './McpToolCatalog';
import { WpMcpServer } from './WpMcpServer';
import { McpDefaultToolCallRenderer, McpErrorTranslator } from './McpToolCallRendering';
import { McpRegistry } from './McpRegistry';
import { McpHttpTestHarness, RpcResponse, TestServers } from './__tests__/McpHttpTestHarness';
import {
    ENDPOINT_PATH,
    RecordedLogLine,
    RecordingLoggerFactory,
    SearchApi,
    IN_MEMORY,
    SEARCH_API_CATALOG,
    SearchController,
    TestJwtHook,
    TestTokenAuthority,
    USER_ID,
} from './__tests__/WpMcpServerTestFixtures';

/** An application error class with an application meaning webpieces knows nothing about. */
class PassageLockedError extends Error {
    constructor(public readonly passageId: string) {
        super(`passage ${passageId} is locked`);
    }
}

class LockRequest {
    /** Passage identifier */
    passageId!: string;
}

class LockResponse {
    /** Whether the passage is open */
    open!: boolean;
}

@ApiPath('/lock-spec')
@ApiType(SVC_TO_SVC, MCP)
abstract class LockApi {
    /**
     * Open a passage for editing.
     *
     * @summary Open a passage
     */

    @WpAuth([jwtAuth()])
    @WpAuthorization({ authType: AuthorizationType.ALL_USERS })
    @Endpoint(POST, '/open', WRITE_IDEMPOTENT, RPC)
    @WpMcpTool('passage_open')
    open(_request: LockRequest): Promise<LockResponse> {
        throw new Error('contract only');
    }
}

/** The generated catalog entry for `passage_open`, plus the shared search tools. */
function described(type: 'string' | 'boolean', description: string): ApiJsonSchema {
    const schema = new ApiJsonSchema(type);
    schema.description = description;
    return schema;
}

const LOCK_CATALOG = new McpToolCatalog(
    new McpToolCatalogFile('LockApi', [
        new McpToolDefinition(
            'passage_open',
            'Open a passage',
            'open',
            'Open a passage for editing.',
            new WpMcpToolHints(false, true, true, false),
            new ObjectSchemaBuilder()
                .required('passageId', described('string', 'Passage identifier'))
                .build(),
            new ObjectSchemaBuilder()
                .required('open', described('boolean', 'Whether the passage is open'))
                .build(),
            [Mcp.DEFAULT],
        ),
    ]),
    IN_MEMORY,
);

@injectable()
class LockController extends LockApi {
    override async open(request: LockRequest): Promise<LockResponse> {
        if (request.passageId === 'locked') throw new PassageLockedError('locked');
        if (request.passageId === 'meta-owned') throw new PassageLockedError('meta-owned');
        if (request.passageId === 'translator-bug') throw new PassageLockedError('translator-bug');
        if (request.passageId === 'unclaimed') throw new Error('SECRET-operator-only-detail');
        return { open: true };
    }
}

/**
 * What an application registers: it claims its own taxonomy and DELEGATES everything else to the
 * webpieces default, which is a public class it already has. There is no "not mine" return value.
 */
class LockErrorTranslator implements McpErrorTranslator {
    calls = 0;
    private readonly fallback = new McpDefaultToolCallRenderer();

    toWire(error: Error): CallToolResult {
        this.calls += 1;
        if (!(error instanceof PassageLockedError)) return this.fallback.toWire(error);
        if (error.passageId === 'translator-bug') throw new Error('SECRET-translator-bug');
        const structured = { passageId: error.passageId, action: 'ask_the_user_to_unlock' };
        const result: CallToolResult = {
            content: [{ type: 'text', text: `Passage ${error.passageId} is locked.` }],
            structuredContent: structured,
            isError: true,
        };
        if (error.passageId === 'meta-owned') result._meta = { 'lang/ownMeta': 'mine' };
        return result;
    }
}

describe('application-owned tools/call error translation', () => {
    let bridge: WpMcpServer;
    let httpServer: Server;
    let harness: McpHttpTestHarness;
    let translators: LockErrorTranslator;
    let authority: TestTokenAuthority;
    let logs: RecordingLoggerFactory;
    let originalLoggerFactory: LoggerFactory;

    beforeAll(async () => {
        HeaderRegistry.configure([USER_ID], true);
        originalLoggerFactory = LogManager.getFactory();
        logs = new RecordingLoggerFactory();
        LogManager.setFactory(logs);
        const jwtHook = new TestJwtHook();
        const module = new ContainerModule((options: ContainerModuleLoadOptions) => {
            options.bind(JWT_HOOK).toConstantValue(jwtHook);
        });
        const router = await WebpiecesRouterFactory.create({ appBindings: [module] });
        router.addRoutes(LockApi, LockController);
        router.addRoutes(SearchApi, SearchController);
        authority = new TestTokenAuthority();
        translators = new LockErrorTranslator();
        bridge = new WpMcpServer(
            new WpMcpServerConfig()
                .setName('translator-server')
                .setTitle('Webpieces Test Server')
                .setDescription('Exercises the webpieces MCP bridge in the mcp-server test suite.')
                .setWebsiteUrl('https://docs.example.test/mcp')
                .setVersion('1.0.0')
                .setResource('https://api.example.test/app-owned/mcp')
                .setAuth([
                    mcpOAuth(
                        authority,
                        ['https://login.example.test'],
                        ['tools'],
                        McpAccessTokenFormat.everyBearer(),
                    ),
                ]),
            new McpToolset(
                [McpApiBinding.local(LockApi, router), McpApiBinding.local(SearchApi, router)],
                [LOCK_CATALOG, SEARCH_API_CATALOG],
                router.authorizationService(),
                [Mcp.DEFAULT],
            ),
        );
        // The translator is a PROCESS-GLOBAL now (issue #968 R4), mirroring ApiRegistry and
        // IpcRegistry, not a member of WpMcpServerConfig.
        McpRegistry.setErrorTranslator(translators);
        const app: Express = express();
        bridge.bind(app, new McpBindOptions(ENDPOINT_PATH, McpDeployment.singleProcess(), new McpListChangeNotificationsOff()));
        httpServer = await TestServers.listen(app);
        harness = new McpHttpTestHarness(TestServers.urlOf(httpServer), ENDPOINT_PATH);
    });

    afterAll(async () => {
        McpRegistry.resetForTests();
        LogManager.setFactory(originalLoggerFactory);
        await bridge.close();
        await TestServers.close(httpServer);
    });

    beforeEach(() => {
        translators.calls = 0;
        logs.lines.length = 0;
    });

    async function open(passageId: string): Promise<RpcResponse> {
        return harness.callTool('passage_open', { passageId });
    }

    /**
     * ALL loggers, unfiltered. Filtering by logger name was how the old two-lines-per-failure
     * defect stayed invisible (#961 item 5); counting everything is the assertion that keeps it
     * from coming back.
     */
    function allLines(text: string): RecordedLogLine[] {
        return logs.containing(text);
    }

    it('a claimed error owns the ENTIRE tool result, structuredContent included', async () => {
        const result = harness.resultOf(await open('locked'));
        expect(result['isError']).toBe(true);
        expect(result['structuredContent']).toEqual({
            passageId: 'locked',
            action: 'ask_the_user_to_unlock',
        });
        expect(result['content']).toEqual([{ type: 'text', text: 'Passage locked is locked.' }]);
    });

    it('webpieces default-fills the requestId _meta when the app left _meta off', async () => {
        const result = harness.resultOf(await open('locked'));
        const meta = result['_meta'] as Record<string, unknown>;
        expect(typeof meta['webpieces/requestId']).toBe('string');
        expect(String(meta['webpieces/requestId']).length).toBeGreaterThan(0);
    });

    it('an app that set _meta keeps its own, and webpieces adds no requestId', async () => {
        const result = harness.resultOf(await open('meta-owned'));
        const meta = result['_meta'] as Record<string, unknown>;
        expect(meta['lang/ownMeta']).toBe('mine');
        expect(meta['webpieces/requestId']).toBeUndefined();
    });

    it('declining leaves the webpieces default rendering byte-for-byte unchanged', async () => {
        const payload = await open('unclaimed');
        expect(translators.calls).toBe(1);
        const visible = harness.modelErrorOf(payload);
        expect(visible['kind']).toBe('implementation');
        expect(JSON.stringify(payload)).not.toContain('SECRET-operator-only-detail');
        expect(String(visible['message'])).toContain('passage_open');
    });

    it('logs the operator detail once per owner even when the app renders the reply', async () => {
        await open('locked');
        const failures = logs.fromLogger('LogApiCall', 'passage locked is locked');
        expect(failures).toHaveLength(1);
        expect(failures[0]?.level).toBe('error');
        // #1055: plus ONE line from the MCP boundary carrying the stack and the requestId, because
        // the LogApiCall line has the message only. Nothing else writes it.
        const boundary = logs.fromLogger('McpToolset', 'passage locked is locked');
        expect(boundary).toHaveLength(1);
        expect(boundary[0]?.level).toBe('error');
        expect(boundary[0]?.message).toMatch(/requestId=\S+/);
        expect(allLines('passage locked is locked')).toHaveLength(2);
    });

    it('a translator that throws is reported and the ORIGINAL error still renders', async () => {
        const payload = await open('translator-bug');
        const visible = harness.modelErrorOf(payload);
        expect(visible['kind']).toBe('implementation');
        expect(JSON.stringify(payload)).not.toContain('SECRET-translator-bug');
        // The app's OWN bug is a second, different failure, so it gets its own single line.
        expect(allLines('Application McpErrorTranslator.toWire threw')).toHaveLength(1);
        // ...and the original failure is still reported exactly once by the filter above, plus the
        // MCP boundary's one stack-and-requestId line (#1055).
        expect(logs.fromLogger('LogApiCall', 'passage translator-bug is locked')).toHaveLength(1);
        expect(logs.fromLogger('McpToolset', 'passage translator-bug is locked')).toHaveLength(1);
        expect(allLines('passage translator-bug is locked')).toHaveLength(2);
    });

    it('the app translator is handed the RAW error, and reads requestId from the result _meta', async () => {
        const result = harness.resultOf(await open('locked'));
        expect(translators.calls).toBe(1);
        const meta = result['_meta'] as Record<string, unknown>;
        expect(String(meta['webpieces/requestId']).length).toBeGreaterThan(0);
    });

    it('tools/list stays framework-owned: the app translator is never consulted', async () => {
        const reply = await harness.post(harness.request('tools/list'), 'list-bug');
        expect(reply.payload.error?.code).toBe(-32_603);
        expect(reply.payload.error?.message).toBe('Internal Error');
        expect(translators.calls).toBe(0);
    });

    it('the pre-SDK HTTP boundary still answers 401 + WWW-Authenticate for OAuth discovery', async () => {
        const reply = await harness.post(harness.request('tools/list'), 'invalid');
        expect(reply.response.status).toBe(401);
        expect(reply.response.headers.get('www-authenticate')).toBe(
            'Bearer resource_metadata=' +
                '"https://api.example.test/.well-known/oauth-protected-resource/app-owned/mcp"',
        );
        expect(translators.calls).toBe(0);
    });

    it('an unknown tool is still a JSON-RPC protocol error, not an app-owned result', async () => {
        const payload = await harness.callTool('no_such_tool', {});
        expect(payload.error?.code).toBe(-32_602);
        expect(translators.calls).toBe(0);
    });
});

describe('no application translator registered', () => {
    let bridge: WpMcpServer;
    let httpServer: Server;
    let harness: McpHttpTestHarness;

    beforeAll(async () => {
        HeaderRegistry.configure([USER_ID], true);
        const jwtHook = new TestJwtHook();
        const module = new ContainerModule((options: ContainerModuleLoadOptions) => {
            options.bind(JWT_HOOK).toConstantValue(jwtHook);
        });
        const router = await WebpiecesRouterFactory.create({ appBindings: [module] });
        router.addRoutes(LockApi, LockController);
        bridge = new WpMcpServer(
            new WpMcpServerConfig()
                .setName('plain-server')
                .setTitle('Webpieces Test Server')
                .setDescription('Exercises the webpieces MCP bridge in the mcp-server test suite.')
                .setWebsiteUrl('https://docs.example.test/mcp')
                .setVersion('1.0.0')
                .setResource('https://api.example.test/app-owned/mcp')
                .setAuth([
                    mcpOAuth(
                        new TestTokenAuthority(),
                        ['https://login.example.test'],
                        ['tools'],
                        McpAccessTokenFormat.everyBearer(),
                    ),
                ]),
            new McpToolset(
                [McpApiBinding.local(LockApi, router)],
                [LOCK_CATALOG],
                router.authorizationService(),
                [Mcp.DEFAULT],
            ),
        );
        const app: Express = express();
        bridge.bind(app, new McpBindOptions(ENDPOINT_PATH, McpDeployment.singleProcess(), new McpListChangeNotificationsOff()));
        httpServer = await TestServers.listen(app);
        harness = new McpHttpTestHarness(TestServers.urlOf(httpServer), ENDPOINT_PATH);
    });

    afterAll(async () => {
        await bridge.close();
        await TestServers.close(httpServer);
    });

    it('renders the webpieces default with its requestId _meta', async () => {
        const payload = await harness.callTool('passage_open', { passageId: 'locked' });
        const result = harness.resultOf(payload);
        expect(result['isError']).toBe(true);
        expect(result['structuredContent']).toBeUndefined();
        const visible = harness.modelErrorOf(payload);
        expect(visible['kind']).toBe('implementation');
        const meta = result['_meta'] as Record<string, unknown>;
        expect(typeof meta['webpieces/requestId']).toBe('string');
    });
});
