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

  it('countRuns counts runs of all agents sharing a group', () => {
    const now = 2000000000000;
    saveAgent({ name: 'qwen-a', type: 'openai-compatible', description: '', group: 'g1', notes: [], limits: {} });
    saveAgent({ name: 'qwen-b', type: 'openai-compatible', description: '', group: 'g1', notes: [], limits: {} });
    appendRun(record({ runId: 'r1', ts: now - 1000, agent: 'qwen-a', parentClaudeSession: 's1', status: 'succeeded' }));
    appendRun(record({ runId: 'r2', ts: now - 2000, agent: 'qwen-b', parentClaudeSession: 's1', status: 'succeeded' }));
    appendRun(record({ runId: 'r3', ts: now - 3000, agent: 'other', parentClaudeSession: 's1', status: 'succeeded' }));
    const def = { name: 'qwen-a', type: 'openai-compatible' as const, description: '', group: 'g1', notes: [], limits: {} };
    expect(countRuns(def, 's1', now)).toEqual({ session: 2, day: 2 });
  });

  it('readRuns skips malformed/missing-field records without crashing', async () => {
    appendRun(record({ runId: 'good', ts: 1000, status: 'succeeded' }));
    const { appendFileSync } = await import('node:fs');
    const { runsFile } = await import('../../src/paths.js');
    appendFileSync(runsFile(), '{"runId":"run_bad","status":"succeeded"}\n', 'utf8');
    appendFileSync(runsFile(), 'not json\n', 'utf8');
    appendFileSync(runsFile(), '{"agent":"x","task":"t","cwd":"/","ts":1,"status":"succeeded"}\n', 'utf8');
    const runs = readRuns();
    expect(runs.map((r) => r.runId)).toEqual(['good']);
  });
});
