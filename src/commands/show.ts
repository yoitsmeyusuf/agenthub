import type { Command } from 'commander';
import { allAdapters, collectSessions } from '../adapters/index.js';
import { buildTree, type TreeNode } from '../linker.js';
import type { AgentEvent, Session, Source } from '../model.js';
import { parseSince, renderTree } from '../ui/render.js';

export interface ShowOptions {
  json?: boolean;
  color?: boolean;
  claudeTools?: boolean;
  since?: string;
  allProjects?: boolean;
}

export interface ShowIO {
  stdout?: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  stderr?: NodeJS.WritableStream;
  now?: number;
}

export function findMatchingSessions(sessions: Session[], id: string): Session[] {
  const q = id.trim();
  if (!q) return [];
  const exact = sessions.filter((s) => s.id === q || s.nativeId === q);
  if (exact.length > 0) return exact;
  const nativePrefix = sessions.filter((s) => s.nativeId.startsWith(q));
  if (nativePrefix.length > 0) return nativePrefix;
  return sessions.filter((s) => s.id.startsWith(q));
}

export function findTreeNode(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.session.id === id) return node;
    const found = findTreeNode(node.children, id);
    if (found) return found;
  }
  return undefined;
}

export async function showSession(id: string, opts: ShowOptions = {}, io: ShowIO = {}): Promise<string> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  const since = opts.since ? parseSince(opts.since, io.now ?? Date.now()) : undefined;
  if (opts.since && since === undefined) {
    throw new Error(`invalid --since "${opts.since}" (use 30m, 6h, 1d)`);
  }

  const adapters = allAdapters();
  const { sessions, warnings } = await collectSessions({ since }, adapters);

  for (const w of warnings) stderr.write(w + '\n');

  let matches = findMatchingSessions(sessions, id);
  // A parent and its own subagents share the id prefix: prefer the single parent.
  if (matches.length > 1) {
    const roots = matches.filter((m) => !matches.some((o) => o !== m && m.parentId === o.id));
    if (roots.length === 1 && matches.every((m) => m === roots[0] || m.parentId === roots[0]!.id)) matches = roots;
  }
  if (matches.length === 0) {
    stderr.write(`session not found: ${id}\n`);
    process.exitCode = 2;
    return '';
  }
  if (matches.length > 1) {
    stderr.write(`ambiguous id "${id}" (${matches.length} matches): ${matches.slice(0, 5).map((s) => s.id).join(', ')}\n`);
    process.exitCode = 2;
    return '';
  }

  const bySource = new Map<Source, (sid: string) => Promise<AgentEvent[]>>(
    adapters.map((a) => [a.source, (sid) => a.readEvents(sid)]),
  );
  const eventsOf = (sid: string): Promise<AgentEvent[]> => {
    const src = sid.split(':')[0] as Source;
    return bySource.get(src)?.(sid) ?? Promise.resolve([]);
  };

  const roots = await buildTree(sessions, eventsOf);
  const selected = findTreeNode(roots, matches[0]!.id) ?? {
    session: matches[0]!,
    children: [],
  };

  if (opts.json) {
    return JSON.stringify(selected, null, 2);
  }

  return renderTree([selected], eventsOf, {
    color: opts.color !== false && Boolean(stdout.isTTY),
    width: stdout.columns && stdout.columns > 0 ? stdout.columns : 100,
    claudeTools: opts.claudeTools !== false,
  });
}

export function registerShowCommand(program: Command): void {
  program
    .command('show')
    .argument('<id>', 'session id or unique prefix of native id')
    .option('--json', 'print the tree as JSON')
    .option('--no-color', 'disable ANSI colors')
    .option('--no-claude-tools', 'hide Claude own tool calls')
    .option('--since <duration>', 'time window (30m, 6h, 1d)')
    .option('--all-projects', 'search sessions from all projects')
    .action(async (id: string, opts: ShowOptions) => {
      const out = await showSession(id, opts);
      if (out) process.stdout.write(out.endsWith('\n') ? out : out + '\n');
    });
}
