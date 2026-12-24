import type { Command } from 'commander';
import { createElement } from 'react';
import { render } from 'ink';
import { allAdapters, collectSessions } from '../adapters/index.js';
import { buildTree, type TreeNode } from '../linker.js';
import type { AgentEvent, SessionFilter, Source } from '../model.js';
import { LogApp } from '../ui/LogApp.js';
import { parseSince } from '../ui/render.js';

export interface LogOptions {
  since?: string;
  source?: string[];
  allProjects?: boolean;
  color?: boolean;
}

export interface LogData {
  roots: TreeNode[];
  eventsOf: (id: string) => Promise<AgentEvent[]>;
  warnings: string[];
}

const VALID_SOURCES: Source[] = ['claude', 'opencode', 'agy', 'api', 'team'];

export function parseSources(value?: string | string[]): Source[] | undefined {
  if (!value) return undefined;
  const list = (Array.isArray(value) ? value : [value])
    .flatMap((v) => v.split(','))
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  const sources = list.filter((s): s is Source => VALID_SOURCES.includes(s as Source));
  return sources.length > 0 ? [...new Set(sources)] : undefined;
}

export async function loadLogData(
  opts: LogOptions = {},
  io: { cwd?: string; stderr?: NodeJS.WritableStream; now?: number } = {},
): Promise<LogData> {
  const stderr = io.stderr ?? process.stderr;
  const cwd = io.cwd ?? process.cwd();
  const sinceValue = opts.since ?? '1d';
  const since = parseSince(sinceValue, io.now ?? Date.now());
  if (since === undefined) {
    throw new Error(`invalid --since "${sinceValue}" (use 30m, 6h, 1d)`);
  }

  const sources = parseSources(opts.source);
  const filter: SessionFilter = {
    project: opts.allProjects ? undefined : cwd,
    since,
    sources,
  };
  const adapters = allAdapters(sources);
  const { sessions, warnings } = await collectSessions(filter, adapters);
  for (const w of warnings) stderr.write(w + '\n');

  const bySource = new Map<Source, (sid: string) => Promise<AgentEvent[]>>(
    adapters.map((a) => [a.source, (sid) => a.readEvents(sid)]),
  );
  const eventsOf = (sid: string): Promise<AgentEvent[]> => {
    const src = sid.split(':')[0] as Source;
    return bySource.get(src)?.(sid) ?? Promise.resolve([]);
  };
  const roots = await buildTree(sessions, eventsOf);
  return { roots, eventsOf, warnings };
}

export function registerLogCommand(program: Command): void {
  program
    .command('log')
    .description('geçmiş oturumları ve çağrı ağacını göster')
    .option('--since <duration>', 'zaman aralığı (30m, 6h, 1d)', '1d')
    .option('--source <sources...>', 'kaynak filtresi (claude, opencode, agy, api)')
    .option('--all-projects', 'tüm projelerdeki oturumlar')
    .option('--no-color', 'renkleri kapat')
    .action(async (opts: LogOptions) => {
      const { roots, eventsOf, warnings } = await loadLogData(opts);
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const instance = render(
        createElement(LogApp, {
          roots,
          eventsOf,
          warnings,
          color: opts.color !== false && Boolean(process.stdout.isTTY),
          interactive,
        }),
        { interactive },
      );
      await instance.waitUntilExit();
    });
}
