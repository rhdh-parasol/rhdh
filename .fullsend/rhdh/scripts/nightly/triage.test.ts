import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  activeJobs,
  collect,
  discover,
  parseJobs,
  parseUrl,
  prefix,
  prow,
  type Run,
} from './prow.ts';
import { plan, checkpoint, replay, report } from './triage.ts';
import { readIndex, validate, type Finding, type Reads } from './validate.ts';
import { receiptId, traceLimit } from './artifacts.ts';
import { lookup, summary } from './related.ts';

const job = prefix + 'main-e2e-ocp-helm-nightly',
  build = '2135949171880890368',
  key = job + '/' + build;
const row: Run = { key, status: 'FAILURE', start: 100 };
const finding: Finding = {
  tests: [],
  headline: 'Runtime timeout',
  first_step: 'Compare phase timings',
  resolution: 'blocked',
  probe: 'No other measurements available',
  title: 'Runtime validation timed out',
  impact: 'Incomplete testing',
  owner: 'QE automation',
  priority: 'high',
  stage: 'test',
  gap: 'Cause is unknown',
  review: 'Check alternate causes',
  action: 'INVESTIGATE',
  category: 'timeout',
  confidence: 'medium',
  observations: ['F1'],
  citations: ['F1-111111111111'],
  cause: 'The showcase-runtime run exceeded the step deadline',
  evidence: 'Step termination appeared after the project started',
  next_check: 'Compare cycle counts with the previous green run',
};
const reads: Reads = {
  'F1-111111111111': {
    case: 'F1',
    source_ref: '',
    name: 'selected.log',
    bytes: 400,
    view: 'text',
  },
};
const builds = plan([row], {});
const definitions = (name = job, branch = 'main') => ({
  name,
  cron: '0 3 * * *',
  extra_refs: [{ org: 'redhat-developer', repo: 'rhdh', base_ref: branch }],
});
const testBatch = {
  history: {},
  rows: [row],
  builds,
  job_count: 1,
  offline: false,
  related_prs: false,
};

