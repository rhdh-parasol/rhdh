import type { Inventory, Revision } from './quality.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'yaml';

export const bucket = 'test-platform-results-public';
export const storage = 'https://storage.googleapis.com';
export const prow =
  'https://prow.ci.openshift.org/view/gs/' + bucket + '/logs/';
export const prefix = 'periodic-ci-redhat-developer-rhdh-';
const nightly =
  /^periodic-ci-redhat-developer-rhdh-(main|release-\d+(?:\.\d+)*)-e2e-[a-z0-9][a-z0-9.-]*-nightly$/;
const buildId = /^\d{19,20}$/;
export const terminal = new Set(['FAILURE', 'ERROR', 'SUCCESS', 'ABORTED']);
export type Run = {
  key: string;
  status: string;
  start?: number;
  end?: number;
  attempts?: number;
  resume?: string[];
  runtime_failures?: string[];
  failed_tests?: Record<string, import('./quality.ts').FailedCase>;
  test_assessments?: {
    test: import('./quality.ts').FailedCase;
    category: string;
    confidence: string;
    resolution: string;
    why: string;
    next: string;
    owner: string;
    action: string;
    citation: string;
  }[];
  inventory?: Inventory;
  revision?: Revision;
  notes?: {
    title: string;
    category: string;
    action: string;
    impact: string;
    next: string;
  }[];
  prior?: string;
  baseline_search?: string;
  quality?: ReturnType<typeof import('./quality.ts').snapshot>;
  changes?: { from: string; to: string; files: string[]; commits: number };
};
export type History = Record<string, Run>;
export type Builds = Record<
  string,
  Run & { branch: string; last_green?: string }
>;

export function parseUrl(url: string) {
  const [job, id, ...rest] = url
    .slice(prow.length)
    .replace(/\/$/, '')
    .split('/');
  const branch = nightly.exec(job)?.[1];
  if (!url.startsWith(prow) || !branch || !buildId.test(id) || rest.length)
    throw Error('Expected a core nightly Prow URL');
  return { job, id, branch, key: job + '/' + id };
}

export async function github(path: string, token?: string): Promise<unknown> {
  return getJson('https://api.github.com/repos/' + path, token, 5_000_000);
}

async function getJson(
  url: string,
  token?: string,
  max = 2_000_000,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    if (attempt) await delay(1000 * 2 ** (attempt - 1));
    const response = await fetch(url, {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    }).catch((error) => {
      if (attempt === 2) throw error;
    });
    if (!response) continue;
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (
        response.status === 404 &&
        url.startsWith(storage + '/') &&
        /\/(started|finished)\.json$/.test(url)
      )
        return {};
      if (attempt < 2 && (response.status >= 500 || response.status === 429))
        continue;
      throw Error('Metadata request failed with HTTP ' + response.status);
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > max) throw Error('Metadata response exceeds limit');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  }
}

export async function pooled<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R[]>,
) {
  let next = 0;
  const results: R[][] = [];
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results.flat();
}

type Periodic = {
  name: string;
  cron?: string;
  interval?: string;
  disabled?: boolean;
  extra_refs?: { org: string; repo: string; base_ref: string }[];
};
export function parseJobs(document: string): string[] {
  const jobs: Periodic[] = parse(document, { maxAliasCount: 100 }).periodics;
  return jobs
    .filter((job) => {
      const branch = nightly.exec(job.name)?.[1];
      return (
        branch &&
        !job.disabled &&
        (job.cron || job.interval) &&
        job.extra_refs?.some(
          (r) =>
            r.org === 'redhat-developer' &&
            r.repo === 'rhdh' &&
            r.base_ref === branch,
        )
      );
    })
    .map((job) => job.name);
}

