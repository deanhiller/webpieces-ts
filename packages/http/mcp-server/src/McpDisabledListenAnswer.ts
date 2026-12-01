import {
    Implementation,
    McpHandlerRequestOptions,
    McpHttpHandler,
    SERVER_INFO_META_KEY,
    SUBSCRIPTION_ID_META_KEY,
} from '@modelcontextprotocol/server';
import { DtoValue } from '@webpieces/core-util';

const ACKNOWLEDGED = 'notifications/subscriptions/acknowledged';
const FRAME_END = '\n\n';

/**
 * The fetch face `toNodeHandler` serves when list-change notifications are OFF (issue #1472).
 *
 * Every request goes to the SDK handler unchanged, so protocol-revision checks, standard-header checks,
 * filter validation (`-32602`) and the capacity guard all stay the SDK's. Only a modern
 * `subscriptions/listen` that the SDK ANSWERED with its acknowledgment is reshaped: the server
 * advertises no `listChanged`/`subscribe` capability, so the SDK's honored filter is already empty, and
 * instead of leaving that empty stream parked for the deployment's request lifetime this sends the
 * acknowledgment followed at once by the spec's graceful-completion result — the exact frame the SDK
 * itself writes on shutdown — and closes the stream. The SDK stream is cancelled, which unsubscribes it
 * from the bus and frees its capacity slot.
 */
export class McpDisabledListenAnswer {
    private readonly encoder = new TextEncoder();
    private readonly decoder = new TextDecoder();

    constructor(
        private readonly handler: McpHttpHandler,
        private readonly serverInfo: () => Implementation,
    ) {}

    readonly fetch = async (
        request: Request,
        options?: McpHandlerRequestOptions,
    ): Promise<Response> => {
        const response = await this.handler.fetch(request, options);
        const id = this.listenIdOf(options?.parsedBody as DtoValue | undefined);
        const isStream = response.headers.get('content-type')?.includes('text/event-stream');
        if (id === undefined || !isStream || !response.body) return response;
        const reader = response.body.getReader();
        const first = await this.readFirstFrame(reader);
        if (!first.includes(ACKNOWLEDGED)) {
            return new Response(this.prefixed(first, reader), {
                status: response.status,
                headers: response.headers,
            });
        }
        await reader.cancel();
        return new Response(first + this.completionFrame(id), {
            status: response.status,
            headers: response.headers,
        });
    };

    private listenIdOf(body: DtoValue | undefined): string | number | undefined {
        if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
        const fields = body as Record<string, DtoValue>;
        if (fields['method'] !== 'subscriptions/listen') return undefined;
        const id = fields['id'];
        return typeof id === 'string' || typeof id === 'number' ? id : undefined;
    }

    private async readFirstFrame(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
        let text = '';
        while (!text.includes(FRAME_END)) {
            const chunk = await reader.read();
            if (chunk.done) return text;
            text += this.decoder.decode(chunk.value, { stream: true });
        }
        return text;
    }

    /** Anything but the acknowledgment (an error frame, say) is passed through byte for byte. */
    private prefixed(
        first: string,
        reader: ReadableStreamDefaultReader<Uint8Array>,
    ): ReadableStream<Uint8Array> {
        const head = this.encoder.encode(first);
        let sentHead = false;
        return new ReadableStream<Uint8Array>({
            pull: async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
                if (!sentHead) {
                    sentHead = true;
                    controller.enqueue(head);
                    return;
                }
                const chunk = await reader.read();
                if (chunk.done) controller.close();
                else controller.enqueue(chunk.value);
            },
            cancel: async (): Promise<void> => reader.cancel(),
        });
    }

    /** The spec's Graceful Closure response, identical to the frame the SDK writes on shutdown. */
    private completionFrame(id: string | number): string {
        const completion = {
            jsonrpc: '2.0',
            id,
            result: {
                resultType: 'complete',
                _meta: {
                    [SUBSCRIPTION_ID_META_KEY]: id,
                    [SERVER_INFO_META_KEY]: this.serverInfo(),
                },
            },
        };
        return `event: message\ndata: ${JSON.stringify(completion)}${FRAME_END}`;
    }
}
