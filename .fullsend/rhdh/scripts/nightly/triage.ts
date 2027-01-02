import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'csv-parse/sync';
import {
  activeJobs,
  collect,
  parseUrl,
  prefix,
  prow,
  terminal,
  type Run,
  type Builds,
  type History,
} from './prow.ts';
import { readResult, type Reads, type Finding } from './validate.ts';
import { lookup, changes } from './related.ts';
import { compare, backfill, enrich, previous, snapshot } from './quality.ts';
import { report, daily } from './report.ts';
import { failedCases, collectTestEvidence } from './quality.ts';
export { report };
export function testIndex(id: string, row: Run) {
  return Object.fromEntries(
    failedCases(row).map((t, i) => [id + '-T' + (i + 1), t]),
  );
}

const day = 86400;
export type Batch = {
  jobs?: string[];
  comparisons?: History;
  now?: number;
  review?: Record<string, string>;
  history: History;
  rows: Run[];
  builds: Builds;
  job_count: number;
  offline: boolean;
  related_prs: boolean;
};
function dump(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}
export function replay(csv: string) {
  const rows = new Map<string, Run>();
  for (const record of parse<{
    prow_url: string;
    start_utc: string;
    prow: string;
  }>(csv, { columns: true, bom: true, skip_empty_lines: true })) {
    const { key } = parseUrl(record.prow_url);
    const start = Date.parse(record.start_utc) / 1000;
    if (!Number.isFinite(start)) throw Error('Invalid start time');
    rows.set(key, { key, status: record.prow, start });
  }
  return [...rows.values()];
}
function metadata(row: Run) {
  const { branch } = parseUrl(prow + row.key);
  return {
    key: row.key,
    branch,
    start: row.start,
    end: row.end ?? undefined,
    status: row.status,
    ...(row.revision ? { revision: row.revision } : {}),
    ...(row.inventory ? { quality: snapshot(row) } : {}),
  };
}
export function plan(rows: Run[], history: History) {
  const builds: Builds = {};
  const failures = rows
    .filter((r) => r.status === 'FAILURE' || r.status === 'ERROR')
    .sort(
      (a, b) =>
        (history[a.key]?.attempts ?? 0) - (history[b.key]?.attempts ?? 0) ||
        a.start! - b.start!,
    );
  const counts = new Map<string, number>();
  let index = 0;
  for (const row of failures) {
    const branch = parseUrl(prow + row.key).branch;
    const count = counts.get(branch) ?? 0;
    if (count >= 6) {
      row.status = 'QUEUED';
      continue;
    }
    counts.set(branch, count + 1);
    const i = index++;
    const id = 'F' + (i + 1);
    builds[id] = metadata(row);
    builds[id].failed_tests = testIndex(id, row);
    if (history[row.key]?.resume) builds[id].resume = history[row.key].resume;
    const past = previous(row, Object.values(history));
    if (past.length)
      builds[id].prior = past
        .slice(0, 5)
        .map(
          (p) =>
            p.status + ' ' + (p.notes?.map((n) => n.title).join(', ') ?? ''),
        )
        .join(' | ');
    const job = row.key.split('/')[0];
    const green = [...Object.values(history), ...rows]
      .filter(
        (r) =>
          r.status === 'SUCCESS' &&
          r.key.startsWith(job + '/') &&
          r.start! < row.start! &&
          r.start! >= row.start! - 15 * day,
      )
      .sort((a, b) => b.start! - a.start!)[0];
    if (green) {
      const comparison = 'G' + (i + 1);
      builds[comparison] = metadata(green);
      builds[id].last_green = comparison;
    }
  }
  return builds;
}
export function prepare(
  folder: string,
  builds: Builds,
  draft?: Finding[],
  priorReads?: Reads,
  followup = false,
  comparisons: History = {},
) {
  const target = join(folder, 'target');
  const history = Object.fromEntries(
    Object.entries(builds)
      .filter(([k]) => k.startsWith('F'))
      .map(([id, b]) => [id, previous(b, Object.values(comparisons))]),
  );
  dump(join(target, 'history.json'), history);
  dump(join(target, 'evidence.json'), {
    builds,
    ...(priorReads ? { prior_reads: Object.values(priorReads), followup } : {}),
    ...(draft
      ? {
          review_draft: draft.map(({ citations, tests, ...f }) => ({
            ...f,
            tests: tests.map(({ ref, why }) => ({ ref, why })),
          })),
        }
      : {}),
  });
  for (const file of ['artifacts.ts', 'inspectors.ts', 'discovery.ts']) {
    cpSync(join(import.meta.dirname, file), join(target, file));
  }
  // Keep runner dependencies and credentials outside the sandbox. Only the
  // XML parser and its character tables are needed for the JUnit view.
  for (const name of ['saxes', 'xmlchars']) {
    const pkg = join('node_modules', name);
    cpSync(join(import.meta.dirname, pkg), join(target, pkg), {
      recursive: true,
    });
  }
}
function counts(rows: Run[]) {
  const totals = new Map<string, number>();
  for (const { status } of rows)
    totals.set(status, (totals.get(status) ?? 0) + 1);
  return [...totals].map(([status, n]) => status + ' ' + n).join(' · ');
}
export function metrics(output: string) {
  const path = join(output, 'metrics.jsonl');
  const totals = {
    calls: 0,
    requests: 0,
    hits: 0,
    bytes: 0,
    metadata_ms: 0,
    download_ms: 0,
    trace_open_ms: 0,
    elapsed_ms: 0,
    failures: 0,
  };
  if (!existsSync(path)) return totals;
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  for (const line of lines) {
    if (!line) continue;
    const row = JSON.parse(line);
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
      if (key === 'calls') continue;
      if (
        !Number.isSafeInteger(row[key]) ||
        row[key] < 0 ||
        row[key] > 100000000
      )
        throw Error('Invalid helper metrics');
      totals[key] += row[key];
    }
    totals.calls++;
  }
  return totals;
}
export function checkpoint(batch: Batch, findings: Finding[]) {
  const { history, builds, rows } = batch;
  const unresolved = new Set(
    findings
      .filter((f) => !f.citations.length || f.resolution === 'continue')
      .flatMap((f) => f.observations),
  );
  const waiting = new Set(
    Object.entries(builds)
      .filter(
        ([id]) =>
          id.startsWith('F') &&
          (!findings.some((f) => f.observations.includes(id)) ||
            unresolved.has(id)),
      )
      .map(([, b]) => b.key),
  );
  const updated = { ...history };
  for (const row of rows) {
    const { key, start } = row;
    if (waiting.has(key))
      updated[key] = {
        key,
        start,
        status: 'RETRY',
        test_assessments: row.test_assessments,
        inventory: row.inventory,
        resume: findings.length
          ? findings
              .filter((f) =>
                f.observations.some((id) => builds[id].key === key),
              )
              .map((f) =>
                f.probe.replace(/\b[FG]\d+\b/g, 'the referenced build'),
              )
              .slice(0, 4)
          : history[key]?.resume,
        attempts: (history[key]?.attempts ?? 0) + 1,
      };
    else if (terminal.has(row.status)) {
      const id = Object.keys(builds).find(
        (k) => builds[k].key === key && k.startsWith('F'),
      );
      updated[key] = {
        ...row,
        ...(id
          ? {
              notes: findings
                .filter((f) => f.observations.includes(id))
                .map((f) => ({
                  title: f.title,
                  category: f.category,
                  impact: f.impact,
                  action: f.action,
                  next: f.next_check,
                })),
            }
          : {}),
      };
    }
  }
  return updated;
}

