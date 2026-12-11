/**
 * Validation stays fail-closed. Diagnostics name the repository whose config was loaded before
 * suggesting a repair: an explicit tool workdir may target a different repo from the caller's.
 * Confirming that target and checking supported stale-checkout recovery precede policy edits.
 */

import * as path from 'node:path';
import { PRUNE_UNKNOWN_COMMAND } from './constants';

/**
 * The background doc this banner sends the reader to, named ONCE so the link, the installer that ships
 * the file, and the spec that holds it to the banner's advice cannot drift apart.
 *
 * That drift is not hypothetical: the first cut of the delete-first rewrite fixed the banner and left
 * this document still saying "Do not start by deleting keys" and prescribing `pnpm install` first — i.e.
 * the message was cured and the page it cites went on teaching the thing that was removed.
 */
export const CONFIG_POLICY_DOC = 'webpieces.config-policy.md';

/** `retiredKeyError` — every RETIRED_CONFIG_KEYS entry is one `migrate()` knows how to move/rename. */
export const RETIRED_KEY_MARKER = 'is a RETIRED webpieces.config.json key';

/** `validateCommandsSection` — the retired TOP-LEVEL pr-gate block (a shape, so it has its own text). */
export const RETIRED_TOP_LEVEL_MARKER = 'block is RETIRED';

/**
 * Assemble a target-scoped diagnostic, validation errors and repair guidance.
 */
// webpieces-disable max-lines-new-methods -- one contiguous string literal; splitting it hides the message
// webpieces-disable no-function-outside-class -- public pure banner formatter shared by validators
export function formatConfigErrorsBanner(errors: readonly string[], configPath: string): string {
    const file = path.resolve(configPath),
        root = path.dirname(file);
    return (
        // No "then retry". Retrying is not a fix STEP — the old banner spent one of its four numbered
        // steps on it, which is how "run the command again" came to look like a candidate cure.
        `Blocked: invalid configuration for the repository targeted by this command.\n` +
        `Target repository: ${root}\nConfig file: ${file}\n\n` +
        `webpieces.config.json has ${errors.length} validation error(s) — fix ALL of them:\n\n` +
        errors.map((e: string): string => `  • ${e}`).join('\n') +
        `\n\nConfirm this is the intended repository before changing policy. This refusal concerns only ` +
        `this target; it does not invalidate another repository's configuration. If the target is ` +
        `unintended, return to the intended checkout instead of editing this config.\n` +
        `If this checkout is stale, current main may already contain the policy. Use the supported ` +
        `repository recovery/synchronization workflow before inventing another config change; this ` +
        `does not bypass validation.\n` +
        `For an intended, current target, choose policy in its owning primary checkout. A worktree ` +
        `agent should coordinate that policy change with its owning coordinator. Do not copy another ` +
        `repository's policy or disable design review automatically.\n` +
        `Client design review uses the client's installed Webpieces tooling and its own config; ` +
        `it requires no upstream Webpieces source checkout.\n\n👉 THE FIX: edit webpieces.config.json and apply every • above. Each bullet names the exact ` +
        `change to make, and editing this file is ALWAYS allowed through the guard — including right ` +
        `now, while it is invalid. Apply this repair only after confirming the target above.\n` +
        `  • Do NOT run \`pnpm install\` — it cannot help. The guards only run when package.json and ` +
        `node_modules already agree, so there is nothing out of date to install. (Only exception: ` +
        `@webpieces deps pinned with a RANGE — ^ / ~ / workspace:* — which drift detection skips. This ` +
        `repo pins exact versions.)\n` +
        `  • DO delete any key reported as an unknown rule. A key the validator has no schema for controls ` +
        `NOTHING — it is dead config that reads as live config to the next reader — and when the key is ` +
        `RETIRED, deleting it is the WHOLE fix. Run \`${PRUNE_UNKNOWN_COMMAND}\` to strip every unknown key ` +
        `mechanically, or delete them by hand; either way the file then validates.\n` +
        `  • Secondary, and rare: a key can be valid-but-unlearned when package.json pins an @webpieces ` +
        `OLDER than this config was written for. You are not in that case here — the version-drift guard ` +
        `compares the pin against the installed version BEFORE this validator runs and denies every tool ` +
        `call with its own message and its own cure (bump the pin), so reaching this banner means no drift ` +
        `was detected.\n` +
        `  • A MACHINE-LOCAL setting does not belong in this file at all. Those live in ` +
        `~/.webpieces/config.json under "experimental" — an optional file tracked by no repo, whose absence ` +
        `is the default behaviour. Delete the key here and put it there.` +
        `\n\nBackground: ${path.join(root, '.webpieces/instruct-ai', CONFIG_POLICY_DOC)}`
    );
}
