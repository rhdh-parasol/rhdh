import { github, pooled, type Builds } from './prow.ts';
import type { Finding } from './validate.ts';

type Pull = {
  number: number;
  title: string;
  body: string | null;
  base: { ref: string };
  merged_at?: string | null;
};
type Match = {
  pr: number;
  build: string;
  match: string;
  state?: string;
  branch?: string;
};
export type Lookup = { complete: boolean; matches: Match[] };
const repo = 'redhat-developer/rhdh';
async function* openPulls() {
  for (let page = 1; page <= 5; page++) {
    const pulls = (await github(
      repo + '/pulls?state=open&per_page=100&page=' + page,
      process.env.PULL_LOOKUP_TOKEN,
    )) as Pull[];
    yield* pulls;
    if (pulls.length < 100) return;
  }
  throw Error('Incomplete GitHub listing');
}
async function* candidates() {
  yield* openPulls();
  const recent = (await github(
    repo + '/pulls?state=closed&sort=updated&direction=desc&per_page=100',
    process.env.PULL_LOOKUP_TOKEN,
  )) as Pull[];
  yield* recent.filter((p) => p.merged_at);
}
// Prow masks parts of some fixture filenames. Offer public repository paths
// as candidates only. Fullsend still has to read and verify the source.
export async function sourceHints(build: Builds[string], read = github) {
  if (build.revision?.provenance === 'conflict') return;
  const ref = build.revision?.sha ?? build.branch;
  const dirs = new Map<string, string[]>();
  for (const t of Object.values(build.failed_tests ?? {})) {
    const location = t.fixture ?? t.spec;
    const spec =
      t.source === 'JUnit' &&
      !location.startsWith('playwright/') &&
      !location.startsWith('e2e-tests/')
        ? 'playwright/e2e/' + location
        : location.replace(/^e2e-tests\//, '');
    if (
      !/^playwright\/(?:[\w.-]+\/)*[\w.-]+\.[jt]sx?$/.test(spec) ||
      spec.includes('..')
    )
      continue;
    const path = 'e2e-tests/' + spec;
    if (!/X{4,}/.test(spec)) {
      t.source_candidates = [path];
      continue;
    }
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (!dirs.has(dir)) {
      if (dirs.size >= 4) continue;
      dirs.set(dir, []);
      try {
        const files = (await read(
          repo + '/contents/' + dir + '?ref=' + encodeURIComponent(ref),
          process.env.INVENTORY_TOKEN,
        )) as { type: string; path: string }[];
        dirs.set(
          dir,
          files
            .filter(
              (f) =>
                f.type === 'file' &&
                f.path.startsWith(dir + '/') &&
                /^[\w./-]{1,250}$/.test(f.path) &&
                !f.path.includes('..'),
            )
            .map((f) => f.path),
        );
      } catch {
        continue;
      }
    }
    const [prefix, suffix, ...rest] = path.split(/X{4,}/);
    if (!rest.length)
      t.source_candidates = dirs
        .get(dir)!
        .filter((p) => p.startsWith(prefix) && p.endsWith(suffix))
        .slice(0, 4);
  }
}
export async function changes(builds: Builds) {
  await pooled(Object.values(builds), 3, async (r) => {
    await sourceHints(r);
    const from = r.last_green && builds[r.last_green]?.revision?.sha,
      to = r.revision?.sha;
    if (from && to && from !== to) {
      try {
        const diff = (await github(
          repo + '/compare/' + from + '...' + to,
          process.env.INVENTORY_TOKEN,
        )) as { total_commits: number; files: { filename: string }[] };
        r.changes = {
          from,
          to,
          commits: diff.total_commits,
          files: diff.files
            .map((f) => f.filename)
            .filter((p) => /^[\w./-]{1,250}$/.test(p))
            .slice(0, 60),
        };
      } catch {
        /* Missing comparisons must not discard the investigation. */
      }
    }
    return [];
  });
}
function* references(
  id: string,
  build: string,
  findings: Finding[],
): Generator<[string, string]> {
  yield ['Prow build', build];
  for (const f of findings) {
    if (!f.observations.includes(id)) continue;
    const text = [f.cause, f.evidence, f.next_check].join(' ');
    for (const name of text.match(/\bshowcase-[a-z0-9-]+/g) ?? [])
      if (name !== 'showcase-operator') yield ['deployment', name];
    for (const spec of text.match(/[\w./-]+\/[\w.-]+\.spec\.[jt]sx?/g) ?? [])
      yield ['test path', spec];
  }
}
export async function lookup(
  builds: Builds,
  findings: Finding[],
  pulls: AsyncIterable<Pull> | Pull[] = candidates(),
): Promise<Lookup> {
  const matches: Match[] = [];
  try {
    for await (const pull of pulls) {
      if (!Number.isSafeInteger(pull.number) || pull.number < 1)
        throw Error('Invalid PR number');
      const text = pull.title + '\n' + (pull.body ?? '');
      for (const [id, info] of Object.entries(builds)) {
        if (!id.startsWith('F')) continue;
        const other = info.branch !== pull.base.ref;
        if (
          other &&
          !(
            pull.merged_at &&
            pull.base.ref === 'main' &&
            info.branch !== 'main'
          )
        )
          continue;
        for (const [match, ref] of references(id, info.key, findings)) {
          // References have a restricted alphabet. Only dots need escaping.
          if (
            new RegExp(
              '(?<![\\w.-])' + ref.replaceAll('.', '\\.') + '(?![\\w-])',
            ).test(text)
          ) {
            matches.push({
              pr: pull.number,
              build: info.key,
              match: other ? 'possible backport lead by ' + match : match,
              state: pull.merged_at ? 'merged' : 'open',
              branch: pull.base.ref,
            });
            break;
          }
        }
      }
    }
  } catch {
    return { complete: false, matches };
  }
  return { complete: true, matches };
}
export function summary(result: Lookup | null) {
  if (!result) return [];
  const lines = ['', '### Related open core PRs', ''];
  if (!result.complete)
    lines.push('PR lookup incomplete. Check open core PRs manually.');
  else if (!result.matches.length)
    lines.push('No exact references found in open PRs on the same branch.');
  if (result.matches.length)
    lines.push(
      'Verify each match before assuming the PR addresses the failure.',
      '',
    );
  for (const group of Map.groupBy(
    result.matches,
    (m) => m.pr + ':' + m.match,
  ).values()) {
    const { pr, match } = group[0];
    const ids = group.map((m) => m.build.split('/').at(-1));
    lines.push(
      '- [Core PR #' +
        pr +
        '](https://github.com/' +
        repo +
        '/pull/' +
        pr +
        ') mentions the ' +
        match +
        ' for ' +
        ids.join(', ') +
        '.',
    );
  }
  return lines;
}
