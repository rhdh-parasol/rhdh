"""Discover failures, provide investigation tools and verify the resulting report."""

import argparse
import csv
import html
import json
import os
import re
import shutil
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import artifacts
import inspectors
import inventory
import playwright_trace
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
    """Allow structural matches for retired jobs only in offline CSV replay."""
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


def collect(jobs, url, done, since):
    if url:
        job, build = prow.parse_url(url)
        if job not in jobs:
            raise ValueError("This Prow job is not an active RHDH nightly")
        return list(prow.discover(job, build, None, {}))
    completed = {k for k, row in done.items() if row["status"] in TERMINAL}

    def scan(job):
        rows = []
        try:
            rows.extend(prow.discover(job, None, since, completed))
        except (OSError, ValueError, KeyError, TypeError):
            rows.append({"key": job, "status": "DISCOVERY_ERROR"})
        return rows

    with ThreadPoolExecutor(max_workers=8) as pool:
        return [r for group in pool.map(scan, jobs) for r in group]


def metadata(row):
    job, build = prow.parse_url(prow.PROW + row["key"])
    return {
        "key": job + "/" + build,
        "branch": prow.NIGHTLY.fullmatch(job)["branch"],
        "start": row["start"],
        "end": row.get("end"),
        "status": row["status"],
    }


def plan(rows, history):
    """Never read artifact bodies or choose a failure category in discovery."""
    builds = {}
    failures = sorted(
        (r for r in rows if r["status"] in FAILURES),
        key=lambda r: (history.get(r["key"], {}).get("attempts", 0), r["start"]),
    )
    for row in failures[BATCH:]:
        row["status"] = "QUEUED"
    for i, row in enumerate(failures[:BATCH], 1):
        case = f"F{i}"
        builds[case] = metadata(row)
        job = row["key"].split("/")[0]
        green = max(
            (
                r
                for r in [*history.values(), *rows]
                if r["key"].split("/")[0] == job
                and r["status"] == "SUCCESS"
                and r["start"] < row["start"]
            ),
            key=lambda r: r["start"],
            default=None,
        )
        if green:
            builds[f"G{i}"] = metadata(green)
            builds[case]["last_green"] = f"G{i}"
    return builds


def prepare(folder, builds):
    target = folder / "target"
    dump(target / "evidence.json", {"builds": builds})
    for name in ("artifacts.py", "inspectors.py", "playwright_trace.py"):
        shutil.copyfile(Path(__file__).with_name(name), target / name)


def read_index(log, builds):
    """Validate sandbox read records. Only selected fields enter the public report."""
    index = {}
    if not log.exists():
        return index
    if log.stat().st_size > 512_000:
        raise ValueError("Read index too large")
    for line in log.read_text().splitlines():
        item = json.loads(line)
        code = item.pop("id")
        if code != artifacts.receipt_id(item) or item["case"] not in builds:
            raise ValueError("Invalid read ID")
        path = artifacts.relative(item["path"])
        if item["member"]:
            artifacts.relative(item["member"])
        ref = item["ref"]
        if (
            ref
            and ref != builds[item["case"]]["branch"]
            and not re.fullmatch("[0-9a-f]{40}", ref)
        ):
            raise ValueError("Invalid source revision")
        if (
            item["view"] not in artifacts.VIEWS
            or type(item["bytes"]) is not int
            or not 0 <= item["bytes"] <= 2 * artifacts.LIMIT
        ):
            raise ValueError("Invalid read metadata")
        name = path.split("/")[-1]
        if not re.fullmatch(
            r"[a-zA-Z0-9_.-]{1,100}", name
        ) or inspectors.SENSITIVE.search(name):
            name = "artifact"
        if item["view"] in playwright_trace.VIEWS:
            member = item["member"].split("/")[-1]
            if re.fullmatch(
                r"[a-zA-Z0-9_.-]{1,80}", member
            ) and not inspectors.SENSITIVE.search(member):
                name += " / " + member
        index[code] = {
            "case": item["case"],
            "name": name,
            "bytes": item["bytes"],
            "view": item["view"],
            "source_ref": ref,
            "removed": item.get("removed") is True,
        }
    return index


def validate(result, builds, reads):
    from jsonschema import Draft202012Validator

    errors = Draft202012Validator(json.loads(SCHEMA.read_text())).iter_errors(result)
    if next(errors, None):
        raise ValueError("Fullsend output failed schema validation")
    required = {case for case in builds if case.startswith("F")}
    covered = set()
    for finding in result["findings"]:
        affected = set(finding["observations"])
        covered.update(affected)
        cited = set(finding["citations"])
        if not cited.issubset(reads):
            raise ValueError("Agent referenced a read outside this run")
        inspected = {
            reads[c]["case"]
            for c in cited
            if not reads[c]["source_ref"]
            and not reads[c].get("removed")
            and reads[c].get("view") not in ("trace", "zip")
        }
        if finding["category"] != "unknown" and not affected.issubset(inspected):
            raise ValueError(
                "A diagnosis requires artifact evidence for each affected build"
            )
        for field in ("cause", "evidence", "next_check"):
            value = finding[field]
            if inspectors.SENSITIVE.search(value) or re.search(
                r"https?://|[\x00-\x1f]", value
            ):
                raise ValueError("Unsafe content in agent output")
    # Independent causes in the same build may share an F number.
    if covered != required:
        raise ValueError("Each failed build must be accounted for")


