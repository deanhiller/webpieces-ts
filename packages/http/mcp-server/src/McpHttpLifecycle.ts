import { Request, Response } from 'express';
import { PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { RequestContext } from '@webpieces/core-context';
import {
    DtoValue,
    LogManager,
    McpHttpLogInfo,
    TimerDeadlineScheduler,
    WebpiecesCoreHeaders,
} from '@webpieces/core-util';
import { McpToolRegistry } from './McpToolRegistry';

const log = LogManager.getLogger('McpHttpLifecycle');

/** Owns observability, not the response: never reads/wraps the SDK stream or changes its lifetime. */
export class McpHttpLifecycle {
    private readonly clock = new TimerDeadlineScheduler();
    private readonly startedAt = this.clock.now();
    private readonly context = RequestContext.copyContext().withoutTrusted();
    private readonly method: string;
    private readonly id: string | number | undefined;
    private readonly tool: string | undefined;
    private readonly protocol: string | undefined;
    private readonly agent: string;
    private ended = false;
    private shutdown = false;
    private rejected = false;

    constructor(
        private readonly req: Request,
        private readonly res: Response,
        private readonly endpoint: string,
        registry: McpToolRegistry,
        private readonly completed: () => void,
    ) {
        const body = this.object(req.body);
        const params = this.object(body?.['params']);
        this.method = this.methodOf(body?.['method'], Array.isArray(req.body));
        this.id = this.idOf(body?.['id']);
        const toolName = params?.['name'];
        this.tool =
            this.method === 'tools/call' && typeof toolName === 'string'
                ? registry.find(toolName)?.name
                : undefined;
        const meta = this.object(params?.['_meta']);
        this.protocol = this.versionOf(
            req.header('mcp-protocol-version') ??
                params?.['protocolVersion'] ??
                meta?.[PROTOCOL_VERSION_META_KEY],
        );
        this.agent = this.agentOf(req.header('user-agent'));
    }

    /** Register after the owner holds this exchange, including an already-aborted body-parser error. */
    start(): void {
        this.req.once('aborted', this.onAbort);
        this.res.once('finish', this.onFinish);
        this.res.once('close', this.onClose);
        this.emit('begin');
        if (this.req.aborted) this.end('request_aborted');
        else if (this.res.destroyed) this.end('connection_closed');
        else if (this.res.writableFinished) this.end('response_finished');
    }

    /** Only marks intent; terminal evidence still waits for the actual finish/close event. */
    markShutdown(): void {
        this.shutdown = true;
    }

    markBoundaryRejected(): void {
        this.rejected = !this.res.headersSent;
    }

    private readonly onAbort = (): void => this.end('request_aborted');
    private readonly onFinish = (): void => this.end('response_finished');
    private readonly onClose = (): void => this.end('connection_closed');

    private end(outcome: NonNullable<McpHttpLogInfo['outcome']>): void {
        if (this.ended) return;
        this.ended = true;
        this.req.off('aborted', this.onAbort);
        this.res.off('finish', this.onFinish);
        this.res.off('close', this.onClose);
        this.completed();
        this.emit('end', this.shutdown ? 'server_shutdown' : outcome);
    }

    private emit(phase: 'begin' | 'end', outcome?: McpHttpLogInfo['outcome']): void {
        RequestContext.runWithContext(this.context, () => {
            RequestContext.putUntrusted(
                WebpiecesCoreHeaders.MCP_HTTP_INFO,
                new McpHttpLogInfo(
                    phase,
                    this.endpoint,
                    this.req.method,
                    this.method,
                    this.id,
                    this.tool,
                    this.protocol,
                    this.agent,
                    phase === 'end' && this.res.headersSent ? this.res.statusCode : undefined,
                    phase === 'end' ? Math.max(0, this.clock.now() - this.startedAt) : undefined,
                    outcome,
                    phase === 'end' ? this.rejected : undefined,
                ),
            );
            log.info(`MCP HTTP ${phase}`);
        });
    }

    private methodOf(value: DtoValue | undefined, batch: boolean): string {
        if (batch) return 'batch';
        // Only protocol identifiers, never arbitrary caller text in an unknown method slot.
        const known = [
            'initialize',
            'notifications/initialized',
            'ping',
            'tools/list',
            'tools/call',
            'server/discover',
            'subscriptions/listen',
            'notifications/cancelled',
            'resources/list',
            'resources/templates/list',
            'resources/read',
            'resources/subscribe',
            'resources/unsubscribe',
            'prompts/list',
            'prompts/get',
            'completion/complete',
            'logging/setLevel',
            'tasks/get',
            'tasks/result',
            'tasks/list',
            'tasks/cancel',
        ];
        return typeof value === 'string' && known.includes(value) ? value : 'unclassified';
    }

    private idOf(value: DtoValue | undefined): string | number | undefined {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : undefined;
    }

    private versionOf(value: DtoValue | undefined): string | undefined {
        return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
    }

    private agentOf(value: string | undefined): string {
        if (value === undefined) return 'missing';
        if (value === 'Claude-User') return 'claude-user';
        if (/^openai-mcp\/[^ ]+ \(Codex\)$/i.test(value)) return 'openai-mcp-codex';
        if (/^openai-mcp\//i.test(value)) return 'openai-mcp';
        if (/^codex-mcp-client\//i.test(value)) return 'codex-mcp-client';
        if (value === 'node') return 'node';
        if (/^Mozilla\//.test(value)) return 'browser';
        return 'other';
    }

    private object(value: DtoValue | undefined): Record<string, DtoValue> | undefined {
        return value !== null && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, DtoValue>)
            : undefined;
    }
}
