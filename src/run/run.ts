import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgent, type AgentDef } from '../agents/registry.js';
import { resolveKey } from '../agents/secrets.js';
import { claudeProjectDirName, claudeRoot, runDir as runDirPath } from '../paths.js';
import { appendRun, countRuns, newRunId, readRuns, type RunRecord } from './store.js';
import { appendFileBlocks, buildAgyArgs, buildOpencodeArgs } from './runners.js';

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
}

export interface RunResult {
  runId: string;
  exitCode: 0 | 1 | 2 | 3;
  output: string;
}

export interface RunDeps {
  spawn?: typeof import('node:child_process').spawn;
  fetch?: typeof fetch;
  now?: () => number;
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
): Promise<ChildResult> {
  const spawner = deps.spawn ?? spawn;
  return new Promise((resolve) => {
    const child = spawner(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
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

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
      flushPending();
      resolve({ output: parsedOutput || stderr || stdout || 'timeout', exitCode: 1, timedOut: true, childSessionId, tokens, sawResult, rawText: stderr || stdout, parsedResponse });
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
      clearTimeout(timer);
      flushPending();
      resolve({ output: err.message || stderr, exitCode: 1, timedOut: false, sawResult, rawText: stderr || stdout, parsedResponse });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      flushPending();
      resolve({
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

  const parent = inferParent(o.cwd);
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
  appendRun(running);

  const args = [process.argv[1], 'run', o.agent, o.task];
  if (o.readOnly) args.push('--read-only');
  if (o.continueOf) args.push('--continue', o.continueOf);
  for (const file of o.files ?? []) args.push('--file', file);
  if (o.timeoutMs !== undefined) args.push('--timeout', String(o.timeoutMs));
  args.push('--_runId', runId);

  const spawner = deps?.spawn ?? spawn;
  const child = spawner(process.execPath, args, { detached: true, stdio: 'ignore', cwd: o.cwd, env: process.env });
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
    parent = existing
      ? { id: existing.parentClaudeSession, link: existing.parentLink }
      : inferParent(o.cwd);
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

  const dir = runDirPath(runId);
  mkdirSync(dir, { recursive: true });
  const eventsFile = join(dir, 'events.jsonl');
  const outputFile = join(dir, 'output.txt');
  writeFileSync(eventsFile, '', 'utf8');

  const running: RunRecord = {
    runId, ts: startTs, cwd: o.cwd, agent: o.agent, agentType: agent.type,
    parentClaudeSession: parent.id, parentLink: parent.link, task: o.task, status: 'running',
    continueOf: o.continueOf, outputFile, eventsFile,
  };
  if (!o.runId) appendRun(running);

  let task = o.task;
  let output = '';
  let exitCode = 0;
  let childSessionId: string | undefined;
  let childSource: 'opencode' | 'agy' | undefined;
  let tokens: { input: number; output: number } | undefined;
  let timedOut = false;
  const timeoutMs = o.timeoutMs ?? defaultTimeout(agent, o.readOnly);

  try {
    if (agent.type === 'opencode') {
      childSource = 'opencode';
      if (o.files?.length) {
        const argsBase = buildOpencodeArgs(agent, task, runId, { readOnly: o.readOnly, continueOf: continueSessionId });
        const final = argsBase[argsBase.length - 1]!;
        argsBase.splice(argsBase.length - 1, 1);
        for (const file of o.files) argsBase.push('-f', file);
        argsBase.push(final);
        const r = await runChild('opencode', argsBase, o.cwd, timeoutMs, deps, eventsFile, 'opencode');
        output = r.output; exitCode = r.exitCode; childSessionId = r.childSessionId; tokens = r.tokens; timedOut = r.timedOut;
      } else {
        const r = await runChild('opencode', buildOpencodeArgs(agent, task, runId, { readOnly: o.readOnly, continueOf: continueSessionId }), o.cwd, timeoutMs, deps, eventsFile, 'opencode');
        output = r.output; exitCode = r.exitCode; childSessionId = r.childSessionId; tokens = r.tokens; timedOut = r.timedOut;
      }
    } else if (agent.type === 'agy') {
      childSource = 'agy';
      task = appendFileBlocks(task, o.files ?? []);
      const r = await runChild('agy', buildAgyArgs(agent, task, { readOnly: o.readOnly, continueOf: continueSessionId }), o.cwd, timeoutMs, deps, eventsFile, 'agy');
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
      } finally { clearTimeout(timer); }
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

  writeFileSync(outputFile, output, 'utf8');
  const success = exitCode === 0;
  const endedAt = deps.now ? deps.now() : Date.now();
  const final: RunRecord = {
    ...running, status: success ? 'succeeded' : 'failed', exitCode: success ? 0 : 1,
    endedAt, childSource, childSessionId, tokens,
    ...(timedOut ? { error: 'timeout' } : {}),
  };
  appendRun(final);
  const footer = `[agenthub run ${runId} · ${o.agent} · ${success ? 'succeeded' : 'failed'}]`;
  return { runId, exitCode: success ? 0 : 1, output: output ? `${output}\n${footer}` : footer };
}
