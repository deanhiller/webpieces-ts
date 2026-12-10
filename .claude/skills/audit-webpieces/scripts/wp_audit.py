#!/usr/bin/env python3
"""
wp_audit.py — READ-ONLY collector for /audit-webpieces.

Computes aggregates from Claude Code transcripts and .webpieces guard logs so the
model never has to read a 239MB transcript directory into context.

Every subcommand prints ONE json object to stdout. Nothing is ever written.

  guards       L0/L1/L2/rejection logs: blocks, deadlock streaks, uncurable faults
  isolation    worktree / .webpieces / shim-vs-root mismatches
  transcripts  wall-clock, tool histogram, redundant builds, blocked-call cost
  parity       per-rule Claude-vs-Codex traffic, and the coverage holes it exposes
  skew         @webpieces pin vs installed, across every repo and worktree
  docdrift     paths quoted in docs/skills that do not exist on disk
  all          all of the above

Two harnesses are governed by the same guards now, so every guard metric carries a
per-harness breakdown and `parity` exists to answer the one question a total cannot:
is Codex actually being guarded, or does it merely look quiet?
"""

import argparse
import json
import os
import random
import re
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

# A machine can run SEVERAL Claude Code accounts, each with its own config dir selected by
# CLAUDE_CONFIG_DIR (e.g. `~/.claude` and `~/.claude-work`). Hard-coding `~/.claude/projects`
# audited only one of them and reported the other CLEAN — a run that scanned nothing looked
# exactly like a healthy one (issue #1439). So every reader below iterates ALL roots, and the
# report header names them (`claude_config_roots`).
CONFIG_ROOTS = None  # resolved lazily by config_roots(); a test may assign a list directly


def claude_config_roots():
    """Every Claude Code config dir on this machine, deduplicated by realpath, in a stable order:
    `$CLAUDE_CONFIG_DIR` (when set), `~/.claude`, then each `~/.claude-*` that has a `projects/`
    subdir. A path that does not exist is skipped, not reported as empty."""
    home = Path.home()
    cands = []
    env = os.environ.get("CLAUDE_CONFIG_DIR")
    if env:
        cands.append(Path(os.path.expanduser(env)))
    cands.append(home / ".claude")
    try:
        cands += sorted(d for d in home.glob(".claude-*") if (d / "projects").is_dir())
    except OSError:
        pass
    out, seen = [], set()
    for c in cands:
        if not c.is_dir():
            continue
        real = os.path.realpath(c)
        if real in seen:
            continue
        seen.add(real)
        out.append(c)
    return out


def config_roots():
    global CONFIG_ROOTS
    if CONFIG_ROOTS is None:
        CONFIG_ROOTS = claude_config_roots()
    return CONFIG_ROOTS


def projects_dirs():
    """Each root's `projects/` dir, deduplicated by realpath (two roots may share one via a
    symlink — reading it twice would double-count every session in it)."""
    out, seen = [], set()
    for r in config_roots():
        p = r / "projects"
        if not p.is_dir():
            continue
        real = os.path.realpath(p)
        if real not in seen:
            seen.add(real)
            out.append(p)
    return out


# Codex transcripts are flat BY DATE with no per-project directory — the repo is named by
# `session_meta.payload.cwd` inside each file, which is why the reader below has to open every
# rollout in the window instead of globbing a sanitized path the way the Claude reader can.
CODEX_SESSIONS = Path.home() / ".codex" / "sessions"

# A SUBAGENT does not write into the session transcript. It gets its OWN file at
# `<config root>/projects/<repo>/<sessionId>/subagents/agent-<id>.jsonl`, beside an
# `agent-<id>.meta.json` carrying `agentType`, `model`, `description` and `worktreePath`. Reading
# only `<sessionId>.jsonl` therefore misses every reviewer and every `/full-cycle` worker — which
# on one measured 4-day window was 72% of the fleet's tokens, invisible while the `cycletime`
# REVIEWER bucket read 0.37h. The `Agent` tool_use in the parent is the SPAWN CALL, a few hundred
# bytes; the agent's actual work is only here.
SUBAGENT_DIR = "subagents"

# List price per Mtok for the Opus class, so a token count can be weighted the way a bill is:
# a cache READ is a tenth of fresh input, and output is five times it. Reporting raw token sums
# without this makes a 98%-cache_read workload look like a catastrophe and an output-heavy one
# look free. It is a RELATIVE WEIGHTING DEVICE, not a bill — say so wherever it is quoted.
TOKEN_PRICE_PER_MTOK = {"input": 15.0, "cache_write": 18.75, "cache_read": 1.50, "output": 75.0}


def tok_new():
    return {"input": 0, "cache_write": 0, "cache_read": 0, "output": 0, "api_calls": 0}


def tok_add(acc, usage):
    """Accumulate one `message.usage` block.

    These are EXACT counts the harness already recorded, and they are strictly better than the
    `chars // 4` approximation `retbytes` uses: they include the system prompt and the cached
    prefix, neither of which appears in any tool result.
    """
    if not usage:
        return
    acc["input"] += usage.get("input_tokens", 0) or 0
    acc["output"] += usage.get("output_tokens", 0) or 0
    acc["cache_write"] += usage.get("cache_creation_input_tokens", 0) or 0
    acc["cache_read"] += usage.get("cache_read_input_tokens", 0) or 0
    acc["api_calls"] += 1


def tok_merge(acc, other):
    for k in acc:
        acc[k] += other.get(k, 0)


def tok_total(acc):
    return acc["input"] + acc["cache_write"] + acc["cache_read"] + acc["output"]


def tok_cost(acc):
    return round(sum(acc[k] / 1e6 * TOKEN_PRICE_PER_MTOK[k] for k in TOKEN_PRICE_PER_MTOK), 2)


# The gate bins, and what counts as INVOKING one. Deliberately NOT a bare substring search: a
# transcript is full of `grep wp-review-upsert-pr`, `ps | rg wp-review-upsert-pr` and prose that
# names the command, and counting those inflated one audit's Codex figure from 7 to 92 — an order
# of magnitude, in the direction that flattered the conclusion. An invocation is the bin at a
# COMMAND position: preceded by `pnpm`/`npx` (with only whitespace or quotes between, because
# Codex wraps it as `{"cmd":"pnpm wp-..."}`), or at the very start of the string.
WP_BINS = ("wp-start-work", "wp-review-design", "wp-finish-design",
           "wp-start-upsert-pr", "wp-review-upsert-pr", "wp-finish-upsert-pr",
           "wp-land-pr", "wp-build", "wp-sync-main", "wp-cleanup")
WP_INVOKE_RE = {b: re.compile(r'(?:(?:pnpm|npx)[\s"\']+|\A)' + re.escape(b)) for b in WP_BINS}


def wp_invocations(text):
    """Count real invocations of each `wp-*` bin in a command string."""
    out = Counter()
    if not isinstance(text, str) or "wp-" not in text:
        return out
    for b, rx in WP_INVOKE_RE.items():
        n = len(rx.findall(text))
        if n:
            out[b] += n
    return out


def is_reviewer(agent_type):
    """A checklist reviewer, as opposed to a worker agent.

    `commands.pr-gate.checklists` names them, but this reader must work on repos whose config it
    has not loaded, so it goes by the naming convention every checklist in the fleet follows.
    """
    t = agent_type or ""
    return t.endswith("-reviewer") or t.startswith("morpheus-wrapper")

# ---------------------------------------------------------------- harness


# The values are the AiType union's OWN strings, taken from
# packages/tooling/ai-hook-rules/src/core/agent-event.ts. Note `claude-code`, NOT `claude` — a
# reader that guesses the short spelling silently reports every Claude row as `unknown` and then
# reports a 100% Codex coverage hole, which is the exact wrong answer this section exists to give
# correctly.
AI_CLAUDE = "claude-code"
AI_CODEX = "codex"

# What a row written before the `ai=` field existed reads as. It is a REAL VALUE, not a
# compatibility shim: `unknown` is countable and greppable, and it says something true — nothing
# established the harness for that row. Silently folding those into `claude-code` would invent
# evidence, and dropping them would understate the volume.
AI_UNKNOWN = "unknown"

AI_HARNESSES = (AI_CLAUDE, AI_CODEX, AI_UNKNOWN)


def harness_of(meta):
    """The harness a guard row was written for, from its trailing `ai=` field.

    Every one of the five TSV streams carries `ai=` as a trailing k=v field, so `kv()` already
    parses it for free — this only maps it onto the closed vocabulary. Anything absent or
    unrecognised is `unknown` rather than a guess.
    """
    v = (meta or {}).get("ai") or ""
    return v if v in (AI_CLAUDE, AI_CODEX) else AI_UNKNOWN


def by_ai_dict(counters):
    """{harness: {key: n}} with the empty harnesses kept, so a ZERO is visible rather than absent.

    A missing key and a zero read identically to a model skimming JSON, and the whole point of the
    parity section is that zero Codex traffic is a FINDING. So the harnesses are always all there.
    """
    return {h: dict(counters.get(h, Counter())) for h in AI_HARNESSES}


# ---------------------------------------------------------------- helpers


def parse_ts(s):
    if not s:
        return None
    s = s.strip()
    try:
        if s.endswith("Z"):
            return datetime.fromisoformat(s[:-1]).replace(tzinfo=timezone.utc)
        return datetime.fromisoformat(s).astimezone(timezone.utc)
    except Exception:
        return None


# An absolute window beats `--hours` for anything that goes in a committed report: an hours count
# is relative to whenever the command ran, so the report can never be reproduced from it. WINDOW_END
# also lets a CLOSED period ("Monday through Wednesday") actually close, instead of silently running
# on to now. Both are set once from argv in main(); None means "unbounded on that side".
WINDOW_START = None
WINDOW_END = None


def cutoff(hours):
    if WINDOW_START is not None:
        return WINDOW_START
    return datetime.now(timezone.utc) - timedelta(hours=hours)


def in_window(ts):
    return ts is not None and (WINDOW_END is None or ts <= WINDOW_END)


def in_token_window(ts):
    """Stricter than `in_window`: gates the window START too.

    `in_window` deliberately does NOT, because a session that began before the window is still one
    session and its wall/active seconds only mean anything measured whole. Token spend is the
    opposite: it is a SUM over API calls, so counting calls from before the window inflates the
    total by however long that session had already been running. One measured window came out 69%
    high that way (6.8B vs 4.0B) purely from sessions that straddled the boundary.
    """
    if ts is None:
        return True
    if WINDOW_START is not None and ts < WINDOW_START:
        return False
    return WINDOW_END is None or ts <= WINDOW_END


def sanitized(repo: Path) -> str:
    return str(repo).replace("/", "-")


def transcript_dirs_for(repo: Path):
    """The repo's own project dir plus any linked-worktree project dirs, in EVERY config root."""
    base = sanitized(repo)
    out, seen = [], set()
    for projects in projects_dirs():
        try:
            entries = sorted(projects.iterdir())
        except OSError:
            continue
        for d in entries:
            if not d.is_dir():
                continue
            if d.name == base or d.name.startswith(base + "--"):
                # The SAME project dir name exists in every root that ever ran in this repo;
                # each is a different account's sessions, so all are kept. Only a dir reached
                # twice through a symlink is dropped.
                real = os.path.realpath(d)
                if real not in seen:
                    seen.add(real)
                    out.append(d)
    return out


def subagent_files_for(repo: Path, since):
    """Every subagent transcript this repo's sessions spawned in the window.

    Yields `(parent_session_id, agent_id, meta, path)`. `meta` is the sidecar `.meta.json` — its
    `agentType` is what makes a reviewer distinguishable from a `/full-cycle` worker, and its
    `worktreePath` is the join back to `<worktree>/.webpieces/logs/` (or, once archived,
    `.webpieces/worktrees/<agent>/logs*/`), where that agent's OWN guard rows live (see `guard_log_dirs`). A missing or unreadable sidecar is not a reason to
    drop the transcript: the tokens were still spent, so it is reported with `agentType: null`.
    """
    for d in transcript_dirs_for(repo):
        for sub in d.glob("*/" + SUBAGENT_DIR + "/agent-*.jsonl"):
            try:
                if datetime.fromtimestamp(sub.stat().st_mtime, timezone.utc) < since:
                    continue
            except OSError:
                continue
            meta = {}
            try:
                meta = json.loads(sub.with_suffix("").with_suffix(".meta.json").read_text())
            except Exception:
                try:
                    meta = json.loads(
                        sub.parent.joinpath(sub.stem + ".meta.json").read_text())
                except Exception:
                    meta = {}
            yield sub.parent.parent.name, sub.stem, meta, sub


def tsv(line):
    return line.rstrip("\n").split("\t")


def kv(fields):
    """Trailing k=v fields of a guard log row."""
    out = {}
    for f in fields:
        if "=" in f:
            k, _, v = f.partition("=")
            if k and " " not in k:
                out.setdefault(k, v)
    return out


def row_ts(first):
    m = re.match(r"\[([^\]]+)\]", first)
    return parse_ts(m.group(1)) if m else parse_ts(first)


_LIVE_TREES = {}


