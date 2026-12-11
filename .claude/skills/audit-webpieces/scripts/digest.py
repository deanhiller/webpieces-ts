#!/usr/bin/env python3
"""
digest.py — turn wp_audit.py's raw JSON into a compact MAJOR-only digest.

  python3 digest.py <all.json>            # markdown skeleton to stdout
  python3 digest.py <all.json> --json     # same content as json

Thresholds below define what "MAJOR" means. Anything under them is counted but
not listed — the point of the audit is the few things worth acting on.
"""

import json
import sys
from pathlib import Path

# --- what counts as MAJOR ---------------------------------------------------
MIN_DEADLOCK_STREAK = 3        # consecutive blocks on one rule, one session
MIN_CURE_REPEATS = 4           # same cure prescribed N times => cure is not working
MIN_REDUNDANT_BUILDS = 3       # builds with no intervening edit, one session
MIN_BLOCKED_MINUTES = 10       # blocked-call wall time per repo
MIN_BLOCK_RATE = 0.03          # blocked calls / total guard decisions

# Below this many decisions a harness's rates are noise, and comparing them to the other harness's
# says more about the sample size than about the guards. Codex traffic starts at zero and grows,
# so without this floor its first handful of blocks would read as a catastrophic block rate and the
# comparison block would cry wolf on every early report.
MIN_DECISIONS_FOR_RATE = 40

HARNESSES = ("claude-code", "codex", "unknown")


def mins(sec):
    return round((sec or 0) / 60, 1)


def versions(raw):
    """Which @webpieces RELEASE governed each repo during the window.

    Findings from the guard logs and transcripts carry no version of their own, so this table is
    how they get attributed: a repo pinned two releases back produced its blocks under code that
    may already be fixed. Weight findings from repos on `npm_latest`; treat the rest as history.
    """
    sk = raw.get("skew") or {}
    rows = []
    for r in sk.get("rows", []):
        pins = {v for v in (r.get("pins") or {}).values() if v and v[0].isdigit() or (v and v[0] in "^~")}
        rows.append({
            "repo": Path(r["repo"]).name,
            "installed": r.get("installed_primary"),
            "pinned": sorted(pins) or None,
            "worktrees": sorted({v for v in (r.get("worktree_installs") or {}).values() if v}),
            "behind_main": r.get("commits_behind_origin_main"),
        })
    return {"npm_latest": sk.get("npm_latest"), "repos": rows}


def harness_compare(raw):
    """Claude vs Codex, side by side — block rate, cure loops, blocked minutes, parity holes.

    Two rules make this honest rather than alarming:

      * every threshold is applied PER HARNESS, against that harness's OWN denominator. A shared
        threshold would flag Codex as a regression purely for being new — its decision count is a
        rounding error next to Claude's, so any absolute count comparison is meaningless.
      * a harness under MIN_DECISIONS_FOR_RATE reports `low_sample` and gets no verdict at all,
        rather than a rate computed from six rows.

    `unknown` is carried through as a real column: those are rows written before the `ai=` field
    shipped, and hiding them would make the two named harnesses look like the whole picture.
    """
    g = raw.get("guards") or {}
    t = raw.get("transcripts") or {}
    par = raw.get("codex_parity") or {}
    by_ai = g.get("by_ai") or {}
    dec_by_ai = by_ai.get("decisions") or {}
    tot_by_h = t.get("totals_by_harness") or {}

    rows = {}
    for h in HARNESSES:
        dec = dec_by_ai.get(h) or {}
        total = sum(dec.values())
        blocked = sum(v for k, v in dec.items() if k.startswith(("BLOCK", "DENY")))
        tr = tot_by_h.get(h) or {}
        streaks = [s for s in g.get("deadlock_streaks", [])
                   if s.get("ai") == h and s["consecutive_blocks"] >= MIN_DEADLOCK_STREAK]
        churn = [c for c in g.get("cure_churn", [])
                 if c.get("ai") == h and c["times_prescribed"] >= MIN_CURE_REPEATS]
        low = total < MIN_DECISIONS_FOR_RATE
        rows[h] = {
            "guard_decisions": total,
            "blocked_decisions": blocked,
            "block_rate": (round(blocked / total, 4) if total else None),
            "low_sample": low,
            "deadlock_streaks": len(streaks),
            "cure_loop_repeats": sum(c["times_prescribed"] for c in churn),
            "sessions": tr.get("sessions", 0),
            "blocked_minutes": mins(tr.get("blocked_seconds")),
            "redundant_builds": tr.get("redundant_builds", 0),
            # Thresholds applied against this harness's own numbers, and never on a low sample.
            "over_threshold": (not low) and bool(
                streaks or churn
                or (total and blocked / total >= MIN_BLOCK_RATE)
                or mins(tr.get("blocked_seconds")) >= MIN_BLOCKED_MINUTES),
        }

    return {
        "per_harness": rows,
        "guard_rows_seen_by_ai": par.get("rows_by_ai"),
        "parity_verdict": par.get("verdict"),
        "coverage_holes": par.get("coverage_holes", [])[:10],
        "note": "Rows with no `ai=` predate the field and are counted as `unknown` — a real "
                "value, not a gap. A harness marked low_sample has no verdict, by design.",
    }


