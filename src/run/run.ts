import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgent, type AgentDef } from '../agents/registry.js';
import { resolveKey } from '../agents/secrets.js';
import { claudeProjectDirName, claudeRoot, runDir as runDirPath } from '../paths.js';
import { appendRun, countRuns, newRunId, readRuns, type RunRecord } from './store.js';
import { appendFileBlocks, buildAgyArgs, buildOpencodeArgs } from './runners.js';
import { appendEvent, channelFile, previousDone, readEvents, resolveTeam, TEAM_NAME_RE, teamNameOf, teamState } from '../team/channel.js';
import { buildPreamble } from '../team/preamble.js';
import { redactSecrets } from '../team/redact.js';

export interface RunOptions {
  agent: string;
  task: string;
  cwd: string;
  readOnly?: boolean;
  continueOf?: string;
  background?: boolean;
  files?: string[];
  timeoutMs?: number;
  runId?: string;
  team?: string;
  teamNew?: boolean;
  teamId?: string;
  role?: string;
  parentRun?: string;
  depth?: number;
  managed?: string[];
  maxDepth?: number;
}

export interface RunResult {
  runId: string;
  exitCode: number;
  output: string;
}

export interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface RunDeps {
  spawn?: typeof import('node:child_process').spawn;
  spawnSync?: typeof import('node:child_process').spawnSync;
  checkAgyMcp?: () => boolean;
  /** Make sure the OpenCode background service runs (models only work through it). */
  ensureOpencodeService?: () => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** Signal source for graceful cancellation; defaults to the current process. */
  signalSource?: SignalSource;
}

export interface RunPreflight {
  agent: AgentDef;
  key?: string;
  parentClaudeSession?: string;
  parentLink: 'exact' | 'inferred' | 'none';
  continueSessionId?: string;
}

export type PreflightResult =
  | { ok: true; ctx: RunPreflight }
  | { ok: false; exitCode: 2 | 3; output: string };

function inferParent(cwd: string): { id?: string; link: 'exact' | 'inferred' | 'none' } {
  const exact = process.env.CLAUDE_CODE_SESSION_ID;
  if (exact) return { id: exact, link: 'exact' };
  const dir = join(claudeRoot(), claudeProjectDirName(cwd));
  if (!existsSync(dir)) return { link: 'none' };
  try {
    const files = readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name));
    let newest: { path: string; mtime: number } | undefined;
    for (const path of files) {
      const mtime = statSync(path).mtimeMs;
      if (!newest || mtime > newest.mtime) newest = { path, mtime };
    }
    if (newest) {
      const name = newest.path.split('/').pop()!;
      return { id: name.slice(0, -'.jsonl'.length), link: 'inferred' };
    }
  } catch {}
  return { link: 'none' };
}

function defaultTimeout(agent: AgentDef, readOnly?: boolean): number {
  if (agent.type === 'agy') return readOnly ? 5 * 60_000 : 25 * 60_000;
  if (agent.type === 'opencode') return agent.opencodeAgent === 'build' && !readOnly ? 25 * 60_000 : 5 * 60_000;
  return 5 * 60_000;
}

function resolveContinueSession(runId?: string): { id?: string; error?: string } {
  if (!runId) return {};
  const prev = readRuns().find((r) => r.runId === runId);
  if (!prev?.childSessionId) {
    return { error: `cannot continue "${runId}": no child session recorded` };
  }
  return { id: prev.childSessionId };
}

function findConversationId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findConversationId(item);
      if (found) return found;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.conversation_id === 'string' && obj.conversation_id) return obj.conversation_id;
  for (const v of Object.values(obj)) {
    const found = findConversationId(v);
    if (found) return found;
  }
  return undefined;
}

function resolveParent(cwd: string, parentRunId?: string): { id?: string; link: 'exact' | 'inferred' | 'none' } {
  if (parentRunId) {
    const parentRun = readRuns().find((r) => r.runId === parentRunId);
    if (parentRun?.parentClaudeSession) {
      return {
        id: parentRun.parentClaudeSession,
        link: parentRun.parentLink === 'none' ? 'exact' : parentRun.parentLink,
      };
    }
  }
  return inferParent(cwd);
}

