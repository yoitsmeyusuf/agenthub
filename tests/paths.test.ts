import { describe, it, expect, afterEach } from 'vitest';
import { claudeProjectDirName, runsFile, agentsFile, runDir, overridesFile } from '../src/paths.js';

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

describe('paths', () => {
  it('claude project dir name', () => {
    expect(claudeProjectDirName('/home/win11/workspace/agenthub')).toBe('-home-win11-workspace-agenthub');
    expect(claudeProjectDirName('/a/b.c_d')).toBe('-a-b-c-d');
  });
  it('honors AGENTHUB_DATA and AGENTHUB_HOME', () => {
    process.env.AGENTHUB_DATA = '/tmp/x';
    process.env.AGENTHUB_HOME = '/tmp/y';
    expect(runsFile()).toBe('/tmp/x/runs.jsonl');
    expect(runDir('run_1')).toBe('/tmp/x/runs/run_1');
    expect(agentsFile()).toBe('/tmp/y/agents.json');
    expect(overridesFile('/p')).toBe('/p/.agenthub/overrides.json');
  });
});
