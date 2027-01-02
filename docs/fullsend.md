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
runs in `rhdh-parasol/rhdh`. Prow schedules the tests. This workflow reads
public results and produces a report for CI medics. It does not create
tickets, post messages, edit tests, or trigger cluster jobs.

### Run and review

- Pull requests touching the agent or workflow run offline tests. For a
  same-repository PR by a user, the tests are followed by one live batch.
- After merge, open **Actions → Fullsend nightly E2E triage → Run workflow**.
  Use `all` or an exact active branch name. A full Prow URL overrides the
  branch and lookback window. The job must still be active. The default
  manual dry run stops after metadata discovery. Clear `dry_run` for Fullsend.
- Scheduled discovery runs at 17 and 47 minutes past each hour from
  00:17 to 16:47 UTC weekdays, plus 21:17 UTC daily. The default scope is
  **all active branches**. Set the repository variable `E2E_TRIAGE_SCOPE`
  to an exact active branch to narrow it or `off` to suspend the schedule.
- Check the job summary and the `nightly-triage` Markdown and JSON artifact.
  Each F number identifies a failed build. A G number identifies an optional
  earlier successful build of the same job. Findings cite selected evidence
  by read ID. The read index includes file basenames, views, source references
  and selected byte counts. Ranges can overlap. Check the linked Prow build before
  acting. Open PR matches are leads for review.

### Discovery

