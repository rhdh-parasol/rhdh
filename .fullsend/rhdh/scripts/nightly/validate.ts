#!/usr/bin/env node
// Fullsend runs this file from the iteration directory. Import only trusted
// host-side code. The extracted target and the agent output are data.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  limit,
  traceLimit,
  receiptId,
  relative,
  views,
  type Receipt,
} from './artifacts.ts';
import { sensitive } from './inspectors.ts';
import type { Builds } from './prow.ts';

export type Finding = {
  source_gap?: string;
  comparison_gap?: string;
  tests: { ref: string; why: string; citation: string }[];
  resolution: 'confirmed' | 'blocked' | 'continue';
  probe: string;
  headline: string;
  first_step: string;
  title: string;
  impact: string;
  priority: string;
  stage: string;
  owner: string;
  action: string;
  gap: string;
  review: string;
  observations: string[];
  citations: string[];
  category: string;
  confidence: string;
  cause: string;
  evidence: string;
  next_check: string;
};
export type Reads = Record<
  string,
  {
    case: string;
    name: string;
    bytes: number;
    view: string;
    source_ref: string;
    path?: string;
    removed?: boolean;
    phase_failures?: string[];
  }
>;
export function readIndex(log: string, builds: Builds): Reads {
  const index: Reads = {};
  if (!existsSync(log)) return index;
  if (statSync(log).size > 512000) throw Error('Read index too large');
  for (const line of readFileSync(log, 'utf8').trimEnd().split('\n')) {
    if (!line) continue;
    const { id, ...item } = JSON.parse(line) as Receipt & { id: string };
    if (!Object.hasOwn(builds, item.case) || id !== receiptId(item))
      throw Error('Invalid read ID');
    const { ref, bytes, view } = item;
    if (
      typeof ref !== 'string' ||
      (ref &&
        (builds[item.case].revision?.provenance === 'conflict' ||
          ref !==
            (builds[item.case].revision?.sha ?? builds[item.case].branch)))
    )
      throw Error('Invalid source revision');
    if (
      !views.includes(view) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > (['trace', 'video'].includes(view) ? traceLimit : limit) ||
      (['trace', 'video'].includes(view) &&
        (ref || item.offset !== 0 || bytes === 0))
    )
      throw Error('Invalid read metadata');
    if (
      item.phase_failures !== undefined &&
      (view !== 'timing' ||
        ref ||
        !Array.isArray(item.phase_failures) ||
        item.phase_failures.length > 30 ||
        item.phase_failures.some(
          (x) =>
            typeof x !== 'string' ||
            !/^[a-zA-Z0-9_.: -]{1,140}$/.test(x) ||
            sensitive.test(x),
        ))
    )
      throw Error('Invalid phase markers');
    let name = relative(item.path).split('/').at(-1)!;
    if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(name) || sensitive.test(name))
      name = 'artifact';
    index[id] = {
      case: item.case,
      name,
      ...(!sensitive.test(item.path) && /^[a-zA-Z0-9._/-]+$/.test(item.path)
        ? { path: item.path }
        : {}),
      bytes,
      view,
      source_ref: ref,
      removed: item.removed === true,
      phase_failures: item.phase_failures,
    };
  }
  return index;
}
const schema = JSON.parse(
  readFileSync(
    new URL('../../schemas/e2e-triage.schema.json', import.meta.url),
    'utf8',
  ),
);
const valid = new Ajv2020().compile<{
  findings: Finding[];
  agent_notes?: string[];
}>(schema);
// Only report controlled messages. Parser errors can echo untrusted log contents.
class Correction extends Error {}
export function feedback(error: unknown) {
  return error instanceof Correction
    ? error.message
    : 'Cannot read the result or evidence index. Check JSON syntax and regenerate this iteration’s read receipts.';
}
export function validate(result: unknown, builds: Builds, reads: Reads) {
  if (!valid(result)) {
    const issue = valid.errors?.[0];
    const field = issue?.params.missingProperty;
    throw new Correction(
      'Schema validation failed at ' +
        (issue?.instancePath || 'root') +
        ' (' +
        issue?.keyword +
        (field ? ' ' + field : '') +
        '). Check the output schema.',
    );
  }
  for (const note of result.agent_notes ?? [])
    if (sensitive.test(note) || /https?:\/\/|[\x00-\x1f]/i.test(note))
      throw new Correction('Unsafe agent note');
  const required = new Set(
    Object.keys(builds).filter((key) => key.startsWith('F')),
  );
  const pendingTests = new Set(
    Object.values(builds).flatMap((b) => Object.keys(b.failed_tests ?? {})),
  );
  for (const finding of result.findings) {
    if (
      new Set(finding.observations.map((id) => builds[id]?.branch)).size !== 1
    )
      throw new Correction('Mixed branches');
    if (
      finding.resolution === 'confirmed' &&
      (finding.category === 'unknown' || finding.confidence === 'low')
    )
      throw new Correction('Unconfirmed cause');
    const inspected = new Set<string>();
    for (const id of finding.citations) {
      if (!Object.hasOwn(reads, id))
        throw new Correction(
          'Use a fresh citation for ' + id + ' from this iteration',
        );
      const item = reads[id];
      if (
        !item.source_ref &&
        !item.removed &&
        item.bytes > 0 &&
        item.view !== 'video'
      )
        inspected.add(item.case);
    }
    for (const test of finding.tests) {
      const id = test.ref.split('-')[0],
        receipt = reads[test.citation];
      if (!pendingTests.delete(test.ref) || !finding.observations.includes(id))
        throw new Correction(
          'Invalid, misplaced or duplicate test ' + test.ref,
        );
      if (
        !finding.citations.includes(test.citation) ||
        receipt?.case !== id ||
        !receipt.bytes ||
        receipt.source_ref ||
        receipt.removed ||
        receipt.view === 'video' ||
        [
          'started.json',
          'finished.json',
          'prowjob.json',
          'metadata.json',
        ].includes(receipt.name)
      )
        throw new Correction(
          'Missing test evidence for ' + test.ref + ' in citations',
        );
      const source = builds[id].failed_tests![test.ref].path;
      if (
        source &&
        /^[a-zA-Z0-9._/-]+$/.test(source) &&
        !sensitive.test(source) &&
        receipt.path !== source
      )
        throw new Correction(
          'Cite the indexed test report or log for ' + test.ref,
        );
    }
    for (const key of finding.observations) {
      if (!Object.hasOwn(builds, key))
        throw new Correction('Unknown observation');
      if (finding.category !== 'unknown' && !inspected.has(key))
        throw new Correction('Each diagnosis needs artifact evidence');
      if (finding.tests.some((t) => t.ref.startsWith(key + '-'))) {
        const cited = finding.citations
          .map((k) => reads[k])
          .filter((r) => r.bytes > 0 && !r.removed && r.view !== 'video');
        if (
          !finding.source_gap &&
          !cited.some(
            (r) => r.case === key && r.source_ref && r.view === 'text',
          )
        )
          throw new Correction(
            key +
              ' needs a cited source read. If unavailable, explain the attempted lookup in source_gap.',
          );
        const green = builds[key].last_green;
        if (
          green &&
          !finding.comparison_gap &&
          !cited.some(
            (r) =>
              r.case === green &&
              !r.source_ref &&
              ![
                'finished.json',
                'started.json',
                'prowjob.json',
                'metadata.json',
              ].includes(r.name),
          )
        )
          throw new Correction(
            key +
              ' needs a cited comparison with ' +
              green +
              '. Explain any failed lookup in comparison_gap.',
          );
      }
      required.delete(key);
    }
    for (const value of [
      ...finding.tests.map((t) => t.why),
      finding.source_gap ?? '',
      finding.comparison_gap ?? '',
      finding.headline,
      finding.first_step,
      finding.probe,
      finding.cause,
      finding.evidence,
      finding.next_check,
      finding.title,
      finding.impact,
      finding.gap,
      finding.owner,
      finding.review,
    ]) {
      if (sensitive.test(value) || /https?:\/\/|[\x00-\x1f]/i.test(value))
        throw new Correction('Unsafe content in output');
    }
  }
  if (pendingTests.size)
    throw new Correction(
      'Missing test assessment for ' +
        [...pendingTests].slice(0, 10).join(', '),
    );
  if (required.size)
    throw new Correction(
      'Missing observations for ' + [...required].join(', '),
    );
  return result.findings;
}
export function readResult(dir: string, builds: Builds) {
  const reads = readIndex(join(dir, 'reads.jsonl'), builds);
  const result = JSON.parse(
    readFileSync(join(dir, 'agent-result.json'), 'utf8'),
  );
  return {
    findings: validate(result, builds, reads),
    reads,
    agent_notes: (result.agent_notes ?? []) as string[],
  };
}
if (import.meta.main) {
  try {
    const { builds } = JSON.parse(
      readFileSync(join(process.env.TARGET_REPO_DIR!, 'evidence.json'), 'utf8'),
    );
    readResult('output', builds);
  } catch (error) {
    console.error(
      feedback(error),
      'Regenerate the complete result with fresh read IDs. Cover every F and every failed_tests reference exactly once per test.',
    );
    process.exitCode = 1;
  }
}