RETBYTES_TOOL_ROWS = 10
RETBYTES_EMITTER_ROWS = 10


def retbytes_lines(raw):
    """The return-byte cost block, as markdown lines. Empty when the run had no `retbytes`.

    Kept OUT of `build()`'s MAJOR list on purpose. This is not a threshold finding — it is a
    standing cost table that is always worth a glance, and folding it in would make it compete
    with deadlocks and killed builds for the "three real findings" budget.

    Ranked by `repeat_chars` throughout, because that is the only column that separates "this
    message is big" from "this message is big AND was pasted into the same window 24 times".
    Deliberately short — `digest.md` is meant to stay ~15-25 KB, and the full per-emitter list is
    in `all.json` for anyone who wants it.
    """
    rb = raw.get("retbytes")
    if not rb:
        return []
    md = rb.get("always_loaded_md") or {}
    wp = rb.get("webpieces_authored") or {}
    out = ["", "## return-byte cost (what tool output pours into context)", "",
           f"{rb.get('sessions')} sessions · {rb.get('tool_results')} tool results · "
           f"{rb.get('total_chars', 0):,} chars (~{rb.get('approx_tokens', 0):,} tokens) · "
           f"{rb.get('repeat_chars', 0):,} chars ({rb.get('repeat_pct')}%) are RE-EMISSIONS of a "
           f"payload already in that session's window",
           "",
           "NOTE: ~tokens is chars // 4 — an approximation, not a tokenizer.",
           "",
           "by tool (chars / calls / avg):"]
    for r in (rb.get("by_tool") or [])[:RETBYTES_TOOL_ROWS]:
        out.append(f"  {r['chars']:>10,}  {r['calls']:>5}  {r['avg']:>6}  {r['tool']}")
    out += ["",
            f"webpieces-authored: {wp.get('calls')} calls, {wp.get('chars', 0):,} chars "
            f"({wp.get('pct_of_total')}% of all tool output) — ranked by repeat_chars:"]
    for r in (wp.get("emitters") or [])[:RETBYTES_EMITTER_ROWS]:
        out.append(f"  {r['repeat_chars']:>9,} repeat  {r['n']:>3} x {r['avg']:>5}  {r['sample'][:96]}")
    out += ["",
            f"always-loaded .md — a FIXED tax paid PER REPO PER SESSION, before any tool runs. "
            f"Worst repo {md.get('worst_repo')}: {md.get('worst_repo_chars', 0):,} chars "
            f"(~{md.get('worst_repo_approx_tokens', 0):,} tokens). "
            f"Fleet sum {md.get('fleet_sum_chars', 0):,} chars over {md.get('file_count', 0)} files "
            f"(nobody pays that sum; it is {len(md.get('per_repo') or {})} separate taxes)."]
    for r in (md.get("files") or [])[:5]:
        out.append(f"  {r['chars']:>8,}  {r['repo']}/{r['file']}")
    return out