Each run resolves an inventory from the current
[OpenShift CI job directory](https://github.com/openshift/release/tree/master/ci-operator/jobs/redhat-developer/rhdh).
The runner reads the exact Git blobs from a single directory listing.
It selects scheduled E2E nightlies with matching RHDH repository and
branch references. New releases and job removals follow the CI definitions.
An unavailable inventory fails discovery. New jobs without a run appear
as `NO_BUILDS`.

The runner reads Prow listings, `started.json` and `finished.json` over the
last 72 hours. Each active branch gets its own queue of up to six failures per run,
prioritizing fewer attempts and then older builds. Up to three branches run
in parallel. A fresh Fullsend sandbox reviews each branch independently,
with a draft stripped of citations. Its replacement must supply fresh
evidence. Missing reviews leave the original findings visibly unreviewed. Pending and queued builds are revisited
in the window. Scheduled runs alone restore and publish the `nightly-state`
checkpoint. Completed builds are remembered for 30 days. Losing state can
cause a 72-hour replay. Rejected analyses and failures without any cited
reads remain eligible for retry. Each new failed build gets its own review
even when an earlier failure looks similar.

### Diagnosis and follow-up

For each selected job, look back 15 days before each failure. Reuse known
builds and load metadata for earlier runs of that job. Select the latest
prior pass for comparison. The new failure queue still covers 72 hours. Comparisons stay outside batch counts
and scheduled checkpoints. Reviewers see the earlier read inventory and
must cite their own observations. A finding records a confirmed cause,
a concrete blocker or a question needing more investigation. A blocked
review citing only previously inspected paths without a green comparison
automatically receives another pass. Fullsend revisits only open findings
and linked builds. A still-open finding stays eligible for scheduled retry
within the discovery window. Reports combine reads across passes and
distinguish cited evidence from other inspections.

### Quality and reporting

Outside dry runs, the collector checks checkout metadata and surveys XML
from successful and failed builds with six concurrent workers. It considers
up to 12 files per build, 2 MiB per file and 16 MiB total. It counts
recognizable spec cases and explicit retries. Missing, partial or ambiguous
reports limit comparisons. The agent can still inspect other paths.
Signals use 15 days of available observations of the exact job and its last
observed green build. PR and manual runs have no scheduled history.

Read summary.md for priorities, impact, recommended team, evidence and
branch-specific next steps. daily.md covers the last 24 hours with observed
15-day totals. report.json includes test records and structured actions
with jira_checked set to false. A human must check for existing issues and
verify any proposed fix or backport. No Jira integration is enabled.

### How the agent investigates

The agent chooses which evidence to examine, how to compare builds and when
to stop. There is no required layout under the Prow build prefix.
The [artifact helper](../.fullsend/rhdh/scripts/nightly/artifacts.ts)
discovers paths without downloading object contents. The `overview` command
samples three levels, up to ten directories and 16 children per directory.
Use `ls` to expand a directory, including infrastructure diagnostics.
A recursive `find --match` scans a single page. For large trees, use
`find --glob` to filter at storage. The helper follows up to eight pages per
call, even when a page is empty. Follow `next_skip` within the window and
then `next_page`. Narrow the folder if the 100-page limit is reached.

Glob results group objects by size and GCS checksum within the selected
window. Test-named paths take priority. Up to three alternative locations
are shown. Objects without checksums stay separate. Known Prow removal
notices are counted separately. Add `--raw` to see every matching path.
Identical bytes can belong to different tests. The agent verifies the
cause against each affected build before grouping similar failures.

Content reads select up to four distinct files from one build per command
with shared options. The helper downloads them concurrently within its budget
and returns individual results in input order. Reads can select exact files
and byte ranges. A server may decompress a file and ignore the requested
range. The helper then caches the bounded response and returns only the
requested slice. The agent can inspect text, JUnit reports, timing data and
images. Images stay in private temporary storage for the agent's Read tool.
Source lookups read public RHDH files at the Prow checkout SHA when available,
otherwise at the matching branch tip. Conflicting metadata blocks access.
A branch tip may differ from the revision under test.

The helper caches selections within the batch. Individual ranges are limited
to 4 MiB. A selected Playwright trace or WebM can use up to 24 MiB. The investigation
shares 48 MiB plus 8 MiB per additional failure, capped at 96 MiB, and up to 140 cached requests.
An unavailable or redacted artifact is a gap in the evidence. A diagnosis
requires a build artifact citation for every affected F. Multiple causes
may share an F. The runner checks the schema, coverage and citation IDs
against the helper's read index. These checks cannot establish whether
the interpretation is correct. The runner also looks for exact build,
deployment and spec references in open and recently merged core PRs.
Merged main PRs are only leads for release branches.
PR descriptions stay outside the agent. Transcript uploads are disabled.
Intermediate plans and branch results expire after one day. Reports expire after 14 days and scheduled state after 30 days.

### Individual test diagnoses

The report combines observed JUnit counts with additional Playwright
failures. Each branch groups individual test assessments and job actions.
For each test finding, cite relevant source for the affected build and
an artifact from its previous passing build when available. Document
unavailable evidence in source_gap or comparison_gap. A source candidate
is a path hint only. Branch fallback cannot prove the tested revision.
Fullsend can correct validation errors over up to three iterations.
Each indexed case must have one explanation and a citation from its own
report or log. Tests can share a diagnosis when evidence supports the same
cause, confidence and remedy. An unconfirmed explanation is labeled as
suspected or unknown. A failed build can contain independent test failures.

For each selected failure the collector also looks for Playwright console
results in up to 12 build logs, up to 2 MiB each and 8 MiB total. The helper can still
inspect other files. Matching JUnit records take precedence over console
lines. A shared fixture location can match a unique failing spec with the
same project and full title. A later passing retry in the same log supersedes
a failed attempt and marks a matching JUnit pass as retried.
Missing or partial logs and other reporter formats limit coverage.
The first five assessments per build stay visible. Expand the rest in
the report or use report.json for the complete indexed inventory.

For failures observed in logs the collector checks up to two matching log paths
in the five most recent earlier builds of the same job within 15 days.
A missing test provides no observation. Text searches use up to 4 MiB
by default with `--match`. Use `--context 3` for surrounding lines and
follow next_skip before next_offset. Partial windows cannot prove absence.

### Spec history and maintenance

Use `artifacts.ts history F1` for prior job results or add a spec such as
`smoke-test.spec.ts --match "catalog"` to look up matching test titles.
The helper serves four historical builds per spec page. It reuses indexed
results first, tries known XML locations next and falls back to bounded
XML discovery if layouts change. Targeted matches may omit other projects.
Follow next_skip with --skip. A missing report cannot establish a pass.

The summary closes with agent improvement notes from validated passes
and detected operational problems. Additional observations remain in
report.json. Keep helper and evidence access issues separate from defects.

### Helper performance

The Markdown and JSON reports summarize the final iteration's helper calls,
storage requests, cache hits, response bytes, request failures and elapsed
times. Parallel request durations can overlap. Response bytes count successful
fetches before local slicing. Timings exclude model reasoning, CLI startup
and subsequent native Playwright commands. Only aggregate numbers are
published. Images reuse a private local file. A selected WebM is cached
for local access. Downloading a video alone cannot support a diagnosis.

### Inspect a Playwright trace

The nightly harness uses the overlay's
`ghcr.io/redhat-developer/rhdh-fullsend-code:0.57.1` image. Playwright 1.61.1
and Chromium are preinstalled. The harness sets `PLAYWRIGHT_BROWSERS_PATH`
to `/tmp/playwright-browsers` for DOM snapshots.

The agent can choose a ZIP from any build directory, including hashed
attachments in Playwright reports. Listing artifacts retrieves names and
sizes only. When the agent requests `--view trace`, the helper downloads the
selected ZIP in full, caches it and calls `playwright trace open`. Each trace
uses its own private working directory so identically named files from
different builds stay separate. The agent runs the native CLI there to inspect
actions, errors, requests, console messages, screenshots or DOM snapshots.

A successful open returns a summary, the directory and a citation for the
selected archive. The report records the trace file and size. The individual
CLI commands are private to the investigation. Check the finding for the
action or request that supports it. Unreadable or oversized archives and
Prow removal notices cannot support a diagnosis. The transfer budget applies
to the downloaded ZIP. Playwright extracts it locally. Run
`playwright trace close` to release the extracted files.

### Local checks

Use the Node version in `.nvmrc` and `curl` for the helper. Node runs the
TypeScript files directly with built-in type stripping. Keep syntax erasable
and use explicit `.ts` extensions for local imports. The setup command installs
the YAML, JSON Schema, CSV and XML libraries locally without changing the
application workspace. The sandbox receives the helper and the XML parser.
Choose a fresh output directory for independent experiments.

```bash
dir=.fullsend/rhdh/scripts/nightly
node "$dir/setup.ts"
node --test "$dir"/*.test.ts
fullsend lint e2e-triage --offline --strict --forge github
out=$(mktemp -d)
node "$dir/triage.ts" collect --scope all --folder "$out"
cat "$out/target/evidence.json"
```

If the batch has an F1, try any of the following selections. Replace
the file and folder arguments with paths from the listing.

```bash
helper="$out/target/artifacts.ts"
node "$helper" overview F1
node "$helper" find F1 --glob '**/*.zip'
node "$helper" find F1 --glob '**/*.png' --raw
node "$helper" read F1 started.json finished.json
node "$helper" ls F1
node "$helper" ls F1 artifacts
node "$helper" find F1 artifacts --match .png --page 1
node "$helper" read F1 build-log.txt --tail --bytes 32000
node "$helper" read F1 build-log.txt --view timing --bytes 2000000
node "$helper" source F1 e2e-tests/playwright.config.ts
```

For local trace inspection, use the same Playwright CLI on your PATH.
Snapshots also require matching Chromium. Choose a path from the listing
and substitute your action number for `2`. Use the returned directory only
after a successful open.

```bash
node "$helper" find F1 --glob '**/*.zip'
node "$helper" read F1 'path/from/listing.zip' --view trace
cd '<content.directory>'
playwright trace actions --errors-only
playwright trace action 2
playwright trace errors
playwright trace requests --failed
playwright trace console --errors-only
playwright trace snapshot 2 --name before
playwright trace close
```

Use `--page` for the next metadata page and `--skip` for additional matches
within a page. The first page alone cannot establish that a file is absent.
For offline metadata replay, add `--replay builds.csv` with columns
`prow_url`, `start_utc` (ISO UTC seconds) and `prow` (terminal result).
Offline replay accepts historical job names and makes no network requests.
