"""Browse metadata for one Prow build, then request specific evidence on demand."""

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import quote, urlencode
from xml.etree import ElementTree

import playwright_trace
from inspectors import ANSI, clean, failed_tests, progress, project_timeline

STORE = "https://storage.googleapis.com"
BUCKET = "test-platform-results-public"
SOURCE = "https://raw.githubusercontent.com/redhat-developer/rhdh"
LIMIT = 4 * 1024 * 1024
BUDGET = 48 * 1024 * 1024
MAX_REQUESTS = 140
VIEWS = ["text", "image", "zip", "junit", "timing", "trace", *playwright_trace.VIEWS]
REMOVED = b"This file contained potentially sensitive information and has been removed."
PRIVATE = re.compile(
    r"(?i)(?:^|/)(?:secrets?|kubeconfig|audit-logs?|credentials|private[-_]key)(?:[./_-]|$)|[.](?:pem|key|p12)$"
)


def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()[:12]


def relative(path):
    if (
        not path
        or len(path) > 1024
        or re.search(r"[\x00-\x1f\\\x7f]", path)
        or any(p in ("", ".", "..") for p in path.split("/"))
    ):
        raise ValueError("Expected a relative object name")
    return path


def download(url, limit, span=None):
    """Use the image's proxy-aware curl. No shell, redirects or config files."""
    args = [
        "curl",
        "--disable",
        "--fail",
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--max-time",
        "25",
        "--retry",
        "1",
        "--max-filesize",
        str(limit),
        "--write-out",
        "%{http_code}",
    ]
    if span:
        args.extend(["--range", span])
    data = subprocess.run(
        [*args, url], check=True, capture_output=True, timeout=60
    ).stdout
    body, status = data[:-3], data[-3:]
    if len(body) > limit or status not in (b"200", b"206"):
        raise ValueError("Unexpected HTTP response")
    return body, status == b"206"


def portion(body, span):
    if not span:
        return body
    start, end = span.split("-")
    return body[int(start) : int(end) + 1] if start else body[-int(end) :]


