import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { getAgent, type AgentDef } from '../agents/registry.js';
import { runAgent as defaultRunAgent } from '../run/run.js';
import { readRuns, type RunRecord } from '../run/store.js';
import {
  appendEvent,
  DEFAULT_CLAIM_TTL_MS,
  readEvents,
  teamNameOf,
  teamState,
  teamsDir,
  type TeamEvent,
} from './channel.js';
import { redactSecrets } from './redact.js';

export interface BrokerDeps {
  now?: () => number;
  runAgent?: typeof defaultRunAgent;
  env?: NodeJS.ProcessEnv;
}

interface ToolResult {
  content: [{ type: 'text'; text: string }];
  isError?: boolean;
}

interface ToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
  };
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAX_READ_BYTES = 8 * 1024;
const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000;
const MAX_ASK_TIMEOUT_MS = 25 * 60_000;
const DEFAULT_ASK_SYNC_MS = 110_000;

const SERVER_VERSION = (() => {
  try {
    const pkg = createRequire(import.meta.url)('../../package.json') as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

function readCursor(cwd: string, teamId: string, runId: string): string | undefined {
  try {
    const cursorFile = join(teamsDir(cwd), `${teamId}.cursors`, runId);
    const cursor = readFileSync(cursorFile, 'utf8').trim();
    return cursor || undefined;
  } catch {
    return undefined;
  }
}

function writeCursor(cwd: string, teamId: string, runId: string, eventId: string): void {
  const cursorDir = join(teamsDir(cwd), `${teamId}.cursors`);
  mkdirSync(cursorDir, { recursive: true, mode: 0o700 });
  chmodSync(cursorDir, 0o700);
  const cursorFile = join(cursorDir, runId);
  writeFileSync(cursorFile, eventId, { encoding: 'utf8', mode: 0o600 });
  chmodSync(cursorFile, 0o600);
}

const RUN_ID_PROP = {
  type: 'string',
  description: 'Caller run_id from the team preamble (optional when AGENTHUB_RUN_ID is set in env)',
};

function buildTools(env: NodeJS.ProcessEnv): ToolSchema[] {
  const req = (...fields: string[]): string[] =>
    env.AGENTHUB_RUN_ID ? fields : ['run_id', ...fields];

  return [
    {
      name: 'team_read',
      description: 'Read current team members, active claims, and new events since your last read (excluding your own).',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          since: { type: 'string', description: 'Optional event id to read events after (overrides saved cursor)' },
        },
        required: req(),
      },
    },
    {
      name: 'team_post',
      description: 'Post a coordination message to the team channel.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          text: { type: 'string', description: 'Message content' },
          to: { type: 'string', description: 'Optional target (agent name, run_id, "orchestrator", or "all")' },
        },
        required: req('text'),
      },
    },
    {
      name: 'team_claim',
      description: 'Record advisory file claims before editing. Returns conflicting active claims by other members or "ok".',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          paths: { type: 'array', items: { type: 'string' }, description: 'File paths to claim' },
          note: { type: 'string', description: 'Optional note about planned changes' },
          ttl_minutes: { type: 'number', description: 'Claim TTL in minutes (default 30)' },
        },
        required: req('paths'),
      },
    },
    {
      name: 'team_release',
      description: 'Release previously claimed file paths.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          paths: { type: 'array', items: { type: 'string' }, description: 'File paths to release' },
        },
        required: req('paths'),
      },
    },
    {
      name: 'team_step',
      description: 'Record a structured progress step in shared team memory.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          action: { type: 'string', description: 'Summary of the step taken' },
          observation: { type: 'string', description: 'Optional outcome or observation' },
          files_changed: { type: 'array', items: { type: 'string' }, description: 'Optional modified file paths' },
        },
        required: req('action'),
      },
    },
    {
      name: 'team_interface_change',
      description: 'Announce a public interface or signature change to teammates.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          symbol: { type: 'string', description: 'Changed symbol or interface name' },
          after: { type: 'string', description: 'New signature or shape' },
          file: { type: 'string', description: 'File containing the symbol' },
          before: { type: 'string', description: 'Optional previous signature or shape' },
        },
        required: req('symbol', 'after', 'file'),
      },
    },
    {
      name: 'team_done',
      description: 'Record completion summary, modified files, and optional follow-ups.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          summary: { type: 'string', description: 'Summary of completed work' },
          files_changed: { type: 'array', items: { type: 'string' }, description: 'Files created or modified' },
          follow_ups: { type: 'array', items: { type: 'string' }, description: 'Optional remaining follow-up items' },
        },
        required: req('summary', 'files_changed'),
      },
    },
    {
      name: 'ask_agent',
      description: 'Delegate a sub-task to another agent in the same team (depth-limited).',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: RUN_ID_PROP,
          agent: { type: 'string', description: 'Target agent name (e.g. opencode:plan, agy:flash, agy:pro)' },
          task: { type: 'string', description: 'Task prompt for the child agent' },
          additional_args: { type: 'object', description: 'Optional structured arguments appended to the task' },
          timeout_minutes: { type: 'number', description: 'Optional child timeout in minutes (default 5, max 25)' },
        },
        required: req('agent', 'task'),
      },
    },
  ];
}

