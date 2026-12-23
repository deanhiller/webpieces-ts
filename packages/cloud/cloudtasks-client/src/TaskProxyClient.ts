import { inject } from 'inversify';
import {
    isApiPath,
    getApiPath,
    getEndpoints,
    getAuthMeta,
    getQueueName,
    getMaskSpec,
    assertPubSubConventions,
    assertEveryEndpointHasAuthMode,
    assertNotInternalApi,
    AuthMode,
    DestinationTrust,
    MaskSpec,
    LogManager,
    LogApiCallImpl,
    ApiMethodInfo,
    ClientRegistry,
    CallDeadline,
    CallContext,
    RetryStrategy,
    TransportDefault,
    TimerDeadlineScheduler,
    WRITE_IDEMPOTENT,
    toError,
} from '@webpieces/core-util';
import {
    RequestContextApiCallContext,
    RequestContextHeaders,
    provideFrameworkTransient,
} from '@webpieces/core-context';
import { TaskInvoker, TaskRequest, ScheduleInfo, EnqueuePlan, JobReference } from './TaskTypes';
import { TaskAlreadyExistsError } from './TaskAlreadyExistsError';
import { GcpTaskRegistry } from './GcpTaskRegistry';
import { currentScheduleFrame } from './ScheduleContext';
import { ApiPrototype, TaskClientConfig } from './TaskClientConfig';

const log = LogManager.getLogger('TaskProxyClient');

/** Per-endpoint routing plan resolved once from the contract's decorators. */
class EndpointPlan {
    path: string;
    queueName: string;
    authMode: AuthMode;
    /** @MaskLog spec for this endpoint's request DTO, read once here so the enqueue log path masks
     *  a secret on the task payload without a per-enqueue reflection hit. Undefined = log verbatim. */
    mask?: MaskSpec;

    constructor(path: string, queueName: string, authMode: AuthMode, mask?: MaskSpec) {
        this.path = path;
        this.queueName = queueName;
        this.authMode = authMode;
        this.mask = mask;
    }
}

/**
 * TaskProxyClient - the enqueue engine behind one @PubSub API contract's client proxy.
 *
 * The fire-and-forget twin of http-client-core's ProxyClient, and TWO-PHASE for the same reason:
 * its COLLABORATORS (invoker, headers) come from the container, while the PER-CLIENT state (which
 * contract, which target) arrives on {@link init}. That is what lets {@link ClientCloudTasksFactory}
 * hold a `Provider<TaskProxyClient>` and hand out a fresh, independently-configured client per
 * contract.
 *
 * Calling an endpoint ENQUEUES a task (it does not call remotely); the task is later delivered to
 * the same endpoint's controller through the full server filter chain.
 *
 * It owns:
 * - @ApiPath / @PubSub convention validation + the endpoint plans from the contract's decorators
 * - Resolving the callee's base URL from svcName through `ClientRegistry.resolve` — the SAME chain the
 *   RPC client runs: a registered mapping, else the installed deriver, else throw
 * - Context propagation onto the task headers (a credential is never a context key, so none can ride along)
 * - Handing a fully-built TaskRequest to the bound {@link TaskInvoker}
 */
@provideFrameworkTransient()
export class TaskProxyClient {
    /**
     * The enqueue transport's default for `ClientRegistry.execute` (Path A): 30 s if a caller only
     * registers a strategy-free timeout ladder, otherwise webpieces' shared `RetryStrategy` — 5 s per
     * attempt, 3 retries, backoff 500 ms x2 capped at 4 s. RPC passes `new TransportDefault(30_000)`
     * (no retry); this is the ONLY place the two transports differ.
     *
     * The retry suits an enqueue driven by an RPC caller: it gets the task onto the queue, and from
     * then on the queue owns retries. Inside a `@PubSub` handler (a Cloud Tasks or cron delivery) it
     * chains under the delivery's own retry — so for that path register a strategy-free timeout
     * instead (see the warning on `RetryStrategy`). A contract enqueued from BOTH an RPC handler and
     * a `@PubSub` handler cannot get both from a per-API registration: if that is really needed, the
     * RPC path does `RequestContext.putTrusted(KEY, true)` and the registered `CallStrategy` reads
     * `RequestContext.getTrusted(KEY)` to pick `RetryStrategy.run` or one timed attempt — the
     * "per call path" example on `RetryStrategy`.
     */
    static readonly ENQUEUE_TRANSPORT_DEFAULT = new TransportDefault(
        30_000,
        new RetryStrategy(5_000, 3, 500, 2, 4_000).run,
    );

