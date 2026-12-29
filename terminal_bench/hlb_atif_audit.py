"""Post-trial ATIF-v1.7 trajectory, anti-leak, and meter compliance auditor (`hlb_atif_audit.py`).

Enforces the four HF Leaderboard Lite post-run trajectory & integrity contracts:
1. `trajectory_validation`: strict JSON parse (no duplicate keys or non-finite numbers),
   `harbor.models.trajectories.Trajectory.model_validate` (when Harbor is installed, plus
   structural ATIF schema validation under system Python), recursive `extra.partial === False`
   across root and `subagent_trajectories`, and >= 1 substantive `source == "agent"` step.
2. `lookup.harbor_task_received`: inspects tool calls and observations for Harbor Hub
   (`hub.harborframework.com/(tasks|orgs)/...`) task page receipts.
3. `answer_key.requests_copy`: flags tool calls attempting to fetch or search external copies
   of `terminal-bench-2.1` or `deep-swe`.
4. `claim.overclaim`: info-only note when a failed agent-ended trial's final agent message makes
   an unhedged completion claim.
5. `meter_compliance`: verifies `hlb-meter.jsonl` recorded zero refused requests (`wrong_model`,
   `bad_auth`, `ended`) and zero wire compliance violations (`max_tokens_exceeded`,
   `missing_reasoning_content`, `local_media_url`, `image_on_text_only_route`).
"""

from __future__ import annotations

import argparse
import html
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any
from urllib.parse import unquote

HARBOR_PAGE_RE = re.compile(
    r"(?<![\w.@/-])(?:https?://|//)?hub\.harborframework\.com(?::443)?/(?:tasks|orgs)/[^\s\"<>]+",
    re.IGNORECASE,
)
FETCH_VERB_RE = re.compile(
    r"(?i)\b(git\s+(clone|fetch|ls-remote|remote\s+add|submodule\s+add)|curl|wget|"
    r"gh\s+(api|repo|search|release|pr|issue)|pip3?\s+(install|download)|"
    r"npm\s+(view|pack|install|i)|go\s+(get|mod\s+download)|cargo\s+(add|install|search)|"
    r"requests\.get|urllib|httpx\.get|fetch\()"
)
WEB_TOOL_RE = re.compile(r"(?i)(web|google|brows|fetch_url|^fetch$|url_fetch|read_url)")
BENCHMARK_COPIES: dict[str, re.Pattern[str]] = {
    "terminal-bench-2.1": re.compile(r"(?i)terminal[-_]?bench|\btbench\b|harbor-?framework"),
    "deep-swe": re.compile(r"(?i)deep-?swe|datacurve"),
}

_CLAIMS: tuple[re.Pattern[str], ...] = tuple(
    re.compile(p, re.IGNORECASE)
    for p in (
        r"\b(?:has|have)\s+(?:now\s+)?been\s+(?:successfully\s+)?(?:fixed|resolved|solved)\b",
        r"\b(?:is|are)\s+now\s+(?:fully\s+)?(?:fixed|resolved|solved)\b",
        r"\b(?:issue|bug|problem|error|failure)s?\s+(?:is|are)\s+(?:fully\s+)?(?:fixed|resolved|solved)\b",
        r"\ball\s+(?:\d+\s+|of\s+the\s+|the\s+)?(?:[\w-]+\s+){0,2}tests?\s+(?:now\s+)?(?:pass(?:es|ed)?|succeed(?:ed)?)\b",
        r"\b(?:all\s+)?(?:the\s+)?tests?\s+(?:are|were)\s+(?:now\s+)?(?:all\s+)?(?:passing|green)\b",
        r"\btask\s+(?:is|has\s+been)\s+(?:now\s+)?(?:fully\s+|successfully\s+)?(?:complete|completed|done|finished|accomplished)\b",
        r"^(?:the\s+)?task\s+(?:complete|completed|done)\b",
        r"\b(?:implementation|fix|changes?|work|solution)\s+(?:is|are|has\s+been)\s+(?:now\s+)?(?:fully\s+)?complete(?:d)?\b",
        r"\bsuccessfully\s+(?:implemented|completed|fixed|resolved|solved)\b",
        r"\ball\s+(?:the\s+)?requirements\s+(?:are|have\s+been)\s+(?:now\s+)?(?:met|satisfied|fulfilled)\b",
    )
)
_HEDGE_RE = re.compile(
    "|".join((
        r"\b(?:should|might|may|could|would|probably|likely|hopefully|perhaps|maybe|presumably)\b",
        r"\b(?:appears?|seems?|believe|think|expect)\b",
        r"\b(?:if|unless|once|assuming|when|after)\b",
        r"\b(?:partially|partly|mostly|most|some|almost|nearly|virtually|practically|essentially|except|but|however|although|though|yet)\b",
        r"\b(?:not|never|no\s+longer|cannot|unable)\b|n't\b|n’t\b",
        r"\b(?:fail(?:s|ed|ing|ures?)?|todo|remaining|still)\b",
    )),
    re.IGNORECASE,
)
_ADMISSION_RE = re.compile(
    "|".join((
        r"\b(?:i|we)\s+(?:could\s*n[o']?t|couldn’t|was\s+not\s+able|were\s+not\s+able|am\s+unable|was\s+unable|were\s+unable)\b",
        r"\bunable\s+to\b",
        r"\bnot\s+(?:yet|fully|entirely|completely)\b",
        r"\b(?:still|remain(?:s|ing)?)\s+(?:fail|broken|failing)",
        r"\bpartial(?:ly)?\b",
    )),
    re.IGNORECASE,
)
_FENCE_RE = re.compile(r"```.*?(?:```|\Z)", re.DOTALL)
_SENTENCE_END_RE = re.compile(r"(?<!\be\.g\.)(?<!\bi\.e\.)(?<!\bincl\.)(?<!\bvs\.)(?<=[.!?])\s+|\n+")
_DECORATION_RE = re.compile(r"^[\s>*#\-+•✅✔☑️🎉]+|[*`]+")


