"""Identify public pull requests worth checking, without sharing their text."""

import json
import os
import re
from urllib.request import Request, urlopen

REPO = "redhat-developer/rhdh"
API = f"https://api.github.com/repos/{REPO}/pulls?state=open&per_page=100"
LIMIT = 5_000_000


def open_pulls():
    headers = {}
    if token := os.getenv("PULL_LOOKUP_TOKEN"):
        headers["Authorization"] = "Bearer " + token
    for page in range(1, 6):
        with urlopen(
            Request(f"{API}&page={page}", headers=headers), timeout=25
        ) as response:
            data = response.read(LIMIT + 1)
            if len(data) > LIMIT:
                raise ValueError("GitHub response too large")
            pulls = json.loads(data)
        yield from pulls
        if len(pulls) < 100:
            return
    raise ValueError("Incomplete GitHub listing")


def references(case, info, findings):
    """Only consider exact references surfaced during this investigation."""
    yield "Prow build", info["key"]
    for finding in findings:
        if case not in finding["observations"]:
            continue
        text = " ".join(finding[k] for k in ("cause", "evidence", "next_check"))
        for name in re.findall(r"\bshowcase-[a-z0-9-]+", text):
            if name != "showcase-operator":
                yield "deployment", name
        for spec in re.findall(r"[\w./-]+/[\w.-]+[.]spec[.][jt]sx?", text):
            yield "test path", spec


def lookup(builds, findings):
    matches = []
    try:
        for pull in open_pulls():
            number = pull["number"]
            if type(number) is not int or number < 1:
                raise ValueError("Invalid pull request number")
            text = pull["title"] + "\n" + (pull["body"] or "")
            for case, info in builds.items():
                if not case.startswith("F") or info["branch"] != pull["base"]["ref"]:
                    continue
                for kind, value in references(case, info, findings):
                    if re.search(
                        r"(?<![\w.-])" + re.escape(value) + r"(?![\w-])", text
                    ):
                        matches.append(
                            {"pr": number, "build": info["key"], "match": kind}
                        )
                        break
    except (ValueError, OSError, KeyError, TypeError):
        return {"complete": False, "matches": matches}
    return {"complete": True, "matches": matches}


def summary(result):
    if not result:
        return []
    lines = ["", "### Related open core PRs", ""]
    if not result["complete"]:
        lines.append("PR lookup incomplete. Check open core PRs manually.")
    elif not result["matches"]:
        lines.append("No exact references found in open PRs on the same branch.")
    if result["matches"]:
        lines.append("Verify each match before assuming the PR addresses the failure.")
        lines.append("")
    groups = {}
    for match in result["matches"]:
        groups.setdefault((match["pr"], match["match"]), []).append(
            match["build"].split("/")[-1]
        )
    for (number, kind), builds in groups.items():
        url = f"https://github.com/{REPO}/pull/{number}"
        lines.append(
            f"- [Core PR #{number}]({url}) mentions the {kind} for {', '.join(builds)}."
        )
    return lines