def cycletime_lines(raw):
    """Where the wall clock went, as markdown lines. Empty when the run had no `cycletime`.

    Kept deliberately TIGHT — `digest.md` already runs ~44 KB against a stated 15-25 KB target, so
    this is three small tables and a verdict, and the per-session and per-phase detail stays in
    `all.json`.

    The reconciliation verdict is printed FIRST and unconditionally, because it is the only line
    that says whether the percentages under it may be believed. A FAIL under a table of confident
    percentages is the failure mode this whole section exists to prevent.
    """
    ct = raw.get("cycletime")
    if not ct:
        return []
    rec = ct.get("reconciliation") or {}
    bad = [k for k, v in (ct.get("sources") or {}).items() if not v.get("available")]
    thin = [k for k, v in (ct.get("sources") or {}).items()
            if v.get("available") and (v.get("coverage_fraction") or 1) < 0.99]
    out = ["", "## cycle time (where the wall clock went)", "",
           f"RECONCILIATION {rec.get('verdict')} — {rec.get('sessions_sampled')}/"
           f"{rec.get('sessions_total')} sessions sampled, worst drift "
           f"{rec.get('worst_abs_drift_seconds')}s ({rec.get('worst_pct_drift')}%), tolerance "
           f"{rec.get('tolerance')}. {rec.get('what_a_pass_proves')}",
           "",
           f"AI is the RESIDUAL: {rec.get('residual_note')}"]
    if bad:
        out.append(f"UNAVAILABLE SOURCES: {', '.join(bad)} — those seconds fell into AI and are "
                   f"NOT measured. Discount the AI share by that much.")
    if thin:
        out.append(f"PARTIAL COVERAGE: {', '.join(thin)} — see `sources` in all.json for the "
                   f"fraction of the window each could see. Silence there is blindness, not quiet.")
    out += ["", f"{ct.get('sessions')} sessions, "
                f"{ct.get('wall_hours_summed_over_sessions')} agent-hours "
                f"({ct.get('wall_note')}):"]
    for r in ct.get("by_bucket") or []:
        out.append(f"  {r['hours']:>8.2f}h  {r['pct']:>5.1f}%  {r['bucket']}")
    out += ["", "phases (wall vs BLOCKING — they differ, and the difference is the point):"]
    for p in ct.get("phase_table") or []:
        b = " ".join(f"{k}:{v}" for k, v in list((p.get("buckets_minutes") or {}).items())[:4])
        out.append(f"  n={p['n']:<3} {p['phase']:<18} wall={p['wall_minutes']:>7.1f}m  "
                   f"blocking={p['blocking_minutes']:>7.1f}m  {b}")
    out.append("  " + (ct.get("phase_note") or ""))
    out += ["", "percentiles (minutes) — n is printed because a percentile without one is a guess:"]
    for r in ct.get("percentiles") or []:
        if r.get("p50") is None:
            out.append(f"  n={r['n']:<3} {r['what']:<38} {r['verdict']}")
        else:
            tail = ("" if r.get("p75") is None else
                    f" p75={r['p75']} p95={r['p95']} p99={r['p99']}")
            out.append(f"  n={r['n']:<3} {r['what']:<38} p50={r['p50']}{tail}")
    return out


