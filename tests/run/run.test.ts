import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgent } from '../../src/run/run.js';
import { appendRun, readRuns } from '../../src/run/store.js';
import { saveAgent, setLimit } from '../../src/agents/registry.js';
import { formatAge, formatStatusTable, registerStatusCommand } from '../../src/commands/status.js';
import { registerResultCommand } from '../../src/commands/result.js';

const savedEnv = { ...process.env };
const savedExitCode = process.exitCode;
let home: string;
let data: string;
let claudeRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-run-home-'));
  data = mkdtempSync(join(tmpdir(), 'agenthub-run-data-'));
  claudeRoot = mkdtempSync(join(tmpdir(), 'agenthub-run-claude-'));
  process.env.AGENTHUB_HOME = home;
  process.env.AGENTHUB_DATA = data;
  process.env.AGENTHUB_CLAUDE_ROOT = claudeRoot;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.TEST_API_KEY;
  delete process.env.CLAUDE_PLUGIN_OPTION_TIER_FLASH;
  process.exitCode = undefined;
});

afterEach(() => {
  process.env = { ...savedEnv };
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  rmSync(claudeRoot, { recursive: true, force: true });
});

interface SpawnCall {
  command: string;
  args: string[];
}

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: string) => boolean;
  unref: () => void;
}

function fakeSpawn(
  chunks: string[] | ((args: string[]) => string[]),
  calls: SpawnCall[],
  opts: { neverClose?: boolean } = {},
): typeof import('node:child_process').spawn {
  return ((command: string, args: string[]) => {
    calls.push({ command, args });
    const child = new EventEmitter() as FakeChild;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = () => {};
    child.kill = () => {
      if (opts.neverClose) setImmediate(() => child.emit('close', null));
      return true;
    };
    const parts = typeof chunks === 'function' ? chunks(args) : chunks;
    if (!opts.neverClose) {
      setImmediate(() => {
        for (const part of parts) child.stdout.write(part);
        child.stdout.end();
        setImmediate(() => child.emit('close', 0));
      });
    }
    return child as unknown as import('node:child_process').ChildProcessWithoutNullStreams;
  }) as unknown as typeof import('node:child_process').spawn;
}

function fakeFetch(payload: unknown, requests: Array<{ url: string; init?: RequestInit }>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  }) as unknown as typeof fetch;
}

function opencodeText(text: string, sessionID = 'ses_1'): string {
  return JSON.stringify({
    type: 'text', timestamp: 1, sessionID,
    part: { type: 'text', text },
  }) + '\n';
}

function opencodeStepFinish(input: number, output: number, sessionID = 'ses_1'): string {
  return JSON.stringify({
    type: 'step_finish', timestamp: 2, sessionID,
    part: { type: 'step-finish', reason: 'stop', tokens: { input, output } },
  }) + '\n';
}

const agyInit = JSON.stringify({ type: 'init', conversation_id: 'conv_1' }) + '\n';
const agyResult = JSON.stringify({
  type: 'result', event: 'result', status: 'SUCCESS',
  result: { status: 'SUCCESS', response: 'OK.' },
}) + '\n';

