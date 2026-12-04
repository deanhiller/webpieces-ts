import { CommandScanner } from '@webpieces/hook-runtime';
import { HOTFIX_BRANCH_SEGMENT } from '@webpieces/repo-workflow-core';

/**
 * The two questions pr-creation-or-push-guard asks of a `git push`, kept out of the guard so each can be
 * read on its own.
 *
 * ─── 1. Is this a push at all? (blocklist-shaped, so it may only ever block MORE) ───────────────────
 * The guard used to ask only `/\bgit\s+push\b/`, and git's GLOBAL options sit between the two words:
 * `git -c <key>=<value> push`, `git -C <dir> push` and `git --git-dir=<dir> push` all push, and none
 * of them matched. Agents' pushes went through that gap in practice.
 * CommandScanner already skips git's global options and the `sudo` / `env` / `VAR=x` prefixes, so the
 * fix is to ask it as well, on commandCode (prose stripped) AND on the raw command.
 *
 * The raw pass is what catches `git -c "<key>=<value with a space>" push`: commandCode collapses the
 * quoted value to a space, `-c` then takes `push` as ITS value, and the push is invisible. The raw
 * command keeps the value as one quoted token. A command carrying a heredoc skips the raw pass, because
 * CommandScanner does not model heredoc bodies and would read a body line as a command (the same
 * exemption EffectiveTreeResolver makes).
 *
 * ─── 2. Is it the ONE push a machine may opt in to? (allowlist-shaped, so it reads the RAW command) ─
 * `experimental.allowAgentBranchPush` lets exactly this through, written as the WHOLE command:
 *
 *     git [-C <dir>] push [-u | --set-upstream] origin <branch>
 *
 * Anything else is refused with the reason, and the guard blocks it as before. The parse is a strict
 * whitelist over the raw text on purpose (BashContext.commandCode says why an allowlist must never
 * match on stripped text): it accepts only plain words, so there is nothing a shell could expand, chain,
 * redirect or substitute, and the words it judged are exactly the words git receives.
 */

// The guard's original test. It still catches what CommandScanner cannot: a git named by path
// (`/usr/bin/git push`), which the scanner does not recognise as git.
const LITERAL_GIT_PUSH = /\bgit\s+push\b/;

// A heredoc or here-string opener. Same pattern as EffectiveTreeResolver's.
const HEREDOC = /<<-?\s*['"]?[A-Za-z_]/;

// Every character an allowed push may contain. No quote, `$`, backtick, `\`, `;`, `&`, `|`, `(`, `)`,
// `<`, `>`, `*`, `?`, `!`, `=`, tab or newline. `:` and `+` are let through only so a refspec is
// refused with its own reason below rather than a generic one.
const PLAIN_COMMAND = /^[A-Za-z0-9_./:+~ -]+$/;

// A plain branch name. Stricter than git's own check-ref-format, which is the safe direction here.
const PLAIN_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

// HEAD and its relatives (FETCH_HEAD, ORIG_HEAD, ...): they name whatever is checked out, not a branch.
const HEAD_LIKE = /^[A-Z_]*HEAD$/;

// Branches an agent never pushes by hand, whatever the opt-in says.
const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(['main', 'master', 'production']);

const UPSTREAM_FLAGS: ReadonlySet<string> = new Set(['-u', '--set-upstream']);

/** The scan's answer. Exactly one of the two is non-empty. Data-only. */
export class AgentBranchPushVerdict {
    branch: string;
    refusal: string;

    constructor(branch: string, refusal: string) {
        this.branch = branch;
        this.refusal = refusal;
    }
}

export class AgentBranchPushScan {
    /** The one shape the opt-in allows, as the guard prints it. */
    static readonly ALLOWED_SHAPE = 'git [-C <dir>] push [-u|--set-upstream] origin <feature-branch>';

    constructor(private readonly scanner: CommandScanner) {}

    /** True when any segment of the command invokes `git push`, however git's options are spelled. */
    invokesPush(command: string, commandCode: string): boolean {
        if (LITERAL_GIT_PUSH.test(commandCode)) return true;
        if (this.scanner.commandInvokesAnyGit(commandCode, ['push'])) return true;
        if (HEREDOC.test(command)) return false;
        return this.scanner.commandInvokesAnyGit(command, ['push']);
    }

    /**
     * Judge the RAW command against the one allowed shape. `devBranch` and `devNamespace` are the
     * dev-deploy refs (pr-gate.devDeploy, defaults applied by the caller): a push to either is a dev
     * deploy, which has its own gated flow.
     */
    judge(command: string, devBranch: string, devNamespace: string): AgentBranchPushVerdict {
        const text = command.trim();
        if (!PLAIN_COMMAND.test(text)) {
            return this.refuse('the command must be the push alone: no quotes, `$`, backticks, `=`, redirection or `&&`/`;`/`|` chaining');
        }
        const words = text.split(/ +/);
        if (words[0] !== 'git') {
            return this.refuse('it must start with `git` itself: no env-var prefix, no `sudo`, no wrapper');
        }
        let at = 1;
        if (words[at] === '-C') {
            const dir = words[at + 1];
            if (dir === undefined || dir.startsWith('-')) return this.refuse('`-C` needs a directory');
            at += 2;
        }
        if (words[at] !== 'push') {
            return this.refuse('the only git option allowed before `push` is `-C <dir>`');
        }
        at += 1;
        if (UPSTREAM_FLAGS.has(words[at])) at += 1;
        return this.judgeTarget(words.slice(at), devBranch, devNamespace);
    }

    // `origin <branch>` and nothing else.
    private judgeTarget(rest: readonly string[], devBranch: string, devNamespace: string): AgentBranchPushVerdict {
        const flag = rest.find((w: string): boolean => w.startsWith('-'));
        if (flag !== undefined) {
            return this.refuse(`\`${flag}\` is not allowed; the only push flag is \`-u\`/\`--set-upstream\``);
        }
        if (rest.length === 0) return this.refuse('name the remote and the branch: `origin <branch>`');
        if (rest[0] !== 'origin') return this.refuse('the remote must be `origin`');
        if (rest.length === 1) return this.refuse('name the branch: `origin <branch>`');
        if (rest.length > 2) return this.refuse('push exactly one branch');
        return this.judgeBranch(rest[1], devBranch, devNamespace);
    }

    private judgeBranch(branch: string, devBranch: string, devNamespace: string): AgentBranchPushVerdict {
        if (branch.includes(':') || branch.startsWith('+')) {
            return this.refuse('a refspec (`a:b`, `:b`, `+b`) is not allowed; name the branch alone');
        }
        if (branch.startsWith('refs/')) return this.refuse('name the branch, not a `refs/` path');
        if (!PLAIN_BRANCH.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) {
            return this.refuse(`\`${branch}\` is not a plain branch name`);
        }
        if (HEAD_LIKE.test(branch)) return this.refuse('name the branch, not `HEAD`');
        if (PROTECTED_BRANCHES.has(branch)) return this.refuse(`\`${branch}\` is protected`);
        if (branch === devBranch || branch.startsWith(`${devNamespace}/`)) {
            return this.refuse('that is a dev-deploy ref, which has its own gated flow');
        }
        if (branch.includes(HOTFIX_BRANCH_SEGMENT)) {
            return this.refuse('a hotfix branch is pushed by its own gated command');
        }
        return new AgentBranchPushVerdict(branch, '');
    }

    private refuse(reason: string): AgentBranchPushVerdict {
        return new AgentBranchPushVerdict('', reason);
    }
}
