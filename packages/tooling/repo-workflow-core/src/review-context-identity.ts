/** Canonical actual harness context, independent of labels and hook transport shape. */
export class ReviewContextIdentity {
    constructor(
        readonly harness: string,
        readonly sessionId: string,
        readonly agentId: string,
    ) {}

    key(): string {
        // Codex child thread ids also identify that thread when it resumes as a main session.
        if (this.harness === 'codex') return `codex:${this.agentId || this.sessionId}`;
        // Claude child ids are scoped to their parent session, rather than a global thread id.
        return `${this.harness}:${this.sessionId}:${this.agentId || 'main'}`;
    }
}
