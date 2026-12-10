"""Guards the design-phase audit (issue #1529 PR 3): the `work-phases.log` reader, START/JOIN
cycles, the five per-task phases, the A/B report, and archived merge-info.

`wp-start-work` writes one line per transition to `<tree>/.webpieces/logs/work-phases.log`, and
#1530 moves a worktree's `logs/` into `<primary>/.webpieces/worktrees/<name>/logs/` (or
`logs-<iso>/` on a collision). The reader must see the primary's log, each live worktree's and each
archived one, and must count a line that exists in two places ONCE.

Synthetic fixtures only, in a temp dir standing in for the repo and <config root>/projects — never
real transcripts, and no git: the live-worktree list is assigned directly.
"""
import importlib.util
import json
import os
import sys
import tempfile
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('wp', os.path.join(HERE, 'wp_audit.py'))
wp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wp)

T0 = datetime(2026, 12, 1, 10, 0, 0, tzinfo=timezone.utc)
CFG_ON = "rounds:2,minFiles:4,agents:1"
CFG_OFF = "rounds:0,minFiles:4,agents:1"
BRANCH_KEY = "git" + "Branch"   # the transcript row field naming the branch a row ran on


def at(minutes):
    return T0 + timedelta(minutes=minutes)


def iso(minutes):
    return at(minutes).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def t(minutes):
    return at(minutes).timestamp()


def phase_line(minutes, ticket, branch, cfg, event, detail, agent="coordinator"):
    """Exactly what pr-gate's WorkPhaseLog.render writes."""
    ms = int(at(minutes).timestamp() * 1000)
    return ("t=%s ms=%d ticket=%s branch=%s kind=feature harness=claude agent=%s cfg=%s %s %s"
            % (at(minutes).isoformat(), ms, ticket, branch, agent, cfg, event, detail)).rstrip()


def write(path, lines):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + "\n")


def transcript(first_minute, calls, tokens=()):
    """`calls` are (minute, command, branch); `tokens` are (minute, n, branch)."""
    rows = [{"type": "user", "timestamp": iso(first_minute), "message": {"content": "do it"}}]
    for i, (m, cmd, br) in enumerate(calls):
        uid = "t%d" % i
        rows.append({"type": "assistant", "timestamp": iso(m), BRANCH_KEY: br,
                     "message": {"content": [{"type": "tool_use", "id": uid, "name": "Bash",
                                              "input": {"command": cmd}}]}})
        rows.append({"type": "user", "timestamp": iso(m + 0.5), BRANCH_KEY: br,
                     "message": {"content": [{"type": "tool_result", "tool_use_id": uid,
                                              "content": "ok"}]}})
    for m, n, br in tokens:
        rows.append({"type": "assistant", "timestamp": iso(m), BRANCH_KEY: br,
                     "message": {"content": [], "usage": {"input_tokens": n}}})
    rows.sort(key=lambda r: r["timestamp"])
    return "\n".join(json.dumps(r) for r in rows) + "\n"


def scan(projects, repo, since):
    wp.CONFIG_ROOTS = [projects.parent]
    ct = wp.ct_new()
    for d in wp.transcript_dirs_for(repo):
        for f in d.glob("*.jsonl"):
            wp._scan_session(repo, d, f, since, Counter(), Counter(), None, ct)
    wp.ct_add_work_phases(ct, [repo], since)
    return ct


