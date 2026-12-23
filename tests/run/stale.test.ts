import { EventEmitter } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRunCommands } from '../../src/commands/run.js';
import { runAgent, startBackground, type SignalSource } from '../../src/run/run.js';
import { appendRun, isStale, readRuns, type RunRecord } from '../../src/run/store.js';
import { readEvents } from '../../src/team/channel.js';
import { runsFile } from '../../src/paths.js';

const savedEnv = { ...process.env };
const savedExitCode = process.exitCode;
let home: string;
let data: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-stale-home-'));
  data = mkdtempSync(join(tmpdir(), 'agenthub-stale-data-'));
  process.env.AGENTHUB_HOME = home;
  process.env.AGENTHUB_DATA = data;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  process.exitCode = undefined;
});

afterEach(() => {
  process.env = { ...savedEnv };
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

function record(partial: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: 'run_stale1', ts: 1_000, cwd: process.cwd(), agent: 'opencode:plan',
    agentType: 'opencode', parentLink: 'none', task: 'stale task', status: 'running', ...partial,
  };
}

class FakeSignals extends EventEmitter implements SignalSource {}

describe('stale run lifecycle', () => {
  it('only treats running records as stale and prioritizes provided PID liveness', () => {
    const now = 10_000_000;
    expect(isStale(record({ ts: now - 6 * 60 * 60 * 1000 - 1 }), now)).toBe(true);
    expect(isStale(record({ ts: now - 60_000 }), now)).toBe(false);
    expect(isStale(record({ ts: now - 7 * 60 * 60 * 1000, pid: 10 }), now, () => true)).toBe(false);
    expect(isStale(record({ pid: 10 }), now, () => false)).toBe(true);
    expect(isStale(record({ status: 'failed', ts: 1 }), now, () => false)).toBe(false);
  });

  it('shows stale running status and prunes by appending failed records', async () => {
    appendRun(record({ ts: Date.now() - 7 * 60 * 60 * 1000 }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = new Command();
    registerRunCommands(program);

    await program.parseAsync(['node', 'agenthub', 'status']);
    expect(log.mock.calls[0]?.[0]).toContain('running (stale)');

    log.mockClear();
    await program.parseAsync(['node', 'agenthub', 'status', '--prune-stale']);
    expect(readRuns()[0]).toMatchObject({ status: 'failed', error: 'stale', exitCode: 1 });
    expect(readRuns()[0]?.endedAt).toEqual(expect.any(Number));
    expect(log.mock.calls.at(-1)?.[0]).toBe('pruned 1 stale run(s)');
    expect(readFileSync(runsFile(), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('handles %s by killing the child and finalizing the team as failed', async (signal, expectedCode) => {
    const signals = new FakeSignals();
    let killSignal: string | undefined;
    const spawn = ((command: string, args: string[], options: unknown) => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: (value?: string) => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = (value?: string) => {
        killSignal = value;
        return true;
      };
      setImmediate(() => signals.emit(signal));
      return child as unknown as import('node:child_process').ChildProcessWithoutNullStreams;
    }) as typeof import('node:child_process').spawn;

    const result = await runAgent(
      { agent: 'opencode:plan', task: 'cancel me', cwd: process.cwd(), readOnly: true, team: 'stale-test', teamNew: true },
      { spawn, signalSource: signals, now: () => Date.now(), ensureOpencodeService: () => {} },
    );

    expect(result.exitCode).toBe(expectedCode);
    expect(killSignal).toBe('SIGTERM');
    const lines = readFileSync(runsFile(), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as RunRecord);
    expect(lines[0]).toMatchObject({ status: 'running', pid: process.pid });
    expect(lines.at(-1)).toMatchObject({ status: 'failed', error: 'killed', exitCode: expectedCode });
    expect(lines.at(-1)?.endedAt).toEqual(expect.any(Number));
    const teamEvents = readEvents(process.cwd(), lines.at(-1)!.team!);
    expect(teamEvents.at(-1)).toMatchObject({ kind: 'left', status: 'failed' });
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(signals.listenerCount('SIGHUP')).toBe(0);
  });

  it('records the detached worker PID for background runs', () => {
    let options: { detached?: boolean } | undefined;
    const spawn = ((command: string, args: string[], spawnOptions: { detached?: boolean }) => {
      options = spawnOptions;
      return { pid: 43210, unref() {} };
    }) as unknown as typeof import('node:child_process').spawn;
    // Use the ordinary start path without launching a real agent process.
    const result = startBackground(
      { agent: 'opencode:plan', task: 'background', cwd: process.cwd(), readOnly: true },
      { spawn, now: () => Date.now() },
    );
    expect(result.exitCode).toBe(0);
    expect(options?.detached).toBe(true);
    expect(readRuns()[0]).toMatchObject({ status: 'running', pid: 43210 });
  });
});

