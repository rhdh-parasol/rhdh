import json
import tempfile
import unittest
from pathlib import Path
from typing import ClassVar
from unittest.mock import patch

import prow
import related
import triage

JOB, OPERATOR = prow.PILOT
BUILD = "2135949171880890368"
KEY = JOB + "/" + BUILD
FAILURE = {"key": KEY, "status": "FAILURE", "start": 100}
FINDING = {
    "observations": ["F1"],
    "category": "timeout",
    "confidence": "medium",
    "cause": "The step ran out of time",
    "evidence": "Runtime was interrupted",
    "next_check": "Compare the last completed phase with the previous green build",
}


class Discovery(unittest.TestCase):
    def test_inventory(self):
        self.assertEqual(58, len(set(prow.JOBS)))
        self.assertTrue(set(prow.PILOT).issubset(prow.JOBS))
        for job in prow.JOBS:
            self.assertRegex(
                job,
                r"^periodic-ci-redhat-developer-rhdh-(main|release-[0-9.]+)-e2e-[a-z0-9-]+-nightly$",
            )
        self.assertEqual(prow.parse_url(prow.PROW + KEY), (JOB, BUILD))

    def test_reject_other_repos_hosts_and_paths(self):
        for url in (
            "https://example.com/" + KEY,
            prow.PROW + KEY + "?x",
            prow.PROW + KEY.replace("rhdh-", "rhdh-plugin-export-overlays-"),
            prow.PROW + JOB + "/../../other",
            prow.PROW + KEY + "\nfoo=bar",
        ):
            with self.assertRaises(ValueError):
                prow.parse_url(url)

    @patch("prow.read")
    def test_paginated_reruns(self, read):
        prefix = f"logs/{JOB}/"
        ids = [str(int(BUILD) + i) for i in range(5)]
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
        rows = list(prow.discover(JOB, None, 90, {JOB + "/" + ids[1]: {}}))
        self.assertEqual([r["status"] for r in rows], ["PENDING", "FAILURE", "SUCCESS"])
        self.assertIn("pageToken=next", read.call_args_list[1].args[0])
        self.assertEqual(rows[1]["key"], JOB + "/" + ids[3])

    @patch("prow.discover", side_effect=OSError("unavailable"))
    def test_unavailable_is_visible(self, _):
        self.assertEqual(
            [r["status"] for r in triage.collect("pilot", "", {}, 90)],
            ["DISCOVERY_ERROR"] * 2,
        )


class Artifacts(unittest.TestCase):
    @patch("prow.progress", return_value=[{"phase": "deploy"}])
    @patch(
        "prow.fetch",
        side_effect=[
            "showcase\nshowcase-runtime\n",
            "false\nfalse\n",
            "false\ntrue\n",
            "0\nN/A\n",
            "",
        ],
    )
    def test_interrupted_runtime(self, fetch, _):
        projects = prow.deployments("root/")
        self.assertEqual(projects[0]["status"], "passed")
        self.assertEqual(projects[1]["status"], "incomplete")
        self.assertIsNone(projects[1]["count"])
        self.assertEqual(projects[1]["progress"], [{"phase": "deploy"}])
        self.assertEqual(fetch.call_count, 5)

    @patch(
        "prow.fetch",
        side_effect=[
            "showcase\nrbac",
            "false\ntrue",
            "true\ntrue",
            "2\nN/A",
            (
                '<testsuite><testcase name="one"><failure message="not found"/></testcase>'
                '<testcase name="two"><error>token=private</error></testcase></testsuite>'
            ),
        ],
    )
    def test_deploy_failure_and_two_tests(self, _):
        items = list(triage.observations({"projects": prow.deployments("root/")}))
        self.assertEqual(len(items), 3)
        self.assertEqual(items[1]["test"]["error"], "[redacted]")
        self.assertEqual(items[2]["status"], "deployment failed")

    @patch("prow.fetch", side_effect=["showcase\nrbac", "true", "false", "0"])
    def test_partial_arrays(self, _):
        self.assertEqual(
            prow.deployments("root/"), [{"status": "incomplete reporting arrays"}]
        )

    @patch("prow.listing", return_value=[])
    @patch("prow.fetch", return_value="error: failed to claim cluster")
    def test_no_playwright(self, _, listing):
        info = prow.evidence(FAILURE)
        self.assertIn("failed to claim", info["signals"][0])
        self.assertEqual(len(list(triage.observations(info))), 1)

    @patch("prow.listing", return_value=[])
    @patch(
        "prow.fetch",
        return_value="This file contained potentially sensitive information and has been removed.\n",
    )
    def test_removed_log_keeps_failure_without_invoking_model(self, *_):
        rows = [FAILURE.copy()]
        inputs, repeats = triage.plan(rows, {})
        self.assertEqual(rows[0]["status"], "FAILURE")
        self.assertFalse(inputs["observations"])
        self.assertFalse(inputs["builds"])
        summary = triage.report(
            {"rows": rows, "inputs": inputs, "repeats": repeats}, []
        )
        self.assertIn("Prow removed the build log", summary)
        self.assertIn("Cause unknown", summary)
        self.assertIn(prow.PROW + KEY, summary)

    def test_xml_declarations(self):
        with self.assertRaises(ValueError):
            prow.failed_tests("<!DOCTYPE a><testcase/>")


