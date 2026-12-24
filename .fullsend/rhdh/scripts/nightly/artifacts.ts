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
import { parseArgs } from 'node:util';
import { ansi, clean, failedTests, progress, timeline } from './inspectors.ts';

const store = 'https://storage.googleapis.com',
  bucket = 'test-platform-results-public';
const source = 'https://raw.githubusercontent.com/redhat-developer/rhdh';
const budget = 48 * 1024 * 1024;
export const limit = 4 * 1024 * 1024;
export const traceLimit = 24 * 1024 * 1024;
const privatePath =
  /(?:^|\/)(?:secrets?|kubeconfig|audit-logs?|credentials|private[-_]key)(?:[./_-]|$)|[.](?:pem|key|p12)$/i;
export const removed =
  'This file contained potentially sensitive information and has been removed.';
const notice = 'Public file removed by Prow. No contents available.';
export const views = ['text', 'image', 'junit', 'timing', 'trace'];
export type Selection = {
  view: string;
  match: string;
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
export function download(url: string, cap: number, span?: Span) {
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
  const result = childProcess.execFileSync('curl', [...args, url], {
    maxBuffer: cap + 3,
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
  build: { key: string; branch: string };
  root: string;
  cache: string;
  output: string;
  fetch: typeof download;
  constructor(
    id: string,
    build: { key: string; branch: string },
    cache: string,
    output: string,
    fetch = download,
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
  request(url: string, cap: number, span?: Span) {
    // GCS can ignore Range when decompressing an object. Only HTTP 206
    // has already been sliced. Retain a bounded 200 for subsequent ranges.
    const whole = this.cached(url);
    if (existsSync(whole)) return portion(readFileSync(whole), span);
    const part = join(this.cache, digest(url + '#' + JSON.stringify(span)));
    if (existsSync(part)) return readFileSync(part);
    const files = readdirSync(this.cache, { withFileTypes: true }).filter(
      (entry) => entry.isFile(),
    );
    const available =
      budget -
      files.reduce((n, f) => n + statSync(join(this.cache, f.name)).size, 0);
    if (files.length >= 140 || available <= 0 || (span && available < cap))
      throw Error('Investigation transfer budget exhausted');
    const max = Math.min(available, span ? limit : cap);
    const { data, partial } = this.fetch(url, max, span);
    if (data.length > max || (partial && (!span || data.length > cap)))
      throw Error('Invalid range response');
    const temp = join(this.cache, randomUUID());
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    renameSync(temp, partial ? part : whole);
    return partial ? data : portion(data, span);
  }
  list(folder = '', recursive = false, match = '', page = 1, skip = 0) {
    const prefix =
      this.root + (folder ? relative(folder.replace(/\/+$/, '')) + '/' : '');
    const params = new URLSearchParams({
      prefix,
      fields: 'prefixes,items(name,size),nextPageToken',
      maxResults: '1000',
    });
    if (!recursive) params.set('delimiter', '/');
    let result: {
      prefixes?: string[];
      items?: { name: string; size: string }[];
      nextPageToken?: string;
    } = {};
    for (let i = 1; i <= page; i++) {
      result = JSON.parse(
        this.request(
          store + '/storage/v1/b/' + bucket + '/o?' + params,
          2_000_000,
        ).toString(),
      );
      if (i < page) {
        if (!result.nextPageToken) throw Error('No further metadata page');
        params.set('pageToken', result.nextPageToken);
      }
    }
    const entries = [
      ...(result.prefixes ?? []).map((name) => ({ name, size: null })),
      ...(result.items ?? []),
    ].filter((e) => e.name.startsWith(prefix));
    const matches = entries
      .map((e) => ({
        path: e.name.slice(this.root.length),
        bytes: e.size === null ? null : Number(e.size),
      }))
      .filter((e) => e.path.toLowerCase().includes(match.toLowerCase()));
    return {
      page,
      more_pages: !!result.nextPageToken,
      entries_on_page: entries.length,
      matches: matches.length,
      next_skip: matches.length > skip + 80 ? skip + 80 : null,
      objects: matches.slice(skip, skip + 80),
    };
  }
  open(args: Selection) {
    const { view, action, bytes, offset, tail } = args;
    const path = relative(args.path);
    if (privatePath.test(path)) throw Error('Sensitive object excluded');
    if (
      !views.includes(view) ||
      ![bytes, offset, args.skip].every(Number.isSafeInteger) ||
      bytes <= 0 ||
      bytes > limit ||
      offset < 0 ||
      args.skip < 0
    )
      throw Error('Invalid view or range');
    if (
      view === 'trace' &&
      (action !== 'read' || offset || tail || args.match || args.skip)
    )
      throw Error('Select one complete trace from the build');
    const ref = action === 'source' ? args.revision || this.build.branch : '';
    if (args.revision && !/^[a-f0-9]{40}$/.test(args.revision))
      throw Error('Use a full commit SHA');
    const url = ref
      ? source + '/' + encodeURIComponent(ref) + '/' + encode(path)
      : store + '/' + bucket + '/' + encode(this.root + path);
    const data =
      view === 'trace'
        ? this.request(url, traceLimit)
        : this.request(url, bytes, {
            start: tail ? -bytes : offset,
            length: bytes,
          });
    const content =
      data.length <= 100 && data.toString().trim() === removed
        ? notice
        : view === 'trace'
          ? this.openTrace(url)
          : this.render(data, args);
    const record: Receipt = {
      case: this.id,
      path,
      ref,
      view,
      bytes: data.length,
      offset: tail ? -bytes : offset,
    };
    if (content === notice) record.removed = true;
    if (args.match || args.skip)
      record.selection = digest(JSON.stringify([args.match, args.skip]));
    const cite = receiptId(record);
    appendFileSync(
      join(this.output, 'reads.jsonl'),
      JSON.stringify({ id: cite, ...record }) + '\n',
    );
    return { cite, bytes: data.length, content };
  }
  openTrace(url: string) {
    // Playwright scopes its state to the working directory and requires a
    // .zip suffix. Give each selection its own directory and reuse the bytes.
    const directory = join(this.cache, digest(url + '#playwright'));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'trace.zip');
    if (!existsSync(file)) linkSync(this.cached(url), file);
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
      const name = join(this.cache, randomUUID() + ext);
      writeFileSync(name, data, { mode: 0o600, flag: 'wx' });
      return { inspect_with_Read: name };
    }
    const body = data.toString();
    if (args.view === 'junit') {
      const failures = failedTests(body);
      return {
        count: failures.length,
        tests: failures.slice(args.skip, args.skip + 30),
      };
    }
    if (args.view === 'timing')
      return { timeline: timeline(body), runtime: progress(body) };
    const lines: [number, string][] = [];
    const term = args.match.toLowerCase();
    const raw = body.replace(ansi, '').split(/\r?\n/);
    if (raw.at(-1) === '') raw.pop();
    for (const [index, line] of raw.entries())
      if (line.toLowerCase().includes(term))
        lines.push([index + 1, clean(line)]);
    if (args.tail) lines.reverse();
    return {
      matching_lines: lines.length,
      lines: lines.slice(args.skip, args.skip + 60),
    };
  }
}

export function main(argv = process.argv.slice(2)) {
  const {
    positionals: [action, id, path = '', ...extra],
    values: v,
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      match: { type: 'string', default: '' },
      page: { type: 'string', default: '1' },
      skip: { type: 'string', default: '0' },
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
    !['ls', 'find', 'source', 'read'].includes(action) ||
    extra.length ||
    !Object.hasOwn(builds, id) ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100 ||
    !Number.isSafeInteger(skip) ||
    skip < 0 ||
    (v.view === 'trace' && (v.bytes !== undefined || v.offset !== undefined)) ||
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
  return action === 'ls' || action === 'find'
    ? browser.list(path, action === 'find', v.match, page, skip)
    : browser.open({
        ...v,
        path,
        action,
        skip,
        offset: Number(v.offset ?? 0),
        bytes: Number(v.bytes ?? (v.view === 'text' ? 64000 : limit)),
      });
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(main()));
  } catch (error) {
    // Do not print exceptions containing untrusted file contents, paths or URLs.
    const reason =
      error instanceof Error &&
      /^(Select one complete trace |Investigation transfer |Invalid selection$|Sensitive object )/.test(
        error.message,
      )
        ? error.message
        : 'Check the path, view, range and available evidence. Maximum 4 MiB per range or 24 MiB per complete Playwright trace.';
    console.error('Cannot complete this selection. ' + reason);
    process.exitCode = 1;
  }
}