function toolOk(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

function toolError(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function normalizePath(p: string): string {
  return p.replace(/^\.\//, '');
}

function formatHHMM(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

function formatEventLine(e: TeamEvent): string {
  let body: string;
  switch (e.kind) {
    case 'joined':
      body = `${e.role ? `(${e.role}) ` : ''}${e.text ?? ''}`.trim() || 'joined';
      break;
    case 'left':
      body = e.status ?? 'left';
      break;
    case 'message':
      body = `${e.to ? `[to ${e.to}] ` : ''}${e.text ?? ''}`;
      break;
    case 'claim':
      body = `${(e.paths ?? []).join(', ')}${e.text ? ` (${e.text})` : ''}`;
      break;
    case 'release':
      body = (e.paths ?? []).join(', ');
      break;
    case 'step':
      body = `${e.action ?? ''}${e.observation ? ` — ${e.observation}` : ''}${e.filesChanged?.length ? ` [${e.filesChanged.join(', ')}]` : ''}`;
      break;
    case 'interface_change':
      body = `${e.symbol ?? ''} (${e.file ?? ''}): ${e.before ? `${e.before} -> ` : ''}${e.after ?? ''}`;
      break;
    case 'done':
      body = `${e.summary ?? ''}${e.filesChanged?.length ? ` [${e.filesChanged.join(', ')}]` : ''}${e.followUps?.length ? ` follow-ups: ${e.followUps.join('; ')}` : ''}`;
      break;
    case 'ask':
      body = `${e.to ? `-> ${e.to}: ` : ''}${e.text ?? ''}`;
      break;
    case 'answer':
      body = e.text ?? '';
      break;
  }
  return `${formatHHMM(e.ts)} ${e.agent} ${e.kind}: ${oneLine(body)}`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo--;
  }
  return text.slice(0, lo);
}

function buildReadOutput(prefix: string, eventLines: string[]): string {
  if (eventLines.length === 0) {
    return truncateUtf8(`${prefix}\n(none)`, MAX_READ_BYTES);
  }
  const kept = [...eventLines];
  let omitted = 0;
  const render = (): string => {
    const lines = omitted > 0 ? [`(${omitted} older events omitted)`, ...kept] : kept;
    return `${prefix}\n${lines.join('\n')}`;
  };
  let out = render();
  while (Buffer.byteLength(out, 'utf8') > MAX_READ_BYTES && kept.length > 0) {
    kept.shift();
    omitted++;
    out = render();
  }
  return truncateUtf8(out, MAX_READ_BYTES);
}

function isReadOnlyAgent(def: AgentDef): boolean {
  if (def.type === 'openai-compatible' || def.type === 'anthropic') return true;
  if (def.type === 'opencode') return def.opencodeAgent === 'plan';
  if (def.type === 'agy') return def.agyMode === 'read-only';
  return false;
}

function resolveCaller(
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): { ok: true; runId: string; run: RunRecord; cwd: string; teamId: string } | { ok: false; error: string } {
  const envId = env.AGENTHUB_RUN_ID?.trim();
  const argId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
  if (env.AGENTHUB_RUN_ID !== undefined && argId && argId !== (envId ?? '')) {
    return { ok: false, error: 'run_id mismatch' };
  }
  const rawId = env.AGENTHUB_RUN_ID !== undefined ? (envId ?? '') : argId;
  if (!rawId) {
    return { ok: false, error: 'missing run_id (pass run_id or set AGENTHUB_RUN_ID)' };
  }

  // readRuns collapses the append-only log to the latest record for each runId.
  const run = readRuns().find((r) => r.runId === rawId);
  if (!run) {
    return { ok: false, error: `unknown run_id "${rawId}" (not started with agenthub run --team)` };
  }
  if (run.status !== 'running') {
    return { ok: false, error: `run "${rawId}" is not running` };
  }
  if (!run.team) {
    return { ok: false, error: `unknown run_id "${rawId}" (not started with agenthub run --team)` };
  }
  return { ok: true, runId: rawId, run, cwd: run.cwd, teamId: run.team };
}

function hasAskInFlight(events: TeamEvent[], runId: string): boolean {
  const asks = new Set<string>();
  const answers = new Set<string>();
  let legacyInFlight = 0;
  for (const event of events) {
    const askId = (event as TeamEvent & { askId?: unknown }).askId;
    if (event.kind === 'ask' && event.runId === runId) {
      if (typeof askId === 'string' && askId) asks.add(askId);
      else legacyInFlight++;
    } else if (event.kind === 'answer') {
      if (typeof askId === 'string' && askId) answers.add(askId);
      else if (event.runId === runId && legacyInFlight > 0) legacyInFlight--;
    }
  }
  return [...asks].some((askId) => !answers.has(askId)) || legacyInFlight > 0;
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  deps: BrokerDeps,
): Promise<ToolResult> {
  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? Date.now;
  const knownTools = new Set([
    'team_read', 'team_post', 'team_claim', 'team_release',
    'team_step', 'team_interface_change', 'team_done', 'ask_agent',
  ]);
  if (!knownTools.has(name)) {
    return toolError(`unknown tool "${name}"`);
  }

  const caller = resolveCaller(args, env);
  if (!caller.ok) return toolError(caller.error);
  const { runId, run, cwd, teamId } = caller;
  const now = nowFn();

  switch (name) {
    case 'team_read': {
      const explicitSince = typeof args.since === 'string' && args.since.trim() ? args.since.trim() : undefined;
      const sinceId = explicitSince ?? readCursor(cwd, teamId, runId);

      const state = teamState(cwd, teamId, now);
      const newEvents = readEvents(cwd, teamId, sinceId);
      const lastEvent = newEvents.at(-1) ?? (!sinceId ? state.events.at(-1) : undefined);
      if (lastEvent) writeCursor(cwd, teamId, runId, lastEvent.id);

      const ownAskIds = new Set(state.events
        .filter((e) => e.kind === 'ask' && e.runId === runId)
        .map((e) => (e as TeamEvent & { askId?: string }).askId)
        .filter((askId): askId is string => Boolean(askId)));
      const visibleEvents = newEvents.filter((e) => {
        const ownAnswer = e.kind === 'answer' && (
          e.to === run.agent || ownAskIds.has((e as TeamEvent & { askId?: string }).askId ?? '')
        );
        return e.runId !== runId || ownAnswer;
      });

      const memberLines = state.members.length
        ? state.members.map((m) => {
            const status = m.leftAt ? (m.status ?? 'left') : 'active';
            const role = m.role ? ` (${oneLine(m.role)})` : '';
            const step = m.lastStep ? ` · step: ${oneLine(m.lastStep).slice(0, 120)}` : '';
            const done = m.done ? ` · done: ${oneLine(m.done).slice(0, 120)}` : '';
            return `- ${m.agent}${m.runId === runId ? ` [${m.runId}]` : ''}${role}: ${status}${step}${done}`;
          })
        : ['(none)'];

      const claimLines = state.claims.length
        ? state.claims.map((c) => `- ${c.path} — ${c.agent}${c.runId === runId ? ` [${c.runId}]` : ''}${c.note ? ` (${oneLine(c.note)})` : ''}`)
        : ['(none)'];

      const prefix = [
        `Team: ${teamId}`,
        'Members:',
        ...memberLines,
        'Active claims:',
        ...claimLines,
        'Events:',
      ].join('\n');

      const eventLines = visibleEvents.map(formatEventLine);
      return toolOk(buildReadOutput(prefix, eventLines));
    }

    case 'team_post': {
      if (typeof args.text !== 'string' || !args.text.trim()) {
        return toolError('team_post requires a non-empty "text" string');
      }
      const to = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined;
      const ev = appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'message',
        text: args.text,
        ...(to ? { to } : {}),
        ts: now,
      });
      return toolOk(ev.id);
    }

    case 'team_claim': {
      const paths = asStringArray(args.paths);
      if (!paths || paths.length === 0) {
        return toolError('team_claim requires a non-empty "paths" string array');
      }
      const note = typeof args.note === 'string' && args.note.trim() ? args.note : undefined;
      const ttlMin = typeof args.ttl_minutes === 'number' && Number.isFinite(args.ttl_minutes) && args.ttl_minutes > 0
        ? args.ttl_minutes
        : undefined;
      const ttlMs = ttlMin !== undefined ? Math.round(ttlMin * 60_000) : DEFAULT_CLAIM_TTL_MS;

      const wanted = new Set(paths.map(normalizePath));
      const state = teamState(cwd, teamId, now);
      const conflicts = state.claims.filter(
        (c) => c.runId !== runId && wanted.has(normalizePath(c.path)),
      );

      appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'claim',
        paths,
        ...(note ? { text: note } : {}),
        ttlMs,
        ts: now,
      });

      if (conflicts.length > 0) {
        const lines = conflicts.map(
          (c) => `conflict: ${c.path} is claimed by ${c.agent} (${c.runId})${c.note ? ` — ${oneLine(c.note)}` : ''}`,
        );
        return toolOk(lines.join('\n'));
      }
      return toolOk('ok');
    }

    case 'team_release': {
      const paths = asStringArray(args.paths);
      if (!paths || paths.length === 0) {
        return toolError('team_release requires a non-empty "paths" string array');
      }
      appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'release',
        paths, ts: now,
      });
      return toolOk('ok');
    }

    case 'team_step': {
      if (typeof args.action !== 'string' || !args.action.trim()) {
        return toolError('team_step requires a non-empty "action" string');
      }
      const observation = typeof args.observation === 'string' && args.observation.trim()
        ? args.observation
        : undefined;
      let filesChanged: string[] | undefined;
      if (args.files_changed !== undefined) {
        filesChanged = asStringArray(args.files_changed);
        if (!filesChanged) return toolError('team_step "files_changed" must be a string array');
      }
      const stepCount = readEvents(cwd, teamId).filter((e) => e.kind === 'step' && e.runId === runId).length;
      appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'step',
        n: stepCount + 1,
        action: args.action,
        ...(observation ? { observation } : {}),
        ...(filesChanged?.length ? { filesChanged } : {}),
        ts: now,
      });
      return toolOk('ok');
    }

    case 'team_interface_change': {
      if (typeof args.symbol !== 'string' || !args.symbol.trim()) {
        return toolError('team_interface_change requires a non-empty "symbol" string');
      }
      if (typeof args.after !== 'string' || !args.after.trim()) {
        return toolError('team_interface_change requires a non-empty "after" string');
      }
      if (typeof args.file !== 'string' || !args.file.trim()) {
        return toolError('team_interface_change requires a non-empty "file" string');
      }
      const before = typeof args.before === 'string' ? args.before : undefined;
      appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'interface_change',
        symbol: args.symbol,
        after: args.after,
        file: args.file,
        ...(before !== undefined ? { before } : {}),
        ts: now,
      });
      return toolOk('ok');
    }

    case 'team_done': {
      if (typeof args.summary !== 'string' || !args.summary.trim()) {
        return toolError('team_done requires a non-empty "summary" string');
      }
      let filesChanged: string[] = [];
      if (args.files_changed !== undefined) {
        const parsed = asStringArray(args.files_changed);
        if (!parsed) return toolError('team_done "files_changed" must be a string array');
        filesChanged = parsed;
      }
      let followUps: string[] | undefined;
      if (args.follow_ups !== undefined) {
        followUps = asStringArray(args.follow_ups);
        if (!followUps) return toolError('team_done "follow_ups" must be a string array');
      }
      appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'done',
        summary: args.summary,
        filesChanged,
        ...(followUps?.length ? { followUps } : {}),
        ts: now,
      });
      return toolOk('ok');
    }

    case 'ask_agent': {
      if (typeof args.agent !== 'string' || !args.agent.trim()) {
        return toolError('ask_agent requires a non-empty "agent" string');
      }
      if (typeof args.task !== 'string' || !args.task.trim()) {
        return toolError('ask_agent requires a non-empty "task" string');
      }
      const targetAgent = args.agent.trim();
      const task = args.task;
      if (hasAskInFlight(readEvents(cwd, teamId), runId)) {
        return toolError(`run "${runId}" already has an ask_agent call in flight`);
      }

      const depth = run.depth ?? 0;
      const maxDepth = run.maxDepth ?? DEFAULT_MAX_DEPTH;
      if (depth + 1 > maxDepth) {
        return toolError(`max depth ${maxDepth} reached`);
      }

      const agentDef = getAgent(targetAgent, cwd);
      if (!agentDef || agentDef.disabled) {
        return toolError(agentDef ? `agent "${targetAgent}" is disabled` : `unknown agent "${targetAgent}"`);
      }

      if (!isReadOnlyAgent(agentDef) && !(Array.isArray(run.managed) && run.managed.includes(targetAgent))) {
        return toolError(
          `agent "${targetAgent}" is write-capable and not allowed (add it to team "managed" to permit ask_agent)`,
        );
      }

      let fullTask = task;
      if (args.additional_args !== undefined && args.additional_args !== null) {
        fullTask += `\n\nadditional_args:\n${JSON.stringify(args.additional_args, null, 2)}`;
      }

      const rawTimeoutMin = args.timeout_minutes ?? args.ask_timeout_minutes;
      const timeoutMs =
        typeof rawTimeoutMin === 'number' && Number.isFinite(rawTimeoutMin) && rawTimeoutMin > 0
          ? Math.min(MAX_ASK_TIMEOUT_MS, Math.round(rawTimeoutMin * 60_000))
          : DEFAULT_ASK_TIMEOUT_MS;

      const syncMsRaw = env.AGENTHUB_ASK_SYNC_MS ? Number(env.AGENTHUB_ASK_SYNC_MS) : DEFAULT_ASK_SYNC_MS;
      const syncMs = Number.isFinite(syncMsRaw) && syncMsRaw > 0 ? syncMsRaw : DEFAULT_ASK_SYNC_MS;

      const askId = randomUUID();
      appendEvent(cwd, {
        teamId, runId, agent: run.agent, kind: 'ask',
        to: targetAgent, text: task, askId, ts: now,
      } as Parameters<typeof appendEvent>[1]);

      const runAgentFn = deps.runAgent ?? defaultRunAgent;
      const runPromise = runAgentFn({
        agent: targetAgent,
        task: fullTask,
        cwd,
        team: teamNameOf(teamId),
        teamId,
        parentRun: runId,
        depth: depth + 1,
        timeoutMs,
        ...(run.managed ? { managed: run.managed } : {}),
        ...(run.maxDepth !== undefined ? { maxDepth: run.maxDepth } : {}),
      });

      const settledPromise = runPromise.then(
        (res) => {
          appendEvent(cwd, {
            teamId, runId: res.runId || `ask:${askId}`, agent: targetAgent, kind: 'answer',
            to: run.agent, askId,
            ...(res.runId ? { childRunId: res.runId } : {}),
            text: redactSecrets(res.output),
            ts: nowFn(),
          } as Parameters<typeof appendEvent>[1]);
          return { ok: true as const, res };
        },
        (err) => {
          const message = err instanceof Error ? err.message : String(err);
          appendEvent(cwd, {
            teamId, runId: `ask:${askId}`, agent: targetAgent, kind: 'answer',
            to: run.agent, askId,
            text: redactSecrets(`error: ${message}`),
            ts: nowFn(),
          } as Parameters<typeof appendEvent>[1]);
          return { ok: false as const, error: message };
        },
      );

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), syncMs);
        timer.unref?.();
      });

      const winner = await Promise.race([settledPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);

      if (winner === 'timeout') {
        const child = readRuns()
          .filter((r) => r.parentRun === runId && r.team === teamId && r.agent === targetAgent)
          .at(-1);
        return toolOk(JSON.stringify({ pending: true, child_run_id: child?.runId ?? null }));
      }

      if (!winner.ok) {
        return toolError(winner.error);
      }

      const { res } = winner;
      if (res.exitCode === 3) {
        return toolError(redactSecrets(res.output || `limit reached for "${targetAgent}"`));
      }
      if (res.exitCode !== 0) {
        return toolError(redactSecrets(res.output || `agent "${targetAgent}" failed (exit ${res.exitCode})`));
      }
      return toolOk(redactSecrets(res.output));
    }

    default:
      return toolError(`unknown tool "${name}"`);
  }
}