class Analysis(unittest.TestCase):
    @patch("prow.evidence", return_value={"projects": []})
    def test_cross_job_group_and_retry(self, _):
        rows = [FAILURE.copy(), {**FAILURE, "key": OPERATOR + "/" + BUILD}]
        inputs, repeats = triage.plan(rows, {})
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            triage.dump(
                folder / "batch.json",
                {
                    "rows": rows,
                    "inputs": inputs,
                    "history": {},
                    "repeats": repeats,
                    "offline": False,
                },
            )
            triage.finish(folder)
            retry = json.loads((folder / "state.json").read_text())
            self.assertEqual(retry[KEY]["status"], "RETRY")
            self.assertEqual(retry[KEY]["attempts"], 1)
            with self.assertRaises(ValueError):
                triage.finish(folder, {"findings": [FINDING]})
            triage.finish(
                folder, {"findings": [dict(FINDING, observations=["F1", "F2"])]}
            )
            done = json.loads((folder / "state.json").read_text())
            self.assertEqual(len(done), 2)
            self.assertEqual(done[KEY]["status"], "FAILURE")
            self.assertIn(prow.PROW + KEY, (folder / "summary.md").read_text())

    def test_reject_duplicate_missing_or_unsafe_output(self):
        for findings in (
            [FINDING, FINDING],
            [dict(FINDING, observations=["F9"])],
            [dict(FINDING, category="skip")],
            [dict(FINDING, cause="password=abc")],
            [dict(FINDING, issue="create")],
        ):
            with self.assertRaises(ValueError):
                triage.validate({"findings": findings}, {"observations": {"F1": {}}})

    @patch("prow.evidence")
    def test_exact_repeat_and_recovery(self, evidence):
        item = {
            "project": "showcase",
            "status": "tests failed",
            "test": {"error": "missing tab"},
        }
        sig = triage.fingerprint(item)
        evidence.return_value = {
            "projects": [
                {
                    "project": "showcase",
                    "status": "tests failed",
                    "tests": [item["test"]],
                }
            ]
        }
        run = {**FAILURE, "start": 90, "key": JOB + "/2", "known": {sig: FINDING}}
        state = {run["key"]: run}
        self.assertTrue(triage.plan([FAILURE.copy()], state)[1])
        state[JOB + "/3"] = {"key": JOB + "/3", "start": 95, "status": "SUCCESS"}
        self.assertFalse(triage.plan([FAILURE.copy()], state)[1])

    @patch("prow.evidence", side_effect=OSError())
    def test_error_and_overflow_are_retryable(self, _):
        rows = [dict(FAILURE, key=JOB + "/" + str(i)) for i in range(triage.BATCH + 1)]
        triage.plan(rows, {})
        self.assertEqual(rows[0]["status"], "EVIDENCE_ERROR")
        self.assertEqual(rows[-1]["status"], "QUEUED")


