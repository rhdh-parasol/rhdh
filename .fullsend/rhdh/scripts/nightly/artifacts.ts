import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listing, overview, removed } from './discovery.ts';
export { removed };
import { parseArgs, promisify } from 'node:util';
import {
  ansi,
  clean,
  junit,
  junitSummary,
  progress,
  timeline,
} from './inspectors.ts';

const store = 'https://storage.googleapis.com',
  bucket = 'test-platform-results-public';
const source = 'https://raw.githubusercontent.com/redhat-developer/rhdh';
const budget = 48 * 1024 * 1024;

export const limit = 4 * 1024 * 1024;
export const traceLimit = 24 * 1024 * 1024;
export const privatePath =
  /(?:^|\/)(?:secrets?|kubeconfig|audit-logs?|credentials|private[-_]key)(?:[./_-]|$)|[.](?:pem|key|p12)$/i;
const notice = 'Public file removed by Prow. No contents available.';
export const views = ['text', 'image', 'junit', 'timing', 'trace', 'video'];
export type Selection = {
  view: string;
  match: string;
  context?: number;
  skip: number;
  tail: boolean;
  path: string;
  action: string;
  revision: string;
  offset: number;
  bytes: number;
};
export type Receipt = {
  case: string;
  path: string;
  ref: string;
  view: string;
  bytes: number;
  offset: number;
  removed?: boolean;
  phase_failures?: string[];
  selection?: string;
};
function digest(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
export function receiptId(record: Receipt) {
  return (
    record.case +
    '-' +
    digest(JSON.stringify(record, Object.keys(record).sort()))
  );
}
export function relative(path: string) {
  if (
    !path ||
    path.length > 1024 ||
    /[\x00-\x1f\\\x7f]/.test(path) ||
    path.split('/').some((p) => !p || p === '.' || p === '..')
  )
    throw Error('Expected a relative object name');
  return path;
}
function encode(path: string) {
  return path.split('/').map(encodeURIComponent).join('/');
}
type Span = { start: number; length: number };
export async function download(url: string, cap: number, span?: Span) {
  // Fullsend allows only the image's proxy-aware curl for public evidence.
  const args = [
    '--disable',
    '--fail',
    '--silent',
    '--show-error',
    '--proto',
    '=https',
    '--max-time',
    '25',
    '--retry',
    '1',
    '--max-filesize',
    String(cap),
    '--write-out',
    '%{http_code}',
  ];
  if (span)
    args.push(
      '--range',
      span.start < 0
        ? String(span.start)
        : span.start + '-' + (span.start + span.length - 1),
    );
  const { stdout: result } = await promisify(childProcess.execFile)(
    'curl',
    [...args, url],
    {
      maxBuffer: cap + 3,
      timeout: 60000,
      encoding: 'buffer',
    },
  );
  const code = result.subarray(-3).toString();
  if (!['200', '206'].includes(code)) throw Error('Unexpected HTTP response');
  return { data: result.subarray(0, -3), partial: code === '206' };
}

function portion(data: Buffer, span?: Span) {
  if (!span) return data;
  return span.start < 0
    ? data.subarray(span.start)
    : data.subarray(span.start, span.start + span.length);
}

export class Browser {
  id: string;
  build: {
    key: string;
    branch: string;
    revision?: { sha?: string; provenance: string };
  };
  root: string;
  cache: string;
  output: string;
  fetch: (
    ...args: Parameters<typeof download>
  ) => ReturnType<typeof download> | Awaited<ReturnType<typeof download>>;
  allowance = budget;
  reserved = 0;
  pending = 0;
  waiters = new Set<() => void>();
  stats = {
    requests: 0,
    hits: 0,
    bytes: 0,
    metadata_ms: 0,
    download_ms: 0,
    trace_open_ms: 0,
    failures: 0,
  };
  constructor(
    id: string,
    build: {
      key: string;
      branch: string;
      revision?: { sha?: string; provenance: string };
    },
    cache: string,
    output: string,
    fetch: Browser['fetch'] = download,
  ) {
    this.id = id;
    this.build = build;
    this.root = 'logs/' + build.key + '/';
    this.cache = cache;
    this.output = output;
    this.fetch = fetch;
    for (const dir of [cache, output])
      mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  cached(url: string) {
    return join(this.cache, digest(url + '#whole'));
  }
  async request(url: string, cap: number, span?: Span): Promise<Buffer> {
    // GCS can ignore Range when decompressing an object. Only HTTP 206
    // has already been sliced. Retain a bounded 200 for subsequent ranges.
    const whole = this.cached(url);
    if (existsSync(whole)) {
      this.stats.hits++;
      return portion(readFileSync(whole), span);
    }
    const part = join(this.cache, digest(url + '#' + JSON.stringify(span)));
    if (existsSync(part)) {
      this.stats.hits++;
      return readFileSync(part);
    }
    const files = readdirSync(this.cache, { withFileTypes: true }).filter(
      (entry) => entry.isFile(),
    );
    const available =
      this.allowance -
      this.reserved -
      files.reduce((n, f) => n + statSync(join(this.cache, f.name)).size, 0);
    // Wait for actual response sizes instead of rejecting a small file
    // because another in-flight request reserved its maximum allowance.
    if (this.reserved && available < (span ? limit : cap)) {
      await new Promise<void>((resolve) => this.waiters.add(resolve));
      return this.request(url, cap, span);
    }
    if (
      files.length + this.pending >= 140 ||
      available <= 0 ||
      (span && available < cap)
    )
      throw Error('Investigation transfer budget exhausted');
    const max = Math.min(available, span ? limit : cap);
    this.reserved += max;
    this.pending++;
    this.stats.requests++;
    const start = performance.now();
    try {
      const { data, partial } = await this.fetch(url, max, span);
      this.stats.bytes += data.length;
      if (data.length > max || (partial && (!span || data.length > cap)))
        throw Error('Invalid range response');
      const temp = join(this.cache, randomUUID());
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
      renameSync(temp, partial ? part : whole);
      return partial ? data : portion(data, span);
    } catch (error) {
      this.stats.failures++;
      throw error;
    } finally {
      this.reserved -= max;
      this.pending--;
      for (const notify of this.waiters) notify();
      this.waiters.clear();
      this.stats[
        url.startsWith(store + '/storage/v1/') ? 'metadata_ms' : 'download_ms'
      ] += Math.round(performance.now() - start);
    }
  }
  list(
    folder = '',
    recursive = false,
    match = '',
    page = 1,
    skip = 0,
    glob = '',
    raw = false,
  ) {
    const dir = folder ? relative(folder.replace(/\/+$/, '')) + '/' : '';
    return listing(
      this.root,
      dir,
      recursive,
      match,
      page,
      skip,
      (params) =>
        this.request(
          store + '/storage/v1/b/' + bucket + '/o?' + params,
          2_000_000,
        ),
      glob,
      raw,
    );
  }
  async batch(paths: string[], args: Selection) {
    if (paths.length > 4 || new Set(paths).size !== paths.length)
      throw Error('Invalid selection');
    return Promise.all(
      paths.map(async (path) => {
        try {
          return { path, ...(await this.open({ ...args, path })) };
        } catch {
          return { path, unavailable: true };
        }
      }),
    );
  }
  async open(args: Selection) {
    const { view, action, bytes, offset, tail } = args;
    const path = relative(args.path);
    if (privatePath.test(path)) throw Error('Sensitive object excluded');
    if (
      !views.includes(view) ||
      ![bytes, offset, args.skip].every(Number.isSafeInteger) ||
      bytes <= 0 ||
      bytes > limit ||
      offset < 0 ||
      args.skip < 0 ||
      !Number.isInteger(args.context ?? 0) ||
      (args.context ?? 0) < 0 ||
      (args.context ?? 0) > 10 ||
      (args.context && (!args.match || view !== 'text'))
    )
      throw Error('Invalid view or range');
    if (
      ['trace', 'video'].includes(view) &&
      (action !== 'read' || offset || tail || args.match || args.skip)
    )
      throw Error('Select one complete file from the build');
    const sourceRef = this.build.revision;
    if (
      args.revision &&
      (action !== 'source' || args.revision !== sourceRef?.sha)
    )
      throw Error('Source revision must match the recorded checkout');
    if (action === 'source' && sourceRef?.provenance === 'conflict')
      throw Error('Conflicting source metadata');
    const ref =
      action === 'source' ? (sourceRef?.sha ?? this.build.branch) : '';
    if (ref && !/^(main|release-\d+(?:\.\d+)*|[a-f0-9]{40})$/.test(ref))
      throw Error('Invalid source reference');
    const url = ref
      ? source + '/' + encodeURIComponent(ref) + '/' + encode(path)
      : store + '/' + bucket + '/' + encode(this.root + path);
    const data = await (['trace', 'video'].includes(view)
      ? this.request(url, traceLimit)
      : this.request(url, bytes, {
          start: tail ? -bytes : offset,
          length: bytes,
        }));
    const content =
      data.length <= 100 && data.toString().trim() === removed
        ? notice
        : view === 'trace'
          ? this.openTrace(url)
          : view === 'video'
            ? this.video(url, data)
            : this.render(data, args);
    const record: Receipt = {
      case: this.id,
      path,
      ref,
      view,
      bytes: data.length,
      offset: tail ? -bytes : offset,
    };
    if (
      typeof content === 'object' &&
      'runtime' in content &&
      content.runtime?.failed_count
    ) {
      record.phase_failures = content.runtime.failed_events
        .map((e) =>
          [
            e.timestamp,
            e.provider,
            e.slot ? 'slot ' + e.slot : '',
            e.phase,
            e.durationMs ? e.durationMs + 'ms' : '',
          ]
            .filter(Boolean)
            .join(' '),
        )
        .filter((x) => /^[a-zA-Z0-9_.: -]{1,140}$/.test(x));
    }
    if (content === notice) record.removed = true;
    if (args.match || args.skip)
      record.selection = digest(
        JSON.stringify([args.match, args.skip, args.context ?? 0]),
      );
    const cite = receiptId(record);
    appendFileSync(
      join(this.output, 'reads.jsonl'),
      JSON.stringify({ id: cite, ...record }) + '\n',
    );
    return {
      cite,
      bytes: data.length,
      content,
      ...(ref
        ? {
            source_ref: ref,
            provenance: sourceRef?.provenance ?? 'branch fallback',
          }
        : {}),
    };
  }
  video(url: string, data: Buffer) {
    if (data.subarray(0, 4).toString('hex') !== '1a45dfa3')
      throw Error('Expected WebM');
    const folder = join(this.cache, 'media');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, digest(url) + '.webm');
    if (!existsSync(file)) linkSync(this.cached(url), file);
    return { local_video: file };
  }
  openTrace(url: string) {
    // Playwright scopes its state to the working directory and requires a
    // .zip suffix. Give each selection its own directory and reuse the bytes.
    const directory = join(this.cache, digest(url + '#playwright'));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'trace.zip');
    if (!existsSync(file)) linkSync(this.cached(url), file);
    const start = performance.now();
    const summary = childProcess.execFileSync(
      'playwright',
      ['trace', 'open', 'trace.zip'],
      {
        cwd: directory,
        encoding: 'utf8',
        timeout: 30000,
        maxBuffer: 64000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    this.stats.trace_open_ms += Math.round(performance.now() - start);
    return {
      directory,
      summary: summary.split('\n').map(clean).filter(Boolean),
    };
  }
  render(data: Buffer, args: Selection) {
    if (args.view === 'image') {
      const ext =
        data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
          ? '.png'
          : data.subarray(0, 3).toString('hex') === 'ffd8ff'
            ? '.jpg'
            : '';
      if (!ext) throw Error('Expected PNG or JPEG');
      const folder = join(this.cache, 'media');
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const name = join(
        folder,
        createHash('sha256').update(data).digest('hex') + ext,
      );
      if (!existsSync(name))
        writeFileSync(name, data, { mode: 0o600, flag: 'wx' });
      return { inspect_with_Read: name };
    }
    const body = data.toString();
    if (args.view === 'junit') {
      const { failed: failures, totals } = junitSummary(body);
      return {
        totals,
        count: failures.length,
        tests: failures.slice(args.skip, args.skip + 30),
      };
    }
    if (args.view === 'timing')
      return { timeline: timeline(body), runtime: progress(body) };
    const matches: number[] = [];
    const term = args.match.toLowerCase();
    const raw = body.replace(ansi, '').split(/\r?\n/);
    if (raw.at(-1) === '') raw.pop();
    for (const [index, line] of raw.entries())
      if (line.toLowerCase().includes(term)) matches.push(index);
    if (args.tail) matches.reverse();
    const radius = args.context ?? 0;
    const size = Math.floor(60 / (1 + 2 * radius));
    const page = matches.slice(args.skip, args.skip + size);
    const selected = new Set<number>();
    for (const i of page)
      for (
        let j = Math.max(0, i - radius);
        j <= Math.min(raw.length - 1, i + radius);
        j++
      )
        selected.add(j);
    const full = data.length === args.bytes;
    const partial = full || (!args.tail && args.offset > 0);
    return {
      scope: partial ? 'window only, absence is inconclusive' : 'complete file',
      ...(args.tail ? { tail_bytes: data.length } : { offset: args.offset }),
      ...(full && !args.tail ? { next_offset: args.offset + data.length } : {}),
      ...(full && args.tail
        ? { hint: 'Scan forward from offset 0 for earlier lines' }
        : {}),
      matching_lines: matches.length,
      ...(args.skip + size < matches.length
        ? { next_skip: args.skip + size }
        : {}),
      ...(radius ? { matched_line_numbers: page.map((i) => i + 1) } : {}),
      lines: [...selected]
        .sort((a, b) => (args.tail && !radius ? b - a : a - b))
        .map((i) => [i + 1, clean(raw[i])]),
    };
  }
}

// The local index covers scheduled observations and the nearest passing
// comparison. Fetch only small XML candidates for uncached historical builds.
export async function historyPage(
  browser: Browser,
  rows: import('./prow.ts').Run[],
  spec: string,
  match: string,
  skip: number,
) {
  const matches = (t: import('./quality.ts').Case) =>
    (t.spec === spec || t.spec.endsWith('/' + spec)) &&
    t.title.toLowerCase().includes(match.toLowerCase());
  const hints = new Set<string>();
  for (const { inventory } of rows)
    if (inventory)
      for (const t of inventory.tests)
        if (matches(t) && t.report !== undefined) {
          const path = inventory.reports[t.report];
          if (path?.endsWith('.xml') && !privatePath.test(path))
            hints.add(path);
        }
  const size = spec ? 4 : 30;
  const page = rows.slice(skip, skip + size);
  const entries = await Promise.all(
    page.map(async (row) => {
      const item = { key: row.key, status: row.status, start: row.start };
      if (!spec) return item;
      const tests = row.inventory?.tests.slice() ?? [];
      let coverage: string | undefined = row.inventory?.coverage;
      if (!coverage) {
        const root = 'logs/' + row.key + '/';
        try {
          for (const path of [...hints].slice(0, 4)) {
            try {
              const bytes = await browser.request(
                store + '/' + bucket + '/' + encode(root + relative(path)),
                2097152,
              );
              tests.push(...junit(bytes.toString(), path));
            } catch {
              /* Fall back to a fresh listing if the report moved. */
            }
          }
          if (tests.some(matches)) coverage = 'targeted';
          else {
            tests.length = 0;
            const files = await listing(
              root,
              '',
              true,
              '',
              1,
              0,
              (q) =>
                browser.request(
                  store + '/storage/v1/b/' + bucket + '/o?' + q,
                  2000000,
                ),
              '**/*.xml',
              true,
            );
            const xml = files.objects
              .filter((o) => !privatePath.test(o.path))
              .sort(
                (a, b) =>
                  Number(/junit-results/i.test(b.path)) -
                  Number(/junit-results/i.test(a.path)),
              );
            let partial =
              files.more_pages || !!files.next_skip || xml.length > 12;
            for (const f of xml.slice(0, 12)) {
              if (!f.bytes || f.bytes > 2097152) {
                partial = true;
                continue;
              }
              try {
                const bytes = await browser.request(
                  store + '/' + bucket + '/' + encode(root + relative(f.path)),
                  2097152,
                );
                tests.push(...junit(bytes.toString(), f.path));
              } catch {
                partial = true;
              }
            }
            coverage = partial
              ? 'partial'
              : tests.length
                ? 'available'
                : 'unavailable';
          }
        } catch {
          coverage = 'unavailable';
        }
      }
      const selected = [
        ...new Map(tests.filter(matches).map((t) => [t.id, t])).values(),
      ];
      return {
        ...item,
        coverage,
        matched: selected.length,
        tests: selected.slice(0, 20),
      };
    }),
  );
  return {
    days: 15,
    entries,
    ...(rows.length > skip + size ? { next_skip: skip + size } : {}),
  };
}
export async function main(argv = process.argv.slice(2)) {
  const {
    positionals: [action, id, path = '', ...extra],
    values: v,
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      glob: { type: 'string', default: '' },
      raw: { type: 'boolean', default: false },
      match: { type: 'string', default: '' },
      page: { type: 'string', default: '1' },
      skip: { type: 'string', default: '0' },
      context: { type: 'string', default: '0' },
      bytes: { type: 'string' },
      offset: { type: 'string' },
      tail: { type: 'boolean', default: false },
      view: { type: 'string', default: 'text' },
      revision: { type: 'string', default: '' },
    },
  });
  const target = import.meta.dirname;
  const { builds } = JSON.parse(
    readFileSync(join(target, 'evidence.json'), 'utf8'),
  );
  const page = Number(v.page),
    skip = Number(v.skip);
  if (
    !['history', 'ls', 'overview', 'find', 'source', 'read'].includes(action) ||
    (extra.length && action !== 'read') ||
    (v.glob && action !== 'find') ||
    (v.raw && !v.glob) ||
    !Object.hasOwn(builds, id) ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100 ||
    !Number.isSafeInteger(skip) ||
    skip < 0 ||
    (['trace', 'video'].includes(v.view) &&
      (v.bytes !== undefined || v.offset !== undefined)) ||
    (v.tail && v.offset !== undefined)
  )
    throw Error('Invalid selection');
  const cache = join(
    tmpdir(),
    'nightly-' + digest(target + JSON.stringify(builds)),
  );
  const browser = new Browser(
    id,
    builds[id],
    cache,
    process.env.FULLSEND_OUTPUT_DIR ?? join(target, '..', 'inspection'),
  );
  const failures = Object.keys(builds).filter((k) => k.startsWith('F')).length;
  browser.allowance =
    Math.min(96, 48 + 8 * Math.max(0, failures - 1)) * 1024 * 1024;
  const start = performance.now();
  try {
    if (action === 'history') {
      if (!id.startsWith('F') || (v.match && !path))
        throw Error('Invalid selection');
      const rows =
        JSON.parse(readFileSync(join(target, 'history.json'), 'utf8'))[id] ??
        [];
      return await historyPage(browser, rows, path, v.match, skip);
    }
    if (action === 'overview')
      return await overview(
        path ? relative(path.replace(/\/+$/, '')) + '/' : '',
        (dir) => browser.list(dir),
      );
    if (action === 'ls' || action === 'find')
      return await browser.list(
        path,
        action === 'find',
        v.match,
        page,
        skip,
        v.glob,
        v.raw,
      );
    const args = {
      ...v,
      path,
      action,
      skip,
      offset: Number(v.offset ?? 0),
      context: Number(v.context),
      bytes: Number(v.bytes ?? (v.view === 'text' && !v.match ? 64000 : limit)),
    };
    if (extra.length) return await browser.batch([path, ...extra], args);
    return await browser.open(args);
  } finally {
    appendFileSync(
      join(browser.output, 'metrics.jsonl'),
      JSON.stringify({
        ...browser.stats,
        elapsed_ms: Math.round(performance.now() - start),
      }) + '\n',
    );
  }
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    // Do not print exceptions containing untrusted file contents, paths or URLs.
    const reason =
      error instanceof Error &&
      /^(Select one complete file |Investigation transfer |Invalid selection$|Sensitive object )/.test(
        error.message,
      )
        ? error.message
        : 'Check the path, view, range and available evidence. Maximum 4 MiB per range or 24 MiB per complete trace or WebM.';
    console.error('Cannot complete this selection. ' + reason);
    process.exitCode = 1;
  }
}