def token_lines(raw):
    """EXACT token spend, split main / reviewer-subagent / other-subagent.

    This is the section `retbytes` cannot produce. `retbytes` measures what tool OUTPUT pours into
    context, approximated at `chars // 4`; this measures what the API actually billed, including
    the system prompt and the cached prefix, and it includes subagent runs — which is where most
    of the fleet's tokens are spent and where the collector used to be blind.
    """
    t = (raw.get("transcripts") or {}).get("tokens") or {}
    sub = (raw.get("transcripts") or {}).get("subagents") or {}
    if not t:
        return []
    L = ["", "## token spend (EXACT, from message.usage — not the chars//4 estimate)", ""]
    L.append("%s tokens (~$%s est. at Opus list price) · %s%% is cache_read"
             % (f"{t.get('total_tokens', 0):,}", f"{t.get('total_est_cost', 0):,.0f}",
                t.get("cache_read_pct", 0)))
    L.append("est_cost is a RELATIVE WEIGHTING DEVICE, not a bill.")
    L.append("")
    L.append("  %-20s %16s %10s %8s %10s" % ("bucket", "tokens", "est $", "pct", "api calls"))
    for b in t.get("by_bucket", []):
        L.append("  %-20s %16s %10s %7s%% %10d"
                 % (b["bucket"], f"{b['tokens']:,}", f"{b['est_cost']:,.0f}",
                    b["pct_of_tokens"], b["api_calls"]))
    if t.get("by_agent_type"):
        L.append("")
        L.append("  by agent type (subagent runs only):")
        for r in t["by_agent_type"][:10]:
            L.append("    %-36s %16s  est $%s"
                     % (r["agent_type"], f"{r['tokens']:,}", f"{r['est_cost']:,.0f}"))
    if sub:
        L.append("")
        L.append("  subagent runs %d (of which reviewers %d) across %d worktrees"
                 % (sub.get("subagent_runs", 0), sub.get("reviewer_runs", 0),
                    sub.get("worktrees_seen", 0)))
        L.append("  REPEAT reviewer runs %d/%d (%s%%) — same reviewer, same parent session, "
                 "est $%s"
                 % (sub.get("repeat_reviewer_runs", 0), sub.get("reviewer_runs", 0),
                    sub.get("repeat_pct", 0), f"{sub.get('repeat_est_cost', 0):,.0f}"))
        L.append("  A repeat cannot see a new diff. Before calling it waste, check the verdicts in")
        L.append("  .webpieces/pr-review/<branch>/review-*.json — no RED anywhere means the "
                 "re-runs were")
        L.append("  the gate re-briefing on every amend, NOT a reject/fix loop.")
        for r in sub.get("worst_repeats", [])[:6]:
            L.append("    %-38s x%-3d session %s"
                     % (r["reviewer"], r["runs"], r["parent_session"][:8]))
    return L


