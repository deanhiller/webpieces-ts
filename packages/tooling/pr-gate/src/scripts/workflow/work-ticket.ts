import { AddressedIssue, CliPositional, Option, RuleFailError, TICKET_ARGS } from '@webpieces/rules-config';
import { injectable, bindingScopeValues } from 'inversify';

/** The tracker token that means "this build is for no ticket" — a build on `main`, a human's quick check. */
export const NO_TICKET = 'none';
/** The rule name the missing-args refusal is reported under, so it is greppable from a transcript. */
export const TICKET_ARGS_REQUIRED = 'ticket-args-required';
/** The rule name `wp-finish-upsert-pr`'s summary.json cross-check is reported under. */
export const TICKET_NOT_ADDRESSED = 'ticket-not-in-addresses-issues';

/** The two positionals every building `wp-*` command declares, so `--help` shows them. */
export const TICKET_POSITIONALS: CliPositional[] = [
    new CliPositional('<tracker>', 'REQUIRED. Where the ticket lives — any token: gh, linear, sentry, jira, … ' +
        `Pass \`${NO_TICKET}\` alone for work with no ticket.`),
    new CliPositional('<number>', 'REQUIRED unless the tracker is `none`. The ticket id: 1491, ONE-5705, LANG-6D, …'),
];

/**
 * The ticket a build is FOR (#1491). Data-only. Both parts are sanitized to lowercase `[a-z0-9-]` at
 * construction, so `label` and the process name are safe in a filename, a TSV ledger row and `pkill -f`.
 *
 * `tracker` is `none` (and `id` '') for ticket-less work — the build is then named `wp-<repo>` as before.
 */
export class WorkTicket {
    readonly tracker: string;
    readonly id: string;
    /** `gh-1491`, `linear-one-5705` — or `none`. What the builds.log START row records as `ticket=`. */
    readonly label: string;
    /** The args to pass back to a `wp-*` command: `gh 1491`, or `none`. */
    readonly args: string;

    constructor(tracker: string, id: string) {
        this.tracker = tracker;
        this.id = id;
        this.label = tracker === NO_TICKET ? NO_TICKET : `${tracker}-${id}`;
        this.args = tracker === NO_TICKET ? NO_TICKET : `${tracker} ${id}`;
    }

    isNone(): boolean {
        return this.tracker === NO_TICKET;
    }
}

/**
 * Turns a building command's positionals into its `WorkTicket`, or REFUSES before anything runs.
 *
 * THE ARGS ARE REQUIRED, with no inference (Dean, #1491): not from the branch name, not from summary.json.
 * A refusal that names the exact line to type is how the caller learns the new shape — the same delivery
 * mechanism `.claude/rules/no-backwards-compat.md` relies on for any changed surface.
 */
@injectable(bindingScopeValues.Singleton)
export class WorkTicketArgs {
    /** `command` is the bin name (`wp-build`), used only to print the lines to type. */
    parse(command: string, positionals: readonly string[]): WorkTicket {
        const tracker = positionals.length > 0 ? this.sanitize(positionals[0]) : '';
        if (tracker === NO_TICKET && positionals.length === 1) return new WorkTicket(NO_TICKET, '');
        const id = positionals.length > 1 ? this.sanitize(positionals[1]) : '';
        if (tracker !== '' && tracker !== NO_TICKET && id !== '' && positionals.length === 2) {
            return new WorkTicket(tracker, id);
        }
        throw this.refusal(command, positionals);
    }

    /** Lowercase, every run of characters outside `[a-z0-9-]` becomes one `-`, no leading/trailing `-`. */
    sanitize(raw: string): string {
        return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    }

    /**
     * Does summary.json's `addressesIssues` name this ticket? An entry matches when one of its URL's path
     * segments (split on `/`, `#`, `?`, lowercased) IS the ticket id, or ends with `-<id>` — so `gh 1491`
     * matches `…/issues/1491`, and `linear ONE-5705` (id `one-5705`) or `linear 5705` matches
     * `https://linear.app/acme/issue/ONE-5705/some-title`. The tracker is informational and never compared:
     * a URL's host does not reliably say which token the caller would choose for it.
     */
    isAddressed(ticket: WorkTicket, issues: readonly AddressedIssue[]): boolean {
        return issues.some((issue: AddressedIssue): boolean => issue.url.toLowerCase().split(/[/#?]/)
            .some((segment: string): boolean => segment === ticket.id || segment.endsWith(`-${ticket.id}`)));
    }

    /** The refusal `wp-finish-upsert-pr` throws when the ticket it was given is not in summary.json. */
    notAddressed(ticket: WorkTicket, issues: readonly AddressedIssue[], summaryPath: string): RuleFailError {
        const urls = issues.length === 0 ? '(none — the array is empty)'
            : issues.map((i: AddressedIssue): string => i.url).join(', ');
        return new RuleFailError(TICKET_NOT_ADDRESSED,
            `wp-finish-upsert-pr was given ticket \`${ticket.args}\`, but no \`addressesIssues\` URL in ` +
                `${summaryPath} names ${ticket.id}. Its URLs: ${urls}. Nothing was pushed and no PR was created ` +
                'or updated.',
            undefined, undefined, [
                new Option(`If the ticket args are right, add the issue to summary.json's \`addressesIssues\` ` +
                    `(e.g. {"url": "<the ticket's URL>", "closesIssue": true}), then re-run ` +
                    `\`pnpm wp-finish-upsert-pr ${ticket.args}\`.`, true),
                new Option('If the number was mistyped, re-run `pnpm wp-finish-upsert-pr <tracker> <number>` with the ' +
                    'ticket summary.json already names.'),
            ]);
    }

    private refusal(command: string, positionals: readonly string[]): RuleFailError {
        const got = positionals.length === 0 ? 'no arguments' : `\`${positionals.join(' ')}\``;
        return new RuleFailError(TICKET_ARGS_REQUIRED,
            `\`pnpm ${command}\` needs the ticket this build is for, as two arguments: ${TICKET_ARGS} ` +
                `(got ${got}). Nothing was built. The build's processes are named \`wp-<tracker>-<number>\` in ` +
                'Activity Monitor and its builds.log row records the ticket, so a human can see which piece ' +
                'of work is using the machine. The tracker is any token you choose (gh, linear, sentry, jira, …).',
            undefined, undefined, [
                new Option(`A GitHub issue:  pnpm ${command} gh 1491`, true),
                new Option(`A Linear ticket:  pnpm ${command} linear ONE-5705`),
                new Option(`Any other tracker:  pnpm ${command} sentry LANG-6D`),
                new Option(`No ticket at all (a build on main, a quick check):  pnpm ${command} ${NO_TICKET}`),
            ]);
    }
}
