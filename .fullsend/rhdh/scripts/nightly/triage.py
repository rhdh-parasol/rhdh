"""Plan, validate and report a batch of core E2E failures without forge writes."""

import argparse
import csv
import hashlib
import html
import json
import os
import re
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import prow
import related

DAY = 86400
SCHEMA = Path(__file__).resolve().parents[2] / "schemas/e2e-triage.schema.json"
FAILURES = {"FAILURE", "ERROR"}
TERMINAL = FAILURES | {"SUCCESS", "ABORTED"}
BATCH = 6


def dump(path, data):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(data, indent=2) + "\n")


def replay(path):
    """Replay public metadata without fetching logs or starting the agent."""
    rows = {}
    with path.open() as stream:
        for record in csv.DictReader(stream):
            job, build = prow.parse_url(record["prow_url"])
            key = f"{job}/{build}"
            rows[key] = {
                "key": key,
                "status": record["prow"],
                "start": int(
                    datetime.strptime(
                        record["start_utc"], "%Y-%m-%dT%H:%M:%S%z"
                    ).timestamp()
                ),
            }
    return list(rows.values())


def collect(scope, url, done, since):
    if url:
        job, build = prow.parse_url(url)
        return list(prow.discover(job, build, None, {}))
    jobs = (
        prow.PILOT
        if scope == "pilot"
        else [
            j
            for j in prow.JOBS
            if scope == "all" or j.startswith(prow.PREFIX + scope + "-e2e-")
        ]
    )
    if not jobs:
        raise ValueError("Unknown job scope")

    completed = {k for k, row in done.items() if row["status"] in TERMINAL}

    def scan(job):
        rows = []
        try:
            rows.extend(prow.discover(job, None, since, completed))
        except (OSError, ValueError, KeyError, TypeError):
            rows.append({"key": job, "status": "DISCOVERY_ERROR"})
        return rows

    with ThreadPoolExecutor(max_workers=6) as pool:
        return [r for group in pool.map(scan, jobs) for r in group]


def observations(info):
    """Keep independent assertions separate, even within one project."""
    failures = [p for p in info["projects"] if p["status"] != "passed"]
    for project in failures or [{"status": "job failed outside reported projects"}]:
        context = {k: v for k, v in project.items() if k != "tests"}
        for test in project.get("tests") or [None]:
            yield {**context, **({"test": test} if test else {})}


def fingerprint(observation):
    # Generic timeouts and incomplete runs need fresh investigation.
    test = observation.get("test")
    if not test or not test["error"] or test["error"] == "[redacted]":
        return None
    return hashlib.sha256(json.dumps(observation, sort_keys=True).encode()).hexdigest()


def plan(rows, history, *, offline=False):
    inputs = {"builds": {}, "observations": {}}
    repeats = []
    if offline:
        return inputs, repeats
    failures = sorted(
        (r for r in rows if r["status"] in FAILURES),
        key=lambda r: (history.get(r["key"], {}).get("attempts", 0), r["start"]),
    )
    previous = {}
    for run in sorted(history.values(), key=lambda r: r["start"]):
        for signature, finding in run.get("known", {}).items():
            previous[(run["key"].split("/")[0], signature)] = (run, finding)
    for row in failures[BATCH:]:
        row["status"] = "QUEUED"
    for row in failures[:BATCH]:
        key = row["key"]
        job = key.split("/")[0]
        try:
            info = prow.evidence(row)
        except (ValueError, OSError, KeyError, TypeError):
            row["status"] = "EVIDENCE_ERROR"
            continue
        if info.get("evidence_gap"):
            # Preserve the terminal Prow failure without asking the model to guess.
            row["evidence_gap"] = info["evidence_gap"]
            continue
        info["last_green"] = max(
            (
                r["start"]
                for r in list(history.values()) + rows
                if r["key"].split("/")[0] == job
                and r["status"] == "SUCCESS"
                and r["start"] < row["start"]
            ),
            default=None,
        )
        inputs["builds"][key] = info
        for item in observations(info):
            sig = fingerprint(item)
            cached = previous.get((job, sig))
            if cached and (info["last_green"] or 0) < cached[0]["start"] < row["start"]:
                repeats.append(
                    {"key": key, "previous": cached[0]["key"], "finding": cached[1]}
                )
                row.setdefault("known", {})[sig] = cached[1]
                continue
            obs_id = f"F{len(inputs['observations']) + 1}"
            inputs["observations"][obs_id] = {"key": key, **item}
    return inputs, repeats


