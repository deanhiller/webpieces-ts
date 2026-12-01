import { ServerEventBus } from '@modelcontextprotocol/server';

/**
 * Whether one `WpMcpServer` offers list-change notifications over `subscriptions/listen`.
 *
 * There is deliberately no default: `McpBindOptions` requires one of the two classes below, so every
 * mount states whether it actually publishes catalogue changes (issue #1472). Advertising
 * `tools.listChanged` on a static catalogue invites every client to park a `subscriptions/listen`
 * stream on the server for the whole deployment request lifetime, waiting for a notification that is
 * never sent.
 *
 * Publishing is a method of the ON variant only, so "publish a change on a server that told clients
 * it never changes" does not compile: there is no `toolsChanged()` to call on
 * {@link McpListChangeNotificationsOff}.
 */
export type McpListChangeNotifications = McpListChangeNotificationsOn | McpListChangeNotificationsOff;

/**
 * Notifications ON: `server/discover` and legacy `initialize` advertise `tools.listChanged: true`,
 * `subscriptions/listen` opens a long-lived SSE stream, and {@link toolsChanged} publishes
 * `notifications/tools/list_changed` to it.
 *
 * Choose this only when the application really calls {@link toolsChanged} — and, on a multi-instance
 * deployment, only with `McpDeployment.distributed(bus)` so a change reaches every instance's streams.
 * Keep the instance you passed to `McpBindOptions`; it is the publisher.
 */
export class McpListChangeNotificationsOn {
    readonly enabled = true;
    private readonly buses = new Set<ServerEventBus>();

    constructor(
        /**
         * Reject a new `subscriptions/listen` in-band with `-32603` 'Subscription limit reached' when
         * this many streams are already open on one bound server.
         */
        public readonly maxSubscriptions: number = 1024,
    ) {
        if (!Number.isInteger(maxSubscriptions) || maxSubscriptions <= 0) {
            throw new Error('MCP maxSubscriptions must be a positive integer.');
        }
    }

    /**
     * Level-triggered invalidation: publishes `notifications/tools/list_changed` onto the event bus of
     * every server bound with this instance. Clients always fetch the authoritative list again. A no-op
     * before any `WpMcpServer.bind(...)` has used this instance, and when no stream is open.
     */
    toolsChanged(): void {
        for (const bus of this.buses) bus.publish({ kind: 'tools_list_changed' });
    }

    /** Called by `WpMcpServer.bind(...)`: the deployment bus this instance's changes are published on. */
    publishesOn(bus: ServerEventBus): void {
        this.buses.add(bus);
    }
}

/**
 * Notifications OFF, for a static catalogue: `server/discover` and legacy `initialize` do NOT advertise
 * `tools.listChanged`, and a stale client that still sends `subscriptions/listen` gets a prompt,
 * spec-shaped answer instead of an idle stream — the `notifications/subscriptions/acknowledged` with an
 * EMPTY honored filter, immediately followed by the graceful-completion result
 * (`resultType: "complete"`), then the stream closes. No subscription is held.
 *
 * There is nothing to publish with: this class has no `toolsChanged()`.
 */
export class McpListChangeNotificationsOff {
    readonly enabled = false;
}
