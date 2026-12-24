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
