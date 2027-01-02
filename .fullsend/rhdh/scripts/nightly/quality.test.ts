import { test } from 'node:test';
import assert from 'node:assert/strict';
import { revision, junit, compare, previous } from './quality.ts';
import { plan, split } from './triage.ts';
import { prefix, type Run } from './prow.ts';

const release = 'release-2.1',
  sha = 'a'.repeat(40);
test('checkout is bound to the RHDH branch and conflicts block source', () => {
  const ref = {
    org: 'redhat-developer',
    repo: 'rhdh',
    base_sha: sha,
    base_ref: release,
  };
  const meta = { spec: { extra_refs: [ref] } };
  assert.equal(revision(release, [meta]).sha, sha);
  assert.equal(revision('main', [meta]).provenance, 'conflict');
  assert.equal(
    revision(release, [
      meta,
      { repos: { 'redhat-developer/rhdh': release + ':' + 'b'.repeat(40) } },
    ]).provenance,
    'conflict',
  );
  assert.equal(
    revision(release, [
      {
        repo: 'another',
        repos: { 'redhat-developer/rhdh': release },
        'repo-commit': sha,
      },
    ]).provenance,
    'branch fallback',
  );
});
function cases(contents: string) {
  return junit(
    '<testsuite hostname="chrome" name="foo.spec.ts">' +
      contents +
      '</testsuite>',
    'reports/junit.xml',
  );
}
test('JUnit distinguishes retries, interruptions and skips without inferring from prose', () => {
  assert.deepEqual(
    cases(
      '<testcase name="ok"/><testcase name="bad"><failure/></testcase><testcase name="skip"><skipped/></testcase><testcase name="retry"><property name="retry" value="1"/></testcase><testcase name="stop"><error type="interrupted"/></testcase>',
    ).map((t) => t.status),
    ['passed', 'failed', 'skipped', 'retried', 'interrupted'],
  );
  assert.deepEqual(junit('<testcase name="infrastructure"/>', 'junit.xml'), []);
  assert.throws(() => cases('<testcase>'));
});
function build(branch: string, n: number, failed = true): Run {
  return {
    key:
      prefix +
      branch +
      '-e2e-ocp-helm-nightly/' +
      (2135949171880890368n + BigInt(n)),
    start: n,
    status: failed ? 'FAILURE' : 'SUCCESS',
    inventory: {
      tests: cases(
        '<testcase name="test">' + (failed ? '<failure/>' : '') + '</testcase>',
      ),
      reports: [],
      signals: [],
      coverage: 'available',
    },
  };
}
test('history is strictly earlier and job-specific', () => {
  const first = build(release, 1, false),
    bad = build(release, 2),
    again = build(release, 3),
    good = build(release, 4, false);
  const past = previous(again, [first, bad, build('main', 2), good, again]);
  assert.deepEqual(past, [bad, first]);
  compare(again, past);
  compare(good, [again]);
  compare(bad, [first]);
  assert.equal(again.inventory?.tests[0].signal, 'Intermittent');
  assert.equal(good.inventory?.tests[0].signal, 'Recovered');
  assert.equal(bad.inventory?.tests[0].signal, 'New failure');
});
test('each release gets its own slots and green comparison', () => {
  const rows = [
    ...Array.from({ length: 7 }, (_, i) => build('main', i)),
    build(release, 1, false),
    build(release, 8),
  ];
  const all = plan(rows, {});
  assert.equal(rows[6].status, 'QUEUED');
  assert.equal(Object.keys(split(all, 'main')).length, 6);
  assert.deepEqual(Object.keys(split(all, release)), ['F7', 'G7']);
  assert.throws(() => split(all, 'release-1.0'));
});
test('Playwright failures survive missing XML without double counting or ignoring retries', async () => {
  const { playwrightFailures } = await import('./inspectors.ts');
  const { failedCases } = await import('./quality.ts');
  const line = '✘  10 [chrome] › foo.spec.ts:17:7 › test (5.1m)';
  const fail = playwrightFailures(line)[0];
  assert.equal(fail.title, 'test');
  const row = build('main', 1);
  row.inventory!.logFailures = [
    { ...fail, status: 'failed', source: 'Playwright log' },
  ];
  assert.equal(failedCases(row).length, 1);
  row.inventory!.tests = [];
  assert.equal(failedCases(row)[0].source, 'Playwright log');
  assert.equal(
    playwrightFailures(line + '\n' + line.replace('✘', '✓'))[0].status,
    'retried',
  );
});

