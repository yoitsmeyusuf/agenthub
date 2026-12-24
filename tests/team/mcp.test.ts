import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, serveStdio, type BrokerDeps } from '../../src/team/mcp.js';
import { runAgent } from '../../src/run/run.js';
import { appendEvent, readEvents, teamsDir } from '../../src/team/channel.js';
import { appendRun, readRuns, type RunRecord } from '../../src/run/store.js';

const savedEnv = { ...process.env };
const cwd = '/proj/mcp-test';
const teamId = 'mcp-202612221930';
const now = new Date(2026, 11, 22, 19, 30).getTime();
let home: string;
let data: string;
let requestId = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-mcp-home-'));
  data = mkdtempSync(join(tmpdir(), 'agenthub-mcp-data-'));
  process.env.AGENTHUB_HOME = home;
  process.env.AGENTHUB_DATA = data;
  delete process.env.AGENTHUB_RUN_ID;
  requestId = 0;
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(home, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function record(partial: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: 'run_a', ts: now, cwd, agent: 'opencode:build', agentType: 'opencode',
    parentLink: 'none', task: 'test task', status: 'running', team: teamId,
    ...partial,
  };
}

function addMember(runId: string, agent: string, partial: Partial<RunRecord> = {}): void {
  appendRun(record({ runId, agent, ...partial }));
  appendEvent(cwd, { teamId, runId, agent, kind: 'joined', text: 'test member', ts: now });
}

function deps(runAgent: NonNullable<BrokerDeps['runAgent']> = vi.fn(async () => ({
  runId: 'child_run', exitCode: 0 as const, output: 'child result',
}))): BrokerDeps {
  return { now: () => now, env: process.env, runAgent };
}

async function callTool(name: string, args: Record<string, unknown>, brokerDeps = deps()): Promise<any> {
  return handleRequest({
    jsonrpc: '2.0', id: ++requestId, method: 'tools/call',
    params: { name, arguments: args },
  }, brokerDeps);
}

function resultText(response: any): string {
  return response?.result?.content?.filter((item: any) => item.type === 'text')
    .map((item: any) => item.text).join('\n') ?? '';
}