def validate(result, inputs):
    from jsonschema import Draft202012Validator

    errors = Draft202012Validator(json.loads(SCHEMA.read_text())).iter_errors(result)
    if next(errors, None):
        raise ValueError("Fullsend output failed schema validation")
    ids = []
    for finding in result["findings"]:
        ids.extend(finding["observations"])
        for field in ("cause", "evidence", "next_check"):
            value = finding[field]
            if prow.SENSITIVE.search(value) or re.search(
                r"https?://|[\x00-\x1f]", value
            ):
                raise ValueError("Unsafe content in agent output")
    if Counter(ids) != Counter(inputs["observations"].keys()):
        raise ValueError("Each observation must be covered exactly once")


def link(key):
    return f"[{key.removeprefix(prow.PREFIX)}]({prow.PROW}{key})"


def safe(text):
    return html.escape(
        re.sub(r"([\\\x60*_{}\[\]()|#])", r"\\\1", text.replace("@", " at "))
    )


def project_summary(info):
    parts = []
    for project in info.get("projects", []):
        name = project.get("project", "reporting")
        status = project["status"]
        if project.get("count") is not None:
            status += f" ({project['count']})"
        if project.get("omitted_tests"):
            status += f", {project['omitted_tests']} beyond sample"
        parts.append(f"{name} {status}")
    return ", ".join(parts)


def sources(inputs):
    """Expose only a runner-built index. Raw evidence never goes in the report."""
    return {
        obs_id: {
            "build": item["key"],
            "project": item.get("project"),
            "status": item["status"],
        }
        for obs_id, item in inputs["observations"].items()
    }


def report(batch, findings):
    rows = batch["rows"]
    counts = Counter(r["status"] for r in rows)
    inputs = batch["inputs"]
    lines = [
        "## RHDH nightly E2E triage",
        "",
        " · ".join(f"{k} {v}" for k, v in sorted(counts.items()))
        or "No new builds in this window.",
        "",
        f"Fullsend findings: {len(findings)} · Repeated observations: {len(batch['repeats'])}",
    ]
    if inputs["observations"] and not findings:
        lines.extend(
            [
                "",
                "**No validated analysis.** The affected builds remain eligible for retry.",
            ]
        )
    for finding in findings:
        lines.extend(
            [
                "",
                f"### {finding['category']} · {finding['confidence']} confidence",
                "**Affected** — " + ", ".join(finding["observations"]),
                "",
                safe(finding["cause"]),
                "",
                safe(finding["evidence"]),
                "",
                "**Next check** — " + safe(finding["next_check"]),
            ]
        )
    lines.extend(related.summary(batch.get("related")))
    for repeat in batch["repeats"]:
        lines.append(
            f"- {link(repeat['key'])} repeats {link(repeat['previous'])} — "
            + safe(repeat["finding"]["cause"])
        )
    if rows:
        lines += [
            "",
            "### Build evidence",
            "",
            "| Observations | Prow build | Result | Projects |",
            "|---|---|---|---|",
        ]
    for row in rows:
        key = row["key"]
        ids = [i for i, item in inputs["observations"].items() if item["key"] == key]
        build = link(key) if "/" in key else key
        details = row.get("evidence_gap") or project_summary(
            inputs["builds"].get(key, {})
        )
        lines.append(
            f"| {', '.join(ids) or '—'} | {build} | {row['status']} | {details or '—'} |"
        )
    times = [
        (key, info["timeline"])
        for key, info in inputs["builds"].items()
        if info.get("timeline", {}).get("last_project")
    ]
    if times:
        lines += [
            "",
            "### Measured step timings",
            "",
            "The interval includes any work between the last project start and the test step failure.",
            "",
            "| Build log | Last project | Start UTC | Step failed UTC | Interval |",
            "|---|---|---|---|---|",
        ]
        for key, timeline in times:
            m, s = divmod(
                timeline["seconds_from_last_project_start_to_step_failure"], 60
            )
            url = f"{prow.GCS}/{prow.BUCKET}/logs/{key}/build-log.txt"
            lines.append(
                f"| [{key.split('/')[-1]}]({url}) | {timeline['last_project']} | "
                f"{timeline['starts'][-1]['started']} | {timeline['step_failed']} | {m}m {s}s |"
            )
    return "\n".join(lines) + "\n"


