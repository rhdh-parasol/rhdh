"""Read-only OpenShift CI client. All requests stay on the public results bucket."""

import json
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

BUCKET = "test-platform-results-public"
GCS = "https://storage.googleapis.com"
PROW = f"https://prow.ci.openshift.org/view/gs/{BUCKET}/logs/"
PREFIX = "periodic-ci-redhat-developer-rhdh-"
NIGHTLY = re.compile(
    PREFIX
    + r"(?P<branch>main|release-[0-9]+(?:[.][0-9]+)*)-e2e-(?P<suite>[a-z0-9][a-z0-9.-]*-nightly)"
)


def parse_url(url):
    job, _, build = url.removeprefix(PROW).rstrip("/").partition("/")
    if (
        not url.startswith(PROW)
        or not NIGHTLY.fullmatch(job)
        or not re.fullmatch(r"[0-9]{19,20}", build)
    ):
        raise ValueError("Expected a core nightly Prow URL")
    return job, build


def read(url, *, missing=None, limit=2_000_000):
    request = Request(url)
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


def listing(prefix):
    params = {
        "prefix": prefix,
        "delimiter": "/",
        "fields": "prefixes,nextPageToken",
    }
    for _ in range(50):
        page = json.loads(read(f"{GCS}/storage/v1/b/{BUCKET}/o?" + urlencode(params)))
        for path in page.get("prefixes", []):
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
            yield {"key": job, "status": "NO_BUILDS"}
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
        if result not in (None, "FAILURE", "ERROR", "SUCCESS", "ABORTED"):
            result = "METADATA_ERROR"
        yield {
            "key": key,
            "start": start,
            "end": finished.get("timestamp"),
            "status": result or "PENDING",
        }