def live_worktrees(repo: Path):
    """The LINKED worktrees `git worktree list` reports for `repo` right now (cached per run)."""
    key = str(repo)
    if key not in _LIVE_TREES:
        try:
            out = subprocess.run(
                ["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                capture_output=True, text=True, timeout=30,
            ).stdout
        except Exception:
            out = ""
        trees = [Path(l.split(" ", 1)[1]) for l in out.splitlines() if l.startswith("worktree ")]
        _LIVE_TREES[key] = [t for t in trees if t != repo]
    return _LIVE_TREES[key]


def guard_log_dirs(repo: Path, subdir: str):
    """Every directory this repo writes `subdir` rows into — the primary, each LIVE worktree, and
    each ARCHIVED one.

    Issue #1530: a linked worktree writes every log into its OWN `<worktree>/.webpieces/logs/` while it
    lives. When its PR is posted (`wp-finish-upsert-pr`), and again just before it is reaped, that
    state is MOVED into `<repo>/.webpieces/worktrees/<name>/` — `logs/`, or `logs-<iso>/` for a later
    batch. Reading only the primary makes every worktree session invisible, and worktrees are where
    agent work happens. Older releases wrote the tooling's half straight into
    `<repo>/.webpieces/worktrees/<name>/logs/`, which the archive glob below also covers.
    """
    out = [repo / ".webpieces" / "logs" / subdir]
    out.extend(t / ".webpieces" / "logs" / subdir for t in live_worktrees(repo))
    wt = repo / ".webpieces" / "worktrees"
    if wt.is_dir():
        try:
            out.extend(sorted(d / subdir for d in wt.glob("*/logs*") if d.is_dir()))
        except OSError:
            pass
    return [d for d in out if d.is_dir()]


def iter_guard_rows(repo: Path, subdir: str, since):
    """Yield (path, ts, fields) for every row newer than `since`."""
    for d in guard_log_dirs(repo, subdir):
        yield from _iter_dir_rows(d, since)


def _iter_dir_rows(d: Path, since):
    for f in sorted(d.glob("*.log")):
        try:
            if datetime.fromtimestamp(f.stat().st_mtime, timezone.utc) < since:
                continue
            for line in f.read_text(errors="replace").splitlines():
                if not line.strip():
                    continue
                fields = tsv(line)
                ts = row_ts(fields[0])
                if ts is None or ts < since or not in_window(ts):
                    continue
                yield f, ts, fields
        except OSError:
            continue


def session_of(path: Path):
    """<sessionId>-<callId>-<kind>.log"""
    m = re.match(r"([0-9a-f-]{36})-(.+?)-(guards|rules|wp-ai-[a-z-]+)\.log$", path.name)
    if m:
        return m.group(1), m.group(2)
    return path.stem, "?"


def top(counter, n=12):
    return [{"key": k, "n": v} for k, v in counter.most_common(n)]


# ---------------------------------------------------------------- guards

# `stale-main-bash-guard` is reliably the loudest rule in the logs, and its block COUNT says nothing
# about its health. A block that stops an agent reading fifteen-commit-stale source is a SPEED WIN:
# it costs one round trip and saves a wrong answer plus everything built on top of it. CORRECTNESS IS
# SPEED here. The health question is never "how often did it fire" but "did firing get the tree
# FRESH".
#
# `localMain=`/`originMain=` on each block row make that computable. If a later block's `localMain`
# equals an earlier block's `originMain`, the agent pulled and the tree genuinely moved forward - the
# guard worked and origin simply moved again. If the SAME pair repeats, the cure did not take, and
# only THAT is a deadlock.
STALE_STATE_RE = re.compile(r"localMain=([0-9a-f]+)\s+originMain=([0-9a-f]+)")
CURE_VERB_RE = re.compile(r"wp-sync-main|git\s+pull|git\s+fetch")
# `<cure> && <work>` vs `<cure>; <work>` is the whole safety question - see _classify_stale_block.
CURE_PREFIX_AND_RE = re.compile(r"^\s*(?:pnpm\s+)?(?:wp-sync-main|git\s+(?:pull|fetch))"
                                r"[^;&|]*(?:\|[^;&]*)?&&")
# A path that cannot be stale in any sense the guard cares about: it is not tracked content.
OFF_REPO_RE = re.compile(r"/private/tmp/|/tmp/|~/\.claude|/Users/[^/]+/\.claude|localhost:|127\.0\.0\.1")
REPO_READ_RE = re.compile(
    r"\b(cat|sed\s+-n|head|tail|grep\s+-[a-zA-Z]*r|ls|find|wc)\b[^|;]*"
    r"\b(services/|libraries/|packages/|apps/|scripts/|docs/|src/|eslint\.config|package\.json)")


def _classify_stale_block(cmd):
    """What KIND of stale-main block is this? The four answers have opposite meanings.

    prevented_stale_read   the agent was about to read tracked source off a stale tree. The guard
                           bought a correct answer for one round trip. This is the rule EARNING its
                           keep; it belongs in "checked and clean", never in a cost finding.
    cure_bundled_semicolon the agent joined the cure to the work with `;`, so the work runs even if
                           the pull failed - and 7 of 9 observed cases also `>/dev/null 2>&1` the
                           cure, making the failure invisible. Refusing is right, because the
                           two-step genuinely IS safer: the next call is a fresh evaluation that
                           recomputes localMain vs originMain, so a failed pull re-blocks. An allowed
                           compound never gets that second look. A high count here is a finding about
                           the AGENT, not the guard.
    cure_bundled_and       the agent joined them with `&&`. The shell already guarantees the work is
                           skipped if the cure fails, which is exactly the property the guard needs.
                           Blocking this is a TOOLING finding - it costs a round trip and buys
                           nothing.
    blocked_badly          the target is outside the repo (scratchpad, skill file, localhost health
                           check, `ps`). Nothing there can be stale. Also a tooling finding.
    """
    if CURE_PREFIX_AND_RE.search(cmd):
        return "cure_bundled_and"
    if CURE_VERB_RE.search(cmd):
        return "cure_bundled_semicolon"
    if REPO_READ_RE.search(cmd) and not OFF_REPO_RE.search(cmd):
        return "prevented_stale_read"
    if OFF_REPO_RE.search(cmd):
        return "blocked_badly"
    return "unclassified"


def _stale_main_health(repo, sess, rows):
    """Did blocking actually get this session's tree FRESH? Returns None when the rule never fired."""
    blocks = [r for r in rows
              if (r[1].startswith("BLOCK") or r[1].startswith("DENY"))
              and "stale-main" in (r[4] or "")]
    if not blocks:
        return None
    kinds = Counter(_classify_stale_block(r[3] or "") for r in blocks)
    pairs, seen_origins, advanced, repeated = [], set(), 0, 0
    prev_pair = None
    for r in blocks:
        m = STALE_STATE_RE.search(r[5].get("_raw", ""))
        if not m:
            continue
        pair = (m.group(1), m.group(2))
        if pair[0] in seen_origins:
            advanced += 1          # local main caught up to what origin was at an earlier block
        if pair == prev_pair:
            repeated += 1          # same state twice running: the cure did NOT take
        seen_origins.add(pair[1])
        pairs.append(pair)
        prev_pair = pair
    costly = kinds.get("cure_bundled_and", 0) + kinds.get("blocked_badly", 0)
    return {
        "repo": repo.name, "session": sess, "blocks": len(blocks),
        "ai": dict(Counter(harness_of(r[5]) for r in blocks)),
        "kinds": dict(kinds),
        "distinct_states": len(set(pairs)),
        "advanced": advanced,
        "repeated_identical_state": repeated,
        "blocks_that_bought_nothing": costly,
        # The verdict. "healthy" means the blocks moved the tree forward and origin kept moving -
        # the rule working, and cheap. "cure-not-taking" is the real deadlock, and it is rare.
        "verdict": ("cure-not-taking" if repeated and not advanced
                    else "healthy: blocks got the tree fresh, origin moved again" if advanced
                    else "single-state: fired but never re-blocked on a new state"),
    }


def audit_guards(repos, hours):
    since = cutoff(hours)
    blocks = Counter()
    decisions = Counter()
    faults = Counter()
    per_repo = defaultdict(Counter)
    streaks = []          # deadlock candidates
    cure_churn = []       # same cure emitted over and over
    uncurable = []
    stale_health = []     # per-session verdict for stale-main-bash-guard (see _stale_main_health)
    # Per-HARNESS twins of the three aggregates above. Kept separately rather than replacing the
    # totals: the totals are what the existing thresholds are calibrated against, and a Codex
    # sample is currently tiny next to Claude's, so a merged number would be dominated by Claude
    # and a split-only number would break every comparison to earlier reports.
    decisions_by_ai = defaultdict(Counter)
    blocks_by_ai = defaultdict(Counter)
    faults_by_ai = defaultdict(Counter)

    for repo in repos:
        # per (session) ordered stream of L2 decisions.
        # ONE call is logged TWICE — once in <session>-coordinator-guards.log and once in
        # <session>-<callId>-guards.log — so the same (decision, rule, cmd) recurs within
        # ~100ms. Counting both doubles every number; collapse them.
        stream = defaultdict(list)
        seen_dedupe = {}
        for f, ts, fields in iter_guard_rows(repo, "L2-decisions", since):
            if len(fields) < 3:
                continue
            dedupe_key = (fields[1], fields[5] if len(fields) > 5 else "-",
                          fields[3] if len(fields) > 3 else "")
            prev_ts = seen_dedupe.get(dedupe_key)
            if prev_ts is not None and abs((ts - prev_ts).total_seconds()) <= 3:
                seen_dedupe[dedupe_key] = ts
                continue
            seen_dedupe[dedupe_key] = ts
            decision = fields[1]
            tool = fields[2]
            cmd = fields[3] if len(fields) > 3 else ""
            rule = fields[5] if len(fields) > 5 else "-"
            meta = kv(fields)
            meta["_raw"] = "\t".join(fields)
            ai = harness_of(meta)
            decisions[decision] += 1
            decisions_by_ai[ai][decision] += 1
            per_repo[repo.name][decision] += 1
            if decision.startswith("BLOCK") or decision.startswith("DENY"):
                blocks[rule] += 1
                blocks_by_ai[ai][rule] += 1
            if meta.get("fault", "-") not in ("-", ""):
                faults[meta["fault"]] += 1
                faults_by_ai[ai][meta["fault"]] += 1
            sess, _call = session_of(f)
            stream[sess].append((ts, decision, tool, cmd, rule, meta))

        for sess, rows in stream.items():
            rows.sort(key=lambda r: r[0])
            run_rule, run = None, []
            for r in rows:
                blocked = r[1].startswith("BLOCK") or r[1].startswith("DENY")
                if blocked and r[4] == run_rule:
                    run.append(r)
                elif blocked:
                    if len(run) >= 3:
                        streaks.append(_streak(repo, sess, run_rule, run))
                    run_rule, run = r[4], [r]
                else:
                    if len(run) >= 3:
                        streaks.append(_streak(repo, sess, run_rule, run))
                    run_rule, run = None, []
            if len(run) >= 3:
                streaks.append(_streak(repo, sess, run_rule, run))

            health = _stale_main_health(repo, sess, rows)
            if health:
                stale_health.append(health)

            # Keyed by (cure, harness) so a cure that loops on ONE harness is not diluted by the
            # other having followed it successfully — that difference IS the finding.
            cures = Counter(
                (r[5].get("cure", "-"), harness_of(r[5])) for r in rows
                if (r[1].startswith("BLOCK") or r[1].startswith("DENY"))
                and r[5].get("cure", "-") not in ("-", "")
            )
            for (cure, ai), n in cures.items():
                if n >= 4:
                    cure_churn.append(
                        {"repo": repo.name, "session": sess, "ai": ai,
                         "cure": cure[:160], "times_prescribed": n}
                    )
            for r in rows:
                fault = r[5].get("fault", "-")
                if fault not in ("-", ""):
                    uncurable.append(
                        {"repo": repo.name, "session": sess, "ts": r[0].isoformat(),
                         "ai": harness_of(r[5]),
                         "fault": fault, "rule": r[4], "tool": r[2],
                         "cure": r[5].get("cure", "-")[:160], "cmd": r[3][:140]}
                    )

        # tool-rule rejections (Write/Edit blocked by a code-rule)
        for f, ts, fields in iter_guard_rows(repo, "rejections", since):
            # ts \t tool \t path \t [rule] \t artifact \t fault=..
            rule = next((re.sub(r"[\[\]]", "", f_) for f_ in fields[1:6]
                         if f_.startswith("[") and f_.endswith("]")), None)
            if rule:
                blocks["rejection:" + rule] += 1
                blocks_by_ai[harness_of(kv(fields))]["rejection:" + rule] += 1
                per_repo[repo.name]["REJECT_WRITE"] += 1

    streaks.sort(key=lambda s: -s["consecutive_blocks"])
    return {
        "window_hours": hours,
        "decisions": dict(decisions),
        "blocks_by_rule": top(blocks, 20),
        "faults": dict(faults),
        "deadlock_streaks": streaks[:20],
        "cure_churn": sorted(cure_churn, key=lambda c: -c["times_prescribed"])[:15],
        # Read this BEFORE reading blocks_by_rule. A stale-main block count is not a cost until
        # `kinds` says which of the blocks bought nothing.
        "stale_main_health": sorted(stale_health, key=lambda h: -h["blocks"])[:15],
        "uncurable_faults": uncurable[:20],
        "per_repo_decisions": {k: dict(v) for k, v in per_repo.items()},
        # The same three aggregates, split by harness. Read alongside `codex_parity`: a harness
        # with no blocks might be perfectly behaved, or might never have reached the guards at all,
        # and only the parity section can tell those apart.
        "by_ai": {
            "decisions": by_ai_dict(decisions_by_ai),
            "blocks_by_rule": {h: top(blocks_by_ai.get(h, Counter()), 12) for h in AI_HARNESSES},
            "faults": by_ai_dict(faults_by_ai),
        },
    }


def _streak(repo, sess, rule, run):
    span = (run[-1][0] - run[0][0]).total_seconds()
    return {
        "repo": repo.name,
        "session": sess,
        "rule": rule,
        "ai": harness_of(run[0][5]),
        "consecutive_blocks": len(run),
        "span_seconds": round(span),
        "first_ts": run[0][0].isoformat(),
        "cure_prescribed": run[0][5].get("cure", "-")[:160],
        "fault": run[0][5].get("fault", "-"),
        "sample_cmds": [r[3][:120] for r in run[:4]],
    }


# ---------------------------------------------------------------- codex parity


# How much Claude traffic a surface needs before its Codex silence means anything. Below this the
# surface is simply rare, and calling it a hole would bury the real ones in noise.
PARITY_MIN_CLAUDE_HITS = 5

# The L0 verdict vocabulary, as SHIM_LOG_VERDICTS spells it: PASS-BIN-ALLOW, ALLOW-CODEX-READ,
# DENY-STALE, and so on — screaming-kebab, at least two segments, no `=`.
SHIM_VERDICT_RE = re.compile(r"[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+")


def _parity_surfaces(repo, since, hits):
    """Count every guard surface each harness actually REACHED, across all five streams.

    "Surface" is deliberately wider than "rule". A wrong tool-name matcher does not show up as a
    rule that never fired — it shows up as a harness whose calls never arrive at the LAYER at all,
    because the hook never matched and the shim never ran. So the L0 verdict vocabulary and the L1
    matrix rows are counted as surfaces beside the L2 rule names and the write rejections. That is
    what would have caught the inert `.codex/hooks.json`: Codex at zero on `L0:*` while Claude sat
    in the hundreds, with no rule anywhere looking wrong.
    """
    # L0-shim: `<ts> <hook> <tool> ai=.. tree=.. layer=L0 row=.. shim=.. fault=.. <VERDICT> <cmd>`
    # The verdict is matched by SHAPE, not by "is it uppercase" — an ISO timestamp answers True to
    # str.isupper() (its only cased character is the `T`), so the loose test made every row its own
    # surface and produced thousands of one-hit entries instead of the dozen real verdicts.
    for _f, _ts, fields in iter_guard_rows(repo, "L0-shim", since):
        meta = kv(fields)
        verdict = next((x for x in fields[1:] if SHIM_VERDICT_RE.fullmatch(x)), "?")
        hits["L0:" + verdict][harness_of(meta)] += 1

    # calls/: every call the bin judged at all, with its guards= verdict.
    for _f, _ts, fields in iter_guard_rows(repo, "calls", since):
        meta = kv(fields)
        hits["calls:" + meta.get("guards", "?")][harness_of(meta)] += 1

    # L1-location/: the matrix ROW is the surface — a row nothing ever reaches on one harness is
    # the location stack failing to see that harness.
    for _f, _ts, fields in iter_guard_rows(repo, "L1-location", since):
        meta = kv(fields)
        hits["L1:row=" + meta.get("row", "?")][harness_of(meta)] += 1

    # L2-decisions/: the named rules. Field 5 is the rule; '-' means no rule spoke.
    for _f, _ts, fields in iter_guard_rows(repo, "L2-decisions", since):
        meta = kv(fields)
        rule = fields[5] if len(fields) > 5 else "-"
        if rule and rule != "-":
            hits["rule:" + rule][harness_of(meta)] += 1

    # rejections/: a Write/Edit refused by a code-rule.
    for _f, _ts, fields in iter_guard_rows(repo, "rejections", since):
        meta = kv(fields)
        rule = next((re.sub(r"[\[\]]", "", x) for x in fields[1:6]
                     if x.startswith("[") and x.endswith("]")), None)
        if rule:
            hits["rejection:" + rule][harness_of(meta)] += 1


def audit_parity(repos, hours):
    """Is Codex actually being GUARDED, or does it just look quiet?

    A total block count cannot answer that. Zero Codex blocks is the reading you get both when
    Codex is perfectly behaved and when no guard ever ran for it — and the second is the failure
    that shipped: `.codex/hooks.json` matched tool names Codex does not emit and referenced
    `$CLAUDE_PROJECT_DIR`, which is unset there, so every hook died and nothing anywhere looked
    wrong. Comparing per-surface traffic BETWEEN harnesses is what makes that visible.
    """
    since = cutoff(hours)
    hits = defaultdict(Counter)          # surface -> harness -> n
    per_repo = {}

    for repo in repos:
        before = {s: dict(c) for s, c in hits.items()}
        _parity_surfaces(repo, since, hits)
        delta = Counter()
        for s, c in hits.items():
            for h, n in c.items():
                delta[h] += n - before.get(s, {}).get(h, 0)
        per_repo[repo.name] = dict(delta)

    totals = Counter()
    for c in hits.values():
        for h, n in c.items():
            totals[h] += n

    rules, holes = [], []
    for surface in sorted(hits):
        c = hits[surface]
        row = {
            "surface": surface,
            "claude_hits": c.get(AI_CLAUDE, 0),
            "codex_hits": c.get(AI_CODEX, 0),
            "unknown_hits": c.get(AI_UNKNOWN, 0),
        }
        rules.append(row)
        if row["claude_hits"] >= PARITY_MIN_CLAUDE_HITS and row["codex_hits"] == 0:
            holes.append(row)

    # The whole-harness verdict, which subsumes every per-surface hole when it fires. If Codex
    # produced no rows AT ALL in a window where it was used, no surface comparison is meaningful —
    # the finding is "the hooks never ran", not "these N rules have holes".
    if totals[AI_CODEX] == 0:
        # Every per-surface hole here is the SAME fact restated once per surface, so listing them
        # would bury the one finding under eleven copies of it.
        holes = []
        verdict = ("NO CODEX ROWS IN WINDOW — either Codex was not used, or its hooks never ran. "
                   "Cross-check against ~/.codex/sessions for this repo before concluding either: "
                   "sessions present with zero rows is the unguarded-session failure. Per-surface "
                   "holes are not listed: with no Codex traffic at all they would each restate this.")
    elif not holes:
        verdict = "no coverage holes: every surface Claude reached, Codex reached too"
    else:
        verdict = f"{len(holes)} surfaces with Claude traffic and ZERO Codex traffic"

    rules.sort(key=lambda r: -(r["claude_hits"] + r["codex_hits"]))
    return {
        "window_hours": hours,
        "min_claude_hits_for_a_hole": PARITY_MIN_CLAUDE_HITS,
        "rows_by_ai": dict(totals),
        "per_repo_rows_by_ai": per_repo,
        "verdict": verdict,
        "coverage_holes": sorted(holes, key=lambda r: -r["claude_hits"])[:20],
        "surfaces": rules[:60],
    }


# ---------------------------------------------------------------- isolation


WT_RE = re.compile(r"(/[\w./-]*?(?:\.claude/worktrees/[\w-]+|worktrees/[\w-]+))")


def audit_isolation(repos, hours):
    since = cutoff(hours)
    findings = []
    per_repo = {}

    for repo in repos:
        try:
            wt = subprocess.run(
                ["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                capture_output=True, text=True, timeout=30,
            ).stdout
        except Exception:
            wt = ""
        worktrees = [l.split(" ", 1)[1] for l in wt.splitlines() if l.startswith("worktree ")]
        linked = [Path(w) for w in worktrees if Path(w) != repo]

        no_logs, own_logs, own_nm, own_build = [], [], [], []
        for w in linked:
            wp = w / ".webpieces"
            (own_logs if (wp / "logs").is_dir() else no_logs).append(str(w))
            if (w / "node_modules").is_dir():
                own_nm.append(str(w))
            if (wp / "build.log").is_file():
                own_build.append(str(w))

        # Does the PRIMARY log contain calls whose command runs inside a worktree,
        # while the guard resolved root= to the primary tree?
        judged_as_primary = Counter()
        foreign_roots = Counter()
        shim_by_call = {}
        for f, ts, fields in iter_guard_rows(repo, "L0-shim", since):
            meta = kv(fields)
            _s, call = session_of(f)
            if meta.get("shim"):
                shim_by_call[call] = meta["shim"]

        shim_vs_root = Counter()
        for f, ts, fields in iter_guard_rows(repo, "L1-location", since):
            meta = kv(fields)
            root = meta.get("root", "")
            proj = meta.get("projectDir", "")
            cmd = fields[3] if len(fields) > 3 else ""
            _s, call = session_of(f)
            if root and root != str(repo):
                foreign_roots[root] += 1
            if root and proj and root != proj:
                shim_vs_root[f"root={root} projectDir={proj}"] += 1
            shim = shim_by_call.get(call)
            if shim and root and shim != root:
                shim_vs_root[f"L0 shim={shim} != L1 root={root}"] += 1
            m = WT_RE.search(cmd)
            if m and root and not root.startswith(m.group(1)):
                judged_as_primary[f"cmd in {m.group(1)} judged with root={root}"] += 1

        per_repo[repo.name] = {
            "repo": str(repo),
            "worktrees": len(worktrees),
            "linked_worktrees": [str(w) for w in linked],
            "worktrees_without_own_logs": no_logs,
            "worktrees_with_own_logs": own_logs,
            "worktrees_with_own_node_modules": own_nm,
            "worktrees_with_own_build_log": own_build,
            "primary_has_build_log": (repo / ".webpieces" / "build.log").is_file(),
            "foreign_roots_in_primary_log": top(foreign_roots, 6),
            "shim_vs_root_mismatch": top(shim_vs_root, 6),
            "worktree_cmds_judged_as_primary": top(judged_as_primary, 6),
        }

        if no_logs:
            findings.append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "linked worktree has .webpieces/ but NO logs/ of its own",
                "detail": "Guard decisions for work done in these worktrees are written to the "
                          "PRIMARY tree's .webpieces/logs, so per-worktree attribution is lost and "
                          "concurrent agents interleave in one log.",
                "worktrees": no_logs[:8],
            })
        if judged_as_primary:
            findings.append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "commands running INSIDE a worktree were judged against the primary tree",
                "detail": "L1 resolved root= to the primary clone for a command whose cwd is a "
                          "worktree — branch/stale-main verdicts describe the wrong tree.",
                "samples": top(judged_as_primary, 4),
            })
        if shim_vs_root:
            findings.append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "L0 shim measured a different tree than L1 resolved",
                "detail": "The sh shim keys off $CLAUDE_PROJECT_DIR (primary tree) while L1 resolves "
                          "per call; the two layers disagree about which tree is being governed.",
                "samples": top(shim_vs_root, 4),
            })
        if own_build and (repo / ".webpieces" / "build.log").is_file():
            findings.append({
                "severity": "INFO", "repo": repo.name,
                "what": "build.log exists in BOTH the primary tree and worktrees",
                "detail": "Any doc naming a single build.log path is ambiguous; an agent in a "
                          "worktree that reads the primary path reads someone else's build.",
                "paths": own_build[:8],
            })

    return {"window_hours": hours, "per_repo": per_repo, "findings": findings}


# ---------------------------------------------------------------- transcripts

BUILD_RE = re.compile(
    r"(pnpm\s+wp-build|pnpm\s+run\s+build-all|nx\s+(?:run-many|affected|run)\b[^|;]*"
    r"(?::|-t\s+|--target[= ])(?:build|ci|test)|pnpm\s+exec\s+vitest\s+run|tsc\s+-b|npm\s+run\s+build)"
)
LOGREAD_RE = re.compile(r"(tail|head|sed\s+-n|grep|rg|cat|less|awk)\b[^|;&]*?([\w./-]*\.log)\b")
MUTATE_TOOLS = {"Edit", "Write", "NotebookEdit", "MultiEdit"}
MUTATE_BASH_RE = re.compile(r"^\s*(cat\s*>|tee\b|sed\s+-i|>\s*\S|git\s+(apply|checkout|revert|reset)|mv\b|cp\b|rm\b|patch\b|python3?\s)")
BLOCK_MARK_RE = re.compile(
    r"(\u274c|Fix Option \d|[a-z0-9]+(?:-[a-z0-9]+)*-guard\b|wp-ai-(?:guards|rules)-hook|whole-repo-build-guard"
    r"|trinary-version-skew|version-drift|InformAiError|RuleFailError|webpieces-disable"
    r"|requested permissions to use|Claude requested permissions)"
)


def _text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for c in content:
            if isinstance(c, dict):
                if c.get("type") == "text":
                    parts.append(c.get("text", ""))
                elif c.get("type") == "tool_result":
                    parts.append(_text_of(c.get("content")))
        return "\n".join(parts)
    return ""


# ---------------------------------------------------------------- return-byte cost
#
# What every tool result POURS INTO THE MODEL'S CONTEXT, per emitter, weighted by how often an
# identical payload repeats inside ONE session.
#
# The source is the transcripts, deliberately, and not a `retMsg=<len>` field logged by each `wp-*`
# command. The transcripts already contain every byte of every tool result VERBATIM, so:
#   * it works RETROACTIVELY over all history, instead of starting to count the day it ships;
#   * it covers Codex, hook blocks, MCP servers and raw Bash — surfaces `wp-*` can never log,
#     because in those cases `wp-*` never runs;
#   * it is ONE source of truth. A hand-written length counter is a second one, free to disagree;
#   * it adds no bytes to the very output we are trying to shrink.
#
# THE COST MODEL IS THE POINT. A tool result is not paid for once: it stays in the window for every
# remaining turn of the session, so an identical payload emitted N times occupies N x the context
# while carrying 1 x the information. `repeat_chars` — the chars from emissions AFTER the first of
# an identical payload in the SAME session — is therefore the number to rank by. Raw size is not:
# a 4KB message emitted once is fine.

