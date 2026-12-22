import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendRun, readRuns, countRuns, type RunRecord } from '../../src/run/store.js';
import { saveAgent } from '../../src/agents/registry.js';

const saved = { ...process.env };
let home: string;
let data: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-run-home-'));
  data = mkdtempSync(join(tmpdir(), 'agenthub-run-data-'));
  process.env.AGENTHUB_HOME = home;
  process.env.AGENTHUB_DATA = data;
});
afterEach(() => {
  process.env = { ...saved };
  rmSync(home, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

function record(partial: Partial<RunRecord>): RunRecord {
  return {
    runId: 'run_1', ts: Date.now(), cwd: '/tmp/project', agent: 'qwen', agentType: 'openai-compatible',
    parentLink: 'none', task: 'test', status: 'running', ...partial,
  };
}

describe('run store', () => {
  it('keeps one latest record per runId', () => {
    appendRun(record({ status: 'running' }));
    appendRun(record({ status: 'succeeded', exitCode: 0, endedAt: Date.now() }));
    expect(readRuns()).toHaveLength(1);
    expect(readRuns()[0]!.status).toBe('succeeded');
  });

  it('countRuns ignores rejected and old records and honors groups', () => {
    const now = 2000000000000;
    appendRun(record({ runId: 'a', ts: now - 1000, agent: 'group-a', parentClaudeSession: 'abc', status: 'succeeded' }));
    appendRun(record({ runId: 'c', ts: now - 1000, agent: 'group-a', parentClaudeSession: 'xyz', status: 'rejected' }));
    saveAgent({ name: 'qwen', type: 'openai-compatible', description: '', group: 'group-a', notes: [], limits: {} });
    const def = { name: 'qwen', type: 'openai-compatible' as const, description: '', group: 'group-a', notes: [], limits: {} };
    expect(countRuns(def, 'abc', now)).toEqual({ session: 1, day: 1 });
  });
});
