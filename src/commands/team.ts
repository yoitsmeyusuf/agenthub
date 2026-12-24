import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import { newRunId } from '../run/store.js';
import { TEAM_ID_RE, appendEvent, channelFile, readEvents, resolveTeam, teamNameOf, teamState, teamsDir, type TeamEvent, type TeamState } from '../team/channel.js';
import { loadTeamFile } from '../team/load.js';
import type { TeamDef, TeamMemberDef } from '../team/define.js';
import { handleRequest, type BrokerDeps } from '../team/mcp.js';

export interface TeamMemberResult {
  agent: string;
  role?: string;
  status: 'succeeded' | 'failed' | 'skipped';
  summary?: string;
}

export interface TeamRunResult {
  teamId: string;
  members: TeamMemberResult[];
  conflicts: Array<{ path: string; agents: string[] }>;
  followUps: string[];
  orchestratorMessages: TeamEvent[];
}

export interface RunTeamDeps {
  spawn?: typeof nodeSpawn;
  /** When true, children are detached and this function returns without waiting. */
  background?: boolean;
  /** CLI entry path; defaults to the current process entry point. */
  cliPath?: string;
  now?: () => number;
}

function childArgs(member: TeamMemberDef, teamId: string, def: TeamDef, runId: string): string[] {
  const args = [process.argv[1] ?? 'agenthub', 'run', member.agent, '--team-id', teamId, '--_runId', runId];
  if (member.role) args.push('--role', member.role);
  if (member.readOnly) args.push('--read-only');
  for (const file of member.files ?? []) args.push('--file', file);
  if (member.timeoutMinutes !== undefined) args.push('--timeout', String(member.timeoutMinutes * 60_000));
  // These are consumed by the run command and copied into each member's RunRecord.
  for (const agentName of def.managed ?? []) args.push('--managed', agentName);
  if (def.maxDepth !== undefined) args.push('--max-depth', String(def.maxDepth));
  args.push(member.task);
  return args;
}

function waitForChild(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once('error', () => finish(1));
    child.once('close', (code) => finish(code ?? 1));
  });
}

function runOne(
  member: TeamMemberDef,
  teamId: string,
  def: TeamDef,
  runId: string,
  cwd: string,
  deps: RunTeamDeps,
): ChildProcess {
  const spawn = deps.spawn ?? nodeSpawn;
  const entry = deps.cliPath ?? process.argv[1] ?? 'agenthub';
  const args = childArgs(member, teamId, def, runId);
  // Child argv[0] is the CLI entry because this is a Node ESM application.
  args[0] = entry;
  const options: SpawnOptions = deps.background
    ? { cwd, detached: true, stdio: 'ignore' }
    : { cwd, stdio: 'inherit' };
  return spawn(process.execPath, args, options);
}

function findConflicts(events: TeamEvent[]): Array<{ path: string; agents: string[] }> {
  const active = new Map<string, Map<string, string>>();
  const conflicts = new Map<string, Set<string>>();
  const normalizePath = (path: string) => path.replace(/^(?:\.\/)+/, '');

  for (const event of events) {
    if (event.kind === 'claim') {
      for (const rawPath of event.paths ?? []) {
        const path = normalizePath(rawPath);
        const holders = active.get(path) ?? new Map<string, string>();
        holders.set(event.runId, event.agent);
        active.set(path, holders);
        if (holders.size > 1) {
          const agents = conflicts.get(path) ?? new Set<string>();
          for (const agent of holders.values()) agents.add(agent);
          conflicts.set(path, agents);
        }
      }
    } else if (event.kind === 'release') {
      for (const rawPath of event.paths ?? []) active.get(normalizePath(rawPath))?.delete(event.runId);
    } else if (event.kind === 'left') {
      for (const holders of active.values()) holders.delete(event.runId);
    }
  }

  return [...conflicts.entries()]
    .map(([path, agents]) => ({ path, agents: [...agents].sort() }));
}