def build(raw):
    out = []
    g = raw.get("guards") or {}
    t = raw.get("transcripts") or {}
    iso = raw.get("isolation") or {}
    sk = raw.get("skew") or {}
    dd = raw.get("docdrift") or {}
    mx = raw.get("matrix") or {}
    mg = raw.get("merges") or {}

    # 1 — guard deadlock cycles
    streaks = [s for s in g.get("deadlock_streaks", []) if s["consecutive_blocks"] >= MIN_DEADLOCK_STREAK]
    churn = [c for c in g.get("cure_churn", []) if c["times_prescribed"] >= MIN_CURE_REPEATS]
    health = g.get("stale_main_health", [])
    wasted_blocks = sum(h.get("blocks_that_bought_nothing", 0) for h in health)
    not_taking = [h for h in health if h.get("verdict") == "cure-not-taking"]
    dec = g.get("decisions", {})
    total_dec = sum(dec.values()) or 1
    blocked = sum(v for k, v in dec.items() if k.startswith(("BLOCK", "DENY")))
    rate = blocked / total_dec
    if streaks or churn or rate >= MIN_BLOCK_RATE:
        out.append({
            "area": "Guard cycles / deadlock",
            "headline": f"{blocked} blocked decisions ({rate:.1%} of {total_dec}); "
                        f"{len(streaks)} deadlock streaks; {len(churn)} cures prescribed on repeat; "
                        f"stale-main: {wasted_blocks} blocks bought nothing, "
                        f"{len(not_taking)} sessions where the cure did not take",
            "evidence": {
                # Read this FIRST. A stale-main block count is not a cost until `kinds` says which
                # of the blocks bought nothing — see the Step 4 rule in SKILL.md.
                "stale_main_health": health[:6],
                "stale_main_blocks_that_bought_nothing": wasted_blocks,
                "stale_main_cure_not_taking": not_taking[:4],
                "top_blocking_rules": g.get("blocks_by_rule", [])[:6],
                "deadlock_streaks": streaks[:6],
                "cure_churn": churn[:6],
                "uncurable_faults": g.get("uncurable_faults", [])[:5],
            },
            "why_it_costs": "Every block is a wasted round-trip. A repeated cure means the cure text "
                            "does not resolve the state it names — the agent loops until it gives up "
                            "or works around the guard.",
        })

    # 2 — wasted time in transcripts
    tot = t.get("totals", {})
    worst_b = [s for s in t.get("worst_redundant_builds", []) if s["redundant_builds"] >= MIN_REDUNDANT_BUILDS]
    if worst_b or mins(tot.get("blocked_seconds")) >= MIN_BLOCKED_MINUTES \
            or mins(tot.get("error_seconds")) >= MIN_BLOCKED_MINUTES:
        out.append({
            "area": "Wasted time",
            "headline": f"{tot.get('active_hours')}h active across {t.get('sessions_scanned')} sessions — "
                        f"{tot.get('blocked_calls')} guard blocks ({mins(tot.get('blocked_seconds'))} min), "
                        f"{tot.get('error_calls')} failed calls ({mins(tot.get('error_seconds'))} min), "
                        f"{mins(tot.get('redundant_build_seconds'))} min in builds with no "
                        f"intervening edit ({tot.get('redundant_builds')} of {tot.get('builds')} builds)",
            "evidence": {
                "totals": tot,
                "sessions_rebuilding_without_editing": [
                    {k: s[k] for k in ("repo", "session", "builds", "redundant_builds",
                                       "build_seconds", "top_build_cmds")} for s in worst_b[:6]
                ],
                "most_blocked_sessions": [
                    {k: s[k] for k in ("repo", "session", "blocked_calls", "blocked_seconds",
                                       "error_calls", "error_seconds", "block_samples")}
                    for s in t.get("worst_blocked_time", [])[:4]
                ],
                "most_repeated_commands": [
                    {k: s[k] for k in ("repo", "session", "repeated_cmd_calls", "top_repeated_cmds")}
                    for s in t.get("worst_repeated_commands", [])[:4]
                ],
                "blocked_markers": t.get("blocked_markers", [])[:8],
            },
            "why_it_costs": "A build re-run with no edit in between cannot produce a different result. "
                            "It is the agent re-running to see a different slice of output it should "
                            "have read from the log file.",
        })

    # 3 — worktree / file isolation
    iso_major = [f for f in iso.get("findings", []) if f.get("severity") == "MAJOR"]
    if iso_major:
        out.append({
            "area": "Worktree / .webpieces isolation",
            "headline": "; ".join(sorted({f["what"] for f in iso_major}))[:220],
            "evidence": {"findings": iso_major[:8],
                         "per_repo": {k: v for k, v in list((iso.get("per_repo") or {}).items())[:8]}},
            "why_it_costs": "A guard verdict computed against the wrong tree describes a branch the "
                            "agent is not on. The cure it prints is then unfollowable — the classic "
                            "uncurable block.",
        })

    # 4 — version / pin skew
    sk_major = [f for f in sk.get("findings", []) if f.get("severity") == "MAJOR"]
    if sk_major:
        out.append({
            "area": "Version / pin skew",
            "headline": f"{len(sk_major)} trees governed by a release they did not pin "
                        f"(npm latest {sk.get('npm_latest')})",
            "evidence": {"findings": sk_major[:10]},
            "why_it_costs": "trinary-version-skew BLOCKS every tool call in that tree until the "
                            "versions agree — a hard stop, not a slowdown.",
        })

    # 5 — doc <-> reality drift
    dd_major = [f for f in dd.get("findings", []) if f.get("severity") == "MAJOR"]
    if dd_major:
        out.append({
            "area": "Doc ↔ reality drift",
            "headline": f"{len(dd_major)} docs send the agent to paths that do not exist",
            "evidence": {"findings": dd_major[:10],
                         "build_log_claims": dd.get("build_log_claims", [])[:6]},
            "why_it_costs": "The agent reads nothing, concludes the step failed, and redoes the work "
                            "that produced the artifact — this is the read-the-wrong-build.log loop.",
        })

    # 6 — guard logs vs the L0/L1/L2 matrices
    mx_major = [f for f in mx.get("findings", []) if f.get("severity") == "MAJOR"]
    if mx_major:
        out.append({
            "area": "Guard logs vs L0/L1/L2 matrix",
            "headline": "; ".join(sorted({f["what"] for f in mx_major}))[:220],
            "evidence": {"findings": mx_major[:8],
                         "per_repo": {k: v for k, v in list((mx.get("per_repo") or {}).items())[:6]}},
            "why_it_costs": "The matrices are what an agent is told to reason from. Where the logs "
                            "and the matrix disagree, the documented behaviour is wrong and every "
                            "conclusion drawn from it is wrong too.",
        })

    # 7 — is Codex actually guarded? (coverage holes, and the two harnesses side by side)
    hc = harness_compare(raw)
    holes = hc["coverage_holes"]
    seen = hc.get("guard_rows_seen_by_ai") or {}
    codex_rows = seen.get("codex", 0)
    codex_sessions = (hc["per_harness"].get("codex") or {}).get("sessions", 0)
    # The one finding that matters most is the cheapest to miss: Codex sessions HAPPENED and
    # produced no guard rows. That is an unguarded session — the "Continue without trusting"
    # keystroke, or a tool-name matcher that matches nothing — and it looks identical to peace
    # and quiet in every total.
    unguarded = codex_sessions > 0 and codex_rows == 0
    if unguarded or holes:
        out.append({
            "area": "Codex guard coverage",
            "headline": (f"{codex_sessions} Codex sessions produced ZERO guard rows — "
                         f"that session was not guarded"
                         if unguarded else
                         f"{len(holes)} surfaces with Claude traffic and no Codex traffic"),
            "evidence": {
                "parity_verdict": hc["parity_verdict"],
                "guard_rows_seen_by_ai": seen,
                "coverage_holes": holes,
                "per_harness": hc["per_harness"],
            },
            "why_it_costs": "A guard that never runs is indistinguishable from a guard that never "
                            "had anything to say. Both read as zero blocks. Only the comparison "
                            "between harnesses separates them — which is how an inert "
                            "`.codex/hooks.json` sat in every repo unnoticed.",
        })

    # 8 — 3-point merges
    mg_major = [f for f in mg.get("findings", []) if f.get("severity") == "MAJOR"]
    if mg_major:
        out.append({
            "area": "3-point merges",
            "headline": "; ".join(sorted({f["what"] for f in mg_major}))[:220],
            "evidence": {"findings": mg_major[:8],
                         "per_repo": {k: v for k, v in list((mg.get("per_repo") or {}).items())[:8]}},
            "why_it_costs": "A merge that stalls or repeats costs a full re-verify and re-review "
                            "cycle each round, and leaves the branch drifting from main meanwhile.",
        })

    return out