    /**
     * A server-side enqueue keeps standard JS timers: Node never pauses them the way a backgrounded
     * React Native host does, so the injectable clock (#1445) is fixed here rather than configured.
     */
    private readonly deadlines = new TimerDeadlineScheduler();

    /** Path B's safety cap when no timeout is registered: caller-owned gax timing still ends. */
    static readonly ENQUEUE_SAFETY_CAP_MS = 30_000;

    // Assigned by init(), which the factory calls immediately after construction.
    private plans!: Map<string, EndpointPlan>;
    private apiName!: string;
    private apiClass!: ApiPrototype<object>;
    private config!: TaskClientConfig;

    /**
     * The api-call log seam, built around this node-only package's OWN RequestContext-backed
     * ApiCallContext. Constructed here rather than installed at startup, so a plain NestJS/Express
     * host needs no webpieces STARTUP INSTALL to enqueue — it only has to run the call inside a
     * `RequestContext.run(...)` scope, which such a host already opens per request. That is the defect
     * that made every enqueue throw `ApiCallContext is not installed`.
     */
    private readonly logApiCall = new LogApiCallImpl(new RequestContextApiCallContext());

    constructor(
        @inject(TaskInvoker) private readonly invoker: TaskInvoker,
        @inject(RequestContextHeaders) private readonly headers: RequestContextHeaders,
    ) {}

    /** Bind this client to one @PubSub contract + target. */
    init(apiClass: ApiPrototype<object>, config: TaskClientConfig): void {
        assertNotInternalApi(apiClass, 'Cloud Tasks client');
        if (!isApiPath(apiClass)) {
            throw new Error(
                `Class ${apiClass.name || 'Unknown'} must be decorated with @ApiPath()`,
            );
        }
        assertPubSubConventions(apiClass);
        assertEveryEndpointHasAuthMode(apiClass);

        this.config = config;
        this.apiClass = apiClass;
        this.apiName = apiClass.name || 'UnknownApi';
        this.plans = this.buildPlans(apiClass);
    }

    /** Check whether the contract declares a @PubSub endpoint with this method name. */
    hasEndpoint(methodName: string): boolean {
        return this.plans.has(methodName);
    }

