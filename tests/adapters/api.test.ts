import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendRun } from '../../src/run/store.js';
import { apiAdapter } from '../../src/adapters/api.js';

const saved = { ...process.env };
let home: string;
let data: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agenthub-api-home-'));
  data = mkdtempSync(join(tmpdir(), 'agenthub-api-data-'));
  process.env.AGENTHUB_HOME = home;
  process.env.AGENTHUB_DATA = data;
});
afterEach(() => { process.env = { ...saved }; rmSync(home, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }); });

describe('api adapter', () => {
  it('creates a session with the Claude parent', async () => {
    appendRun({ runId: 'run_abc', ts: 1000, cwd: '/tmp/project', agent: 'qwen', agentType: 'openai-compatible', parentClaudeSession: 'abc', parentLink: 'exact', task: 'Hello', status: 'succeeded' });
    const sessions = await apiAdapter().listSessions({});
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: 'api:run_abc', parentId: 'claude:abc', linkKind: 'exact' });
  });
});