# Volatile substrings, masked before a payload is turned into an emitter signature. Without this the
# SAME guard message against two different paths reads as two emitters — measured live: one block
# message appeared twice in the top six purely because one call site quoted the path and the other
# did not. Order matters: the specific shapes first, bare digits last, or `<n>` eats the rest.
RB_MASKS = (
    (re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"),
     "<uuid>"),
    (re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?"), "<ts>"),
    (re.compile(r"\b[0-9a-f]{7,40}\b"), "<sha>"),
    (re.compile(r"(?:/|~/)[\w.@+-]+(?:/[\w.@+-]+)+"), "<path>"),
    (re.compile(r"\d+"), "<n>"),
)
# Quotes are stripped too, because `cd /Users/...` and `cd '/Users/...'` are the same emitter and
# masking alone leaves them as `<path>` vs `'<path>'`.
RB_QUOTES = re.compile(r"[\"'`]")
RB_SIG_CHARS = 100        # how much of a payload names the emitter
RB_SAMPLE_CHARS = 120     # readable, UNMASKED excerpt kept so the report can quote it
RB_REPEAT_PREFIX = 4000   # how much is compared when deciding "same payload again"

# webpieces' own output. Started from the regex verified against real traffic; extend it rather than
# replacing it, so past reports stay comparable.
RB_WEBPIECES_RE = re.compile(
    r"webpieces ai-hooks blocked|Fix Option \d|-guard\]|wp-ai-(?:guards|rules)-hook|Build gate:"
    r"|FullLog :|YOU CAN USE THE READ/WRITE|InformAiError|RuleFailError|instruct-ai/")


def rb_new():
    """A fresh return-byte accumulator, threaded through the two transcript scanners."""
    return {
        "tool_chars": Counter(),
        "tool_calls": Counter(),
        "emitters": {},
        "sessions": {},
        "seen": {},
        "chars": 0,
        "n": 0,
        "repeat_chars": 0,
        "wp_chars": 0,
        "wp_n": 0,
    }


def rb_signature(txt):
    """A stable name for the EMITTER of this payload, volatile substrings masked out."""
    flat = " ".join(txt.split())[: RB_SIG_CHARS * 4]
    flat = RB_QUOTES.sub("", flat)
    for pat, repl in RB_MASKS:
        flat = pat.sub(repl, flat)
    return flat[:RB_SIG_CHARS] or "<empty>"


def rb_repeat_key(txt):
    """Identity for "this exact payload again", tolerant of the volatile parts.

    Masked like the signature but over a much longer prefix, and salted with a coarse length
    bucket so two genuinely different long outputs that happen to share an opening are not
    collapsed into one repeat.
    """
    head = " ".join(txt[: RB_REPEAT_PREFIX * 2].split())
    head = RB_QUOTES.sub("", head)
    for pat, repl in RB_MASKS:
        head = pat.sub(repl, head)
    return head[:RB_REPEAT_PREFIX] + "#" + str(len(txt) // 64)


def rb_record(acc, repo, session, harness, tool, txt):
    """Account one tool result. Called from inside the scanners' existing tool_result branch.

    Deliberately NOT a second pass over the transcripts: opening every session a second time to
    measure the cost of reading things is the failure this whole skill exists to find.
    """
    if acc is None or not txt:
        return
    n = len(txt)
    acc["chars"] += n
    acc["n"] += 1
    acc["tool_chars"][tool] += n
    acc["tool_calls"][tool] += 1

    skey = harness + ":" + session
    sess = acc["sessions"].get(skey)
    if sess is None:
        sess = {"repo": repo, "session": session, "harness": harness,
                "chars": 0, "n": 0, "repeat_chars": 0}
        acc["sessions"][skey] = sess
        acc["seen"][skey] = set()
    sess["chars"] += n
    sess["n"] += 1

    rkey = rb_repeat_key(txt)
    is_repeat = rkey in acc["seen"][skey]
    if is_repeat:
        sess["repeat_chars"] += n
        acc["repeat_chars"] += n
    else:
        acc["seen"][skey].add(rkey)

    sig = rb_signature(txt)
    row = acc["emitters"].get(sig)
    if row is None:
        row = {"sig": sig, "chars": 0, "n": 0, "repeat_chars": 0, "webpieces": False,
               "sample": " ".join(txt.split())[:RB_SAMPLE_CHARS], "tools": Counter()}
        acc["emitters"][sig] = row
    row["chars"] += n
    row["n"] += 1
    row["tools"][tool] += 1
    if is_repeat:
        row["repeat_chars"] += n

    if RB_WEBPIECES_RE.search(txt[:1200]):
        row["webpieces"] = True
        acc["wp_chars"] += n
        acc["wp_n"] += 1


def rb_always_loaded_md(repos):
    """The FIXED per-session tax: files loaded into every session before a tool ever runs.

    CLAUDE.md is read into every single session, and `.webpieces/instruct-ai/*.md` is regenerated
    and re-read on every `wp-*` command. This weight usually dwarfs any individual message, which
    is why it is reported separately — trimming it is a different, more delicate edit than
    shortening a guard message, and folding the two together hides that.
    """
    rows = []
    per_repo = {}
    for repo in repos:
        files = [repo / "CLAUDE.md"]
        files += sorted((repo / ".webpieces" / "instruct-ai").glob("*.md"))
        for f in files:
            try:
                size = f.stat().st_size
            except OSError:
                continue
            per_repo.setdefault(repo.name, 0)
            per_repo[repo.name] += size
            rows.append({"repo": repo.name, "file": f.name, "chars": size,
                         "approx_tokens": size // 4})
    rows.sort(key=lambda r: -r["chars"])
    # The tax is paid PER REPO PER SESSION — a session in monorepo1 never loads monorepo3's
    # CLAUDE.md. Summing the fleet would state a number nobody ever pays, so the headline is the
    # WORST repo and the fleet sum is only reported as what it is.
    worst = max(per_repo.items(), key=lambda kv: kv[1], default=(None, 0))
    return {
        "note": "paid PER REPO PER SESSION, before any tool runs — rank by worst_repo, not the sum",
        "worst_repo": worst[0],
        "worst_repo_chars": worst[1],
        "worst_repo_approx_tokens": worst[1] // 4,
        "per_repo": dict(sorted(per_repo.items(), key=lambda kv: -kv[1])),
        "fleet_sum_chars": sum(per_repo.values()),
        "file_count": len(rows),
        "files": rows[:25],
    }


def rb_report(acc, repos, hours):
    """Turn the accumulator into the report, ranked by repeat_chars everywhere it matters."""
    def emitter_row(r):
        return {"sig": r["sig"], "sample": r["sample"], "chars": r["chars"], "n": r["n"],
                "avg": r["chars"] // max(1, r["n"]), "repeat_chars": r["repeat_chars"],
                "approx_tokens": r["chars"] // 4,
                "top_tool": (r["tools"].most_common(1) or [("?", 0)])[0][0]}

    rows = [emitter_row(r) for r in acc["emitters"].values()]
    wp_rows = [emitter_row(r) for r in acc["emitters"].values() if r["webpieces"]]
    by_tool = [{"tool": t, "chars": c, "calls": acc["tool_calls"][t],
                "avg": c // max(1, acc["tool_calls"][t]), "approx_tokens": c // 4}
               for t, c in acc["tool_chars"].most_common(20)]
    sessions = sorted(acc["sessions"].values(), key=lambda s: -s["repeat_chars"])[:12]
    total = acc["chars"]

    return {
        "window_hours": hours,
        # `chars // 4` is a HEURISTIC, not a tokenizer. Reported alongside chars, never instead of
        # them, and never as a billing figure.
        "approx_tokens_note": "approx_tokens = chars // 4, a rough heuristic, NOT a tokenizer",
        "sessions": len(acc["sessions"]),
        "tool_results": acc["n"],
        "total_chars": total,
        "approx_tokens": total // 4,
        "repeat_chars": acc["repeat_chars"],
        "repeat_pct": round(100.0 * acc["repeat_chars"] / total, 1) if total else 0.0,
        "by_tool": by_tool,
        "by_emitter": sorted(rows, key=lambda r: -r["repeat_chars"])[:20],
        "by_emitter_by_size": sorted(rows, key=lambda r: -r["chars"])[:10],
        "webpieces_authored": {
            "calls": acc["wp_n"],
            "chars": acc["wp_chars"],
            "approx_tokens": acc["wp_chars"] // 4,
            "pct_of_total": round(100.0 * acc["wp_chars"] / total, 1) if total else 0.0,
            "emitters": sorted(wp_rows, key=lambda r: -r["repeat_chars"])[:20],
        },
        "always_loaded_md": rb_always_loaded_md(repos),
        "worst_sessions": sessions,
    }


# ---------------------------------------------------------------- cycle time
#
# WHERE THE WALL CLOCK ACTUALLY WENT.
#
# `transcripts` answers "how much did the AI waste". It cannot answer "why did this take from
# Tuesday to Thursday", because it DISCARDS every gap over five minutes (`0 < gap <= 300`). That
# one cap deletes exactly the evidence the question needs: a ten-minute human answer, a closed
# laptop, a Claude outage and a twelve-minute CI run all vanish into the same nothing, and the
# remaining number looks tidy because the awkward part was thrown away.
#
# So this collector has one law: ATTRIBUTE, NEVER DROP. Every second between a session's first and
# last row lands in exactly ONE bucket, and the buckets SUM to that session's wall clock. When they
# do not sum, `reconciliation` says so loudly instead of printing confident percentages over a
# number that is quietly missing an hour.
#
# The second law is that AI IS THE RESIDUAL. Seven buckets are MEASURED from sources outside the
# agent's own narration — the transcript's assistant->user boundaries, `pmset -g log`, GitHub check
# runs, the machine-wide build ledger. AI is whatever is left over. Invert that — measure AI and
# leave something else as the residual — and the residual silently absorbs every measurement error
# and every unavailable source, so the agent gets blamed for a closed laptop lid. That ordering is
# the whole design, not an implementation detail.

# The PRIORITY LADDER. Buckets overlap in reality (CI runs while Dean is at lunch while a build is
# going), so "exactly one bucket" requires a stated tie-break, and this is it — highest first, AI
# last because it is the residual. The ordering encodes a claim about the seconds, not about the
# importance of the bucket:
#
#   MACHINE_ASLEEP      nothing local ran; this beats everything, including a human gap
#   HUMAN               the agent is idle awaiting Dean; a fact from the transcript, not a guess
#   CI                  remote work, exact start/end from GitHub
#   LOCAL_BUILD         exact `took=` from the ledger; ranks above the wp-* call that wrapped it,
#                       which is what makes WEBPIECES_TOOLING "wp-* minus the build inside it"
#   REVIEWER            a spawned Agent, start and return both timestamped
#   WEBPIECES_TOOLING   the rest of a wp-* call
#   CLAUDE_OUTAGE       api errors and in-turn stalls
#   AI                  everything else
CT_BUCKETS = ("MACHINE_ASLEEP", "HUMAN", "CI", "LOCAL_BUILD", "REVIEWER",
              "WEBPIECES_TOOLING", "CLAUDE_OUTAGE", "AI")
CT_MEASURED = CT_BUCKETS[:-1]

# Buckets a session is not BLOCKED on. Nobody is waiting while the lid is shut or while Dean is
# thinking, and no session covers a phase at all once the agent has reported and stopped — that is
# what separates a phase's wall-clock from its blocking time. Reporting only wall-clock makes CI
# after `wp-finish-upsert-pr` (which arms auto-merge and lets the agent go) look like a cost Dean
# is paying while he is not paying it.
CT_NONBLOCKING = ("MACHINE_ASLEEP", "HUMAN", "NO_SESSION")

# A wp-* command. Deliberately the bin names, not `pnpm`, so `pnpm exec vitest` is not swept in.
CT_WP_RE = re.compile(r"\bwp-[a-z][a-z0-9-]*\b")

# Phase boundaries. Every one of these is a timestamped Bash call in the transcript, so the phase
# timeline needs no instrumentation at all. Order matters when matching: `wp-start-upsert-pr` and
# `wp-start-update` are different commands and only the first opens a cycle.
#
# The design phase (#1529) adds three: `wp-start-work` (the task STARTS — it creates the branch, so
# it is matched before the raw `git checkout -b`), `wp-review-design` and `wp-finish-design`. Their
# exact times come from `work-phases.log` (see `read_work_phases`); these transcript markers are the
# FALLBACK for a repo whose log is missing.
# The three design markers are matched only at a COMMAND position (WP_INVOKE_RE): their names are
# what agents grep for while building them, and a `grep -rn wp-start-work` must not open a cycle.
CT_MARKERS = (
    ("work_start", WP_INVOKE_RE["wp-start-work"]),
    ("design_review", WP_INVOKE_RE["wp-review-design"]),
    ("design_finish", WP_INVOKE_RE["wp-finish-design"]),
    ("start", re.compile(r"wp-start-upsert-pr")),
    ("review", re.compile(r"wp-review-upsert-pr")),
    ("finish", re.compile(r"wp-finish-upsert-pr")),
    ("land", re.compile(r"wp-land-pr")),
    ("branch", re.compile(r"git\s+(?:checkout\s+-b|switch\s+-c)\b")),
)
# A `git commit` is not a phase boundary; it is COUNTED (commits after stage ②, the A/B report).
CT_COMMIT_RE = re.compile(r"\bgit\s+commit\b")
# Stages that keep their LAST timestamp in a cycle instead of the first: a red design round is
# followed by another `wp-finish-design`, and only the last one ends the design review.
CT_LAST_WINS = ("design_finish",)
# The per-task phases (#1529): design, design review, implementation, PR review, land. Each bound is
# a list of stages, and the FIRST one the cycle has is used — so a cycle with no design phase (a
# repo with `maxDesignRounds: 0`, or no `work-phases.log` at all) still gets an implementation phase
# opened by its `branch` stage, exactly as the old "1 branch->start" phase was.
#   implement     the IMPLEMENT line (or START phase=IMPLEMENT, when no design was required)
#   design_finish the LAST `wp-finish-design` call — transcript fallback only
CT_PHASES = (
    ("1 design", ("work_start",), ("design_review", "implement", "start")),
    ("2 design review", ("design_review",), ("implement", "design_finish", "start")),
    ("3 implementation", ("implement", "design_finish", "work_start", "branch"), ("start",)),
    ("4 PR review", ("start",), ("finish",)),
    ("5 land", ("finish",), ("land",)),
)


def ct_phase_bounds(stages, frm, to):
    """(ta, tb) for one CT_PHASES row: the first stage of each list the cycle carries, or None."""
    ta = next((stages[s] for s in frm if s in stages), None)
    tb = next((stages[s] for s in to if s in stages), None)
    return ta, tb

# The Claude-API failure markers, kept NARROW on purpose. A `429` in some tool's output is that
# tool's problem, not an outage of the model, so nothing here matches inside a tool_result — only
# the harness's own synthetic assistant rows (`isApiErrorMessage`) and their text.
CT_OUTAGE_RE = re.compile(
    r"overloaded_error|rate_limit_error|api_error|API Error"
    r"|Connection lost mid-response|The response stopped arriving"
    r"|\b(?:429|529)\b")
# A gap INSIDE one assistant turn, with no tool call outstanding, longer than this. The model is
# either retrying behind the scenes or the stream stalled; either way nothing local is running.
# Two minutes because ordinary thinking between two assistant rows is seconds, not minutes.
CT_STALL_SECONDS = 120.0

# Reconciliation. A deterministic seed, so two runs over the same window sample the same sessions
# and the verdict is reproducible — "random" here means "not cherry-picked", not "different every
# time", and a report nobody can reproduce is not evidence.
CT_SAMPLE_SEED = 20260903
CT_SAMPLE_N = 60
CT_TOLERANCE_SECONDS = 1.0     # float noise on a sum of ~10^5 seconds
CT_TOLERANCE_PCT = 0.05        # and never worse than this share of the session

# Percentile floors. p99 over six samples is the maximum wearing a hat: it IS the maximum, dressed
# up as a distribution. Below the floors the honest output is fewer statistics, said out loud.
CT_P_FULL_N = 20               # >= this: p50/p75/p95/p99
CT_P_MEDIAN_N = 8              # >= this: p50 only. Below it: raw values, no percentiles.


def ct_new():
    """A fresh cycle-time accumulator, threaded through the two transcript scanners.

    Like `rb_new()`, this rides on the SAME pass the wasted-time scan already makes. Opening every
    transcript a second time to ask a second question about it is the exact antipattern this whole
    skill exists to measure.
    """
    return {"sessions": [], "markers": {}}


def _ct_gap(ct_iv, row, typ, msg, prior, ts, prev_type, pending):
    """Attribute the gap between two consecutive transcript rows. Called on EVERY row.

    Two shapes are recognised and the rest falls through to the residual:

    * HUMAN — the previous row ended an assistant turn and this row is a real user message (a
      string, or a content list carrying no `tool_result`). The assistant->user boundary is a
      FACT in the file, not a heuristic, which is why HUMAN is the one bucket that costs nothing
      to be sure of. A tool_result is the harness talking, not Dean, and is excluded.
    * CLAUDE_OUTAGE — the harness's own `isApiErrorMessage` row, or the text of a `<synthetic>`
      assistant row naming an overload/rate-limit/api_error; plus a stall INSIDE one assistant
      turn with no tool call outstanding. Both are softer than HUMAN and are labelled `good`, not
      `exact`, in the report.
    """
    gap = (ts - prior).total_seconds()
    if gap <= 0:
        return
    iv = (prior.timestamp(), ts.timestamp())
    if row.get("isApiErrorMessage"):
        ct_iv["CLAUDE_OUTAGE"].append(iv)
        return
    if typ == "user":
        content = msg.get("content")
        is_tool = isinstance(content, list) and any(
            isinstance(c, dict) and c.get("type") == "tool_result" for c in content)
        if not is_tool and prev_type == "assistant":
            ct_iv["HUMAN"].append(iv)
        return
    if typ == "assistant":
        if (msg.get("model") == "<synthetic>"
                and CT_OUTAGE_RE.search(_text_of(msg.get("content"))[:400])):
            ct_iv["CLAUDE_OUTAGE"].append(iv)
        elif prev_type == "assistant" and not pending and gap > CT_STALL_SECONDS:
            ct_iv["CLAUDE_OUTAGE"].append(iv)


def _ct_call(ct_iv, name, cmd, lo, hi):
    """Attribute one completed tool call — spawn-to-return, both timestamps from the file.

    `AskUserQuestion` is HUMAN, not AI and not an error: one 109-minute prompt once accounted for
    43% of the fleet's whole "failed call" time, and the `transcripts` scan already carries that
    scar. Here the same fact is used positively — that duration IS the measurement of Dean.
    """
    if hi <= lo:
        return
    if name == "Agent":
        ct_iv["REVIEWER"].append((lo, hi))
    elif name == "AskUserQuestion":
        ct_iv["HUMAN"].append((lo, hi))
    elif name == "Bash" and isinstance(cmd, str) and CT_WP_RE.search(cmd):
        ct_iv["WEBPIECES_TOOLING"].append((lo, hi))


def _ct_marker(cmd):
    """The phase boundary this command is, or None. Order matters — see CT_MARKERS."""
    for stage, pat in CT_MARKERS:
        if pat.search(cmd):
            return stage
    return None


def ct_subagent_branch_marks(agent, first, session, marks):
    """Open a worktree subagent's cycle at its SPAWN, not at a `git checkout -b` it never runs.

    A `/full-cycle` worker's branch (`worktree-agent-<id>`) is created by the Claude Code harness
    (isolation:"worktree"), so its transcript carries no branch marker and phase 1 went missing.
    Its sidecar `agent-<id>.meta.json` names the worktree (`worktreePath` / `worktreeBranch`), and
    its first transcript row IS the moment that branch came into being. So: a synthetic `branch`
    mark at that first timestamp, and any explicit `branch` mark before the subagent's first other
    stage is dropped (a worker that renames its branch with `checkout -b` is still in phase 1).
    Main-agent sessions, reviewers and non-worktree subagents are returned unchanged.
    """
    if (not agent or agent.get("is_reviewer") or first is None
            or not (agent.get("worktree") or agent.get("worktree_branch"))):
        return marks
    ordered = sorted(marks, key=lambda m: m["ts"])
    first_other = next((m["ts"] for m in ordered if m["stage"] not in ("branch", "commit")), None)
    kept = [m for m in ordered
            if not (m["stage"] == "branch" and (first_other is None or m["ts"] < first_other))]
    spawn = {"ts": first.timestamp(), "stage": "branch", "session": session,
             "source": "subagent-spawn", "branch": agent.get("worktree_branch")}
    return [spawn] + kept


def ct_branch_tokens(ct, repo, branch, ts, usage):
    """Record one API call's tokens against the branch its transcript row ran on, so a task's
    DESIGN tokens can be summed over its branches and its design window (#1529 A/B)."""
    one = tok_new()
    tok_add(one, usage)
    n = tok_total(one)
    if n:
        ct.setdefault("branch_tokens", {}).setdefault(str(repo), {}).setdefault(
            wp_base_branch(branch), []).append((ts, n))


def _ct_close(ct, repo, session, harness, first, last, ct_iv, ct_marks):
    """Hand one finished session to the accumulator. No-op when `cycletime` was not asked for."""
    if ct is None:
        return
    ct["sessions"].append({"repo": str(repo), "repo_name": repo.name, "session": session,
                           "harness": harness, "lo": first.timestamp(), "hi": last.timestamp(),
                           "raw": ct_iv})
    if ct_marks:
        ct["markers"].setdefault(str(repo), []).extend(ct_marks)


def iv_merge(ivs):
    """Sort and union a list of (lo, hi) float-epoch intervals, dropping empty ones."""
    out = []
    for lo, hi in sorted((a, b) for a, b in ivs if b > a):
        if out and lo <= out[-1][1]:
            if hi > out[-1][1]:
                out[-1] = (out[-1][0], hi)
        else:
            out.append((lo, hi))
    return out


def iv_clip(ivs, lo, hi):
    """Intersect with [lo, hi]. Every source is clipped to the session before it is counted."""
    out = []
    for a, b in ivs:
        a2, b2 = max(a, lo), min(b, hi)
        if b2 > a2:
            out.append((a2, b2))
    return out


def iv_sub(a, b):
    """a minus b, both assumed merged. This is what makes the ladder mutually exclusive."""
    out = []
    for lo, hi in a:
        cur = lo
        for blo, bhi in b:
            if bhi <= cur or blo >= hi:
                continue
            if blo > cur:
                out.append((cur, min(blo, hi)))
            cur = max(cur, bhi)
            if cur >= hi:
                break
        if cur < hi:
            out.append((cur, hi))
    return [(x, y) for x, y in out if y > x]


def iv_and(a, b, lo, hi):
    """a INTERSECT b, within [lo, hi]. Written as two subtractions so there is one algebra."""
    return iv_sub(iv_clip(a, lo, hi), iv_sub([(lo, hi)] if hi > lo else [], iv_merge(b)))


def iv_len(ivs):
    return sum(b - a for a, b in ivs)


def ct_resolve(lo, hi, raw, covered=None):
    """Walk the ladder once, handing each second to the highest-priority bucket that claims it.

    `covered` is the sub-window a session actually spans. Inside it the leftover is AI; outside it
    the leftover is NO_SESSION — nobody was working at all. Keeping those apart is the difference
    between "the agent sat there for 40 minutes" and "the agent had already finished and gone".
    """
    taken = []
    secs = {}
    segs = {}
    for b in CT_MEASURED:
        ivs = iv_sub(iv_clip(iv_merge(raw.get(b) or []), lo, hi), taken)
        segs[b] = ivs
        secs[b] = iv_len(ivs)
        taken = iv_merge(taken + ivs)
    rest = iv_sub([(lo, hi)] if hi > lo else [], taken)
    if covered is None:
        segs["AI"] = rest
        secs["AI"] = iv_len(rest)
    else:
        ai = iv_and(rest, covered, lo, hi)
        segs["AI"] = ai
        secs["AI"] = iv_len(ai)
        segs["NO_SESSION"] = iv_sub(rest, ai)
        secs["NO_SESSION"] = iv_len(segs["NO_SESSION"])
    return secs, segs


def ct_sleep_intervals():
    """MACHINE_ASLEEP, from `pmset -g log` — the one source nobody had, and it needs no agent.

    macOS records a `Sleep` row when the machine (or the lid) goes down and a `Wake` row when it
    comes back to FullWake. `DarkWake` rows are deliberately NOT wakes: the box briefly services a
    timer and goes back down, and to Dean the laptop was shut the whole time.

    The log is a ROLLING BUFFER of days to weeks, so a long window can start before it. The
    earliest row is returned so the report can state the covered fraction instead of quietly
    scoring an uncovered period as "awake" — the same honesty `ledger_earliest_row` buys the
    build ledger.
    """
    meta = {"source": "pmset -g log", "available": False, "events": 0, "earliest": None}
    try:
        p = subprocess.run(["pmset", "-g", "log"], capture_output=True, text=True,
                           timeout=60, errors="replace")
    except (OSError, subprocess.SubprocessError):
        meta["unavailable_reason"] = "pmset did not run"
        return [], meta
    if p.returncode != 0:
        meta["unavailable_reason"] = "pmset exited %s" % p.returncode
        return [], meta
    row_re = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ([+-]\d{4})\s+(\S+(?: \S+)?)\s")
    ivs = []
    asleep = None
    earliest = None
    events = 0
    for line in p.stdout.splitlines():
        m = row_re.match(line)
        if not m:
            continue
        try:
            when = datetime.strptime(m.group(1) + " " + m.group(2), "%Y-%m-%d %H:%M:%S %z")
        except ValueError:
            continue
        t = when.timestamp()
        if earliest is None or t < earliest:
            earliest = t
        dom = m.group(3).strip()
        if dom == "Sleep":
            events += 1
            if asleep is None:
                asleep = t
        elif dom == "Wake":
            events += 1
            if asleep is not None and t > asleep:
                ivs.append((asleep, t))
            asleep = None
    meta["available"] = True
    meta["events"] = events
    meta["earliest"] = (datetime.fromtimestamp(earliest, timezone.utc).isoformat()
                        if earliest else None)
    meta["_earliest_epoch"] = earliest
    meta["sleep_intervals"] = len(ivs)
    return iv_merge(ivs), meta


def ct_build_intervals(repos, since):
    """LOCAL_BUILD, from the machine-wide ledger via builds_ledger.py — never a second parser.

    `builds_ledger.read_ledger` already handles the five rotated generations, oldest first, and
    `build_records` already pairs a START with its DONE and hands back `took_ms`. Writing that
    again here would be a second source of truth free to disagree with the one the report already
    quotes elsewhere.
    """
    meta = {"source": "~/.webpieces/builds.log", "available": False, "builds": 0,
            "earliest": None}
    # This skill is READ-ONLY, and an ordinary import is a WRITE: CPython drops a `__pycache__`
    # next to the module. One .pyc is harmless in itself and completely wrong here — the skill's
    # own hard limit is that the report file is the only thing it creates, and an audit that
    # litters the tree it is auditing has already failed its first rule.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    was = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        import builds_ledger
    except Exception:
        meta["unavailable_reason"] = "builds_ledger.py not importable"
        return {}, meta
    finally:
        sys.dont_write_bytecode = was
    try:
        rows, files = builds_ledger.read_ledger(Path.home())
    except OSError:
        meta["unavailable_reason"] = "ledger unreadable"
        return {}, meta
    if not rows:
        meta["unavailable_reason"] = "ledger empty"
        return {}, meta
    meta["available"] = True
    meta["generations"] = files
    earliest = rows[0]["_ms"] / 1000.0
    meta["earliest"] = datetime.fromtimestamp(earliest, timezone.utc).isoformat()
    meta["_earliest_epoch"] = earliest
    by_repo = {}
    for b in builds_ledger.build_records(rows, int(since.timestamp() * 1000)):
        if not b.get("took_ms"):
            continue
        lo = b["start_ms"] / 1000.0
        by_repo.setdefault(_ct_repo_key(b.get("repo") or "", repos), []).append(
            (lo, lo + b["took_ms"] / 1000.0))
        meta["builds"] += 1
    return {k: iv_merge(v) for k, v in by_repo.items()}, meta


def _ct_repo_key(path, repos):
    """The audited repo a ledger/CI row belongs to. A worktree is its parent repo, not its own."""
    s = str(path)
    best = ""
    for r in repos:
        rs = str(r)
        if s == rs or s.startswith(rs + "/") or rs in s:
            if len(rs) > len(best):
                best = rs
    return best or s


CT_CI_MAX_PRS = 25


def ct_ci_intervals(repos, since):
    """CI, from GitHub check runs — `startedAt`/`completedAt`, which are exact and remote.

    One `gh pr list` per repo and one `gh pr checks` per PR, both capped and both on a short
    timeout: `gh` is a network call and this is an audit, not a build. Anything that fails is
    marked unavailable rather than guessed at, so the gap shows up in `reconciliation` as AI
    residual we cannot account for — visibly — instead of being folded into AI in silence.
    """
    meta = {"source": "gh pr checks", "available": False, "prs": 0, "checks": 0, "errors": [],
            "repos_total": len(repos), "repos_covered": 0}
    by_repo = {}
    iso = since.isoformat().replace("+00:00", "Z")
    for repo in repos:
        try:
            p = subprocess.run(
                ["gh", "pr", "list", "--state", "all", "--limit", "40", "--json",
                 "number,createdAt,mergedAt,headRefName"],
                cwd=str(repo), capture_output=True, text=True, timeout=45, errors="replace")
        except (OSError, subprocess.SubprocessError):
            meta["errors"].append("%s: gh pr list failed" % repo.name)
            continue
        if p.returncode != 0:
            meta["errors"].append("%s: gh pr list exit %s" % (repo.name, p.returncode))
            continue
        try:
            prs = json.loads(p.stdout or "[]")
        except ValueError:
            continue
        meta["available"] = True
        meta["repos_covered"] += 1
        ivs = []
        for pr in prs[:CT_CI_MAX_PRS]:
            if (pr.get("createdAt") or "") < iso:
                continue
            meta["prs"] += 1
            try:
                c = subprocess.run(
                    ["gh", "pr", "checks", str(pr["number"]), "--json",
                     "name,startedAt,completedAt,state"],
                    cwd=str(repo), capture_output=True, text=True, timeout=45, errors="replace")
            except (OSError, subprocess.SubprocessError):
                continue
            try:
                checks = json.loads(c.stdout or "[]")
            except ValueError:
                continue
            for ck in checks:
                a, b = parse_ts(ck.get("startedAt")), parse_ts(ck.get("completedAt"))
                if a and b and b > a:
                    ivs.append((a.timestamp(), b.timestamp()))
                    meta["checks"] += 1
        by_repo[str(repo)] = iv_merge(ivs)
    if not meta["available"]:
        meta["unavailable_reason"] = "gh returned nothing usable for any repo"
    return by_repo, meta


def ct_pct(values, q):
    """Linear-interpolated percentile. Small enough to inline; a dependency would not be."""
    s = sorted(values)
    if not s:
        return None
    if len(s) == 1:
        return round(s[0], 1)
    k = (len(s) - 1) * q
    f = int(k)
    c = min(f + 1, len(s) - 1)
    return round(s[f] + (s[c] - s[f]) * (k - f), 1)


def ct_percentiles(values, what):
    """Percentiles WITH their denominator, and a refusal when the denominator is too small.

    A percentile is a claim about a distribution, and n is the only thing that says whether there
    is one. Over a week across thirteen repos there may be six complete branch->land cycles; p99
    on six samples is the maximum wearing a hat. So the floors are enforced here and the refusal
    is printed as the value — silence would read as "we looked and it was fine".
    """
    n = len(values)
    mins = [round(v / 60.0, 1) for v in values]
    row = {"what": what, "n": n, "unit": "minutes",
           "floors": "n>=%d: p50/p75/p95/p99 | n>=%d: p50 only | below: raw values"
                     % (CT_P_FULL_N, CT_P_MEDIAN_N)}
    if n == 0:
        row["verdict"] = "no samples in window"
        return row
    row["total_minutes"] = round(sum(mins), 1)
    row["min"] = min(mins)
    row["max"] = max(mins)
    if n < CT_P_MEDIAN_N:
        row["verdict"] = ("n=%d below the %d floor: RAW VALUES ONLY, no percentile reported"
                          % (n, CT_P_MEDIAN_N))
        row["raw_minutes"] = sorted(mins)
        return row
    row["p50"] = round(ct_pct(values, 0.50) / 60.0, 1)
    if n < CT_P_FULL_N:
        row["verdict"] = ("n=%d below the %d floor: p50 only, p75/p95/p99 REFUSED"
                          % (n, CT_P_FULL_N))
        return row
    row["p75"] = round(ct_pct(values, 0.75) / 60.0, 1)
    row["p95"] = round(ct_pct(values, 0.95) / 60.0, 1)
    row["p99"] = round(ct_pct(values, 0.99) / 60.0, 1)
    row["verdict"] = "n=%d, percentiles reported" % n
    return row


# ---------------------------------------------------------------- work phases (#1529)

# `wp-start-work` / `wp-review-design` / `wp-finish-design` append one line per transition to
# `<tree>/.webpieces/logs/work-phases.log` (pr-gate `WorkPhaseLog`). The format is what that writer
# RENDERS, not the issue's early example block — eight fixed `key=value` head fields, the EVENT,
# then the event's own `key=value` detail:
#
#   t=<iso> ms=<epoch> ticket=gh-1529 branch=<b> kind=feature harness=claude agent=subagent
#       cfg=rounds:1,minFiles:4,agents:1 START phase=DESIGN base=<sha> wp=<version> [adopted=true]
#
# Events that shipped (#1533): START (a new ticket record), JOIN (a second branch on a ticket that
# already has one), DESIGN_REVIEW round=N briefed=a,b design=<hash>, DESIGN_VERDICTS round=N
# <checklist>=<status>…, DESIGN_SKIPPED declared=N reason=…, IMPLEMENT via=skip|review rounds=N
# from=<phase>. An empty field is written as `-`.
WORK_PHASES_LOG = "work-phases.log"
WORK_HEAD_KEYS = ("t", "ms", "ticket", "branch", "kind", "harness", "agent", "cfg")
WORK_PHASE_EVENTS = ("START", "JOIN", "DESIGN_REVIEW", "DESIGN_VERDICTS", "DESIGN_SKIPPED",
                     "IMPLEMENT")
# webpieces' 3-point-merge rename trail: `<branch>wp<N>` and `<branch>Squash` are the SAME work
# (pr-gate `BranchNaming.baseBranchName`), so every branch is joined on its base name.
WP_GENERATION_RE = re.compile(r"^(.*)wp(\d+)$")


def wp_base_branch(branch):
    """`branch` without webpieces' `wp<N>` / `Squash` suffix. None and '' pass through."""
    if not branch:
        return branch
    b = re.sub(r"Squash$", "", branch)
    m = WP_GENERATION_RE.match(b)
    return m.group(1) if m and m.group(1) else b


def wp_feature_name(branch):
    """The `pr-review/<feature>/` directory name stage ② uses for `branch`."""
    return (wp_base_branch(branch) or "").replace("/", "-")


def _dedup_paths(paths):
    out, seen = [], set()
    for p in paths:
        real = os.path.realpath(p)
        if real not in seen:
            seen.add(real)
            out.append(p)
    return out


def work_phase_files(repo: Path):
    """Every `work-phases.log` of this repo: the primary's, each LIVE worktree's, each ARCHIVED one.

    #1530: a live worktree writes `<tree>/.webpieces/logs/`; at the end of `wp-finish-upsert-pr` and
    at reap that directory is MOVED to `<primary>/.webpieces/worktrees/<name>/logs/` (a collision
    lands beside it as `logs-<iso>/`, a different branch's occupant is set aside as
    `<name>.bak-<iso>/`). The glob covers all of those, as `guard_log_dirs` does.
    """
    cands = [repo / ".webpieces" / "logs" / WORK_PHASES_LOG]
    cands += [t / ".webpieces" / "logs" / WORK_PHASES_LOG for t in live_worktrees(repo)]
    wt = repo / ".webpieces" / "worktrees"
    if wt.is_dir():
        try:
            cands += sorted(wt.glob("*/logs*/" + WORK_PHASES_LOG))
        except OSError:
            pass
    return _dedup_paths([f for f in cands if f.is_file()])


def parse_work_phase_line(line):
    """One `work-phases.log` line as a dict, or None when it is not one."""
    toks = line.split()
    if len(toks) <= len(WORK_HEAD_KEYS):
        return None
    head = {}
    for key, tok in zip(WORK_HEAD_KEYS, toks):
        k, sep, v = tok.partition("=")
        if not sep or k != key:
            return None
        head[k] = v
    event = toks[len(WORK_HEAD_KEYS)]
    if "=" in event:
        return None
    try:
        ms = int(head["ms"])
    except ValueError:
        return None
    pairs = []
    for tok in toks[len(WORK_HEAD_KEYS) + 1:]:
        k, sep, v = tok.partition("=")
        if sep and k:
            pairs.append((k, v))
    detail = {}
    for k, v in pairs:
        detail.setdefault(k, v)
    blank = lambda v: None if v in ("", "-") else v  # noqa: E731
    return {"ts": ms / 1000.0, "ticket": blank(head["ticket"]), "branch": blank(head["branch"]),
            "base_branch": wp_base_branch(blank(head["branch"])), "kind": blank(head["kind"]),
            "harness": blank(head["harness"]), "agent": blank(head["agent"]),
            "cfg": blank(head["cfg"]), "event": event, "detail": detail, "pairs": pairs}


def read_work_phases(repo: Path, since=None):
    """Every work-phase event of `repo` in the window, oldest first, each line counted ONCE.

    A line can legitimately exist in two places — a cross-filesystem archive is copy-then-delete,
    and a crash between the two leaves both — so lines are de-duplicated on their exact text, which
    carries `ms=` and so never merges two real transitions.
    """
    stats = {"files": [], "lines": 0, "duplicates_dropped": 0, "unparsed": 0, "out_of_window": 0}
    seen, events = set(), []
    for f in work_phase_files(repo):
        stats["files"].append(str(f))
        try:
            text = f.read_text(errors="replace")
        except OSError:
            continue
        for raw in text.splitlines():
            line = raw.strip()
            if not line:
                continue
            if line in seen:
                stats["duplicates_dropped"] += 1
                continue
            seen.add(line)
            ev = parse_work_phase_line(line)
            if ev is None:
                stats["unparsed"] += 1
                continue
            dt = datetime.fromtimestamp(ev["ts"], timezone.utc)
            if (since is not None and dt < since) or not in_window(dt):
                stats["out_of_window"] += 1
                continue
            stats["lines"] += 1
            events.append(ev)
    events.sort(key=lambda e: e["ts"])
    return events, stats


REVIEW_VERDICT_RE = re.compile(r"^review-round(\d+)-(.+)\.json$")


def pr_review_dirs(repo: Path):
    """Every `pr-review/` holding stage ② verdicts: primary, live worktrees, archives (#1530 COPIES
    them to `<primary>/.webpieces/worktrees/<name>/pr-review/` at finish)."""
    cands = [repo / ".webpieces" / "pr-review"]
    cands += [t / ".webpieces" / "pr-review" for t in live_worktrees(repo)]
    wt = repo / ".webpieces" / "worktrees"
    if wt.is_dir():
        try:
            cands += sorted(wt.glob("*/pr-review"))
        except OSError:
            pass
    return _dedup_paths([d for d in cands if d.is_dir()])


def read_pr_verdicts(repo: Path):
    """`{feature: {"rounds": max round, "red": red verdicts, "verdicts": n}}` from the
    `review-round<N>-<checklist>.json` files. The same file in two copies counts once."""
    seen = {}
    for base in pr_review_dirs(repo):
        try:
            features = [d for d in base.iterdir() if d.is_dir()]
        except OSError:
            continue
        for fdir in features:
            for f in fdir.glob("review-round*.json"):
                m = REVIEW_VERDICT_RE.match(f.name)
                if not m or f.name.endswith(".provenance.json"):
                    continue
                key = (int(m.group(1)), m.group(2))
                bag = seen.setdefault(fdir.name, {})
                if key in bag:
                    continue
                try:
                    bag[key] = (json.loads(f.read_text(errors="replace")).get("status") or "?")
                except Exception:
                    bag[key] = "?"
    return {feat: {"rounds": max(r for r, _ in bag), "verdicts": len(bag),
                   "red": sum(1 for s in bag.values() if s == "red")}
            for feat, bag in seen.items() if bag}


def ct_add_work_phases(acc, repos, since):
    """Load each repo's work-phase events and stage ② verdicts into the cycle-time accumulator."""
    acc.setdefault("work", {})
    acc.setdefault("work_sources", {})
    acc.setdefault("pr_verdicts", {})
    for repo in repos:
        events, stats = read_work_phases(repo, since)
        acc["work"][str(repo)] = events
        acc["work_sources"][str(repo)] = stats
        acc["pr_verdicts"][str(repo)] = read_pr_verdicts(repo)
    return acc


def _ct_new_cycle(repo, source, opened_by):
    return {"repo": repo, "stages": {}, "landed": False, "source": source,
            "opened_by": opened_by, "ticket": None, "branches": [], "cfg": None, "cfgs": [],
            "kind": None, "counts": {}, "commits_after_review": 0, "joins": 0,
            "design_rounds": 0, "design_verdicts": {}, "design_skipped": None}


def _ct_stage(cyc, stage, ts):
    if stage in CT_LAST_WINS:
        cyc["stages"][stage] = max(ts, cyc["stages"].get(stage, ts))
    else:
        cyc["stages"].setdefault(stage, ts)
    cyc["counts"][stage] = cyc["counts"].get(stage, 0) + 1


def _ct_apply_event(cyc, ev):
    """Fold one work-phases.log event into its ticket's cycle."""
    name, ts, detail = ev["event"], ev["ts"], ev["detail"]
    if ev["base_branch"] and ev["base_branch"] not in cyc["branches"]:
        cyc["branches"].append(ev["base_branch"])
    if ev["cfg"] and ev["cfg"] not in cyc["cfgs"]:
        cyc["cfgs"].append(ev["cfg"])
    if name == "START":
        _ct_stage(cyc, "work_start", ts)
        if detail.get("phase") == "IMPLEMENT":
            _ct_stage(cyc, "implement", ts)
        if detail.get("adopted") == "true":
            cyc["adopted"] = True
    elif name == "JOIN":
        cyc["joins"] += 1
    elif name == "DESIGN_REVIEW":
        _ct_stage(cyc, "design_review", ts)
        try:
            cyc["design_rounds"] = max(cyc["design_rounds"], int(detail.get("round", 0)))
        except ValueError:
            pass
    elif name == "DESIGN_VERDICTS":
        for k, v in ev["pairs"]:
            if k != "round":
                cyc["design_verdicts"][v] = cyc["design_verdicts"].get(v, 0) + 1
    elif name == "DESIGN_SKIPPED":
        cyc["design_skipped"] = detail.get("reason") or "?"
    elif name == "IMPLEMENT":
        _ct_stage(cyc, "implement", ts)


def ct_cycles(acc):
    """Group a repo's phase evidence into start->land cycles, in time order.

    Two sources, merged on one timeline per repo:

    * `work-phases.log` (#1529). A `START` OPENS a cycle for its ticket; a `JOIN` attaches its
      branch to that ticket's OPEN cycle (a helper subagent, a second branch), or — when the
      ticket's last cycle already landed — opens the next one, because that is the next PR of a
      multi-PR ticket starting. Transcript markers then join the cycle by BRANCH: every transcript
      row carries the branch it ran on, and a branch is mapped to its ticket by the log.
    * The old heuristic, for everything the log does not claim (a repo with no log, a Codex
      session, a branch created without `wp-start-work`): a cycle opens on a branch creation, or on
      a `wp-start-upsert-pr` when one is already open (a second start means the first cycle never
      landed).

    Either way a cycle closes on `wp-land-pr`, and each stage keeps its FIRST timestamp inside the
    cycle (CT_LAST_WINS excepted), so a stage re-run stays INSIDE its phase — a retried review is a
    cost of that phase, not a new phase.
    """
    out = []
    work = acc.get("work") or {}
    for repo in sorted(set(acc["markers"]) | set(work)):
        out.extend(_ct_repo_cycles(repo, acc["markers"].get(repo, []), work.get(repo, [])))
    return out


def _ct_repo_cycles(repo, marks, events):
    items = [(e["ts"], 0, "log", e) for e in events if e["event"] in WORK_PHASE_EVENTS]
    items += [(m["ts"], 1, "mark", m) for m in marks]
    items.sort(key=lambda x: (x[0], x[1]))
    has_log = any(e["event"] in ("START", "JOIN") for e in events)
    out = []
    by_ticket = {}      # ticket -> its OPEN cycle
    by_branch = {}      # base branch -> ticket
    cur = None          # the fallback heuristic's open cycle

    def keep(c):
        if c is not None and len(c["stages"]) > 1:
            out.append(c)

    def close_ticket(tk):
        c = by_ticket.pop(tk, None)
        for b in (c or {}).get("branches", []):
            if by_branch.get(b) == tk:
                del by_branch[b]
        return c

    for ts, _, kind, it in items:
        if kind == "log":
            tk = it["ticket"] or ("branch:" + (it["base_branch"] or "?"))
            cyc = by_ticket.get(tk)
            if it["event"] == "START" or cyc is None:
                keep(close_ticket(tk))
                cyc = _ct_new_cycle(repo, "work-phases", it["event"])
                cyc.update(ticket=it["ticket"], cfg=it["cfg"], kind=it["kind"],
                           harness=it["harness"], agent=it["agent"])
                if it["event"] == "JOIN":
                    _ct_stage(cyc, "work_start", ts)
                by_ticket[tk] = cyc
            if it["base_branch"]:
                by_branch[it["base_branch"]] = tk
            _ct_apply_event(cyc, it)
            continue

        st = it["stage"]
        tk = by_branch.get(wp_base_branch(it.get("branch")) or "")
        cyc = by_ticket.get(tk) if tk is not None else None
        if cyc is not None:
            if st == "commit":
                if "review" in cyc["stages"]:
                    cyc["commits_after_review"] += 1
                continue
            _ct_stage(cyc, st, ts)
            if st == "land":
                cyc["landed"] = True
                out.append(close_ticket(tk))
            continue

        if st == "commit":
            if cur is not None and "review" in cur["stages"]:
                cur["commits_after_review"] += 1
            continue
        if has_log and st in ("work_start", "design_review", "design_finish"):
            continue        # the log owns the design phases; its line is the exact one
        if st in ("branch", "work_start") or (st == "start" and cur and "start" in cur["stages"]):
            keep(cur)
            cur = _ct_new_cycle(repo, "transcript", st)
        if cur is None:
            cur = _ct_new_cycle(repo, "transcript", st)
        _ct_stage(cur, st, ts)
        if st == "land":
            cur["landed"] = True
            out.append(cur)
            cur = None
    keep(cur)
    for tk in list(by_ticket):
        keep(close_ticket(tk))
    return out


def ct_report(acc, repos, hours):
    """Resolve every session against the ladder, then reconcile, then phase, then percentiles."""
    since = cutoff(hours)
    win_lo = since.timestamp()
    win_hi = (WINDOW_END or datetime.now(timezone.utc)).timestamp()
    sleep_ivs, sleep_meta = ct_sleep_intervals()
    build_by_repo, build_meta = ct_build_intervals(repos, since)
    ci_by_repo, ci_meta = ct_ci_intervals(repos, since)
    if "work" not in acc:
        ct_add_work_phases(acc, repos, since)

    def coverage(meta):
        """The fraction of the window this source could see at all. Blindness is not quiet."""
        e = meta.get("_earliest_epoch")
        if not meta.get("available"):
            return 0.0
        if e is None or e <= win_lo:
            return 1.0
        span = win_hi - win_lo
        return round(max(0.0, (win_hi - e) / span), 3) if span > 0 else 0.0

    sources = {
        "MACHINE_ASLEEP": dict(sleep_meta, coverage_fraction=coverage(sleep_meta)),
        "LOCAL_BUILD": dict(build_meta, coverage_fraction=coverage(build_meta)),
        # CI coverage is per REPO, not per second: `gh` can succeed for eight repos and fail for
        # four (no remote, no auth, a private org), and reporting that as full coverage would push
        # four repos' whole CI time into the AI residual while claiming CI was measured.
        "CI": dict(ci_meta, coverage_fraction=round(
            ci_meta.get("repos_covered", 0) / max(1, ci_meta.get("repos_total", 1)), 3)),
    }
    for k, v in sources.items():
        v.pop("_earliest_epoch", None)
        if not v.get("available"):
            v["bucket_state"] = "unavailable - its seconds fall through to AI and are NOT measured"

    resolved = []
    per_repo_segs = {}
    for s in acc["sessions"]:
        raw = dict(s["raw"])
        key = _ct_repo_key(s["repo"], repos)
        raw["MACHINE_ASLEEP"] = sleep_ivs
        raw["LOCAL_BUILD"] = build_by_repo.get(key, [])
        raw["CI"] = ci_by_repo.get(key, [])
        secs, segs = ct_resolve(s["lo"], s["hi"], raw)
        resolved.append({"repo": s["repo_name"], "session": s["session"],
                         "harness": s["harness"], "lo": s["lo"], "hi": s["hi"],
                         "wall_seconds": s["hi"] - s["lo"], "buckets": secs})
        bag = per_repo_segs.setdefault(key, {b: [] for b in CT_BUCKETS})
        for b in CT_BUCKETS:
            bag[b] += segs.get(b, [])
        bag.setdefault("_covered", []).append((s["lo"], s["hi"]))

    totals = {b: round(sum(r["buckets"][b] for r in resolved), 1) for b in CT_BUCKETS}
    wall = round(sum(r["wall_seconds"] for r in resolved), 1)
    by_bucket = [{"bucket": b, "hours": round(totals[b] / 3600, 2),
                  "pct": round(100.0 * totals[b] / wall, 1) if wall else 0.0}
                 for b in CT_BUCKETS]
    by_bucket.sort(key=lambda r: -r["hours"])

    rnd = random.Random(CT_SAMPLE_SEED)
    sample = rnd.sample(resolved, min(CT_SAMPLE_N, len(resolved))) if resolved else []
    worst_abs = worst_pct = 0.0
    worst_row = None
    for r in sample:
        drift = abs(sum(r["buckets"].values()) - r["wall_seconds"])
        pct = (100.0 * drift / r["wall_seconds"]) if r["wall_seconds"] else 0.0
        if drift > worst_abs:
            worst_abs, worst_row = drift, {"repo": r["repo"], "session": r["session"],
                                           "wall_seconds": round(r["wall_seconds"], 1),
                                           "sum_seconds": round(sum(r["buckets"].values()), 1)}
        worst_pct = max(worst_pct, pct)
    passed = worst_abs <= CT_TOLERANCE_SECONDS and worst_pct <= CT_TOLERANCE_PCT
    measured = wall - totals["AI"]
    reconciliation = {
        "rule": "every second of a session lands in exactly one bucket; the buckets MUST sum to "
                "that session's wall clock",
        "sessions_total": len(resolved),
        "sessions_sampled": len(sample),
        "sample": "deterministic seed %d, so the verdict is reproducible" % CT_SAMPLE_SEED,
        "tolerance": "<= %.1fs absolute AND <= %.2f%% of the session"
                     % (CT_TOLERANCE_SECONDS, CT_TOLERANCE_PCT),
        "worst_abs_drift_seconds": round(worst_abs, 3),
        "worst_pct_drift": round(worst_pct, 4),
        "worst_session": worst_row,
        "verdict": "PASS" if passed else "FAIL - DO NOT TRUST THE PERCENTAGES ABOVE",
        "what_a_pass_proves": "the ladder, the clipping and the interval algebra lose no seconds. "
                              "It does NOT prove a bucket is correctly IDENTIFIED - see "
                              "`sources` for which measured buckets were available at all.",
        "measured_fraction_of_wall": round(measured / wall, 3) if wall else 0.0,
        "residual_note": "AI is %s%% of wall. Every unavailable source in `sources` inflates it, "
                         "because the residual is where unmeasured time goes by construction."
                         % (round(100.0 * totals["AI"] / wall, 1) if wall else 0.0),
    }

    phases = []
    cycle_walls = []
    cycle_blocking = []
    per_phase = {name: {"wall": [], "blocking": []} for name, _, _ in CT_PHASES}
    for c in ct_cycles(acc):
        bag = per_repo_segs.get(_ct_repo_key(c["repo"], repos))
        cw = cb = 0.0
        for name, a, b in CT_PHASES:
            ta, tb = ct_phase_bounds(c["stages"], a, b)
            if ta is None or tb is None or tb <= ta:
                continue
            raw = {k: (bag.get(k) or []) for k in CT_MEASURED} if bag else {}
            secs, _ = ct_resolve(ta, tb, raw, covered=(bag or {}).get("_covered") or [])
            blocking = (tb - ta) - sum(secs.get(k, 0.0) for k in CT_NONBLOCKING)
            per_phase[name]["wall"].append(tb - ta)
            per_phase[name]["blocking"].append(max(0.0, blocking))
            cw += tb - ta
            cb += max(0.0, blocking)
            phases.append({"phase": name, "repo": Path(c["repo"]).name, "landed": c["landed"],
                           "wall_seconds": round(tb - ta, 1),
                           "blocking_seconds": round(blocking, 1),
                           "buckets": {k: round(v, 1) for k, v in secs.items() if v > 0}})
        if c["landed"] and cw:
            cycle_walls.append(cw)
            cycle_blocking.append(cb)

    phase_table = []
    for name, _, _ in CT_PHASES:
        rows = [p for p in phases if p["phase"] == name]
        agg = {}
        for p in rows:
            for k, v in p["buckets"].items():
                agg[k] = agg.get(k, 0.0) + v
        phase_table.append({
            "phase": name, "n": len(rows),
            "wall_minutes": round(sum(p["wall_seconds"] for p in rows) / 60, 1),
            "blocking_minutes": round(sum(p["blocking_seconds"] for p in rows) / 60, 1),
            "buckets_minutes": dict(sorted(((k, round(v / 60, 1)) for k, v in agg.items()),
                                           key=lambda kv: -kv[1])),
        })

    percentiles = [ct_percentiles(per_phase[n]["wall"], n + " (wall)") for n, _, _ in CT_PHASES]
    percentiles += [ct_percentiles(per_phase[n]["blocking"], n + " (blocking)")
                    for n, _, _ in CT_PHASES]
    percentiles.append(ct_percentiles(cycle_walls, "whole cycle start->land (wall)"))
    percentiles.append(ct_percentiles(cycle_blocking, "whole cycle start->land (blocking)"))

    return {
        "window_hours": hours,
        "law": "ATTRIBUTE, NEVER DROP. AI is the RESIDUAL and everything else is MEASURED - "
               "invert that and the residual absorbs every error and the agent gets blamed for a "
               "closed laptop lid.",
        "priority_ladder": list(CT_BUCKETS),
        "sessions": len(resolved),
        "wall_hours_summed_over_sessions": round(wall / 3600, 2),
        "wall_note": "sessions RUN CONCURRENTLY, so this is agent-hours, not elapsed hours",
        "by_bucket": by_bucket,
        "sources": sources,
        "reconciliation": reconciliation,
        "phase_table": phase_table,
        "phase_note": "wall vs blocking differ because `wp-finish-upsert-pr` arms auto-merge and "
                      "the agent stops - that CI is wall-clock Dean is not paying for",
        "percentiles": percentiles,
        "cycles_complete": len(cycle_walls),
        "work_phases": {Path(k).name: {kk: (len(vv) if kk == "files" else vv)
                                       for kk, vv in v.items()}
                        for k, v in (acc.get("work_sources") or {}).items()},
        "work_phases_note": "cycles with source=work-phases open on wp-start-work's START line; "
                            "the rest fall back to branch creation (no START line for them)",
        "phases_observed": len(phases),
        "worst_sessions": sorted(
            [{"repo": r["repo"], "session": r["session"],
              "wall_minutes": round(r["wall_seconds"] / 60, 1),
              "top_bucket": max(r["buckets"].items(), key=lambda kv: kv[1])[0],
              "buckets_minutes": {k: round(v / 60, 1) for k, v in r["buckets"].items() if v > 60}}
             for r in resolved], key=lambda r: -r["wall_minutes"])[:12],
    }


# ---------------------------------------------------------------- A/B (#1529)

# The report that answers "is the design phase worth it?": change ONE `commands.start-work` value
# for a week, then compare that week with the one before. Two windows, chosen by date range or by
# the `cfg=` stamp every work-phases.log line carries, side by side, per task.
AB_METRICS = (
    ("design_minutes", "design time (START -> IMPLEMENT), minutes"),
    ("design_tokens", "design tokens (all sessions on the task's branches, START -> IMPLEMENT)"),
    ("design_rounds", "design review rounds"),
    ("pr_review_rounds", "PR reviewer rounds (stage 2)"),
    ("red_pr_verdicts", "red PR verdicts"),
    ("commits_after_review", "commits after stage 2"),
    ("start_to_land_minutes", "total start -> land, minutes"),
)


def _ab_tokens(acc, cyc, lo, hi):
    bag = (acc.get("branch_tokens") or {}).get(cyc["repo"]) or {}
    return sum(n for b in cyc["branches"] for ts, n in bag.get(b, []) if lo <= ts < hi)


def ab_task(acc, cyc):
    """One task's A/B numbers. None means NOT MEASURABLE for this task, never zero."""
    st = cyc["stages"]
    opened = st.get("work_start")
    if opened is None:
        opened = next((st[s] for s in ("branch", "start") if s in st), min(st.values()))
    impl = st.get("implement")
    row = {"repo": Path(cyc["repo"]).name, "ticket": cyc.get("ticket"),
           "branches": cyc.get("branches") or [], "cfg": cyc.get("cfg"),
           "cfg_changed_mid_task": len(cyc.get("cfgs") or []) > 1,
           "source": cyc.get("source"), "landed": cyc["landed"],
           "opened_utc": datetime.fromtimestamp(opened, timezone.utc).isoformat(),
           "design_skipped": cyc.get("design_skipped")}
    has_design = "work_start" in st and impl is not None
    row["design_minutes"] = round((impl - st["work_start"]) / 60.0, 1) if has_design else None
    row["design_tokens"] = (_ab_tokens(acc, cyc, st["work_start"], impl)
                            if has_design and cyc.get("branches") else None)
    row["design_rounds"] = cyc.get("design_rounds") if cyc.get("source") == "work-phases" else None
    row["design_red_verdicts"] = (cyc.get("design_verdicts") or {}).get("red", 0)
    verdicts = (acc.get("pr_verdicts") or {}).get(cyc["repo"]) or {}
    found = [verdicts[f] for f in {wp_feature_name(b) for b in row["branches"]} if f in verdicts]
    if found:
        row["pr_review_rounds"] = max(v["rounds"] for v in found)
        row["red_pr_verdicts"] = sum(v["red"] for v in found)
        row["pr_rounds_source"] = "review-round files"
    else:
        n = (cyc.get("counts") or {}).get("review")
        row["pr_review_rounds"] = n
        row["red_pr_verdicts"] = None
        row["pr_rounds_source"] = "wp-review-upsert-pr calls" if n else None
    row["commits_after_review"] = cyc.get("commits_after_review") if "review" in st else None
    land = st.get("land")
    row["start_to_land_minutes"] = (round((land - opened) / 60.0, 1)
                                    if cyc["landed"] and land is not None else None)
    return row


def _ab_stats(values):
    vals = [v for v in values if v is not None]
    if not vals:
        return {"n": 0}
    return {"n": len(vals), "median": round(ct_pct(vals, 0.5), 1),
            "mean": round(sum(vals) / len(vals), 1), "total": round(sum(vals), 1)}


def ab_report(acc, spec):
    """Side-by-side A/B over the cycles in `acc`.

    `spec` is `{"mode": "date", "a": (lo, hi), "b": (lo, hi)}` with datetimes (a task belongs to the
    window its START falls in), or `{"mode": "cfg", "a": "<stamp>", "b": "<stamp>"}` (a task belongs
    to the stamp its START line carried).
    """
    tasks = [ab_task(acc, c) for c in ct_cycles(acc)]

    def member(task, side):
        if spec["mode"] == "cfg":
            return task["cfg"] == spec[side]
        lo, hi = spec[side]
        t = datetime.fromisoformat(task["opened_utc"])
        return lo <= t < hi

    windows = {}
    for side in ("a", "b"):
        rows = sorted((t for t in tasks if member(t, side)), key=lambda t: t["opened_utc"])
        sel = spec[side]
        windows[side.upper()] = {
            "selected_by": ("cfg=" + sel) if spec["mode"] == "cfg"
            else "%s .. %s" % (sel[0].isoformat(), sel[1].isoformat()),
            "tasks": len(rows), "landed": sum(1 for r in rows if r["landed"]),
            "with_work_phases": sum(1 for r in rows if r["source"] == "work-phases"),
            "metrics": {k: _ab_stats(r[k] for r in rows) for k, _ in AB_METRICS},
            "per_task": rows,
        }
    delta = {}
    for k, _ in AB_METRICS:
        a, b = windows["A"]["metrics"][k], windows["B"]["metrics"][k]
        if a.get("n") and b.get("n"):
            d = round(b["median"] - a["median"], 1)
            delta[k] = {"median_b_minus_a": d,
                        "pct": round(100.0 * d / a["median"], 1) if a["median"] else None}
        else:
            delta[k] = {"median_b_minus_a": None, "why": "a window has no measurable task"}
    unassigned = sum(1 for t in tasks if not member(t, "a") and not member(t, "b"))
    return {
        "mode": spec["mode"],
        "metrics": [{"key": k, "what": w} for k, w in AB_METRICS],
        "windows": windows,
        "delta": delta,
        "tasks_in_neither_window": unassigned,
        "notes": [
            "a task is one start->land cycle; tasks without a work-phases.log START (the old "
            "branch-creation fallback) have no design numbers and no cfg=, so a cfg-mode A/B "
            "never selects them",
            "n is per metric: None means not measurable for that task, and is excluded, not "
            "counted as zero",
            "PR rounds/red verdicts come from review-round<N>-<checklist>.json; when none survive "
            "for a branch, rounds fall back to the count of wp-review-upsert-pr calls",
        ],
    }


def _codex_rollouts(since):
    """Every Codex rollout touched in the window, paired with the repo cwd it names.

    Codex stores sessions as `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` — flat by DATE, with
    no per-project directory, so unlike the Claude reader there is no path to glob for a repo. The
    repo is a FIELD (`session_meta.payload.cwd`) inside the file, which means selection costs one
    open per rollout. Cheap in practice: only the first `session_meta` record is needed, so the
    scan stops at it.
    """
    out = []
    if not CODEX_SESSIONS.is_dir():
        return out
    for f in CODEX_SESSIONS.glob("*/*/*/rollout-*.jsonl"):
        try:
            if datetime.fromtimestamp(f.stat().st_mtime, timezone.utc) < since:
                continue
            cwd = None
            with f.open(errors="replace") as fh:
                for line in fh:
                    if '"session_meta"' not in line:
                        continue
                    try:
                        row = json.loads(line)
                    except Exception:
                        continue
                    if row.get("type") == "session_meta":
                        cwd = ((row.get("payload") or {}).get("cwd")) or None
                        break
            if cwd:
                out.append((f, Path(cwd)))
        except OSError:
            continue
    return out


def _codex_repo_of(cwd: Path, repos):
    """Which audited repo this rollout ran in — the repo itself, or any worktree beneath it."""
    s = str(cwd)
    best = None
    for repo in repos:
        r = str(repo)
        if s == r or s.startswith(r + "/"):
            if best is None or len(r) > len(str(best)):
                best = repo
    return best


def audit_transcripts(repos, hours, max_sessions=400, ret=None, ct=None):
    """Walk the window's transcripts ONCE.

    `ret` is an optional return-byte accumulator (rb_new()). It rides along on the same pass
    because the `retbytes` numbers come from the exact tool_result blocks these scanners already
    flatten — opening every transcript a second time to measure them would double the cost of the
    audit for no new information.

    `ct` is the cycle-time accumulator (ct_new()) and rides along for the identical reason: its
    HUMAN, REVIEWER, WEBPIECES_TOOLING and CLAUDE_OUTAGE intervals all come off the same rows and
    the same tool_use/tool_result pairing this walk already does.
    """
    since = cutoff(hours)
    sessions = []
    tool_hist = Counter()
    blocked_rules = Counter()

    files = []
    for repo in repos:
        for d in transcript_dirs_for(repo):
            for f in d.glob("*.jsonl"):
                try:
                    mt = datetime.fromtimestamp(f.stat().st_mtime, timezone.utc)
                except OSError:
                    continue
                if mt >= since:
                    files.append((repo, d, f, mt))
    files.sort(key=lambda x: -x[3].timestamp())
    files = files[:max_sessions]

    for repo, d, f, _mt in files:
        s = _scan_session(repo, d, f, since, tool_hist, blocked_rules, ret, ct)
        if s:
            sessions.append(s)

    # The SUBAGENT half. Same scanner, same session dict — a subagent run IS a session, it just
    # has a parent. Rows carry `agent`, so every downstream aggregate can either fold them in
    # (fleet token totals) or hold them out (per-human-session counts) explicitly, instead of the
    # old behaviour where the choice was made for it by the files simply not being read.
    subagents = []
    for repo in repos:
        for parent_sid, agent_id, meta, path in subagent_files_for(repo, since):
            atype = meta.get("agentType")
            agent = {
                "parent_session": parent_sid,
                "agent_id": agent_id,
                "agent_type": atype,
                "is_reviewer": is_reviewer(atype),
                "model": meta.get("model"),
                "description": (meta.get("description") or "")[:80],
                "worktree": meta.get("worktreePath"),
                "worktree_branch": meta.get("worktreeBranch"),
                "spawn_depth": meta.get("spawnDepth"),
            }
            sub = _scan_session(repo, path.parent, path, since, tool_hist, blocked_rules,
                                ret, ct, agent=agent)
            if sub:
                subagents.append(sub)
    sessions.extend(subagents)

    # The Codex half. Same session shape, same counters, so every downstream aggregate works
    # unchanged and the harness is just another column.
    codex_seen = 0
    for f, cwd in _codex_rollouts(since):
        repo = _codex_repo_of(cwd, repos)
        if repo is None:
            continue
        codex_seen += 1
        if codex_seen > max_sessions:
            break
        s = _scan_codex_session(repo, f, since, tool_hist, blocked_rules, ret, ct)
        if s:
            sessions.append(s)

    def total(k):
        return round(sum(s[k] for s in sessions), 1)

    def by_harness():
        """Per-harness totals, so a Codex regression is judged against Codex's own volume.

        Kept as counts AND sessions: a rate computed over four Codex sessions is not comparable
        to one computed over four hundred Claude sessions, and the denominator is the only thing
        that says so.
        """
        out = {}
        for h in AI_HARNESSES:
            rows = [s for s in sessions if s.get("harness") == h]
            if not rows:
                continue
            out[h] = {
                "sessions": len(rows),
                "active_hours": round(sum(s["active_seconds"] for s in rows) / 3600, 1),
                "tool_seconds": round(sum(s["tool_seconds"] for s in rows), 1),
                "builds": sum(s["builds"] for s in rows),
                "redundant_builds": sum(s["redundant_builds"] for s in rows),
                "blocked_calls": sum(s["blocked_calls"] for s in rows),
                "blocked_seconds": round(sum(s["blocked_seconds"] for s in rows), 1),
                "error_calls": sum(s["error_calls"] for s in rows),
                "error_seconds": round(sum(s["error_seconds"] for s in rows), 1),
                "repeated_cmd_calls": sum(s["repeated_cmd_calls"] for s in rows),
            }
        return out

    worst_builds = sorted(sessions, key=lambda s: -s["redundant_builds"])[:12]
    worst_blocked = sorted(sessions, key=lambda s: -s["blocked_seconds"])[:12]
    worst_repeat = sorted(sessions, key=lambda s: -s["repeated_cmd_calls"])[:12]

    return {
        "window_hours": hours,
        "sessions_scanned": len(sessions),
        "sessions_by_harness": {h: sum(1 for s in sessions if s.get("harness") == h)
                                for h in AI_HARNESSES},
        "totals_by_harness": by_harness(),
        "totals": {
            "wall_hours_span": round(total("wall_seconds") / 3600, 1),
            "active_hours": round(total("active_seconds") / 3600, 1),
            "tool_seconds": total("tool_seconds"),
            "build_seconds": total("build_seconds"),
            "redundant_build_seconds": total("redundant_build_seconds"),
            "blocked_seconds": total("blocked_seconds"),
            "log_read_calls": sum(s["log_read_calls"] for s in sessions),
            "builds": sum(s["builds"] for s in sessions),
            "redundant_builds": sum(s["redundant_builds"] for s in sessions),
            "blocked_calls": sum(s["blocked_calls"] for s in sessions),
            "error_calls": sum(s["error_calls"] for s in sessions),
            "error_seconds": total("error_seconds"),
            "repeated_cmd_calls": sum(s["repeated_cmd_calls"] for s in sessions),
            "output_tokens": sum(s["output_tokens"] for s in sessions),
        },
        "subagents": _subagent_report(subagents),
        "tokens": _token_report(sessions),
        "tool_histogram": top(tool_hist, 18),
        "blocked_markers": top(blocked_rules, 15),
        "worst_redundant_builds": worst_builds,
        "worst_blocked_time": worst_blocked,
        "worst_repeated_commands": worst_repeat,
    }


def _token_report(sessions):
    """EXACT token spend for the window, split by where it was spent.

    Sessions here include subagent runs (they carry `agent`), so `subagent_*` is not an estimate
    reconstructed from spawn calls — it is the agents' own recorded usage. Report the cache_read
    share alongside the total: a 98%-cache_read workload is enormous in tokens and modest in cost,
    and quoting either number alone misleads in opposite directions.
    """
    main = tok_new()
    reviewer = tok_new()
    other = tok_new()
    per_type = defaultdict(tok_new)
    for s in sessions:
        t = s.get("tokens") or tok_new()
        a = s.get("agent")
        if a is None:
            tok_merge(main, t)
        else:
            per_type[a.get("agent_type") or "?"] = per_type[a.get("agent_type") or "?"]
            tok_merge(per_type[a.get("agent_type") or "?"], t)
            tok_merge(reviewer if a.get("is_reviewer") else other, t)
    total = tok_new()
    for b in (main, reviewer, other):
        tok_merge(total, b)

    def blk(name, acc):
        tt = tok_total(acc)
        return {"bucket": name, "tokens": tt, "est_cost": tok_cost(acc),
                "pct_of_tokens": round(100.0 * tt / tok_total(total), 1) if tok_total(total) else 0.0,
                "api_calls": acc["api_calls"]}

    return {
        "price_note": "est_cost applies Opus LIST price (%s per Mtok) to exact recorded usage. "
                      "It is a relative weighting device, NOT a bill." % TOKEN_PRICE_PER_MTOK,
        "total_tokens": tok_total(total),
        "total_est_cost": tok_cost(total),
        "cache_read_pct": round(100.0 * total["cache_read"] / tok_total(total), 1)
                          if tok_total(total) else 0.0,
        "by_bucket": [blk("main-agent", main), blk("subagent-reviewer", reviewer),
                      blk("subagent-other", other)],
        "by_agent_type": sorted(
            [{"agent_type": k, "tokens": tok_total(v), "est_cost": tok_cost(v),
              "api_calls": v["api_calls"]} for k, v in per_type.items()],
            key=lambda r: -r["tokens"])[:15],
    }


def _subagent_report(subagents):
    """Reviewer fan-out, and the part of it that is REPEAT work.

    A reviewer run is a repeat when the SAME reviewer already ran in the SAME parent session. It
    cannot see a new diff, so a rising repeat share is the gate re-briefing the whole checklist on
    every amend rather than the reviewers finding anything. Cross-check against the verdicts in
    `.webpieces/pr-review/<branch>/review-*.json`: repeats with no RED verdict anywhere are pure
    re-run cost, not a fix loop.
    """
    by_type = Counter()
    cost_by_type = defaultdict(float)
    runs = Counter()          # (parent_session, agent_type) -> n
    cost_of = defaultdict(list)
    reviewer_runs = 0
    for s in subagents:
        a = s["agent"]
        t = a.get("agent_type") or "?"
        by_type[t] += 1
        cost_by_type[t] += s.get("est_cost", 0.0)
        if a.get("is_reviewer"):
            reviewer_runs += 1
            key = (a.get("parent_session"), t)
            runs[key] += 1
            cost_of[key].append(s.get("est_cost", 0.0))
    repeats = sum(n - 1 for n in runs.values() if n > 1)
    repeat_cost = round(sum(sum(v) - max(v) for v in cost_of.values() if len(v) > 1), 2)
    worst = sorted(({"parent_session": k[0], "reviewer": k[1], "runs": v}
                    for k, v in runs.items() if v > 1), key=lambda r: -r["runs"])[:10]
    return {
        "subagent_runs": len(subagents),
        "reviewer_runs": reviewer_runs,
        "distinct_session_reviewer_pairs": len(runs),
        "repeat_reviewer_runs": repeats,
        "repeat_pct": round(100.0 * repeats / reviewer_runs, 1) if reviewer_runs else 0.0,
        "repeat_est_cost": repeat_cost,
        "worst_repeats": worst,
        "by_agent_type": sorted(
            [{"agent_type": k, "runs": v, "est_cost": round(cost_by_type[k], 2),
              "est_cost_per_run": round(cost_by_type[k] / v, 2)} for k, v in by_type.items()],
            key=lambda r: -r["est_cost"])[:15],
        "worktrees_seen": len({s["agent"].get("worktree") for s in subagents
                               if s["agent"].get("worktree")}),
    }


def _scan_session(repo, d, path, since, tool_hist, blocked_rules, ret=None, ct=None,
                  agent=None):
    first = last = prev = None
    # Cycle-time state. `prev_type` and `prior` exist only so a gap can be ATTRIBUTED to the pair
    # of rows that bracket it — which is the whole difference between this and the 300s cap above,
    # where a gap is only ever compared to a threshold and then forgotten.
    ct_iv = {"HUMAN": [], "REVIEWER": [], "WEBPIECES_TOOLING": [], "CLAUDE_OUTAGE": []}
    ct_marks = []
    prev_type = None
    active_seconds = 0.0
    pending = {}            # tool_use_id -> (ts, tool, cmd)
    tool_seconds = build_seconds = redundant_build_seconds = blocked_seconds = 0.0
    builds = redundant_builds = blocked_calls = log_read_calls = error_calls = 0
    error_seconds = 0.0
    out_tokens = 0
    tokens = tok_new()
    wp_calls = Counter()
    dirty = True            # has a file changed since the last build?
    cmd_counts = Counter()
    build_cmds = Counter()
    log_files = Counter()
    block_samples = []

    try:
        fh = path.open(errors="replace")
    except OSError:
        return None

    with fh:
        for line in fh:
            line = line.strip()
            if not line or not line.startswith("{"):
                continue
            try:
                row = json.loads(line)
            except Exception:
                continue
            ts = parse_ts(row.get("timestamp"))
            if ts and not in_window(ts):
                continue
            prior = prev
            if ts:
                first = ts if first is None else min(first, ts)
                last = ts if last is None else max(last, ts)
                if prev is not None:
                    gap = (ts - prev).total_seconds()
                    if 0 < gap <= 300:
                        active_seconds += gap
                prev = ts
            typ = row.get("type")
            msg = row.get("message") or {}

            if ct is not None and ts and prior is not None:
                _ct_gap(ct_iv, row, typ, msg, prior, ts, prev_type, pending)
            if typ in ("assistant", "user"):
                prev_type = typ

            row_branch = row.get("gitBranch")
            if typ == "assistant":
                u = msg.get("usage") or {}
                out_tokens += u.get("output_tokens", 0) or 0
                if in_token_window(ts):
                    tok_add(tokens, u)
                    if ct is not None and ts and row_branch and u:
                        ct_branch_tokens(ct, repo, row_branch, ts.timestamp(), u)
                for c in msg.get("content") or []:
                    if not isinstance(c, dict) or c.get("type") != "tool_use":
                        continue
                    name = c.get("name", "?")
                    tool_hist[name] += 1
                    inp = c.get("input") or {}
                    cmd = inp.get("command") or inp.get("file_path") or inp.get("pattern") or ""
                    if isinstance(cmd, str):
                        cmd_counts[cmd.strip()[:200]] += 1
                    pending[c.get("id")] = (ts, name, cmd if isinstance(cmd, str) else "")

                    if ct is not None and ts and name == "Bash" and isinstance(cmd, str):
                        # The row's branch joins the mark to its ticket's cycle (#1529).
                        st = _ct_marker(cmd)
                        if st:
                            ct_marks.append({"ts": ts.timestamp(), "stage": st,
                                             "session": path.stem, "branch": row_branch})
                        if CT_COMMIT_RE.search(cmd):
                            ct_marks.append({"ts": ts.timestamp(), "stage": "commit",
                                             "session": path.stem, "branch": row_branch})

                    if name == "Bash" and isinstance(cmd, str):
                        wp_calls.update(wp_invocations(cmd))
                    if name in MUTATE_TOOLS:
                        dirty = True
                    elif name == "Bash" and isinstance(cmd, str):
                        if BUILD_RE.search(cmd):
                            builds += 1
                            build_cmds[cmd.strip()[:120]] += 1
                            if not dirty:
                                redundant_builds += 1
                            dirty = False
                        elif MUTATE_BASH_RE.search(cmd):
                            dirty = True
                        m = LOGREAD_RE.search(cmd)
                        if m:
                            log_read_calls += 1
                            log_files[m.group(2)] += 1

            elif typ == "user":
                content = msg.get("content")
                items = content if isinstance(content, list) else []
                for c in items:
                    if not isinstance(c, dict) or c.get("type") != "tool_result":
                        continue
                    started, name, cmd = pending.pop(c.get("tool_use_id"), (None, "?", ""))
                    dur = (ts - started).total_seconds() if (ts and started) else 0.0
                    dur = max(0.0, min(dur, 3600.0))
                    tool_seconds += dur
                    txt = _text_of(c.get("content"))
                    rb_record(ret, repo.name, path.stem, AI_CLAUDE, name, txt)
                    if ct is not None and ts and started:
                        _ct_call(ct_iv, name, cmd, started.timestamp(), ts.timestamp())
                    errored = bool(c.get("is_error"))
                    # MCP payloads quote arbitrary prose; only a real error counts there.
                    guard_hit = (not name.startswith("mcp__")) and (
                        txt[:10].lstrip().startswith("\u274c")
                        or bool(BLOCK_MARK_RE.search(txt[:600]))
                    )
                    is_block = guard_hit
                    # A prompt the human declined or left sitting is HUMAN latency, not AI waste,
                    # and its `dur` is however long Dean took to answer. One 109-minute
                    # AskUserQuestion once accounted for 43% of the fleet's whole "failed call"
                    # time and made the top finding a measurement artifact. It is not an error.
                    human_wait = name == "AskUserQuestion" or txt.startswith(
                        "The user doesn't want to proceed")
                    if errored and not guard_hit and not human_wait:
                        error_calls += 1
                        error_seconds += dur
                    if is_block:
                        blocked_calls += 1
                        blocked_seconds += dur
                        marks = {m for m in BLOCK_MARK_RE.findall(txt[:600])
                                 if not m.startswith(("\u274c", "Fix Option"))}
                        for m in (marks or {"unclassified"}):
                            blocked_rules[m] += 1
                        if len(block_samples) < 3:
                            block_samples.append({"tool": name, "cmd": cmd[:120],
                                                  "excerpt": " ".join(txt.split())[:220]})
                    if name == "Bash" and BUILD_RE.search(cmd or ""):
                        build_seconds += dur
                        if redundant_builds and not is_block:
                            pass

    if first is None or last is None:
        return None
    ct_marks = ct_subagent_branch_marks(agent, first, path.stem, ct_marks)
    _ct_close(ct, repo, path.stem, AI_CLAUDE, first, last, ct_iv, ct_marks)
    # attribute redundant-build time by average build duration
    avg_build = (build_seconds / builds) if builds else 0.0
    redundant_build_seconds = avg_build * redundant_builds

    repeated = sum(n - 1 for n in cmd_counts.values() if n > 1)
    return {
        "repo": repo.name,
        "harness": AI_CLAUDE,
        "session": path.stem,
        "transcript": str(path),
        "started": first.isoformat(),
        "wall_seconds": (last - first).total_seconds(),
        "active_seconds": round(active_seconds, 1),
        "tool_seconds": round(tool_seconds, 1),
        "build_seconds": round(build_seconds, 1),
        "redundant_build_seconds": round(redundant_build_seconds, 1),
        "blocked_seconds": round(blocked_seconds, 1),
        "builds": builds,
        "redundant_builds": redundant_builds,
        "blocked_calls": blocked_calls,
        "error_calls": error_calls,
        "error_seconds": round(error_seconds, 1),
        "log_read_calls": log_read_calls,
        "top_log_files": top(log_files, 4),
        "top_build_cmds": top(build_cmds, 4),
        "repeated_cmd_calls": repeated,
        "top_repeated_cmds": [{"cmd": k, "n": v} for k, v in cmd_counts.most_common(4) if v > 1],
        "output_tokens": out_tokens,
        "tokens": tokens,
        "tokens_total": tok_total(tokens),
        "est_cost": tok_cost(tokens),
        "wp_calls": dict(wp_calls),
        "agent": agent,
        "block_samples": block_samples,
    }


# A Codex shell call arrives in the rollout as a `custom_tool_call` named `exec`, whose `input` is a
# JS snippet calling `tools.exec_command({"cmd": "...", ...})`. The command is the only field this
# reader needs, and pulling it with a regex avoids depending on the snippet staying one statement.
CODEX_EXEC_CMD_RE = re.compile(r'"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"')


def _codex_text(output):
    """A tool output, which is a plain string on function calls and a content list on exec calls."""
    if isinstance(output, str):
        return output
    if isinstance(output, list):
        return "\n".join(c.get("text", "") for c in output
                         if isinstance(c, dict) and isinstance(c.get("text"), str))
    return ""


def _scan_codex_session(repo, path, since, tool_hist, blocked_rules, ret=None, ct=None):
    """The Codex twin of _scan_session, producing the identical session dict.

    Deliberately the same counters, so `totals_by_harness` is a like-for-like comparison rather
    than two metrics that merely share names. The differences are all in the wire format:

      * tool calls are `response_item` payloads — `custom_tool_call` (the `exec` shell tool) and
        `function_call` (namespaced tools like `collaboration.spawn_agent`), correlated to their
        outputs by `call_id` rather than by Claude's `tool_use_id`;
      * there is no `Read`/`Write`/`Edit` tool. A read is a shell `sed -n`/`cat`, and an edit is
        `apply_patch` — which is why the mutation test below looks at the COMMAND, not the tool
        name, or every Codex session would look like it never edited anything and every build
        would be scored redundant;
      * tool names are prefixed `codex:` in the histogram so the two harnesses' tools cannot be
        silently summed into one bar.
    """
    first = last = prev = None
    active_seconds = 0.0
    pending = {}
    tool_seconds = build_seconds = blocked_seconds = 0.0
    builds = redundant_builds = blocked_calls = log_read_calls = error_calls = 0
    error_seconds = 0.0
    dirty = True
    cmd_counts = Counter()
    build_cmds = Counter()
    log_files = Counter()
    block_samples = []
    session_id = path.stem
    tokens = tok_new()
    wp_calls = Counter()
    # Codex has no Agent tool and no `isApiErrorMessage`, so REVIEWER and CLAUDE_OUTAGE are
    # structurally unmeasurable here and stay empty rather than being guessed at from prose. Its
    # HUMAN boundary is a `message`/`role=user` payload, the same fact in a different wire format.
    ct_iv = {"HUMAN": [], "REVIEWER": [], "WEBPIECES_TOOLING": [], "CLAUDE_OUTAGE": []}
    ct_marks = []

    try:
        fh = path.open(errors="replace")
    except OSError:
        return None

    with fh:
        for line in fh:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                row = json.loads(line)
            except Exception:
                continue
            ts = parse_ts(row.get("timestamp"))
            if ts and not in_window(ts):
                continue
            if ts and ts < since:
                continue
            prior = prev
            if ts:
                first = ts if first is None else min(first, ts)
                last = ts if last is None else max(last, ts)
                if prev is not None:
                    gap = (ts - prev).total_seconds()
                    if 0 < gap <= 300:
                        active_seconds += gap
                prev = ts

            payload = row.get("payload") or {}
            # Codex records exact usage on its own `token_usage_record` rows, not on assistant
            # turns. Field names differ from Claude's and the mapping matters: `input_tokens` is
            # the TOTAL including the cached prefix, so the fresh-input figure is the difference.
            if row.get("type") == "token_usage_record" and isinstance(payload, dict):
                if not in_token_window(ts):
                    continue
                u = payload.get("usage") or {}
                cached = u.get("cached_input_tokens", 0) or 0
                tokens["input"] += max(0, (u.get("input_tokens", 0) or 0) - cached)
                tokens["cache_read"] += cached
                tokens["cache_write"] += u.get("cache_write_input_tokens", 0) or 0
                tokens["output"] += u.get("output_tokens", 0) or 0
                tokens["api_calls"] += 1
                continue
            if row.get("type") != "response_item" or not isinstance(payload, dict):
                continue
            kind = payload.get("type")

            if (ct is not None and ts and prior is not None and kind == "message"
                    and payload.get("role") == "user"):
                ct_iv["HUMAN"].append((prior.timestamp(), ts.timestamp()))

            if kind in ("custom_tool_call", "function_call"):
                ns = payload.get("namespace") or ""
                name = (ns + payload.get("name", "?")) if ns else payload.get("name", "?")
                tool_hist["codex:" + name] += 1
                if kind == "custom_tool_call":
                    m = CODEX_EXEC_CMD_RE.search(payload.get("input") or "")
                    cmd = m.group(1).encode().decode("unicode_escape") if m else ""
                else:
                    cmd = payload.get("arguments") or ""
                cmd_counts[cmd.strip()[:200]] += 1
                wp_calls.update(wp_invocations(cmd))
                pending[payload.get("call_id")] = (ts, name, cmd)

                if ct is not None and ts:
                    st = _ct_marker(cmd)
                    if st:
                        ct_marks.append({"ts": ts.timestamp(), "stage": st, "session": session_id})
                    if CT_COMMIT_RE.search(cmd):
                        ct_marks.append({"ts": ts.timestamp(), "stage": "commit",
                                         "session": session_id})

                if BUILD_RE.search(cmd):
                    builds += 1
                    build_cmds[cmd.strip()[:120]] += 1
                    if not dirty:
                        redundant_builds += 1
                    dirty = False
                elif "apply_patch" in cmd or MUTATE_BASH_RE.search(cmd):
                    dirty = True
                m = LOGREAD_RE.search(cmd)
                if m:
                    log_read_calls += 1
                    log_files[m.group(2)] += 1

            elif kind in ("custom_tool_call_output", "function_call_output"):
                started, name, cmd = pending.pop(payload.get("call_id"), (None, "?", ""))
                dur = (ts - started).total_seconds() if (ts and started) else 0.0
                dur = max(0.0, min(dur, 3600.0))
                tool_seconds += dur
                txt = _codex_text(payload.get("output"))
                rb_record(ret, repo.name, session_id, AI_CODEX, name, txt)
                if ct is not None and ts and started:
                    _ct_call(ct_iv, "Bash", cmd, started.timestamp(), ts.timestamp())
                # Codex has no `is_error` flag on the record, so a failed call is recognised the
                # same way a human would: the guard markers, or a non-zero exit the exec harness
                # prints. Anything less specific would count ordinary greps that found nothing.
                guard_hit = bool(BLOCK_MARK_RE.search(txt[:600]))
                errored = (not guard_hit) and bool(
                    re.search(r"exited with (?:code )?[1-9]|Exit code: [1-9]", txt[:600]))
                if guard_hit:
                    blocked_calls += 1
                    blocked_seconds += dur
                    marks = {m for m in BLOCK_MARK_RE.findall(txt[:600])
                             if not m.startswith(("❌", "Fix Option"))}
                    for m in (marks or {"unclassified"}):
                        blocked_rules[m] += 1
                    if len(block_samples) < 3:
                        block_samples.append({"tool": name, "cmd": cmd[:120],
                                              "excerpt": " ".join(txt.split())[:220]})
                elif errored:
                    error_calls += 1
                    error_seconds += dur
                if BUILD_RE.search(cmd or ""):
                    build_seconds += dur

    if first is None or last is None:
        return None
    _ct_close(ct, repo, session_id, AI_CODEX, first, last, ct_iv, ct_marks)
    avg_build = (build_seconds / builds) if builds else 0.0
    repeated = sum(n - 1 for n in cmd_counts.values() if n > 1)
    return {
        "repo": repo.name,
        "harness": AI_CODEX,
        "session": session_id,
        "transcript": str(path),
        "started": first.isoformat(),
        "wall_seconds": (last - first).total_seconds(),
        "active_seconds": round(active_seconds, 1),
        "tool_seconds": round(tool_seconds, 1),
        "build_seconds": round(build_seconds, 1),
        "redundant_build_seconds": round(avg_build * redundant_builds, 1),
        "blocked_seconds": round(blocked_seconds, 1),
        "builds": builds,
        "redundant_builds": redundant_builds,
        "blocked_calls": blocked_calls,
        "error_calls": error_calls,
        "error_seconds": round(error_seconds, 1),
        "log_read_calls": log_read_calls,
        "top_log_files": top(log_files, 4),
        "top_build_cmds": top(build_cmds, 4),
        "repeated_cmd_calls": repeated,
        "top_repeated_cmds": [{"cmd": k, "n": v} for k, v in cmd_counts.most_common(4) if v > 1],
        # Codex rollouts carry token counts on `token_usage_record` rows rather than on each
        # assistant turn — read above, so this is EXACT and comparable to the Claude column.
        "output_tokens": tokens["output"],
        "tokens": tokens,
        "tokens_total": tok_total(tokens),
        "est_cost": tok_cost(tokens),
        "wp_calls": dict(wp_calls),
        "agent": None,
        "block_samples": block_samples,
    }


# ---------------------------------------------------------------- waits

# A turn whose WHOLE command is one of these bought nothing: it exists to keep the agent alive.
# Named rather than inferred from length — `echo hi` and `echo "<a sentence>"` are real commands.
WAIT_NOOP_RE = re.compile(
    r'^\s*(?:echo\s+(?:\.{1,3}|(?:idle|ok|okay|waiting|wait|standby|still|alive|ping|pong|tick'
    r'|noop|nop|heartbeat|zzz)[a-z0-9_-]*)?|true|:|date(?:\s+-u)?(?:\s+\+[%\w:]+)?)\s*$', re.I)

# A status read. ONE is a legitimate snapshot; the 3rd identical one in a session is a spin.
WAIT_POLL_RE = re.compile(r'^\s*gh\s+(?:pr|run)\s+(?:checks|view|list)\b')

# The cure: the loop lives inside ONE call. Counting adoption is the whole point of this subcommand,
# and counting it by SUBSTRING is worthless — measured, a naive `wp-await` match over one 24h window
# returned 19 "adoptions" of which ZERO were uses: eleven were the agents BUILDING the command
# (greps, `vitest run await-reviews-command.spec.ts`, commit messages naming it) and the rest were
# setup. An adoption is the bin at a COMMAND POSITION, nowhere else.
WAIT_AWAIT_RE = re.compile(
    r'^(?:(?:pnpm|npx|bash|sh|exec)\s+)?'                       # optional runner, then the bin ITSELF
    r'(?:[\w./~$-]*/)?wp-await(?:\.sh|-reviews|-checks)?\b')

# Commands that merely NAME the bin. A segment whose first word is one of these is never a use, even
# when the bin appears at what looks like a command position inside its arguments.
WAIT_AWAIT_NOT_A_USE = re.compile(
    r'^\s*(?:grep|rg|ag|ack|find|cat|head|tail|sed|awk|less|ls|git|echo|printf|python3?|node'
    r'|vitest|jest|chmod|cp|mv|rm|diff|wc)\b')


def counts_as_await_use(cmd):
    """Is this command an INVOCATION of a wait command, rather than a mention of one?

    Deliberately STRICT: the command, once a leading `cd <dir> &&` is stripped, must BEGIN with the
    wait bin (optionally via pnpm/npx/bash/sh). Anything looser has been tried and failed twice on
    real data — a substring match scored 19/19 false positives, and splitting on newlines then
    scored 7/9, because a heredoc body and a multi-line script both look like a command sequence.
    Text after a heredoc marker is therefore cut off before matching, and newlines are never treated
    as command separators.
    """
    if not isinstance(cmd, str) or 'wp-await' not in cmd:
        return False
    head = re.split(r'<<-?\s*[\'"]?\w+', cmd, maxsplit=1)[0]   # drop heredoc bodies
    head = head.split('\n', 1)[0]                              # only the first physical line runs
    for seg in re.split(r'&&|\|\||[;|]', head):
        probe = seg.strip()
        probe = re.sub(r'^(?:\w+=\S+\s+)*', '', probe)          # leading VAR=... assignments
        if re.match(r'^cd\s+\S+$', probe):
            continue                                           # a bare `cd` prefix is not the command
        if not probe:
            continue
        if WAIT_AWAIT_RE.match(probe):
            return True
    return False


WAIT_POLL_REPEAT_THRESHOLD = 3


class WaitRow:
    """One session's waiting profile. Data-only (CLAUDE.md: classes, not dict literals)."""

    def __init__(self, repo, session, harness, agent_type):
        self.repo = repo
        self.session = session
        self.harness = harness
        self.agent_type = agent_type
        self.noop_turns = 0
        self.poll_turns = 0
        self.await_calls = 0
        self.noop_tokens = 0
        self.poll_tokens = 0
        self.total_tokens = 0
        self.commands = Counter()

    def as_dict(self):
        return {"repo": self.repo, "session": self.session, "harness": self.harness,
                "agent_type": self.agent_type, "noop_turns": self.noop_turns,
                "poll_turns": self.poll_turns, "await_calls": self.await_calls,
                "noop_tokens": self.noop_tokens, "poll_tokens": self.poll_tokens,
                "total_tokens": self.total_tokens,
                "top_commands": top(self.commands, 5)}


def audit_waits(repos, hours):
    """How much did WAITING cost, and is the cure being adopted?

    This is the follow-up metric for the `echo .` finding: 18.3% of all fleet tokens in the 24h to
    2026-09-07 went to turns whose only act was to keep the agent alive while it waited for CI or
    for its own subagents. Every such turn is a separate API call resending the whole conversation
    (~557k tokens measured), which is why a no-op turn costs the same as a real one.

    `await_calls` is the adoption counter. A run that waits SHOULD show await_calls > 0 and
    noop_turns == 0; the reverse is the defect. Compare windows before and after the fix landed —
    the ratio is the number that says whether it worked.
    """
    since = cutoff(hours)
    rows = {}
    poll_seen = Counter()

    def row_for(repo, session, harness, agent_type):
        key = (repo, session)
        if key not in rows:
            rows[key] = WaitRow(repo, session, harness, agent_type)
        return rows[key]

    for repo in repos:
        for d in transcript_dirs_for(repo):
            files = [(f, None) for f in d.glob("*.jsonl")]
            files += [(f, meta) for _sid, _aid, meta, f in subagent_files_for(repo, since)]
            for path, meta in files:
                try:
                    if datetime.fromtimestamp(path.stat().st_mtime, timezone.utc) < since:
                        continue
                except OSError:
                    continue
                agent_type = (meta or {}).get("agentType")
                row = row_for(repo.name, path.stem, AI_CLAUDE, agent_type)
                try:
                    fh = path.open(errors="replace")
                except OSError:
                    continue
                with fh:
                    for line in fh:
                        if not line.startswith("{"):
                            continue
                        try:
                            o = json.loads(line)
                        except Exception:
                            continue
                        ts = parse_ts(o.get("timestamp"))
                        if not in_token_window(ts):
                            continue
                        msg = o.get("message") or {}
                        u = msg.get("usage") or {}
                        if not u:
                            continue
                        tks = (u.get("input_tokens", 0) or 0) \
                            + (u.get("cache_creation_input_tokens", 0) or 0) \
                            + (u.get("cache_read_input_tokens", 0) or 0) \
                            + (u.get("output_tokens", 0) or 0)
                        row.total_tokens += tks
                        cmds = []
                        names = []
                        content = msg.get("content")
                        if isinstance(content, list):
                            for b in content:
                                if isinstance(b, dict) and b.get("type") == "tool_use":
                                    names.append(b.get("name"))
                                    cmds.append(str((b.get("input") or {}).get("command", "")))
                        if not cmds:
                            continue
                        for c in cmds:
                            if counts_as_await_use(c):
                                row.await_calls += 1
                        if names != ["Bash"] * len(names) or not names:
                            continue
                        one = cmds[0] if len(cmds) == 1 else ""
                        if one and WAIT_NOOP_RE.match(one):
                            row.noop_turns += 1
                            row.noop_tokens += tks
                            row.commands[one.strip()[:40]] += 1
                        elif one and WAIT_POLL_RE.match(one):
                            key = (path.stem, " ".join(one.split())[:80])
                            poll_seen[key] += 1
                            if poll_seen[key] >= WAIT_POLL_REPEAT_THRESHOLD:
                                row.poll_turns += 1
                                row.poll_tokens += tks
                                row.commands[one.strip()[:40]] += 1

    live = [r for r in rows.values() if r.total_tokens]
    fleet = sum(r.total_tokens for r in live) or 1
    noop = sum(r.noop_tokens for r in live)
    poll = sum(r.poll_tokens for r in live)
    waiting = noop + poll
    awaits = sum(r.await_calls for r in live)
    spinners = [r for r in live if r.noop_turns or r.poll_turns]
    adopters = [r for r in live if r.await_calls]

    cmds = Counter()
    for r in live:
        cmds.update(r.commands)

    return {
        "window_hours": hours,
        "law": "polling is fine; ONE API CALL PER POLL is not. A no-op turn costs the same as a "
               "real one (~557k tokens measured) because every call resends the conversation.",
        "sessions_scanned": len(live),
        "fleet_tokens": fleet,
        "noop_tokens": noop,
        "poll_tokens": poll,
        "waiting_tokens": waiting,
        "waiting_pct_of_tokens": round(100.0 * waiting / fleet, 2),
        "noop_pct_of_tokens": round(100.0 * noop / fleet, 2),
        "noop_turns": sum(r.noop_turns for r in live),
        "poll_turns": sum(r.poll_turns for r in live),
        "wp_await_calls": awaits,
        "runs_that_spun": len(spinners),
        "runs_that_used_wp_await": len(adopters),
        "adoption": "%d of %d waiting runs used wp-await" % (
            len(adopters), len(adopters) + len(spinners)) if (adopters or spinners)
            else "no run waited in this window",
        "verdict_note": "A waiting run SHOULD show await_calls > 0 and noop_turns == 0. Compare "
                        "this window against one before the fix landed; the ratio is the answer.",
        "top_wait_commands": top(cmds, 12),
        "worst_runs": sorted((r.as_dict() for r in spinners),
                             key=lambda r: -(r["noop_tokens"] + r["poll_tokens"]))[:12],
    }


# ---------------------------------------------------------------- skew

PIN_RE = re.compile(r"@webpieces/nx-webpieces-rules['\"]?\s*:\s*['\"]?\^?([0-9][\w.-]*)")


def _pin_of(repo: Path):
    pins = {}
    ws = repo / "pnpm-workspace.yaml"
    if ws.is_file():
        m = PIN_RE.search(ws.read_text(errors="replace"))
        if m:
            pins["pnpm-workspace.yaml"] = m.group(1)
    pkg = repo / "package.json"
    if pkg.is_file():
        try:
            j = json.loads(pkg.read_text(errors="replace"))
            for block in ("dependencies", "devDependencies"):
                v = (j.get(block) or {}).get("@webpieces/nx-webpieces-rules")
                if v:
                    pins[f"package.json:{block}"] = v
        except Exception:
            pass
    return pins


def _installed_of(root: Path):
    p = root / "node_modules" / "@webpieces" / "nx-webpieces-rules" / "package.json"
    if p.is_file():
        try:
            return json.loads(p.read_text(errors="replace")).get("version")
        except Exception:
            return "unreadable"
    return None


def audit_skew(repos, check_npm=True):
    latest = None
    if check_npm:
        try:
            latest = subprocess.run(
                ["npm", "view", "@webpieces/nx-webpieces-rules", "version"],
                capture_output=True, text=True, timeout=60,
            ).stdout.strip() or None
        except Exception:
            latest = None

    rows, findings = [], []
    for repo in repos:
        pins = _pin_of(repo)
        installed = _installed_of(repo)
        try:
            wt = subprocess.run(["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                                capture_output=True, text=True, timeout=30).stdout
            trees = [l.split(" ", 1)[1] for l in wt.splitlines() if l.startswith("worktree ")]
        except Exception:
            trees = [str(repo)]
        try:
            behind = subprocess.run(
                ["git", "-C", str(repo), "rev-list", "--count", "HEAD..origin/main"],
                capture_output=True, text=True, timeout=30).stdout.strip()
        except Exception:
            behind = "?"
        row = {
            "repo": str(repo),
            "pins": pins,
            "installed_primary": installed,
            "commits_behind_origin_main": behind,
            "worktree_installs": {t: _installed_of(Path(t)) for t in trees if Path(t) != repo},
        }
        rows.append(row)

        # "catalog:" / "workspace:*" are indirections, not versions — the real pin
        # is the catalog entry in pnpm-workspace.yaml, already captured above.
        pinvals = {v.lstrip("^~") for v in pins.values()
                   if re.match(r"^[\^~]?\d", v)}
        if installed and pinvals and installed not in pinvals:
            findings.append({"severity": "MAJOR", "repo": repo.name,
                             "what": "installed @webpieces != pinned",
                             "detail": f"installed {installed}, pinned {sorted(pinvals)} — "
                                       f"pnpm install has not been run for the current pin"})
        for t, v in row["worktree_installs"].items():
            if v and installed and v != installed:
                findings.append({"severity": "MAJOR", "repo": repo.name,
                                 "what": "worktree governed by a different release than the primary tree",
                                 "detail": f"{t} has {v}, primary has {installed} — guards BLOCK on trinary-version-skew"})
        if latest and installed and installed != latest:
            findings.append({"severity": "MINOR", "repo": repo.name,
                             "what": "behind latest published @webpieces",
                             "detail": f"installed {installed}, npm latest {latest}"})
    return {"npm_latest": latest, "rows": rows, "findings": findings}


# ---------------------------------------------------------------- doc drift

PATHISH = re.compile(r"`([^`\n]{3,120})`")
SKIP_CHARS = set("<>*{}$|?()[]")


NEGATED = re.compile(r"(does not exist|doesn't exist|never|not a lookup|no longer|does not resolve"
                     r"|silently greps nothing|is wrong|instead of)", re.I)


def _candidate_paths(text):
    lines = text.splitlines()
    for m in PATHISH.finditer(text):
        tok = m.group(1).strip()
        # A doc may name a path precisely to say it is NOT there ("a relative
        # `.webpieces/build.log` in the worktree does not exist at all"). Flagging that
        # as drift punishes the doc for being correct — check the surrounding sentence.
        line_no = text.count("\n", 0, m.start())
        window = " ".join(lines[max(0, line_no - 1):line_no + 2])
        if NEGATED.search(window):
            continue
        if any(c in tok for c in SKIP_CHARS) or " " in tok:
            continue
        if not ("/" in tok or tok.startswith(".")):
            continue
        if tok.startswith(("http", "@", "-")) or tok.endswith("/"):
            continue
        # a bare extension (".ts", ".spec.ts") is prose, not a path
        if "/" not in tok and not tok.startswith(".webpieces"):
            continue
        yield tok


EXCLUDE_DIR = re.compile(r"/(node_modules|dist|\.git|worktrees)/")
LOGCLAIM_RE = re.compile(r"`?([\w./$~{}-]*build\.log[\w.]*)`?")


def _docs_of(repo: Path):
    docs = [repo / "CLAUDE.md"]
    docs += sorted((repo / ".webpieces" / "instruct-ai").glob("*.md"))
    docs += [d for d in sorted((repo / ".claude").rglob("*.md"))
             if not EXCLUDE_DIR.search(str(d))]
    return [d for d in docs if d.is_file()]


def _origin_main_tree(repo: Path):
    """Files tracked on origin/main, and a reader for their content.

    Auditing the WORKING TREE reports problems that main already fixed — the exact
    "reading a stale main" failure the guards exist to prevent. Tracked docs are read
    from origin/main; untracked ones (.webpieces/instruct-ai is generated per release)
    fall back to disk.
    """
    try:
        out = subprocess.run(["git", "-C", str(repo), "ls-tree", "-r", "--name-only", "origin/main"],
                             capture_output=True, text=True, timeout=60)
        files = set(out.stdout.splitlines()) if out.returncode == 0 else set()
    except Exception:
        files = set()
    try:
        behind = subprocess.run(["git", "-C", str(repo), "rev-list", "--count", "HEAD..origin/main"],
                                capture_output=True, text=True, timeout=30).stdout.strip()
    except Exception:
        behind = "?"
    return files, behind


def _read_doc(repo: Path, doc: Path, tracked: set):
    rel = str(doc.relative_to(repo)) if str(doc).startswith(str(repo)) else None
    if rel and rel in tracked:
        try:
            out = subprocess.run(["git", "-C", str(repo), "show", f"origin/main:{rel}"],
                                 capture_output=True, text=True, timeout=30)
            if out.returncode == 0:
                return out.stdout, "origin/main"
        except Exception:
            pass
    try:
        return doc.read_text(errors="replace"), "worktree"
    except OSError:
        return "", "unreadable"


def audit_docdrift(repos):
    findings, log_claims = [], []
    scanned = 0
    roots = config_roots()
    user_docs = []
    for root in roots:
        user_docs.append(root / "CLAUDE.md")
        user_docs += sorted((root / "skills").rglob("SKILL.md"))

    def is_user_doc(doc):
        return any(Path(doc) == r or r in Path(doc).parents for r in roots)

    # A user-level doc (<config root>/**) is repo-agnostic: scanning it once per repo would
    # report the same relative path N times. Judge those separately, at the end.
    user_missing = defaultdict(set)
    doc_sources = {}
    for repo in repos:
        tracked, behind = _origin_main_tree(repo)
        doc_sources[repo.name] = {"behind_origin_main": behind, "tracked_docs_read_from": "origin/main"}
        docs = _docs_of(repo)
        # where build logs ACTUALLY are, in this tree and every worktree
        actual = []
        try:
            wtout = subprocess.run(["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                                   capture_output=True, text=True, timeout=30).stdout
            trees = [Path(l.split(" ", 1)[1]) for l in wtout.splitlines() if l.startswith("worktree ")]
        except Exception:
            trees = [repo]
        for t in trees:
            for cand in (t / ".webpieces").glob("build.log*"):
                actual.append(str(cand))
        # A worktree's logs are ARCHIVED under .webpieces/worktrees/<agent>/logs*/ once its PR is
        # posted or it is reaped (#1530) — and older releases wrote build.log at
        # .webpieces/worktrees/<agent>/ — neither is a git worktree path the list above sees.
        for t in trees:
            for cand in (t / ".webpieces" / "logs").glob("build.log*"):
                actual.append(str(cand))
        for pattern in ("*/build.log*", "*/logs*/build.log*"):
            for cand in (repo / ".webpieces" / "worktrees").glob(pattern):
                actual.append(str(cand))

        claimed = Counter()
        for doc in docs:
            scanned += 1
            text, src = _read_doc(repo, doc, tracked)
            if not text:
                continue
            for m in LOGCLAIM_RE.finditer(text):
                tok = m.group(1)
                if tok and not tok.startswith(("<", "$")):
                    claimed[tok] += 1

            missing = []
            for tok in set(_candidate_paths(text)):
                cand = tok[2:] if tok.startswith("./") else tok
                # `~/...` is a real, resolvable path — the machine-global build ledger
                # (`~/.webpieces/builds.log`) is named by every repo's buildlog doc, and
                # without this expansion every one of them reads as doc drift.
                if (repo / cand).exists() or Path(cand).exists() or cand in tracked \
                        or Path(os.path.expanduser(cand)).exists():
                    continue
                if re.search(r"\.(log|json|md|ts|js|yaml|yml|html|sh|txt)$", cand) or cand.startswith(".webpieces/"):
                    missing.append(cand)
            if missing and is_user_doc(doc):
                for m in missing:
                    user_missing[str(doc)].add(m)
                continue
            if missing:
                agent_nav = [m for m in missing
                             if m.startswith((".webpieces/", ".claude/")) or m.endswith(".log")]
                findings.append({
                    "severity": "MAJOR" if agent_nav else "MINOR",
                    "repo": repo.name,
                    "doc": str(doc),
                    "paths_named_but_absent": sorted(agent_nav or missing)[:20],
                    "why": "An agent following this doc will read a path that does not exist."
                           if agent_nav else "Doc names a file that is missing or is relative to another root.",
                })

        unresolvable = sorted(
            t for t in claimed
            if not any(a.endswith(t.lstrip("./")) for a in actual)
            and not (repo / t.lstrip("./")).exists()
        )
        log_claims.append({
            "repo": repo.name,
            "build_logs_on_disk": actual,
            "paths_named_in_docs": sorted(claimed),
            "named_but_resolvable_to_nothing": unresolvable,
        })
        if unresolvable and actual:
            findings.append({
                "severity": "MAJOR",
                "repo": repo.name,
                "doc": "(build.log path claims across CLAUDE.md / instruct-ai / skills)",
                "paths_named_but_absent": unresolvable[:10],
                "why": f"Docs send the agent to a build log that is not there; the real ones are {actual[:4]}. "
                       f"This is the read-the-wrong-log failure mode: the agent re-runs the build instead.",
            })

    for doc in user_docs:
        if not doc.is_file():
            continue
        scanned += 1
        try:
            text = doc.read_text(errors="replace")
        except OSError:
            continue
        absent_everywhere = []
        for tok in set(_candidate_paths(text)):
            cand = tok[2:] if tok.startswith("./") else tok
            if not (re.search(r"\.(log|json|md|ts|js|yaml|yml|html|sh|txt)$", cand)
                    or cand.startswith(".webpieces/")):
                continue
            if Path(cand).exists() or any((r / cand).exists() for r in repos):
                continue
            absent_everywhere.append(cand)
        if absent_everywhere:
            findings.append({
                "severity": "MINOR",
                "repo": "(user-level)",
                "doc": str(doc),
                "paths_named_but_absent": sorted(absent_everywhere)[:20],
                "why": "Named in a user-level doc and present in none of the audited repos. "
                       "Repo-agnostic docs legitimately name paths that only some trees have — "
                       "confirm before treating as drift.",
            })

    findings.sort(key=lambda f: 0 if f["severity"] == "MAJOR" else 1)
    return {"docs_scanned": scanned, "doc_sources": doc_sources,
            "build_log_claims": log_claims, "findings": findings}


# ---------------------------------------------------------------- matrix conformance

MATRIX_FILES = {
    "L2": "webpieces.branch-state-matrix.md",
    "L0": "webpieces.guard-matrix.md",
    # L1 has its own matrix and always did. Omitting it here did not report "L1 is undocumented" —
    # it reported the OPPOSITE of the truth, "a layer emitting row numbers no matrix defines", on
    # every repo at once. A layer missing from this dict is indistinguishable from a layer with no
    # matrix, so ADD the layer here before believing that finding about it.
    "L1": "webpieces.location-matrix.md",
}
ACT_RE = re.compile(r"\b(allow|block|exempt|pass|deny)\b", re.I)
# decision token in the logs -> family
DECISION_FAMILY = {
    "ALLOW": "allow", "ALLOW_EXEMPT": "exempt", "ALLOW_FAIL_OPEN": "failopen",
    "BLOCK_AI_CURE": "block", "BLOCK": "block", "DENY": "block",
    "PASS-BIN-ALLOW": "allow", "PASS": "allow",
}


def _parse_md_tables(path: Path):
    """The CANONICAL numbered table of a matrix doc.

    These docs hold SEVERAL numbered tables — the normative one (`# | tools | state | act |
    cure`) and later illustrative ones (`# | what you SEE | ... | verdict | Fix`) that reuse the
    same row numbers for different content. Merging them silently invents thousands of
    mismatches, so parse each table separately and return only the normative one.
    """
    tables = []
    if not path.is_file():
        return {}
    header, cur = None, {}
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("|"):
            if cur:
                tables.append((header, cur))
                header, cur = None, {}
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if not cells:
            continue
        if set(cells[0]) <= {"-", ":"} and cells[0]:
            continue
        if cells[0] in ("#", "code"):
            if cur:
                tables.append((header, cur))
            header, cur = [c.lower() for c in cells], {}
            continue
        if header is None or not re.match(r"^\d+$", cells[0]):
            continue
        rec = dict(zip(header, cells))
        act = ""
        for key in ("act", "outcome", "verdict"):
            if rec.get(key):
                m = ACT_RE.search(rec[key])
                if m:
                    act = m.group(1).lower()
                    break
        cur[int(cells[0])] = {
            "act": act,
            "cure": (rec.get("cure") or rec.get("fix") or "").strip("` "),
            "state": (rec.get("state") or rec.get("what you see (exact symptom)") or "")[:120],
        }
    if cur:
        tables.append((header, cur))
    if not tables:
        return {}
    # normative table = the one with an explicit "act" column; else the largest.
    for hdr, tbl in tables:
        if hdr and "act" in hdr:
            return tbl
    for hdr, tbl in tables:
        if hdr and "outcome" in hdr:
            return tbl
    return max((t for _h, t in tables), key=len)


def _parse_fault_codes(path: Path):
    codes = set()
    if not path.is_file():
        return codes
    for line in path.read_text(errors="replace").splitlines():
        if not line.strip().startswith("|"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if cells and re.match(r"^`[A-Z]`$", cells[0]):
            codes.add(cells[0].strip("`"))
    return codes


def audit_matrix(repos, hours):
    since = cutoff(hours)
    out = {"window_hours": hours, "per_repo": {}, "findings": []}

    for repo in repos:
        instruct = repo / ".webpieces" / "instruct-ai"
        matrices = {layer: _parse_md_tables(instruct / fn) for layer, fn in MATRIX_FILES.items()}
        fault_codes = _parse_fault_codes(instruct / MATRIX_FILES["L0"])
        if not any(matrices.values()):
            continue

        rows_seen = defaultdict(Counter)      # layer -> row -> n
        mismatches = Counter()
        cure_mismatch = Counter()
        unknown_rows = Counter()
        unknown_faults = Counter()
        layers_without_matrix = Counter()
        samples = []

        for subdir in ("L1-location", "L2-decisions"):
            seen_dedupe = {}
            for f, ts, fields in iter_guard_rows(repo, subdir, since):
                if len(fields) < 3:
                    continue
                meta = kv(fields)
                layer = meta.get("layer", "")
                row = meta.get("row", "")
                decision = fields[1]
                cmd = fields[3] if len(fields) > 3 else ""
                rule = fields[5] if len(fields) > 5 else "-"
                key = (decision, rule, cmd, layer, row)
                prev = seen_dedupe.get(key)
                if prev is not None and abs((ts - prev).total_seconds()) <= 3:
                    seen_dedupe[key] = ts
                    continue
                seen_dedupe[key] = ts

                if not row.isdigit():
                    continue
                rownum = int(row)
                rows_seen[layer][rownum] += 1
                fault = meta.get("fault", "-")
                if fault not in ("-", "") and fault_codes and fault not in fault_codes:
                    unknown_faults[f"{fault} (layer {layer})"] += 1

                table = matrices.get(layer) or {}
                if not table:
                    layers_without_matrix[layer] += 1
                    continue
                spec = table.get(rownum)
                if spec is None:
                    unknown_rows[f"{layer} row {rownum}"] += 1
                    continue
                fam = DECISION_FAMILY.get(decision, decision.lower())
                want = spec["act"]
                want = "allow" if want == "pass" else want
                if want and fam != want and not (want == "allow" and fam in ("exempt", "failopen")):
                    mismatches[f"{layer} row {rownum}: matrix says {want}, log says {decision}"] += 1
                    if len(samples) < 6:
                        samples.append({"layer": layer, "row": rownum, "matrix_act": want,
                                        "logged": decision, "rule": rule,
                                        "state": spec["state"], "cmd": cmd[:120],
                                        "ts": ts.isoformat()})
                logged_cure = meta.get("cure", "-")
                if (spec["cure"] and logged_cure not in ("-", "")
                        and spec["cure"].split()[0] not in logged_cure):
                    cure_mismatch[f"{layer} row {rownum}: matrix '{spec['cure'][:60]}' vs log '{logged_cure[:60]}'"] += 1

        exercised = {layer: sorted(c) for layer, c in rows_seen.items()}
        never = {layer: sorted(set(tbl) - set(rows_seen.get(layer, {})))
                 for layer, tbl in matrices.items() if tbl}
        out["per_repo"][repo.name] = {
            "matrix_rows_parsed": {k: len(v) for k, v in matrices.items()},
            "fault_codes_documented": sorted(fault_codes),
            "rows_exercised": exercised,
            "rows_never_exercised": never,
            "decision_vs_matrix_mismatch": top(mismatches, 8),
            "rows_logged_not_in_matrix": top(unknown_rows, 8),
            "fault_codes_not_in_matrix": top(unknown_faults, 8),
            "cure_text_mismatch": top(cure_mismatch, 6),
            "layers_logged_without_a_matrix_table": top(layers_without_matrix, 6),
        }
        if layers_without_matrix:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "a guard layer emits row numbers but has no matrix table to look them up in",
                "detail": "Rows are cited in the logs for this layer, but no instruct-ai matrix "
                          "defines them — the cited row is unlookupable for a human or an agent.",
                "counts": top(layers_without_matrix, 6),
            })
        if mismatches:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "guard decision disagrees with the matrix row it cites",
                "detail": "The log says the guard landed on row N, but the matrix says row N should "
                          "produce a different verdict. Either the matrix is stale or the guard is "
                          "misrouting — both make the documented behaviour unreliable.",
                "samples": samples[:6], "counts": top(mismatches, 6),
            })
        if unknown_rows:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "guard logged a row number the matrix does not define",
                "detail": "An agent that looks up the cited row finds nothing.",
                "counts": top(unknown_rows, 6),
            })
        if unknown_faults:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "fault code emitted but not documented in the guard matrix",
                "counts": top(unknown_faults, 6),
            })
        if cure_mismatch:
            out["findings"].append({
                "severity": "MINOR", "repo": repo.name,
                "what": "cure text in the log differs from the matrix cure for that row",
                "counts": top(cure_mismatch, 6),
            })
    return out


# ---------------------------------------------------------------- 3-point merges

MERGE_STUCK_HOURS = 24
# #1535 (webpieces 0.4.1048): `wp-land-pr` now promotes staged/ -> merged/ INSIDE an archived
# worktree merge-info. A staged dir archived BEFORE that release can never be promoted, so it is
# legacy (counted as merged, never judged stuck); one archived after it is judged like the primary's.
ARCHIVE_PROMOTED_SINCE = datetime(2026, 12, 10, 5, 12, tzinfo=timezone.utc)


def merge_info_dirs(repo: Path):
    """`(dir, archived)` for every `merge-info/` of this repo: the primary's, then each ARCHIVED one.

    #1530: a worktree's `merge-info/` is MOVED at the end of `wp-finish-upsert-pr` into
    `<primary>/.webpieces/worktrees/<name>/merge-info/` (a collision lands beside it as
    `merge-info-<iso>/`). Reading only the primary missed every worktree's merges.
    """
    out = [(repo / ".webpieces" / "merge-info", False)]
    wt = repo / ".webpieces" / "worktrees"
    if wt.is_dir():
        try:
            out += [(d, True) for d in sorted(wt.glob("*/merge-info*")) if d.is_dir()]
        except OSError:
            pass
    return out


def _legacy_archived_staged(mi: Path, branch: str) -> bool:
    """True when an archived `staged/<branch>` predates #1535, so no `wp-land-pr` can promote it."""
    try:
        mtime = (mi / "staged" / branch).stat().st_mtime
    except OSError:
        return True
    return datetime.fromtimestamp(mtime, timezone.utc) < ARCHIVE_PROMOTED_SINCE


def branch_mutation_logs(repo: Path):
    """The primary's `branch-mutations.log`, each live worktree's, and each archived one."""
    cands = [d / "branch-mutations.log" for d in
             [repo / ".webpieces" / "logs"]
             + [t / ".webpieces" / "logs" for t in live_worktrees(repo)]]
    wt = repo / ".webpieces" / "worktrees"
    if wt.is_dir():
        try:
            cands += sorted(wt.glob("*/logs*/branch-mutations.log"))
        except OSError:
            pass
    return _dedup_paths([f for f in cands if f.is_file()])


def audit_merges(repos, hours):
    since = cutoff(hours)
    out = {"window_hours": hours, "per_repo": {}, "findings": []}

    for repo in repos:
        remerged, conflicted, threeway = [], [], []
        stuck, orphan_dirs = [], []
        seen = set()
        merged_n = staged_n = 0
        index_present = False
        archived_dirs = 0
        for mi, archived in merge_info_dirs(repo):
            idx_path = mi / "index.json"
            idx = {}
            if idx_path.is_file():
                index_present = True
                archived_dirs += 1 if archived else 0
                try:
                    idx = json.loads(idx_path.read_text(errors="replace"))
                except Exception:
                    idx = {}
            where = "archive:" + mi.parent.name if archived else "primary"

            for bucket in ("merged", "staged"):
                for branch, rec in (idx.get(bucket) or {}).items():
                    if (bucket, branch) in seen:
                        continue
                    seen.add((bucket, branch))
                    if bucket == "merged" or (archived and _legacy_archived_staged(mi, branch)):
                        merged_n += 1     # archived before #1535: posted, never promotable
                    else:
                        staged_n += 1
                    merges = rec.get("merges") or []
                    n = max([m.get("n", 1) for m in merges], default=0)
                    confs = sorted({c for m in merges for c in (m.get("conflicts") or [])})
                    if n >= 2:
                        remerged.append({"bucket": bucket, "branch": branch, "merge_rounds": n,
                                         "pr": rec.get("pr"), "where": where})
                    if confs:
                        conflicted.append({"bucket": bucket, "branch": branch,
                                           "conflict_files": confs[:8], "pr": rec.get("pr"),
                                           "where": where})
                    if any(m.get("threeWay") for m in merges):
                        threeway.append({"bucket": bucket, "branch": branch, "pr": rec.get("pr"),
                                         "where": where})

            # An ARCHIVED staged dir is judged like the primary's, because `wp-land-pr` promotes it
            # to merged/ inside the archive (#1535) - except one archived before that release,
            # which nothing can promote any more (see ARCHIVE_PROMOTED_SINCE).
            # A staged DIR is only a stuck merge if index.json still tracks it as staged.
            # Dirs with no index entry are finished-merge litter — noisy, not broken.
            tracked_staged = set((idx.get("staged") or {}).keys())
            staged_dir = mi / "staged"
            if staged_dir.is_dir():
                for d in staged_dir.iterdir():
                    if not d.is_dir():
                        continue
                    try:
                        age_h = (datetime.now(timezone.utc)
                                 - datetime.fromtimestamp(d.stat().st_mtime, timezone.utc)
                                 ).total_seconds() / 3600
                    except OSError:
                        continue
                    if archived and _legacy_archived_staged(mi, d.name):
                        continue
                    if d.name in tracked_staged:
                        if age_h >= MERGE_STUCK_HOURS:
                            stuck.append({"branch": d.name, "age_hours": round(age_h, 1),
                                          "where": where})
                    else:
                        orphan_dirs.append({"branch": d.name, "age_hours": round(age_h, 1)})

        # branch-mutations.log: conflicts that never reached FINALIZE. Judged PER LOG FILE — one
        # tree's FINALIZE says nothing about another tree's CONFLICT.
        outcomes = Counter()
        unresolved = []
        seen_lines = set()
        for log in branch_mutation_logs(repo):
            all_evs = []
            for line in log.read_text(errors="replace").splitlines():
                if line in seen_lines:
                    continue
                seen_lines.add(line)
                fields = tsv(line)
                if len(fields) < 3:
                    continue
                ts = row_ts(fields[0])
                if ts is None or ts < since:
                    continue
                tool, ev = fields[1], fields[2]
                outcomes[f"{tool} {ev}"] += 1
                all_evs.append((ts, tool, ev, line))
            # CONFLICT rows have no branch= field, so per-branch grouping cannot see the
            # FINALIZE that resolves them. Judge chronologically: is the LAST conflict
            # followed by any finalize at all?
            all_evs.sort(key=lambda e: e[0])
            conflicts = [e for e in all_evs if e[2] == "CONFLICT"]
            if conflicts:
                last_conf = conflicts[-1]
                after = [e for e in all_evs if e[0] > last_conf[0] and e[2] in ("FINALIZE", "END")]
                if not any(e[2] == "FINALIZE" for e in after):
                    unresolved.append({"at": last_conf[0].isoformat(), "log": str(log),
                                       "detail": last_conf[3][:200],
                                       "events_after": [e[2] for e in after][:5]})

        out["per_repo"][repo.name] = {
            "index_present": index_present,
            "archived_merge_info_dirs": archived_dirs,
            "merged_branches": merged_n,
            "staged_branches": staged_n,
            "branches_merged_more_than_once": remerged[:10],
            "merges_with_conflicts": conflicted[:10],
            "three_way_merges": threeway[:10],
            "staged_but_never_finalized": stuck[:10],
            "orphan_staged_dirs_not_in_index": orphan_dirs[:10],
            "conflict_without_finalize": unresolved[:10],
            "mutation_events": dict(outcomes),
        }
        if stuck:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": f"staged 3-point merge never finalized (>{MERGE_STUCK_HOURS}h)",
                "detail": "wp-start-upsert-pr staged a merge that no wp-finish/review ever completed "
                          "(where=primary), or a posted worktree PR whose merge wp-land-pr never "
                          "promoted (where=archive:<name>: the PR was never landed). The branch keeps "
                          "drifting from main while guards treat it as mid-merge.",
                "items": stuck[:8],
            })
        if unresolved:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "CONFLICT logged with no FINALIZE after it",
                "detail": "The merge hit a conflict and the branch-mutation trail stops there.",
                "items": unresolved[:8],
            })
        heavy = [r for r in remerged if r["merge_rounds"] >= 3]
        if heavy:
            out["findings"].append({
                "severity": "MAJOR", "repo": repo.name,
                "what": "branches re-merged from main 3+ times",
                "detail": "Each 3-point update round is a full re-verify and re-review cycle. Two "
                          "rounds is normal for a long-lived branch; three or more is churn.",
                "items": heavy[:8],
            })
    return out


