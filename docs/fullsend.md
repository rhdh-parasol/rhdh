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
last 72 hours. It gives the agent only the build identities, timing and status
metadata and the helper. A batch contains up to six failures, prioritizing
fewer attempts and then older builds. Pending and queued builds are revisited
in the window. Scheduled runs alone restore and publish the `nightly-state`
checkpoint. Completed builds are remembered for 30 days. Losing state can
cause a 72-hour replay. Rejected analyses and failures without any cited
reads remain eligible for retry. Each new failed build gets its own review
even when an earlier failure looks similar.

### How the agent investigates

The agent chooses which evidence to examine, how to compare builds and when
to stop. There is no required layout under the Prow build prefix.
The [artifact helper](../.fullsend/rhdh/scripts/nightly/artifacts.ts)
lists one directory or searches one page of object metadata recursively.
Both operations read names and sizes only. Content reads select exact files
and byte ranges. A server may decompress a file and ignore the requested
range. The helper then caches the bounded response and returns only the
requested slice. The optional text, JUnit, timing, image and ZIP views operate
on agent selections. ZIP browsing uses the directory and requested member
ranges. Images stay in private temporary storage for the agent's Read tool.
Source lookups read public RHDH files at a specified commit or branch tip.
A branch tip may differ from the revision under test.

The helper caches selections within the batch, limits individual reads to
4 MiB, and budgets 48 MiB and 140 cached requests across the investigation.
An unavailable or redacted artifact is a gap in the evidence. A diagnosis
requires a build artifact citation for every affected F. Multiple causes
may share an F. The runner checks the schema, coverage and citation IDs
against the helper's read index. These checks cannot establish whether
the interpretation is correct. The runner also looks for exact build,
deployment and spec references in open core PRs on the affected branch.
PR descriptions stay outside the agent. Transcript uploads are disabled.
Only reports and scheduled state are published as workflow artifacts.

### Inspect a Playwright trace

Fullsend can inspect a trace when it helps distinguish possible causes.
The helper accepts any archive path from a build listing, including hashed
report attachments. `--view trace` reads the ZIP directory. Each query then
selects one stream. Repeated queries reuse cached byte ranges. No browser or
dependency installation is needed to read traces.

| Member suffix | Views | Details |
| --- | --- | --- |
| `.trace` | `actions`, `errors`, `console` | Actions, durations, source lines, test and page errors, console and test output. Use `--call ID` on actions for the last 20 log messages. |
| `.trace` | `snapshots`, `frames`, `attachments` | Use `--call ID` on snapshots for bounded DOM text. Select an individual image member with `--view image`. |
| `.network` | `requests` | Method, path, timing, status and failure. Omits request and response bodies, headers, query strings and cookies. |
| `.stacks` | `stacks` | Browser call IDs with file basenames and line numbers. |

Use `--failed` on actions, requests or console for a narrower selection.
Each page has up to 25 rows. Use `--match`, `--tail` or `--skip` to explore.
An incomplete action has no recorded completion. DOM excerpts resolve
references to previous snapshots within the same frame. They cannot prove
visibility or reproduce the rendered page. Trace streams are limited to
4 MiB compressed and 24 MiB expanded. Missing, removed, unsupported and
oversized streams leave gaps in the evidence. Check which stream the
agent cited before drawing conclusions about a different browser context.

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
node "$helper" ls F1
node "$helper" ls F1 artifacts
node "$helper" find F1 artifacts --match .png --page 1
node "$helper" read F1 build-log.txt --tail --bytes 32000
node "$helper" read F1 build-log.txt --view timing --bytes 2000000
node "$helper" source F1 e2e-tests/playwright.config.ts
```

For a trace, substitute the archive path, member names and action ID
from your own selections.

```bash
archive='path/from/listing.zip'
node "$helper" read F1 "$archive" --view trace
node "$helper" read F1 "$archive" --member test.trace --view errors
node "$helper" read F1 "$archive" --member 0-trace.trace --view actions
node "$helper" read F1 "$archive" --member 0-trace.trace --view snapshots --call call@6
node "$helper" read F1 "$archive" --member 0-trace.network --view requests --failed
```

Use `--page` for the next metadata page and `--skip` for additional matches
within a page. The first page alone cannot establish that a file is absent.
For offline metadata replay, add `--replay builds.csv` with columns
`prow_url`, `start_utc` (ISO UTC seconds) and `prow` (terminal result).
Offline replay accepts historical job names and makes no network requests.
