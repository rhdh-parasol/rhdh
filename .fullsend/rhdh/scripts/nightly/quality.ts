import { SaxesParser } from 'saxes';
import { createHash } from 'node:crypto';
import { clean, sensitive } from './inspectors.ts';
import {
  bucket,
  storage,
  parseUrl,
  prow,
  pooled,
  discover,
  type Builds,
  type Run,
  type History,
} from './prow.ts';
import { download, privatePath, relative } from './artifacts.ts';
import { listing } from './discovery.ts';

type Outcome = 'passed' | 'failed' | 'skipped' | 'interrupted' | 'retried';
export type Case = {
  id: string;
  project: string;
  spec: string;
  title: string;
  status: Outcome;
  ms?: number;
  signal?: string;
};
export type Inventory = {
  reports: string[];
  tests: Case[];
  coverage: 'available' | 'partial' | 'unavailable';
  signals: string[];
};
export type Revision = {
  sha?: string;
  provenance: 'prow' | 'branch fallback' | 'conflict';
};
const repo = 'redhat-developer/rhdh';
type Ref = { org: string; repo: string; base_ref: string; base_sha?: string };
type Meta = {
  repos?: Record<string, string>;
  repo?: string;
  'repo-commit'?: string;
  spec?: { refs?: Ref; extra_refs?: Ref[] };
};
export function revision(branch: string, docs: Meta[]): Revision {
  const values = new Set<string>();
  const remember = (sha?: string) => {
    if (sha && /^[a-f0-9]{40}$/.test(sha)) values.add(sha);
  };
  for (const doc of docs) {
    for (const ref of [doc.spec?.refs, ...(doc.spec?.extra_refs ?? [])]) {
      if (!ref || ref.org + '/' + ref.repo !== repo) continue;
      if (ref.base_ref !== branch) return { provenance: 'conflict' };
      remember(ref.base_sha);
    }
    const ref = doc.repos?.[repo];
    if (
      ref &&
      ref.split(':')[0] !== branch &&
      /^(main|release-[\d.]+)(:|$)/.test(ref)
    )
      return { provenance: 'conflict' };
    if (ref === branch || ref?.startsWith(branch + ':')) {
      remember(ref?.split(':')[1]);
      if (
        doc.repo === repo ||
        (!doc.repo && Object.keys(doc.repos ?? {}).length === 1)
      )
        remember(doc['repo-commit']);
    }
  }
  if (values.size > 1) return { provenance: 'conflict' };
  return values.size
    ? { provenance: 'prow', sha: [...values][0] }
    : { provenance: 'branch fallback' };
}
function label(value: string) {
  const s = clean(value);
  return !s || sensitive.test(s) || s.includes('[URL]') || s === '[redacted]'
    ? '[withheld]'
    : s;
}
export function junit(xml: string, path: string) {
  const parser = new SaxesParser();
  const cases: Case[] = [];
  const suites: { name: string; project: string }[] = [];
  const dir = path.split('/').at(-2) ?? '';
  let test: Case | undefined;
  parser.on('doctype', () => {
    throw Error('Unexpected document type');
  });
  parser.on('opentag', ({ name, attributes: a }) => {
    if (name === 'testsuite')
      suites.push({ name: a.name ?? '', project: a.hostname ?? '' });
    if (name === 'testcase') {
      const suite = suites.at(-1);
      const spec = a.file || a.classname || suite?.name || '';
      // Prow also emits JUnit for infrastructure steps. Count Playwright specs only.
      if (!/\.(spec|test)\.[jt]sx?(?:$|\s)/.test(spec)) return;
      const project = suite?.project || dir;
      const title = a.name ?? '';
      const id = createHash('sha256')
        .update(
          JSON.stringify([
            dir,
            project,
            suites.map((s) => s.name),
            spec,
            title,
          ]),
        )
        .digest('hex')
        .slice(0, 20);
      const seconds = Number(a.time);
      test = {
        id,
        project: label(project),
        spec: label(spec),
        title: label(title),
        status: 'passed',
        ...(Number.isFinite(seconds) && seconds >= 0 && seconds < 86400
          ? { ms: Math.round(seconds * 1000) }
          : {}),
      };
    }
    if (!test) return;
    if (name === 'failure' || name === 'error')
      test.status = /interrupted/i.test(a.type + ' ' + a.message)
        ? 'interrupted'
        : 'failed';
    else if (name === 'skipped') test.status = 'skipped';
    else if (
      test.status === 'passed' &&
      (name === 'flakyFailure' ||
        name === 'flakyError' ||
        (name === 'property' &&
          /^retr(?:y|ies)$/i.test(a.name) &&
          Number(a.value) > 0))
    )
      test.status = 'retried';
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'testsuite') suites.pop();
    if (name === 'testcase' && test) {
      cases.push(test);
      test = undefined;
    }
  });
  parser.write(xml).close();
  return cases;
}
const max = 2 * 1024 * 1024;
async function fetchBytes(url: string, cap: number) {
  const res = await download(url, cap);
  if (res.partial) throw Error('Incomplete response');
  return res.data;
}
export async function survey(row: Run, get = fetchBytes) {
  const { branch } = parseUrl(prow + row.key);
  const root = 'logs/' + row.key + '/';
  const base = storage + '/' + bucket + '/' + root;
  const docs: Meta[] = [];
  for (const path of [
    'prowjob.json',
    'started.json',
    'artifacts/metadata.json',
  ]) {
    try {
      docs.push(JSON.parse((await get(base + path, max)).toString()));
    } catch {
      continue;
    }
  }
  row.revision = revision(branch, docs);
  const inventory: Inventory = {
    reports: [],
    tests: [],
    signals: [],
    coverage: 'unavailable',
  };
  row.inventory = inventory;
  const ids = new Set<string>();
  let partial = false,
    remaining = 8 * max;
  try {
    const files = await listing(
      root,
      '',
      true,
      '',
      1,
      0,
      (q) => get(storage + '/storage/v1/b/' + bucket + '/o?' + q, max),
      '**/*.xml',
      true,
    );
    partial = files.more_pages || !!files.next_skip;
    const candidates = files.objects
      .filter((e) => !privatePath.test(e.path))
      .sort(
        (a, b) =>
          Number(/junit-results/i.test(b.path)) -
          Number(/junit-results/i.test(a.path)),
      );
    if (candidates.length > 12) partial = true;
    for (const { path, bytes } of candidates.slice(0, 12)) {
      if (!bytes || bytes > max || remaining <= 0) {
        partial = true;
        continue;
      }
      try {
        const data = await get(
          base + relative(path).split('/').map(encodeURIComponent).join('/'),
          Math.min(max, remaining),
        );
        remaining -= data.length;
        const tests = junit(data.toString(), path);
        if (tests.length) inventory.reports.push(label(path));
        for (const test of tests) {
          if (ids.has(test.id)) continue;
          if (ids.size >= 2000) {
            partial = true;
            break;
          }
          ids.add(test.id);
          inventory.tests.push(test);
        }
      } catch {
        partial = true;
      }
    }
  } catch {
    partial = true;
  }
  inventory.coverage = partial
    ? 'partial'
    : inventory.tests.length
      ? 'available'
      : 'unavailable';
}
export function previous(row: Run, rows: Run[]) {
  return rows
    .filter(
      (r) =>
        r.key.split('/')[0] === row.key.split('/')[0] &&
        r.start! < row.start! &&
        ['FAILURE', 'ERROR', 'SUCCESS'].includes(r.status),
    )
    .sort((a, b) => b.start! - a.start!);
}
export function compare(row: Run, prior: Run[]) {
  const inv = row.inventory;
  if (!inv) return;
  const good = prior.find((p) => p.status === 'SUCCESS');
  const baseline = good?.inventory;
  const known = new Map(baseline?.tests.map((t) => [t.id, t]));
  const observations = new Map<string, Outcome[]>();
  for (const past of prior.slice(0, 10))
    for (const t of past.inventory?.tests ?? []) {
      const list = observations.get(t.id) ?? [];
      list.push(t.status);
      observations.set(t.id, list);
    }
  for (const test of inv.tests) {
    const before = known.get(test.id),
      history = observations.get(test.id) ?? [];
    const bad = (s: Outcome) => s === 'failed' || s === 'interrupted';
    if (bad(test.status))
      test.signal = !history.length
        ? 'No baseline'
        : history.some(bad) && history.includes('passed')
          ? 'Intermittent'
          : bad(history[0])
            ? 'Recurring'
            : history[0] === 'passed'
              ? 'New failure'
              : 'Check failure';
    else if (test.status === 'retried') test.signal = 'Passed after retry';
    else if (test.status === 'skipped' && before?.status === 'passed')
      test.signal = 'New skip';
    else if (test.status === 'passed' && bad(history[0]))
      test.signal = 'Recovered';
    else if (
      test.ms &&
      before?.ms &&
      test.ms >= 2 * before.ms &&
      test.ms - before.ms >= 30000
    )
      test.signal = 'Duration doubled';
  }
  if (
    baseline?.coverage === 'available' &&
    inv.coverage === 'available' &&
    baseline.tests.length > inv.tests.length
  )
    inv.signals.push(
      'Reported tests fell from ' +
        baseline.tests.length +
        ' to ' +
        inv.tests.length +
        '. Check coverage.',
    );
  if (
    good?.end &&
    row.end &&
    row.end - row.start! > 1.3 * (good.end - good.start!) &&
    row.end - row.start! > good.end - good.start! + 300
  )
    inv.signals.push(
      'Build duration increased by over 30% and five minutes versus the previous green build.',
    );
}
export async function enrich(rows: Run[], history: History) {
  const candidates = rows.filter((r) =>
    ['SUCCESS', 'FAILURE', 'ERROR'].includes(r.status),
  );
  await pooled(candidates, 6, async (row) => {
    try {
      await survey(row);
    } catch {
      row.revision = { provenance: 'branch fallback' };
      row.inventory = {
        tests: [],
        reports: [],
        signals: [],
        coverage: 'unavailable',
      };
    }
    return [];
  });
  const all = [...Object.values(history), ...rows];
  for (const row of candidates) compare(row, previous(row, all));
}
// Comparison builds are context only. Never checkpoint them as processed work.
export async function backfill(
  builds: Builds,
  search = discover,
  inspect = survey,
) {
  const missing = Object.entries(builds).filter(
    ([id, b]) => id.startsWith('F') && !b.last_green,
  );
  await pooled(missing, 4, async ([id, b]) => {
    const [job, before] = b.key.split('/');
    b.baseline_search = 'No pass found within 14 earlier builds or 14 days';
    try {
      for await (const past of search(
        job,
        undefined,
        b.start! - 14 * 86400,
        new Set(),
        undefined,
        before,
      )) {
        if (
          past.status !== 'SUCCESS' ||
          !(past.start! < b.start!) ||
          !past.key.startsWith(job + '/')
        )
          continue;
        await inspect(past);
        b.last_green = 'G' + id.slice(1);
        builds[b.last_green] = {
          key: past.key,
          branch: b.branch,
          start: past.start,
          end: past.end,
          status: past.status,
          revision: past.revision,
          quality: snapshot(past),
        };
        delete b.baseline_search;
        break;
      }
    } catch {
      b.baseline_search = 'Earlier build lookup incomplete';
    }
    return [];
  });
}
export function snapshot(row: Run) {
  const i = row.inventory;
  if (!i) return;
  return {
    coverage: i.coverage,
    reports: i.reports,
    count: i.tests.length,
    signals: i.signals,
    attention: i.tests
      .filter(
        (t) =>
          t.signal ||
          t.status === 'failed' ||
          t.status === 'interrupted' ||
          t.status === 'retried',
      )
      .slice(0, 40),
  };
}