def main():
    failures = 0

    def check(name, got, want):
        nonlocal failures
        if got != want:
            failures += 1
            print("FAIL %s: got %r want %r" % (name, got, want))
        else:
            print("ok   %s" % name)

    since = T0 - timedelta(hours=1)

    # --- markers and bins
    check("wp-start-work is a wp bin",
          wp.wp_invocations("pnpm wp-start-work gh 1 --branch x").get("wp-start-work"), 1)
    check("wp-review-design is a wp bin",
          wp.wp_invocations("pnpm wp-review-design gh 1").get("wp-review-design"), 1)
    check("wp-finish-design is a wp bin",
          wp.wp_invocations("pnpm wp-finish-design gh 1").get("wp-finish-design"), 1)
    check("marker work_start", wp._ct_marker("pnpm wp-start-work gh 1 --branch x"), "work_start")
    check("marker design_review", wp._ct_marker("pnpm wp-review-design gh 1"), "design_review")
    check("marker design_finish", wp._ct_marker("pnpm wp-finish-design gh 1"), "design_finish")
    check("a grep for wp-start-work is not a marker", wp._ct_marker("grep -rn wp-start-work ."), None)
    check("marker start unchanged", wp._ct_marker("pnpm wp-start-upsert-pr"), "start")
    check("phase names", [p[0] for p in wp.CT_PHASES],
          ["1 design", "2 design review", "3 implementation", "4 PR review", "5 land"])
    check("base branch strips the 3-point generation", wp.wp_base_branch("dean/1-xwp3"), "dean/1-x")
    check("feature name", wp.wp_feature_name("dean/1-xwp2"), "dean-1-x")

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        repo = root / "repo"
        live = repo / ".claude" / "worktrees" / "agent-live"
        projects = root / "cfg" / "projects"
        wp._LIVE_TREES[str(repo)] = [live]

        # Ticket gh-1: design ON, two design rounds, written from a worktree whose logs/ was
        # since ARCHIVED; the same START line also sits in a later `logs-<iso>/` batch.
        start1 = phase_line(0, "gh-1", "dean/1-x", CFG_ON, "START",
                            "phase=DESIGN base=abc wp=0.4.1", agent="subagent")
        archived = repo / ".webpieces" / "worktrees" / "agent-x"
        write(archived / "logs" / wp.WORK_PHASES_LOG, [
            start1,
            phase_line(10, "gh-1", "dean/1-x", CFG_ON, "DESIGN_REVIEW",
                       "round=1 briefed=a design=0123456789ab", agent="subagent"),
            phase_line(20, "gh-1", "dean/1-x", CFG_ON, "DESIGN_VERDICTS", "round=1 a=red",
                       agent="subagent"),
            phase_line(25, "gh-1", "dean/1-x", CFG_ON, "DESIGN_REVIEW",
                       "round=2 briefed=a design=ba9876543210", agent="subagent"),
            phase_line(30, "gh-1", "dean/1-x", CFG_ON, "DESIGN_VERDICTS", "round=2 a=green",
                       agent="subagent"),
            phase_line(31, "gh-1", "dean/1-x", CFG_ON, "IMPLEMENT",
                       "via=review rounds=2 from=DESIGN_REVIEW", agent="subagent"),
        ])
        write(archived / "logs-2026-12-01T12-00-00-000Z" / wp.WORK_PHASES_LOG, [start1])
        # A helper subagent JOINS gh-1 from a LIVE worktree on its own branch.
        write(live / ".webpieces" / "logs" / wp.WORK_PHASES_LOG, [
            phase_line(50, "gh-1", "dean/1-helper", CFG_ON, "JOIN", "phase=IMPLEMENT",
                       agent="subagent")])
        # Ticket gh-2: design OFF, so START records IMPLEMENT directly. In the primary's log.
        write(repo / ".webpieces" / "logs" / wp.WORK_PHASES_LOG, [
            phase_line(200, "gh-2", "dean/2-y", CFG_OFF, "START",
                       "phase=IMPLEMENT base=def wp=0.4.1"),
            "not a work-phase line",
        ])

        # Stage-2 verdicts: archived copy plus the SAME round-1 file in the primary (counted once).
        apr = archived / "pr-review" / "dean-1-x"
        write(apr / "review-round1-a.json", [json.dumps({"id": "a", "status": "red"})])
        write(apr / "review-round1-a.provenance.json", [json.dumps({"status": "red"})])
        write(apr / "review-round2-a.json", [json.dumps({"id": "a", "status": "green"})])
        write(repo / ".webpieces" / "pr-review" / "dean-1-x" / "review-round1-a.json",
              [json.dumps({"id": "a", "status": "red"})])

        pdir = projects / wp.sanitized(repo)
        pdir.mkdir(parents=True)
        # gh-1's worker: the wp-start-work call runs on the HARNESS branch (unmapped, so dropped —
        # the log's START is the exact one), everything after on the feature branch; it lands
        # from the 3-point-renamed `dean/1-xwp2`.
        (pdir / "s1.jsonl").write_text(transcript(-1, [
            (-0.5, "pnpm wp-start-work gh 1 --branch dean/1-x", "worktree-agent-x"),
            (60, "pnpm wp-start-upsert-pr", "dean/1-x"),
            (70, "pnpm wp-review-upsert-pr gh 1", "dean/1-x"),
            (72, "git add -A && git commit -m fix", "dean/1-x"),
            (75, "git commit -m again", "dean/1-x"),
            (80, "pnpm wp-review-upsert-pr gh 1", "dean/1-x"),
            (90, "pnpm wp-finish-upsert-pr gh 1", "dean/1-x"),
            (100, "pnpm wp-land-pr", "dean/1-xwp2"),
        ], tokens=[(5, 1000, "dean/1-x"), (15, 200, "dean/1-x"), (40, 500, "dean/1-x"),
                   (6, 7777, "dean/other")]))
        # gh-2's session.
        (pdir / "s2.jsonl").write_text(transcript(199, [
            (210, "pnpm wp-start-upsert-pr", "dean/2-y"),
            (220, "pnpm wp-review-upsert-pr gh 2", "dean/2-y"),
            (230, "pnpm wp-finish-upsert-pr gh 2", "dean/2-y"),
            (240, "pnpm wp-land-pr", "dean/2-y"),
        ]))
        # A session with no START line at all: the old branch-creation fallback.
        (pdir / "s3.jsonl").write_text(transcript(299, [
            (300, "git checkout -b dean/3-z origin/main", "main"),
            (310, "pnpm wp-start-upsert-pr", "dean/3-z"),
            (320, "pnpm wp-land-pr", "dean/3-z"),
        ]))

        events, stats = wp.read_work_phases(repo, since)
        check("all four log locations read", len(stats["files"]), 4)
        check("the duplicated START counted once", stats["duplicates_dropped"], 1)
        check("garbage line not parsed", stats["unparsed"], 1)
        check("events read", len(events), 8)
        check("event fields", (events[0]["event"], events[0]["ticket"], events[0]["cfg"],
                               events[0]["detail"].get("phase")),
              ("START", "gh-1", CFG_ON, "DESIGN"))

        verdicts = wp.read_pr_verdicts(repo)
        check("verdicts: one feature, provenance ignored, copies deduped",
              verdicts, {"dean-1-x": {"rounds": 2, "verdicts": 2, "red": 1}})

        ct = scan(projects, repo, since)
        cycles = sorted(wp.ct_cycles(ct), key=lambda c: min(c["stages"].values()))
        check("3 cycles", len(cycles), 3)
        c1, c2, c3 = cycles

        check("gh-1 opens on START", c1["stages"].get("work_start"), t(0))
        check("gh-1 source", (c1["source"], c1["ticket"], c1["cfg"]), ("work-phases", "gh-1", CFG_ON))
        check("gh-1 design review stage", c1["stages"].get("design_review"), t(10))
        check("gh-1 implement", c1["stages"].get("implement"), t(31))
        check("gh-1 transcript stages joined by branch",
              (c1["stages"].get("start"), c1["stages"].get("finish"), c1["stages"].get("land")),
              (t(60), t(90), t(100)))
        check("gh-1 landed from the wp2 branch", c1["landed"], True)
        check("gh-1 JOIN attached, not a new cycle", (c1["joins"], c1["branches"]),
              (1, ["dean/1-x", "dean/1-helper"]))
        check("gh-1 design rounds and verdicts", (c1["design_rounds"], c1["design_verdicts"]),
              (2, {"red": 1, "green": 1}))
        check("gh-1 commits after stage 2", c1["commits_after_review"], 2)
        check("gh-1 transcript wp-start-work dropped (log owns it)",
              c1["counts"].get("work_start"), 1)

        check("gh-2 START phase=IMPLEMENT: implement == start",
              (c2["stages"].get("work_start"), c2["stages"].get("implement")), (t(200), t(200)))
        check("gh-3 falls back to branch creation",
              (c3["source"], c3["stages"].get("branch"), c3["landed"]), ("transcript", t(300), True))

        def phases(c):
            out = {}
            for name, a, b in wp.CT_PHASES:
                ta, tb = wp.ct_phase_bounds(c["stages"], a, b)
                if ta is not None and tb is not None and tb > ta:
                    out[name] = round((tb - ta) / 60.0, 1)
            return out

        check("gh-1 five phases", phases(c1), {"1 design": 10.0, "2 design review": 21.0,
                                               "3 implementation": 29.0, "4 PR review": 30.0,
                                               "5 land": 10.0})
        check("gh-2 has no design phases", phases(c2),
              {"3 implementation": 10.0, "4 PR review": 20.0, "5 land": 10.0})
        check("fallback implementation opens on branch", phases(c3),
              {"3 implementation": 10.0})

        # --- A/B by cfg stamp
        ab = wp.ab_report(ct, {"mode": "cfg", "a": CFG_ON, "b": CFG_OFF})
        a, b = ab["windows"]["A"], ab["windows"]["B"]
        check("cfg A has gh-1 only", [r["ticket"] for r in a["per_task"]], ["gh-1"])
        check("cfg B has gh-2 only", [r["ticket"] for r in b["per_task"]], ["gh-2"])
        check("fallback task in neither cfg window", ab["tasks_in_neither_window"], 1)
        r1, r2 = a["per_task"][0], b["per_task"][0]
        check("A design minutes", r1["design_minutes"], 31.0)
        check("A design tokens: own branch, START..IMPLEMENT only", r1["design_tokens"], 1200)
        check("A PR rounds and reds from verdict files",
              (r1["pr_review_rounds"], r1["red_pr_verdicts"], r1["pr_rounds_source"]),
              (2, 1, "review-round files"))
        check("A commits after stage 2", r1["commits_after_review"], 2)
        check("A start->land", r1["start_to_land_minutes"], 100.0)
        check("B design minutes 0", r2["design_minutes"], 0.0)
        check("B PR rounds fall back to call count",
              (r2["pr_review_rounds"], r2["red_pr_verdicts"]), (1, None))
        check("B start->land", r2["start_to_land_minutes"], 40.0)
        check("delta start->land", ab["delta"]["start_to_land_minutes"]["median_b_minus_a"], -60.0)

        # --- A/B by date range
        ab = wp.ab_report(ct, {"mode": "date", "a": (at(-60), at(150)), "b": (at(150), at(400))})
        check("date A", [r["ticket"] for r in ab["windows"]["A"]["per_task"]], ["gh-1"])
        check("date B", [r["ticket"] for r in ab["windows"]["B"]["per_task"]], ["gh-2", None])
        check("date B metric n excludes unmeasurable",
              ab["windows"]["B"]["metrics"]["design_minutes"]["n"], 1)

        # --- archived merge-info: judged like the primary's, unless archived before #1535
        old = time.time() - 48 * 3600
        for mi, br in ((repo / ".webpieces" / "merge-info", "dean-9-p"),
                       (archived / "merge-info", "dean-1-x")):
            write(mi / "index.json", [json.dumps({"staged": {br: {"merges": [
                {"n": 3, "conflicts": ["a.ts"]}]}}})])
            (mi / "staged" / br).mkdir(parents=True)
            os.utime(mi / "staged" / br, (old, old))
        real_since = wp.ARCHIVE_PROMOTED_SINCE
        try:
            # archived AFTER #1535 shipped: an unpromoted staged merge means the PR never landed
            wp.ARCHIVE_PROMOTED_SINCE = datetime.fromtimestamp(old - 3600, timezone.utc)
            pr = wp.audit_merges([repo], 24 * 30)["per_repo"][repo.name]
            check("archived merge-info read", pr["archived_merge_info_dirs"], 1)
            check("both re-merges seen",
                  sorted(r["branch"] for r in pr["branches_merged_more_than_once"]),
                  ["dean-1-x", "dean-9-p"])
            check("a post-#1535 archived staged merge is stuck too",
                  sorted(s["branch"] for s in pr["staged_but_never_finalized"]),
                  ["dean-1-x", "dean-9-p"])
            # archived BEFORE #1535 shipped: nothing can promote it, so it is never stuck
            wp.ARCHIVE_PROMOTED_SINCE = datetime.fromtimestamp(old + 3600, timezone.utc)
            pr = wp.audit_merges([repo], 24 * 30)["per_repo"][repo.name]
            check("a pre-#1535 archived staged merge is legacy, not stuck",
                  [s["branch"] for s in pr["staged_but_never_finalized"]], ["dean-9-p"])
        finally:
            wp.ARCHIVE_PROMOTED_SINCE = real_since

    # --- a repo with NO work-phases.log: wp-start-work in the transcript opens the cycle.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        repo = root / "repo2"
        projects = root / "cfg" / "projects"
        wp._LIVE_TREES[str(repo)] = []
        pdir = projects / wp.sanitized(repo)
        pdir.mkdir(parents=True)
        (pdir / "s.jsonl").write_text(transcript(-1, [
            (0, "pnpm wp-start-work gh 5 --branch dean/5-q", "main"),
            (10, "pnpm wp-review-design gh 5", "dean/5-q"),
            (20, "pnpm wp-finish-design gh 5", "dean/5-q"),
            (30, "pnpm wp-finish-design gh 5", "dean/5-q"),
            (40, "pnpm wp-start-upsert-pr", "dean/5-q"),
            (50, "pnpm wp-land-pr", "dean/5-q"),
        ]))
        ct = scan(projects, repo, since)
        cycles = wp.ct_cycles(ct)
        check("no log: one transcript cycle", len(cycles), 1)
        c = cycles[0]
        check("no log: opened by wp-start-work", (c["source"], c["opened_by"]),
              ("transcript", "work_start"))
        check("no log: last wp-finish-design wins", c["stages"].get("design_finish"), t(30))
        check("no log: implementation opens at the last finish-design",
              wp.ct_phase_bounds(c["stages"], *wp.CT_PHASES[2][1:]), (t(30), t(40)))

    if failures:
        print("%d failure(s)" % failures)
        sys.exit(1)
    print("all ok")


if __name__ == "__main__":
    main()
