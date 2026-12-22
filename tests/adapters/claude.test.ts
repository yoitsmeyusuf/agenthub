import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAdapter } from '../../src/adapters/claude.js';
import type { AgentEvent } from '../../src/model.js';

const UUID = '11111111-1111-1111-1111-111111111111';
const AGENT_ID = 'a1b2c3d';

function j(obj: unknown): string {
  return JSON.stringify(obj);
}

async function writeSession(root: string) {
  const proj = join(root, '-home-win11-workspace-agenthub');
  await mkdir(proj, { recursive: true });
  const sessionFile = join(proj, `${UUID}.jsonl`);
  const lines = [
    j({ type: 'user', uuid: 'u1', parentUuid: null, isSidechain: false, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:00:00.000Z', message: { role: 'user', content: 'run the plan please' } }),
    j({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', isSidechain: false, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:00:05.000Z', requestId: 'req_1', message: { role: 'assistant', model: 'claude-sonnet-4-20250514', id: 'msg_1', type: 'message', usage: { input_tokens: 10, output_tokens: 20 }, content: [
      { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'opencode run --agent plan "x"', description: 'run opencode' } },
    ] } }),
    j({ type: 'user', uuid: 'u2', parentUuid: 'a1', isSidechain: false, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:00:10.000Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok done', is_error: false },
    ] } }),
    j({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', isSidechain: false, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:00:15.000Z', requestId: 'req_2', message: { role: 'assistant', model: 'claude-sonnet-4-20250514', id: 'msg_2', type: 'message', usage: { input_tokens: 5, output_tokens: 5 }, content: [
      { type: 'text', text: 'All finished.' },
    ] } }),
    // should be skipped: isMeta
    j({ type: 'user', uuid: 'umeta', parentUuid: 'a2', isSidechain: false, isMeta: true, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:00:16.000Z', message: { role: 'user', content: 'meta summary' } }),
    // should be skipped: unknown type
    j({ type: 'api-request', timestamp: '2026-12-22T10:00:17.000Z', data: {} }),
  ];
  await writeFile(sessionFile, lines.join('\n') + '\n', 'utf8');

  // subagent
  const subDir = join(proj, UUID, 'subagents');
  await mkdir(subDir, { recursive: true });
  const meta = {
    agentId: AGENT_ID,
    agentType: 'Explore',
    parentSessionId: UUID,
    toolUseId: 'toolu_sub_1',
    timestamp: '2026-12-22T10:01:00.000Z',
  };
  await writeFile(join(subDir, `agent-${AGENT_ID}.meta.json`), JSON.stringify(meta), 'utf8');
  const subLines = [
    j({ type: 'user', uuid: 'su1', parentUuid: null, isSidechain: true, agentId: AGENT_ID, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:01:01.000Z', message: { role: 'user', content: 'find stuff' } }),
    j({ type: 'assistant', uuid: 'sa1', parentUuid: 'su1', isSidechain: true, agentId: AGENT_ID, cwd: '/home/win11/workspace/agenthub', sessionId: UUID, version: '2.0.0', timestamp: '2026-12-22T10:01:05.000Z', requestId: 'req_s1', message: { role: 'assistant', model: 'claude-haiku-4-5-20251001', id: 'msg_s1', type: 'message', usage: { input_tokens: 1, output_tokens: 1 }, content: [
      { type: 'text', text: 'found it' },
    ] } }),
  ];
  await writeFile(join(subDir, `agent-${AGENT_ID}.jsonl`), subLines.join('\n') + '\n', 'utf8');

  return { proj, sessionFile, subDir };
}

describe('claudeAdapter', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'agenthub-claude-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('lists sessions including subagent with exact parent link', async () => {
    await writeSession(root);
    const adapter = claudeAdapter(root);
    const sessions = await adapter.listSessions({});
    expect(sessions).toHaveLength(2);

    const parent = sessions.find((s) => s.nativeId === UUID)!;
    expect(parent).toBeTruthy();
    expect(parent.source).toBe('claude');
    expect(parent.project).toBe('/home/win11/workspace/agenthub');
    expect(parent.title).toBe('run the plan please');
    expect(parent.linkKind).toBe('none');
    expect(parent.startedAt).toBe(Date.parse('2026-12-22T10:00:00.000Z'));
    expect(parent.endedAt).toBe(Date.parse('2026-12-22T10:00:17.000Z'));

    const child = sessions.find((s) => s.nativeId === `${UUID}/agent-${AGENT_ID}`)!;
    expect(child).toBeTruthy();
    expect(child.parentId).toBe(`claude:${UUID}`);
    expect(child.linkKind).toBe('exact');
    expect(child.agent).toBe('Explore');
    expect(child.meta?.toolUseId).toBe('toolu_sub_1');
  });

  it('reads events and maps kinds correctly', async () => {
    await writeSession(root);
    const adapter = claudeAdapter(root);
    const events = await adapter.readEvents(`claude:${UUID}`);
    expect(events.map((e) => e.kind)).toEqual(['user_msg', 'delegation', 'tool_result', 'assistant_msg']);

    const user = events[0];
    expect(user.summary).toBe('run the plan please');
    expect(user.actor).toBe('user');

    const del = events[1];
    expect(del.kind).toBe('delegation');
    expect(del.toolName).toBe('Bash');
    expect(del.callId).toBe('toolu_01');
    expect(del.summary).toContain('opencode run');

    const res = events[2];
    expect(res.kind).toBe('tool_result');
    expect(res.callId).toBe('toolu_01');
    expect(res.summary).toContain('ok done');

    const asst = events[3];
    expect(asst.kind).toBe('assistant_msg');
    expect(asst.actor).toBe('assistant');
    expect(asst.summary).toBe('All finished.');
  });

  it('skips partial trailing line (precise)', async () => {
    const proj = join(root, '-p2');
    await mkdir(proj, { recursive: true });
    const file = join(proj, `22222222-2222-2222-2222-222222222222.jsonl`);
    const first = j({ type: 'user', uuid: 'u1', parentUuid: null, isSidechain: false, cwd: '/p2', sessionId: '22222222-2222-2222-2222-222222222222', version: '2.0.0', timestamp: '2026-12-22T10:00:00.000Z', message: { role: 'user', content: 'hello' } });
    await writeFile(file, first + '\n', 'utf8');

    const adapter = claudeAdapter(root);
    const seen: AgentEvent[] = [];
    const stop = adapter.watch({}, (e) => seen.push(e), 30);
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.length).toBe(1);

    // append partial (no newline)
    await appendFile(file, '{"type":"user","uuid":"u2"', 'utf8');
    await new Promise((r) => setTimeout(r, 120));
    expect(seen.length).toBe(1);

    // complete the partial line with rest + newline
    const completedRest = ',"parentUuid":"u1","isSidechain":false,"cwd":"/p2","sessionId":"22222222-2222-2222-2222-222222222222","version":"2.0.0","timestamp":"2026-12-22T10:00:05.000Z","message":{"role":"user","content":"second"}}\n';
    await appendFile(file, completedRest, 'utf8');
    await new Promise((r) => setTimeout(r, 150));
    stop();
    expect(seen.length).toBe(2);
    expect(seen[1].summary).toBe('second');
  });

  it('emits exactly one event when an emoji is split across appends mid-codepoint', async () => {
    const proj = join(root, '-p-emoji');
    await mkdir(proj, { recursive: true });
    const file = join(proj, `33333333-3333-3333-3333-333333333333.jsonl`);
    // First complete line so watcher has a baseline session.
    const first = j({ type: 'user', uuid: 'u1', parentUuid: null, isSidechain: false, cwd: '/p-emoji', sessionId: '33333333-3333-3333-3333-333333333333', version: '2.0.0', timestamp: '2026-12-22T10:00:00.000Z', message: { role: 'user', content: 'hello' } });
    await writeFile(file, first + '\n', 'utf8');

    const adapter = claudeAdapter(root);
    const seen: AgentEvent[] = [];
    const stop = adapter.watch({}, (e) => seen.push(e), 30);
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.length).toBe(1);

    const second = j({ type: 'user', uuid: 'u2', parentUuid: 'u1', isSidechain: false, cwd: '/p-emoji', sessionId: '33333333-3333-3333-3333-333333333333', version: '2.0.0', timestamp: '2026-12-22T10:00:05.000Z', message: { role: 'user', content: 'hi 😀 there' } }) + '\n';
    const bytes = Buffer.from(second, 'utf8');
    // Find the emoji bytes and split in the middle of the multibyte sequence.
    const emoji = Buffer.from('😀');
    const emojiIdx = bytes.indexOf(emoji);
    expect(emojiIdx).toBeGreaterThan(-1);
    const splitAt = emojiIdx + 1; // mid-codepoint
    const { appendFile } = await import('node:fs/promises');
    await appendFile(file, bytes.subarray(0, splitAt));
    await new Promise((r) => setTimeout(r, 120));
    // No complete line should be emitted yet.
    expect(seen.length).toBe(1);

    await appendFile(file, bytes.subarray(splitAt));
    await new Promise((r) => setTimeout(r, 150));
    stop();
    expect(seen.length).toBe(2);
    expect(seen[1].summary).toBe('hi 😀 there');
  });

  it('watch does not warn on partial trailing line and does not leak events when cwd appears later (finding 8)', async () => {
    const proj = join(root, '-proj-b');
    await mkdir(proj, { recursive: true });
    const file = join(proj, `44444444-4444-4444-4444-444444444444.jsonl`);
    // First line has no cwd (file-history-snapshot like) - session project unknown.
    const first = j({ type: 'file-history-snapshot', messageId: 'm1', snapshot: { trackedFileBackups: {} }, isSnapshotUpdate: false });
    await writeFile(file, first + '\n', 'utf8');

    const adapter = claudeAdapter(root);
    const seen: AgentEvent[] = [];
    const seenSessions: string[] = [];
    const stop = adapter.watch({ project: '/proj/A' }, (e, s) => {
      seen.push(e);
      seenSessions.push(s.project);
    }, 30);
    await new Promise((r) => setTimeout(r, 120));

    // Append a half-written second line that contains cwd for /proj/B but no newline yet.
    const partial = '{"type":"user","uuid":"u1","parentUuid":null,"isSidechain":false,"cwd":"/proj/B","sessionId":"44444444-4444-4444-4444-444444444444","version":"2.0.0","timestamp":"2026-12-22T10:00:00.000Z","message":{"role":"user","content":"secret from B"';
    await appendFile(file, partial, 'utf8');
    await new Promise((r) => setTimeout(r, 150));

    // No events should leak, and no spurious parse warning should be emitted.
    expect(seen.length).toBe(0);
    expect(adapter.warnings.filter((w) => w.includes('unparseable'))).toEqual([]);

    // Complete the line and append a follow-up assistant line from /proj/B.
    await appendFile(file, '}}\n', 'utf8');
    const second = j({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', isSidechain: false, cwd: '/proj/B', sessionId: '44444444-4444-4444-4444-444444444444', version: '2.0.0', timestamp: '2026-12-22T10:00:05.000Z', requestId: 'req_1', message: { role: 'assistant', model: 'claude-sonnet-4-20250514', id: 'msg_1', type: 'message', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'reply from B' }] } });
    await appendFile(file, second + '\n', 'utf8');
    await new Promise((r) => setTimeout(r, 200));
    stop();

    // Still no events leaked to /proj/A watcher.
    expect(seen.length).toBe(0);
    expect(seenSessions).toEqual([]);
    expect(adapter.warnings.filter((w) => w.includes('unparseable'))).toEqual([]);
  });

  it('watch refreshes empty project when cwd appears later (finding 8)', async () => {
    const proj = join(root, '-proj-late');
    await mkdir(proj, { recursive: true });
    const file = join(proj, `55555555-5555-5555-5555-555555555555.jsonl`);
    // First record has no cwd.
    const first = j({ type: 'file-history-snapshot', messageId: 'm1', snapshot: { trackedFileBackups: {} }, isSnapshotUpdate: false });
    await writeFile(file, first + '\n', 'utf8');

    const adapter = claudeAdapter(root);
    const seen: Array<{ summary: string; project: string }> = [];
    // Watch with project filter matching the eventual project.
    const stop = adapter.watch({ project: '/proj/LATE' }, (e, s) => {
      seen.push({ summary: e.summary, project: s.project });
    }, 30);
    await new Promise((r) => setTimeout(r, 120));

    // Now a complete line arrives that includes cwd.
    const second = j({ type: 'user', uuid: 'u1', parentUuid: null, isSidechain: false, cwd: '/proj/LATE', sessionId: '55555555-5555-5555-5555-555555555555', version: '2.0.0', timestamp: '2026-12-22T10:00:00.000Z', message: { role: 'user', content: 'hello late' } });
    await appendFile(file, second + '\n', 'utf8');
    await new Promise((r) => setTimeout(r, 200));
    stop();

    expect(seen.length).toBe(1);
    expect(seen[0].summary).toBe('hello late');
    expect(seen[0].project).toBe('/proj/LATE');
  });
});
