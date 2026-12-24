import type { Member } from './archive.ts';
import { clean } from './inspectors.ts';

export const streams = [
  'actions',
  'errors',
  'console',
  'requests',
  'frames',
  'snapshots',
  'attachments',
  'stacks',
];
export const expandedLimit = 24 * 1024 * 1024;
export type Filters = {
  view: string;
  member: string;
  call: string;
  failed: boolean;
  match: string;
  tail: boolean;
  skip: number;
};
type Row = Record<string, unknown>;
type Snapshot = {
  callId: string;
  frameId: string;
  pageId: string;
  snapshotName: string;
  timestamp: number;
  isMainFrame?: boolean;
  html: DomNode;
};
type DomNode =
  | string
  | [[number, number]]
  | [string, Record<string, unknown>?, ...DomNode[]];
type Frames = Map<string, DomNode[][]>;
type TraceEvent = {
  type: string;
  version?: number;
  origin?: string;
  callId?: string;
  stepId?: string;
  pageId?: string;
  startTime?: number;
  endTime?: number;
  time?: number;
  timestamp?: number;
  title?: string;
  apiName?: string;
  class?: string;
  method?: string;
  params?: { selector?: string; error?: unknown };
  stack?: { file: string; line: number }[];
  error?: unknown;
  message?: string;
  messageType?: string;
  text?: string;
  sha1?: string;
  attachments?: { name: string; contentType: string; sha1?: string }[];
  snapshot?: Snapshot | Network;
};
type Network = {
  _monotonicTime?: number;
  pageref?: string;
  time?: number;
  request: { url: string; method: string };
  response?: { status?: number; _failureText?: string };
  _failureText?: string;
};

export function validateFilters(args: Filters) {
  const { view, member, call, failed } = args;
  if (streams.includes(view)) {
    const suffix =
      view === 'requests'
        ? '.network'
        : view === 'stacks'
          ? '.stacks'
          : '.trace';
    if (!member.endsWith(suffix))
      throw Error('Select an exact ' + suffix + ' member from --view trace');
  }
  if (call && !['actions', 'snapshots'].includes(view))
    throw Error('--call applies to actions and snapshots');
  if (failed && !['requests', 'actions', 'console'].includes(view))
    throw Error('--failed applies to requests, actions and console');
}
function page(rows: Row[], { match, tail, skip }: Filters) {
  const term = match.toLowerCase();
  if (term)
    rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(term));
  if (tail) rows.reverse();
  const end = skip + 25;
  return {
    matches: rows.length,
    next_skip: end < rows.length ? end : null,
    rows: rows.slice(skip, end),
  };
}
export function traceIndex(entries: Member[], args: Filters) {
  const rows = entries
    .filter((e) => /\.(trace|network|stacks)$/.test(e.name))
    .map((e) => ({ member: e.name, bytes: e.bytes, compressed: e.compressed }));
  return {
    streams: rows.length,
    other_members: entries.length - rows.length,
    ...page(rows, args),
  };
}
function numeric(value: unknown) {
  return typeof value === 'number' && Math.abs(value) < 1e16 ? value : null;
}
function location(file: string, line: number) {
  return { file: clean(file).split('/').at(-1), line: numeric(line) };
}
function message(error: unknown) {
  if (error && typeof error === 'object') {
    const e = error as Row;
    return clean(e.message) || clean(e.name) || 'Recorded error';
  }
  return clean(error) || 'Recorded error';
}
function resource(name?: string) {
  return name &&
    /^[a-zA-Z0-9@_.-]{1,150}$/.test(name) &&
    name !== '.' &&
    name !== '..'
    ? 'resources/' + name
    : null;
}
function action(calls: Map<string, Row>, e: TraceEvent, filter: string) {
  const id = clean(e.callId);
  if (!id || (filter && filter !== id)) return;
  const row: Row = calls.get(id) ?? { id, state: 'incomplete' };
  calls.set(id, row);
  if (e.type === 'before') {
    row.start_ms = numeric(e.startTime);
    row.action =
      clean(e.title || e.apiName) ||
      [clean(e.class), clean(e.method)].filter(Boolean).join('.');
    if (e.stepId && e.stepId !== id) row.step = clean(e.stepId);
    if (e.pageId) row.page = clean(e.pageId);
    if (e.params?.selector) row.selector = clean(e.params.selector);
    const top = e.stack?.[0];
    if (top) row.source = location(top.file, top.line);
  } else if (e.type === 'after') {
    const end = numeric(e.endTime);
    row.end_ms = end;
    if (typeof row.start_ms === 'number' && end !== null && end >= row.start_ms)
      row.duration_ms = Math.round((end - row.start_ms) * 1000) / 1000;
    row.state = e.error == null ? 'completed' : 'failed';
    if (e.error != null) row.error = message(e.error);
  } else if (filter) {
    const log = (row.log ??= []) as string[];
    log.push(clean(e.message));
    if (log.length > 20) log.shift();
    row.log_count = Number(row.log_count ?? 0) + 1;
  }
}
function request(s: Network) {
  const status = numeric(s.response?.status);
  const error = s.response?._failureText || s._failureText;
  const url = URL.parse(s.request.url);
  return {
    ms: numeric(s._monotonicTime),
    page: clean(s.pageref),
    duration_ms: numeric(s.time),
    method: clean(s.request.method),
    path:
      url && ['http:', 'https:'].includes(url.protocol)
        ? clean(url.pathname)
        : '[omitted]',
    status,
    failed: !!error || (status !== null && (status <= 0 || status >= 400)),
    error: clean(error),
  };
}