function latest(output: string) {
  const files = globSync('**/iteration-*/output/agent-result.json', {
    cwd: output,
  });
  const index = (file: string) =>
    Number(basename(dirname(dirname(file))).slice('iteration-'.length));
  const last = files
    .filter((f) => Number.isSafeInteger(index(f)))
    .sort((a, b) => index(b) - index(a))[0];
  if (!last) throw Error('Fullsend produced no findings');
  return join(output, dirname(last));
}
type Result = ReturnType<typeof readResult> & {
  metrics: ReturnType<typeof metrics>;
};
export function split(builds: Builds, branch: string) {
  const selected = Object.fromEntries(
    Object.entries(builds).filter(([, r]) => r.branch === branch),
  );
  if (!Object.keys(selected).length) throw Error('Unknown branch');
  return selected;
}
function currentBatch(folder: string): Batch {
  return JSON.parse(readFileSync(join(folder, 'batch.json'), 'utf8'));
}
function branches(builds: Builds) {
  return [...new Set(Object.values(builds).map((b) => b.branch))];
}
// A second reading of the same file is corroboration, not a new line of inquiry.
export function challenge(
  findings: Finding[],
  reads: Reads,
  draft: Reads,
  builds: Builds,
) {
  for (const f of findings) {
    if (f.resolution !== 'blocked') continue;
    for (const id of f.observations) {
      const green = builds[id].last_green;
      const prior = Object.values(draft).filter((r) => r.case === id);
      const cited = f.citations
        .map((k) => reads[k])
        .filter((r) => r.bytes > 0 && !r.removed && r.view !== 'video');
      const expanded = cited.some(
        (r) =>
          r.case === id &&
          r.path &&
          !prior.some(
            (p) => p.path === r.path && p.source_ref === r.source_ref,
          ),
      );
      if (!expanded && !(green && cited.some((r) => r.case === green))) {
        f.resolution = 'continue';
        f.probe =
          (green
            ? 'Compare the earlier passing build and inspect independent evidence. '
            : 'Search for independent evidence beyond the prior reads. ') +
          f.probe.slice(0, 250);
        break;
      }
    }
  }
}
export function assemble(folder: string, batch: Batch) {
  const result: Result = {
    agent_notes: [],
    findings: [],
    reads: {},
    metrics: metrics(folder),
  };
  batch.review = {};
  for (const branch of branches(batch.builds)) {
    const path = (pass: string) =>
      join(folder, pass + '-' + branch, 'result.json');
    const passes = ['investigate', 'review', 'followup'].filter((p) =>
      existsSync(path(p)),
    );
    batch.review[branch] = [
      'Investigation unavailable',
      'Review unavailable',
      'Reviewed',
      'Reviewed with follow-up',
    ][passes.length];
    for (const pass of passes) {
      const data: Result = JSON.parse(readFileSync(path(pass), 'utf8'));
      if (pass === passes.at(-1)) result.findings.push(...data.findings);
      for (const note of data.agent_notes ?? [])
        result.agent_notes.push(branch + ' · ' + note);
      Object.assign(result.reads, data.reads);
      for (const key of Object.keys(
        result.metrics,
      ) as (keyof Result['metrics'])[])
        result.metrics[key] += data.metrics[key];
    }
  }
  return result;
}
export async function finish(folder: string, output?: string, combine = false) {
  const batch: Batch = JSON.parse(
    readFileSync(join(folder, 'batch.json'), 'utf8'),
  );
  const { rows, builds, job_count } = batch;
  const iteration = output ? latest(output) : undefined;
  const stats = iteration ? metrics(iteration) : undefined;
  const aggregate = combine ? assemble(folder, batch) : undefined;
  const {
    findings,
    reads,
    agent_notes = [],
  } = aggregate ??
  (iteration ? readResult(iteration, builds) : { findings: [], reads: {} });
  const related =
    (output || combine) && findings.length && batch.related_prs
      ? await lookup(builds, findings)
      : null;
  for (const row of rows) {
    const failures = Object.values(reads)
      .filter((r) => r.case.startsWith('F') && builds[r.case]?.key === row.key)
      .flatMap((r) => r.phase_failures ?? []);
    if (failures.length) row.runtime_failures = [...new Set(failures)];
  }
  for (const f of findings)
    for (const item of f.tests) {
      const b = builds[item.ref.split('-')[0]];
      const row = rows.find((r) => r.key === b.key)!;
      (row.test_assessments ??= []).push({
        test: b.failed_tests![item.ref],
        category: f.category,
        confidence: f.confidence,
        resolution: f.resolution,
        why: item.why,
        next: f.first_step,
        owner: f.owner,
        action: f.action,
        citation: item.citation,
      });
    }
  const state = checkpoint(batch, findings);
  if (!batch.offline) dump(join(folder, 'state.json'), state);
  const telemetry = aggregate?.metrics ?? stats;
  const actions = findings.map((f) => ({
    branch: builds[f.observations[0]].branch,
    title: f.title,
    tests: f.tests,
    action: f.action,
    impact: f.impact,
    owner: f.owner,
    priority: f.priority,
    facts: f.evidence,
    hypothesis: f.cause,
    uncertainty: f.gap,
    next: f.next_check,
    builds: f.observations.map((id) => prow + builds[id].key),
    resolution: f.resolution,
    probe: f.probe,
    jira_checked: false,
  }));
  if (combine)
    writeFileSync(
      join(folder, 'daily.md'),
      daily(batch, state, related, telemetry, agent_notes),
    );
  dump(join(folder, 'report.json'), {
    runs: rows,
    job_count,
    builds,
    findings,
    reads,
    actions,
    review: batch.review,
    jobs: batch.jobs,
    generated: batch.now,
    agent_notes,
    metrics: telemetry,
    related,
  });
  writeFileSync(
    join(folder, 'summary.md'),
    report(batch, findings, reads, related, telemetry, agent_notes),
  );
}
function restore(folder: string) {
  const repo = process.env.GITHUB_REPOSITORY!;
  const ids = execFileSync(
    'gh',
    [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      'fullsend-e2e-nightly.yml',
      '--event',
      'schedule',
      '--branch',
      'main',
      '--status',
      'completed',
      '--limit',
      '5',
      '--json',
      'databaseId',
      '--jq',
      '.[].databaseId',
    ],
    { encoding: 'utf8' },
  );
  for (const id of ids.split('\n').filter((i) => /^\d+$/.test(i))) {
    try {
      execFileSync('gh', [
        'run',
        'download',
        id,
        '--repo',
        repo,
        '--name',
        'nightly-state',
        '--dir',
        folder,
      ]);
      return;
    } catch {
      continue;
    }
  }
  console.log('::notice::No recent checkpoint. Replaying the last 72 hours.');
}
async function main() {
  const {
    positionals: [command],
    values: args,
  } = parseArgs({
    allowPositionals: true,
    options: {
      folder: { type: 'string', default: 'nightly' },
      scope: { type: 'string', default: 'all' },
      url: { type: 'string', default: '' },
      replay: { type: 'string' },
      'related-prs': { type: 'boolean', default: false },
      quality: { type: 'boolean', default: false },
      output: { type: 'string', default: 'output' },
    },
  });
  const folder = resolve(args.folder);
  switch (command) {
    case 'restore':
      return restore(folder);
    case 'stage': {
      const branch = process.env.BRANCH!;
      const batch = currentBatch(folder);
      const selected = split(batch.builds, branch);
      const prior = (name: string): Result =>
        JSON.parse(readFileSync(join(folder, name, 'result.json'), 'utf8'));
      if (process.env.PASS === 'investigate')
        return prepare(
          folder,
          selected,
          undefined,
          undefined,
          false,
          batch.comparisons,
        );
      const draft = prior('draft');
      if (process.env.PASS === 'review')
        return prepare(
          folder,
          selected,
          draft.findings,
          draft.reads,
          false,
          batch.comparisons,
        );
      const review = prior('review');
      const open = new Set(
        review.findings
          .filter((f) => f.resolution === 'continue')
          .flatMap((f) => f.observations),
      );
      // Include entire connected groups so no sibling diagnosis is discarded.
      for (let n = -1; n !== open.size; ) {
        n = open.size;
        for (const f of review.findings)
          if (f.observations.some((id) => open.has(id)))
            for (const id of f.observations) open.add(id);
      }
      if (!open.size) return;
      for (const id of [...open])
        if (selected[id].last_green) open.add(selected[id].last_green!);
      const subset = Object.fromEntries(
        Object.entries(selected).filter(([id]) => open.has(id)),
      );
      const priorReads = Object.fromEntries(
        Object.entries({ ...draft.reads, ...review.reads }).filter(([, r]) =>
          open.has(r.case),
        ),
      );
      prepare(
        folder,
        subset,
        review.findings.filter((f) => open.has(f.observations[0])),
        priorReads,
        true,
        batch.comparisons,
      );
      return appendFileSync(process.env.GITHUB_OUTPUT!, 'needed=true\n');
    }
    case 'verify': {
      const selected: Builds = JSON.parse(
        readFileSync(join(folder, 'target', 'evidence.json'), 'utf8'),
      ).builds;
      const last = latest(args.output);
      const result = readResult(last, selected);
      if (process.env.PASS === 'review') {
        const draft: Result = JSON.parse(
          readFileSync(join(folder, 'draft', 'result.json'), 'utf8'),
        );
        challenge(result.findings, result.reads, draft.reads, selected);
      }
      if (process.env.PASS === 'followup') {
        const prior: Result = JSON.parse(
          readFileSync(join(folder, 'review', 'result.json'), 'utf8'),
        );
        result.findings.push(
          ...prior.findings.filter((f) => !selected[f.observations[0]]),
        );
      }
      return dump(join(folder, 'result.json'), {
        ...result,
        metrics: metrics(last),
      });
    }
    case 'assemble':
      return finish(folder, undefined, true);
    case 'finish':
      return finish(folder, args.output);
    case 'summary': {
      const md = readFileSync(join(folder, 'summary.md'), 'utf8');
      const cut = md.indexOf('## Which tests need attention?');
      return appendFileSync(
        process.env.GITHUB_STEP_SUMMARY!,
        Buffer.byteLength(md) < 1000000
          ? md
          : md.slice(0, Math.max(0, cut)) +
              '\nFull test assessments are in the nightly-triage artifact. The report exceeds the Actions summary size limit.\n',
      );
    }
    case 'configure':
      return appendFileSync(
        '.fullsend/config.yaml',
        '\nartifacts:\n    content: none\n',
      );
    case 'check':
      if (process.env.DISCOVERY_ERRORS !== '0')
        throw Error('Partial discovery or missing evidence');
      return;
    case 'collect':
      break;
    default:
      throw Error(
        'Expected collect, finish, configure, restore, summary or check',
      );
  }
  const now = Date.now() / 1000,
    state = join(folder, 'state.json');
  const saved: History =
    existsSync(state) && !args.url && !args.replay
      ? JSON.parse(readFileSync(state, 'utf8'))
      : {};
  const history = Object.fromEntries(
    Object.entries(saved).filter(([, r]) => r.start! > now - 30 * day),
  );
  let comparisons: History = {};
  let rows: Run[],
    jobCount: number,
    jobs: string[] = [],
    builds: Builds = {};
  if (args.replay) {
    rows = replay(readFileSync(args.replay, 'utf8'));
    jobCount = new Set(rows.map((r) => r.key.split('/')[0])).size;
  } else {
    jobs = await activeJobs(args.url ? 'all' : args.scope);
    if (args.url) jobs = jobs.filter((j) => j === parseUrl(args.url).job);
    jobCount = args.url ? 1 : jobs.length;
    rows = await collect(jobs, args.url, history, now - 3 * day);
    if (args.quality) await enrich(rows, history);
    builds = plan(rows, history);
    if (args.quality) {
      await collectTestEvidence(rows, builds);
      comparisons = await backfill(builds, undefined, undefined, {
        ...history,
        ...Object.fromEntries(rows.map((r) => [r.key, r])),
      });
      for (const [id, b] of Object.entries(builds)) {
        if (!id.startsWith('F')) continue;
        const row = rows.find((r) => r.key === b.key);
        if (row?.inventory) {
          row.inventory.signals = [];
          for (const t of row.inventory.tests) delete t.signal;
          compare(row, previous(row, Object.values(comparisons)));
          b.quality = snapshot(row);
          b.failed_tests = testIndex(id, row);
        }
      }
      await changes(builds);
    }
  }
  dump(join(folder, 'batch.json'), {
    comparisons,
    history,
    rows,
    builds,
    job_count: jobCount,
    jobs,
    now,
    offline: !!args.replay,
    related_prs: args['related-prs'],
  } satisfies Batch);
  prepare(folder, builds, undefined, undefined, false, comparisons);
  await finish(folder);
  console.log(jobCount + ' jobs discovered', counts(rows));
  if (process.env.GITHUB_OUTPUT) {
    const errors = rows.filter(
      (r) => r.status.endsWith('_ERROR') || r.status === 'MISSING_START',
    ).length;
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      'branches=' +
        JSON.stringify(branches(builds)) +
        '\nanalyze=' +
        !!Object.keys(builds).length +
        '\nerrors=' +
        errors +
        '\n',
    );
  }
}
if (import.meta.main) await main();