# ---------------------------------------------------------------- main


def resolve_repos(patterns):
    out = []
    for pat in patterns:
        p = Path(os.path.expanduser(pat))
        if (p / ".git").exists():
            out.append(p.resolve())
    return sorted(set(out))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["guards", "isolation", "transcripts", "parity", "skew", "waits",
                                    "docdrift", "matrix", "merges", "retbytes", "cycletime",
                                    "ab", "all"])
    ap.add_argument("--repos", nargs="+", required=True)
    ap.add_argument("--since", default=None,
                    help="window START, ISO-8601 UTC. Overrides --hours. Preferred for reports.")
    ap.add_argument("--until", default=None,
                    help="window END, ISO-8601 UTC. Defaults to now. Required to audit a CLOSED "
                         "period, otherwise the window runs on past the one you asked for.")
    ap.add_argument("--hours", type=float, default=168.0)
    ap.add_argument("--max-sessions", type=int, default=400)
    ap.add_argument("--no-npm", action="store_true")
    ab = ap.add_argument_group("ab", "the A/B report (#1529): two windows by date OR by cfg= stamp")
    ab.add_argument("--a-since", help="window A start, ISO-8601 UTC")
    ab.add_argument("--a-until", help="window A end, ISO-8601 UTC")
    ab.add_argument("--b-since", help="window B start, ISO-8601 UTC")
    ab.add_argument("--b-until", help="window B end, ISO-8601 UTC (default now)")
    ab.add_argument("--a-cfg", help="window A = tasks whose START carried this cfg= stamp, "
                                    "e.g. rounds:1,minFiles:4,agents:1")
    ab.add_argument("--b-cfg", help="window B = tasks whose START carried this cfg= stamp")
    args = ap.parse_args()

    global WINDOW_START, WINDOW_END

    def _iso(v):
        d = datetime.fromisoformat(v.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)

    if args.since:
        WINDOW_START = _iso(args.since)
    if args.until:
        WINDOW_END = _iso(args.until)

    ab_spec = None
    if args.cmd == "ab":
        if args.a_cfg or args.b_cfg:
            if not (args.a_cfg and args.b_cfg):
                ap.error("ab by cfg needs BOTH --a-cfg and --b-cfg")
            ab_spec = {"mode": "cfg", "a": args.a_cfg, "b": args.b_cfg}
        else:
            if not (args.a_since and args.a_until and args.b_since):
                ap.error("ab needs --a-since --a-until --b-since [--b-until], or --a-cfg --b-cfg")
            now = datetime.now(timezone.utc)
            a = (_iso(args.a_since), _iso(args.a_until))
            b = (_iso(args.b_since), _iso(args.b_until) if args.b_until else now)
            ab_spec = {"mode": "date", "a": a, "b": b}
            # The scan window is the union of the two; every task is then placed by its START.
            WINDOW_START = min(a[0], b[0])
            WINDOW_END = max(a[1], b[1])

    repos = resolve_repos(args.repos)
    if not repos:
        print(json.dumps({"error": "no git repos matched", "given": args.repos}))
        return 1

    res = {"repos": [str(r) for r in repos], "generated": datetime.now(timezone.utc).isoformat(),
           "window_start_utc": (WINDOW_START or cutoff(args.hours)).isoformat(),
           "window_end_utc": (WINDOW_END or datetime.now(timezone.utc)).isoformat(),
           # Which Claude config dirs were read — so "nothing found" can be told apart from
           # "scanned nothing" (issue #1439).
           "claude_config_roots": [str(r) for r in config_roots()],
           "claude_projects_dirs": [str(p) for p in projects_dirs()]}
    if args.cmd in ("guards", "all"):
        res["guards"] = audit_guards(repos, args.hours)
    if args.cmd in ("isolation", "all"):
        res["isolation"] = audit_isolation(repos, args.hours)
    # ONE transcript pass serves both `transcripts` and `retbytes`: the byte accounting is fed from
    # the same tool_result blocks the wasted-time scan already flattens.
    if args.cmd in ("transcripts", "retbytes", "cycletime", "all"):
        ret = rb_new() if args.cmd in ("retbytes", "all") else None
        ct = ct_new() if args.cmd in ("cycletime", "all") else None
        tr = audit_transcripts(repos, args.hours, args.max_sessions, ret, ct)
        if args.cmd in ("transcripts", "all"):
            res["transcripts"] = tr
        if ret is not None:
            res["retbytes"] = rb_report(ret, repos, args.hours)
        if ct is not None:
            res["cycletime"] = ct_report(ct, repos, args.hours)
    if args.cmd == "ab":
        ct = ct_new()
        audit_transcripts(repos, args.hours, args.max_sessions, None, ct)
        ct_add_work_phases(ct, repos, cutoff(args.hours))
        res["ab"] = ab_report(ct, ab_spec)
    if args.cmd in ("parity", "all"):
        res["codex_parity"] = audit_parity(repos, args.hours)
    if args.cmd in ("skew", "all"):
        res["skew"] = audit_skew(repos, check_npm=not args.no_npm)
    if args.cmd in ("docdrift", "all"):
        res["docdrift"] = audit_docdrift(repos)
    if args.cmd in ("matrix", "all"):
        res["matrix"] = audit_matrix(repos, args.hours)
    if args.cmd in ("waits", "all"):
        res["waits"] = audit_waits(repos, args.hours)
    if args.cmd in ("merges", "all"):
        res["merges"] = audit_merges(repos, args.hours)
    json.dump(res, sys.stdout, indent=1, default=str)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
