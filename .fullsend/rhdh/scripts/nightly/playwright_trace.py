"""Read one agent-selected Playwright stream. No browser, extraction or network."""

import io
import json
import math
import re
from collections import Counter, defaultdict
from urllib.parse import urlsplit

from inspectors import clean

VIEWS = (
    "actions",
    "errors",
    "console",
    "requests",
    "frames",
    "snapshots",
    "attachments",
    "stacks",
)
EXPANDED_LIMIT = 24 * 1024 * 1024


class TraceError(ValueError):
    """Return actionable selection errors without reflecting untrusted data."""


def validate(args):
    suffix = {"requests": ".network", "stacks": ".stacks"}.get(args.view, ".trace")
    if not args.member.endswith(suffix):
        raise TraceError(f"Select an exact {suffix} member from --view trace.")
    if args.call and args.view not in ("actions", "snapshots"):
        raise TraceError("--call applies to actions and snapshots.")
    if args.failed and args.view not in ("requests", "console", "actions"):
        raise TraceError("--failed applies to requests, console and actions.")


def page(rows, args):
    term = args.match.casefold()
    if term:
        rows = [r for r in rows if term in json.dumps(r, ensure_ascii=False).casefold()]
    if args.tail:
        rows.reverse()
    end = args.skip + 25
    return {
        "matches": len(rows),
        "next_skip": end if end < len(rows) else None,
        "rows": rows[args.skip : end],
    }


def index(items, args):
    streams = [
        {"member": i.filename, "bytes": i.file_size, "compressed": i.compress_size}
        for i in items
        if i.filename.endswith((".trace", ".network", ".stacks"))
    ]
    return {
        "streams": len(streams),
        "other_members": len(items) - len(streams),
        **page(streams, args),
    }


def text(value):
    return clean(value) if isinstance(value, str) else ""


def number(value):
    if type(value) in (int, float) and abs(value) < 1e16 and math.isfinite(value):
        return value


def location(file, line):
    return {"file": text(file).split("/")[-1], "line": number(line)}


def message(error):
    if isinstance(error, dict):
        return text(error.get("message")) or text(error.get("name")) or "Recorded error"
    return text(error) or "Recorded error"


def resource(name):
    if (
        isinstance(name, str)
        and re.fullmatch(r"[a-zA-Z0-9@_.-]{1,150}", name)
        and name not in (".", "..")
    ):
        return "resources/" + name


def action(rows, event, args):
    kind = event["type"]
    call = text(event.get("callId"))
    if not call or (args.call and args.call != call):
        return
    row = rows.setdefault(call, {"id": call, "state": "incomplete"})
    if kind == "before":
        row["start_ms"] = number(event.get("startTime"))
        row["action"] = text(event.get("title") or event.get("apiName")) or (
            text(event.get("class")) + "." + text(event.get("method"))
        )
        if event.get("stepId") and event["stepId"] != call:
            row["step"] = text(event["stepId"])
        if event.get("pageId"):
            row["page"] = text(event["pageId"])
        selector = text(event.get("params", {}).get("selector"))
        if selector:
            row["selector"] = selector
        if event.get("stack"):
            top = event["stack"][0]
            row["source"] = location(top.get("file"), top.get("line"))
    elif kind == "after":
        end = row["end_ms"] = number(event.get("endTime"))
        start = row.get("start_ms")
        if start is not None and end is not None and end >= start:
            row["duration_ms"] = round(end - start, 3)
        if event.get("error") is not None:
            row.update(state="failed", error=message(event["error"]))
        else:
            row["state"] = "completed"
    elif args.call:
        logs = row.setdefault("log", [])
        logs.append(text(event.get("message")))
        row["log_count"] = row.get("log_count", 0) + 1
        del logs[:-20]


def request(snapshot):
    req = snapshot["request"]
    response = snapshot.get("response") or {}
    status = number(response.get("status"))
    error = response.get("_failureText") or snapshot.get("_failureText")
    url = urlsplit(req.get("url", ""))
    return {
        "ms": number(snapshot.get("_monotonicTime")),
        "page": text(snapshot.get("pageref")),
        "duration_ms": number(snapshot.get("time")),
        "method": text(req.get("method")),
        "path": text(url.path) if url.scheme in ("http", "https") else "[omitted]",
        "status": status,
        "failed": bool(
            error or (status is not None and (status <= 0 or status >= 400))
        ),
        "error": text(error),
    }


def stack_rows(data):
    table = json.loads(data)
    return [
        {
            "id": f"call@{number(call)}",
            "source": [location(table["files"][i], line) for i, line, *_ in frames[:4]],
        }
        for call, frames in table["stacks"]
    ]


