# Fullsend on RHDH core

Repo-local Fullsend agents and schedules for `redhat-developer/rhdh` (and the
Parasol fork). The managed event shim is [`.github/workflows/fullsend.yaml`](../.github/workflows/fullsend.yaml);
do **not** add cron there.

## CVE schedule (Dependabot lockfile bumps)

The [Fullsend CVE schedule](../.github/workflows/fullsend-cve-schedule.yml)
workflow plans a **per-base** matrix, runs the `cve-bump` agent per cell, and
opens `chore/cve-bumps-<base>` PRs (`chore/cve-bumps-main`,
`chore/cve-bumps-release-2.1`, …).

### Scope

**Product root lockfile only:**

- In scope: root `yarn.lock`, root `package.json`, `packages/**`, `plugins/**`
- Out of scope: `e2e-tests/`, `.ci/` (separate lockfiles; not bumped here)
- No `workspaces/<name>/` fan-out — this repo is not an `rhdh-plugins`-style monorepo

`bases` in [`.fullsend/rhdh/cve-schedule.yaml`](../.fullsend/rhdh/cve-schedule.yaml)
must exist on this remote (`release-2.1`, `main`; add future Z-stream lines
when those branches exist).

Skill pin: `rhdh-package-impact` from
[`redhat-developer/rhdh-skills`](https://github.com/redhat-developer/rhdh-skills)
at `3867ee9` (see harness `#sha256=`). The skill CLI token `rhdh` means the
product lockfile (aliases `.` / `root`) — not a plugins workspace directory.

### Trigger

| Mode   | How |
| ------ | --- |
| Schedule | Mondays `08:00` UTC (`0 8 * * 1`) |
| Manual   | Actions → **Fullsend CVE schedule** (`bases`, `issue_number`, `dry_run`) |

Concurrency group `fullsend-cve-schedule` does not cancel in-progress runs.

### Queue / work selection

[`plan-cve-matrix.cjs`](../.fullsend/rhdh/scripts/plan-cve-matrix.cjs) builds the run set from:

1. `bases` / `dependabot_repo` / `max_parallel` in [`.fullsend/rhdh/cve-schedule.yaml`](../.fullsend/rhdh/cve-schedule.yaml)
2. Open **product** Dependabot alerts (requires repo secret `DEPENDABOT_TOKEN` with **Dependabot alerts: read** on the alerts repo from `dependabot_repo` — Parasol: `rhdh-parasol/rhdh`)
3. Skip a base when an open PR already exists on `chore/cve-bumps-<base>` (or one labeled `fullsend-cve-failed`)
4. Ensure a tracking issue labeled `package-impact-report`

Product alert JSON is uploaded as `cve-schedule-alerts/product.json`.
Fan-out uses GHA `max-parallel` plus concurrency `fullsend-cve-<base>`.

### How PRs are opened

1. Each matrix cell dispatches Fullsend `cve-bump` (`role: coder`).
2. Pre-script loads the product alert artifact and checks out `chore/cve-bumps-<base>` from that base.
3. The agent installs product deps once (`ensure-cve-product-deps.sh`), runs a **single** `run-cve-workspace-bump.sh` pass (no default `yarn dedupe` on core), and writes `cve-result.json`. Sandbox sets `YARN_ENABLE_SCRIPTS=false`. Harness timeout is 90 minutes.
4. Post-script pushes with `--force-with-lease`. Labels `fullsend-cve`; **main** PRs also get `do-not-merge/hold` (fail closed if the hold label cannot be applied). Comments on the tracking issue.
5. The schedule summary job posts selected / skipped bases to the same issue.

### Ops / first enablement

1. Set secret `DEPENDABOT_TOKEN` (Dependabot alerts: read on the alerts repo in `cve-schedule.yaml`).
2. Parasol uses `dependabot_repo: rhdh-parasol/rhdh` so local alerts (e.g. `undici`) are included; override with repo var `CVE_DEPENDABOT_REPO` if needed.
3. Actions → **Fullsend CVE schedule** with `dry_run=true`.
4. Then a single-base dispatch: `bases=release-2.1`.
5. Confirm head `chore/cve-bumps-release-2.1`; main cells use `…-main` + hold.

### Extending Z-stream bases

In [`.fullsend/rhdh/cve-schedule.yaml`](../.fullsend/rhdh/cve-schedule.yaml):

```yaml
bases:
  - release-2.1
  - release-2.2   # when supported
  - main
```

Or pass `bases=release-2.1,release-2.2` on `workflow_dispatch`.

## Other agents

| Agent | Trigger | Notes |
| ----- | ------- | ----- |
| `dependency-risk-rating` | `/fs-risk-rating` on a PR | Advisory risk comment; see harness |
| `code` | Fullsend coder path | Generic code agent |

## Layout

| Path | Purpose |
| ---- | ------- |
| `.fullsend/config.yaml` | Declares agents (code, dependency-risk-rating, cve-bump, …) |
| `.fullsend/rhdh/cve-schedule.yaml` | Bases / alerts repo for the CVE planner |
| `.github/workflows/fullsend.yaml` | Event shim |
| `.github/workflows/fullsend-cve-schedule.yml` | Weekly Dependabot CVE bump fan-out |

## Nightly E2E triage on Parasol

[Fullsend nightly E2E triage](../.github/workflows/fullsend-e2e-nightly.yml)
reads public OpenShift CI artifacts for core. It runs only in
`rhdh-parasol/rhdh`. Prow still schedules the tests. No workflow step files
issues, edits tests, comments, sends Slack messages or reruns a cluster job.

### Try it

1. On a same-repository human PR changing this workflow or its agent, the
   `test` job runs the offline suite. The `triage` job then exercises the live
   pilot against the last 72 hours of main OCP Helm and Operator results.
   Fork PRs run the offline suite only.
2. Once on main, use **Actions → Fullsend nightly E2E triage → Run workflow**.
   Start with `dry_run` enabled to inspect the build and project summary.
   Select the pilot, one branch, or all 58 jobs. Alternatively paste an exact
   core periodic URL from Prow to replay one build, even outside the window.
3. Clear `dry_run` to run the agent on failures. Inspect the job summary and
   download `nightly-triage` for Markdown and JSON. Check the observed phase,
   supporting evidence and next check against the linked Prow runs before
   acting. Treat a proposed test fix as a lead for the CI medic. Use the
   normal RHIDP process for tracking. A build can have several causes.

Scheduled checks run at 17 and 47 minutes past the hour from 00:17 through
16:47 UTC on weekdays, plus 21:17 daily. Set the repository variable
`E2E_TRIAGE_SCOPE` to `pilot` (default), `main`, `release-2.1`, `release-1.10`,
`all`, or `off` to suspend the schedule. PR and manual runs are independent
of scheduled state.

### How it works

The collector reads paginated GCS listings and individual completion records.
A failed Prow step can have passing tests. Inspect the build log and each
deployment's reporting files before JUnit. A timeout can leave a provisional
failure with count N/A. When Prow explicitly removes a log and no deployment
results remain, the report preserves the failure, marks its cause unknown
and skips inference for that build. The collector also samples runtime
progress if present.
The report links each observation to the build and shows the measured
interval between the last Playwright project start and the failed test
step when both timestamps exist. Runtime events can be concurrent and
record repeated deployments. Their last timestamps are not project starts.
The collector samples up to twelve failed JUnit test cases per deployment
and reports omissions. It caps analysis at six builds, prioritizing builds
with the fewest attempts and then the oldest start time. Other failures
are listed as queued and picked up by later scheduled runs within the window.
Manually replay older builds by URL.

For builds selected for analysis the runner also checks open public core
PRs targeting the same branch. It looks for exact build references, test
paths and specific deployment names in PR titles and descriptions. An
exact match is a lead for a medic to verify. A GitHub error is reported
as an incomplete lookup. The runner keeps PR text out of the model,
artifacts and checkpoint. Only PR numbers, matched builds and reference
types appear in the reports.

A single Fullsend batch compares the new observations. The direct pinned
action accepts a prepared evidence directory without a GitHub trigger issue.
The sandbox receives filtered evidence and Vertex access, with no forge
provider or Jira credentials. Uses the same Vertex settings as the CVE
workflow. Automatic Fullsend transcript uploads are disabled for this run.
The runner validates schema and exact observation coverage before rendering.
Raw logs, JUnit, progress data and the evidence directory stay on the runner.

Scheduled runs restore the latest available `nightly-state` artifact and
remember terminal builds by job and ID for 30 days. An exact repeated test
failure in the same job can reuse a previous finding until the next green
build. Missing checkpoints cause a 72-hour replay. Pending, failed collection
and unvalidated findings are retried within the window. Check the summary
even if the workflow fails. The fallback summary shows the affected builds.

### Local checks

Use Python 3.10+ with `jsonschema` installed for validation.

```bash
dir=.fullsend/rhdh/scripts/nightly
python3 -m unittest discover -s "$dir" -v
fullsend lint e2e-triage --offline --strict --forge github
python3 "$dir/triage.py" collect --related-prs --scope pilot --folder /tmp/rhdh-nightly
```

For offline timing data, add `--replay builds.csv` with columns `prow_url`,
`start_utc` (ISO UTC seconds) and `prow` (terminal result). This mode checks
build identities and totals without fetching evidence or invoking a model.
Use a fresh output directory for each independent experiment.

The [approved job names](../.fullsend/rhdh/scripts/nightly/jobs.txt) come
from [OpenShift CI periodics](https://github.com/openshift/release/tree/393953e6bb1079d65707cf7899d685dcbf22eeb7/ci-operator/jobs/redhat-developer/rhdh).
Refresh them when a branch or job changes. From an openshift/release checkout
run the following and review the diff and scope choices.

```bash
yq -r '.periodics[] | select(.name | test("-e2e-.*-nightly$")) | .name' \
  ci-operator/jobs/redhat-developer/rhdh/*-periodics.yaml | sort -u
```
