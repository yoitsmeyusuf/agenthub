import type { Command } from 'commander';
import { summarize } from '../model.js';
import { appendRun, isStale, readRuns, type RunRecord } from '../run/store.js';
import { runAgent, startBackground, type RunOptions } from '../run/run.js';
import { insideAgent } from '../run/guard.js';
import { registerResultCommand } from './result.js';

function formatAge(ts: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function formatLifecycleStatus(runs: RunRecord[], now: number): string {
  const rows = [
    ['RUN', 'AGENT', 'STATUS', 'AGE', 'TASK'],
    ...runs.slice(0, 20).map((r) => [
      r.runId,
      r.agent,
      r.status === 'running' && isStale(r, now) ? 'running (stale)' : r.status,
      formatAge(r.ts, now),
      summarize(r.task, 60),
    ]),
  ];
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows.map((row) => row.map((cell, i) => (i === 4 ? cell : cell.padEnd(widths[i]!))).join('  ').trimEnd()).join('\n');
}

function registerLifecycleStatus(program: Command): void {
  program.command('status')
    .argument('[runId]', 'run id')
    .option('--prune-stale', 'mark stale running records as failed')
    .action((runId?: string, opts?: { pruneStale?: boolean }) => {
      let runs = readRuns();
      const now = Date.now();
      let pruned = 0;
      if (opts?.pruneStale) {
        const candidates = runs.filter((r) =>
          (runId ? r.runId === runId : r.cwd === process.cwd()) && isStale(r, now),
        );
        for (const r of candidates) {
          appendRun({ ...r, status: 'failed', error: 'stale', exitCode: 1, endedAt: now });
        }
        pruned = candidates.length;
        runs = readRuns();
      }
      if (runId) {
        const r = runs.find((x) => x.runId === runId);
        if (!r) {
          console.error(`unknown run "${runId}"`);
          process.exitCode = 2;
          return;
        }
        console.log(JSON.stringify(r, null, 2));
      } else {
        const list = runs.filter((r) => r.cwd === process.cwd()).sort((a, b) => b.ts - a.ts);
        console.log(formatLifecycleStatus(list, now));
      }
      if (opts?.pruneStale) console.log(`pruned ${pruned} stale run(s)`);
    });
}

export function registerRunCommands(program: Command): void {
  program
    .command('run')
    .argument('<agent>', 'agent name')
    .argument('<task>', 'task')
    .option('--read-only', 'force read-only mode')
    .option('--continue <runId>', 'continue a previous run')
    .option('--bg', 'run in background')
    .option('--file <file>', 'append file contents (repeatable)', (value: string, previous: string[] = []) => [...previous, value])
    .option('--timeout <ms>', 'timeout in milliseconds')
    .option('--team <name>', 'join or create a team instance')
    .option('--team-new', 'force creation of a new team instance')
    .option('--team-id <id>', 'join an existing team instance')
    .option('--role <text>', 'role in the team')
    .option('--parent-run <runId>', 'parent run for ask_agent')
    .option('--depth <n>', 'ask_agent nesting depth')
    .option('--managed <agent>', 'agent the team may ask_agent (repeatable)', (value: string, previous: string[] = []) => [...previous, value])
    .option('--max-depth <n>', 'max ask_agent depth for this team member')
    .option('--_runId <runId>', 'internal background run id', '')
    .action(async (agentName: string, task: string, opts: any) => {
      if (!opts._runId) {
        const reason = insideAgent();
        if (reason) {
          console.error(`agenthub: alt ajan içinden agenthub run çağrılamaz (${reason}). Ekipteysen ask_agent kullan.`);
          process.exitCode = 2;
          return;
        }
      }
      const options: RunOptions = {
        agent: agentName,
        task,
        cwd: process.cwd(),
        readOnly: opts.readOnly,
        continueOf: opts.continue,
        background: opts.bg,
        files: opts.file,
        timeoutMs: opts.timeout ? Number(opts.timeout) : undefined,
        team: opts.team,
        teamNew: opts.teamNew,
        teamId: opts.teamId,
        role: opts.role,
        parentRun: opts.parentRun,
        depth: opts.depth !== undefined ? Number(opts.depth) : undefined,
        managed: opts.managed,
        maxDepth: opts.maxDepth !== undefined ? Number(opts.maxDepth) : undefined,
      };
      let result;
      try {
        result = opts.bg && !opts._runId
          ? startBackground(options)
          : await runAgent({ ...options, runId: opts._runId || undefined });
      } catch (err) {
        process.stderr.write(`agenthub: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 2;
        return;
      }
      process.stdout.write(result.output.endsWith('\n') ? result.output : result.output + '\n');
      process.exitCode = result.exitCode;
    });

  registerLifecycleStatus(program);
  registerResultCommand(program);
}
