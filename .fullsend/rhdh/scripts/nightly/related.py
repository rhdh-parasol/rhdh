"""Identify public pull requests worth checking, without sharing their text."""

import json
import re
from urllib.request import urlopen

REPO = "redhat-developer/rhdh"
API = f"https://api.github.com/repos/{REPO}/pulls?state=open&per_page=100"
LIMIT = 5_000_000


def open_pulls():
    for page in range(1, 6):
        with urlopen(f"{API}&page={page}", timeout=15) as response:
            data = response.read(LIMIT + 1)
            if len(data) > LIMIT:
                raise ValueError("GitHub response too large")
            pulls = json.loads(data)
        yield from pulls
        if len(pulls) < 100:
            return
    raise ValueError("Incomplete GitHub listing")


def references(key, info):
    """Use exact identifiers. A shared branch or a generic project is insufficient."""
    yield "Prow build", key
    for project in info["projects"]:
        if project["status"] == "passed":
            continue
        name = project.get("project", "")
        if name and name not in ("showcase", "showcase-operator"):
            yield "deployment", name
        for test in project.get("tests", []):
            spec = test["spec"]
            if re.fullmatch(r"[\w./-]+/[\w.-]+\.spec\.[jt]sx?", spec):
                yield "test path", spec


def lookup(builds):
    matches = []
    try:
        for pull in open_pulls():
            number = pull["number"]
            if type(number) is not int or number < 1:
                raise ValueError("Invalid pull request number")
            text = pull["title"] + "\n" + (pull["body"] or "")
            for key, info in builds.items():
                if info["branch"] != pull["base"]["ref"]:
                    continue
                for kind, value in references(key, info):
                    if re.search(
                        r"(?<![\w.-])" + re.escape(value) + r"(?![\w-])", text
                    ):
                        matches.append({"pr": number, "build": key, "match": kind})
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
