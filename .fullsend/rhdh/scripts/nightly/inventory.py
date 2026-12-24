"""Resolve the currently configured RHDH periodics from openshift/release."""

import base64
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

import prow
import yaml

API = "https://api.github.com/repos/openshift/release"
DIRECTORY = "ci-operator/jobs/redhat-developer/rhdh"


def github(path):
    headers = {"Accept": "application/vnd.github+json"}
    if token := os.getenv("INVENTORY_TOKEN"):
        headers["Authorization"] = "Bearer " + token
    with urlopen(Request(API + path, headers=headers), timeout=25) as response:
        data = response.read(4_000_001)
        if len(data) > 4_000_000:
            raise ValueError("Inventory response exceeds limit")
        return json.loads(data)


def parse(document):
    for job in yaml.safe_load(document)["periodics"]:
        name = job["name"]
        match = prow.NIGHTLY.fullmatch(name)
        if (
            not match
            or job.get("disabled")
            or not (job.get("cron") or job.get("interval"))
        ):
            continue
        if any(
            ref.get("org") == "redhat-developer"
            and ref.get("repo") == "rhdh"
            and ref.get("base_ref") == match["branch"]
            for ref in job.get("extra_refs", [])
        ):
            yield name


def active_jobs(scope="all"):
    # Fetch the exact blob IDs from one directory snapshot, even during a release cut.
    entries = github("/contents/" + DIRECTORY)
    if not isinstance(entries, list) or len(entries) >= 1000:
        raise ValueError("Incomplete OpenShift CI directory listing")
    blobs = [
        entry["sha"]
        for entry in entries
        if entry["type"] == "file"
        and entry["name"].endswith(("-periodics.yaml", "-periodics.yml"))
    ]

    def jobs(sha):
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ValueError("Invalid OpenShift CI blob")
        blob = github("/git/blobs/" + sha)
        if blob["sha"] != sha or blob.get("truncated") or blob["encoding"] != "base64":
            raise ValueError("Invalid OpenShift CI snapshot")
        return list(parse(base64.b64decode(blob["content"])))

    with ThreadPoolExecutor(max_workers=5) as pool:
        found = sorted({name for group in pool.map(jobs, blobs) for name in group})
    selected = [
        job
        for job in found
        if scope == "all" or prow.NIGHTLY.fullmatch(job)["branch"] == scope
    ]
    if not selected:
        raise ValueError("No active core E2E nightlies for the requested scope")
    return selected
