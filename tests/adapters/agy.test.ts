import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractProtoStrings } from '../../src/adapters/protostrings.js';
import { agyAdapter } from '../../src/adapters/agy.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-agy-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function encodeVarint(n: number | bigint): number[] {
  let v = BigInt(n);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeFieldVarint(fieldNum: number, value: number | bigint): number[] {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(value)];
}

function encodeFieldBytes(fieldNum: number, payload: Uint8Array): number[] {
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(payload.length), ...payload];
}

function encodeFieldString(fieldNum: number, text: string): number[] {
  return encodeFieldBytes(fieldNum, new TextEncoder().encode(text));
}

describe('extractProtoStrings', () => {
  it('extracts timestamp and strings from nested protobuf without schema', () => {
    const tsSubmsg = new Uint8Array([
      ...encodeFieldVarint(1, 1797955558),
      ...encodeFieldVarint(2, 5),
    ]);
    const buf = new Uint8Array([
      ...encodeFieldBytes(1, tsSubmsg),
      ...encodeFieldString(3, 'hello world from agy'),
      ...encodeFieldString(4, '469e9ced-98c3-46ee-9619-ebd3875341a4'),
    ]);

    const res = extractProtoStrings(buf);
    expect(res.ts).toBe(1797955558000);
    expect(res.strings).toContain('hello world from agy');
    expect(res.strings).toContain('469e9ced-98c3-46ee-9619-ebd3875341a4');
  });

  it('does not throw on garbage bytes', () => {
    const res = extractProtoStrings(new Uint8Array([0xff, 0xff, 0x01]));
    expect(res.strings).toEqual([]);
    expect(res.ts).toBeUndefined();
  });

  it('recovers printable strings that resemble fixed-width wire tags', () => {
    const buf = new Uint8Array([
      ...encodeFieldString(2, 'assistant'),
    ]);
    const res = extractProtoStrings(buf);
    expect(res.strings).toContain('assistant');
  });
});

