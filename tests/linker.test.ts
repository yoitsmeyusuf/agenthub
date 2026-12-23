import { describe, it, expect } from 'vitest';
import { buildTree } from '../src/linker.js';
import { sessionId } from '../src/model.js';
import type { AgentEvent, Session, Source } from '../src/model.js';

function makeSession(
  source: Source,
  nativeId: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    id: sessionId(source, nativeId),
    source,
    nativeId,
    linkKind: 'none',
    project: '/proj/app',
    title: `${source}:${nativeId}`,
    startedAt: 100_000,
    ...overrides,
  };
}

function makeEvent(
  sId: string,
  source: Source,
  overrides: Partial<AgentEvent> = {},
): AgentEvent {
  return {
    sessionId: sId,
    source,
    ts: 100_000,
    kind: 'delegation',
    actor: 'assistant',
    summary: 'Bash: opencode run --agent plan "check"',
    toolName: 'Bash',
    ...overrides,
  };
}

function eventsFrom(map: Record<string, AgentEvent[]>): (id: string) => Promise<AgentEvent[]> {
  return async (id) => map[id] ?? [];
}

describe('buildTree', () => {
  it('reads the Bash command out of JSON-encoded tool input (newline before agy-delegate)', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const kid = makeSession('agy', 'a1', { startedAt: 104_000 });
    const ev = makeEvent(claude.id, 'claude', {
      summary: 'Bash: echo prep',
      body: JSON.stringify({ command: 'echo prep\nagy-delegate --tier pro - < t8.txt', description: 'x' }, null, 2),
    });
    const roots = await buildTree([claude, kid], eventsFrom({ [claude.id]: [ev] }));
    expect(roots.find((r) => r.session.id === claude.id)!.children.map((c) => c.session.nativeId)).toEqual(['a1']);
  });

  it('links every child of one Bash fan-out call (2 opencode + 2 agy)', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const kids = [
      makeSession('opencode', 'o1', { startedAt: 101_000 }),
      makeSession('opencode', 'o2', { startedAt: 102_000 }),
      makeSession('agy', 'a1', { startedAt: 103_000 }),
      makeSession('agy', 'a2', { startedAt: 104_000 }),
      makeSession('opencode', 'o3', { startedAt: 105_000 }),
    ];
    const ev = makeEvent(claude.id, 'claude', {
      summary: 'Bash: opencode run --agent build "a" & opencode run --agent build "b" &',
      body: 'opencode run x & opencode run y & agy-delegate --tier flash - < t4 & agy-delegate --tier flash - < t5 & wait',
    });
    const roots = await buildTree([claude, ...kids], eventsFrom({ [claude.id]: [ev] }));
    const root = roots.find((r) => r.session.id === claude.id)!;
    expect(root.children.map((c) => c.session.nativeId).sort()).toEqual(['a1', 'a2', 'o1', 'o2']);
    expect(roots.some((r) => r.session.nativeId === 'o3')).toBe(true);
  });

  it('links run-linked opencode and agy children under api delegation nodes', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 100_000 });
    const apiOc = makeSession('api', 'run_1', {
      parentId: claude.id,
      linkKind: 'exact',
      title: 'opencode:plan: audit auth',
      agent: 'opencode:plan',
      startedAt: 101_000,
      meta: { childSource: 'opencode', childSessionId: 'ses_1' },
    });
    const opencode = makeSession('opencode', 'ses_1', { startedAt: 102_000 });
    const apiAgy = makeSession('api', 'run_2', {
      parentId: claude.id,
      linkKind: 'exact',
      title: 'agy:flash: review tests',
      agent: 'agy:flash',
      startedAt: 105_000,
      meta: { childSource: 'agy', childSessionId: 'agy:conv_1' },
    });
    const agy = makeSession('agy', 'conv_1', { startedAt: 106_000 });

    const tree = await buildTree([opencode, agy, apiAgy, claude, apiOc], eventsFrom({}));

    expect(tree).toHaveLength(1);
    expect(tree[0].session.id).toBe('claude:c1');
    expect(tree[0].children.map((c) => c.session.id)).toEqual(['api:run_1', 'api:run_2']);

    const ocApiNode = tree[0].children[0];
    expect(ocApiNode.session.title).toBe('opencode:plan: audit auth');
    expect(ocApiNode.children).toHaveLength(1);
    expect(ocApiNode.children[0].session.id).toBe('opencode:ses_1');
    expect(ocApiNode.children[0].session.parentId).toBe('api:run_1');
    expect(ocApiNode.children[0].session.linkKind).toBe('exact');

    const agyApiNode = tree[0].children[1];
    expect(agyApiNode.children).toHaveLength(1);
    expect(agyApiNode.children[0].session.id).toBe('agy:conv_1');
    expect(agyApiNode.children[0].session.parentId).toBe('api:run_2');
    expect(agyApiNode.children[0].session.linkKind).toBe('exact');
  });

  it('infers link for earliest candidate within 30s (+10s chosen over +25s)', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const bashEvent = makeEvent(claude.id, 'claude', {
      ts: 100_000,
      kind: 'delegation',
      toolName: 'Bash',
      summary: 'Bash: opencode run --agent plan "inspect"',
      callId: 'toolu_bash_1',
    });
    const lateCandidate = makeSession('opencode', 'ses_25s', { startedAt: 125_000 });
    const earlyCandidate = makeSession('opencode', 'ses_10s', { startedAt: 110_000 });

    const tree = await buildTree(
      [claude, lateCandidate, earlyCandidate],
      eventsFrom({ [claude.id]: [bashEvent] }),
    );

    const claudeNode = tree.find((n) => n.session.id === claude.id)!;
    expect(claudeNode.children).toHaveLength(1);
    expect(claudeNode.children[0].session.id).toBe('opencode:ses_10s');
    expect(claudeNode.children[0].session.parentId).toBe(claude.id);
    expect(claudeNode.children[0].session.linkKind).toBe('inferred');
    expect(claudeNode.children[0].viaEvent).toEqual(bashEvent);

    const unlinked = tree.find((n) => n.session.id === 'opencode:ses_25s');
    expect(unlinked).toBeDefined();
    expect(unlinked!.session.parentId).toBeUndefined();
    expect(unlinked!.session.linkKind).toBe('none');
  });

  it('does not infer link for candidates outside [event.ts, event.ts + 30000]', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const bashEvent = makeEvent(claude.id, 'claude', { ts: 100_000 });
    const tooEarly = makeSession('opencode', 'ses_before', { startedAt: 99_999 });
    const tooLate = makeSession('opencode', 'ses_40s', { startedAt: 140_000 });

    const tree = await buildTree(
      [claude, tooEarly, tooLate],
      eventsFrom({ [claude.id]: [bashEvent] }),
    );

    const claudeNode = tree.find((n) => n.session.id === claude.id)!;
    expect(claudeNode.children).toHaveLength(0);
    expect(tree.map((n) => n.session.id)).toEqual(['opencode:ses_40s', 'opencode:ses_before', 'claude:c1']);
  });

  it('links candidate at exact +30000ms boundary', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const bashEvent = makeEvent(claude.id, 'claude', { ts: 100_000, summary: 'Bash: agy-delegate --tier flash "check"' });
    const atBoundary = makeSession('agy', 'conv_30s', { startedAt: 130_000 });

    const tree = await buildTree(
      [claude, atBoundary],
      eventsFrom({ [claude.id]: [bashEvent] }),
    );

    expect(tree).toHaveLength(1);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].session.id).toBe('agy:conv_30s');
    expect(tree[0].children[0].session.linkKind).toBe('inferred');
  });

  it('does not infer link for candidate in another project or empty project', async () => {
    const claude = makeSession('claude', 'c1', { project: '/proj/a', startedAt: 90_000 });
    const otherProj = makeSession('opencode', 'ses_b', { project: '/proj/b', startedAt: 105_000 });
    const claudeEmpty = makeSession('claude', 'c_empty', { project: '', startedAt: 90_000 });
    const agyEmpty = makeSession('agy', 'conv_empty', { project: '', startedAt: 105_000 });

    const tree = await buildTree(
      [claude, otherProj, claudeEmpty, agyEmpty],
      eventsFrom({
        [claude.id]: [makeEvent(claude.id, 'claude', { ts: 100_000 })],
        [claudeEmpty.id]: [makeEvent(claudeEmpty.id, 'claude', { ts: 100_000 })],
      }),
    );

    expect(tree.find((n) => n.session.id === claude.id)!.children).toHaveLength(0);
    expect(tree.find((n) => n.session.id === claudeEmpty.id)!.children).toHaveLength(0);
    expect(tree).toHaveLength(4);
  });

  it('does not re-link an already-parented opencode session', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const ocParent = makeSession('opencode', 'ses_parent', { startedAt: 95_000 });
    const ocChild = makeSession('opencode', 'ses_child', {
      parentId: ocParent.id,
      linkKind: 'exact',
      startedAt: 105_000,
    });
    const orphanChild = makeSession('opencode', 'ses_orphan_child', {
      parentId: 'opencode:missing_parent',
      linkKind: 'exact',
      startedAt: 106_000,
    });
    const apiCompeting = makeSession('api', 'run_1', {
      parentId: claude.id,
      linkKind: 'exact',
      startedAt: 101_000,
      meta: { childSource: 'opencode', childSessionId: 'ses_child' },
    });

    const tree = await buildTree(
      [claude, ocParent, ocChild, orphanChild, apiCompeting],
      eventsFrom({
        [claude.id]: [makeEvent(claude.id, 'claude', { ts: 100_000 })],
      }),
    );

    const ocParentNode = tree.find((n) => n.session.id === ocParent.id)!;
    expect(ocParentNode.children.map((c) => c.session.id)).toEqual(['opencode:ses_child']);
    expect(ocParentNode.children[0].session.parentId).toBe(ocParent.id);
    expect(ocParentNode.children[0].session.linkKind).toBe('exact');

    const claudeNode = tree.find((n) => n.session.id === claude.id)!;
    expect(claudeNode.children.map((c) => c.session.id)).toEqual(['api:run_1']);
    expect(claudeNode.children[0].children).toHaveLength(0);

    const orphanNode = tree.find((n) => n.session.id === orphanChild.id)!;
    expect(orphanNode.session.parentId).toBe('opencode:missing_parent');
    expect(orphanNode.session.linkKind).toBe('exact');
  });

  it('skips Bash delegation event already explained by an api run', async () => {
    const claude = makeSession('claude', 'c1', { startedAt: 90_000 });
    const runBashEvent = makeEvent(claude.id, 'claude', {
      ts: 100_000,
      summary: 'Bash: agenthub run opencode:plan "audit"',
    });
    const apiRun = makeSession('api', 'run_1', {
      parentId: claude.id,
      linkKind: 'exact',
      startedAt: 100_500,
      meta: { childSource: 'opencode', childSessionId: 'ses_run' },
    });
    const runChild = makeSession('opencode', 'ses_run', { startedAt: 101_000 });
    const unrelatedManual = makeSession('opencode', 'ses_manual', { startedAt: 105_000 });

    const tree = await buildTree(
      [claude, apiRun, runChild, unrelatedManual],
      eventsFrom({ [claude.id]: [runBashEvent] }),
    );

    const claudeNode = tree.find((n) => n.session.id === claude.id)!;
    expect(claudeNode.children.map((c) => c.session.id)).toEqual(['api:run_1']);
    expect(claudeNode.children[0].children.map((c) => c.session.id)).toEqual(['opencode:ses_run']);

    const manualNode = tree.find((n) => n.session.id === 'opencode:ses_manual');
    expect(manualNode).toBeDefined();
    expect(manualNode!.session.parentId).toBeUndefined();
  });

  it('attaches viaEvent for Claude subagents matching meta.toolUseId (ignoring tool_result)', async () => {
    const parent = makeSession('claude', 'c1', { startedAt: 100_000 });
    const sub1 = makeSession('claude', 'c1/agent-a1', {
      parentId: parent.id,
      linkKind: 'exact',
      agent: 'Explore',
      startedAt: 102_000,
      meta: { toolUseId: 'toolu_sub_1' },
    });
    const sub2 = makeSession('claude', 'c1/agent-a2', {
      parentId: parent.id,
      linkKind: 'exact',
      agent: 'Plan',
      startedAt: 104_000,
      meta: { toolUseId: 'toolu_sub_2' },
    });

    const delEvent = makeEvent(parent.id, 'claude', {
      ts: 101_000,
      kind: 'delegation',
      toolName: 'Agent',
      callId: 'toolu_sub_1',
      summary: 'Agent: explore files',
    });
    const resultEvent = makeEvent(parent.id, 'claude', {
      ts: 103_000,
      kind: 'tool_result',
      actor: 'tool',
      callId: 'toolu_sub_1',
      summary: 'done',
    });
    const callEvent = makeEvent(parent.id, 'claude', {
      ts: 103_500,
      kind: 'tool_call',
      toolName: 'Task',
      callId: 'toolu_sub_2',
      summary: 'Task: draft plan',
    });

    const tree = await buildTree(
      [sub2, parent, sub1],
      eventsFrom({ [parent.id]: [resultEvent, delEvent, callEvent] }),
    );

    expect(tree).toHaveLength(1);
    expect(tree[0].children.map((c) => c.session.id)).toEqual(['claude:c1/agent-a1', 'claude:c1/agent-a2']);
    expect(tree[0].children[0].viaEvent).toEqual(delEvent);
    expect(tree[0].children[1].viaEvent).toEqual(callEvent);
  });

  it('nests team members and ask_agent children under team and parent run nodes', async () => {
    const claude = makeSession('claude', 'c-team', { startedAt: 90_000 });
    const team = makeSession('team', 'teams-b-202612230833', { startedAt: 91_000 });
    const member = makeSession('api', 'run_member', {
      parentId: claude.id,
      linkKind: 'exact',
      startedAt: 92_000,
      meta: { team: 'teams-b-202612230833' },
    });
    const child = makeSession('api', 'run_child', {
      startedAt: 93_000,
      meta: { team: 'teams-b-202612230833', parentRun: 'run_member' },
    });

    const tree = await buildTree([claude, team, member, child], eventsFrom({}));
    const claudeRoot = tree.find((n) => n.session.id === 'claude:c-team');
    expect(claudeRoot).toBeDefined();
    expect(claudeRoot!.children.map((n) => n.session.id)).toContain('team:teams-b-202612230833');
    const teamNode = claudeRoot!.children.find((n) => n.session.id === 'team:teams-b-202612230833')!;
    expect(teamNode.children.map((n) => n.session.id)).toContain('api:run_member');
    expect(teamNode.children.find((n) => n.session.id === 'api:run_member')!.children.map((n) => n.session.id)).toContain('api:run_child');
  });

  it('sorts roots by startedAt desc, children by startedAt asc, without mutating inputs', async () => {
    const rOld = makeSession('claude', 'old', { startedAt: 10_000 });
    const rNew = makeSession('claude', 'new', { startedAt: 50_000 });
    const cLate = makeSession('api', 'run_late', {
      parentId: rNew.id,
      linkKind: 'exact',
      startedAt: 60_000,
      meta: { childSource: 'opencode', childSessionId: 'ses_x' },
    });
    const cEarly = makeSession('api', 'run_early', {
      parentId: rNew.id,
      linkKind: 'exact',
      startedAt: 55_000,
    });
    const oc = makeSession('opencode', 'ses_x', { startedAt: 61_000 });

    const tree = await buildTree([rOld, cLate, oc, rNew, cEarly], eventsFrom({}));

    expect(tree.map((n) => n.session.id)).toEqual(['claude:new', 'claude:old']);
    expect(tree[0].children.map((c) => c.session.id)).toEqual(['api:run_early', 'api:run_late']);
    expect(tree[0].children[1].children.map((c) => c.session.id)).toEqual(['opencode:ses_x']);
    // Original input session was not mutated
    expect(oc.parentId).toBeUndefined();
    expect(oc.linkKind).toBe('none');
  });
});