export async function activeJobs(
  scope = 'all',
  read: (path: string) => Promise<unknown> = (path) =>
    github('openshift/release/' + path, process.env.INVENTORY_TOKEN),
) {
  const files = await read('contents/ci-operator/jobs/redhat-developer/rhdh');
  if (!Array.isArray(files) || files.length >= 1000)
    throw Error('Incomplete OpenShift CI directory listing');
  const definitions = files.filter(
    (f) => f.type === 'file' && /-periodics\.ya?ml$/.test(f.name),
  );
  // Use blob IDs from a single directory snapshot, including during a release cut.
  const jobs = await pooled(definitions, 5, async ({ sha }) => {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Invalid OpenShift CI blob');
    const blob = (await read('git/blobs/' + sha)) as {
      sha: string;
      encoding: string;
      truncated?: boolean;
      content: string;
    };
    if (blob.sha !== sha || blob.truncated || blob.encoding !== 'base64')
      throw Error('Invalid OpenShift CI snapshot');
    return parseJobs(Buffer.from(blob.content, 'base64').toString());
  });
  const selected = [...new Set(jobs)]
    .filter((name) => scope === 'all' || nightly.exec(name)?.[1] === scope)
    .sort();
  if (!selected.length)
    throw Error('No active core E2E nightlies for the requested scope');
  return selected;
}

type Read = (url: string) => Promise<unknown>;
async function list(job: string, read: Read) {
  const root = 'logs/' + job + '/';
  const params = new URLSearchParams({
    prefix: root,
    delimiter: '/',
    fields: 'prefixes,nextPageToken',
  });
  const ids = new Set<string>();
  for (let page = 0; page < 50; page++) {
    const data = (await read(
      storage + '/storage/v1/b/' + bucket + '/o?' + params,
    )) as { prefixes?: string[]; nextPageToken?: string };
    for (const p of data.prefixes ?? []) {
      const id = p.slice(root.length, -1);
      if (p.startsWith(root) && p.endsWith('/') && buildId.test(id))
        ids.add(id);
    }
    // Build IDs exceed Number.MAX_SAFE_INTEGER.
    if (!data.nextPageToken)
      return [...ids].sort((a, b) => b.length - a.length || b.localeCompare(a));
    params.set('pageToken', data.nextPageToken);
  }
  throw Error('GCS listing exceeded page limit');
}

export async function* discover(
  job: string,
  build: string | undefined,
  since: number,
  done: Set<string>,
  read: Read = getJson,
  before?: string,
): AsyncGenerator<Run> {
  const ids = build ? [build] : await list(job, read);
  if (!ids.length) yield { key: job, status: 'NO_BUILDS' };
  for (const id of before
    ? ids.filter((id) => BigInt(id) < BigInt(before))
    : ids) {
    const key = job + '/' + id;
    if (done.has(key)) continue;
    const base = storage + '/' + bucket + '/logs/' + key + '/';
    const { timestamp: start } = (await read(base + 'started.json')) as {
      timestamp?: number;
    };
    if (!start || !Number.isSafeInteger(start)) {
      yield { key, status: 'MISSING_START' };
      continue;
    }
    if (start < since) break;
    const finished = (await read(base + 'finished.json')) as {
      result?: string;
      passed?: boolean;
      timestamp?: number;
    };
    const status =
      finished.result ??
      (typeof finished.passed === 'boolean'
        ? finished.passed
          ? 'SUCCESS'
          : 'FAILURE'
        : 'PENDING');
    yield {
      key,
      start,
      end: finished.timestamp,
      status:
        terminal.has(status) || status === 'PENDING'
          ? status
          : 'METADATA_ERROR',
    };
  }
}
export async function collect(
  jobs: string[],
  url: string,
  history: History,
  since: number,
  read: Read = getJson,
) {
  if (url) {
    const { job, id } = parseUrl(url);
    if (!jobs.includes(job))
      throw Error('This Prow job is not an active RHDH nightly');
    return Array.fromAsync(discover(job, id, 0, new Set(), read));
  }
  const done = new Set(
    Object.keys(history).filter((key) => terminal.has(history[key].status)),
  );
  return pooled(jobs, 8, async (job) => {
    const rows: Run[] = [];
    try {
      for await (const row of discover(job, undefined, since, done, read))
        rows.push(row);
    } catch {
      rows.push({ key: job, status: 'DISCOVERY_ERROR' });
    }
    return rows;
  });
}