    /**
     * Enqueue one task for the named endpoint. Must run inside a CloudTaskScheduler lambda
     * (which supplies the ScheduleInfo) within an active RequestContext, e.g.:
     *   scheduler.addToQueue(() => taskClient.foo(req), new ScheduleOptions(TaskName.dedup(id)));
     *
     * Before any attempt it resolves, ONCE: the task name (so every attempt carries the same one),
     * and the effective customizer and gax options (call site, else `GcpTaskRegistry` method -> API
     * -> ALL). Then exactly ONE retry layer runs:
     *
     * - **Path A, no gax — webpieces owns timing.** `ClientRegistry.execute` with
     *   {@link TaskProxyClient.ENQUEUE_TRANSPORT_DEFAULT}: a registered strategy (method -> API -> ALL), else a
     *   registered timeout, else `RetryStrategy(5_000, 3, 500, 2, 4_000)`. Each attempt sends
     *   `createTask(request, { timeout: attemptMs })`.
     * - **Path B, gax set — you own timing.** No strategy lookup and ONE attempt, sending
     *   `createTask(request, yourGax)` under a safety cap from the timeout ladder (method -> API ->
     *   ALL -> 30 s) so a hung channel cannot block forever.
     *
     * Either way the endpoint reports `WRITE_IDEMPOTENT`: one name for every attempt makes a repeat
     * safe (delivery is at-least-once anyway, and `TaskName.serverAssigned()` accepts duplicates).
     * A `TaskAlreadyExistsError` is caught HERE, above the retry layer: `WARN [ENQUEUE-DEDUP]`, then
     * success with `JobReference.alreadyExisted = true`.
     */
    // webpieces-disable no-any-unknown -- the request DTO's type is erased at the proxy boundary
    async enqueue(methodName: string, requestDto: unknown): Promise<void> {
        const plan = this.plans.get(methodName);
        if (!plan) {
            throw new Error(`No @PubSub endpoint '${methodName}' on ${this.apiName}`);
        }

        const frame = currentScheduleFrame();
        if (!frame) {
            throw new Error(
                'Cloud task enqueue must run inside a CloudTaskScheduler lambda, e.g. ' +
                    'scheduler.addToQueue(() => taskClient.method(req), new ScheduleOptions(TaskName.dedup(id))).',
            );
        }
        const enqueuePlan = new EnqueuePlan(
            frame.info.taskName.resolve(),
            frame.info.customizeTask ?? GcpTaskRegistry.customizerFor(this.apiClass, methodName),
            frame.info.gax ?? GcpTaskRegistry.gaxFor(this.apiClass, methodName),
        );

        // Route through LogApiCall exactly like ProxyClient does for http. TaskProxyClient.enqueue is
        // the ONE seam above BOTH GcpTaskInvoker (prod) and InMemoryTaskInvoker (localhost) — whichever
        // TaskInvoker is bound, this method sits above it — so the enqueue edge gets structured
        // `jsonPayload.api.*` logging uniformly, without touching either invoker impl.
        const info = new ApiMethodInfo(
            'client',
            this.apiName,
            methodName,
            this.apiClass,
            undefined,
            plan.mask,
        );
        await this.logApiCall.execute(info, requestDto, async () => {
            const callContext = new CallContext(this.apiName, methodName, WRITE_IDEMPOTENT, this.apiClass);
            const attempt = (timeoutMs: number): Promise<JobReference> =>
                CallDeadline.run(timeoutMs, callContext, this.deadlines, (signal: AbortSignal) =>
                    this.attempt(plan, enqueuePlan, frame.info, requestDto, timeoutMs, signal),
                );
            // Only the winning attempt may publish the reference. A late enqueue cannot overwrite it.
            frame.jobRef = await this.dedupAware(methodName, () =>
                enqueuePlan.gax === undefined
                    ? ClientRegistry.execute(this.apiClass, callContext, attempt, TaskProxyClient.ENQUEUE_TRANSPORT_DEFAULT, this.deadlines)
                    : attempt(ClientRegistry.resolveTimeout(this.apiClass, methodName, TaskProxyClient.ENQUEUE_SAFETY_CAP_MS)),
            );
            // Fire-and-forget: the enqueue ack is not a meaningful response, but it is non-null so
            // LogApiCall's null-response guard passes; a recorded test asserts the enqueued REQUEST.
            return frame.jobRef;
        });
    }

