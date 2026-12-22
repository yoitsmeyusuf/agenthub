import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addNote,
  getAgent,
  loadAgents,
  removeAgent,
  saveAgent,
  setLimit,
  type AgentDef,
} from '../../src/agents/registry.js';
import { saveSecret } from '../../src/agents/secrets.js';
import { appendRun, countRuns } from '../../src/run/store.js';
import { agentsFile, overridesFile } from '../../src/paths.js';

const savedEnv = { ...process.env };
let tempHome: string;
let tempProject: string;
let tempData: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'agenthub-reg-home-'));
  tempProject = mkdtempSync(join(tmpdir(), 'agenthub-reg-proj-'));
  tempData = mkdtempSync(join(tmpdir(), 'agenthub-reg-data-'));
  process.env.AGENTHUB_HOME = tempHome;
  process.env.AGENTHUB_DATA = tempData;
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(tempProject, { recursive: true, force: true });
  rmSync(tempData, { recursive: true, force: true });
});

describe('agent registry', () => {
  it('lists builtins with no config file present', () => {
    const agents = loadAgents();
    const names = agents.map((a) => a.name);
    expect(names).toEqual([
      'opencode:plan',
      'opencode:build',
      'agy:flash',
      'agy:pro',
      'agy:edit',
    ]);
    expect(agents.every((a) => a.builtin === true)).toBe(true);
    expect(getAgent('opencode:plan')?.opencodeAgent).toBe('plan');
    expect(getAgent('opencode:build')?.opencodeAgent).toBe('build');
    expect(getAgent('agy:flash')).toMatchObject({ agyTier: 'flash', agyMode: 'read-only' });
    expect(getAgent('agy:pro')).toMatchObject({ agyTier: 'pro', agyMode: 'read-only' });
    expect(getAgent('agy:edit')).toMatchObject({ agyTier: 'flash', agyMode: 'accept-edits' });
  });

  it('saveAgent then getAgent roundtrips without storing secrets in agents.json', () => {
    const secretVal = 'sk-super-secret-value-999';
    saveSecret('QWEN_API_KEY', secretVal);

    const def: AgentDef = {
      name: 'qwen-coder',
      type: 'openai-compatible',
      description: 'Qwen coding assistant',
      model: 'qwen3-coder',
      baseUrl: 'https://api.example.com/v1',
      apiKeyEnv: 'QWEN_API_KEY',
      group: 'coding',
      notes: ['Prefer small diffs'],
      limits: { perSession: 5, perDay: 20 },
    };
    saveAgent(def);

    const loaded = getAgent('qwen-coder');
    expect(loaded).toEqual(def);

    const raw = readFileSync(agentsFile(), 'utf8');
    expect(raw).not.toContain(secretVal);
    expect(raw).toContain('QWEN_API_KEY');
  });

  it('refuses to remove builtins and removes custom agents', () => {
    expect(removeAgent('opencode:plan')).toBe(false);
    expect(getAgent('opencode:plan')).toBeDefined();
    expect(removeAgent('does-not-exist')).toBe(false);

    saveAgent({
      name: 'custom-one',
      type: 'anthropic',
      description: 'Custom Claude API',
      model: 'claude-sonnet-4-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      notes: [],
      limits: {},
    });
    expect(getAgent('custom-one')).toBeDefined();
    expect(removeAgent('custom-one')).toBe(true);
    expect(getAgent('custom-one')).toBeUndefined();
  });

  it('project override appends notes after global notes and replaces perSession only', () => {
    addNote('opencode:plan', 'global note');
    setLimit('opencode:plan', { perSession: 10, perDay: 50 });

    addNote('opencode:plan', 'project note', { project: tempProject });
    setLimit('opencode:plan', { perSession: 2 }, { project: tempProject });

    const projAgent = getAgent('opencode:plan', tempProject);
    expect(projAgent?.notes).toEqual(['global note', 'project note']);
    expect(projAgent?.limits).toEqual({ perSession: 2, perDay: 50 });

    const globalAgent = getAgent('opencode:plan');
    expect(globalAgent?.notes).toEqual(['global note']);
    expect(globalAgent?.limits).toEqual({ perSession: 10, perDay: 50 });

    const overrideJson = JSON.parse(readFileSync(overridesFile(tempProject), 'utf8'));
    expect(overrideJson).toEqual({
      'opencode:plan': {
        notes: ['project note'],
        limits: { perSession: 2 },
      },
    });
  });

  it('throws when adding note or limit to an unknown agent', () => {
    expect(() => addNote('unknown-agent', 'note')).toThrow();
    expect(() => setLimit('unknown-agent', { perDay: 3 })).toThrow();
  });

  it('saveAgent persists group and model on builtin overrides', () => {
    saveAgent({
      name: 'opencode:plan',
      type: 'opencode',
      description: 'OpenCode read-only planning & analysis',
      model: 'opencode/big-pickle',
      group: 'oc',
      notes: ['Keep diffs small'],
      limits: { perSession: 2 },
      disabled: false,
    });

    expect(getAgent('opencode:plan')).toMatchObject({
      name: 'opencode:plan',
      type: 'opencode',
      builtin: true,
      opencodeAgent: 'plan',
      model: 'opencode/big-pickle',
      group: 'oc',
      notes: ['Keep diffs small'],
      limits: { perSession: 2 },
      disabled: false,
    });

    const store = JSON.parse(readFileSync(agentsFile(), 'utf8'));
    expect(store.overrides['opencode:plan']).toEqual({
      notes: ['Keep diffs small'],
      limits: { perSession: 2 },
      disabled: false,
      group: 'oc',
      model: 'opencode/big-pickle',
    });
  });

  it('countRuns shares the group budget across builtin agents saved with a shared group', () => {
    const shared = {
      type: 'opencode' as const,
      group: 'oc',
      notes: [],
      limits: { perSession: 2 },
    };
    saveAgent({ ...shared, name: 'opencode:plan', description: 'plan' });
    saveAgent({ ...shared, name: 'opencode:build', description: 'build' });

    const plan = getAgent('opencode:plan');
    const build = getAgent('opencode:build');
    expect(plan?.group).toBe('oc');
    expect(build?.group).toBe('oc');

    const now = 2000000000000;
    appendRun({
      runId: 'r1',
      ts: now - 1000,
      cwd: tempProject,
      agent: 'opencode:plan',
      agentType: 'opencode',
      parentClaudeSession: 's1',
      parentLink: 'exact',
      task: 'first',
      status: 'succeeded',
    });
    appendRun({
      runId: 'r2',
      ts: now - 2000,
      cwd: tempProject,
      agent: 'opencode:build',
      agentType: 'opencode',
      parentClaudeSession: 's1',
      parentLink: 'exact',
      task: 'second',
      status: 'succeeded',
    });

    expect(countRuns(plan!, 's1', now)).toEqual({ session: 2, day: 2 });
    expect(countRuns(build!, 's1', now)).toEqual({ session: 2, day: 2 });
  });
});