def inspect(data, args):
    try:
        if args.view == "stacks":
            return page(stack_rows(data), args)
        return events(data, args)
    except TraceError:
        raise
    except (
        ValueError,
        KeyError,
        TypeError,
        IndexError,
        AttributeError,
        RecursionError,
    ):
        raise TraceError(
            "Malformed or unsupported Playwright stream. Check another member."
        ) from None


def events(data, args):
    counts = Counter()
    rows = []
    calls = {}
    history = defaultdict(list)
    context = {}
    view = args.view
    for n, line in enumerate(io.BytesIO(data), 1):
        if n > 100_000:
            raise TraceError("Too many events to inspect in one stream.")
        if not line.strip():
            continue
        e = json.loads(line)
        kind = text(e["type"])
        counts[kind] += 1
        if kind == "context-options":
            context = {
                "version": number(e.get("version")),
                "origin": text(e.get("origin")),
            }
        elif view in ("actions", "errors") and kind in ("before", "after", "log"):
            action(calls, e, args)
        elif (
            view in ("errors", "console")
            and kind == "event"
            and e.get("method") == "pageError"
        ):
            rows.append(
                {
                    "ms": number(e.get("time")),
                    "page": text(e.get("pageId")),
                    "level": "pageError",
                    "error": message(e["params"].get("error")),
                }
            )
        elif view == "errors" and kind == "error":
            rows.append({"error": message(e)})
        elif view == "console" and kind in ("stdout", "stderr", "console"):
            level = text(e.get("messageType") or kind)
            if not args.failed or level in ("error", "stderr", "assert"):
                rows.append(
                    {
                        "ms": number(e.get("time", e.get("timestamp"))),
                        "page": text(e.get("pageId")),
                        "level": level,
                        "text": text(e.get("text")),
                    }
                )
        elif view == "requests" and kind == "resource-snapshot":
            row = request(e["snapshot"])
            if not args.failed or row["failed"]:
                rows.append(row)
        elif view == "frames" and kind == "screencast-frame":
            rows.append(
                {
                    "ms": number(e.get("timestamp")),
                    "page": text(e.get("pageId")),
                    "member": resource(e.get("sha1")),
                }
            )
        elif view == "attachments" and kind == "after":
            for item in e.get("attachments", []):
                rows.append(
                    {
                        "id": text(e.get("callId")),
                        "name": text(item.get("name")),
                        "type": text(item.get("contentType")),
                        "member": resource(item.get("sha1")),
                    }
                )
        elif view == "snapshots" and kind == "frame-snapshot":
            snapshot(rows, history, e["snapshot"], args)
    rows.extend(
        row
        for row in calls.values()
        if not (args.failed or view == "errors") or row["state"] == "failed"
    )
    return {
        "context": context,
        "events": dict(counts.most_common(30)),
        **page(rows, args),
    }


def snapshot(rows, history, snap, args):
    # Playwright records unchanged subtrees as [ [frames back, node index] ].
    # Index concrete nodes in postorder within each frame. Never render HTML.
    if args.call:
        frames = history[snap["frameId"]]
        nodes = []

        def index_node(node):
            if isinstance(node, list) and isinstance(node[0], str):
                for child in node[2:]:
                    index_node(child)
            elif not isinstance(node, str):
                return
            nodes.append(node)

        index_node(snap["html"])
        frames.append(nodes)
        if snap.get("callId") != args.call:
            return
    row = {
        "id": text(snap.get("callId")),
        "name": text(snap.get("snapshotName")),
        "ms": number(snap.get("timestamp")),
        "page": text(snap.get("pageId")),
        "main_frame": snap.get("isMainFrame") is True,
    }
    if args.call:
        row.update(dom_text(snap["html"], frames))
    rows.append(row)


def dom_text(root, frames):
    """A bounded text excerpt, not a claim about visibility or layout."""
    remaining = 12000
    parts = []
    truncated = False

    def visit(node, index):
        nonlocal remaining, truncated
        if remaining <= 0 or len(parts) >= 50:
            truncated = True
            return
        remaining -= 1
        if isinstance(node, str):
            value = text(node)
            if value:
                parts.append(value[:120])
                truncated |= len(value) >= 120
        elif isinstance(node[0], list):
            back, slot = node[0]
            if not (0 < back <= index and 0 <= slot < len(frames[index - back])):
                truncated = True
                return
            visit(frames[index - back][slot], index - back)
        elif node[0].upper() not in (
            "HEAD",
            "SCRIPT",
            "STYLE",
            "NOSCRIPT",
            "INPUT",
            "TEXTAREA",
            "TEMPLATE",
        ):
            for child in node[2:]:
                visit(child, index)
                if remaining <= 0 or len(parts) >= 50:
                    truncated = True
                    break

    visit(root, len(frames) - 1)
    return {"dom_text": parts, "partial": truncated}