    /** ALREADY_EXISTS is the task the caller asked for, already there: success, logged once. */
    private async dedupAware(
        methodName: string,
        enqueue: () => Promise<JobReference>,
    ): Promise<JobReference> {
        // webpieces-disable no-unmanaged-exceptions -- ALREADY_EXISTS is success; everything else propagates unchanged
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return await enqueue();
        } catch (err: unknown) {
            const error = toError(err);
            if (!(error instanceof TaskAlreadyExistsError)) {
                // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- rethrows the enqueue's own failure unchanged
                throw err;
            }
            log.warn(
                `[ENQUEUE-DEDUP] ${this.apiName}.${methodName} task ${error.taskName} already exists ` +
                    '(a retry whose earlier attempt landed, or a dedup name reused) — treated as success',
            );
            return new JobReference(error.taskName, true);
        }
    }

    /** ONE enqueue attempt: a fresh TaskRequest, handed to the bound invoker. */
    private async attempt(
        plan: EndpointPlan,
        enqueuePlan: EnqueuePlan,
        scheduleInfo: ScheduleInfo,
        // webpieces-disable no-any-unknown -- the request DTO's type is erased at the proxy boundary
        requestDto: unknown,
        timeoutMs: number,
        signal: AbortSignal,
    ): Promise<JobReference> {
        // Resolved lazily (not at client construction) so building a client stays synchronous.
        // Every metadata read beneath resolveUrl is memoized process-wide, so only the first
        // enqueue in the process pays a lookup.
        const targetUrl = await this.config.resolveUrl();
        CallDeadline.throwIfAborted(signal);

        const request = new TaskRequest(
            targetUrl,
            plan.path,
            plan.queueName,
            requestDto,
            this.buildContextHeaders(plan.authMode),
            plan.authMode,
            scheduleInfo,
            enqueuePlan,
        );

        // svcName, not the URL, is the stable name across demo/qa/prod.
        log.debug(`enqueue task ${plan.queueName} -> ${this.config.svcName}${plan.path}`);
        return this.invoker.enqueue(request, timeoutMs, signal);
    }

    /** Endpoint name -> its resolved path / queue / auth mode, read once from the decorators. */
    private buildPlans(apiClass: ApiPrototype<object>): Map<string, EndpointPlan> {
        const basePath = getApiPath(apiClass) ?? '';
        const endpoints = getEndpoints(apiClass) ?? {};
        const plans = new Map<string, EndpointPlan>();

        for (const methodName of Object.keys(endpoints)) {
            const authMeta = getAuthMeta(apiClass, methodName);
            const authMode = authMeta ? this.invoker.selectAuthentication(authMeta) : undefined;
            if (!authMode) {
                throw new Error(`Endpoint '${methodName}' on ${this.apiName} has no auth mode`);
            }
            const plan = new EndpointPlan(
                basePath + endpoints[methodName],
                getQueueName(apiClass, methodName),
                authMode,
                getMaskSpec(apiClass, methodName),
            );
            plans.set(methodName, plan);
        }
        return plans;
    }

    /**
     * Every transferred context key (txId/requestId/tenant…) the DELIVERY endpoint may receive,
     * request-id chained. Throws if there is no active RequestContext — an enqueue with no trace is
     * a bug.
     *
     * No credential can appear here: `authorization` is read off the inbound HttpRequest and is not
     * a ContextKey, so it never enters the RequestContext to be transferred. The invoker mints the
     * task's own delivery auth per the endpoint's oidcSameProject() / oidcSvcs(...) / sharedSecret(...) mode.
     *
     * TRUSTED keys DO flow on this path, and that is the point of deriving {@link DestinationTrust}
     * from `plan.authMode` rather than hardcoding it: a task is delivered under the OIDC token the
     * invoker mints, so the delivery endpoint authenticates its caller and its AuthFilter admits the
     * userId/orgId we vouched for. A @PubSub endpoint declared @WpAuthPublic or jwt() would not, and it
     * correctly stops receiving them — the enqueue keeps working, minus context the callee would
     * have 401'd on.
     */
    private buildContextHeaders(authMode: AuthMode): Map<string, string> {
        return this.headers.buildOutboundHeaders(DestinationTrust.forAuthMode(authMode));
    }
}

/**
 * DI token for the `Provider<TaskProxyClient>` that hands out enqueue clients — one per @PubSub
 * contract. `Provider<T>` is erased at runtime, so it cannot be its own token; this Symbol names T.
 *
 * Because TaskProxyClient is bound TRANSIENT, every `get()` constructs a new one. (Were it bound
 * `@provideFrameworkSingleton`, the very same Provider would hand back one lazily-created instance
 * instead — the provider caches nothing, so the target's scope decides.)
 */
// webpieces-disable no-symbol-di-tokens -- Provider<T> is erased at runtime; the Symbol names T
export const TASK_PROXY_CLIENT_PROVIDER = Symbol.for('Provider<TaskProxyClient>');
