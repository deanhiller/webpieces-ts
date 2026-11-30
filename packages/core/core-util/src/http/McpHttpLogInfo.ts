/**
 * Sanitized observations of ONE MCP HTTP exchange, emitted as `jsonPayload.mcp`.
 * HTTP lifetime is not tool execution time. No body, credentials, arguments or results belong here.
 * This data declaration is browser-safe; the Node MCP boundary owns its construction and lifecycle.
 */
export class McpHttpLogInfo {
    constructor(
        readonly phase: 'begin' | 'end',
        readonly endpoint: string,
        readonly httpMethod: string,
        readonly rpcMethod: string,
        readonly rpcId: string | number | undefined,
        readonly toolName: string | undefined,
        readonly requestedProtocol: string | undefined,
        /** A coarse observation of an untrusted header, never a verified provider identity. */
        readonly untrustedUserAgentFamily: string,
        readonly status?: number,
        readonly durationMs?: number,
        readonly outcome?:
            | 'response_finished'
            | 'request_aborted'
            | 'connection_closed'
            | 'server_shutdown',
        readonly boundaryRejected?: boolean,
    ) {}
}
