import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { opencodeAdapter } from '../../src/adapters/opencode.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixtureDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-opencode-'));
  dirs.push(dir);
  const path = join(dir, 'opencode.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT, parent_id TEXT, directory TEXT, title TEXT, slug TEXT,
      agent TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER,
      cost REAL, time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE session_message (
      session_id TEXT, type TEXT, seq INTEGER, data TEXT, time_created INTEGER
    );
    CREATE TABLE session_part (
      message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT,
      call_id TEXT, data TEXT, time_created INTEGER
    );
  `);

  db.prepare(`INSERT INTO session_v2
    (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'ses_parent', null, '/tmp/project', 'Parent session', 'parent', 'build',
    JSON.stringify({ id: 'auto', providerID: 'github-copilot' }), 10, 20, 0.01, 1000, 5000,
  );
  db.prepare(`INSERT INTO session_v2
    (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'ses_child', 'ses_parent', '/tmp/project', null, 'child-slug', 'plan',
    JSON.stringify({ id: 'auto', providerID: 'github-copilot' }), 30, 40, 0.02, 2000, 6000,
  );

  db.prepare(`INSERT INTO session_message (session_id,type,seq,data,time_created)
    VALUES (?,?,?,?,?)`).run('ses_child', 'user', 1, JSON.stringify({ text: 'Investigate the code' }), 2100);
  db.prepare(`INSERT INTO session_message (session_id,type,seq,data,time_created)
    VALUES (?,?,?,?,?)`).run('ses_child', 'idle', 2, JSON.stringify({ outcome: 'succeeded' }), 2200);

  db.prepare(`INSERT INTO session_part
    (message_id,session_id,ordinal,type,call_id,data,time_created)
    VALUES (?,?,?,?,?,?,?)`).run(
      'msg_assistant', 'ses_child', 1, 'tool', 'call_1',
      JSON.stringify({ name: 'task', state: { status: 'completed', input: { prompt: 'x' }, content: [{ text: 'tool output' }] } }),
      2300,
    );
  db.prepare(`INSERT INTO session_part
    (message_id,session_id,ordinal,type,call_id,data,time_created)
    VALUES (?,?,?,?,?,?,?)`).run(
      'msg_assistant', 'ses_child', 2, 'text', null,
      JSON.stringify({ text: 'Final assistant answer' }),
      2400,
    );
  db.close();
  return path;
}

describe('OpenCode adapter', () => {
  it('reads sessions and events', async () => {
    const adapter = opencodeAdapter(fixtureDb());
    const sessions = await adapter.listSessions({});

    expect(sessions).toHaveLength(2);
    const child = sessions.find(s => s.nativeId === 'ses_child')!;
    expect(child.parentId).toBe('opencode:ses_parent');
    expect(child.linkKind).toBe('exact');
    expect(child.title).toBe('child-slug');
    expect(child.model).toBe('github-copilot/auto');

    const events = await adapter.readEvents('opencode:ses_child');
    expect(events.map(e => e.kind)).toEqual(['user_msg', 'delegation', 'tool_result', 'assistant_msg']);
  });

  it('missing table yields warning not throw', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-opencode-empty-'));
    dirs.push(dir);
    const path = join(dir, 'empty.db');
    const db = new DatabaseSync(path);
    db.close();

    const adapter = opencodeAdapter(path);
    expect(await adapter.listSessions({})).toEqual([]);
    expect(adapter.warnings).toHaveLength(1);
  });
});
