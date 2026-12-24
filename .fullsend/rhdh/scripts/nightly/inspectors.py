"""Optional local views over selected bytes. No remote reads."""

import json
import re
from datetime import datetime
from xml.etree import ElementTree

ANSI = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
SENSITIVE = re.compile(
    r"(?i)password|authorization|bearer |cookie|token|private.key|client.secret|"
    r"credentials|[a-z0-9+=_-]{48,}|https?://\S+[@?]|gh[pousr]_|github_pat_"
)


def clean(line):
    text = " ".join(ANSI.sub("", line).split())
    if SENSITIVE.search(text):
        return "[redacted]"
    return re.sub(r"https?://\S+", "[URL]", text)[:300]


def failed_tests(xml):
    if "<!DOCTYPE" in xml or "<!ENTITY" in xml:
        raise ValueError("invalid JUnit")
    tests = []
    for case in ElementTree.fromstring(xml).iter("testcase"):
        for child in case:
            if child.tag in ("failure", "error"):
                message = child.get("message") or child.text or ""
                tests.append(
                    {
                        "spec": clean(case.get("classname", "")),
                        "name": clean(case.get("name", "")),
                        "error": clean(message),
                    }
                )
                break
    return tests


def project_timeline(log):
    """Project starts are measured from shell markers, never inferred from a trace tail."""
    starts = []
    failed_at = None
    for line in log.splitlines():
        text = ANSI.sub("", line)
        match = re.search(r"\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\]", text)
        if not match:
            continue
        name = re.search(r"Running Playwright project '([a-zA-Z0-9_.-]{1,100})'", text)
        if name:
            starts.append({"project": name[1], "started": match[1]})
        if "Step phase test failed after" in text:
            failed_at = match[1]
    if not starts:
        return {}
    timeline = {"starts": starts[-20:]}
    if failed_at:
        timeline["step_failed"] = failed_at
        elapsed = datetime.strptime(
            failed_at, "%Y-%m-%dT%H:%M:%SZ"
        ) - datetime.strptime(starts[-1]["started"], "%Y-%m-%dT%H:%M:%SZ")
        if elapsed.total_seconds() >= 0:
            timeline["last_project"] = starts[-1]["project"]
            timeline["seconds_from_last_project_start_to_step_failure"] = int(
                elapsed.total_seconds()
            )
    return timeline


def progress(log):
    # Both build logs and standalone JSONL can contain runtime events.
    lines = [
        line.partition("[runtime] ")[2]
        for line in log.splitlines()
        if "[runtime] {" in line
    ]
    if not lines:
        lines = log.splitlines()
    events = []
    phases = {}
    for line in lines:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue  # The process can be killed mid-record.
        if not isinstance(event, dict) or not isinstance(event.get("phase"), str):
            continue
        phase = clean(event["phase"])
        if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,64}", phase):
            continue
        if event.get("event") in ("completed", "failed") and isinstance(
            event.get("durationMs"), int
        ):
            metrics = phases.setdefault(phase, {"count": 0, "sum_ms": 0})
            metrics["count"] += 1
            metrics["sum_ms"] += event["durationMs"]
        events.append(
            {
                k: clean(str(event[k]))
                for k in (
                    "timestamp",
                    "phase",
                    "event",
                    "provider",
                    "installMethod",
                    "retry",
                    "durationMs",
                    "errorCode",
                )
                if k in event
            }
        )
    for metric in phases.values():
        metric["mean_ms"] = round(metric["sum_ms"] / metric["count"])
    return {
        "phase_totals": dict(
            sorted(phases.items(), key=lambda p: -p[1]["sum_ms"])[:10]
        ),
        "last_events": sorted(events, key=lambda e: e.get("timestamp", ""))[-6:],
    }