def link(key):
    return f"[{key.removeprefix(prow.PREFIX)}]({prow.PROW}{key})"


def safe(text):
    return html.escape(
        re.sub(r"([\\\x60*_{}\[\]()|#])", r"\\\1", text.replace("@", " at "))
    )


def report(batch, findings, reads, matches):
    rows = batch["rows"]
    builds = batch["builds"]
    counts = Counter(r["status"] for r in rows)
    lines = [
        "## RHDH nightly E2E triage",
        "",
        f"Jobs in scope {batch['job_count']} · Findings {len(findings)} · Selected reads {len(reads)}",
        "",
        " · ".join(f"{k} {v}" for k, v in sorted(counts.items()))
        or "No new builds in this window.",
    ]
    if builds and not findings:
        lines.extend(
            [
                "",
                "**No validated analysis.** These failures remain eligible for investigation.",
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
                "",
                "**Reads** — "
                + (", ".join(finding["citations"]) or "No usable evidence"),
            ]
        )
    lines.extend(related.summary(matches))
    if reads:
        lines.extend(
            [
                "",
                "### Selected evidence",
                "",
                "| Citation | File | View | Bytes read |",
                "|---|---|---|---:|",
            ]
        )
        for code, item in reads.items():
            ref = " at " + item["source_ref"] if item["source_ref"] else ""
            if item.get("removed"):
                ref += " (removed by Prow)"
            lines.append(
                f"| {code} | {safe(item['name'] + ref)} | {item['view']} | {item['bytes']} |"
            )
    if builds:
        lines.extend(["", "### Investigation scope", ""])
        for case, build in builds.items():
            lines.append(f"- {case} · {link(build['key'])} · {build['status']}")
    if rows:
        lines.extend(
            ["", "### Discovery", "", "| Job or build | Status |", "|---|---|"]
        )
        for row in rows:
            key = row["key"]
            lines.append(f"| {link(key) if '/' in key else key} | {row['status']} |")
    return "\n".join(lines) + "\n"


def finish(folder, result=None, reads=None):
    batch = json.loads((folder / "batch.json").read_text())
    builds, history = batch["builds"], batch["history"]
    findings = []
    reads = reads or {}
    matches = None
    if result is not None:
        validate(result, builds, reads)
        findings = result["findings"]
        if batch["related_prs"]:
            matches = related.lookup(builds, findings)
    unresolved = {
        case
        for finding in findings
        if not finding["citations"]
        for case in finding["observations"]
    }
    waiting = {
        b["key"]
        for case, b in builds.items()
        if case.startswith("F") and (not findings or case in unresolved)
    }
    for row in batch["rows"]:
        key = row["key"]
        if batch["offline"]:
            continue
        if key in waiting:
            history[key] = {
                "key": key,
                "status": "RETRY",
                "start": row["start"],
                "attempts": history.get(key, {}).get("attempts", 0) + 1,
            }
        elif row["status"] in TERMINAL:
            history[key] = row
    if not batch["offline"]:
        dump(folder / "state.json", history)
    dump(
        folder / "report.json",
        {
            "runs": batch["rows"],
            "job_count": batch["job_count"],
            "builds": builds,
            "findings": findings,
            "reads": reads,
            "related": matches,
        },
    )
    (folder / "summary.md").write_text(report(batch, findings, reads, matches))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["collect", "finish"])
    parser.add_argument("--folder", type=Path, required=True)
    parser.add_argument("--scope", default="all")
    parser.add_argument("--url", default="")
    parser.add_argument("--replay", type=Path)
    parser.add_argument("--related-prs", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    folder = args.folder
    if args.command == "finish":
        files = list(args.output.glob("**/iteration-*/output/agent-result.json"))
        if not files:
            raise ValueError("Fullsend produced no findings")
        last = max(files, key=lambda f: int(f.parents[1].name.split("-")[-1]))
        builds = json.loads((folder / "batch.json").read_text())["builds"]
        reads = read_index(last.with_name("reads.jsonl"), builds)
        finish(folder, json.loads(last.read_text()), reads)
        return
    state = folder / "state.json"
    history = (
        json.loads(state.read_text())
        if state.exists() and not args.url and not args.replay
        else {}
    )
    history = {k: v for k, v in history.items() if v["start"] > time.time() - 30 * DAY}
    if args.replay:
        rows = replay(args.replay)
        jobs = {r["key"].split("/")[0] for r in rows}
        builds = {}
    else:
        jobs = inventory.active_jobs("all" if args.url else args.scope)
        rows = collect(jobs, args.url, history, time.time() - 3 * DAY)
        builds = plan(rows, history)
    dump(
        folder / "batch.json",
        {
            "history": history,
            "rows": rows,
            "builds": builds,
            "job_count": 1 if args.url and not args.replay else len(jobs),
            "offline": bool(args.replay),
            "related_prs": args.related_prs,
        },
    )
    prepare(folder, builds)
    finish(folder)
    print(f"{len(jobs)} jobs discovered", dict(Counter(r["status"] for r in rows)))
    if os.getenv("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            print(f"analyze={str(bool(builds)).lower()}", file=out)
            print(
                f"errors={sum(r['status'].endswith('_ERROR') or r['status'] == 'MISSING_START' for r in rows)}",
                file=out,
            )


if __name__ == "__main__":
    main()
