import { prefix, prow, type Run, type History } from './prow.ts';
import type { Finding, Reads } from './validate.ts';
import type { Lookup } from './related.ts';
import type { Batch, metrics } from './triage.ts';
import { previous, failedCases } from './quality.ts';

function safe(text: string) {
  return text
    .replace(/([\\\x60*_{}\[\]()|#])/g, '\\$1')
    .replaceAll('@', ' at ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
}
const job = (key: string) => key.split('/')[0];
const branch = (key: string) => job(key).slice(prefix.length).split('-e2e-')[0];
const label = (key: string) =>
  job(key)
    .split('-e2e-')
    .slice(1)
    .join('-e2e-')
    .replace(/-nightly$/, '')
    .replaceAll('-', ' ')
    .toUpperCase();
function link(key: string) {
  return key.includes('/')
    ? '[' + label(key) + ' · ' + key.split('/')[1] + '](' + prow + key + ')'
    : label(key);
}
function status(rows: Run[], ...states: string[]) {
  return rows.filter((r) => states.includes(r.status)).length;
}
function total(rows: Run[]) {
  const passed = status(rows, 'SUCCESS'),
    failed = status(rows, 'FAILURE', 'ERROR', 'QUEUED');
  return {
    passed,
    failed,
    rate:
      passed + failed
        ? Math.round((100 * passed) / (passed + failed)) + '%'
        : '—',
  };
}
const diagnoses: Record<string, string> = {
  product_bug: 'Product defect',
  test_fix: 'Test automation',
  environment: 'Environment',
  deployment: 'Deployment',
  upstream_test_utils: 'Shared test utilities',
  infra_flake: 'Intermittent infrastructure',
  timeout: 'Timeout',
  unknown: 'Cause unknown',
};
function testReport(rows: Run[]) {
  const groups = rows
    .map((row) => ({ row, cases: failedCases(row) }))
    .filter((g) => g.cases.length);
  const assessments = rows.flatMap((r) => r.test_assessments ?? []);
  const failed = groups
    .flatMap((g) => g.cases)
    .filter((t) => t.status === 'failed');
  const interrupted = groups.flatMap((g) => g.cases).length - failed.length;
  const confirmed = assessments.filter(
    (a) => a.category === 'product_bug' && a.resolution === 'confirmed',
  ).length;
  const unclassified =
    assessments.filter(
      (a) => a.category === 'unknown' || a.resolution !== 'confirmed',
    ).length +
    failed.length +
    interrupted -
    assessments.length;
  const lines = ['## Which tests need attention?', ''];
  if (!groups.length)
    return [
      ...lines,
      'No individual failed tests identified in the available results. Jobs may have stopped before testing or before publishing results.',
      '',
    ];
  lines.push(
    '**' +
      failed.length +
      (failed.length === 1 ? ' failed test · ' : ' failed tests · ') +
      interrupted +
      ' interrupted · ' +
      groups.length +
      (groups.length === 1 ? ' affected build**' : ' affected builds**'),
    '',
    confirmed +
      ' with confirmed product defects · ' +
      unclassified +
      ' with unresolved causes · ' +
      failed.filter((t) => t.source === 'Playwright log').length +
      ' found only in Playwright logs.',
    '',
  );
  for (const { row, cases } of groups) {
    const evidence = row.test_assessments ?? [];
    const heading =
      branch(row.key) +
      ' · ' +
      label(row.key) +
      ' · ' +
      cases.filter((t) => t.status === 'failed').length +
      ' failed, ' +
      cases.filter((t) => t.status === 'interrupted').length +
      ' interrupted';
    lines.push('### ' + heading, '', link(row.key), '');
    const table = [
      '| Test | Assessment | What happened and why | Next step |',
      '|---|---|---|---|',
    ];
    for (const test of cases) {
      const a = evidence.find(
        (x) =>
          x.test.id === test.id &&
          x.test.project === test.project &&
          x.test.spec === test.spec &&
          x.test.title === test.title,
      );
      const verdict = a
        ? (a.resolution === 'confirmed'
            ? 'Confirmed · '
            : a.category === 'unknown'
              ? ''
              : 'Suspected · ') +
          (diagnoses[a.category] ?? 'Unknown') +
          ' (' +
          a.confidence +
          ' confidence)'
        : 'Awaiting analysis';
      const location =
        test.path && /^[a-zA-Z0-9._/-]+$/.test(test.path)
          ? '[' +
            test.source +
            '](https://storage.googleapis.com/test-platform-results-public/logs/' +
            row.key +
            '/' +
            test.path +
            ')'
          : test.source;
      table.push(
        '| **' +
          safe(test.title) +
          '** · ' +
          safe(test.project) +
          ' · ' +
          safe(test.spec) +
          ' · ' +
          test.status +
          ' · ' +
          location +
          (test.signal ? ' · ' + safe(test.signal) : '') +
          ' | ' +
          verdict +
          ' | ' +
          (a ? safe(a.why) : 'No validated test diagnosis yet.') +
          ' | ' +
          (a
            ? safe(a.owner) +
              ' · ' +
              a.action.replaceAll('_', ' ').toLowerCase() +
              ' · ' +
              safe(a.next)
            : 'Investigate') +
          ' |',
      );
    }
    lines.push(...table.slice(0, 7), '');
    if (cases.length > 5)
      lines.push(
        ...details('Show ' + (cases.length - 5) + ' more test assessments', [
          ...table.slice(0, 2),
          ...table.slice(7),
        ]),
      );
  }
  return lines;
}
function overview(batch: Batch, rows: Run[], findings: Finding[]) {
  const tests = rows.flatMap((r) => r.inventory?.tests ?? []);
  const count = (s: string) => tests.filter((t) => t.status === s).length;
  const readable = rows.filter((r) => r.inventory?.tests.length).length;
  const completed = total(rows);
  const missing = completed.failed + completed.passed - readable;
  const partial = rows.filter(
    (r) => r.inventory?.coverage === 'partial' && r.inventory.tests.length,
  ).length;
  const lines: string[] = [];
  lines.push(...testReport(rows));
  if (findings.length) {
    const stages = new Map<string, Set<string>>();
    for (const f of findings) {
      const stage = ['setup', 'provisioning', 'deployment'].includes(f.stage)
        ? 'setup or deployment'
        : f.stage === 'test' && f.category === 'timeout'
          ? 'test timeout'
          : f.stage;
      const ids = stages.get(stage) ?? new Set();
      for (const id of f.observations) ids.add(id);
      stages.set(stage, ids);
    }
    lines.push(
      '**Job and test findings (may overlap)** — ' +
        [...stages].map(([k, v]) => k + ' (' + v.size + ')').join(' · ') +
        '.',
      '',
    );
  }
  for (const row of rows)
    if (row.runtime_failures?.length && !row.inventory?.logFailures?.length)
      lines.push(
        '**Runtime phase failure** — ' +
          branch(row.key) +
          ' · ' +
          link(row.key) +
          ' · ' +
          row.runtime_failures.slice(0, 3).map(safe).join(', ') +
          '. This marker alone does not establish a failed assertion or the cause of the job failure.',
        '',
      );
  if (readable) {
    lines.push(
      '**JUnit files only** — ' +
        count('passed') +
        ' passed · ' +
        count('failed') +
        ' failed · ' +
        count('retried') +
        ' passed after retry · ' +
        count('skipped') +
        ' skipped · ' +
        count('interrupted') +
        ' interrupted.',
      '',
    );
    if (missing || partial || completed.failed)
      lines.push(
        '> ' +
          readable +
          ' of ' +
          (completed.failed + completed.passed) +
          ' completed builds reported test cases. ' +
          (partial ? partial + ' scans were partial. ' : '') +
          'Reported results may exclude tests that never finished.',
        '',
      );
  } else if (completed.failed + completed.passed)
    lines.push(
      '**Test results unavailable** — No readable test cases in this selection.',
      '',
    );
  return lines;
}
function header(
  batch: Batch,
  rows: Run[],
  scope: string,
  findings: Finding[] = [],
) {
  const jobs = batch.jobs?.length
    ? batch.jobs
    : [...new Set(rows.map((r) => job(r.key)))];
  const { passed, failed } = total(rows);
  const covered = new Set(
    rows.filter((r) => r.key.includes('/')).map((r) => job(r.key)),
  );
  const errors = status(
    rows,
    'MISSING_START',
    'METADATA_ERROR',
    'DISCOVERY_ERROR',
  );
  const lines = [
    '# RHDH nightly quality · ' + scope,
    '',
    new Date((batch.now ?? Date.now() / 1000) * 1000)
      .toISOString()
      .slice(0, 16)
      .replace('T', ' ') + ' UTC',
    '',
    '**' +
      (failed
        ? 'Attention required'
        : errors
          ? 'Incomplete discovery'
          : passed
            ? 'No failed builds in this selection'
            : 'No completed results') +
      '** — ' +
      passed +
      ' passed, ' +
      failed +
      ' failed, ' +
      status(rows, 'PENDING') +
      ' running, ' +
      status(rows, 'ABORTED') +
      ' aborted.',
    '',
    ...overview(batch, rows, findings),
    batch.job_count +
      ' configured jobs · ' +
      covered.size +
      ' represented by builds · ' +
      errors +
      ' discovery gaps. Pass rates use completed passes and failures only.',
    '',
    '## Branch health',
    '',
    '| Branch | Configured jobs | Passed | Failed | Pass rate | Impact |',
    '|---|---:|---:|---:|---:|---|',
  ];
  for (const b of [...new Set(jobs.map(branch))].sort()) {
    const r = total(rows.filter((x) => branch(x.key) === b));
    lines.push(
      '| ' +
        b +
        ' | ' +
        jobs.filter((j) => branch(j) === b).length +
        ' | ' +
        r.passed +
        ' | ' +
        r.failed +
        ' | ' +
        r.rate +
        ' | ' +
        (r.failed
          ? [
              ...new Set(
                findings
                  .filter((f) => batch.builds[f.observations[0]].branch === b)
                  .map((f) => safe(f.headline ?? f.title)),
              ),
            ].join(' · ') || 'Review required'
          : r.passed
            ? 'No failures observed'
            : 'No completed builds') +
        ' |',
    );
  }
  return lines;
}
function attention(rows: Run[]) {
  const tests = rows.flatMap((row) =>
    (row.inventory?.tests ?? []).map((test) => ({ row, test })),
  );
  const interesting = tests.filter(
    ({ test: t }) =>
      !['failed', 'interrupted'].includes(t.status) &&
      (t.signal || t.status === 'retried'),
  );
  const count = (s: string) =>
    tests.filter(({ test }) => test.status === s).length;
  const lines = [
    '### Test quality',
    '',
    tests.length +
      ' reported test executions · ' +
      count('failed') +
      ' failed · ' +
      count('retried') +
      ' passed after explicit retry · ' +
      count('interrupted') +
      ' interrupted · ' +
      count('skipped') +
      ' skipped.',
    '',
    rows.filter((x) => x.inventory?.coverage === 'available').length +
      ' builds have readable spec reports without detected scan gaps. Missing reports or retry markers leave coverage uncertain.',
  ];
  for (const row of rows)
    for (const issue of row.inventory?.signals ?? [])
      lines.push('- ' + link(row.key) + ' — ' + issue);
  if (interesting.length) {
    lines.push('', '| Test | Project | Status | Build |', '|---|---|---|---|');
    for (const { row, test: t } of interesting.slice(0, 30)) {
      lines.push(
        '| ' +
          safe(t.spec) +
          ' · ' +
          safe(t.title) +
          ' | ' +
          safe(t.project) +
          ' | ' +
          t.status +
          ' · ' +
          (t.signal ?? 'Review') +
          ' | ' +
          link(row.key) +
          ' |',
      );
    }
    if (interesting.length > 30)
      lines.push('', 'Additional test signals are in the JSON inventory.');
  }
  return lines;
}
function details(title: string, body: string[]) {
  return [
    '',
    '<details><summary>' + title + '</summary>',
    '',
    ...body,
    '',
    '</details>',
    '',
  ];
}
function trends(row: Run, history: History) {
  if (!['SUCCESS', 'FAILURE', 'ERROR', 'QUEUED'].includes(row.status))
    return 'Awaiting a completed result';
  const earlier = previous(row, Object.values(history));
  if (!earlier.length) return 'No prior baseline';
  const green = earlier.find((r) => r.status === 'SUCCESS');
  const prior = earlier[0];
  const state =
    row.status === 'SUCCESS'
      ? prior.status === 'SUCCESS'
        ? 'Passed'
        : 'Recovered'
      : prior.status === 'SUCCESS'
        ? 'New job failure'
        : green
          ? 'Repeated job failure'
          : 'No recent green';
  return state + (green ? ' · [Last green](' + prow + green.key + ')' : '');
}
export function report(
  batch: Batch,
  findings: Finding[],
  reads: Reads,
  related: Lookup | null,
  stats?: ReturnType<typeof metrics>,
  agentNotes: string[] = [],
) {
  const { rows, builds } = batch;
  const lines = header(batch, rows, 'nightly summary', findings);
  const order = ['high', 'medium', 'low'];
  const sorted = [...findings].sort(
    (a, b) => order.indexOf(a.priority) - order.indexOf(b.priority),
  );
  const owner = (f: Finding) => builds[f.observations[0]].branch;
  const diagnosed = new Set(
    findings
      .filter((f) => f.resolution === 'confirmed')
      .flatMap((f) => f.observations),
  );
  lines.push(
    '',
    diagnosed.size +
      ' failed builds with confirmed causes · ' +
      findings.length +
      ' findings · ' +
      status(rows, 'QUEUED') +
      ' queued. This batch excludes previously processed builds. See the rolling report for recent history.',
    '',
  );
  if (!findings.length && Object.keys(builds).length)
    lines.push(
      '**No validated analysis.** These failures remain eligible for investigation.',
    );
  if (sorted.length) {
    lines.push(
      '## Recommended actions',
      '',
      '| Priority | Branch | Affected job | Suggested owner | Next step |',
      '|---|---|---|---|---|',
    );
    const groups = Map.groupBy(sorted, (f) =>
      JSON.stringify([
        owner(f),
        f.priority,
        f.owner,
        f.action,
        f.headline ?? f.title,
        f.stage,
        f.category,
        f.first_step ?? f.next_check,
      ]),
    );
    for (const group of groups.values()) {
      const f = group[0];
      const links = [...new Set(group.flatMap((x) => x.observations))]
        .map((id) => {
          const key = builds[id].key;
          return '[' + label(key) + '](' + prow + key + ')';
        })
        .join(', ');
      lines.push(
        '| ' +
          f.priority +
          ' | ' +
          owner(f) +
          ' | ' +
          links +
          ' | ' +
          safe(f.owner) +
          ' | **' +
          f.action.replaceAll('_', ' ').toLowerCase() +
          '** — ' +
          safe(f.first_step ?? f.next_check) +
          ' |',
      );
    }
    lines.push(
      '',
      sorted.filter((f) => f.action === 'CREATE_ISSUE').length +
        ' proposed new issues. Jira has not been checked or updated.',
      '',
    );
  }
  const alerts = rows
    .flatMap((r) =>
      (r.inventory?.tests ?? [])
        .filter(
          (t) =>
            t.signal || ['failed', 'interrupted', 'retried'].includes(t.status),
        )
        .map((t) => ({ r, t })),
    )
    .sort(
      (a, b) =>
        Number(b.t.status === 'failed') - Number(a.t.status === 'failed'),
    );
  if (alerts.length) {
    lines.push(
      '## Other test changes',
      '',
      '| Branch | Spec and test | Observation | Build |',
      '|---|---|---|---|',
    );
    for (const { r, t } of alerts.slice(0, 10))
      lines.push(
        '| ' +
          branch(r.key) +
          ' | ' +
          safe(t.spec) +
          ' · ' +
          safe(t.title) +
          ' | ' +
          t.status +
          ' · ' +
          (t.signal ?? 'Review') +
          ' | ' +
          link(r.key) +
          ' |',
      );
    if (alerts.length > 10)
      lines.push('', 'More observations in the branch details.');
  }
  const history = {
    ...batch.history,
    ...batch.comparisons,
    ...Object.fromEntries(rows.map((r) => [r.key, r])),
  };
  const shifts = rows
    .map((r) => ({ r, state: trends(r, history).split(' · ')[0] }))
    .filter(({ state }) =>
      ['New job failure', 'Repeated job failure', 'Recovered'].includes(state),
    );
  if (shifts.length)
    lines.push(
      '',
      '## Changes over 15 days',
      '',
      ...shifts.map(
        ({ r, state }) =>
          '- ' + branch(r.key) + ' · ' + link(r.key) + ' — ' + state,
      ),
    );
  lines.push('', '## Investigation details');
  for (const [b, group] of Map.groupBy(rows, (r) => branch(r.key))) {
    lines.push(
      '',
      '<details><summary>' +
        b +
        ' · ' +
        total(group).failed +
        ' failed · ' +
        (batch.review?.[b] ?? 'Build details') +
        '</summary>',
      '',
    );
    const pending = group.filter(
      (r) =>
        ['FAILURE', 'ERROR', 'QUEUED'].includes(r.status) &&
        !Object.entries(builds).some(
          ([id, v]) => v.key === r.key && diagnosed.has(id),
        ),
    );
    if (pending.length)
      lines.push(
        '**Cause unconfirmed or queued** — ' +
          pending.map((r) => link(r.key)).join(', '),
        '',
      );
    for (const f of sorted.filter((f) => owner(f) === b)) {
      const affected = f.observations.map((id) => builds[id]);
      lines.push(
        '### ' + safe(f.title),
        '',
        safe(f.impact),
        '',
        affected.map((r) => link(r.key)).join(' · '),
        '',
        '**' +
          (f.resolution === 'confirmed'
            ? 'Cause confirmed'
            : f.resolution === 'continue'
              ? 'Investigation pending'
              : 'Further evidence unavailable') +
          '** — ' +
          safe(f.probe),
        '',
        '**Observed** — ' + safe(f.evidence),
        '',
        '**Assessment** — ' +
          safe(f.cause) +
          ' (' +
          f.confidence +
          ' confidence).',
        '',
        '**Next step** — ' + safe(f.next_check),
        '',
      );
      for (const m of related?.matches ?? [])
        if (affected.some((r) => r.key === m.build))
          lines.push(
            '- [PR #' +
              m.pr +
              '](https://github.com/redhat-developer/rhdh/pull/' +
              m.pr +
              ') · ' +
              m.match +
              ' · ' +
              (m.state ?? 'open') +
              ' · ' +
              (m.branch ?? b) +
              '. Verify relevance and branch applicability.',
          );
      const evidence = [
        ...new Set([
          ...f.citations,
          ...Object.keys(reads).filter((id) =>
            f.observations.includes(reads[id].case),
          ),
        ]),
      ].map((id) => {
        const item = reads[id],
          r = builds[item.case];
        const url = item.source_ref
          ? 'https://github.com/redhat-developer/rhdh/blob/' +
            item.source_ref +
            '/'
          : 'https://storage.googleapis.com/test-platform-results-public/logs/' +
            r.key +
            '/';
        const filename =
          item.path && !item.removed
            ? '[' + safe(item.name) + '](' + url + item.path + ')'
            : safe(item.name);
        return (
          '- ' +
          label(r.key) +
          (item.case.startsWith('G') ? ' (prior pass)' : '') +
          ' · ' +
          filename +
          ' · ' +
          item.view +
          (f.citations.includes(id) ? ' · cited' : ' · also inspected') +
          (item.removed ? ' · removed by Prow' : '')
        );
      });
      lines.push(
        ...details('Evidence and remaining questions', [
          'Stage — ' + f.stage + ' · ' + f.category.replaceAll('_', ' '),
          '',
          ...(f.resolution === 'confirmed'
            ? []
            : ['Remaining uncertainty — ' + safe(f.gap)]),
          '',
          'Alternative considered — ' + safe(f.review),
          '',
          ...affected.map(
            (r) =>
              '- ' +
              label(r.key) +
              ' · ' +
              (r.baseline_search ??
                trends(r, {
                  ...batch.history,
                  ...batch.comparisons,
                  ...Object.fromEntries(
                    Object.values(builds).map((x) => [x.key, x]),
                  ),
                  ...Object.fromEntries(rows.map((x) => [x.key, x])),
                })) +
              ' · Test source ' +
              (r.revision?.sha
                ? '[checkout](https://github.com/redhat-developer/rhdh/commit/' +
                  r.revision.sha +
                  ')'
                : (r.revision?.provenance ?? 'unverified')),
          ),
          ...new Set(evidence),
        ]),
      );
    }
    lines.push(...attention(group), '', '</details>', '');
  }
  const correlations = new Map<string, Set<string>>();
  for (const f of findings)
    for (const id of f.observations) {
      const key =
        f.category +
        ' · ' +
        f.stage +
        ' · ' +
        label(builds[id].key).replace(/V\d+ \d+ /, '');
      const branches = correlations.get(key) ?? new Set<string>();
      branches.add(owner(f));
      correlations.set(key, branches);
    }
  const leads = [...correlations].filter(([, set]) => set.size > 1);
  if (leads.length)
    lines.push(
      '',
      '## Cross-branch leads',
      '',
      'Shared symptoms need separate verification on each branch.',
      ...leads.map(([k, set]) => '- ' + k + ' — ' + [...set].join(', ')),
    );
  if (related && !related.complete) lines.push('', 'PR lookup was incomplete.');
  const represented = new Set(rows.map((r) => job(r.key)));
  lines.push(
    ...details('Build coverage and evidence index', [
      ...rows.map(
        (r) =>
          '- ' +
          link(r.key) +
          ' · ' +
          r.status +
          ' · test inventory ' +
          (r.inventory?.coverage ?? 'not collected'),
      ),
      ...(batch.jobs ?? [])
        .filter((j) => !represented.has(j))
        .map(
          (j) =>
            '- ' +
            branch(j) +
            ' · ' +
            label(j) +
            ' · ' +
            (Object.values(batch.history).some((r) => job(r.key) === j)
              ? 'prior history, no new result'
              : 'no result in this window'),
        ),
      ...new Set(
        Object.values(reads).map((r) => '- ' + safe(r.name) + ' · ' + r.view),
      ),
    ]),
  );
  if (stats?.calls)
    lines.push(
      ...details('Agent diagnostics across passes', [
        stats.calls +
          ' calls · ' +
          stats.requests +
          ' requests · ' +
          stats.hits +
          ' cache hits · ' +
          stats.bytes +
          ' bytes · ' +
          stats.failures +
          ' request failures.',
        'Helper time ' +
          stats.elapsed_ms +
          ' ms. Metadata ' +
          stats.metadata_ms +
          ' ms, downloads ' +
          stats.download_ms +
          ' ms, trace opens ' +
          stats.trace_open_ms +
          ' ms. Parallel timings overlap.',
      ]),
    );
  lines.push(...maintenance(batch, related, stats, agentNotes));
  return lines.join('\n') + '\n';
}
function maintenance(
  batch: Batch,
  related: Lookup | null,
  stats: ReturnType<typeof metrics> | undefined,
  agentNotes: string[],
) {
  const { builds } = batch;
  const notes = new Set<string>();
  const limited = batch.rows.filter(
    (r) => r.inventory?.logScan && r.inventory.logScan !== 'scanned',
  ).length;
  if (limited)
    notes.add(
      'Playwright log discovery was limited for ' +
        limited +
        ' builds. Additional tests may be missing.',
    );
  if (stats?.failures)
    notes.add(
      stats.failures +
        ' helper requests failed. Check affected reads and retry behavior.',
    );
  if (related && !related.complete)
    notes.add(
      'PR lookup was incomplete. Check API availability and pagination.',
    );
  if (
    Object.values(builds).some((b) => b.baseline_search?.includes('incomplete'))
  )
    notes.add('Historical lookup was incomplete. Check Prow metadata access.');
  if (
    Object.values(builds).some(
      (b) => b.revision?.provenance === 'branch fallback',
    )
  )
    notes.add(
      'Exact checkout unavailable for some builds. Publish the checked-out RHDH SHA in Prow metadata.',
    );
  if (Object.values(batch.review ?? {}).some((s) => s.includes('unavailable')))
    notes.add('A Fullsend pass was unavailable. Check the failed branch job.');
  for (const note of agentNotes) notes.add(safe(note));
  return [
    '',
    '## Agent improvement notes',
    '',
    ...(notes.size
      ? [
          ...[...notes].slice(0, 6).map((n) => '- ' + n),
          ...(notes.size > 6 ? ['Additional notes in report.json.'] : []),
        ]
      : ['No investigation issues reported.']),
  ];
}
export function daily(
  batch: Batch,
  state: History,
  related: Lookup | null = null,
  stats?: ReturnType<typeof metrics>,
  agentNotes: string[] = [],
) {
  const now = batch.now ?? Date.now() / 1000;
  const rows = [
    ...new Map(
      [
        ...Object.values(state),
        ...batch.rows.map((r) => ({
          ...r,
          notes: state[r.key]?.notes ?? r.notes,
        })),
      ]
        .filter(
          (r) =>
            r.start &&
            r.start >= now - 86400 &&
            batch.jobs?.includes(job(r.key)),
        )
        .map((r) => [r.key, r]),
    ).values(),
  ];
  const lines = header(batch, rows, 'last 24 hours');
  lines.push(
    '',
    'Rolling scheduled history is limited to observed builds. PR and manual runs have isolated history.',
    '',
  );
  for (const [b, group] of Map.groupBy(rows, (r) => branch(r.key))) {
    lines.push('## ' + b, '');
    const past = Object.values(state).filter(
      (r) =>
        branch(r.key) === b &&
        r.start! >= now - 15 * 86400 &&
        batch.jobs?.includes(job(r.key)),
    );
    const period = total(past);
    lines.push(
      'Observed 15-day coverage — ' +
        period.passed +
        ' passed, ' +
        period.failed +
        ' failed.',
      '',
    );
    for (const row of group) {
      const signal = trends(row, state);
      if (row.status === 'SUCCESS' && !signal.startsWith('Recovered')) continue;
      lines.push('- ' + link(row.key) + ' · ' + row.status + ' · ' + signal);
      for (const note of row.notes ?? [])
        lines.push(
          '  - **' +
            safe(note.title) +
            '** — ' +
            safe(note.impact) +
            ' ' +
            safe(note.next) +
            ' (' +
            safe(note.action) +
            ')',
        );
    }
    lines.push('', ...attention(group), '');
  }
  lines.push(...maintenance(batch, related, stats, agentNotes));
  return lines.join('\n') + '\n';
}
