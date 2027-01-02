import { createHash } from 'node:crypto';
import { overview } from './discovery.ts';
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

test('metadata-only listing across layouts, pages and cache hits', async (t) => {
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
  assert.equal((await b.list()).objects[1].bytes, 8_000_000_000);
  assert.equal((await b.list()).objects[0].path, 'unknown/');
  assert.deepEqual((await b.list('unknown', true, 'report', 2)).objects, [
    { path: 'unknown/step/sub/report.txt', bytes: 3 },
  ]);
  assert.equal(calls.length, 3);
  assert(
    calls.every(
      (url) => url.includes('/storage/v1/') && url.includes('fields='),
    ),
  );
});
test('bounded selection, safe output and citation', async (t) => {
  let count = 0;
  const b = browser(t, (_url, _max, span) => {
    count++;
    assert.equal(span?.start, -1000);
    return whole('public\npassword=secret\n');
  });
  const result = await b.open({ ...opts, tail: true });
  await b.open({ ...opts, tail: true });
  assert.equal(count, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  const reads = readIndex(join(b.output, 'reads.jsonl'), { F1: build });
  assert.equal(reads[result.cite].name, 'build.log');
  assert.doesNotMatch(JSON.stringify(reads), /public/);
});
test('HTTP 200 when storage ignores ranges is sliced and reused', async (t) => {
  let count = 0;
  const b = browser(t, () => {
    count++;
    return whole('header-middle-final');
  });
  assert.equal(
    (await b.request('log', 5, { start: -5, length: 5 })).toString(),
    'final',
  );
  assert.equal(
    (await b.request('log', 6, { start: 7, length: 6 })).toString(),
    'middle',
  );
  assert.equal(
    (await b.request('log', 3, { start: 0, length: 3 })).toString(),
    'hea',
  );
  assert.equal(count, 1);
});
test('HTTP 206 content is already sliced', async (t) => {
  let count = 0;
  const b = browser(t, () => {
    count++;
    return { data: Buffer.from('part'), partial: true };
  });
  for (const start of [512, 512, 516])
    assert.equal(
      (await b.request('log', 4, { start, length: 4 })).toString(),
      'part',
    );
  assert.equal(count, 2);
  await assert.rejects(
    async () => await b.request('log', 1, { start: 500, length: 1 }),
  );
});
test('invalid paths and sizes make no requests', async (t) => {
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
    await assert.rejects(async () => await b.open({ ...opts, path }));
  for (const bad of [
    { view: 'trace', action: 'source' },
    { view: 'trace', tail: true },
    { view: 'trace', offset: 1 },
    { view: 'trace', match: 'logs' },
    { bytes: limit + 1 },
    { action: 'source', revision: '../other' },
    { view: 'requests' },
  ])
    await assert.rejects(async () => await b.open({ ...opts, ...bad }));
  assert.equal(count, 0);
});
test('source uses a full tested commit', async (t) => {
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
  b.build.revision = { sha: revision, provenance: 'prow' };
  await b.open({ ...opts, action: 'source', path: 'a/b.ts', revision });
});
test('image stays in private cache', async (t) => {
  const b = browser(t, () => whole(Buffer.from('89504e470d0a1a0a', 'hex')));
  const { inspect_with_Read } = (await b.open({ ...opts, view: 'image' }))
    .content as {
    inspect_with_Read: string;
  };
  assert.equal(dirname(inspect_with_Read), join(b.cache, 'media'));
  const repeated = await b.open({ ...opts, view: 'image' });
  assert.deepEqual(repeated.content, { inspect_with_Read });
  assert.equal(b.stats.hits, 1);
  assert.equal(readdirSync(join(b.cache, 'media')).length, 1);
  assert.deepEqual(readdirSync(b.output), ['reads.jsonl']);
  assert(
    !readFileSync(join(b.output, 'reads.jsonl'), 'utf8').includes(
      inspect_with_Read,
    ),
  );
});
test('removed images and ZIPs remain notices', async (t) => {
  const b = browser(t, () => whole(removed));
  for (const view of ['image', 'trace'])
    assert.match(
      String((await b.open({ ...opts, view, path: view })).content),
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

test('only the chosen trace is downloaded, cached and opened with the native CLI', async (t) => {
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
  const result = await b.open(trace);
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
  assert.equal((await b.open(trace)).cite, result.cite);
  assert.equal(count, 1);
  assert.deepEqual(readdirSync(b.output), ['reads.jsonl']);
  const reads = readIndex(join(b.output, 'reads.jsonl'), { F1: build });
  assert.equal(reads[result.cite].view, 'trace');
  assert.doesNotMatch(
    JSON.stringify(reads),
    /selected archive|private|Actions|nightly-/,
  );
});
test('same-named traces in different directories have isolated Playwright sessions', async (t) => {
  const b = browser(t, (url) => whole(url));
  t.mock.method(childProcess, 'execFileSync', () => 'Actions: 1');
  const open = async (path: string) =>
    ((await b.open({ ...trace, path })).content as { directory: string })
      .directory;
  const first = await open('one/trace.zip');
  const second = await open('two/trace.zip');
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
test('failed Playwright open cannot issue an evidence citation', async (t) => {
  const b = browser(t, () => whole('unreadable'));
  t.mock.method(childProcess, 'execFileSync', () => {
    throw Error('invalid archive');
  });
  await assert.rejects(async () => await b.open(trace), /invalid archive/);
  assert.deepEqual(readdirSync(b.output), []);
});
test('partial or oversized ZIPs never reach Playwright or the evidence log', async (t) => {
  const command = t.mock.method(childProcess, 'execFileSync', () => '');
  for (const response of [
    { data: Buffer.from('partial'), partial: true },
    { data: Buffer.alloc(traceLimit + 1), partial: false },
  ]) {
    const b = browser(t, () => response);
    await assert.rejects(async () => await b.open(trace), /Invalid range/);
    assert.deepEqual(readdirSync(b.output), []);
  }
  assert.equal(command.mock.callCount(), 0);
});

test('glob follows empty pages, prefers named copies and keeps unknown checksums', async (t) => {
  const root = 'logs/' + build.key + '/';
  const checksum = createHash('md5')
    .update(removed + '\n')
    .digest('base64');
  const b = browser(t, (url) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('matchGlob'), '**/*.zip');
    assert.equal(params.get('prefix'), root);
    const page = params.get('pageToken');
    const item = (path: string, md5Hash?: string, size = '76') => ({
      name: root + path,
      md5Hash,
      size,
    });
    return whole(
      JSON.stringify(
        !page
          ? { nextPageToken: 'empty' }
          : page === 'empty'
            ? {
                items: [
                  item('data/hash.zip', 'same'),
                  item('removed.zip', checksum),
                ],
                nextPageToken: 'last',
              }
            : {
                items: [
                  item('test-results/login/trace.zip', 'same'),
                  item('new.zip'),
                  item('another.zip'),
                  item('different-size.zip', 'same', '90'),
                ],
              },
      ),
    );
  });
  const search = (raw = false) => b.list('', true, '', 1, 0, '**/*.zip', raw);
  const result = await search();
  assert.equal(result.pages_scanned, 3);
  assert.equal(result.matches, 6);
  assert.equal(result.removed_count, 1);
  assert.equal(result.duplicates, 1);
  assert.equal(result.objects.length, 4);
  assert.deepEqual(result.objects[0], {
    path: 'test-results/login/trace.zip',
    bytes: 76,
    copies: 2,
    alternatives: ['data/hash.zip'],
  });
  assert.equal((await search(true)).objects.length, 6);
  assert.equal(b.stats.requests, 3);
  assert.equal(b.stats.hits, 3);
  assert.deepEqual(readdirSync(b.output), []);
});
test('glob exposes continuation after eight pages and supports narrow prefixes', async (t) => {
  const b = browser(t, (url) => {
    const params = new URL(url).searchParams;
    assert.ok(params.get('prefix')?.endsWith('/nested/'));
    const i = Number(params.get('pageToken') ?? 1);
    return whole(
      JSON.stringify(
        i === 9
          ? {
              items: [{ name: params.get('prefix') + 'result.xml', size: '2' }],
            }
          : { nextPageToken: String(i + 1) },
      ),
    );
  });
  const search = (page: number) => b.list('nested', true, '', page, 0, '*.xml');
  const first = await search(1);
  assert.equal(first.next_page, 9);
  assert.equal(first.more_pages, true);
  assert.equal((await search(9)).objects[0].path, 'nested/result.xml');
  assert.equal(b.stats.requests, 9);
});
test('overview discovers arbitrary step names, caps fanout and flags incomplete branches', async (t) => {
  const root = 'logs/' + build.key + '/';
  const b = browser(t, (url) => {
    const prefix = new URL(url).searchParams.get('prefix');
    if (prefix === root + 'step0/') throw Error('not available');
    return whole(
      JSON.stringify(
        prefix === root
          ? {
              prefixes: Array.from(
                { length: 15 },
                (_, n) => root + 'step' + n + '/',
              ),
            }
          : { items: [{ name: prefix + 'example', size: '1' }] },
      ),
    );
  });
  const result = await overview('', (d) => b.list(d));
  assert.equal(result.tree.length, 10);
  assert.equal(result.truncated, true);
  assert.equal(result.tree[1].unavailable, true);
  assert.deepEqual(result.tree[2].children, ['example']);
  assert.equal(b.stats.failures, 1);
});
test('batch overlaps requests, returns partial success in order and releases reservations', async (t) => {
  let peak = 0,
    running = 0;
  const b = browser(t, async (url) => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, 10));
    running--;
    if (url.endsWith('missing')) throw Error('failed');
    return whole('ok');
  });
  const rows = await b.batch(
    ['first', 'missing', 'second', 'credentials'],
    opts,
  );
  assert.equal(peak, 3);
  assert.deepEqual(
    rows.map((row) => 'cite' in row),
    [true, false, true, false],
  );
  assert.equal(b.reserved, 0);
  assert.equal(b.stats.bytes, 4);
  assert.equal(b.stats.failures, 1);
  await assert.rejects(b.batch(['1', '2', '3', '4', '5'], opts));
  await assert.rejects(b.batch(['same', 'same'], opts));
});
test('batch media requests stay within the shared transfer budget', async (t) => {
  const b = browser(t, async () => whole(Buffer.from('1a45dfa3', 'hex')));
  const args = { ...opts, view: 'video' };
  const paths = ['a.webm', 'b.webm', 'c.webm'];
  const rows = await b.batch(paths, args);
  assert.ok(rows.every((row) => 'cite' in row));
  assert.equal(b.stats.requests, 3);
  assert.equal(b.reserved, 0);
  await b.open({ ...args, path: paths[2] });
  assert.equal(b.stats.requests, 3);
});
test('an earlier runtime phase failure survives later successful cleanup', () => {
  const marker = {
    phase: 'test',
    provider: 'rds',
    slot: 1,
    event: 'failed',
    durationMs: 307310,
  };
  const result = progress(
    [
      marker,
      ...Array(12).fill({
        phase: 'cleanup',
        event: 'completed',
        durationMs: 100,
      }),
    ]
      .map((x) => '[runtime] ' + JSON.stringify(x))
      .join('\n'),
  );
  assert.equal(result.failed_count, 1);
  assert.equal(result.failed_events[0].slot, '1');
  assert.equal(result.slot_timings[0].durationMs, '307310');
  assert.ok(result.last_events.every((e) => e.event === 'completed'));
});

test('text searches distinguish partial windows, context and paging', async (t) => {
  const b = browser(t, () =>
    whole('first\nmatch\nlast\n' + 'match\n'.repeat(85)),
  );
  const args = { ...opts, match: 'MATCH', context: 1 };
  const part = await b.open({ ...args, bytes: 5 });
  assert.match(JSON.stringify(part.content), /inconclusive/);
  assert.equal((part.content as { next_offset: number }).next_offset, 5);
  const all = (await b.open(args)).content as {
    next_skip: number;
    matching_lines: number;
    lines: unknown[];
    scope: string;
  };
  assert.equal(all.next_skip, 20);
  assert.equal(all.matching_lines, 86);
  assert.deepEqual(all.lines.slice(0, 3), [
    [1, 'first'],
    [2, 'match'],
    [3, 'last'],
  ]);
  assert.equal(all.scope, 'complete file');
  const more = await b.open({ ...args, skip: all.next_skip });
  assert.equal(
    (more.content as { matched_line_numbers: number[] })
      .matched_line_numbers[0],
    23,
  );
  await assert.rejects(b.open({ ...args, context: 11 }));
});