// Playwright's [[framesBack, nodeIndex]] references index concrete nodes in
// postorder, separately for each frame. Never render the recorded HTML.
function indexNode(node: DomNode, nodes: DomNode[]) {
  if (typeof node !== 'string') {
    if (typeof node[0] !== 'string') return;
    for (const child of node.slice(2) as DomNode[]) indexNode(child, nodes);
  }
  nodes.push(node);
}
function excerpt(root: DomNode, frames: DomNode[][]) {
  const parts: string[] = [];
  let remaining = 12000,
    partial = false;
  function visit(node: DomNode, index: number) {
    if (--remaining < 0 || parts.length >= 50) {
      partial = true;
      return;
    }
    if (typeof node === 'string') {
      const value = clean(node);
      if (value) parts.push(value.slice(0, 120));
      if (value.length > 120) partial = true;
    } else if (Array.isArray(node[0])) {
      const [back, slot] = node[0];
      const target = frames[index - back]?.[slot];
      if (
        back > 0 &&
        Number.isInteger(back) &&
        Number.isInteger(slot) &&
        target !== undefined
      )
        visit(target, index - back);
      else partial = true;
    } else if (
      ![
        'HEAD',
        'SCRIPT',
        'STYLE',
        'NOSCRIPT',
        'INPUT',
        'TEXTAREA',
        'TEMPLATE',
      ].includes(node[0].toUpperCase())
    ) {
      for (const child of node.slice(2) as DomNode[]) {
        if (remaining <= 0 || parts.length >= 50) {
          partial = true;
          break;
        }
        visit(child, index);
      }
    }
  }
  visit(root, frames.length - 1);
  return { dom_text: parts, partial };
}
function snapshot(rows: Row[], history: Frames, s: Snapshot, call: string) {
  const frames = history.get(s.frameId) ?? [];
  if (call) {
    const nodes: DomNode[] = [];
    indexNode(s.html, nodes);
    frames.push(nodes);
    history.set(s.frameId, frames);
    if (s.callId !== call) return;
  }
  rows.push({
    id: clean(s.callId),
    name: clean(s.snapshotName),
    ms: numeric(s.timestamp),
    page: clean(s.pageId),
    main_frame: s.isMainFrame === true,
    ...(call ? excerpt(s.html, frames) : {}),
  });
}

export function inspectTrace(data: Buffer, args: Filters) {
  const { view, failed, call } = args;
  const raw = data.toString();
  if (view === 'stacks') {
    const { files, stacks } = JSON.parse(raw) as {
      files: string[];
      stacks: [number, [number, number, number, string][]][];
    };
    return page(
      stacks.map(([id, frames]) => ({
        id: 'call@' + numeric(id),
        source: frames.slice(0, 4).map(([i, line]) => location(files[i], line)),
      })),
      args,
    );
  }
  const counts = new Map<string, number>(),
    calls = new Map<string, Row>(),
    history: Frames = new Map();
  const rows: Row[] = [];
  let context: Row = {};
  const lines = raw.split('\n', 100002);
  if (lines.length > 100001 || lines[100000])
    throw Error('Too many trace events');
  for (const line of lines) {
    if (!line.trim()) continue;
    const e: TraceEvent = JSON.parse(line);
    const kind = clean(e.type);
    if (!kind) throw Error('Malformed trace event');
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (kind === 'context-options')
      context = { version: numeric(e.version), origin: clean(e.origin) };
    else if (
      (view === 'actions' || view === 'errors') &&
      ['before', 'after', 'log'].includes(kind)
    )
      action(calls, e, call);
    else if (
      (view === 'errors' || view === 'console') &&
      kind === 'event' &&
      e.method === 'pageError'
    ) {
      rows.push({
        ms: numeric(e.time),
        page: clean(e.pageId),
        level: 'pageError',
        error: message(e.params?.error),
      });
    } else if (view === 'errors' && kind === 'error')
      rows.push({ error: message(e) });
    else if (
      view === 'console' &&
      ['stdout', 'stderr', 'console'].includes(kind)
    ) {
      const level = clean(e.messageType || kind);
      if (!failed || ['error', 'stderr', 'assert'].includes(level))
        rows.push({
          ms: numeric(e.time ?? e.timestamp),
          page: clean(e.pageId),
          level,
          text: clean(e.text),
        });
    } else if (view === 'requests' && kind === 'resource-snapshot') {
      const row = request(e.snapshot as Network);
      if (!failed || row.failed) rows.push(row);
    } else if (view === 'frames' && kind === 'screencast-frame') {
      rows.push({
        ms: numeric(e.timestamp),
        page: clean(e.pageId),
        member: resource(e.sha1),
      });
    } else if (view === 'attachments' && kind === 'after') {
      for (const item of e.attachments ?? [])
        rows.push({
          id: clean(e.callId),
          name: clean(item.name),
          type: clean(item.contentType),
          member: resource(item.sha1),
        });
    } else if (view === 'snapshots' && kind === 'frame-snapshot')
      snapshot(rows, history, e.snapshot as Snapshot, call);
  }
  for (const row of calls.values())
    if ((!failed && view !== 'errors') || row.state === 'failed')
      rows.push(row);
  return {
    context,
    events: Object.fromEntries(
      [...counts].sort((a, b) => b[1] - a[1]).slice(0, 30),
    ),
    ...page(rows, args),
  };
}