def ab_lines(raw):
    """The design A/B (#1529) as one side-by-side table. Empty when the run had no `ab`.

    Medians with their n, A beside B, then the B-A delta — the one question Dean asks of it is
    "did changing that config value make tasks cheaper or faster", and that is one row per metric.
    """
    ab = raw.get("ab")
    if not ab:
        return []
    wa, wb = ab["windows"]["A"], ab["windows"]["B"]
    out = ["", "## design A/B (%s)" % ab.get("mode"), "",
           "A: %s — %d tasks, %d landed, %d with work-phases.log"
           % (wa["selected_by"], wa["tasks"], wa["landed"], wa["with_work_phases"]),
           "B: %s — %d tasks, %d landed, %d with work-phases.log"
           % (wb["selected_by"], wb["tasks"], wb["landed"], wb["with_work_phases"]),
           "", "  %-62s %-18s %-18s %s" % ("metric (median, n)", "A", "B", "B-A")]

    def cell(m):
        return "-" if not m.get("n") else "%s (n=%d)" % (m["median"], m["n"])

    for m in ab.get("metrics") or []:
        k = m["key"]
        d = (ab.get("delta") or {}).get(k) or {}
        dv = d.get("median_b_minus_a")
        dtxt = "-" if dv is None else ("%+g" % dv) + ("" if d.get("pct") is None
                                                      else " (%+g%%)" % d["pct"])
        out.append("  %-62s %-18s %-18s %s" % (m["what"][:62], cell(wa["metrics"][k]),
                                               cell(wb["metrics"][k]), dtxt))
    out.append("  tasks in neither window: %s" % ab.get("tasks_in_neither_window"))
    for n in ab.get("notes") or []:
        out.append("  note: " + n)
    return out


