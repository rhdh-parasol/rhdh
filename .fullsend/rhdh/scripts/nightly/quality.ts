import { junit, label, playwrightFailures } from './inspectors.ts';
export { junit };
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
  report?: number;
};
export type FailedCase = {
  source_candidates?: string[];
  step_log?: string;
  fixture?: string;
  id?: string;
  project: string;
  spec: string;
  title: string;
  status: 'failed' | 'interrupted';
  source: 'JUnit' | 'Playwright log';
  path?: string;
  signal?: string;
};
export type Inventory = {
  logFailures?: FailedCase[];
  logScan?: 'partial' | 'scanned' | 'unavailable';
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
          test.report = inventory.reports.length - 1;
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
        r.start! >= row.start! - 15 * 86400 &&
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
  for (const past of prior)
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
  known: History = {},
) {
  const index: History = { ...known };
  const targets = Object.entries(builds).filter(([id]) => id.startsWith('F'));
  const jobs = Map.groupBy(targets, ([, b]) => b.key.split('/')[0]);
  await pooled([...jobs], 4, async ([job, group]) => {
    const latest = group.reduce((a, b) =>
      a[1].start! > b[1].start! ? a : b,
    )[1];
    const since = Math.min(...group.map(([, r]) => r.start!)) - 15 * 86400;
    let incomplete = false;
    try {
      for await (const past of search(
        job,
        undefined,
        since,
        new Set(
          Object.keys(known).filter((k) =>
            ['SUCCESS', 'ERROR', 'FAILURE'].includes(known[k].status),
          ),
        ),
        undefined,
        latest.key.split('/')[1],
      )) {
        if (
          past.key.startsWith(job + '/') &&
          past.start! < latest.start! &&
          past.start! >= since
        )
          index[past.key] = past;
      }
    } catch {
      incomplete = true;
    }
    for (const [id, b] of group) {
      const past = previous(b, Object.values(index));
      const good = past.find((r) => r.status === 'SUCCESS');
      if (incomplete) b.baseline_search = 'Earlier build lookup incomplete';
      if (!good) {
        if (!b.last_green && !incomplete)
          b.baseline_search = 'No passing build found in 15 days';
        continue;
      }
      if (!good.inventory)
        try {
          await inspect(good);
        } catch {
          b.baseline_search = 'Earlier test inventory unavailable';
        }
      b.last_green = 'G' + id.slice(1);
      builds[b.last_green] = {
        key: good.key,
        branch: b.branch,
        start: good.start,
        end: good.end,
        status: good.status,
        revision: good.revision,
        quality: snapshot(good),
      };
    }
    for (const [, b] of group) {
      const row = index[b.key];
      if (row?.inventory?.logFailures?.length)
        await logHistory(row, Object.values(index));
    }
    return [];
  });
  return Object.fromEntries(
    Object.entries(index).filter(([k]) => jobs.has(k.split('/')[0])),
  );
}