class Browser:
    def __init__(self, case, build, cache, output):
        self.case = case
        self.build = build
        self.root = "logs/" + build["key"] + "/"
        self.cache = cache
        self.output = output
        cache.mkdir(mode=0o700, parents=True, exist_ok=True)
        output.mkdir(parents=True, exist_ok=True)

    def request(self, url, limit, span=None):
        # GCS can decompress an object transparently and ignore Range. Cache a
        # bounded HTTP 200 once, then slice it locally. Only 206 is already sliced.
        whole = self.cache / digest(url + "#whole")
        if whole.is_file():
            return portion(whole.read_bytes(), span)
        part = self.cache / digest(url + "#" + str(span))
        if part.is_file():
            return part.read_bytes()
        existing = list(self.cache.iterdir())
        available = BUDGET - sum(p.stat().st_size for p in existing)
        if len(existing) >= MAX_REQUESTS or available < limit:
            raise ValueError("Investigation transfer budget exhausted")
        cap = min(available, LIMIT) if span else limit
        data, partial = download(url, cap, span)
        if partial and (not span or len(data) > limit):
            raise ValueError("Invalid range response")
        with tempfile.NamedTemporaryFile(dir=self.cache, delete=False) as tmp:
            tmp.write(data)
        Path(tmp.name).replace(part if partial else whole)
        return data if partial else portion(data, span)

    def list(self, folder="", recursive=False, match="", page=1, skip=0):
        """One page of object metadata. Page tokens remain local to this helper."""
        prefix = self.root + (relative(folder.rstrip("/")) + "/" if folder else "")
        params = {
            "prefix": prefix,
            "fields": "prefixes,items(name,size),nextPageToken",
            "maxResults": 1000,
        }
        if not recursive:
            params["delimiter"] = "/"
        for i in range(1, page + 1):
            url = f"{STORE}/storage/v1/b/{BUCKET}/o?" + urlencode(params)
            result = json.loads(self.request(url, 2_000_000))
            token = result.get("nextPageToken")
            if i < page:
                if not token:
                    raise ValueError("No further metadata page")
                params["pageToken"] = token
        entries = []
        for name in result.get("prefixes", []):
            if name.startswith(prefix):
                entries.append((name[len(self.root) :], None))
        for item in result.get("items", []):
            if item["name"].startswith(prefix):
                entries.append((item["name"][len(self.root) :], int(item["size"])))
        matches = [(p, n) for p, n in entries if match.casefold() in p.casefold()]
        return {
            "page": page,
            "more_pages": bool(token),
            "entries_on_page": len(entries),
            "matches": len(matches),
            "next_skip": skip + 80 if len(matches) > skip + 80 else None,
            "objects": [
                {"path": name, "bytes": size}
                for name, size in matches[skip : skip + 80]
            ],
        }

    def open(self, args):
        path = relative(args.path)
        if PRIVATE.search(path) or PRIVATE.search(args.member):
            raise ValueError("Sensitive object excluded")
        if args.action == "source":
            ref = args.revision or self.build["branch"]
            if args.revision and not re.fullmatch("[a-f0-9]{40}", ref):
                raise ValueError("Use a full commit SHA")
            url = f"{SOURCE}/{quote(ref, safe='')}/{quote(path)}"
        else:
            ref = ""
            url = f"{STORE}/{BUCKET}/{quote(self.root + path)}"
        if not 0 < args.bytes <= LIMIT or args.offset < 0:
            raise ValueError("Select 1 to 4194304 bytes at a nonnegative offset")
        if args.view in playwright_trace.VIEWS:
            playwright_trace.validate(args)
        elif args.call or args.failed:
            raise playwright_trace.TraceError(
                "Use a trace stream view for these filters."
            )
        if args.view in ("zip", "trace") or args.member:
            if args.action != "read":
                raise ValueError("ZIP access is for build artifacts")
            # Query object size separately. The archive itself can be gigabytes.
            name = quote(self.root + path, safe="")
            meta = f"{STORE}/storage/v1/b/{BUCKET}/o/{name}?fields=size"
            size = int(json.loads(self.request(meta, 1024))["size"])
            reader = RemoteZip(self, url, size)
            if size <= 100 and reader.read().strip() == REMOVED:
                value = "Public file removed by Prow. No contents available."
            else:
                value = self.archive(reader, args)
            n = reader.transferred

        else:
            span = (
                f"-{args.bytes}"
                if args.tail
                else f"{args.offset}-{args.offset + args.bytes - 1}"
            )
            data = self.request(url, args.bytes, span)
            value = self.render(data, args)
            n = len(data)
        record = {
            "case": self.case,
            "path": path,
            "ref": ref,
            "view": args.view,
            "bytes": n,
            "member": args.member,
            "offset": -args.bytes if args.tail else args.offset,
        }
        if isinstance(value, str):
            # Only removal notices return a plain string.
            record["removed"] = True
        # Distinguish different filtered pages of the same stream without
        # copying search terms or trace data into the read log.
        if args.view in playwright_trace.VIEWS or args.view == "trace":
            record["selection"] = digest(
                json.dumps([args.match, args.skip, args.tail, args.call, args.failed])
            )
        code = receipt_id(record)
        with (self.output / "reads.jsonl").open("a") as out:
            out.write(json.dumps({"id": code, **record}) + "\n")
        return {"cite": code, "bytes": n, "content": value}

    def archive(self, reader, args):
        with zipfile.ZipFile(reader) as z:
            if args.view == "trace":
                if args.member:
                    raise ValueError("Use a stream view with --member")
                return playwright_trace.index(z.infolist(), args)
            if not args.member:
                if args.view != "zip":
                    raise ValueError("Select a member or use --view zip")
                names = [
                    {"name": i.filename, "bytes": i.file_size}
                    for i in z.infolist()
                    if args.match.casefold() in i.filename.casefold()
                ]
                value = {
                    "matches": len(names),
                    "members": names[args.skip : args.skip + 80],
                }
            else:
                item = z.getinfo(relative(args.member))
                stream = args.view in playwright_trace.VIEWS
                max_size = playwright_trace.EXPANDED_LIMIT if stream else LIMIT
                if (
                    item.file_size > max_size
                    or item.compress_size > LIMIT
                    or item.flag_bits & 1
                ):
                    raise ValueError("Member too large or encrypted")
                if stream:
                    if item.compress_type not in (
                        zipfile.ZIP_STORED,
                        zipfile.ZIP_DEFLATED,
                    ):
                        raise ValueError("Unsupported trace compression")
                    return playwright_trace.inspect(z.read(item), args)
                value = self.render(z.read(item), args)
        return value

    def render(self, data, args):
        if data.strip() == REMOVED:
            return "Public file removed by Prow. No contents available."
        if args.view == "image":
            if data.startswith(b"\x89PNG\r\n\x1a\n"):
                ext = ".png"
            elif data.startswith(b"\xff\xd8\xff"):
                ext = ".jpg"
            else:
                raise ValueError("Expected PNG or JPEG")
            with tempfile.NamedTemporaryFile(
                suffix=ext, dir=self.cache, delete=False
            ) as f:
                f.write(data)
            return {"inspect_with_Read": f.name}
        body = data.decode("utf8", errors="replace")
        if args.view == "junit":
            failures = failed_tests(body)
            return {
                "count": len(failures),
                "tests": failures[args.skip : args.skip + 30],
            }
        if args.view == "timing":
            return {"timeline": project_timeline(body), "runtime": progress(body)}
        if args.view != "text":
            raise ValueError("Invalid view for a member")
        lines = [
            (i, clean(line))
            for i, line in enumerate(ANSI.sub("", body).splitlines(), 1)
            if args.match.casefold() in line.casefold()
        ]
        if args.tail:
            lines.reverse()
        return {
            "matching_lines": len(lines),
            "lines": lines[args.skip : args.skip + 60],
        }


