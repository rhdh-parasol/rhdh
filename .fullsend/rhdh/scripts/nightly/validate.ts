#!/usr/bin/env node
// Fullsend runs this file from the iteration directory. Import only trusted
// host-side code. The extracted target and the agent output are data.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { limit } from './archive.ts';
import { receiptId, relative, views, type Receipt } from './artifacts.ts';
import { sensitive } from './inspectors.ts';
import { streams } from './trace.ts';
import type { Builds } from './prow.ts';

export type Finding = {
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
    removed?: boolean;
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
    const { ref, bytes, view, member } = item;
    if (
      typeof ref !== 'string' ||
      (ref && ref !== builds[item.case].branch && !/^[0-9a-f]{40}$/.test(ref))
    )
      throw Error('Invalid source revision');
    if (
      !views.includes(view) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > 2 * limit
    )
      throw Error('Invalid read metadata');
    let name = relative(item.path).split('/').at(-1)!;
    if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(name) || sensitive.test(name))
      name = 'artifact';
    if (member) {
      const leaf = relative(member).split('/').at(-1)!;
      if (
        streams.includes(view) &&
        /^[a-zA-Z0-9_.-]{1,80}$/.test(leaf) &&
        !sensitive.test(leaf)
      )
        name += ' / ' + leaf;
    }
    index[id] = {
      case: item.case,
      name,
      bytes,
      view,
      source_ref: ref,
      removed: item.removed === true,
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
const valid = new Ajv2020().compile<{ findings: Finding[] }>(schema);
export function validate(result: unknown, builds: Builds, reads: Reads) {
  if (!valid(result)) throw Error('Fullsend output failed schema validation');
  const required = new Set(
    Object.keys(builds).filter((key) => key.startsWith('F')),
  );
  for (const finding of result.findings) {
    const inspected = new Set<string>();
    for (const id of finding.citations) {
      if (!Object.hasOwn(reads, id))
        throw Error('Agent referenced a read outside this run');
      const item = reads[id];
      if (
        !item.source_ref &&
        !item.removed &&
        !['trace', 'zip'].includes(item.view)
      )
        inspected.add(item.case);
    }
    for (const key of finding.observations) {
      if (!Object.hasOwn(builds, key)) throw Error('Unknown observation');
      if (finding.category !== 'unknown' && !inspected.has(key))
        throw Error('Each diagnosis needs artifact evidence');
      required.delete(key);
    }
    for (const value of [finding.cause, finding.evidence, finding.next_check]) {
      if (sensitive.test(value) || /https?:\/\/|[\x00-\x1f]/i.test(value))
        throw Error('Unsafe content in output');
    }
  }
  if (required.size) throw Error('Each failure must be accounted for');
  return result.findings;
}
export function readResult(dir: string, builds: Builds) {
  const reads = readIndex(join(dir, 'reads.jsonl'), builds);
  const result = JSON.parse(
    readFileSync(join(dir, 'agent-result.json'), 'utf8'),
  );
  return { findings: validate(result, builds, reads), reads };
}
if (import.meta.main) {
  try {
    const { builds } = JSON.parse(
      readFileSync(join(process.env.TARGET_REPO_DIR!, 'evidence.json'), 'utf8'),
    );
    readResult('output', builds);
  } catch {
    console.error(
      'Check schema, coverage of every F, sensitive text and exact citation IDs from this iteration. Each diagnosis needs artifact contents. Use the helper again if a read is missing.',
    );
    process.exitCode = 1;
  }
}