describe('team MCP broker', () => {
  it('initializes and lists the eight exact tools with input schemas', async () => {
    const initialize = await handleRequest({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }, deps());
    expect(initialize).toMatchObject({
      jsonrpc: '2.0', id: 1,
      result: {
        protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'agenthub', version: expect.any(String) },
      },
    });

    const listed = await handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps()) as any;
    const tools = listed?.result?.tools;
    expect(tools?.map((tool: any) => tool.name)).toEqual([
      'team_read', 'team_post', 'team_claim', 'team_release',
      'team_step', 'team_interface_change', 'team_done', 'ask_agent',
    ]);
    expect(tools).toHaveLength(8);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: 'object', properties: expect.any(Object) });
    }
  });

  it('returns an unknown run_id tool error and continues serving a valid call', async () => {
    addMember('run_valid', 'opencode:build');
    const brokerDeps = deps();

    const missing = await callTool('team_post', { run_id: 'run_missing', text: 'ignored' }, brokerDeps);
    expect(missing?.result?.isError).toBe(true);
    expect(resultText(missing)).toContain('unknown run_id "run_missing" (not started with agenthub run --team)');

    const valid = await callTool('team_post', { run_id: 'run_valid', text: 'still serving' }, brokerDeps);
    expect(valid?.result?.isError).not.toBe(true);
    expect(resultText(valid)).toContain('ev_');
  });

  it('uses AGENTHUB_RUN_ID as the caller identity and rejects a different argument run_id', async () => {
    addMember('run_env', 'opencode:build');
    addMember('run_arg', 'agy:pro');
    const brokerDeps = deps();
    brokerDeps.env = { ...process.env, AGENTHUB_RUN_ID: 'run_env' };

    const response = await callTool('team_post', {
      run_id: 'run_arg', text: 'must not post as another member',
    }, brokerDeps);

    expect(response?.result?.isError).toBe(true);
    expect(resultText(response)).toContain('run_id mismatch');
  });

  it('rejects a run whose latest append-only record is no longer running', async () => {
    addMember('run_finished', 'opencode:build');
    appendRun(record({ runId: 'run_finished', status: 'succeeded', endedAt: now + 1 }));

    const response = await callTool('team_post', {
      run_id: 'run_finished', text: 'must not post from a finished run',
    });

    expect(response?.result?.isError).toBe(true);
    expect(resultText(response)).toContain('run "run_finished" is not running');
  });

  it('lets another member read a post but excludes the poster own message', async () => {
    addMember('run_poster', 'opencode:build');
    addMember('run_reader', 'agy:pro');
    const brokerDeps = deps();

    const posted = await callTool('team_post', {
      run_id: 'run_poster', text: 'the shared update',
    }, brokerDeps);
    expect(posted?.result?.isError).not.toBe(true);

    const readerView = await callTool('team_read', { run_id: 'run_reader' }, brokerDeps);
    expect(resultText(readerView)).toContain('the shared update');
    expect(resultText(readerView)).toContain('agy:pro');
    expect(resultText(readerView)).not.toContain('run_poster');

    const posterView = await callTool('team_read', { run_id: 'run_poster' }, brokerDeps);
    expect(resultText(posterView)).not.toContain('the shared update');
  });

  it('reports another member and path when claims conflict', async () => {
    addMember('run_owner', 'opencode:build');
    addMember('run_contender', 'agy:pro');
    const brokerDeps = deps();

    await callTool('team_claim', { run_id: 'run_owner', paths: ['src/shared.ts'] }, brokerDeps);
    const conflict = await callTool('team_claim', {
      run_id: 'run_contender', paths: ['src/shared.ts'],
    }, brokerDeps);

    expect(conflict?.result?.isError).not.toBe(true);
    expect(resultText(conflict)).toContain('opencode:build');
    expect(resultText(conflict)).toContain('src/shared.ts');
  });

  it('rejects ask_agent depth overflow without spawning and reports a run limit', async () => {
    addMember('run_deep', 'opencode:build', { depth: 2, maxDepth: 2 });
    const depthRunAgent = vi.fn(async () => ({
      runId: 'unexpected', exitCode: 0 as const, output: 'unexpected child',
    }));
    const depthError = await callTool('ask_agent', {
      run_id: 'run_deep', agent: 'agy:flash', task: 'go one level deeper',
    }, deps(depthRunAgent));

    expect(depthError?.result?.isError).toBe(true);
    expect(resultText(depthError)).toContain('max depth 2 reached');
    expect(depthRunAgent).not.toHaveBeenCalled();

    addMember('run_limited', 'opencode:build', { depth: 0, maxDepth: 2 });
    const limitedRunAgent = vi.fn(async () => ({
      runId: '', exitCode: 3 as const, output: 'limit reached for "agy:flash"',
    }));
    const limitError = await callTool('ask_agent', {
      run_id: 'run_limited', agent: 'agy:flash', task: 'try the limited agent',
    }, deps(limitedRunAgent));

    expect(limitedRunAgent).toHaveBeenCalledTimes(1);
    expect(limitError?.result?.isError).toBe(true);
    expect(resultText(limitError)).toContain('limit reached');
  });

  it('allows only one in-flight ask_agent call per run and correlates its answer', async () => {
    addMember('run_single_ask', 'opencode:build');
    let finishRun!: (value: { runId: string; exitCode: 0; output: string }) => void;
    const runAgent = vi.fn(() => new Promise<{ runId: string; exitCode: 0; output: string }>((resolve) => {
      finishRun = resolve;
    }));
    const brokerDeps = deps(runAgent);

    const firstCall = callTool('ask_agent', {
      run_id: 'run_single_ask', agent: 'agy:flash', task: 'first task',
    }, brokerDeps);
    const secondCall = await callTool('ask_agent', {
      run_id: 'run_single_ask', agent: 'agy:flash', task: 'concurrent task',
    }, brokerDeps);

    expect(secondCall?.result?.isError).toBe(true);
    expect(resultText(secondCall)).toContain('run "run_single_ask" already has an ask_agent call in flight');
    expect(runAgent).toHaveBeenCalledTimes(1);

    finishRun({ runId: 'child_run', exitCode: 0, output: 'first result sk-1234567890abcdef' });
    const firstResponse = await firstCall;
    expect(resultText(firstResponse)).toBe('first result [REDACTED]');
    const events = readEvents(cwd, teamId);
    const ask = events.find((event) => event.kind === 'ask' && event.runId === 'run_single_ask') as (typeof events)[number] & { askId?: string };
    const answer = events.find((event) => event.kind === 'answer') as (typeof events)[number] & { askId?: string };
    expect(ask.askId).toBeTruthy();
    expect(answer.askId).toBe(ask.askId);
    expect(answer).toMatchObject({
      runId: 'child_run', agent: 'agy:flash', to: 'opencode:build', text: 'first result [REDACTED]',
    });
  });

  it('shows a completed answer after ask_agent first returned pending', async () => {
    addMember('run_pending_ask', 'opencode:build');
    let finishRun!: (value: { runId: string; exitCode: 0; output: string }) => void;
    const brokerDeps = deps(vi.fn(() => new Promise<{ runId: string; exitCode: 0; output: string }>((resolve) => {
      finishRun = resolve;
    })));
    brokerDeps.env = { ...process.env, AGENTHUB_ASK_SYNC_MS: '1' };

    const pending = await callTool('ask_agent', {
      run_id: 'run_pending_ask', agent: 'agy:flash', task: 'return later',
    }, brokerDeps);
    expect(resultText(pending)).toContain('"pending":true');

    finishRun({ runId: 'child_pending', exitCode: 0, output: 'delayed answer' });
    await new Promise((resolve) => setImmediate(resolve));
    const read = await callTool('team_read', { run_id: 'run_pending_ask' }, deps());
    expect(resultText(read)).toContain('agy:flash answer: delayed answer');
  });

  it('persists team_read cursors across fresh broker dependencies', async () => {
    addMember('run_cursor_writer', 'agy:pro');
    addMember('run_cursor_reader', 'opencode:build');
    appendEvent(cwd, { teamId, runId: 'run_cursor_writer', agent: 'agy:pro', kind: 'message', text: 'already seen', ts: now + 1 });

    const first = await callTool('team_read', { run_id: 'run_cursor_reader' }, deps());
    expect(resultText(first)).toContain('already seen');
    const cursorDir = join(teamsDir(cwd), `${teamId}.cursors`);
    expect(statSync(cursorDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(cursorDir, 'run_cursor_reader')).mode & 0o777).toBe(0o600);

    appendEvent(cwd, { teamId, runId: 'run_cursor_writer', agent: 'agy:pro', kind: 'message', text: 'arrived later', ts: now + 2 });
    const second = await callTool('team_read', { run_id: 'run_cursor_reader' }, deps());
    expect(resultText(second)).toContain('arrived later');
    expect(resultText(second)).not.toContain('already seen');
  });

  it('does not write an automatic done event for a failed team run', async () => {
    const failingSpawn = (() => {
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => {
        child.stdout.write(JSON.stringify({
          type: 'text', timestamp: 1, sessionID: 'ses_failed',
          part: { type: 'text', text: 'failure output' },
        }));
        child.stdout.end();
        setImmediate(() => child.emit('close', 1));
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const result = await runAgent(
      { agent: 'opencode:plan', task: 'fail deliberately', cwd, readOnly: true, team: 'auto-fail' },
      { spawn: failingSpawn, ensureOpencodeService: () => {} },
    );
    const run = readRuns().find((item) => item.runId === result.runId)!;
    expect(result.exitCode).toBe(1);
    expect(run.status).toBe('failed');
    expect(readEvents(cwd, run.team!).some((event) => event.kind === 'done' && event.auto)).toBe(false);
  });

  it('does not ask an ad-hoc team to run a write-capable agent', async () => {
    addMember('run_adhoc', 'opencode:build');
    const runAgent = vi.fn(async () => ({
      runId: 'unexpected', exitCode: 0 as const, output: 'unexpected child',
    }));

    const response = await callTool('ask_agent', {
      run_id: 'run_adhoc', agent: 'opencode:build', task: 'change code',
    }, deps(runAgent));

    expect(response?.result?.isError).toBe(true);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('round-trips two newline-delimited requests through serveStdio', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    let buffered = '';
    output.setEncoding('utf8');
    const responses = new Promise<string[]>((resolve, reject) => {
      output.on('data', (chunk: string) => {
        buffered += chunk;
        let newline = buffered.indexOf('\n');
        while (newline >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line.trim()) lines.push(line);
          newline = buffered.indexOf('\n');
        }
        if (lines.length >= 2) resolve(lines.slice(0, 2));
      });
      output.on('error', reject);
    });

    serveStdio(input, output, deps());
    input.end([
      JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' }),
    ].join('\n') + '\n');

    const parsed = (await responses).map((line) => JSON.parse(line));
    expect(parsed).toHaveLength(2);
    expect(parsed.map((response) => response.id)).toEqual([21, 22]);
    expect(parsed.map((response) => response.result)).toEqual([{}, {}]);
  });
});
