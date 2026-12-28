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
import { lookup, summary, type Lookup } from './related.ts';

const day = 86400;
type Batch = {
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
  for (const [i, row] of failures.entries()) {
    if (i >= 6) {
      row.status = 'QUEUED';
      continue;
    }
    const id = 'F' + (i + 1);
    builds[id] = metadata(row);
    const job = row.key.split('/')[0];
    const green = [...Object.values(history), ...rows]
      .filter(
        (r) =>
          r.status === 'SUCCESS' &&
          r.key.startsWith(job + '/') &&
          r.start! < row.start!,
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
export function prepare(folder: string, builds: Builds) {
  const target = join(folder, 'target');
  dump(join(target, 'evidence.json'), { builds });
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
function link(key: string) {
  return '[' + key.slice(prefix.length) + '](' + prow + key + ')';
}
function safe(text: string) {
  // Escape Markdown first so a numeric HTML entity keeps its literal '#'.
  return text
    .replace(/([\\\x60*_{}\[\]()|#])/g, '\\$1')
    .replaceAll('@', ' at ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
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
export function report(
  batch: Batch,
  findings: Finding[],
  reads: Reads,
  related: Lookup | null,
  stats?: ReturnType<typeof metrics>,
) {
  const { rows, builds } = batch;
  const lines = [
    '## RHDH nightly E2E triage',
    '',
    'Jobs in scope ' +
      batch.job_count +
      ' · Findings ' +
      findings.length +
      ' · Selected reads ' +
      Object.keys(reads).length,
    '',
    counts(rows) || 'No new builds in this window.',
  ];
  if (Object.keys(builds).length && !findings.length)
    lines.push(
      '',
      '**No validated analysis.** These failures remain eligible for investigation.',
    );
  for (const f of findings) {
    lines.push(
      '',
      '### ' + f.category + ' · ' + f.confidence + ' confidence',
      '**Affected** — ' + f.observations.join(', '),
      '',
      safe(f.cause),
      '',
      safe(f.evidence),
      '',
      '**Next check** — ' + safe(f.next_check),
      '',
      '**Reads** — ' + (f.citations.join(', ') || 'No usable evidence'),
    );
  }
  lines.push(...summary(related));
  if (stats?.calls)
    lines.push(
      '',
      '### Artifact helper performance',
      '',
      stats.calls +
        ' calls · ' +
        stats.requests +
        ' requests · ' +
        stats.hits +
        ' cache hits · ' +
        stats.bytes +
        ' response bytes · ' +
        stats.failures +
        ' failed requests',
      '',
      stats.elapsed_ms +
        ' ms across helper calls. Cumulative request time includes ' +
        stats.metadata_ms +
        ' ms for discovery and ' +
        stats.download_ms +
        ' ms for downloads. Trace opens took ' +
        stats.trace_open_ms +
        ' ms. Parallel requests can overlap.',
    );
  if (Object.keys(reads).length) {
    lines.push(
      '',
      '### Selected evidence',
      '',
      '| Citation | File | View | Bytes read |',
      '|---|---|---|---:|',
    );
    for (const [code, item] of Object.entries(reads)) {
      const suffix =
        (item.source_ref ? ' at ' + item.source_ref : '') +
        (item.removed ? ' (removed by Prow)' : '');
      lines.push(
        '| ' +
          [code, safe(item.name + suffix), item.view, item.bytes].join(' | ') +
          ' |',
      );
    }
  }
  if (Object.keys(builds).length) {
    lines.push('', '### Investigation scope', '');
    for (const [id, build] of Object.entries(builds))
      lines.push('- ' + id + ' · ' + link(build.key) + ' · ' + build.status);
  }
  if (rows.length) {
    lines.push(
      '',
      '### Discovery',
      '',
      '| Job or build | Status |',
      '|---|---|',
    );
    for (const { key, status } of rows)
      lines.push(
        '| ' +
          (key.includes('/') ? link(key) : key) +
          ' | ' +
          safe(status) +
          ' |',
      );
  }
  return lines.join('\n') + '\n';
}
export function checkpoint(batch: Batch, findings: Finding[]) {
  const { history, builds, rows } = batch;
  const unresolved = new Set(
    findings.filter((f) => !f.citations.length).flatMap((f) => f.observations),
  );
  const waiting = new Set(
    Object.entries(builds)
      .filter(
        ([id]) =>
          id.startsWith('F') && (!findings.length || unresolved.has(id)),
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
        attempts: (history[key]?.attempts ?? 0) + 1,
      };
    else if (terminal.has(row.status)) updated[key] = row;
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
export async function finish(folder: string, output?: string) {
  const batch: Batch = JSON.parse(
    readFileSync(join(folder, 'batch.json'), 'utf8'),
  );
  const { rows, builds, job_count } = batch;
  const iteration = output ? latest(output) : undefined;
  const stats = iteration ? metrics(iteration) : undefined;
  const { findings, reads } = iteration
    ? readResult(iteration, builds)
    : { findings: [], reads: {} };
  const related =
    output && batch.related_prs ? await lookup(builds, findings) : null;
  if (!batch.offline)
    dump(join(folder, 'state.json'), checkpoint(batch, findings));
  dump(join(folder, 'report.json'), {
    runs: rows,
    job_count,
    builds,
    findings,
    reads,
    metrics: stats,
    related,
  });
  writeFileSync(
    join(folder, 'summary.md'),
    report(batch, findings, reads, related, stats),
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
      output: { type: 'string', default: 'output' },
    },
  });
  const folder = resolve(args.folder);
  switch (command) {
    case 'restore':
      return restore(folder);
    case 'finish':
      return finish(folder, args.output);
    case 'summary':
      return appendFileSync(
        process.env.GITHUB_STEP_SUMMARY!,
        readFileSync(join(folder, 'summary.md')),
      );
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
  let rows: Run[],
    jobCount: number,
    builds: Builds = {};
  if (args.replay) {
    rows = replay(readFileSync(args.replay, 'utf8'));
    jobCount = new Set(rows.map((r) => r.key.split('/')[0])).size;
  } else {
    const jobs = await activeJobs(args.url ? 'all' : args.scope);
    jobCount = args.url ? 1 : jobs.length;
    rows = await collect(jobs, args.url, history, now - 3 * day);
    builds = plan(rows, history);
  }
  dump(join(folder, 'batch.json'), {
    history,
    rows,
    builds,
    job_count: jobCount,
    offline: !!args.replay,
    related_prs: args['related-prs'],
  } satisfies Batch);
  prepare(folder, builds);
  await finish(folder);
  console.log(jobCount + ' jobs discovered', counts(rows));
  if (process.env.GITHUB_OUTPUT) {
    const errors = rows.filter(
      (r) => r.status.endsWith('_ERROR') || r.status === 'MISSING_START',
    ).length;
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      'analyze=' + !!Object.keys(builds).length + '\nerrors=' + errors + '\n',
    );
  }
}
if (import.meta.main) await main();