describe('agyAdapter', () => {
  it('reads sessions and events from steps table and excludes UUIDs', async () => {
    const root = makeTempDir();
    const projectDir = makeTempDir();
    mkdirSync(projectDir, { recursive: true });

    const dbPath = join(root, 'conv-123.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type TEXT,
        status TEXT,
        metadata BLOB,
        step_payload BLOB
      );
    `);

    const meta0 = new Uint8Array([
      ...encodeFieldBytes(
        1,
        new Uint8Array([...encodeFieldVarint(1, 1797955558), ...encodeFieldVarint(2, 5)]),
      ),
    ]);
    const payload0 = new Uint8Array([
      ...encodeFieldString(3, 'hello world from agy'),
      ...encodeFieldString(4, '469e9ced-98c3-46ee-9619-ebd3875341a4'),
    ]);

    const meta1 = new Uint8Array([
      ...encodeFieldBytes(
        1,
        new Uint8Array([...encodeFieldVarint(1, 1797955600)]),
      ),
    ]);
    const payload1 = new Uint8Array([
      ...encodeFieldString(1, projectDir),
      ...encodeFieldString(2, 'second step output'),
      ...encodeFieldString(3, 'a1b2c3d4e5f60718293a4b5c6d7e8f90'),
    ]);

    const insert = db.prepare(
      'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run(0, 'PLANNER_RESPONSE', 'DONE', meta0, payload0);
    insert.run(1, 'CODE_ACTION', 'DONE', meta1, payload1);
    db.close();

    const adapter = agyAdapter(root);
    const sessions = await adapter.listSessions({});
    expect(adapter.warnings).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'agy:conv-123',
      source: 'agy',
      nativeId: 'conv-123',
      linkKind: 'none',
      project: projectDir,
      startedAt: 1797955558000,
      endedAt: 1797955600000,
    });

    const events = await adapter.readEvents('agy:conv-123');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      sessionId: 'agy:conv-123',
      source: 'agy',
      ts: 1797955558000,
      kind: 'assistant_msg',
      actor: 'agy',
      summary: 'hello world from agy',
      toolName: 'step:PLANNER_RESPONSE',
    });
    expect(events[0]!.body).toContain('hello world from agy');
    expect(events[0]!.body).not.toContain('469e9ced-98c3-46ee-9619-ebd3875341a4');

    expect(events[1]!.body).toContain('second step output');
    expect(events[1]!.body).not.toContain('a1b2c3d4e5f60718293a4b5c6d7e8f90');
  });

  it('prefers the file:// workspace URI over plain directory strings', async () => {
    const root = makeTempDir();
    const workspace = makeTempDir();
    const toolDir = makeTempDir();
    const db = new DatabaseSync(join(root, 'conv-ws.db'));
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type TEXT, status TEXT, metadata BLOB, step_payload BLOB);');
    const payload = new Uint8Array([
      ...encodeFieldString(1, toolDir),
      ...encodeFieldString(2, 'file://' + workspace),
      ...encodeFieldString(3, 'task text for workspace'),
    ]);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(0, '14', '3', new Uint8Array(), payload);
    db.close();
    const [s] = await agyAdapter(root).listSessions({});
    expect(s!.project).toBe(workspace);
  });

  it('skips malformed file:// URIs without crashing listSessions, readEvents or watch', async () => {
    const root = makeTempDir();
    const workspace = makeTempDir();
    const toolDir = makeTempDir();
    const dbPath = join(root, 'conv-bad-uri.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type TEXT, status TEXT, metadata BLOB, step_payload BLOB);');
    const insert = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');

    // Malformed percent-encoding appears before the valid workspace URI in the same row.
    insert.run(
      0,
      'PLANNER_RESPONSE',
      'DONE',
      new Uint8Array(0),
      new Uint8Array([
        ...encodeFieldString(1, `file://${toolDir}/100%done`),
        ...encodeFieldString(2, 'file://' + workspace),
        ...encodeFieldString(3, 'task text with bad URI'),
      ]),
    );

    const adapter = agyAdapter(root);
    const sessions = await adapter.listSessions({});
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.project).toBe(workspace);

    const events = await adapter.readEvents('agy:conv-bad-uri');
    expect(events).toHaveLength(1);
    expect(events[0]!.body).toContain('task text with bad URI');

    const seen: string[] = [];
    const stop = adapter.watch({}, (e) => {
      seen.push(e.body ?? e.summary);
    }, 50);
    try {
      insert.run(
        1,
        'CODE_ACTION',
        'DONE',
        new Uint8Array(0),
        new Uint8Array([
          ...encodeFieldString(1, 'file:///tmp/%s'),
          ...encodeFieldString(2, toolDir),
          ...encodeFieldString(3, 'appended step with bad URI'),
        ]),
      );
      await new Promise((r) => setTimeout(r, 250));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain('appended step with bad URI');
    } finally {
      stop();
      db.close();
    }
  });

  it('missing root returns empty without warnings', async () => {
    const missing = join(tmpdir(), `agenthub-missing-agy-${Date.now()}-${Math.random()}`);
    const adapter = agyAdapter(missing);
    const sessions = await adapter.listSessions({});
    expect(sessions).toEqual([]);
    expect(adapter.warnings).toEqual([]);
  });

  it('missing steps table yields warning not throw', async () => {
    const root = makeTempDir();
    const db = new DatabaseSync(join(root, 'bad.db'));
    db.exec('CREATE TABLE other (id INTEGER);');
    db.close();

    const adapter = agyAdapter(root);
    const sessions = await adapter.listSessions({});
    expect(sessions).toEqual([]);
    expect(adapter.warnings).toHaveLength(1);
  });

  it('watch emits newly appended steps', async () => {
    const root = makeTempDir();
    const dbPath = join(root, 'conv-watch.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type TEXT,
        status TEXT,
        metadata BLOB,
        step_payload BLOB
      );
    `);
    const insert = db.prepare(
      'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run(0, 'USER_INPUT', 'DONE', new Uint8Array(0), new Uint8Array(encodeFieldString(1, 'initial prompt')));

    const adapter = agyAdapter(root);
    const seen: string[] = [];
    const stop = adapter.watch({}, (e) => {
      seen.push(e.summary);
    }, 50);

    try {
      insert.run(
        1,
        'PLANNER_RESPONSE',
        'DONE',
        new Uint8Array(0),
        new Uint8Array(encodeFieldString(1, 'streamed reply')),
      );
      await new Promise((r) => setTimeout(r, 250));
      expect(seen).toEqual(['streamed reply']);
    } finally {
      stop();
      db.close();
    }
  });
});
