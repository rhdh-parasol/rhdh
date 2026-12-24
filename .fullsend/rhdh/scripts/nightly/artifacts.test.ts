import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { Archive, limit } from './archive.ts';
import { Browser, removed, type Selection } from './artifacts.ts';
import { failedTests, timeline, progress } from './inspectors.ts';
import { inspectTrace, validateFilters } from './trace.ts';
import { readIndex } from './validate.ts';

const build = { key: 'job/123', branch: 'main', status: 'FAILURE' };
const opts: Selection = {
  action: 'read',
  path: 'nested/build.log',
  match: '',
  revision: '',
  offset: 0,
  bytes: 1000,
  tail: false,
  view: 'text',
  member: '',
  call: '',
  failed: false,
  skip: 0,
};
const whole = (s: string | Buffer) => ({
  data: Buffer.from(s),
  partial: false,
});
function browser(
  t: TestContext,
  fetch: ConstructorParameters<typeof Browser>[4],
) {
  const root = mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => rmSync(root, { recursive: true }));
  return new Browser(
    'F1',
    build,
    join(root, 'cache'),
    join(root, 'output'),
    fetch,
  );
}

test('metadata-only listing across layouts, pages and cache hits', (t) => {
  const calls: string[] = [];
  const prefix = 'logs/' + build.key + '/';
  const b = browser(t, (url) => {
    calls.push(url);
    const second = url.includes('pageToken');
    return whole(
      JSON.stringify(
        second
          ? {
              items: [
                { name: prefix + 'unknown/step/sub/report.txt', size: '3' },
              ],
            }
          : {
              prefixes: [prefix + 'unknown/'],
              items: [
                { name: prefix + 'large.zip', size: '8000000000' },
                { name: 'other/ignore', size: '4' },
              ],
              nextPageToken: 'next',
            },
      ),
    );
  });
  assert.equal(b.list().objects[1].bytes, 8_000_000_000);
  assert.equal(b.list().objects[0].path, 'unknown/');
  assert.deepEqual(b.list('unknown', true, 'report', 2).objects, [
    { path: 'unknown/step/sub/report.txt', bytes: 3 },
  ]);
  assert.equal(calls.length, 3);
  assert(
    calls.every(
      (url) => url.includes('/storage/v1/') && url.includes('fields='),
    ),
  );
});
test('bounded selection, safe output and citation', (t) => {
  let count = 0;
  const b = browser(t, (_url, _max, span) => {
    count++;
    assert.equal(span?.start, -1000);
    return whole('public\npassword=secret\n');
  });
  const result = b.open({ ...opts, tail: true });
  b.open({ ...opts, tail: true });
  assert.equal(count, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  const reads = readIndex(join(b.output, 'reads.jsonl'), { F1: build });
  assert.equal(reads[result.cite].name, 'build.log');
  assert.doesNotMatch(JSON.stringify(reads), /public/);
});
test('HTTP 200 when storage ignores ranges is sliced and reused', (t) => {
  let count = 0;
  const b = browser(t, () => {
    count++;
    return whole('header-middle-final');
  });
  assert.equal(
    b.request('log', 5, { start: -5, length: 5 }).toString(),
    'final',
  );
  assert.equal(
    b.request('log', 6, { start: 7, length: 6 }).toString(),
    'middle',
  );
  assert.equal(b.request('log', 3, { start: 0, length: 3 }).toString(), 'hea');
  assert.equal(count, 1);
});
test('HTTP 206 content is already sliced', (t) => {
  let count = 0;
  const b = browser(t, () => {
    count++;
    return { data: Buffer.from('part'), partial: true };
  });
  for (const start of [512, 512, 516])
    assert.equal(b.request('log', 4, { start, length: 4 }).toString(), 'part');
  assert.equal(count, 2);
  assert.throws(() => b.request('log', 1, { start: 500, length: 1 }));
});
test('invalid paths and sizes make no requests', (t) => {
  let count = 0;
  const b = browser(t, () => {
    count++;
    return whole('');
  });
  for (const path of [
    '../other',
    'a/../b',
    '/absolute',
    'a//b',
    'x\nb',
    'kubeconfig',
    'secrets/data',
  ])
    assert.throws(() => b.open({ ...opts, path }));
  for (const bad of [
    { member: '../bad' },
    { bytes: limit + 1 },
    { action: 'source', revision: '../other' },
    { view: 'requests', member: 'test.trace' },
  ])
    assert.throws(() => b.open({ ...opts, ...bad }));
  assert.equal(count, 0);
});
test('source uses a full tested commit', (t) => {
  const revision = 'd'.repeat(40);
  const b = browser(t, (url) => {
    assert.equal(
      url,
      'https://raw.githubusercontent.com/redhat-developer/rhdh/' +
        revision +
        '/a/b.ts',
    );
    return whole('const value=42');
  });
  b.open({ ...opts, action: 'source', path: 'a/b.ts', revision });
});
test('image stays in private cache', (t) => {
  const b = browser(t, () => whole(Buffer.from('89504e470d0a1a0a', 'hex')));
  const { inspect_with_Read } = b.open({ ...opts, view: 'image' }).content as {
    inspect_with_Read: string;
  };
  assert.equal(dirname(inspect_with_Read), b.cache);
  assert.deepEqual(readdirSync(b.output), ['reads.jsonl']);
  assert(
    !readFileSync(join(b.output, 'reads.jsonl'), 'utf8').includes(
      inspect_with_Read,
    ),
  );
});
test('removed images and ZIPs remain notices', (t) => {
  const b = browser(t, (url) =>
    whole(
      url.includes('?fields=size')
        ? JSON.stringify({ size: removed.length })
        : removed,
    ),
  );
  for (const view of ['image', 'trace'])
    assert.match(
      String(b.open({ ...opts, view, path: view }).content),
      /removed/,
    );
  const reads = readIndex(join(b.output, 'reads.jsonl'), { F1: build });
  assert(Object.values(reads).every((r) => r.removed));
});
test('JUnit parses messages and CDATA, rejects document types and malformed XML', () => {
  const tests = failedTests(
    '<testsuite><testcase name="fail"><failure message="bad &amp; sad"/></testcase><testcase name="error"><error><![CDATA[oops]]></error></testcase></testsuite>',
  );
  assert.deepEqual(
    tests.map((r) => r.error),
    ['bad & sad', 'oops'],
  );
  for (const bad of ['<!DOCTYPE a><testcase/>', '<testcase>'])
    assert.throws(() => failedTests(bad));
});
test('timeline requires project start, independent of last log entry', () => {
  const log =
    "[2026-12-24T04:17:27Z] Running Playwright project 'showcase-runtime'\n[runtime] {}\nINFO[2026-12-24T06:09:18Z] Step phase test failed after 2h.";
  assert.equal(
    timeline(log).seconds_from_last_project_start_to_step_failure,
    6711,
  );
  assert.deepEqual(timeline(log.split('[runtime]')[1]), {});
});
test('runtime aggregates standalone JSONL and log markers with a partial tail', () => {
  const line = '{"phase":"deploy","event":"completed","durationMs":42000}\n';
  for (const log of [line, '[runtime] ' + line]) {
    const result = progress(log.repeat(8) + '{"phase":');
    assert.deepEqual(result.phase_totals.deploy, {
      count: 8,
      sum_ms: 336000,
      mean_ms: 42000,
    });
    assert.equal(result.last_events.length, 6);
  }
});

// Small synthetic ZIP with stored and deflated members. No external files.
function zip(files: Record<string, Buffer>, comment = '') {
  const bodies: Buffer[] = [],
    directory: Buffer[] = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const method = name.endsWith('.jpg') ? 0 : 8;
    const compressed = method === 8 ? deflateRawSync(body) : body;
    const header = Buffer.alloc(30);
    const filename = Buffer.from(name);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(body), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, filename);
    bodies.push(header, filename, compressed);
    offset += header.length + filename.length + compressed.length;
  }
  const block = Buffer.concat(directory);
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50);
  tail.writeUInt16LE(directory.length / 2, 8);
  tail.writeUInt16LE(directory.length / 2, 10);
  tail.writeUInt32LE(block.length, 12);
  tail.writeUInt32LE(offset, 16);
  tail.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...bodies, block, tail, Buffer.from(comment)]);
}
function events(items: unknown[]) {
  return Buffer.from(items.map((i) => JSON.stringify(i)).join('\n'));
}
const actions = events([
  { type: 'context-options', version: 8, origin: 'testRunner' },
  {
    type: 'before',
    callId: 'a',
    startTime: 10,
    title: 'beforeAll',
    stack: [{ file: '/ci/tests/ldap.spec.ts', line: 43 }],
  },
  {
    type: 'before',
    callId: 'b',
    startTime: 11,
    method: 'click',
    params: { selector: 'Retry', value: 'omit' },
  },
  { type: 'log', callId: 'b', message: 'waiting for button' },
  { type: 'after', callId: 'b', endTime: 15, error: { message: 'Timeout' } },
  { type: 'after', callId: 'a', endTime: 16 },
  { type: 'before', callId: 'c', startTime: 17, title: 'teardown' },
  { type: 'error', message: 'setup failed' },
]);
test('read only directory and selected member, reuse ranges for further trace queries', (t) => {
  const file = zip({
    'resources/untouched.jpg': Buffer.alloc(200000),
    'test.trace': actions,
    '0-trace.network': Buffer.alloc(0),
  });
  let count = 0;
  const b = browser(t, (_url, _max, span) => {
    count++;
    if (!span) return whole(JSON.stringify({ size: file.length }));
    assert(span.start > 200000);
    return {
      data: file.subarray(span.start, span.start + span.length),
      partial: true,
    };
  });
  const read = (args: Partial<Selection>) =>
    b.open({ ...opts, path: 'data/hash.zip', ...args });
  assert(read({ view: 'zip' }).bytes < 1000);
  assert.equal(
    (read({ view: 'trace' }).content as { streams: number }).streams,
    2,
  );
  const result = read({ view: 'actions', member: 'test.trace' });
  const requests = count;
  const detail = read({ view: 'actions', member: 'test.trace', call: 'b' });
  assert.notEqual(detail.cite, result.cite);
  assert.match(JSON.stringify(detail), /waiting for button/);
  assert.doesNotMatch(JSON.stringify(detail), /omit/);
  assert.equal(count, requests);
  const reads = readIndex(join(b.output, 'reads.jsonl'), { F1: build });
  assert.equal(reads[detail.cite].name, 'hash.zip / test.trace');
  assert.doesNotMatch(JSON.stringify(reads), /waiting/);
  assert.throws(() => read({ member: 'missing.trace' }));
});
test('stored members, comments, truncation, CRC and expansion limits', () => {
  const file = zip(
    { 'a.jpg': Buffer.from('a'), 'b.trace': actions },
    'comment',
  );
  const archive = new Archive(file.length, (start, n) =>
    file.subarray(start, start + n),
  );
  const [a, b] = archive.list();
  assert.equal(archive.open(a, 1).toString(), 'a');
  assert.throws(() => archive.open({ ...a, crc: 0 }, 1));
  assert.throws(() => archive.open({ ...a, flags: 1 }, 1));
  assert.throws(() => archive.open(b, 1));
  assert.throws(() => archive.open({ ...b, bytes: 2 }, 10));
  assert.throws(() => new Archive(35, () => Buffer.alloc(1)).list());
  assert.throws(() =>
    new Archive(10 * limit, () => Buffer.alloc(1)).read(0, limit + 1),
  );
});
function inspect(data: Buffer, view: string, args: Partial<Selection> = {}) {
  return inspectTrace(data, { ...opts, view, ...args });
}
test('nested actions preserve durations, errors and incomplete state', () => {
  const rows = inspect(actions, 'actions').rows;
  assert.deepEqual(
    rows.map((r) => r.state),
    ['completed', 'failed', 'incomplete'],
  );
  assert.deepEqual(rows[0].source, { file: 'ldap.spec.ts', line: 43 });
  assert.equal(rows[1].duration_ms, 4);
  assert.equal(inspect(actions, 'actions', { failed: true }).matches, 1);
  assert.equal(inspect(actions, 'errors').matches, 2);
});
test('requests omit bodies, headers, cookies and query parameters', () => {
  const request = {
    method: 'POST',
    url: 'https://omit.example/api/catalog?omit=1#omit',
    headers: ['omit'],
    postData: 'omit',
    cookies: ['omit'],
  };
  const data = events(
    [200, 503, 0].map((status) => ({
      type: 'resource-snapshot',
      snapshot: {
        request,
        response: { status, content: 'omit' },
        time: 9,
        _monotonicTime: 60,
      },
    })),
  );
  const result = inspect(data, 'requests', { failed: true });
  assert.doesNotMatch(JSON.stringify(result), /omit/);
  assert.deepEqual(
    result.rows.map((r) => r.status),
    [503, 0],
  );
  assert.equal(result.rows[0].path, '/api/catalog');
});
test('frames, console, attachments and stack positions', () => {
  const data = events([
    { type: 'console', messageType: 'log', text: 'info' },
    { type: 'console', messageType: 'error', text: 'Bearer omit' },
    {
      type: 'event',
      method: 'pageError',
      params: { error: { message: 'failed' } },
    },
    { type: 'screencast-frame', timestamp: 32, sha1: 'page@one.jpeg' },
    {
      type: 'after',
      callId: 'call@6',
      attachments: [
        {
          name: 'screenshot',
          sha1: 'pic.png',
          contentType: 'image/png',
          base64: 'omit',
        },
      ],
    },
  ]);
  const result = inspect(data, 'console', { failed: true });
  assert.equal(result.matches, 2);
  assert.doesNotMatch(JSON.stringify(result), /omit/);
  assert.equal(
    inspect(data, 'frames').rows[0].member,
    'resources/page@one.jpeg',
  );
  const attachment = inspect(data, 'attachments').rows[0];
  assert.equal(attachment.member, 'resources/pic.png');
  assert.doesNotMatch(JSON.stringify(attachment), /omit/);
  const stack = inspect(
    events([{ files: ['/tmp/test.ts'], stacks: [[6, [[0, 10, 4, 'foo']]]] }]),
    'stacks',
  );
  assert.deepEqual(stack.rows[0], {
    id: 'call@6',
    source: [{ file: 'test.ts', line: 10 }],
  });
});
test('DOM snapshot references stay in the same frame, excluding forms and scripts', () => {
  const snap = (callId: string, frameId: string, html: unknown) => ({
    type: 'frame-snapshot',
    snapshot: { callId, frameId, html },
  });
  const data = events([
    snap('a', 'main', [
      'BODY',
      {},
      ['H1', {}, 'Dashboard'],
      ['INPUT', { value: 'omit' }],
      ['SCRIPT', {}, 'omit'],
      ['TEXTAREA', {}, 'omit'],
    ]),
    snap('a', 'sub', ['H1', {}, 'Other frame']),
    snap('b', 'main', ['BODY', {}, [[1, 1]], 'Unavailable']),
    snap('c', 'main', [[1, 1]]),
    snap('d', 'main', [[99, 0]]),
  ]);
  assert.doesNotMatch(JSON.stringify(inspect(data, 'snapshots')), /dom_text/);
  const read = (call: string) => inspect(data, 'snapshots', { call }).rows[0];
  assert.deepEqual(read('c').dom_text, ['Dashboard', 'Unavailable']);
  assert.equal(read('c').partial, false);
  assert.equal(read('d').partial, true);
  assert.deepEqual(read('a').dom_text, ['Dashboard']);
});
test('invalid streams or incompatible filters fail', () => {
  assert.throws(() => inspect(Buffer.from('{'), 'errors'));
  assert.throws(() =>
    validateFilters({ ...opts, view: 'requests', member: 'test.trace' }),
  );
  assert.throws(() =>
    validateFilters({
      ...opts,
      view: 'errors',
      member: 'test.trace',
      call: 'x',
    }),
  );
});
test('filtering, reverse order and row pagination', () => {
  const data = events(
    Array.from({ length: 30 }, (_, n) => ({
      type: 'error',
      message: 'Timeout ' + n,
    })),
  );
  const first = inspect(data, 'errors');
  assert.equal(first.next_skip, 25);
  assert.equal(
    inspect(data, 'errors', { skip: first.next_skip! }).rows.length,
    5,
  );
  assert.equal(
    inspect(data, 'errors', { tail: true, match: 'timeout 2' }).rows[0].error,
    'Timeout 29',
  );
});