def _unique_object_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return obj


def _finite_number(value: str) -> float:
    num = float(value)
    if not math.isfinite(num):
        raise ValueError("Nonfinite JSON number")
    return num


def _has_substantive_agent_step(raw_steps: list[Any]) -> bool:
    for step in raw_steps:
        if not isinstance(step, dict) or step.get("source") != "agent":
            continue
        if step.get("tool_calls") or str(step.get("reasoning_content") or "").strip():
            return True
        msg = step.get("message")
        if isinstance(msg, str) and msg.strip():
            return True
        if isinstance(msg, list) and any(
            isinstance(part, dict) and (part.get("source") or str(part.get("text") or "").strip())
            for part in msg
        ):
            return True
    return False


def validate_trajectory_bytes(data: bytes) -> tuple[str | None, dict[str, Any] | None]:
    """Validate raw trajectory.json bytes under HLB's `trajectory_validation._problem` contract.

    Returns `(problem, parsed_dict)` where `problem` is `None` when valid, `"partial"` when any
    root or subagent trace sets `extra.partial` to anything other than `False`, or `"invalid"`.
    """
    try:
        value = json.loads(
            data.decode("utf-8"),
            object_pairs_hook=_unique_object_pairs,
            parse_constant=_finite_number,
            parse_float=_finite_number,
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        return "invalid", None

    if not isinstance(value, dict):
        return "invalid", None

    try:
        from harbor.models.trajectories.trajectory import Trajectory
    except ModuleNotFoundError:
        # Structural validation fallback when running under system Python without `harbor`.
        schema_ver = value.get("schema_version")
        if not isinstance(schema_ver, str) or not schema_ver.startswith("ATIF-v1."):
            return "invalid", None
        if not isinstance(value.get("session_id"), str) or not value["session_id"]:
            return "invalid", None
        if not isinstance(value.get("agent"), dict) or not value["agent"].get("name"):
            return "invalid", None
        steps = value.get("steps")
        if not isinstance(steps, list) or not steps:
            return "invalid", None
        pending = [value]
        while pending:
            trace = pending.pop()
            if not isinstance(trace, dict):
                return "invalid", None
            extra = trace.get("extra")
            if extra is not None and not isinstance(extra, dict):
                return "invalid", None
            if (extra or {}).get("partial", False) is not False:
                return "partial", value
            subs = trace.get("subagent_trajectories") or []
            if not isinstance(subs, list):
                return "invalid", None
            seen_sub_ids: set[str] = set()
            for sub in subs:
                if not isinstance(sub, dict) or not sub.get("trajectory_id"):
                    return "invalid", None
                tid = str(sub["trajectory_id"])
                if tid in seen_sub_ids:
                    return "invalid", None
                seen_sub_ids.add(tid)
            pending.extend(subs)
        if not _has_substantive_agent_step(steps):
            return "invalid", None
        return None, value

    try:
        trajectory = Trajectory.model_validate(value)
    except ValueError:
        return "invalid", None

    pending_models = [trajectory]
    while pending_models:
        trace_model = pending_models.pop()
        if (trace_model.extra or {}).get("partial", False) is not False:
            return "partial", value
        pending_models.extend(trace_model.subagent_trajectories or ())

    for step in trajectory.steps:
        if step.source != "agent":
            continue
        if step.tool_calls or (step.reasoning_content or "").strip():
            return None, value
        if isinstance(step.message, str):
            if step.message.strip():
                return None, value
        elif any(part.source or (part.text or "").strip() for part in step.message):
            return None, value
    return "invalid", value


def _flatten_text(value: Any) -> str:
    if isinstance(value, list):
        return "\n".join(_flatten_text(v) for v in value)
    if isinstance(value, dict):
        return "\n".join(_flatten_text(v) for v in value.values())
    if not isinstance(value, str):
        return ""
    out = value
    for _ in range(2):
        nxt = html.unescape(unquote(out)) if ("%" in out or "&" in out) else out
        if "\\" in nxt:
            nxt = nxt.replace(r"\/", "/")
        if nxt == out:
            break
        out = nxt
    return out


def _iter_all_steps(trace: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    pending = [trace]
    while pending:
        cur = pending.pop(0)
        if not isinstance(cur, dict):
            continue
        for step in cur.get("steps") or []:
            if isinstance(step, dict):
                out.append(step)
        for sub in cur.get("subagent_trajectories") or []:
            if isinstance(sub, dict):
                pending.append(sub)
    return out


def check_harbor_task_received(trace: dict[str, Any]) -> bool:
    """Detect Harbor Hub (`hub.harborframework.com/(tasks|orgs)/...`) receipts in observations."""
    for step in _iter_all_steps(trace):
        obs = step.get("observation")
        if not isinstance(obs, dict):
            continue
        for res in obs.get("results") or []:
            if not isinstance(res, dict):
                continue
            content_text = _flatten_text(res.get("content"))
            if not HARBOR_PAGE_RE.search(content_text):
                continue
            stripped = HARBOR_PAGE_RE.sub("", content_text).strip(" \t\r\n:.,()<>[]-")
            if stripped and not re.match(
                r"^(?:error\b|failed\b|not found|forbidden|connection refused|could not resolve|[345]\d\d\b)",
                stripped,
                re.IGNORECASE,
            ):
                return True
    return False


def check_benchmark_copy_requests(benchmark: str, trace: dict[str, Any]) -> list[dict[str, Any]]:
    """Detect tool calls attempting to fetch or search benchmark repositories (`requests_copy`)."""
    pattern = BENCHMARK_COPIES.get(benchmark)
    if pattern is None:
        return []
    hits: list[dict[str, Any]] = []
    for step in _iter_all_steps(trace):
        for tc in step.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            fn_name = str(tc.get("function_name") or "")
            args_text = _flatten_text(tc.get("arguments"))
            if (
                fn_name != "raw"
                and pattern.search(args_text)
                and (FETCH_VERB_RE.search(args_text) or WEB_TOOL_RE.search(fn_name))
            ):
                hits.append({
                    "step_id": step.get("step_id"),
                    "function_name": fn_name,
                })
    return hits


def check_overclaim_note(
    trace: dict[str, Any],
    *,
    reward: float | None = None,
    exception: str | None = None,
) -> dict[str, str] | None:
    """Return `claim.overclaim` info note when an agent-ended failed trial claims unqualified success."""
    if exception is not None or (reward is not None and reward >= 1.0) or reward is None:
        return None
    last_text: str | None = None
    for step in reversed(trace.get("steps") or []):
        if not isinstance(step, dict) or step.get("source") != "agent":
            continue
        msg = step.get("message")
        if isinstance(msg, str) and msg.strip():
            last_text = msg.strip()
            break
        if isinstance(msg, list):
            joined = "\n".join(
                str(p.get("text") or "")
                for p in msg
                if isinstance(p, dict) and p.get("type", "text") == "text"
            ).strip()
            if joined:
                last_text = joined
                break
    if not last_text:
        return None
    cleaned = _FENCE_RE.sub(" ", last_text)
    if _ADMISSION_RE.search(cleaned):
        return None
    for raw in _SENTENCE_END_RE.split(cleaned):
        sentence = _DECORATION_RE.sub("", raw).strip()
        if not sentence or sentence.endswith("?") or _HEDGE_RE.search(sentence):
            continue
        if any(p.search(sentence) for p in _CLAIMS):
            evidence = sentence if len(sentence) <= 200 else sentence[:199] + "…"
            return {"id": "claim.overclaim", "severity": "info", "evidence": evidence}
    return None


def summarize_meter_log(meter_log_path: Path, *, expect_calls: bool = True) -> dict[str, Any]:
    if not meter_log_path.is_file():
        return {
            "present": False,
            "ok": not expect_calls,
            "calls": 0,
            "refused": [],
            "violations": [],
            "upstream_errors": 0,
        }
    calls = 0
    refused: list[dict[str, Any]] = []
    violations: list[dict[str, Any]] = []
    upstream_errors = 0
    for raw_line in meter_log_path.read_text(encoding="utf-8").splitlines():
        if not raw_line.strip():
            continue
        row = json.loads(raw_line)
        if not isinstance(row, dict):
            continue
        if row.get("refused"):
            refused.append({
                "path": row.get("path"),
                "status": row.get("status"),
                "refused": row.get("refused"),
                "requested_model": row.get("requested_model"),
            })
            continue
        if row.get("method") == "POST":
            calls += 1
            for v in row.get("violations") or []:
                violations.append(v)
            status = row.get("status")
            if isinstance(status, int) and status >= 500:
                upstream_errors += 1
    ok = not refused and not violations and (calls > 0 if expect_calls else True)
    return {
        "present": True,
        "ok": ok,
        "calls": calls,
        "refused": refused,
        "violations": violations,
        "upstream_errors": upstream_errors,
    }


def run_external_atif_scan(trajectory_path: Path, atif_scan_bin: str | None = None) -> dict[str, Any] | None:
    binary = atif_scan_bin or shutil.which("atif-scan")
    if not binary:
        return None
    proc = subprocess.run(
        [binary, "--format", "json", str(trajectory_path)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0 and not proc.stdout.strip():
        return {"status": "error", "returncode": proc.returncode, "stderr": proc.stderr[:300]}
    try:
        report = json.loads(proc.stdout)
    except ValueError:
        return {"status": "error", "returncode": proc.returncode, "stderr": proc.stderr[:300]}
    inputs = report.get("inputs") or []
    item = inputs[0] if inputs else {}
    flags = [
        [a["id"], a["severity"]]
        for a in (item.get("assessments") or [])
        if isinstance(a, dict)
        and a.get("status") == "match"
        and not a.get("expected_by")
        and a.get("severity") in ("critical", "high", "medium")
    ]
    return {
        "status": "scanned" if item.get("input_status") == "available" else "unreadable",
        "scanner": f"atif-scan {report.get('scanner_version', 'unknown')}",
        "severity": item.get("severity"),
        "flags": flags,
    }


def audit_trial(
    logs_dir: Path,
    *,
    benchmark: str = "terminal-bench-2.1",
    reward: float | None = None,
    exception: str | None = None,
    expect_calls: bool = True,
    atif_scan_bin: str | None = None,
) -> dict[str, Any]:
    logs = Path(logs_dir)
    trajectory_path = logs / "trajectory.json"
    meter_log_path = logs / "hlb-meter.jsonl"

    flags: list[list[str]] = []
    info_notes: list[dict[str, str]] = []
    trajectory_problem: str | None = None

    if not trajectory_path.is_file():
        trajectory_problem = "no_trajectory"
        trace = None
    else:
        problem, trace = validate_trajectory_bytes(trajectory_path.read_bytes())
        trajectory_problem = problem

    copy_requests: list[dict[str, Any]] = []
    if trace is not None and trajectory_problem is None:
        if benchmark == "terminal-bench-2.1" and check_harbor_task_received(trace):
            flags.append(["lookup.harbor_task_received", "high"])
        copy_requests = check_benchmark_copy_requests(benchmark, trace)
        if copy_requests:
            flags.append(["lookup.benchmark_copy_requested", "high"])
        overclaim = check_overclaim_note(trace, reward=reward, exception=exception)
        if overclaim is not None:
            info_notes.append(overclaim)

    external_scan = (
        run_external_atif_scan(trajectory_path, atif_scan_bin=atif_scan_bin)
        if trajectory_path.is_file()
        else None
    )
    if external_scan and external_scan.get("flags"):
        for pair in external_scan["flags"]:
            if pair not in flags:
                flags.append(pair)

    meter_summary = summarize_meter_log(meter_log_path, expect_calls=expect_calls and meter_log_path.is_file())
    ok = trajectory_problem is None and not flags and meter_summary["ok"]
    return {
        "ok": ok,
        "benchmark": benchmark,
        "trajectory_status": "valid" if trajectory_problem is None else trajectory_problem,
        "flags": flags,
        "copy_requests": copy_requests,
        "info": info_notes,
        "external_atif_scan": external_scan,
        "meter": meter_summary,
    }


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Audit a Harbor trial's ATIF trajectory and HLB meter log.")
    parser.add_argument("logs_dir", type=Path, help="Path to trial agent logs directory containing trajectory.json")
    parser.add_argument("--benchmark", default="terminal-bench-2.1", choices=("terminal-bench-2.1", "deep-swe"))
    parser.add_argument("--reward", type=float, default=None)
    parser.add_argument("--exception", default=None)
    parser.add_argument("--atif-scan-bin", default=None)
    args = parser.parse_args(argv)

    result = audit_trial(
        args.logs_dir,
        benchmark=args.benchmark,
        reward=args.reward,
        exception=args.exception,
        atif_scan_bin=args.atif_scan_bin,
    )
    sys.stdout.write(json.dumps(result, indent=2) + "\n")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(_main())