type Identity = Pick<Case, 'project' | 'title' | 'spec'>;
function sameTest(t: Identity, u: Identity) {
  return (
    t.project === u.project &&
    t.title === u.title &&
    (t.spec === u.spec ||
      t.spec.endsWith('/' + u.spec) ||
      u.spec.endsWith('/' + t.spec))
  );
}
export function failedCases(row: Run): FailedCase[] {
  const inv = row.inventory;
  if (!inv) return [];
  const cases: FailedCase[] = [];
  for (const t of inv.tests)
    if (t.status === 'failed' || t.status === 'interrupted')
      cases.push({
        project: t.project,
        spec: t.spec,
        title: t.title,
        status: t.status,
        signal: t.signal,
        id: t.id,
        source: 'JUnit',
        path: t.report === undefined ? undefined : inv.reports[t.report],
      });
  for (const t of inv.logFailures ?? []) {
    const same = (u: Identity) => sameTest(t, u);
    // Playwright can print a shared fixture location while JUnit names
    // the calling spec. Only join a unique failing case in the same project.
    const match = cases.filter(
      (c) =>
        c.source === 'JUnit' && c.project === t.project && c.title === t.title,
    );
    const junit =
      match.find(same) ??
      (match.length === 1 &&
      /\/fixtures\//.test(t.spec) &&
      !t.title.includes('[withheld]') &&
      !inv.logFailures?.some(
        (u) =>
          u.project === t.project && u.title === t.title && !sameTest(t, u),
      ) &&
      inv.tests.filter((c) => c.project === t.project && c.title === t.title)
        .length === 1
        ? match[0]
        : undefined);
    if (junit) {
      junit.step_log ??= t.path;
      if (t.spec !== junit.spec) junit.fixture = t.spec;
      if (t.signal && t.signal !== 'No matching log history')
        junit.signal = t.signal;
    } else if (!inv.tests.some(same) && !cases.some(same)) cases.push(t);
  }
  return cases;
}
// Probe the same step in earlier builds, never infer a test pass from job status.
export async function logHistory(row: Run, prior: Run[], get = fetchBytes) {
  const failures = (row.inventory?.logFailures ?? []).filter(
    (t) => t.path && t.path !== '[withheld]',
  );
  if (!failures.length) return;
  const paths = [
    ...new Set(
      failures
        .filter((t, i) => failures.findIndex((u) => sameTest(t, u)) === i)
        .map((t) => t.path!),
    ),
  ].slice(0, 2);
  const history = previous(row, prior).slice(0, 5);
  const identity = (t: Pick<FailedCase, 'spec' | 'title' | 'project'>) =>
    JSON.stringify([t.project, t.spec, t.title]);
  const observed = new Map<string, Map<string, string>>();
  await pooled(history, 2, async (past) => {
    const statuses = new Map<string, string>();
    observed.set(past.key, statuses);
    for (const path of paths) {
      try {
        const data = await get(
          storage +
            '/' +
            bucket +
            '/logs/' +
            past.key +
            '/' +
            relative(path).split('/').map(encodeURIComponent).join('/'),
          max,
        );
        for (const test of playwrightFailures(data.toString(), true))
          statuses.set(identity(test), test.status);
      } catch {
        /* Missing or oversized logs provide no observation. */
      }
    }
    return [];
  });
  for (const t of failures) {
    const results = history
      .map((r) => observed.get(r.key)?.get(identity(t)))
      .filter(Boolean);
    const failed = results.filter((s) => s === 'failed').length;
    t.signal = !results.length
      ? 'No matching log history'
      : (failed === results.length
          ? 'Recurring'
          : failed
            ? 'Intermittent'
            : 'Previously passed') +
        ' · ' +
        failed +
        '/' +
        results.length +
        ' prior matches failed in 15 days';
  }
}
export async function collectLogFailures(row: Run, get = fetchBytes) {
  const inv = row.inventory;
  if (!inv) return;
  const root = 'logs/' + row.key + '/';
  inv.logFailures = [];
  try {
    const list = await listing(
      root,
      '',
      true,
      '',
      1,
      0,
      (q) => get(storage + '/storage/v1/b/' + bucket + '/o?' + q, max),
      '**/build-log.txt',
      true,
    );
    const logs = list.objects.filter(
      (o) => !privatePath.test(o.path) && o.bytes && o.bytes > 100,
    );
    const rank = (p: string) =>
      p === 'build-log.txt'
        ? 1
        : /\/redhat-developer-rhdh-.*nightly\//.test(p)
          ? 0
          : 2;
    logs.sort(
      (a, b) => rank(a.path) - rank(b.path) || (b.bytes ?? 0) - (a.bytes ?? 0),
    );
    // Keep the existing 8 MiB budget, but allow small step logs to use
    // spare capacity. Leave a visible gap if any candidates were skipped.
    const selected = logs.slice(0, 12);
    let remaining = 4 * max;
    let partial =
      !!list.next_skip || list.more_pages || logs.length > selected.length;
    let scanned = 0;
    for (const { path, bytes } of selected) {
      if (!bytes || bytes > Math.min(max, remaining)) {
        partial = true;
        continue;
      }
      try {
        const data = await get(
          storage +
            '/' +
            bucket +
            '/' +
            root +
            relative(path).split('/').map(encodeURIComponent).join('/'),
          Math.min(max, remaining),
        );
        remaining -= data.length;
        scanned++;
        for (const t of playwrightFailures(data.toString()))
          if (t.status === 'retried') {
            // Playwright's JUnit reporter can fold multiple attempts into a pass.
            const matches = inv.tests.filter((u) => sameTest(t, u));
            if (matches.length === 1 && matches[0].status === 'passed')
              matches[0].status = 'retried';
          } else if (inv.logFailures.length >= 500) partial = true;
          else if (t.status === 'failed')
            inv.logFailures.push({
              ...t,
              status: 'failed',
              source: 'Playwright log',
              path: label(path),
            });
      } catch {
        partial = true;
      }
    }
    inv.logScan = !scanned ? 'unavailable' : partial ? 'partial' : 'scanned';
  } catch {
    inv.logScan = 'unavailable';
  }
}
export async function collectTestEvidence(rows: Run[], builds: Builds) {
  const selected = new Set(
    Object.entries(builds)
      .filter(([id]) => id.startsWith('F'))
      .map(([, r]) => r.key),
  );
  await pooled(
    rows.filter((r) => selected.has(r.key)),
    4,
    async (r) => {
      await collectLogFailures(r);
      return [];
    },
  );
}
export function snapshot(row: Run) {
  const i = row.inventory;
  if (!i) return;
  return {
    coverage: i.coverage,
    logScan: i.logScan,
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