test('masked fixture lookup stays on the release and log history counts individual results once per prior build', async () => {
  const { logHistory, failedCases } = await import('./quality.ts');
  const { sourceHints } = await import('./related.ts');
  const r = build(release, 5);
  const test = {
    project: 'runtime',
    spec: 'playwright/fixtures/db-XXXXXXXX.ts',
    title: 'retains data',
    status: 'failed',
    source: 'Playwright log',
    path: 'steps/build-log.txt',
  } as const;
  r.inventory!.tests = [];
  r.inventory!.logFailures = [{ ...test }, { ...test, path: 'build-log.txt' }];
  const calls: string[] = [];
  await logHistory(
    r,
    [build('main', 1), build(release, 2), build(release, 3), build(release, 6)],
    async (url) => {
      calls.push(url);
      return Buffer.from(
        (calls.length === 1 ? '✘' : '✓') +
          ' 1 [runtime] › ' +
          test.spec +
          ':1:2 › retains data (5s)',
      );
    },
  );
  assert.equal(calls.length, 2);
  assert.ok(
    calls.every(
      (u) => u.includes(release) && u.endsWith('/steps/build-log.txt'),
    ),
  );
  assert.equal(failedCases(r).length, 1);
  assert.match(failedCases(r)[0].signal!, /Intermittent.*1\/2/);
  const b = plan([r], {}).F1;
  await sourceHints(b, async (path) => {
    assert.ok(path.endsWith('?ref=' + release));
    return [
      { type: 'file', path: 'e2e-tests/playwright/fixtures/db-postgres.ts' },
    ];
  });
  assert.deepEqual(b.failed_tests!['F1-T1'].source_candidates, [
    'e2e-tests/playwright/fixtures/db-postgres.ts',
  ]);
});
test('small logs beyond the first four remain searchable', async () => {
  const { collectLogFailures, failedCases } = await import('./quality.ts');
  const r = build('main', 1);
  r.inventory!.tests = [];
  await collectLogFailures(r, async (url) =>
    url.includes('/storage/v1/')
      ? Buffer.from(
          JSON.stringify({
            items: Array.from({ length: 6 }, (_, i) => ({
              name: 'logs/' + r.key + '/step' + i + '/build-log.txt',
              size: '220',
            })),
          }),
        )
      : Buffer.from(
          url.endsWith('step5/build-log.txt')
            ? '✘ 1 [runtime] › foo.spec.ts:1:2 › failure (1s)'
            : 'passed',
        ),
  );
  assert.equal(failedCases(r)[0].title, 'failure');
  assert.equal(r.inventory!.logScan, 'scanned');
});

test('a failed attempt followed by a retry in both logs upgrades a single JUnit pass without double counting', async () => {
  const { collectLogFailures, failedCases } = await import('./quality.ts');
  const r = build('main', 1, false);
  const log =
    '✘ 1 [chrome] › playwright/e2e/foo.spec.ts:1:2 › test (1s)\n✓ 2 [chrome] › playwright/e2e/foo.spec.ts:1:2 › test (retry #1) (1s)';
  await collectLogFailures(r, async (url) =>
    url.includes('/storage/v1/')
      ? Buffer.from(
          JSON.stringify({
            items: ['', 'nested/'].map((step) => ({
              name: 'logs/' + r.key + '/' + step + 'build-log.txt',
              size: '230',
            })),
          }),
        )
      : Buffer.from(log),
  );
  assert.deepEqual(
    r.inventory!.tests.map((t) => t.status),
    ['retried'],
  );
  assert.equal(failedCases(r).length, 0);
});

test('a fixture line and the JUnit caller share one assessment only for an unambiguous title', async () => {
  const { failedCases } = await import('./quality.ts');
  const r = build(release, 1);
  r.inventory!.logFailures = [
    {
      spec: 'playwright/support/fixtures/external-XXXXXXXX-tests.ts',
      title: 'test',
      project: 'chrome',
      source: 'Playwright log',
      path: 'step.log',
      status: 'failed',
      signal: 'Recurring',
    },
  ];
  const cases = failedCases(r);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].source, 'JUnit');
  assert.equal(cases[0].step_log, 'step.log');
  assert.equal(cases[0].signal, 'Recurring');
  r.inventory!.tests.push({
    ...r.inventory!.tests[0],
    spec: 'other.spec.ts',
    id: 'other',
  });
  assert.equal(failedCases(r).length, 3);
});