class Timing(unittest.TestCase):
    LOG = """
[2026-12-24T04:14:25Z] Running Playwright project 'showcase' against namespace 'showcase'
[2026-12-24T04:17:27Z] Running Playwright project 'showcase-runtime' against namespace 'showcase-runtime'
[runtime] {"timestamp":"2026-12-24T06:06:48Z","phase":"deploy","event":"started"}
INFO[2026-12-24T06:09:18Z] Step phase test failed after 2h1m52s.
"""

    def test_project_start_is_not_the_last_progress_record(self):
        timeline = prow.project_timeline(self.LOG)
        self.assertEqual(timeline["last_project"], "showcase-runtime")
        self.assertEqual(
            timeline["seconds_from_last_project_start_to_step_failure"], 6711
        )
        self.assertEqual(prow.project_timeline(self.LOG.split("[runtime]")[1]), {})
        summary = triage.report(
            {
                "rows": [FAILURE],
                "inputs": {"builds": {KEY: {"timeline": timeline}}, "observations": {}},
                "repeats": [],
            },
            [],
        )
        self.assertIn("111m 51s", summary)

    def test_aggregate_repeated_deploys_and_ignore_partial_final_event(self):
        line = '[runtime] {"phase":"deploy","event":"completed","durationMs":42000}\n'
        result = prow.progress("root/", line * 8 + '[runtime] {"phase":')
        self.assertEqual(len(result["last_events"]), 6)
        self.assertEqual(
            result["phase_totals"]["deploy"], {"count": 8, "sum_ms": 336000}
        )

    @patch("prow.fetch", return_value="")
    @patch("prow.listing", return_value=[])
    def test_missing_logs_remain_retryable(self, *_):
        rows = [FAILURE.copy()]
        triage.plan(rows, {})
        self.assertEqual(rows[0]["status"], "EVIDENCE_ERROR")

    def test_post_step_failure_with_all_projects_green(self):
        obs = list(
            triage.observations(
                {"projects": [{"project": "showcase", "status": "passed"}]}
            )
        )
        self.assertEqual(obs, [{"status": "job failed outside reported projects"}])


class Queue(unittest.TestCase):
    @patch("prow.evidence", return_value={"projects": []})
    def test_unvalidated_batch_does_not_starve_queue(self, _):
        rows = [
            dict(FAILURE, key=JOB + "/" + str(i), start=i)
            for i in range(triage.BATCH + 1)
        ]
        retry = {r["key"]: {**r, "status": "RETRY", "attempts": 1} for r in rows[:-1]}
        inputs, _ = triage.plan(rows, retry)
        self.assertIn(rows[-1]["key"], inputs["builds"])
        self.assertEqual(rows[-2]["status"], "QUEUED")

    @patch("prow.discover", return_value=[])
    def test_discovery_revisits_unvalidated_work(self, discover):
        triage.collect(
            "pilot", "", {KEY: {**FAILURE, "status": "RETRY"}, "done": FAILURE}, 0
        )
        self.assertEqual(discover.call_args.args[-1], {"done"})


class RelatedWork(unittest.TestCase):
    BUILDS: ClassVar[dict] = {
        KEY: {
            "branch": "main",
            "projects": [
                {"project": "showcase-operator", "status": "passed"},
                {"project": "showcase-runtime", "status": "incomplete"},
                {
                    "project": "showcase",
                    "status": "tests failed",
                    "tests": [{"spec": "e2e/auth/ldap.spec.ts"}],
                },
            ],
        }
    }

    @patch("related.open_pulls")
    def test_only_exact_same_branch_references_and_no_body_in_report(self, pulls):
        base = {
            "base": {"ref": "main"},
            "title": "untrusted",
            "body": "showcase-runtime",
        }
        pulls.return_value = [
            {**base, "number": 1},
            {**base, "number": 2, "base": {"ref": "release-2.1"}},
            {
                **base,
                "number": 3,
                "body": "showcase-operator showcase showcase-runtime-next",
            },
            {**base, "number": 4, "body": prow.PROW + KEY},
            {**base, "number": 5, "body": "fix e2e/auth/ldap.spec.ts"},
        ]
        result = related.lookup(self.BUILDS)
        self.assertTrue(result["complete"])
        self.assertEqual(
            [(m["pr"], m["match"]) for m in result["matches"]],
            [(1, "deployment"), (4, "Prow build"), (5, "test path")],
        )
        self.assertNotIn("untrusted", json.dumps(result))
        self.assertIn("redhat-developer/rhdh/pull/1", " ".join(related.summary(result)))

    @patch("related.open_pulls", side_effect=OSError("unavailable"))
    def test_lookup_failure_cannot_be_mistaken_for_no_match(self, _):
        result = related.lookup(self.BUILDS)
        self.assertFalse(result["complete"])
        self.assertIn("incomplete", " ".join(related.summary(result)))
