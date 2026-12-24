import base64
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import artifacts
import inspectors
import inventory
import prow
import related
import triage

JOB = prow.PREFIX + "main-e2e-ocp-helm-nightly"
BUILD = "2135949171880890368"
KEY = JOB + "/" + BUILD
FAILURE = {"key": KEY, "status": "FAILURE", "start": 100}
FINDING = {
    "category": "timeout",
    "confidence": "medium",
    "observations": ["F1"],
    "citations": ["F1-111111111111"],
    "cause": "The showcase-runtime run exceeded the step deadline",
    "evidence": "Step termination appeared after the project started",
    "next_check": "Compare cycle counts with the previous green run",
}


def job(name=JOB, branch="main"):
    return {
        "name": name,
        "cron": "0 3 * * *",
        "extra_refs": [{"repo": "rhdh", "org": "redhat-developer", "base_ref": branch}],
    }


def selection(path="arbitrary/dir/build.log", **kw):
    opts = {
        "path": path,
        "match": "",
        "revision": "",
        "offset": 0,
        "bytes": 1000,
        "tail": False,
        "action": "read",
        "view": "text",
        "member": "",
        "call": "",
        "failed": False,
        "skip": 0,
    }
    return SimpleNamespace(**{**opts, **kw})


class Discovery(unittest.TestCase):
    @patch("inventory.github")
    def test_new_release_deletions_and_branch_filter(self, github):
        name = prow.PREFIX + "release-9.12-e2e-new-suite-nightly"
        definitions = [job(), job(name, "release-9.12")]
        sha = "a" * 40

        def snapshot(path):
            if path.startswith("/contents/"):
                return [
                    {"type": "file", "name": "new-periodics.yaml", "sha": sha},
                    {"type": "file", "name": "other-presubmits.yaml", "sha": "bad"},
                ]
            self.assertEqual(path, "/git/blobs/" + sha)
            raw = json.dumps({"periodics": definitions}).encode()
            return {"content": base64.b64encode(raw), "sha": sha, "encoding": "base64"}

        github.side_effect = snapshot
        self.assertEqual(inventory.active_jobs(), [JOB, name])
        self.assertEqual(inventory.active_jobs("release-9.12"), [name])
        definitions.pop(0)
        self.assertEqual(inventory.active_jobs(), [name])
        with self.assertRaises(ValueError):
            inventory.active_jobs("main")

    def test_ignore_foreign_inactive_and_mismatched_refs(self):
        entries = [
            job(),
            job(JOB, "release-2.3"),
            job(JOB.replace("-e2e-", "-cleanup-")),
            dict(job(), cron=""),
            dict(job(), disabled=True),
            dict(job(), extra_refs=[dict(job()["extra_refs"][0], repo="other")]),
        ]
        self.assertEqual(
            list(inventory.parse(json.dumps({"periodics": entries}))), [JOB]
        )

    @patch("inventory.github", return_value=[])
    def test_fail_closed_when_inventory_missing(self, _):
        with self.assertRaises(ValueError):
            inventory.active_jobs()

    def test_manual_url_must_be_in_live_inventory(self):
        self.assertEqual(prow.parse_url(prow.PROW + KEY), (JOB, BUILD))
        with self.assertRaises(ValueError):
            triage.collect([], prow.PROW + KEY, {}, 0)
        for url in (
            "https://example.org/" + KEY,
            prow.PROW + KEY + "/bad",
            prow.PROW + KEY + "?x",
            prow.PROW + KEY.replace("rhdh-", "rhdh-plugin-export-overlays-"),
        ):
            with self.assertRaises(ValueError):
                prow.parse_url(url)

    @patch("prow.listing", return_value=[])
    def test_freshly_registered_job(self, _):
        self.assertEqual(
            triage.collect([JOB], "", {}, 90), [{"key": JOB, "status": "NO_BUILDS"}]
        )

    @patch("prow.read")
    def test_paginated_builds_read_metadata_only(self, read):
        prefix = f"logs/{JOB}/"
        ids = [str(int(BUILD) - i) for i in range(5)]
        read.side_effect = [
            json.dumps(
                {
                    "prefixes": [prefix + i + "/" for i in ids[:3]],
                    "nextPageToken": "next",
                }
            ),
            json.dumps({"prefixes": [prefix + i + "/" for i in ids[3:]]}),
            '{"timestamp":120}',
            "{}",
            '{"timestamp":110}',
            '{"passed":false}',
            '{"timestamp":100}',
            '{"result":"SUCCESS"}',
            '{"timestamp":50}',
        ]
        rows = list(prow.discover(JOB, None, 90, {JOB + "/" + ids[1]}))
        self.assertEqual([r["status"] for r in rows], ["PENDING", "FAILURE", "SUCCESS"])
        self.assertIn("pageToken=next", read.call_args_list[1].args[0])
        self.assertTrue(
            all(
                call.args[0].endswith(("started.json", "finished.json"))
                for call in read.call_args_list[2:]
            )
        )

    @patch("prow.discover", side_effect=OSError())
    def test_listing_error_visible(self, _):
        self.assertEqual(
            triage.collect([JOB], "", {}, 0)[0]["status"], "DISCOVERY_ERROR"
        )