describe('runAgent', () => {
  it('opencode argv exact for readOnly', async () => {
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'Say hi', cwd: '/tmp/project', readOnly: true },
      { spawn: fakeSpawn([opencodeText('hi')], calls) },
    );
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('opencode');
    expect(calls[0]!.args).toEqual([
      'run', '--agent', 'plan', '--format', 'json',
      '--title', `agenthub ${result.runId}`, 'Say hi',
    ]);
  });

  it('opencode argv exact for continueOf a run with childSessionId', async () => {
    appendRun({
      runId: 'run_prev', ts: 1000, cwd: '/tmp/project', agent: 'opencode:plan',
      agentType: 'opencode', parentLink: 'none', task: 'earlier', status: 'succeeded',
      exitCode: 0, childSource: 'opencode', childSessionId: 'ses_X',
    });
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      {
        agent: 'opencode:plan', task: 'More', cwd: '/tmp/project',
        readOnly: true, continueOf: 'run_prev',
      },
      { spawn: fakeSpawn([opencodeText('More', 'ses_X')], calls) },
    );
    expect(result.exitCode).toBe(0);
    expect(calls[0]!.args).toEqual([
      'run', '--agent', 'plan', '--format', 'json',
      '--title', `agenthub ${result.runId}`, '--session', 'ses_X', 'More',
    ]);
  });

  it('agy argv puts prompt last after -p and uses --mode plan for read-only', async () => {
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'agy:flash', task: 'Review code', cwd: '/tmp/project', readOnly: true },
      { spawn: fakeSpawn([agyInit, agyResult], calls) },
    );
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('agy');
    const args = calls[0]!.args;
    expect(args.slice(0, 4)).toEqual(['--output-format', 'stream-json', '--mode', 'plan']);
    expect(args[args.length - 2]).toBe('-p');
    expect(args[args.length - 1]).toBe('Use only file read/search tools; do not run shell commands. Review code');
  });

  it('agy forwards --file contents in the prompt', async () => {
    const filePath = join(home, 'note.txt');
    writeFileSync(filePath, 'FILE_CONTENT_MARKER', 'utf8');
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'agy:flash', task: 'Review code', cwd: '/tmp/project', readOnly: true, files: [filePath] },
      { spawn: fakeSpawn([agyInit, agyResult], calls) },
    );
    expect(result.exitCode).toBe(0);
    const args = calls[0]!.args;
    expect(args[args.length - 2]).toBe('-p');
    expect(args[args.length - 1]).toContain('FILE_CONTENT_MARKER');
    expect(args[args.length - 1]).toContain(`text:file=${filePath}`);
  });

  it('anthropic base URL without /v1 is normalized to /v1/messages', async () => {
    saveAgent({
      name: 'test-anthropic', type: 'anthropic', description: 'Anthropic API',
      baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', apiKeyEnv: 'TEST_API_KEY',
      notes: [], limits: {},
    });
    process.env.TEST_API_KEY = 'sk-test';
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const result = await runAgent(
      { agent: 'test-anthropic', task: 'Ping', cwd: '/tmp/project' },
      { fetch: fakeFetch({ content: [{ type: 'text', text: 'pong' }] }, requests) },
    );
    expect(result.exitCode).toBe(0);
    expect(requests[0]!.url).toBe('https://api.anthropic.com/v1/messages');
  });

  it('opencode fake stdout split mid-line yields Hello world, summed tokens and childSessionId', async () => {
    const combined = opencodeText('Hello ') + opencodeText('world') + opencodeStepFinish(12, 34);
    const cut = opencodeText('Hello ').length + Math.floor(opencodeText('world').length / 2);
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'Say Hello world', cwd: '/tmp/project', readOnly: true },
      { spawn: fakeSpawn([combined.slice(0, cut), combined.slice(cut)], calls) },
    );
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Hello world');
    const final = readRuns().find((r) => r.runId === result.runId)!;
    expect(final.status).toBe('succeeded');
    expect(final.tokens).toEqual({ input: 12, output: 34 });
    expect(final.childSessionId).toBe('ses_1');
  });

  it('agy fake stream yields OK. and childSessionId from init', async () => {
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'agy:flash', task: 'Check', cwd: '/tmp/project', readOnly: true },
      { spawn: fakeSpawn([agyInit, agyResult], calls) },
    );
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('OK.');
    const final = readRuns().find((r) => r.runId === result.runId)!;
    expect(final.childSessionId).toBe('conv_1');
  });

  it('openai-compatible sends Bearer key from env and returns choices[0].message.content', async () => {
    saveAgent({
      name: 'test-api', type: 'openai-compatible', description: 'test API',
      baseUrl: 'https://example.test/v1', model: 'm1', apiKeyEnv: 'TEST_API_KEY',
      notes: [], limits: {},
    });
    process.env.TEST_API_KEY = 'sk-test';
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const result = await runAgent(
      { agent: 'test-api', task: 'Ping', cwd: '/tmp/project' },
      {
        fetch: fakeFetch(
          { choices: [{ message: { content: 'API reply' } }], usage: { prompt_tokens: 5, completion_tokens: 7 } },
          requests,
        ),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('API reply');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://example.test/v1/chat/completions');
    expect((requests[0]!.init!.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    const final = readRuns().find((r) => r.runId === result.runId)!;
    expect(final.tokens).toEqual({ input: 5, output: 7 });
  });

  it('missing key exits 2 and is not counted', async () => {
    saveAgent({
      name: 'test-api', type: 'openai-compatible', description: 'test API',
      baseUrl: 'https://example.test/v1', model: 'm1', apiKeyEnv: 'TEST_API_KEY',
      notes: [], limits: {},
    });
    delete process.env.TEST_API_KEY;
    const result = await runAgent({ agent: 'test-api', task: 'Ping', cwd: '/tmp/project' });
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('needs env var TEST_API_KEY');
    expect(existsSync(join(data, 'runs.jsonl'))).toBe(false);
  });

  it('perSession 1 rejects second call in same session and succeeds in another session', async () => {
    setLimit('opencode:plan', { perSession: 1 });
    process.env.CLAUDE_CODE_SESSION_ID = 'A';
    const spawn = fakeSpawn([opencodeText('ok')], []);
    const first = await runAgent(
      { agent: 'opencode:plan', task: 'one', cwd: '/tmp/project', readOnly: true },
      { spawn },
    );
    expect(first.exitCode).toBe(0);
    const second = await runAgent(
      { agent: 'opencode:plan', task: 'two', cwd: '/tmp/project', readOnly: true },
      { spawn },
    );
    expect(second.exitCode).toBe(3);
    expect(readRuns().some((r) => r.status === 'rejected')).toBe(true);
    process.env.CLAUDE_CODE_SESSION_ID = 'B';
    const third = await runAgent(
      { agent: 'opencode:plan', task: 'three', cwd: '/tmp/project', readOnly: true },
      { spawn },
    );
    expect(third.exitCode).toBe(0);
  });

  it('rejects invalid caller-supplied runId and writes nothing', async () => {
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'hi', cwd: '/tmp/project', readOnly: true, runId: '../bad' },
      { spawn: fakeSpawn([opencodeText('hi')], calls) },
    );
    expect(result.exitCode).toBe(2);
    expect(result.output).toBe('invalid run id "../bad"');
    expect(calls).toHaveLength(0);
    expect(existsSync(join(data, 'runs.jsonl'))).toBe(false);
  });

  it('background worker path records failed run and exit 2 when API key missing', async () => {
    saveAgent({
      name: 'test-api', type: 'openai-compatible', description: 'test API',
      baseUrl: 'https://example.test/v1', model: 'm1', apiKeyEnv: 'TEST_API_KEY',
      notes: [], limits: {},
    });
    delete process.env.TEST_API_KEY;
    const runId = 'run_bgworker1234';
    const result = await runAgent(
      { agent: 'test-api', task: 'Ping', cwd: '/tmp/project', runId },
      { fetch: (async () => { throw new Error('should not fetch'); }) as unknown as typeof fetch },
    );
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('missing key: TEST_API_KEY');
    const runs = readRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId, status: 'failed', exitCode: 2, error: 'missing key: TEST_API_KEY' });
  });

  it('agy run with no result event fails and surfaces stderr', async () => {
    const calls: SpawnCall[] = [];
    const stderrOnly = fakeSpawn([], calls);
    // custom spawn that emits stderr and closes
    const spawn = ((command: string, args: string[]) => {
      calls.push({ command, args });
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.unref = () => {};
      child.kill = () => true;
      setImmediate(() => {
        child.stderr.write('no output produced ... permission denied\n');
        child.stderr.end();
        child.stdout.end();
        setImmediate(() => child.emit('close', 0));
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    const result = await runAgent(
      { agent: 'agy:flash', task: 'Check', cwd: '/tmp/project', readOnly: true },
      { spawn },
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('permission denied');
    const final = readRuns().find((r) => r.runId === result.runId)!;
    expect(final.status).toBe('failed');
    expect(final.exitCode).toBe(1);
  });

  it('agy run with empty result response fails', async () => {
    const calls: SpawnCall[] = [];
    const spawn = ((command: string, args: string[]) => {
      calls.push({ command, args });
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.unref = () => {};
      child.kill = () => true;
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ type: 'init', conversation_id: 'conv_x' }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'result', event: 'result', status: 'SUCCESS', result: { status: 'SUCCESS', response: '' } }) + '\n');
        child.stdout.end();
        setImmediate(() => child.emit('close', 0));
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    const result = await runAgent(
      { agent: 'agy:flash', task: 'Check', cwd: '/tmp/project', readOnly: true },
      { spawn },
    );
    expect(result.exitCode).toBe(1);
    const final = readRuns().find((r) => r.runId === result.runId)!;
    expect(final.status).toBe('failed');
  });

  it('timeout kills child, fails with error timeout and exits 1', async () => {
    const calls: SpawnCall[] = [];
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'slow', cwd: '/tmp/project', readOnly: true, timeoutMs: 50 },
      { spawn: fakeSpawn([], calls, { neverClose: true }) },
    );
    expect(result.exitCode).toBe(1);
    const final = readRuns().find((r) => r.runId === result.runId)!;
    expect(final.status).toBe('failed');
    expect(final.error).toBe('timeout');
  });

  it('continue unknown run exits 2', async () => {
    const result = await runAgent(
      { agent: 'opencode:plan', task: 'More', cwd: '/tmp/project', readOnly: true, continueOf: 'run_missing' },
      { spawn: fakeSpawn([opencodeText('More')], []) },
    );
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('cannot continue "run_missing": no child session recorded');
    expect(existsSync(join(data, 'runs.jsonl'))).toBe(false);
  });
});