def finish(folder, result=None):
    batch = json.loads((folder / "batch.json").read_text())
    inputs, history = batch["inputs"], batch["history"]
    findings = []
    if result is not None:
        validate(result, inputs)
        findings = result["findings"]
    known = {}
    for finding in findings:
        for obs_id in finding["observations"]:
            item = inputs["observations"][obs_id].copy()
            key = item.pop("key")
            sig = fingerprint(item)
            if (
                sig
                and finding["confidence"] != "low"
                and finding["category"] != "unknown"
            ):
                known.setdefault(key, {})[sig] = {
                    k: finding[k] for k in ("cause", "category", "next_check")
                }
    waiting = (
        {o["key"] for o in inputs["observations"].values()} if not findings else set()
    )
    for row in batch["rows"]:
        key = row["key"]
        if batch["offline"]:
            continue
        if key in waiting or row["status"] == "EVIDENCE_ERROR":
            # One unavailable artifact or rejected batch must not block newer work.
            history[key] = {
                "key": key,
                "status": "RETRY",
                "start": row["start"],
                "attempts": history.get(key, {}).get("attempts", 0) + 1,
            }
        elif row["status"] in TERMINAL:
            row.setdefault("known", {}).update(known.get(key, {}))
            history[key] = row
    dump(folder / "state.json", history)
    dump(
        folder / "report.json",
        {
            "runs": batch["rows"],
            "findings": findings,
            "sources": sources(inputs),
            "timelines": {
                key: info["timeline"]
                for key, info in inputs["builds"].items()
                if info.get("timeline")
            },
            "repeats": batch["repeats"],
            "related": batch.get("related"),
        },
    )
    (folder / "summary.md").write_text(report(batch, findings))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["collect", "finish"])
    parser.add_argument("--folder", type=Path, required=True)
    parser.add_argument("--scope", default="pilot")
    parser.add_argument("--url", default="")
    parser.add_argument("--replay", type=Path)
    parser.add_argument("--related-prs", action="store_true")
    parser.add_argument("--output", type=Path, help="Fullsend run output root")
    args = parser.parse_args()
    folder = args.folder
    if args.command == "finish":
        files = list(args.output.glob("**/iteration-*/output/agent-result.json"))
        if not files:
            raise ValueError("Fullsend produced no findings")
        last = max(files, key=lambda f: int(f.parents[1].name.split("-")[-1]))
        finish(folder, json.loads(last.read_text()))
        return

    state = folder / "state.json"
    history = (
        json.loads(state.read_text())
        if state.exists() and not args.url and not args.replay
        else {}
    )
    history = {k: v for k, v in history.items() if v["start"] > time.time() - 30 * DAY}
    rows = (
        replay(args.replay)
        if args.replay
        else collect(args.scope, args.url, history, time.time() - 3 * DAY)
    )
    inputs, repeats = plan(rows, history, offline=bool(args.replay))
    dump(
        folder / "batch.json",
        {
            "history": history,
            "rows": rows,
            "inputs": inputs,
            "repeats": repeats,
            "offline": bool(args.replay),
            "related": related.lookup(inputs["builds"])
            if args.related_prs and inputs["builds"]
            else None,
        },
    )
    dump(folder / "target" / "evidence.json", inputs)
    # Always leave a usable report, even if the model or validation fails.
    finish(folder)
    print(dict(Counter(r["status"] for r in rows)))
    if os.getenv("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            print(f"analyze={str(bool(inputs['observations'])).lower()}", file=out)
            print(
                f"errors={sum(r['status'].endswith('_ERROR') or r['status'] == 'MISSING_START' for r in rows)}",
                file=out,
            )


if __name__ == "__main__":
    main()