def main():
    raw = json.loads(Path(sys.argv[1]).read_text())
    if raw.get("ab") and "--json" not in sys.argv:
        for line in ab_lines(raw):
            print(line)
        return
    items = build(raw)
    hc = harness_compare(raw)
    if "--json" in sys.argv:
        json.dump({"repos": raw.get("repos"), "generated": raw.get("generated"),
                   "claude_config_roots": raw.get("claude_config_roots"),
                   "versions": versions(raw), "harnesses": hc,
                   "retbytes": raw.get("retbytes"), "cycletime": raw.get("cycletime"),
                   "ab": raw.get("ab"),
                   "major": items},
                  sys.stdout, indent=1, default=str)
        print()
        return
    v = versions(raw)
    print(f"# repos: {len(raw.get('repos', []))}   generated: {raw.get('generated')}")
    # Name the Claude config dirs the collector read, so an empty audit is distinguishable from
    # one that scanned nothing (issue #1439).
    roots = raw.get("claude_config_roots")
    print(f"# claude config roots scanned: {', '.join(roots) if roots else 'NONE - no transcripts read'}")
    print(f"# @webpieces npm latest: {v['npm_latest']}")
    print("# repo versions (installed / pinned / worktrees / behind-main):")
    for r in v["repos"]:
        print(f"#   {r['repo']:<24} {str(r['installed']):<12} pin={r['pinned']} "
              f"wt={r['worktrees']} behind={r['behind_main']}")
    print("# harnesses (thresholds applied PER harness; low_sample => no verdict):")
    for h, r in hc["per_harness"].items():
        rate = "n/a" if r["block_rate"] is None else f"{r['block_rate']:.1%}"
        flag = " LOW-SAMPLE" if r["low_sample"] else (" OVER-THRESHOLD" if r["over_threshold"] else "")
        print(f"#   {h:<12} decisions={r['guard_decisions']:<6} blocked={r['blocked_decisions']:<5} "
              f"rate={rate:<7} streaks={r['deadlock_streaks']} cure-repeats={r['cure_loop_repeats']} "
              f"sessions={r['sessions']} blocked-min={r['blocked_minutes']}{flag}")
    if hc.get("parity_verdict"):
        print(f"# codex parity: {hc['parity_verdict']}")
    for line in token_lines(raw):
        print(line)
    for line in retbytes_lines(raw):
        print(line)
    for line in cycletime_lines(raw):
        print(line)
    if not items:
        print("\nNo MAJOR findings above threshold.")
        return
    for i, it in enumerate(items, 1):
        print(f"\n## {i}. {it['area']}\n\n{it['headline']}\n")
        print(f"WHY IT COSTS: {it['why_it_costs']}\n")
        print("EVIDENCE:")
        print(json.dumps(it["evidence"], indent=1, default=str)[:6000])


if __name__ == "__main__":
    main()
