/**
 * Env vars whose presence means an AI harness launched this process: Claude Code exports `CLAUDECODE` and
 * `CLAUDE_CODE_SESSION_ID` into every Bash child, Codex `CODEX_SESSION_ID` / `CODEX_THREAD_ID`. A human at a
 * plain terminal has none of them.
 *
 * Read by `ReviewerIdentityResolver` (a verdict from a harness must carry a hook stamp, #863). `--priority` never
 * GATES on it (#1516): HIGH is open to agents, and EMERGENCY asks on the terminal instead, because a human's
 * own command typed with Claude Code's `!` prefix inherits these vars too. It only RECORDS who asked for a HOTFIX
 * (#1584, `PriorityEscalation.attestedFor`): `attested=agent` on the ledger rows and in the alert. Not tamper-proof — an agent can scrub its env — but scrubbing it is visible, deliberate
 * forgery in the transcript, which is the bar the rest of reviewer provenance sets.
 */
export const AI_HARNESS_ENV = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID'] as const;

/** Which `AI_HARNESS_ENV` names `env` sets — none means a human at a terminal (or CI). */
export class AiHarnessEnv {
    present(env: NodeJS.ProcessEnv): string[] {
        return AI_HARNESS_ENV.filter((name: string): boolean => (env[name] ?? '').trim() !== '');
    }
}
