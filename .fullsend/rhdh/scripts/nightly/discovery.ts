import { createHash } from 'node:crypto';

export const removed =
  'This file contained potentially sensitive information and has been removed.';
const notices = new Set(
  [removed, removed + '\n'].map(
    (text) =>
      text.length + ':' + createHash('md5').update(text).digest('base64'),
  ),
);

type ObjectInfo = { path: string; bytes: number | null; checksum?: string };
type Page = {
  prefixes?: string[];
  items?: { name: string; size: string; md5Hash?: string }[];
  nextPageToken?: string;
};
type Entry = {
  path: string;
  bytes: number | null;
  copies?: number;
  alternatives?: string[];
};

// Prefer test-named paths over generated report attachments. Keep the other
// locations available even if the agent chooses to inspect the report copy.
function rank(path: string) {
  if (/(?:^|\/)(?:e2e-)?test-results\//.test(path)) return 0;
  return /\/data\/[a-f0-9]{32,}\./i.test(path) ? 2 : 1;
}
function compact(items: ObjectInfo[], raw: boolean) {
  const objects: Entry[] = [];
  const known = new Map<string, Entry>();
  let removed_count = 0,
    duplicates = 0;
  for (const { path, bytes, checksum } of items) {
    const key =
      !raw && checksum && bytes !== null ? bytes + ':' + checksum : undefined;
    if (key && notices.has(key)) {
      removed_count++;
      continue;
    }
    const previous = key ? known.get(key) : undefined;
    if (previous) {
      duplicates++;
      previous.copies = (previous.copies ?? 1) + 1;
      const preferred = rank(path) < rank(previous.path);
      const alternatives = (previous.alternatives ??= []);
      if (alternatives.length < 3)
        alternatives.push(preferred ? previous.path : path);
      if (preferred) previous.path = path;
    } else {
      const entry = { path, bytes };
      objects.push(entry);
      if (key) known.set(key, entry);
    }
  }
  return { objects, removed_count, duplicates };
}

export async function listing(
  root: string,
  folder: string,
  recursive: boolean,
  match: string,
  page: number,
  skip: number,
  request: (params: URLSearchParams) => Promise<Buffer>,
  glob = '',
  raw = false,
) {
  const prefix = root + folder;
  const params = new URLSearchParams({
    prefix,
    fields: glob
      ? 'items(name,size,md5Hash),nextPageToken'
      : 'prefixes,items(name,size),nextPageToken',
    maxResults: '1000',
  });
  if (glob) {
    if (
      !recursive ||
      Buffer.byteLength(glob) > 1000 ||
      /[\x00-\x1f]/.test(glob)
    )
      throw Error('Invalid selection');
    params.set('matchGlob', glob.startsWith('**/') ? glob : '**/' + glob);
  } else if (!recursive) params.set('delimiter', '/');
  // Empty filtered pages can still have a continuation. Bound a single tool
  // call and expose the next page number if the search needs another pass.
  const last = glob ? Math.min(page + 7, 100) : page;
  const items: ObjectInfo[] = [];
  let more = false,
    entries = 0,
    current = 0;
  const term = match.toLowerCase();
  for (let i = 1; i <= last; i++) {
    const result: Page = JSON.parse((await request(params)).toString());
    current = i;
    if (i >= page) {
      const add = (name: string, bytes: number | null, checksum?: string) => {
        if (!name.startsWith(prefix)) return;
        entries++;
        const path = name.slice(root.length);
        if (path.toLowerCase().includes(term))
          items.push({ path, bytes, checksum });
      };
      for (const name of result.prefixes ?? []) add(name, null);
      for (const e of result.items ?? [])
        add(e.name, Number(e.size), e.md5Hash);
    }
    more = !!result.nextPageToken;
    if (!more) {
      if (i < page) throw Error('No further metadata page');
      break;
    }
    params.set('pageToken', result.nextPageToken!);
  }
  const { objects, duplicates, removed_count } = compact(items, raw || !glob);
  return {
    page,
    more_pages: more,
    entries_on_page: entries,
    matches: items.length,
    ...(glob
      ? {
          pages_scanned: current - page + 1,
          duplicates,
          removed_count,
          shown_total: objects.length,
          next_page: more && current < 100 ? current + 1 : null,
        }
      : {}),
    next_skip: objects.length > skip + 80 ? skip + 80 : null,
    objects: objects.slice(skip, skip + 80),
  };
}

// Breadth first, so one large diagnostic subtree cannot dominate the overview.
export async function overview(
  folder: string,
  list: (path: string) => ReturnType<typeof listing>,
) {
  const queue = [folder],
    tree = [];
  let truncated = false;
  for (let depth = 0; depth < 3 && queue.length && tree.length < 10; depth++) {
    const level: string[] = queue.splice(0, 10 - tree.length);
    for (let i = 0; i < level.length; i += 4) {
      const results = await Promise.all(
        level.slice(i, i + 4).map(async (path) => {
          try {
            const page = await list(path);
            const directories = page.objects.filter((e) => e.bytes === null);
            const sample = page.objects.slice(0, 16);
            return {
              path,
              entries: page.entries_on_page,
              more: page.more_pages || page.matches > sample.length,
              children: sample.map((e) => e.path.slice(path.length)),
              directories: directories.map((e) => e.path),
            };
          } catch {
            return { path, unavailable: true, directories: [] };
          }
        }),
      );
      for (const { directories, ...entry } of results) {
        if (entry.unavailable || entry.more) truncated = true;
        tree.push(entry);
        queue.push(...directories);
      }
    }
  }
  return { tree, truncated: truncated || queue.length > 0 };
}
