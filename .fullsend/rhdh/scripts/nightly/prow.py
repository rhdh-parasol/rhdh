"""Read-only OpenShift CI client. All requests stay on the public results bucket."""

import json
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import urlopen
from xml.etree import ElementTree

BUCKET = "test-platform-results-public"
GCS = "https://storage.googleapis.com"
PROW = f"https://prow.ci.openshift.org/view/gs/{BUCKET}/logs/"
JOBS = Path(__file__).with_name("jobs.txt").read_text().splitlines()
PREFIX = "periodic-ci-redhat-developer-rhdh-"
PILOT = [f"{PREFIX}main-e2e-ocp-{method}-nightly" for method in ("helm", "operator")]


def parse_url(url):
    job, _, build = url.removeprefix(PROW).rstrip("/").partition("/")
    if (
        not url.startswith(PROW)
        or job not in JOBS
        or not re.fullmatch(r"[0-9]{19,20}", build)
    ):
        raise ValueError("Expected a core nightly Prow URL from jobs.txt")
    return job, build


def read(url, *, missing=None, limit=2_000_000, tail=False):
    from urllib.request import Request

    request = Request(url, headers={"Range": f"bytes=-{limit}"} if tail else {})
    for attempt in range(3):
        try:
            with urlopen(request, timeout=15) as response:
                data = response.read(limit + 1)
                if len(data) > limit:
                    raise ValueError("object too large")
                return data.decode("utf-8", errors="replace")
        except HTTPError as exc:
            if exc.code == 404 and missing is not None:
                return missing
            if exc.code < 500 and exc.code != 429:
                raise
        except (URLError, TimeoutError):
            pass
        if attempt < 2:
            time.sleep(2**attempt)
    raise OSError("GCS request failed after retries")


def fetch(path, **options):
    return read(f"{GCS}/{BUCKET}/" + quote(path), **options)


def listing(prefix, *, files=False):
    params = {
        "prefix": prefix,
        "delimiter": "/",
        "fields": "prefixes,items(name),nextPageToken",
    }
    for _ in range(50):
        page = json.loads(read(f"{GCS}/storage/v1/b/{BUCKET}/o?" + urlencode(params)))
        paths = (
            (i["name"] for i in page.get("items", []))
            if files
            else page.get("prefixes", [])
        )
        for path in paths:
            if path.startswith(prefix):
                yield path
        if not page.get("nextPageToken"):
            return
        params["pageToken"] = page["nextPageToken"]
    raise ValueError("GCS listing exceeded page limit")


def discover(job, build, since, done):
    """Walk newest first, including reruns and unfinished builds across midnight."""
    prefix = f"logs/{job}/"
    if build:
        ids = [build]
    else:
        ids = sorted(
            {
                s[len(prefix) : -1]
                for s in listing(prefix)
                if re.fullmatch(r"[0-9]{19,20}/", s[len(prefix) :])
            },
            key=int,
            reverse=True,
        )
        if not ids:
            raise ValueError("empty Prow listing")
    for number in ids:
        key = f"{job}/{number}"
        if key in done:
            continue
        base = f"logs/{key}/"
        start = json.loads(fetch(base + "started.json", missing="{}")).get("timestamp")
        if start and since and start < since:
            break
        if not start:
            yield {"key": key, "status": "MISSING_START"}
            continue
        finished = json.loads(fetch(base + "finished.json", missing="{}"))
        result = finished.get("result")
        if result is None and isinstance(finished.get("passed"), bool):
            result = "SUCCESS" if finished["passed"] else "FAILURE"
        yield {
            "key": key,
            "start": start,
            "end": finished.get("timestamp"),
            "status": result or "PENDING",
        }


ANSI = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
SENSITIVE = re.compile(
    r"(?i)password|authorization|bearer |cookie|token|private.key|client.secret|"
    r"credentials|[a-z0-9+/=_-]{48,}|https?://\S+[@?]|gh[pousr]_|github_pat_"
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


def progress(root):
    events = []
    paths = list(listing(root + "runtime-progress/", files=True))
    for path in paths[:12]:
        if not re.fullmatch(r"[\w.-]+\.jsonl", path.rsplit("/", 1)[-1]):
            continue
        for line in fetch(path, limit=100_000).splitlines():
            event = json.loads(line)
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
    return sorted(events, key=lambda e: e.get("timestamp", ""))[-6:]


def deployments(root):
    fields = (
        "DEPLOYMENT_NAMESPACE",
        "FAILED_TO_DEPLOY",
        "TEST_FAILED",
        "NUMBER_OF_TEST_FAILED",
    )
    columns = [
        fetch(
            root + "reporting/STATUS_" + field + ".txt", missing="", limit=16_384
        ).splitlines()
        for field in fields
    ]
    if not any(columns):
        return []
    if len(set(map(len, columns))) != 1 or len(columns[0]) > 20:
        return [{"status": "incomplete reporting arrays"}]

    results = []
    for label, deploy, failed, count in zip(*columns):
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}", label):
            raise ValueError("unexpected deployment label")
        target = root + label + "/"
        item = {"project": label}
        if deploy == "true":
            item["status"] = "deployment failed"
        elif deploy == failed == "false":
            item["status"] = "passed"
        elif deploy == "false" and failed == "true":
            item["status"] = (
                "tests failed" if count.isdigit() and int(count) else "incomplete"
            )
            item["count"] = int(count) if count.isdigit() else None
            xml = fetch(target + "junit-results.xml", missing="", limit=6_000_000)
            if xml:
                try:
                    item["tests"] = failed_tests(xml)[:12]
                except (ElementTree.ParseError, ValueError):
                    item["junit"] = "unreadable"
            if label == "showcase-runtime":
                item["progress"] = progress(target)
        else:
            item["status"] = "invalid reporting flags"
        results.append(item)
    return results


def evidence(row):
    job, number = row["key"].split("/")
    branch, suite = job.removeprefix(PREFIX).split("-e2e-", 1)
    base = f"logs/{job}/{number}/"
    log = fetch(base + "build-log.txt", limit=350_000, tail=True, missing="")
    signals = []
    for line in log.splitlines():
        text = ANSI.sub("", line)
        if re.search(
            r"(?i)did not finish before|step .* failed after|error: |failed to (deploy|claim)|"
            r"crashloopbackoff|imagepullbackoff|timed out|playwright project .+ RESULT:",
            text,
        ):
            signal = clean(text)
            if signal not in signals and signal != "[redacted]":
                signals.append(signal)
    info = {
        **row,
        "branch": branch,
        "suite": suite,
        "signals": signals[-12:],
        "projects": [],
    }
    path = base + f"artifacts/e2e-{suite}/redhat-developer-rhdh-"
    for step in listing(path):
        if step.startswith(path + "send-") or not re.fullmatch(
            r"[\w.-]+/", step[len(path) :]
        ):
            continue
        projects = deployments(step + "artifacts/")
        if projects:
            info["projects"].extend(projects)
            info["step"] = step[len(base) :]
    if not info["projects"] and not info["signals"]:
        info["signals"].append("No structured failure evidence available")
    return info
