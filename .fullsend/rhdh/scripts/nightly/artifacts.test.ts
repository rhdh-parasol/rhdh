import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import childProcess from 'node:child_process';
import {
  Browser,
  limit,
  traceLimit,
  removed,
  type Selection,
} from './artifacts.ts';
import { failedTests, timeline, progress } from './inspectors.ts';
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
    { view: 'trace', action: 'source' },
    { view: 'trace', tail: true },
    { view: 'trace', offset: 1 },
    { view: 'trace', match: 'logs' },
    { bytes: limit + 1 },
    { action: 'source', revision: '../other' },
    { view: 'requests' },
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
  const b = browser(t, () => whole(removed));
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

const trace = { ...opts, view: 'trace', path: 'report/data/9fee72.zip' };

test('only the chosen trace is downloaded, cached and opened with the native CLI', (t) => {
  let count = 0;
  const b = browser(t, (url, cap, span) => {
    count++;
    assert.ok(url.endsWith('/' + trace.path));
    assert.equal(span, undefined);
    assert.equal(cap, traceLimit);
    return whole('selected archive');
  });
  const command = t.mock.method(
    childProcess,
    'execFileSync',
    () => 'Actions: 53\nErrors: 1\nBearer private\n',
  );
  const result = b.open(trace);
  const { directory, summary } = result.content as {
    directory: string;
    summary: string[];
  };
  assert.equal(dirname(directory), b.cache);
  assert.equal(
    readFileSync(join(directory, 'trace.zip'), 'utf8'),
    'selected archive',
  );
  const [bin, args, options] = command.mock.calls[0].arguments;
  assert.equal(bin, 'playwright');
  assert.deepEqual(args, ['trace', 'open', 'trace.zip']);
  assert.equal(options?.cwd, directory);
  assert.deepEqual(summary, ['Actions: 53', 'Errors: 1', '[redacted]']);
  assert.equal(b.open(trace).cite, result.cite);
  assert.equal(count, 1);
  assert.deepEqual(readdirSync(b.output), ['reads.jsonl']);
  const reads = readIndex(join(b.output, 'reads.jsonl'), { F1: build });
  assert.equal(reads[result.cite].view, 'trace');
  assert.doesNotMatch(
    JSON.stringify(reads),
    /selected archive|private|Actions|nightly-/,
  );
});
test('same-named traces in different directories have isolated Playwright sessions', (t) => {
  const b = browser(t, (url) => whole(url));
  t.mock.method(childProcess, 'execFileSync', () => 'Actions: 1');
  const open = (path: string) =>
    (b.open({ ...trace, path }).content as { directory: string }).directory;
  const first = open('one/trace.zip');
  const second = open('two/trace.zip');
  assert.notEqual(first, second);
  assert.match(
    readFileSync(join(first, 'trace.zip'), 'utf8'),
    /one\/trace.zip$/,
  );
  assert.match(
    readFileSync(join(second, 'trace.zip'), 'utf8'),
    /two\/trace.zip$/,
  );
});
test('failed Playwright open cannot issue an evidence citation', (t) => {
  const b = browser(t, () => whole('unreadable'));
  t.mock.method(childProcess, 'execFileSync', () => {
    throw Error('invalid archive');
  });
  assert.throws(() => b.open(trace), /invalid archive/);
  assert.deepEqual(readdirSync(b.output), []);
});
test('partial or oversized ZIPs never reach Playwright or the evidence log', (t) => {
  const command = t.mock.method(childProcess, 'execFileSync', () => '');
  for (const response of [
    { data: Buffer.from('partial'), partial: true },
    { data: Buffer.alloc(traceLimit + 1), partial: false },
  ]) {
    const b = browser(t, () => response);
    assert.throws(() => b.open(trace), /Invalid range/);
    assert.deepEqual(readdirSync(b.output), []);
  }
  assert.equal(command.mock.callCount(), 0);
});