class Browsing(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.browser = artifacts.Browser(
            "F1", triage.metadata(FAILURE), self.base / "cache", self.base / "out"
        )

    @patch("artifacts.download")
    def test_metadata_only_varied_layout_cache_and_paging(self, fetch):
        root = self.browser.root
        name = "unknown/step/nested/report.txt"
        fetch.side_effect = [
            (body, False)
            for body in [
                json.dumps(
                    {
                        "prefixes": [root + "unknown/"],
                        "items": [
                            {"name": root + "huge.zip", "size": "8000000000"},
                            {"name": "other/root/ignore", "size": "4"},
                        ],
                    }
                ).encode(),
                b'{"nextPageToken":"go"}',
                json.dumps({"items": [{"name": root + name, "size": "3"}]}).encode(),
            ]
        ]
        self.assertEqual(self.browser.list()["objects"][1]["bytes"], 8_000_000_000)
        self.assertEqual(self.browser.list()["objects"][0]["path"], "unknown/")
        result = self.browser.list("unknown", True, "report", page=2)
        self.assertEqual(result["objects"], [{"path": name, "bytes": 3}])
        self.assertEqual(fetch.call_count, 3)
        self.assertTrue(
            all(
                "/storage/v1/b/" in c.args[0] and c.args[2] is None
                for c in fetch.call_args_list
            )
        )
        self.assertFalse((self.base / "out" / "reads.jsonl").exists())

    @patch("artifacts.download", return_value=(b"public\npassword=secret\n", False))
    def test_bounded_selection_redaction_and_citation(self, fetch):
        result = self.browser.open(selection(tail=True))
        self.browser.open(selection(tail=True))
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(fetch.call_args.args[2], "-1000")
        self.assertNotIn("secret", json.dumps(result))
        reads = triage.read_index(self.base / "out" / "reads.jsonl", {"F1": FAILURE})
        self.assertEqual(reads[result["cite"]]["name"], "build.log")
        self.assertNotIn("public", json.dumps(reads))

    @patch("artifacts.subprocess.run")
    def test_server_ignores_range_on_transcoded_log(self, run):
        run.return_value.stdout = b"header-middle-final200"
        self.assertEqual(
            self.browser.request("https://example.org/log", 5, "-5"), b"final"
        )
        self.assertEqual(
            self.browser.request("https://example.org/log", 6, "7-12"), b"middle"
        )
        self.assertEqual(
            self.browser.request("https://example.org/log", 3, "0-2"), b"hea"
        )
        self.assertEqual(run.call_count, 1)

    @patch("artifacts.subprocess.run")
    def test_partial_content_already_sliced(self, run):
        run.return_value.stdout = b"part206"
        self.assertEqual(
            self.browser.request("https://example.org/log", 4, "512-515"), b"part"
        )
        self.assertEqual(
            self.browser.request("https://example.org/log", 4, "516-519"), b"part"
        )
        self.assertEqual(run.call_count, 2)

    @patch("artifacts.download")
    def test_bad_paths_and_sizes_do_not_request(self, fetch):
        for path in [
            "../other",
            "a/../b",
            "/absolute",
            "a//b",
            "x\nb",
            "kubeconfig",
            "secrets/data",
        ]:
            with self.assertRaises(ValueError):
                self.browser.open(selection(path))
        with self.assertRaises(ValueError):
            self.browser.open(selection(bytes=artifacts.LIMIT + 1))
        with self.assertRaises(ValueError):
            self.browser.open(selection(action="source", revision="../other"))
        fetch.assert_not_called()

    @patch("artifacts.download", return_value=(b"const value=42;", False))
    def test_read_source_at_explicit_revision(self, fetch):
        self.browser.open(selection("a/b.ts", action="source", revision="d" * 40))
        self.assertEqual(
            fetch.call_args.args[0], artifacts.SOURCE + "/" + "d" * 40 + "/a/b.ts"
        )

    @patch("artifacts.download")
    def test_trace_reads_only_index_and_requested_member(self, fetch):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("attachments/large.jpg", b"x" * 100_000)
            z.writestr("trace.trace", "one\ntwo")
        data = buf.getvalue()

        def ranged(url, limit, span):
            if span is None:
                return json.dumps({"size": len(data)}).encode(), False
            start, end = map(int, span.split("-"))
            return data[start : end + 1], True

        fetch.side_effect = ranged
        index = self.browser.open(selection("trace.zip", view="zip"))
        self.assertEqual(index["content"]["matches"], 2)
        result = self.browser.open(selection("trace.zip", member="trace.trace"))
        self.assertLess(result["bytes"], 1000)
        self.assertEqual(result["content"]["matching_lines"], 2)
        with self.assertRaises(ValueError):
            self.browser.open(selection("trace.zip", member="../unsafe"))

    @patch("artifacts.download", return_value=(b"\x89PNG\r\n\x1a\nexample", False))
    def test_image_stays_in_private_cache(self, _):
        image = self.browser.open(selection("screenshot.png", view="image"))
        self.assertEqual(
            Path(image["content"]["inspect_with_Read"]).parent, self.base / "cache"
        )
        self.assertEqual(
            [p.name for p in (self.base / "out").iterdir()], ["reads.jsonl"]
        )

    @patch("artifacts.download", return_value=(artifacts.REMOVED, False))
    def test_removed_image_is_a_notice(self, _):
        result = self.browser.open(selection("removed.png", view="image"))
        self.assertIn("removed", result["content"])

    def test_junit_and_invalid_xml(self):
        cases = inspectors.failed_tests(
            '<testsuite><testcase name="fail"><failure message="bad"/></testcase><testcase name="error"><error>oops</error></testcase></testsuite>'
        )
        self.assertEqual(len(cases), 2)
        with self.assertRaises(ValueError):
            inspectors.failed_tests("<!DOCTYPE a><testcase/>")

    def test_timeline_uses_start_marker_not_tail(self):
        log = """[2026-12-24T04:17:27Z] Running Playwright project 'showcase-runtime'
[runtime] {"timestamp":"2026-12-24T06:06:48Z","phase":"deploy","event":"started"}
INFO[2026-12-24T06:09:18Z] Step phase test failed after 2h1m52s."""
        self.assertEqual(
            inspectors.project_timeline(log)[
                "seconds_from_last_project_start_to_step_failure"
            ],
            6711,
        )
        self.assertFalse(inspectors.project_timeline(log.split("[runtime]")[1]))

    def test_runtime_totals_and_mean_for_log_and_jsonl(self):
        line = '{"phase":"deploy","event":"completed","durationMs":42000}\n'
        for log in (line * 8, ("[runtime] " + line) * 8):
            result = inspectors.progress(log + '{"phase":')
            self.assertEqual(
                result["phase_totals"]["deploy"],
                {"count": 8, "sum_ms": 336000, "mean_ms": 42000},
            )
            self.assertEqual(len(result["last_events"]), 6)


class Investigation(unittest.TestCase):
    def setUp(self):
        self.reads = {
            "F1-111111111111": {
                "case": "F1",
                "source_ref": "",
                "name": "selected.log",
                "bytes": 400,
                "view": "text",
            }
        }
        self.builds = triage.plan([FAILURE], {})

    def test_plan_has_no_preselected_artifacts_and_uses_last_green(self):
        earlier = {
            **FAILURE,
            "key": JOB + "/" + str(int(BUILD) - 1),
            "start": 80,
            "status": "SUCCESS",
        }
        later = {**earlier, "key": JOB + "/" + str(int(BUILD) + 1), "start": 120}
        with patch("artifacts.download") as download, patch("prow.read") as fetch:
            builds = triage.plan([FAILURE, earlier, later], {})
            self.assertEqual(builds["G1"]["key"], earlier["key"])
            self.assertEqual(builds["F1"]["last_green"], "G1")
            self.assertEqual(
                set(builds["F1"]),
                {"key", "start", "end", "status", "branch", "last_green"},
            )
            fetch.assert_not_called()
            download.assert_not_called()

    def test_queue_rotates_unvalidated_builds(self):
        rows = [
            dict(FAILURE, key=JOB + "/" + str(int(BUILD) + i), start=i)
            for i in range(triage.BATCH + 1)
        ]
        retry = {r["key"]: {**r, "status": "RETRY", "attempts": 1} for r in rows[:-1]}
        builds = triage.plan(rows, retry)
        self.assertEqual(rows[-2]["status"], "QUEUED")
        self.assertEqual(builds["F1"]["key"], rows[-1]["key"])

    @patch("prow.discover", return_value=[])
    def test_retry_discovery(self, discover):
        triage.collect(
            [JOB], "", {KEY: {**FAILURE, "status": "RETRY"}, "done": FAILURE}, 0
        )
        self.assertEqual(discover.call_args.args[-1], {"done"})

    def test_cross_job_citations_and_multiple_causes(self):
        builds = {**self.builds, "F2": self.builds["F1"]}
        second = "F2-222222222222"
        reads = {**self.reads, second: {"case": "F2", "source_ref": ""}}
        combined = dict(
            FINDING, observations=["F1", "F2"], citations=[*self.reads, second]
        )
        triage.validate({"findings": [combined, FINDING]}, builds, reads)
        with self.assertRaises(ValueError):
            triage.validate(
                {"findings": [dict(combined, citations=list(self.reads))]},
                builds,
                reads,
            )

    def test_reject_missing_unknown_or_unsafe_references(self):
        for patch_values in [
            {"observations": ["F9"]},
            {"citations": []},
            {"citations": ["F1-333333333333"]},
            {"category": "skip"},
            {"cause": "password=unsafe"},
            {"extra": "invalid"},
        ]:
            with self.assertRaises(ValueError):
                triage.validate(
                    {"findings": [{**FINDING, **patch_values}]}, self.builds, self.reads
                )
        with self.assertRaises(ValueError):
            triage.validate(
                {"findings": [FINDING]},
                self.builds,
                {next(iter(self.reads)): {"case": "F1", "source_ref": "main"}},
            )

    def test_invalid_read_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "reads.jsonl"
            log.write_text('{"id":"F1-111111111111","case":"F1","path":"other"}')
            with self.assertRaises(ValueError):
                triage.read_index(log, self.builds)

    def test_unread_failures_remain_retryable(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            triage.dump(
                folder / "batch.json",
                {
                    "rows": [FAILURE],
                    "job_count": 1,
                    "history": {},
                    "offline": False,
                    "related_prs": False,
                    "builds": self.builds,
                },
            )
            triage.finish(folder)
            self.assertEqual(
                json.loads((folder / "state.json").read_text())[KEY]["status"], "RETRY"
            )
            triage.finish(
                folder, {"findings": [dict(FINDING, category="unknown", citations=[])]}
            )
            self.assertEqual(
                json.loads((folder / "state.json").read_text())[KEY]["status"], "RETRY"
            )
            triage.finish(folder, {"findings": [FINDING]}, self.reads)
            self.assertEqual(
                json.loads((folder / "state.json").read_text())[KEY]["status"],
                "FAILURE",
            )
            self.assertIn("selected.log", (folder / "summary.md").read_text())

    @patch("related.open_pulls")
    def test_exact_reference_target_branch_with_no_pr_text(self, pulls):
        base = {
            "base": {"ref": "main"},
            "title": "untrusted",
            "body": "showcase-runtime",
        }
        pulls.return_value = [
            {**base, "number": 1},
            {**base, "number": 2, "base": {"ref": "release-9.1"}},
            {**base, "number": 3, "body": "showcase-runtime-next"},
            {**base, "number": 4, "body": prow.PROW + KEY},
        ]
        result = related.lookup(self.builds, [FINDING])
        self.assertEqual([r["pr"] for r in result["matches"]], [1, 4])
        self.assertNotIn("untrusted", json.dumps(result))

    @patch("related.open_pulls", side_effect=OSError())
    def test_lookup_failure_is_visible(self, _):
        result = related.lookup(self.builds, [FINDING])
        self.assertIn("incomplete", " ".join(related.summary(result)))


class PlaywrightTrace(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.browser = artifacts.Browser(
            "F1", triage.metadata(FAILURE), self.folder / "cache", self.folder / "out"
        )

    def archive(self, **files):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("resources/untouched.jpg", b"x" * 200000)
            for name, entries in files.items():
                body = (
                    entries
                    if isinstance(entries, bytes)
                    else "\n".join(json.dumps(e) for e in entries)
                )
                z.writestr(name, body, compress_type=zipfile.ZIP_DEFLATED)
        data = buf.getvalue()

        def ranged(url, limit, span):
            if not span:
                return json.dumps({"size": len(data)}).encode(), False
            start, end = map(int, span.split("-"))
            self.assertGreater(start, 200000)
            return data[start : end + 1], True

        mock = patch("artifacts.download", side_effect=ranged)
        self.addCleanup(mock.stop)
        return mock.start()

    def read(self, view, member="test.trace", **opts):
        return self.browser.open(
            selection("data/hash.zip", view=view, member=member, **opts)
        )

    def test_trace_lists_only_streams_and_reuses_ranges_for_action_detail(self):
        items = [
            {"type": "context-options", "version": 8, "origin": "testRunner"},
            {
                "type": "before",
                "callId": "a",
                "startTime": 10,
                "title": "beforeAll",
                "stack": [{"file": "/ci/tests/ldap.spec.ts", "line": 43}],
            },
            {
                "type": "before",
                "callId": "b",
                "startTime": 11,
                "method": "click",
                "params": {"selector": "Retry", "value": "omit"},
            },
            {"type": "log", "callId": "b", "message": "waiting for button"},
            {
                "type": "after",
                "callId": "b",
                "endTime": 15,
                "error": {"message": "Timeout"},
            },
            {"type": "after", "callId": "a", "endTime": 16},
            {"type": "before", "callId": "c", "startTime": 17, "title": "teardown"},
            {"type": "error", "message": "setup failed"},
        ]
        fetch = self.archive(**{"test.trace": items, "0-trace.network": []})
        listing = self.read("trace", "")
        self.assertEqual(listing["content"]["streams"], 2)
        self.assertLess(listing["bytes"], 1000)
        result = self.read("actions")
        n = fetch.call_count
        rows = result["content"]["rows"]
        self.assertEqual(
            [r["state"] for r in rows], ["completed", "failed", "incomplete"]
        )
        self.assertEqual(rows[0]["source"], {"file": "ldap.spec.ts", "line": 43})
        self.assertEqual(rows[1]["duration_ms"], 4)
        self.assertNotIn("omit", json.dumps(result))
        detail = self.read("actions", call="b")
        self.assertEqual(detail["content"]["rows"][0]["log"], ["waiting for button"])
        self.assertNotEqual(result["cite"], detail["cite"])
        self.assertEqual(self.read("actions", failed=True)["content"]["matches"], 1)
        self.assertEqual(self.read("errors")["content"]["matches"], 2)
        self.assertEqual(fetch.call_count, n)
        reads = triage.read_index(self.folder / "out/reads.jsonl", {"F1": FAILURE})
        self.assertEqual(reads[detail["cite"]]["name"], "hash.zip / test.trace")
        self.assertNotIn("waiting", json.dumps(reads))
        triage.validate(
            {"findings": [dict(FINDING, citations=[detail["cite"]])]},
            {"F1": FAILURE},
            reads,
        )

    def test_requests_leave_out_bodies_headers_and_url_parameters(self):
        req = {
            "method": "POST",
            "url": "https://omit.example/api/catalog?omit=1#omit",
            "headers": ["omit"],
            "postData": "omit",
            "cookies": ["omit"],
        }
        events = [
            {
                "type": "resource-snapshot",
                "snapshot": {
                    "request": req,
                    "response": {"status": s, "content": "omit"},
                    "time": 9,
                    "_monotonicTime": 60,
                },
            }
            for s in (200, 503, 0)
        ]
        self.archive(**{"1-trace.network": events})
        result = self.read("requests", "1-trace.network", failed=True)
        self.assertNotIn("omit", json.dumps(result))
        rows = result["content"]["rows"]
        self.assertEqual([r["status"] for r in rows], [503, 0])
        self.assertEqual(rows[0]["path"], "/api/catalog")

    def test_frames_stacks_attachments_and_console(self):
        events = [
            {"type": "console", "messageType": "log", "text": "info"},
            {"type": "console", "messageType": "error", "text": "Bearer omit"},
            {
                "type": "event",
                "method": "pageError",
                "params": {"error": {"message": "failed"}},
            },
            {"type": "screencast-frame", "timestamp": 32, "sha1": "page@one.jpeg"},
            {
                "type": "after",
                "callId": "call@6",
                "attachments": [
                    {
                        "name": "screenshot",
                        "sha1": "pic.png",
                        "contentType": "image/png",
                        "base64": "omit",
                    }
                ],
            },
        ]
        stacks = {"files": ["/tmp/test.ts"], "stacks": [[6, [[0, 10, 4, "foo"]]]]}
        self.archive(**{"test.trace": events, "0-trace.stacks": [stacks]})
        result = self.read("console", failed=True)
        self.assertEqual(result["content"]["matches"], 2)
        self.assertNotIn("omit", json.dumps(result))
        self.assertEqual(
            self.read("frames")["content"]["rows"][0]["member"],
            "resources/page@one.jpeg",
        )
        attachment = self.read("attachments")["content"]["rows"][0]
        self.assertEqual(attachment["member"], "resources/pic.png")
        self.assertNotIn("omit", json.dumps(attachment))
        stack = self.read("stacks", "0-trace.stacks")["content"]["rows"][0]
        self.assertEqual(
            stack, {"id": "call@6", "source": [{"file": "test.ts", "line": 10}]}
        )

    def test_snapshots_resolve_same_frame_references_without_input_or_script(self):
        def snap(call, frame, html):
            return {
                "type": "frame-snapshot",
                "snapshot": {"callId": call, "frameId": frame, "html": html},
            }

        events = [
            snap(
                "a",
                "main",
                [
                    "BODY",
                    {},
                    ["H1", {}, "Dashboard"],
                    ["INPUT", {"value": "omit"}],
                    ["SCRIPT", {}, "omit"],
                    ["TEXTAREA", {}, "omit"],
                ],
            ),
            snap("a", "sub", ["H1", {}, "Other frame"]),
            snap("b", "main", ["BODY", {}, [[1, 1]], "Unavailable"]),
            snap("c", "main", [[1, 1]]),
            snap("d", "main", [[99, 0]]),
        ]
        self.archive(**{"test.trace": events})
        self.assertNotIn("dom_text", json.dumps(self.read("snapshots")))
        row = self.read("snapshots", call="c")["content"]["rows"][0]
        self.assertEqual(row["dom_text"], ["Dashboard", "Unavailable"])
        self.assertFalse(row["partial"])
        self.assertTrue(
            self.read("snapshots", call="d")["content"]["rows"][0]["partial"]
        )
        self.assertEqual(
            self.read("snapshots", call="a")["content"]["rows"][0]["dom_text"],
            ["Dashboard"],
        )

    def test_malformed_missing_and_oversized_members(self):
        self.archive(
            **{
                "bad.trace": b"{",
                "test.trace": [{"type": "error", "message": "Timeout"}],
            }
        )
        with self.assertRaises(ValueError):
            self.read("errors", "bad.trace")
        with self.assertRaises(ValueError):
            self.read("requests", "test.trace")
        with self.assertRaises(KeyError):
            self.read("errors", "missing.trace")
        with patch("playwright_trace.EXPANDED_LIMIT", 5), self.assertRaises(ValueError):
            self.read("errors")

    def test_page_offsets_and_tail_do_not_conflate_citations(self):
        self.archive(
            **{
                "test.trace": [
                    {"type": "error", "message": f"Timeout {n}"} for n in range(30)
                ]
            }
        )
        first = self.read("errors")
        second = self.read("errors", skip=first["content"]["next_skip"])
        self.assertEqual(len(second["content"]["rows"]), 5)
        self.assertNotEqual(first["cite"], second["cite"])
        self.assertEqual(
            self.read("errors", tail=True, match="timeout 2")["content"]["rows"][0][
                "error"
            ],
            "Timeout 29",
        )

    @patch("artifacts.download")
    def test_removed_zip_returns_notice(self, fetch):
        fetch.side_effect = [(b'{"size":76}', False), (artifacts.REMOVED + b"\n", True)]
        result = self.read("errors")
        self.assertIn("removed", result["content"])
        reads = triage.read_index(self.folder / "out/reads.jsonl", {"F1": FAILURE})
        with self.assertRaisesRegex(ValueError, "artifact evidence"):
            triage.validate(
                {"findings": [dict(FINDING, citations=[result["cite"]])]},
                {"F1": FAILURE},
                reads,
            )

    def test_archive_index_alone_cannot_back_a_diagnosis(self):
        self.archive(**{"test.trace": []})
        for view in ("trace", "zip"):
            listing = self.read(view, "")
            reads = triage.read_index(self.folder / "out/reads.jsonl", {"F1": FAILURE})
            with self.assertRaisesRegex(ValueError, "artifact evidence"):
                triage.validate(
                    {"findings": [dict(FINDING, citations=[listing["cite"]])]},
                    {"F1": FAILURE},
                    reads,
                )