function summarizeTeam(teamId: string, state: TeamState, members: TeamMemberDef[], runIds: string[], exits: number[]): TeamRunResult {
  const results = members.map((member, index): TeamMemberResult => {
    const runId = runIds[index]!;
    const joined = state.members.find((m) => m.runId === runId);
    const done = state.events.filter((e) => e.kind === 'done' && e.runId === runId).at(-1);
    const code = exits[index];
    const status = code === 3 ? 'skipped' : code === 0 ? 'succeeded' : 'failed';
    return { agent: member.agent, role: member.role, status, summary: done?.summary ?? joined?.done };
  });
  const conflicts = findConflicts(state.events);
  const followUps = state.events
    .filter((e) => e.kind === 'done')
    .flatMap((e) => e.followUps ?? []);
  const orchestratorMessages = state.events.filter((e) => e.kind === 'message' && e.to === 'orchestrator');
  return { teamId, members: results, conflicts, followUps, orchestratorMessages };
}

/** Resolve and start every member as a separate `agenthub run` process. */
export async function runTeam(def: TeamDef, cwd: string, deps: RunTeamDeps = {}): Promise<TeamRunResult> {
  const teamId = resolveTeam(cwd, def.name, { forceNew: true, now: deps.now?.() });
  const runIds = def.members.map(() => newRunId());
  const children = def.members.map((member, index) => runOne(member, teamId, def, runIds[index]!, cwd, deps));
  if (deps.background) {
    for (const child of children) child.unref?.();
    return { teamId, members: def.members.map((m) => ({ agent: m.agent, role: m.role, status: 'succeeded' })), conflicts: [], followUps: [], orchestratorMessages: [] };
  }
  const exits = await Promise.all(children.map(waitForChild));
  return summarizeTeam(teamId, teamState(cwd, teamId), def.members, runIds, exits);
}

function latestTeamId(cwd: string, value: string): string {
  if (TEAM_ID_RE.test(value) && existsSync(channelFile(cwd, value))) return value;
  const dir = teamsDir(cwd);
  if (existsSync(dir)) {
    const matches = readdirSync(dir)
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => basename(file, '.jsonl'))
      .filter((id) => teamNameOf(id) === value)
      .sort();
    const latest = matches.at(-1);
    if (latest) return latest;
  }
  throw new Error(`unknown team "${value}"`);
}

function eventLine(event: TeamEvent): string {
  const time = new Date(event.ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const detail = event.text ?? event.summary ?? event.action ?? event.paths?.join(', ') ?? '';
  const recipient = event.kind === 'message' ? ` → ${event.to ?? 'all'}:` : '';
  return `${time} ${event.agent} ${event.kind}${recipient}${detail ? ` ${detail}` : ''}`;
}

function formatStatus(teamId: string, state: TeamState): string {
  const lines = [`Team ${teamId}`, 'Members:'];
  for (const member of state.members) {
    const role = member.role ? ` (${member.role})` : '';
    const status = member.leftAt ? member.status ?? 'left' : 'active';
    lines.push(`  ${member.agent}${role} · ${status}${member.done ? ` · ${member.done}` : ''}`);
  }
  lines.push('Active claims:');
  for (const claim of state.claims) lines.push(`  ${claim.agent} · ${claim.path}${claim.note ? ` · ${claim.note}` : ''}`);
  lines.push('Recent messages:');
  for (const event of state.events.filter((e) => e.kind === 'message').slice(-20)) lines.push(`  ${eventLine(event)}`);
  lines.push('Orchestrator messages:');
  for (const event of state.events.filter((e) => e.kind === 'message' && e.to === 'orchestrator')) lines.push(`  ${eventLine(event)}`);
  return lines.join('\n');
}

function reportRun(result: TeamRunResult): void {
  console.log(`Team ${result.teamId}`);
  for (const member of result.members) {
    const role = member.role ? ` (${member.role})` : '';
    console.log(`  ${member.agent}${role}: ${member.status}${member.summary ? ` — ${member.summary}` : ''}`);
  }
  for (const conflict of result.conflicts) console.log(`Conflict ${conflict.path}: ${conflict.agents.join(', ')}`);
  for (const followUp of result.followUps) console.log(`Follow-up: ${followUp}`);
  for (const message of result.orchestratorMessages) console.log(`Orchestrator message: ${message.agent}: ${message.text ?? ''}`);
  process.exitCode = result.members.every((member) => member.status === 'succeeded') ? 0 : 1;
}

function reportError(error: unknown): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}

