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

  it('watch seeds existing rows and emits only new events once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-opencode-watch-'));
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
    // pre-existing row
    db.prepare(`INSERT INTO session_v2 (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('ses_old', null, '/tmp/project', 'Old', 'old', 'plan', null, 0, 0, 0, 1000, 1000);
    db.prepare(`INSERT INTO session_message (session_id,type,seq,data,time_created) VALUES (?,?,?,?,?)`)
      .run('ses_old', 'user', 1, JSON.stringify({ text: 'old msg' }), 1000);

    const adapter = opencodeAdapter(path);
    const seen: string[] = [];
    const stop = adapter.watch({}, (e) => seen.push(`${e.sessionId}:${e.kind}:${e.summary}`), 20);
    await new Promise((r) => setTimeout(r, 80));
    // existing rows must NOT be emitted
    expect(seen).toEqual([]);

    // insert a new session after watch started
    db.prepare(`INSERT INTO session_v2 (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('ses_new', null, '/tmp/project', 'New', 'new', 'plan', null, 0, 0, 0, 2000, 2000);
    db.prepare(`INSERT INTO session_message (session_id,type,seq,data,time_created) VALUES (?,?,?,?,?)`)
      .run('ses_new', 'user', 1, JSON.stringify({ text: 'new msg' }), 2000);

    await new Promise((r) => setTimeout(r, 120));
    // update again to trigger another poll that would see same row
    db.prepare(`UPDATE session_v2 SET time_updated=? WHERE id=?`).run(3000, 'ses_new');
    await new Promise((r) => setTimeout(r, 120));
    stop();
    db.close();

    const newEvents = seen.filter((s) => s.includes('ses_new') && s.includes('new msg'));
    expect(newEvents.length).toBe(1);
    expect(seen.filter((s) => s.includes('ses_old'))).toEqual([]);
  });

  function watchDb(): { path: string; db: DatabaseSync } {
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-opencode-watch-bug-'));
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
    return { path, db };
  }

  it('watch emits tool_result when a running tool part completes with unchanged time_created', async () => {
    const { path, db } = watchDb();
    const running = JSON.stringify({ name: 'bash', state: { status: 'running', input: { command: 'echo hi' } } });
    const completed = JSON.stringify({
      name: 'bash',
      state: { status: 'completed', input: { command: 'echo hi' }, content: [{ text: 'hi' }] },
    });

    const adapter = opencodeAdapter(path);
    const seen: string[] = [];
    const stop = adapter.watch({}, (e) => seen.push(`${e.sessionId}:${e.kind}:${e.summary}`), 20);
    await new Promise((r) => setTimeout(r, 60));
    expect(seen).toEqual([]);

    // (a) tool call starts at t=1000 with running status
    db.prepare(`INSERT INTO session_v2
      (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'ses_a', null, '/tmp/project', 'A', 'a', 'build', null, 0, 0, 0, 1000, 1000,
    );
    db.prepare(`INSERT INTO session_part
      (message_id,session_id,ordinal,type,call_id,data,time_created)
      VALUES (?,?,?,?,?,?,?)`).run('msg_a', 'ses_a', 1, 'tool', 'call_1', running, 1000);
    await new Promise((r) => setTimeout(r, 80));

    expect(seen.filter((s) => s === 'opencode:ses_a:tool_call:bash {"command":"echo hi"}')).toHaveLength(1);
    expect(seen.filter((s) => s.startsWith('opencode:ses_a:tool_result'))).toEqual([]);

    // the same part row completes at t=2000, but time_created stays 1000
    db.prepare(`UPDATE session_part SET data=? WHERE call_id=?`).run(completed, 'call_1');
    db.prepare(`UPDATE session_v2 SET time_updated=? WHERE id=?`).run(2000, 'ses_a');
    await new Promise((r) => setTimeout(r, 120));
    stop();
    db.close();

    expect(seen.filter((s) => s === 'opencode:ses_a:tool_result:hi')).toHaveLength(1);
    expect(seen.filter((s) => s.startsWith('opencode:ses_a:tool_call'))).toHaveLength(1);
  });

  it('watch emits events from every session updated in the same poll', async () => {
    const { path, db } = watchDb();
    db.prepare(`INSERT INTO session_v2
      (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'ses_seed', null, '/tmp/project', 'Seed', 'seed', 'plan', null, 0, 0, 0, 1000, 1000,
    );

    const adapter = opencodeAdapter(path);
    const seen: string[] = [];
    const stop = adapter.watch({}, (e) => seen.push(`${e.sessionId}:${e.kind}:${e.summary}`), 20);
    await new Promise((r) => setTimeout(r, 60));
    expect(seen).toEqual([]);

    // (b) both sessions update in one tick; insertion order gives descending time_updated
    for (const [id, ts, text] of [['ses_a', 2000, 'Message A'], ['ses_b', 1500, 'Message B']] as const) {
      db.prepare(`INSERT INTO session_v2
        (id,parent_id,directory,title,slug,agent,model,tokens_input,tokens_output,cost,time_created,time_updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, null, '/tmp/project', id, id, 'plan', null, 0, 0, 0, ts, ts);
      db.prepare(`INSERT INTO session_message (session_id,type,seq,data,time_created) VALUES (?,?,?,?,?)`)
        .run(id, 'user', 1, JSON.stringify({ text }), ts);
    }
    await new Promise((r) => setTimeout(r, 120));
    stop();
    db.close();

    expect(seen.filter((s) => s === 'opencode:ses_a:user_msg:Message A')).toHaveLength(1);
    expect(seen.filter((s) => s === 'opencode:ses_b:user_msg:Message B')).toHaveLength(1);
    expect(seen.filter((s) => s.includes('ses_seed'))).toEqual([]);
  });
});