function opencodeTeamEnv(runId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENTHUB_RUN_ID: runId };
  let config: Record<string, unknown> = {};
  if (process.env.OPENCODE_CONFIG_CONTENT) {
    try {
      const parsed: unknown = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {}
  }
  const cliJs = fileURLToPath(new URL('../cli.js', import.meta.url));
  const mcp = {
    type: 'local',
    command: [process.execPath, cliJs, 'mcp'],
    environment: { AGENTHUB_RUN_ID: runId },
  };
  // OpenCode v2 config shape: mcp.servers.<name> (as written by `opencode mcp add`).
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const oldMcp = isObj(config.mcp) ? config.mcp : {};
  const oldServers = isObj(oldMcp.servers) ? oldMcp.servers : {};
  config = { ...config, mcp: { ...oldMcp, servers: { ...oldServers, agenthub: mcp } } };
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  return env;
}

/**
 * `opencode run` without the background service starts a private server in which
 * no model is available ("Model unavailable"). Start the service if it is not up.
 */
export function ensureOpencodeService(sync: typeof spawnSync = spawnSync): void {
  try {
    const st = sync('opencode', ['service', 'status'], { encoding: 'utf8', timeout: 15000 });
    if (st.status === 0 && /https?:\/\//.test(String(st.stdout ?? ''))) return;
    process.stderr.write('agenthub: OpenCode service not running; starting it (opencode service start)\n');
    sync('opencode', ['service', 'start'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    // opencode missing or failing: the run itself will report the error.
  }
}

interface ChildResult {
  output: string;
  exitCode: number;
  timedOut: boolean;
  childSessionId?: string;
  tokens?: { input: number; output: number };
  sawResult?: boolean;
  rawText?: string;
  parsedResponse?: string;
}

function runChild(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  deps: RunDeps,
  eventsFile: string,
  source: 'opencode' | 'agy',
  env?: NodeJS.ProcessEnv,
  onChild?: (child: ChildProcess, cancel: () => void) => void,
): Promise<ChildResult> {
  const spawner = deps.spawn ?? spawn;
  return new Promise((resolve) => {
    const child = spawner(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) });
    let stdout = '';
    let stderr = '';
    let parsedOutput = '';
    let parsedResponse: string | undefined;
    let pending = '';
    let timedOut = false;
    let failed = false;
    let sawResult = false;
    let childSessionId: string | undefined;
    let tokens: { input: number; output: number } | undefined;

    const processLine = (line: string) => {
      if (!line.trim()) return;
      appendFileSync(eventsFile, line + '\n', 'utf8');
      try {
        const data: unknown = JSON.parse(line);
        if (!data || typeof data !== 'object') return;
        const x = data as Record<string, unknown>;
        if (source === 'opencode') {
          if (typeof x.sessionID === 'string' && x.sessionID) childSessionId ??= x.sessionID;
          if (x.type === 'text') {
            const part = x.part as Record<string, unknown> | undefined;
            if (typeof part?.text === 'string') parsedOutput += part.text;
          } else if (x.type === 'step_finish') {
            const part = x.part as Record<string, unknown> | undefined;
            const t = part?.tokens as Record<string, unknown> | undefined;
            if (t) {
              tokens = {
                input: (tokens?.input ?? 0) + Number(t.input ?? 0),
                output: (tokens?.output ?? 0) + Number(t.output ?? 0),
              };
            }
          }
        } else {
          childSessionId ??= findConversationId(x);
          if (x.event === 'result') {
            sawResult = true;
            const result = x.result as Record<string, unknown> | undefined;
            if (result) {
              if (typeof result.response === 'string') {
                parsedOutput = result.response;
                parsedResponse = result.response;
              }
              const usage = result.usage as Record<string, unknown> | undefined;
              if (usage) {
                tokens = { input: Number(usage.input_tokens ?? 0), output: Number(usage.output_tokens ?? 0) };
              }
              const status = result.status ?? x.status;
              if (status !== undefined && status !== 'SUCCESS') failed = true;
            }
          }
        }
      } catch {}
    };

    const flushPending = () => {
      if (pending) {
        const line = pending;
        pending = '';
        processLine(line);
      }
    };

    let finished = false;
    const finish = (result: ChildResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      flushPending();
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
      finish({ output: parsedOutput || stderr || stdout || 'timeout', exitCode: 1, timedOut: true, childSessionId, tokens, sawResult, rawText: stderr || stdout, parsedResponse });
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = String(chunk);
      stdout += text;
      const lines = (pending + text).split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => { stderr += String(chunk); });
    child.on('error', (err) => {
      finish({ output: err.message || stderr, exitCode: 1, timedOut: false, sawResult, rawText: stderr || stdout, parsedResponse });
    });
    child.on('close', (code) => {
      finish({
        output: parsedOutput || (stderr || stdout),
        exitCode: timedOut || failed ? 1 : (code ?? 1),
        timedOut,
        childSessionId,
        tokens,
        sawResult,
        rawText: stderr || stdout,
        parsedResponse,
      });
    });
    onChild?.(child, () => finish({
      output: parsedOutput || stderr || stdout,
      exitCode: 1,
      timedOut: false,
      childSessionId,
      tokens,
      sawResult,
      rawText: stderr || stdout,
      parsedResponse,
    }));
  });
}

export function preflightRun(o: RunOptions, now: number): PreflightResult {
  const agent = getAgent(o.agent, o.cwd);
  if (!agent || agent.disabled) {
    return { ok: false, exitCode: 2, output: agent ? `agent "${o.agent}" is disabled` : `unknown agent "${o.agent}"` };
  }

  const isApi = agent.type === 'openai-compatible' || agent.type === 'anthropic';
  let key: string | undefined;
  if (isApi) {
    key = resolveKey(agent);
    if (!key) {
      const env = agent.apiKeyEnv ?? 'API_KEY';
      return { ok: false, exitCode: 2, output: `agent "${o.agent}" needs env var ${env} (set it or run: agenthub agent add)` };
    }
  }

  const cont = resolveContinueSession(o.continueOf);
  if (cont.error) return { ok: false, exitCode: 2, output: cont.error };

  if (o.teamId) {
    if (!existsSync(channelFile(o.cwd, o.teamId))) {
      return { ok: false, exitCode: 2, output: `unknown team instance "${o.teamId}"` };
    }
  } else if (o.team) {
    if (!TEAM_NAME_RE.test(o.team)) {
      return { ok: false, exitCode: 2, output: `invalid team name "${o.team}" (use a-z, 0-9, -)` };
    }
  }

  const parent = resolveParent(o.cwd, o.parentRun);
  const counts = countRuns(agent, parent.id, now);
  if (agent.limits.perSession !== undefined && parent.id && counts.session >= agent.limits.perSession) {
    const runId = newRunId();
    appendRun({ runId, ts: now, cwd: o.cwd, agent: o.agent, agentType: agent.type, parentClaudeSession: parent.id, parentLink: parent.link, task: o.task, status: 'rejected', exitCode: 3, endedAt: now });
    return { ok: false, exitCode: 3, output: `limit reached for "${o.agent}": ${counts.session}/${agent.limits.perSession} per session — use another agent` };
  }
  if (agent.limits.perDay !== undefined && counts.day >= agent.limits.perDay) {
    const runId = newRunId();
    appendRun({ runId, ts: now, cwd: o.cwd, agent: o.agent, agentType: agent.type, parentClaudeSession: parent.id, parentLink: parent.link, task: o.task, status: 'rejected', exitCode: 3, endedAt: now });
    return { ok: false, exitCode: 3, output: `limit reached for "${o.agent}": ${counts.day}/${agent.limits.perDay} per day — use another agent` };
  }

  return {
    ok: true,
    ctx: {
      agent,
      key,
      parentClaudeSession: parent.id,
      parentLink: parent.link,
      continueSessionId: cont.id,
    },
  };
}

export function startBackground(
  o: RunOptions,
  deps?: { spawn?: typeof import('node:child_process').spawn; now?: () => number },
): RunResult {
  const now = deps?.now?.() ?? Date.now();
  const pre = preflightRun(o, now);
  if (!pre.ok) return { runId: '', exitCode: pre.exitCode, output: pre.output };
  const ctx = pre.ctx;

  const runId = newRunId();
  const dir = runDirPath(runId);
  mkdirSync(dir, { recursive: true });
  const eventsFile = join(dir, 'events.jsonl');
  const outputFile = join(dir, 'output.txt');
  writeFileSync(eventsFile, '', 'utf8');

  const running: RunRecord = {
    runId, ts: now, cwd: o.cwd, agent: o.agent, agentType: ctx.agent.type,
    parentClaudeSession: ctx.parentClaudeSession, parentLink: ctx.parentLink, task: o.task, status: 'running',
    continueOf: o.continueOf, outputFile, eventsFile,
  };

  const args = [process.argv[1], 'run', o.agent, o.task];
  if (o.readOnly) args.push('--read-only');
  if (o.continueOf) args.push('--continue', o.continueOf);
  for (const file of o.files ?? []) args.push('--file', file);
  if (o.timeoutMs !== undefined) args.push('--timeout', String(o.timeoutMs));
  if (o.team) args.push('--team', o.team);
  if (o.teamNew) args.push('--team-new');
  if (o.teamId) args.push('--team-id', o.teamId);
  if (o.role) args.push('--role', o.role);
  if (o.parentRun) args.push('--parent-run', o.parentRun);
  if (o.depth !== undefined) args.push('--depth', String(o.depth));
  for (const m of o.managed ?? []) args.push('--managed', m);
  if (o.maxDepth !== undefined) args.push('--max-depth', String(o.maxDepth));
  args.push('--_runId', runId);

  const spawner = deps?.spawn ?? spawn;
  const child = spawner(process.execPath, args, { detached: true, stdio: 'ignore', cwd: o.cwd, env: process.env });
  appendRun({ ...running, ...(child.pid !== undefined ? { pid: child.pid } : {}) });
  child.unref?.();
  return { runId, exitCode: 0, output: runId };
}

const RUN_ID_RE = /^run_[A-Za-z0-9]+$/;

export async function runAgent(o: RunOptions, deps: RunDeps = {}): Promise<RunResult> {
  const now = deps.now ? deps.now() : Date.now();
  let startTs = now;
  let agent: AgentDef;
  let key: string | undefined;
  let parent: { id?: string; link: 'exact' | 'inferred' | 'none' };
  let continueSessionId: string | undefined;
  let runId: string;
  let existingHasTeam = false;

  if (o.runId) {
    if (!RUN_ID_RE.test(o.runId)) {
      return { runId: '', exitCode: 2, output: `invalid run id "${o.runId}"` };
    }
    runId = o.runId;
    const found = getAgent(o.agent, o.cwd);
    if (!found || found.disabled) {
      return { runId: '', exitCode: 2, output: found ? `agent "${o.agent}" is disabled` : `unknown agent "${o.agent}"` };
    }
    agent = found;
    const existing = readRuns().find((r) => r.runId === runId);
    existingHasTeam = Boolean(existing?.team);
    parent = existing
      ? { id: existing.parentClaudeSession, link: existing.parentLink }
      : resolveParent(o.cwd, o.parentRun);
    startTs = existing?.ts ?? now;
    const cont = resolveContinueSession(o.continueOf);
    if (cont.error) return { runId: '', exitCode: 2, output: cont.error };
    continueSessionId = cont.id;
    if (agent.type === 'openai-compatible' || agent.type === 'anthropic') {
      key = resolveKey(agent);
      if (!key) {
        const env = agent.apiKeyEnv ?? 'API_KEY';
        const dir = runDirPath(runId);
        mkdirSync(dir, { recursive: true });
        const outputFile = join(dir, 'output.txt');
        const eventsFile = join(dir, 'events.jsonl');
        if (!existsSync(outputFile)) writeFileSync(outputFile, '', 'utf8');
        if (!existsSync(eventsFile)) writeFileSync(eventsFile, '', 'utf8');
        const failed: RunRecord = {
          runId, ts: startTs, cwd: o.cwd, agent: o.agent, agentType: agent.type,
          parentClaudeSession: parent.id, parentLink: parent.link, task: o.task, status: 'failed',
          exitCode: 2, endedAt: now, continueOf: o.continueOf, outputFile, eventsFile,
          error: `missing key: ${env}`,
        };
        appendRun(failed);
        return { runId, exitCode: 2, output: `missing key: ${env}` };
      }
    }
  } else {
    const pre = preflightRun(o, now);
    if (!pre.ok) return { runId: '', exitCode: pre.exitCode, output: pre.output };
    const ctx = pre.ctx;
    agent = ctx.agent;
    key = ctx.key;
    continueSessionId = ctx.continueSessionId;
    parent = { id: ctx.parentClaudeSession, link: ctx.parentLink };
    runId = newRunId();
  }

  let teamId: string | undefined;
  let teamStartedAt = 0;
  let lastEventTs = 0;
  if (o.team || o.teamId) {
    try {
      teamId = o.teamId
        ? resolveTeam(o.cwd, o.team ?? teamNameOf(o.teamId), { teamId: o.teamId, now })
        : resolveTeam(o.cwd, o.team!, { forceNew: o.teamNew, now });
    } catch (err) {
      return { runId: '', exitCode: 2, output: err instanceof Error ? err.message : String(err) };
    }
    teamStartedAt = deps.now ? deps.now() : Date.now();
    lastEventTs = teamStartedAt;
  }

  const dir = runDirPath(runId);
  mkdirSync(dir, { recursive: true });
  const eventsFile = join(dir, 'events.jsonl');
  const outputFile = join(dir, 'output.txt');
  writeFileSync(eventsFile, '', 'utf8');

  const running: RunRecord = {
    runId, ts: startTs, cwd: o.cwd, agent: o.agent, agentType: agent.type,
    parentClaudeSession: parent.id, parentLink: parent.link,
    task: o.task, status: 'running', pid: process.pid,
    continueOf: o.continueOf, outputFile, eventsFile,
    ...(teamId ? { team: teamId, depth: o.depth ?? 0, parentRun: o.parentRun, managed: o.managed, maxDepth: o.maxDepth } : {}),
    ...(o.role ? { role: o.role } : {}),
  };
  if (!o.runId || (teamId && !existingHasTeam)) appendRun(running);

  let task = o.task;
  let output = '';
  let exitCode = 0;
  let childSessionId: string | undefined;
  let childSource: 'opencode' | 'agy' | undefined;
  let tokens: { input: number; output: number } | undefined;
  let timedOut = false;
  const timeoutMs = o.timeoutMs ?? defaultTimeout(agent, o.readOnly);

  let teamHasTools = false;
  if (teamId) {
    const joinedEv = appendEvent(o.cwd, {
      teamId,
      runId,
      agent: o.agent,
      kind: 'joined',
      role: o.role,
      text: o.task.slice(0, 4000),
      ts: teamStartedAt,
    });
    if (joinedEv.ts > lastEventTs) lastEventTs = joinedEv.ts;

    const state = teamState(o.cwd, teamId, teamStartedAt);
    const previous = previousDone(o.cwd, o.team ?? teamNameOf(teamId), teamId);
    let hasTools = agent.type === 'opencode' || agent.type === 'agy';
    if (agent.type === 'agy') {
      let registered = false;
      if (deps.checkAgyMcp) {
        registered = deps.checkAgyMcp();
      } else {
        try {
          const syncSpawner = deps.spawnSync ?? spawnSync;
          const list = syncSpawner('agy', ['mcp', 'list'], { encoding: 'utf8' });
          const listed = `${list.stdout ?? ''}\n${list.stderr ?? ''}`;
          registered = !list.error && listed.includes('agenthub');
        } catch {}
      }
      if (!registered) {
        process.stderr.write("agy: agenthub MCP not registered; run 'agenthub setup agy'\n");
        hasTools = false;
      }
    }
    if (agent.type === 'openai-compatible' || agent.type === 'anthropic') hasTools = false;
    teamHasTools = hasTools;

    const managed = (o.managed ?? []).map((name) => ({
      name,
      description: getAgent(name, o.cwd)?.description ?? name,
    }));
    task = buildPreamble(state, { runId, agent: o.agent, role: o.role }, {
      previous,
      managed,
      hasTools,
    }) + task;
  }

  const signalSource = deps.signalSource ?? process;
  let receivedSignal: NodeJS.Signals | undefined;
  let activeChild: ChildProcess | undefined;
  let activeCancel: (() => void) | undefined;
  let activeAbort: (() => void) | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (receivedSignal) return;
    receivedSignal = signal;
    try { activeChild?.kill('SIGTERM'); } catch {}
    activeCancel?.();
    activeAbort?.();
  };
  const signalListeners = new Map<NodeJS.Signals, () => void>();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const listener = () => onSignal(signal);
    signalListeners.set(signal, listener);
    signalSource.on(signal, listener);
  }
  const trackChild = (child: ChildProcess, cancel: () => void) => {
    activeChild = child;
    activeCancel = cancel;
    if (receivedSignal) {
      try { child.kill('SIGTERM'); } catch {}
      cancel();
    }
  };

  try {
    if (agent.type === 'opencode') {
      (deps.ensureOpencodeService ?? (deps.spawn ? () => {} : ensureOpencodeService))();
      childSource = 'opencode';
      if (o.files?.length) {
        const argsBase = buildOpencodeArgs(agent, task, runId, { readOnly: o.readOnly, continueOf: continueSessionId });
        const final = argsBase[argsBase.length - 1]!;
        argsBase.splice(argsBase.length - 1, 1);
        for (const file of o.files) argsBase.push('-f', file);
        argsBase.push(final);
        const r = await runChild('opencode', argsBase, o.cwd, timeoutMs, deps, eventsFile, 'opencode', teamId ? opencodeTeamEnv(runId) : undefined, trackChild);
        output = r.output; exitCode = r.exitCode; childSessionId = r.childSessionId; tokens = r.tokens; timedOut = r.timedOut;
      } else {
        const r = await runChild('opencode', buildOpencodeArgs(agent, task, runId, { readOnly: o.readOnly, continueOf: continueSessionId }), o.cwd, timeoutMs, deps, eventsFile, 'opencode', teamId ? opencodeTeamEnv(runId) : undefined, trackChild);
        output = r.output; exitCode = r.exitCode; childSessionId = r.childSessionId; tokens = r.tokens; timedOut = r.timedOut;
      }
    } else if (agent.type === 'agy') {
      childSource = 'agy';
      task = appendFileBlocks(task, o.files ?? []);
      const r = await runChild('agy', buildAgyArgs(agent, task, { readOnly: o.readOnly, continueOf: continueSessionId, team: teamHasTools }), o.cwd, timeoutMs, deps, eventsFile, 'agy', teamId ? { ...process.env, AGENTHUB_RUN_ID: runId } : undefined, trackChild);
      output = r.output; exitCode = r.exitCode; childSessionId = r.childSessionId; tokens = r.tokens; timedOut = r.timedOut;
      const parsedEmpty = r.parsedResponse === undefined || r.parsedResponse.trim() === '';
      const missingResult = !r.sawResult || parsedEmpty;
      if (!r.timedOut && missingResult) {
        exitCode = 1;
        // Prefer human-readable stderr, then raw stdout/stderr text, then fallback.
        const stderrText = ((r.rawText ?? '').trim());
        // If stdout was only JSON with empty response, rawText may contain it; prefer stderr when present.
        const raw = (stderrText || (r.rawText ?? '').trim() || r.output || '').trim();
        output = raw || 'agy produced no result';
      }
    } else {
      task = appendFileBlocks(task, o.files ?? []);
      const fetchFn = deps.fetch ?? fetch;
      const controller = new AbortController();
      activeAbort = () => controller.abort();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        if (agent.type === 'anthropic') {
          let base = (agent.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/$/, '');
          if (base === 'https://api.anthropic.com') base += '/v1';
          response = await fetchFn(`${base}/messages`, {
            method: 'POST', headers: { 'x-api-key': key!, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({ model: agent.model, max_tokens: 8192, messages: [{ role: 'user', content: task }] }), signal: controller.signal,
          });
        } else {
          const base = (agent.baseUrl ?? '').replace(/\/$/, '');
          response = await fetchFn(`${base}/chat/completions`, {
            method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: agent.model, messages: [{ role: 'user', content: task }] }), signal: controller.signal,
          });
        }
      } finally {
        clearTimeout(timer);
        activeAbort = undefined;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as any;
      if (agent.type === 'anthropic') {
        output = Array.isArray(data.content) ? data.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') : '';
        if (data.usage) tokens = { input: Number(data.usage.input_tokens ?? 0), output: Number(data.usage.output_tokens ?? 0) };
      } else {
        output = String(data.choices?.[0]?.message?.content ?? '');
        if (data.usage) tokens = { input: Number(data.usage.prompt_tokens ?? 0), output: Number(data.usage.completion_tokens ?? 0) };
      }
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') timedOut = true;
    output = timedOut ? 'timeout' : (err instanceof Error ? err.message : String(err));
    exitCode = 1;
  }

  for (const [signal, listener] of signalListeners) signalSource.off(signal, listener);
  if (receivedSignal) {
    output = 'killed';
    exitCode = receivedSignal === 'SIGINT' ? 130 : receivedSignal === 'SIGTERM' ? 143 : 129;
    timedOut = false;
  }

  writeFileSync(outputFile, output, 'utf8');
  const success = exitCode === 0;
  const endedAt = deps.now ? deps.now() : Date.now();
  const final: RunRecord = {
    ...running, status: success ? 'succeeded' : 'failed', exitCode: success ? 0 : exitCode,
    endedAt, childSource, childSessionId, tokens,
    ...(receivedSignal ? { error: 'killed' } : timedOut ? { error: 'timeout' } : {}),
  };
  appendRun(final);

  let footerSuffix = '';
  if (teamId) {
    const teamEvents = readEvents(o.cwd, teamId);
    const teamToolsUnused = teamHasTools && !teamEvents.some((ev) => ev.runId === runId && ev.kind !== 'joined');
    if (teamToolsUnused) {
      process.stderr.write(`agenthub: ${o.agent} ekip araçlarını hiç kullanmadı (model MCP araçlarını görmemiş olabilir)\n`);
    }
    for (const ev of teamEvents) {
      if (ev.ts > lastEventTs) lastEventTs = ev.ts;
    }
    const nextEventTs = (): number => {
      const t = deps.now ? deps.now() : Date.now();
      lastEventTs = Math.max(lastEventTs + 1, t);
      return lastEventTs;
    };
    const explicitDone = teamEvents.some((e) => e.kind === 'done' && e.runId === runId);
    if (success && !explicitDone) {
      appendEvent(o.cwd, {
        teamId, runId, agent: o.agent, kind: 'done',
        summary: redactSecrets(output).slice(0, 1000), auto: true, ts: nextEventTs(),
      });
    }
    const state = teamState(o.cwd, teamId, endedAt);
    const paths = state.claims.filter((c) => c.runId === runId).map((c) => c.path);
    if (paths.length) {
      appendEvent(o.cwd, { teamId, runId, agent: o.agent, kind: 'release', paths, ts: nextEventTs() });
    }
    appendEvent(o.cwd, {
      teamId, runId, agent: o.agent, kind: 'left',
      status: success ? 'succeeded' : 'failed', ts: nextEventTs(),
    });

    const orchestratorMessages = readEvents(o.cwd, teamId)
      .filter((e) => e.kind === 'message' && e.to === 'orchestrator' && e.ts >= teamStartedAt);
    if (orchestratorMessages.length) {
      footerSuffix = ` · ${orchestratorMessages.length} mesaj orchestrator'a (agenthub team read ${teamId})`;
    }
    if (teamToolsUnused) footerSuffix += ' · ⚠ ekip araçları kullanılmadı';
  }

  const footer = `[agenthub run ${runId} · ${o.agent} · ${success ? 'succeeded' : 'failed'}${footerSuffix}]`;
  return { runId, exitCode, output: output ? `${output}\n${footer}` : footer };
}