export function registerTeamCommands(program: Command, brokerDeps: BrokerDeps = {}): void {
  const command = program.command('team').description('Coordinate a team of agents');
  command.command('tool')
    .description('Call a team tool (team_read, team_post, team_claim, team_release, team_step, team_interface_change, team_done, ask_agent)')
    .argument('<name>', 'team tool name')
    .argument('[json]', 'JSON object arguments')
    .option('--run-id <id>', 'team member run id (overrides AGENTHUB_RUN_ID)')
    .action(async (name: string, json: string | undefined, options: { runId?: string }) => {
      let args: Record<string, unknown> = {};
      if (json !== undefined) {
        try {
          const parsed: unknown = JSON.parse(json);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('JSON arguments must be an object');
          }
          args = parsed as Record<string, unknown>;
        } catch (error) {
          console.error(`Invalid JSON arguments: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 2;
          return;
        }
      }
      if (options.runId) args.run_id = options.runId;

      const response = await handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }, brokerDeps) as {
        result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
        error?: { message?: string };
      } | undefined;
      if (response?.error) {
        console.error(response.error.message ?? 'Team tool request failed');
        process.exitCode = 1;
        return;
      }
      const text = response?.result?.content
        ?.filter((item) => item.type === 'text')
        .map((item) => item.text ?? '')
        .join('\n') ?? '';
      if (response?.result?.isError) {
        console.error(text);
        process.exitCode = 1;
      } else if (text) {
        console.log(text);
      }
    });

  command
    .command('run')
    .argument('[file]', 'team definition file', 'agenthub.team.ts')
    .option('--bg', 'start members in the background')
    .action(async (file: string, options: { bg?: boolean }) => {
      try {
        const def = await loadTeamFile(file);
        if (options.bg) {
          const result = await runTeam(def, process.cwd(), { background: true });
          console.log(result.teamId);
        } else {
          reportRun(await runTeam(def, process.cwd()));
        }
      } catch (error) { reportError(error); }
    });

  command.command('status')
    .argument('<teamId|name>', 'team instance id or team name')
    .action((value: string) => {
      try {
        const teamId = latestTeamId(process.cwd(), value);
        console.log(formatStatus(teamId, teamState(process.cwd(), teamId)));
      } catch (error) { reportError(error); }
    });

  command.command('tail')
    .argument('<teamId|name>', 'team instance id or team name')
    .action((value: string) => {
      let id: string;
      try { id = latestTeamId(process.cwd(), value); }
      catch (error) { reportError(error); return; }
      let lastId: string | undefined;
      const printNew = () => {
        for (const event of readEvents(process.cwd(), id, lastId)) {
          console.log(eventLine(event));
          lastId = event.id;
        }
      };
      printNew();
      const timer = setInterval(printNew, 300);
      process.once('SIGINT', () => { clearInterval(timer); process.exitCode = 0; });
    });

  command.command('post')
    .argument('<teamId>', 'team instance id')
    .argument('<text>', 'message text')
    .option('--to <agent>', 'send to a member (default: all)')
    .action((teamId: string, text: string, options: { to?: string }) => {
      try {
        const cwd = process.cwd();
        if (!existsSync(channelFile(cwd, teamId))) throw new Error(`unknown team "${teamId}"`);
        const event = appendEvent(cwd, { teamId, runId: 'orchestrator', agent: 'orchestrator', kind: 'message', text, to: options.to });
        console.log(event.id);
      } catch (error) { reportError(error); }
    });

  command.command('read')
    .argument('<teamId>', 'team instance id')
    .option('--all', 'show all events, not only broadcasts and orchestrator messages')
    .action((teamId: string, options: { all?: boolean }) => {
      try {
        const cwd = process.cwd();
        if (!existsSync(channelFile(cwd, teamId))) throw new Error(`unknown team "${teamId}"`);
        const events = readEvents(cwd, teamId);
        const visible = options.all
          ? events
          : events.filter((event) => event.kind === 'message' && (!event.to || event.to === 'all' || event.to === 'orchestrator'));
        for (const event of visible) console.log(eventLine(event));
      } catch (error) { reportError(error); }
    });
}
