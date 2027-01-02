import { createHash } from 'node:crypto';
import type { Case } from './quality.ts';
import { SaxesParser } from 'saxes';

export const sensitive =
  /password|authorization|bearer |cookie|token|private.key|client.secret|credentials|[a-z0-9+=_-]{48,}|https?:\/\/\S+[@?]|gh[pousr]_|github_pat_/i;
export const ansi = /\x1b\[[0-9;]*[a-zA-Z]/g;
export function clean(raw: unknown) {
  if (typeof raw !== 'string') return '';
  const value = raw.replace(ansi, '').trim().replace(/\s+/g, ' ');
  return sensitive.test(value)
    ? '[redacted]'
    : value.replace(/https?:\/\/\S+/g, '[URL]').slice(0, 300);
}

type FailedTest = { spec: string; name: string; error: string };
export function junitSummary(xml: string) {
  const totals = { total: 0, skipped: 0, failed: 0, passed: 0 };
  let skipped = false;
  const failed: FailedTest[] = [];
  const parser = new SaxesParser();
  let test: FailedTest | undefined;
  let failure = false;
  let text = '';
  parser.on('doctype', () => {
    throw Error('Unexpected document type');
  });
  parser.on('opentag', ({ name, attributes }) => {
    if (name === 'skipped' && test) skipped = true;
    if (name === 'testcase') {
      totals.total++;
      skipped = false;
      test = {
        spec: clean(attributes.classname),
        name: clean(attributes.name),
        error: '',
      };
    }
    if (test && (name === 'failure' || name === 'error')) {
      failure = true;
      test.error = clean(attributes.message);
      text = '';
    }
  });
  const collect = (s: string) => {
    if (failure) text += s;
  };
  parser.on('text', collect);
  parser.on('cdata', collect);
  parser.on('closetag', ({ name }) => {
    if (test && failure && (name === 'failure' || name === 'error')) {
      test.error ||= clean(text);
      failed.push(test);
      failure = false;
      test = undefined;
    }
    if (name === 'testcase') {
      if (test && skipped) totals.skipped++;
      test = undefined;
    }
  });
  parser.write(xml).close();
  totals.failed = failed.length;
  totals.passed = totals.total - totals.failed - totals.skipped;
  return { totals, failed };
}
export function failedTests(xml: string) {
  return junitSummary(xml).failed;
}

type Timeline = {
  starts?: { project: string; started: string }[];
  step_failed?: string;
  last_project?: string;
  seconds_from_last_project_start_to_step_failure?: number;
};

export function timeline(body: string): Timeline {
  const starts: { project: string; started: string }[] = [];
  let failed: string | undefined;
  for (const line of body.replace(ansi, '').split('\n')) {
    const stamp = line.match(/\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\]/)?.[1];
    if (!stamp) continue;
    const project = line.match(
      /Running Playwright project '([a-zA-Z0-9_.-]{1,100})'/,
    )?.[1];
    if (project) starts.push({ project, started: stamp });
    if (line.includes('Step phase test failed after')) failed = stamp;
  }
  const last = starts.at(-1);
  if (!last) return {};
  const elapsed = failed
    ? (Date.parse(failed) - Date.parse(last.started)) / 1000
    : -1;
  return {
    starts: starts.slice(-20),
    ...(failed ? { step_failed: failed } : {}),
    ...(elapsed >= 0
      ? {
          last_project: last.project,
          seconds_from_last_project_start_to_step_failure: elapsed,
        }
      : {}),
  };
}

export function progress(body: string) {
  const lines = body.split('\n');
  const embedded = lines
    .filter((l) => l.includes('[runtime] {'))
    .map((l) => l.slice(l.indexOf('[runtime] ') + 10));
  const events: Record<string, string>[] = [];
  const phases = new Map<
    string,
    { count: number; sum_ms: number; mean_ms: number }
  >();
  for (const line of embedded.length ? embedded : lines) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const phase = clean(event?.phase);
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(phase)) continue;
    if (
      (event.event === 'completed' || event.event === 'failed') &&
      typeof event.durationMs === 'number' &&
      Number.isSafeInteger(event.durationMs)
    ) {
      const stats = phases.get(phase) ?? { count: 0, sum_ms: 0, mean_ms: 0 };
      stats.count++;
      stats.sum_ms += event.durationMs;
      stats.mean_ms = Math.round(stats.sum_ms / stats.count);
      phases.set(phase, stats);
    }
    const row: Record<string, string> = {};
    for (const key of [
      'timestamp',
      'phase',
      'event',
      'provider',
      'slot',
      'installMethod',
      'retry',
      'durationMs',
      'errorCode',
    ]) {
      if (Object.hasOwn(event, key)) row[key] = clean(String(event[key]));
    }
    events.push(row);
  }
  const failures = events.filter((e) => e.event === 'failed');
  return {
    failed_count: failures.length,
    failed_events: failures.slice(0, 30),
    slot_timings: events
      .filter(
        (e) =>
          e.slot &&
          e.durationMs &&
          ['deploy', 'restart', 'test'].includes(e.phase),
      )
      .slice(0, 80)
      .map(({ provider, slot, phase, event, durationMs, retry }) => ({
        provider,
        slot,
        phase,
        event,
        durationMs,
        retry,
      })),
    phase_totals: Object.fromEntries(
      [...phases].sort((a, b) => b[1].sum_ms - a[1].sum_ms).slice(0, 10),
    ),
    last_events: events
      .sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? ''))
      .slice(-6),
  };
}