export async function handleRequest(msg: unknown, deps: BrokerDeps = {}): Promise<object | undefined> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const req = msg as Record<string, unknown>;
  const hasId = 'id' in req && req.id !== undefined;
  const id = hasId ? (req.id as string | number | null) : undefined;
  const method = typeof req.method === 'string' ? req.method : undefined;

  if (!hasId) {
    // Notifications do not receive a JSON-RPC response.
    return undefined;
  }

  if (!method) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const params =
    req.params && typeof req.params === 'object' && !Array.isArray(req.params)
      ? (req.params as Record<string, unknown>)
      : {};
  const env = deps.env ?? process.env;

  switch (method) {
    case 'initialize': {
      const protocolVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'agenthub', version: SERVER_VERSION },
        },
      };
    }

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };

    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: buildTools(env) } };

    case 'tools/call': {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await handleToolCall(toolName, toolArgs, deps);
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { jsonrpc: '2.0', id, result: toolError(message) };
      }
    }

    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

export function serveStdio(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  deps?: BrokerDeps,
): void {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const processLine = (raw: string): void => {
    const line = raw.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      output.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n',
      );
      return;
    }

    void handleRequest(parsed, deps)
      .then((res) => {
        if (res !== undefined) {
          output.write(JSON.stringify(res) + '\n');
        }
      })
      .catch((err) => {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'id' in parsed) {
          const id = (parsed as { id?: unknown }).id;
          if (id !== undefined) {
            output.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              }) + '\n',
            );
          }
        }
      });
  };

  input.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      processLine(line);
      nl = buffer.indexOf('\n');
    }
  });

  input.on('end', () => {
    buffer += decoder.end();
    if (buffer.trim()) {
      const rest = buffer;
      buffer = '';
      processLine(rest);
    }
  });
}
