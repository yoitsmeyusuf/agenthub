import type { Command } from 'commander';
import { summarize } from '../model.js';
import { readRuns, type RunRecord } from '../run/store.js';

export function formatAge(ts: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatStatusTable(runs: RunRecord[], now = Date.now()): string {
  const rows = [
    ['RUN', 'AGENT', 'STATUS', 'AGE', 'TASK'],
    ...runs.slice(0, 20).map((r) => [
      r.runId, r.agent, r.status, formatAge(r.ts, now), summarize(r.task, 60),
    ]),
  ];
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows
    .map((row) => row.map((cell, i) => (i === 4 ? cell : cell.padEnd(widths[i]!))).join('  ').trimEnd())
    .join('\n');
}

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .argument('[runId]', 'run id')
    .action((runId?: string) => {
      const runs = readRuns();
      if (runId) {
        const r = runs.find((x) => x.runId === runId);
        if (!r) {
          console.error(`unknown run "${runId}"`);
          process.exitCode = 2;
          return;
        }
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      const cwd = process.cwd();
      const list = runs
        .filter((r) => r.cwd === cwd)
        .sort((a, b) => b.ts - a.ts);
      console.log(formatStatusTable(list));
    });
}