test('new releases and removed jobs follow one directory snapshot', async () => {
  const release = prefix + 'release-9.12-e2e-new-suite-nightly';
  const periodics = [definitions(), definitions(release, 'release-9.12')];
  const sha = 'a'.repeat(40);
  const read = async (path: string) => {
    if (path.startsWith('contents/'))
      return [
        { type: 'file', name: 'new-periodics.yaml', sha },
        { type: 'file', name: 'other-presubmits.yaml', sha: 'bad' },
      ];
    assert.equal(path, 'git/blobs/' + sha);
    return {
      content: Buffer.from(JSON.stringify({ periodics })).toString('base64'),
      sha,
      encoding: 'base64',
    };
  };
  assert.deepEqual(await activeJobs('all', read), [job, release]);
  assert.deepEqual(await activeJobs('release-9.12', read), [release]);
  periodics.shift();
  assert.deepEqual(await activeJobs('all', read), [release]);
  await assert.rejects(activeJobs('main', read));
});
test('YAML inventory parses scheduled jobs', () => {
  assert.deepEqual(
    parseJobs(
      'periodics:\n- name: ' +
        job +
        '\n  interval: 1h\n  extra_refs:\n  - {org: redhat-developer, repo: rhdh, base_ref: main}',
    ),
    [job],
  );
});
test('ignore foreign, disabled, unscheduled and mismatched jobs', () => {
  const periodics = [
    definitions(),
    definitions(job, 'release-2.3'),
    definitions(job.replace('-e2e-', '-cleanup-')),
    { ...definitions(), cron: '' },
    { ...definitions(), disabled: true },
    {
      ...definitions(),
      extra_refs: [{ ...definitions().extra_refs[0], repo: 'other' }],
    },
  ];
  assert.deepEqual(parseJobs(JSON.stringify({ periodics })), [job]);
});
test('empty, partial and invalid snapshots fail closed', async () => {
  for (const files of [
    [],
    Array(1000).fill({}),
    [{ type: 'file', name: 'jobs-periodics.yml', sha: 'x' }],
  ]) {
    await assert.rejects(activeJobs('all', async () => files));
  }
});
test('manual URL must be a live RHDH job', async () => {
  assert.deepEqual(parseUrl(prow + key), {
    job,
    id: build,
    key,
    branch: 'main',
  });
  await assert.rejects(collect([], prow + key, {}, 0));
  for (const url of [
    'https://example.org/' + key,
    prow + key + '/bad',
    prow + key + '?x',
    prow + key.replace('rhdh-', 'rhdh-plugin-export-overlays-'),
  ])
    assert.throws(() => parseUrl(url));
});
test('fresh job with no builds', async () => {
  assert.deepEqual(await collect([job], '', {}, 90, async () => ({})), [
    { key: job, status: 'NO_BUILDS' },
  ]);
});
test('pagination preserves adjacent 19-digit IDs and reads only metadata', async () => {
  const root = 'logs/' + job + '/';
  const ids = Array.from({ length: 5 }, (_, i) =>
    String(BigInt(build) - BigInt(i)),
  );
  const paths = ids.map((i) => root + i + '/');
  const calls: string[] = [];
  const replies = [
    { prefixes: paths.slice(0, 3), nextPageToken: 'next' },
    { prefixes: paths.slice(3) },
    { timestamp: 120 },
    {},
    { timestamp: 110 },
    { passed: false },
    { timestamp: 100 },
    { result: 'SUCCESS' },
    { timestamp: 50 },
  ];
  const rows = await Array.fromAsync(
    discover(job, undefined, 90, new Set([job + '/' + ids[1]]), async (url) => {
      calls.push(url);
      return replies.shift();
    }),
  );
  assert.deepEqual(
    rows.map((r) => r.status),
    ['PENDING', 'FAILURE', 'SUCCESS'],
  );
  assert.equal(rows[1].key, job + '/' + ids[2]);
  assert.match(calls[1], /pageToken=next/);
  assert(
    calls.slice(2).every((url) => /\/(started|finished)\.json$/.test(url)),
  );
});
test('listing errors remain visible', async () => {
  const rows = await collect([job], '', {}, 90, async () => {
    throw Error();
  });
  assert.equal(rows[0].status, 'DISCOVERY_ERROR');
});
test('retry pending discovery but skip completed jobs', async () => {
  const responses = [
    { prefixes: ['logs/' + key + '/'] },
    { timestamp: 110 },
    { result: 'SUCCESS' },
  ];
  const read = async () => responses.shift();
  assert.deepEqual(await collect([job], '', { [key]: row }, 0, read), []);
  responses.unshift({ prefixes: ['logs/' + key + '/'] });
  assert.equal(
    (
      await collect([job], '', { [key]: { ...row, status: 'RETRY' } }, 0, read)
    )[0].status,
    'SUCCESS',
  );
});
test('plan has no artifact choices and uses latest earlier green build', () => {
  const earlier = {
    ...row,
    key: job + '/' + (BigInt(build) - 1n),
    status: 'SUCCESS',
    start: 80,
  };
  const later = {
    ...earlier,
    key: job + '/' + (BigInt(build) + 1n),
    start: 120,
  };
  const plans = plan([row, earlier, later], {});
  assert.equal(plans.G1.key, earlier.key);
  assert.equal(plans.F1.last_green, 'G1');
  assert.deepEqual(Object.keys(plans.F1).sort(), [
    'branch',
    'end',
    'failed_tests',
    'key',
    'last_green',
    'start',
    'status',
  ]);
});
test('retry counts rotate the six-build queue', () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({
    ...row,
    key: job + '/' + (BigInt(build) + BigInt(i)),
    start: i,
  }));
  const planned = plan(
    rows,
    Object.fromEntries(
      rows.slice(0, 6).map((r) => [r.key, { ...r, attempts: 1 }]),
    ),
  );
  assert.equal(planned.F1.key, rows[6].key);
  assert.equal(rows[5].status, 'QUEUED');
});
test('supports multiple causes and requires a read from each cited failure', () => {
  const both = { ...builds, F2: builds.F1 };
  const id = 'F2-222222222222';
  const index = { ...reads, [id]: { ...Object.values(reads)[0], case: 'F2' } };
  const combined = {
    ...finding,
    observations: ['F1', 'F2'],
    citations: Object.keys(index),
  };
  validate({ findings: [combined, finding] }, both, index);
  assert.throws(() =>
    validate(
      { findings: [{ ...combined, citations: finding.citations }] },
      both,
      index,
    ),
  );
});
test('schema, missing coverage, unknown reads and sensitive text are rejected', () => {
  for (const change of [
    { observations: ['F9'] },
    { citations: [] },
    { citations: ['F1-333333333333'] },
    { category: 'skip' },
    { cause: 'password=unsafe' },
    { extra: true },
  ]) {
    assert.throws(() =>
      validate({ findings: [{ ...finding, ...change }] }, builds, reads),
    );
  }
});
test('empty reads, removed traces and source alone cannot support a diagnosis', () => {
  const id = finding.citations[0];
  for (const change of [
    { bytes: 0 },
    { view: 'trace', removed: true },
    { view: 'video' },
    { removed: true },
    { source_ref: 'main' },
  ]) {
    assert.throws(
      () =>
        validate({ findings: [finding] }, builds, {
          [id]: { ...reads[id], ...change },
        }),
      /artifact evidence/,
    );
  }
});
test('a complete trace can support a finding, partial and oversized receipts fail', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'trace-'));
  t.after(() => rmSync(root, { recursive: true }));
  const log = join(root, 'reads.jsonl');
  const receipt = {
    case: 'F1',
    path: 'report/data/test.zip',
    ref: '',
    view: 'trace',
    bytes: traceLimit,
    offset: 0,
  };
  const verify = (record: typeof receipt) => {
    const id = receiptId(record);
    writeFileSync(log, JSON.stringify({ id, ...record }));
    const index = readIndex(log, builds);
    return validate(
      { findings: [{ ...finding, citations: [id] }] },
      builds,
      index,
    );
  };
  assert.equal(verify(receipt).length, 1);
  for (const change of [
    { bytes: traceLimit + 1 },
    { bytes: 0 },
    { offset: 1 },
    { ref: 'main' },
    { view: 'zip' },
  ])
    assert.throws(() => verify({ ...receipt, ...change }), /read metadata/);
});
test('invalid read ID is rejected', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'medic-'));
  t.after(() => rmSync(root, { recursive: true }));
  const log = join(root, 'reads.jsonl');
  writeFileSync(
    log,
    JSON.stringify({ id: finding.citations[0], case: 'F1', path: 'other' }),
  );
  assert.throws(() => readIndex(log, builds));
});
test('unvalidated or unread failures remain retryable', () => {
  assert.equal(checkpoint(testBatch, [])[key].attempts, 1);
  assert.equal(
    checkpoint(testBatch, [{ ...finding, category: 'unknown', citations: [] }])[
      key
    ].status,
    'RETRY',
  );
  assert.equal(checkpoint(testBatch, [finding])[key].status, 'FAILURE');
  assert.match(report(testBatch, [finding], reads, null), /selected\.log/);
});
test('Markdown escapes preserve apostrophes and protect special characters', () => {
  const result = report(
    testBatch,
    [{ ...finding, next_check: "Compare the nightly's <step> with #123" }],
    reads,
    null,
  );
  assert(result.includes('nightly&#x27;s &lt;step&gt; with \\#123'));
});