describe('status and result commands', () => {
  it('status [runId] prints record JSON and unknown exits 2', async () => {
    appendRun({
      runId: 'run_a', ts: 1000, cwd: process.cwd(), agent: 'opencode:plan',
      agentType: 'opencode', parentLink: 'none', task: 'a task', status: 'succeeded',
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'agenthub', 'status', 'run_a']);
    expect(log).toHaveBeenCalledWith(JSON.stringify(readRuns()[0], null, 2));
    log.mockClear();
    await program.parseAsync(['node', 'agenthub', 'status', 'run_nope']);
    expect(error).toHaveBeenCalledWith('unknown run "run_nope"');
    expect(process.exitCode).toBe(2);
  });

  it('status table lists cwd runs newest first with header, age and 60-char task summary', () => {
    expect(formatAge(1000, 4000)).toBe('3s');
    expect(formatAge(1000, 121000)).toBe('2m');
    expect(formatAge(1000, 3_601_000)).toBe('1h');
    expect(formatAge(1000, 345_601_000)).toBe('4d');
    const cwd = process.cwd();
    appendRun({
      runId: 'run_old', ts: 1000, cwd, agent: 'opencode:plan', agentType: 'opencode',
      parentLink: 'none', task: 'x'.repeat(80), status: 'succeeded',
    });
    appendRun({
      runId: 'run_new', ts: 2000, cwd, agent: 'agy:flash', agentType: 'agy',
      parentLink: 'none', task: 'short task', status: 'running',
    });
    appendRun({
      runId: 'run_other', ts: 3000, cwd: '/elsewhere', agent: 'opencode:plan',
      agentType: 'opencode', parentLink: 'none', task: 'other task', status: 'succeeded',
    });
    const lines = formatStatusTable(
      readRuns().filter((r) => r.cwd === cwd).sort((a, b) => b.ts - a.ts),
      3000,
    ).split('\n');
    expect(lines[0]).toContain('RUN');
    expect(lines[0]).toContain('AGENT');
    expect(lines[0]).toContain('STATUS');
    expect(lines[0]).toContain('AGE');
    expect(lines[0]).toContain('TASK');
    expect(lines[1]).toContain('run_new');
    expect(lines[2]).toContain('run_old');
    expect(lines[2]).toContain('2s');
    expect(lines[2]).toContain('x'.repeat(59) + '…');
    expect(lines.join('\n')).not.toContain('run_other');
  });

  it('result prints output.txt, exits 1 while running and 2 when unknown', async () => {
    const outputFile = join(data, 'output.txt');
    writeFileSync(outputFile, 'Hello from file', 'utf8');
    appendRun({
      runId: 'run_ok', ts: 1000, cwd: process.cwd(), agent: 'opencode:plan',
      agentType: 'opencode', parentLink: 'none', task: 't', status: 'succeeded', outputFile,
    });
    appendRun({
      runId: 'run_busy', ts: 1000, cwd: process.cwd(), agent: 'opencode:plan',
      agentType: 'opencode', parentLink: 'none', task: 't', status: 'running',
    });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerResultCommand(program);
    await program.parseAsync(['node', 'agenthub', 'result', 'run_ok']);
    expect(write).toHaveBeenCalledWith('Hello from file');
    process.exitCode = undefined;
    await program.parseAsync(['node', 'agenthub', 'result', 'run_busy']);
    expect(error).toHaveBeenCalledWith('run run_busy is still running');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await program.parseAsync(['node', 'agenthub', 'result', 'run_missing']);
    expect(error).toHaveBeenCalledWith('unknown run "run_missing"');
    expect(process.exitCode).toBe(2);
  });
});
