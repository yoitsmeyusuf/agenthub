import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentDef } from '../agents/registry.js';
import { loadAgents } from '../agents/registry.js';
import { runsFile } from '../paths.js';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'rejected';

export interface RunRecord {
  runId: string;
  ts: number;
  cwd: string;
  agent: string;
  agentType: AgentDef['type'];
  parentClaudeSession?: string;
  parentLink: 'exact' | 'inferred' | 'none';
  task: string;
  status: RunStatus;
  /** PID of the agenthub process responsible for a running record. */
  pid?: number;
  exitCode?: number;
  endedAt?: number;
  childSource?: 'opencode' | 'agy';
  childSessionId?: string;
  continueOf?: string;
  outputFile?: string;
  eventsFile?: string;
  tokens?: { input: number; output: number };
  error?: string;
  /** Team instance id (`<name>-<yyyymmddHHMM>`) when started with --team. */
  team?: string;
  /** ask_agent nesting depth (0 = started by the orchestrator). */
  depth?: number;
  /** runId of the run whose ask_agent call started this one. */
  parentRun?: string;
  /** Agents this run may call with ask_agent (from the team file). */
  managed?: string[];
  /** Max ask_agent depth for the team (default 2). */
  maxDepth?: number;
  role?: string;
}

const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

export function isStale(
  r: RunRecord,
  now = Date.now(),
  alive: (pid: number) => boolean = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  },
): boolean {
  if (r.status !== 'running') return false;
  if (r.pid !== undefined) return !alive(r.pid);
  return now - r.ts > STALE_AFTER_MS;
}

export function newRunId(): string {
  const d = new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const random = Math.random().toString(36).slice(2, 6).padEnd(4, '0').slice(0, 4);
  return `run_${yyyy}${mm}${dd}${hh}${mi}${ss}${random}`;
}

export function appendRun(r: RunRecord): void {
  const file = runsFile();
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(r) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export function readRuns(): RunRecord[] {
  const file = runsFile();
  if (!existsSync(file)) return [];
  const latest = new Map<string, RunRecord>();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<RunRecord>;
      if (!r || typeof r.runId !== 'string' || typeof r.agent !== 'string' || typeof r.task !== 'string' || typeof r.cwd !== 'string' || typeof r.ts !== 'number' || !Number.isFinite(r.ts)) {
        continue;
      }
      if (typeof r.status !== 'string') continue;
      latest.set(r.runId, r as RunRecord);
    } catch {
      // Keep the append-only store resilient to malformed lines.
    }
  }
  return [...latest.values()];
}

export function countRuns(
  agent: AgentDef,
  parentClaudeSession: string | undefined,
  now: number,
  siblingNames?: Set<string>,
): { session: number; day: number } {
  const records = readRuns();
  const names = siblingNames ?? (() => {
    const set = new Set<string>([agent.name]);
    if (agent.group) {
      set.add(agent.group);
      try {
        for (const a of loadAgents()) {
          if (a.name === agent.name || a.group === agent.group) set.add(a.name);
        }
      } catch {
        // ignore registry load issues; fall back to name/group match
      }
    }
    return set;
  })();
  const matches = (r: RunRecord) =>
    r.status !== 'rejected' &&
    (names.has(r.agent) || (agent.group !== undefined && r.agent === agent.group));

  const dayRecords = records.filter(matches).filter((r) => now - r.ts <= 24 * 60 * 60 * 1000);
  const sessionRecords = parentClaudeSession
    ? records.filter(matches).filter((r) => r.parentClaudeSession === parentClaudeSession)
    : [];

  return { session: sessionRecords.length, day: dayRecords.length };
}