test('same-branch exact references only, without PR text', async () => {
  const pull = {
    base: { ref: 'main' },
    title: 'untrusted',
    body: 'showcase-runtime',
    number: 1,
  };
  const result = await lookup(
    builds,
    [finding],
    [
      pull,
      { ...pull, number: 2, base: { ref: 'release-9.1' } },
      { ...pull, number: 3, body: 'showcase-runtime-next' },
      { ...pull, number: 4, body: prow + key },
    ],
  );
  assert.deepEqual(
    result.matches.map((m) => m.pr),
    [1, 4],
  );
  assert.doesNotMatch(JSON.stringify(result), /untrusted/);
});
test('incomplete lookup is visible', async () => {
  const result = await lookup(
    builds,
    [finding],
    [{ number: 0, body: null, title: '', base: { ref: 'main' } }],
  );
  assert.match(summary(result).join(' '), /incomplete/);
});
test('offline CSV replay deduplicates rows and handles quoted commas', () => {
  const entry = '\n"one, two",' + prow + key + ',2026-12-24T00:00:00Z,FAILURE';
  assert.equal(
    replay('title,prow_url,start_utc,prow' + entry + entry).length,
    1,
  );
});
test('run native CLI, sandbox helper, executable validator and newest iteration end to end', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'nightly-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const cli = join(import.meta.dirname, 'triage.ts');
  writeFileSync(
    join(cwd, 'runs.csv'),
    'prow_url,start_utc,prow\n' +
      prow +
      key +
      ',2026-12-24T00:00:00Z,FAILURE\n',
  );
  const env = {
    ...process.env,
    GITHUB_OUTPUT: join(cwd, 'outputs'),
    TARGET_REPO_DIR: join(cwd, 'nightly/target'),
  };
  const opts = { cwd, env, stdio: 'pipe' as const };
  execFileSync(
    process.execPath,
    [cli, 'collect', '--replay', 'runs.csv'],
    opts,
  );
  assert(!existsSync(join(cwd, 'nightly/state.json')));
  const file = join(cwd, 'nightly/batch.json');
  const batch = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(batch.rows.length, 1);
  writeFileSync(file, JSON.stringify(testBatch));
  const target = env.TARGET_REPO_DIR;
  writeFileSync(join(target, 'evidence.json'), JSON.stringify({ builds }));
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      "import {failedTests} from './nightly/target/inspectors.ts'; failedTests('<testsuite/>')",
    ],
    opts,
  );
  const iteration = join(cwd, 'output/iteration-10');
  const output = join(iteration, 'output');
  mkdirSync(output, { recursive: true });
  const old = join(cwd, 'output/iteration-9/output');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'agent-result.json'), '{}');
  const receipt = {
    case: 'F1',
    path: 'build.log',
    ref: '',
    view: 'text',
    bytes: 123,
    offset: 0,
  };
  const id = receiptId(receipt);
  writeFileSync(
    join(output, 'reads.jsonl'),
    JSON.stringify({ id, ...receipt }),
  );
  const validateFile = () =>
    execFileSync(join(import.meta.dirname, 'validate.ts'), [], {
      ...opts,
      cwd: iteration,
    });
  writeFileSync(join(output, 'agent-result.json'), '{}');
  assert.throws(validateFile);
  writeFileSync(
    join(output, 'agent-result.json'),
    JSON.stringify({ findings: [{ ...finding, citations: [id] }] }),
  );
  validateFile();
  const stats = {
    requests: 2,
    hits: 1,
    bytes: 1234,
    metadata_ms: 100,
    download_ms: 120,
    trace_open_ms: 0,
    elapsed_ms: 225,
    failures: 0,
  };
  writeFileSync(
    join(output, 'metrics.jsonl'),
    JSON.stringify({ ...stats, untrusted: 'hide' }) +
      '\n' +
      JSON.stringify(stats) +
      '\n',
  );
  execFileSync(process.execPath, [cli, 'finish'], opts);
  const metrics = JSON.parse(
    readFileSync(join(cwd, 'nightly/report.json'), 'utf8'),
  ).metrics;
  assert.equal(metrics.calls, 2);
  assert.equal(metrics.bytes, 2468);
  assert.equal(metrics.untrusted, undefined);
  assert.match(
    readFileSync(join(cwd, 'nightly/summary.md'), 'utf8'),
    /build\.log/,
  );
  assert.equal(
    JSON.parse(readFileSync(join(cwd, 'nightly/state.json'), 'utf8'))[key]
      .status,
    'FAILURE',
  );
});
test('review supersedes original and daily retains action for current build', async (t) => {
  const { assemble, metrics, prepare } = await import('./triage.ts');
  const { daily } = await import('./report.ts');
  const folder = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const batch: import('./triage.ts').Batch = {
    rows: [row],
    history: {},
    builds: plan([row], {}),
    jobs: [job],
    now: 101,
    job_count: 1,
    offline: false,
    related_prs: false,
  };
  prepare(folder, batch.builds, [finding]);
  assert.ok(
    !(
      'citations' in
      JSON.parse(readFileSync(join(folder, 'target/evidence.json'), 'utf8'))
        .review_draft[0]
    ),
  );
  for (const pass of ['investigate', 'review']) {
    const path = join(folder, pass + '-main');
    mkdirSync(path);
    writeFileSync(
      join(path, 'result.json'),
      JSON.stringify({
        findings: [{ ...finding, title: pass }],
        reads,
        metrics: metrics(folder),
      }),
    );
    assert.equal(assemble(folder, batch).findings[0].title, pass);
    assert.equal(
      batch.review?.main,
      pass === 'review' ? 'Reviewed' : 'Review unavailable',
    );
  }
  assert.ok(daily(batch, checkpoint(batch, [finding])).includes(finding.title));
});
test('diagnoses cannot group observations across branches', () => {
  const other = { ...row, key: key.replace('main', 'release-2.1') };
  assert.throws(
    () =>
      validate(
        { findings: [{ ...finding, observations: ['F1', 'F2'] }] },
        plan([row, other], {}),
        reads,
      ),
    /Mixed branches/,
  );
});
test('repeated blocked diagnosis triggers deeper investigation and stays retryable', async () => {
  const { challenge } = await import('./triage.ts');
  const blocked = { ...finding };
  challenge([blocked], reads, reads, builds);
  assert.equal(blocked.resolution, 'continue');
  assert.equal(checkpoint(testBatch, [blocked])[key].status, 'RETRY');
  const expanded = { ...finding };
  challenge(
    [expanded],
    {
      [finding.citations[0]]: {
        ...reads[finding.citations[0]],
        path: 'new/log',
      },
    },
    reads,
    builds,
  );
  assert.equal(expanded.resolution, 'blocked');
  assert.throws(() =>
    validate(
      {
        findings: [{ ...finding, resolution: 'confirmed', confidence: 'low' }],
      },
      builds,
      reads,
    ),
  );
});
test('comparison lookup scopes prior successes to exact job and earlier time', async () => {
  const { backfill } = await import('./quality.ts');
  const selected = plan([row], {});
  const good = {
    ...row,
    key: job + '/2133412557669535744',
    status: 'SUCCESS',
    start: 90,
  };
  await backfill(
    selected,
    async function* (name, single, since, done, read, before) {
      assert.equal(name, job);
      assert.equal(before, build);
      yield { ...good, start: 101 };
      yield { ...good, key: good.key.replace('main', 'release-1.10') };
      yield good;
    },
    async () => {},
  );
  assert.equal(selected.F1.last_green, 'G1');
  assert.equal(selected.G1.key, good.key);
});
test('JUnit summary distinguishes passing cases from missing results', async () => {
  const { junitSummary } = await import('./inspectors.ts');
  assert.deepEqual(
    junitSummary(
      '<testsuite><testcase/><testcase><skipped/></testcase><testcase><failure/></testcase></testsuite>',
    ).totals,
    { total: 3, passed: 1, skipped: 1, failed: 1 },
  );
});
test('follow-up stage isolates open findings and carries earlier reads', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'followup-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const selected = plan(
    [row, { ...row, key: job + '/2133412557669535744' }],
    {},
  );
  writeFileSync(
    join(folder, 'batch.json'),
    JSON.stringify({ ...testBatch, builds: selected }),
  );
  for (const pass of ['review', 'draft']) {
    mkdirSync(join(folder, pass));
    writeFileSync(
      join(folder, pass, 'result.json'),
      JSON.stringify({
        reads,
        findings: [
          { ...finding, resolution: 'continue' },
          { ...finding, observations: ['F2'] },
        ],
      }),
    );
  }
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'triage.ts'), 'stage', '--folder', folder],
    {
      env: {
        ...process.env,
        PASS: 'followup',
        BRANCH: 'main',
        GITHUB_OUTPUT: join(folder, 'outputs'),
      },
      stdio: 'pipe',
    },
  );
  const target = JSON.parse(
    readFileSync(join(folder, 'target/evidence.json'), 'utf8'),
  );
  assert.deepEqual(Object.keys(target.builds), ['F1']);
  assert.equal(target.prior_reads.length, 1);
  assert.equal(target.followup, true);
  assert.equal(target.review_draft.length, 1);
});
test('summary groups matching actions and ends with safe, deduplicated agent notes', () => {
  const batch = {
    ...testBatch,
    builds: plan([row, { ...row, key: key.replace('helm', 'operator') }], {}),
  };
  const note = 'History lookup failed. Check metadata access.';
  const output = report(
    batch,
    [finding, { ...finding, observations: ['F2'] }],
    reads,
    null,
    undefined,
    [note, note],
  );
  assert.equal(output.split(note).length, 2);
  assert.ok(output.trim().endsWith(note));
  assert.equal(output.split('Compare phase timings').length, 2);
  assert.ok(
    output.indexOf('Branch health') < output.indexOf('Investigation details'),
  );
  assert.throws(() =>
    validate(
      { findings: [finding], agent_notes: ['https://example.com'] },
      builds,
      reads,
    ),
  );
});
test('15-day history includes boundary and excludes older runs', async () => {
  const { previous } = await import('./quality.ts');
  const current = { ...row, start: 16 * 86400 };
  assert.deepEqual(
    previous(current, [
      { ...row, start: 86400 },
      { ...row, start: 86399 },
    ]).map((r) => r.start),
    [86400],
  );
});
test('spec lookup reuses indexed cases and narrows cold reads to learned XML paths', async (t) => {
  const { historyPage, Browser } = await import('./artifacts.ts');
  const { junit } = await import('./quality.ts');
  const folder = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const xml =
    '<testsuite name="a.spec.ts"><testcase name="catalog"/><testcase name="other"/></testsuite>';
  const reports = ['results/junit.xml'];
  const cached: Run = {
    ...row,
    inventory: {
      coverage: 'available',
      tests: junit(xml, reports[0]).map((c) => ({ ...c, report: 0 })),
      signals: [],
      reports,
    },
  };
  const urls: string[] = [];
  const browser = new Browser(
    'F1',
    builds.F1,
    join(folder, 'cache'),
    folder,
    async (url) => {
      urls.push(url);
      return { data: Buffer.from(xml), partial: false };
    },
  );
  const rows = [cached, { ...row, key: job + '/2133412557669535744' }];
  await historyPage(browser, rows, '', '', 0);
  assert.equal(urls.length, 0);
  const res = await historyPage(browser, rows, 'a.spec.ts', 'catalog', 0);
  assert.deepEqual(
    res.entries.map((r) => ('matched' in r ? r.matched : 0)),
    [1, 1],
  );
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith('/results/junit.xml'));
});
test('10, 5 and 2 failed tests require 17 unique same-build assessments and all appear in the report', async (t) => {
  const { finish } = await import('./triage.ts');
  const { junit } = await import('./quality.ts');
  const rows: Run[] = [10, 5, 2].map((n, i) => ({
    ...row,
    key: key.replace('helm', 'helm-' + i),
    inventory: {
      coverage: 'available',
      signals: [],
      reports: ['result.xml'],
      tests: junit(
        '<testsuite name="sample.spec.ts">' +
          Array.from(
            { length: n },
            (_, k) =>
              '<testcase name="Case ' + i + '-' + k + '"><failure/></testcase>',
          ).join('') +
          '</testsuite>',
        'result.xml',
      ).map((t) => ({ ...t, report: 0 })),
    },
  }));
  const builds = plan(rows, {});
  const reads: Reads = {};
  const findings = Object.entries(builds).map(([id, b], i) => {
    const citation = id + '-111111111111';
    reads[citation] = {
      case: id,
      view: 'junit',
      bytes: 200,
      name: 'result.xml',
      path: 'result.xml',
      source_ref: '',
    };
    return {
      ...finding,
      source_gap: 'Fixture path was unavailable in the tested checkout',
      category: ['test_fix', 'product_bug', 'unknown'][i],
      observations: [id],
      citations: [citation],
      tests: Object.keys(b.failed_tests!).map((ref) => ({
        ref,
        citation,
        why: 'Explanation for ' + ref,
      })),
    };
  });
  validate({ findings }, builds, reads);
  for (const tests of [
    [],
    [...findings[0].tests, findings[0].tests[0]],
    findings[0].tests.slice(1),
    findings[1].tests,
  ])
    assert.throws(() =>
      validate(
        { findings: [{ ...findings[0], tests }, ...findings.slice(1)] },
        builds,
        reads,
      ),
    );
  assert.throws(() =>
    validate({ findings }, builds, {
      ...reads,
      'F1-111111111111': { ...reads['F1-111111111111'], path: 'unrelated.xml' },
    }),
  );
  const folder = mkdtempSync(join(tmpdir(), 'tests-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(
    join(folder, 'batch.json'),
    JSON.stringify({
      ...testBatch,
      builds,
      rows,
      jobs: rows.map((r) => r.key.split('/')[0]),
      now: 101,
    }),
  );
  mkdirSync(join(folder, 'investigate-main'));
  writeFileSync(
    join(folder, 'investigate-main/result.json'),
    JSON.stringify({ findings, reads, metrics: {} }),
  );
  await finish(folder, undefined, true);
  for (const name of ['summary.md', 'daily.md']) {
    const md = readFileSync(join(folder, name), 'utf8');
    assert.match(md, /17 failed tests/);
    assert.match(md, /Suspected · Product defect/);
    assert.match(md, /Show 5 more test assessments/);
    for (const f of findings)
      for (const item of f.tests) assert.ok(md.includes(item.why));
  }
});

test('test findings must account for source and passing comparison, with safe correction messages', async () => {
  const { feedback } = await import('./validate.ts');
  const id = finding.citations[0],
    source = 'F1-111111111112',
    green = 'G1-111111111113';
  const test = {
    ref: 'F1-T1',
    why: 'The expected page never appeared',
    citation: id,
  };
  const b = {
    F1: {
      ...builds.F1,
      last_green: 'G1',
      failed_tests: {
        'F1-T1': {
          project: 'test',
          spec: 'a.spec.ts',
          title: 'renders',
          status: 'failed' as const,
          source: 'JUnit' as const,
        },
      },
    },
    G1: { ...builds.F1, status: 'SUCCESS' },
  };
  const evidence = {
    ...reads,
    [source]: { ...reads[id], source_ref: 'main' },
    [green]: { ...reads[id], case: 'G1' },
  };
  const check = (extra: string[]) =>
    validate(
      { findings: [{ ...finding, tests: [test], citations: [id, ...extra] }] },
      b,
      evidence,
    );
  assert.throws(() => check([]), /source_gap/);
  assert.throws(() => check([source]), /comparison_gap/);
  assert.equal(check([source, green]).length, 1);
  assert.doesNotMatch(
    feedback(new SyntaxError('unexpected private data')),
    /private data/,
  );
  assert.throws(
    () =>
      validate({ findings: [{ ...finding, confidence: 'invalid' }] }, b, reads),
    /findings\/0\/confidence/,
  );
});
