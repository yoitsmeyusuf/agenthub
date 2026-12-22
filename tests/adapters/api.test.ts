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

  it('watch emits each event once even when other runs change', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(data, 'runs', 'run_watch1');
    mkdirSync(dir, { recursive: true });
    const eventsFile = join(dir, 'events.jsonl');
    writeFileSync(eventsFile, JSON.stringify({ type: 'text', ts: 1001, text: 'hello' }) + '\n', 'utf8');
    appendRun({ runId: 'run_watch1', ts: 1000, cwd: '/tmp/project', agent: 'qwen', agentType: 'openai-compatible', parentLink: 'none', task: 'Hello', status: 'running', eventsFile });

    const adapter = apiAdapter();
    const seen: string[] = [];
    const stop = adapter.watch({}, (e) => seen.push(`${e.sessionId}:${e.kind}:${e.summary}`), 20);
    await new Promise((r) => setTimeout(r, 80));
    const countAfterFirst = seen.length;
    expect(countAfterFirst).toBeGreaterThan(0);

    // another run changes (new run appended) - should NOT re-emit run_watch1 events
    appendRun({ runId: 'run_other', ts: 2000, cwd: '/tmp/project', agent: 'qwen', agentType: 'openai-compatible', parentLink: 'none', task: 'Other', status: 'running' });
    await new Promise((r) => setTimeout(r, 80));
    stop();

    const run1Events = seen.filter((s) => s.startsWith('api:run_watch1:'));
    // each original run_watch1 event emitted exactly once
    const unique = new Set(run1Events);
    expect(run1Events.length).toBe(unique.size);
  });
});