export function label(value: string) {
  const s = clean(value);
  return !s || sensitive.test(s) || s.includes('[URL]') || s === '[redacted]'
    ? '[withheld]'
    : s;
}
export function junit(xml: string, path: string) {
  const parser = new SaxesParser();
  const cases: Case[] = [];
  const suites: { name: string; project: string }[] = [];
  const dir = path.split('/').at(-2) ?? '';
  let test: Case | undefined;
  parser.on('doctype', () => {
    throw Error('Unexpected document type');
  });
  parser.on('opentag', ({ name, attributes: a }) => {
    if (name === 'testsuite')
      suites.push({ name: a.name ?? '', project: a.hostname ?? '' });
    if (name === 'testcase') {
      const suite = suites.at(-1);
      const spec = a.file || a.classname || suite?.name || '';
      // Prow also emits JUnit for infrastructure steps. Count Playwright specs only.
      if (!/\.(spec|test)\.[jt]sx?(?:$|\s)/.test(spec)) return;
      const project = suite?.project || dir;
      const title = a.name ?? '';
      const id = createHash('sha256')
        .update(
          JSON.stringify([
            dir,
            project,
            suites.map((s) => s.name),
            spec,
            title,
          ]),
        )
        .digest('hex')
        .slice(0, 20);
      const seconds = Number(a.time);
      test = {
        id,
        project: label(project),
        spec: label(spec),
        title: label(title),
        status: 'passed',
        ...(Number.isFinite(seconds) && seconds >= 0 && seconds < 86400
          ? { ms: Math.round(seconds * 1000) }
          : {}),
      };
    }
    if (!test) return;
    if (name === 'failure' || name === 'error')
      test.status = /interrupted/i.test(a.type + ' ' + a.message)
        ? 'interrupted'
        : 'failed';
    else if (name === 'skipped') test.status = 'skipped';
    else if (
      test.status === 'passed' &&
      (name === 'flakyFailure' ||
        name === 'flakyError' ||
        (name === 'property' &&
          /^retr(?:y|ies)$/i.test(a.name) &&
          Number(a.value) > 0))
    )
      test.status = 'retried';
  });
  parser.on('closetag', ({ name }) => {
    if (name === 'testsuite') suites.pop();
    if (name === 'testcase' && test) {
      cases.push(test);
      test = undefined;
    }
  });
  parser.write(xml).close();
  return cases;
}

export function playwrightFailures(log: string, includePasses = false) {
  const attempts = new Map<
    string,
    {
      project: string;
      spec: string;
      title: string;
      status: 'failed' | 'retried' | 'passed';
    }
  >();
  for (const line of log.split('\n')) {
    const m =
      /([✘×✓✔])\s+\d+\s+\[([^\]]+)\]\s+›\s+(.+?):\d+:\d+\s+›\s+(.+)$/.exec(
        line.replace(ansi, ''),
      );
    if (!m) continue;
    const project = label(m[2]),
      spec = label(m[3]),
      title = label(
        m[4]
          .replace(/\s+\([\d.]+(?:ms|s|m|h)\)\s*$/, '')
          .replace(/\s+\(retry #\d+\)$/, ''),
      );
    const key = JSON.stringify([project, spec, title]);
    if ('✘×'.includes(m[1]))
      attempts.set(key, { project, spec, title, status: 'failed' });
    else if (attempts.has(key)) attempts.get(key)!.status = 'retried';
    else if (includePasses)
      attempts.set(key, { project, spec, title, status: 'passed' });
  }
  return [...attempts.values()];
}
