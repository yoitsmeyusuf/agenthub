import type { Command } from 'commander';
import type { Adapter, AgentEvent, Session, Source } from '../model.js';
import { allAdapters } from '../adapters/index.js';
import { readRuns, type RunRecord } from '../run/store.js';
import { WatchApp } from '../ui/WatchApp.js';
import { render } from 'ink';
import React from 'react';

export interface WatchOptions {
  allProjects?: boolean;
  plain?: boolean;
  source?: Source;
  intervalMs?: number;
  teamOnly?: boolean;
}

export interface WatchItem {
  key: string;
  line: string;
  source: Source;
  kind: AgentEvent['kind'];
  body?: string;
  runId?: string;
}

function timeLabel(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 5);
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function quoteTask(task: string): string {
  return JSON.stringify(cleanText(task));
}

function runItem(run: RunRecord): WatchItem {
  const source: Source = run.parentClaudeSession ? 'claude' : 'api';
  const running = run.status === 'running' ? ' ⏳' : '';
  const line = run.parentClaudeSession
    ? `${timeLabel(run.ts)} claude → ${run.agent}  ${quoteTask(run.task)}${running}`
    : `${timeLabel(run.ts)} api ${run.agent} → ${cleanText(run.task)}${running}`;
  return {
    key: `run:${run.runId}:${JSON.stringify(run)}`,
    line,
    source,
    kind: run.parentClaudeSession ? 'delegation' : 'user_msg',
    body: run.task,
    runId: run.runId,
  };
}

/** The `agenthub run` record started by this delegation event: same Claude session,
 * the event's command is an `agenthub run`, and the run began within 30 s after it. */
function matchingRun(event: AgentEvent): RunRecord | undefined {
  if (event.source !== 'claude' || !event.sessionId.startsWith('claude:')) return undefined;
  const hay = event.body ?? event.summary;
  if (!/\bagenthub\s+run\b/.test(hay)) return undefined;
  const nativeId = event.sessionId.slice('claude:'.length);
  return readRuns()
    .filter((run) => run.parentClaudeSession === nativeId && run.ts >= event.ts && run.ts - event.ts <= 30_000)
    .sort((a, b) => a.ts - b.ts)[0];
}

function parseDelegation(event: AgentEvent): { agent: string; task: string } | undefined {
  let input: Record<string, unknown> = {};
  if (event.body) {
    try { input = JSON.parse(event.body) as Record<string, unknown>; } catch { /* use summary below */ }
  }
  const command = typeof input.command === 'string' ? input.command : '';
  if (command) {
    const agentHub = command.match(/agenthub\s+run\s+([\w:.-]+)(?:\s+[^"']*)?\s+["']([^"']+)["']/);
    if (agentHub) return { agent: agentHub[1]!, task: agentHub[2]! };

    const openCode = command.match(/opencode\s+run\b/);
    if (openCode) {
      const agent = command.match(/--agent\s+["']?([^\s"']+)/)?.[1];
      const quoted = [...command.matchAll(/["']([^"']+)["']/g)].at(-1)?.[1];
      if (agent && quoted) return { agent: `opencode:${agent}`, task: quoted };
    }

    if (/\bagy(?:-delegate)?\b/.test(command)) {
      const quoted = [...command.matchAll(/["']([^"']+)["']/g)].at(-1)?.[1];
      if (quoted) return { agent: 'agy', task: quoted };
    }
  }

  const delegated = event.summary.match(/(?:Agent|Task):\s*(.+)/);
  if (delegated) return { agent: 'agent', task: delegated[1]! };
  return undefined;
}

function eventItem(event: AgentEvent, session: Session): WatchItem {
  if (event.kind === 'delegation') {
    const run = matchingRun(event);
    if (run) return runItem(run);
    const delegated = parseDelegation(event);
    if (delegated) {
      return {
        key: `event:${event.sessionId}:${event.ts}:${event.kind}:${event.callId ?? ''}`,
        line: `${timeLabel(event.ts)} claude → ${delegated.agent}  ${quoteTask(delegated.task)}`,
        source: 'claude',
        kind: event.kind,
        body: event.body ?? delegated.task,
      };
    }
  }

  return {
    key: `event:${event.sessionId}:${event.ts}:${event.kind}:${event.callId ?? ''}:${event.summary}`,
    line: `${timeLabel(event.ts)} ${event.source} ${event.actor} → ${event.summary}`,
    source: event.source,
    kind: event.kind,
    body: event.body,
  };
}

function currentWarningCount(adapters: Adapter[]): number {
  return adapters.reduce((total, adapter) => total + adapter.warnings.length, 0);
}

export function startWatch(
  opts: WatchOptions,
  onItem: (item: WatchItem) => void,
  onWarningCount: (count: number) => void = () => undefined,
): () => void {
  const intervalMs = Math.max(10, opts.intervalMs ?? 1000);
  const filter = opts.allProjects ? {} : { project: process.cwd() };
  const adapters = allAdapters();
  const seenEvents = new Set<string>();
  const renderedRuns = new Set<string>();
  const disposers: Array<() => void> = [];
  let stopped = false;
  let warningCount = -1;

  const reportWarnings = () => {
    const count = currentWarningCount(adapters);
    if (count !== warningCount) {
      warningCount = count;
      onWarningCount(count);
    }
  };

  const emit = (item: WatchItem) => {
    if (stopped) return;
    if (seenEvents.has(item.key)) return;
    seenEvents.add(item.key);
    onItem(item);
  };

  const pollRuns = () => {
    if (stopped) return;
    for (const run of readRuns()) {
      if (!opts.allProjects && run.cwd !== process.cwd()) continue;
      const item = runItem(run);
      if (opts.source && item.source !== opts.source) continue;
      if (renderedRuns.has(item.key)) continue;
      renderedRuns.add(item.key);
      emit(item);
    }
    reportWarnings();
  };

  for (const adapter of adapters) {
    // API sessions are backed by runs.jsonl and are emitted from pollRuns so a
    // running record can be updated in place when its final record is appended.
    const stop = adapter.watch(filter, (event, session) => {
      if (adapter.source === 'api') return;
      if (opts.source && event.source !== opts.source) return;
      const item = eventItem(event, session);
      if (item.key.startsWith('run:')) renderedRuns.add(item.key);
      emit(item);
      reportWarnings();
    }, intervalMs);
    disposers.push(stop);
  }

  pollRuns();
  const timer = setInterval(pollRuns, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const stop of disposers) stop();
  };
}

export async function runWatchPlain(
  opts: WatchOptions,
  out: (line: string) => void,
): Promise<() => void> {
  return startWatch(opts, (item) => out(item.line), (count) => out(`[watch] warnings: ${count}`));
}

export function registerWatchCommand(program: import('commander').Command): void {
  program
    .command('watch')
    .option('--all-projects', 'watch sessions from all projects')
    .option('--plain', 'print a plain text stream without Ink')
    .option('--source <source>', 'filter by source (claude, opencode, agy, api)')
    .action(async (opts: WatchOptions) => {
      if (opts.plain) {
        await runWatchPlain(opts, (line) => process.stdout.write(`${line}\n`));
        return;
      }
      render(React.createElement(WatchApp, { opts }));
    });
}