def receipt_id(record):
    return record["case"] + "-" + digest(json.dumps(record, sort_keys=True))


class RemoteZip(io.RawIOBase):
    """Seek with HTTP ranges so a trace index or a screenshot needs no full archive."""

    def __init__(self, browser, url, size):
        self.browser = browser
        self.url = url
        self.size = size
        self.position = 0
        self.transferred = 0

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        target = (0, self.position, self.size)[whence] + offset
        if not 0 <= target <= self.size:
            raise OSError("Seek outside archive")
        self.position = target
        return target

    def read(self, n=-1):
        remaining = self.size - self.position
        n = remaining if n < 0 else min(n, remaining)
        if not n:
            return b""
        if n > LIMIT or self.transferred + n > 2 * LIMIT:
            raise ValueError("ZIP range budget exceeded")
        data = self.browser.request(
            self.url, n, f"{self.position}-{self.position + n - 1}"
        )
        if len(data) != n:
            raise ValueError("Incomplete ZIP range")
        self.position += n
        self.transferred += n
        return data


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=["ls", "find", "read", "source"])
    cli.add_argument("case", help="Failure or comparison ID in evidence.json")
    cli.add_argument(
        "path",
        nargs="?",
        default="",
        help="Folder prefix for ls/find or exact file for read/source",
    )
    cli.add_argument("--match", default="", help="Case-insensitive substring")
    cli.add_argument("--page", type=int, default=1)
    cli.add_argument(
        "--skip", type=int, default=0, help="Skip matches in this page or view"
    )
    cli.add_argument("--bytes", type=int)
    start = cli.add_mutually_exclusive_group()
    start.add_argument("--offset", type=int, default=0)
    start.add_argument("--tail", action="store_true")
    cli.add_argument("--view", choices=VIEWS, default="text")
    cli.add_argument(
        "--call", default="", help="Exact action ID for actions or snapshot details"
    )
    cli.add_argument(
        "--failed",
        action="store_true",
        help="Only failed requests, actions or console errors",
    )
    cli.add_argument(
        "--member", default="", help="Exact file inside a ZIP, never extracted"
    )
    cli.add_argument("--revision", default="", help="Optional tested commit for source")
    args = cli.parse_args()
    if args.bytes is None:
        args.bytes = 64000 if args.view == "text" else LIMIT
    target = Path(__file__).resolve().parent
    cases = json.loads((target / "evidence.json").read_text())["builds"]
    if args.case not in cases or args.skip < 0 or not 1 <= args.page <= 100:
        cli.error("Invalid build, page or skip")
    cache = Path(tempfile.gettempdir()) / (
        "nightly-" + digest(str(target) + str(cases))
    )
    browser = Browser(
        args.case,
        cases[args.case],
        cache,
        Path(os.environ.get("FULLSEND_OUTPUT_DIR", target.parent / "inspection")),
    )
    if args.action in ("ls", "find"):
        result = browser.list(
            args.path, args.action == "find", args.match, args.page, args.skip
        )
    else:
        result = browser.open(args)
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        raise SystemExit(
            f"Read failed (curl {exc.returncode}). Check exact path or select a different range. The transfer cap is 4 MiB."
        ) from None
    except playwright_trace.TraceError as exc:
        raise SystemExit(str(exc)) from None
    except (
        OSError,
        ValueError,
        KeyError,
        subprocess.SubprocessError,
        zipfile.BadZipFile,
        ElementTree.ParseError,
    ) as exc:
        raise SystemExit(
            f"Cannot complete this selection ({type(exc).__name__}). Check the exact path, format, range and size."
        ) from None
